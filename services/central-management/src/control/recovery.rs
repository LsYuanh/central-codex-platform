// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Crash recovery is an ordinary serialized start, never a replay of a user operation.
#[cfg(test)]
mod tests;
use super::*;
use crate::monitor::{Machine, fresh};

pub(super) fn status(db: &Connection, at: i64) -> Result<Value> {
    Ok(db.query_row("SELECT enabled,locked,due,reason,maintenance,instance,eligible,
      (SELECT count(*) FROM attempts WHERE at>?) FROM recovery",[at-600],|r|Ok(json!({
        "enabled":r.get::<_,bool>(0)?,"locked":r.get::<_,bool>(1)?,"due":r.get::<_,Option<i64>>(2)?,
        "reason":r.get::<_,Option<String>>(3)?,"maintenance":r.get::<_,Option<i64>>(4)?,
        "instance":r.get::<_,Option<String>>(5)?,"eligible":r.get::<_,Option<i64>>(6)?,
        "attempts":r.get::<_,i64>(7)?
    })))?)
}
fn inhibit(db: &Connection, reason: &str) -> Result<()> {
    db.execute(
        "UPDATE recovery SET op=NULL,instance=NULL,eligible=NULL,due=NULL,reason=?",
        [reason],
    )?;
    Ok(())
}
pub(super) fn prepare(db: &Connection, op: &str, revision: u64, account: &str) -> Result<()> {
    db.execute("UPDATE recovery SET op=?,revision=?,account=?,instance=NULL,eligible=NULL,due=NULL,maintenance=NULL,reason='START_PENDING'",params![op,revision,account])?;
    Ok(())
}
pub(super) fn completed(
    db: &Connection,
    op: &str,
    state: &str,
    instance: Option<&str>,
) -> Result<()> {
    if state == "succeeded" && instance.is_some() {
        db.execute(
            "UPDATE recovery SET instance=?,reason='AWAITING_SAMPLE' WHERE op=?",
            params![instance, op],
        )?;
    } else if state != "waiting" {
        db.execute("UPDATE recovery SET op=NULL,instance=NULL,eligible=NULL,due=NULL,reason='START_UNVERIFIED' WHERE op=?",[op])?;
    }
    Ok(())
}
pub(super) fn policy(db: &Connection, actor: &str, mode: &str, s: &Value) -> Result<Value> {
    let current = status(db, now())?;
    match mode {
        "cancel" if current["due"].is_number() => inhibit(db, "CANCELLED")?,
        "unlock" if current["locked"] == true && s["cleanupVerified"] == true => {
            // Clearing the lock permits a manual start. It cannot erase the rolling budget.
            inhibit(db, "MANUAL_REQUIRED")?;
            db.execute("UPDATE recovery SET locked=0", [])?;
        }
        "disable" | "enable" => {
            db.execute(
                "UPDATE recovery SET enabled=?,due=NULL,eligible=NULL,reason=?",
                params![
                    mode == "enable",
                    if mode == "enable" {
                        "MANUAL_REQUIRED"
                    } else {
                        "DISABLED"
                    }
                ],
            )?;
        }
        _ => return Err(Error("RECOVERY_STATE_CHANGED")),
    }
    audit(db, actor, "recovery-policy", mode, "")?;
    status(db, now())
}

fn plan(
    db: &Connection,
    s: &Value,
    profile: Option<&str>,
    healthy: bool,
    at: i64,
    jitter: i64,
) -> Result<Option<(String, Value)>> {
    let st = status(db, at)?;
    if st["enabled"] != true || st["locked"] == true || st["instance"].is_null() {
        return Ok(None);
    }
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM operations WHERE state IN ('running','waiting'))",
        [],
        |r| r.get::<_, bool>(0),
    )? {
        return Ok(None);
    }
    let (account, revision): (String, u64) =
        db.query_row("SELECT account,revision FROM recovery", [], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })?;
    if s["instanceId"] != st["instance"] || profile != Some(&account) || !healthy {
        inhibit(db, "CHECK_REQUIRED")?;
        audit(db, "system", "recovery", "CHECK_REQUIRED", "")?;
        return Ok(None);
    }
    let m = &s["metrics"];
    let ops = &m["operations"];
    let w = &m["workload"];
    if s["business"] == "running" {
        if !st["maintenance"].is_null() {
            return Ok(None);
        }
        if fresh(s, at)
            && (w["storageHealthy"] == false
                || matches!(
                    ops["workerFault"].as_str(),
                    Some("WORKER_LAUNCHER_CHANGED" | "WORKER_CLEANUP_UNVERIFIED")
                ))
        {
            inhibit(db, "SAFETY_BLOCK")?;
            audit(db, "system", "recovery", "SAFETY_BLOCK", "")?;
            return Ok(None);
        }
        let safe = fresh(s, at)
            && ops["maintenance"] == false
            && w["storageHealthy"] == true
            && w["unconfirmedTurns"] == 0
            && w["deviceOperations"] == 0
            && w["waitingApprovals"] == 0
            && m["activeTurns"] == 0
            && ops["idle"] == true
            && s["failureCode"].is_null();
        db.execute(
            "UPDATE recovery SET eligible=?,reason=? WHERE eligible IS NOT ? OR reason IS NOT ?",
            params![
                safe.then(|| m["observedAt"].as_i64().unwrap() / 1000),
                if safe { "ARMED" } else { "CHECK_REQUIRED" },
                safe.then(|| m["observedAt"].as_i64().unwrap() / 1000),
                if safe { "ARMED" } else { "CHECK_REQUIRED" }
            ],
        )?;
        return Ok(None);
    }
    // A clean exit with a lost acknowledgement, a failed package check, or a
    // controller timeout is not sufficient. Require verified child-tree cleanup.
    let due = st["due"].as_i64();
    if s["business"] != "failed"
        || s["failureCode"] != "SERVICE_PROCESS_CRASH"
        || s["cleanupVerified"] != true
        || s["forcedStop"] != false
        || !st["maintenance"].is_null()
        || due.is_none()
            && !st["eligible"]
                .as_i64()
                .is_some_and(|t| (0..=10).contains(&(at - t)))
    {
        inhibit(db, "MANUAL_REQUIRED")?;
        audit(db, "system", "recovery", "MANUAL_REQUIRED", "")?;
        return Ok(None);
    }
    let count = st["attempts"].as_u64().ok_or(STORAGE)? as usize;
    if count >= 3 {
        inhibit(db, "BUDGET_EXHAUSTED")?;
        db.execute("UPDATE recovery SET locked=1", [])?;
        audit(db, "system", "recovery", "BUDGET_EXHAUSTED", "")?;
        return Ok(None);
    }
    let Some(due) = due else {
        db.execute(
            "UPDATE recovery SET due=?,reason='BACKOFF'",
            [at + [5, 20, 60][count] + jitter],
        )?;
        audit(
            db,
            "system",
            "recovery",
            "BACKOFF",
            s["instanceId"].as_str().unwrap_or(""),
        )?;
        return Ok(None);
    };
    if at < due {
        return Ok(None);
    }
    if at - due > 10 {
        inhibit(db, "MANUAL_REQUIRED")?;
        audit(db, "system", "recovery", "MISSED_DEADLINE", "")?;
        return Ok(None);
    }
    let op = reserve(db, "system", &id(), &id(), "recover")?;
    db.execute("DELETE FROM attempts WHERE at<=?", [at - 600])?;
    db.execute("INSERT INTO attempts VALUES(?,?)", params![op, at])?;
    prepare(db, &op, revision, &account)?;
    Ok(Some((
        op.clone(),
        json!({"command":"start","owner":s["owner"],"requestId":op,
        "expectedRevision":revision,"accountId":account}),
    )))
}

