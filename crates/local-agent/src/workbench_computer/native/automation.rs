// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::{
    guard::{self, BLOCKED, LOST, Target},
    *,
};
use sha2::{Digest, Sha256};
use windows::{
    Win32::{
        System::{
            Com::{
                CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx,
                CoUninitialize,
            },
            Ole::*,
        },
        UI::Accessibility::*,
    },
    core::BSTR,
};

const UNAVAILABLE: &str = "COMPUTER_ACCESSIBILITY_UNAVAILABLE";
const STALE: &str = "COMPUTER_STALE_VIEW";

#[derive(Clone, PartialEq)]
pub(super) struct Control {
    pub id: String,
    pub label: String,
    pub actions: Vec<&'static str>,
    pub bounds: [i32; 4],
    checked: Option<i32>,
    selected: Option<bool>,
}

impl Control {
    fn value(&self) -> Value {
        json!({"id":self.id,"name":self.label,"actions":self.actions,"rect":self.bounds,"checked":self.checked,"selected":self.selected})
    }
}

#[derive(Clone)]
pub(super) struct Observation {
    pub version: String,
    pub controls: Vec<Control>,
    pub frame: Option<Arc<image::RgbImage>>,
    pub edit_focused: bool,
    pub focus_id: String,
}

impl Observation {
    pub fn value(&self, target: &Target) -> Value {
        json!({"phase":"active","target":target.value(),"version":self.version,"editFocused":self.edit_focused,
            "controls":self.controls.iter().map(Control::value).collect::<Vec<_>>()})
    }
}

#[derive(Clone)]
pub(super) enum Intent {
    Observe,
    Capture,
    Gesture(input::Gesture),
    Apply {
        control: Control,
        action: String,
        value: String,
    },
}

pub(super) enum Outcome {
    Read(Observation, Option<Value>),
    Applied,
    Updated(Target, Observation, Value, u32),
    AppliedPaused(String),
}

struct Apartment;
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe {
            CoUninitialize();
        }
    }
}

fn identity(element: &IUIAutomationElement) -> Result<String, String> {
    unsafe {
        let array = element.GetRuntimeId().map_err(|_| UNAVAILABLE)?;
        if array.is_null() {
            return Err(UNAVAILABLE.into());
        }
        let id = (|| -> Result<String, String> {
            let first = SafeArrayGetLBound(array, 1).map_err(|_| UNAVAILABLE)?;
            let last = SafeArrayGetUBound(array, 1).map_err(|_| UNAVAILABLE)?;
            if first > last || SafeArrayGetElemsize(array) != 4 {
                return Err(UNAVAILABLE.into());
            }
            let mut hash = Sha256::new();
            for index in first..=last {
                let mut part = 0i32;
                SafeArrayGetElement(array, &index, (&mut part as *mut i32).cast())
                    .map_err(|_| UNAVAILABLE)?;
                hash.update(part.to_le_bytes());
            }
            Ok(format!("{:x}", hash.finalize()))
        })();
        let _ = SafeArrayDestroy(array);
        id
    }
}

fn safe(element: &IUIAutomationElement, target: &Target) -> Result<(), String> {
    unsafe {
        let pid = element.CurrentProcessId().map_err(|_| UNAVAILABLE)? as u32;
        if pid != target.pid
            && !target.owns_window(element.CurrentNativeWindowHandle().map_err(|_| LOST)?, pid)
        {
            return Err(LOST.into());
        }
        if element
            .CurrentIsPassword()
            .map_err(|_| UNAVAILABLE)?
            .as_bool()
        {
            return Err(BLOCKED.into());
        }
        // Check provider metadata only; never read field values or clipboard text.
        let id = element
            .CurrentAutomationId()
            .map_err(|_| UNAVAILABLE)?
            .to_string();
        if guard::sensitive(&id) {
            return Err(BLOCKED.into());
        }
    }
    Ok(())
}

fn check_focus(api: &IUIAutomation, target: &Target) -> Result<(String, bool), String> {
    if !target.focused() {
        return Err(LOST.into());
    }
    let focused = unsafe { api.GetFocusedElement() }.map_err(|_| UNAVAILABLE)?;
    safe(&focused, target)?;
    if guard::sensitive(
        &unsafe { focused.CurrentName() }
            .map_err(|_| UNAVAILABLE)?
            .to_string(),
    ) {
        return Err(BLOCKED.into());
    }
    // Browser fields can share an HWND. Bind input to the actual UIA focus
    // without reading the field's content or publishing its runtime ID.
    Ok((
        identity(&focused)?,
        unsafe { focused.CurrentControlType() }.map_err(|_| UNAVAILABLE)? == UIA_EditControlTypeId,
    ))
}

