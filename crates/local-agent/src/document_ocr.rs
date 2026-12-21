// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Explicit, local recognition of a PDF page or an image preview.
//! No file paths, command lines, remote services or persistent caches.
use serde_json::Value;
use tokio::sync::watch;

#[cfg(not(windows))]
pub(super) fn languages() -> Vec<String> {
    Vec::new()
}
#[cfg(not(windows))]
pub(super) fn recognize(_: &Value, _: &str, _: &watch::Receiver<bool>) -> Result<Value, String> {
    Err("OCR_UNAVAILABLE".into())
}

#[cfg(not(windows))]
pub(super) fn recognize_bitmap(
    _: &image::DynamicImage,
    _: &str,
    _: &watch::Receiver<bool>,
) -> Result<Value, String> {
    Err("OCR_UNAVAILABLE".into())
}

#[cfg(windows)]
pub(super) use native::{languages, recognize, recognize_bitmap};

#[cfg(windows)]
mod native {
    use super::*;
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::time::{Duration, Instant};
    use windows::{
        Globalization::Language,
        Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap},
        Media::Ocr::OcrEngine,
        Storage::Streams::DataWriter,
    };
    use windows_future::AsyncStatus;

    fn installed() -> windows::core::Result<Vec<(String, Language)>> {
        let mut languages = Vec::new();
        for lang in OcrEngine::AvailableRecognizerLanguages()? {
            languages.push((lang.LanguageTag()?.to_string(), lang));
        }
        Ok(languages)
    }

    pub(crate) fn languages() -> Vec<String> {
        installed()
            .unwrap_or_default()
            .into_iter()
            .map(|(tag, _)| tag)
            .collect()
    }
    fn failed(_: windows::core::Error) -> String {
        "OCR_FAILED".into()
    }

    pub(crate) fn recognize(
        row: &Value,
        requested: &str,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value, String> {
        // Only decode the internally generated PNG. Never accept an image supplied by the caller.
        let data = row["preview"]["data"]
            .as_str()
            .ok_or("OCR_IMAGE_REQUIRED")?;
        let bytes = STANDARD.decode(data).map_err(|_| "OCR_FAILED")?;
        let image = image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
            .map_err(|_| "OCR_FAILED")?;
        recognize_bitmap(&image, requested, cancel)
    }

    pub(crate) fn recognize_bitmap(
        image: &image::DynamicImage,
        requested: &str,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value, String> {
        if *cancel.borrow() {
            return Err("DOCUMENT_CANCELLED".into());
        }
        let langs = installed().map_err(|_| "OCR_UNAVAILABLE")?;
        if langs.is_empty() {
            return Err("OCR_UNAVAILABLE".into());
        }
        let engine = if requested == "auto" {
            OcrEngine::TryCreateFromUserProfileLanguages()
                .or_else(|_| OcrEngine::TryCreateFromLanguage(&langs[0].1))
        } else {
            let (_, lang) = langs
                .iter()
                .find(|(tag, _)| tag.eq_ignore_ascii_case(requested))
                .ok_or("OCR_LANGUAGE_UNAVAILABLE")?;
            OcrEngine::TryCreateFromLanguage(lang)
        }
        .map_err(|_| "OCR_LANGUAGE_UNAVAILABLE")?;
        let tag = engine
            .RecognizerLanguage()
            .map_err(failed)?
            .LanguageTag()
            .map_err(failed)?
            .to_string();
        let limit = OcrEngine::MaxImageDimension().map_err(failed)?;
        if image.width().max(image.height()) > limit {
            return Err("OCR_IMAGE_TOO_LARGE".into());
        }
        let mut image = image.to_rgba8();
        // Flatten transparent pixels against white, then write an opaque BGRA8 buffer.
        for pixel in image.pixels_mut() {
            let a = pixel[3] as u16;
            for channel in &mut pixel.0[..3] {
                *channel = (255 - (255 - *channel as u16) * a / 255) as u8;
            }
            pixel.0.swap(0, 2);
            pixel[3] = 255;
        }
        let writer = DataWriter::new().map_err(failed)?;
        writer.WriteBytes(image.as_raw()).map_err(failed)?;
        let buffer = writer.DetachBuffer().map_err(failed)?;
        let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
            &buffer,
            BitmapPixelFormat::Bgra8,
            image.width() as i32,
            image.height() as i32,
        )
        .map_err(failed)?;
        let task = engine.RecognizeAsync(&bitmap).map_err(failed)?;
        let started = Instant::now();
        while task.Status().map_err(failed)? == AsyncStatus::Started {
            if *cancel.borrow() || started.elapsed() > Duration::from_secs(30) {
                let _ = task.Cancel();
                return Err(if *cancel.borrow() {
                    "DOCUMENT_CANCELLED"
                } else {
                    "OCR_TIMEOUT"
                }
                .into());
            }
            std::thread::sleep(Duration::from_millis(15));
        }
        let result = task.GetResults().map_err(failed)?;
        let mut lines = Vec::new();
        for line in result.Lines().map_err(failed)? {
            lines.push(line.Text().map_err(failed)?.to_string());
        }
        if *cancel.borrow() {
            return Err("DOCUMENT_CANCELLED".into());
        }
        Ok(
            serde_json::json!({"engine":"windows","language":tag,"text":lines.join("\n"),"untrusted":true}),
        )
    }
}
