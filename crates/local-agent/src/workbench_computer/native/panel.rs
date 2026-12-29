// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! This visible, nonactivating control strip owns all local consent buttons.
//! It never forwards keyboard or pointer messages to the selected program.
use std::{cell::Cell, sync::OnceLock};
use windows::{
    Win32::{
        Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM},
        Graphics::Gdi::*,
        System::LibraryLoader::GetModuleHandleW,
        UI::{HiDpi::GetDpiForSystem, Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
    },
    core::{PCWSTR, w},
};

pub(super) const ACCEPT: u16 = 101;
pub(super) const PAUSE: u16 = 102;
pub(super) const STOP: u16 = 103;
pub(super) const NEXT: u16 = 104;
pub(super) const SHOT: u16 = 105;
pub(super) const ALWAYS: u16 = 106;
const EMERGENCY: i32 = 107;
const FAILED: &str = "COMPUTER_PICKER_FAILED";
const CLASS: PCWSTR = w!("YuanZhouComputerConsentV1");
static REGISTERED: OnceLock<bool> = OnceLock::new();
thread_local! {static CLICK:Cell<u16>=const{Cell::new(0)};}

fn label(value: &str) -> Vec<u16> {
    value.encode_utf16().chain([0]).collect()
}

unsafe extern "system" fn procedure(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_MOUSEACTIVATE => LRESULT(MA_NOACTIVATE as isize),
        WM_COMMAND if wparam.0 >> 16 == BN_CLICKED as usize && lparam.0 != 0 => {
            let id = wparam.0 as u16;
            if !matches!(id, ACCEPT | PAUSE | STOP | NEXT | SHOT | ALWAYS)
                || !unsafe { GetDlgItem(Some(hwnd), i32::from(id)) }.is_ok_and(|button| {
                    button.0 as isize == lparam.0
                        && unsafe {
                            IsWindowVisible(button).as_bool() && IsWindowEnabled(button).as_bool()
                        }
                })
            {
                return LRESULT(0);
            }
            // A queued approval cannot override a user's simultaneous stop.
            if CLICK.get() != STOP && (CLICK.get() != PAUSE || id == STOP) {
                CLICK.set(id);
            }
            LRESULT(0)
        }
        WM_CLOSE | WM_ENDSESSION | WM_HOTKEY => {
            CLICK.set(STOP);
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

pub(super) struct Panel {
    window: HWND,
    headline: HWND,
    detail: HWND,
    primary: HWND,
    next: HWND,
    shot: HWND,
    always: HWND,
    automatic: bool,
    pub hotkey: &'static str,
    font: HFONT,
}

impl Drop for Panel {
    fn drop(&mut self) {
        unsafe {
            if self.automatic {
                let _ = UnregisterHotKey(Some(self.window), EMERGENCY);
            }
            let _ = DestroyWindow(self.window);
            if !self.font.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(self.font.0));
            }
        }
    }
}

