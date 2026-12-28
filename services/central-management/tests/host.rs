// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
#![cfg(any(windows, target_os = "macos"))]
//! Black-box only. All commands target the test's private temporary directory.
use serde_json::{Value, json};
use std::{
    io::{BufRead, BufReader, Write},
    path::Path,
    process::{Child, Command, Stdio},
    time::Duration,
};
const EXE: &str = env!("CARGO_BIN_EXE_central-management-service");

struct Running(Child);
impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
fn invoke(mode: &str, root: &Path, request: Value) -> (bool, String) {
    let mut child = Command::new(EXE)
        .arg(mode)
        .arg(root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    write!(child.stdin.take().unwrap(), "{request}").unwrap();
    let result = child.wait_with_output().unwrap();
    (
        result.status.success(),
        String::from_utf8(result.stdout).unwrap().trim().into(),
    )
}
fn command(root: &Path, id: &str) -> Command {
    let mut cmd = Command::new(EXE);
    cmd.arg("serve")
        .arg(root)
        .arg(root)
        .arg(id)
        .stdin(Stdio::null())
        .stdout(Stdio::piped());
    cmd
}
fn start(root: &Path, id: &str) -> Running {
    launch(&mut command(root, id))
}
fn launch(cmd: &mut Command) -> Running {
    let mut child = Running(cmd.spawn().unwrap());
    let out = child.0.stdout.take().unwrap();
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut line = String::new();
        let _ = BufReader::new(out).read_line(&mut line);
        let _ = tx.send(line);
    });
    assert_eq!(
        rx.recv_timeout(Duration::from_secs(15)).unwrap().trim(),
        "MANAGEMENT_READY"
    );
    child
}
mod p2;
mod p5;
mod p6;
fn request(root: &Path, body: Value, ok: bool) -> Value {
    let (exit, line) = invoke("request", root, body);
    assert_eq!(exit, ok, "{line}");
    assert!(!line.contains("PRIVATE_TEST_VALUE"));
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(response["ok"], ok);
    response
}
#[test]
fn cold_owner_does_not_start_business_or_depend_on_the_control_client() {
    let temp = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let root = temp.path().join("management");
    #[cfg(target_os = "macos")]
    let root = temp.path().canonicalize().unwrap().join("m");
    let (ok, id) = invoke("network", &root, json!({"mode":"direct"}));
    assert!(ok);
    assert_eq!(id.len(), 32);
    let mut first = start(&root, &id);
    let before = request(&root, json!({"command":"status"}), true);
    assert_eq!(before["result"]["business"], "stopped");
    assert_eq!(before["result"]["generation"], 0);
    assert_eq!(before["result"]["cleanupVerified"], true);
    let owner = &before["result"]["owner"];
    // No command can supply a Node binary, profile path or arbitrary shell.
    assert_eq!(
        request(
            &root,
            json!({"command":"status","path":"PRIVATE_TEST_VALUE"}),
            false
        )["code"],
        "MANAGEMENT_REQUEST_INVALID"
    );
    assert_eq!(
        request(
            &root,
            json!({"command":"start","owner":owner,"requestId":"demo-1","expectedRevision":1,"accountId":"unused"}),
            false
        )["code"],
        "CONFIG_INVALID"
    );
    assert_eq!(
        request(
            &root,
            json!({"command":"stop","owner":owner,"instanceId":"old"}),
            false
        )["code"],
        "SERVICE_INSTANCE_MISMATCH"
    );
    let mut duplicate = Running(command(&root, &id).stderr(Stdio::piped()).spawn().unwrap());
    for _ in 0..100 {
        if let Some(status) = duplicate.0.try_wait().unwrap() {
            assert!(!status.success());
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        duplicate.0.try_wait().unwrap().is_some(),
        "second owner acquired exclusive lease"
    );
    assert_eq!(request(&root, json!({"command":"status"}), true), before);
    // Parallel reconnects use independent pipe instances, never a second owner.
    std::thread::scope(|scope| {
        let readers: Vec<_> = (0..6)
            .map(|_| scope.spawn(|| request(&root, json!({"command":"status"}), true)))
            .collect();
        for reader in readers {
            assert_eq!(reader.join().unwrap(), before)
        }
    });
    assert!(first.0.try_wait().unwrap().is_none());
    drop(first);
    let _new = start(&root, "missing-policy");
    let next = request(&root, json!({"command":"status"}), true);
    assert_ne!(next["result"]["owner"], *owner);
    assert_eq!(next["result"]["business"], "stopped");
    assert_eq!(
        request(
            &root,
            json!({"command":"start","owner":owner,"requestId":"demo-2","expectedRevision":1,"accountId":"unused"}),
            false
        )["code"],
        "MANAGEMENT_GENERATION_CHANGED"
    );
}
