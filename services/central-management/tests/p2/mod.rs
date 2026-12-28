// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use reqwest::blocking::{Client, RequestBuilder};
use ring::{
    rand::SystemRandom,
    signature::{ECDSA_P256_SHA256_FIXED_SIGNING, EcdsaKeyPair, KeyPair},
};
use std::collections::BTreeMap;

fn settings() -> Value {
    use rcgen::{BasicConstraints, CertificateParams, IsCa, Issuer, KeyPair};
    let mut ca = CertificateParams::default();
    ca.distinguished_name
        .push(rcgen::DnType::CommonName, "P2 loopback test authority");
    ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let private = KeyPair::generate().unwrap();
    let cert = ca.self_signed(&private).unwrap().pem();
    let issuer = Issuer::new(ca, private);
    let leaf = CertificateParams::new(vec!["localhost".to_string()]).unwrap();
    let key = KeyPair::generate().unwrap();
    let addr = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap();
    json!({"listen":addr.to_string(),"origin":format!("https://localhost:{}",addr.port()),
        "allowed":["127.0.0.1/32"],"caPem":cert,"chainPem":leaf.signed_by(&key,&issuer).unwrap().pem(),
        "privateKeyPem":key.serialize_pem(),"accountId":"a".repeat(32)})
}
const PASSWORD: &str = "PRIVATE_TEST_VALUE";
#[derive(Clone)]
struct Browser {
    origin: String,
    client: Client,
    cookies: BTreeMap<String, String>,
}
impl Browser {
    fn new(s: &Value) -> Self {
        let ca = reqwest::Certificate::from_pem(s["caPem"].as_str().unwrap().as_bytes()).unwrap();
        let client = Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(12))
            .add_root_certificate(ca)
            .build()
            .unwrap();
        let mut browser = Self {
            origin: s["origin"].as_str().unwrap().into(),
            client,
            cookies: BTreeMap::new(),
        };
        browser.get("/csrf", 200);
        browser
    }
    fn req(&self, path: &str, body: Value) -> RequestBuilder {
        let url = format!("{}/management/v1{path}", self.origin);
        let req = if body.is_null() {
            self.client.get(url)
        } else {
            self.client
                .post(url)
                .header("origin", &self.origin)
                .header("x-yz-csrf", &self.cookies["__Host-yz-csrf"])
                .json(&body)
        };
        req.header(
            "cookie",
            self.cookies
                .iter()
                .map(|(k, v)| format!("{k}={v}"))
                .collect::<Vec<_>>()
                .join("; "),
        )
    }
    fn get(&mut self, path: &str, status: u16) -> Value {
        self.call(path, Value::Null, status)
    }
    fn call(&mut self, path: &str, body: Value, status: u16) -> Value {
        let response = self.req(path, body).send().unwrap();
        let actual = response.status().as_u16();
        assert_eq!(response.headers()["cache-control"], "no-store");
        assert!(
            response
                .headers()
                .get("access-control-allow-origin")
                .is_none()
        );
        for h in response.headers().get_all("set-cookie") {
            let value = h.to_str().unwrap();
            assert!(value.contains("Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age="));
            let (name, val) = value.split(';').next().unwrap().split_once('=').unwrap();
            assert!(name.starts_with("__Host-"));
            self.cookies.insert(name.into(), val.into());
        }
        let result: Value = response.json().unwrap();
        assert_eq!(actual, status, "{path} {:?}", result["code"]);
        assert!(!result.to_string().contains(PASSWORD));
        if actual < 300 {
            result["result"].clone()
        } else {
            result["code"].clone()
        }
    }
    fn proof(&mut self, device: &str, key: &EcdsaKeyPair, purpose: &str) -> Value {
        let nonce = self.call(
            "/sessions/challenge",
            json!({"purpose":purpose,"deviceId":device}),
            200,
        );
        let challenge = nonce["challenge"].as_str().unwrap();
        let signature = key
            .sign(
                &SystemRandom::new(),
                format!("yuanzhou/v1/{purpose}/{device}/{challenge}").as_bytes(),
            )
            .unwrap();
        let mut body = json!({"deviceId":device,"challenge":challenge,"signature":B64.encode(signature.as_ref())});
        if purpose == "login" {
            body["password"] = json!(PASSWORD)
        }
        body
    }
}
fn ipc(root: &Path, path: &str, body: Value, ok: bool) -> Value {
    let cmd = json!({"command":"management","method":if body.is_null(){"GET"}else{"POST"},"path":path,"body":body});
    let r = request(root, cmd, ok);
    if ok {
        r["result"].clone()
    } else {
        r["code"].clone()
    }
}
fn provision(root: &Path, s: &Value) -> (String, String) {
    let (ok, network) = invoke("network", root, json!({"mode":"direct"}));
    assert!(ok);
    let (ok, web) = invoke("web-config", root, s.clone());
    assert!(ok);
    assert!(invoke("owner-init", root, json!({"password":PASSWORD})).0);
    (network, web)
}

