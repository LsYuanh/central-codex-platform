// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
use std::{
    io::{Read, Seek, SeekFrom},
    process::Stdio,
    time::Instant,
};
use tokio::process::Command;

pub(super) fn program(name: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    // Resolve tools before selecting a repository as cwd. A repository-local
    // git.exe/gh.exe must not shadow the installed client tools.
    let mut names = vec![name.to_owned()];
    if cfg!(windows) && Path::new(name).extension().is_none() {
        names = vec![
            format!("{name}.exe"),
            format!("{name}.cmd"),
            format!("{name}.bat"),
        ];
    }
    std::env::split_paths(&paths)
        .filter(|p| p.is_absolute())
        .flat_map(|p| names.iter().map(move |name| p.join(name)))
        .find(|p| p.is_file())
}

pub(super) struct Output {
    pub code: Option<i32>,
    pub bytes: Vec<u8>,
    pub error: Vec<u8>,
    pub truncated: bool,
}

impl Output {
    pub fn ok(&self) -> bool {
        self.code == Some(0)
    }

    pub fn checked(self) -> GitResult<Vec<u8>> {
        if self.ok() {
            return Ok(self.bytes);
        }
        // Do not echo arbitrary credential helpers, remote URLs or hook output.
        let message = String::from_utf8_lossy(&self.error).to_lowercase();
        let code = if message.contains("not a git repository") {
            "GIT_NOT_REPOSITORY"
        } else if message.contains("dubious ownership") {
            "GIT_UNTRUSTED_REPOSITORY"
        } else if message.contains("index.lock") || message.contains("cannot lock ref") {
            "GIT_BUSY"
        } else if message.contains("author identity unknown")
            || message.contains("unable to auto-detect email")
        {
            "GIT_AUTHOR_REQUIRED"
        } else if message.contains("nothing to commit") {
            "GIT_EMPTY_SELECTION"
        } else if message.contains("non-fast-forward")
            || message.contains("rejected")
            || message.contains("not possible to fast-forward")
        {
            "GIT_REMOTE_CONFLICT"
        } else if message.contains("patch failed")
            || message.contains("does not apply")
            || message.contains("would be overwritten")
        {
            "GIT_APPLY_CONFLICT"
        } else if message.contains("authentication")
            || message.contains("could not read username")
            || message.contains("permission denied")
        {
            "GIT_AUTH_REQUIRED"
        } else if message.contains("no space left") {
            "GIT_INSUFFICIENT_SPACE"
        } else {
            "GIT_COMMAND_FAILED"
        };
        Err(code.into())
    }
}

fn collect(mut file: fs::File, limit: usize) -> GitResult<(Vec<u8>, bool)> {
    file.seek(SeekFrom::Start(0)).map_err(io_error)?;
    let truncated = file.metadata().map_err(io_error)?.len() > limit as u64;
    let mut data = Vec::new();
    file.take(limit as u64)
        .read_to_end(&mut data)
        .map_err(io_error)?;
    Ok((data, truncated))
}

// File-backed stdio preserves NUL-delimited paths, binary patches and the
// original byte ranges. Never truncate data used for version/patch decisions.
pub(super) async fn execute(
    mut command: Command,
    input: Option<&[u8]>,
    deadline: Instant,
    mut cancel: watch::Receiver<bool>,
    limit: usize,
) -> GitResult<Output> {
    if *cancel.borrow() {
        return Err("COMMAND_CANCELLED".into());
    }
    let remaining = deadline
        .checked_duration_since(Instant::now())
        .ok_or("COMMAND_TIMEOUT")?;
    let stdout = tempfile::tempfile().map_err(io_error)?;
    let stderr = tempfile::tempfile().map_err(io_error)?;
    let stdin = if let Some(bytes) = input {
        let mut file = tempfile::tempfile().map_err(io_error)?;
        file.write_all(bytes).map_err(io_error)?;
        file.seek(SeekFrom::Start(0)).map_err(io_error)?;
        Stdio::from(file)
    } else {
        Stdio::null()
    };
    command
        .stdin(stdin)
        .stdout(Stdio::from(stdout.try_clone().map_err(io_error)?))
        .stderr(Stdio::from(stderr.try_clone().map_err(io_error)?))
        .kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.as_std_mut().process_group(0);
    }
    let mut child = command.spawn().map_err(|_| "GIT_PROCESS_START_FAILED")?;
    let result = tokio::select! {
        result = child.wait() => result.map_err(|_| "GIT_RESULT_UNKNOWN"),
        _ = cancel.changed() => Err("COMMAND_CANCELLED"),
        _ = tokio::time::sleep(remaining) => Err("COMMAND_TIMEOUT"),
    };
    let status = match result {
        Ok(status) => status,
        Err(error) => {
            crate::process::terminate_process_tree(child.id(), &mut child).await;
            let _ = child.wait().await;
            return Err(error.into());
        }
    };
    let (bytes, truncated_out) = collect(stdout, limit)?;
    let (error, truncated_err) = collect(stderr, 128 * 1024)?;
    Ok(Output {
        code: status.code(),
        bytes,
        error,
        truncated: truncated_out || truncated_err,
    })
}

