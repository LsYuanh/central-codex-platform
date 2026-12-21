// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Explicit local network requests run without browser cookies, inherited
//! credentials, automatic redirects or provider-side search assumptions.
use super::Result;
use scraper::{Html, Selector};
use serde_json::{Value, json};
use std::{collections::HashSet, path::Path, time::Duration};
use tokio::{io::AsyncWriteExt, sync::watch};
use url::Url;

fn http(raw: &str) -> Option<Url> {
    let url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.host().is_none()
    {
        return None;
    }
    Some(url)
}
fn secret_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    matches!(
        key.as_str(),
        "code"
            | "key"
            | "sid"
            | "session"
            | "session_id"
            | "session-id"
            | "sessionid"
            | "state"
            | "jwt"
            | "ticket"
            | "sig"
            | "signature"
            | "access_key"
            | "access-key"
            | "accesskey"
            | "nonce"
            | "assertion"
            | "samlresponse"
    ) || [
        "token",
        "auth",
        "password",
        "credential",
        "secret",
        "api_key",
        "api-key",
        "apikey",
    ]
    .iter()
    .any(|part| key.contains(part))
}
pub fn validated(raw: &str) -> Result<Url> {
    let url = http(raw).ok_or("BROWSER_HTTP_URL_REQUIRED")?;
    if url.query_pairs().any(|(key, _)| secret_key(&key))
        || url.fragment().is_some_and(|hash| {
            // OAuth responses may use fragments or an SPA route containing
            // a second query string. Validate decoded keys in both cases.
            hash.contains('=')
                && hash.split('?').any(|part| {
                    url::form_urlencoded::parse(part.as_bytes()).any(|(key, _)| secret_key(&key))
                })
        })
    {
        return Err("BROWSER_MANUAL_LOGIN_REQUIRED".into());
    }
    Ok(url)
}
pub fn public_url(raw: &str) -> Option<String> {
    let mut url = http(raw)?;
    url.set_fragment(None);
    if url.query_pairs().any(|(key, _)| secret_key(&key)) {
        url.set_query(None);
    }
    Some(url.to_string())
}
pub fn resource(raw: &str) -> Option<String> {
    let mut url = http(raw)?;
    url.set_fragment(None);
    Some(url.to_string())
}
pub fn same_origin(a: &str, b: &str) -> bool {
    matches!((http(a),http(b)),(Some(a),Some(b)) if a.origin()==b.origin())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_secrets_are_rejected_before_navigation_and_redacted_in_links() {
        for suffix in [
            "?session_id=x",
            "?api-key=x",
            "#code=x",
            "#/login?c%6fde=x",
            "#access_token=x",
        ] {
            let raw = format!("https://site.invalid/{suffix}");
            assert_eq!(
                validated(&raw).unwrap_err(),
                "BROWSER_MANUAL_LOGIN_REQUIRED"
            );
            assert_eq!(public_url(&raw).as_deref(), Some("https://site.invalid/"));
        }
        assert!(public_url("https://test:example@site.invalid/").is_none());
        assert!(public_url("data:text/plain,text").is_none());
        assert_eq!(
            public_url("https://site.invalid/?page=2").as_deref(),
            Some("https://site.invalid/?page=2")
        );
    }
}

