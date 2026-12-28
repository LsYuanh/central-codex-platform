// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Only public error codes leave the control plane. Never serialize DB errors.
use argon2::{Argon2, PasswordHasher, password_hash::SaltString};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use platform_security::central_secret_store as private;
use rand::{RngCore, rngs::OsRng};
use rusqlite::{Connection, params};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use zeroize::Zeroize;

#[derive(Debug)]
pub struct Error(pub &'static str);
pub type Result<T> = std::result::Result<T, Error>;
pub const INVALID: Error = Error("MANAGEMENT_REQUEST_INVALID");
pub const STORAGE: Error = Error("MANAGEMENT_STORAGE_UNAVAILABLE");
pub const DENIED: Error = Error("AUTH_REQUIRED");
impl From<rusqlite::Error> for Error {
    fn from(_: rusqlite::Error) -> Self {
        STORAGE
    }
}
pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}
pub fn token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    B64.encode(bytes)
}
pub fn id() -> String {
    format!("{:032x}", rand::random::<u128>())
}
pub fn hash(value: &str) -> String {
    B64.encode(Sha256::digest(value))
}
pub fn valid_id(v: &str) -> bool {
    (1..=64).contains(&v.len())
        && v.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}
pub fn parse<T: serde::de::DeserializeOwned>(data: Value) -> Result<T> {
    serde_json::from_value(data).map_err(|_| INVALID)
}

pub fn open(root: &Path) -> Result<Connection> {
    let db = private_db(root, "control.sqlite")?;
    db.execute_batch(include_str!("schema.sql"))?;
    Ok(db)
}
pub fn private_db(root: &Path, name: &str) -> Result<Connection> {
    let path = root.join("management-owner-v1").join(name);
    private::prepare_private_database(&path).map_err(|_| STORAGE)?;
    for suffix in ["sqlite-journal", "sqlite-wal", "sqlite-shm"] {
        match path.with_extension(suffix).symlink_metadata() {
            Ok(m) if m.is_file() => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            _ => return Err(STORAGE),
        }
    }
    let db = Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    db.busy_timeout(std::time::Duration::from_millis(500))?;
    Ok(db)
}
pub fn audit(db: &Connection, actor: &str, action: &str, result: &str, target: &str) -> Result<()> {
    db.execute(
        "INSERT INTO audit(at,actor,action,result,target) VALUES(?,?,?,?,?)",
        params![now(), actor, action, result, target],
    )?;
    db.execute(
        "DELETE FROM audit WHERE seq <= last_insert_rowid()-10000",
        [],
    )?;
    Ok(())
}
pub fn rows(
    db: &Connection,
    sql: &str,
    bind: impl rusqlite::Params,
    map: impl FnMut(&rusqlite::Row) -> rusqlite::Result<Value>,
) -> Result<Value> {
    let mut query = db.prepare(sql)?;
    let records = query
        .query_map(bind, map)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(json!(records))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Owner {
    password: String,
}
impl Drop for Owner {
    fn drop(&mut self) {
        self.password.zeroize()
    }
}

// This is deliberately offline. Acquiring the same OS lease as Host excludes
// resets behind an active server, even if a local IPC endpoint were spoofed.
pub fn provision(root: &Path, mode: &str, bytes: &[u8]) -> Result<()> {
    let root = central_management::config::resource_root(root, true).map_err(|_| STORAGE)?;
    let _lease = private::lock_runtime_root(&root.join("management-owner-v1"))
        .map_err(|_| Error("MANAGEMENT_LOCK_UNAVAILABLE"))?;
    let mut db = open(&root)?;
    let tx = db.transaction()?;
    update_owner(&tx, mode, bytes)?;
    tx.commit()?;
    Ok(())
}
// A verified local app may initialize an empty store, never reset or
// reactivate an owner. Recovery still requires the offline OS lease.
pub fn initialize_owner(tx: &Connection, body: Value) -> Result<()> {
    let data = zeroize::Zeroizing::new(serde_json::to_vec(&body).map_err(|_| INVALID)?);
    update_owner(tx, "owner-init", &data)
}
fn update_owner(tx: &Connection, mode: &str, bytes: &[u8]) -> Result<()> {
    let exists = tx.query_row("SELECT EXISTS(SELECT 1 FROM owner)", [], |r| {
        r.get::<_, bool>(0)
    })?;
    if exists == (mode == "owner-init") {
        return Err(Error("OWNER_STATE_CONFLICT"));
    }
    let password = if mode == "owner-disable" {
        None
    } else {
        let data: Owner = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
        if data.password.trim().chars().count() < 12 || data.password.len() > 256 {
            return Err(Error("PASSWORD_POLICY"));
        }
        Some(
            Argon2::default()
                .hash_password(data.password.as_bytes(), &SaltString::generate(&mut OsRng))
                .map_err(|_| STORAGE)?
                .to_string(),
        )
    };
    tx.execute_batch("DELETE FROM devices; DELETE FROM owner; DELETE FROM throttle;")?;
    tx.execute("INSERT INTO owner VALUES(1,?)", [password])?;
    audit(tx, "local", mode, "ok", "")?;
    Ok(())
}
