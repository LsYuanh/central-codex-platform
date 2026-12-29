// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! A single bounded gesture per observation. No raw virtual keys, clipboard
//! access, held modifiers, shell shortcuts or screen-global coordinates.
use super::*;
use image::RgbImage;
use windows::Win32::{
    Foundation::{POINT, RECT},
    Graphics::Gdi::ClientToScreen,
    System::SystemInformation::GetTickCount,
    UI::{Input::KeyboardAndMouse::*, WindowsAndMessaging::*},
};

const INVALID: &str = "COMPUTER_INVALID_INPUT";
const UNSAFE: &str = "COMPUTER_MANUAL_ENTRY";
const COVERED: &str = "COMPUTER_POINT_OCCLUDED";
const UNKNOWN: &str = "COMPUTER_RESULT_UNKNOWN";
const TAKEOVER: &str = "COMPUTER_USER_TAKEOVER";

#[derive(Clone, Copy)]
pub(super) struct Point(pub u32, pub u32);

#[derive(Clone)]
pub(super) enum Gesture {
    Move(Point),
    Click(Point, bool, bool),
    Scroll(Point, i32),
    Drag(Point, Point),
    Text(String),
    Key(String, Vec<VIRTUAL_KEY>),
}

fn chord(keys: &str) -> Result<Vec<VIRTUAL_KEY>, String> {
    let key = keys.to_ascii_lowercase();
    let mut result = Vec::new();
    let code = match key.as_str() {
        "tab" => VK_TAB,
        "shift+tab" => {
            result.push(VK_SHIFT);
            VK_TAB
        }
        "enter" => VK_RETURN,
        "escape" => VK_ESCAPE,
        "space" => VK_SPACE,
        "backspace" => VK_BACK,
        "delete" => VK_DELETE,
        "left" => VK_LEFT,
        "right" => VK_RIGHT,
        "up" => VK_UP,
        "down" => VK_DOWN,
        "home" => VK_HOME,
        "end" => VK_END,
        "pageup" => VK_PRIOR,
        "pagedown" => VK_NEXT,
        "ctrl+a" | "ctrl+f" | "ctrl+z" | "ctrl+y" | "ctrl+b" | "ctrl+i" | "ctrl+s" => {
            result.push(VK_CONTROL);
            VIRTUAL_KEY(u16::from(key.as_bytes()[5].to_ascii_uppercase()))
        }
        _ => return Err("COMPUTER_KEY_UNSUPPORTED".into()),
    };
    result.push(code);
    Ok(result)
}

impl Gesture {
    pub fn parse(action: &str, p: &Value, frame: Option<&RgbImage>) -> Result<Self, String> {
        let point = |x: &str, y: &str| -> Result<Point, String> {
            let frame = frame.ok_or("COMPUTER_FRAME_REQUIRED")?;
            let x = p[x].as_u64().ok_or(INVALID)?;
            let y = p[y].as_u64().ok_or(INVALID)?;
            if x >= u64::from(frame.width()) || y >= u64::from(frame.height()) {
                return Err(INVALID.into());
            }
            Ok(Point(x as u32, y as u32))
        };
        Ok(match action {
            "move" => Self::Move(point("x", "y")?),
            "click" => {
                let right = match p.get("button") {
                    None => false,
                    Some(v) if v == "left" => false,
                    Some(v) if v == "right" => true,
                    _ => return Err(INVALID.into()),
                };
                let twice = match p.get("count") {
                    None => false,
                    Some(v) if v == 1 => false,
                    Some(v) if v == 2 && !right => true,
                    _ => return Err(INVALID.into()),
                };
                Self::Click(point("x", "y")?, right, twice)
            }
            "scroll" => {
                let dy = p["dy"]
                    .as_i64()
                    .filter(|d| (-10..=10).contains(d) && *d != 0)
                    .ok_or(INVALID)?;
                Self::Scroll(point("x", "y")?, dy as i32)
            }
            "drag" => Self::Drag(point("x", "y")?, point("toX", "toY")?),
            "type" => {
                let text = p["text"].as_str().ok_or(INVALID)?;
                if text.is_empty()
                    || text.encode_utf16().count() > 96
                    || !clean(text)
                    || guard::sensitive(text)
                {
                    return Err(UNSAFE.into());
                }
                Self::Text(text.to_owned())
            }
            "press" => {
                let keys = p["keys"].as_str().ok_or(INVALID)?;
                Self::Key(keys.to_string(), chord(keys)?)
            }
            _ => return Err(INVALID.into()),
        })
    }

