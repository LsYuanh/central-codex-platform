// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Fixed cardinality, private metrics store. Absence of a probe is never recovery evidence.
#[cfg(test)]
mod tests;
use crate::store::*;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    time::Instant,
};
use sysinfo::{Networks, Pid, ProcessRefreshKind, ProcessesToUpdate, System};

// Ask the OS about the directory directly. Extended Windows paths and
// mounted subdirectories can't reliably be matched to a list of drive letters.
#[cfg(windows)]
pub(crate) fn free_bytes(root: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = root.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // SAFETY: NUL-terminated path and valid output storage for this call.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(free)
}
#[cfg(unix)]
pub(crate) fn free_bytes(root: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(root.as_os_str().as_bytes()).ok()?;
    let mut out = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: statvfs initializes the output only on success.
    let stat = unsafe {
        if libc::statvfs(path.as_ptr(), out.as_mut_ptr()) != 0 {
            return None;
        }
        out.assume_init()
    };
    Some((stat.f_bavail as u64).saturating_mul(stat.f_frsize as u64))
}
pub struct Machine {
    root: PathBuf,
    system: System,
    networks: Networks,
    previous: Option<Instant>,
    tree: Option<String>,
}
impl Machine {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            system: System::new(),
            networks: Networks::new(),
            previous: None,
            tree: None,
        }
    }
    fn tree_sample(&mut self, instance: &str, pid: u32) -> Option<Value> {
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
        let root = Pid::from_u32(pid);
        self.system.process(root)?;
        let mut children = HashMap::<Pid, Vec<Pid>>::new();
        for (&id, p) in self.system.processes() {
            if let Some(parent) = p.parent()
                && self
                    .system
                    .process(parent)
                    .is_some_and(|v| v.start_time() <= p.start_time())
            {
                children.entry(parent).or_default().push(id);
            }
        }
        // Best-effort resource attribution only. Native job/guardian evidence
        // remains the sole authority for process cleanup and restart.
        let mut stack = vec![root];
        let mut seen = std::collections::HashSet::new();
        let (mut bytes, mut cpu) = (0u64, 0f32);
        while let Some(id) = stack.pop() {
            if !seen.insert(id) {
                continue;
            }
            let p = self.system.process(id)?;
            bytes = bytes.saturating_add(p.memory());
            cpu += p.cpu_usage();
            if let Some(ids) = children.remove(&id) {
                stack.extend(ids);
            }
        }
        let continuous = self.tree.as_deref() == Some(instance);
        let cores = self.system.cpus().len();
        Some(
            json!({"instance":instance,"count":seen.len(),"bytes":bytes,"cpu":(continuous&&cores>0).then(||(cpu/cores as f32*10.).round()/10.)}),
        )
    }
    pub fn sample(&mut self, root: Option<(String, u32)>) -> Value {
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        self.networks.refresh(true);
        let disk = free_bytes(&self.root);
        let elapsed = self
            .previous
            .replace(Instant::now())
            .map(|t| t.elapsed().as_secs_f64())
            .filter(|v| *v > 0.5);
        let net = self
            .networks
            .values()
            .map(|n| n.received() + n.transmitted())
            .sum::<u64>();
        let mem = self.system.total_memory();
        let tree = root
            .as_ref()
            .and_then(|(instance, pid)| self.tree_sample(instance, *pid));
        self.tree = root.map(|(instance, _)| instance);
        json!({"at":now(),"cpu":elapsed.filter(|_| !self.system.cpus().is_empty()).map(|_|self.system.global_cpu_usage().round() as u32),
        "tree":tree,"cores":self.system.cpus().len(),"memory":(mem>0).then(||self.system.used_memory()*100/mem),
        "totalBytes":mem,"freeBytes":disk,
        "network":elapsed.filter(|_|!self.networks.is_empty()).map(|t|(net as f64/t) as u64)})
    }
}

pub fn fresh(s: &Value, at: i64) -> bool {
    s["business"] == "running"
        && s["metrics"]["observedAt"]
            .as_i64()
            .is_some_and(|v| (0..=10000).contains(&(at * 1000 + 999 - v)))
}

