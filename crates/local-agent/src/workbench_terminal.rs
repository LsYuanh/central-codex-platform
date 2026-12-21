// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! User terminals live on this device. They are scoped to the authenticated
//! conversation owner and are never interchangeable with model exec sessions.
mod log;
mod shell;
#[cfg(test)]
mod tests;
pub(crate) mod tree;

use base64::{Engine, engine::general_purpose::STANDARD};
use portable_pty::{MasterPty, PtySize};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{oneshot, watch};

type Result<T> = std::result::Result<T, String>;
const INPUT_BYTES: usize = 64 * 1024;

#[derive(Default)]
struct Registry {
    epoch: u64,
    sessions: HashMap<String, Arc<Session>>,
}
static REGISTRY: LazyLock<Mutex<Registry>> = LazyLock::new(|| Mutex::new(Registry::default()));

struct Session {
    id: String,
    owner: String,
    cwd: PathBuf,
    shell: &'static str,
    command: bool,
    pid: u32,
    started: u64,
    stop: AtomicBool,
    log: log::Log,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    state: Mutex<State>,
}

struct Input {
    data: Vec<u8>,
    sequence: u64,
    reply: oneshot::Sender<Result<()>>,
}

#[derive(Default)]
struct State {
    input: Option<mpsc::SyncSender<Input>>,
    accepted: u64,
    written: u64,
    input_failed: bool,
    output_failed: bool,
    size: PtySize,
    exit_code: Option<u32>,
    signal: Option<String>,
    tree_closed: bool,
    ended: Option<u64>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

impl Session {
    fn running(&self) -> bool {
        self.state.lock().unwrap().ended.is_none()
    }

    fn snapshot(&self) -> Value {
        let state = self.state.lock().unwrap();
        let stopping = self.stop.load(Ordering::Acquire);
        let status = if state.ended.is_none() {
            if stopping { "terminating" } else { "running" }
        } else if !state.tree_closed || (state.exit_code.is_none() && state.signal.is_none()) {
            "unknown"
        } else if stopping {
            "terminated"
        } else {
            "exited"
        };
        json!({
            "sessionId":self.id, "shell":self.shell, "source":"client",
            "kind":if self.command { "command" } else { "shell" },
            "cwd":crate::outputs::display_path(&self.cwd), "processId":self.pid,
            "cols":state.size.cols, "rows":state.size.rows,
            "status":status, "running":state.ended.is_none(),
            "startedAt":self.started, "endedAt":state.ended,
            "exitCode":state.exit_code, "signal":state.signal,
            "treeClosed":state.tree_closed, "logRef":self.id, "totalBytes":self.log.len(),
            "inputError":state.input_failed, "outputError":state.output_failed,
            "lastAcceptedSequence":state.accepted, "lastWrittenSequence":state.written,
            "maxInputBytes":INPUT_BYTES, "maxReadBytes":log::PAGE_BYTES,
        })
    }

    fn submit(&self, data: Vec<u8>, sequence: u64) -> Result<oneshot::Receiver<Result<()>>> {
        let mut state = self.state.lock().unwrap();
        if self.stop.load(Ordering::Acquire) || state.ended.is_some() {
            return Err("TERMINAL_ENDED".into());
        }
        if sequence == 0 || sequence != state.accepted.saturating_add(1) || sequence == u64::MAX {
            return Err("TERMINAL_INPUT_SEQUENCE".into());
        }
        if state.accepted != state.written || state.input_failed {
            return Err("TERMINAL_INPUT_UNCONFIRMED".into());
        }
        let (reply, result) = oneshot::channel();
        state
            .input
            .as_ref()
            .ok_or("TERMINAL_ENDED")?
            .try_send(Input {
                data,
                sequence,
                reply,
            })
            .map_err(|_| "TERMINAL_INPUT_CLOSED")?;
        // Reserve once, even if the reply is lost. A later attach reconciles
        // accepted versus actually written without replaying keystrokes.
        state.accepted = sequence;
        Ok(result)
    }