impl Panel {
    pub fn open(english: bool, automatic: bool) -> Result<Self, String> {
        unsafe {
            let module = GetModuleHandleW(None).map_err(|_| FAILED)?;
            let instance = HINSTANCE(module.0);
            if !*REGISTERED.get_or_init(|| {
                RegisterClassW(&WNDCLASSW {
                    lpfnWndProc: Some(procedure),
                    lpszClassName: CLASS,
                    hInstance: instance,
                    hbrBackground: GetSysColorBrush(COLOR_BTNFACE),
                    hCursor: LoadCursorW(None, IDC_ARROW).unwrap_or_default(),
                    ..Default::default()
                }) != 0
            }) {
                return Err(FAILED.into());
            }
            let scale = GetDpiForSystem().max(96) as i32;
            let px = |x: i32| x * scale / 96;
            let width = px(604);
            let title = if english {
                w!("YuanZhou · Window collaboration")
            } else {
                w!("远舟 · 窗口协作")
            };
            let window = CreateWindowExW(
                WS_EX_NOACTIVATE | WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                CLASS,
                title,
                WS_POPUP | WS_CAPTION | WS_SYSMENU,
                (GetSystemMetrics(SM_CXSCREEN) - width - px(18)).max(0),
                px(18),
                width,
                px(222),
                None,
                None,
                Some(instance),
                None,
            )
            .map_err(|_| FAILED)?;
            let font = CreateFontW(
                -px(14),
                0,
                0,
                0,
                FW_NORMAL.0 as i32,
                0,
                0,
                0,
                DEFAULT_CHARSET,
                OUT_DEFAULT_PRECIS,
                CLIP_DEFAULT_PRECIS,
                CLEARTYPE_QUALITY,
                DEFAULT_PITCH.0 as u32,
                w!("Microsoft YaHei UI"),
            );
            let child = |id: u16,
                         text: &str,
                         x: i32,
                         y: i32,
                         width: i32,
                         height: i32|
             -> Result<HWND, String> {
                let class = if id >= 100 {
                    w!("BUTTON")
                } else {
                    w!("STATIC")
                };
                let style = if id >= 100 {
                    WINDOW_STYLE(BS_PUSHBUTTON as u32)
                } else {
                    WINDOW_STYLE(0x80)
                }; // SS_NOPREFIX
                let text = label(text);
                let handle = CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    class,
                    PCWSTR(text.as_ptr()),
                    WS_VISIBLE | WS_CHILD | style,
                    px(x),
                    px(y),
                    px(width),
                    px(height),
                    Some(window),
                    Some(HMENU(id as usize as *mut _)),
                    Some(instance),
                    None,
                )
                .map_err(|_| FAILED)?;
                let _ = SendMessageW(
                    handle,
                    WM_SETFONT,
                    Some(WPARAM(font.0 as usize)),
                    Some(LPARAM(1)),
                );
                Ok(handle)
            };
            let controls = (|| -> Result<_, String> {
                let headline = child(1, "", 14, 8, 562, 24)?;
                let detail = child(2, "", 14, 33, 562, 88)?;
                let primary = child(ACCEPT, "", 14, 128, 150, 35)?;
                let always = child(
                    ALWAYS,
                    if english {
                        "Always allow this app"
                    } else {
                        "始终允许此应用"
                    },
                    172,
                    128,
                    214,
                    35,
                )?;
                let _ = ShowWindow(always, SW_HIDE);
                let next = child(
                    NEXT,
                    if english {
                        "Next control"
                    } else {
                        "下个控件"
                    },
                    172,
                    128,
                    106,
                    35,
                )?;
                let shot = child(
                    SHOT,
                    if english { "Screenshot" } else { "截图" },
                    286,
                    128,
                    100,
                    35,
                )?;
                child(
                    PAUSE,
                    if english { "Pause" } else { "暂停" },
                    394,
                    128,
                    86,
                    35,
                )?;
                child(
                    STOP,
                    if english { "Stop" } else { "结束" },
                    488,
                    128,
                    86,
                    35,
                )?;
                let mut hotkey = "";
                if automatic {
                    let _ = ShowWindow(next, SW_HIDE);
                    let _ = ShowWindow(shot, SW_HIDE);
                    // Some graphics utilities own Ctrl+Alt+Fn. Display the
                    // actual registered chord, never steal an existing binding.
                    for (key, label) in [
                        (VK_F8, "Ctrl + Alt + Shift + F8"),
                        (VK_F9, "Ctrl + Alt + Shift + F9"),
                        (VK_F10, "Ctrl + Alt + Shift + F10"),
                    ] {
                        if RegisterHotKey(
                            Some(window),
                            EMERGENCY,
                            MOD_CONTROL | MOD_ALT | MOD_SHIFT | MOD_NOREPEAT,
                            u32::from(key.0),
                        )
                        .is_ok()
                        {
                            hotkey = label;
                            break;
                        }
                    }
                    if hotkey.is_empty() {
                        return Err("COMPUTER_HOTKEY_UNAVAILABLE".into());
                    }
                }
                Ok(Self {
                    window,
                    headline,
                    detail,
                    primary,
                    next,
                    shot,
                    always,
                    automatic,
                    hotkey,
                    font,
                })
            })();
            let panel = match controls {
                Ok(panel) => panel,
                Err(e) => {
                    let _ = DestroyWindow(window);
                    let _ = DeleteObject(HGDIOBJ(font.0));
                    return Err(e);
                }
            };
            let _ = ShowWindow(window, SW_SHOWNOACTIVATE);
            Ok(panel)
        }
    }

    pub fn update(&self, headline: &str, detail: &str, button: &str, active: bool) {
        unsafe {
            let _ = ShowWindow(self.always, SW_HIDE);
            let _ = SetWindowTextW(self.headline, PCWSTR(label(headline).as_ptr()));
            let _ = SetWindowTextW(self.detail, PCWSTR(label(detail).as_ptr()));
            let _ = SetWindowTextW(self.primary, PCWSTR(label(button).as_ptr()));
            let _ = EnableWindow(self.primary, !button.is_empty());
            let _ = EnableWindow(self.next, active);
            let _ = EnableWindow(self.shot, active);
        }
    }

    pub fn offer_always(&self) {
        if self.automatic {
            unsafe {
                let _ = ShowWindow(self.always, SW_SHOWNOACTIVATE);
            }
        }
    }

    pub fn poll(&self) -> (u16, Option<u32>) {
        let mut local = None;
        unsafe {
            let mut event = MSG::default();
            while PeekMessageW(&mut event, None, 0, 0, PM_REMOVE).as_bool() {
                if (WM_MOUSEFIRST..=WM_MOUSELAST).contains(&event.message)
                    && (event.hwnd == self.window || IsChild(self.window, event.hwnd).as_bool())
                {
                    local = Some(event.time);
                }
                let _ = TranslateMessage(&event);
                DispatchMessageW(&event);
            }
            if !IsWindowVisible(self.window).as_bool() || IsIconic(self.window).as_bool() {
                return (STOP, local);
            }
        }
        (CLICK.replace(0), local)
    }
}
