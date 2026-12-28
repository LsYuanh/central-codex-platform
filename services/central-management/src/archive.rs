// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Offline, ordered AEAD records. One non-exported OS key per snapshot.
//! The index is updated only after rereading the final authenticated record.
use crate::{monitor::free_bytes, store::*};
use central_management::{config, runtime_updates};
use platform_security::central_secret_store as private;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, Nonce, UnboundKey};
use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};
use zeroize::Zeroizing;

mod cutover;
pub(crate) use cutover::digest;
mod restore;
#[cfg(test)]
mod tests;
const UNSAFE: Error = Error("BACKUP_UNSAFE");
const BAD: Error = Error("BACKUP_CORRUPT");
const IO: Error = Error("BACKUP_IO");
const KEY: Error = Error("BACKUP_KEY_UNAVAILABLE");
const NS: &str = "snapshot-v1";
const BLOCK: usize = 256 * 1024;
const LIMIT: u64 = 64 * 1024 * 1024 * 1024;
const RESERVE: u64 = 1024 * 1024 * 1024;
type Lease = (Vec<File>, File);

fn independent(a: &Path, b: &Path) -> Result<()> {
    let normal = |p: &Path| -> Result<PathBuf> {
        let p = config::resource_root(p, false).map_err(|_| UNSAFE)?;
        Ok(PathBuf::from(p.to_str().ok_or(UNSAFE)?.to_lowercase()))
    };
    let (a, b) = (normal(a)?, normal(b)?);
    if a.starts_with(&b) || b.starts_with(&a) {
        return Err(UNSAFE);
    }
    Ok(())
}
pub fn provision(root: &Path, target: &Path) -> Result<()> {
    if !target.is_absolute() || target.try_exists().map_err(|_| UNSAFE)? {
        return Err(UNSAFE);
    }
    let root = config::resource_root(root, true).map_err(|_| UNSAFE)?;
    let _host =
        private::lock_runtime_root(&root.join("management-owner-v1")).map_err(|_| UNSAFE)?;
    let db = open(&root)?;
    if db.query_row("SELECT EXISTS(SELECT 1 FROM backup_plan)", [], |r| {
        r.get::<_, bool>(0)
    })? {
        return Err(Error("BACKUP_ALREADY_CONFIGURED"));
    }
    let cfg = config::read(&root)
        .map_err(|e| Error(e.code))?
        .config
        .ok_or(Error("CONFIG_INVALID"))?;
    let data = Path::new(&cfg.data_directory);
    let parent = target.parent().ok_or(UNSAFE)?;
    if !parent.is_dir() || !data.is_dir() {
        return Err(UNSAFE);
    }
    // Validate parent first, including the not-yet-created leaf's spelling.
    let dest = config::resource_root(parent, false)
        .map_err(|_| UNSAFE)?
        .join(target.file_name().ok_or(UNSAFE)?);
    independent(&root, &dest)?;
    independent(data, &dest)?;
    let _target = private::lock_runtime_root(target).map_err(|_| UNSAFE)?;
    independent(&root, target)?;
    independent(data, target)?;
    let marker = id();
    private::create_private_file(&target.join(&marker))
        .map_err(|_| UNSAFE)?
        .sync_all()
        .map_err(|_| IO)?;
    db.execute(
        "INSERT INTO backup_plan(singleton,destination,marker) VALUES(1,?,?)",
        params![target.to_str().ok_or(UNSAFE)?, marker],
    )?;
    audit(&db, "local", "backup-target", "ok", "")
}