    pub fn description(&self, en: bool) -> String {
        let tr = |a: &'static str, b: &'static str| if en { b } else { a };
        match self {
            Self::Move(Point(x, y)) => format!("{} ({x}, {y})", tr("移动", "Move")),
            Self::Click(Point(x, y), right, twice) => format!(
                "{} ({x}, {y})",
                if *right {
                    tr("右击", "Right click")
                } else if *twice {
                    tr("双击", "Double click")
                } else {
                    tr("点击", "Click")
                }
            ),
            Self::Scroll(Point(x, y), dy) => format!("{} ({x}, {y}) · {dy}", tr("滚动", "Scroll")),
            Self::Drag(Point(x, y), Point(a, b)) => {
                format!("{} ({x}, {y}) → ({a}, {b})", tr("拖动", "Drag"))
            }
            Self::Text(text) => format!("{} “{text}”", tr("输入", "Type")),
            Self::Key(keys, _) => format!("{} {keys}", tr("按键", "Press")),
        }
    }

    // Only a single unambiguous, locally observed label can describe a click.
    pub fn click_label<'a>(&self, target: &Target, view: &'a Observation) -> Option<&'a str> {
        let Self::Click(point, ..) = self else {
            return None;
        };
        let (x, y) = screen(*point, view.frame.as_ref()?, target);
        let mut controls = view.controls.iter().filter(|control| {
            let [left, top, right, bottom] = control.bounds;
            (left..right).contains(&x) && (top..bottom).contains(&y)
        });
        let label = &controls.next()?.label;
        (controls.next().is_none() && clean(label) && label.chars().count() <= 52)
            .then_some(label.as_str())
    }

    // The model cannot supply the name of a target or classify it as safe.
    pub fn needs_review(&self, target: &Target, view: &Observation) -> bool {
        match self {
            Self::Move(_) | Self::Scroll(..) => false,
            Self::Click(_, false, false) => self
                .click_label(target, view)
                .is_none_or(guard::consequential),
            Self::Text(text) => {
                !view.edit_focused
                    || guard::consequential(text)
                    || text.trim_start().starts_with(['=', '+', '-', '@'])
            }
            Self::Key(keys, _) => matches!(
                keys.to_ascii_lowercase().as_str(),
                "enter" | "space" | "backspace" | "delete" | "ctrl+s" | "ctrl+z" | "ctrl+y"
            ),
            _ => true,
        }
    }

    fn locations(&self) -> Vec<Point> {
        match self {
            Self::Move(p) | Self::Scroll(p, _) | Self::Click(p, ..) => vec![*p],
            Self::Drag(start, end) => (0..=24)
                .map(|i| {
                    let interpolate = |a: u32, b: u32| (a * (24 - i) + b * i) / 24;
                    Point(interpolate(start.0, end.0), interpolate(start.1, end.1))
                })
                .collect(),
            _ => vec![],
        }
    }

    pub fn execute(
        &self,
        session: &Session,
        epoch: u64,
        target: &Target,
        last: u32,
        view: &Observation,
        ensure: impl FnOnce() -> Result<(), String>,
    ) -> Result<(), String> {
        let mut events = Vec::new();
        let points = self.locations();
        if !points.is_empty() {
            let frame = view.frame.as_ref().ok_or(STALE)?;
            let now = capture::frame(target)?;
            if now.dimensions() != frame.dimensions() {
                return Err(STALE.into());
            }
            let mut positions = Vec::new();
            for p in points {
                // UIA cannot report every change inside a canvas. Repaint or
                // scrolling under the requested hit point consumes the frame.
                if !same_patch(frame, &now, p) {
                    return Err(STALE.into());
                }
                let (x, y) = screen(p, frame, target);
                hit(target, x, y)?;
                positions.push(absolute(x, y)?);
            }
            let movement = |xy| {
                mouse(
                    MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK | MOUSEEVENTF_MOVE,
                    xy,
                    0,
                )
            };
            events.push(movement(positions[0]));
            match self {
                Self::Click(_, right, twice) => {
                    let (down, up) = if *right {
                        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
                    } else {
                        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
                    };
                    for _ in 0..if *twice { 2 } else { 1 } {
                        events.push(mouse(down, (0, 0), 0));
                        events.push(mouse(up, (0, 0), 0));
                    }
                }
                Self::Scroll(_, dy) => events.push(mouse(MOUSEEVENTF_WHEEL, (0, 0), -dy * 120)),
                Self::Drag(..) => {
                    events.push(mouse(MOUSEEVENTF_LEFTDOWN, (0, 0), 0));
                    for xy in positions.into_iter().skip(1) {
                        events.push(movement(xy));
                    }
                    events.push(mouse(MOUSEEVENTF_LEFTUP, (0, 0), 0));
                }
                _ => {}
            }
        } else {
            match self {
                Self::Text(text) => {
                    for unit in text.encode_utf16() {
                        events.push(key(VIRTUAL_KEY(0), unit, KEYEVENTF_UNICODE));
                        events.push(key(
                            VIRTUAL_KEY(0),
                            unit,
                            KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                        ));
                    }
                }
                Self::Key(_, keys) => {
                    for &vk in keys {
                        events.push(key(vk, 0, KEYBD_EVENT_FLAGS(0)));
                    }
                    for &vk in keys.iter().rev() {
                        events.push(key(vk, 0, KEYEVENTF_KEYUP));
                    }
                }
                _ => return Err(INVALID.into()),
            }
        }
        ensure()?;
        for vk in [
            VK_CONTROL, VK_SHIFT, VK_MENU, VK_LWIN, VK_RWIN, VK_LBUTTON, VK_RBUTTON, VK_MBUTTON,
        ] {
            if unsafe { GetAsyncKeyState(i32::from(vk.0)) } < 0 {
                return Err(TAKEOVER.into());
            }
        }
        // Use one serialized Win32 input batch, containing both press and
        // release. Never keep keys or mouse buttons held between tool calls.
        let mut injected = session.injected.lock().map_err(|_| TAKEOVER)?;
        let stamp = unsafe { GetTickCount() }.max(1);
        for input in &mut events {
            if input.r#type == INPUT_MOUSE {
                input.Anonymous.mi.time = stamp;
            } else {
                input.Anonymous.ki.time = stamp;
            }
        }
        if !session.valid(epoch) || !target.focused() || guard::last_input()? != last {
            return Err(TAKEOVER.into());
        }
        let before = guard::pointer().ok_or(TAKEOVER)?;
        let sent = unsafe { SendInput(&events, size_of::<INPUT>() as i32) };
        // A busy Windows desktop can take multiple system ticks to insert
        // the batch. Trust only the sample already observed on return.
        let end = unsafe { GetTickCount() };
        let observed = guard::last_input().map_err(|_| UNKNOWN)?;
        if matches!(self, Self::Text(_) | Self::Key(..)) && guard::pointer() != Some(before) {
            return Err(UNKNOWN.into());
        }
        *injected = Some(batch_stamp(stamp, end, observed));
        if sent == 0 {
            return Err("COMPUTER_INPUT_DENIED".into());
        }
        if sent != events.len() as u32 {
            return Err(UNKNOWN.into());
        }
        Ok(())
    }
}

