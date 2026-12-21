// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Fixed browser adapter over NUL-delimited Chromium pipes. Browser messages
//! and error bodies are never forwarded as diagnostics or model instructions.
use super::{Result, launch, network};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, PipeReader, PipeWriter, Read, Write},
    sync::{
        Arc, Mutex, Weak,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use tokio::sync::watch;

#[derive(Default)]
pub struct Page {
    pub target: String,
    pub session: String,
    pub frame: String,
    pub url: String,
    pub generation: u64,
    pub context: Option<u64>,
    pub paused: bool,
    pub blocked: Option<String>,
    allowed: Option<String>,
    form: bool,
}

impl Page {
    pub fn advance(&mut self, url: &str) {
        self.context = None;
        if self.paused {
            return;
        }
        self.generation = self.generation.saturating_add(1);
        self.url = url.to_owned();
    }
    pub fn authorize(&mut self, url: Option<&str>, form: bool) {
        self.allowed = url.and_then(network::resource);
        self.form = form;
        self.blocked = None;
    }
    pub fn revoke(&mut self) {
        self.allowed = None;
        self.form = false;
    }

    fn permitted(&mut self, params: &Value) -> bool {
        if self.paused {
            return true;
        }
        let request = &params["request"];
        let raw = request["url"].as_str().unwrap_or("");
        let method = request["method"].as_str().unwrap_or("");
        let document = params["resourceType"] == "Document";
        let get = matches!(method, "GET" | "HEAD" | "OPTIONS");
        if !document && get {
            return true;
        }
        let resource = network::resource(raw);
        let destination = resource.is_some() && self.allowed == resource;
        // Only the approved top-level navigation may consume this grant.
        // A script that runs in a click handler cannot reuse it for a
        // different HTTP method, fetch request or background frame.
        if destination
            && document
            && params["frameId"] == self.frame
            && (get || (self.form && method == "POST"))
        {
            self.revoke();
            return true;
        }
        // In-page same-origin GET frames are page resources. A top-level
        // navigation, redirect or outbound form requires a separate choice.
        if get
            && document
            && params["frameId"] != self.frame
            && network::same_origin(&self.url, raw)
        {
            return true;
        }
        self.blocked = network::public_url(raw);
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_form_authorization_is_scoped_and_single_use() {
        let mut page = Page {
            frame: "main".into(),
            ..Page::default()
        };
        let target = "https://site.invalid/submit";
        let request = |method: &str, kind: &str, frame: &str| {
            json!({
                "resourceType": kind, "frameId":frame, "request":{"method":method,"url":target}
            })
        };
        let post = request("POST", "Document", "main");
        page.authorize(Some(target), false);
        assert!(!page.permitted(&post));
        page.authorize(Some(target), true);
        assert!(!page.permitted(&request("DELETE", "Document", "main")));
        assert!(!page.permitted(&request("POST", "Fetch", "main")));
        assert!(!page.permitted(&request("POST", "Document", "subframe")));
        assert!(page.permitted(&post));
        assert!(!page.permitted(&post));
    }

    #[test]
    fn browser_manual_mode_invalidates_page_operations_and_hides_login_url() {
        let mut page = Page::default();
        page.advance("https://site.invalid/");
        page.paused = true;
        page.advance("https://site.invalid/?code=synthetic");
        assert_eq!(page.url, "https://site.invalid/");
        assert_eq!(page.generation, 1);
    }
}

const MAX_FRAME: u64 = 16 * 1024 * 1024;
type Reply = mpsc::SyncSender<Result<Value>>;
struct Channel {
    writer: Mutex<PipeWriter>,
    pending: Mutex<HashMap<u64, Reply>>,
    sequence: AtomicU64,
    pub page: Mutex<Page>,
    invalid: AtomicBool,
    closing: AtomicBool,
    process: Weak<Mutex<launch::Process>>,
}

pub struct Connection(Arc<Channel>);
impl Connection {
    pub fn new(
        reader: PipeReader,
        writer: PipeWriter,
        process: &Arc<Mutex<launch::Process>>,
    ) -> Result<Self> {
        let inner = Arc::new(Channel {
            writer: Mutex::new(writer),
            pending: Mutex::new(HashMap::new()),
            sequence: AtomicU64::new(1),
            page: Mutex::new(Page::default()),
            invalid: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            process: Arc::downgrade(process),
        });
        let io = inner.clone();
        thread::Builder::new()
            .name("browser-events".into())
            .spawn(move || {
                let mut pipe = BufReader::new(reader);
                let mut frame = Vec::new();
                loop {
                    frame.clear();
                    let read = (&mut pipe).take(MAX_FRAME + 1).read_until(0, &mut frame);
                    if !matches!(read,Ok(n) if n>1 && n<=MAX_FRAME as usize)
                        || frame.pop() != Some(0)
                    {
                        break;
                    }
                    let Ok(event) = serde_json::from_slice::<Value>(&frame) else {
                        break;
                    };
                    if io.accept(event).is_err() {
                        break;
                    }
                }
                io.invalidate();
            })
            .map_err(|_| "BROWSER_PIPE_FAILED")?;
        Ok(Self(inner))
    }
    pub fn valid(&self) -> bool {
        !self.0.invalid.load(Ordering::Acquire)
    }
    pub fn page(&self) -> std::sync::MutexGuard<'_, Page> {
        self.0.page.lock().unwrap()
    }

    pub fn request(
        &self,
        method: &str,
        params: Value,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value> {
        if *cancel.borrow() {
            return Err("BROWSER_CANCELLED".into());
        }
        let session = if method.starts_with("Browser.") || method.starts_with("Target.") {
            None
        } else {
            Some(self.page().session.clone())
        };
        let id = self.0.sequence.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::sync_channel(1);
        self.0.pending.lock().unwrap().insert(id, tx);
        if self.0.send(id, method, params, session.as_deref()).is_err() {
            self.0.pending.lock().unwrap().remove(&id);
            return Err("BROWSER_TARGET_GONE".into());
        }
        let deadline =
            Instant::now() + Duration::from_secs(if method == "Page.navigate" { 20 } else { 8 });
        loop {
            match rx.recv_timeout(Duration::from_millis(50)) {
                Ok(value) => return value,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("BROWSER_TARGET_GONE".into());
                }
                Err(_) if !*cancel.borrow() && Instant::now() < deadline && self.valid() => {
                    continue;
                }
                Err(_) => {
                    self.0.pending.lock().unwrap().remove(&id);
                    return Err(if *cancel.borrow() {
                        "BROWSER_CANCELLED"
                    } else {
                        "BROWSER_RESULT_UNKNOWN"
                    }
                    .into());
                }
            }
        }
    }
    pub fn close(&self) {
        if self.valid() && !self.0.closing.swap(true, Ordering::AcqRel) {
            let _ = self.0.notify("Browser.close", json!({}), None);
        }
    }
    pub fn guard_network(&self, cancel: &watch::Receiver<bool>) -> Result<()> {
        self.request(
            "Fetch.enable",
            json!({"patterns":[{"urlPattern":"*","requestStage":"Request"}]}),
            cancel,
        )?;
        self.request(
            "Page.setInterceptFileChooserDialog",
            json!({"enabled":true}),
            cancel,
        )?;
        Ok(())
    }
    pub fn initialize(&self, cancel: &watch::Receiver<bool>) -> Result<()> {
        let targets = self.request("Target.getTargets", json!({}), cancel)?;
        let target = targets["targetInfos"]
            .as_array()
            .and_then(|items| {
                items
                    .iter()
                    .find(|item| item["type"] == "page" && item["url"] == "about:blank")
            })
            .and_then(|item| item["targetId"].as_str())
            .ok_or("BROWSER_TAB_UNAVAILABLE")?;
        let result = self.request(
            "Target.attachToTarget",
            json!({"targetId":target,"flatten":true}),
            cancel,
        )?;
        {
            let mut page = self.page();
            page.target = target.to_owned();
            page.session = result["sessionId"]
                .as_str()
                .ok_or("BROWSER_TAB_UNAVAILABLE")?
                .to_owned();
            page.frame = target.to_owned();
        }
        self.request(
            "Target.setDiscoverTargets",
            json!({"discover":true}),
            cancel,
        )?;
        self.request(
            "Browser.setDownloadBehavior",
            json!({"behavior":"deny"}),
            cancel,
        )?;
        self.request("Page.enable", json!({}), cancel)?;
        self.guard_network(cancel)?;
        Ok(())
    }
}

impl Channel {
    fn send(&self, id: u64, method: &str, params: Value, session: Option<&str>) -> Result<()> {
        if self.invalid.load(Ordering::Acquire) {
            return Err("BROWSER_TARGET_GONE".into());
        }
        let mut body = json!({"id":id,"method":method,"params":params});
        if let Some(session) = session {
            body["sessionId"] = json!(session);
        }
        let mut frame = serde_json::to_vec(&body).map_err(|_| "BROWSER_REQUEST_INVALID")?;
        frame.push(0);
        let mut pipe = self.writer.lock().unwrap();
        pipe.write_all(&frame)
            .and_then(|_| pipe.flush())
            .map_err(|_| "BROWSER_TARGET_GONE".into())
    }
    fn notify(&self, method: &str, params: Value, session: Option<&str>) -> Result<()> {
        self.send(
            self.sequence.fetch_add(1, Ordering::Relaxed),
            method,
            params,
            session,
        )
    }
    fn invalidate(&self) {
        self.invalid.store(true, Ordering::Release);
        self.pending.lock().unwrap().clear();
        // A normal Browser.close detaches its target before it commits
        // profile storage and exits. Let the owner perform the timed wait.
        if !self.closing.load(Ordering::Acquire) {
            if let Some(process) = self.process.upgrade() {
                process.lock().unwrap().stop();
            }
        }
    }
    fn accept(&self, mut value: Value) -> Result<()> {
        if let Some(id) = value["id"].as_u64() {
            if let Some(reply) = self.pending.lock().unwrap().remove(&id) {
                let result = if value.get("error").is_some() {
                    Err("BROWSER_COMMAND_REJECTED".into())
                } else {
                    Ok(value["result"].take())
                };
                let _ = reply.send(result);
            }
            return Ok(());
        }
        let method = value["method"].as_str().unwrap_or("");
        let p = &value["params"];
        let mut page = self.page.lock().unwrap();
        if page.session.is_empty() {
            return Ok(());
        }
        if matches!(method, "Target.targetDestroyed" | "Target.targetCrashed")
            && p["targetId"] == page.target
            || method == "Target.detachedFromTarget" && p["sessionId"] == page.session
        {
            return Err("BROWSER_TARGET_GONE".into());
        }
        if method == "Target.targetCreated"
            && p["targetInfo"]["type"] == "page"
            && p["targetInfo"]["targetId"] != page.target
            && !page.paused
        {
            page.blocked = network::public_url(p["targetInfo"]["url"].as_str().unwrap_or(""));
            drop(page);
            return self.notify(
                "Target.closeTarget",
                json!({"targetId":p["targetInfo"]["targetId"]}),
                None,
            );
        }
        if value["sessionId"] != page.session {
            return Ok(());
        }
        match method {
            "Fetch.requestPaused" => {
                let allowed = page.permitted(p);
                let session = page.session.clone();
                drop(page);
                let id = &p["requestId"];
                if allowed {
                    self.notify(
                        "Fetch.continueRequest",
                        json!({"requestId":id}),
                        Some(&session),
                    )?;
                } else {
                    self.notify(
                        "Fetch.failRequest",
                        json!({"requestId":id,"errorReason":"BlockedByClient"}),
                        Some(&session),
                    )?;
                }
            }
            "Page.frameNavigated" if p["frame"].get("parentId").is_none() => {
                page.frame = p["frame"]["id"].as_str().unwrap_or("").into();
                page.advance(p["frame"]["url"].as_str().unwrap_or(""));
            }
            "Page.navigatedWithinDocument" if p["frameId"] == page.frame => {
                page.advance(p["url"].as_str().unwrap_or(""));
            }
            "Page.javascriptDialogOpening" if !page.paused => {
                let session = page.session.clone();
                drop(page);
                self.notify(
                    "Page.handleJavaScriptDialog",
                    json!({"accept":false}),
                    Some(&session),
                )?;
            }
            "Inspector.detached" | "Inspector.targetCrashed" => {
                return Err("BROWSER_TARGET_GONE".into());
            }
            _ => {}
        }
        Ok(())
    }
}