#[derive(Clone)]
pub(super) struct Git {
    pub path: PathBuf,
    pub cancel: watch::Receiver<bool>,
    pub deadline: Instant,
    index: Option<PathBuf>,
}

impl Git {
    pub fn new(path: PathBuf, cancel: watch::Receiver<bool>, timeout: Duration) -> Self {
        Self {
            path,
            cancel,
            deadline: Instant::now() + timeout,
            index: None,
        }
    }

    pub fn at(&self, path: PathBuf) -> Self {
        Self {
            path,
            ..self.clone()
        }
    }
    pub fn indexed(&self, index: PathBuf) -> Self {
        Self {
            index: Some(index),
            ..self.clone()
        }
    }

    pub fn command(&self, executable: &str) -> GitResult<Command> {
        let path = program(executable).ok_or(if executable == "git" {
            "GIT_UNAVAILABLE"
        } else {
            "GH_UNAVAILABLE"
        })?;
        let mut command = Command::new(path);
        command.current_dir(&self.path);
        for (key, _) in std::env::vars_os() {
            let value = key.to_string_lossy().to_uppercase();
            if value.starts_with("GIT_")
                && !matches!(
                    value.as_str(),
                    "GIT_AUTHOR_NAME"
                        | "GIT_AUTHOR_EMAIL"
                        | "GIT_COMMITTER_NAME"
                        | "GIT_COMMITTER_EMAIL"
                        | "GIT_CONFIG_GLOBAL"
                        | "GIT_CONFIG_NOSYSTEM"
                )
            {
                command.env_remove(key);
            }
        }
        command
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_PAGER", "cat")
            .env("GCM_INTERACTIVE", "Never")
            .env("GH_PROMPT_DISABLED", "1")
            .env("GH_NO_UPDATE_NOTIFIER", "1")
            .env("LC_ALL", "C")
            .env("LANG", "C");
        if let Some(index) = &self.index {
            command.env("GIT_INDEX_FILE", index);
        }
        if executable == "git" {
            command.args([
                "--no-pager",
                "--literal-pathspecs",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "color.ui=false",
                "-c",
                "core.quotePath=false",
                "-c",
                "status.relativePaths=false",
                "-c",
                "submodule.recurse=false",
                "-c",
                "protocol.ext.allow=never",
            ]);
        }
        Ok(command)
    }

    pub async fn run(&self, args: &[&str]) -> GitResult<Output> {
        let mut cmd = self.command("git")?;
        cmd.args(args);
        execute(cmd, None, self.deadline, self.cancel.clone(), usize::MAX).await
    }

    pub async fn bytes(&self, args: &[&str]) -> GitResult<Vec<u8>> {
        self.run(args).await?.checked()
    }

    pub async fn text(&self, args: &[&str]) -> GitResult<String> {
        let bytes = self.bytes(args).await?;
        Ok(utf8(&bytes)?.trim_end_matches(['\r', '\n']).to_owned())
    }

    pub async fn feed(&self, args: &[&str], bytes: &[u8]) -> GitResult<()> {
        let mut cmd = self.command("git")?;
        cmd.args(args);
        execute(
            cmd,
            Some(bytes),
            self.deadline,
            self.cancel.clone(),
            usize::MAX,
        )
        .await?
        .checked()?;
        Ok(())
    }

    pub async fn resolve(&self, reference: &str) -> GitResult<String> {
        if reference.is_empty() || reference.contains(['\0', '\r', '\n']) {
            return Err("GIT_INVALID_REF".into());
        }
        let rev = format!("{reference}^{{commit}}");
        let out = self
            .run(&["rev-parse", "--verify", "--end-of-options", &rev])
            .await?;
        if !out.ok() {
            return Err("GIT_INVALID_REF".into());
        }
        let id = utf8(&out.bytes)?.trim();
        if ![40, 64].contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("GIT_INVALID_REF".into());
        }
        Ok(id.to_owned())
    }

    pub async fn branch(&self, name: &str) -> GitResult<()> {
        if name.starts_with('-')
            || name.starts_with("refs/")
            || name.contains(['\0', '\r', '\n'])
            || !self
                .run(&["check-ref-format", &format!("refs/heads/{name}")])
                .await?
                .ok()
        {
            return Err("GIT_INVALID_BRANCH".into());
        }
        Ok(())
    }
}

pub(super) fn utf8(bytes: &[u8]) -> GitResult<&str> {
    std::str::from_utf8(bytes).map_err(|_| "GIT_PATH_ENCODING_UNSUPPORTED".into())
}