pub struct Vault {
    root: PathBuf,
    path: PathBuf,
    _lease: Lease,
}
impl Vault {
    pub fn acquire(db: &Mutex<Connection>, root: &Path, data: &Path) -> Result<Self> {
        let (dest, marker): (String, String) = db
            .lock()
            .map_err(|_| STORAGE)?
            .query_row("SELECT destination,marker FROM backup_plan", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .map_err(|_| Error("BACKUP_NOT_CONFIGURED"))?;
        let path = PathBuf::from(dest);
        if !valid_id(&marker) || !path.is_dir() || !path.join(&marker).is_file() {
            return Err(UNSAFE);
        }
        independent(root, &path)?;
        independent(data, &path)?;
        let lease = private::lock_runtime_root(&path).map_err(|_| UNSAFE)?;
        private::open_private_file(&path.join(marker)).map_err(|_| UNSAFE)?;
        space(&path, 0)?;
        Ok(Self {
            root: root.into(),
            path,
            _lease: lease,
        })
    }

    pub fn capture(
        &self,
        db: &Mutex<Connection>,
        kind: &str,
        config: &config::CentralConfig,
        versions: Value,
    ) -> Result<(String, Lease)> {
        let data = Path::new(&config.data_directory);
        independent(data, &self.path)?;
        if !data.is_dir() {
            return Err(UNSAFE);
        }
        let lease = private::lock_runtime_root(data).map_err(|_| Error("BACKUP_DATA_BUSY"))?;
        let archive = id();
        let created = now();
        let mut entries = Vec::new();
        let mut bytes = 0;
        scan(data, Path::new(""), &mut entries, &mut bytes)?;
        let needed = bytes + entries.len() as u64 * 8192;
        space(&self.path, needed)?;
        if kind == "update" {
            space(data, needed)?;
            space(&self.root, needed * 2)?;
        }
        let secret = Zeroizing::new(rand::random::<[u8; 32]>());
        let key_ref = private::create(&self.root, NS, secret.as_ref()).map_err(|_| KEY)?;
        let path = self.path.join(format!("{archive}.yzb"));
        let meta = json!({"schema":1,"created":created,"config":config,"versions":versions,"kind":kind,"files":entries.len(),"bytes":bytes});
        let mut stream = Stream::new(
            private::create_private_file(&path).map_err(|_| UNSAFE)?,
            secret.as_ref(),
            &archive,
        )?;
        stream.write_json(&meta)?;
        for entry in &entries {
            stream.write_json(entry)?;
            if !entry.directory {
                let mut file = source(&data.join(&entry.name))?;
                let mut digest = Sha256::new();
                let mut remaining = entry.size;
                while remaining > 0 {
                    let mut block = Zeroizing::new(vec![0; remaining.min(BLOCK as u64) as usize]);
                    file.read_exact(&mut block).map_err(|_| IO)?;
                    remaining -= block.len() as u64;
                    digest.update(&block);
                    stream.seal(&mut block)?;
                }
                if file.read(&mut [0]).map_err(|_| IO)? != 0 {
                    return Err(IO);
                }
                stream.seal(&mut digest.finalize().to_vec())?;
            }
        }
        stream.seal(&mut b"complete".to_vec())?;
        stream.file.sync_all().map_err(|_| IO)?;
        drop(stream);
        #[cfg(unix)]
        File::open(&self.path)
            .and_then(|f| f.sync_all())
            .map_err(|_| IO)?;
        self.verify(&archive, &key_ref, None)?;
        db.lock().map_err(|_|STORAGE)?.execute("INSERT INTO archives(id,kind,created,revision,files,bytes,key_ref) VALUES(?,?,?,?,?,?,?)",
            params![archive,kind,created,config.revision,entries.len(),bytes,key_ref])?;
        // Keep the live data lock until staging and revocation checks finish.
        Ok((archive, lease))
    }

    pub fn verify(&self, archive: &str, reference: &str, out: Option<&Path>) -> Result<Value> {
        if !valid_id(archive) {
            return Err(UNSAFE);
        }
        let secret = private::load(&self.root, NS, reference).map_err(|_| KEY)?;
        let file = private::open_private_file(&self.path.join(format!("{archive}.yzb")))
            .map_err(|_| BAD)?;
        let mut stream = Stream::new(file, &secret, archive)?;
        let header: Value = serde_json::from_slice(&stream.read()?).map_err(|_| BAD)?;
        let count = header["files"].as_u64().ok_or(BAD)?;
        let bytes = header["bytes"].as_u64().ok_or(BAD)?;
        if header["schema"] != 1 || count > 500000 || bytes > LIMIT {
            return Err(BAD);
        }
        if let Some(out) = out {
            space(out, bytes + count * 8192)?
        }
        let mut total = 0;
        for _ in 0..count {
            let entry: Entry = serde_json::from_slice(&stream.read()?).map_err(|_| BAD)?;
            check_name(&entry.name)?;
            let path = out.map(|p| p.join(&entry.name));
            if entry.directory {
                if let Some(p) = path {
                    private::create_private_directory(&p).map_err(|_| IO)?
                }
                continue;
            }
            let mut file = path
                .as_ref()
                .map(|p| private::create_private_file(p).map_err(|_| IO))
                .transpose()?;
            let mut digest = Sha256::new();
            let mut size = entry.size;
            if size > bytes - total {
                return Err(BAD);
            }
            total += size;
            while size > 0 {
                let block = stream.read()?;
                if block.len() as u64 != size.min(BLOCK as u64) {
                    return Err(BAD);
                }
                size -= block.len() as u64;
                digest.update(&block);
                if let Some(f) = &mut file {
                    f.write_all(&block).map_err(|_| IO)?
                }
            }
            if digest.finalize()[..] != stream.read()?[..] {
                return Err(BAD);
            }
            if let Some(f) = file {
                f.sync_all().map_err(|_| IO)?
            }
        }
        if total != bytes
            || stream.read()?.as_slice() != b"complete"
            || stream.file.read(&mut [0]).map_err(|_| BAD)? != 0
        {
            return Err(BAD);
        }
        Ok(header)
    }
}

fn space(path: &Path, need: u64) -> Result<()> {
    if free_bytes(path).is_none_or(|v| v < need + RESERVE) {
        return Err(Error("BACKUP_SPACE"));
    }
    Ok(())
}
#[derive(Serialize, Deserialize)]
struct Entry {
    name: String,
    directory: bool,
    size: u64,
}
fn check_name(name: &str) -> Result<()> {
    if name.len() > 4096
        || name.contains([':', '\\', '\0'])
        || name.split('/').any(|c| {
            matches!(c, "" | "." | ".." | ".central-service.lock") || c.ends_with([' ', '.'])
        })
    {
        return Err(UNSAFE);
    }
    Ok(())
}
fn scan(data: &Path, rel: &Path, entries: &mut Vec<Entry>, bytes: &mut u64) -> Result<()> {
    if rel.components().count() > 64 {
        return Err(UNSAFE);
    }
    for item in fs::read_dir(data.join(rel)).map_err(|_| IO)? {
        let item = item.map_err(|_| IO)?;
        let path = rel.join(item.file_name());
        if path == Path::new(".central-service.lock") {
            continue;
        }
        let meta = fs::symlink_metadata(item.path()).map_err(|_| IO)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if meta.file_attributes() & 0x400 != 0 {
                return Err(UNSAFE);
            }
        }
        if meta.is_symlink() || (!meta.is_dir() && !meta.is_file()) {
            return Err(UNSAFE);
        }
        if meta.is_dir() && runtime_updates::worker_launch_cache(&path) {
            continue;
        }
        if entries.len() >= 500000 {
            return Err(UNSAFE);
        }
        let name = path
            .iter()
            .map(|s| s.to_str().ok_or(UNSAFE))
            .collect::<Result<Vec<_>>>()?
            .join("/");
        check_name(&name)?;
        let size = if meta.is_dir() { 0 } else { meta.len() };
        if size > LIMIT - *bytes {
            return Err(Error("BACKUP_TOO_LARGE"));
        }
        *bytes += size;
        entries.push(Entry {
            name,
            directory: meta.is_dir(),
            size,
        });
        if meta.is_dir() {
            scan(data, &path, entries, bytes)?
        }
    }
    Ok(())
}
// Only the version is exposed. The gateway independently validates its full
// release manifest and the client verifies its download as before.
pub fn client_version(data: &Path) -> Option<String> {
    let root = config::resource_root(&data.join("client-releases"), false).ok()?;
    if !root.join("latest.json").symlink_metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    source(&root.join("latest.json"))
        .ok()?
        .take(65537)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() > 65536 {
        return None;
    }
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let v = value["version"].as_str()?;
    if v.len() > 32
        || v.split('.').count() != 3
        || !v
            .split('.')
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
    {
        return None;
    }
    Some(v.into())
}

