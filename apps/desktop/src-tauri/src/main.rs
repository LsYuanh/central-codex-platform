// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    process::ChildStdin,
    sync::atomic::{AtomicU64, Ordering},
};
use tauri::Manager;
mod language;
mod platform;
mod runtime;
mod tray;
mod updates;
#[cfg(windows)]
mod webview_runtime;
mod window_frame;
use runtime::{DesktopConfig, DesktopRuntime};
use std::{
    env,
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{Arc, Mutex},
};

struct AttachmentIpc {
    input: Mutex<ChildStdin>,
    pending: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Value>>>>,
    next_id: AtomicU64,
}

#[tauri::command]
fn reveal_main_window(app: tauri::AppHandle) {
    tray::show_main_window(&app);
}

// Local-only IPC. Credentials never pass through a gateway action or a chat turn.
#[tauri::command]
async fn workbench_local(
    state: tauri::State<'_, DesktopRuntime>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    if !matches!(
        method.as_str(),
        "connector/credential"
            | "connector/details"
            | "computer/stop"
            | "computer/stopTask"
            | "computer/activity"
            | "computer/permissions"
            | "computer/revoke"
            | "voice/status"
            | "voice/transcribe"
            | "voice/result"
            | "voice/cancel"
    ) {
        return Err("LOCAL_OPERATION_UNSUPPORTED".into());
    }
    let runtime = state.0.read().await;
    let process = runtime.process.as_ref().ok_or("AGENT_OFFLINE")?;
    process.ipc.request(&method, params).await
}

#[tauri::command]
async fn attachment_request(
    state: tauri::State<'_, DesktopRuntime>,
    method: String,
    params: Value,
) -> Result<Value, String> {
    if ![
        "file/stat",
        "file/read_image",
        "file/read_chunk",
        "file/reveal",
        "attachment/preview",
        "attachment/output_preview",
        "attachment/import_begin",
        "attachment/identity",
        "attachment/import_chunk",
        "attachment/import_commit",
        "file/close_transfer",
    ]
    .contains(&method.as_str())
    {
        return Err("不支持的本机附件操作".into());
    }
    let runtime = state.0.read().await;
    let process = runtime
        .process
        .as_ref()
        .ok_or("Local Agent 未启动，请在设置中应用配置")?;
    process.ipc.request(&method, params).await
}

impl AttachmentIpc {
    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let ipc = self;
        let id = ipc.next_id.fetch_add(1, Ordering::Relaxed);
        let line = format!("{}\n", json!({"id":id,"method":method,"params":params}));
        if line.len() > 1024 * 1024 {
            return Err("附件 IPC 帧超过 1 MiB".into());
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        ipc.pending.lock().unwrap().insert(id, tx);
        let write = ipc.input.lock().unwrap().write_all(line.as_bytes());
        if let Err(e) = write {
            ipc.pending.lock().unwrap().remove(&id);
            return Err(e.to_string());
        }
        let result = tokio::time::timeout(std::time::Duration::from_secs(20), rx).await;
        ipc.pending.lock().unwrap().remove(&id);
        let response = result
            .map_err(|_| "本机附件处理超时，可重试读取")?
            .map_err(|_| "Local Agent 已断开")?;
        if response["ok"] == true {
            Ok(response["result"].clone())
        } else {
            Err(response["error"]
                .as_str()
                .unwrap_or("附件处理失败")
                .to_owned())
        }
    }
}

#[tauri::command]
async fn desktop_config(
    state: tauri::State<'_, DesktopRuntime>,
) -> Result<runtime::ConfigView, String> {
    let mut view = state.view().await;
    if view.running {
        match attachment_request(state, "attachment/identity".into(), json!({})).await {
            Ok(identity) => {
                if let Some(root) = identity["workspaceRoot"].as_str() {
                    view.effective.workspace_root = root.into();
                }
            }
            Err(error) => {
                view.error = Some(format!("Local Agent 通道不可用：{error}；请重新应用配置"))
            }
        }
    }
    Ok(view)
}

