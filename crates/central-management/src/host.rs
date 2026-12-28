// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! One headless owner per private configuration. No GUI context or ambient login.
use crate::{
    config::{self, Result, failure},
    model_accounts,
    model_proxy::{self, ModelProxy},
    relay,
    service::{Service, StartRequest},
    service_process::{self, State},
};
use platform_security::central_secret_store as store;
mod desktop;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    fs::File,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::Duration,
};

const NETWORK: &str = "management-network-v1";
static POLICY: OnceLock<(PathBuf, String)> = OnceLock::new();

#[derive(Deserialize)]
#[serde(tag = "mode", rename_all = "lowercase", deny_unknown_fields)]
enum Network {
    Direct {},
    Proxy { url: String },
}
fn parse_network(input: &[u8]) -> Result<ModelProxy> {
    match serde_json::from_slice(input).map_err(|_| failure("MANAGEMENT_NETWORK_INVALID"))? {
        Network::Direct {} => Ok(ModelProxy::default()),
        Network::Proxy { url } => {
            let parsed =
                url::Url::parse(&url).map_err(|_| failure("MANAGEMENT_NETWORK_INVALID"))?;
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err(failure("MANAGEMENT_NETWORK_INVALID"));
            }
            ModelProxy {
                http_proxy: Some(url.clone()),
                https_proxy: Some(url),
                no_proxy: None,
            }
            .validate()
        }
    }
}
/// Provisioning is local only. The service manager sees the opaque record ID.
pub fn provision_network_policy(root: &Path, input: &[u8]) -> Result<String> {
    parse_network(input)?;
    let root = config::resource_root(root, true)?;
    store::create(&root, NETWORK, input).map_err(|_| failure("MANAGEMENT_NETWORK_STORAGE"))
}
fn load_network() -> Result<ModelProxy> {
    let (root, id) = POLICY
        .get()
        .ok_or_else(|| failure("MANAGEMENT_NETWORK_REQUIRED"))?;
    let data =
        store::load(root, NETWORK, id).map_err(|_| failure("MANAGEMENT_NETWORK_UNAVAILABLE"))?;
    parse_network(&data)
}
pub fn install_network_policy(root: &Path, id: String) -> Result<()> {
    POLICY
        .set((config::resource_root(root, true)?, id))
        .map_err(|_| failure("MANAGEMENT_POLICY_CONFLICT"))?;
    model_proxy::SERVICE_POLICY
        .set(load_network)
        .map_err(|_| failure("MANAGEMENT_POLICY_CONFLICT"))
}

#[derive(Deserialize)]
#[serde(
    tag = "command",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Status {},
    Check {
        account_id: String,
    },
    Start {
        owner: String,
        request_id: String,
        expected_revision: u64,
        account_id: String,
    },
    Stop {
        owner: String,
        instance_id: String,
    },
}

fn approved_source(mac_login: bool, source: &str) -> bool {
    source == "dedicated" || (mac_login && source == "codex-shared")
}
#[test]
fn only_login_agent_accepts_shared_references() {
    assert!(!approved_source(false, "codex-shared"));
    assert!(approved_source(true, "codex-shared"));
    for mode in [false, true] {
        assert!(!approved_source(mode, "snapshot"));
        assert!(approved_source(mode, "dedicated"));
    }
}

