// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Device-local extension registry. The authenticated binding selects a scope.
//! Immutable packages can be shared by threads in that scope, never by secret slots.
use crate::workbench::{home, key};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{LazyLock, Mutex},
};
use tokio::sync::watch;

mod child;
mod hooks;
mod manifest;
mod secrets;
mod transport;

type Result<T> = std::result::Result<T, String>;
use manifest::Manifest;

static CHANGES: LazyLock<watch::Sender<u64>> = LazyLock::new(|| watch::channel(1).0);
static LOCK: Mutex<()> = Mutex::new(());
pub fn subscribe() -> watch::Receiver<u64> {
    CHANGES.subscribe()
}
pub fn invalidate_all() {
    CHANGES.send_modify(|v| *v += 1);
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct Entry {
    revision: String,
    previous: Option<String>,
    enabled: bool,
    source: String,
    dependencies: Vec<String>,
    hooks: BTreeSet<String>,
    slots: Vec<String>,
}
#[derive(Default, Serialize, Deserialize)]
struct Registry {
    revision: u64,
    packages: BTreeMap<String, Entry>,
}
fn safe_hash(s: &str) -> Result<&str> {
    if s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()) {
        Ok(s)
    } else {
        Err("INVALID_REVISION".into())
    }
}
fn scope_dir(scope: &str) -> Result<PathBuf> {
    Ok(home()?.join("extensions").join(safe_hash(scope)?))
}
fn read_registry(dir: &Path) -> Result<Registry> {
    let path = dir.join("installed.json");
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Registry::default()),
        _ => return Err("PLUGIN_REGISTRY_UNREADABLE".into()),
    };
    let config: Registry = serde_json::from_reader(file).map_err(|_| "PLUGIN_REGISTRY_CORRUPT")?;
    for (id, row) in &config.packages {
        manifest::name(id)?;
        safe_hash(&row.revision)?;
        if let Some(prev) = &row.previous {
            safe_hash(prev)?;
        }
        for slot in &row.slots {
            safe_hash(slot)?;
        }
    }
    Ok(config)
}
fn commit(
    dir: &Path,
    registry: &mut Registry,
    revoked: &[String],
    cancel: &watch::Receiver<bool>,
) -> Result<()> {
    let _guard = LOCK.lock().map_err(|_| "PLUGIN_REGISTRY_BUSY")?;
    if *cancel.borrow() {
        return Err("CANCELLED".into());
    }
    if read_registry(dir)?.revision != registry.revision {
        return Err("PLUGIN_CATALOG_CHANGED".into());
    }
    registry.revision += 1;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|_| "PLUGIN_WRITE_FAILED")?;
    serde_json::to_writer(&mut file, registry).map_err(|_| "PLUGIN_WRITE_FAILED")?;
    file.flush()
        .and_then(|_| file.as_file().sync_all())
        .map_err(|_| "PLUGIN_WRITE_FAILED")?;
    file.persist(dir.join("installed.json"))
        .map_err(|_| "PLUGIN_WRITE_FAILED")?;
    invalidate_all();
    // Invalidate active calls before deleting the old credential. A failed
    // deletion is visible; authorization is already removed from the registry.
    let mut failed = false;
    for slot in revoked {
        if secrets::remove(slot).is_err() {
            failed = true;
        }
    }
    if failed {
        return Err("PLUGIN_UPDATED_CREDENTIAL_CLEANUP_PARTIAL".into());
    }
    Ok(())
}
pub fn events() -> BTreeSet<String> {
    let mut events = BTreeSet::new();
    if let Ok(dir) = home().and_then(|d| {
        d.join("extensions")
            .read_dir()
            .map_err(|_| "PLUGIN_STORAGE_MISSING".into())
    }) {
        for scope in dir.flatten() {
            if safe_hash(&scope.file_name().to_string_lossy()).is_err() {
                continue;
            }
            if let Ok(r) = read_registry(&scope.path()) {
                for row in r.packages.values().filter(|p| p.enabled) {
                    events.extend(row.hooks.iter().cloned());
                }
            } else {
                // Fail closed if a registered precondition cannot be read.
                events.extend(
                    [
                        "SessionStart",
                        "UserPromptSubmit",
                        "PreToolUse",
                        "PostToolUse",
                        "Stop",
                    ]
                    .map(String::from),
                );
            }
        }
    }
    events
}
fn package(dir: &Path, id: &str, rev: &str, cancel: &watch::Receiver<bool>) -> Result<Manifest> {
    let path = dir
        .join("packages")
        .join(safe_hash(rev)?)
        .join(manifest::name(id)?);
    let bundle = manifest::parse(&path, cancel)?;
    if bundle.name != id || bundle.hash != rev {
        return Err("PLUGIN_INTEGRITY_FAILED".into());
    }
    Ok(bundle)
}
fn check_dependencies(registry: &Registry, id: &str, dependencies: &[String]) -> Result<()> {
    let mut pending = dependencies.to_vec();
    let mut visited = BTreeSet::new();
    while let Some(dep) = pending.pop() {
        if dep == id {
            return Err("PLUGIN_DEPENDENCY_CYCLE".into());
        }
        if !visited.insert(dep.clone()) {
            continue;
        }
        let Some(row) = registry.packages.get(&dep).filter(|r| r.enabled) else {
            return Err(format!("PLUGIN_DEPENDENCY_REQUIRED: {dep}"));
        };
        pending.extend(row.dependencies.iter().cloned());
    }
    Ok(())
}

