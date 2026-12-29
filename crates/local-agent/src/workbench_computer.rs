// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! The device owns foreground selection, app grants, observation versions and
//! input. Only the gateway associates a model request with an admitted turn.
use serde_json::{Value, json};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{oneshot, watch};
use uuid::Uuid;

#[cfg(windows)]
mod native;
#[cfg(windows)]
mod permissions;
#[cfg(windows)]
pub fn local(method: &str, params: &Value) -> Reply {
    if matches!(method, "computer/activity" | "computer/stopTask") {
        // Read-only status never renews a lease or consumes a model frame.
        // A stale button in a previous panel must not end the next task.
        let session = CURRENT.lock().map_err(|_| "COMPUTER_STOPPED")?.clone();
        if let Some(session) = session.filter(|s| s.task.is_some()) {
            if method == "computer/stopTask" {
                if params["sessionId"] != session.id {
                    return Err("COMPUTER_SESSION_CHANGED".into());
                }
                session.stop();
            } else {
                let view = session.status(false)?;
                return Ok(
                    json!({"phase":view["phase"],"application":view["application"],
                    "sessionId":view["sessionId"],"reason":view["reason"]}),
                );
            }
        }
        return Ok(json!({"phase":"stopped"}));
    }
    permissions::local(method, params)
}

type Reply = Result<Value, String>;
const LEASE: Duration = Duration::from_secs(8);
static CURRENT: Mutex<Option<Arc<Session>>> = Mutex::new(None);

struct Snapshot {
    version: u64,
    view: Value,
    capture: Option<Value>,
}

struct Pending {
    epoch: u64,
    operation: Uuid,
    review: bool,
    action: String,
    params: Value,
    reply: oneshot::Sender<Reply>,
}

struct Session {
    owner: String,
    id: String,
    english: bool,
    capture: bool,
    // None keeps the original manually selected, individually confirmed flow.
    task: Option<Task>,
    injected: Mutex<Option<u32>>,
    alive: AtomicBool,
    epoch: AtomicU64,
    heartbeat: Mutex<Instant>,
    snapshot: Mutex<Snapshot>,
    requests: std::sync::mpsc::SyncSender<Pending>,
}

struct Task {
    turn: String,
    app: String,
    started: Instant,
}

impl Session {
    fn valid(&self, epoch: u64) -> bool {
        self.alive.load(Ordering::SeqCst)
            && self
                .task
                .as_ref()
                .is_none_or(|task| task.started.elapsed() < Duration::from_secs(900))
            && self.epoch.load(Ordering::SeqCst) == epoch
            && self
                .heartbeat
                .lock()
                .is_ok_and(|time| time.elapsed() < LEASE)
    }

    fn current(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    fn publish(&self, epoch: u64, view: Value, capture: Option<Value>) {
        if let Ok(mut state) = self.snapshot.lock() {
            if self.current() != epoch || !self.alive.load(Ordering::SeqCst) {
                return;
            }
            *state = Snapshot {
                version: epoch,
                view,
                capture,
            };
        }
    }

    fn pause(&self, reason: &str) {
        let next = self.epoch.fetch_add(1, Ordering::SeqCst) + 1;
        self.publish(next, json!({"phase":"paused","reason":reason}), None);
    }

    fn stop(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.epoch.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut state) = self.snapshot.lock() {
            state.view = json!({"phase":"stopped"});
            state.capture = None;
        }
    }

    fn status(&self, beat: bool) -> Reply {
        if !self.valid(self.current()) {
            self.stop();
            return Ok(json!({"phase":"stopped"}));
        }
        if beat {
            *self.heartbeat.lock().map_err(|_| "COMPUTER_STOPPED")? = Instant::now();
        }
        let mut state = self.snapshot.lock().map_err(|_| "COMPUTER_STOPPED")?;
        if state.version != self.current() {
            return Ok(json!({"phase":"paused","sessionId":self.id}));
        }
        let mut view = state.view.clone();
        self.identify(&mut view);
        // The renewing peer gets the locally approved initial frame only once.
        if beat && let Some(capture) = state.capture.take() {
            view["capture"] = capture;
        }
        Ok(view)
    }

    // Every active receipt can drive the next step, including the first
    // heartbeat, a requested observation and the frame following an input.
    fn identify(&self, view: &mut Value) {
        view["sessionId"] = json!(self.id);
        if let Some(task) = &self.task {
            view["automatic"] = json!(true);
            view["application"] = json!(task.app);
        }
    }
}

