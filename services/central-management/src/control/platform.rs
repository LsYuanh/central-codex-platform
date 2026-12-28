// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! The owner and platform administrator are distinct. A grant records a verified
//! immutable platform ID, never the local admin's session, password or token.
use super::*;

pub(super) fn invalidate(db: &Connection, admin: &str) -> Result<()> {
    db.execute(
        "DELETE FROM devices WHERE id IN (SELECT device FROM platform_grants WHERE admin=?)",
        [admin],
    )?;
    audit(db, "system", "platform-disabled", "revoked", admin)
}
#[cfg(test)]
#[test]
fn disabled_platform_identity_revokes_only_linked_browsers() {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../schema.sql")).unwrap();
    db.execute_batch(
        "INSERT INTO devices VALUES('a',x'01',NULL,1,'trusted'),('b',x'02',NULL,1,'trusted');
      INSERT INTO sessions VALUES('a','token',9999999999,'refresh',1);
      INSERT INTO platform_grants VALUES('a','stable-id',1,1)",
    )
    .unwrap();
    assert!(grant(&db, "b").is_err());
    assert_eq!(grant(&db, "a").unwrap().0, "stable-id");
    invalidate(&db, "stable-id").unwrap();
    assert!(grant(&db, "a").is_err());
    assert_eq!(auth::devices(&db).unwrap()[0]["deviceId"], "b");
    assert_eq!(
        db.query_row("SELECT count(*) FROM sessions", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
}
fn grant(db: &Connection, actor: &str) -> Result<(String, u64)> {
    db.query_row("SELECT admin,revision FROM platform_grants JOIN devices ON devices.id=device WHERE device=? AND state='trusted'",[actor],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or(Error("MAPPING_REQUIRED"))
}

impl Control {
    pub(super) fn bind_platform(&self, body: Value) -> Result<Reply> {
        let device = body["deviceId"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or(INVALID)?;
        if body == json!({"deviceId":device,"remove":true}) {
            let db = self.db.lock().map_err(|_| STORAGE)?;
            db.execute("DELETE FROM platform_grants WHERE device=?", [device])?;
            audit(&db, "local", "platform-unlink", "ok", device)?;
            return Ok(json!({"linked":false}).into());
        }
        let instance = body["instanceId"].as_str().ok_or(INVALID)?;
        let admin = body["adminId"].as_str().ok_or(INVALID)?;
        if body != json!({"deviceId":device,"instanceId":instance,"adminId":admin})
            || !self.host.supports_platform()
        {
            return Err(Error("MAPPING_UNAVAILABLE"));
        }
        let local = self
            .host
            .desktop(json!({"action":"people_status"}))
            .map_err(|e| Error(e.code))?;
        if local["instanceId"] != instance
            || local["admin"]["id"] != admin
            || local["authenticated"] != true
        {
            return Err(Error("ADMIN_AUTH_REQUIRED"));
        }
        // Recheck with the gateway, not just the cached local status.
        let list = self
            .host
            .desktop(json!({"action":"people_list","expectedInstanceId":instance}))
            .map_err(|e| Error(e.code))?;
        if !list["users"].as_array().is_some_and(|users| {
            users
                .iter()
                .any(|u| u["id"] == admin && u["role"] == "admin" && u["disabled"] == false)
        }) {
            return Err(Error("ADMIN_AUTH_REQUIRED"));
        }
        let mut db = self.db.lock().map_err(|_| STORAGE)?;
        let tx = db.transaction()?;
        if self.snapshot()?["instanceId"] != instance {
            return Err(Error("SERVICE_INSTANCE_MISMATCH"));
        }
        let revision = self
            .host
            .backup_config()
            .map_err(|e| Error(e.code))?
            .revision;
        if tx.execute("INSERT OR IGNORE INTO platform_grants SELECT id,?,?,? FROM devices WHERE id=? AND state='trusted'",params![admin,revision,now(),device])?!=1{return Err(Error("DEVICE_UNKNOWN"))}
        audit(&tx, "local", "platform-link", "ok", device)?;
        tx.commit()?;
        Ok(json!({"linked":true}).into())
    }
    pub(super) fn platform_request(
        &self,
        c: &Cookies,
        action: &str,
        mut body: Value,
    ) -> Result<Reply> {
        let mut db = self.db.lock().map_err(|_| STORAGE)?;
        let actor = auth::actor(&db, c)?;
        if !matches!(
            action,
            "status" | "list" | "create_user" | "disable_user" | "pair_code" | "revoke_device"
        ) || !body.is_object()
            || body.get("action").is_some()
        {
            return Err(INVALID);
        }
        let (admin, revision) = grant(&db, &actor)?;
        if !self.host.supports_platform()
            || self
                .host
                .backup_config()
                .map_err(|e| Error(e.code))?
                .revision
                != revision
        {
            return Err(Error("MAPPING_UNAVAILABLE"));
        }
        let s = self.snapshot()?;
        let instance = s["instanceId"]
            .as_str()
            .ok_or(Error("SERVICE_NOT_RUNNING"))?;
        if action != "status" && body["expectedInstanceId"] != instance {
            return Err(Error("SERVICE_INSTANCE_MISMATCH"));
        }
        let label = format!("people_{action}");
        body["action"] = json!(label);
        let disabled = body["userId"]
            .as_str()
            .filter(|_| action == "disable_user")
            .map(String::from);
        let op = if matches!(action, "status" | "list") {
            None
        } else {
            let req = body["requestId"].as_str().ok_or(INVALID)?;
            let tx = db.transaction()?;
            if lookup(&tx, &actor, true, req)?.is_some() {
                return Err(Error("REQUEST_ID_CONFLICT"));
            }
            let op = reserve(&tx, &actor, req, &hash(&body.to_string()), &label)?;
            tx.commit()?;
            Some(op)
        };
        drop(db);
        let result = self
            .host
            .mapped_people(&actor, &admin, instance, body)
            .map_err(|e| Error(e.code));
        let mut db = self.db.lock().map_err(|_| STORAGE)?;
        let tx = db.transaction()?;
        let code = result.as_ref().err().map(|e| e.0);
        if let Some(op) = op {
            let state = match code {
                None => "succeeded",
                Some("OUTCOME_UNKNOWN" | "PEOPLE_NETWORK_FAILED") => "needs-review",
                _ => "failed",
            };
            tx.execute(
                "UPDATE operations SET state=?,updated=?,code=?,instance=? WHERE id=?",
                params![state, now(), code, instance, op],
            )?;
            audit(&tx, &actor, &label, code.unwrap_or(state), &op)?;
        }
        if code == Some("MAPPING_DISABLED") {
            invalidate(&tx, &admin)?;
        }
        if let Some(target) = disabled
            && result.is_ok()
        {
            invalidate(&tx, &target)?;
        }
        tx.commit()?;
        // Never deliver a pairing secret to a session revoked during the call.
        if auth::actor(&db, c)? != actor || grant(&db, &actor)? != (admin, revision) {
            return Err(DENIED);
        }
        Ok(result?.into())
    }
}
