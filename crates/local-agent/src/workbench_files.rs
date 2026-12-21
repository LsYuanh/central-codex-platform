// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use crate::{attachments, outputs, workspace};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
    time::UNIX_EPOCH,
};
use tokio::sync::watch;

type Result<T> = std::result::Result<T, String>;

fn checkpoint(cancel: &watch::Receiver<bool>) -> Result<()> {
    if *cancel.borrow() {
        return Err("CANCELLED".into());
    }
    Ok(())
}

// Watch only the selected directory's immediate children. A child is never
// followed or opened, and no neighbouring file names leave this device.
fn directory_state(path: &Path, cancel: &watch::Receiver<bool>) -> Result<Value> {
    let mut entries = Vec::new();
    for item in fs::read_dir(path).map_err(|e| e.to_string())? {
        checkpoint(cancel)?;
        let item = item.map_err(|e| e.to_string())?;
        let meta = item.metadata().map_err(|e| e.to_string())?;
        let mut digest = Sha256::new();
        digest.update(meta.len().to_le_bytes());
        digest.update([u8::from(meta.is_dir()), u8::from(meta.is_symlink())]);
        let modified = meta.modified().map_err(|e| e.to_string())?;
        let stamp = match modified.duration_since(UNIX_EPOCH) {
            Ok(time) => time.as_nanos() as i128,
            Err(before_epoch) => -(before_epoch.duration().as_nanos() as i128),
        };
        digest.update(stamp.to_le_bytes());
        digest.update(item.file_name().as_encoded_bytes());
        entries.push(digest.finalize());
    }
    // File system enumeration order is not a version.
    entries.sort_unstable();
    let mut digest = Sha256::new();
    for entry in &entries {
        digest.update(entry);
    }
    Ok(json!({"kind":"directory","childCount":entries.len(),
        "version":format!("children:{:x}",digest.finalize())}))
}

fn inspect(path: &Path, verify: bool, cancel: &watch::Receiver<bool>) -> Result<Value> {
    let mut item = if path.is_dir() {
        if verify {
            directory_state(path, cancel)?
        } else {
            json!({"kind":"directory"})
        }
    } else {
        let mut file = attachments::stat(path)?;
        if verify {
            let digest = outputs::file_hash(path)?;
            if file["version"] != attachments::stat(path)?["version"] {
                return Err("VERSION_CONFLICT".into());
            }
            file["contentVersion"] = json!(format!("sha256:{digest}"));
        }
        file
    };
    checkpoint(cancel)?;
    item["path"] = json!(outputs::display_path(path));
    item["source"] = json!("client");
    Ok(item)
}

fn coordinate(params: &Value, key: &str) -> Result<u64> {
    match params.get(key) {
        None => Ok(1),
        Some(value) => value
            .as_u64()
            .filter(|v| *v > 0)
            .ok_or_else(|| "EDITOR_POSITION_INVALID".into()),
    }
}

fn editor_args(cmd: &mut Command, path: &Path, params: &Value) -> Result<()> {
    let name = outputs::display_path(path);
    if path.is_dir() {
        cmd.arg(name);
    } else {
        let line = coordinate(params, "line")?;
        let column = coordinate(params, "column")?;
        cmd.arg("--goto").arg(format!("{name}:{line}:{column}"));
    }
    Ok(())
}

// Custom installations commonly put just bin\code.cmd on PATH. Use its
// location only, never invoke a batch file or search the working directory.
#[cfg(windows)]
fn editor_on_path(method: &str, search: &std::ffi::OsStr) -> Option<std::path::PathBuf> {
    let (launcher, binary) = match method {
        "code" => ("code.cmd", "Code.exe"),
        "cursor" => ("cursor.cmd", "Cursor.exe"),
        _ => return None,
    };
    std::env::split_paths(search).find_map(|bin| {
        if !matches!(bin.components().next(), Some(std::path::Component::Prefix(p))
            if matches!(p.kind(), std::path::Prefix::Disk(_)))
            || !bin.is_absolute()
            || !bin.file_name()?.eq_ignore_ascii_case("bin")
            || !bin.join(launcher).is_file()
        {
            return None;
        }
        let exe = bin.parent()?.join(binary);
        exe.is_file().then_some(exe)
    })
}

