// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Private Chromium transport. Only pipes inherited by this exact child are
//! used. There is no debug port, profile discovery or connection to an
//! existing browser. Keep rendering sandbox and certificate checks enabled.
use super::Result;
use std::{
    io::{PipeReader, PipeWriter, pipe},
    path::{Path, PathBuf},
    time::Duration,
};

pub use platform::Process;

pub fn installed() -> Vec<(&'static str, PathBuf)> {
    #[cfg(windows)]
    let candidates = ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]
        .into_iter()
        .filter_map(std::env::var_os)
        .flat_map(|base| {
            let base = PathBuf::from(base);
            [
                ("edge", base.join("Microsoft/Edge/Application/msedge.exe")),
                ("chrome", base.join("Google/Chrome/Application/chrome.exe")),
            ]
        });
    #[cfg(target_os = "macos")]
    let candidates = [
        (
            "edge",
            PathBuf::from("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"),
        ),
        (
            "chrome",
            PathBuf::from("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ),
        (
            "chromium",
            PathBuf::from("/Applications/Chromium.app/Contents/MacOS/Chromium"),
        ),
    ];
    #[cfg(all(unix, not(target_os = "macos")))]
    let candidates = [
        ("edge", PathBuf::from("/usr/bin/microsoft-edge")),
        ("chrome", PathBuf::from("/usr/bin/google-chrome")),
        ("chromium", PathBuf::from("/usr/bin/chromium")),
        ("chromium", PathBuf::from("/usr/bin/chromium-browser")),
    ];
    let mut result: Vec<(&'static str, PathBuf)> = vec![];
    for (name, path) in candidates {
        if path.is_absolute() && path.is_file() && !result.iter().any(|(key, _)| *key == name) {
            result.push((name, path));
        }
    }
    result
}

pub fn start(
    exe: &Path,
    profile: &Path,
    visible: bool,
) -> Result<(Process, PipeReader, PipeWriter)> {
    let mut args = vec![
        format!("--user-data-dir={}", crate::outputs::display_path(profile)),
        "--remote-debugging-pipe".into(),
        "--profile-directory=Default".into(),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-sync".into(),
        "--disable-background-networking".into(),
        "--disable-extensions".into(),
        "--disable-default-apps".into(),
        "--disable-notifications".into(),
        "--disable-session-crashed-bubble".into(),
        "--window-size=1200,800".into(),
    ];
    if !visible {
        args.push("--headless=new".into());
    }
    args.push("about:blank".into());
    let (child_in, host_out) = pipe().map_err(|_| "BROWSER_PIPE_FAILED")?;
    let (host_in, child_out) = pipe().map_err(|_| "BROWSER_PIPE_FAILED")?;
    let handle = platform::spawn(exe, args, child_in, child_out)?;
    Ok((handle, host_in, host_out))
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::{
        os::{fd::AsRawFd, unix::process::CommandExt},
        process::{Child, Command, Stdio},
    };
    pub struct Process(Child);
    impl Process {
        pub fn id(&self) -> u32 {
            self.0.id()
        }
        pub fn running(&mut self) -> bool {
            matches!(self.0.try_wait(), Ok(None))
        }
        pub fn stop(&mut self) {
            let group = self.0.id() as i32;
            if self.running() {
                // The process receives a private group before exec.
                unsafe {
                    libc::killpg(group, libc::SIGKILL);
                }
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        pub fn wait(&mut self, timeout: Duration) {
            let deadline = std::time::Instant::now() + timeout;
            while self.running() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    }
    impl Drop for Process {
        fn drop(&mut self) {
            self.stop();
        }
    }

    pub fn spawn(
        exe: &Path,
        args: Vec<String>,
        input: PipeReader,
        output: PipeWriter,
    ) -> Result<Process> {
        let mut command = Command::new(exe);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .process_group(0);
        for (key, _) in std::env::vars_os() {
            if key.to_string_lossy().starts_with("CODEXIA_") {
                command.env_remove(key);
            }
        }
        // SAFETY: only async-signal-safe descriptor operations run after fork.
        // Duplicate above 4 first, as one source descriptor could itself be
        // the other target. All unrelated pipe ends stay close-on-exec.
        unsafe {
            command.pre_exec(move || {
                let r = libc::fcntl(input.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 5);
                let w = libc::fcntl(output.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 5);
                if r < 0 || w < 0 || libc::dup2(r, 3) < 0 || libc::dup2(w, 4) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        command
            .spawn()
            .map(Process)
            .map_err(|_| "BROWSER_LAUNCH_FAILED".into())
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        mem::{size_of, size_of_val},
        os::windows::{
            ffi::OsStrExt,
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
        },
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::{HANDLE_FLAG_INHERIT, SetHandleInformation, WAIT_TIMEOUT},
        System::{JobObjects::*, Threading::*},
    };
    pub struct Process {
        process: OwnedHandle,
        job: OwnedHandle,
    }
    impl Process {
        pub fn id(&self) -> u32 {
            unsafe { GetProcessId(self.process.as_raw_handle()) }
        }
        pub fn running(&mut self) -> bool {
            unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) == WAIT_TIMEOUT }
        }
        pub fn stop(&mut self) {
            // The dedicated nested Job is attached while still suspended.
            unsafe {
                TerminateJobObject(self.job.as_raw_handle(), 1);
            }
            self.wait(Duration::from_secs(1));
        }
        pub fn wait(&mut self, timeout: Duration) {
            unsafe {
                WaitForSingleObject(self.process.as_raw_handle(), timeout.as_millis() as u32);
            }
        }
    }
    impl Drop for Process {
        fn drop(&mut self) {
            self.stop();
        }
    }

    pub fn spawn(
        exe: &Path,
        mut args: Vec<String>,
        input: PipeReader,
        output: PipeWriter,
    ) -> Result<Process> {
        let handles = [input.as_raw_handle(), output.as_raw_handle()];
        args.insert(
            0,
            format!(
                "--remote-debugging-io-pipes={},{}",
                handles[0] as usize, handles[1] as usize
            ),
        );
        let path = exe.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
        let mut cmdline = format!("\"{}\"", exe.display());
        for arg in args {
            if arg.contains(['"', '\0']) || arg.ends_with('\\') {
                return Err("BROWSER_PROFILE_INVALID".into());
            }
            cmdline.push_str(&format!(" \"{arg}\""));
        }
        let mut wide = cmdline.encode_utf16().chain([0]).collect::<Vec<_>>();
        // Explicitly pass only the two CDP descriptors. In particular the
        // Agent's stdio and attachment transport are never inherited.
        let mut env = Vec::<u16>::new();
        for (key, value) in std::env::vars_os() {
            if key
                .to_string_lossy()
                .to_ascii_uppercase()
                .starts_with("CODEXIA_")
            {
                continue;
            }
            env.extend(key.encode_wide());
            env.push('=' as u16);
            env.extend(value.encode_wide());
            env.push(0);
        }
        env.push(0);
        // SAFETY: all handle owners, buffers, the process information and
        // aligned attribute allocation outlive the OS calls using them.
        unsafe {
            let raw = CreateJobObjectW(null(), null());
            if raw.is_null() {
                return Err("BROWSER_JOB_FAILED".into());
            }
            let job = OwnedHandle::from_raw_handle(raw);
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            if SetInformationJobObject(
                raw,
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of_val(&limits) as u32,
            ) == 0
            {
                return Err("BROWSER_JOB_FAILED".into());
            }
            let mut bytes = 0;
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut bytes);
            if bytes == 0 {
                return Err("BROWSER_PIPE_FAILED".into());
            }
            let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
            let attrs = storage.as_mut_ptr().cast();
            if InitializeProcThreadAttributeList(attrs, 1, 0, &mut bytes) == 0 {
                return Err("BROWSER_PIPE_FAILED".into());
            }
            let mut si = STARTUPINFOEXW::default();
            si.StartupInfo.cb = size_of_val(&si) as u32;
            si.lpAttributeList = attrs;
            let mut info = PROCESS_INFORMATION::default();
            let ok = handles
                .iter()
                .all(|h| SetHandleInformation(*h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) != 0)
                && UpdateProcThreadAttribute(
                    attrs,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    handles.as_ptr().cast(),
                    size_of_val(&handles),
                    null_mut(),
                    null(),
                ) != 0
                && CreateProcessW(
                    path.as_ptr(),
                    wide.as_mut_ptr(),
                    null(),
                    null(),
                    1,
                    CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT,
                    env.as_ptr().cast(),
                    null(),
                    &si.StartupInfo,
                    &mut info,
                ) != 0;
            DeleteProcThreadAttributeList(attrs);
            drop(input);
            drop(output);
            if !ok {
                return Err("BROWSER_LAUNCH_FAILED".into());
            }
            let process = OwnedHandle::from_raw_handle(info.hProcess);
            let thread = OwnedHandle::from_raw_handle(info.hThread);
            if AssignProcessToJobObject(raw, process.as_raw_handle()) == 0
                || ResumeThread(thread.as_raw_handle()) == u32::MAX
            {
                TerminateProcess(process.as_raw_handle(), 1);
                return Err("BROWSER_JOB_FAILED".into());
            }
            Ok(Process { process, job })
        }
    }
}