#[test]
#[ignore = "run via npm run verify:central:p2 with a local Chromium browser"]
fn browser_key_and_tabs() {
    let temp = tempfile::tempdir().unwrap();
    let root = &temp.path().canonicalize().unwrap().join("web");
    let s = settings();
    let (network, web) = provision(root, &s);
    if std::env::var_os("CENTRAL_P5_UI").is_some() {
        #[cfg(target_os = "macos")]
        let base = root.parent().unwrap();
        #[cfg(windows)]
        let base = temp.path();
        super::p5::fixture(root, &base.join("business"), &base.join("vault"));
    }
    let _server = launch(command(root, &network).arg(&web));
    let mut node = Command::new(std::env::var_os("CENTRAL_SERVICE_QA_NODE").unwrap())
        .arg("../../tests/smoke/central-management-auth.mjs")
        .stdin(Stdio::piped())
        .spawn()
        .unwrap();
    let params =
        json!({"origin":s["origin"],"ca":s["caPem"],"root":root,"exe":EXE,"password":PASSWORD});
    write!(node.stdin.take().unwrap(), "{params}").unwrap();
    assert!(node.wait().unwrap().success());
}

#[test]
fn https_sessions_operations_and_local_recovery() {
    let temp = tempfile::tempdir().unwrap();
    let root = &temp.path().canonicalize().unwrap().join("p2");
    let s = settings();
    for (field, value) in [
        ("listen", json!("0.0.0.0:4510")),
        ("allowed", json!(["0.0.0.0/0"])),
        (
            "origin",
            json!(
                s["origin"]
                    .as_str()
                    .unwrap()
                    .replace("localhost", "wrong.test")
            ),
        ),
        ("privateKeyPem", settings()["privateKeyPem"].clone()),
    ] {
        let mut bad = s.clone();
        bad[field] = value;
        assert!(!invoke("web-config", root, bad).0);
    }
    let (network, web) = provision(root, &s);
    assert!(!invoke("owner-init", root, json!({"password":PASSWORD})).0);
    let run = || launch(command(root, &network).arg(&web));
    let first = run();
    assert!(!invoke("owner-reset", root, json!({"password":PASSWORD})).0);
    let mut b = Browser::new(&s);
    let url = format!("{}/management/v1", b.origin);
    assert!(
        Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(format!("{url}/csrf"))
            .send()
            .is_err()
    );
    let bare = b.client.post(format!("{url}/enrollments"));
    assert_eq!(
        bare.try_clone()
            .unwrap()
            .header("origin", "https://other.invalid")
            .json(&json!({}))
            .send()
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        bare.header("origin", &b.origin)
            .json(&json!({}))
            .send()
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        b.req("/snapshot", Value::Null)
            .header("host", "other.invalid")
            .send()
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        b.req("/snapshot", Value::Null)
            .bearer_auth("business-token")
            .send()
            .unwrap()
            .status(),
        401
    );
    b.call("/service/start", json!({}), 401);
    let rng = SystemRandom::new();
    let algorithm = &ECDSA_P256_SHA256_FIXED_SIGNING;
    let key = EcdsaKeyPair::from_pkcs8(
        algorithm,
        EcdsaKeyPair::generate_pkcs8(algorithm, &rng)
            .unwrap()
            .as_ref(),
        &rng,
    )
    .unwrap();
    let app = b.call(
        "/enrollments",
        json!({"publicKey":B64.encode(key.public_key().as_ref())}),
        200,
    );
    let device = app["deviceId"].as_str().unwrap();
    let approval = format!("/enrollments/{device}/decision");
    let challenge = json!({"deviceId":device,"purpose":"login"});
    b.call("/sessions/challenge", challenge.clone(), 401);
    b.call(
        &approval,
        json!({"approve":true,"phrase":app["phrase"]}),
        401,
    );
    ipc(
        root,
        &approval,
        json!({"approve":true,"phrase":"wrong"}),
        false,
    );
    let accept = json!({"approve":true,"phrase":app["phrase"]});
    ipc(root, &approval, accept.clone(), true);
    ipc(root, &approval, accept, false);
    let mut invalid = b.proof(device, &key, "login");
    invalid["password"] = json!("not-accepted");
    b.call("/sessions/login", invalid, 401);
    let mut bad = b.proof(device, &key, "login");
    bad["signature"] = json!("wrong");
    b.call("/sessions/login", bad, 401);
    let login = b.proof(device, &key, "login");
    b.call("/sessions/login", login.clone(), 200);
    b.call("/sessions/login", login, 401);
    let snapshot = b.get("/snapshot", 200);
    assert_eq!(snapshot["business"], "stopped");
    assert!(snapshot["monitor"]["host"]["freeBytes"].is_number());
    // This fixture deliberately provisions a nonexistent model identity.
    let alerts = b.get("/alerts", 200);
    let alert = alerts
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["code"] == "MODEL_AUTH")
        .unwrap();
    let alert_id = alert["id"].as_str().unwrap();
    assert!(!alerts.to_string().contains(&"a".repeat(32)));
    let ack = format!("/alerts/{alert_id}/ack");
    b.call(&ack, json!({}), 200);
    b.call(&ack, json!({}), 200);
    assert_eq!(ipc(root, &ack, json!({}), false), "ALERT_CHANGED");
    assert_eq!(
        b.get("/capabilities", 200)["gateway"]["platformAdministration"],
        false
    );
    b.call("/checks", json!({}), 409);
    b.call("/owner-reset", json!({"password":PASSWORD}), 422);
    for path in [
        "/local/owner",
        "/local/profile",
        "/local/activate",
        "/local/platform",
        "/people/login",
        "/backups/install",
        "/backups/release",
        "/backups/undo",
        "/backups/stage",
        "/backups/schedule",
        "/desktop",
        "/initialize",
    ] {
        b.call(path, json!({"password":PASSWORD}), 422);
    }
    let caps = b.get("/capabilities", 200);
    assert!(caps.get("accountId").is_none() && caps.get("canInitializeOwner").is_none());
    assert!(!caps.to_string().contains(&"a".repeat(32)));
    let other = EcdsaKeyPair::from_pkcs8(
        algorithm,
        EcdsaKeyPair::generate_pkcs8(algorithm, &rng)
            .unwrap()
            .as_ref(),
        &rng,
    )
    .unwrap();
    let enrollment = json!({"publicKey":B64.encode(other.public_key().as_ref())});
    let pending = b.call("/enrollments", enrollment.clone(), 200);
    b.call(
        &format!(
            "/enrollments/{}/decision",
            pending["deviceId"].as_str().unwrap()
        ),
        json!({"approve":false,"phrase":pending["phrase"]}),
        200,
    );
    b.call(
        "/sessions/challenge",
        json!({"purpose":"login","deviceId":pending["deviceId"]}),
        401,
    );
    let pending = b.call("/enrollments", enrollment, 200);
    let other_id = pending["deviceId"].as_str().unwrap();
    b.call(
        &format!("/enrollments/{other_id}/decision"),
        json!({"approve":true,"phrase":pending["phrase"]}),
        200,
    );
    let mut remote = Browser::new(&s);
    let login = remote.proof(other_id, &other, "login");
    remote.call("/sessions/login", login, 200);
    // Real TLS stream, including a stale cursor. Revocation must shut the
    // stream down without waiting for a page reload or a cookie refresh.
    use std::io::{BufRead, BufReader, Read};
    let response = remote
        .req("/events", Value::Null)
        .header("last-event-id", "old.40")
        .send()
        .unwrap();
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers()["content-type"], "text/event-stream");
    let mut stream = BufReader::new(response);
    let mut frame = String::new();
    while !frame.ends_with("\n\n") {
        assert_ne!(stream.read_line(&mut frame).unwrap(), 0)
    }
    assert!(frame.contains("\"type\":\"reset\""));
    assert!(!frame.contains("accountId"));
    assert!(
        remote.get("/metrics/1h", 200)["points"]
            .as_array()
            .is_some_and(|v| !v.is_empty())
    );
    remote.get("/metrics/all", 422);
    remote.get("/alerts", 200);
    let toggle = json!({"managementGeneration":snapshot["owner"],"expectedServiceInstance":null,"expectedDue":null});
    assert_eq!(
        remote.call("/recovery/disable", toggle.clone(), 200)["enabled"],
        false
    );
    assert_eq!(
        ipc(root, "/snapshot", Value::Null, true)["monitor"]["recovery"]["enabled"],
        false
    );
    assert_eq!(b.call("/recovery/enable", toggle, 200)["enabled"], true);
    b.call(&format!("/admin-devices/{other_id}/revoke"), json!({}), 200);
    let started = std::time::Instant::now();
    stream.read_to_string(&mut String::new()).unwrap();
    assert!(started.elapsed() < std::time::Duration::from_secs(3));
    remote.get("/events", 401);
    remote.get("/snapshot", 401);
    b.call("/service/stop",json!({"requestId":"stale","expectedServiceInstance":"old","managementGeneration":snapshot["owner"]}),409);
    let start = json!({"managementGeneration":snapshot["owner"],"expectedServiceInstance":null,
        "profileId":"approved-default","requestId":"test-id","expectedRevision":1});
    let mut extra = start.clone();
    extra["path"] = json!("untrusted");
    b.call("/service/start", extra, 422);
    let mut second = b.clone();
    let op = std::thread::scope(|scope| {
        let concurrent = scope.spawn(|| second.call("/service/start", start.clone(), 202));
        let op = b.call("/service/start", start.clone(), 202);
        assert_eq!(op["operationId"], concurrent.join().unwrap()["operationId"]);
        op["operationId"].as_str().unwrap().to_string()
    });
    let mut changed = start.clone();
    changed["expectedRevision"] = json!(2);
    assert_eq!(b.call("/service/start", changed, 409), "REQUEST_CONFLICT");
    let path = format!("/operations/{op}");
    assert_eq!(ipc(root, &path, Value::Null, false), "OPERATION_UNKNOWN");
    for _ in 0..50 {
        if b.get(&path, 200)["state"] == "failed" {
            break;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    assert_eq!(
        b.get("/operations/by-request/test-id", 200)["code"],
        "CONFIG_INVALID"
    );
    let audit = b.get("/audit", 200);
    assert_eq!(
        audit
            .as_array()
            .unwrap()
            .iter()
            .filter(|r| r["action"] == "start" && r["result"] == "running")
            .count(),
        1
    );
    assert!(!audit.to_string().contains(app["phrase"].as_str().unwrap()));
    drop(first);
    // Simulate the last durable record of a host lost before it observed
    // completion. Never issue the operation again on reboot.
    {
        let db =
            rusqlite::Connection::open(root.join("management-owner-v1/control.sqlite")).unwrap();
        db.execute("INSERT INTO attempts VALUES('prior',unixepoch())", [])
            .unwrap();
        db.execute(
            "UPDATE recovery SET due=unixepoch()+2,instance='old',reason='BACKOFF'",
            [],
        )
        .unwrap();
        db.execute("INSERT INTO operations VALUES('lost','local','lost-request','opaque','start','waiting',NULL,NULL,1,1)",[]).unwrap();
    }
    let next = run();
    let restarted = ipc(root, "/snapshot", Value::Null, true);
    assert_eq!(restarted["business"], "stopped");
    assert_eq!(restarted["monitor"]["recovery"]["attempts"], 1);
    assert!(restarted["monitor"]["recovery"]["due"].is_null());
    assert!(
        restarted["monitor"]["alerts"]
            .as_array()
            .unwrap()
            .iter()
            .any(|a| a["id"] == alert_id && a["ack"] == device && a["resolved"].is_null())
    );
    let lost = ipc(root, "/operations/lost", Value::Null, true);
    assert_eq!(lost["state"], "needs-review");
    assert_eq!(lost["code"], "OWNER_RESTARTED");
    let mut old = b.clone();
    let renew = b.proof(device, &key, "renew");
    b.call("/sessions/renew", renew, 200);
    assert_ne!(
        b.cookies["__Host-yz-refresh"],
        old.cookies["__Host-yz-refresh"]
    );
    old.get("/snapshot", 401);
    assert_eq!(b.get(&path, 200)["state"], "failed");
    assert_eq!(
        b.call("/service/start", start.clone(), 202)["operationId"],
        op
    );
    let mut stale = start;
    stale["requestId"] = json!("new");
    assert_eq!(
        b.call("/service/start", stale, 409),
        "MANAGEMENT_GENERATION_CHANGED"
    );
    let replay = old.proof(device, &key, "renew");
    assert_eq!(old.call("/sessions/renew", replay, 401), "SESSION_REUSED");
    b.get("/snapshot", 401);
    let login = b.proof(device, &key, "login");
    b.call("/sessions/login", login, 200);
    let mut saved = b.clone();
    b.call("/sessions/logout", json!({}), 200);
    saved.get("/snapshot", 401);
    let renew = saved.proof(device, &key, "renew");
    saved.call("/sessions/renew", renew, 401);
    let login = b.proof(device, &key, "login");
    b.call("/sessions/login", login, 200);
    let outstanding = b.proof(device, &key, "renew");
    ipc(
        root,
        &format!("/admin-devices/{device}/revoke"),
        json!({}),
        true,
    );
    b.get("/snapshot", 401);
    b.call("/sessions/renew", outstanding, 401);
    b.call("/sessions/challenge", challenge, 401);
    drop(next);
    assert!(invoke("owner-disable", root, json!({})).0);
    let disabled = run();
    assert_eq!(
        ipc(root, "/local/owner", json!({"password":PASSWORD}), false),
        "OWNER_STATE_CONFLICT"
    );
    b.call("/enrollments", json!({}), 503);
    drop(disabled);
    assert!(invoke("owner-reset", root, json!({"password":PASSWORD})).0);
    let _last = launch(command(root, &network).arg("missing-web-profile"));
    assert_eq!(
        ipc(root, "/capabilities", Value::Null, true)["httpsListening"],
        false
    );
    assert_eq!(ipc(root, "/admin-devices", Value::Null, true), json!([]));
}

#[test]
fn desktop_owns_no_gateway_and_provisions_only_a_new_owner() {
    let temp = tempfile::tempdir().unwrap();
    let root = &temp.path().canonicalize().unwrap().join("ui");
    let (ok, network) = invoke("network", root, json!({"mode":"direct"}));
    assert!(ok);
    let _service = start(root, &network);
    let before = ipc(root, "/capabilities", Value::Null, true);
    assert_eq!(before["canInitializeOwner"], true);
    ipc(root, "/local/owner", json!({"password":"short"}), false);
    ipc(root, "/local/owner", json!({"password":PASSWORD}), true);
    assert_eq!(
        ipc(root, "/local/owner", json!({"password":PASSWORD}), false),
        "OWNER_STATE_CONFLICT"
    );
    assert_eq!(
        ipc(root, "/capabilities", Value::Null, true)["canInitializeOwner"],
        false
    );
    let desktop =
        |payload: Value, ok| request(root, json!({"command":"desktop","payload":payload}), ok);
    for action in [
        "diagnostics_read",
        "runtime_update_status",
        "service_status",
        "service_context",
        "relay_status",
        "people_status",
    ] {
        let result = desktop(json!({"action":action}), true);
        assert!(!result.to_string().contains("control.sqlite"));
    }
    desktop(json!({"action":"service_start"}), false);
    desktop(
        json!({"action":"config_save","config":{},"expectedRevision":0,"requestId":"invalid"}),
        false,
    );
    let initial = ipc(root, "/snapshot", Value::Null, true);
    ipc(
        root,
        "/local/activate",
        json!({"requestId":"bad","target":"none","managementGeneration":initial["owner"],"expectedServiceInstance":"old"}),
        false,
    );
    assert_eq!(
        ipc(root, "/snapshot", Value::Null, true)["business"],
        "stopped"
    );
}
