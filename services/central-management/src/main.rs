// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
mod ipc;
#[cfg(windows)]
mod scm;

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

fn input() -> Result<Zeroizing<Vec<u8>>, &'static str> {
    let mut bytes = Zeroizing::new(Vec::new());
    io::stdin()
        .take(ipc::LIMIT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "INPUT_FAILED")?;
    if bytes.is_empty() || bytes.len() > ipc::LIMIT {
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
        ("network", 2) => {
            let id = central_management::provision_network_policy(&root, &input()?)
                .map_err(|e| e.code)?;
            println!("{id}");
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
                .block_on(ipc::request(&root, &input()?))
                .map_err(|_| "IPC_UNAVAILABLE_OR_RESULT_UNKNOWN")?;
            println!("{response}");
            if response["ok"] == true {
                Ok(())
            } else {
                Err("REQUEST_REJECTED")
            }
        }
        (mode @ ("serve" | "system"), 4) => runtime.block_on(serve(
            root,
            PathBuf::from(&args[2]),
            arg(3)?.to_string(),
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

async fn serve(root: PathBuf, resources: PathBuf, network_id: String, system: bool) -> Outcome {
    let host = Arc::new(Host::open(root.clone(), resources, network_id).map_err(|e| e.code)?);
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
    let monitor = host.monitor();
    tokio::pin!(stop, monitor);
    let result = loop {
        tokio::select! {
            r=&mut stop=>break r,
            _=&mut monitor=>break Err("MONITOR_FAILED"),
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
