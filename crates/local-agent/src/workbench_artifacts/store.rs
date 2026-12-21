// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Immutable content and an atomically replaced manifest per authenticated
//! conversation. Only random local IDs, never client-provided names, form paths.
use super::*;
use serde::{Deserialize, Serialize};
use std::{fs::File, io::Write, time::Instant};
use tempfile::NamedTempFile;
use uuid::Uuid;

#[derive(Default, Serialize, Deserialize)]
struct Library {
    snapshot: String,
    items: Vec<Item>,
}
#[derive(Serialize, Deserialize)]
struct Item {
    id: String,
    name: String,
    versions: Vec<Version>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Version {
    pub revision: String,
    pub sha256: String,
    bytes: u64,
    created_at: u64,
    origin: Value,
    exports: Vec<Value>,
}
pub(super) struct Store {
    dir: PathBuf,
    library: Library,
    _guard: File,
}
const MISSING: &str = "ARTIFACT_NOT_FOUND";
const CORRUPT: &str = "ARTIFACT_STORE_INVALID";
const CHANGED: &str = "ARTIFACT_VERSION_CONFLICT";

fn key() -> String {
    Uuid::new_v4().to_string()
}
fn manifest(dir: &Path) -> PathBuf {
    dir.join("index.json")
}
fn valid_id(id: &str) -> Result<String> {
    let parsed = Uuid::parse_str(id).map_err(|_| CORRUPT)?;
    if parsed.to_string() != id {
        return Err(CORRUPT.into());
    }
    Ok(parsed.to_string())
}
fn existing_dir(path: &Path) -> Result<PathBuf> {
    fs::create_dir_all(path).map_err(io)?;
    if super::link(&fs::symlink_metadata(path).map_err(io)?) {
        return Err(CORRUPT.into());
    }
    path.canonicalize().map_err(io)
}

impl Item {
    fn head(&self) -> Result<&Version> {
        self.versions.last().ok_or_else(|| CORRUPT.into())
    }
    fn find(&self, rev: &str) -> Result<&Version> {
        self.versions
            .iter()
            .find(|v| v.revision == rev)
            .ok_or_else(|| CHANGED.into())
    }
    fn describe(&self, rev: &Version) -> Result<Value> {
        let ext = super::format(&self.name)?;
        Ok(
            json!({"artifactId":self.id,"revision":rev.revision,"head":self.head()?.revision,
            "name":self.name,"format":ext,"bytes":rev.bytes,"createdAt":rev.created_at,
            "sha256":rev.sha256,"origin":rev.origin,"revisions":self.versions.len(),
            "saved":rev.exports.last(),"exports":rev.exports.len(),"source":"client",
            "untrusted":true,"editable":super::editable(ext.as_str())}),
        )
    }
}

impl Store {
    pub fn new(owner: &str, cancel: &watch::Receiver<bool>) -> Result<Self> {
        let base = existing_dir(&crate::workbench::home()?.join("artifacts-v1"))?;
        let dir = existing_dir(&base.join(crate::workbench::key(owner)))?;
        if dir.parent() != Some(base.as_path()) {
            return Err(CORRUPT.into());
        }
        let guard = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(dir.join("index.lock"))
            .map_err(io)?;
        let start = Instant::now();
        loop {
            check(cancel)?;
            match guard.try_lock() {
                Ok(()) => break,
                Err(fs::TryLockError::WouldBlock) if start.elapsed().as_secs() < 6 => {
                    std::thread::sleep(std::time::Duration::from_millis(25))
                }
                Err(fs::TryLockError::WouldBlock) => return Err("ARTIFACT_BUSY".into()),
                Err(fs::TryLockError::Error(error)) => return Err(io(error)),
            }
        }
        let library = match fs::read(manifest(&dir)) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| CORRUPT)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Library::default(),
            Err(error) => return Err(io(error)),
        };
        Ok(Self {
            dir,
            library,
            _guard: guard,
        })
    }

    fn save(&mut self) -> Result<()> {
        let mut temp = NamedTempFile::new_in(&self.dir).map_err(io)?;
        self.library.snapshot = key();
        serde_json::to_writer(&mut temp, &self.library).map_err(|_| "ARTIFACT_RECORD_FAILED")?;
        temp.flush().map_err(io)?;
        temp.as_file().sync_all().map_err(io)?;
        temp.persist(manifest(&self.dir)).map_err(|e| io(e.error))?;
        Ok(())
    }
    fn item(&self, id: &str) -> Result<&Item> {
        self.library
            .items
            .iter()
            .find(|a| a.id == id)
            .ok_or_else(|| MISSING.into())
    }
    pub fn head(&self, id: &str, expected: &str) -> Result<Value> {
        let item = self.item(id)?;
        let head = item.head()?;
        if head.revision != expected {
            return Err(CHANGED.into());
        }
        item.describe(head)
    }
    pub fn stage(&self, ext: &str) -> Result<NamedTempFile> {
        super::format(&format!("x.{ext}"))?;
        tempfile::Builder::new()
            .prefix("partial-")
            .suffix(&format!(".{ext}"))
            .tempfile_in(&self.dir)
            .map_err(io)
    }
    fn blob(&self, revision: &str, name: &str) -> Result<PathBuf> {
        let suffix = super::format(name)?;
        Ok(self.dir.join(format!("{}.{}", valid_id(revision)?, suffix)))
    }

    // Verify on access. A modified or missing cache entry must not silently
    // become the version that the UI just approved for export or editing.
    pub fn get(&self, id: &str, revision: &str) -> Result<(Value, PathBuf)> {
        let item = self.item(id)?;
        let rev = item.find(revision)?;
        let path = self.blob(&rev.revision, &item.name)?;
        let meta = fs::symlink_metadata(&path).map_err(|_| "ARTIFACT_CONTENT_MISSING")?;
        if !meta.is_file()
            || super::link(&meta)
            || meta.len() != rev.bytes
            || outputs::file_hash(&path)? != rev.sha256
        {
            return Err("ARTIFACT_CONTENT_CHANGED".into());
        }
        Ok((item.describe(rev)?, path))
    }
    pub fn publish(
        &mut self,
        stage: NamedTempFile,
        name: &str,
        id: Option<&str>,
        origin: Value,
        cancel: &watch::Receiver<bool>,
    ) -> Result<Value> {
        let rev = key();
        let path = self.blob(&rev, name)?;
        // Some Office editors atomically replace the staging path. Capture
        // the final file, not its original (possibly empty) open handle.
        let file = File::options().write(true).open(stage.path()).map_err(io)?;
        file.sync_all().map_err(io)?;
        let size = file.metadata().map_err(io)?.len();
        drop(file);
        let sha256 = outputs::file_hash(stage.path())?;
        let version = Version {
            revision: rev,
            sha256,
            bytes: size,
            created_at: now(),
            origin,
            exports: Vec::new(),
        };
        let id = if let Some(id) = id {
            let item = self
                .library
                .items
                .iter_mut()
                .find(|a| a.id == id)
                .ok_or(MISSING)?;
            if item.name != name {
                return Err(CORRUPT.into());
            }
            if item.head()?.sha256 == version.sha256 {
                return Err("ARTIFACT_UNCHANGED".into());
            }
            item.versions.push(version);
            id.to_string()
        } else {
            let id = key();
            self.library.items.push(Item {
                id: id.clone(),
                name: name.to_owned(),
                versions: vec![version],
            });
            id
        };
        check(cancel)?;
        stage.persist_noclobber(&path).map_err(|e| io(e.error))?;
        if let Err(error) = self.save() {
            // Only this unpublished blob, owned by this operation, is removed.
            let _ = fs::remove_file(&path);
            return Err(error);
        }
        let item = self.item(&id)?;
        item.describe(item.head()?)
    }
    pub fn record_export(&mut self, id: &str, revision: &str, saved: Value) -> Result<Value> {
        let version = self
            .library
            .items
            .iter_mut()
            .find(|a| a.id == id)
            .and_then(|a| a.versions.iter_mut().find(|v| v.revision == revision))
            .ok_or(CHANGED)?;
        version.exports.retain(|r| r["path"] != saved["path"]);
        version.exports.push(saved);
        self.save()?;
        let item = self.item(id)?;
        item.describe(item.find(revision)?)
    }

    pub fn list(&self, p: &Value, history: bool) -> Result<Value> {
        let offset = p["offset"].as_u64().unwrap_or(0) as usize;
        if offset > 0 && p["snapshot"] != self.library.snapshot {
            return Err("ARTIFACT_LIST_CHANGED".into());
        }
        let (total, rows) = if history {
            let item = self.item(required(p, "artifactId")?)?;
            let rows = item
                .versions
                .iter()
                .rev()
                .skip(offset)
                .take(50)
                .map(|v| item.describe(v))
                .collect::<Result<Vec<_>>>()?;
            (item.versions.len(), rows)
        } else {
            let mut items = self.library.items.iter().collect::<Vec<_>>();
            items.sort_by_key(|a| {
                std::cmp::Reverse((
                    a.versions.last().map(|v| v.created_at).unwrap_or(0),
                    a.id.as_str(),
                ))
            });
            let rows = items
                .iter()
                .skip(offset)
                .take(50)
                .map(|item| item.describe(item.head()?))
                .collect::<Result<Vec<_>>>()?;
            (items.len(), rows)
        };
        if offset > total {
            return Err("ARTIFACT_RANGE_INVALID".into());
        }
        let end = offset + rows.len();
        Ok(
            json!({"rows":rows,"snapshot":self.library.snapshot,"nextOffset":(end<total).then_some(end),"total":total,"source":"client"}),
        )
    }
}
