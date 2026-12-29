// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Browser sessions and signed-in profiles never leave the target Agent.
//! The only evaluation entry points are the fixed page adapters in this module.
mod cdp;
mod launch;
mod network;
mod page;
mod screenshot;

use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::watch;
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;
static SESSIONS: LazyLock<Mutex<HashMap<String, Arc<Browser>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static EPOCH: AtomicU64 = AtomicU64::new(1);

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
pub fn installed() -> bool {
    !launch::installed().is_empty()
}

struct Browser {
    owner: String,
    id: String,
    profile: String,
    product: String,
    visible: bool,
    epoch: u64,
    process: Arc<Mutex<launch::Process>>,
    connection: cdp::Connection,
    busy: Mutex<()>,
    capture: Mutex<Option<screenshot::Capture>>,
}

impl Browser {
    fn snapshot(&self) -> Value {
        let process_id = self.process.lock().unwrap().id();
        let page = self.connection.page();
        json!({
            "sessionId":self.id,"tabId":self.id, "generation":page.generation,
            "origin":"deviceBrowser","profile":self.profile,"browser":self.product,"processId":process_id,
            "sourceUrl":network::public_url(&page.url), "blockedUrl":page.blocked,
            "paused":page.paused, "visible":self.visible,
        })
    }
    fn current(&self) -> bool {
        self.epoch == EPOCH.load(Ordering::Acquire)
            && self.connection.valid()
            && self.process.lock().unwrap().running()
    }
    fn stop(&self) {
        self.connection.close();
        let mut process = self.process.lock().unwrap();
        process.wait(Duration::from_secs(4));
        process.stop();
    }
    fn check(&self, expected: u64) -> Result<()> {
        if !self.current() {
            return Err("BROWSER_TARGET_GONE".into());
        }
        let page = self.connection.page();
        if page.paused {
            return Err("BROWSER_TAKEOVER_ACTIVE".into());
        }
        if page.generation != expected {
            return Err("BROWSER_STALE_PAGE".into());
        }
        Ok(())
    }
}

fn active() -> Vec<Arc<Browser>> {
    let mut sessions = SESSIONS.lock().unwrap();
    sessions.retain(|_, browser| browser.current());
    sessions.values().cloned().collect()
}
pub fn active_count() -> usize {
    active().len()
}
pub fn close_all() {
    EPOCH.fetch_add(1, Ordering::AcqRel);
    let previous = std::mem::take(&mut *SESSIONS.lock().unwrap());
    for browser in previous.values() {
        browser.connection.close();
    }
    for browser in previous.into_values() {
        browser.stop();
    }
}

fn open(owner: String, params: Value, cancel: watch::Receiver<bool>, epoch: u64) -> Result<Value> {
    let url = network::validated(params["url"].as_str().ok_or("BROWSER_HTTP_URL_REQUIRED")?)?;
    let visible = params["visible"].as_bool().unwrap_or(true);
    let requested = params["browser"].as_str().unwrap_or("default");
    let profile = params["profile"].as_str().unwrap_or("default").trim();
    if profile.is_empty() || profile.len() > 128 || profile.chars().any(char::is_control) {
        return Err("BROWSER_PROFILE_INVALID".into());
    }
    let mut candidates = launch::installed()
        .into_iter()
        .filter(|(name, _)| requested == "default" || requested == *name)
        .peekable();
    loop {
        let (product, exe) = candidates.next().ok_or("BROWSER_NOT_INSTALLED")?;
        let browser = start_session(&owner, product, &exe, profile, visible, &cancel, epoch)?;
        let _guard = browser.busy.lock().unwrap();
        if let Err(error) = browser.connection.initialize(&cancel) {
            SESSIONS.lock().unwrap().remove(&browser.id);
            browser.stop();
            // Some Windows Edge installations relaunch during startup, losing
            // the inherited private pipe. Automatic selection can try Chrome
            // only BEFORE sending the URL. Never replay a navigation.
            if cfg!(windows)
                && requested == "default"
                && product == "edge"
                && error == "BROWSER_TARGET_GONE"
                && candidates.peek().is_some_and(|(name, _)| *name == "chrome")
                && !*cancel.borrow()
                && epoch == EPOCH.load(Ordering::Acquire)
            {
                continue;
            }
            return Err(error);
        }
        if let Err(error) = browser.navigate(url.as_str(), None, &cancel) {
            SESSIONS.lock().unwrap().remove(&browser.id);
            browser.stop();
            return Err(error);
        }
        return Ok(browser.snapshot());
    }
}

