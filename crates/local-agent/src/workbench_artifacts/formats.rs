// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Formats stay on the client. Never evaluate macros, formulas, web content or
//! external links while generating, editing or previewing a local artifact.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use office_oxide::{
    docx::write::DocxWriter,
    edit::EditableDocument,
    pptx::write::PptxWriter,
    xlsx::{
        edit::CellValue,
        write::{CellData, CellStyle, XlsxWriter},
    },
};
use std::io::{Read, Seek, SeekFrom};

const BAD: &str = "ARTIFACT_INVALID_CONTENT";
const UNSUPPORTED: &str = "ARTIFACT_FORMAT_UNSUPPORTED";
const SECTION: &str = "DOCUMENT_SECTION_INVALID";
const CHUNK: usize = 64 * 1024;

fn text(ext: &str) -> bool {
    matches!(
        ext,
        "txt"
            | "md"
            | "markdown"
            | "rst"
            | "html"
            | "htm"
            | "svg"
            | "csv"
            | "tsv"
            | "json"
            | "xml"
            | "yaml"
            | "yml"
            | "css"
            | "log"
    )
}
fn document(ext: &str) -> bool {
    matches!(
        ext,
        "pdf" | "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx"
    )
}
fn image(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "webp" | "gif")
}
pub(super) fn format(name: &str) -> Result<String> {
    if name.is_empty()
        || name.contains(['/', '\\', ':', '\0', '\n', '\r'])
        || name.trim() != name
        || name
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
    {
        return Err("ARTIFACT_INVALID_NAME".into());
    }
    let ext = Path::new(name)
        .extension()
        .and_then(|s| s.to_str())
        .ok_or(UNSUPPORTED)?
        .to_ascii_lowercase();
    if text(&ext)
        || document(&ext)
        || image(&ext)
        || matches!(
            ext.as_str(),
            "mp3" | "wav" | "aac" | "m4a" | "ogg" | "flac" | "mp4" | "webm" | "mov" | "mkv" | "avi"
        )
    {
        Ok(ext)
    } else {
        Err(UNSUPPORTED.into())
    }
}

pub(super) fn editable(ext: &str) -> &'static str {
    match ext {
        "docx" | "pptx" => "replace",
        "xlsx" => "cell",
        "pdf" => "pages",
        _ if text(ext) => "text",
        _ => "external",
    }
}
fn office_error(error: impl std::fmt::Display) -> String {
    let message = error.to_string().to_ascii_lowercase();
    if message.contains("password") || message.contains("encrypt") {
        "DOCUMENT_PASSWORD_REQUIRED".into()
    } else {
        "ARTIFACT_OFFICE_FAILED".into()
    }
}
fn valid_xml(value: &str) -> bool {
    !value.chars().any(
        |c| matches!(c,'\0'..='\u{8}'|'\u{b}'|'\u{c}'|'\u{e}'..='\u{1f}'|'\u{fffe}'|'\u{ffff}'),
    )
}
fn body(p: &Value) -> Result<&str> {
    p["content"]
        .as_str()
        .filter(|v| !v.contains('\0'))
        .ok_or_else(|| BAD.into())
}
fn datum(value: &Value) -> Result<CellData> {
    Ok(match value {
        Value::Null => CellData::Empty,
        Value::String(s) if valid_xml(s) => CellData::String(s.clone()),
        Value::Number(n) => CellData::Number(n.as_f64().ok_or(BAD)?),
        Value::Bool(b) => CellData::Boolean(*b),
        _ => return Err(BAD.into()),
    })
}
fn sheet(
    writer: &mut XlsxWriter,
    name: &str,
    rows: &[Value],
    cancel: &watch::Receiver<bool>,
) -> Result<()> {
    if name.trim().is_empty()
        || name.chars().count() > 31
        || !valid_xml(name)
        || name.contains(['/', '\\', '?', '*', ':', '[', ']'])
        || name.starts_with('\'')
        || name.ends_with('\'')
    {
        return Err("ARTIFACT_SHEET_INVALID".into());
    }
    let mut table = writer.add_sheet(name);
    let header = CellStyle::new()
        .bold()
        .font_color("FFFFFF")
        .background("22594F");
    let mut widths = Vec::new();
    for (row, values) in rows.iter().enumerate() {
        check(cancel)?;
        let cells = values.as_array().ok_or(BAD)?;
        if row >= 1_048_576 || cells.len() > 16_384 {
            return Err("ARTIFACT_SHEET_INVALID".into());
        }
        for (col, value) in cells.iter().enumerate() {
            if widths.len() <= col {
                widths.push(10.0f64);
            }
            let len = value
                .as_str()
                .map(|s| {
                    s.chars()
                        .map(|c| if c.is_ascii() { 1 } else { 2 })
                        .sum::<usize>()
                })
                .unwrap_or(10);
            widths[col] = widths[col].max((len + 3).min(48) as f64);
            let cell = datum(value)?;
            // A string starting with '=' stays a string, even if a source
            // document supplied the text. Formula evaluation is never implied.
            if row == 0 {
                table.set_cell_styled(row, col, cell, header.clone());
            } else {
                table.set_cell(row, col, cell);
            }
        }
    }
    for (index, width) in widths.into_iter().enumerate() {
        table.set_column_width(index, width);
    }
    Ok(())
}