// All COM pointers stay in this worker's apartment. Only immutable, non-secret
// control descriptors cross the thread boundary. A later action rescans first.
fn scan(
    api: &IUIAutomation,
    target: &Target,
) -> Result<Vec<(Control, IUIAutomationElement)>, String> {
    check_focus(api, target)?;
    unsafe {
        let root = api
            .ElementFromHandle(target.hwnd())
            .map_err(|_| UNAVAILABLE)?;
        safe(&root, target)?;
        let condition = api.CreateTrueCondition().map_err(|_| UNAVAILABLE)?;
        let children = root
            .FindAll(TreeScope_Descendants, &condition)
            .map_err(|_| UNAVAILABLE)?;
        let mut list = Vec::new();
        for index in 0..children.Length().map_err(|_| UNAVAILABLE)? {
            let element = children.GetElement(index).map_err(|_| UNAVAILABLE)?;
            if element
                .CurrentIsOffscreen()
                .map_err(|_| UNAVAILABLE)?
                .as_bool()
            {
                continue;
            }
            safe(&element, target)?;
            let kind = element.CurrentControlType().map_err(|_| UNAVAILABLE)?;
            let label = element.CurrentName().map_err(|_| UNAVAILABLE)?.to_string();
            if guard::sensitive(&label) {
                return Err(BLOCKED.into());
            }
            if label.trim().is_empty()
                || label.contains(['\r', '\n'])
                || label.chars().count() > 100
                || !element
                    .CurrentIsEnabled()
                    .map_err(|_| UNAVAILABLE)?
                    .as_bool()
            {
                continue;
            }
            let rect = element
                .CurrentBoundingRectangle()
                .map_err(|_| UNAVAILABLE)?;
            let bounds = [rect.left, rect.top, rect.right, rect.bottom];
            if rect.right <= rect.left
                || rect.bottom <= rect.top
                || rect.left < target.rect[0]
                || rect.top < target.rect[1]
                || rect.right > target.rect[2]
                || rect.bottom > target.rect[3]
            {
                continue;
            }
            let mut actions = Vec::new();
            let mut checked = None;
            let mut selected = None;
            if [
                UIA_ButtonControlTypeId,
                UIA_MenuItemControlTypeId,
                UIA_HyperlinkControlTypeId,
            ]
            .contains(&kind)
                && element
                    .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                    .is_ok()
            {
                actions.push("invoke");
            }
            if [UIA_CheckBoxControlTypeId, UIA_ButtonControlTypeId].contains(&kind)
                && let Ok(pattern) =
                    element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
            {
                checked = Some(pattern.CurrentToggleState().map_err(|_| UNAVAILABLE)?.0);
                actions.push("toggle");
            }
            if [
                UIA_ListItemControlTypeId,
                UIA_RadioButtonControlTypeId,
                UIA_TabItemControlTypeId,
            ]
            .contains(&kind)
                && let Ok(pattern) = element
                    .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                        UIA_SelectionItemPatternId,
                    )
            {
                selected = Some(
                    pattern
                        .CurrentIsSelected()
                        .map_err(|_| UNAVAILABLE)?
                        .as_bool(),
                );
                actions.push("select");
            }
            if kind == UIA_EditControlTypeId
                && let Ok(pattern) =
                    element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                && !pattern
                    .CurrentIsReadOnly()
                    .map_err(|_| UNAVAILABLE)?
                    .as_bool()
            {
                actions.push("setValue");
            }
            if !actions.is_empty() {
                let id = identity(&element)?;
                if list
                    .iter()
                    .any(|(c, _): &(Control, IUIAutomationElement)| c.id == id)
                {
                    return Err(STALE.into());
                }
                list.push((
                    Control {
                        id,
                        label,
                        actions,
                        bounds,
                        checked,
                        selected,
                    },
                    element,
                ));
            }
        }
        check_focus(api, target)?;
        Ok(list)
    }
}

