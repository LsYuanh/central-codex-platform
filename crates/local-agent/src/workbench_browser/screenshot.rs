// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::{Browser, Result};
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageFormat, Rgb, RgbImage};
use serde_json::{Value, json};
use std::{
    io::{Cursor, Write},
    path::Path,
};
use tokio::sync::watch;
use uuid::Uuid;

pub(super) struct Capture {
    id: String,
    captured_at: u64,
    generation: u64,
    version: u64,
    // Retain only the most recent encoded image in this live session.
    bytes: Vec<u8>,
    notes: Vec<Value>,
}
fn coordinate(mark: &Value, key: &str) -> Result<f64> {
    mark[key]
        .as_f64()
        .filter(|v| v.is_finite() && (0.0..=1.0).contains(v))
        .ok_or_else(|| "BROWSER_INVALID_ANNOTATION".into())
}
fn annotate(image: &mut RgbImage, mark: &Value) -> Result<Value> {
    let (x, y, w, h) = (
        coordinate(mark, "x")?,
        coordinate(mark, "y")?,
        coordinate(mark, "width")?,
        coordinate(mark, "height")?,
    );
    if w == 0.0 || h == 0.0 || x + w > 1.000001 || y + h > 1.000001 {
        return Err("BROWSER_INVALID_ANNOTATION".into());
    }
    let label = mark["label"]
        .as_str()
        .unwrap_or("")
        .trim()
        .chars()
        .take(240)
        .collect::<String>();
    let pixel =
        |value: f64, max: u32| ((value * max as f64).round() as u32).min(max.saturating_sub(1));
    let (left, top, right, bottom) = (
        pixel(x, image.width()),
        pixel(y, image.height()),
        pixel(x + w, image.width()),
        pixel(y + h, image.height()),
    );
    for inset in 0..3u32 {
        if left + inset > right.saturating_sub(inset) || top + inset > bottom.saturating_sub(inset)
        {
            break;
        }
        let color = if inset == 0 {
            Rgb([255, 255, 255])
        } else {
            Rgb([209, 36, 85])
        };
        for col in left + inset..=right - inset {
            image.put_pixel(col, top + inset, color);
            image.put_pixel(col, bottom - inset, color);
        }
        for row in top + inset..=bottom - inset {
            image.put_pixel(left + inset, row, color);
            image.put_pixel(right - inset, row, color);
        }
    }
    Ok(json!({"x":x,"y":y,"width":w,"height":h,"label":label}))
}

impl Browser {
    pub(super) fn image(
        &self,
        root: &Path,
        action: &str,
        generation: u64,
        params: &Value,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value> {
        let mut capture = if action == "capture" {
            let safety = self.evaluate(generation, json!({"op":"safe"}), cancel)?;
            if safety["sensitive"] != false {
                return Err("BROWSER_MANUAL_LOGIN_REQUIRED".into());
            }
            let response = self.connection.request(
                "Page.captureScreenshot",
                json!({"format":"png","captureBeyondViewport":false}),
                cancel,
            )?;
            let bytes = STANDARD
                .decode(
                    response["data"]
                        .as_str()
                        .ok_or("BROWSER_SCREENSHOT_FAILED")?,
                )
                .map_err(|_| "BROWSER_SCREENSHOT_FAILED")?;
            Capture {
                id: Uuid::new_v4().to_string(),
                captured_at: super::now(),
                generation,
                version: 1,
                bytes,
                notes: Vec::new(),
            }
        } else {
            let state = self.capture.lock().unwrap();
            let old = state
                .as_ref()
                .filter(|previous| {
                    previous.generation == generation
                        && params["captureId"] == previous.id
                        && params["version"] == previous.version
                })
                .ok_or("BROWSER_STALE_CAPTURE")?;
            Capture {
                id: old.id.clone(),
                captured_at: old.captured_at,
                generation,
                version: old.version,
                bytes: old.bytes.clone(),
                notes: old.notes.clone(),
            }
        };
        let decoded = image::load_from_memory_with_format(&capture.bytes, ImageFormat::Png)
            .map_err(|_| "BROWSER_SCREENSHOT_FAILED")?;
        let (width, height) = (decoded.width(), decoded.height());
        if action == "annotate" && params["marks"].is_array() {
            let mut canvas = decoded.to_rgb8();
            for mark in params["marks"].as_array().unwrap() {
                capture.notes.push(annotate(&mut canvas, mark)?);
            }
            let mut encoded = Cursor::new(Vec::new());
            canvas
                .write_to(&mut encoded, ImageFormat::Png)
                .map_err(|_| "BROWSER_SCREENSHOT_FAILED")?;
            capture.bytes = encoded.into_inner();
            capture.version += 1;
        }
        self.check(generation)?;
        if *cancel.borrow() {
            return Err("BROWSER_CANCELLED".into());
        }
        let mut result = self.snapshot();
        if let Some(raw) = params["savePath"].as_str() {
            crate::outputs::validate_path(raw)?;
            let destination = root.join(raw);
            let parent = destination.parent().ok_or("BROWSER_SAVE_PATH_REQUIRED")?;
            let mut temporary =
                tempfile::NamedTempFile::new_in(parent).map_err(|_| "BROWSER_SAVE_FAILED")?;
            temporary
                .write_all(&capture.bytes)
                .and_then(|_| temporary.as_file().sync_all())
                .map_err(|_| "BROWSER_SAVE_FAILED")?;
            self.check(generation)?;
            if *cancel.borrow() {
                return Err("BROWSER_CANCELLED".into());
            }
            temporary.persist_noclobber(&destination).map_err(|error| {
                if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                    "BROWSER_DESTINATION_EXISTS"
                } else {
                    "BROWSER_SAVE_FAILED"
                }
            })?;
            result["path"] = json!(crate::outputs::display_path(&destination));
        }
        result["capture"] = json!({"id":capture.id,"version":capture.version,"mimeType":"image/png",
            "dataBase64":STANDARD.encode(&capture.bytes),"width":width,"height":height,"marks":capture.notes,"capturedAt":capture.captured_at});
        *self.capture.lock().unwrap() = Some(capture);
        Ok(result)
    }
}
