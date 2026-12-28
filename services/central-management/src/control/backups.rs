// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
use crate::archive::Vault;
use central_management::config::CentralConfig;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Job {
    pub request_id: String,
    management_generation: String,
    expected_service_instance: Option<String>,
    expected_revision: u64,
    archive: Option<String>,
    confirm: Option<String>,
}
#[cfg(test)]
#[test]
fn daily_window_and_admission_require_fresh_positive_evidence() {
    assert_eq!(next_day(19 * 3600 - 1), 19 * 3600);
    assert_eq!(next_day(19 * 3600), 43 * 3600);
    let mut snapshot = json!({"business":"running","metrics":{"observedAt":now()*1000,"workload":{"storageHealthy":true},"operations":{"idle":true,"maintenance":false}}});
    assert!(idle(&snapshot, false).is_ok());
    assert!(idle(&snapshot, true).is_err());
    snapshot["metrics"]["operations"]["maintenance"] = json!(true);
    assert!(idle(&snapshot, true).is_ok());
    snapshot["metrics"]["operations"]["idle"] = Value::Null;
    assert!(idle(&snapshot, true).is_err());
    snapshot["metrics"]["operations"]["idle"] = json!(true);
    snapshot["metrics"]["observedAt"] = json!((now() - 11) * 1000);
    assert!(idle(&snapshot, true).is_err());
}
pub(super) fn next_day(at: i64) -> i64 {
    // 03:00 China Standard Time, independent of the service user's locale.
    let today = (at + 8 * 3600).div_euclid(86400) * 86400 - 5 * 3600;
    if today > at { today } else { today + 86400 }
}
pub(super) fn blocked(db: &Connection) -> Result<bool> {
    Ok(db.query_row(
        "SELECT EXISTS(SELECT 1 FROM restore_review WHERE phase!='review')",
        [],
        |r| r.get(0),
    )?)
}
pub(super) fn status(db: &Connection) -> Result<Value> {
    let Some(mut v)=db.query_row("SELECT due,overdue,failed FROM backup_plan",[],|r|Ok(json!({
        "configured":true,"due":r.get::<_,Option<i64>>(0)?,"overdue":r.get::<_,bool>(1)?,"failed":r.get::<_,bool>(2)?
    }))).optional()? else{return Ok(json!({"configured":false,"items":[]}))};
    let active: Option<String> = db
        .query_row(
            "SELECT id FROM operations WHERE action IN ('backup','daily') AND state='running'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let (hold, destination): (Option<String>, String) =
        db.query_row("SELECT hold,destination FROM backup_plan", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    v["restore"]=db.query_row("SELECT review,archive,preserved,phase,revision,source_hash!=staged_hash FROM restore_review",[],|r|Ok(json!({
        "id":r.get::<_,String>(0)?,"archive":r.get::<_,String>(1)?,"preserved":r.get::<_,String>(2)?,
        "phase":r.get::<_,String>(3)?,"revision":r.get::<_,u64>(4)?,"different":r.get::<_,bool>(5)?
    }))).optional()?.unwrap_or(Value::Null);
    v["active"] = json!(active);
    v["stayStopped"] = json!(hold.is_some() && hold == active);
    v["freeBytes"] = json!(crate::monitor::free_bytes(Path::new(&destination)));
    v["items"] = rows(
        db,
        "SELECT id,kind,created,revision,files,bytes,drilled,invalid FROM archives ORDER BY created DESC,rowid DESC LIMIT 30",
        [],
        |r| {
            Ok(json!({
                "id":r.get::<_,String>(0)?,"kind":r.get::<_,String>(1)?,"created":r.get::<_,i64>(2)?,"revision":r.get::<_,u64>(3)?,
                "files":r.get::<_,u64>(4)?,"bytes":r.get::<_,u64>(5)?,"drilled":r.get::<_,Option<i64>>(6)?,"invalid":r.get::<_,bool>(7)?
            }))
        },
    )?;
    Ok(v)
}
pub(super) fn idle(s: &Value, maintenance: bool) -> Result<()> {
    let ops = &s["metrics"]["operations"];
    if s["business"] != "running"
        || !crate::monitor::fresh(s, now())
        || ops["idle"] != true
        || ops["maintenance"] != maintenance
        || s["metrics"]["workload"]["storageHealthy"] != true
    {
        return Err(Error("BACKUP_NOT_IDLE"));
    }
    Ok(())
}
impl Control {
    pub(super) fn versions(&self) -> Value {
        let mut versions = self.host.versions();
        if let Ok(cfg) = self.host.backup_config() {
            versions["client"] = json!(crate::archive::client_version(Path::new(
                &cfg.data_directory
            )));
        }
        versions["host"] = json!(env!("CARGO_PKG_VERSION"));
        versions
    }
    pub(super) fn vault(&self, config: &CentralConfig) -> Result<Vault> {
        Vault::acquire(&self.db, &self.root, Path::new(&config.data_directory))
    }
    pub(super) fn backup_job(&self, db: &Connection, action: &str, args: &Job) -> Result<Value> {
        let s = self.snapshot()?;
        let config = self.host.backup_config().map_err(|e| Error(e.code))?;
        if s["owner"] != args.management_generation
            || s["instanceId"] != json!(args.expected_service_instance)
            || config.revision != args.expected_revision
        {
            return Err(Error("SERVICE_INSTANCE_MISMATCH"));
        }
        if !db.query_row("SELECT EXISTS(SELECT 1 FROM backup_plan)", [], |r| {
            r.get::<_, bool>(0)
        })? {
            return Err(Error("BACKUP_NOT_CONFIGURED"));
        }
        let mut job = json!({"command":action,"instance":s["instanceId"],"owner":s["owner"],"revision":config.revision,"archive":args.archive});
        if matches!(action, "install" | "release" | "undo") {
            let review = args.archive.as_deref().ok_or(INVALID)?;
            if !valid_id(review)
                || !review.starts_with("review-")
                || args.confirm.as_deref() != Some(review)
                || s["business"] != "stopped"
                || s["cleanupVerified"] != true
            {
                return Err(INVALID);
            }
            return Ok(job);
        }
        if matches!(action, "stage" | "drill") {
            let archive = args.archive.as_deref().ok_or(INVALID)?;
            if !valid_id(archive) || action == "stage" && args.confirm.as_deref() != Some(archive) {
                return Err(INVALID);
            }
            let key:String=db.query_row("SELECT key_ref FROM archives WHERE id=? AND invalid=0 AND (? OR drilled IS NOT NULL)",params![archive,action=="drill"],|r|r.get(0)).optional()?.ok_or(Error("BACKUP_REVIEW_REQUIRED"))?;
            job["key"] = json!(key);
            if action == "drill" {
                return Ok(job);
            }
        } else if args.archive.is_some() || args.confirm.is_some() {
            return Err(INVALID);
        }
        if s["business"] == "running" && action != "stage" {
            idle(&s, false)?;
            let account:String=db.query_row("SELECT account FROM recovery WHERE instance=? AND revision=? AND locked=0 AND maintenance IS NULL",params![s["instanceId"].as_str(),config.revision],|r|r.get(0)).optional()?.ok_or(Error("BACKUP_STOP_FIRST"))?;
            if self.profile(db)?.as_ref() != Some(&account) {
                return Err(Error("BACKUP_STOP_FIRST"));
            }
            job["account"] = json!(account);
        } else if s["business"] != "stopped" || s["cleanupVerified"] != true {
            return Err(Error("BACKUP_STOP_FIRST"));
        }
        Ok(job)
    }
    pub(super) fn run_backup(&self, data: &Value) -> Result<Value> {
        let config = self.host.backup_config().map_err(|e| Error(e.code))?;
        if data["revision"] != config.revision {
            return Err(Error("CONFIG_REVISION_CONFLICT"));
        }
        let vault = self.vault(&config)?;
        let action = data["command"].as_str().ok_or(INVALID)?;
        let archive = data["archive"].as_str().unwrap_or_default();
        let key = data["key"].as_str().unwrap_or_default();
        if action == "drill" {
            let result = vault.drill(archive, key);
            let db = self.db.lock().map_err(|_| STORAGE)?;
            db.execute(
                "UPDATE archives SET drilled=?, invalid=? WHERE id=?",
                params![
                    result.is_ok().then(now),
                    matches!(result, Err(Error("BACKUP_CORRUPT"))),
                    archive
                ],
            )?;
            result?;
            audit(&db, "system", "drill", "offline-verified", archive)?;
            return Ok(json!({"offlineVerified":true}));
        }
        if let Some(instance) = data["instance"].as_str() {
            idle(&self.snapshot()?, false)?;
            self.native(&json!({"command":"stop","owner":data["owner"],"instanceId":instance}))?;
        }
        let guard = self.host.stopped_guard().map_err(|e| Error(e.code))?;
        if self.host.backup_config().map_err(|e| Error(e.code))? != config {
            return Err(Error("CONFIG_REVISION_CONFLICT"));
        }
        if matches!(action, "install" | "release" | "undo") {
            vault.cutover(&self.db, &config, &self.versions(), archive, action)?;
            return self.snapshot();
        }
        let kind = match action {
            "stage" => "preserve",
            "daily" => "daily",
            _ => "manual",
        };
        let (saved, lease) = vault.capture(&self.db, kind, &config, self.versions())?;
        {
            let db = self.db.lock().map_err(|_| STORAGE)?;
            audit(&db, "system", "snapshot", kind, &saved)?;
        }
        if action == "stage" {
            let name = vault.stage(archive, key, &config, &self.versions())?;
            vault.register(&self.db, &config, &self.versions(), &name, archive, &saved)?;
        }
        drop(lease);
        drop(guard);
        if let Some(account) = data["account"].as_str() {
            let op = id();
            {
                let db = self.db.lock().map_err(|_| STORAGE)?;
                if self.profile(&db)?.as_deref() != Some(account)
                    || recovery::status(&db, now())?["locked"] == true
                {
                    return Err(Error("BACKUP_STOP_FIRST"));
                }
                let job: String = db.query_row(
                    "SELECT id FROM operations WHERE state='running' AND action=?",
                    [action],
                    |r| r.get(0),
                )?;
                let held = db.query_row("SELECT hold IS ? FROM backup_plan", [&job], |r| {
                    r.get::<_, bool>(0)
                })?;
                if held {
                    db.execute("UPDATE recovery SET instance=NULL,eligible=NULL,due=NULL,reason='MANUAL_REQUIRED'",[])?;
                    return self.snapshot();
                }
                recovery::prepare(&db, &job, config.revision, account)?;
            }
            return self.native(&json!({"command":"start","owner":data["owner"],"accountId":account,"expectedRevision":config.revision,"requestId":op}));
        }
        self.snapshot()
    }
    pub(super) fn daily(self: &Arc<Self>, at: i64) -> Result<()> {
        let mut db = self.db.lock().map_err(|_| STORAGE)?;
        let tx = db.transaction()?;
        let Some(due) = tx
            .query_row("SELECT due FROM backup_plan WHERE due<=?", [at], |r| {
                r.get::<_, i64>(0)
            })
            .optional()?
        else {
            return Ok(());
        };
        if at >= due + 3600 {
            tx.execute("UPDATE backup_plan SET due=?,overdue=1", [next_day(at)])?;
            audit(&tx, "system", "daily", "BACKUP_OVERDUE", "")?;
            tx.commit()?;
            return Ok(());
        }
        if blocked(&tx)? {
            return Ok(());
        }
        let s = self.snapshot()?;
        let args = Job {
            request_id: id(),
            management_generation: s["owner"].as_str().ok_or(INVALID)?.into(),
            expected_service_instance: s["instanceId"].as_str().map(String::from),
            expected_revision: self.host.summary()["configRevision"]
                .as_u64()
                .unwrap_or_default(),
            archive: None,
            confirm: None,
        };
        let Ok(job) = self.backup_job(&tx, "daily", &args) else {
            return Ok(());
        };
        let op = match reserve(
            &tx,
            "system",
            &args.request_id,
            &hash(&due.to_string()),
            "daily",
        ) {
            Err(Error("OPERATION_BUSY")) => return Ok(()),
            result => result?,
        };
        tx.execute("UPDATE backup_plan SET due=?", [next_day(at)])?;
        tx.commit()?;
        drop(db);
        let this = self.clone();
        tokio::task::spawn_blocking(move || {
            let value = this.execute(&job);
            if this.record(&op, "daily", &value).is_ok()
                && let Ok(s) = value
            {
                this.watch(&op, "daily", &s)
            }
        });
        Ok(())
    }
}
