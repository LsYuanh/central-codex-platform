// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! MCP messages are constructed locally. Neither a gateway packet nor the
//! model may supply a transport URL, an arbitrary RPC method, or an auth header.
use super::*;
use super::{
    child::OwnedChild,
    manifest::{Manifest, Service},
};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use futures_util::StreamExt;
use std::{collections::BTreeSet, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{ChildStdin, ChildStdout},
    time::timeout,
};
use zeroize::Zeroizing;

const MODERN: &str = "2026-07-28";
const LEGACY: &str = "2025-11-25";
fn info() -> Value {
    json!({"name":"yuanzhou-local-agent","version":env!("CARGO_PKG_VERSION")})
}

struct Local {
    _child: OwnedChild,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}
struct Http {
    url: String,
    client: reqwest::Client,
    session: Option<String>,
    token: Option<Zeroizing<String>>,
}
enum Wire {
    Stdio(Local),
    Http(Http),
}
pub struct Connection {
    wire: Wire,
    next: u64,
    version: String,
    capabilities: Value,
    secrets: Vec<Zeroizing<String>>,
}

fn expand(text: &str, root: &str) -> String {
    text.replace("${CODEX_PLUGIN_ROOT}", root)
        .replace("${CLAUDE_PLUGIN_ROOT}", root)
}
fn header(s: &str) -> String {
    if s.trim() != s
        || (s.starts_with("=?base64?") && s.ends_with("?="))
        || s.bytes().any(|x| !(32..=126).contains(&x))
    {
        format!("=?base64?{}?=", STANDARD.encode(s))
    } else {
        s.to_owned()
    }
}
fn headers(
    schema: &Value,
    values: &Value,
    seen: &mut BTreeSet<String>,
    out: &mut Vec<(String, String)>,
) -> Result<()> {
    if let Some(props) = schema["properties"].as_object() {
        for (k, prop) in props {
            let Some(v) = values.get(k) else { continue };
            if let Some(id) = prop.get("x-mcp-header") {
                let n = id
                    .as_str()
                    .filter(|s| {
                        !s.is_empty()
                            && s.bytes()
                                .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
                    })
                    .ok_or("MCP_HEADER_INVALID")?;
                if !seen.insert(n.to_ascii_lowercase()) {
                    return Err("MCP_DUPLICATE_HEADER".into());
                }
                let value = match v {
                    Value::String(x) => x.to_owned(),
                    Value::Bool(_) | Value::Number(_) => v.to_string(),
                    _ => return Err("MCP_HEADER_VALUE_INVALID".into()),
                };
                out.push((format!("Mcp-Param-{n}"), header(&value)));
            }
            headers(prop, v, seen, out)?;
        }
    }
    Ok(())
}
fn message(value: Value, id: u64) -> Result<Option<Value>> {
    if value["jsonrpc"] != "2.0" {
        return Err("MCP_PROTOCOL_INVALID".into());
    }
    if value["method"].is_string() {
        if value.get("id").is_some() {
            return Err("MCP_CLIENT_CAPABILITY_UNSUPPORTED".into());
        }
        return Ok(None);
    }
    if let Some(error) = value.get("error") {
        let code = error["code"].as_i64().ok_or("MCP_PROTOCOL_INVALID")?;
        return Err(format!("MCP_RPC_ERROR_{code}"));
    }
    if value["id"] != id || !value["result"].is_object() {
        return Err("MCP_RESPONSE_MISMATCH".into());
    }
    Ok(Some(value["result"].clone()))
}
fn decode(body: &[u8], id: u64) -> Result<Option<Value>> {
    message(
        serde_json::from_slice(body).map_err(|_| "MCP_RESPONSE_INVALID")?,
        id,
    )
}
async fn sse(response: reqwest::Response, id: u64) -> Result<Value> {
    let mut stream = response.bytes_stream();
    let mut line = Vec::new();
    let mut data = Vec::new();
    while let Some(chunk) = stream.next().await {
        for byte in chunk.map_err(|_| "MCP_DISCONNECTED")? {
            if byte != b'\n' {
                line.push(byte);
                continue;
            }
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            if line.is_empty() && !data.is_empty() {
                if let Some(result) = decode(&data, id)? {
                    return Ok(result);
                }
                data.clear();
            } else if let Some(field) = line.strip_prefix(b"data:") {
                if !data.is_empty() {
                    data.push(b'\n');
                }
                data.extend_from_slice(field.strip_prefix(b" ").unwrap_or(field));
            }
            line.clear();
        }
    }
    Err("MCP_DISCONNECTED".into())
}
impl Http {
    fn request(&self, verb: reqwest::Method) -> reqwest::RequestBuilder {
        let mut req = self
            .client
            .request(verb, &self.url)
            .header("Accept", "application/json, text/event-stream");
        if let Some(token) = &self.token {
            req = req.bearer_auth(token.as_str());
        }
        if let Some(id) = &self.session {
            req = req.header("Mcp-Session-Id", id);
        }
        req
    }
    async fn send(
        &mut self,
        packet: &Value,
        id: u64,
        version: &str,
        schema: &Value,
    ) -> Result<Value> {
        let method = packet["method"].as_str().unwrap_or_default();
        let p = &packet["params"];
        let mut req = self.request(reqwest::Method::POST).json(packet);
        if method != "initialize" {
            req = req.header("MCP-Protocol-Version", version);
        }
        if version == MODERN {
            req = req.header("Mcp-Method", method);
            if let Some(n) = p["name"].as_str().or_else(|| p["uri"].as_str()) {
                req = req.header("Mcp-Name", header(n));
            }
            let mut fields = vec![];
            headers(schema, &p["arguments"], &mut BTreeSet::new(), &mut fields)?;
            for (k, v) in fields {
                req = req.header(k, v);
            }
        }
        let res = req.send().await.map_err(|_| "MCP_DISCONNECTED")?;
        match res.status().as_u16() {
            401 | 403 => return Err("MCP_AUTH_EXPIRED".into()),
            429 => return Err("MCP_RATE_LIMITED".into()),
            404 if self.session.is_some() => return Err("MCP_SESSION_EXPIRED".into()),
            400 if method == "server/discover" => {
                if let Ok(v) = res.json::<Value>().await {
                    if let Some(code @ (-32022..=-32020)) = v["error"]["code"].as_i64() {
                        return Err(format!("MCP_RPC_ERROR_{code}"));
                    }
                }
                return Err("MCP_LEGACY_HTTP_PROBE".into());
            }
            code if !(200..300).contains(&code) => return Err(format!("MCP_HTTP_{code}")),
            _ => {}
        }
        if method == "initialize" {
            if let Some(id) = res.headers().get("Mcp-Session-Id") {
                let val = id
                    .to_str()
                    .ok()
                    .filter(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_graphic()))
                    .ok_or("MCP_SESSION_INVALID")?;
                self.session = Some(val.to_owned());
            }
        }
        if id == 0 {
            return Ok(json!({}));
        }
        let kind = res
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        match kind.as_str() {
            "text/event-stream" => sse(res, id).await,
            "application/json" => decode(&res.bytes().await.map_err(|_| "MCP_DISCONNECTED")?, id)?
                .ok_or("MCP_RESPONSE_MISMATCH".into()),
            _ => Err("MCP_CONTENT_TYPE_INVALID".into()),
        }
    }
}
impl Connection {
    fn open(bundle: &Manifest, service: &Service, scope: &str) -> Result<Self> {
        let mut secrets = vec![];
        let wire = if let Some(program) = &service.command {
            let path = child::process_path(&bundle.root);
            let root = path.to_string_lossy();
            let mut cmd = child::command(&expand(program, &root), &bundle.root);
            cmd.args(service.args.iter().map(|x| expand(x, &root)));
            for (k, v) in &service.envs {
                let item = Zeroizing::new(std::env::var(v).map_err(|_| "MCP_ENV_UNAVAILABLE")?);
                cmd.env(k, item.as_str());
                secrets.push(item);
            }
            let mut child = OwnedChild::spawn(cmd)?;
            let input = child.process.stdin.take().ok_or("MCP_PIPE_FAILED")?;
            let output = BufReader::new(child.process.stdout.take().ok_or("MCP_PIPE_FAILED")?);
            Wire::Stdio(Local {
                _child: child,
                input,
                output,
            })
        } else {
            let token = if service.system_token {
                Some(secrets::get(&secrets::slot(
                    scope,
                    &bundle.name,
                    &bundle.hash,
                    &service.name,
                ))?)
            } else {
                service
                    .bearer
                    .as_ref()
                    .map(|v| {
                        std::env::var(v)
                            .map(Zeroizing::new)
                            .map_err(|_| "MCP_ENV_UNAVAILABLE")
                    })
                    .transpose()?
            };
            if let Some(token) = &token {
                secrets.push(token.clone());
            }
            let client = reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(12))
                .build()
                .map_err(|_| "MCP_HTTP_INIT_FAILED")?;
            Wire::Http(Http {
                url: service.url.clone().ok_or("MCP_CONFIG_INVALID")?,
                token,
                client,
                session: None,
            })
        };
        Ok(Self {
            wire,
            next: 0,
            version: MODERN.into(),
            capabilities: Value::Null,
            secrets,
        })
    }

    async fn request(&mut self, method: &str, mut p: Value, schema: &Value) -> Result<Value> {
        let id = if method.starts_with("notifications/") {
            0
        } else {
            self.next += 1;
            self.next
        };
        if self.version == MODERN {
            p["_meta"] = json!({"io.modelcontextprotocol/protocolVersion":MODERN,
                "io.modelcontextprotocol/clientInfo":info(),"io.modelcontextprotocol/clientCapabilities":{}});
        }
        let mut packet = json!({"jsonrpc":"2.0","method":method,"params":p});
        if id != 0 {
            packet["id"] = json!(id);
        }
        let output = match &mut self.wire {
            Wire::Http(http) => http.send(&packet, id, &self.version, schema).await?,
            Wire::Stdio(proc) => {
                let mut bytes = serde_json::to_vec(&packet).map_err(|_| "MCP_REQUEST_INVALID")?;
                bytes.push(b'\n');
                proc.input
                    .write_all(&bytes)
                    .await
                    .map_err(|_| "MCP_DISCONNECTED")?;
                proc.input.flush().await.map_err(|_| "MCP_DISCONNECTED")?;
                if id == 0 {
                    return Ok(json!({}));
                }
                loop {
                    let mut line = vec![];
                    let n = proc
                        .output
                        .read_until(b'\n', &mut line)
                        .await
                        .map_err(|_| "MCP_DISCONNECTED")?;
                    if n == 0 {
                        return Err("MCP_DISCONNECTED".into());
                    }
                    if let Some(v) = decode(&line, id)? {
                        break v;
                    }
                }
            }
        };
        // Avoid forwarding echoed authorization values in tools, descriptors or resources.
        if !self.secrets.is_empty() {
            let serialized = output.to_string();
            for secret in &self.secrets {
                if !secret.is_empty() {
                    let escaped = json!(secret.as_str()).to_string();
                    if serialized.contains(&escaped[1..escaped.len() - 1]) {
                        return Err("MCP_RESPONSE_CONTAINS_CREDENTIAL".into());
                    }
                }
            }
        }
        Ok(output)
    }

    pub async fn connect(bundle: &Manifest, service: &Service, scope: &str) -> Result<Self> {
        let mut client = Self::open(bundle, service, scope)?;
        if service.protocol != "legacy" {
            let probe = timeout(
                Duration::from_secs(8),
                client.request("server/discover", json!({}), &Value::Null),
            )
            .await
            .unwrap_or_else(|_| Err("MCP_HANDSHAKE_TIMEOUT".into()));
            match probe {
                Ok(v) => {
                    if !v["supportedVersions"]
                        .as_array()
                        .is_some_and(|items| items.iter().any(|x| x == MODERN))
                    {
                        return Err("MCP_VERSION_UNSUPPORTED".into());
                    }
                    client.capabilities = v["capabilities"].clone();
                    return Ok(client);
                }
                Err(e)
                    if service.protocol == "auto"
                        && (e == "MCP_LEGACY_HTTP_PROBE"
                            || matches!(client.wire, Wire::Stdio(_))
                                && !matches!(
                                    e.as_str(),
                                    "MCP_RPC_ERROR_-32020"
                                        | "MCP_RPC_ERROR_-32021"
                                        | "MCP_RPC_ERROR_-32022"
                                        | "MCP_RESPONSE_CONTAINS_CREDENTIAL"
                                )) =>
                {
                    // A legacy stdio server may have exited or buffered our probe.
                    // Restart for handshake only. Never repeat a tool invocation.
                    drop(client);
                    client = Self::open(bundle, service, scope)?;
                }
                Err(e) => return Err(e),
            }
        }
        client.version = LEGACY.into();
        let hello = client
            .request(
                "initialize",
                json!({"protocolVersion":LEGACY,"clientInfo":info(),"capabilities":{}}),
                &Value::Null,
            )
            .await?;
        client.version = hello["protocolVersion"]
            .as_str()
            .filter(|v| matches!(*v, LEGACY | "2025-06-18" | "2025-03-26" | "2024-11-05"))
            .ok_or("MCP_VERSION_UNSUPPORTED")?
            .to_owned();
        client.capabilities = hello["capabilities"].clone();
        client
            .request("notifications/initialized", json!({}), &Value::Null)
            .await?;
        Ok(client)
    }
    pub async fn close(&mut self) {
        if let Wire::Http(http) = &self.wire {
            if http.session.is_some() {
                let _ = timeout(
                    Duration::from_secs(2),
                    http.request(reqwest::Method::DELETE)
                        .header("MCP-Protocol-Version", &self.version)
                        .send(),
                )
                .await;
            }
        }
    }

    async fn catalogue(
        &mut self,
        bundle: &Manifest,
        server: &str,
        scope: &str,
        kind: &str,
    ) -> Result<Vec<Value>> {
        let (op, field) = match kind {
            "tools" => ("tools/list", "name"),
            "resources" => ("resources/list", "uri"),
            "prompts" => ("prompts/list", "name"),
            _ => return Err("MCP_KIND_INVALID".into()),
        };
        if !self.capabilities[kind].is_object() {
            return Ok(vec![]);
        }
        let mut p = json!({});
        let mut seen = BTreeSet::new();
        let mut names = BTreeSet::new();
        let mut items = vec![];
        loop {
            let page = self.request(op, p.clone(), &Value::Null).await?;
            for row in page[kind].as_array().ok_or("MCP_CATALOG_INVALID")? {
                let name = row[field]
                    .as_str()
                    .filter(|x| !x.is_empty())
                    .ok_or("MCP_CATALOG_INVALID")?;
                if !names.insert(name.to_owned()) {
                    return Err("MCP_DUPLICATE_NAME".into());
                }
                if kind == "tools" && !row["inputSchema"].is_object() {
                    return Err("MCP_SCHEMA_INVALID".into());
                }
                let id = URL_SAFE_NO_PAD.encode(
                    json!([scope, bundle.name, bundle.hash, server, kind, name]).to_string(),
                );
                items.push(json!({"id":id,"name":name,"schemaHash":key(&row.to_string()),"descriptor":row}));
            }
            if page["nextCursor"].is_null() {
                break;
            }
            let next = page["nextCursor"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or("MCP_CURSOR_INVALID")?;
            if !seen.insert(next.to_owned()) {
                return Err("MCP_CURSOR_LOOP".into());
            }
            p["cursor"] = json!(next);
        }
        Ok(items)
    }

    pub async fn run(
        &mut self,
        bundle: &Manifest,
        server: &str,
        scope: &str,
        action: &str,
        p: &Value,
    ) -> Result<Value> {
        let kind = p["kind"].as_str().unwrap_or("tools");
        let mut entries = self.catalogue(bundle, server, scope, kind).await?;
        let mut out = json!({"source":{"plugin":bundle.name,"revision":bundle.hash,"server":server,"kind":kind},
            "untrusted":true,"protocol":self.version});
        if action == "discover" {
            if let Some(query) = p["query"].as_str() {
                let q = query.to_lowercase();
                entries.retain(|x| x["name"].as_str().unwrap_or("").to_lowercase().contains(&q));
            }
            out["entries"] = Value::Array(entries);
            return Ok(out);
        }
        let row = entries
            .iter()
            .find(|item| item["id"] == p["entryId"] && item["schemaHash"] == p["schemaHash"])
            .ok_or("MCP_CATALOG_CHANGED")?;
        let args = p.get("arguments").cloned().unwrap_or_else(|| json!({}));
        if !args.is_object() {
            return Err("MCP_ARGUMENTS_INVALID".into());
        }
        let name = &row["name"];
        let (method, input) = match kind {
            "tools" => ("tools/call", json!({"name":name,"arguments":args})),
            "prompts" => ("prompts/get", json!({"name":name,"arguments":args})),
            "resources" => ("resources/read", json!({"uri":name})),
            _ => return Err("MCP_KIND_INVALID".into()),
        };
        let result = self
            .request(method, input, &row["descriptor"]["inputSchema"])
            .await
            .map_err(|e| {
                if kind == "tools"
                    && !matches!(
                        e.as_str(),
                        "MCP_AUTH_EXPIRED"
                            | "MCP_RATE_LIMITED"
                            | "MCP_HEADER_INVALID"
                            | "MCP_HEADER_VALUE_INVALID"
                            | "MCP_DUPLICATE_HEADER"
                    )
                {
                    format!("MCP_RESULT_UNKNOWN: {e}")
                } else {
                    e
                }
            })?;
        let valid = match kind {
            "tools" => {
                result["content"]
                    .as_array()
                    .is_some_and(|content| content.iter().all(valid_block))
                    && result.get("structuredContent").is_none_or(Value::is_object)
            }
            "prompts" => result["messages"].as_array().is_some_and(|a| {
                a.iter().all(|m| {
                    matches!(m["role"].as_str(), Some("assistant" | "user"))
                        && valid_block(&m["content"])
                })
            }),
            _ => result["contents"]
                .as_array()
                .is_some_and(|a| a.iter().all(valid_resource)),
        };
        if !valid {
            return Err("MCP_RESULT_UNKNOWN: INVALID_CONTENT".into());
        }
        out["name"] = name.clone();
        out["result"] = result;
        Ok(out)
    }
}

fn valid_resource(v: &Value) -> bool {
    v["uri"].is_string()
        && (v["text"].is_string()
            || v["blob"]
                .as_str()
                .is_some_and(|s| STANDARD.decode(s).is_ok()))
}
fn valid_block(v: &Value) -> bool {
    match v["type"].as_str() {
        Some("text") => v["text"].is_string(),
        Some("image" | "audio") => {
            v["mimeType"].is_string()
                && v["data"]
                    .as_str()
                    .is_some_and(|s| STANDARD.decode(s).is_ok())
        }
        Some("resource_link") => v["uri"].is_string(),
        Some("resource") => valid_resource(&v["resource"]),
        _ => false,
    }
}