pub(super) fn generate(
    destination: &Path,
    ext: &str,
    p: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<()> {
    check(cancel)?;
    if text(ext) {
        let content = body(p)?;
        if ext == "json" && serde_json::from_str::<Value>(content).is_err() {
            return Err(BAD.into());
        }
        return fs::write(destination, content).map_err(io);
    }
    let content = if ext == "xlsx" && p["sheets"].is_array() {
        ""
    } else {
        body(p)?
    };
    if !valid_xml(content) {
        return Err(BAD.into());
    }
    match ext {
        "docx" => {
            let mut doc = DocxWriter::new();
            for line in content.lines() {
                check(cancel)?;
                if let Some(text) = line.strip_prefix("# ") {
                    doc.add_heading(text, 1);
                } else if let Some(text) = line.strip_prefix("## ") {
                    doc.add_heading(text, 2);
                } else if let Some(text) = line.strip_prefix("### ") {
                    doc.add_heading(text, 3);
                } else {
                    doc.add_paragraph(line);
                }
            }
            doc.save(destination).map_err(office_error)?;
        }
        "pptx" => {
            let mut deck = PptxWriter::new();
            let plain = content.replace("\r\n", "\n");
            for slide in plain.split("\n---\n") {
                check(cancel)?;
                let mut lines = slide.trim().lines();
                let title = lines.next().ok_or(BAD)?.trim_start_matches("# ");
                let page = deck.add_slide();
                page.set_title(title);
                for line in lines {
                    page.add_text(line);
                }
            }
            deck.save(destination).map_err(office_error)?;
        }
        "xlsx" => {
            let mut workbook = XlsxWriter::new();
            if let Some(tables) = p["sheets"].as_array() {
                if tables.is_empty() {
                    return Err(BAD.into());
                }
                let mut names = std::collections::HashSet::new();
                for table in tables {
                    let name = required(table, "name")?;
                    if !names.insert(name.to_lowercase()) {
                        return Err("ARTIFACT_SHEET_INVALID".into());
                    }
                    sheet(
                        &mut workbook,
                        name,
                        table["rows"].as_array().ok_or(BAD)?,
                        cancel,
                    )?;
                }
            } else {
                let rows = content
                    .lines()
                    .map(|line| json!(line.split('\t').collect::<Vec<_>>()))
                    .collect::<Vec<_>>();
                sheet(&mut workbook, "Sheet1", &rows, cancel)?;
            }
            workbook.save(destination).map_err(office_error)?;
        }
        _ => return Err(UNSUPPORTED.into()),
    }
    // Verify the generated package using the independent read path before
    // adding it to history. The UI can retry export without regenerating it.
    check(cancel)?;
    office_oxide::Document::open(destination).map_err(office_error)?;
    Ok(())
}

pub(super) fn range(p: &Value) -> Result<(u64, u64)> {
    let first = p["startSection"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or(SECTION)?;
    let last = p["endSection"]
        .as_u64()
        .filter(|n| *n >= first)
        .ok_or(SECTION)?;
    Ok((first, last))
}
pub(super) fn edit(
    source: &Path,
    destination: &Path,
    ext: &str,
    p: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
    match editable(ext) {
        "text" => {
            generate(destination, ext, p, cancel)?;
            Ok(json!({"kind":"edit"}))
        }
        "pages" => {
            let (first, last) = range(p)?;
            crate::documents::extract_pdf(source, destination, first, last, cancel)?;
            Ok(json!({"kind":"pages","startSection":first,"endSection":last}))
        }
        "replace" | "cell" => {
            let mut doc = EditableDocument::open(source).map_err(office_error)?;
            let operation = if ext == "xlsx" {
                let sheet = p["sheet"].as_u64().filter(|n| *n > 0).ok_or(SECTION)?;
                let cell = required(p, "cell")?.to_ascii_uppercase();
                let index = cell.bytes().take_while(|b| b.is_ascii_uppercase()).count();
                let column = cell
                    .as_bytes()
                    .iter()
                    .take(index.min(4))
                    .fold(0usize, |n, b| n * 26 + usize::from(*b - b'A' + 1));
                let row = cell[index..].parse::<usize>().ok();
                if !(1..=16384).contains(&column)
                    || row.is_none_or(|r| r == 0 || r > 1048576)
                    || cell[index..].starts_with(['0', '+'])
                {
                    return Err("ARTIFACT_CELL_INVALID".into());
                }
                let value = match datum(p.get("value").ok_or(BAD)?)? {
                    CellData::String(s) => CellValue::String(s),
                    CellData::Empty => CellValue::Empty,
                    CellData::Number(n) => CellValue::Number(n),
                    CellData::Boolean(b) => CellValue::Boolean(b),
                    _ => return Err(BAD.into()),
                };
                doc.set_cell((sheet - 1) as usize, &cell, value)
                    .map_err(office_error)?;
                json!({"kind":"cell","sheet":sheet,"cell":cell})
            } else {
                let find = required(p, "find")?;
                let replace = p["replace"].as_str().filter(|v| valid_xml(v)).ok_or(BAD)?;
                let count = doc.replace_text(find, replace).map_err(office_error)?;
                if count == 0 {
                    return Err("ARTIFACT_TEXT_NOT_FOUND".into());
                }
                json!({"kind":"replace","count":count})
            };
            check(cancel)?;
            doc.save(destination).map_err(office_error)?;
            office_oxide::Document::open(destination).map_err(office_error)?;
            Ok(operation)
        }
        _ => Err(UNSUPPORTED.into()),
    }
}

fn text_page(path: &Path, offset: u64) -> Result<Value> {
    let mut file = fs::File::open(path).map_err(io)?;
    let total = file.metadata().map_err(io)?.len();
    if offset > total {
        return Err("DOCUMENT_OFFSET_INVALID".into());
    }
    file.seek(SeekFrom::Start(offset)).map_err(io)?;
    let mut bytes = Vec::new();
    file.take(CHUNK as u64)
        .read_to_end(&mut bytes)
        .map_err(io)?;
    if bytes.contains(&0) {
        return Err("ENCODING_UNSUPPORTED".into());
    }
    let content = match std::str::from_utf8(&bytes) {
        Ok(text) => text,
        Err(e)
            if e.error_len().is_none()
                && offset + (bytes.len() as u64) < total
                && e.valid_up_to() > 0 =>
        {
            std::str::from_utf8(&bytes[..e.valid_up_to()]).map_err(|_| "ENCODING_UNSUPPORTED")?
        }
        _ => return Err("ENCODING_UNSUPPORTED".into()),
    };
    let end = offset + content.len() as u64;
    Ok(
        json!({"content":content,"representation":"text","nextOffset":end,"offset":offset,
        "contentBytes":total,"truncated":end<total,"section":1,"sections":1,"sectionKind":"file"}),
    )
}

pub(super) fn read(
    path: &Path,
    meta: &Value,
    p: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
    let ext = required(meta, "format")?;
    let section = p
        .get("section")
        .map(|n| n.as_u64().filter(|s| *s > 0).ok_or(SECTION))
        .transpose()?
        .unwrap_or(1);
    let offset = p
        .get("offset")
        .map(|n| n.as_u64().ok_or("DOCUMENT_OFFSET_INVALID"))
        .transpose()?
        .unwrap_or(0);
    if !document(ext) && section != 1 {
        return Err(SECTION.into());
    }
    let ocr = p
        .get("ocrLanguage")
        .map(|v| v.as_str().ok_or("OCR_LANGUAGE_UNAVAILABLE"))
        .transpose()?;
    if ocr.is_some() && (offset != 0 || !(ext == "pdf" || image(ext))) {
        return Err("OCR_IMAGE_REQUIRED".into());
    }
    let mut row = if document(ext) {
        crate::documents::preview(
            path,
            &json!({"section":section,"offset":offset,"render":ocr.is_some()||(p["render"]==true&&offset==0)}),
            cancel,
        )?
    } else if text(ext) {
        text_page(path, offset)?
    } else if image(ext) {
        let decoded = crate::attachments::decode(&fs::read(path).map_err(io)?)?;
        let pixel_width = decoded.width();
        let pixel_height = decoded.height();
        let image = if pixel_width > 1440 || pixel_height > 1920 {
            decoded.thumbnail(1440, 1920)
        } else {
            decoded
        };
        let mut bytes = std::io::Cursor::new(Vec::new());
        image
            .write_to(&mut bytes, image::ImageFormat::Png)
            .map_err(|_| "ARTIFACT_IMAGE_FAILED")?;
        json!({"representation":"thumbnail","section":1,"sections":1,"sectionKind":"file","preview":{
            "mime":"image/png","data":STANDARD.encode(bytes.into_inner()),"width":image.width(),"height":image.height(),
            "pixelWidth":pixel_width,"pixelHeight":pixel_height}})
    } else {
        json!({"representation":"external","section":1,"sections":1,"sectionKind":"file"})
    };
    check(cancel)?;
    if outputs::file_hash(path)? != meta["sha256"] {
        return Err("ARTIFACT_CONTENT_CHANGED".into());
    }
    if row["preview"].is_object() {
        row["ocrLanguages"] = json!(crate::document_ocr::languages());
        if let Some(lang) = ocr {
            row["ocr"] = crate::document_ocr::recognize(&row, lang, cancel)?;
        }
    }
    row["artifact"] = meta.clone();
    row["revision"] = meta["revision"].clone();
    row["untrusted"] = json!(true);
    row["source"] = json!("client");
    Ok(row)
}

// Derive a new Markdown/text document or a true PDF page range from a pinned
// revision. Explicit OCR is accounted for separately from embedded text.
pub(super) fn extract(
    source: &Path,
    destination: &Path,
    meta: &Value,
    ext: &str,
    p: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
    let (first, last) = range(p)?;
    let from = required(meta, "format")?;
    if !document(from) {
        return Err(UNSUPPORTED.into());
    }
    let mut unread = Vec::new();
    let mut recognized = Vec::new();
    let ocr = p
        .get("ocrLanguage")
        .map(|v| v.as_str().ok_or("OCR_LANGUAGE_UNAVAILABLE"))
        .transpose()?;
    if ocr.is_some() && (from != "pdf" || ext == "pdf") {
        return Err(UNSUPPORTED.into());
    }
    if ext == "pdf" && from == "pdf" {
        crate::documents::extract_pdf(source, destination, first, last, cancel)?;
    } else if matches!(ext, "txt" | "md" | "docx") {
        let mut content = String::new();
        let mut any = false;
        for section in first..=last {
            check(cancel)?;
            let mut offset = 0;
            loop {
                let part = crate::documents::preview(
                    source,
                    &json!({"section":section,"offset":offset,"textOnly":ocr.is_none()}),
                    cancel,
                )?;
                if part["sections"].as_u64().is_none_or(|n| last > n) {
                    return Err(SECTION.into());
                }
                if offset == 0 {
                    let kind = part["sectionKind"].as_str().unwrap_or("section");
                    let title = part["title"].as_str().unwrap_or("");
                    content.push_str(&format!("## {kind} {section} {title}\n\n"));
                }
                if part["scanned"] == true {
                    // Request pixels only for image-only pages. Never substitute OCR for native text.
                    let result = ocr
                        .map(|lang| crate::document_ocr::recognize(&part, lang, cancel))
                        .transpose()?;
                    if let Some(result) =
                        result.filter(|r| r["text"].as_str().is_some_and(|t| !t.trim().is_empty()))
                    {
                        any = true;
                        let language = result["language"].as_str().ok_or(BAD)?;
                        recognized.push(json!({"section":section,"language":language,"engine":result["engine"]}));
                        content.push_str(&format!("[OCR · {language}]\n\n"));
                        content.push_str(result["text"].as_str().ok_or(BAD)?);
                    } else {
                        unread.push(section);
                        content.push_str("[Image-only page. Text unavailable.]");
                    }
                } else {
                    let value = part["content"].as_str().ok_or(BAD)?;
                    any |= !value.trim().is_empty();
                    content.push_str(value);
                }
                if part["truncated"] != true {
                    break;
                }
                offset = part["nextOffset"]
                    .as_u64()
                    .filter(|n| *n > offset)
                    .ok_or("DOCUMENT_OFFSET_INVALID")?;
            }
            content.push_str("\n\n");
        }
        if !any {
            return Err("ARTIFACT_TEXT_UNAVAILABLE".into());
        }
        generate(destination, ext, &json!({"content":content}), cancel)?;
    } else {
        return Err(UNSUPPORTED.into());
    }
    Ok(
        json!({"kind":"extract","artifactId":meta["artifactId"],"revision":meta["revision"],"name":meta["name"],
        "startSection":first,"endSection":last,"unreadSections":unread,"ocrSections":recognized}),
    )
}
