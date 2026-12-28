// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Controller callbacks only signal shutdown. The host owns all cleanup.
use std::{
    ffi::c_void,
    ptr,
    sync::atomic::{AtomicBool, AtomicPtr, Ordering},
};
use windows_sys::Win32::System::Services::*;
static STOP: AtomicBool = AtomicBool::new(false);
static STATUS: AtomicPtr<c_void> = AtomicPtr::new(ptr::null_mut());
const NAME: *const u16 = windows_sys::core::w!("YuanZhouManagement");
pub fn stopping() -> bool {
    STOP.load(Ordering::Acquire)
}
pub fn report(state: u32, code: u32) -> Result<(), &'static str> {
    let pending = state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING;
    let value = SERVICE_STATUS {
        dwServiceType: SERVICE_WIN32_OWN_PROCESS,
        dwCurrentState: state,
        dwControlsAccepted: if state == SERVICE_RUNNING {
            SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN
        } else {
            0
        },
        dwWin32ExitCode: code,
        dwServiceSpecificExitCode: 0,
        dwCheckPoint: u32::from(pending),
        dwWaitHint: if pending { 90000 } else { 0 },
    };
    if unsafe { SetServiceStatus(STATUS.load(Ordering::Acquire), &value) } == 0 {
        return Err("SCM_REPORT_FAILED");
    }
    Ok(())
}
unsafe extern "system" fn control(cmd: u32, _: u32, _: *mut c_void, _: *mut c_void) -> u32 {
    match cmd {
        SERVICE_CONTROL_STOP | SERVICE_CONTROL_SHUTDOWN => {
            let _ = report(SERVICE_STOP_PENDING, 0);
            STOP.store(true, Ordering::Release);
            0
        }
        SERVICE_CONTROL_INTERROGATE => 0,
        _ => 120,
    }
}
unsafe extern "system" fn run(_: u32, _: *mut *mut u16) {
    let handle = unsafe { RegisterServiceCtrlHandlerExW(NAME, Some(control), ptr::null()) };
    if handle.is_null() {
        return;
    }
    STATUS.store(handle, Ordering::Release);
    let outcome = std::panic::catch_unwind(|| {
        report(SERVICE_START_PENDING, 0)?;
        super::command()
    });
    let _ = report(
        SERVICE_STOPPED,
        if matches!(outcome, Ok(Ok(()))) {
            0
        } else {
            1064
        },
    );
}
pub fn dispatch() -> Result<(), &'static str> {
    let entries = [
        SERVICE_TABLE_ENTRYW {
            lpServiceName: NAME.cast_mut(),
            lpServiceProc: Some(run),
        },
        SERVICE_TABLE_ENTRYW {
            lpServiceName: ptr::null_mut(),
            lpServiceProc: None,
        },
    ];
    // The dispatcher blocks until the service main function returns.
    if unsafe { StartServiceCtrlDispatcherW(entries.as_ptr()) } == 0 {
        return Err("SCM_DISPATCH_FAILED");
    }
    Ok(())
}