fn batch_stamp(start: u32, end: u32, observed: u32) -> u32 {
    if observed.wrapping_sub(start) <= end.wrapping_sub(start) {
        observed
    } else {
        start
    }
}

fn same_patch(a: &RgbImage, b: &RgbImage, Point(x, y): Point) -> bool {
    for j in y.saturating_sub(8)..=(y + 8).min(a.height() - 1) {
        for i in x.saturating_sub(8)..=(x + 8).min(a.width() - 1) {
            if a.get_pixel(i, j) != b.get_pixel(i, j) {
                return false;
            }
        }
    }
    true
}

fn screen(Point(x, y): Point, frame: &RgbImage, target: &Target) -> (i32, i32) {
    let [l, t, r, b] = target.rect;
    let scale = |n: u32, total: u32, size: i32| {
        ((2 * i64::from(n) + 1) * i64::from(size) / (2 * i64::from(total))) as i32
    };
    (
        l + scale(x, frame.width(), r - l),
        t + scale(y, frame.height(), b - t),
    )
}

fn hit(target: &Target, x: i32, y: i32) -> Result<(), String> {
    unsafe {
        let mut rect = RECT::default();
        let mut origin = POINT::default();
        GetClientRect(target.hwnd(), &mut rect).map_err(|_| COVERED)?;
        let window = WindowFromPoint(POINT { x, y });
        let mut pid = 0;
        GetWindowThreadProcessId(window, Some(&mut pid));
        if !ClientToScreen(target.hwnd(), &mut origin).as_bool()
            || !(origin.x..origin.x + rect.right).contains(&x)
            || !(origin.y..origin.y + rect.bottom).contains(&y)
            || !target.owns_window(window, pid)
        {
            return Err(COVERED.into());
        }
    }
    Ok(())
}

