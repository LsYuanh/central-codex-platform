// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Client-local Git/gh operations. The caller supplies the authenticated task
//! owner. No executable, arbitrary patch or credential arrives over this RPC.
mod actions;
mod changes;
mod command;
mod remote;
mod review;
mod snapshot;
mod trees;

use crate::outputs::{display_path, validate_path};
use command::{Git, program};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use snapshot::{Repo, Snapshot};
use std::{
    collections::HashSet,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::watch;
use uuid::Uuid;

type GitResult<T> = Result<T, String>;

fn required<'a>(p: &'a Value, key: &str) -> GitResult<&'a str> {
    p[key]
        .as_str()
        .filter(|s| !s.trim().is_empty() && !s.contains('\0'))
        .ok_or_else(|| format!("GIT_ARGUMENT_REQUIRED: {key}"))
}

fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn confirm(p: &Value) -> GitResult<()> {
    if p["confirmed"] != true {
        return Err("GIT_CONFIRMATION_REQUIRED".into());
    }
    Ok(())
}

fn io_error(e: std::io::Error) -> String {
    format!("GIT_LOCAL_IO: {e}")
}

// No repository-controlled filename becomes part of the ownership database.
fn metadata(owner: &str, common_dir: &Path) -> GitResult<PathBuf> {
    let root = std::env::var_os("YUANZHOU_WORKBENCH_DATA_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(dirs::data_local_dir)
        .ok_or("GIT_METADATA_UNAVAILABLE")?;
    Ok(root
        .join("YuanZhou")
        .join("git-v1")
        .join(digest(format!("{owner}\0{}", display_path(common_dir)))))
}

fn load(path: &Path, fallback: Value) -> GitResult<Value> {
    match fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| "GIT_METADATA_CORRUPT".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(fallback),
        Err(error) => Err(io_error(error)),
    }
}

fn save(path: &Path, data: &Value) -> GitResult<()> {
    let parent = path.parent().ok_or("GIT_METADATA_UNAVAILABLE")?;
    fs::create_dir_all(parent).map_err(io_error)?;
    // Use the canonical parent (including Windows' extended-length prefix)
    // when atomically replacing metadata under a long device profile path.
    let parent = parent.canonicalize().map_err(io_error)?;
    let path = parent.join(path.file_name().ok_or("GIT_METADATA_UNAVAILABLE")?);
    let mut tmp = tempfile::NamedTempFile::new_in(&parent).map_err(io_error)?;
    tmp.write_all(data.to_string().as_bytes())
        .map_err(io_error)?;
    tmp.as_file().sync_all().map_err(io_error)?;
    tmp.persist(path).map_err(|e| io_error(e.error))?;
    Ok(())
}

// Local mutations of linked worktrees share refs and an object database.
// Refuse overlapping writes instead of queuing a stale selection for later.
static WRITES: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);
struct WriteGuard(PathBuf);
impl WriteGuard {
    fn acquire(path: &Path) -> GitResult<Self> {
        if !WRITES
            .lock()
            .map_err(|_| "GIT_BUSY")?
            .insert(path.to_owned())
        {
            return Err("GIT_BUSY".into());
        }
        Ok(Self(path.to_owned()))
    }
}
impl Drop for WriteGuard {
    fn drop(&mut self) {
        if let Ok(mut guards) = WRITES.lock() {
            guards.remove(&self.0);
        }
    }
}

