// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::super::*;
use std::path::{Path, PathBuf};
use windows::{
    Win32::{
        Foundation::{CloseHandle, FILETIME, HANDLE, HWND, RECT},
        Graphics::Gdi::{MONITOR_DEFAULTTONULL, MonitorFromWindow},
        Security::*,
        System::{RemoteDesktop::ProcessIdToSessionId, StationsAndDesktops::*, Threading::*},
        UI::{
            HiDpi::GetDpiForWindow,
            Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
            WindowsAndMessaging::*,
        },
    },
    core::PWSTR,
};

pub(super) const LOST: &str = "COMPUTER_WINDOW_CHANGED";
pub(super) const BLOCKED: &str = "COMPUTER_SENSITIVE_WINDOW";
pub(super) const LOCKED: &str = "COMPUTER_DESKTOP_UNAVAILABLE";
const PRIVILEGED: &str = "COMPUTER_PRIVILEGED_WINDOW";
const PROTECTED: &str = "COMPUTER_PROTECTED_WINDOW";
const DENIED: &str = "COMPUTER_PERMISSION_DENIED";

#[derive(Clone, PartialEq)]
pub(super) struct Target {
    window: isize,
    pub pid: u32,
    created: u64,
    focus: isize,
    monitor: isize,
    pub name: String,
    pub executable: PathBuf,
    pub title: String,
    pub rect: [i32; 4],
    pub dpi: u32,
}

struct Handle(HANDLE);
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

pub(super) fn sensitive(text: &str) -> bool {
    let lower = text.to_lowercase();
    [
        "password",
        "passcode",
        "passphrase",
        "sign-in",
        "login",
        "windows hello",
        "one-time",
        "verification code",
        "security code",
        "authenticator",
        "credential",
        "sign in",
        "log in",
        "private key",
        "secret key",
        "recovery phrase",
        "cvv",
        "密码",
        "口令",
        "密钥",
        "助记词",
        "验证码",
        "验证代码",
        "登录",
        "凭据",
        "用户账户控制",
    ]
    .iter()
    .any(|v| lower.contains(v))
        || lower
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|s| matches!(s, "otp" | "totp" | "pin" | "mfa" | "2fa" | "cvc"))
}

pub(super) fn last_input() -> Result<u32, String> {
    let mut value = LASTINPUTINFO {
        cbSize: size_of::<LASTINPUTINFO>() as u32,
        ..Default::default()
    };
    if !unsafe { GetLastInputInfo(&mut value) }.as_bool() {
        return Err(LOCKED.into());
    }
    Ok(value.dwTime)
}

pub(super) fn pointer() -> Option<(i32, i32)> {
    use windows::Win32::{Foundation::POINT, UI::Input::KeyboardAndMouse::*};
    unsafe {
        let mut pos = POINT::default();
        GetCursorPos(&mut pos).ok()?;
        if [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON]
            .iter()
            .any(|key| GetAsyncKeyState(i32::from(key.0)) < 0)
        {
            return None;
        }
        Some((pos.x, pos.y))
    }
}

/// A conservative second review for common submissions and destructive
/// controls. Unknown visual targets also require review in input.rs.
pub(super) fn consequential(label: &str) -> bool {
    let lower = label.to_lowercase();
    [
        "send",
        "submit",
        "post",
        "publish",
        "share",
        "upload",
        "delete",
        "remove",
        "erase",
        "discard",
        "replace",
        "overwrite",
        "reset",
        "clear",
        "save",
        "pay",
        "transfer",
        "purchase",
        "order",
        "buy",
        "checkout",
        "confirm",
        "approve",
        "accept",
        "agree",
        "install",
        "enable",
        "permission",
        "authorize",
        "allow",
        "export",
        "run",
        "execute",
        "sign",
        "close",
        "cancel",
        "uninstall",
        "security",
        "发送",
        "提交",
        "发帖",
        "发出",
        "发布",
        "分享",
        "转发",
        "邀请",
        "上传",
        "删除",
        "清除",
        "移除",
        "清空",
        "放弃",
        "覆盖",
        "替换",
        "重置",
        "保存",
        "支付",
        "付款",
        "转账",
        "汇款",
        "购买",
        "下单",
        "结算",
        "确认",
        "确定",
        "批准",
        "同意",
        "安装",
        "启用",
        "授权",
        "允许",
        "权限",
        "导出",
        "执行",
        "运行",
        "退出",
        "关闭",
        "取消",
        "安全",
        "隐私",
        "红包",
    ]
    .iter()
    .any(|word| lower.contains(word))
        || matches!(lower.trim(), "ok" | "yes" | "是" | "好")
}

