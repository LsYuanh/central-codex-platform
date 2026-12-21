// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Credential writes are accepted on the desktop's inherited pipe only.
//! There is deliberately no method to read a secret back through IPC or AgentRPC.
use super::{Result, key};
use serde_json::{Value, json};
use zeroize::Zeroizing;

pub fn slot(scope: &str, plugin: &str, revision: &str, service: &str) -> String {
    key(&json!([scope, plugin, revision, service]).to_string())
}
fn entry(slot: &str) -> Result<keyring::Entry> {
    if slot.len() != 64 || !slot.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("CREDENTIAL_SLOT_INVALID".into());
    }
    if !cfg!(any(windows, target_os = "macos")) {
        return Err("CREDENTIAL_STORE_UNAVAILABLE".into());
    }
    keyring::Entry::new("com.centralcodex.workbench.connector.v1", slot)
        .map_err(|_| "CREDENTIAL_STORE_UNAVAILABLE".into())
}
pub fn get(slot: &str) -> Result<Zeroizing<String>> {
    entry(slot)?
        .get_password()
        .map(Zeroizing::new)
        .map_err(|error| match error {
            keyring::Error::NoEntry => "CONNECTOR_SIGN_IN_REQUIRED".into(),
            _ => "CREDENTIAL_STORE_UNAVAILABLE".into(),
        })
}
pub fn remove(slot: &str) -> Result<()> {
    match entry(slot)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("CREDENTIAL_REMOVE_FAILED".into()),
    }
}
pub fn local(params: &Value) -> Result<Value> {
    let slot = params["slot"].as_str().ok_or("CREDENTIAL_SLOT_INVALID")?;
    let status = match params["action"].as_str() {
        Some("save") => {
            let token = params["value"]
                .as_str()
                .filter(|s| !s.trim().is_empty() && !s.chars().any(char::is_control))
                .ok_or("CREDENTIAL_INVALID")?;
            entry(slot)?
                .set_password(token)
                .map_err(|_| "CREDENTIAL_SAVE_FAILED")?;
            "saved"
        }
        Some("remove") => {
            remove(slot)?;
            "removed"
        }
        _ => return Err("CREDENTIAL_OPERATION_INVALID".into()),
    };
    super::invalidate_all();
    Ok(json!({"status":status}))
}