#[tauri::command]
async fn apply_desktop_config(
    updates: tauri::State<'_, updates::UpdateState>,
    platform: tauri::State<'_, platform::PlatformState>,
    state: tauri::State<'_, DesktopRuntime>,
    config: DesktopConfig,
) -> Result<runtime::ConfigView, String> {
    // Serialize manual configuration with pairing and automatic transport handover.
    let _connection = platform.guard.lock().await;
    updates.ensure_idle()?;
    state.apply(config).await
}

#[tauri::command]
async fn select_workspace_directory(app: tauri::AppHandle) -> Option<String> {
    let language = app.state::<language::LanguageState>();
    rfd::AsyncFileDialog::new()
        .set_title(
            language
                .get()
                .choose("选择默认输出目录", "Select default output folder"),
        )
        .pick_folder()
        .await
        .map(|folder| folder.path().to_string_lossy().into_owned())
}

#[tauri::command]
async fn select_attachment_paths(app: tauri::AppHandle) -> Vec<String> {
    let language = app.state::<language::LanguageState>();
    rfd::AsyncFileDialog::new()
        .set_title(
            language
                .get()
                .choose("添加图片或文件", "Add images or files"),
        )
        .pick_files()
        .await
        .unwrap_or_default()
        .into_iter()
        .map(|file| file.path().to_string_lossy().into_owned())
        .collect()
}

#[tauri::command]
async fn attachment_device_id(state: tauri::State<'_, DesktopRuntime>) -> Result<String, String> {
    let identity = attachment_request(state, "attachment/identity".into(), json!({})).await?;
    identity["deviceId"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| "Local Agent 设备身份不可用".into())
}

fn attach_ipc(child: &mut Child) -> Option<AttachmentIpc> {
    let input = child.stdin.take()?;
    let output = child.stdout.take()?;
    let pending: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Value>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let replies = pending.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else {
                break;
            };
            if let Ok(value) = serde_json::from_str::<Value>(&line) {
                if let Some(id) = value["id"].as_u64() {
                    if let Some(tx) = replies.lock().unwrap().remove(&id) {
                        let _ = tx.send(value);
                    }
                }
            }
        }
        replies.lock().unwrap().clear();
    });
    Some(AttachmentIpc {
        input: Mutex::new(input),
        pending,
        next_id: AtomicU64::new(1),
    })
}

fn local_agent_executable() -> PathBuf {
    let executable = env::var_os("CODEXIA_LOCAL_AGENT_PATH")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            env::current_exe()
                .ok()
                .and_then(|path| path.parent().map(PathBuf::from))
                .unwrap_or_default()
                .join(if cfg!(windows) {
                    "local-agent.exe"
                } else {
                    "local-agent"
                })
        });
    executable
}

fn validate_agent_config(config: &DesktopConfig) -> Result<(), String> {
    let executable = local_agent_executable();
    if !executable.is_file() {
        return Err(format!("executable not found at {}", executable.display()));
    }

    let workspace = PathBuf::from(&config.workspace_root);
    if !workspace.is_absolute()
        || config.workspace_root.starts_with("\\\\")
        || config.workspace_root.starts_with("//")
    {
        return Err("请选择本机绝对目录，不支持网络共享路径".into());
    }
    if !workspace.is_dir() {
        return Err(format!("workspace not found at {}", workspace.display()));
    }

    runtime::normalize_gateway(&config.gateway_url, false)?;
    Ok(())
}

