// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;
use std::path::Component;

#[derive(Debug, Clone)]
pub struct Service {
    pub name: String,
    pub command: Option<String>,
    pub url: Option<String>,
    pub args: Vec<String>,
    pub envs: BTreeMap<String, String>,
    pub bearer: Option<String>,
    pub system_token: bool,
    pub protocol: String,
}
#[derive(Clone, Debug)]
pub struct Hook {
    pub event: String,
    pub matcher: Option<String>,
    pub command: String,
    pub timeout: u64,
}
#[derive(Clone, Debug)]
pub struct Manifest {
    pub name: String,
    pub version: String,
    pub hash: String,
    pub root: PathBuf,
    pub servers: Vec<Service>,
    pub skills: Vec<String>,
    pub hooks: Vec<Hook>,
    pub files: Vec<PathBuf>,
    pub deps: Vec<String>,
}
pub fn name(input: &str) -> Result<&str> {
    if input.is_empty()
        || matches!(input, "." | "..")
        || input.trim() != input
        || !input
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.' | '@'))
    {
        return Err("PLUGIN_NAME_INVALID".into());
    }
    Ok(input)
}
fn envname(input: &str) -> Result<String> {
    let value = input
        .strip_prefix("${")
        .and_then(|v| v.strip_suffix('}'))
        .unwrap_or(input);
    let value = value.strip_prefix("env:").unwrap_or(value);
    if value.is_empty()
        || value.starts_with(|c: char| c.is_ascii_digit())
        || !value
            .bytes()
            .all(|b| b == b'_' || b.is_ascii_alphanumeric())
        || value.to_uppercase().starts_with("YUAN_PLATFORM_")
    {
        return Err("PLUGIN_ENV_REFERENCE_INVALID".into());
    }
    Ok(value.to_owned())
}
fn texts(input: &Value) -> Result<Vec<String>> {
    if input.is_null() {
        return Ok(vec![]);
    }
    input
        .as_array()
        .ok_or("PLUGIN_LIST_INVALID")?
        .iter()
        .map(|v| {
            v.as_str()
                .filter(|s| !s.contains('\0'))
                .map(str::to_owned)
                .ok_or("PLUGIN_LIST_INVALID".into())
        })
        .collect()
}
fn safe_relative(path: &str) -> Result<()> {
    if path.is_empty()
        || path.contains('\\') && cfg!(unix)
        || path.contains(':')
        || Path::new(path)
            .components()
            .any(|p| !matches!(p, Component::Normal(_) | Component::CurDir))
    {
        return Err("PLUGIN_COMPONENT_OUTSIDE_BUNDLE".into());
    }
    Ok(())
}
fn load_json(root: &Path, path: &str) -> Result<Value> {
    safe_relative(path)?;
    let file = root.join(path);
    if !file.canonicalize().is_ok_and(|p| p.starts_with(root)) || !file.is_file() {
        return Err("PLUGIN_COMPONENT_MISSING".into());
    }
    serde_json::from_reader(fs::File::open(file).map_err(|_| "PLUGIN_MANIFEST_INVALID")?)
        .map_err(|_| "PLUGIN_MANIFEST_INVALID".into())
}
fn safe_link(metadata: &fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes() & 0x400 != 0 {
            return false;
        }
    }
    true
}
fn collect(root: &Path, cancel: &watch::Receiver<bool>) -> Result<Vec<PathBuf>> {
    let mut pending = vec![root.to_owned()];
    let mut files = Vec::new();
    while let Some(dir) = pending.pop() {
        if *cancel.borrow() {
            return Err("CANCELLED".into());
        }
        for item in dir.read_dir().map_err(|_| "PLUGIN_SOURCE_UNREADABLE")? {
            let item = item.map_err(|_| "PLUGIN_SOURCE_UNREADABLE")?;
            if item.file_name() == ".git" {
                continue;
            }
            let p = item.path();
            let m = p
                .symlink_metadata()
                .map_err(|_| "PLUGIN_SOURCE_UNREADABLE")?;
            if !safe_link(&m) {
                return Err("PLUGIN_LINK_REJECTED".into());
            }
            if m.is_dir() {
                pending.push(p);
            } else if m.is_file() {
                let rel = p
                    .strip_prefix(root)
                    .map_err(|_| "PLUGIN_COMPONENT_OUTSIDE_BUNDLE")?
                    .to_owned();
                if rel.to_str().is_none() {
                    return Err("PLUGIN_PATH_ENCODING".into());
                }
                files.push(rel);
            } else {
                return Err("PLUGIN_FILE_TYPE_INVALID".into());
            }
        }
    }
    files.sort();
    Ok(files)
}
fn hash_files(root: &Path, files: &[PathBuf], cancel: &watch::Receiver<bool>) -> Result<String> {
    let mut digest = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    for rel in files {
        let path = rel
            .to_str()
            .ok_or("PLUGIN_PATH_ENCODING")?
            .replace('\\', "/");
        digest.update((path.len() as u64).to_be_bytes());
        digest.update(path.as_bytes());
        let file = root.join(rel);
        if !file.canonicalize().is_ok_and(|v| v.starts_with(root)) {
            return Err("PLUGIN_COMPONENT_OUTSIDE_BUNDLE".into());
        }
        let mut input = fs::File::open(file).map_err(|_| "PLUGIN_READ_FAILED")?;
        let mut contents = Sha256::new();
        loop {
            if *cancel.borrow() {
                return Err("CANCELLED".into());
            }
            let n = input.read(&mut buffer).map_err(|_| "PLUGIN_READ_FAILED")?;
            if n == 0 {
                break;
            }
            contents.update(&buffer[..n]);
        }
        digest.update(contents.finalize());
    }
    Ok(format!("{:x}", digest.finalize()))
}
fn service(id: &str, cfg: &Value) -> Result<Service> {
    let name = name(id)?.to_owned();
    if !cfg.is_object() {
        return Err("MCP_CONFIG_INVALID".into());
    }
    let command = cfg["command"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let url = cfg["url"].as_str().map(str::to_owned);
    if command.is_some() == url.is_some() {
        return Err("MCP_TRANSPORT_INVALID".into());
    }
    if let Some(url) = &url {
        let parsed = url::Url::parse(url).map_err(|_| "MCP_URL_INVALID")?;
        let local = matches!(parsed.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.fragment().is_some()
            || !(parsed.scheme() == "https" || (local && parsed.scheme() == "http"))
            || parsed.query().is_some()
        {
            return Err("MCP_URL_INVALID".into());
        }
    }
    if cfg
        .get("headers")
        .is_some_and(|v| v.as_object().is_none_or(|m| !m.is_empty()))
        || cfg.get("token").is_some()
        || cfg.get("apiKey").is_some()
        || cfg.get("bearer_token").is_some()
    {
        return Err("MCP_USE_CREDENTIAL_REFERENCE".into());
    }
    let mut envs = BTreeMap::new();
    if let Some(values) = cfg.get("env") {
        for (k, v) in values.as_object().ok_or("PLUGIN_ENV_REFERENCE_INVALID")? {
            let reference = v
                .as_str()
                .filter(|s| s.starts_with("${") && s.ends_with('}'))
                .ok_or("MCP_USE_CREDENTIAL_REFERENCE")?;
            envs.insert(envname(k)?, envname(reference)?);
        }
    }
    for name in texts(&cfg["env_vars"])? {
        envs.insert(envname(&name)?, envname(&name)?);
    }
    let bearer = cfg
        .get("bearer_token_env_var")
        .or_else(|| cfg.get("bearerTokenEnvVar"))
        .map(|v| envname(v.as_str().unwrap_or("")))
        .transpose()?;
    let system_token = cfg["credential"] == "system";
    let protocol = cfg["protocol"].as_str().unwrap_or("auto").to_owned();
    if !matches!(protocol.as_str(), "auto" | "modern" | "legacy")
        || (system_token && bearer.is_some())
        || (command.is_some() && (bearer.is_some() || system_token))
    {
        return Err("MCP_CONFIG_INVALID".into());
    }
    Ok(Service {
        name,
        command,
        url,
        args: texts(&cfg["args"])?,
        envs,
        bearer,
        system_token,
        protocol,
    })
}

fn components(root: &Path, setting: &Value, defaults: &[&str]) -> Result<Vec<Value>> {
    if setting.is_object() {
        return Ok(vec![setting.clone()]);
    }
    let paths = if setting.is_null() {
        defaults
            .iter()
            .find(|p| root.join(p).exists())
            .map(|p| vec![(*p).to_owned()])
            .unwrap_or_default()
    } else if let Some(path) = setting.as_str() {
        vec![path.to_owned()]
    } else {
        texts(setting)?
    };
    paths.iter().map(|path| load_json(root, path)).collect()
}
pub fn parse(root: &Path, cancel: &watch::Receiver<bool>) -> Result<Manifest> {
    let root = root
        .canonicalize()
        .map_err(|_| "PLUGIN_DIRECTORY_MISSING")?;
    if !root.is_dir() {
        return Err("PLUGIN_DIRECTORY_REQUIRED".into());
    }
    let files = collect(&root, cancel)?;
    let hash = hash_files(&root, &files, cancel)?;
    let manifest = if root.join("plugin.json").is_file() {
        load_json(&root, "plugin.json")?
    } else if root.join(".codex-plugin/plugin.json").is_file() {
        load_json(&root, ".codex-plugin/plugin.json")?
    } else if root.join("mcp.json").is_file() || root.join(".mcp.json").is_file() {
        // A standalone MCP folder can be imported without creating a second manifest.
        json!({"name":root.file_name().and_then(|v|v.to_str()),"version":"local"})
    } else {
        return Err("PLUGIN_MANIFEST_MISSING".into());
    };
    let id = name(manifest["name"].as_str().ok_or("PLUGIN_NAME_INVALID")?)?.to_owned();
    let version = manifest["version"].as_str().unwrap_or("local").to_owned();
    let mut services = Vec::new();
    let mut seen = BTreeSet::new();
    for config in components(&root, &manifest["mcpServers"], &["mcp.json", ".mcp.json"])? {
        let servers = config
            .get("mcpServers")
            .or_else(|| config.get("servers"))
            .unwrap_or(&config);
        for (id, definition) in servers.as_object().ok_or("MCP_CONFIG_INVALID")? {
            if id == "$schema" {
                continue;
            }
            if !seen.insert(id.to_owned()) {
                return Err("MCP_DUPLICATE_SERVER".into());
            }
            services.push(service(id, definition)?);
        }
    }
    let defs = manifest
        .get("hooks")
        .unwrap_or(&manifest["extensions"]["com.openai"]["hooks"]);
    let mut hooks = Vec::new();
    for config in components(&root, defs, &["hooks/hooks.json", "hooks.json"])? {
        let events = config
            .get("hooks")
            .unwrap_or(&config)
            .as_object()
            .ok_or("HOOK_CONFIG_INVALID")?;
        for (event, groups) in events {
            if event == "$schema" {
                continue;
            }
            if !matches!(
                event.as_str(),
                "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "Stop" | "SessionStart"
            ) {
                return Err(format!("HOOK_EVENT_UNSUPPORTED: {event}"));
            }
            for group in groups.as_array().ok_or("HOOK_CONFIG_INVALID")? {
                let matcher = group["matcher"].as_str().map(str::to_owned);
                if let Some(pattern) = matcher.as_ref().filter(|s| *s != "*") {
                    regex::Regex::new(pattern).map_err(|_| "HOOK_MATCHER_INVALID")?;
                }
                for row in group["hooks"].as_array().ok_or("HOOK_CONFIG_INVALID")? {
                    if row["type"] != "command" {
                        return Err("HOOK_TYPE_UNSUPPORTED".into());
                    }
                    let command = row["command"]
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .ok_or("HOOK_CONFIG_INVALID")?;
                    let timeout = row["timeout"].as_u64().unwrap_or(30);
                    if timeout == 0 {
                        return Err("HOOK_TIMEOUT_INVALID".into());
                    }
                    hooks.push(Hook {
                        event: event.clone(),
                        matcher: matcher.clone(),
                        command: command.to_owned(),
                        timeout,
                    });
                }
            }
        }
    }
    let dirs = match &manifest["skills"] {
        Value::Null => vec!["skills".to_owned()],
        Value::String(s) => vec![s.clone()],
        other => texts(other)?,
    };
    for dir in &dirs {
        safe_relative(dir)?;
    }
    let skills = files
        .iter()
        .filter(|p| {
            p.file_name().is_some_and(|n| n == "SKILL.md")
                && dirs
                    .iter()
                    .any(|dir| p.starts_with(dir.trim_start_matches("./")))
        })
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .collect::<Vec<_>>();
    if skills.is_empty() && hooks.is_empty() && services.is_empty() {
        return Err("PLUGIN_NO_SUPPORTED_COMPONENTS".into());
    }
    if !manifest["apps"].is_null() || !manifest["interfaces"].is_null() {
        return Err("PLUGIN_HOSTED_COMPONENT_UNAVAILABLE".into());
    }
    let deps = texts(&manifest["dependencies"])?;
    for dep in &deps {
        name(dep)?;
    }
    Ok(Manifest {
        name: id,
        version,
        hash,
        root,
        servers: services,
        skills,
        hooks,
        files,
        deps,
    })
}

impl Manifest {
    pub fn describe(&self, scope: &str) -> Value {
        let servers=self.servers.iter().map(|s|{
            let slot=secrets::slot(scope,&self.name,&self.hash,&s.name);
            let vars=s.envs.values().chain(s.bearer.iter()).collect::<Vec<_>>();
            json!({"name":s.name,"transport":if s.command.is_some(){"stdio"}else{"http"},"protocol":s.protocol,
                "url":s.url,"command":s.command,"env":vars,"credentialSlot":if s.system_token{Some(slot)}else{None}})
        }).collect::<Vec<_>>();
        let hooks = self
            .hooks
            .iter()
            .map(|h| json!({"event":h.event,"matcher":h.matcher,"timeout":h.timeout}))
            .collect::<Vec<_>>();
        json!({"id":self.name,"version":self.version,"revision":self.hash,"servers":servers,
            "dependencies":self.deps,"skills":self.skills,"hooks":hooks,"fileCount":self.files.len()})
    }
    pub fn stage(&self, dir: &Path, cancel: &watch::Receiver<bool>) -> Result<Manifest> {
        fs::create_dir_all(dir).map_err(|_| "PLUGIN_WRITE_FAILED")?;
        // A dedicated immutable snapshot keeps an unrelated edit in the source
        // folder from changing a previously authorized command or hook.
        let temp = tempfile::Builder::new()
            .prefix("candidate-")
            .tempdir_in(dir)
            .map_err(|_| "PLUGIN_WRITE_FAILED")?;
        let staged = temp.path().join(&self.name);
        for rel in &self.files {
            if *cancel.borrow() {
                return Err("CANCELLED".into());
            }
            let src = self.root.join(rel);
            let dst = staged.join(rel);
            if !src.canonicalize().is_ok_and(|p| p.starts_with(&self.root)) {
                return Err("PLUGIN_COMPONENT_OUTSIDE_BUNDLE".into());
            }
            fs::create_dir_all(dst.parent().unwrap()).map_err(|_| "PLUGIN_WRITE_FAILED")?;
            fs::copy(src, dst).map_err(|_| "PLUGIN_WRITE_FAILED")?;
        }
        let checked = parse(&staged, cancel)?;
        if checked.hash != self.hash || checked.name != self.name {
            return Err("PLUGIN_PREVIEW_CHANGED".into());
        }
        let target = dir.join(&self.hash);
        if !target.exists() {
            fs::rename(temp.path(), &target).map_err(|_| "PLUGIN_WRITE_FAILED")?;
        }
        let selected = parse(&target.join(&self.name), cancel)?;
        if selected.hash != self.hash || selected.name != self.name {
            return Err("PLUGIN_INTEGRITY_FAILED".into());
        }
        Ok(selected)
    }
}
