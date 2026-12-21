// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Parent-only voice IPC. Never register these methods as AgentRPC tools.
//! PCM and text remain on the device until the user accepts an edited draft.
mod engine;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;
use zeroize::Zeroizing;

type Result<T> = std::result::Result<T, String>;
const SAMPLE_RATE: usize = 16_000;
// The inherited desktop pipe has a 1 MiB line limit. Continuous recordings
// are segmented by the client on pauses and sent in order.
const MAX_PCM: usize = 20 * SAMPLE_RATE * 2;
const TTL: Duration = Duration::from_secs(120);
static JOBS: LazyLock<Mutex<HashMap<Uuid, Arc<Job>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
struct Job {
    owner: String,
    created: Instant,
    cancelled: AtomicBool,
    output: Mutex<Option<Result<Zeroizing<String>>>>,
}
impl Job {
    fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
        self.output.lock().unwrap().take();
    }
}
pub fn close_all() {
    for job in std::mem::take(&mut *JOBS.lock().unwrap()).into_values() {
        job.cancel();
    }
}
fn clean(jobs: &mut HashMap<Uuid, Arc<Job>>) {
    jobs.retain(|_, job| {
        if job.created.elapsed() > TTL {
            job.cancel();
            false
        } else {
            true
        }
    });
}
pub fn active_count() -> usize {
    let mut jobs = JOBS.lock().unwrap();
    clean(&mut jobs);
    jobs.len()
}

fn wave(params: &Value) -> Result<Zeroizing<Vec<u8>>> {
    if params["sampleRate"] != SAMPLE_RATE || params["format"] != "s16le-mono" {
        return Err("VOICE_PCM_REQUIRED".into());
    }
    let raw = params["pcm"]
        .as_str()
        .filter(|s| s.len() <= MAX_PCM.div_ceil(3) * 4)
        .ok_or("VOICE_PCM_REQUIRED")?;
    let pcm = Zeroizing::new(STANDARD.decode(raw).map_err(|_| "VOICE_PCM_REQUIRED")?);
    if pcm.is_empty() || pcm.len() > MAX_PCM || pcm.len() % 2 != 0 {
        return Err("VOICE_PCM_REQUIRED".into());
    }
    let size = pcm.len() as u32;
    let mut out = Zeroizing::new(Vec::with_capacity(44 + pcm.len()));
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(size + 36).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&(SAMPLE_RATE as u32).to_le_bytes());
    out.extend_from_slice(&(2 * SAMPLE_RATE as u32).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&size.to_le_bytes());
    out.extend_from_slice(&pcm);
    Ok(out)
}

pub fn call(method: &str, params: &Value) -> Result<Value> {
    if method == "voice/status" {
        return Ok(
            json!({"origin":"localVoice","realtime":false,"providers":engine::providers(),"maxSeconds":20}),
        );
    }
    let owner = params["threadId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("VOICE_THREAD_REQUIRED")?;
    let id = params["requestId"]
        .as_str()
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or("VOICE_ID_REQUIRED")?;
    let mut jobs = JOBS.lock().unwrap();
    clean(&mut jobs);
    if method == "voice/transcribe" {
        if params["confirmed"] != true {
            return Err("VOICE_CONFIRM_REQUIRED".into());
        }
        if jobs.contains_key(&id) || jobs.values().any(|job| job.owner == owner) {
            return Err("VOICE_BUSY".into());
        }
        let engine = params["provider"]
            .as_str()
            .ok_or("VOICE_PROVIDER_REQUIRED")?
            .to_owned();
        let input = wave(params)?;
        let job = Arc::new(Job {
            owner: owner.into(),
            created: Instant::now(),
            cancelled: AtomicBool::new(false),
            output: Mutex::new(None),
        });
        let worker = job.clone();
        thread::Builder::new()
            .name("offline-voice".into())
            .spawn(move || {
                let result = engine::transcribe(&engine, input, &worker.cancelled);
                if !worker.cancelled.load(Ordering::Acquire) {
                    *worker.output.lock().unwrap() = Some(result);
                }
            })
            .map_err(|_| "VOICE_START_FAILED")?;
        jobs.insert(id, job);
        return Ok(json!({"state":"running","requestId":id.to_string()}));
    }
    let job = jobs
        .get(&id)
        .filter(|job| job.owner == owner)
        .cloned()
        .ok_or("VOICE_JOB_GONE")?;
    match method {
        "voice/result" => {
            let Some(result) = job.output.lock().unwrap().take() else {
                return Ok(json!({"state":"running"}));
            };
            jobs.remove(&id);
            let text = result?;
            Ok(json!({"state":"completed","text":text.as_str(),"origin":"localVoice"}))
        }
        "voice/cancel" => {
            job.cancel();
            jobs.remove(&id);
            Ok(json!({"state":"cancelled"}))
        }
        _ => Err("VOICE_UNSUPPORTED".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn local_voice_validates_pcm_and_writes_a_fixed_header() {
        let mut params =
            json!({"sampleRate":16000,"format":"s16le-mono","pcm":STANDARD.encode([1,0,255,255])});
        let data = wave(&params).unwrap();
        assert_eq!(&data[0..4], b"RIFF");
        assert_eq!(&data[8..16], b"WAVEfmt ");
        assert_eq!(&data[40..44], &4u32.to_le_bytes());
        assert_eq!(&data[44..], &[1, 0, 255, 255]);
        params["pcm"] = json!("AQ==");
        assert!(wave(&params).is_err());
    }
}
