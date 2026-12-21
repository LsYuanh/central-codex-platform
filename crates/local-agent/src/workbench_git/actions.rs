// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
use std::{collections::HashMap, time::Instant};
use tokio::process::Command;

struct Running {
    path: PathBuf,
    stop: watch::Sender<bool>,
}
type Key = (String, String);
static JOBS: LazyLock<Mutex<HashMap<Key, Running>>> = LazyLock::new(Default::default);

struct Guard(Key);
impl Drop for Guard {
    fn drop(&mut self) {
        if let Ok(mut jobs) = JOBS.lock() {
            jobs.remove(&self.0);
        }
    }
}

pub(super) fn busy_in(path: &Path) -> bool {
    JOBS.lock()
        .map(|jobs| jobs.values().any(|run| run.path.starts_with(path)))
        .unwrap_or(true)
}

pub(super) fn cancel(owner: &str, p: &Value) -> GitResult<Value> {
    let run_id = required(p, "runId")?;
    let jobs = JOBS.lock().map_err(|_| "GIT_BUSY")?;
    let job = jobs
        .get(&(owner.to_owned(), run_id.to_owned()))
        .ok_or("ACTION_NOT_RUNNING")?;
    job.stop.send(true).map_err(|_| "ACTION_NOT_RUNNING")?;
    Ok(json!({"runId":run_id,"state":"cancelling"}))
}