    fn read_output(&self, mut reader: Box<dyn Read + Send>) {
        let mut buffer = [0; 16 * 1024];
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => return,
                Ok(count) if self.log.append(&buffer[..count]).is_ok() => continue,
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                #[cfg(unix)]
                Err(e) if e.raw_os_error() == Some(libc::EIO) => return,
                #[cfg(windows)]
                Err(e) if e.kind() == std::io::ErrorKind::BrokenPipe => return,
                _ => {
                    self.state.lock().unwrap().output_failed = true;
                    self.stop.store(true, Ordering::Release);
                    return;
                }
            }
        }
    }

    fn write_input(&self, mut writer: Box<dyn Write + Send>, rx: mpsc::Receiver<Input>) {
        for input in rx {
            let written = !self.stop.load(Ordering::Acquire)
                && writer
                    .write_all(&input.data)
                    .and_then(|_| writer.flush())
                    .is_ok();
            let mut state = self.state.lock().unwrap();
            if !written {
                state.input_failed = true;
                let _ = input.reply.send(Err("TERMINAL_INPUT_UNCONFIRMED".into()));
                return;
            }
            state.written = input.sequence;
            let _ = input.reply.send(Ok(()));
        }
    }
}

pub fn active_count() -> usize {
    REGISTRY
        .lock()
        .unwrap()
        .sessions
        .values()
        .filter(|s| s.running())
        .count()
}

pub fn busy_in(path: &Path) -> bool {
    let path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    REGISTRY
        .lock()
        .unwrap()
        .sessions
        .values()
        .any(|s| s.cwd.starts_with(&path) && s.running())
}

pub fn close_all() {
    // A lost Agent transport ends the live process, never silently holds it
    // for a different login. Read-only history survives in this Agent only.
    let sessions = {
        let mut registry = REGISTRY.lock().unwrap();
        registry.epoch = registry.epoch.wrapping_add(1);
        registry
            .sessions
            .values()
            .filter(|s| s.running())
            .cloned()
            .collect::<Vec<_>>()
    };
    for session in &sessions {
        session.stop.store(true, Ordering::Release);
    }
    let deadline = Instant::now() + Duration::from_secs(4);
    while sessions.iter().any(|s| s.running()) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
}

fn dimensions(params: &Value, initial: bool) -> Result<PtySize> {
    let dimension = |key: &str, fallback: u16| -> Result<u16> {
        if initial && params.get(key).is_none() {
            return Ok(fallback);
        }
        params[key]
            .as_u64()
            .filter(|n| (1..=i16::MAX as u64).contains(n))
            .map(|n| n as u16)
            .ok_or_else(|| "TERMINAL_INVALID_SIZE".into())
    };
    Ok(PtySize {
        cols: dimension("cols", 100)?,
        rows: dimension("rows", 30)?,
        ..Default::default()
    })
}

struct Launch {
    owner: String,
    cwd: PathBuf,
    profile: &'static str,
    script: Option<String>,
    size: PtySize,
    epoch: u64,
}

// portable-pty creates Windows pseudo consoles with INHERIT_CURSOR. The
// initial DSR must be answered locally even when no UI has attached yet.
// Consume exactly this one request before recording output. Never inspect
// or answer later queries originating in a program running in the PTY.
#[cfg(windows)]
fn bootstrap_cursor(
    mut reader: Box<dyn Read + Send>,
    writer: &mut dyn Write,
) -> Result<Box<dyn Read + Send>> {
    let (tx, rx) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("terminal-cursor".into())
        .spawn(move || {
            let mut prefix = [0; 4];
            if reader.read_exact(&mut prefix).is_ok() {
                let _ = tx.send((prefix, reader));
            }
        })
        .map_err(|_| "TERMINAL_CURSOR_FAILED")?;
    let (prefix, reader) = rx
        .recv_timeout(Duration::from_secs(5))
        .map_err(|_| "TERMINAL_CURSOR_FAILED")?;
    if &prefix == b"\x1b[6n" {
        writer
            .write_all(b"\x1b[1;1R")
            .and_then(|_| writer.flush())
            .map_err(|_| "TERMINAL_CURSOR_FAILED")?;
        Ok(reader)
    } else {
        Ok(Box::new(std::io::Cursor::new(prefix).chain(reader)))
    }
}

