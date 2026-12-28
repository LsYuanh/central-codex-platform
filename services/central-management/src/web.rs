// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Dedicated HTTPS listener. No proxy headers, public addresses or HTTP fallback.
use crate::{
    auth::{Cookies, Reply},
    control::{Control, Source},
    store::*,
};
use axum::{
    Router,
    body::to_bytes,
    extract::Request,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use ipnet::IpNet;
use platform_security::central_secret_store as private;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    net::{IpAddr, SocketAddr},
    path::Path,
    sync::Arc,
    time::Duration,
};
use tokio::{net::TcpListener, sync::Semaphore, time::timeout};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{
        self,
        client::{WebPkiServerVerifier, danger::ServerCertVerifier},
        pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime, pem::PemObject},
    },
};
use zeroize::Zeroize;
const NAMESPACE: &str = "management-web-v1";
include!(concat!(env!("OUT_DIR"), "/assets.rs"));
const POLICY: Error = Error("MANAGEMENT_NETWORK_DENIED");
const TLS: Error = Error("MANAGEMENT_TLS_INVALID");
const ACCESS: &str = "__Host-yz-access";
const REFRESH: &str = "__Host-yz-refresh";
const CSRF: &str = "__Host-yz-csrf";

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Settings {
    listen: SocketAddr,
    origin: String,
    allowed: Vec<String>,
    account_id: Option<String>,
    chain_pem: String,
    private_key_pem: String,
    ca_pem: String,
}
impl Drop for Settings {
    fn drop(&mut self) {
        self.private_key_pem.zeroize()
    }
}
pub struct Web {
    pub account: Option<String>,
    addr: SocketAddr,
    origin: String,
    allowed: Vec<IpNet>,
    tls: TlsAcceptor,
}
fn private_net(net: IpNet) -> bool {
    [
        "10.0.0.0/8",
        "172.16.0.0/12",
        "192.168.0.0/16",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "fc00::/7",
        "::1/128",
    ]
    .iter()
    .any(|s| s.parse::<IpNet>().is_ok_and(|prefix| prefix.contains(&net)))
}

fn policy(s: &Settings) -> Result<Vec<IpNet>> {
    let origin = url::Url::parse(&s.origin).map_err(|_| POLICY)?;
    let local = s.listen.ip();
    if origin.scheme() != "https"
        || origin.origin().ascii_serialization() != s.origin
        || origin.domain().is_none_or(|h| {
            h.ends_with('.')
                || !local.is_loopback() && (h == "localhost" || h.ends_with(".localhost"))
        })
        || origin.port_or_known_default() != Some(s.listen.port())
        || matches!(s.listen.port(), 0 | 4510)
        || !private_net(local.into())
        || s.allowed.is_empty()
        || s.allowed.len() > 32
        || s.account_id
            .as_ref()
            .is_some_and(|a| a.len() != 32 || !a.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(POLICY);
    }
    s.allowed
        .iter()
        .map(|cidr| {
            let net: IpNet = cidr.parse().map_err(|_| POLICY)?;
            if net.addr() != net.network()
                || !private_net(net)
                || net.addr().is_ipv4() != local.is_ipv4()
                || local.is_loopback() != net.addr().is_loopback()
            {
                return Err(POLICY);
            }
            Ok(net)
        })
        .collect()
}
fn certs(data: &str) -> Result<Vec<CertificateDer<'static>>> {
    CertificateDer::pem_slice_iter(data.as_bytes())
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|_| TLS)
}
fn parse_web(bytes: &[u8]) -> Result<Web> {
    let s: Settings = serde_json::from_slice(bytes).map_err(|_| INVALID)?;
    let allowed = policy(&s)?;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut roots = rustls::RootCertStore::empty();
    for ca in certs(&s.ca_pem)? {
        roots.add(ca).map_err(|_| TLS)?
    }
    let verifier = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
        .build()
        .map_err(|_| TLS)?;
    let chain = certs(&s.chain_pem)?;
    let url = url::Url::parse(&s.origin).map_err(|_| POLICY)?;
    let name = ServerName::try_from(url.domain().ok_or(POLICY)?).map_err(|_| TLS)?;
    verifier
        .verify_server_cert(
            chain.first().ok_or(TLS)?,
            &chain[1..],
            &name,
            &[],
            UnixTime::now(),
        )
        .map_err(|_| TLS)?;
    let key = PrivateKeyDer::from_pem_slice(s.private_key_pem.as_bytes()).map_err(|_| TLS)?;
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|_| TLS)?
        .with_no_client_auth()
        .with_single_cert(chain, key)
        .map_err(|_| TLS)?;
    Ok(Web {
        account: s.account_id.clone(),
        addr: s.listen,
        origin: s.origin.clone(),
        allowed,
        tls: Arc::new(config).into(),
    })
}
pub fn provision(root: &Path, input: &[u8]) -> Result<String> {
    parse_web(input)?;
    let root = central_management::config::resource_root(root, true).map_err(|_| STORAGE)?;
    private::create(&root, NAMESPACE, input).map_err(|_| STORAGE)
}
pub fn settings(root: &Path, id: &str, host: &mut central_management::Host) -> Result<Web> {
    let bytes = private::load(root, NAMESPACE, id).map_err(|_| STORAGE)?;
    let web = parse_web(&bytes)?;
    let url = url::Url::parse(&web.origin).map_err(|_| POLICY)?;
    host.reserve_management_origin(url.domain().ok_or(POLICY)?, web.addr.port())
        .map_err(|e| Error(e.code))?;
    Ok(web)
}
pub async fn bind(
    root: &Path,
    id: &str,
    host: &mut central_management::Host,
) -> Result<(TcpListener, Web)> {
    let web = settings(root, id, host)?;
    let listener = TcpListener::bind(web.addr)
        .await
        .map_err(|_| Error("MANAGEMENT_BIND_FAILED"))?;
    Ok((listener, web))
}

