// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Restore at the original path so absolute Worker indexes stay valid. Keep
//! the root inode and the exclusive owner lock throughout every rename.
use super::restore::inspect;
use super::*;
const CHANGED: Error = Error("RESTORE_CHANGED");
pub(crate) fn digest(path: &Path) -> Result<String> {
    let mut entries = vec![];
    scan(path, Path::new(""), &mut entries, &mut 0)?;
    entries.sort_by(|a, b| a.name.cmp(&b.name));
    let mut hash = Sha256::new();
    for e in entries {
        hash.update(serde_json::to_vec(&e).map_err(|_| IO)?);
        if !e.directory {
            let mut source = source(&path.join(e.name))?;
            let mut bytes = Zeroizing::new(vec![0; BLOCK]);
            let mut file = Sha256::new();
            loop {
                let n = source.read(&mut bytes).map_err(|_| IO)?;
                if n == 0 {
                    break;
                }
                file.update(&bytes[..n])
            }
            hash.update(file.finalize())
        }
    }
    Ok(format!("{:x}", hash.finalize()))
}
fn sync(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    File::open(dir).and_then(|f| f.sync_all()).map_err(|_| IO)?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}
fn move_contents(from: &Path, to: &Path) -> Result<()> {
    for e in fs::read_dir(from).map_err(|_| IO)? {
        let e = e.map_err(|_| IO)?;
        if e.file_name() == ".central-service.lock" {
            continue;
        }
        let target = to.join(e.file_name());
        if target.try_exists().map_err(|_| IO)? {
            return Err(CHANGED);
        }
        fs::rename(e.path(), target).map_err(|_| IO)?;
    }
    sync(to)?;
    sync(from)
}
fn version(v: &Value) -> Result<String> {
    if v["pending"] != false {
        return Err(CHANGED);
    }
    Ok(hash(
        &json!([v["baseline"], v["selected"], v["sequence"], v["host"]]).to_string(),
    ))
}
impl Vault {
    pub fn register(
        &self,
        db: &Mutex<Connection>,
        cfg: &config::CentralConfig,
        v: &Value,
        review: &str,
        archive: &str,
        preserved: &str,
    ) -> Result<()> {
        let original = digest(Path::new(&cfg.data_directory))?;
        let staged = digest(&self.path.join(review))?;
        let db = db.lock().map_err(|_| STORAGE)?;
        db.execute("INSERT INTO restore_review VALUES(1,?,?,?,?,?,?,?,'review')
          ON CONFLICT(singleton) DO UPDATE SET review=excluded.review, archive=excluded.archive, preserved=excluded.preserved,
          revision=excluded.revision,source_hash=excluded.source_hash,staged_hash=excluded.staged_hash,version=excluded.version
          WHERE restore_review.phase='review'",params![review,archive,preserved,cfg.revision,original,staged,version(v)?])?;
        audit(&db, "local", "stage", "review-only", review)
    }
    pub fn cutover(
        &self,
        db: &Mutex<Connection>,
        cfg: &config::CentralConfig,
        v: &Value,
        review: &str,
        action: &str,
    ) -> Result<()> {
        let data = Path::new(&cfg.data_directory);
        let _lease = private::lock_runtime_root(data).map_err(|_| UNSAFE)?;
        let (phase,original,staged,archive,preserved):(String,String,String,String,String)=db.lock().map_err(|_|STORAGE)?.query_row(
            "SELECT phase,source_hash,staged_hash,archive,preserved FROM restore_review WHERE review=? AND revision=? AND version=?",
            params![review,cfg.revision,version(v)?],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))).map_err(|_|CHANGED)?;
        if action == "release" {
            if phase != "sealed" || digest(data)? != staged {
                return Err(CHANGED);
            }
            let db = db.lock().map_err(|_| STORAGE)?;
            db.execute(
                "DELETE FROM restore_review WHERE phase='sealed' AND review=?",
                [review],
            )?;
            return audit(&db, "local", "release", "manual-start-required", review);
        }
        let undo = action == "undo";
        if undo {
            if !matches!(phase.as_str(), "sealed" | "writing" | "undoing")
                || phase == "sealed" && digest(data)? != staged
            {
                return Err(CHANGED);
            }
        } else if action != "install"
            || phase != "review"
            || digest(data)? != original
            || digest(&self.path.join(review))? != staged
        {
            return Err(CHANGED);
        }
        let key = |id: &str| -> Result<String> {
            Ok(db.lock().map_err(|_| STORAGE)?.query_row(
                "SELECT key_ref FROM archives WHERE id=? AND invalid=0",
                [id],
                |r| r.get(0),
            )?)
        };
        // Re-read the protected preservation copy before touching the original.
        let preserve_key = key(&preserved)?;
        let parent = data.parent().ok_or(UNSAFE)?;
        let temp = tempfile::Builder::new()
            .prefix(".yz-incoming-")
            .tempdir_in(parent)
            .map_err(|_| IO)?;
        let scratch = temp.path().join("private");
        private::create_private_directory(&scratch).map_err(|_| UNSAFE)?;
        if undo {
            self.verify(&preserved, &preserve_key, Some(&scratch))?;
        } else {
            self.verify(&preserved, &preserve_key, None)?;
            self.verify(&archive, &key(&archive)?, Some(&scratch))?;
            super::restore::merge_auth(&scratch, data)?;
            inspect(&scratch, 0)?;
        }
        let expected = if undo { &original } else { &staged };
        if &digest(&scratch)? != expected {
            return Err(CHANGED);
        }
        let retained = parent.join(format!(".yz-retained-{}", id()));
        private::create_private_directory(&retained).map_err(|_| UNSAFE)?;
        sync(parent)?;
        {
            let mut db = db.lock().map_err(|_| STORAGE)?;
            let tx = db.transaction()?;
            if tx.execute(
                "UPDATE restore_review SET phase=? WHERE review=? AND phase=?",
                params![if undo { "undoing" } else { "writing" }, review, phase],
            )? != 1
            {
                return Err(CHANGED);
            }
            tx.execute("DELETE FROM platform_grants", [])?;
            tx.execute("UPDATE recovery SET op=NULL,instance=NULL,due=NULL,eligible=NULL,reason='MANUAL_REQUIRED'",[])?;
            audit(
                &tx,
                "local",
                action,
                "retained",
                retained
                    .file_name()
                    .and_then(|v| v.to_str())
                    .ok_or(UNSAFE)?,
            )?;
            tx.commit()?;
        }
        // On interruption only explicit undo is allowed. It reconstructs from
        // the encrypted preservation copy, never a partial retained directory.
        move_contents(data, &retained)?;
        move_contents(&scratch, data)?;
        if &digest(data)? != expected {
            return Err(CHANGED);
        }
        let db = db.lock().map_err(|_| STORAGE)?;
        if undo {
            db.execute("DELETE FROM restore_review WHERE phase='undoing'", [])?;
        } else {
            db.execute(
                "UPDATE restore_review SET phase='sealed' WHERE phase='writing'",
                [],
            )?;
        }
        Ok(())
    }
}