fn source(root: &Path, p: &Value, cancel: &watch::Receiver<bool>) -> Result<Manifest> {
    let path = p["path"]
        .as_str()
        .filter(|v| !v.trim().is_empty())
        .ok_or("PLUGIN_SOURCE_REQUIRED")?;
    let path = root
        .join(path)
        .canonicalize()
        .map_err(|_| "PLUGIN_DIRECTORY_MISSING")?;
    // Never stage a parent of the store into itself.
    if let Ok(store) = home()?.canonicalize() {
        if store.starts_with(&path) || path.starts_with(&store) {
            return Err("PLUGIN_STORE_OVERLAP".into());
        }
    }
    manifest::parse(&path, cancel)
}
fn describe(
    scope: &str,
    dir: &Path,
    reg: &Registry,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
    let mut rows = Vec::new();
    for (id, entry) in &reg.packages {
        if *cancel.borrow() {
            return Err("CANCELLED".into());
        }
        let mut info = package(dir, id, &entry.revision, cancel)
            .map(|b| b.describe(scope))
            .unwrap_or_else(|e| json!({"id":id,"revision":entry.revision,"error":e}));
        info["enabled"] = json!(entry.enabled);
        info["previous"] = json!(entry.previous);
        info["source"] = json!(entry.source);
        rows.push(info);
    }
    Ok(json!({"scope":scope,"catalogRevision":reg.revision,"packages":rows}))
}

pub fn local(method: &str, p: &Value) -> Result<Value> {
    let scope = p["scope"].as_str().ok_or("CREDENTIAL_SCOPE_REQUIRED")?;
    let dir = scope_dir(scope)?;
    let _guard = LOCK.lock().map_err(|_| "PLUGIN_REGISTRY_BUSY")?;
    let registry = read_registry(&dir)?;
    if method == "connector/credential" {
        let slot = p["slot"].as_str().ok_or("CREDENTIAL_SLOT_INVALID")?;
        if !registry
            .packages
            .values()
            .any(|e| e.slots.iter().any(|s| s == slot))
        {
            return Err("CREDENTIAL_SLOT_UNKNOWN".into());
        }
        return secrets::local(p);
    }
    // Only the local confirmation screen can see command arguments and hook bodies.
    let (_sender, cancel) = watch::channel(false);
    let id = p["id"].as_str().ok_or("PLUGIN_NAME_INVALID")?;
    let rev = p["revision"].as_str().ok_or("PLUGIN_PREVIEW_REQUIRED")?;
    let bundle = if let Some(raw) = p["path"].as_str() {
        if !Path::new(raw).is_absolute() {
            return Err("PLUGIN_DIRECTORY_REQUIRED".into());
        }
        manifest::parse(Path::new(raw), &cancel)?
    } else {
        package(&dir, id, rev, &cancel)?
    };
    if bundle.hash != rev || bundle.name != id {
        return Err("PLUGIN_PREVIEW_CHANGED".into());
    }
    let hooks = bundle
        .hooks
        .iter()
        .map(|h| json!({"event":h.event,"command":h.command}))
        .collect::<Vec<_>>();
    let commands = bundle
        .servers
        .iter()
        .map(|s| json!({"name":s.name,"command":s.command,"args":s.args,"env":s.envs}))
        .collect::<Vec<_>>();
    Ok(json!({"hooks":hooks,"commands":commands}))
}
async fn probe(bundle: &Manifest, scope: &str) -> Result<()> {
    for server in &bundle.servers {
        let mut conn = transport::Connection::connect(bundle, server, scope).await?;
        let result = conn
            .run(bundle, &server.name, scope, "discover", &json!({}))
            .await;
        conn.close().await;
        result?;
    }
    Ok(())
}

