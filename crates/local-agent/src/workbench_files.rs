// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use crate::{attachments, outputs, workspace};
use serde_json::{Value, json};
use std::{
    path::Path,
    process::{Command, Stdio},
};
use tokio::sync::watch;

type Result<T> = std::result::Result<T, String>;

// Never interpolate the user's path into a shell command. Open only an
// existing local path, resolved again after confirmation.
fn launch(path: &Path, reveal: bool, params: &Value) -> Result<Value> {
    if params["confirmed"] != true {
        return Err("WORKBENCH_CONFIRM_REQUIRED".into());
    }
    let name = outputs::display_path(path);
    let method = params["editor"].as_str().unwrap_or("default");
    let mut cmd = if reveal {
        #[cfg(windows)]
        {
            let mut c = Command::new("explorer.exe");
            c.arg("/select,").arg(&name);
            c
        }
        #[cfg(target_os = "macos")]
        {
            let mut c = Command::new("/usr/bin/open");
            c.arg("-R").arg(&name);
            c
        }
        #[cfg(not(any(windows, target_os = "macos")))]
        {
            let mut c = Command::new("xdg-open");
            c.arg(path.parent().unwrap_or(path));
            c
        }
    } else if matches!(method, "code" | "cursor") {
        let line = params["line"].as_u64().unwrap_or(1).max(1);
        let column = params["column"].as_u64().unwrap_or(1).max(1);
        #[cfg(windows)]
        let mut c = {
            let exe = if method == "code" {
                "Microsoft VS Code/Code.exe"
            } else {
                "cursor/Cursor.exe"
            };
            let path = [
                dirs::data_local_dir().map(|d| d.join("Programs")),
                std::env::var_os("ProgramFiles").map(Into::into),
            ]
            .into_iter()
            .flatten()
            .map(|dir| dir.join(exe))
            .find(|exe| exe.is_file())
            .ok_or("EDITOR_MISSING")?;
            Command::new(path)
        };
        #[cfg(not(windows))]
        let mut c = Command::new(method);
        c.arg("--goto").arg(format!("{name}:{line}:{column}"));
        c
    } else if method == "default" {
        #[cfg(windows)]
        let mut c = Command::new("explorer.exe");
        #[cfg(target_os = "macos")]
        let mut c = Command::new("/usr/bin/open");
        #[cfg(not(any(windows, target_os = "macos")))]
        let mut c = Command::new("xdg-open");
        c.arg(&name);
        c
    } else {
        return Err("EDITOR_UNSUPPORTED".into());
    };
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("OPEN_FAILED: {e}"))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(json!({"path":name,"status":"launched","source":"client"}))
}

pub async fn call(
    root: &Path,
    action: &str,
    params: &Value,
    cancel: watch::Receiver<bool>,
) -> Result<Value> {
    let root = root.to_owned();
    let params = params.clone();
    let action = action.to_owned();
    tokio::task::spawn_blocking(move || {
        let raw = crate::required_string(&params, "path")?;
        let path = workspace::resolve(&root, raw)?;
        if *cancel.borrow() {
            return Err("CANCELLED".into());
        }
        match action.as_str() {
            "read" => workspace::read_text(&root, &params),
            "inspect" if path.is_dir() => Ok(
                json!({"path":outputs::display_path(&path),"kind":"directory","source":"client"}),
            ),
            "inspect" => {
                let mut result = attachments::stat(&path)?;
                result["path"] = json!(outputs::display_path(&path));
                result["source"] = json!("client");
                Ok(result)
            }
            "open" | "reveal" => {
                if params["version"].is_string()
                    && params["version"] != attachments::stat(&path)?["version"]
                {
                    return Err("VERSION_CONFLICT".into());
                }
                if *cancel.borrow() {
                    return Err("CANCELLED".into());
                }
                launch(&path, action == "reveal", &params)
            }
            _ => Err("WORKBENCH_UNSUPPORTED".into()),
        }
    })
    .await
    .map_err(|_| "FILE_TASK_INTERRUPTED")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn detects_client_edits_and_rejects_opening_changed_version() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("试验.txt");
        std::fs::write(&path, "hello").unwrap();
        let (_tx, rx) = watch::channel(false);
        let mut p = json!({"path":"试验.txt"});
        let before = call(dir.path(), "inspect", &p, rx.clone()).await.unwrap();
        assert_eq!(before["source"], "client");
        assert_eq!(
            call(dir.path(), "read", &p, rx.clone()).await.unwrap()["content"],
            "hello"
        );
        assert!(call(dir.path(), "open", &p, rx.clone()).await.is_err());
        std::fs::write(&path, "changed").unwrap();
        p["version"] = before["version"].clone();
        assert_eq!(
            call(dir.path(), "open", &p, rx).await.unwrap_err(),
            "VERSION_CONFLICT"
        );
    }
}
