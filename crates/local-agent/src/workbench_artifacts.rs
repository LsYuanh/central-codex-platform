// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Per-conversation artifact history on the selected device. Generating a
//! revision and exporting a specific revision are separate operations.
mod formats;
mod store;

use crate::{attachments, outputs};
use formats::{editable, format};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use store::Store;
use tokio::sync::watch;

type Result<T> = std::result::Result<T, String>;
const TARGET: &str = "ARTIFACT_TARGET_CHANGED";
const SOURCE: &str = "ARTIFACT_SOURCE_CHANGED";
const BAD_PATH: &str = "ARTIFACT_INVALID_PATH";

fn required<'a>(p: &'a Value, key: &str) -> Result<&'a str> {
    p[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("ARTIFACT_REQUIRED: {key}"))
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn io(e: std::io::Error) -> String {
    match e.kind() {
        std::io::ErrorKind::PermissionDenied => "ARTIFACT_ACCESS_DENIED".into(),
        std::io::ErrorKind::NotFound => "ARTIFACT_PATH_NOT_FOUND".into(),
        _ => format!("ARTIFACT_IO: {e}"),
    }
}
fn check(cancel: &watch::Receiver<bool>) -> Result<()> {
    if *cancel.borrow() {
        return Err("ARTIFACT_CANCELLED".into());
    }
    Ok(())
}
fn copy_content(source: &Path, target: &Path) -> Result<()> {
    // Preserve the revision store's permissions for read-only originals.
    let mut input = fs::File::open(source).map_err(io)?;
    let mut output = fs::File::create(target).map_err(io)?;
    std::io::copy(&mut input, &mut output).map_err(io)?;
    Ok(())
}
fn link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_type().is_symlink() || meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}
fn file_name(path: &Path) -> Result<&str> {
    path.file_name()
        .and_then(|x| x.to_str())
        .ok_or_else(|| BAD_PATH.into())
}

// Resolve the effective destination for confirmation, including a not-yet
// created parent. Never let an export target the private revision store.
fn external(root: &Path, raw: &str) -> Result<PathBuf> {
    outputs::validate_path(raw)?;
    let requested = root.join(raw);
    let filename = file_name(&requested)?;
    format(filename)?;
    let mut ancestor = requested.parent().ok_or(BAD_PATH)?;
    let mut pending = Vec::new();
    while !ancestor.try_exists().map_err(io)? {
        pending.push(file_name(ancestor)?);
        ancestor = ancestor.parent().ok_or(BAD_PATH)?;
    }
    let mut parent = ancestor.canonicalize().map_err(io)?;
    if !parent.is_dir() {
        return Err(BAD_PATH.into());
    }
    for part in pending.iter().rev() {
        parent.push(part);
    }
    let path = parent.join(filename);
    match fs::symlink_metadata(&path) {
        Ok(meta) if link(&meta) || !meta.is_file() => return Err(BAD_PATH.into()),
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(io(e)),
        _ => {}
    }
    let private = crate::workbench::home()?;
    let private = private.canonicalize().unwrap_or(private);
    if path.starts_with(&private) {
        return Err(BAD_PATH.into());
    }
    Ok(path)
}
fn inspect(path: &Path) -> Result<Value> {
    let name = file_name(path)?;
    let display = outputs::display_path(path);
    let ext = format(name)?;
    if !path.try_exists().map_err(io)? {
        return Ok(
            json!({"source":"client","exists":false,"version":"missing","name":name,"path":display,"format":ext}),
        );
    }
    let mut row = attachments::stat(path)?;
    let digest = outputs::file_hash(path)?;
    if attachments::stat(path)?["version"] != row["version"] {
        return Err(SOURCE.into());
    }
    row["sha256"] = json!(digest);
    row["format"] = json!(ext);
    row["source"] = json!("client");
    row["exists"] = json!(true);
    row["path"] = json!(display);
    Ok(row)
}
fn existing(root: &Path, p: &Value) -> Result<(PathBuf, Value)> {
    let source = external(root, required(p, "path")?)?;
    let row = inspect(&source)?;
    if row["exists"] != true {
        return Err("ARTIFACT_PATH_NOT_FOUND".into());
    }
    if row["version"] != p["version"] || row["sha256"] != p["sha256"] {
        return Err(SOURCE.into());
    }
    Ok((source, row))
}
fn export(
    store: &mut Store,
    root: &Path,
    p: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
    let id = required(p, "artifactId")?;
    let revision = required(p, "revision")?;
    let (metadata, blob) = store.get(id, revision)?;
    let destination = external(root, required(p, "path")?)?;
    let target = inspect(&destination)?;
    if target["format"] != metadata["format"] {
        return Err("ARTIFACT_EXTENSION_MISMATCH".into());
    }
    if target["version"] != p["expectedVersion"] || target["sha256"] != p["expectedSha256"] {
        return Err(TARGET.into());
    }
    if target["exists"] == true && p["overwrite"] != true {
        return Err("ARTIFACT_OVERWRITE_REQUIRED".into());
    }
    let mut files = outputs::Outputs::new(root.to_owned(), true);
    check(cancel)?;
    let saved=files.call("file/copy",&json!({"path":target["path"],"sourcePath":outputs::display_path(&blob),
        "expectedVersion":target["version"],"expectedSha256":target["sha256"],"overwrite":target["exists"]}),false)
        .map_err(|error|if error.contains("SOURCE_CHANGED")||error.contains("FILE_EXISTS") {TARGET.into()}else{error})?;
    if saved["sha256"] != metadata["sha256"] || saved["verified"] != true {
        return Err("ARTIFACT_SAVE_UNVERIFIED".into());
    }
    // Even if updating history now fails, report the verified file and path.
    // Never mislead a caller into repeating a write that already succeeded.
    let recorded = store.record_export(id, revision, saved.clone());
    Ok(
        json!({"source":"client","status":"saved","recorded":recorded.is_ok(),"saved":saved,
        "artifact":recorded.unwrap_or(metadata)}),
    )
}