async fn handle(
    root: &Path,
    scope: &str,
    owner: &str,
    action: &str,
    p: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
    let dir = scope_dir(scope)?;
    let mut reg = read_registry(&dir)?;
    if action == "list" {
        return describe(scope, &dir, &reg, cancel);
    }
    if action == "preview" {
        let candidate = source(root, p, cancel)?;
        let installed = reg.packages.get(&candidate.name);
        let mut info = candidate.describe(scope);
        info["scope"] = json!(scope);
        info["source"] = json!(candidate.root);
        info["catalogRevision"] = json!(reg.revision);
        info["replaces"] = json!(installed.map(|r| r.revision.as_str()));
        info["dependencyError"] =
            json!(check_dependencies(&reg, &candidate.name, &candidate.deps).err());
        return Ok(info);
    }
    if action == "hook" {
        let mut bundles = Vec::new();
        for (id, entry) in &reg.packages {
            if entry.enabled && entry.hooks.contains(p["event"].as_str().unwrap_or("")) {
                check_dependencies(&reg, id, &entry.dependencies)?;
                bundles.push(package(&dir, id, &entry.revision, cancel)?);
            }
        }
        return hooks::dispatch(root, owner, &bundles, p).await;
    }
    let id = manifest::name(p["id"].as_str().ok_or("PLUGIN_NAME_INVALID")?)?;
    let expected = safe_hash(p["revision"].as_str().ok_or("PLUGIN_PREVIEW_REQUIRED")?)?;
    let old = reg.packages.get(id).cloned();
    let entry = if action == "install" {
        None
    } else {
        Some(
            old.as_ref()
                .filter(|r| r.revision == expected)
                .ok_or("PLUGIN_REVISION_CHANGED")?,
        )
    };
    if matches!(action, "discover" | "call" | "skill.read") {
        let row = entry.ok_or("PLUGIN_MISSING")?;
        if !row.enabled {
            return Err("PLUGIN_DISABLED".into());
        }
        check_dependencies(&reg, id, &row.dependencies)?;
        let bundle = package(&dir, id, expected, cancel)?;
        if action == "skill.read" {
            let path = p["skill"]
                .as_str()
                .filter(|v| bundle.skills.iter().any(|k| k == v))
                .ok_or("PLUGIN_SKILL_INVALID")?;
            let content = fs::read_to_string(bundle.root.join(path))
                .map_err(|_| "PLUGIN_SKILL_UNREADABLE")?;
            return Ok(
                json!({"id":id,"revision":expected,"skill":path,"content":content,"untrusted":true}),
            );
        }
        if p["confirmed"] != true {
            return Err("MCP_CONFIRM_REQUIRED".into());
        }
        let server = bundle
            .servers
            .iter()
            .find(|s| p["server"] == s.name)
            .ok_or("MCP_SERVER_MISSING")?;
        let mut conn = transport::Connection::connect(&bundle, server, scope).await?;
        let result = conn.run(&bundle, &server.name, scope, action, p).await;
        conn.close().await;
        return result;
    }
    if p["confirmed"] != true || p["catalogRevision"] != reg.revision {
        return Err("PLUGIN_PREVIEW_CHANGED".into());
    }
    let mut revoke = vec![];
    match action {
        "install" | "rollback" => {
            let (bundle, origin) = if action == "install" {
                let candidate = source(root, p, cancel)?;
                if candidate.hash != expected || candidate.name != id {
                    return Err("PLUGIN_PREVIEW_CHANGED".into());
                }
                if old.as_ref().is_some_and(|e| e.revision == expected) {
                    return Err("PLUGIN_ALREADY_INSTALLED".into());
                }
                let origin = candidate.root.to_string_lossy().to_string();
                if old.as_ref().is_some_and(|e| e.source != origin) && p["replaceSource"] != true {
                    return Err("PLUGIN_CONFLICTING_SOURCE".into());
                }
                let staged = candidate.stage(&dir.join("packages"), cancel)?;
                (staged, origin)
            } else {
                let row = entry.ok_or("PLUGIN_MISSING")?;
                let prior = row.previous.as_deref().ok_or("PLUGIN_NO_ROLLBACK")?;
                if p["previous"] != prior {
                    return Err("PLUGIN_PREVIEW_CHANGED".into());
                }
                (package(&dir, id, prior, cancel)?, row.source.clone())
            };
            check_dependencies(&reg, id, &bundle.deps)?;
            let slots = bundle
                .servers
                .iter()
                .filter(|s| s.system_token)
                .map(|s| secrets::slot(scope, id, &bundle.hash, &s.name))
                .collect::<Vec<_>>();
            // A new credential scope is never filled from the previous version.
            // Pause the switch until the user signs in if the service needs it.
            let enabled = old.as_ref().is_some_and(|e| e.enabled) && slots.is_empty();
            if enabled {
                probe(&bundle, scope).await?;
            }
            if let Some(row) = &old {
                revoke = row.slots.clone();
            }
            reg.packages.insert(
                id.to_owned(),
                Entry {
                    revision: bundle.hash,
                    source: origin,
                    previous: old.map(|x| x.revision),
                    enabled,
                    dependencies: bundle.deps,
                    hooks: bundle.hooks.into_iter().map(|h| h.event).collect(),
                    slots,
                },
            );
        }
        "enable" => {
            let row = entry.ok_or("PLUGIN_MISSING")?;
            check_dependencies(&reg, id, &row.dependencies)?;
            let bundle = package(&dir, id, expected, cancel)?;
            probe(&bundle, scope).await?;
            reg.packages.get_mut(id).ok_or("PLUGIN_MISSING")?.enabled = true;
        }
        "remove" | "disable" => {
            let row = entry.ok_or("PLUGIN_MISSING")?;
            if let Some((dependent, _)) = reg
                .packages
                .iter()
                .find(|(_, v)| v.enabled && v.dependencies.iter().any(|d| d == id))
            {
                return Err(format!("PLUGIN_IN_USE: {dependent}"));
            }
            if action == "remove" {
                revoke = row.slots.clone();
                reg.packages.remove(id);
            } else {
                reg.packages.get_mut(id).ok_or("PLUGIN_MISSING")?.enabled = false;
            }
        }
        _ => return Err("EXTENSION_ACTION_UNSUPPORTED".into()),
    }
    commit(&dir, &mut reg, &revoke, cancel)?;
    describe(scope, &dir, &reg, cancel)
}

pub async fn call(
    root: &Path,
    owner: &str,
    action: &str,
    p: &Value,
    mut cancel: watch::Receiver<bool>,
) -> Result<Value> {
    let parts: Vec<String> = serde_json::from_str(owner).map_err(|_| "OWNER_MISMATCH")?;
    if parts.len() != 4 {
        return Err("OWNER_MISMATCH".into());
    }
    let scope = key(&json!([
        std::env::var("YUAN_PLATFORM_NAMESPACE").unwrap_or_default(),
        &parts[..3]
    ])
    .to_string());
    let mut revoked = subscribe();
    let registration = cancel.clone();
    let unknown = if action == "call" {
        "_RESULT_UNKNOWN"
    } else {
        ""
    };
    tokio::select! {
        biased;
        _=cancel.changed()=>Err(format!("EXTENSION_CANCELLED{unknown}")),
        _=revoked.changed()=>Err(format!("EXTENSION_REVOKED{unknown}")),
        result=handle(root,&scope,owner,action,p,&registration)=>result,
    }
}
