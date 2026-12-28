// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Both transports enter here. A browser can never pass a native Host request.
use crate::{
    auth::{self, Cookies, Reply},
    store::*,
};
use central_management::Host;
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, Mutex},
    time::Duration,
};

mod backups;
mod platform;
mod recovery;
pub struct Control {
    monitor: Mutex<crate::monitor::Monitor>,
    root: std::path::PathBuf,
    pub host: Host,
    db: Mutex<Connection>,
    profile: Option<String>,
    https: std::sync::atomic::AtomicBool,
    stopping: Mutex<bool>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Local {
    command: String,
    method: String,
    path: String,
    #[serde(default)]
    body: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Start {
    request_id: String,
    management_generation: String,
    expected_service_instance: (),
    expected_revision: u64,
    profile_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Stop {
    request_id: String,
    management_generation: String,
    expected_service_instance: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Initialize {
    request_id: String,
    management_generation: String,
    expected_revision: u64,
    username: String,
    password: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Activation {
    request_id: String,
    management_generation: String,
    expected_service_instance: String,
    target: String,
}

pub enum Source<'a> {
    Local,
    Browser(&'a Cookies, &'a str),
}
fn lookup(
    db: &Connection,
    actor: &str,
    by_request: bool,
    key: &str,
) -> Result<Option<(String, Value)>> {
    let column = if by_request { "request" } else { "id" };
    Ok(db.query_row(&format!("SELECT fingerprint,id,request,action,state,code,instance,created,updated FROM operations WHERE actor=? AND {column}=?"),
        params![actor,key],|r|Ok((r.get(0)?,json!({
            "operationId":r.get::<_,String>(1)?,"requestId":r.get::<_,String>(2)?,
            "action":r.get::<_,String>(3)?,"state":r.get::<_,String>(4)?,
            "code":r.get::<_,Option<String>>(5)?,"instanceId":r.get::<_,Option<String>>(6)?,
            "createdAt":r.get::<_,i64>(7)?,"updatedAt":r.get::<_,i64>(8)?
        })))).optional()?)
}
fn reserve(db: &Connection, actor: &str, request: &str, fp: &str, action: &str) -> Result<String> {
    if !valid_id(request) {
        return Err(INVALID);
    }
    crate::migration::permit(db, action)?;
    if !matches!(action, "undo" | "release" | "drill" | "stop") && backups::blocked(db)? {
        return Err(Error("RESTORE_BLOCKED"));
    }
    if matches!(action, "start" | "initialize" | "recover")
        && recovery::status(db, now())?["locked"] == true
    {
        return Err(Error("RECOVERY_LOCKED"));
    }
    let op = id();
    if db.execute(
        "INSERT OR IGNORE INTO operations VALUES(?,?,?,?,?,'running',NULL,NULL,?,?)",
        params![op, actor, request, fp, action, now(), now()],
    )? != 1
    {
        return Err(Error("OPERATION_BUSY"));
    }
    if matches!(action, "stop" | "activate") {
        db.execute("UPDATE recovery SET op=NULL,instance=NULL,eligible=NULL,due=NULL,reason='MANUAL_REQUIRED'",[])?;
    }
    audit(db, actor, action, "running", &op)?;
    Ok(op)
}

impl Control {
    pub fn open(host: Host, root: &Path, profile: Option<String>, https: bool) -> Result<Self> {
        let db = open(root)?;
        // The host owns the OS lease. A prior host cannot still finish these.
        db.execute_batch(
            "BEGIN IMMEDIATE; DELETE FROM challenges;
            UPDATE recovery SET op=NULL,instance=NULL,account=NULL,eligible=NULL,due=NULL,maintenance=NULL,reason='MANUAL_REQUIRED';
            UPDATE backup_plan SET failed=1 WHERE EXISTS(SELECT 1 FROM operations WHERE action IN ('backup','stage','drill','daily') AND state IN ('running','waiting'));
            UPDATE operations SET state='needs-review',code='OWNER_RESTARTED',updated=unixepoch()
              WHERE state IN ('running','waiting');
            COMMIT;",
        )?;
        audit(&db, "local", "management-start", "ok", "")?;
        Ok(Self {
            host,
            root: root.into(),
            db: Mutex::new(db),
            monitor: Mutex::new(crate::monitor::Monitor::open(root)),
            profile,
            https: std::sync::atomic::AtomicBool::new(https),
            stopping: Mutex::new(false),
        })
    }
    pub fn next_event(&self, cookies: &Cookies, cursor: &str) -> Result<Option<Value>> {
        let db = self.db.lock().map_err(|_| STORAGE)?;
        auth::actor(&db, cookies)?;
        Ok(self.monitor.lock().map_err(|_| STORAGE)?.event(cursor))
    }
    pub fn web_failed(&self) {
        self.https
            .store(false, std::sync::atomic::Ordering::Relaxed);
    }
    pub fn shutdown(&self) -> bool {
        if let Ok(mut stopping) = self.stopping.lock() {
            *stopping = true;
        }
        self.host.shutdown()
    }
    fn native(&self, body: &Value) -> Result<Value> {
        self.host
            .execute(&serde_json::to_vec(body).map_err(|_| INVALID)?)
            .map_err(|e| Error(e.code))
    }
    fn snapshot(&self) -> Result<Value> {
        let mut s = self.native(&json!({"command":"status"}))?;
        // The native controller keeps the last instance for diagnostics.
        if s["cleanupVerified"] == true
            && matches!(s["business"].as_str(), Some("stopped" | "failed"))
        {
            s["instanceId"] = Value::Null;
        }
        Ok(s)
    }
    fn profile(&self, db: &Connection) -> Result<Option<String>> {
        if self.profile.is_some() {
            return Ok(self.profile.clone());
        }
        Ok(db
            .query_row("SELECT account FROM launch_profile", [], |r| r.get(0))
            .optional()?)
    }
    fn initialize(self: &Arc<Self>, input: Value) -> Result<Value> {
        let v: Initialize = parse(input)?;
        let password = zeroize::Zeroizing::new(v.password);
        let mut db = self.db.lock().map_err(|_| STORAGE)?;
        let tx = db.transaction()?;
        let account_id = self.profile(&tx)?.ok_or(Error("PROFILE_UNAVAILABLE"))?;
        // Never store a password-derived fingerprint. An existing bootstrap
        // can only be queried, even if a caller supplies a new password.
        let fp = hash(
            &json!([
                "bootstrap",
                v.management_generation,
                v.expected_revision,
                v.username,
                account_id
            ])
            .to_string(),
        );
        if let Some((old, result)) = lookup(&tx, "local", true, &v.request_id)? {
            if old != fp {
                return Err(Error("REQUEST_CONFLICT"));
            }
            return Ok(result);
        }
        let op = reserve(&tx, "local", &v.request_id, &fp, "initialize")?;
        recovery::prepare(&tx, &op, v.expected_revision, &account_id)?;
        tx.commit()?;
        drop(db);
        let guard = self.stopping.lock().map_err(|_| STORAGE)?;
        if *guard {
            return Err(Error("MANAGEMENT_STOPPING"));
        }
        let result = self
            .host
            .initialize(
                &v.management_generation,
                central_management::service::StartRequest {
                    request_id: op.clone(),
                    expected_revision: v.expected_revision,
                    account_id,
                    admin_username: Some(v.username),
                    admin_password: Some(password),
                },
            )
            .map_err(|e| Error(e.code));
        drop(guard);
        self.record(&op, "start", &result)?;
        if let Ok(s) = result {
            self.watch(&op, "start", &s)
        }
        Ok(json!({"operationId":op,"requestId":v.request_id}))
    }
    pub fn local(self: &Arc<Self>, input: &[u8]) -> Result<Value> {
        let mut data: Value = serde_json::from_slice(input).map_err(|_| INVALID)?;
        match data["command"].as_str() {
            Some("desktop") => {
                let payload = data["payload"].take();
                let action = payload["action"].as_str().ok_or(INVALID)?.to_string();
                if action == "config_save" {
                    let db = self.db.lock().map_err(|_| STORAGE)?;
                    crate::migration::permit(&db, "config_save")?;
                    if backups::blocked(&db)?||db.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE state IN ('running','waiting'))",[],|r|r.get::<_,bool>(0))?{return Err(Error("RESTORE_BLOCKED"))}
                }
                let logged = matches!(
                    action.as_str(),
                    "config_save"
                        | "service_worker"
                        | "service_verify"
                        | "relay_save"
                        | "people_login"
                        | "people_logout"
                        | "people_create_user"
                        | "people_disable_user"
                        | "people_pair_code"
                        | "people_revoke_device"
                        | "runtime_update_check"
                        | "model_login_start"
                        | "model_login_cancel"
                );
                let log = |status: &str| {
                    let db = self.db.lock().map_err(|_| STORAGE)?;
                    audit(&db, "local", &action, status, "")
                };
                if logged {
                    log("requested")?
                }
                let disable = payload["userId"]
                    .as_str()
                    .filter(|_| action == "people_disable_user")
                    .map(String::from);
                let result = self.host.desktop(payload).map_err(|e| Error(e.code));
                if let Some(user) = disable
                    && result.is_ok()
                {
                    let db = self.db.lock().map_err(|_| STORAGE)?;
                    platform::invalidate(&db, &user)?;
                }
                if logged {
                    log(result.as_ref().err().map_or("ok", |e| e.0))?
                }
                result
            }
            Some("initialize") => self.initialize(data["body"].take()),
            Some("management") => {
                let l: Local = parse(data)?;
                if l.command != "management" {
                    return Err(INVALID);
                }
                Ok(self
                    .dispatch(Source::Local, &l.method, &l.path, l.body)?
                    .body)
            }
            Some("start" | "stop") => {
                // Keep the P1 wire format. Use the same durable reservation and
                // completion checks even for a legacy synchronous request.
                let action = data["command"].as_str().ok_or(INVALID)?;
                let mut db = self.db.lock().map_err(|_| STORAGE)?;
                let tx = db.transaction()?;
                let request = data["requestId"]
                    .as_str()
                    .map(String::from)
                    .unwrap_or_else(id);
                let fp = hash(&data.to_string());
                if let Some((old, op)) = lookup(&tx, "local", true, &request)? {
                    if old != fp {
                        return Err(Error("REQUEST_CONFLICT"));
                    }
                    return Ok(op);
                }
                let op = reserve(&tx, "local", &request, &fp, action)?;
                if action == "start" {
                    recovery::prepare(
                        &tx,
                        &op,
                        data["expectedRevision"].as_u64().ok_or(INVALID)?,
                        data["accountId"].as_str().ok_or(INVALID)?,
                    )?;
                }
                tx.commit()?;
                drop(db);
                let value = self.execute(&data);
                self.record(&op, action, &value)?;
                if let Ok(s) = &value {
                    self.watch(&op, action, s)
                }
                value
            }
            Some("status" | "check") => self.native(&data),
            _ => Err(INVALID),
        }
    }
    pub fn dispatch(
        self: &Arc<Self>,
        source: Source,
        method: &str,
        path: &str,
        body: Value,
    ) -> Result<Reply> {
        if method == "POST" {
            if let Source::Browser(c, _) = &source
                && let Some(action) = path.strip_prefix("/people/")
            {
                return self.platform_request(c, action, body);
            }
            if matches!(&source, Source::Local) && path == "/local/platform" {
                return self.bind_platform(body);
            }
        }
        let mut db = self.db.lock().map_err(|_| STORAGE)?;
        let tx = db.transaction()?;
        auth::cleanup(&tx)?;
        let mut task = None;
        let mut actor = "anonymous".to_string();
        let mut event = "authorize";
        let result = (|| -> Result<Reply> {
            if let Source::Browser(c, ip) = source {
                if method == "POST" {
                    let action = match path {
                        "/enrollments" => Some("enroll"),
                        "/sessions/challenge" => Some("challenge"),
                        "/sessions/login" => Some("login"),
                        "/sessions/renew" => Some("renew"),
                        "/sessions/logout" => Some("logout"),
                        _ => None,
                    };
                    if let Some(action) = action {
                        event = action;
                        return auth::session(&tx, action, body, c, ip);
                    }
                }
                actor = auth::actor(&tx, c)?;
            } else {
                actor = "local".into()
            }
            let segments = path.split('/').collect::<Vec<_>>();
            let profile = self.profile(&tx)?;
            if method == "GET" && !body.is_null() {
                return Err(INVALID);
            }
            let response = match (method, segments.as_slice()) {
                ("GET", ["", "snapshot"]) => {
                    let mut snapshot = self.snapshot()?;
                    let m = self.monitor.lock().map_err(|_| STORAGE)?;
                    let alerts = m.alerts();
                    snapshot["monitor"] = json!({"sequence":m.sequence,"degraded":m.degraded||alerts.is_err(),
                        "host":m.machine,"dependencies":m.dependencies,"alerts":alerts.unwrap_or_else(|_|json!([])),
                        "recovery":recovery::status(&tx,now())?});
                    snapshot["sampledAt"] = json!(now());
                    snapshot["managementGeneration"] = snapshot["owner"].clone();
                    snapshot["deviceId"] = json!(actor);
                    snapshot["sampledAtMs"] = json!(
                        std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as u64
                    );
                    snapshot
                }
                ("GET", ["", "capabilities"]) => {
                    let mut caps = self.host.capabilities();
                    caps["version"] = json!(1);
                    caps["setup"] = self.host.summary();
                    caps["gateway"]["platformAdministration"] =
                        json!(self.host.supports_platform());
                    caps["backups"] = backups::status(&tx)?;
                    caps["versions"] = self.versions();
                    caps["migration"] = crate::migration::status(&tx)?;
                    if actor == "local" {
                        caps["accountId"] = json!(profile);
                        caps["profilePinned"] = json!(self.profile.is_some());
                        caps["canInitializeOwner"] = json!(tx.query_row(
                            "SELECT NOT EXISTS(SELECT 1 FROM owner)",
                            [],
                            |r| r.get::<_, bool>(0)
                        )?);
                        caps["candidate"] = self.host.candidate();
                    }
                    caps["httpsListening"] =
                        json!(self.https.load(std::sync::atomic::Ordering::Relaxed));
                    caps["ownerEnabled"] = json!(tx.query_row(
                        "SELECT EXISTS(SELECT 1 FROM owner WHERE password IS NOT NULL)",
                        [],
                        |r| r.get::<_, bool>(0)
                    )?);
                    caps["management"] = json!({"macLogin":self.host.mac_login(),"devices":true,"audit":true,"operations":true,"events":true,
                        "startProfile":profile.as_ref().map(|_|"approved-default"),"stop":caps["gateway"]["runtimeUpdates"]});
                    caps
                }
                ("POST", ["", "updates", "check"]) if body == json!({}) => {
                    event = "update-check";
                    self.host
                        .desktop(json!({"action":"runtime_update_check"}))
                        .map_err(|e| Error(e.code))?;
                    audit(&tx, &actor, event, "requested", "")?;
                    json!({"requested":true})
                }
                ("POST", ["", "backups", op, "hold"]) if valid_id(op) && body == json!({}) => {
                    event = "backup-hold";
                    // Linearized with resume preparation. Never acknowledge a hold
                    // after the start intent was committed.
                    if tx.execute("UPDATE backup_plan SET hold=? WHERE EXISTS(SELECT 1 FROM operations WHERE id=? AND action IN ('backup','daily') AND state='running') AND NOT EXISTS(SELECT 1 FROM recovery WHERE op=?)",params![op,op,op])?!=1{return Err(Error("RECOVERY_STATE_CHANGED"))}
                    audit(&tx, &actor, event, "ok", op)?;
                    json!({"held":true})
                }
                ("POST", ["", "backups", "schedule"]) if actor == "local" => {
                    event = "backup-schedule";
                    let active = body["enabled"].as_bool().ok_or(INVALID)?;
                    if body
                        != json!({"enabled":active,"managementGeneration":self.snapshot()?["owner"]})
                    {
                        return Err(INVALID);
                    }
                    let next = active.then(|| backups::next_day(now()));
                    if tx.execute("UPDATE backup_plan SET due=?,overdue=0", [next])? != 1 {
                        return Err(Error("BACKUP_NOT_CONFIGURED"));
                    }
                    audit(&tx, &actor, event, if active { "on" } else { "off" }, "")?;
                    backups::status(&tx)?
                }
                (
                    "POST",
                    [
                        "",
                        "backups",
                        action @ ("backup" | "drill" | "stage" | "install" | "release" | "undo"),
                    ],
                ) if matches!(*action, "backup" | "drill") || actor == "local" => {
                    event = action;
                    let fp = hash(&format!("{action}/{body}"));
                    let args: backups::Job = parse(body)?;
                    if let Some((old, op)) = lookup(&tx, &actor, true, &args.request_id)? {
                        if old != fp {
                            return Err(Error("REQUEST_CONFLICT"));
                        }
                        return Ok(op.into());
                    }
                    let native = self.backup_job(&tx, action, &args)?;
                    let op = reserve(&tx, &actor, &args.request_id, &fp, action)?;
                    task = Some((op.clone(), action.to_string(), native));
                    lookup(&tx, &actor, false, &op)?.ok_or(STORAGE)?.1
                }
                ("POST", ["", "local", "owner"]) if actor == "local" => {
                    event = "owner-init";
                    initialize_owner(&tx, body)?;
                    json!({"initialized":true})
                }
                ("POST", ["", "local", "activate"]) if actor == "local" => {
                    event = "activate";
                    let fp = hash(&format!("activate/{body}"));
                    let args: Activation = parse(body)?;
                    if let Some((old, op)) = lookup(&tx, &actor, true, &args.request_id)? {
                        if old != fp {
                            return Err(Error("REQUEST_CONFLICT"));
                        }
                        return Ok(op.into());
                    }
                    let snapshot = self.snapshot()?;
                    if snapshot["owner"] != args.management_generation {
                        return Err(Error("MANAGEMENT_GENERATION_CHANGED"));
                    }
                    if snapshot["business"] != "running"
                        || snapshot["instanceId"] != args.expected_service_instance
                    {
                        return Err(Error("SERVICE_INSTANCE_MISMATCH"));
                    }
                    if self.host.candidate()["id"] != args.target {
                        return Err(Error("UPDATE_CANDIDATE_CHANGED"));
                    }
                    backups::idle(&snapshot, true)?;
                    if backups::status(&tx)?["configured"] != true {
                        return Err(Error("BACKUP_NOT_CONFIGURED"));
                    }
                    let monitor = self.monitor.lock().map_err(|_| STORAGE)?;
                    if !monitor.machine["freeBytes"]
                        .as_u64()
                        .is_some_and(|v| v >= 5 * 1024 * 1024 * 1024)
                        || !monitor.machine["at"]
                            .as_i64()
                            .is_some_and(|v| (0..=15).contains(&(now() - v)))
                    {
                        return Err(Error("DISK_RESERVE_REQUIRED"));
                    }
                    let op = reserve(&tx, "local", &args.request_id, &fp, event)?;
                    task = Some((
                        op.clone(),
                        event.into(),
                        json!({"command":"activate","target":args.target,"instance":args.expected_service_instance}),
                    ));
                    lookup(&tx, "local", false, &op)?.ok_or(STORAGE)?.1
                }
                ("GET", ["", "admin-devices"]) => auth::devices(&tx)?,
                ("POST", ["", "enrollments", device, "decision"]) if valid_id(device) => {
                    event = "decision";
                    auth::decision(&tx, &actor, device, body)?
                }
                ("POST", ["", "admin-devices", device, "revoke"])
                    if valid_id(device) && body == json!({}) =>
                {
                    event = "revoke";
                    auth::revoke(&tx, &actor, device)?
                }
                ("GET", ["", "metrics", range]) => self
                    .monitor
                    .lock()
                    .map_err(|_| STORAGE)?
                    .history(range, now())?,
                ("GET", ["", "alerts"]) => self.monitor.lock().map_err(|_| STORAGE)?.alerts()?,
                ("POST", ["", "alerts", alert, "ack"]) if valid_id(alert) && body == json!({}) => {
                    event = "ack";
                    audit(&tx, &actor, event, "requested", alert)?;
                    let result = self
                        .monitor
                        .lock()
                        .map_err(|_| STORAGE)?
                        .acknowledge(alert, &actor)?;
                    audit(&tx, &actor, event, "ok", alert)?;
                    result
                }
                ("POST", ["", "recovery", mode]) => {
                    event = "recovery-policy";
                    let s = self.snapshot()?;
                    if body
                        != json!({"managementGeneration":s["owner"],"expectedServiceInstance":s["instanceId"],"expectedDue":recovery::status(&tx,now())?["due"]})
                    {
                        return Err(Error("RECOVERY_STATE_CHANGED"));
                    }
                    if tx.query_row("SELECT EXISTS(SELECT 1 FROM operations WHERE state IN ('running','waiting'))",[],|r|r.get::<_,bool>(0))?{return Err(Error("OPERATION_BUSY"))}
                    recovery::policy(&tx, &actor, mode, &s)?
                }
                ("POST", ["", "maintenance", mode @ ("enter" | "leave")]) => {
                    event = if *mode == "enter" { "pause" } else { "resume" };
                    let fp = hash(&format!("{event}/{body}"));
                    let args: Stop = parse(body)?;
                    if let Some((old, op)) = lookup(&tx, &actor, true, &args.request_id)? {
                        if old != fp {
                            return Err(Error("REQUEST_CONFLICT"));
                        }
                        return Ok(op.into());
                    }
                    let s = self.snapshot()?;
                    if s["owner"] != args.management_generation
                        || s["instanceId"] != args.expected_service_instance
                        || s["business"] != "running"
                    {
                        return Err(Error("SERVICE_INSTANCE_MISMATCH"));
                    }
                    if !crate::monitor::fresh(&s, now()) || !s["metrics"]["operations"].is_object()
                    {
                        return Err(Error("MAINTENANCE_UNAVAILABLE"));
                    }
                    let op = reserve(&tx, &actor, &args.request_id, &fp, event)?;
                    tx.execute("UPDATE recovery SET maintenance=coalesce(maintenance,?),eligible=NULL,due=NULL,reason='MAINTENANCE'",[now()])?;
                    task = Some((
                        op.clone(),
                        event.into(),
                        json!({"command":event,"instance":s["instanceId"]}),
                    ));
                    lookup(&tx, &actor, false, &op)?.ok_or(STORAGE)?.1
                }
                ("GET", ["", "audit"]) => rows(
                    &tx,
                    "SELECT seq,at,actor,action,result,target FROM audit ORDER BY seq DESC LIMIT 100",
                    [],
                    |r| {
                        Ok(
                            json!({"seq":r.get::<_,i64>(0)?,"at":r.get::<_,i64>(1)?,"actor":r.get::<_,String>(2)?,
                        "action":r.get::<_,String>(3)?,"result":r.get::<_,String>(4)?,"target":r.get::<_,String>(5)?}),
                        )
                    },
                )?,
                ("GET", ["", "operations", key] | ["", "operations", "by-request", key])
                    if valid_id(key) =>
                {
                    lookup(&tx, &actor, segments.len() == 4, key)?
                        .ok_or(Error("OPERATION_UNKNOWN"))?
                        .1
                }
                ("POST", ["", "local", "profile"])
                    if actor == "local" && self.profile.is_none() =>
                {
                    let account = body["accountId"].as_str().ok_or(INVALID)?;
                    if body != json!({"accountId":account})
                        || account.len() != 32
                        || !account.bytes().all(|b| b.is_ascii_hexdigit())
                    {
                        return Err(INVALID);
                    }
                    self.host
                        .account_source(account)
                        .map_err(|e| Error(e.code))?;
                    tx.execute(
                        "INSERT OR REPLACE INTO launch_profile VALUES(1,?)",
                        [account],
                    )?;
                    tx.execute("UPDATE recovery SET op=NULL,instance=NULL,due=NULL,eligible=NULL,reason='MANUAL_REQUIRED'",[])?;
                    audit(&tx, "local", "profile", "ok", "")?;
                    json!({"saved":true})
                }
                ("POST", ["", "checks"]) if body == json!({}) => {
                    event = "check";
                    let result = self.native(&json!({"command":"check","accountId":profile.ok_or(Error("PROFILE_UNAVAILABLE"))?}))?;
                    audit(&tx, &actor, event, "ok", "")?;
                    result
                }
                ("POST", ["", "service", action @ ("start" | "stop")]) => {
                    event = action;
                    let fp = hash(&format!("{action}/{body}"));
                    let (request, mut native) = if *action == "start" {
                        let s: Start = parse(body)?;
                        let () = s.expected_service_instance;
                        if s.profile_id != "approved-default" {
                            return Err(INVALID);
                        }
                        (
                            s.request_id,
                            json!({"command":"start","owner":s.management_generation,
                            "expectedRevision":s.expected_revision,"accountId":profile.ok_or(Error("PROFILE_UNAVAILABLE"))?}),
                        )
                    } else {
                        let s: Stop = parse(body)?;
                        if !valid_id(&s.expected_service_instance) {
                            return Err(INVALID);
                        }
                        (
                            s.request_id,
                            json!({"command":"stop","owner":s.management_generation,"instanceId":s.expected_service_instance}),
                        )
                    };
                    if let Some((old, op)) = lookup(&tx, &actor, true, &request)? {
                        if old != fp {
                            return Err(Error("REQUEST_CONFLICT"));
                        }
                        return Ok(op.into());
                    }
                    let snapshot = self.snapshot()?;
                    if native["owner"] != snapshot["owner"] {
                        return Err(Error("MANAGEMENT_GENERATION_CHANGED"));
                    }
                    if native["instanceId"] != snapshot["instanceId"]
                        || *action == "start" && snapshot["cleanupVerified"] != true
                    {
                        return Err(Error("SERVICE_INSTANCE_MISMATCH"));
                    }
                    let op = reserve(&tx, &actor, &request, &fp, action)?;
                    if *action == "start" {
                        recovery::prepare(
                            &tx,
                            &op,
                            native["expectedRevision"].as_u64().ok_or(INVALID)?,
                            native["accountId"].as_str().ok_or(INVALID)?,
                        )?;
                        native["requestId"] = json!(op)
                    }
                    task = Some((op.clone(), action.to_string(), native));
                    lookup(&tx, &actor, false, &op)?.ok_or(STORAGE)?.1
                }
                _ => return Err(INVALID),
            };
            Ok(response.into())
        })();
        if let Err(Error(code)) = &result {
            if *code == STORAGE.0 {
                return result;
            }
            if *code != "RATE_LIMITED" {
                audit(&tx, &actor, event, code, "")?
            }
        }
        // Auth denials may consume challenges or revoke a stolen session.
        tx.commit()?;
        drop(db);
        if let Some((op, action, native)) = task {
            let control = self.clone();
            tokio::task::spawn_blocking(move || {
                let value = control.execute(&native);
                if control.record(&op, &action, &value).is_ok()
                    && let Ok(s) = value
                {
                    control.watch(&op, &action, &s)
                }
            });
        }
        result
    }
    fn execute(&self, data: &Value) -> Result<Value> {
        let stopping = self.stopping.lock().map_err(|_| STORAGE)?;
        if *stopping {
            return Err(Error("MANAGEMENT_STOPPING"));
        }
        if matches!(data["command"].as_str(), Some("pause" | "resume")) {
            self.host
                .maintenance(
                    data["instance"].as_str().ok_or(INVALID)?,
                    data["command"] == "pause",
                )
                .map_err(|e| Error(e.code))?;
            return self.snapshot();
        }
        if matches!(
            data["command"].as_str(),
            Some("backup" | "daily" | "stage" | "drill" | "install" | "release" | "undo")
        ) {
            return self.run_backup(data);
        }
        if data["command"] == "activate" {
            let config = self.host.backup_config().map_err(|e| Error(e.code))?;
            let vault = self.vault(&config)?;
            backups::idle(&self.snapshot()?, true)?;
            return self
                .host
                .activate(
                    data["instance"].as_str().ok_or(INVALID)?,
                    data["target"].as_str().ok_or(INVALID)?,
                    |cfg| {
                        vault
                            .capture(&self.db, "update", cfg, self.versions())
                            .map(|_| ())
                            .map_err(|e| central_management::config::failure(e.0))
                    },
                )
                .map_err(|e| Error(e.code));
        }
        if data["command"] == "start" {
            crate::migration::admit(
                &self.db,
                &self.host,
                data["accountId"].as_str().ok_or(INVALID)?,
            )?;
        }
        self.native(data)
    }
    fn record(&self, op: &str, action: &str, value: &Result<Value>) -> Result<()> {
        let (state, code, instance) = match value {
            Err(Error(code)) => ("failed", Some(*code), None),
            Ok(s) => {
                let state = match (action, s["business"].as_str()) {
                    ("drill", _) if s["offlineVerified"] == true => "succeeded",
                    (
                        "backup" | "stage" | "daily" | "install" | "release" | "undo",
                        Some("running" | "stopped"),
                    ) => "succeeded",
                    ("start" | "recover" | "activate" | "pause" | "resume", Some("running"))
                    | ("stop", Some("stopped"))
                        if action != "stop" || s["cleanupVerified"] == true =>
                    {
                        "succeeded"
                    }
                    (_, Some("starting" | "stopping")) => "waiting",
                    (_, Some("failed")) => "failed",
                    _ => "needs-review",
                };
                (state, s["failureCode"].as_str(), s["instanceId"].as_str())
            }
        };
        let mut db = self.db.lock().map_err(|_| STORAGE)?;
        let tx = db.transaction()?;
        let actor:String=tx.query_row("UPDATE operations SET state=?,code=?,instance=coalesce(?,instance),updated=? WHERE id=? RETURNING actor",
            params![state,code,instance,now(),op],|r|r.get(0))?;
        if matches!(
            action,
            "backup" | "daily" | "stage" | "drill" | "install" | "release" | "undo"
        ) {
            tx.execute(
                "UPDATE backup_plan SET failed=?",
                [state == "failed" || state == "needs-review"],
            )?;
            if state == "succeeded" && matches!(action, "daily" | "backup") {
                tx.execute("UPDATE backup_plan SET overdue=0", [])?;
            }
        }
        if matches!(action, "start" | "recover" | "backup" | "daily") {
            recovery::completed(&tx, op, state, instance)?;
        }
        if state == "succeeded" && matches!(action, "resume" | "stop") {
            tx.execute("UPDATE recovery SET maintenance=NULL", [])?;
        }
        audit(&tx, &actor, action, code.unwrap_or(state), op)?;
        tx.commit()?;
        Ok(())
    }
    fn watch(self: &Arc<Self>, op: &str, action: &str, s: &Value) {
        if !matches!(s["business"].as_str(), Some("starting" | "stopping")) {
            return;
        }
        let (control, op, action, instance) = (
            self.clone(),
            op.to_string(),
            action.to_string(),
            s["instanceId"].clone(),
        );
        tokio::task::spawn_blocking(move || {
            for _ in 0..600 {
                std::thread::sleep(Duration::from_millis(200));
                let current = control.snapshot();
                if current
                    .as_ref()
                    .is_ok_and(|s| matches!(s["business"].as_str(), Some("starting" | "stopping")))
                {
                    continue;
                }
                let result = current.map(|mut s| {
                    if matches!(action.as_str(), "start" | "recover")
                        && s["business"] == "running"
                        && s["instanceId"] != instance
                    {
                        s["business"] = Value::Null
                    }
                    s
                });
                let _ = control.record(&op, &action, &result);
                return;
            }
            let _ = control.record(&op, &action, &Ok(json!({"failureCode":"VERIFY_TIMEOUT"})));
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ipc_and_browser_exclude_each_other_until_verified() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();
        reserve(&db, "browser", "same", "fp", "start").unwrap();
        for state in ["running", "waiting"] {
            db.execute("UPDATE operations SET state=?", [state])
                .unwrap();
            assert_eq!(
                reserve(&db, "local", "other", "fp", "stop").unwrap_err().0,
                "OPERATION_BUSY"
            );
        }
        db.execute("UPDATE operations SET state='succeeded'", [])
            .unwrap();
        reserve(&db, "local", "other", "fp", "stop").unwrap();
        assert!(lookup(&db, "local", true, "same").unwrap().is_none());
    }
    #[test]
    fn approval_and_session_expire_and_limits_are_enforced() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(include_str!("schema.sql")).unwrap();
        db.execute_batch(
            "INSERT INTO devices VALUES('pending',X'01','phrase',unixepoch()-300,'pending');
            INSERT INTO devices VALUES('device',X'02',NULL,1,'trusted');
            INSERT INTO challenges VALUES('old','device','renew',1);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO sessions VALUES('device',?,1,'digest',0)",
            [hash("old")],
        )
        .unwrap();
        auth::cleanup(&db).unwrap();
        assert_eq!(auth::devices(&db).unwrap().as_array().unwrap().len(), 1);
        assert!(
            auth::decision(
                &db,
                "local",
                "pending",
                json!({"approve":true,"phrase":"phrase"})
            )
            .is_err()
        );
        assert!(
            auth::actor(
                &db,
                &Cookies {
                    access: "old".into(),
                    refresh: String::new()
                }
            )
            .is_err()
        );
        assert_eq!(
            db.query_row("SELECT count(*) FROM challenges", [], |r| r
                .get::<_, u32>(0))
                .unwrap(),
            0
        );
        auth::limit(&db, "key", 1).unwrap();
        assert_eq!(auth::limit(&db, "key", 1).unwrap_err().0, "RATE_LIMITED");
    }
}