pub fn active_count() -> usize {
    CURRENT
        .lock()
        .ok()
        .and_then(|guard| guard.as_ref().cloned())
        .is_some_and(|s| s.valid(s.current())) as usize
}

pub fn close_all() {
    if let Ok(mut current) = CURRENT.lock()
        && let Some(session) = current.take()
    {
        session.stop();
    }
}

fn session(owner: &str, params: &Value, status: bool) -> Result<Option<Arc<Session>>, String> {
    let current = CURRENT.lock().map_err(|_| "COMPUTER_STOPPED")?.clone();
    let Some(session) = current.filter(|s| s.owner == owner) else {
        if status {
            return Ok(None);
        }
        return Err("COMPUTER_STOPPED".into());
    };
    if (!status || params["sessionId"].is_string()) && params["sessionId"] != session.id {
        return Err("COMPUTER_SESSION_CHANGED".into());
    }
    Ok(Some(session))
}

#[cfg(windows)]
async fn start(
    owner: &str,
    task: Option<Task>,
    params: &Value,
    mut cancel: watch::Receiver<bool>,
) -> Reply {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let (ready, started) = oneshot::channel();
    let session = Arc::new(Session {
        owner: owner.to_owned(),
        id: Uuid::new_v4().to_string(),
        english: params["language"] == "en",
        capture: task.is_some() || params["capture"] == true,
        task,
        injected: Mutex::new(None),
        alive: AtomicBool::new(true),
        epoch: AtomicU64::new(1),
        heartbeat: Mutex::new(Instant::now()),
        snapshot: Mutex::new(Snapshot {
            version: 1,
            view: json!({"phase":"selecting"}),
            capture: None,
        }),
        requests: tx,
    });
    {
        let mut current = CURRENT.lock().map_err(|_| "COMPUTER_BUSY")?;
        if current.as_ref().is_some_and(|s| s.valid(s.current())) {
            return Err("COMPUTER_BUSY".into());
        }
        if let Some(old) = current.replace(session.clone()) {
            old.stop();
        }
    }
    let local = session.clone();
    if std::thread::Builder::new()
        .name("yuan-window-consent".into())
        .spawn(move || {
            native::run(&local, rx, ready);
            local.stop();
        })
        .is_err()
    {
        session.stop();
        return Err("COMPUTER_PICKER_FAILED".into());
    }
    let result = tokio::select! {
        _=cancel.changed()=>Err("COMMAND_CANCELLED".into()),
        _=tokio::time::sleep(Duration::from_secs(5))=>Err("COMPUTER_PICKER_FAILED".into()),
        result=started=>result.map_err(|_|"COMPUTER_PICKER_FAILED".to_owned()).and_then(|r|r),
    };
    if let Err(error) = result {
        session.stop();
        return Err(error);
    }
    session.status(false)
}