fn spawn_local_agent(config: &DesktopConfig) -> Result<Child, String> {
    validate_agent_config(config)?;
    let executable = local_agent_executable();
    let workspace = PathBuf::from(&config.workspace_root);
    let gateway = runtime::agent_url(config);
    let workspace_text = workspace.to_string_lossy().into_owned();
    let mut command = Command::new(executable);
    if config.gateway_url.starts_with("wss://") {
        let (namespace, directory) = platform::LAUNCH_CONTEXT.get().ok_or("平台应用标识不可用")?;
        let c = platform_security::device_token::load(directory, namespace, &config.gateway_url)?;
        if c.device_id != config.device_id || c.user.id != config.user_id {
            return Err("请先用中央配对码配对并应用设备身份".into());
        }
        command.env("YUAN_PLATFORM_NAMESPACE", &namespace);
        command.env("YUAN_PLATFORM_DATA_DIR", directory);
        let ca = platform::PlatformState::new(namespace.clone(), directory.clone())
            .ca(&config.gateway_url)?;
        command.env("YUAN_PLATFORM_CA", ca);
    }
    command
        .args([
            "--workspace-root",
            workspace_text.as_str(),
            "--gateway-url",
            gateway.as_str(),
            "--allow-insecure-lan",
            "--attachment-stdio",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    command.spawn().map_err(|error| error.to_string())
}

fn main() {
    let context = tauri::generate_context!();
    #[cfg(windows)]
    let identifier = context.config().identifier.clone();
    #[cfg(windows)]
    match webview_runtime::configure() {
        Ok(choice) => {
            webview_runtime::log(&identifier, &format!("RUNTIME {choice:?}"));
        }
        Err(error) => {
            webview_runtime::report_failure(&identifier, &error);
            std::process::exit(1);
        }
    }
    let app = tauri::Builder::default()
        // Must run before other plugins, setup, and Local Agent startup.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            tray::show_main_window(app);
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(updates::UpdateState::default())
        .setup(|app| {
            let namespace = app.config().identifier.clone();
            let directory = app.path().app_config_dir()?;
            app.manage(language::LanguageState::load(
                directory.join("desktop-language-v1.txt"),
            ));
            let _ = platform::LAUNCH_CONTEXT.set((namespace.clone(), directory.clone()));
            app.manage(platform::PlatformState::new(namespace, directory));
            tauri::async_runtime::block_on(updates::recover_attempt(app.handle()));
            let suggested_workspace = app
                .path()
                .document_dir()
                .or_else(|_| app.path().home_dir().map(|path| path.join("Documents")))?
                .join("YuanZhou Workspace");
            app.manage(DesktopRuntime::new(
                app.path().app_config_dir()?.join("desktop-runtime-v1.json"),
                suggested_workspace,
            ));
            tray::setup(app)?;
            tauri::async_runtime::spawn(platform::monitor_connection(app.handle().clone()));
            Ok(())
        })
        .on_page_load(|webview, payload| {
            if webview.label() == "main"
                && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                if let Some(state) = webview.try_state::<platform::PlatformState>() {
                    let page = state.begin_page();
                    let app = webview.app_handle().clone();
                    tauri::async_runtime::spawn(async move {
                        app.state::<platform::PlatformState>()
                            .close_before_page(page)
                            .await;
                    });
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            language::desktop_language,
            language::set_desktop_language,
            tray::set_tray_new_conversation_enabled,
            window_frame::set_window_caption_color,
            reveal_main_window,
            workbench_local,
            attachment_request,
            select_attachment_paths,
            attachment_device_id,
            desktop_config,
            apply_desktop_config,
            select_workspace_directory,
            platform::platform_account,
            platform::platform_ws_open,
            platform::platform_ws_send,
            updates::desktop_update_check,
            updates::desktop_update_download,
            updates::desktop_update_install
        ])
        .on_window_event(move |window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    // Keep the WebView, its connections, and the Local Agent alive.
                    if let Err(error) = window.hide() {
                        eprintln!("无法隐藏远舟窗口：{error}");
                    }
                }
            }
        })
        .build(context);
    #[cfg(windows)]
    let app = match app {
        Ok(app) => app,
        Err(error) => {
            webview_runtime::report_failure(&identifier, &error.to_string());
            std::process::exit(1);
        }
    };
    #[cfg(not(windows))]
    let app = app.expect("failed to build desktop Spike");
    app.run(|app, event| {
        if let tauri::RunEvent::ExitRequested {
            code: None | Some(0),
            api,
            ..
        } = &event
        {
            if app.state::<updates::UpdateState>().ensure_idle().is_err() {
                api.prevent_exit();
                tray::show_main_window(app);
            }
        }
        #[cfg(target_os = "macos")]
        if matches!(event, tauri::RunEvent::Reopen { .. }) {
            tray::show_main_window(app);
        }
        if matches!(event, tauri::RunEvent::Exit) {
            // Includes the application menu / Cmd+Q path, which does not close
            // each window first. Wait for any configuration change before cleanup.
            if let Some(state) = app.try_state::<DesktopRuntime>() {
                tauri::async_runtime::block_on(async {
                    state.0.write().await.process.take();
                });
            }
        }
    });
}
