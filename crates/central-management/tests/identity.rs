// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
#![cfg(any(windows, target_os = "macos"))]
//! Run in its own process because the service network policy is process-wide.
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use central_management::{Host, config, provision_network_policy};
use platform_security::central_secret_store as store;
use serde_json::{Value, json};

#[test]
fn identity_preflight_requires_private_dedicated_credentials_and_explicit_network() {
    let temp = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let dir = temp.path().to_path_buf();
    #[cfg(target_os = "macos")]
    let dir = temp.path().canonicalize().unwrap();
    let root = dir.join("profile");
    let data = dir.join("data");
    let resources = dir.join("empty-resources");
    std::fs::create_dir(&resources).unwrap();
    let policy =
        provision_network_policy(&root, br#"{"mode":"proxy","url":"http://127.0.0.1:22220"}"#)
            .unwrap();
    let store_root = config::resource_root(&root, false).unwrap();
    let host = Host::open(root.clone(), resources, policy).unwrap();
    let fixture = |value: Value| {
        store::create(
            &store_root,
            "model-accounts-v1",
            &serde_json::to_vec(&value).unwrap(),
        )
        .unwrap()
    };
    let request = |body: Value| {
        host.execute(&serde_json::to_vec(&body).unwrap())
            .map_err(|e| e.code)
    };
    let check = |id: &str| request(json!({"command":"check","accountId":id}));
    let catalog: Value = serde_json::from_str(include_str!(
        "../../../harness/central-service-catalog.json"
    ))
    .unwrap();
    let package = catalog["packages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["platform"] == config::platform())
        .unwrap();
    let configuration = json!({"schemaVersion":1,"revision":0,"dataDirectory":data,
        "listen":{"host":"127.0.0.1","port":14527},"clientUrl":"wss://central-test.invalid:14527/ws",
        "tls":{"certificateId":"synthetic"},"runtimePackageId":package["id"],
        "limits":{"maxWorkers":1,"perUserTurns":1,"totalTurns":1},"shutdown":{"graceMs":1000,"forceMs":5000}});
    config::save(&root, "synthetic".into(), 0, configuration).unwrap();
    assert_eq!(check("unset"), Err("ADMIN_AUTH_REQUIRED"));
    // Only the presence check runs. The empty package directory blocks startup
    // before any gateway could read this synthetic marker.
    std::fs::create_dir(&data).unwrap();
    std::fs::write(data.join("platform-auth.json"), b"{}").unwrap();
    let linked = fixture(
        json!({"schemaVersion":2,"source":"codex-home","accountId":"synthetic","importedAt":1}),
    );
    assert_eq!(check(&linked), Err("MANAGEMENT_DEDICATED_ACCOUNT_REQUIRED"));
    let token = format!(
        "e30.{}.synthetic",
        URL_SAFE_NO_PAD.encode(br#"{"exp":4000000000}"#)
    );
    let mut bundle =
        json!({"schemaVersion":1,"accountId":"synthetic","accessToken":token,"importedAt":1});
    assert_eq!(
        check(&fixture(bundle.clone())),
        Err("MANAGEMENT_DEDICATED_ACCOUNT_REQUIRED")
    );
    bundle["refreshToken"] = json!("fixture-only");
    let dedicated = fixture(bundle);
    let ready = check(&dedicated).unwrap();
    assert_eq!(ready["identity"], "dedicated");
    assert_eq!(ready["remoteVerified"], false);
    for secret in ["synthetic", "fixture-only", &token, &dedicated, "22220"] {
        assert!(!ready.to_string().contains(secret));
    }
    let start = |revision: u64| {
        request(
            json!({"command":"start","owner":ready["owner"],"requestId":"qa-start","expectedRevision":revision,"accountId":dedicated}),
        )
    };
    assert_eq!(start(2), Err("CONFIG_REVISION_CONFLICT"));
    assert!(start(1).is_err(), "cannot run an unverified package");
    // Losing the private policy must fail closed, even if ambient proxies exist.
    std::fs::rename(
        root.join("central-secrets/management-network-v1"),
        root.join("detached"),
    )
    .unwrap();
    assert_eq!(check(&dedicated), Err("MANAGEMENT_NETWORK_UNAVAILABLE"));
    let status = request(json!({"command":"status"})).unwrap();
    assert_eq!(status["business"], "stopped");
    assert_eq!(status["generation"], 0);
    assert!(host.shutdown());
}