pub async fn run(listener: Option<(TcpListener, Web)>, control: Arc<Control>) {
    let Some((listener, web)) = listener else {
        return std::future::pending().await;
    };
    let permits = Arc::new(Semaphore::new(32));
    let web = Arc::new(web);
    while let Ok((tcp, peer)) = listener.accept().await {
        if !web.allowed.iter().any(|n| n.contains(&peer.ip())) {
            continue;
        }
        let Ok(permit) = permits.clone().try_acquire_owned() else {
            continue;
        };
        let web = web.clone();
        let control = control.clone();
        tokio::spawn(async move {
            let _permit = permit;
            let Ok(Ok(stream)) = timeout(Duration::from_secs(5), web.tls.accept(tcp)).await else {
                return;
            };
            let app=Router::new().fallback(move|request:Request|{
                let control=control.clone();
                let web=web.clone();
                async move{
                    let mut response=match handle(request,&web,peer.ip(),control).await{
                        Ok(r)=>r,Err(e)=>failure(e.0)
                    };
                    for (key,value) in [
                        ("cache-control","no-store"),("x-content-type-options","nosniff"),
                        ("content-security-policy","default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"),
                        ("referrer-policy","no-referrer"),("cross-origin-resource-policy","same-origin")
                    ]{response.headers_mut().insert(key,header::HeaderValue::from_static(value));}
                    response
                }
            });
            let _ = timeout(
                Duration::from_secs(65),
                hyper::server::conn::http1::Builder::new()
                    .keep_alive(false)
                    .max_buf_size(16384)
                    .serve_connection(TokioIo::new(stream), TowerToHyperService::new(app)),
            )
            .await;
        });
    }
}