// Never interpolate the user's path into a shell command. Open only an
// existing local path, resolved again after confirmation.
fn launch(
    path: &Path,
    reveal: bool,
    params: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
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
                std::env::var_os("ProgramFiles(x86)").map(Into::into),
            ]
            .into_iter()
            .flatten()
            .map(|dir| dir.join(exe))
            .find(|exe| exe.is_file())
            .or_else(|| editor_on_path(method, &std::env::var_os("PATH")?))
            .ok_or("EDITOR_MISSING")?;
            Command::new(path)
        };
        #[cfg(target_os = "macos")]
        let mut c = {
            let bundle = if method == "code" {
                "Visual Studio Code.app"
            } else {
                "Cursor.app"
            };
            let cli = [
                dirs::home_dir().map(|home| home.join("Applications")),
                Some("/Applications".into()),
            ]
            .into_iter()
            .flatten()
            .map(|dir| {
                dir.join(bundle)
                    .join("Contents/Resources/app/bin")
                    .join(method)
            })
            .find(|exe| exe.is_file());
            Command::new(cli.unwrap_or_else(|| method.into()))
        };
        #[cfg(not(any(windows, target_os = "macos")))]
        let mut c = Command::new(method);
        editor_args(&mut c, path, params)?;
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
    checkpoint(cancel)?;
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
        let display = outputs::display_path(&path);
        if params
            .get("expectedPath")
            .is_some_and(|p| p.as_str() != Some(display.as_str()))
        {
            return Err("FILE_TARGET_CHANGED".into());
        }
        checkpoint(&cancel)?;
        match action.as_str() {
            "read" => {
                // read_text's version is a content digest. expectedVersion is
                // the separate size/mtime receipt returned by files.inspect.
                if params.get("expectedVersion").is_some()
                    && params["expectedVersion"] != attachments::stat(&path)?["version"]
                {
                    return Err("VERSION_CONFLICT".into());
                }
                let mut pinned = params.clone();
                pinned["path"] = json!(display);
                let result = workspace::read_text(&root, &pinned)?;
                checkpoint(&cancel)?;
                if workspace::resolve(&root, raw)? != path {
                    return Err("FILE_TARGET_CHANGED".into());
                }
                Ok(result)
            }
            "inspect" => inspect(&path, params["verifyContent"] == true, &cancel),
            "open" | "reveal" => {
                let verify = params.get("contentVersion").is_some()
                    || path.is_dir() && params.get("version").is_some();
                let current = inspect(&path, verify, &cancel)?;
                if ["version", "contentVersion"].iter().any(|key| {
                    params
                        .get(*key)
                        .is_some_and(|v| !v.is_string() || v != &current[*key])
                }) {
                    return Err("VERSION_CONFLICT".into());
                }
                if workspace::resolve(&root, raw)? != path {
                    return Err("FILE_TARGET_CHANGED".into());
                }
                launch(&path, action == "reveal", &params, &cancel)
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

    #[cfg(windows)]
    #[test]
    fn custom_editor_resolves_only_installed_exe_without_running_a_launcher() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("custom code & tools");
        let bin = root.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let path = std::env::join_paths([Path::new("bin"), dir.path(), &bin]).unwrap();
        fs::write(bin.join("code.cmd"), "unused").unwrap();
        assert!(editor_on_path("code", &path).is_none());
        let code = root.join("Code.exe");
        fs::write(&code, []).unwrap();
        assert_eq!(editor_on_path("code", &path), Some(code));
        assert!(editor_on_path("cursor", &path).is_none());
        fs::write(bin.join("cursor.cmd"), "unused").unwrap();
        let cursor = root.join("Cursor.exe");
        fs::write(&cursor, []).unwrap();
        assert_eq!(editor_on_path("cursor", &path), Some(cursor));
        assert!(editor_on_path("other", &path).is_none());
    }

    #[test]
    fn editor_receives_exact_path_and_positions_without_a_shell() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("试验 1 & 2,100%.txt");
        fs::write(&file, "hello").unwrap();
        // Inspect argv without launching any installed application.
        let mut editor = Command::new("test-editor");
        let params = json!({"line":32,"column":7});
        editor_args(&mut editor, &file, &params).unwrap();
        let args: Vec<_> = editor
            .get_args()
            .map(|s| s.to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            args,
            [
                "--goto".to_owned(),
                format!("{}:32:7", outputs::display_path(&file))
            ]
        );
        let mut folder = Command::new("test-editor");
        editor_args(&mut folder, dir.path(), &params).unwrap();
        assert_eq!(
            folder.get_args().collect::<Vec<_>>(),
            [dir.path().as_os_str()]
        );
        for invalid in [json!({"line":0}), json!({"column":-1}), json!({"line":1.5})] {
            assert_eq!(
                editor_args(&mut editor, &file, &invalid).unwrap_err(),
                "EDITOR_POSITION_INVALID"
            );
        }
    }

    #[tokio::test]
    async fn identical_metadata_edits_and_path_substitution_are_detected() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v.txt");
        fs::write(&path, "first").unwrap();
        let modified = path.metadata().unwrap().modified().unwrap();
        let (_tx, rx) = watch::channel(false);
        let inspect = json!({"path":"v.txt","verifyContent":true});
        let before = call(dir.path(), "inspect", &inspect, rx.clone())
            .await
            .unwrap();
        let mut read = json!({"path":"v.txt","expectedPath":before["path"],"version":before["contentVersion"],"expectedVersion":before["version"]});
        let page = call(dir.path(), "read", &read, rx.clone()).await.unwrap();
        assert_eq!(page["content"], "first");
        assert_eq!(page["path"], before["path"]);
        fs::write(&path, "other").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(modified)
            .unwrap();
        let after = call(dir.path(), "inspect", &inspect, rx.clone())
            .await
            .unwrap();
        assert_eq!(before["version"], after["version"]);
        assert_ne!(before["contentVersion"], after["contentVersion"]);
        assert_eq!(
            call(dir.path(), "read", &read, rx.clone())
                .await
                .unwrap_err(),
            "VERSION_CONFLICT"
        );
        read["version"] = before["version"].clone();
        read["contentVersion"] = before["contentVersion"].clone();
        for action in ["open", "reveal"] {
            assert_eq!(
                call(dir.path(), action, &read, rx.clone())
                    .await
                    .unwrap_err(),
                "VERSION_CONFLICT"
            );
        }
        read["expectedPath"] = json!("unrelated");
        for action in ["read", "inspect", "open", "reveal"] {
            assert_eq!(
                call(dir.path(), action, &read, rx.clone())
                    .await
                    .unwrap_err(),
                "FILE_TARGET_CHANGED"
            );
        }
    }

    #[tokio::test]
    async fn shallow_watch_detects_changes_without_returning_directory_entries() {
        let dir = tempfile::tempdir().unwrap();
        let request = json!({"path":".","verifyContent":true});
        let (tx, rx) = watch::channel(false);
        let empty = call(dir.path(), "inspect", &request, rx.clone())
            .await
            .unwrap();
        let file = dir.path().join("private-name.txt");
        fs::write(&file, "x").unwrap();
        let added = call(dir.path(), "inspect", &request, rx.clone())
            .await
            .unwrap();
        assert_eq!(added["childCount"], 1);
        assert!(!added.to_string().contains("private-name"));
        assert_ne!(added["version"], empty["version"]);
        fs::write(&file, "more").unwrap();
        let changed = call(dir.path(), "inspect", &request, rx.clone())
            .await
            .unwrap();
        assert_ne!(added["version"], changed["version"]);
        tx.send(true).unwrap();
        assert_eq!(
            call(dir.path(), "inspect", &request, rx).await.unwrap_err(),
            "CANCELLED"
        );
    }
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
