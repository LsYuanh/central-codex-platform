// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
mod apps;
mod automation;
pub(super) fn app_name(name: &str) -> Result<String, String> {
    apps::normalize(name)
}
mod capture;
mod guard;
mod input;
mod panel;

use super::*;
use automation::{Intent, Observation, Outcome};
use guard::Target;
use panel::Panel;
use std::{sync::mpsc, thread};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetThreadDpiAwarenessContext,
};

type Sender = oneshot::Sender<Reply>;
const STALE: &str = "COMPUTER_STALE_VIEW";

struct Approval {
    intent: Intent,
    reply: Option<Sender>,
    review: Option<Review>,
    start: Instant,
}

struct Review {
    operation: Uuid,
    action: String,
    params: Value,
    issued: Instant,
}

struct Flight {
    result: mpsc::Receiver<Result<Outcome, String>>,
    reply: Option<Sender>,
    write: bool,
    start: Instant,
}
enum Opening {
    Finding(mpsc::Receiver<Result<apps::Candidate, String>>),
    Consent(apps::Candidate),
    Starting(mpsc::Receiver<Result<Target, String>>),
}
struct State<'a> {
    session: &'a Arc<Session>,
    panel: Panel,
    epoch: u64,
    target: Option<Target>,
    view: Option<Observation>,
    approval: Option<Approval>,
    reviewed: Option<Review>,
    work: Option<Flight>,
    selected: usize,
    input: u32,
    focus: Option<(Instant, mpsc::Receiver<Result<(), String>>)>,
    checked: Instant,
    opening: Option<Opening>,
    redirected: bool,
    pointer: Option<(i32, i32)>,
    started: Instant,
}

fn respond(reply: Option<Sender>, result: Reply) {
    if let Some(tx) = reply {
        let _ = tx.send(result);
    }
}

fn settle_write(result: mpsc::Receiver<Result<Outcome, String>>, deadline: Duration) -> Reply {
    match result.recv_timeout(deadline) {
        Ok(Ok(Outcome::Applied | Outcome::Updated(..) | Outcome::AppliedPaused(_))) => {
            Ok(json!({"phase":"paused","applied":true}))
        }
        Ok(Err(error)) => Err(error),
        _ => Err("COMPUTER_RESULT_UNKNOWN".into()),
    }
}

fn action_name(key: &str, en: bool) -> &'static str {
    match (key, en) {
        ("invoke", false) => "触发",
        ("invoke", true) => "Invoke",
        ("toggle", false) => "切换",
        ("toggle", true) => "Toggle",
        ("select", false) => "选中",
        ("select", true) => "Select",
        ("setValue", false) => "替换文字",
        ("setValue", true) => "Replace text",
        (_, false) => "截图",
        (_, true) => "Screenshot",
    }
}

fn clean(text: &str) -> bool {
    !text
        .chars()
        .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
}

fn intent(view: &Observation, action: &str, params: &Value) -> Result<Intent, String> {
    match action {
        "observe" => return Ok(Intent::Observe),
        "screenshot" => return Ok(Intent::Capture),
        "move" | "scroll" | "drag" | "click" | "type" | "press" => {
            return input::Gesture::parse(action, params, view.frame.as_deref())
                .map(Intent::Gesture);
        }
        _ => {}
    }
    let control = view
        .controls
        .iter()
        .find(|row| params["controlId"] == row.id && row.actions.contains(&action))
        .ok_or(STALE)?;
    let value = if action == "setValue" {
        let text = params["value"].as_str().ok_or("COMPUTER_MANUAL_ENTRY")?;
        // The complete replacement must be legible in the native consent
        // strip. Longer/multiline values and authentication remain manual.
        if !clean(text)
            || text.chars().count() > 60
            || text.trim().is_empty()
            || guard::sensitive(text)
        {
            return Err("COMPUTER_MANUAL_ENTRY".into());
        }
        text.to_owned()
    } else {
        String::new()
    };
    if !clean(&control.label) || control.label.chars().count() > 52 {
        return Err("COMPUTER_MANUAL_ENTRY".into());
    }
    Ok(Intent::Apply {
        control: control.clone(),
        action: action.into(),
        value,
    })
}

