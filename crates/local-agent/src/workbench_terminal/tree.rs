// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! A terminal owns a process tree, not just the PID of its initial shell.
use portable_pty::Child;
use std::{
    thread,
    time::{Duration, Instant},
};

#[cfg(windows)]
mod platform {
    use super::*;
    use std::{
        mem::size_of,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation,
        QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
    };

    pub struct Tree(OwnedHandle);
    impl Tree {
        pub fn bind(child: &dyn Child) -> Result<Self, String> {
            let process = child
                .as_raw_handle()
                .ok_or("TERMINAL_PROCESS_HANDLE_MISSING")?;
            Self::bind_handle(process)
        }

        pub(crate) fn bind_handle(
            process: std::os::windows::io::RawHandle,
        ) -> Result<Self, String> {
            // Both the PTY and extension monitors own their child until this
            // call returns. The new handle belongs exclusively to that monitor.
            let job = unsafe { CreateJobObjectW(null(), null()) };
            if job.is_null() {
                return Err("TERMINAL_JOB_CREATE_FAILED".into());
            }
            let owned = unsafe { OwnedHandle::from_raw_handle(job) };
            let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ) != 0
                    && AssignProcessToJobObject(job, process) != 0
            };
            if !ok {
                return Err("TERMINAL_JOB_ATTACH_FAILED".into());
            }
            Ok(Self(owned))
        }
        pub fn terminate(&self) {
            // No PID lookup: only members of this nested job can be stopped.
            unsafe {
                TerminateJobObject(self.0.as_raw_handle(), 1);
            }
        }
        fn empty(&self) -> bool {
            let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
            // SAFETY: the query buffer is valid for the specified structure.
            let ok = unsafe {
                QueryInformationJobObject(
                    self.0.as_raw_handle(),
                    JobObjectBasicAccountingInformation,
                    (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    null_mut(),
                )
            };
            ok != 0 && info.ActiveProcesses == 0
        }
        pub fn finish(&self) -> bool {
            if self.empty() {
                return true;
            }
            self.terminate();
            let until = Instant::now() + Duration::from_secs(2);
            while Instant::now() < until {
                if self.empty() {
                    return true;
                }
                thread::sleep(Duration::from_millis(20));
            }
            self.empty()
        }
    }
}

#[cfg(unix)]
mod platform {
    use super::*;
    use std::{
        collections::HashSet,
        process::{Command, Stdio},
    };

    pub struct Tree(libc::pid_t);
    impl Tree {
        pub fn bind(child: &dyn Child) -> Result<Self, String> {
            let id = child
                .process_id()
                .ok_or("TERMINAL_PROCESS_HANDLE_MISSING")? as libc::pid_t;
            // portable-pty creates a controlling terminal in a new session.
            if id <= 1 || unsafe { libc::getsid(id) } != id {
                return Err("TERMINAL_PTY_SESSION_FAILED".into());
            }
            Ok(Self(id))
        }

        fn groups(&self) -> Option<HashSet<libc::pid_t>> {
            // Interactive job control creates new foreground/background groups.
            // Enumerate them on termination only, then validate each against
            // the kernel's session id before sending any signal.
            let out = Command::new("/bin/ps")
                .args(["-A", "-o", "pid=,pgid=,stat="])
                .stdin(Stdio::null())
                .env("LC_ALL", "C")
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let mut groups = HashSet::new();
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let mut fields = line.split_whitespace();
                let pid = fields.next()?.parse::<i32>().ok()?;
                let group = fields.next()?.parse::<i32>().ok()?;
                if pid > 1
                    && group > 1
                    && !fields.next()?.starts_with('Z')
                    && unsafe { libc::getsid(pid) } == self.0
                    && unsafe { libc::getpgid(pid) } == group
                {
                    groups.insert(group);
                }
            }
            Some(groups)
        }
        pub fn terminate(&self) {
            if let Some(groups) = self.groups() {
                for group in groups {
                    // SAFETY: the group just had an active member in our PTY.
                    unsafe {
                        libc::killpg(group, libc::SIGKILL);
                    }
                }
            } else if unsafe { libc::getsid(self.0) } == self.0 {
                unsafe {
                    libc::killpg(self.0, libc::SIGKILL);
                }
            }
        }
        pub fn finish(&self) -> bool {
            // The session leader was reaped. Do not target a reused PID.
            let until = Instant::now() + Duration::from_secs(2);
            while Instant::now() < until {
                if unsafe { libc::getsid(self.0) } >= 0 {
                    return false;
                }
                match self.groups() {
                    Some(groups) if groups.is_empty() => return true,
                    None => return false,
                    _ => self.terminate(),
                }
                thread::sleep(Duration::from_millis(30));
            }
            false
        }
    }
}

pub use platform::Tree;
