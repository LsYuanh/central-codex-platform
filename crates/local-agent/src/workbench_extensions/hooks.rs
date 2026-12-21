// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
use super::{
    child::OwnedChild,
    manifest::{Hook, Manifest},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::{Duration, timeout},
};

async fn execute(bundle: &Manifest, hook: &Hook, cwd: &Path, event: &Value) -> Result<Value> {
    #[cfg(windows)]
    let mut cmd = child::command("cmd.exe", &bundle.root);
    #[cfg(windows)]
    cmd.args(["/D", "/S", "/C"])
        .raw_arg(format!("\"{}\"", hook.command));
    #[cfg(unix)]
    let mut cmd = child::command("/bin/sh", &bundle.root);
    #[cfg(unix)]
    cmd.args(["-c", &hook.command]);
    cmd.env("YUANZHOU_HOOK_ACTIVE", "1")
        .current_dir(child::process_path(cwd));
    let mut job = OwnedChild::spawn(cmd)?;
    let mut input = job.process.stdin.take().ok_or("HOOK_PIPE_FAILED")?;
    let mut output = job.process.stdout.take().ok_or("HOOK_PIPE_FAILED")?;
    let bytes = serde_json::to_vec(event).map_err(|_| "HOOK_INPUT_INVALID")?;
    let write = async move {
        // A hook that only uses environment variables may close stdin immediately.
        if let Err(e) = input.write_all(&bytes).await {
            if e.kind() != std::io::ErrorKind::BrokenPipe {
                return Err("HOOK_STDIN_FAILED");
            }
        }
        Ok(())
    };
    let mut response = vec![];
    let read = async {
        output
            .read_to_end(&mut response)
            .await
            .map_err(|_| "HOOK_OUTPUT_FAILED")
    };
    let wait = async { job.process.wait().await.map_err(|_| "HOOK_PROCESS_FAILED") };
    let (_, _, status) = tokio::try_join!(write, read, wait)?;
    if status.code() == Some(2) {
        return Ok(json!({"decision":"deny","exitCode":2}));
    }
    if !status.success() {
        return Err(format!("HOOK_EXIT_{}", status.code().unwrap_or(-1)));
    }
    let text = std::str::from_utf8(&response)
        .map_err(|_| "HOOK_OUTPUT_ENCODING")?
        .trim()
        .trim_start_matches('\u{feff}');
    let out = if text.is_empty() {
        json!({})
    } else {
        serde_json::from_str::<Value>(text).map_err(|_| "HOOK_OUTPUT_INVALID")?
    };
    if !out.is_object() {
        return Err("HOOK_OUTPUT_INVALID".into());
    }
    let detail = &out["hookSpecificOutput"];
    let decision = detail
        .get("permissionDecision")
        .or_else(|| out.get("decision"))
        .and_then(Value::as_str)
        .unwrap_or("continue");
    if !matches!(
        decision,
        "deny" | "block" | "allow" | "approve" | "continue" | "ask"
    ) {
        return Err("HOOK_DECISION_INVALID".into());
    }
    let denied = matches!(decision, "deny" | "block" | "ask") || out["continue"] == false;
    // No hook output may rewrite a tool, grant permission, or launch another action.
    Ok(json!({"decision":if denied{"deny"}else{"continue"},"exitCode":0}))
}

pub async fn dispatch(
    cwd: &Path,
    owner: &str,
    bundles: &[Manifest],
    params: &Value,
) -> Result<Value> {
    if params.get("depth").is_some_and(|v| v != 0)
        || std::env::var_os("YUANZHOU_HOOK_ACTIVE").is_some()
    {
        return Err("HOOK_RECURSION_BLOCKED".into());
    }
    let name = params["event"]
        .as_str()
        .filter(|n| {
            matches!(
                *n,
                "SessionStart" | "PreToolUse" | "PostToolUse" | "Stop" | "UserPromptSubmit"
            )
        })
        .ok_or("HOOK_EVENT_INVALID")?;
    let tool = params["tool"].as_str().unwrap_or_default();
    let event = json!({"session_id":key(owner),"hook_event_name":name,"cwd":cwd,"tool_name":tool,
        "turn_id":params["turnId"].as_str(),"success":params["success"].as_bool(),"prompt":params["prompt"].as_str(),
        "tool_input":params["toolInput"],"depth":1});
    let mut reports = vec![];
    for bundle in bundles {
        for hook in &bundle.hooks {
            if hook.event != name {
                continue;
            }
            if let Some(pattern) = hook.matcher.as_ref().filter(|s| s.as_str() != "*") {
                if !regex::Regex::new(pattern)
                    .map_err(|_| "HOOK_MATCHER_INVALID")?
                    .is_match(if tool.is_empty() { name } else { tool })
                {
                    continue;
                }
            }
            let result = timeout(
                Duration::from_secs(hook.timeout),
                execute(bundle, hook, cwd, &event),
            )
            .await;
            let mut report = match result {
                Err(_) => json!({"decision":"error","error":"HOOK_TIMEOUT"}),
                Ok(Err(error)) => json!({"decision":"error","error":error}),
                Ok(Ok(value)) => value,
            };
            report["plugin"] = json!(bundle.name);
            report["event"] = json!(name);
            let stop = report["decision"] != "continue";
            reports.push(report);
            if stop {
                return Ok(json!({"accepted":false,"reports":reports}));
            }
        }
    }
    Ok(json!({"accepted":true,"reports":reports}))
}