impl State<'_> {
    fn find_app(&mut self) {
        let session = self.session.clone();
        let (tx, rx) = mpsc::channel();
        self.opening = Some(Opening::Finding(rx));
        thread::spawn(move || {
            let _ = tx.send(apps::Candidate::resolve(&session));
        });
    }
    fn accept_app(&mut self, remember: bool) {
        let Some(Opening::Consent(candidate)) = self.opening.take() else {
            return;
        };
        let (tx, rx) = mpsc::channel();
        let session = self.session.clone();
        let epoch = self.epoch;
        self.opening = Some(Opening::Starting(rx));
        self.session
            .publish(epoch, json!({"phase":"reading"}), None);
        self.display();
        thread::spawn(move || {
            unsafe {
                let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            }
            let _ = tx.send(candidate.activate(&session, epoch, remember));
        });
    }
    fn open_step(&mut self) -> Result<(), String> {
        if self.started.elapsed() >= Duration::from_secs(75) {
            return Err("COMPUTER_APPROVAL_TIMEOUT".into());
        }
        match self.opening.as_ref() {
            Some(Opening::Finding(rx)) => match rx.try_recv() {
                Ok(candidate) => {
                    let candidate = candidate?;
                    let allowed = candidate.allowed;
                    self.opening = Some(Opening::Consent(candidate));
                    if allowed {
                        self.accept_app(false);
                    } else {
                        self.session
                            .publish(self.epoch, json!({"phase":"confirming"}), None);
                        self.display();
                    }
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    return Err("COMPUTER_APP_NOT_FOUND".into());
                }
                _ => {}
            },
            Some(Opening::Starting(rx)) => match rx.try_recv() {
                // Store-packaged Notepad redirects the system launcher. Never
                // transfer a grant to the redirected binary on the same name.
                Ok(Err(error)) if error == "COMPUTER_APP_CHANGED" && !self.redirected => {
                    self.redirected = true;
                    self.find_app();
                    self.display();
                }
                Ok(target) => {
                    self.target = Some(target?);
                    self.opening = None;
                    self.input = guard::last_input()?;
                    self.launch(Intent::Capture, None);
                }
                Err(mpsc::TryRecvError::Disconnected) => return Err(guard::LOST.into()),
                _ => {}
            },
            _ => {}
        }
        Ok(())
    }
    fn tr(&self, zh: &'static str, en: &'static str) -> &'static str {
        if self.session.english { en } else { zh }
    }
    fn display(&self) {
        if let Some(task) = &self.session.task {
            let heading = format!(
                "{}   ·   {}  {}",
                task.app,
                self.panel.hotkey,
                self.tr("紧急停止", "Stop")
            );
            if let Some(Opening::Consent(candidate)) = &self.opening {
                let detail=format!("{}\n{}",self.tr(
                    "允许远舟点击和输入，并将窗口截图发给中央模型？「始终允许」跨对话生效，可在设置中撤销。",
                    "Allow clicks, typing and sharing window images with the central model? Always allow applies across chats until revoked in Settings."),
                    candidate.path.to_string_lossy());
                self.panel.update(
                    &heading,
                    &detail,
                    self.tr("本次允许", "Allow this time"),
                    false,
                );
                self.panel.offer_always();
                return;
            }
            if self.opening.is_some() {
                self.panel.update(&heading,self.tr("正在查找应用。若 Windows 未自动切换，请将目标窗口切到前台。","Finding the app. Bring it to the foreground if Windows does not switch automatically."),"",false);
                return;
            }
            if self.target.is_none() {
                self.panel.update(
                    &heading,
                    self.tr(
                        "当前任务已暂停，后续输入已取消。",
                        "Task paused. Pending inputs cancelled.",
                    ),
                    "",
                    false,
                );
                return;
            }
            if self.approval.is_none() {
                self.panel.update(&heading,self.tr("远舟正在操作此应用。移动鼠标或按键可接管，结束后不会恢复旧操作。","YuanZhou is controlling this app. Move the pointer or press a key to take over. Stopped actions will not resume."),"",false);
                return;
            }
        }
        let stop = self.tr("重新选择", "Select again");
        let Some(target) = self.target.as_ref() else {
            let paused = self
                .session
                .snapshot
                .lock()
                .is_ok_and(|value| value.view["phase"] == "paused");
            if paused {
                self.panel.update(self.tr("协作已暂停，旧画面和操作已失效","Paused. Previous controls and actions are invalid."),
                    self.tr("切到要共享的窗口，再点重新选择。密码及验证码请手工输入。",
                        "Switch to the window to share and select again. Enter credentials manually."),stop,false);
            } else {
                self.panel.update(self.tr("请在本机选择一个窗口","Choose one window on this device"),
                    self.tr("先切到要共享的普通应用，再点击下方按钮。下一步核对应用并授权。请勿选择含有私密信息的窗口。",
                        "Switch to a regular app, then choose it below. Verify it before granting access. Avoid windows containing private data."),
                    self.tr("选定前台窗口","Choose foreground"),false);
            }
            return;
        };
        let mut app = format!(
            "{} · PID {} · {}",
            target.name,
            target.pid,
            target.title.chars().take(42).collect::<String>()
        );
        if self.session.task.is_some() {
            app = format!(
                "{}  ·  {}  {}",
                target.name,
                self.panel.hotkey,
                self.tr("紧急停止", "Stop")
            );
        }
        if self.work.is_some() {
            self.panel.update(
                &app,
                self.tr(
                    "正在核对目标并执行。可随时暂停或结束。",
                    "Checking the target. Pause or stop at any time.",
                ),
                "",
                false,
            );
            return;
        }
        if let Some(proposal) = &self.approval {
            let detail=match &proposal.intent{
                Intent::Gesture(gesture)=>{
                    let label=self.view.as_ref().and_then(|view|gesture.click_label(target,view));
                    let mut detail=gesture.description(self.session.english);
                    if let Some(label)=label {
                        detail.push_str(" · ");
                        detail.push_str(label);
                    }
                    format!("{detail}\n{}",self.tr(
                        "可能修改数据或对外发送。请核对目标和后果，是否仅允许这一次？",
                        "May change data or send externally. Check the target and effect. Allow once?"))
                },
                Intent::Capture=>self.tr("允许将这个窗口的一张截图发送到当前会话？请先检查画面中没有敏感信息。",
                    "Share one picture of this window with the current session? Check for sensitive content first.").to_owned(),
                Intent::Apply{control,action,value}=>{
                    let action=action_name(action,self.session.english);
                    format!("{action} · {}\n{}{}",control.label,
                        if value.is_empty(){String::new()}else{format!("“{value}”\n")},
                        self.tr("可能修改数据或对外发送。只允许这一次？","May change data or send externally. Allow this one action?"))
                }
                Intent::Observe=>String::new()
            };
            self.panel
                .update(&app, &detail, self.tr("允许一次", "Allow once"), false);
            return;
        }
        let Some(view) = self.view.as_ref() else {
            let detail = if self.session.capture {
                self.tr("授权当前会话读取此窗口的控件名称，并发送一张截图。请先确认画面中没有敏感信息。后续操作逐项确认。",
                    "Share control labels and one screenshot with this session. Check for private content first. Further actions require confirmation.")
            } else {
                self.tr("授权当前会话读取这个窗口中的控件名称。不会读取输入框的值。截图与操作须另行确认。",
                    "Share control labels with this session. Field values are not read. Captures and actions require separate approval.")
            };
            self.panel.update(
                &app,
                detail,
                if self.session.capture {
                    self.tr("授权并截图一次", "Allow + capture")
                } else {
                    self.tr("授权观察", "Allow observation")
                },
                false,
            );
            return;
        };
        let available = self.choices();
        let cursor = available.get(self.selected);
        let detail = if let Some((control, action)) = cursor {
            format!(
                "{} / {} · {} · {}\n{}",
                self.selected + 1,
                available.len(),
                action_name(action, self.session.english),
                control.label,
                self.tr(
                    "使用目标窗口的鼠标或键盘会立即暂停。",
                    "Using the keyboard or pointer in the target pauses collaboration."
                )
            )
        } else {
            format!(
                "{} · {}",
                view.controls.len(),
                self.tr(
                    "已授权观察。切换应用或用户接管即暂停。",
                    "Observation enabled. Switching apps or manual input pauses it."
                )
            )
        };
        self.panel.update(
            &app,
            &detail,
            if cursor.is_some() {
                self.tr("核对操作", "Review action")
            } else {
                self.tr("刷新控件", "Refresh controls")
            },
            true,
        );
    }
    fn choices(&self) -> Vec<(&automation::Control, &'static str)> {
        self.view
            .iter()
            .flat_map(|v| &v.controls)
            .flat_map(|control| {
                control
                    .actions
                    .iter()
                    .filter(|a| **a != "setValue")
                    .map(move |a| (control, *a))
            })
            .collect()
    }
    fn clear(&mut self) {
        self.opening = None;
        self.reviewed = None;
        if let Some(job) = self.work.take() {
            respond(
                job.reply,
                Err(if job.write {
                    "COMPUTER_RESULT_UNKNOWN"
                } else {
                    "COMPUTER_REVOKED"
                }
                .into()),
            );
        }
        if let Some(request) = self.approval.take() {
            respond(request.reply, Err("COMPUTER_REVOKED".into()));
        }
        self.target = None;
        self.view = None;
        self.focus = None;
        self.selected = 0;
        self.epoch = self.session.current();
        self.display();
    }
    fn pause(&mut self, reason: &str) {
        self.session.pause(reason);
        // Selecting an item may move focus before UIA returns. Revoke the view
        // immediately. Only the already authorized write's acknowledgement can
        // survive this transition, never a capture or a further operation.
        let settling = if reason == guard::LOST && self.work.as_ref().is_some_and(|job| job.write) {
            self.work.take()
        } else {
            None
        };
        self.clear();
        if let Some(job) = settling {
            thread::spawn(move || {
                let result = settle_write(job.result, Duration::from_secs(1));
                respond(job.reply, result);
            });
        }
    }
    fn launch(&mut self, intent: Intent, reply: Option<Sender>) {
        let Some(target) = self.target.clone() else {
            respond(reply, Err(STALE.into()));
            return;
        };
        let (tx, rx) = mpsc::channel();
        let session = self.session.clone();
        let epoch = self.epoch;
        let input = self.input;
        let expected = self.view.clone();
        let write = matches!(intent, Intent::Apply { .. } | Intent::Gesture(_));
        if let Ok(mut stamp) = self.session.injected.try_lock() {
            *stamp = None;
        } else {
            self.pause("COMPUTER_BUSY");
            respond(reply, Err("COMPUTER_BUSY".into()));
            return;
        }
        // UIA providers and PrintWindow can block. Never wait for them on
        // the native stop-window thread. A revoked worker cannot publish.
        thread::spawn(move || {
            unsafe {
                let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            }
            let mut result =
                automation::perform(&session, epoch, &target, input, expected.as_ref(), intent);
            if session.task.is_some() && matches!(result, Ok(Outcome::Applied)) {
                // Do not issue another input until a new, scoped capture has
                // succeeded. A failed read after an effect is not a failed write.
                result =
                    Ok(refresh(&session, epoch, &target, input)
                        .unwrap_or_else(Outcome::AppliedPaused));
            }
            let _ = tx.send(result);
        });
        self.work = Some(Flight {
            result: rx,
            reply,
            write,
            start: Instant::now(),
        });
        self.session
            .publish(epoch, json!({"phase":"reading"}), None);
        self.display();
    }
    fn request(&mut self, request: Pending) {
        if !self.session.valid(request.epoch)
            || request.epoch != self.epoch
            || self.work.is_some()
            || self.approval.is_some()
            || self
                .view
                .as_ref()
                .is_none_or(|view| request.params["version"] != view.version)
            || request.reply.is_closed()
        {
            respond(Some(request.reply), Err(STALE.into()));
            return;
        }
        let Some(view) = &self.view else {
            respond(Some(request.reply), Err(STALE.into()));
            return;
        };
        let reviewed = self.reviewed.take();
        if let Some(grant) = &reviewed
            && !request.review
            && (request.operation != grant.operation
                || request.action != grant.action
                || request.params != grant.params
                || grant.issued.elapsed() > Duration::from_secs(60))
        {
            self.pause("COMPUTER_REVOKED");
            respond(Some(request.reply), Err("COMPUTER_REVOKED".into()));
            return;
        }
        match intent(view, &request.action, &request.params) {
            Ok(action) if request.review => {
                self.propose(action, Some(request.reply));
                if let Some(prompt) = &mut self.approval {
                    prompt.review = Some(Review {
                        operation: request.operation,
                        action: request.action,
                        params: request.params,
                        issued: Instant::now(),
                    });
                }
            }
            Ok(Intent::Observe) => self.launch(Intent::Observe, Some(request.reply)),
            Ok(action)
                if self.session.task.is_some()
                    && (reviewed.is_some() || !self.requires_confirmation(&action, view)) =>
            {
                self.launch(action, Some(request.reply))
            }
            Ok(action) => self.propose(action, Some(request.reply)),
            Err(error) => respond(Some(request.reply), Err(error)),
        }
    }
    fn requires_confirmation(&self, intent: &Intent, view: &Observation) -> bool {
        match intent {
            Intent::Observe | Intent::Capture => false,
            Intent::Gesture(gesture) => self
                .target
                .as_ref()
                .is_none_or(|target| gesture.needs_review(target, view)),
            Intent::Apply { control, value, .. } => {
                guard::consequential(&control.label)
                    || guard::consequential(value)
                    || value.trim_start().starts_with(['=', '+', '-', '@'])
            }
        }
    }
    fn propose(&mut self, intent: Intent, reply: Option<Sender>) {
        self.approval = Some(Approval {
            intent,
            reply,
            review: None,
            start: Instant::now(),
        });
        self.session.publish(
            self.epoch,
            json!({"phase":"approval","target":self.target.as_ref().map(Target::value)}),
            None,
        );
        self.display();
    }
    fn click(&mut self, click: u16) -> Result<(), String> {
        match click {
            panel::STOP => self.session.stop(),
            panel::PAUSE => self.pause("USER_PAUSED"),
            panel::ACCEPT | panel::ALWAYS if matches!(self.opening, Some(Opening::Consent(_))) => {
                self.accept_app(click == panel::ALWAYS);
            }
            _ if self.session.task.is_some()
                && (self.target.is_none() || self.approval.is_none()) => {}
            panel::ACCEPT if self.target.is_none() => {
                let target = Target::choose()?;
                if !clean(&target.title) {
                    return Err(guard::BLOCKED.into());
                }
                self.target = Some(target);
                self.session
                    .publish(self.epoch, json!({"phase":"confirming"}), None);
                self.display();
            }
            _ if self.work.is_some() => {}
            panel::ACCEPT if self.approval.is_some() => {
                let proposal = self.approval.take().ok_or(STALE)?;
                if proposal.reply.as_ref().is_some_and(Sender::is_closed) {
                    return Err("COMPUTER_REVOKED".into());
                }
                if let Some(mut review) = proposal.review {
                    // The user reviewed a proposal only. Wait for the actual
                    // dispatch after the gateway rechecks admission and hooks.
                    let target = self.target.as_ref().ok_or(STALE)?;
                    let view = self.view.as_ref().ok_or(STALE)?;
                    review.issued = Instant::now();
                    self.session.publish(self.epoch, view.value(target), None);
                    let response = json!({"approved":true,"operationId":review.operation.to_string(),
                        "sessionId":self.session.id,"version":view.version});
                    self.reviewed = Some(review);
                    self.display();
                    respond(proposal.reply, Ok(response));
                } else {
                    self.launch(proposal.intent, proposal.reply);
                }
            }
            panel::ACCEPT if self.view.is_none() => {
                self.launch(
                    if self.session.capture {
                        Intent::Capture
                    } else {
                        Intent::Observe
                    },
                    None,
                );
            }
            _ if self.approval.is_some() || self.view.is_none() => {}
            panel::ACCEPT => {
                let choices = self.choices();
                let choice = choices.get(self.selected);
                if let (Some((control, action)), Some(view)) = (choice, &self.view) {
                    let command = intent(view, action, &json!({"controlId":control.id}))?;
                    self.propose(command, None);
                } else {
                    self.launch(Intent::Observe, None);
                }
            }
            panel::SHOT => self.propose(Intent::Capture, None),
            panel::NEXT => {
                self.selected = (self.selected + 1) % self.choices().len().max(1);
                self.display();
            }
            _ => {}
        }
        Ok(())
    }
    fn finish(&mut self) {
        let Some(job) = &self.work else {
            return;
        };
        let result = match job.result.try_recv() {
            Ok(value) => value,
            Err(mpsc::TryRecvError::Empty) if job.start.elapsed() < Duration::from_secs(12) => {
                return;
            }
            _ => Err(if job.write {
                "COMPUTER_RESULT_UNKNOWN"
            } else {
                "COMPUTER_PROVIDER_TIMEOUT"
            }
            .into()),
        };
        let Some(job) = self.work.take() else {
            return;
        };
        if !self.session.valid(self.epoch) || job.reply.as_ref().is_some_and(Sender::is_closed) {
            self.pause("COMPUTER_REVOKED");
            respond(job.reply, Err("COMPUTER_REVOKED".into()));
            return;
        }
        match result {
            Ok(Outcome::Read(view, image)) => {
                if let Some(target) = &self.target {
                    let mut result = view.value(target);
                    self.session.identify(&mut result);
                    if let Some(reply) = job.reply {
                        self.session.publish(self.epoch, result.clone(), None);
                        if let Some(image) = image {
                            result["capture"] = image;
                        }
                        respond(Some(reply), Ok(result));
                    } else {
                        self.session.publish(self.epoch, result, image);
                    }
                    self.view = Some(view);
                    self.selected = 0;
                    self.display();
                }
            }
            Ok(Outcome::Applied) => {
                // A successful action consumes the observation. Continuing
                // requires a fresh local observation, never a queued input.
                self.pause("ACTION_COMPLETED");
                respond(job.reply, Ok(json!({"phase":"paused","applied":true})));
            }
            Ok(Outcome::Updated(target, view, image, last)) => {
                if let Err(error) = automation::guarded(self.session, self.epoch, &target, last) {
                    self.pause(&error);
                    respond(
                        job.reply,
                        Ok(json!({"phase":"paused","applied":true,"reason":error})),
                    );
                    return;
                }
                let mut result = view.value(&target);
                self.session.identify(&mut result);
                self.input = last;
                self.pointer = guard::pointer();
                self.target = Some(target);
                self.focus = None;
                self.view = Some(view);
                self.session.publish(self.epoch, result.clone(), None);
                result["applied"] = json!(true);
                result["capture"] = image;
                respond(job.reply, Ok(result));
                self.display();
            }
            Ok(Outcome::AppliedPaused(reason)) => {
                self.pause(&reason);
                respond(
                    job.reply,
                    Ok(json!({"phase":"paused","applied":true,"reason":reason})),
                );
            }
            Err(error) => {
                self.pause(&error);
                respond(job.reply, Err(error));
            }
        }
    }
    fn validate(&mut self, local: Option<u32>) -> Result<(), String> {
        let last = guard::last_input()?;
        let pointer = guard::pointer();
        // While a proposal is frozen the user needs to move to the native
        // buttons. An unrelated click or key press still revokes that proposal.
        let moved = self.pointer.is_some() && pointer.is_some() && pointer != self.pointer;
        let approaching = self.approval.is_some() && moved;
        self.pointer = pointer;
        if let Some(target) = &self.target {
            if !target.focused() {
                return Err(guard::LOST.into());
            }
            if self.session.task.is_some() && self.work.as_ref().is_some_and(|job| job.write) {
                // During SendInput the system can have consumed the batch
                // before its timestamp is published. Never block the strip.
                if let Ok(stamp) = self.session.injected.try_lock() {
                    let observed = guard::last_input()?;
                    if self.input != observed && Some(observed) != *stamp {
                        return Err("COMPUTER_USER_TAKEOVER".into());
                    }
                }
                return Ok(());
            }
            // Accessibility tools can move the cursor without advancing
            // GetLastInputInfo. Cancel on that movement as well.
            if (self.view.is_some() || self.work.is_some())
                && (self.input != last || (self.session.task.is_some() && moved))
                && local != Some(last)
                && !approaching
            {
                return Err("COMPUTER_USER_TAKEOVER".into());
            }
            if self.checked.elapsed() >= Duration::from_millis(100) {
                target.verify()?;
                self.checked = Instant::now();
            }
            if let Some(view) = &self.view {
                if let Some((started, probe)) = &self.focus {
                    if started.elapsed() >= Duration::from_millis(350) {
                        match probe.try_recv() {
                            Ok(value) => {
                                value?;
                                self.focus = None;
                            }
                            Err(mpsc::TryRecvError::Empty)
                                if started.elapsed() < Duration::from_secs(2) => {}
                            _ => return Err(guard::BLOCKED.into()),
                        }
                    }
                } else {
                    let (tx, probe) = mpsc::channel();
                    let target = target.clone();
                    let expected = view.focus_id.clone();
                    thread::spawn(move || {
                        let _ = tx.send(automation::focus_check(&target, &expected));
                    });
                    self.focus = Some((Instant::now(), probe));
                }
            }
        }
        self.input = last;
        Ok(())
    }
}

