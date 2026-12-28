// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
#[test]
fn names_and_space_fail_closed() {
    for p in [
        "../state",
        "C:/windows",
        "/db",
        "x//y",
        "x\\y",
        "a:stream",
        ".central-service.lock",
    ] {
        assert!(check_name(p).is_err())
    }
    assert!(space(Path::new("."), u64::MAX - RESERVE).is_err());
}

#[test]
fn only_matching_devices_survive_and_no_sessions_return() {
    let keep =
        json!({"id":"same","authMode":"device-token-v1","tokenHash":"unchanged","revoked":false});
    let rotated =
        json!({"id":"changed","authMode":"device-token-v1","tokenHash":"new","revoked":false});
    let old = json!({"devices":[keep,{"id":"gone"},{"id":"changed","tokenHash":"old"}]});
    let current =
        json!({"devices":[keep,rotated,{"id":"new","revoked":false}],"sessions":[{"id":"never"}]});
    let merged = restore::reconcile(&old, current).unwrap();
    assert_eq!(merged["sessions"], json!([]));
    assert_eq!(merged["devices"].as_array().unwrap().len(), 3);
    assert_eq!(merged["devices"][0], keep);
    assert_eq!(merged["devices"][1]["revoked"], true);
    assert_eq!(merged["devices"][2]["revoked"], true);
}

#[test]
fn refuses_hardlinked_inputs_and_untrusted_channel_text() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("one");
    fs::write(&file, "fixture").unwrap();
    fs::hard_link(&file, dir.path().join("alias")).unwrap();
    assert!(source(&file).is_err());
    let client = dir.path().join("client-releases");
    fs::create_dir(&client).unwrap();
    fs::write(client.join("latest.json"), br#"{"version":"0.3.8"}"#).unwrap();
    assert_eq!(client_version(dir.path()).as_deref(), Some("0.3.8"));
    fs::write(client.join("latest.json"), br#"{"version":"private/path"}"#).unwrap();
    assert_eq!(client_version(dir.path()), None);
}