impl Launch {
    fn parse(root: &Path, owner: &str, params: &Value) -> Result<Self> {
        let epoch = REGISTRY.lock().unwrap().epoch;
        let cwd = crate::workspace::resolve(root, params["cwd"].as_str().unwrap_or("."))?;
        if !cwd.is_dir() {
            return Err("TERMINAL_INVALID_DIRECTORY".into());
        }
        let profile = shell::profile(params["shell"].as_str().unwrap_or("default"))?;
        let script = match params.get("command") {
            None => None,
            Some(Value::String(s)) if !s.trim().is_empty() && !s.contains('\0') => {
                if params["confirmed"] != true {
                    return Err("TERMINAL_CONFIRM_REQUIRED".into());
                }
                Some(s.clone())
            }
            _ => return Err("TERMINAL_INVALID_COMMAND".into()),
        };
        Ok(Self {
            owner: owner.to_owned(),
            cwd,
            profile,
            script,
            size: dimensions(params, true)?,
            epoch,
        })
    }

    fn spawn(self, cancel: &watch::Receiver<bool>) -> Result<Value> {
        let log = log::Log::new()?;
        let pair = portable_pty::native_pty_system()
            .openpty(self.size)
            .map_err(|_| "TERMINAL_PTY_UNAVAILABLE")?;
        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|_| "TERMINAL_OUTPUT_CLOSED")?;
        let mut writer = pair
            .master
            .take_writer()
            .map_err(|_| "TERMINAL_INPUT_CLOSED")?;
        let command = shell::build(&self.cwd, self.profile, self.script.as_deref());
        if *cancel.borrow() || self.epoch != REGISTRY.lock().unwrap().epoch {
            return Err("TERMINAL_CANCELLED".into());
        }
        let mut child = pair
            .slave
            .spawn_command(command)
            .map_err(|_| "TERMINAL_SHELL_UNAVAILABLE")?;
        drop(pair.slave);
        let tree = match tree::Tree::bind(&*child) {
            Ok(tree) => tree,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        let mut process = Process {
            child,
            tree,
            reaped: false,
        };
        #[cfg(windows)]
        let reader = bootstrap_cursor(reader, &mut *writer)?;
        let (tx, rx) = mpsc::sync_channel(1);
        let session = Arc::new(Session {
            id: uuid::Uuid::new_v4().to_string(),
            owner: self.owner,
            cwd: self.cwd,
            shell: self.profile,
            command: self.script.is_some(),
            pid: process.child.process_id().unwrap_or(0),
            started: now(),
            stop: AtomicBool::new(false),
            log,
            master: Mutex::new(Some(pair.master)),
            state: Mutex::new(State {
                input: Some(tx),
                size: self.size,
                ..Default::default()
            }),
        });
        let output = session.clone();
        let drain = thread::Builder::new()
            .name("terminal-output".into())
            .spawn(move || output.read_output(reader))
            .map_err(|_| "TERMINAL_OUTPUT_CLOSED")?;
        {
            let mut registry = REGISTRY.lock().unwrap();
            if *cancel.borrow() || self.epoch != registry.epoch {
                drop(registry);
                drop(process);
                session.master.lock().unwrap().take();
                return Err("TERMINAL_CANCELLED".into());
            }
            registry
                .sessions
                .insert(session.id.clone(), session.clone());
        }
        let input = session.clone();
        let monitor = session.clone();
        let result = thread::Builder::new()
            .name("terminal-monitor".into())
            .spawn(move || {
                let write = thread::Builder::new()
                    .name("terminal-input".into())
                    .spawn(move || {
                        if input.command && !input.stop.load(Ordering::Acquire) {
                            // Release the launch barrier only after tree binding.
                            if writer
                                .write_all(b"\r")
                                .and_then(|_| writer.flush())
                                .is_err()
                            {
                                input.state.lock().unwrap().input_failed = true;
                                input.stop.store(true, Ordering::Release);
                                return;
                            }
                        }
                        input.write_input(writer, rx);
                    });
                if write.is_err() {
                    monitor.state.lock().unwrap().input_failed = true;
                    monitor.stop.store(true, Ordering::Release);
                }
                process.monitor(&monitor, drain);
            });
        if result.is_err() {
            REGISTRY.lock().unwrap().sessions.remove(&session.id);
            session.master.lock().unwrap().take();
            return Err("TERMINAL_MONITOR_FAILED".into());
        }
        Ok(session.snapshot())
    }
}

