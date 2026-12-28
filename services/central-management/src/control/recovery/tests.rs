// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
fn db() -> Connection {
    let db = Connection::open_in_memory().unwrap();
    db.execute_batch(include_str!("../../schema.sql")).unwrap();
    prepare(&db, "initial", 7, "account").unwrap();
    completed(&db, "initial", "succeeded", Some("old")).unwrap();
    db
}
fn running(t: i64) -> Value {
    json!({"instanceId":"old","business":"running","owner":"owner","metrics":{"observedAt":t*1000,"activeTurns":0,
 "workload":{"storageHealthy":true,"deviceOperations":0,"waitingApprovals":0,"unconfirmedTurns":0},
 "operations":{"maintenance":false,"idle":true}}})
}
fn crash() -> Value {
    json!({"business":"failed","owner":"owner","failureCode":"SERVICE_PROCESS_CRASH","instanceId":"old","cleanupVerified":true,"forcedStop":false})
}
fn tick(db: &Connection, s: Value, t: i64) -> Option<(String, Value)> {
    plan(db, &s, Some("account"), true, t, 0).unwrap()
}
#[test]
fn bounded_restarts_and_manual_unlock_preserve_budget() {
    let db = db();
    let mut t = 100;
    for delay in [5, 20, 60] {
        tick(&db, running(t), t);
        tick(&db, crash(), t + 1);
        assert_eq!(status(&db, t).unwrap()["due"], t + 1 + delay);
        assert!(tick(&db, crash(), t + delay).is_none());
        t += delay + 1;
        let (op, start) = tick(&db, crash(), t).unwrap();
        assert_eq!(
            start,
            json!({"command":"start","owner":"owner","requestId":op,"expectedRevision":7,"accountId":"account"})
        );
        assert!(tick(&db, crash(), t).is_none());
        db.execute("UPDATE operations SET state='succeeded'", [])
            .unwrap();
        completed(&db, &op, "succeeded", Some("old")).unwrap();
        t += 1;
    }
    tick(&db, running(t), t);
    tick(&db, crash(), t + 1);
    assert_eq!(status(&db, t).unwrap()["locked"], true);
    assert_eq!(
        reserve(&db, "local", "manual", "fp", "start")
            .unwrap_err()
            .0,
        "RECOVERY_LOCKED"
    );
    policy(&db, "local", "unlock", &crash()).unwrap();
    assert_eq!(status(&db, t).unwrap()["attempts"], 3);
    assert!(tick(&db, crash(), t + 2).is_none());
    assert_eq!(status(&db, t + 601).unwrap()["attempts"], 0);
}
#[test]
fn unsafe_or_unknown_never_arms() {
    for (path, value) in [
        ("/metrics/activeTurns", json!(1)),
        ("/metrics/observedAt", json!(1000)),
        ("/metrics/workload/storageHealthy", json!(false)),
        ("/metrics/workload/unconfirmedTurns", json!(1)),
        ("/metrics/operations/maintenance", json!(true)),
        ("/metrics/workload/deviceOperations", json!(1)),
        ("/metrics/workload/waitingApprovals", json!(1)),
        ("/metrics/operations", Value::Null),
    ] {
        let db = db();
        let mut s = running(100);
        *s.pointer_mut(path).unwrap() = value;
        tick(&db, s, 100);
        tick(&db, crash(), 101);
        assert!(status(&db, 101).unwrap()["due"].is_null(), "{path}");
    }
    for (key, value) in [
        ("failureCode", json!("SERVICE_GATEWAY_FAILED")),
        ("cleanupVerified", json!(false)),
        ("forcedStop", json!(true)),
        ("instanceId", json!("other")),
    ] {
        let db = db();
        tick(&db, running(100), 100);
        let mut s = crash();
        s[key] = value;
        tick(&db, s, 101);
        assert!(status(&db, 101).unwrap()["due"].is_null());
    }
}
#[test]
fn cancel_stop_and_profile_change_supersede_backoff() {
    for mode in ["stop", "cancel", "profile", "disable", "storage"] {
        let db = db();
        tick(&db, running(100), 100);
        tick(&db, crash(), 101);
        match mode {
            "stop" => {
                reserve(&db, "local", "manual", "fp", "stop").unwrap();
                db.execute("UPDATE operations SET state='failed'", [])
                    .unwrap();
            }
            "cancel" | "disable" => {
                policy(&db, "local", mode, &crash()).unwrap();
            }
            _ => {
                plan(
                    &db,
                    &crash(),
                    Some(if mode == "profile" {
                        "different"
                    } else {
                        "account"
                    }),
                    mode != "storage",
                    103,
                    0,
                )
                .unwrap();
            }
        }
        assert!(tick(&db, crash(), 106).is_none());
        assert!(status(&db, 106).unwrap()["due"].is_null());
    }
}
