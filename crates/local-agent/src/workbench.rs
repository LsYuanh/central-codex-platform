// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use crate::{workbench_files, workbench_terminal};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};
use tokio::sync::watch;
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;

fn operations(id: &str, list: &str) -> Value {
    json!({"id":id,"version":1,"operations":list.split_whitespace().collect::<Vec<_>>()})
}

fn installed(name: &str) -> bool {
    let exe = format!("{}{}", name, std::env::consts::EXE_SUFFIX);
    std::env::var_os("PATH")
        .is_some_and(|paths| std::env::split_paths(&paths).any(|dir| dir.join(&exe).is_file()))
}

pub fn report(revision: u64) -> Value {
    let mut git = operations(
        "git",
        "inspect diff worktrees handoff.preview actions review.list stage unstage review.save action.cancel discard commit worktree.create worktree.remove handoff.apply fetch pull push pr.create pr.comment pr.merge pr.list pr.view ci action.run",
    );
    let mut blocked = serde_json::Map::new();
    let (has_git, has_gh) = (installed("git"), installed("gh"));
    for op in git["operations"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
    {
        if !has_git && !matches!(op, "actions" | "action.run" | "action.cancel" | "inspect") {
            blocked.insert(op.to_owned(), json!("GIT_MISSING"));
        } else if !has_gh && (op.starts_with("pr.") || op == "ci") {
            blocked.insert(op.to_owned(), json!("GH_MISSING"));
        }
    }
    git["unavailable"] = json!(blocked);
    let mut browser = operations(
        "browser",
        "status open navigate back forward reload inspect capture annotate click fill scroll fetch search download takeover resume close",
    );
    if !crate::workbench_browser::installed() {
        let unavailable = browser["operations"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .filter(|op| !matches!(*op, "status" | "fetch" | "search" | "download"))
            .map(|op| (op.to_owned(), json!("BROWSER_MISSING")))
            .collect::<serde_json::Map<_, _>>();
        browser["unavailable"] = Value::Object(unavailable);
    }
    let events = crate::workbench_extensions::events();
    let mut features = vec![
        operations(
            "extensions",
            "list preview install enable disable remove rollback discover call skill.read",
        ),
        browser,
        #[cfg(windows)]
        operations(
            "computer",
            "start status heartbeat pause stop observe screenshot invoke toggle select setValue",
        ),
        git,
        operations("files", "inspect read open reveal"),
        operations(
            "terminal",
            "list attach read open write resize interrupt terminate forget export",
        ),
        operations("receipt", "status"),
    ];
    // Hook subscriptions are event metadata, never an invokable model or UI tool.
    if !events.is_empty() {
        let actions = events
            .iter()
            .map(|name| format!("on.{name}"))
            .collect::<Vec<_>>();
        features.push(json!({"id":"hooks","version":1,"operations":actions}));
    }
    json!({"revision":revision,"features":features})
}

pub fn close_all() {
    crate::local_voice::close_all();
    crate::workbench_computer::close_all();
    crate::workbench_browser::close_all();
    workbench_terminal::close_all();
}
pub fn active() -> bool {
    crate::local_voice::active_count() > 0
        || crate::workbench_computer::active_count() > 0
        || crate::workbench_browser::active_count() > 0
        || workbench_terminal::active_count() > 0
}

pub(super) fn home() -> Result<PathBuf> {
    if let Some(base) = std::env::var_os("YUANZHOU_WORKBENCH_DATA_DIR") {
        let dir = PathBuf::from(base);
        if !dir.is_absolute() {
            return Err("CLIENT_STORAGE_UNAVAILABLE".into());
        }
        return Ok(dir);
    }
    #[cfg(windows)]
    if let Some(base) = std::env::var_os("LOCALAPPDATA") {
        let dir = PathBuf::from(base);
        if dir.is_absolute() {
            return Ok(dir.join("com.centralcodex.localspike").join("workbench-v1"));
        }
    }
    dirs::data_local_dir()
        .map(|base| {
            base.join("com.centralcodex.localspike")
                .join("workbench-v1")
        })
        .ok_or_else(|| "CLIENT_STORAGE_UNAVAILABLE".into())
}
pub(super) fn key(owner: &str) -> String {
    format!("{:x}", Sha256::digest(owner.as_bytes()))
}

fn owner_id(request: &Value) -> Result<&str> {
    let binding = &request["__remoteWorkspace"];
    let owner = request["__sessionOwner"].as_str().ok_or("OWNER_REQUIRED")?;
    let parts = [
        &binding["userId"],
        &binding["deviceId"],
        &binding["deviceKey"],
        &request["__threadId"],
    ];
    if parts.iter().any(|v| v.as_str().is_none_or(str::is_empty))
        || serde_json::from_str::<Value>(owner).ok().as_ref() != Some(&json!(parts))
    {
        return Err("OWNER_MISMATCH".into());
    }
    Ok(owner)
}

fn id(value: &Value) -> Result<Uuid> {
    Uuid::parse_str(value.as_str().ok_or("INVALID_OPERATION_ID")?)
        .map_err(|_| "INVALID_OPERATION_ID".into())
}

// Before dispatch persist only the scope, ID and type. Never record arguments,
// commands, terminal input or results. A crash leaves an unknown outcome.
struct Receipt {
    path: PathBuf,
}
impl Receipt {
    fn path(base: &Path, owner: &str, operation: Uuid) -> PathBuf {
        let name = operation.to_string();
        base.join("receipts")
            .join(key(owner))
            .join(&name[..2])
            .join(name)
    }
    fn begin(
        base: &Path,
        owner: &str,
        operation: Uuid,
        family: &str,
        action: &str,
    ) -> Result<Self> {
        let path = Self::path(base, owner, operation);
        let dir = path.parent().unwrap();
        fs::create_dir_all(dir).map_err(|_| "RECEIPT_STORAGE_UNAVAILABLE")?;
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    "OPERATION_ALREADY_DISPATCHED"
                } else {
                    "RECEIPT_STORAGE_UNAVAILABLE"
                }
            })?;
        writeln!(file, "{}", json!({"family":family,"action":action}))
            .and_then(|_| file.sync_all())
            .map_err(|_| "RECEIPT_STORAGE_UNAVAILABLE")?;
        Ok(Self { path })
    }
    fn finish(&self, status: &str) -> Result<()> {
        let mut file = fs::OpenOptions::new()
            .append(true)
            .open(&self.path)
            .map_err(|_| "RESULT_UNKNOWN")?;
        writeln!(file, "{status}")
            .and_then(|_| file.sync_all())
            .map_err(|_| "RESULT_UNKNOWN".into())
    }
    fn status(base: &Path, owner: &str, operation: Uuid) -> Result<Value> {
        let content = match fs::read_to_string(Self::path(base, owner, operation)) {
            Ok(v) => v,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(json!({"status":"notFound"}));
            }
            _ => return Err("RECEIPT_STORAGE_UNAVAILABLE".into()),
        };
        let mut lines = content.lines();
        let header = lines
            .next()
            .and_then(|v| serde_json::from_str::<Value>(v).ok())
            .unwrap_or(Value::Null);
        let status = match lines.next() {
            Some("succeeded") => "succeeded",
            Some("failed") => "failed",
            _ => "unknown",
        };
        Ok(json!({"status":status,"family":header["family"],"action":header["action"]}))
    }
}