pub(super) fn guarded(
    session: &Session,
    epoch: u64,
    target: &Target,
    last: u32,
) -> Result<(), String> {
    if !session.valid(epoch) {
        return Err("COMPUTER_REVOKED".into());
    }
    target.verify()?;
    if guard::last_input()? != last {
        return Err("COMPUTER_USER_TAKEOVER".into());
    }
    // The lease may have been revoked during the window and input queries.
    if !session.valid(epoch) {
        return Err("COMPUTER_REVOKED".into());
    }
    Ok(())
}

fn connect() -> Result<(Apartment, IUIAutomation), String> {
    unsafe {
        CoInitializeEx(None, COINIT_MULTITHREADED)
            .ok()
            .map_err(|_| UNAVAILABLE)?;
        let apartment = Apartment;
        let api = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            .map_err(|_| UNAVAILABLE)?;
        Ok((apartment, api))
    }
}

pub(super) fn focus_check(target: &Target, expected: &str) -> Result<(), String> {
    let (_com, api) = connect()?;
    if check_focus(&api, target)?.0 != expected {
        return Err(LOST.into());
    }
    Ok(())
}

pub(super) fn perform(
    session: &Session,
    epoch: u64,
    target: &Target,
    last: u32,
    expected: Option<&Observation>,
    intent: Intent,
) -> Result<Outcome, String> {
    guarded(session, epoch, target, last)?;
    let (_com, api) = connect()?;
    let controls = scan(&api, target)?;
    let (focus_id, edit_focused) = check_focus(&api, target)?;
    if !matches!(intent, Intent::Observe)
        && expected.is_some_and(|old| {
            old.focus_id != focus_id
                || old.edit_focused != edit_focused
                || !old
                    .controls
                    .iter()
                    .eq(controls.iter().map(|(control, _)| control))
        })
    {
        return Err(STALE.into());
    }
    let ensure = || {
        let (now, edit) = check_focus(&api, target)?;
        if now != focus_id || edit != edit_focused {
            return Err(LOST.into());
        }
        guarded(session, epoch, target, last)
    };
    if let Intent::Gesture(gesture) = &intent {
        let view = expected.ok_or(STALE)?;
        gesture.execute(session, epoch, target, last, view, ensure)?;
        return Ok(Outcome::Applied);
    }
    if let Intent::Apply {
        control,
        action,
        value,
    } = intent
    {
        let (_, element) = controls
            .iter()
            .find(|(record, _)| *record == control)
            .ok_or(STALE)?;
        if !control.actions.contains(&action.as_str()) {
            return Err(STALE.into());
        }
        safe(element, target)?;
        // Recheck the lease and focus immediately before invoking UIA.
        unsafe {
            match action.as_str() {
                "invoke" => {
                    let op = element
                        .GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
                        .map_err(|_| STALE)?;
                    ensure()?;
                    op.Invoke()
                }
                "toggle" => {
                    let op = element
                        .GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
                        .map_err(|_| STALE)?;
                    ensure()?;
                    op.Toggle()
                }
                "select" => {
                    let op = element
                        .GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                            UIA_SelectionItemPatternId,
                        )
                        .map_err(|_| STALE)?;
                    ensure()?;
                    op.Select()
                }
                "setValue" => {
                    let op = element
                        .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
                        .map_err(|_| STALE)?;
                    ensure()?;
                    op.SetValue(&BSTR::from(value.as_str()))
                }
                _ => return Err(STALE.into()),
            }
            .map_err(|_| "COMPUTER_RESULT_UNKNOWN")?;
        }
        return Ok(Outcome::Applied);
    }
    let mut frame = None;
    let capture = if matches!(intent, Intent::Capture) {
        guarded(session, epoch, target, last)?;
        let pixels = capture::frame(target)?;
        let image = capture::encode(&pixels, target)?;
        if session.task.is_some() {
            frame = Some(Arc::new(pixels));
        }
        if !controls
            .iter()
            .map(|(row, _)| row)
            .eq(scan(&api, target)?.iter().map(|(row, _)| row))
        {
            return Err(STALE.into());
        }
        Some(image)
    } else {
        None
    };
    ensure()?;
    Ok(Outcome::Read(
        Observation {
            version: Uuid::new_v4().to_string(),
            frame,
            edit_focused,
            focus_id,
            controls: controls.into_iter().map(|(control, _)| control).collect(),
        },
        capture,
    ))
}