pub async fn call(
    root: &Path,
    owner: &str,
    action: &str,
    params: &Value,
    cancel: watch::Receiver<bool>,
) -> GitResult<Value> {
    if owner.is_empty() {
        return Err("GIT_OWNER_REQUIRED".into());
    }
    if *cancel.borrow() {
        return Err("COMMAND_CANCELLED".into());
    }
    if action == "action.cancel" {
        return actions::cancel(owner, params);
    }
    let path = crate::workspace::resolve(root, params["path"].as_str().unwrap_or("."))?;
    if !path.is_dir() {
        return Err("NOT_A_DIRECTORY".into());
    }
    if action == "actions" {
        return actions::list(&path);
    }
    if action == "action.run" {
        confirm(params)?;
        return actions::run(&path, owner, params, cancel).await;
    }
    let write = match action {
        "inspect" | "diff" | "worktrees" | "handoff.preview" | "review.list" => false,
        "pr.list" | "pr.view" | "ci" => {
            confirm(params)?;
            false
        }
        "stage" | "unstage" | "discard" | "commit" | "worktree.create" | "worktree.remove"
        | "handoff.apply" | "review.save" | "fetch" | "pull" | "push" | "pr.create"
        | "pr.comment" | "pr.merge" => {
            confirm(params)?;
            true
        }
        _ => return Err("GIT_ACTION_UNSUPPORTED".into()),
    };
    let slow = matches!(
        action,
        "worktree.create"
            | "worktree.remove"
            | "handoff.preview"
            | "handoff.apply"
            | "pr.list"
            | "pr.view"
            | "ci"
            | "fetch"
            | "pull"
            | "push"
            | "pr.create"
            | "pr.comment"
            | "pr.merge"
    );
    let timeout = if slow { 120 } else { 30 };
    let git = Git::new(path.clone(), cancel, Duration::from_secs(timeout));
    let available = program("git").is_some();
    let repository = if available {
        Repo::open(git, owner).await?
    } else {
        None
    };
    let Some(repo) = repository else {
        if action != "inspect" {
            return Err(if available {
                "GIT_NOT_REPOSITORY"
            } else {
                "GIT_UNAVAILABLE"
            }
            .into());
        }
        return Ok(
            json!({"kind":"directory","path": display_path(&path), "git": available, "gh": program("gh").is_some()}),
        );
    };
    let _guard = if write {
        Some(WriteGuard::acquire(&repo.common)?)
    } else {
        None
    };
    let state = Snapshot::read(&repo).await?;
    if action == "inspect" {
        return state.inspect(&repo, params).await;
    }
    if write && action != "review.save" {
        state.check(params)?;
    }
    match action {
        "diff" => changes::diff(&repo, &state, params).await,
        "stage" | "unstage" | "discard" | "commit" => {
            changes::apply(&repo, &state, action, params).await
        }
        "worktrees" | "worktree.create" | "worktree.remove" | "handoff.preview"
        | "handoff.apply" => trees::call(&repo, &state, owner, action, params).await,
        "review.list" | "review.save" => review::call(&repo, &state, action, params).await,
        _ => remote::call(&repo, &state, action, params).await,
    }
}

// Persist only target and result metadata, never a message body, diff or URL with credentials.
fn receipt(repo: &Repo, action: &str, target: &str) -> GitResult<Value> {
    let mut rows = load(&repo.data.join("receipts.json"), json!([]))?;
    let row = json!({"id":Uuid::new_v4().to_string(),"at":now(),"action":action,"target":target,"state":"unknown"});
    rows.as_array_mut()
        .ok_or("GIT_METADATA_CORRUPT")?
        .push(row.clone());
    save(&repo.data.join("receipts.json"), &rows)?;
    Ok(row)
}

fn finish(repo: &Repo, mut row: Value, result: GitResult<Value>) -> GitResult<Value> {
    let path = repo.data.join("receipts.json");
    let mut rows = load(&path, json!([]))?;
    let current = rows
        .as_array_mut()
        .and_then(|rows| rows.iter_mut().find(|r| r["id"] == row["id"]))
        .ok_or("GIT_RESULT_UNKNOWN")?;
    row["state"] = json!(match &result {
        Ok(_) => "succeeded",
        Err(code)
            if code.contains("UNKNOWN")
                || code.contains("CANCELLED")
                || code.contains("TIMEOUT") =>
            "unknown",
        _ => "failed",
    });
    if let Ok(details) = &result {
        for key in ["head", "number", "url"] {
            if !details[key].is_null() {
                row[key] = details[key].clone();
            }
        }
    }
    *current = row.clone();
    save(&path, &rows).map_err(|_| "GIT_RESULT_UNKNOWN")?;
    result.map(|mut details| {
        details["receipt"] = row;
        details
    })
}