fn mutates(family: &str, action: &str) -> bool {
    // A terminal session rejects repeated input by its own monotonic sequence.
    match family {
        "extensions" => !matches!(action, "list" | "preview" | "skill.read"),
        "files" => matches!(action, "open" | "reveal"),
        "terminal" => matches!(action, "open" | "export" | "terminate" | "forget"),
        "computer" => !matches!(action, "status" | "heartbeat" | "observe"),
        "browser" => !matches!(action, "status" | "inspect"),
        "git" => !matches!(
            action,
            "inspect"
                | "diff"
                | "worktrees"
                | "handoff.preview"
                | "actions"
                | "review.list"
                | "pr.list"
                | "pr.view"
                | "ci"
        ),
        _ => true,
    }
}

pub async fn call(
    workspace_root: &Path,
    request: &Value,
    cancel: watch::Receiver<bool>,
) -> Result<Value> {
    let owner = owner_id(request)?;
    let root = request["__remoteWorkspace"]["projectRoot"]
        .as_str()
        .map(Path::new)
        .unwrap_or(workspace_root);
    let family = request["family"].as_str().ok_or("INVALID_FAMILY")?;
    let action = request["action"].as_str().ok_or("INVALID_ACTION")?;
    let params = &request["params"];
    let operation = id(&request["operationId"])?;
    if !params.is_object() || !root.is_absolute() {
        return Err("INVALID_DEVICE_PARAMETERS".into());
    }
    if *cancel.borrow() {
        return Err("CANCELLED".into());
    }
    if family == "receipt" && action == "status" {
        return Receipt::status(&home()?, owner, id(&params["operationId"])?);
    }
    if !matches!(
        family,
        "files" | "terminal" | "git" | "browser" | "computer" | "extensions"
    ) {
        return Err("WORKBENCH_UNSUPPORTED".into());
    }
    let receipt = if mutates(family, action) {
        Some(Receipt::begin(&home()?, owner, operation, family, action)?)
    } else {
        None
    };
    let result = match family {
        "extensions" => {
            crate::workbench_extensions::call(root, owner, action, params, cancel).await
        }
        "computer" => crate::workbench_computer::call(root, owner, action, params, cancel).await,
        "browser" => crate::workbench_browser::call(root, owner, action, params, cancel).await,
        "git" => crate::workbench_git::call(root, owner, action, params, cancel).await,
        "files" => workbench_files::call(root, action, params, cancel).await,
        "terminal" => workbench_terminal::call(root, owner, action, params, cancel).await,
        _ => Err("WORKBENCH_UNSUPPORTED".into()),
    };
    if let Some(receipt) = receipt {
        let status = match &result {
            Ok(_) => "succeeded",
            Err(err)
                if ["UNKNOWN", "CANCEL", "TIMEOUT", "PARTIAL", "DISCONNECT"]
                    .iter()
                    .any(|word| err.contains(word)) =>
            {
                "unknown"
            }
            Err(_) => "failed",
        };
        receipt.finish(status)?;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn receipt_rejects_replay_even_after_losing_response() {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path();
        let op = Uuid::new_v4();
        let ticket = Receipt::begin(base, "one", op, "git", "push").unwrap();
        assert_eq!(
            Receipt::status(base, "two", op).unwrap()["status"],
            "notFound"
        );
        assert_eq!(
            Receipt::status(base, "one", op).unwrap()["status"],
            "unknown"
        );
        assert!(Receipt::begin(base, "one", op, "git", "push").is_err());
        ticket.finish("succeeded").unwrap();
        assert_eq!(
            Receipt::status(base, "one", op).unwrap()["status"],
            "succeeded"
        );
        assert!(Receipt::begin(base, "one", op, "git", "commit").is_err());
    }
    #[test]
    fn owner_requires_all_binding_dimensions() {
        let mut v = json!({"__remoteWorkspace":{"userId":"alice","deviceId":"pc","deviceKey":"key"},"__threadId":"t","__sessionOwner":r#"["alice","pc","key","t"]"#});
        assert!(owner_id(&v).is_ok());
        v["__threadId"] = json!("other");
        assert!(owner_id(&v).is_err());
    }
}
