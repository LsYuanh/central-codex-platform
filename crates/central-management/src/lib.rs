// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Headless entry to the same native modules exercised by the Tauri app.
//! Keep the existing source locations while both hosts are supported.
#[path = "../../../apps/central/src-tauri/src/config.rs"]
pub mod config;
#[path = "../../../apps/central/src-tauri/src/diagnostics.rs"]
pub mod diagnostics;
#[path = "../../../apps/central/src-tauri/src/model_accounts.rs"]
pub mod model_accounts;
#[path = "../../../apps/central/src-tauri/src/model_proxy.rs"]
pub mod model_proxy;
#[path = "../../../apps/central/src-tauri/src/people.rs"]
mod people;
#[path = "../../../apps/central/src-tauri/src/relay.rs"]
pub mod relay;
#[path = "../../../apps/central/src-tauri/src/runtime_package.rs"]
pub mod runtime_package;
#[path = "../../../apps/central/src-tauri/src/runtime_updates.rs"]
pub mod runtime_updates;
#[path = "../../../apps/central/src-tauri/src/service.rs"]
pub mod service;
#[path = "../../../apps/central/src-tauri/src/service_process.rs"]
pub mod service_process;
#[path = "../../../apps/central/src-tauri/src/tls.rs"]
pub mod tls;

mod host;
pub use host::{Host, install_network_policy, provision_network_policy};
