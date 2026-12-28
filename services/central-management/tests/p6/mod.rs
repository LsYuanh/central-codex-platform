// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Never accept a user-supplied host, path, token or service identity.
use super::*;

use rusqlite::Connection;
use std::{fs, time::Instant};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

#[test]
#[ignore = "run via verify:central:p6 on a disposable profile"]
fn migration_and_sample() {
    let temp = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let base = temp.path().to_owned();
    #[cfg(target_os = "macos")]
    let base = temp.path().canonicalize().unwrap();
    let root = base.join("legacy");
    let data = base.join("business");
    let vault = base.join("snapshots");
    let (ok, network) = invoke("network", &root, json!({"mode":"direct"}));
    assert!(ok);
    // Exercise the old config store before control.sqlite exists.
    let cfg = json!({"schemaVersion":1,"revision":0,"dataDirectory":data,
 "listen":{"host":"127.0.0.1","port":45410},"clientUrl":"wss://central.example.internal:45410/ws",
 "tls":{"certificateId":"local-ca-1"},"runtimePackageId":"qualified-package",
 "limits":{"maxWorkers":8,"perUserTurns":2,"totalTurns":8},"shutdown":{"graceMs":10000,"forceMs":5000}});
    central_management::config::save(&root, "legacy".into(), 0, cfg).unwrap();
    drop(platform_security::central_secret_store::lock_runtime_root(&data).unwrap());
    let config = root.join("config/central-config.json");
    let before = fs::read(&config).unwrap();
    let auth = data.join("platform-auth.json");
    let history = data.join("gateway-state.json");
    let samples = [
        (
            &auth,
            json!({"version":1,"users":[{"id":"old-user"}],"devices":[{"id":"old-device","userId":"old-user","revoked":true}],"sessions":[]}),
        ),
        (
            &history,
            json!({"version":1,"workerLayout":"per-user/v1","users":{"old-user":{"threads":["old-thread"]}}}),
        ),
    ];
    for (path, payload) in &samples {
        fs::write(path, payload.to_string()).unwrap()
    }
    let owner = root.join("management-owner-v1");
    let path = owner.join("control.sqlite");
    assert!(!path.exists());
    let probe = |p: &str| {
        request(
            &root,
            json!({"command":"management","method":"GET","path":p}),
            true,
        )["result"]
            .clone()
    };
    // Lose the host after database creation and again during a reservation.
    let first = start(&root, &network);
    let generation = probe("/snapshot")["owner"].clone();
    assert_eq!(probe("/capabilities")["setup"]["configRevision"], 1);
    drop(first);
    {
        let db = Connection::open(&path).unwrap();
        db.execute_batch("DROP TABLE archives; DROP TABLE backup_plan;
      INSERT INTO operations VALUES('prior','local','migration-lost','opaque','backup','waiting',NULL,NULL,1,1);
      BEGIN IMMEDIATE; CREATE TABLE backup_plan(incomplete TEXT);").unwrap();
        // Disconnect before COMMIT. The previous fully committed schema survives.
    }
    let second = start(&root, &network);
    let after = probe("/snapshot");
    assert_ne!(generation, after["owner"]);
    assert_eq!(after["business"], "stopped");
    assert_eq!(probe("/operations/prior")["state"], "needs-review");
    assert_eq!(probe("/capabilities")["backups"]["configured"], false);
    assert_eq!(probe("/admin-devices"), json!([]));
    drop(second);
    let init = || {
        Command::new(EXE)
            .arg("backup-target")
            .arg(&root)
            .arg(&vault)
            .status()
            .unwrap()
            .success()
    };
    assert!(init());
    assert!(!init());
    let host = start(&root, &network);
    let cap = probe("/capabilities");
    assert_eq!(cap["backups"]["configured"], true);
    assert_eq!(cap["setup"]["configRevision"], 1);
    assert_eq!(probe("/operations/prior")["code"], "OWNER_RESTARTED");
    let id = probe("/snapshot")["owner"].clone();
    let pid = Pid::from_u32(host.0.id());
    let mut sys = System::new();
    let mut rss = 0u64;
    let mut cpu = 0f32;
    let mut requests = 0u64;
    let mut worst = 0;
    let mut missed = 0;
    let mut seq = None;
    let seconds = std::env::var("CENTRAL_P6_SECONDS").map_or(20, |s| s.parse::<u64>().unwrap());
    assert!((10..=259200).contains(&seconds));
    let size = || {
        fs::read_dir(&owner)
            .unwrap()
            .flatten()
            .map(|e| e.metadata().unwrap().len())
            .sum::<u64>()
    };
    let initial = size();
    let began = Instant::now();
    while began.elapsed().as_secs() < seconds {
        let sample = Instant::now();
        let s = probe("/snapshot");
        assert_eq!(s["business"], "stopped");
        assert_eq!(s["owner"], id);
        let n = s["monitor"]["sequence"].as_u64().unwrap();
        if let Some(prev) = seq {
            assert!(n >= prev);
            missed += n.saturating_sub(prev + 1);
        }
        seq = Some(n);
        if requests % 5 == 0 {
            std::thread::scope(|scope| {
                for route in ["/capabilities", "/audit", "/metrics/1h"] {
                    let get = &probe;
                    scope.spawn(move || assert!(!get(route).is_null()));
                }
            });
        }
        worst = worst.max(sample.elapsed().as_millis());
        sys.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            true,
            ProcessRefreshKind::nothing().with_cpu().with_memory(),
        );
        let p = sys.process(pid).unwrap();
        rss = rss.max(p.memory());
        cpu = cpu.max(p.cpu_usage());
        requests += 1;
        std::thread::sleep(Duration::from_secs(1));
    }
    assert!(seq.unwrap() > 0);
    assert_eq!(fs::read(config).unwrap(), before);
    for (path, payload) in samples {
        assert_eq!(fs::read_to_string(path).unwrap(), payload.to_string());
    }
    println!(
        "P6_SAMPLE {}",
        json!({"seconds":began.elapsed().as_secs(),"snapshots":requests,"maxBatchMs":worst,
 "hostPeakRssBytes":rss,"hostPeakCpuPercent":cpu,"managementBytesDelta":size() as i64-initial as i64,"unobservedSequences":missed,
 "migration":["legacy-config","host-interruption","uncommitted-ddl","repeat","original-data-unchanged"],"gateway":"stopped"})
    );
}
