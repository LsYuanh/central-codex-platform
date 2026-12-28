// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Same-identity IPC only. No HTTP mapping for platform credentials, local
//! configuration, device grants, or the original platform admin session.
use super::*;
use crate::{diagnostics, model_accounts::renewal, people::Mutation};
use zeroize::Zeroizing;

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Local {
    ConfigSave {
        request_id: String,
        expected_revision: u64,
        config: Value,
    },
    ServiceContext {},
    ServiceStatus {},
    DiagnosticsRead {},
    ServiceWorker {
        expected_instance_id: String,
        user_id: String,
    },
    ServiceVerify {
        expected_revision: u64,
    },
    ModelLoginStart {},
    ModelLoginPoll {
        login_id: String,
    },
    ModelLoginCancel {
        login_id: String,
    },
    RuntimeUpdateCheck {},
    RuntimeUpdateStatus {},
    RelayStatus {},
    RelaySave {
        access: Option<peer_transport::relay::Access>,
    },
    PeopleStatus {},
    PeopleLogin {
        expected_instance_id: String,
        username: String,
        password: String,
    },
    PeopleLogout {
        expected_instance_id: String,
    },
    PeopleList {
        expected_instance_id: String,
    },
    PeopleCreateUser {
        expected_instance_id: String,
        request_id: String,
        username: String,
    },
    PeopleDisableUser {
        expected_instance_id: String,
        request_id: String,
        user_id: String,
    },
    PeoplePairCode {
        expected_instance_id: String,
        request_id: String,
        user_id: String,
    },
    PeopleRevokeDevice {
        expected_instance_id: String,
        request_id: String,
        device_id: String,
    },
}
fn value(v: impl serde::Serialize) -> Result<Value> {
    serde_json::to_value(v).map_err(|_| failure("MANAGEMENT_RESPONSE_INVALID"))
}

