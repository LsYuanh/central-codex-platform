// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Only the native strip may add an application. Keep the small allow-list out
//! of project directories and out of the gateway's workbench RPC surface.
use super::*;
use keyring::{Entry, Error};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{io::Read, path::Path};

const STORE: &str = "COMPUTER_PERMISSIONS_UNAVAILABLE";
static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize, PartialEq, Eq)]
pub(super) struct Grant {
    id: String,
    pub app: String,
}

impl Grant {
    pub fn identify(owner: &str, app: &str, executable: &Path) -> Result<Self, String> {
        let parts: [String; 4] = serde_json::from_str(owner).map_err(|_| STORE)?;
        // Sharing between threads is intentional. Changing users, pairing,
        // program location or the executable contents requires fresh consent.
        let canonical = executable.canonicalize().map_err(|_| STORE)?;
        let mut file = std::fs::File::open(&canonical).map_err(|_| STORE)?;
        let mut digest = Sha256::new();
        digest.update(json!([&parts[..3], app, canonical.to_str().ok_or(STORE)?]).to_string());
        let mut buf = vec![0; 128 * 1024];
        loop {
            let n = file.read(&mut buf).map_err(|_| STORE)?;
            if n == 0 {
                break;
            }
            digest.update(&buf[..n]);
        }
        Ok(Self {
            id: format!("{:x}", digest.finalize()),
            app: app.into(),
        })
    }
    pub fn allowed(&self) -> bool {
        let Ok(_lock) = LOCK.lock() else {
            return false;
        };
        read().is_ok_and(|items| items.contains(self))
    }
    pub fn remember(self, session: &Session, epoch: u64) -> Result<(), String> {
        let _lock = LOCK.lock().map_err(|_| STORE)?;
        // Serialize with revocation. A stopped task cannot write a grant
        // back after the desktop has just removed it.
        if !session.valid(epoch) {
            return Err("COMPUTER_REVOKED".into());
        }
        let mut items = read()?;
        if !items.contains(&self) {
            items.push(self);
            save(&items)?;
        }
        Ok(())
    }
}

// QA runs never touch the signed-in user's saved permissions.
#[cfg(debug_assertions)]
static QA: Mutex<String> = Mutex::new(String::new());

fn store() -> Result<Entry, String> {
    #[cfg(not(test))]
    let service = "com.yuanzhou.computer.apps.v1";
    #[cfg(test)]
    let service = {
        static NAME: std::sync::LazyLock<String> =
            std::sync::LazyLock::new(|| format!("com.yuanzhou.qa.computer.{}", Uuid::new_v4()));
        NAME.as_str()
    };
    Entry::new(service, "local").map_err(|_| STORE.into())
}
fn read() -> Result<Vec<Grant>, String> {
    #[cfg(debug_assertions)]
    if std::env::var_os("YUANZHOU_COMPUTER_QA_PID").is_some() {
        let value = QA.lock().map_err(|_| STORE)?;
        return if value.is_empty() {
            Ok(vec![])
        } else {
            serde_json::from_str(&value).map_err(|_| STORE.into())
        };
    }
    match store()?.get_password() {
        Ok(text) => serde_json::from_str(&text).map_err(|_| STORE.into()),
        Err(Error::NoEntry) => Ok(vec![]),
        Err(_) => Err(STORE.into()),
    }
}
fn save(items: &[Grant]) -> Result<(), String> {
    let data = serde_json::to_string(items).map_err(|_| STORE)?;
    if data.encode_utf16().count() > 1250 {
        return Err("COMPUTER_PERMISSION_LIMIT".into());
    }
    #[cfg(debug_assertions)]
    if std::env::var_os("YUANZHOU_COMPUTER_QA_PID").is_some() {
        *QA.lock().map_err(|_| STORE)? = data;
        return Ok(());
    }
    if items.is_empty() {
        match store()?.delete_credential() {
            Ok(()) | Err(Error::NoEntry) => Ok(()),
            _ => Err(STORE.into()),
        }
    } else {
        store()?.set_password(&data).map_err(|_| STORE.into())
    }
}

pub(super) fn local(method: &str, params: &Value) -> Reply {
    let _lock = LOCK.lock().map_err(|_| STORE)?;
    let mut items = read()?;
    if method == "computer/revoke" {
        let name = params["app"].as_str().ok_or("COMPUTER_APP_INVALID")?;
        if let Some(session) = CURRENT.lock().map_err(|_| STORE)?.as_ref()
            && session.task.as_ref().is_some_and(|task| task.app == name)
        {
            session.stop();
        }
        items.retain(|item| item.app != name);
        save(&items)?;
    }
    let apps = items
        .into_iter()
        .map(|item| item.app)
        .collect::<std::collections::BTreeSet<_>>();
    Ok(json!({"apps":apps}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    #[ignore = "Uses a fresh, disposable Windows Credential Manager entry"]
    fn isolated_windows_permission_roundtrip() {
        assert!(std::env::var_os("YUANZHOU_COMPUTER_QA_PID").is_none());
        let entry = store().unwrap();
        assert!(matches!(entry.get_password(), Err(Error::NoEntry)));
        struct Cleanup(Entry);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = self.0.delete_credential();
            }
        }
        let cleanup = Cleanup(entry);
        let items = vec![Grant {
            id: "1".repeat(64),
            app: "qa-笔记.exe".into(),
        }];
        save(&items).unwrap();
        assert!(read().unwrap() == items);
        assert!(cleanup.0.get_password().is_ok());
        assert_eq!(
            local("computer/permissions", &json!({})).unwrap()["apps"],
            json!(["qa-笔记.exe"])
        );
        local("computer/revoke", &json!({"app":"qa-笔记.exe"})).unwrap();
        assert!(matches!(cleanup.0.get_password(), Err(Error::NoEntry)));
    }

    #[test]
    fn grant_tracks_installation_and_bytes_not_thread() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("editor.exe");
        std::fs::write(&f, "example").unwrap();
        let identify = |user: &str, key: &str, thread: &str| {
            Grant::identify(
                &json!([user, "device", key, thread]).to_string(),
                "editor.exe",
                &f,
            )
            .unwrap()
        };
        let first = identify("one", "key", "a");
        assert!(first == identify("one", "key", "b"));
        assert!(first != identify("two", "key", "a"));
        assert!(first != identify("one", "other", "a"));
        std::fs::write(&f, "updated").unwrap();
        assert!(first != identify("one", "key", "a"));
    }
}
