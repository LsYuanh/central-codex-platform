// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::Result;
use std::{
    io::{Read, Write},
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

fn whisper() -> Option<(PathBuf, PathBuf)> {
    let value = |name: &str| {
        std::env::var_os(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute() && p.is_file())
    };
    Some((
        value("YUANZHOU_WHISPER_CLI")?,
        value("YUANZHOU_WHISPER_MODEL")?,
    ))
}

#[cfg(windows)]
fn speech(language: &str) -> Result<Command> {
    if language.len() > 32
        || !language
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-')
    {
        return Err("VOICE_PROVIDER_REQUIRED".into());
    }
    let system = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .ok_or("VOICE_ENGINE_UNAVAILABLE")?;
    let mut command = Command::new(system.join("System32/WindowsPowerShell/v1.0/powershell.exe"));
    // The script is fixed. Neither user text nor audio enters the command line.
    command
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            include_str!("speech.ps1"),
        ])
        .env("YUANZHOU_SPEECH_LOCALE", language);
    Ok(command)
}

pub(super) fn providers() -> Vec<String> {
    let mut providers = Vec::new();
    #[cfg(windows)]
    if let Ok(output) = speech("")
        .and_then(|command| run(command, Zeroizing::new(vec![]), &AtomicBool::new(false), 6))
    {
        for locale in output.lines().map(str::trim) {
            if !locale.is_empty()
                && locale.len() <= 32
                && locale
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'-')
            {
                let provider = format!("windows:{locale}");
                if !providers.contains(&provider) {
                    providers.push(provider);
                }
            }
        }
    }
    if whisper().is_some() {
        providers.push("whisper:local".into());
    }
    providers
}

pub(super) fn transcribe(
    provider: &str,
    input: Zeroizing<Vec<u8>>,
    cancel: &AtomicBool,
) -> Result<Zeroizing<String>> {
    let command = match provider {
        "whisper:local" => {
            let (exe, model) = whisper().ok_or("VOICE_ENGINE_UNAVAILABLE")?;
            let mut command = Command::new(exe);
            command.arg("--model").arg(model).args([
                "--language",
                "auto",
                "--no-prints",
                "--no-timestamps",
                "--file",
                "-",
            ]);
            command
        }
        #[cfg(windows)]
        value if value.starts_with("windows:") && value.len() > 8 => speech(&value[8..])?,
        _ => return Err("VOICE_ENGINE_UNAVAILABLE".into()),
    };
    run(command, input, cancel, 70)
}

fn run(
    mut command: Command,
    input: Zeroizing<Vec<u8>>,
    cancel: &AtomicBool,
    seconds: u64,
) -> Result<Zeroizing<String>> {
    if cancel.load(Ordering::Acquire) {
        return Err("VOICE_CANCELLED".into());
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    // No device credentials, raw sound, or subprocess diagnostics in logs.
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("CODEXIA_")
        {
            command.env_remove(key);
        }
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "VOICE_ENGINE_UNAVAILABLE")?;
    #[cfg(windows)]
    let _job = {
        use std::os::windows::io::AsRawHandle;
        crate::workbench_terminal::tree::Tree::bind_handle(child.as_raw_handle()).map_err(|_| {
            let _ = child.kill();
            let _ = child.wait();
            "VOICE_START_FAILED"
        })?
    };
    let mut stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let (send, recv) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let answer = (|| {
            stdin.write_all(&input).map_err(|_| "VOICE_ENGINE_FAILED")?;
            drop(stdin);
            drop(input);
            let mut output = Zeroizing::new(String::new());
            stdout
                .take(65537)
                .read_to_string(&mut output)
                .map_err(|_| "VOICE_ENGINE_FAILED")?;
            if output.len() > 65536 {
                return Err("VOICE_ENGINE_FAILED");
            }
            Ok(output)
        })();
        let _ = send.send(answer);
    });
    let until = Instant::now() + Duration::from_secs(seconds);
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            if !status.success() {
                return Err("VOICE_ENGINE_FAILED".into());
            }
            let output = recv
                .recv_timeout(Duration::from_secs(1))
                .map_err(|_| "VOICE_ENGINE_FAILED")??;
            return Ok(Zeroizing::new(output.trim().to_owned()));
        }
        if cancel.load(Ordering::Acquire) || Instant::now() >= until {
            #[cfg(unix)]
            unsafe {
                libc::killpg(child.id() as i32, libc::SIGKILL);
            }
            let _ = child.kill();
            let _ = child.wait();
            return Err(if cancel.load(Ordering::Acquire) {
                "VOICE_CANCELLED"
            } else {
                "VOICE_TIMEOUT"
            }
            .into());
        }
        thread::sleep(Duration::from_millis(40));
    }
}