impl Host {
    pub fn candidate(&self) -> Value {
        let updates = &self.service.updates;
        if updates.status().state != "waiting-for-idle" {
            return Value::Null;
        }
        let Ok(candidate) = updates.candidate.lock() else {
            return Value::Null;
        };
        let Some(descriptor) = candidate
            .as_ref()
            .and_then(|c| crate::runtime_updates::authenticate(c).ok())
        else {
            return Value::Null;
        };
        json!({"id":format!("{}-{}",descriptor.sequence,descriptor.archive_sha256),"rollback":descriptor.rollback_from.is_some(),"version":descriptor.version})
    }
    pub fn versions(&self) -> Value {
        let config = self.backup_config().ok();
        let Ok(selected) = crate::runtime_updates::selection(&self.root) else {
            return json!({"pending":true,"error":"RECONCILE_REQUIRED"});
        };
        let active = selected
            .as_ref()
            .filter(|s| {
                !s.pending && Some(&s.baseline_id) == config.as_ref().map(|c| &c.runtime_package_id)
            })
            .and_then(|s| crate::runtime_updates::authenticate(&s.active).ok());
        json!({"baseline":config.map(|c|c.runtime_package_id),"selected":active.as_ref().map(|a|&a.package["id"]),
            "sequence":active.map(|a|a.sequence),"appServer":self.service.updates.status().current_version,
            "pendingCheckpoint":selected.as_ref().filter(|s|s.pending).map(|s|&s.backup_id),
            "pending":selected.is_some_and(|s|s.pending)})
    }
    pub fn backup_config(&self) -> Result<crate::config::CentralConfig> {
        crate::config::read(&self.root)?
            .config
            .ok_or_else(|| failure("CONFIG_INVALID"))
    }
    pub fn stopped_guard(&self) -> Result<crate::service::Mutation<'_>> {
        let guard = self.service.mutation()?;
        let s = self.service.snapshot();
        if s.state != State::Stopped || !s.cleanup_verified || s.forced_stop {
            return Err(failure("SERVICE_CLEANUP_UNVERIFIED"));
        }
        Ok(guard)
    }
    pub fn activate(
        &self,
        instance: &str,
        target: &str,
        checkpoint: impl FnOnce(&crate::config::CentralConfig) -> Result<()>,
    ) -> Result<Value> {
        let _guard = self
            .update_gate
            .try_lock()
            .map_err(|_| failure("OPERATION_BUSY"))?;
        let before = self.service.snapshot();
        if before.instance_id.as_deref() != Some(instance) || before.state != State::Running {
            return Err(failure("SERVICE_INSTANCE_MISMATCH"));
        }
        if self.candidate()["id"] != target {
            return Err(failure("UPDATE_CANDIDATE_CHANGED"));
        }
        // The existing updater checks the signed package again and closes
        // admission only after an atomic idle check. A busy result isn't success.
        self.service
            .apply_pending_update(&self.root, &self.resources, checkpoint)?;
        if self.service.updates.status().state != "updated" {
            return Err(failure("SERVICE_UPDATE_BUSY"));
        }
        self.people.clear_session();
        self.execute(br#"{"command":"status"}"#)
    }
    pub fn dedicated(&self, account: &str) -> Result<()> {
        if model_accounts::shared::is_link(&self.root, account)?
            || model_accounts::selected(&self.root, account)?.credential_source != "dedicated"
        {
            return Err(failure("MANAGEMENT_DEDICATED_ACCOUNT_REQUIRED"));
        }
        Ok(())
    }
    // Initial platform credentials go straight to the existing gateway bootstrap.
    // They never become management credentials or journal fields.
    pub fn initialize(&self, owner: &str, request: StartRequest) -> Result<Value> {
        self.check_owner(owner)?;
        if request.admin_username.is_none()
            || request.admin_password.is_none()
            || self.preflight(&request.account_id, true)? != request.expected_revision
        {
            return Err(failure("CONFIG_REVISION_CONFLICT"));
        }
        self.service.start(&self.root, &self.resources, request)?;
        self.execute(br#"{"command":"status"}"#)
    }
    pub fn summary(&self) -> Value {
        let ctx = self.service.context(&self.root);
        let status = self.service.updates.status();
        json!({"configRevision":ctx.as_ref().ok().map(|v|v.config_revision),
            "configError":ctx.as_ref().err().map(|e|e.code),
            "needsAdmin":ctx.as_ref().ok().map(|v|v.needs_admin),
            "candidateStartAvailable":ctx.as_ref().is_ok_and(|v|v.candidate_start_available),
            "updates":status,"relay":self.relay.status().ok().map(|s|s.state)})
    }
    pub fn supports_platform(&self) -> bool {
        let s = self.service.snapshot();
        s.state == State::Running && s.authority.is_some()
    }
    pub fn mapped_people(
        &self,
        actor: &str,
        admin: &str,
        instance: &str,
        payload: Value,
    ) -> Result<Value> {
        if !matches!(
            payload["action"].as_str(),
            Some(
                "people_status"
                    | "people_list"
                    | "people_create_user"
                    | "people_disable_user"
                    | "people_pair_code"
                    | "people_revoke_device"
            )
        ) {
            return Err(failure("MANAGEMENT_REQUEST_INVALID"));
        }
        let mapped =
            crate::people::People::mapped(&self.service, &self.root, instance, actor, admin)?;
        self.desktop_as(payload, &mapped)
    }
    pub fn desktop(&self, payload: Value) -> Result<Value> {
        self.desktop_as(payload, &self.people)
    }
    fn desktop_as(&self, payload: Value, people: &crate::people::People) -> Result<Value> {
        use Local::*;
        let op =
            serde_json::from_value(payload).map_err(|_| failure("MANAGEMENT_REQUEST_INVALID"))?;
        let root = &self.root;
        let service = &self.service;
        match op {
            ConfigSave {
                request_id,
                expected_revision,
                config,
            } => value(service.save_config(root, request_id, expected_revision, config)?),
            ServiceContext {} => value(service.context(root)?),
            ServiceStatus {} => value(service.snapshot()),
            ServiceWorker {
                expected_instance_id,
                user_id,
            } => {
                // Revalidate platform admin authority and user membership on the
                // exact gateway generation. Never reuse a previous roster.
                let inventory = people.list(service, root, &expected_instance_id)?;
                if !inventory.users.iter().any(|u| u.id == user_id) {
                    return Err(failure("PEOPLE_REQUEST_INVALID"));
                }
                value(service.diagnose_worker(&expected_instance_id, &user_id)?)
            }
            ServiceVerify { expected_revision } => {
                let _guard = self
                    .update_gate
                    .try_lock()
                    .map_err(|_| failure("OPERATION_BUSY"))?;
                let _mutation = service.mutation()?;
                let cfg = config::read(root)?
                    .config
                    .ok_or_else(|| failure("CONFIG_INVALID"))?;
                if cfg.revision != expected_revision {
                    return Err(failure("CONFIG_REVISION_CONFLICT"));
                }
                if crate::runtime_updates::selection(root)
                    .map_err(failure)?
                    .is_some_and(|s| s.pending)
                {
                    return Err(failure("RECONCILE_REQUIRED"));
                }
                let _pins =
                    crate::runtime_updates::prepare(root, &self.resources, &cfg.runtime_package_id)
                        .map_err(failure)?;
                Ok(json!({"verified":true,"revision":cfg.revision}))
            }
            DiagnosticsRead {} => value(diagnostics::build_report(root, service.snapshot())),
            ModelLoginStart {} => value(renewal::login_start()?),
            ModelLoginPoll { login_id } => value(renewal::login_poll(root, &login_id)?),
            ModelLoginCancel { login_id } => value(renewal::login_cancel(&login_id)?),
            RuntimeUpdateStatus {} => value(service.updates.status()),
            RuntimeUpdateCheck {} => {
                service.updates.request_check();
                Ok(Value::Null)
            }
            RelayStatus {} => value(self.relay.status()?),
            RelaySave { access } => value(self.relay.save(service, root, access)?),
            PeopleStatus {} => value(people.status(service, root)?),
            PeopleLogin {
                expected_instance_id,
                username,
                password,
            } => value(people.login(
                service,
                root,
                &expected_instance_id,
                username,
                Zeroizing::new(password),
            )?),
            PeopleLogout {
                expected_instance_id,
            } => value(people.logout(service, root, &expected_instance_id)?),
            PeopleList {
                expected_instance_id,
            } => value(people.list(service, root, &expected_instance_id)?),
            PeopleCreateUser {
                expected_instance_id,
                request_id,
                username,
            } => value(people.mutate(
                service,
                root,
                &expected_instance_id,
                &request_id,
                Mutation::CreateUser { username },
            )?),
            PeopleDisableUser {
                expected_instance_id,
                request_id,
                user_id,
            } => value(people.mutate(
                service,
                root,
                &expected_instance_id,
                &request_id,
                Mutation::DisableUser { user_id },
            )?),
            PeopleRevokeDevice {
                expected_instance_id,
                request_id,
                device_id,
            } => value(people.mutate(
                service,
                root,
                &expected_instance_id,
                &request_id,
                Mutation::RevokeDevice { device_id },
            )?),
            PeoplePairCode {
                expected_instance_id,
                request_id,
                user_id,
            } => {
                let target = self.relay.target(root, &expected_instance_id)?;
                let mut result = people.mutate(
                    service,
                    root,
                    &expected_instance_id,
                    &request_id,
                    Mutation::PairCode { user_id },
                )?;
                if let Some(pair) = &mut result.pairing {
                    let error = || failure("OUTCOME_UNKNOWN");
                    let mut bundle = platform_security::pairing_bundle::Bundle::decode(
                        pair.connection_code.as_deref().ok_or_else(error)?,
                    )
                    .map_err(|_| error())?;
                    bundle.relay = target;
                    pair.connection_code = Some(bundle.encode().map_err(|_| error())?);
                }
                value(result)
            }
        }
    }
}
