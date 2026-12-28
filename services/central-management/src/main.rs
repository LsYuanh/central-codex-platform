// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
mod archive;
mod auth;
mod control;
mod ipc;
mod migration;
mod monitor;
#[cfg(windows)]
mod scm;
mod store;
mod web;

use central_management::{Host, model_accounts::renewal};
use std::{
    io::{self, IsTerminal, Read},
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use zeroize::Zeroizing;
type Outcome = Result<(), &'static str>;

fn main() {
    #[cfg(target_os = "macos")]
    central_management::service_process::guardian_main_if_requested();
    #[cfg(windows)]
    let result = if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("system")) {
        scm::dispatch()
    } else {
        command()
    };
    #[cfg(not(windows))]
    let result = command();
    if let Err(code) = result {
        eprintln!("{code}");
        std::process::exit(1)
    }
}

fn input(limit: usize) -> Result<Zeroizing<Vec<u8>>, &'static str> {
    let mut bytes = Zeroizing::new(Vec::new());
    io::stdin()
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "INPUT_FAILED")?;
    if bytes.is_empty() || bytes.len() > limit {
        return Err("INVALID_INPUT_SIZE");
    }
    Ok(bytes)
}

fn command() -> Outcome {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let arg = |i: usize| {
        args.get(i)
            .and_then(|v| v.to_str())
            .ok_or("INVALID_ARGUMENT")
    };
    let root = PathBuf::from(args.get(1).ok_or("ROOT_REQUIRED")?);
    if !root.is_absolute() {
        return Err("ABSOLUTE_ROOT_REQUIRED");
    }
    match (arg(0)?, args.len()) {
        (mode @ ("migration-check" | "migration-prepare" | "rescue-status"), 4 | 5)
        | (mode @ ("migration-commit" | "migration-abort" | "rescue-update"), 5 | 6) => {
            let mut host = Host::open(root.clone(), PathBuf::from(&args[2]), arg(3)?.to_owned())
                .map_err(|e| e.code)?;
            let confirmed = matches!(
                mode,
                "migration-commit" | "migration-abort" | "rescue-update"
            );
            let confirm = if confirmed { Some(arg(4)?) } else { None };
            let web = args
                .get(if confirmed { 5 } else { 4 })
                .and_then(|v| v.to_str());
            let profile = web
                .map(|id| web::settings(&root, id, &mut host).map(|w| w.account))
                .transpose()
                .map_err(|e| e.0)?
                .flatten();
            println!(
                "{}",
                migration::run(&root, host, mode, confirm, profile).map_err(|e| e.0)?
            );
            return Ok(());
        }
        ("backup-target", 3) => {
            archive::provision(&root, Path::new(arg(2)?)).map_err(|e| e.0)?;
            println!("BACKUP_TARGET_READY");
            return Ok(());
        }
        ("network", 2) => {
            let id = central_management::provision_network_policy(&root, &input(ipc::LIMIT)?)
                .map_err(|e| e.code)?;
            println!("{id}");
            return Ok(());
        }
        ("web-config", 2) => {
            let id = web::provision(&root, &input(131072)?).map_err(|e| e.0)?;
            println!("{id}");
            return Ok(());
        }
        (mode @ ("owner-init" | "owner-reset" | "owner-disable"), 2) => {
            let data = if mode == "owner-disable" {
                Zeroizing::new(vec![])
            } else {
                input(ipc::LIMIT)?
            };
            store::provision(&root, mode, &data).map_err(|e| e.0)?;
            println!("OWNER_UPDATED");
            return Ok(());
        }
        ("authorize", 3) => {
            if !io::stdout().is_terminal() {
                return Err("INTERACTIVE_CONSOLE_REQUIRED");
            }
            central_management::install_network_policy(&root, arg(2)?.into())
                .map_err(|e| e.code)?;
            return authorize(&root);
        }
        _ => (),
    }
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .map_err(|_| "RUNTIME_FAILED")?;
    let result = match (arg(0)?, args.len()) {
        ("request", 2) => {
            let response = runtime
                .block_on(ipc::request(&root, &input(ipc::LIMIT)?))
                .map_err(|_| "IPC_UNAVAILABLE_OR_RESULT_UNKNOWN")?;
            println!("{response}");
            if response["ok"] == true {
                Ok(())
            } else {
                Err("REQUEST_REJECTED")
            }
        }
        (mode @ ("serve" | "system"), 4 | 5) => runtime.block_on(serve(
            root,
            PathBuf::from(&args[2]),
            arg(3)?.to_string(),
            if args.len() == 5 { Some(arg(4)?) } else { None },
            mode == "system",
        )),
        _ => Err("INVALID_ARGUMENT"),
    };
    runtime.shutdown_timeout(Duration::from_secs(5));
    result
}

