// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;

#[test]
fn log_is_binary_safe_paged_and_never_overwrites() {
    let root = tempfile::tempdir().unwrap();
    let log = log::Log::new().unwrap();
    let data = "远舟𠮷\n".repeat(50_000);
    for block in data.as_bytes().chunks(4093) {
        log.append(block).unwrap();
    }
    let mut bytes = Vec::new();
    while bytes.len() < data.len() {
        let page = log.read(bytes.len() as u64, usize::MAX).unwrap();
        assert!(page.len() <= log::PAGE_BYTES && !page.is_empty());
        bytes.extend(page);
    }
    assert_eq!(bytes, data.as_bytes());
    assert!(log.read(bytes.len() as u64 + 1, 16).is_err());
    let (cancel, rx) = watch::channel(false);
    let saved = log.export(root.path(), "terminal.raw", &rx).unwrap();
    assert_eq!(saved["bytes"], bytes.len());
    assert_eq!(
        log.export(root.path(), "terminal.raw", &rx).unwrap_err(),
        "TERMINAL_DESTINATION_EXISTS"
    );
    assert_eq!(
        std::fs::read(root.path().join("terminal.raw")).unwrap(),
        bytes
    );
    cancel.send(true).unwrap();
    assert_eq!(
        log.export(root.path(), "cancelled.raw", &rx).unwrap_err(),
        "TERMINAL_CANCELLED"
    );
    assert!(!root.path().join("cancelled.raw").exists());
}

async fn event(root: &Path, action: &str, params: Value) -> Result<Value> {
    let (_tx, rx) = watch::channel(false);
    call(root, "terminal-owner", action, &params, rx).await
}

async fn wait_for(root: &Path, id: &str, needle: Option<&str>) -> Value {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        let page = event(root, "read", json!({"sessionId":id})).await.unwrap();
        let bytes = STANDARD
            .decode(page["dataBase64"].as_str().unwrap())
            .unwrap();
        let text = String::from_utf8_lossy(&bytes);
        if needle.map_or(!page["running"].as_bool().unwrap(), |expected| {
            text.contains(expected)
        }) {
            return page;
        }
        assert!(
            Instant::now() < deadline && page["running"] == true,
            "Expected {needle:?}, saw {text:?}, {page}"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

#[tokio::test]
async fn real_pty_input_resize_exit_disconnect_and_owner() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let script = if cfg!(windows) {
        "Write-Host 'READY1'; $a=[Console]::ReadLine(); Write-Host 'READY2'; $b=[Console]::ReadLine(); Write-Host ('GOT-'+$a+'-'+$b); exit 7"
    } else {
        "echo READY1; IFS= read -r a; echo READY2; IFS= read -r b; echo GOT-$a-$b; exit 7"
    };
    assert_eq!(
        event(root, "open", json!({"command":script}))
            .await
            .unwrap_err(),
        "TERMINAL_CONFIRM_REQUIRED"
    );
    let opened = event(root, "open", json!({"command":script,"confirmed":true}))
        .await
        .unwrap();
    let id = opened["sessionId"].as_str().unwrap();
    assert!(busy_in(root));
    assert!(active_count() > 0);
    let (_tx, rx) = watch::channel(false);
    assert_eq!(
        call(root, "other", "attach", &json!({"sessionId":id}), rx)
            .await
            .unwrap_err(),
        "TERMINAL_SESSION_NOT_FOUND"
    );
    let resized = event(root, "resize", json!({"sessionId":id,"cols":102,"rows":35}))
        .await
        .unwrap();
    assert_eq!(resized["cols"], 102);
    assert_eq!(resized["rows"], 35);
    for (i, line) in ["甲\r", "乙\r"].into_iter().enumerate() {
        wait_for(root, id, Some(&format!("READY{}", i + 1))).await;
        let input =
            json!({"sessionId":id,"sequence":i+1,"dataBase64":STANDARD.encode(line.as_bytes())});
        let ack = event(root, "write", input.clone()).await.unwrap();
        assert_eq!(ack["lastWrittenSequence"], i + 1);
        if i == 0 {
            assert_eq!(
                event(root, "write", input).await.unwrap_err(),
                "TERMINAL_INPUT_SEQUENCE"
            );
        }
    }
    let final_page = wait_for(root, id, None).await;
    let bytes = STANDARD
        .decode(final_page["dataBase64"].as_str().unwrap())
        .unwrap();
    assert!(
        String::from_utf8_lossy(&bytes).contains("GOT-甲-乙"),
        "{:?}",
        String::from_utf8_lossy(&bytes)
    );
    assert_eq!(final_page["exitCode"], 7);
    assert_eq!(final_page["treeClosed"], true);
    assert_eq!(final_page["outputError"], false);
    assert!(!busy_in(root));
    let second = event(root, "open", json!({})).await.unwrap();
    assert!(busy_in(root));
    close_all();
    let record = event(root, "attach", json!({"sessionId":second["sessionId"]}))
        .await
        .unwrap();
    assert_eq!(record["status"], "terminated");
    assert_eq!(record["treeClosed"], true);
    assert_eq!(active_count(), 0);
    for sid in [&opened["sessionId"], &second["sessionId"]] {
        event(root, "forget", json!({"sessionId":sid,"confirmed":true}))
            .await
            .unwrap();
    }
}