fn execute(
    root: &Path,
    owner: &str,
    action: &str,
    p: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
    check(cancel)?;
    if action == "inspect" {
        return inspect(&external(root, required(p, "path")?)?);
    }
    if action == "open" {
        let (_, row) = existing(root, p)?;
        return Ok(row);
    }
    let mut store = Store::new(owner, cancel)?;
    match action {
        "list" | "history" => store.list(p, action == "history"),
        "read" => {
            let (meta, path) = store.get(required(p, "artifactId")?, required(p, "revision")?)?;
            formats::read(&path, &meta, p, cancel)
        }
        "import" => {
            let (path, before) = existing(root, p)?;
            let name = file_name(&path)?;
            let temp = store.stage(&format(name)?)?;
            copy_content(&path, temp.path())?;
            if outputs::file_hash(temp.path())? != before["sha256"]
                || before["version"] != attachments::stat(&path)?["version"]
            {
                return Err(SOURCE.into());
            }
            store.publish(
                temp,
                name,
                None,
                json!({"kind":"import","path":before["path"],
                "version":before["version"],"sha256":before["sha256"]}),
                cancel,
            )
        }
        "create" => {
            let name = required(p, "name")?;
            let ext = format(name)?;
            let temp = store.stage(&ext)?;
            let origin = if p.get("sourceId").is_some() || p.get("sourceRevision").is_some() {
                let (meta, source) =
                    store.get(required(p, "sourceId")?, required(p, "sourceRevision")?)?;
                let origin = formats::extract(&source, temp.path(), &meta, &ext, p, cancel)?;
                if outputs::file_hash(&source)? != meta["sha256"] {
                    return Err("ARTIFACT_CONTENT_CHANGED".into());
                }
                origin
            } else {
                formats::generate(temp.path(), &ext, p, cancel)?;
                json!({"kind":"created"})
            };
            store.publish(temp, name, None, origin, cancel)
        }
        "revise" => {
            let id = required(p, "artifactId")?;
            let revision = required(p, "revision")?;
            let meta = store.head(id, revision)?;
            let name = required(&meta, "name")?;
            let ext = format(name)?;
            let temp = store.stage(&ext)?;
            let mut origin = if p.get("path").is_some() {
                let (source, before) = existing(root, p)?;
                if before["format"] != ext {
                    return Err("ARTIFACT_EXTENSION_MISMATCH".into());
                }
                copy_content(&source, temp.path())?;
                if outputs::file_hash(temp.path())? != before["sha256"]
                    || before["version"] != attachments::stat(&source)?["version"]
                {
                    return Err(SOURCE.into());
                }
                json!({"kind":"import","path":before["path"],"version":before["version"],"sha256":before["sha256"]})
            } else if p.get("restoreRevision").is_some() {
                let restore = required(p, "restoreRevision")?;
                let (prior, source) = store.get(id, restore)?;
                copy_content(&source, temp.path())?;
                if outputs::file_hash(temp.path())? != prior["sha256"] {
                    return Err("ARTIFACT_CONTENT_CHANGED".into());
                }
                json!({"kind":"restore","restored":restore})
            } else {
                let (_, source) = store.get(id, revision)?;
                let origin = formats::edit(&source, temp.path(), &ext, p, cancel)?;
                if outputs::file_hash(&source)? != meta["sha256"] {
                    return Err("ARTIFACT_CONTENT_CHANGED".into());
                }
                origin
            };
            origin["parent"] = json!(revision);
            store.publish(temp, name, Some(id), origin, cancel)
        }
        "export" => export(&mut store, root, p, cancel),
        _ => Err("WORKBENCH_UNSUPPORTED".into()),
    }
}

pub async fn call(
    root: &Path,
    owner: &str,
    action: &str,
    params: &Value,
    cancel: watch::Receiver<bool>,
) -> Result<Value> {
    if owner.is_empty() {
        return Err("OWNER_REQUIRED".into());
    }
    if matches!(action, "open" | "export" | "create" | "revise" | "import")
        && params["confirmed"] != true
    {
        return Err("ARTIFACT_CONFIRMATION_REQUIRED".into());
    }
    let dir = root.to_owned();
    let who = owner.to_owned();
    let operation = action.to_owned();
    let p = params.clone();
    let signal = cancel.clone();
    let result = tokio::task::spawn_blocking(move || execute(&dir, &who, &operation, &p, &signal))
        .await
        .map_err(|_| "ARTIFACT_TASK_INTERRUPTED")??;
    if action == "open" {
        // Open only an independently verified external file, never a mutable
        // handle into the private cache. Opening does not claim a successful edit.
        check(&cancel)?;
        return crate::workbench_files::call(
            root,
            "open",
            &json!({"path":result["path"],"version":result["version"],"confirmed":true}),
            cancel,
        )
        .await;
    }
    Ok(result)
}