pub struct Monitor {
    db: Option<Connection>,
    pub degraded: bool,
    pub machine: Value,
    pub dependencies: Value,
    pub sequence: u64,
    events: VecDeque<Value>,
    high: HashMap<&'static str, i64>,
    last: i64,
    gateway_sample: Value,
    host_sample: Value,
    pub dependency_at: i64,
    instance: Value,
    since: i64,
    previous: Value,
}
impl Monitor {
    pub fn open(root: &Path) -> Self {
        let db = private_db(root, "metrics.sqlite")
            .and_then(|db| {
                db.execute_batch(include_str!("metrics.sql"))?;
                Ok(db)
            })
            .ok();
        Self::new(db)
    }
    fn new(db: Option<Connection>) -> Self {
        Self {
            degraded: db.is_none(),
            db,
            machine: Value::Null,
            dependencies: Value::Null,
            sequence: 0,
            events: VecDeque::new(),
            high: HashMap::new(),
            last: 0,
            gateway_sample: Value::Null,
            host_sample: Value::Null,
            dependency_at: 0,
            instance: Value::Null,
            since: 0,
            previous: Value::Null,
        }
    }
    pub fn event(&self, cursor: &str) -> Option<Value> {
        let last = self.events.back()?;
        let seq = cursor
            .split_once('.')
            .filter(|(owner, _)| last["managementGeneration"] == *owner)
            .and_then(|(_, s)| s.parse::<u64>().ok());
        if seq == Some(self.sequence) {
            return None;
        }
        if let Some(n) = seq.and_then(|v| v.checked_add(1))
            && let Some(v) = self.events.iter().find(|v| v["sequence"] == n)
        {
            return Some(v.clone());
        }
        let mut v = last.clone();
        v["type"] = json!("reset");
        Some(v)
    }
    pub fn publish(&mut self, s: &Value, recovery: &Value, at: i64) {
        self.sequence += 1;
        let key = json!([
            s["instanceId"],
            s["business"],
            s["failureCode"],
            self.degraded,
            recovery["reason"]
        ]);
        let kind = if key != self.previous {
            "reset"
        } else {
            "sample"
        };
        self.previous = key;
        if self.events.len() >= 64 {
            self.events.pop_front();
        }
        self.events.push_back(json!({"sequence":self.sequence,"managementGeneration":s["owner"],
          "observedAt":at,"instanceId":s["instanceId"],"type":kind,"payload":{"business":s["business"]}}));
    }
    pub fn history(&self, range: &str, at: i64) -> Result<Value> {
        let (step, span) = match range {
            "1h" => (5, 3600),
            "24h" => (60, 86400),
            "7d" => (60, 604800),
            "30d" => (3600, 2592000),
            _ => return Err(INVALID),
        };
        let db = self.db.as_ref().ok_or(STORAGE)?;
        // Downsample the seven day display to one point every ten minutes.
        let grouping = if range == "7d" { 600 } else { step };
        let mut q=db.prepare("SELECT sample,max(at) FROM history WHERE step=? AND at BETWEEN ? AND ? GROUP BY at/? ORDER BY max(at) LIMIT 1500")?;
        let mut points = Vec::new();
        for row in q.query_map(params![step, at - span, at, grouping], |r| {
            r.get::<_, String>(0)
        })? {
            points.push(serde_json::from_str::<Value>(&row?).map_err(|_| STORAGE)?);
        }
        Ok(json!({"step":grouping,"end":at,"points":points}))
    }
    pub fn alerts(&self) -> Result<Value> {
        rows(self.db.as_ref().ok_or(STORAGE)?,
         "SELECT id,code,severity,first,last,occurrences,ack,acknowledged,resolved,evidence FROM incidents
          ORDER BY resolved IS NULL DESC,ack IS NULL DESC,severity DESC,last DESC LIMIT 100",[],|r|{
          let evidence:String=r.get(9)?;
          Ok(json!({"id":r.get::<_,String>(0)?,"code":r.get::<_,String>(1)?,"severity":r.get::<_,u8>(2)?,
           "first":r.get::<_,i64>(3)?,"last":r.get::<_,i64>(4)?,"occurrences":r.get::<_,i64>(5)?,
           "ack":r.get::<_,Option<String>>(6)?,"acknowledged":r.get::<_,Option<i64>>(7)?,
           "resolved":r.get::<_,Option<i64>>(8)?,"evidence":serde_json::from_str::<Value>(&evidence).unwrap_or_default()}))
        })
    }
    pub fn acknowledge(&self, alert: &str, actor: &str) -> Result<Value> {
        let db = self.db.as_ref().ok_or(STORAGE)?;
        db.execute("UPDATE incidents SET ack=?,acknowledged=? WHERE id=? AND ack IS NULL AND resolved IS NULL",params![actor,now(),alert])?;
        let owner = db
            .query_row(
                "SELECT ack FROM incidents WHERE id=? AND resolved IS NULL",
                [alert],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        if owner.as_deref() != Some(actor) {
            return Err(Error("ALERT_CHANGED"));
        }
        Ok(json!({"ack":actor}))
    }
    pub fn collect(&mut self, s: &Value, recovery: &Value, at: i64) -> Result<()> {
        if self.instance != s["instanceId"] || self.since == 0 {
            self.since = at;
            self.instance = s["instanceId"].clone();
        }
        let running = s["business"] == "running";
        let stopped = s["business"] == "stopped" && s["cleanupVerified"] == true;
        let valid = fresh(s, at);
        let m = if valid { &s["metrics"] } else { &Value::Null };
        let w = &m["workload"];
        let ops = &m["operations"];
        let host = &self.machine;
        // Three fresh samples means three different observations, not three
        // reads of a cached host or gateway frame.
        let sample = json!([s["instanceId"], m["observedAt"]]);
        let duplicate = valid && self.gateway_sample == sample;
        self.gateway_sample = sample;
        let same_host = host["at"].is_number() && self.host_sample == host["at"];
        self.host_sample = host["at"].clone();
        let mut probes = Vec::new();
        let mut rule = |code: &'static str, level: u8, condition: Option<bool>| {
            probes.push((code, level, condition))
        };
        rule(
            "SERVICE_FAULT",
            3,
            (s["business"] == "failed" || s["failureCode"].is_string())
                .then_some(true)
                .or_else(|| (stopped || valid).then_some(false)),
        );
        rule("BACKUP_OVERDUE", 2, recovery["backupOverdue"].as_bool());
        rule("BACKUP_FAILED", 3, recovery["backupFailed"].as_bool());
        rule("RECOVERY_LOCKED", 3, recovery["locked"].as_bool());
        rule(
            "METRICS_STALE",
            2,
            (stopped || running && at - self.since >= 10).then_some(running && !valid),
        );
        rule(
            "QUEUE_DELAY",
            2,
            w["oldestWaitMs"].as_u64().map(|v| v > 60000),
        );
        rule(
            "TURN_UNKNOWN",
            3,
            w["unconfirmedTurns"].as_u64().map(|v| v > 0),
        );
        rule(
            "STORAGE_UNSAFE",
            3,
            w["storageHealthy"].as_bool().map(|v| !v),
        );
        rule(
            "MODEL_FAILURES",
            2,
            ops["requests"]
                .as_u64()
                .filter(|n| *n >= 20)
                .map(|n| ops["failures"].as_u64().unwrap_or(0) * 20 > n),
        );
        for code in [
            "WORKER_START_FAILED",
            "WORKER_EXIT",
            "WORKER_LAUNCHER_CHANGED",
            "WORKER_CLEANUP_UNVERIFIED",
        ] {
            rule(
                code,
                3,
                ops.as_object()
                    .map(|_| ops["workerFault"] == code)
                    .filter(|b| *b || ops["workerFault"].is_null()),
            );
        }
        rule(
            "DRAIN_TIMEOUT",
            2,
            recovery["maintenance"]
                .as_i64()
                .map(|start| at - start >= 300 && ops["idle"] != true)
                .or_else(|| (stopped || ops["maintenance"] == false).then_some(false)),
        );
        let dep = &self.dependencies;
        let days = dep["certificateExpiry"]
            .as_i64()
            .map(|v| (v / 1000 - at) / 86400);
        rule(
            "CERTIFICATE_EXPIRING",
            match days {
                Some(d) if d <= 7 => 3,
                Some(d) if d <= 14 => 2,
                _ => 1,
            },
            days.map(|v| v <= 30),
        );
        rule(
            "CERTIFICATE_INVALID",
            3,
            dep["certificateError"]
                .as_str()
                .map(|e| e.starts_with("TLS_"))
                .or_else(|| days.map(|_| false)),
        );
        rule(
            "MODEL_AUTH",
            3,
            dep["renewal"].as_str().map(|v| {
                matches!(
                    v,
                    "reauth-required" | "unavailable" | "snapshot" | "retrying"
                )
            }),
        );
        let free = host["freeBytes"].as_u64();
        rule("DISK_LOW", 3, free.map(|v| v < 5 * 1024 * 1024 * 1024));
        if !(0..=10).contains(&(at - self.last)) {
            self.high.clear();
        }
        for (key, code) in [("cpu", "CPU_HIGH"), ("memory", "MEMORY_HIGH")] {
            let hot = host[key].as_u64().map(|v| v >= 90);
            if hot != Some(true) {
                self.high.remove(key);
            }
            rule(
                code,
                2,
                hot.map(|v| v && at - *self.high.entry(key).or_insert(at) >= 300),
            );
        }
        let gap = at - self.last > 10 || at < self.last;
        let previous = self.last;
        self.last = at;
        if free.is_some_and(|v| v < 1024 * 1024 * 1024) {
            return Err(STORAGE);
        }
        let db = self.db.as_mut().ok_or(STORAGE)?;
        let tx = db.transaction()?;
        if gap {
            tx.execute("UPDATE incidents SET healthy=0 WHERE resolved IS NULL", [])?;
        }
        let evidence = json!({"instance":s["instanceId"],"generation":s["generation"],"failure":s["failureCode"],
            "state":s["business"],"age":s["metrics"]["observedAt"].as_i64().map(|v|at-v/1000),
            "workload":w,"operations":ops,"host":host,"checks":dep,"recovery":recovery["reason"]});
        for (code, level, condition) in probes {
            if duplicate
                && matches!(
                    code,
                    "QUEUE_DELAY"
                        | "TURN_UNKNOWN"
                        | "STORAGE_UNSAFE"
                        | "MODEL_FAILURES"
                        | "METRICS_STALE"
                        | "DRAIN_TIMEOUT"
                )
                || duplicate && code.starts_with("WORKER_")
                || same_host && matches!(code, "MEMORY_HIGH" | "CPU_HIGH" | "DISK_LOW")
                || self.dependency_at != at
                    && matches!(
                        code,
                        "MODEL_AUTH" | "CERTIFICATE_EXPIRING" | "CERTIFICATE_INVALID"
                    )
            {
                continue;
            }
            match condition {
                Some(true) => {
                    tx.execute("INSERT INTO incidents VALUES(?,?,?,?,?,1,0,NULL,NULL,NULL,?)
                    ON CONFLICT(code) WHERE resolved IS NULL DO UPDATE SET
                    last=excluded.last, severity=excluded.severity, healthy=0, evidence=excluded.evidence,
                    occurrences=occurrences+(healthy>0),
                    ack=CASE WHEN severity<excluded.severity THEN NULL ELSE ack END,
                    acknowledged=CASE WHEN severity<excluded.severity THEN NULL ELSE acknowledged END",
                    params![id(),code,level,at,at,evidence.to_string()])?;
                }
                Some(false) => {
                    tx.execute("UPDATE incidents SET healthy=healthy+1,resolved=CASE WHEN healthy>=2 THEN ? END WHERE code=? AND resolved IS NULL",params![at,code])?;
                }
                None => {
                    tx.execute("UPDATE incidents SET healthy=0 WHERE code=? AND resolved IS NULL AND healthy>0",[code])?;
                }
            }
        }
        if gap || at / 5 != previous / 5 {
            let tree = if running && host["tree"]["instance"] == s["instanceId"] {
                &host["tree"]
            } else {
                &Value::Null
            };
            let sample=json!({"treeCpu":tree["cpu"],"treeBytes":tree["bytes"],"at":at,"cpu":host["cpu"],"memory":host["memory"],"free":host["freeBytes"],"network":host["network"],
             "instance":s["instanceId"],"devices":m["onlineDevices"],"tasks":m["activeTurns"],"workers":m["workers"],
             "requests":ops["requests"],"failures":ops["failures"],"p95":ops["endP95"]}).to_string();
            for (step, keep) in [(5, 86400), (60, 604800), (3600, 2592000)] {
                tx.execute(
                    "DELETE FROM history WHERE step=? AND at<?",
                    params![step, at - keep],
                )?;
                tx.execute(
                    "INSERT OR REPLACE INTO history VALUES(?,?,?)",
                    params![step, at - at % step, sample],
                )?;
            }
            tx.execute("DELETE FROM incidents WHERE id IN (SELECT id FROM incidents WHERE resolved IS NOT NULL ORDER BY resolved DESC LIMIT -1 OFFSET 1000)",[])?;
        }
        tx.commit()?;
        Ok(())
    }
}