struct Process {
    child: Box<dyn portable_pty::Child + Send + Sync>,
    tree: tree::Tree,
    reaped: bool,
}

impl Process {
    fn poll(&mut self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
        #[cfg(windows)]
        if let Some(handle) = self.child.as_raw_handle() {
            use windows_sys::Win32::{
                Foundation::WAIT_OBJECT_0, System::Threading::WaitForSingleObject,
            };
            // Exit code 259 is also Windows STILL_ACTIVE. The process handle,
            // unlike the numeric code, authoritatively distinguishes the two.
            if unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0 {
                return self.child.wait().map(Some);
            }
        }
        self.child.try_wait()
    }

    fn monitor(&mut self, session: &Session, drain: thread::JoinHandle<()>) {
        let status = loop {
            match self.poll() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if !session.stop.load(Ordering::Acquire) => {
                    thread::sleep(Duration::from_millis(35))
                }
                _ => {
                    self.tree.terminate();
                    let _ = self.child.kill();
                    break self.child.wait().ok();
                }
            }
        };
        self.reaped = status.is_some();
        session.state.lock().unwrap().input.take();
        let tree_closed = self.tree.finish();
        // Drop the ConPTY before waiting on its read pipe. A final burst of
        // output can otherwise deadlock ClosePseudoConsole or lose tail bytes.
        session.master.lock().unwrap().take();
        let until = Instant::now() + Duration::from_secs(2);
        while !drain.is_finished() && Instant::now() < until {
            thread::sleep(Duration::from_millis(10));
        }
        let drained = drain.is_finished() && drain.join().is_ok();
        let mut state = session.state.lock().unwrap();
        state.tree_closed = tree_closed;
        state.output_failed |= !drained;
        if let Some(status) = status {
            state.signal = status.signal().map(str::to_owned);
            if state.signal.is_none() {
                state.exit_code = Some(status.exit_code());
            }
        }
        state.ended = Some(now());
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        // Covers failed reader/monitor startup and cancellation before publish.
        if !self.reaped {
            self.tree.terminate();
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

fn owned(owner: &str, params: &Value) -> Result<Arc<Session>> {
    let id = params["sessionId"]
        .as_str()
        .ok_or("TERMINAL_SESSION_REQUIRED")?;
    REGISTRY
        .lock()
        .unwrap()
        .sessions
        .get(id)
        .filter(|s| s.owner == owner)
        .cloned()
        .ok_or_else(|| "TERMINAL_SESSION_NOT_FOUND".into())
}

pub async fn call(
    root: &Path,
    owner: &str,
    action: &str,
    params: &Value,
    cancel: watch::Receiver<bool>,
) -> Result<Value> {
    if owner.trim().is_empty() {
        return Err("TERMINAL_OWNER_REQUIRED".into());
    }
    if *cancel.borrow() {
        return Err("TERMINAL_CANCELLED".into());
    }
    if action == "list" {
        let mut sessions: Vec<_> = REGISTRY
            .lock()
            .unwrap()
            .sessions
            .values()
            .filter(|s| s.owner == owner)
            .cloned()
            .collect();
        sessions.sort_by_key(|s| std::cmp::Reverse(s.started));
        return Ok(
            json!({"sessions":sessions.iter().map(|s|s.snapshot()).collect::<Vec<_>>(),
            "profiles":shell::PROFILES, "backend":if cfg!(windows) {"ConPTY"} else {"PTY"}}),
        );
    }
    if action == "open" {
        let launch = Launch::parse(root, owner, params)?;
        return tokio::task::spawn_blocking(move || launch.spawn(&cancel))
            .await
            .map_err(|_| "TERMINAL_OPEN_UNKNOWN")?;
    }
    let session = owned(owner, params)?;
    match action {
        "attach" => Ok(session.snapshot()),
        "read" => {
            let offset = params
                .get("offset")
                .map_or(Some(0), Value::as_u64)
                .ok_or("TERMINAL_INVALID_OFFSET")?;
            let limit = params
                .get("limit")
                .map_or(Some(log::PAGE_BYTES as u64), Value::as_u64)
                .filter(|n| *n > 0)
                .ok_or("TERMINAL_INVALID_LIMIT")?;
            let bytes = session
                .log
                .read(offset, limit.min(log::PAGE_BYTES as u64) as usize)?;
            let mut result = session.snapshot();
            result["dataBase64"] = json!(STANDARD.encode(&bytes));
            result["offset"] = json!(offset);
            result["nextOffset"] = json!(offset + bytes.len() as u64);
            Ok(result)
        }
        "write" | "interrupt" => {
            let sequence = params["sequence"]
                .as_u64()
                .ok_or("TERMINAL_INPUT_SEQUENCE")?;
            let data = if action == "interrupt" {
                vec![3]
            } else {
                let encoded = params["dataBase64"]
                    .as_str()
                    .filter(|s| !s.is_empty() && s.len() <= INPUT_BYTES.div_ceil(3) * 4)
                    .ok_or("TERMINAL_INVALID_INPUT")?;
                let bytes = STANDARD
                    .decode(encoded)
                    .map_err(|_| "TERMINAL_INVALID_INPUT")?;
                if bytes.len() > INPUT_BYTES {
                    return Err("TERMINAL_INVALID_INPUT".into());
                }
                bytes
            };
            let written = session.submit(data, sequence)?;
            tokio::time::timeout(Duration::from_secs(8), written)
                .await
                .map_err(|_| "TERMINAL_INPUT_UNCONFIRMED")?
                .map_err(|_| "TERMINAL_INPUT_UNCONFIRMED")??;
            Ok(session.snapshot())
        }
        "resize" => {
            let size = dimensions(params, false)?;
            tokio::task::spawn_blocking(move || {
                let master = session.master.lock().unwrap();
                master
                    .as_ref()
                    .ok_or("TERMINAL_ENDED")?
                    .resize(size)
                    .map_err(|_| "TERMINAL_RESIZE_FAILED")?;
                session.state.lock().unwrap().size = size;
                Ok(session.snapshot())
            })
            .await
            .map_err(|_| "TERMINAL_RESIZE_FAILED")?
        }
        "terminate" => {
            if session.running() {
                session.stop.store(true, Ordering::Release);
            }
            let until = Instant::now() + Duration::from_secs(6);
            while session.running() && Instant::now() < until {
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            Ok(session.snapshot())
        }
        "forget" => {
            if session.running() {
                return Err("TERMINAL_STILL_RUNNING".into());
            }
            if params["confirmed"] != true {
                return Err("TERMINAL_CONFIRM_REQUIRED".into());
            }
            REGISTRY.lock().unwrap().sessions.remove(&session.id);
            Ok(json!({"sessionId":session.id, "forgotten":true}))
        }
        "export" => {
            if params["confirmed"] != true {
                return Err("TERMINAL_CONFIRM_REQUIRED".into());
            }
            let raw = params["path"]
                .as_str()
                .ok_or("TERMINAL_INVALID_PATH")?
                .to_owned();
            let root = root.to_owned();
            tokio::task::spawn_blocking(move || session.log.export(&root, &raw, &cancel))
                .await
                .map_err(|_| "TERMINAL_LOG_EXPORT_FAILED")?
        }
        _ => Err("TERMINAL_UNKNOWN_ACTION".into()),
    }
}