pub struct Host {
    root: PathBuf,
    resources: PathBuf,
    owner: String,
    management_origin: Option<(String, u16)>,
    service: Arc<Service>,
    relay: Arc<relay::Manager>,
    people: crate::people::People,
    update_gate: Arc<std::sync::Mutex<()>>,
    _lease: (Vec<File>, File),
}
impl Host {
    pub fn reserve_management_origin(&mut self, host: &str, port: u16) -> Result<()> {
        self.verify_management_origin(host, port)?;
        self.management_origin = Some((host.into(), port));
        Ok(())
    }
    fn verify_management_origin(&self, host: &str, port: u16) -> Result<()> {
        if let Some(config) = config::read(&self.root)?.config {
            let url = url::Url::parse(&config.client_url).map_err(|_| failure("CONFIG_INVALID"))?;
            if url
                .host_str()
                .is_some_and(|name| name.trim_end_matches('.') == host)
                || url.port_or_known_default() == Some(port)
            {
                return Err(failure("MANAGEMENT_ORIGIN_CONFLICT"));
            }
        }
        Ok(())
    }
    pub fn open(root: PathBuf, resources: PathBuf, network_id: String) -> Result<Self> {
        if !root.is_absolute() || !resources.is_absolute() {
            return Err(failure("MANAGEMENT_PATH_INVALID"));
        }
        let private = config::resource_root(&root, true)?;
        let lease = store::lock_runtime_root(&private.join("management-owner-v1"))
            .map_err(|_| failure("MANAGEMENT_LOCK_UNAVAILABLE"))?;
        #[allow(unused_mut)]
        let mut service = Service::headless();
        if network_id == "mac-login" {
            #[cfg(target_os = "macos")]
            {
                if unsafe { libc::geteuid() == 0 || libc::geteuid() != libc::getuid() }
                    || model_proxy::SERVICE_POLICY.get().is_some()
                {
                    return Err(failure("MANAGEMENT_POLICY_CONFLICT"));
                }
                service.mac_login = true;
            }
            #[cfg(not(target_os = "macos"))]
            return Err(failure("MANAGEMENT_NETWORK_INVALID"));
        } else {
            install_network_policy(&root, network_id)?;
        }
        Ok(Self {
            root,
            resources,
            owner: service_process::random_control_id().map_err(failure)?,
            management_origin: None,
            service: Arc::new(service),
            relay: Arc::new(relay::Manager::new()),
            people: crate::people::People::new(),
            update_gate: Arc::new(std::sync::Mutex::new(())),
            _lease: lease,
        })
    }
    // Background jobs belong to the host, never the lifetime of a connected UI.
    pub async fn monitor(&self) {
        let updates = async {
            loop {
                tokio::time::sleep(Duration::from_secs(3)).await;
                if self.service.updates.take_request() {
                    let service = self.service.clone();
                    let root = self.root.clone();
                    let gate = self.update_gate.clone();
                    let _ = tokio::task::spawn_blocking(move || {
                        let Ok(_guard) = gate.lock() else { return };
                        let _ = service.updates.check(&root);
                    })
                    .await;
                }
            }
        };
        tokio::pin!(updates);
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let relay = relay::monitor(
            Arc::downgrade(&self.relay),
            Arc::downgrade(&self.service),
            self.root.clone(),
        );
        tokio::pin!(relay);
        loop {
            tokio::select! {
                _ = &mut updates => return,
                _ = &mut relay => return,
                _ = interval.tick() => {},
            }
            if self.service.snapshot().state != State::Running {
                continue;
            }
            let controller = self.service.clone();
            let root = self.root.clone();
            let renew = tokio::task::spawn_blocking(move || controller.renew_account(&root));
            tokio::select! {
                _ = &mut relay => return,
                _ = renew => {},
            }
        }
    }
    fn check_owner(&self, owner: &str) -> Result<()> {
        if owner != self.owner {
            return Err(failure("MANAGEMENT_GENERATION_CHANGED"));
        }
        Ok(())
    }
    pub fn mac_login(&self) -> bool {
        self.service.mac_login
    }
    pub fn account_source(&self, account: &str) -> Result<&'static str> {
        // Never read the desktop credential file in a system service.
        if model_accounts::shared::is_link(&self.root, account)? && !self.mac_login() {
            return Err(failure("MANAGEMENT_DEDICATED_ACCOUNT_REQUIRED"));
        }
        let report = model_accounts::selected(&self.root, account)?;
        if !approved_source(self.mac_login(), report.credential_source)
            || !report.refresh_supported
            || report.renewal_state == "reauth-required"
        {
            return Err(failure("MANAGEMENT_DEDICATED_ACCOUNT_REQUIRED"));
        }
        Ok(report.credential_source)
    }
    /// Offline verification uses exactly the same identity and signed package as start.
    pub fn verify_migration(&self, account: &str) -> Result<()> {
        self.preflight(account, false)?;
        let cfg = self.backup_config()?;
        crate::tls::inspect_stored(&self.root, &cfg)?;
        crate::runtime_updates::prepare(&self.root, &self.resources, &cfg.runtime_package_id)
            .map_err(failure)?;
        Ok(())
    }
    pub fn rescue_pending(&self, confirmation: &str) -> Result<()> {
        let cfg = self.backup_config()?;
        let s = crate::runtime_updates::selection(&self.root)
            .map_err(failure)?
            .ok_or_else(|| failure("RECONCILE_REQUIRED"))?;
        if !s.pending || s.baseline_id != cfg.runtime_package_id || s.backup_id != confirmation {
            return Err(failure("RECONCILE_REQUIRED"));
        }
        crate::runtime_updates::recover(&self.root, Path::new(&cfg.data_directory)).map_err(failure)
    }
    fn preflight(&self, account: &str, initialize: bool) -> Result<u64> {
        let ctx = self.service.context(&self.root)?;
        if let Some((host, port)) = &self.management_origin {
            self.verify_management_origin(host, *port)?;
        }
        if ctx.config_revision == 0 {
            return Err(failure("CONFIG_INVALID"));
        }
        if ctx.needs_admin && !initialize {
            return Err(failure("ADMIN_AUTH_REQUIRED"));
        }
        if !ctx.needs_admin && initialize {
            return Err(failure("ADMIN_ALREADY_INITIALIZED"));
        }
        model_proxy::resolve()?;
        self.account_source(account)?;
        Ok(ctx.config_revision)
    }
    pub fn execute(&self, input: &[u8]) -> Result<Value> {
        let req: Request =
            serde_json::from_slice(input).map_err(|_| failure("MANAGEMENT_REQUEST_INVALID"))?;
        let snapshot = match req {
            Request::Status {} => self.service.snapshot(),
            Request::Check { account_id } => {
                let revision = self.preflight(&account_id, false)?;
                return Ok(
                    json!({"owner":self.owner,"configRevision":revision,"identity":self.account_source(&account_id)?,"remoteVerified":false}),
                );
            }
            Request::Start {
                owner,
                request_id,
                expected_revision,
                account_id,
            } => {
                self.check_owner(&owner)?;
                if self.preflight(&account_id, false)? != expected_revision {
                    return Err(failure("CONFIG_REVISION_CONFLICT"));
                }
                self.service.start(
                    &self.root,
                    &self.resources,
                    StartRequest {
                        request_id,
                        expected_revision,
                        account_id,
                        admin_username: None,
                        admin_password: None,
                    },
                )?
            }
            Request::Stop { owner, instance_id } => {
                self.check_owner(&owner)?;
                let state = self.service.stop_when_idle(&instance_id)?;
                self.people.clear_session();
                state
            }
        };
        // No PID, paths, account IDs, command output or credentials on this channel.
        Ok(
            json!({"owner":self.owner,"business":snapshot.state,"instanceId":snapshot.instance_id,
            "cleanupVerified":snapshot.cleanup_verified,"failureCode":snapshot.failure_code,
            "generation":snapshot.generation,"forcedStop":snapshot.forced_stop,"observedAt":snapshot.observed_at,"manualStart":true,"metrics":snapshot.metrics}),
        )
    }
    /// Local sampling only. Never include process identifiers in management JSON.
    pub fn sampling_root(&self) -> Option<(String, u32)> {
        let s = self.service.snapshot();
        if s.state != State::Running {
            return None;
        }
        Some((s.instance_id?, s.pid?))
    }
    pub fn maintenance(&self, instance: &str, paused: bool) -> Result<()> {
        self.service.maintenance(instance, paused)
    }
    // Read-only local checks. No prompt, network probe or credential leaves the host.
    pub fn dependencies(&self, account: Option<&str>) -> Value {
        let cert = config::read(&self.root)
            .and_then(|v| v.config.ok_or_else(|| failure("CONFIG_INVALID")))
            .and_then(|cfg| crate::tls::inspect_stored(&self.root, &cfg));
        let model = account.map(|id| {
            model_accounts::selected(&self.root, id)
                .map(|v| v.renewal_state)
                .unwrap_or("unavailable")
        });
        json!({"certificateExpiry":cert.as_ref().ok().map(|v|v.leaf_expires_at),
          "certificateError":cert.err().map(|e|e.code),"renewal":model})
    }
    pub fn capabilities(&self) -> Value {
        let s = self.service.snapshot();
        let live = s.state == State::Running;
        json!({"managementGeneration":self.owner,"serviceInstance":s.instance_id,
            "gateway":{"online":live,"runtimeUpdates":live && s.runtime_updates_supported,
            "connectionUpdates":live && s.connection_updates_supported,
            "accountUpdates":live && s.account_updates_supported,
            "platformAdministration":false}})
    }
    pub fn shutdown(&self) -> bool {
        self.service.shutdown()
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn service_proxy_is_explicit_and_never_uses_ambient_settings() {
        assert!(
            parse_network(br#"{"mode":"direct"}"#)
                .unwrap()
                .https_proxy
                .is_none()
        );
        let proxy = parse_network(br#"{"mode":"proxy","url":"http://127.0.0.1:10080"}"#).unwrap();
        assert_eq!(proxy.http_proxy, proxy.https_proxy);
        assert!(proxy.https_proxy.is_some());
        for bad in [
            r#"{}"#,
            r#"{"mode":"direct","url":"http://localhost"}"#,
            r#"{"mode":"proxy","url":"http://user:pw@example.invalid"}"#,
            r#"{"mode":"proxy","url":"file:///bad"}"#,
        ] {
            assert!(parse_network(bad.as_bytes()).is_err());
        }
    }
}
