// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use portable_pty::CommandBuilder;
use std::path::Path;

#[cfg(windows)]
pub const PROFILES: &[&str] = &["powershell", "cmd", "pwsh"];
#[cfg(target_os = "macos")]
pub const PROFILES: &[&str] = &["zsh", "bash", "sh"];
#[cfg(all(unix, not(target_os = "macos")))]
pub const PROFILES: &[&str] = &["bash", "sh", "zsh"];

pub fn profile(raw: &str) -> Result<&'static str, String> {
    if raw == "default" {
        return Ok(PROFILES[0]);
    }
    PROFILES
        .iter()
        .copied()
        .find(|name| *name == raw)
        .ok_or_else(|| "TERMINAL_UNKNOWN_PROFILE".into())
}

pub fn build(cwd: &Path, profile: &str, script: Option<&str>) -> CommandBuilder {
    let mut command = platform(profile, script);
    command.cwd(crate::outputs::display_path(cwd));
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    // Child shells do not need to inherit the Agent's transport configuration.
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("CODEXIA_")
        {
            command.env_remove(key);
        }
    }
    command
}

#[cfg(unix)]
fn platform(profile: &str, script: Option<&str>) -> CommandBuilder {
    let program = format!("/bin/{profile}");
    let mut cmd = if let Some(source) = script {
        // Delay user commands until the child has a registered session. Input
        // and command text stay separate, even for arbitrary quotes/newlines.
        let mut cmd = CommandBuilder::new("/bin/sh");
        cmd.args([
            "-c",
            r#"IFS= read -r _ || exit 1; exec "$1" -c "$2""#,
            "yz-terminal",
            &program,
            source,
        ]);
        cmd
    } else {
        let mut cmd = CommandBuilder::new(program);
        cmd.arg("-i");
        cmd
    };
    if std::env::var_os("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    cmd
}

#[cfg(windows)]
fn platform(profile: &str, script: Option<&str>) -> CommandBuilder {
    use std::path::PathBuf;
    let system =
        PathBuf::from(std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()))
            .join("System32");
    if profile == "cmd" && script.is_none() {
        let mut cmd = CommandBuilder::new(system.join("cmd.exe"));
        cmd.args(["/D", "/K", "chcp", "65001>nul"]);
        return cmd;
    }
    let mut cmd = if profile == "pwsh" {
        CommandBuilder::new("pwsh.exe")
    } else {
        CommandBuilder::new(system.join("WindowsPowerShell\\v1.0\\powershell.exe"))
    };
    cmd.args(["-NoLogo", "-NoProfile"]);
    let mut init = String::from(
        "[Console]::InputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ",
    );
    if let Some(source) = script {
        // The PTY driver can attach the nested Windows Job only after
        // CreateProcess. Wait for the driver's newline before invoking user
        // code, so even a child spawned immediately belongs to this Job.
        cmd.env("YUANZHOU_PTY_COMMAND", source);
        init.push_str("if ($null -eq [Console]::ReadLine()) { exit 1 }; $source = $env:YUANZHOU_PTY_COMMAND; [Environment]::SetEnvironmentVariable('YUANZHOU_PTY_COMMAND', $null); ");
        if profile == "cmd" {
            init.push_str("& $env:ComSpec /d /s /c $source; exit $LASTEXITCODE");
        } else {
            init.push_str("& ([scriptblock]::Create($source)); $ok=$?; if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }; if (!$ok) { exit 1 }");
        }
    } else {
        cmd.arg("-NoExit");
    }
    cmd.arg("-Command");
    cmd.arg(init);
    cmd
}