fn variable(name: &str) -> bool {
    !name.is_empty() && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

fn normalize(raw: &Value) -> GitResult<Value> {
    let os = std::env::consts::OS;
    let choose = |field: &str| {
        let local = &raw["platforms"][os][field];
        if local.is_null() { &raw[field] } else { local }
    };
    let id = required(raw, "id")?;
    let label = raw["label"].as_str().unwrap_or(id);
    let executable = choose("program")
        .as_str()
        .filter(|s| !s.is_empty() && !s.contains(['\0', '\r', '\n']))
        .ok_or("ACTION_CONFIG_INVALID")?;
    let argv = choose("args");
    let env = choose("env");
    let mut args = Vec::new();
    let mut refs = HashMap::new();
    if !argv.is_null() {
        for arg in argv.as_array().ok_or("ACTION_CONFIG_INVALID")? {
            args.push(
                arg.as_str()
                    .filter(|s| !s.contains('\0'))
                    .ok_or("ACTION_CONFIG_INVALID")?,
            );
        }
    }
    // Only references are sent to the UI. Their values stay on this device.
    if !env.is_null() {
        for (dest, source) in env.as_object().ok_or("ACTION_CONFIG_INVALID")? {
            let source = source.as_str().ok_or("ACTION_CONFIG_INVALID")?;
            let upper = source.to_ascii_uppercase();
            if !variable(dest)
                || !variable(source)
                || upper.starts_with("YUAN_")
                || upper.starts_with("CODEXIA_")
            {
                return Err("ACTION_CONFIG_INVALID".into());
            }
            refs.insert(dest, source);
        }
    }
    Ok(json!({"id":id,"label":label,"program":executable,"args":args,"env":refs}))
}

pub(super) fn list(root: &Path) -> GitResult<Value> {
    let config = root.join(".yuanzhou/actions.json");
    let npm = root.join("package.json");
    let cargo = root.join("Cargo.toml");
    let source = if config.is_file() {
        config
    } else if npm.is_file() {
        npm
    } else if cargo.is_file() {
        cargo
    } else {
        return Ok(json!({"source":display_path(&config),"actions":[],"os":std::env::consts::OS}));
    };
    let bytes = fs::read(&source).map_err(io_error)?;
    let mut actions = Vec::new();
    let source_name = source.file_name().and_then(|s| s.to_str()).unwrap_or("");
    match source_name {
        "Cargo.toml" => {
            for action in ["fetch", "check", "test", "build", "run"] {
                actions.push(normalize(
                    &json!({"id":action,"program":"cargo","args":[action]}),
                )?);
            }
        }
        "package.json" => {
            let pkg: Value = serde_json::from_slice(&bytes).map_err(|_| "ACTION_CONFIG_INVALID")?;
            actions.push(normalize(
                &json!({"id":"install","program":"npm","args":["install"]}),
            )?);
            if let Some(scripts) = pkg["scripts"].as_object() {
                for name in scripts.keys() {
                    if name.starts_with('-') || name.is_empty() {
                        continue;
                    }
                    actions.push(normalize(&json!({"id":format!("npm:{name}"),"label":name,"program":"npm","args":["run",name]}))?);
                }
            }
        }
        _ => {
            let doc: Value = serde_json::from_slice(&bytes).map_err(|_| "ACTION_CONFIG_INVALID")?;
            let mut ids = HashSet::new();
            for raw in doc["actions"].as_array().ok_or("ACTION_CONFIG_INVALID")? {
                let key = required(raw, "id")?;
                if !ids.insert(key) {
                    return Err("ACTION_CONFIG_INVALID".into());
                }
                actions.push(normalize(raw)?);
            }
        }
    }
    let source = display_path(&source.canonicalize().map_err(io_error)?);
    let version = digest(format!(
        "{source}:{}:{}",
        std::env::consts::OS,
        digest(bytes)
    ));
    Ok(json!({"source":source,"version":version,"actions":actions,"os":std::env::consts::OS}))
}

fn redact(bytes: &[u8], secrets: &[String], truncated: bool) -> String {
    let mut text = String::from_utf8_lossy(bytes).into_owned();
    for secret in secrets {
        text = text.replace(secret, "[redacted]");
        if truncated {
            let min = text.len().saturating_sub(secret.len());
            if let Some(index) = (min..text.len())
                .find(|i| text.is_char_boundary(*i) && secret.starts_with(&text[*i..]))
            {
                text.truncate(index);
            }
        }
    }
    text
}

pub(super) async fn run(
    path: &Path,
    owner: &str,
    p: &Value,
    mut cancel: watch::Receiver<bool>,
) -> GitResult<Value> {
    let config = list(path)?;
    let id = required(p, "id")?;
    let run_id = required(p, "runId")?;
    Uuid::parse_str(run_id).map_err(|_| "ACTION_RUN_ID_INVALID")?;
    if required(p, "sourceVersion")? != config["version"].as_str().unwrap_or("") {
        return Err("ACTION_SOURCE_CHANGED".into());
    }
    let action = config["actions"]
        .as_array()
        .and_then(|rows| rows.iter().find(|v| v["id"] == id))
        .ok_or("ACTION_NOT_FOUND")?;
    let command_name = required(action, "program")?;
    let executable = if Path::new(command_name).components().count() > 1 {
        crate::workspace::resolve(path, command_name)?
    } else {
        program(command_name).ok_or("ACTION_PROGRAM_UNAVAILABLE")?
    };
    let mut cmd = Command::new(executable);
    cmd.current_dir(path);
    for arg in action["args"].as_array().ok_or("ACTION_CONFIG_INVALID")? {
        cmd.arg(arg.as_str().ok_or("ACTION_CONFIG_INVALID")?);
    }
    // Project commands inherit ordinary toolchain settings. Credentials must
    // be opted in explicitly using the local env reference map.
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_uppercase();
        if [
            "TOKEN",
            "SECRET",
            "KEY",
            "PASSWORD",
            "CREDENTIAL",
            "YUAN_",
            "CODEXIA_",
        ]
        .iter()
        .any(|s| name.contains(s))
        {
            cmd.env_remove(key);
        }
    }
    let mut secrets = Vec::new();
    for (dest, source) in action["env"].as_object().ok_or("ACTION_CONFIG_INVALID")? {
        let source = source.as_str().ok_or("ACTION_CONFIG_INVALID")?;
        let value = std::env::var(source)
            .ok()
            .filter(|v| !v.is_empty())
            .ok_or("ACTION_CREDENTIAL_MISSING")?;
        cmd.env(dest, &value);
        secrets.push(value);
    }
    let key = (owner.to_owned(), run_id.to_owned());
    let (tx, rx) = watch::channel(false);
    {
        let mut jobs = JOBS.lock().map_err(|_| "GIT_BUSY")?;
        if jobs.contains_key(&key) {
            return Err("ACTION_ALREADY_RUNNING".into());
        }
        jobs.insert(
            key.clone(),
            Running {
                path: path.to_owned(),
                stop: tx.clone(),
            },
        );
    }
    let _guard = Guard(key);
    if *cancel.borrow() {
        return Err("COMMAND_CANCELLED".into());
    }
    let proc = command::execute(
        cmd,
        None,
        Instant::now() + Duration::from_secs(600),
        rx,
        128 * 1024,
    );
    tokio::pin!(proc);
    let output = tokio::select! {
        out = &mut proc => out,
        _ = cancel.changed() => { let _ = tx.send(true); proc.await }
    }?;
    Ok(
        json!({"id":id,"runId":run_id,"state":if output.ok() {"succeeded"} else {"failed"},
        "exitCode":output.code,"truncated":output.truncated,
        "stdout":redact(&output.bytes,&secrets,output.truncated),"stderr":redact(&output.error,&secrets,output.truncated),
        "source":config["source"],"sourceVersion":config["version"]}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn secret_references_are_not_values() {
        assert!(
            normalize(&json!({"id":"x","program":"x","env":{"API_KEY":"hard coded value"}}))
                .is_err()
        );
        assert_eq!(
            redact(b"abc sensitive-value!", &["sensitive-value".into()], false),
            "abc [redacted]!"
        );
        assert_eq!(
            redact(b"abc sens", &["sensitive-value".into()], true),
            "abc "
        );
    }
}