fn search_url(params: &Value) -> Result<Url> {
    let query = params["query"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("BROWSER_QUERY_REQUIRED")?;
    let endpoint = match params["provider"].as_str().unwrap_or("duckduckgo") {
        "duckduckgo" => "https://html.duckduckgo.com/html/",
        "bing" => "https://www.bing.com/search",
        "custom" => params["endpoint"]
            .as_str()
            .ok_or("BROWSER_HTTP_URL_REQUIRED")?,
        _ => return Err("BROWSER_UNKNOWN_PROVIDER".into()),
    };
    let mut url = validated(endpoint)?;
    url.query_pairs_mut().append_pair("q", query);
    Ok(url)
}

fn extract(
    source: &Url,
    body: &str,
    html: bool,
    search: bool,
    offset: usize,
    limit: usize,
) -> Value {
    let mut title = String::new();
    let mut links = Vec::new();
    let text = if html {
        let document = Html::parse_document(body);
        let query = |value: &str| Selector::parse(value).expect("fixed selector");
        if let Some(heading) = document.select(&query("title")).next() {
            title = heading
                .text()
                .collect::<String>()
                .chars()
                .take(256)
                .collect();
        }
        let links_selector = if search && source.domain() == Some("www.bing.com") {
            "li.b_algo h2 a[href]"
        } else if search && source.domain() == Some("html.duckduckgo.com") {
            "a.result__a[href]"
        } else {
            "a[href]"
        };
        let mut seen = HashSet::new();
        for link in document.select(&query(links_selector)) {
            let Some(href) = link.attr("href") else {
                continue;
            };
            let Ok(mut target) = source.join(href) else {
                continue;
            };
            if target
                .domain()
                .is_some_and(|d| d == "duckduckgo.com" || d.ends_with(".duckduckgo.com"))
            {
                let external = target
                    .query_pairs()
                    .find(|(key, _)| key == "uddg")
                    .and_then(|(_, v)| Url::parse(&v).ok());
                if let Some(external) = external {
                    target = external;
                }
            }
            let Some(url) = public_url(target.as_str()) else {
                continue;
            };
            let name = link
                .text()
                .collect::<String>()
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ");
            if !name.is_empty() && seen.insert(url.clone()) {
                links.push(json!({"title":name.chars().take(320).collect::<String>(),"url":url}));
                if links.len() == 100 {
                    break;
                }
            }
        }
        let mut output = String::new();
        if let Some(root) = document.select(&query("body")).next() {
            for node in root.descendants().filter(|n| n.value().is_text()) {
                if node.ancestors().any(|ancestor| {
                    ancestor.value().as_element().is_some_and(|e| {
                        matches!(
                            e.name(),
                            "script" | "style" | "template" | "noscript" | "textarea" | "option"
                        ) || e.attr("hidden").is_some()
                    })
                }) {
                    continue;
                }
                if let Some(content) = node.value().as_text() {
                    let line = content.split_whitespace().collect::<Vec<_>>().join(" ");
                    if !line.is_empty() {
                        output.push_str(&line);
                        output.push('\n');
                    }
                }
            }
        }
        output
    } else {
        body.to_owned()
    };
    let total = text.chars().count();
    let snippet = text.chars().skip(offset).take(limit).collect::<String>();
    let next = offset + snippet.chars().count();
    json!({"title":title,"text":snippet,"offset":offset,"nextOffset":next,
        "totalCharacters":total,"more":next<total,"sources":links})
}

pub async fn call(
    root: &Path,
    action: &str,
    params: &Value,
    cancel: &watch::Receiver<bool>,
) -> Result<Value> {
    let search = action == "search";
    let source = if search {
        search_url(params)?
    } else {
        validated(params["url"].as_str().ok_or("BROWSER_HTTP_URL_REQUIRED")?)?
    };
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(48))
        .user_agent("YuanZhou-Local-Agent/1")
        .build()
        .map_err(|_| "BROWSER_NETWORK_UNAVAILABLE")?;
    let mut response = client
        .get(source.clone())
        .send()
        .await
        .map_err(|_| "BROWSER_NETWORK_FAILED")?;
    if *cancel.borrow() {
        return Err("BROWSER_CANCELLED".into());
    }
    let status = response.status();
    let url = public_url(source.as_str());
    if status.is_redirection() {
        let target = response
            .headers()
            .get(reqwest::header::LOCATION)
            .and_then(|value| value.to_str().ok())
            .and_then(|raw| source.join(raw).ok())
            .and_then(|target| public_url(target.as_str()));
        return Ok(
            json!({"origin":"deviceNetwork","sourceUrl":url,"status":status.as_u16(),
            "redirectTo":target,"needsConfirmation":true,"retrievedAt":super::now()}),
        );
    }
    if !status.is_success() {
        return Err(format!("BROWSER_HTTP_STATUS_{}", status.as_u16()));
    }
    if action == "download" {
        let raw = params["savePath"]
            .as_str()
            .ok_or("BROWSER_SAVE_PATH_REQUIRED")?;
        crate::outputs::validate_path(raw)?;
        let dst = root.join(raw);
        let parent = dst.parent().ok_or("BROWSER_SAVE_PATH_REQUIRED")?;
        let tmp = tempfile::NamedTempFile::new_in(parent).map_err(|_| "BROWSER_SAVE_FAILED")?;
        let (file, path) = tmp.into_parts();
        let mut file = tokio::fs::File::from_std(file);
        let mut count = 0u64;
        while let Some(bytes) = response
            .chunk()
            .await
            .map_err(|_| "BROWSER_NETWORK_FAILED")?
        {
            if *cancel.borrow() {
                return Err("BROWSER_CANCELLED".into());
            }
            file.write_all(&bytes)
                .await
                .map_err(|_| "BROWSER_SAVE_FAILED")?;
            count += bytes.len() as u64;
        }
        file.sync_all().await.map_err(|_| "BROWSER_SAVE_FAILED")?;
        drop(file);
        if *cancel.borrow() {
            return Err("BROWSER_CANCELLED".into());
        }
        path.persist_noclobber(&dst).map_err(|e| {
            if e.error.kind() == std::io::ErrorKind::AlreadyExists {
                "BROWSER_DESTINATION_EXISTS"
            } else {
                "BROWSER_SAVE_FAILED"
            }
        })?;
        return Ok(
            json!({"origin":"deviceNetwork","sourceUrl":url,"retrievedAt":super::now(),
            "path":crate::outputs::display_path(&dst),"bytes":count}),
        );
    }
    let kind = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("text/plain")
        .to_ascii_lowercase();
    if !(kind.starts_with("text/") || kind.contains("json") || kind.contains("xml")) {
        return Err("BROWSER_BINARY_DOWNLOAD_REQUIRED".into());
    }
    // A response can be larger than an interactive text extraction window.
    // Surface partial reads explicitly and preserve a streaming download path.
    const PREVIEW: usize = 8 * 1024 * 1024;
    let mut bytes = Vec::new();
    let mut partial = false;
    while let Some(block) = response
        .chunk()
        .await
        .map_err(|_| "BROWSER_NETWORK_FAILED")?
    {
        if *cancel.borrow() {
            return Err("BROWSER_CANCELLED".into());
        }
        let keep = block.len().min(PREVIEW - bytes.len());
        bytes.extend_from_slice(&block[..keep]);
        if keep < block.len() {
            partial = true;
            break;
        }
    }
    let offset = params["offset"].as_u64().unwrap_or(0) as usize;
    let limit = params["limit"].as_u64().unwrap_or(12000).clamp(1, 32000) as usize;
    let mut result = tokio::task::spawn_blocking(move || {
        extract(
            &source,
            &String::from_utf8_lossy(&bytes),
            kind.contains("html"),
            search,
            offset,
            limit,
        )
    })
    .await
    .map_err(|_| "BROWSER_EXTRACTION_FAILED")?;
    result["sourceUrl"] = json!(url);
    result["retrievedAt"] = json!(super::now());
    result["origin"] = json!("deviceNetwork");
    result["partial"] = json!(partial);
    result["status"] = json!(status.as_u16());
    result["untrusted"] = json!(true);
    Ok(result)
}