fn failure(code: &str) -> Response {
    let status = match code {
        "AUTH_REQUIRED" | "SESSION_REUSED" => 401,
        "ORIGIN_DENIED" | "CSRF_DENIED" => 403,
        "OPERATION_UNKNOWN" | "DEVICE_UNKNOWN" => 404,
        "RATE_LIMITED" => 429,
        "MANAGEMENT_REQUEST_INVALID" => 422,
        "MANAGEMENT_STORAGE_UNAVAILABLE" | "OWNER_UNAVAILABLE" | "PROFILE_UNAVAILABLE" => 503,
        _ => 409,
    };
    (
        StatusCode::from_u16(status).unwrap(),
        axum::Json(json!({"ok":false,"code":code,"diagnosticId":id(),"recoverable":status!=403})),
    )
        .into_response()
}
fn set_cookie(response: &mut Response, name: &str, value: &str, age: u32) -> Result<()> {
    let ttl = if value.is_empty() { 0 } else { age };
    let mut cookie = format!("{name}={value}; Path=/; Secure; HttpOnly; SameSite=Strict");
    if age != 0 || value.is_empty() {
        cookie.push_str(&format!("; Max-Age={ttl}"))
    }
    response
        .headers_mut()
        .append(header::SET_COOKIE, cookie.parse().map_err(|_| INVALID)?);
    Ok(())
}
fn single<'a>(headers: &'a HeaderMap, name: &str) -> Result<&'a str> {
    let mut all = headers.get_all(name).iter();
    let Some(v) = all.next() else { return Ok("") };
    if all.next().is_some() {
        return Err(INVALID);
    }
    v.to_str().map_err(|_| INVALID)
}
async fn handle(
    request: Request,
    web: &Web,
    peer: IpAddr,
    control: Arc<Control>,
) -> Result<Response> {
    let headers = request.headers();
    let method = request.method().to_string();
    let origin = single(headers, "origin")?;
    if single(headers, "host")? != &web.origin[8..]
        || (method == "POST" || !origin.is_empty()) && origin != web.origin
        || !matches!(
            single(headers, "sec-fetch-site")?,
            "" | "same-origin" | "none"
        )
        || request.uri().authority().is_some()
        || request.uri().query().is_some()
        || !matches!(method.as_str(), "GET" | "POST")
    {
        return Err(Error("ORIGIN_DENIED"));
    }
    let path = request.uri().path();
    if method == "GET"
        && let Some((mime, bytes)) = asset(path)
    {
        return Ok(([(header::CONTENT_TYPE, mime)], bytes).into_response());
    }
    if method == "GET" && path == "/management.js" {
        return Ok((
            [(header::CONTENT_TYPE, "text/javascript; charset=utf-8")],
            include_str!("../../../apps/central/src/management.js"),
        )
            .into_response());
    }
    let path = path
        .strip_prefix("/management/v1")
        .ok_or(INVALID)?
        .to_string();
    let cookie = single(headers, "cookie")?;
    let get = |name: &str| -> Result<String> {
        let mut iter = cookie
            .split(';')
            .filter_map(|pair| pair.trim().split_once('='))
            .filter(|(k, _)| *k == name);
        let value = iter.next().map_or("", |(_, v)| v);
        if iter.next().is_some() || !value.is_empty() && (value.len() != 43 || !valid_id(value)) {
            return Err(INVALID);
        }
        Ok(value.into())
    };
    let cookies = Cookies {
        access: get(ACCESS)?,
        refresh: get(REFRESH)?,
    };
    let csrf = get(CSRF)?;
    if method == "GET" && path == "/csrf" {
        let value = if csrf.is_empty() { token() } else { csrf };
        let mut response = axum::Json(json!({"ok":true,"result":{"csrf":value}})).into_response();
        set_cookie(&mut response, CSRF, &value, 3600)?;
        return Ok(response);
    }
    if method == "GET" && path == "/events" {
        let cursor = single(headers, "last-event-id")?.to_owned();
        if cursor.len() > 64 {
            return Err(INVALID);
        }
        return events(control, cookies, cursor).await;
    }
    let body = if method == "POST" {
        if csrf.is_empty() || single(headers, "x-yz-csrf")? != csrf {
            return Err(Error("CSRF_DENIED"));
        }
        if single(headers, "content-type")? != "application/json"
            || headers.contains_key(header::CONTENT_ENCODING)
        {
            return Err(INVALID);
        }
        let raw = timeout(
            Duration::from_secs(5),
            to_bytes(request.into_body(), crate::ipc::LIMIT),
        )
        .await
        .map_err(|_| INVALID)?
        .map_err(|_| INVALID)?;
        serde_json::from_slice(&raw).map_err(|_| INVALID)?
    } else {
        Value::Null
    };
    let operation = method == "POST" && path.starts_with("/service/");
    let Reply { body, cookies } = tokio::task::spawn_blocking(move || {
        control.dispatch(
            Source::Browser(&cookies, &peer.to_string()),
            &method,
            &path,
            body,
        )
    })
    .await
    .map_err(|_| STORAGE)??;
    let mut response = axum::Json(json!({"ok":true,"result":body})).into_response();
    if operation {
        *response.status_mut() = StatusCode::ACCEPTED
    }
    if let Some(pair) = cookies {
        set_cookie(
            &mut response,
            ACCESS,
            &pair.access,
            if pair.refresh.is_empty() { 0 } else { 900 },
        )?;
        set_cookie(&mut response, REFRESH, &pair.refresh, 34560000)?;
    }
    Ok(response)
}

// Slow readers never accumulate their own queue. Each poll checks the current
// session, even without new samples. The HTTP connection has a 65s ceiling.
async fn events(control: Arc<Control>, cookies: Cookies, cursor: String) -> Result<Response> {
    use axum::response::{Sse, sse::Event};
    use futures_util::stream;
    static SLOTS: Semaphore = Semaphore::const_new(8);
    let permit = SLOTS.try_acquire().map_err(|_| Error("RATE_LIMITED"))?;
    let state = tokio::task::spawn_blocking(move || {
        control.next_event(&cookies, &cursor)?;
        Ok::<_, Error>((control, cookies, cursor, permit))
    })
    .await
    .map_err(|_| STORAGE)??;
    let events = stream::unfold(state, |mut state| async move {
        loop {
            let (next, mut owned) = tokio::task::spawn_blocking(move || {
                let next = state.0.next_event(&state.1, &state.2);
                (next, state)
            })
            .await
            .ok()?;
            if let Some(v) = next.ok()? {
                owned.2 = format!("{}.{}", v["managementGeneration"].as_str()?, v["sequence"]);
                let event = Event::default().id(owned.2.clone()).json_data(v).ok()?;
                return Some((Ok::<_, std::convert::Infallible>(event), owned));
            }
            state = owned;
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });
    Ok(Sse::new(events).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn permit_only_explicit_private_subnets() {
        for allowed in [
            "10.2.0.0/16",
            "172.31.0.0/16",
            "192.168.1.0/24",
            "100.70.0.0/24",
            "fd00:45::/64",
            "::1/128",
        ] {
            assert!(private_net(allowed.parse().unwrap()), "{allowed}");
        }
        for public in [
            "10.0.0.0/7",
            "172.32.0.0/12",
            "0.0.0.0/0",
            "203.0.113.0/24",
            "::/0",
            "::ffff:10.0.0.1/128",
            "2001:db8::/32",
        ] {
            assert!(!private_net(public.parse().unwrap()), "{public}");
        }
    }
}