fn absolute(x: i32, y: i32) -> Result<(i32, i32), String> {
    let norm = |coord: i32, origin: i32, extent: i32| -> Result<i32, String> {
        if extent <= 0 || !(origin..origin + extent).contains(&coord) {
            return Err(COVERED.into());
        }
        Ok((((i64::from(coord - origin) * 2 + 1) * 32768) / i64::from(extent)) as i32)
    };
    unsafe {
        Ok((
            norm(
                x,
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
            )?,
            norm(
                y,
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )?,
        ))
    }
}

fn mouse(flags: MOUSE_EVENT_FLAGS, (dx, dy): (i32, i32), data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: data as u32,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}
fn key(vk: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_the_current_batch_timestamp() {
        assert_eq!(batch_stamp(20, 36, 20), 20);
        assert_eq!(batch_stamp(20, 36, 36), 36);
        assert_eq!(batch_stamp(20, 36, 37), 20);
        assert_eq!(batch_stamp(20, 44, 44), 44);
        assert_eq!(batch_stamp(20, 44, 19), 20);
        assert_eq!(batch_stamp(20, 68, 52), 52);
        assert_eq!(batch_stamp(u32::MAX - 8, 7, 7), 7);
    }
    #[test]
    fn gesture_validation() {
        let img = RgbImage::new(12, 8);
        let valid = |action, p| Gesture::parse(action, &p, Some(&img)).is_ok();
        assert!(valid("click", json!({"x":11,"y":7,"count":2})));
        for (k, p) in [
            ("click", json!({"x":12,"y":0})),
            ("click", json!({"x":0,"y":-1})),
            ("drag", json!({"x":0,"y":0,"toX":7,"toY":8})),
            ("scroll", json!({"x":0,"y":0,"dy":11})),
            ("type", json!({"text":"\n"})),
            ("type", json!({"text":"密码"})),
            ("type", json!({"text":"\u{202e}abc"})),
            ("press", json!({"keys":"Win+R"})),
            ("press", json!({"keys":"Ctrl+V"})),
            ("press", json!({"keys":"Alt+Tab"})),
        ] {
            assert!(!valid(k, p));
        }
        assert!(valid("press", json!({"keys":"Ctrl+A"})));
        assert!(valid("type", json!({"text":"测试文字"})));
        assert!(Gesture::parse("click", &json!({"x":1,"y":2}), None).is_err());
        let mut other = img.clone();
        other.put_pixel(2, 2, image::Rgb([1, 2, 3]));
        assert!(!same_patch(&img, &other, Point(2, 2)));
    }
}
