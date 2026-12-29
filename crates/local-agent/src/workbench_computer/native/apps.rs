// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Resolve a requested *name* locally. No path, command line, URL, credential,
//! window handle or executable search path is accepted from a model.
use super::{super::permissions::Grant, *};
use std::path::PathBuf;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM},
        System::SystemInformation::GetSystemDirectoryW,
        UI::WindowsAndMessaging::*,
    },
    core::BOOL,
};

const MISSING: &str = "COMPUTER_APP_NOT_FOUND";
const INVALID: &str = "COMPUTER_APP_INVALID";
const SELECT: &str = "COMPUTER_FOCUS_REQUIRED";

pub(super) fn normalize(input: &str) -> Result<String, String> {
    let lower = input.trim().to_ascii_lowercase();
    let stem = lower.strip_suffix(".exe").unwrap_or(&lower);
    let alias = match stem {
        "edge" | "microsoft edge" => "msedge",
        "google chrome" | "谷歌浏览器" => "chrome",
        "记事本" => "notepad",
        "画图" | "paint" => "mspaint",
        "微信" => "weixin",
        "wechat" if lower == "wechat" => "weixin",
        "microsoft excel" => "excel",
        "word" | "microsoft word" => "winword",
        "powerpoint" | "microsoft powerpoint" => "powerpnt",
        other => other,
    };
    if alias.len() > 70
        || alias.is_empty()
        || !alias.starts_with(|c: char| c.is_alphanumeric())
        || alias.ends_with([' ', '.'])
        || alias.contains("..")
        || alias.contains(" -")
        || !alias
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '_' | '-' | '.'))
    {
        return Err(INVALID.into());
    }
    let app = format!("{alias}.exe");
    if guard::blocked(&app) {
        return Err(guard::BLOCKED.into());
    }
    Ok(app)
}

#[derive(PartialEq, Clone)]
struct Window {
    handle: isize,
    pid: u32,
    created: u64,
    path: PathBuf,
}

unsafe extern "system" fn visible(hwnd: HWND, arg: LPARAM) -> BOOL {
    unsafe {
        if IsWindowVisible(hwnd).as_bool()
            && GetWindowTextLengthW(hwnd) > 0
            && GetWindow(hwnd, GW_OWNER).is_err()
            && GetWindowLongW(hwnd, GWL_EXSTYLE) & WS_EX_TOOLWINDOW.0 as i32 == 0
        {
            (&mut *(arg.0 as *mut Vec<isize>)).push(hwnd.0 as isize);
        }
    }
    BOOL(1)
}

fn running(app: &str) -> Result<Option<Window>, String> {
    let mut list: Vec<isize> = vec![];
    // EnumWindows is synchronous. Window titles never leave this device.
    unsafe {
        EnumWindows(
            Some(visible),
            LPARAM(std::ptr::from_mut(&mut list) as isize),
        )
    }
    .map_err(|_| SELECT)?;
    let mut matches = vec![];
    for handle in list {
        let hwnd = HWND(handle as *mut _);
        let mut pid = 0;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        #[cfg(debug_assertions)]
        if !guard::qa_process(pid) {
            continue;
        }
        let Ok((name, created, path)) = guard::process(pid) else {
            continue;
        };
        if name.eq_ignore_ascii_case(app) {
            let w = Window {
                handle,
                pid,
                created,
                path,
            };
            if hwnd == unsafe { GetForegroundWindow() } {
                return Ok(Some(w));
            }
            matches.push(w);
        }
    }
    if matches.len() > 1 {
        return Err(SELECT.into());
    }
    Ok(matches.pop())
}

fn installed(app: &str) -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if std::env::var_os("YUANZHOU_COMPUTER_QA_PID").is_some() {
        return None;
    }
    if matches!(app, "notepad.exe" | "mspaint.exe") {
        let mut buf = [0; 512];
        let n = unsafe { GetSystemDirectoryW(Some(&mut buf)) } as usize;
        if n == 0 || n >= buf.len() {
            return None;
        }
        return Some(PathBuf::from(String::from_utf16_lossy(&buf[..n])).join(app))
            .filter(|p| p.is_file());
    }
    // Never execute a name from PATH, a file association or a user-supplied
    // argument. Other products can still be selected when already open.
    let folder = match app {
        "excel.exe" | "winword.exe" | "powerpnt.exe" => r"Microsoft Office\root\Office16",
        "msedge.exe" => r"Microsoft\Edge\Application",
        "chrome.exe" => r"Google\Chrome\Application",
        "firefox.exe" => "Mozilla Firefox",
        "weixin.exe" => r"Tencent\Weixin",
        "wechat.exe" => r"Tencent\WeChat",
        _ => return None,
    };
    ["ProgramFiles", "ProgramFiles(x86)"]
        .iter()
        .filter_map(std::env::var_os)
        .map(|base| PathBuf::from(base).join(folder).join(app))
        .find(|path| path.is_absolute() && path.is_file())
}