fn source(path: &Path) -> Result<File> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x200000).share_mode(1);
    }
    let file = options.open(path).map_err(|_| IO)?;
    if !file.metadata().map_err(|_| IO)?.is_file() {
        return Err(UNSAFE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file.metadata().map_err(|_| IO)?.nlink() != 1 {
            return Err(UNSAFE);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file remains open and info points to initialized storage.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0
            || info.nNumberOfLinks != 1
            || info.dwFileAttributes & 0x400 != 0
        {
            return Err(UNSAFE);
        }
    }
    Ok(file)
}

struct Stream<'a> {
    file: File,
    key: LessSafeKey,
    id: &'a str,
    index: u64,
}
impl<'a> Stream<'a> {
    fn new(file: File, secret: &[u8], id: &'a str) -> Result<Self> {
        let key = LessSafeKey::new(UnboundKey::new(&AES_256_GCM, secret).map_err(|_| KEY)?);
        Ok(Self {
            file,
            key,
            id,
            index: 0,
        })
    }
    fn next(&mut self) -> Nonce {
        let mut nonce = [0; 12];
        nonce[4..].copy_from_slice(&self.index.to_be_bytes());
        self.index += 1;
        Nonce::assume_unique_for_key(nonce)
    }
    fn write_json(&mut self, data: &impl Serialize) -> Result<()> {
        self.seal(&mut Zeroizing::new(
            serde_json::to_vec(data).map_err(|_| IO)?,
        ))
    }
    fn seal(&mut self, data: &mut Vec<u8>) -> Result<()> {
        if data.len() > BLOCK {
            return Err(IO);
        }
        let nonce = self.next();
        self.key
            .seal_in_place_append_tag(nonce, Aad::from(self.id.as_bytes()), data)
            .map_err(|_| KEY)?;
        self.file
            .write_all(&(data.len() as u32).to_be_bytes())
            .and_then(|_| self.file.write_all(data))
            .map_err(|_| IO)
    }
    fn read(&mut self) -> Result<Zeroizing<Vec<u8>>> {
        let mut len = [0; 4];
        self.file.read_exact(&mut len).map_err(|_| BAD)?;
        let len = u32::from_be_bytes(len) as usize;
        if len > BLOCK + AES_256_GCM.tag_len() {
            return Err(BAD);
        }
        let mut block = Zeroizing::new(vec![0; len]);
        self.file.read_exact(&mut block).map_err(|_| BAD)?;
        let nonce = self.next();
        let len = self
            .key
            .open_in_place(nonce, Aad::from(self.id.as_bytes()), &mut block)
            .map_err(|_| BAD)?
            .len();
        block.truncate(len);
        Ok(block)
    }
}
