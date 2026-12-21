// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::{Browser, Result, network};
use serde_json::{Value, json};
use std::{
    thread,
    time::{Duration, Instant},
};
use tokio::sync::watch;
use uuid::Uuid;

impl Browser {
    fn rpc(&self, method: &str, params: Value, cancel: &watch::Receiver<bool>) -> Result<Value> {
        self.connection.request(method, params, cancel)
    }
    pub fn navigate(
        &self,
        raw: &str,
        entry: Option<i64>,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value> {
        let target = network::validated(raw)?.to_string();
        let old = {
            let mut page = self.connection.page();
            page.authorize(Some(&target), false);
            page.generation
        };
        let request = match entry {
            Some(id) => self.rpc("Page.navigateToHistoryEntry", json!({"entryId":id}), cancel),
            None => self.rpc("Page.navigate", json!({"url":target}), cancel),
        };
        let result = request.and_then(|reply| {
            if reply["errorText"].is_string() || reply["isDownload"] == true {
                return Err("BROWSER_NAVIGATION_DENIED".into());
            }
            let deadline = Instant::now() + Duration::from_secs(12);
            loop {
                if *cancel.borrow() {
                    return Err("BROWSER_CANCELLED".into());
                }
                if !self.current() {
                    return Err("BROWSER_TARGET_GONE".into());
                }
                let generation = self.connection.page().generation;
                if generation != old {
                    if self.visible {
                        self.rpc("Page.bringToFront", json!({}), cancel)?;
                    }
                    loop {
                        let state = self.evaluate(generation, json!({"op":"ready"}), cancel)?;
                        if state["ready"] == true {
                            return Ok(self.snapshot());
                        }
                        if Instant::now() > deadline {
                            return Err("BROWSER_PAGE_UNAVAILABLE".into());
                        }
                        thread::sleep(Duration::from_millis(40));
                    }
                }
                if Instant::now() > deadline {
                    return Err("BROWSER_NAVIGATION_UNKNOWN".into());
                }
                thread::sleep(Duration::from_millis(35));
            }
        });
        self.connection.page().revoke();
        result
    }
    pub fn history(
        &self,
        action: &str,
        params: &Value,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value> {
        if action == "navigate" {
            return self.navigate(
                params["url"].as_str().ok_or("BROWSER_HTTP_URL_REQUIRED")?,
                None,
                cancel,
            );
        }
        let history = self.rpc("Page.getNavigationHistory", json!({}), cancel)?;
        let current = history["currentIndex"]
            .as_i64()
            .ok_or("BROWSER_NO_HISTORY")?;
        let index = current
            + match action {
                "back" => -1,
                "forward" => 1,
                _ => 0,
            };
        let entry = history["entries"]
            .as_array()
            .and_then(|items| items.get(index as usize))
            .ok_or("BROWSER_NO_HISTORY")?;
        let url = entry["url"]
            .as_str()
            .filter(|s| s.starts_with("http"))
            .ok_or("BROWSER_NO_HISTORY")?;
        self.navigate(
            url,
            if action == "reload" {
                None
            } else {
                entry["id"].as_i64()
            },
            cancel,
        )
    }

    pub(super) fn evaluate(
        &self,
        generation: u64,
        input: Value,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value> {
        self.check(generation)?;
        let (context, frame) = {
            let page = self.connection.page();
            (page.context, page.frame.clone())
        };
        let context = if let Some(id) = context {
            id
        } else {
            let world = self.rpc(
                "Page.createIsolatedWorld",
                json!({"frameId":frame,"worldName":"YuanZhou page reader"}),
                cancel,
            )?;
            let id = world["executionContextId"]
                .as_u64()
                .ok_or("BROWSER_STALE_PAGE")?;
            let mut page = self.connection.page();
            if page.generation != generation {
                return Err("BROWSER_STALE_PAGE".into());
            }
            page.context = Some(id);
            id
        };
        let expression = format!("({})({input})", include_str!("page.js"));
        let response = self.rpc(
            "Runtime.evaluate",
            json!({"expression":expression,"contextId":context,
            "returnByValue":true,"silent":true,"timeout":2500}),
            cancel,
        )?;
        self.check(generation)?;
        let value = &response["result"]["value"];
        if !value.is_object() {
            return Err("BROWSER_PAGE_UNAVAILABLE".into());
        }
        if let Some(error) = value["error"].as_str() {
            return Err(error.to_owned());
        }
        Ok(value.clone())
    }

    pub fn inspect(
        &self,
        generation: u64,
        params: &Value,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value> {
        let mut details=self.evaluate(generation,json!({
            "op":"inspect","batch":Uuid::new_v4().to_string(),"offset":params["offset"].as_u64().unwrap_or(0),
            "limit":params["limit"].as_u64().unwrap_or(12000).clamp(1,32000)
        }),cancel)?;
        if let Some(elements) = details["elements"].as_array_mut() {
            for el in elements {
                let href = el["href"].as_str().and_then(network::public_url);
                el["href"] = json!(href);
            }
        }
        let mut output = self.snapshot();
        output["page"] = details;
        output["untrusted"] = json!(true);
        output["retrievedAt"] = json!(super::now());
        Ok(output)
    }
    pub fn interact(
        &self,
        action: &str,
        generation: u64,
        params: &Value,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value> {
        if action == "scroll" {
            let position=self.evaluate(generation,json!({"op":"scroll","dx":params["dx"].as_i64().unwrap_or(0),"dy":params["dy"].as_i64().unwrap_or(0)}),cancel)?;
            let mut result = self.snapshot();
            result["position"] = position;
            return Ok(result);
        }
        let reference = params["ref"].as_str().ok_or("BROWSER_STALE_ELEMENT")?;
        let point = self.evaluate(generation, json!({"op":action,"ref":reference}), cancel)?;
        self.check(generation)?;
        if action == "fill" {
            let text = params["text"].as_str().ok_or("BROWSER_TEXT_REQUIRED")?;
            self.rpc("Input.insertText", json!({"text":text}), cancel)?;
            return Ok(self.snapshot());
        }
        let submit = point["submit"] == true;
        if submit && params["allowSubmit"] != true {
            return Err("BROWSER_SUBMIT_CONFIRM_REQUIRED".into());
        }
        let url = point["url"].as_str();
        if let Some(target) = url {
            network::validated(target)?;
            if point["blank"] == true && !submit {
                return self.navigate(target, None, cancel);
            }
        }
        self.connection.page().authorize(url, submit);
        let result = (|| {
            if point["domActivation"] == true {
                let activated = self.evaluate(
                    generation,
                    json!({"op":"activate","ref":reference,"url":url,"submit":submit}),
                    cancel,
                );
                if let Err(err) = activated {
                    if err != "BROWSER_STALE_PAGE" || url.is_none() {
                        return Err(err);
                    }
                }
                thread::sleep(Duration::from_millis(200));
                return Ok(self.snapshot());
            }
            for (event, buttons) in [("mouseMoved", 0), ("mousePressed", 1), ("mouseReleased", 0)] {
                self.check(generation)?;
                self.rpc(
                    "Input.dispatchMouseEvent",
                    json!({"type":event,"button":if event=="mouseMoved" {"none"} else {"left"},
                    "buttons":buttons,"clickCount":if event=="mouseMoved" {0} else {1},
                    "x":point["x"],"y":point["y"]}),
                    cancel,
                )?;
            }
            thread::sleep(Duration::from_millis(200));
            Ok(self.snapshot())
        })();
        self.connection.page().revoke();
        result
    }
    pub fn takeover(&self, cancel: &watch::Receiver<bool>) -> Result<Value> {
        if !self.visible {
            return Err("BROWSER_VISIBLE_REQUIRED".into());
        }
        self.rpc("Page.bringToFront", json!({}), cancel)?;
        {
            let mut page = self.connection.page();
            page.paused = true;
            page.generation += 1;
            page.context = None;
            page.revoke();
        }
        self.capture.lock().unwrap().take();
        self.rpc("Fetch.disable", json!({}), cancel)?;
        self.rpc(
            "Page.setInterceptFileChooserDialog",
            json!({"enabled":false}),
            cancel,
        )?;
        Ok(self.snapshot())
    }
    pub fn resume(&self, generation: u64, cancel: &watch::Receiver<bool>) -> Result<Value> {
        {
            let page = self.connection.page();
            if !page.paused || page.generation != generation {
                return Err("BROWSER_STALE_PAGE".into());
            }
        }
        self.connection.guard_network(cancel)?;
        let tree = self.rpc("Page.getFrameTree", json!({}), cancel)?;
        let frame = &tree["frameTree"]["frame"];
        let url = network::validated(frame["url"].as_str().ok_or("BROWSER_TARGET_GONE")?)?;
        {
            let mut page = self.connection.page();
            page.frame = frame["id"]
                .as_str()
                .ok_or("BROWSER_TARGET_GONE")?
                .to_owned();
            page.paused = false;
            page.advance(url.as_str());
        }
        Ok(self.snapshot())
    }
}
