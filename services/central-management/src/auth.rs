// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use crate::store::*;
use argon2::{Argon2, PasswordHash, PasswordVerifier};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::signature::{ECDSA_P256_SHA256_FIXED, UnparsedPublicKey};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use serde_json::{Value, json};
use zeroize::Zeroize;

#[derive(Default)]
pub struct Cookies {
    pub access: String,
    pub refresh: String,
}
#[derive(Default)]
pub struct Reply {
    pub body: Value,
    pub cookies: Option<Cookies>,
}
impl From<Value> for Reply {
    fn from(body: Value) -> Self {
        Self {
            body,
            cookies: None,
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Enrollment {
    public_key: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Challenge {
    device_id: String,
    purpose: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Proof {
    device_id: String,
    challenge: String,
    signature: String,
    password: Option<String>,
    remember: Option<bool>,
}
impl Drop for Proof {
    fn drop(&mut self) {
        if let Some(s) = self.password.as_mut() {
            s.zeroize()
        }
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    phrase: String,
    approve: bool,
}

pub fn actor(db: &Connection, c: &Cookies) -> Result<String> {
    db.query_row(
        "SELECT device FROM sessions WHERE access=? AND expires>?",
        params![hash(&c.access), now()],
        |r| r.get(0),
    )
    .optional()?
    .ok_or(DENIED)
}
pub fn limit(db: &Connection, key: &str, max: u32) -> Result<()> {
    db.execute("DELETE FROM throttle WHERE until<=?", [now()])?;
    let count:u32=db.query_row("INSERT INTO throttle VALUES(?,?,1) ON CONFLICT(name) DO UPDATE SET attempts=attempts+1 RETURNING attempts",params![key,now()+60],|r|r.get(0))?;
    if count > max {
        Err(Error("RATE_LIMITED"))
    } else {
        Ok(())
    }
}
pub fn cleanup(db: &Connection) -> Result<()> {
    db.execute("DELETE FROM challenges WHERE expires<=?", [now()])?;
    db.execute(
        "DELETE FROM devices WHERE state!='trusted' AND created<=?",
        [now() - 300],
    )?;
    Ok(())
}
pub fn devices(db: &Connection) -> Result<Value> {
    rows(
        db,
        "SELECT id,phrase,created,state,EXISTS(SELECT 1 FROM platform_grants WHERE device=devices.id) FROM devices ORDER BY created DESC",
        [],
        |r| {
            Ok(json!({
                "platform":r.get::<_,bool>(4)?,"deviceId":r.get::<_,String>(0)?,"phrase":r.get::<_,Option<String>>(1)?,
                "createdAt":r.get::<_,i64>(2)?,"state":r.get::<_,String>(3)?
            }))
        },
    )
}
pub fn decision(db: &Connection, admin: &str, id: &str, body: Value) -> Result<Value> {
    let d: Decision = parse(body)?;
    let sql = if d.approve {
        "UPDATE devices SET state='approved',phrase=NULL WHERE id=? AND phrase=? AND state='pending' AND created>?"
    } else {
        "DELETE FROM devices WHERE id=? AND phrase=? AND state='pending' AND created>?"
    };
    if db.execute(sql, params![id, d.phrase, now() - 300])? != 1 {
        return Err(Error("ENROLLMENT_INVALID"));
    }
    audit(
        db,
        admin,
        if d.approve { "approve" } else { "reject" },
        "ok",
        id,
    )?;
    Ok(json!({"approved":d.approve}))
}
pub fn revoke(db: &Connection, admin: &str, id: &str) -> Result<Value> {
    if db.execute("DELETE FROM devices WHERE id=?", [id])? != 1 {
        return Err(Error("DEVICE_UNKNOWN"));
    }
    audit(db, admin, "revoke", "ok", id)?;
    Ok(json!({"revoked":true}))
}
pub fn session(db: &Connection, action: &str, body: Value, c: &Cookies, ip: &str) -> Result<Reply> {
    if action == "logout" {
        if body != json!({}) {
            return Err(INVALID);
        }
        if let Some(device) = db
            .query_row(
                "DELETE FROM sessions WHERE refresh=? OR access=? RETURNING device",
                params![hash(&c.refresh), hash(&c.access)],
                |r| r.get::<_, String>(0),
            )
            .optional()?
        {
            audit(db, &device, "logout", "ok", "")?;
        }
        return Ok(Reply {
            body: json!({"loggedOut":true}),
            cookies: Some(Cookies::default()),
        });
    }
    limit(
        db,
        &format!("{action}/{ip}"),
        if action == "enroll" { 5 } else { 24 },
    )?;
    let password: String = db
        .query_row(
            "SELECT password FROM owner WHERE password IS NOT NULL",
            [],
            |r| r.get(0),
        )
        .optional()?
        .ok_or(Error("OWNER_UNAVAILABLE"))?;
    match action {
        "enroll" => {
            let form: Enrollment = parse(body)?;
            let public = B64.decode(form.public_key).map_err(|_| INVALID)?;
            if public.len() != 65 || public[0] != 4 {
                return Err(INVALID);
            }
            if db.query_row("SELECT count(*) FROM devices", [], |r| r.get::<_, u32>(0))? >= 32 {
                return Err(Error("DEVICE_LIMIT"));
            }
            let device = id();
            let phrase = format!(
                "{:04X}-{:04X}-{:04X}",
                rand::random::<u16>(),
                rand::random::<u16>(),
                rand::random::<u16>()
            );
            if db.execute(
                "INSERT OR IGNORE INTO devices VALUES(?,?,?,?,'pending')",
                params![device, public, phrase, now()],
            )? != 1
            {
                return Err(Error("ENROLLMENT_CONFLICT"));
            }
            audit(db, "anonymous", "enroll", "pending", &device)?;
            Ok(json!({"deviceId":device,"phrase":phrase,"expiresIn":300}).into())
        }
        "challenge" => {
            let args: Challenge = parse(body)?;
            if !matches!(args.purpose.as_str(), "login" | "renew") {
                return Err(INVALID);
            }
            let nonce = token();
            let inserted = db.execute(
                "INSERT INTO challenges SELECT ?,id,?,? FROM devices
                 WHERE id=? AND (state='trusted' OR (state='approved' AND ?='login'))",
                params![
                    hash(&nonce),
                    args.purpose,
                    now() + 60,
                    args.device_id,
                    args.purpose
                ],
            )?;
            if inserted != 1 {
                return Err(DENIED);
            }
            Ok(json!({"challenge":nonce,"expiresIn":60}).into())
        }
        "login" | "renew" => {
            let form: Proof = parse(body)?;
            let device = &form.device_id;
            if db.execute(
                "DELETE FROM challenges WHERE nonce=? AND device=? AND purpose=? AND expires>?",
                params![hash(&form.challenge), device, action, now()],
            )? != 1
            {
                return Err(DENIED);
            }
            let key: Vec<u8> =
                db.query_row("SELECT pubkey FROM devices WHERE id=?", [device], |r| {
                    r.get(0)
                })?;
            let message = format!("yuanzhou/v1/{action}/{device}/{}", form.challenge);
            let signature = B64.decode(&form.signature).map_err(|_| DENIED)?;
            UnparsedPublicKey::new(&ECDSA_P256_SHA256_FIXED, key)
                .verify(message.as_bytes(), &signature)
                .map_err(|_| DENIED)?;
            let mut pair = Cookies {
                access: token(),
                refresh: token(),
            };
            if action == "login" {
                limit(db, "owner/password", 8)?;
                let candidate = form
                    .password
                    .as_ref()
                    .filter(|s| s.len() <= 256)
                    .ok_or(DENIED)?;
                Argon2::default()
                    .verify_password(
                        candidate.as_bytes(),
                        &PasswordHash::new(&password).map_err(|_| STORAGE)?,
                    )
                    .map_err(|_| DENIED)?;
                db.execute("UPDATE devices SET state='trusted' WHERE id=?", [device])?;
                db.execute("DELETE FROM sessions WHERE device=?", [device])?;
                db.execute(
                    "INSERT INTO sessions VALUES(?,?,?,?,0)",
                    params![device, hash(&pair.access), now() + 900, hash(&pair.refresh)],
                )?;
            } else {
                if form.password.is_some() || form.remember.is_some() {
                    return Err(INVALID);
                }
                let previous = hash(&c.refresh);
                let rotated = db.execute(
                    "UPDATE sessions SET access=?,expires=?,refresh=?,rotation=rotation+1
                     WHERE device=? AND refresh=?",
                    params![
                        hash(&pair.access),
                        now() + 900,
                        hash(&pair.refresh),
                        device,
                        previous
                    ],
                )?;
                if rotated != 1 {
                    // Commit this revocation even though the HTTP result is an error.
                    let revoked = db.execute(
                        "DELETE FROM sessions WHERE device=? AND device IN (SELECT device FROM spent WHERE digest=?)",
                        params![device,previous],
                    )?;
                    if revoked == 1 {
                        audit(db, device, "reuse", "revoked", "")?;
                        return Err(Error("SESSION_REUSED"));
                    }
                    return Err(DENIED);
                }
                db.execute("INSERT INTO spent VALUES(?,?)", params![previous, device])?;
            }
            db.execute("DELETE FROM challenges WHERE device=?", [device])?;
            audit(db, device, action, "ok", "")?;
            // A one-off login cannot mint a persistent session later.
            if form.remember == Some(false) {
                pair.refresh.clear()
            }
            Ok(Reply {
                body: json!({"deviceId":device,"expiresIn":900}),
                cookies: Some(pair),
            })
        }
        _ => Err(INVALID),
    }
}
