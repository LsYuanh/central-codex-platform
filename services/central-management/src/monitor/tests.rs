// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
fn log() -> Monitor {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../metrics.sql")).unwrap();
    Monitor::new(Some(db))
}
fn sample(t: i64) -> Value {
    json!({"business":"running","instanceId":"one","owner":"owner","metrics":{"observedAt":t*1000,
        "operations":{"requests":20,"failures":1,"workerFault":null,"idle":true,"maintenance":false},
        "onlineDevices":2,"activeTurns":1,"workload":{"oldestWaitMs":60000,"storageHealthy":true,"unconfirmedTurns":0}}})
}
#[test]
fn missed_window_and_failed_backup_are_independent() {
    let mut m = log();
    m.collect(
        &sample(100),
        &json!({"backupOverdue":true,"backupFailed":true}),
        100,
    )
    .unwrap();
    assert_eq!(m.alerts().unwrap().as_array().unwrap().len(), 2);
    for i in [102, 104, 106] {
        m.collect(
            &sample(i),
            &json!({"backupOverdue":true,"backupFailed":false}),
            i,
        )
        .unwrap();
    }
    let list = m.alerts().unwrap();
    let active: Vec<_> = list
        .as_array()
        .unwrap()
        .iter()
        .filter(|a| a["resolved"].is_null())
        .collect();
    assert_eq!(active.len(), 1);
    assert_eq!(active[0]["code"], "BACKUP_OVERDUE");
}
#[test]
fn alerts_require_evidence_deduplicate_and_survive_ack() {
    let mut m = log();
    let mut s = sample(100);
    m.collect(&s, &Value::Null, 100).unwrap();
    assert_eq!(m.alerts().unwrap(), json!([]));
    s["metrics"]["operations"]["failures"] = json!(2);
    s["metrics"]["observedAt"] = json!(102000);
    for i in [102, 104] {
        m.collect(&s, &Value::Null, i).unwrap();
    }
    let list = m.alerts().unwrap();
    let a = &list[0];
    assert_eq!(list.as_array().unwrap().len(), 1);
    assert_eq!(a["code"], "MODEL_FAILURES");
    let id = a["id"].as_str().unwrap();
    m.acknowledge(id, "local").unwrap();
    assert!(m.acknowledge(id, "second").is_err());
    assert!(m.alerts().unwrap()[0]["resolved"].is_null());
    for i in [106, 108] {
        m.collect(&sample(i), &Value::Null, i).unwrap();
    }
    m.collect(&sample(100), &Value::Null, 112).unwrap();
    assert!(
        m.alerts()
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["code"] == "METRICS_STALE")
    );
    for i in [114, 116, 118] {
        m.collect(&sample(i), &Value::Null, i).unwrap();
    }
    assert!(
        m.alerts()
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["resolved"] == 118)
    );
    assert!(m.acknowledge(id, "local").is_err());
}

#[test]
fn live_resource_sample_does_not_export_process_identity() {
    let mut machine = Machine::new(std::env::current_dir().unwrap());
    let sample = machine.sample(Some(("test-instance".to_string(), std::process::id())));
    assert!(sample["tree"]["count"].as_u64().unwrap() > 0);
    assert!(sample["freeBytes"].is_number());
    assert!(sample["tree"]["cpu"].is_null());
    assert!(sample["tree"]["bytes"].as_u64().unwrap() > 0);
    assert!(!sample.to_string().contains("pid"));
    assert!(!sample.to_string().contains("central-management"));
}

#[test]
fn maintenance_deadline_duplicate_frames_and_certificate_escalation() {
    let mut m = log();
    let mut s = sample(500);
    s["metrics"]["operations"]["maintenance"] = json!(true);
    s["metrics"]["operations"]["idle"] = json!(false);
    let p = json!({"maintenance":200});
    m.collect(&s, &p, 500).unwrap();
    assert_eq!(m.alerts().unwrap()[0]["code"], "DRAIN_TIMEOUT");
    let healthy = sample(502);
    for t in [502, 504, 506] {
        m.collect(&healthy, &Value::Null, t).unwrap();
    }
    assert!(m.alerts().unwrap()[0]["resolved"].is_null());
    for t in [508, 510] {
        m.collect(&sample(t), &Value::Null, t).unwrap();
    }
    assert_eq!(m.alerts().unwrap()[0]["resolved"], 510);
    for (t, days, level) in [(520, 30, 1), (530, 14, 2), (540, 7, 3)] {
        m.dependencies = json!({"certificateExpiry":(t+days*86400_i64)*1000});
        m.dependency_at = t;
        m.collect(&sample(t), &Value::Null, t).unwrap();
        let a = &m.alerts().unwrap()[0];
        assert_eq!(a["severity"], level);
        assert!(a["ack"].is_null());
        m.acknowledge(a["id"].as_str().unwrap(), "owner").unwrap();
    }
}
#[test]
fn resource_pressure_retention_and_missing_metrics() {
    let mut m = log();
    m.machine = json!({"cpu":93,"memory":87});
    for i in (100..=400).step_by(2) {
        m.collect(&sample(i), &Value::Null, i).unwrap();
    }
    assert_eq!(m.alerts().unwrap()[0]["code"], "CPU_HIGH");
    m.collect(&sample(400), &Value::Null, 420).unwrap();
    let data = m.history("1h", 420).unwrap();
    assert!(data["points"].as_array().unwrap().last().unwrap()["tasks"].is_null());
    m.collect(&sample(100000), &Value::Null, 100000).unwrap();
    assert_eq!(
        m.db.as_ref()
            .unwrap()
            .query_row("SELECT count(*) FROM history WHERE step=5", [], |r| r
                .get::<_, u32>(0))
            .unwrap(),
        1
    );
    assert!(
        !m.history("7d", 100000).unwrap()["points"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(m.history("unbounded", 420).is_err());
    m.machine = json!({"freeBytes":1});
    assert!(m.collect(&sample(421), &Value::Null, 421).is_err());
}
#[test]
fn cursor_replays_or_requires_reset() {
    let mut m = log();
    for i in 1..=70 {
        m.publish(&sample(i), &Value::Null, i)
    }
    for cursor in ["old.70", "owner.1", "owner.150", "invalid"] {
        assert_eq!(m.event(cursor).unwrap()["type"], "reset");
    }
    assert_eq!(m.event("owner.65").unwrap()["sequence"], 66);
    assert!(m.event("owner.70").is_none());
    let mut replacement = sample(72);
    replacement["instanceId"] = json!("two");
    m.publish(&replacement, &Value::Null, 72);
    assert_eq!(m.event("owner.70").unwrap()["type"], "reset");
}