fn authorize(root: &Path) -> Outcome {
    // The interactive operator supplies the service identity's own device grant.
    // Never print the model tokens, account hint or a shared profile's path.
    let login = renewal::login_start().map_err(|e| e.code)?;
    println!("{}  {}", login.verification_url, login.user_code);
    loop {
        std::thread::sleep(Duration::from_secs(5));
        if let Some(account) = renewal::login_poll(root, &login.login_id)
            .map_err(|e| e.code)?
            .account
        {
            println!("accountId={}", account.account_id);
            return Ok(());
        }
    }
}

async fn wait_stop(system: bool) -> Outcome {
    #[cfg(windows)]
    if system {
        while !scm::stopping() {
            tokio::time::sleep(Duration::from_millis(100)).await
        }
        return Ok(());
    }
    #[cfg(unix)]
    {
        let _ = system;
        use tokio::signal::unix::{SignalKind, signal};
        let mut term = signal(SignalKind::terminate()).map_err(|_| "SIGNAL_FAILED")?;
        tokio::select! {_=term.recv()=>Ok(()),r=tokio::signal::ctrl_c()=>r.map_err(|_|"SIGNAL_FAILED")}
    }
    #[cfg(windows)]
    tokio::signal::ctrl_c().await.map_err(|_| "SIGNAL_FAILED")
}

async fn serve(
    root: PathBuf,
    resources: PathBuf,
    network_id: String,
    web_id: Option<&str>,
    system: bool,
) -> Outcome {
    if system && network_id == "mac-login" {
        return Err("MANAGEMENT_NETWORK_INVALID");
    }
    let mut host = Host::open(root.clone(), resources, network_id).map_err(|e| e.code)?;
    let web = if let Some(id) = web_id {
        match web::bind(&root, id, &mut host).await {
            Ok(pair) => Some(pair),
            Err(e) => {
                eprintln!("HTTPS_DISABLED {}", e.0);
                None
            }
        }
    } else {
        None
    };
    let profile = web.as_ref().and_then(|(_, w)| w.account.clone());
    let host =
        Arc::new(control::Control::open(host, &root, profile, web.is_some()).map_err(|e| e.0)?);
    let mut listener = ipc::Listener::bind(&root).map_err(|_| "MANAGEMENT_BIND_FAILED")?;
    let permits = Arc::new(tokio::sync::Semaphore::new(16));
    #[cfg(windows)]
    if system {
        scm::report(windows_sys::Win32::System::Services::SERVICE_RUNNING, 0)?
    }
    if !system {
        println!("MANAGEMENT_READY")
    }
    let stop = wait_stop(system);
    let sampling = host.clone().supervise(root.clone());
    let monitor = host.host.monitor();
    let https = web::run(web, host.clone());
    tokio::pin!(stop, monitor, https, sampling);
    let mut web_failed = false;
    let result = loop {
        tokio::select! {
            r=&mut stop=>break r,
            _=&mut sampling=>break Err("SAMPLING_FAILED"),
            _=&mut monitor=>break Err("MONITOR_FAILED"),
            _=&mut https,if !web_failed=>{web_failed=true;host.web_failed();eprintln!("HTTPS_DISABLED ACCEPT_FAILED");},
            next=listener.accept()=>{
                let Ok(peer)=next else {break Err("MANAGEMENT_IPC_FAILED")};
                let Ok(permit)=permits.clone().try_acquire_owned() else {continue};
                let host=host.clone();
                tokio::spawn(async move{
                    let _permit=permit;
                    let _=ipc::handle(peer,host).await;
                });
            }
        }
    };
    drop(listener);
    if !host.shutdown() {
        return Err("CLEANUP_UNVERIFIED");
    }
    result
}
