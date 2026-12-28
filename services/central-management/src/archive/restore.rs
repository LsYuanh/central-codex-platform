// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
const REVIEW: Error = Error("BACKUP_REVIEW_REQUIRED");
const AUTH: &str = "platform-auth.json";

fn auth(path: &Path) -> Result<Value> {
    let mut bytes = Zeroizing::new(Vec::new());
    source(path)?
        .take(64 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| IO)?;
    if bytes.len() > 64 * 1024 * 1024 {
        return Err(REVIEW);
    }
    let state: Value = serde_json::from_slice(&bytes).map_err(|_| REVIEW)?;
    if state["version"] != 1
        || !state["sessions"].is_array()
        || !state["users"].is_array()
        || !state["devices"].is_array()
    {
        return Err(REVIEW);
    }
    Ok(state)
}

// Latest credentials win. A device must be identical in both copies, and
// neither a deleted user nor an old refresh session can be reintroduced.
pub(super) fn reconcile(old: &Value, mut current: Value) -> Result<Value> {
    current["sessions"] = json!([]);
    for device in current["devices"].as_array_mut().ok_or(REVIEW)? {
        let same = old["devices"]
            .as_array()
            .ok_or(REVIEW)?
            .iter()
            .any(|d| d == device);
        if !same
            || device["revoked"] != false
            || device["authMode"] != "device-token-v1"
            || !device["tokenHash"].is_string()
        {
            device["revoked"] = json!(true)
        }
    }
    Ok(current)
}
pub(super) fn inspect(path: &Path, depth: usize) -> Result<usize> {
    if depth > 65 {
        return Err(UNSAFE);
    }
    let mut histories = 0;
    for item in fs::read_dir(path).map_err(|_| IO)? {
        let p = item.map_err(|_| IO)?.path();
        if p.is_dir() {
            histories += inspect(&p, depth + 1)?;
            continue;
        }
        if p.extension()
            .is_some_and(|ext| ext == "sqlite" || ext == "db" || ext == "sqlite3")
        {
            let db = Connection::open_with_flags(&p, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|_| REVIEW)?;
            db.execute_batch(
                "PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY",
            )
            .map_err(|_| REVIEW)?;
            if db
                .query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0))
                .map_err(|_| REVIEW)?
                != "ok"
            {
                return Err(REVIEW);
            }
        }
        if p.extension().is_some_and(|ext| ext == "jsonl")
            && p.file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .starts_with("rollout-")
        {
            use std::io::BufRead;
            let mut reader = std::io::BufReader::new(source(&p)?);
            let mut line = Vec::new();
            while reader
                .by_ref()
                .take(32 * 1024 * 1024)
                .read_until(b'\n', &mut line)
                .map_err(|_| IO)?
                > 0
            {
                if line.len() >= 32 * 1024 * 1024
                    || !serde_json::from_slice::<Value>(&line).is_ok_and(|v| v.is_object())
                {
                    return Err(REVIEW);
                }
                histories += 1;
                line.clear();
            }
        }
    }
    Ok(histories)
}
pub(super) fn merge_auth(path: &Path, data: &Path) -> Result<()> {
    let state = reconcile(&auth(&path.join(AUTH))?, auth(&data.join(AUTH))?)?;
    let bytes = Zeroizing::new(serde_json::to_vec(&state).map_err(|_| IO)?);
    let mut f = fs::OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(path.join(AUTH))
        .map_err(|_| IO)?;
    f.write_all(&bytes)
        .and_then(|_| f.sync_all())
        .map_err(|_| IO)
}
impl Vault {
    // No business process is started. The scratch tree is never registered
    // as a runtime and cannot execute notifications, tools or schedules.
    pub fn drill(&self, id: &str, key: &str) -> Result<()> {
        let temp = tempfile::Builder::new()
            .prefix("drill-")
            .tempdir_in(&self.path)
            .map_err(|_| IO)?;
        let scratch = temp.path().join("private");
        private::create_private_directory(&scratch).map_err(|_| UNSAFE)?;
        self.verify(id, key, Some(&scratch))?;
        auth(&scratch.join(AUTH))?;
        inspect(&scratch, 0)?;
        let probe = scratch.join(format!(".probe-{}", crate::store::id()));
        let sentinel = crate::store::id();
        let mut f = private::create_private_file(&probe).map_err(|_| IO)?;
        f.write_all(sentinel.as_bytes())
            .and_then(|_| f.sync_all())
            .map_err(|_| IO)?;
        drop(f);
        if fs::read(&probe).map_err(|_| IO)? != sentinel.as_bytes() {
            return Err(IO);
        }
        temp.close().map_err(|_| IO)
    }

    // Staging is deliberately separate from opening admission. No management
    // database, route, service registration or live config is restored here.
    pub fn stage(
        &self,
        id: &str,
        key: &str,
        config: &config::CentralConfig,
        versions: &Value,
    ) -> Result<String> {
        let data = Path::new(&config.data_directory);
        // The caller still holds capture’s data lease.
        let name = format!("review-{}", crate::store::id());
        let temp = tempfile::Builder::new()
            .prefix("staging-")
            .tempdir_in(&self.path)
            .map_err(|_| IO)?;
        let path = temp.path().join("private");
        private::create_private_directory(&path).map_err(|_| UNSAFE)?;
        let header = self.verify(id, key, Some(&path))?;
        if header["versions"]["selected"] != versions["selected"]
            || versions["pending"] != false
            || header["versions"]["pending"] != false
            || header["config"]["runtimePackageId"] != config.runtime_package_id
            || header["config"]["dataDirectory"] != config.data_directory
        {
            return Err(REVIEW);
        }
        merge_auth(&path, data)?;
        inspect(&path, 0)?;
        fs::rename(&path, self.path.join(&name)).map_err(|_| IO)?;
        Ok(name)
    }
}