pub(super) fn run(
    session: &Arc<Session>,
    rx: mpsc::Receiver<Pending>,
    ready: oneshot::Sender<Result<(), String>>,
) {
    unsafe {
        let _ = SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    }
    let panel = match Panel::open(session.english, session.task.is_some()) {
        Ok(panel) => panel,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    let mut state = State {
        session,
        panel,
        epoch: session.current(),
        target: None,
        view: None,
        approval: None,
        reviewed: None,
        work: None,
        selected: 0,
        input: 0,
        focus: None,
        checked: Instant::now(),
        opening: None,
        redirected: false,
        pointer: None,
        started: Instant::now(),
    };
    if session.task.is_some() {
        state.find_app();
    }
    state.display();
    if ready.send(Ok(())).is_err() {
        return;
    }
    while session.valid(session.current()) {
        let (click, local) = state.panel.poll();
        if click == panel::STOP {
            break;
        }
        if state.epoch != session.current() {
            state.clear();
            continue;
        }
        // A provider may change focus as a consequence of an approved action.
        // Consume a completed write before checking for that focus change.
        // No later command is authorized by it. Reads still require validation.
        if state.work.as_ref().is_some_and(|job| job.write) {
            state.finish();
            if state.work.is_none() {
                continue;
            }
        }
        if let Err(reason) = state.validate(local) {
            state.pause(&reason);
            continue;
        }
        if state.approval.as_ref().is_some_and(|job| {
            job.start.elapsed() > Duration::from_secs(60)
                || job.reply.as_ref().is_some_and(Sender::is_closed)
        }) {
            state.pause("COMPUTER_APPROVAL_TIMEOUT");
            continue;
        }
        if click != 0
            && let Err(error) = state.click(click)
        {
            state.pause(&error);
            continue;
        }
        if state.opening.is_some()
            && let Err(error) = state.open_step()
        {
            state.pause(&error);
            continue;
        }
        state.finish();
        while let Ok(request) = rx.try_recv() {
            state.request(request);
        }
        thread::sleep(Duration::from_millis(16));
    }
    session.stop();
    state.clear();
}

fn refresh(session: &Session, epoch: u64, target: &Target, before: u32) -> Result<Outcome, String> {
    thread::sleep(Duration::from_millis(160));
    let last = session
        .injected
        .lock()
        .map_err(|_| "COMPUTER_REVOKED")?
        .unwrap_or(before);
    let target = target.after_action()?;
    let Outcome::Read(view, Some(image)) =
        automation::perform(session, epoch, &target, last, None, Intent::Capture)?
    else {
        return Err("COMPUTER_CAPTURE_FAILED".into());
    };
    Ok(Outcome::Updated(target, view, image, last))
}

#[cfg(test)]
mod settlement_tests {
    use super::*;

    #[test]
    fn paused_write_needs_its_own_successful_acknowledgement() {
        let (tx, rx) = mpsc::channel();
        assert_eq!(
            settle_write(rx, Duration::ZERO).unwrap_err(),
            "COMPUTER_RESULT_UNKNOWN"
        );
        assert!(tx.send(Ok(Outcome::Applied)).is_err());

        let (tx, rx) = mpsc::channel();
        assert!(tx.send(Err("COMPUTER_REVOKED".into())).is_ok());
        assert_eq!(
            settle_write(rx, Duration::ZERO).unwrap_err(),
            "COMPUTER_REVOKED"
        );

        let (tx, rx) = mpsc::channel();
        assert!(tx.send(Ok(Outcome::Applied)).is_ok());
        assert_eq!(
            settle_write(rx, Duration::ZERO).unwrap(),
            json!({"phase":"paused","applied":true})
        );
    }
}