impl Control {
    pub async fn supervise(self: Arc<Self>, root: std::path::PathBuf) {
        let mut machine = Machine::new(root);
        let mut i = 0;
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            let this = self.clone();
            let result = tokio::task::spawn_blocking(move || {
                if this.tick(&mut machine, i).is_err() {
                    if let Ok(mut m) = this.monitor.lock() {
                        m.degraded = true
                    }
                }
                machine
            })
            .await;
            let Ok(next) = result else { return };
            machine = next;
            i = (i + 1) % 30;
        }
    }
    fn tick(self: &Arc<Self>, machine: &mut Machine, i: u32) -> Result<()> {
        let host = if i % 3 == 0 {
            Some(machine.sample(self.host.sampling_root()))
        } else {
            None
        };
        let refresh = {
            let db = self.db.lock().map_err(|_| STORAGE)?;
            let state = status(&db, now())?;
            state["reason"] == "AWAITING_SAMPLE"
                || state["due"].as_i64().is_some_and(|due| due <= now())
        };
        let deps = if i == 0 || refresh {
            let p = {
                let db = self.db.lock().map_err(|_| STORAGE)?;
                self.profile(&db)?
            };
            Some(self.host.dependencies(p.as_deref()))
        } else {
            None
        };
        let mut db = self.db.lock().map_err(|_| STORAGE)?;
        let tx = db.transaction()?;
        // Retain the raw instance here for matching a confirmed exit.
        let s = self.native(&json!({"command":"status"}))?;
        let at = now();
        let mut log = self.monitor.lock().map_err(|_| STORAGE)?;
        if let Some(v) = host {
            log.machine = v;
        }
        if let Some(v) = deps {
            log.dependencies = v;
            log.dependency_at = at;
        }
        let can_start = !log.degraded
            && (0..=65).contains(&(at - log.dependency_at))
            && log.machine["freeBytes"]
                .as_u64()
                .is_some_and(|v| v >= 1024 * 1024 * 1024)
            && log.dependencies["renewal"] == "ready"
            && log.dependencies["certificateExpiry"]
                .as_i64()
                .is_some_and(|v| v > at * 1000);
        let task = plan(
            &tx,
            &s,
            self.profile(&tx)?.as_deref(),
            can_start,
            at,
            rand::random::<u8>() as i64 % 3,
        )?;
        let mut recovery = status(&tx, at)?;
        let (overdue, failed) = tx
            .query_row("SELECT overdue,failed FROM backup_plan", [], |r| {
                Ok((r.get::<_, bool>(0)?, r.get::<_, bool>(1)?))
            })
            .optional()?
            .unwrap_or_default();
        recovery["backupOverdue"] = json!(overdue);
        recovery["backupFailed"] = json!(failed);
        log.degraded = log.collect(&s, &recovery, at).is_err();
        log.publish(&s, &recovery, at);
        if task.is_some() && log.degraded {
            return Err(STORAGE);
        }
        tx.commit()?;
        drop(log);
        drop(db);
        if task.is_none() && i % 5 == 0 {
            self.daily(at)?;
        }
        if let Some((op, data)) = task {
            let owner = self.clone();
            tokio::task::spawn_blocking(move || {
                let value = owner.execute(&data);
                if owner.record(&op, "recover", &value).is_ok()
                    && let Ok(s) = value
                {
                    owner.watch(&op, "recover", &s)
                }
            });
        }
        Ok(())
    }
}
