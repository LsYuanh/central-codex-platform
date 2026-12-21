// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Both hooks and stdio servers run under a cancellable local process owner.
use super::*;
use std::process::Stdio;
use tokio::process::{Child, Command};

pub struct OwnedChild {
    pub process: Child,
    #[cfg(windows)]
    _job: crate::workbench_terminal::tree::Tree,
    #[cfg(unix)]
    group: i32,
}
// Win32 canonical paths have a verbatim prefix that breaks forward-slash
// suffixes in bundled Node hooks. Strip it only for a round-tripping path.
pub(super) fn process_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    if let Some(raw) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        let plain = match raw.strip_prefix(r"UNC\") {
            Some(net) => PathBuf::from(format!(r"\\{net}")),
            None => PathBuf::from(raw),
        };
        if plain.is_absolute() && plain.canonicalize().is_ok_and(|v| v == path) {
            return plain;
        }
    }
    path.to_owned()
}

pub fn command(program: &str, plugin: &Path) -> Command {
    let normal = process_path(plugin);
    let plugin = normal.as_path();
    let mut cmd = Command::new(program);
    cmd.kill_on_drop(true)
        .env_clear()
        .current_dir(plugin)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    // Pass system runtime paths, not unrelated gateway / provider credentials.
    for name in [
        "PATH",
        "PATHEXT",
        "LANG",
        "LC_ALL",
        "HOME",
        "USERPROFILE",
        "TEMP",
        "TMP",
        "TMPDIR",
        "SystemRoot",
        "WINDIR",
        "COMSPEC",
        "APPDATA",
        "LOCALAPPDATA",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
        "SystemDrive",
    ] {
        if let Some(value) = std::env::var_os(name) {
            cmd.env(name, value);
        }
    }
    cmd.env("CODEX_PLUGIN_ROOT", plugin)
        .env("CLAUDE_PLUGIN_ROOT", plugin);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    #[cfg(unix)]
    cmd.process_group(0);
    cmd
}

impl OwnedChild {
    pub fn spawn(mut cmd: Command) -> Result<Self> {
        let child = cmd.spawn().map_err(|_| "EXTENSION_SPAWN_FAILED")?;
        #[cfg(windows)]
        let job = {
            let handle = child.raw_handle().ok_or("EXTENSION_NO_PROCESS_HANDLE")?;
            crate::workbench_terminal::tree::Tree::bind_handle(handle)
                .map_err(|_| "EXTENSION_ISOLATION_FAILED")?
        };
        Ok(Self {
            #[cfg(unix)]
            group: child.id().ok_or("EXTENSION_NO_PROCESS_HANDLE")? as i32,
            #[cfg(windows)]
            _job: job,
            process: child,
        })
    }
}

impl Drop for OwnedChild {
    fn drop(&mut self) {
        #[cfg(unix)]
        if self.group > 1 {
            // The child leads its own process group, created above.
            unsafe {
                libc::kill(-self.group, libc::SIGKILL);
            }
        }
        let _ = self.process.start_kill();
        // The Windows job is closed on every exit, including dropped futures.
    }
}