pub(super) fn interactive() -> Result<(), String> {
    // Never switch desktops. A locked/secure or otherwise inaccessible
    // desktop invalidates the collaboration, including pending approvals.
    unsafe {
        let input = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS)
            .map_err(|_| LOCKED)?;
        let mut name = [0u16; 128];
        let result = GetUserObjectInformationW(
            HANDLE(input.0),
            UOI_NAME,
            Some(name.as_mut_ptr().cast()),
            size_of_val(&name) as u32,
            None,
        );
        let _ = CloseDesktop(input);
        result.map_err(|_| LOCKED)?;
        let desktop = String::from_utf16_lossy(
            &name[..name.iter().position(|&c| c == 0).unwrap_or(name.len())],
        );
        if !desktop.eq_ignore_ascii_case("default") {
            return Err(LOCKED.into());
        }
    }
    Ok(())
}

fn token(process: HANDLE) -> Result<Handle, String> {
    let mut value = HANDLE::default();
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut value) }.map_err(|_| DENIED)?;
    Ok(Handle(value))
}

fn token_data(handle: HANDLE, class: TOKEN_INFORMATION_CLASS) -> Result<Vec<usize>, String> {
    let mut size = 0;
    unsafe {
        let _ = GetTokenInformation(handle, class, None, 0, &mut size);
    }
    if size < 4 {
        return Err(DENIED.into());
    }
    let mut data = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    unsafe {
        GetTokenInformation(
            handle,
            class,
            Some(data.as_mut_ptr().cast()),
            size,
            &mut size,
        )
    }
    .map_err(|_| DENIED)?;
    Ok(data)
}

pub(super) fn blocked(low: &str) -> bool {
    sensitive(low)
        || [
            "keepass",
            "1password",
            "bitwarden",
            "lastpass",
            "dashlane",
            "enpass",
            "password",
            "authenticator",
            "credential",
            "logon",
            "consent",
            "lockapp",
            "securityhealth",
            "windowsdefender",
            "systemsettings",
            "taskmgr",
            "regedit",
            "control.exe",
            "mmc.exe",
            "cmd.exe",
            "powershell",
            "pwsh",
            "windowsterminal",
            "conhost",
            "wsl.exe",
            "mstsc",
            "msrdc",
            "runas",
            "local-agent",
            "desktop-spike",
            "central-app",
            "codex",
            "yuanzhou",
            "远舟",
            "explorer.exe",
            "taskmgr",
            "rundll32",
            "mshta",
            "script.exe",
            "terminal",
            "mintty",
            "putty",
            "credentialui",
            "windowssecurity",
            "keepassxc",
            "ssh.exe",
        ]
        .iter()
        .any(|s| low.contains(s))
}

// Narrow isolated tests to the exact set of child processes they created.
// All normal protection, window identity and approval checks still apply.
#[cfg(debug_assertions)]
pub(super) fn qa_process(pid: u32) -> bool {
    std::env::var_os("YUANZHOU_COMPUTER_QA_PID").is_none_or(|value| {
        value
            .to_string_lossy()
            .split(',')
            .any(|id| id.parse::<u32>() == Ok(pid))
    })
}

pub(super) fn process(pid: u32) -> Result<(String, u64, PathBuf), String> {
    if pid == 0 || pid == std::process::id() {
        return Err(BLOCKED.into());
    }
    unsafe {
        let (mut own_session, mut target_session) = (0, 0);
        ProcessIdToSessionId(std::process::id(), &mut own_session).map_err(|_| LOCKED)?;
        ProcessIdToSessionId(pid, &mut target_session).map_err(|_| LOCKED)?;
        if own_session == 0 || target_session != own_session {
            return Err(LOCKED.into());
        }
        let process =
            Handle(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).map_err(|_| DENIED)?);
        let local = token(GetCurrentProcess())?;
        let target = token(process.0)?;
        if token_data(target.0, TokenElevation)?[0] != 0
            || token_data(target.0, TokenUIAccess)?[0] != 0
        {
            return Err(PRIVILEGED.into());
        }
        let mine = token_data(local.0, TokenUser)?;
        let other = token_data(target.0, TokenUser)?;
        // TokenUser buffers own their SID storage for the duration of this call.
        if mine.len() * size_of::<usize>() < size_of::<TOKEN_USER>()
            || other.len() * size_of::<usize>() < size_of::<TOKEN_USER>()
        {
            return Err(BLOCKED.into());
        }
        let first = &*mine.as_ptr().cast::<TOKEN_USER>();
        let second = &*other.as_ptr().cast::<TOKEN_USER>();
        EqualSid(first.User.Sid, second.User.Sid).map_err(|_| DENIED)?;
        let (mut started, mut exit, mut kernel, mut user) = (
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
            FILETIME::default(),
        );
        GetProcessTimes(process.0, &mut started, &mut exit, &mut kernel, &mut user)
            .map_err(|_| LOST)?;
        let mut raw = vec![0u16; 32768];
        let mut length = raw.len() as u32;
        QueryFullProcessImageNameW(
            process.0,
            PROCESS_NAME_WIN32,
            PWSTR(raw.as_mut_ptr()),
            &mut length,
        )
        .map_err(|_| DENIED)?;
        let path = String::from_utf16_lossy(&raw[..length as usize]);
        let name = Path::new(&path)
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or(BLOCKED)?
            .to_owned();
        let low = name.to_ascii_lowercase();
        if blocked(&low) {
            return Err(BLOCKED.into());
        }
        Ok((
            name,
            ((started.dwHighDateTime as u64) << 32) | started.dwLowDateTime as u64,
            PathBuf::from(path),
        ))
    }
}