fn app_command(path: &std::path::Path) -> std::process::Command {
    let mut command = std::process::Command::new(path);
    // Launched apps do not need device configuration or internal QA switches.
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy().to_ascii_uppercase();
        if name.starts_with("CODEXIA_") || name.starts_with("YUANZHOU_") {
            command.env_remove(key);
        }
    }
    command
}

pub(super) struct Candidate {
    pub path: PathBuf,
    pub allowed: bool,
    window: Option<Window>,
    grant: Grant,
}
impl Candidate {
    pub fn resolve(session: &Session) -> Result<Self, String> {
        let task = session.task.as_ref().ok_or(INVALID)?;
        let window = running(&task.app)?;
        let path = window
            .as_ref()
            .map(|w| w.path.clone())
            .or_else(|| installed(&task.app))
            .ok_or(MISSING)?;
        let grant = Grant::identify(&session.owner, &task.app, &path)?;
        let allowed = grant.allowed();
        Ok(Self {
            path,
            allowed,
            window,
            grant,
        })
    }
    pub fn activate(self, session: &Session, epoch: u64, remember: bool) -> Result<Target, String> {
        let check = || {
            if !session.valid(epoch) {
                return Err("COMPUTER_REVOKED".to_string());
            }
            guard::interactive()
        };
        let app = &self.grant.app;
        check()?;
        if self.grant != Grant::identify(&session.owner, app, &self.path)?
            || self.window != running(app)?
        {
            return Err(guard::LOST.into());
        }
        check()?;
        if self.window.is_none() {
            app_command(&self.path)
                .current_dir(self.path.parent().ok_or(INVALID)?)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()
                .map_err(|_| "COMPUTER_LAUNCH_FAILED")?;
        }
        let began = Instant::now();
        let mut requested = false;
        loop {
            check()?;
            if began.elapsed() > Duration::from_secs(9) {
                return Err(SELECT.into());
            }
            if let Some(window) = running(app)? {
                if self.window.as_ref().is_some_and(|w| *w != window) {
                    return Err(guard::LOST.into());
                }
                let hwnd = HWND(window.handle as *mut _);
                if window.path != self.path && self.window.is_some() {
                    return Err(guard::LOST.into());
                }
                if unsafe { GetForegroundWindow() } != hwnd
                    && !requested
                    && window.path == self.path
                {
                    // Respect Windows' focus rules. Never fake Alt or attach to
                    // another thread's input queue to force an activation.
                    check()?;
                    unsafe {
                        if IsIconic(hwnd).as_bool() {
                            let _ = ShowWindowAsync(hwnd, SW_RESTORE);
                        }
                        let _ = SetForegroundWindow(hwnd);
                    }
                    requested = true;
                }
                if unsafe { GetForegroundWindow() } == hwnd && !unsafe { IsIconic(hwnd) }.as_bool()
                {
                    let target = Target::choose()?;
                    if target.hwnd() != hwnd
                        || target.pid != window.pid
                        || !target.name.eq_ignore_ascii_case(app)
                    {
                        return Err(guard::LOST.into());
                    }
                    // Windows can redirect a system launcher to a packaged app.
                    // Require fresh consent for the actual binary before sharing.
                    if Grant::identify(&session.owner, app, &target.executable)? != self.grant {
                        return Err("COMPUTER_APP_CHANGED".into());
                    }
                    check()?;
                    target.verify()?;
                    if remember {
                        self.grant.remember(session, epoch)?;
                    }
                    return Ok(target);
                }
            }
            thread::sleep(Duration::from_millis(120));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn names_are_not_commands() {
        for name in [
            "",
            "cmd",
            "powershell.exe",
            "desktop-spike.exe",
            "C:\\temp\\test",
            "a/b",
            "edge --new-window",
            "a.exe;calc",
            "msedge.exe --profile-directory=QA",
            "https://example.org",
            "a\nb",
            "regedit",
            "WindowsTerminal",
        ] {
            assert!(normalize(name).is_err(), "{name}");
        }
        assert_eq!(normalize("Excel.EXE").unwrap(), "excel.exe");
        assert_eq!(normalize("微信").unwrap(), "weixin.exe");
        assert_eq!(normalize("WeChat.exe").unwrap(), "wechat.exe");
    }
}