pub async fn call(
    owner: &str,
    turn: Option<&str>,
    operation: Uuid,
    action: &str,
    params: &Value,
    mut cancel: watch::Receiver<bool>,
) -> Reply {
    if *cancel.borrow() {
        return Err("COMMAND_CANCELLED".into());
    }
    if owner.is_empty() {
        return Err("OWNER_REQUIRED".into());
    }
    if !cfg!(windows) {
        return Err("COMPUTER_UNAVAILABLE".into());
    }
    // A review is a display-only request from the gateway. The separate
    // executable operation has to arrive with the same ID, arguments and view.
    let review = action == "review";
    let (action, params, operation) = if review {
        let action = params["action"].as_str().ok_or("COMPUTER_INVALID_INPUT")?;
        if !matches!(
            action,
            "screenshot"
                | "invoke"
                | "toggle"
                | "select"
                | "setValue"
                | "click"
                | "move"
                | "drag"
                | "scroll"
                | "type"
                | "press"
        ) {
            return Err("COMPUTER_ACTION_UNSUPPORTED".into());
        }
        let id = params["operationId"]
            .as_str()
            .and_then(|s| Uuid::parse_str(s).ok())
            .ok_or("INVALID_OPERATION_ID")?;
        (action, &params["params"], id)
    } else {
        (action, params, operation)
    };
    if matches!(
        action,
        "start"
            | "useApp"
            | "screenshot"
            | "invoke"
            | "toggle"
            | "select"
            | "setValue"
            | "click"
            | "move"
            | "drag"
            | "scroll"
            | "type"
            | "press"
    ) && params["confirmed"] != true
    {
        return Err("COMPUTER_CONFIRMATION_REQUIRED".into());
    }
    #[cfg(windows)]
    if action == "start" {
        return start(owner, None, params, cancel).await;
    }
    #[cfg(windows)]
    if action == "useApp" {
        let turn = turn
            .filter(|id| !id.is_empty())
            .ok_or("COMPUTER_TURN_REQUIRED")?;
        let app = native::app_name(params["app"].as_str().ok_or("COMPUTER_APP_INVALID")?)?;
        return start(
            owner,
            Some(Task {
                turn: turn.to_owned(),
                app,
                started: Instant::now(),
            }),
            params,
            cancel,
        )
        .await;
    }
    let Some(session) = session(owner, params, action == "status")? else {
        return Ok(json!({"phase":"stopped"}));
    };
    if let Some(task) = &session.task {
        // Desktop observers may stop the task but cannot keep it alive.
        if turn != Some(&task.turn)
            && !(turn.is_none() && matches!(action, "status" | "pause" | "stop"))
        {
            return Err("COMPUTER_TURN_MISMATCH".into());
        }
    } else if review
        || matches!(
            action,
            "click" | "move" | "drag" | "scroll" | "type" | "press" | "finish"
        )
    {
        return Err("COMPUTER_APP_CONSENT_REQUIRED".into());
    }
    match action {
        "status" | "heartbeat" => return session.status(action == "heartbeat"),
        "pause" => {
            session.pause("USER_PAUSED");
            return session.status(false);
        }
        "stop" | "finish" => {
            if action == "finish" && session.status(false)?["phase"] != "active" {
                return Err("COMPUTER_REVOKED".into());
            }
            session.stop();
            return Ok(json!({"phase":"stopped"}));
        }
        "observe" | "screenshot" | "invoke" | "toggle" | "select" | "setValue" | "click"
        | "move" | "drag" | "scroll" | "type" | "press" => {}
        _ => return Err("COMPUTER_ACTION_UNSUPPORTED".into()),
    }
    let epoch = session.current();
    if !session.valid(epoch) {
        return Err("COMPUTER_STOPPED".into());
    }
    let snapshot = session.status(false)?;
    if snapshot["phase"] != "active"
        || !params["version"].is_string()
        || snapshot["version"] != params["version"]
    {
        return Err("COMPUTER_STALE_VIEW".into());
    }
    let (tx, rx) = oneshot::channel();
    session
        .requests
        .try_send(Pending {
            epoch,
            operation,
            review,
            action: action.to_owned(),
            params: params.clone(),
            reply: tx,
        })
        .map_err(|_| "COMPUTER_BUSY")?;
    tokio::select! {
        reply=rx=>reply.unwrap_or_else(|_|Err("COMPUTER_REVOKED".into())),
        _=cancel.changed()=>{session.pause("COMMAND_CANCELLED");Err("COMMAND_CANCELLED".into())}
        _=tokio::time::sleep(Duration::from_secs(85))=>{session.pause("COMPUTER_APPROVAL_TIMEOUT");Err("COMPUTER_APPROVAL_TIMEOUT".into())}
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn revocation_invalidates_snapshots_and_captures() {
        let (tx, _rx) = std::sync::mpsc::sync_channel(1);
        let state = Session {
            owner: "task".into(),
            id: "test".into(),
            english: false,
            capture: false,
            task: None,
            injected: Mutex::new(None),
            alive: AtomicBool::new(true),
            epoch: AtomicU64::new(1),
            heartbeat: Mutex::new(Instant::now()),
            snapshot: Mutex::new(Snapshot {
                version: 1,
                view: json!({"phase":"active"}),
                capture: Some(json!("test")),
            }),
            requests: tx,
        };
        state.pause("TEST");
        assert!(!state.valid(1));
        state.publish(1, json!({"phase":"active"}), Some(json!("late")));
        let result = state.status(true).unwrap();
        assert_eq!(result["phase"], "paused");
        assert!(result["capture"].is_null());
        state.stop();
        assert_eq!(state.status(false).unwrap()["phase"], "stopped");
    }
}