fn start_session(
    owner: &str,
    product: &str,
    exe: &Path,
    profile: &str,
    visible: bool,
    cancel: &watch::Receiver<bool>,
    epoch: u64,
) -> Result<Arc<Browser>> {
    // A profile is always rooted in application storage and always includes
    // the complete authenticated identity. Paths cannot be supplied by users.
    // A single digest keeps Chromium's nested LevelDB files below Win32
    // path limits. A long path may silently downgrade storage to memory.
    let identity = json!([&owner, product, profile]);
    let path = crate::workbench::home()?
        .join("browser")
        .join(crate::workbench::key(&identity.to_string()));
    std::fs::create_dir_all(&path).map_err(|_| "BROWSER_PROFILE_UNAVAILABLE")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
            .map_err(|_| "BROWSER_PROFILE_UNAVAILABLE")?;
    }
    let browser = {
        let mut sessions = SESSIONS.lock().unwrap();
        sessions.retain(|_, b| b.current());
        if sessions
            .values()
            .any(|b| b.owner == owner && b.profile == profile && b.product == product)
        {
            return Err("BROWSER_PROFILE_ACTIVE".into());
        }
        if *cancel.borrow() || epoch != EPOCH.load(Ordering::Acquire) {
            return Err("BROWSER_CANCELLED".into());
        }
        let (process, reader, writer) = launch::start(exe, &path, visible)?;
        let process = Arc::new(Mutex::new(process));
        let connection = cdp::Connection::new(reader, writer, &process)?;
        let browser = Arc::new(Browser {
            owner: owner.to_owned(),
            id: Uuid::new_v4().to_string(),
            profile: profile.into(),
            product: product.into(),
            visible,
            epoch,
            process,
            connection,
            busy: Mutex::new(()),
            capture: Mutex::new(None),
        });
        sessions.insert(browser.id.clone(), browser.clone());
        browser
    };
    Ok(browser)
}

fn operate(
    root: &Path,
    owner: &str,
    action: &str,
    params: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
    let id = params["sessionId"]
        .as_str()
        .ok_or("BROWSER_SESSION_REQUIRED")?;
    let browser = SESSIONS
        .lock()
        .unwrap()
        .get(id)
        .filter(|b| b.owner == owner)
        .cloned()
        .ok_or("BROWSER_TARGET_GONE")?;
    if *cancel.borrow() || !browser.current() {
        return Err("BROWSER_TARGET_GONE".into());
    }
    if action == "close" {
        SESSIONS.lock().unwrap().remove(id);
        browser.stop();
        return Ok(json!({"closed":true,"sessionId":id}));
    }
    // No deferred click queue. If another action is running the user must
    // re-check its result and the current page before sending a new action.
    let _guard = browser.busy.try_lock().map_err(|_| "BROWSER_BUSY")?;
    let generation = params["generation"].as_u64().ok_or("BROWSER_STALE_PAGE")?;
    if action == "resume" {
        return browser.resume(generation, cancel);
    }
    browser.check(generation)?;
    match action {
        "takeover" => browser.takeover(cancel),
        "navigate" | "back" | "forward" | "reload" => browser.history(action, params, cancel),
        "inspect" => browser.inspect(generation, params, cancel),
        "click" | "fill" | "scroll" => browser.interact(action, generation, params, cancel),
        "capture" | "annotate" => browser.image(root, action, generation, params, cancel),
        _ => Err("BROWSER_UNKNOWN_ACTION".into()),
    }
}

pub async fn call(
    root: &Path,
    owner: &str,
    action: &str,
    params: &Value,
    mut cancel: watch::Receiver<bool>,
) -> Result<Value> {
    if owner.is_empty() {
        return Err("BROWSER_OWNER_REQUIRED".into());
    }
    if *cancel.borrow() {
        return Err("BROWSER_CANCELLED".into());
    }
    if action == "status" {
        let sessions = active()
            .iter()
            .filter(|b| b.owner == owner)
            .map(|b| b.snapshot())
            .collect::<Vec<_>>();
        let browsers = launch::installed()
            .iter()
            .map(|(name, _)| *name)
            .collect::<Vec<_>>();
        return Ok(json!({"sessions":sessions,"browsers":browsers,"origin":"deviceBrowser"}));
    }
    if params["confirmed"] != true && !matches!(action, "takeover" | "close") {
        return Err("BROWSER_CONFIRM_REQUIRED".into());
    }
    if matches!(action, "fetch" | "search" | "download") {
        let signal = cancel.clone();
        return tokio::select! {
            result=network::call(root,action,params,&signal)=>result,
            _=cancel.changed()=>Err("BROWSER_CANCELLED".into())
        };
    }
    let (root, owner, action, params) = (
        root.to_path_buf(),
        owner.to_owned(),
        action.to_owned(),
        params.clone(),
    );
    let epoch = EPOCH.load(Ordering::Acquire);
    tokio::task::spawn_blocking(move || {
        if action == "open" {
            open(owner, params, cancel, epoch)
        } else {
            operate(&root, &owner, &action, &params, &cancel)
        }
    })
    .await
    .map_err(|_| "BROWSER_RESULT_UNKNOWN")?
}