impl Target {
    pub fn hwnd(&self) -> HWND {
        HWND(self.window as *mut _)
    }
    // A browser can render a child HWND in another process. An executable
    // name alone is insufficient: pin the HWND tree and the actual owner,
    // then apply the same session, user and privilege checks as for the root.
    pub fn owns_window(&self, hwnd: HWND, pid: u32) -> bool {
        unsafe {
            let mut owner = 0;
            GetWindowThreadProcessId(hwnd, Some(&mut owner));
            if pid == 0 || owner != pid || GetAncestor(hwnd, GA_ROOT) != self.hwnd() {
                return false;
            }
            if pid == self.pid {
                return true;
            }
            IsChild(self.hwnd(), hwnd).as_bool()
                && process(pid).is_ok_and(|(_, _, path)| path == self.executable)
        }
    }
    pub fn choose() -> Result<Self, String> {
        interactive()?;
        let hwnd = unsafe { GetForegroundWindow() };
        Self::read(hwnd)
    }
    fn read(hwnd: HWND) -> Result<Self, String> {
        unsafe {
            if hwnd.is_invalid()
                || GetForegroundWindow() != hwnd
                || GetAncestor(hwnd, GA_ROOT) != hwnd
                || !IsWindowVisible(hwnd).as_bool()
                || IsIconic(hwnd).as_bool()
                || IsHungAppWindow(hwnd).as_bool()
            {
                return Err(LOST.into());
            }
            let mut pid = 0;
            let thread = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            #[cfg(debug_assertions)]
            if !qa_process(pid) {
                return Err(LOST.into());
            }
            let (name, created, executable) = process(pid)?;
            let mut affinity = 0;
            GetWindowDisplayAffinity(hwnd, &mut affinity).map_err(|_| PROTECTED)?;
            if affinity != 0 {
                return Err(PROTECTED.into());
            }
            let mut raw = [0u16; 1024];
            let count = GetWindowTextW(hwnd, &mut raw);
            if count <= 0 || count as usize == raw.len() - 1 {
                return Err(BLOCKED.into());
            }
            let title = String::from_utf16_lossy(&raw[..count as usize]);
            if sensitive(&title) {
                return Err(BLOCKED.into());
            }
            let mut info = GUITHREADINFO {
                cbSize: size_of::<GUITHREADINFO>() as u32,
                ..Default::default()
            };
            GetGUIThreadInfo(thread, &mut info).map_err(|_| LOST)?;
            if info.hwndActive != hwnd
                || info.hwndFocus.is_invalid()
                || GetAncestor(info.hwndFocus, GA_ROOT) != hwnd
            {
                return Err(LOST.into());
            }
            let n = GetClassNameW(info.hwndFocus, &mut raw);
            let class = String::from_utf16_lossy(&raw[..n as usize]).to_lowercase();
            if class.contains("edit") && GetWindowLongW(info.hwndFocus, GWL_STYLE) & 0x20 != 0 {
                return Err(BLOCKED.into()); // ES_PASSWORD
            }
            let mut rect = RECT::default();
            GetWindowRect(hwnd, &mut rect).map_err(|_| LOST)?;
            let monitor = MonitorFromWindow(hwnd, MONITOR_DEFAULTTONULL).0 as isize;
            let dpi = GetDpiForWindow(hwnd);
            if rect.right <= rect.left
                || rect.bottom <= rect.top
                || monitor == 0
                || dpi == 0
                || GetForegroundWindow() != hwnd
            {
                return Err(LOST.into());
            }
            Ok(Self {
                window: hwnd.0 as isize,
                pid,
                created,
                focus: info.hwndFocus.0 as isize,
                name,
                executable,
                title,
                monitor,
                dpi,
                rect: [rect.left, rect.top, rect.right, rect.bottom],
            })
        }
    }
    pub fn verify(&self) -> Result<(), String> {
        interactive()?;
        if Self::read(self.hwnd())? != *self {
            return Err(LOST.into());
        }
        Ok(())
    }
    // A successful edit can change the title and the focused child. It may
    // never transfer authority to a dialog, a new process or a moved window.
    pub fn after_action(&self) -> Result<Self, String> {
        let current = Self::choose()?;
        let mut old = self.clone();
        old.focus = current.focus;
        old.title = current.title.clone();
        if old != current {
            return Err(LOST.into());
        }
        Ok(current)
    }
    pub fn focused(&self) -> bool {
        unsafe {
            GetForegroundWindow() == self.hwnd()
                && IsWindowVisible(self.hwnd()).as_bool()
                && !IsIconic(self.hwnd()).as_bool()
        }
    }
    pub fn value(&self) -> Value {
        json!({"application":self.name,"pid":self.pid,"dpi":self.dpi,"rect":self.rect})
    }
}
