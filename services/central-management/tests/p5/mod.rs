// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;

use platform_security::central_secret_store::lock_runtime_root;
use std::fs;

pub(super) fn fixture(root: &Path, data: &Path, dest: &Path) {
    let cfg = json!({"schemaVersion":1,"revision":0,"dataDirectory":data,
 "listen":{"host":"127.0.0.1","port":45410},"clientUrl":"wss://central.example.internal:45410/ws",
 "tls":{"certificateId":"local-ca-1"},"runtimePackageId":"qualified-package",
 "limits":{"maxWorkers":8,"perUserTurns":2,"totalTurns":8},"shutdown":{"graceMs":10000,"forceMs":5000}});
    central_management::config::save(&root, "fixture".into(), 0, cfg).unwrap();
    drop(lock_runtime_root(&data).unwrap());
    let provision = |p: &Path| {
        Command::new(EXE)
            .arg("backup-target")
            .arg(&root)
            .arg(p)
            .status()
            .unwrap()
            .success()
    };
    assert!(!provision(&data.join("unsafe")));
    assert!(!data.join("unsafe").exists());
    assert!(provision(&dest));

    fs::write(
        data.join("platform-auth.json"),
        json!({"version":1,"users":[],"devices":[],"sessions":[]}).to_string(),
    )
    .unwrap();
}
fn api(root: &Path, route: &str, body: Value, ok: bool) -> Value {
    let resp = request(
        root,
        json!({"command":"management","path":route,"method":if body.is_null(){"GET"}else{"POST"},"body":body}),
        ok,
    );
    if ok {
        resp["result"].clone()
    } else {
        resp["code"].clone()
    }
}
fn job(root: &Path, action: &str, args: Value, expected: &str) {
    let route = format!("/backups/{action}");
    let op = api(root, &route, args.clone(), true);
    let replay = api(root, &route, args, true);
    assert_eq!(op["operationId"], replay["operationId"]);
    for _ in 0..40 {
        let receipt = api(
            root,
            &format!("/operations/{}", op["operationId"].as_str().unwrap()),
            Value::Null,
            true,
        );
        if receipt["state"] != "running" {
            assert_eq!(receipt["state"], expected, "{receipt}");
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("operation timeout")
}
#[test]
fn interrupted_restore_survives_owner_restart_and_rebuilds_from_preservation() {
    let tmp = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let base = tmp.path().to_path_buf();
    #[cfg(target_os = "macos")]
    let base = tmp.path().canonicalize().unwrap();
    let root = base.join("app");
    let data = base.join("data");
    let (ok, net) = invoke("network", &root, json!({"mode":"direct"}));
    assert!(ok);
    fixture(&root, &data, &base.join("vault"));
    let first = start(&root, &net);
    let make = |request: &str, archive: Value| {
        let generation = api(&root, "/snapshot", Value::Null, true)["owner"].clone();
        json!({"requestId":request,"expectedRevision":1,"expectedServiceInstance":null,
            "managementGeneration":generation,"archive":archive,"confirm":archive})
    };
    job(&root, "backup", make("snapshot", Value::Null), "succeeded");
    let status = || api(&root, "/capabilities", Value::Null, true)["backups"].clone();
    let target = status()["items"][0]["id"].clone();
    job(&root, "drill", make("drill", target.clone()), "succeeded");
    fs::write(data.join("history-new"), "most recent").unwrap();
    job(&root, "stage", make("stage", target), "succeeded");
    let review = status()["restore"]["id"].clone();
    drop(first);
    // Simulate a committed write intent and a partially moved directory.
    let db = rusqlite::Connection::open(root.join("management-owner-v1/control.sqlite")).unwrap();
    db.execute("UPDATE restore_review SET phase='writing'", [])
        .unwrap();
    drop(db);
    fs::rename(data.join("history-new"), base.join("partial")).unwrap();
    let _second = start(&root, &net);
    assert_eq!(status()["restore"]["phase"], "writing");
    assert_eq!(
        api(
            &root,
            "/backups/backup",
            make("blocked", Value::Null),
            false
        ),
        "RESTORE_BLOCKED"
    );
    job(
        &root,
        "release",
        make("too-early", review.clone()),
        "failed",
    );
    job(&root, "undo", make("recover", review), "succeeded");
    assert_eq!(
        fs::read_to_string(data.join("history-new")).unwrap(),
        "most recent"
    );
    assert!(status()["restore"].is_null());
    assert_eq!(
        api(&root, "/snapshot", Value::Null, true)["business"],
        "stopped"
    );
}
#[test]
fn private_snapshot_rehearsal_and_revocation_survive_restart() {
    let temp = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let base = temp.path().to_owned();
    #[cfg(target_os = "macos")]
    let base = temp.path().canonicalize().unwrap();
    let root = base.join("app");
    let data = base.join("data");
    let dest = base.join("vault");
    let (ok, net) = invoke("network", &root, json!({"mode":"direct"}));
    assert!(ok);
    fixture(&root, &data, &dest);
    let auth = data.join("platform-auth.json");
    let mut state = json!({"version":1,"users":[],"sessions":[{"id":"stale"}],"devices":[{"id":"test","tokenHash":"PRIVATE_TEST_VALUE","authMode":"device-token-v1","revoked":false}]});
    fs::write(&auth, state.to_string()).unwrap();
    let worker = data.join("workers/one/home");
    fs::create_dir_all(&worker).unwrap();
    fs::write(worker.join("rollout-test.jsonl"), "{\"history\":1}\n").unwrap();
    fs::write(worker.join("test.sqlite-wal"), vec![9; 600000]).unwrap();
    rusqlite::Connection::open(worker.join("state.sqlite"))
        .unwrap()
        .execute_batch("CREATE TABLE history(id); INSERT INTO history VALUES(1)")
        .unwrap();
    let host = start(&root, &net);
    let owner = api(&root, "/snapshot", Value::Null, true)["owner"].clone();
    let make = |id: &str| json!({"requestId":id,"expectedRevision":1,"expectedServiceInstance":null,"managementGeneration":owner});
    assert_eq!(
        api(
            &root,
            "/backups/schedule",
            json!({"managementGeneration":owner,"enabled":true}),
            true
        )["due"]
            .is_number(),
        true
    );
    api(
        &root,
        "/backups/schedule",
        json!({"managementGeneration":owner,"enabled":false}),
        true,
    );
    let mut injected = make("inject");
    injected["path"] = json!("forbidden");
    assert_eq!(
        api(&root, "/backups/backup", injected, false),
        "MANAGEMENT_REQUEST_INVALID"
    );
    let lease = lock_runtime_root(&data).unwrap();
    job(&root, "backup", make("busy"), "failed");
    drop(lease);
    job(&root, "backup", make("once"), "succeeded");
    let status = || api(&root, "/capabilities", Value::Null, true)["backups"].clone();
    let list = status();
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
    let id = list["items"][0]["id"].as_str().unwrap();
    let path = dest.join(format!("{id}.yzb"));
    let mut blob = fs::read(&path).unwrap();
    assert!(!String::from_utf8_lossy(&blob).contains("PRIVATE_TEST_VALUE"));
    let mut drill = make("drill");
    drill["archive"] = json!(id);
    let mut stage = make("stage");
    stage["archive"] = json!(id);
    stage["confirm"] = json!(id);
    assert_eq!(
        api(&root, "/backups/stage", stage.clone(), false),
        "BACKUP_REVIEW_REQUIRED"
    );
    job(&root, "drill", drill.clone(), "succeeded");
    state["devices"][0]["revoked"] = json!(true);
    fs::write(&auth, state.to_string()).unwrap();
    fs::write(data.join("new.json"), "new writes").unwrap();
    job(&root, "stage", stage, "succeeded");
    let reviewed = fs::read_dir(&dest)
        .unwrap()
        .flatten()
        .find(|e| e.file_name().to_string_lossy().starts_with("review-"))
        .unwrap()
        .path();
    let merged: Value =
        serde_json::from_slice(&fs::read(reviewed.join("platform-auth.json")).unwrap()).unwrap();
    assert_eq!(merged["devices"][0]["revoked"], true);
    assert_eq!(merged["sessions"], json!([]));
    assert_eq!(
        fs::read(reviewed.join("workers/one/home/test.sqlite-wal")).unwrap(),
        vec![9; 600000]
    );
    assert_eq!(
        fs::read_to_string(data.join("new.json")).unwrap(),
        "new writes"
    );
    assert_eq!(fs::read_to_string(&auth).unwrap(), state.to_string());
    let restore = status()["restore"]["id"].clone();
    let confirmed = |request: &str| {
        let mut v = make(request);
        v["archive"] = restore.clone();
        v["confirm"] = restore.clone();
        v
    };
    fs::write(data.join("new.json"), "stale").unwrap();
    job(&root, "install", confirmed("stale"), "failed");
    fs::write(data.join("new.json"), "new writes").unwrap();
    job(&root, "install", confirmed("install"), "succeeded");
    assert_eq!(status()["restore"]["phase"], "sealed");
    assert_eq!(
        api(&root, "/backups/backup", make("blocked"), false),
        "RESTORE_BLOCKED"
    );
    assert!(!data.join("new.json").exists());
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(&auth).unwrap()).unwrap(),
        merged
    );
    job(&root, "undo", confirmed("undo"), "succeeded");
    assert_eq!(
        fs::read_to_string(data.join("new.json")).unwrap(),
        "new writes"
    );
    assert!(status()["restore"].is_null());
    let mut again = make("stage2");
    again["archive"] = json!(id);
    again["confirm"] = json!(id);
    job(&root, "stage", again, "succeeded");
    let next = status()["restore"]["id"].clone();
    let args = |req: &str| {
        let mut args = make(req);
        args["archive"] = next.clone();
        args["confirm"] = next.clone();
        args
    };
    job(&root, "install", args("switch"), "succeeded");
    job(&root, "release", args("release"), "succeeded");
    assert!(status()["restore"].is_null());
    assert!(!data.join("new.json").exists());
    blob[20] ^= 1;
    fs::write(path, blob).unwrap();
    drill["requestId"] = json!("damage");
    job(&root, "drill", drill, "failed");
    drop(host);
    let second = start(&root, &net);
    let after = status();
    assert_eq!(after["items"].as_array().unwrap().len(), 3);
    assert_eq!(after["items"][2]["invalid"], true);
    assert_eq!(
        api(&root, "/snapshot", Value::Null, true)["business"],
        "stopped"
    );
    let offline = |action: &str, confirm: Option<&str>, ok: bool| {
        let mut c = Command::new(EXE);
        c.arg(action).arg(&root).arg(&root).arg(&net);
        if let Some(id) = confirm {
            c.arg(id);
        }
        let out = c.output().unwrap();
        assert_eq!(
            out.status.success(),
            ok,
            "{action} {}",
            String::from_utf8_lossy(&out.stderr)
        );
        if ok {
            serde_json::from_slice::<Value>(&out.stdout).unwrap()
        } else {
            json!(
                String::from_utf8(out.stderr)
                    .unwrap()
                    .trim()
                    .lines()
                    .last()
                    .unwrap()
            )
        }
    };
    assert_eq!(
        offline("migration-prepare", None, false),
        "MANAGEMENT_LOCK_UNAVAILABLE"
    );
    drop(second);
    let proof = offline("migration-prepare", None, true);
    assert_eq!(proof["phase"], "prepared");
    assert_eq!(offline("migration-prepare", None, true), proof);
    let archive = proof["archive"].as_str();
    assert_eq!(
        offline("migration-commit", archive, false),
        "PROFILE_UNAVAILABLE"
    );
    fs::write(data.join("new.json"), "new changes").unwrap();
    assert_eq!(
        offline("migration-abort", archive, false),
        "MIGRATION_CHANGED"
    );
    fs::remove_file(data.join("new.json")).unwrap();
    assert_eq!(
        offline("migration-abort", archive, true)["phase"],
        "aborted"
    );
    assert_eq!(
        offline("rescue-status", None, true)["migration"]["phase"],
        "aborted"
    );
    assert_eq!(
        offline("rescue-update", Some("invalid"), false),
        "MIGRATION_BLOCKED"
    );
}
