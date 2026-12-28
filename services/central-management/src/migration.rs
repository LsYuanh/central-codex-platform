// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Offline commands share the owner's OS lease. Never transfer credentials or
//! change the original data path when changing the process supervisor.
use crate::{
    archive::{self, Vault},
    store::*,
};
use central_management::{Host, config::CentralConfig};
use platform_security::central_secret_store::lock_runtime_root;
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{path::Path, sync::Mutex};

const BLOCKED: Error = Error("MIGRATION_BLOCKED");
const STALE: Error = Error("MIGRATION_CHANGED");
pub fn status(db: &Connection) -> Result<Value> {
    Ok(db
        .query_row("SELECT archive,phase FROM migration", [], |r| {
            Ok(json!({
                "archive":r.get::<_,String>(0)?,"phase":r.get::<_,String>(1)?
            }))
        })
        .optional()?
        .unwrap_or(Value::Null))
}
pub fn permit(db: &Connection, action: &str) -> Result<()> {
    if matches!(action, "stop" | "drill") {
        return Ok(());
    }
    match status(db)?["phase"].as_str() {
        Some("prepared" | "aborted") => Err(BLOCKED),
        Some("ready") if action != "start" => Err(BLOCKED),
        _ => Ok(()),
    }
}
fn fingerprint(cfg: &CentralConfig, host: &Host) -> Result<String> {
    let v = host.versions();
    if v["pending"] != false {
        return Err(STALE);
    }
    let digest = archive::digest(Path::new(&cfg.data_directory))?;
    Ok(hash(
        &json!([cfg, v["selected"], v["sequence"], digest]).to_string(),
    ))
}
fn verify(db: &Connection, host: &Host, cfg: &CentralConfig) -> Result<()> {
    let expected: String = db.query_row("SELECT fingerprint FROM migration", [], |r| r.get(0))?;
    if fingerprint(cfg, host)? != expected {
        return Err(STALE);
    }
    Ok(())
}
pub fn admit(db: &Mutex<Connection>, host: &Host, account: &str) -> Result<()> {
    let mut db = db.lock().map_err(|_| STORAGE)?;
    if status(&db)?["phase"] != "ready" {
        return permit(&db, "start");
    }
    let cfg = host.backup_config().map_err(|e| Error(e.code))?;
    let _lease = lock_runtime_root(Path::new(&cfg.data_directory)).map_err(|_| BLOCKED)?;
    verify(&db, host, &cfg)?;
    host.verify_migration(account).map_err(|e| Error(e.code))?;
    // A crash after this commit must be treated as possible new writes.
    let tx = db.transaction()?;
    if tx.execute(
        "UPDATE migration SET phase='opened' WHERE phase='ready' AND profile=?",
        [hash(account)],
    )? != 1
    {
        return Err(STALE);
    }
    audit(&tx, "local", "migration", "start-reserved", "")?;
    tx.commit()?;
    Ok(())
}
pub fn run(
    root: &Path,
    host: Host,
    mode: &str,
    confirm: Option<&str>,
    profile: Option<String>,
) -> Result<Value> {
    let db = open(root)?;
    let state = status(&db)?;
    let phase = state["phase"].as_str();
    let review: Option<String> = db
        .query_row("SELECT phase FROM restore_review", [], |r| r.get(0))
        .optional()?;
    let pending = host.versions();
    if mode == "rescue-status" {
        return Ok(json!({"migration":state,"restore":review,"update":pending,
          "unresolved":db.query_row("SELECT count(*) FROM operations WHERE state IN ('running','waiting','needs-review')",[],|r|r.get::<_,i64>(0))?}));
    }
    if review.as_deref().is_some_and(|p| p != "review") {
        return Err(BLOCKED);
    }
    if mode == "rescue-update" {
        permit(&db, mode)?;
        let checkpoint = confirm.ok_or(INVALID)?;
        audit(&db, "local", mode, "requested", "")?;
        host.rescue_pending(checkpoint).map_err(|e| Error(e.code))?;
        audit(&db, "local", mode, "recovered", checkpoint)?;
        return Ok(json!({"recovered":true,"manualStart":true}));
    }
    if pending["pending"] != false
        || db.query_row(
            "SELECT EXISTS(SELECT 1 FROM operations WHERE state IN ('running','waiting'))",
            [],
            |r| r.get::<_, bool>(0),
        )?
    {
        return Err(BLOCKED);
    }
    let cfg = host.backup_config().map_err(|e| Error(e.code))?;
    let data = Path::new(&cfg.data_directory);
    let profile = profile.or(db
        .query_row("SELECT account FROM launch_profile", [], |r| r.get(0))
        .optional()?);
    let check = || -> Result<String> {
        let account = profile.as_deref().ok_or(Error("PROFILE_UNAVAILABLE"))?;
        host.verify_migration(account).map_err(|e| Error(e.code))?;
        Ok(hash(account))
    };
    let db = Mutex::new(db);
    if mode == "migration-prepare" && matches!(phase, None | Some("aborted")) {
        let vault = Vault::acquire(&db, root, data)?;
        let (id, _lease) = vault.capture(&db, "migration", &cfg, pending)?;
        let mut db = db.lock().map_err(|_| STORAGE)?;
        let key: String = db.query_row("SELECT key_ref FROM archives WHERE id=?", [&id], |r| {
            r.get(0)
        })?;
        vault.drill(&id, &key)?;
        let tx = db.transaction()?;
        tx.execute(
            "UPDATE archives SET drilled=? WHERE id=?",
            params![now(), id],
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO migration VALUES(1,?,?,'prepared',NULL)",
            params![id, fingerprint(&cfg, &host)?],
        )?;
        audit(&tx, "local", mode, "prepared", &id)?;
        tx.commit()?;
        return status(&db);
    }
    let _lease = lock_runtime_root(data).map_err(|_| BLOCKED)?;
    let vault = if mode == "migration-commit" {
        Some(Vault::acquire(&db, root, data)?)
    } else {
        None
    };
    let mut db = db.into_inner().map_err(|_| STORAGE)?;
    if mode == "migration-check" {
        check()?;
        if matches!(phase, Some("prepared" | "ready")) {
            verify(&db, &host, &cfg)?
        }
        return Ok(
            json!({"revision":cfg.revision,"identity":host.account_source(profile.as_deref().ok_or(BLOCKED)?).map_err(|e|Error(e.code))?,"migration":state,"remoteVerified":false}),
        );
    }
    if !matches!(phase, Some("prepared" | "ready")) {
        return Err(BLOCKED);
    }
    verify(&db, &host, &cfg)?;
    if mode == "migration-prepare" {
        return Ok(state);
    }
    let archive = confirm.filter(|id| state["archive"] == *id).ok_or(STALE)?;
    let tx = db.transaction()?;
    match mode {
        "migration-abort" => {
            tx.execute_batch("DELETE FROM sessions; DELETE FROM challenges; DELETE FROM devices; UPDATE migration SET phase='aborted',profile=NULL;")?;
        }
        "migration-commit" => {
            let profile = check()?;
            let key: String = tx.query_row(
                "SELECT key_ref FROM archives WHERE id=? AND invalid=0 AND drilled IS NOT NULL",
                [archive],
                |r| r.get(0),
            )?;
            vault.ok_or(BLOCKED)?.drill(archive, &key)?;
            tx.execute("UPDATE migration SET phase='ready',profile=?", [profile])?;
        }
        _ => return Err(INVALID),
    }
    audit(&tx, "local", mode, "ok", archive)?;
    tx.commit()?;
    status(&db)
}
