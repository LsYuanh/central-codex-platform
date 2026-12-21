// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::{command::utf8, *};
use std::{collections::HashMap, io::Read, path::Component};

pub(super) struct Repo {
    pub git: Git,
    pub common: PathBuf,
    pub admin: PathBuf,
    pub data: PathBuf,
    kind: &'static str,
}

impl Repo {
    pub async fn open(git: Git, owner: &str) -> GitResult<Option<Self>> {
        let probe = git
            .run(&[
                "rev-parse",
                "--path-format=absolute",
                "--show-toplevel",
                "--absolute-git-dir",
                "--git-common-dir",
                "--show-superproject-working-tree",
            ])
            .await?;
        if !probe.ok() {
            let reason = probe.checked().unwrap_err();
            if reason == "GIT_NOT_REPOSITORY" {
                return Ok(None);
            }
            return Err(reason);
        }
        let fields = utf8(&probe.bytes)?.lines().collect::<Vec<_>>();
        if !(3..=4).contains(&fields.len()) {
            return Err("GIT_PATH_ENCODING_UNSUPPORTED".into());
        }
        let root = Path::new(fields[0]).canonicalize().map_err(io_error)?;
        let admin = Path::new(fields[1]).canonicalize().map_err(io_error)?;
        let common = Path::new(fields[2]).canonicalize().map_err(io_error)?;
        let data = metadata(owner, &common)?;
        let kind = if fields.get(3).is_some_and(|s| !s.is_empty()) {
            "submodule"
        } else if admin != common {
            "worktree"
        } else if root.ancestors().skip(1).any(|p| p.join(".git").exists()) {
            "nested"
        } else {
            "repository"
        };
        Ok(Some(Self {
            git: git.at(root),
            common,
            admin,
            data,
            kind,
        }))
    }
}

#[derive(Default, Clone)]
pub(super) struct FileChange {
    pub path: String,
    pub old: Option<String>,
    pub x: String,
    pub y: String,
    pub conflict: bool,
    pub submodule: bool,
    pub baseline: Option<String>,
}

impl FileChange {
    pub fn untracked(&self) -> bool {
        self.y == "?"
    }
    pub fn value(&self) -> Value {
        json!({"path":self.path,"oldPath":self.old,"index":self.x,"worktree":self.y,
            "conflict":self.conflict,"submodule":self.submodule,"baseline":self.baseline})
    }
    pub fn paths(&self) -> Vec<&str> {
        let mut paths = vec![self.path.as_str()];
        if let Some(old) = &self.old {
            paths.push(old);
        }
        paths
    }
}

#[derive(Default)]
pub(super) struct Snapshot {
    pub files: Vec<FileChange>,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub version: String,
    pub operation: Option<String>,
    pub ahead: u64,
    pub behind: u64,
}

fn safe_relative(path: &str) -> GitResult<()> {
    if path.is_empty()
        || Path::new(path)
            .components()
            .any(|part| !matches!(part, Component::Normal(s) if !s.eq_ignore_ascii_case(".git")))
    {
        return Err("GIT_INVALID_PATH".into());
    }
    Ok(())
}

pub(super) fn fingerprint(path: &Path, hash: &mut Sha256, git: &Git) -> GitResult<()> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            hash.update(b"missing");
            return Ok(());
        }
        Err(e) => return Err(io_error(e)),
    };
    if meta.is_symlink() {
        hash.update(b"link");
        hash.update(display_path(&fs::read_link(path).map_err(io_error)?));
    } else if meta.is_file() {
        hash.update(meta.len().to_le_bytes());
        let mut file = fs::File::open(path).map_err(io_error)?;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            if *git.cancel.borrow() {
                return Err("COMMAND_CANCELLED".into());
            }
            if std::time::Instant::now() >= git.deadline {
                return Err("COMMAND_TIMEOUT".into());
            }
            let size = file.read(&mut buffer).map_err(io_error)?;
            if size == 0 {
                break;
            }
            hash.update(&buffer[..size]);
        }
    } else {
        hash.update(b"other");
    }
    Ok(())
}

impl Snapshot {
    fn parse(bytes: &[u8]) -> GitResult<Self> {
        let mut state = Self::default();
        let mut entries = utf8(bytes)?.split_terminator('\0');
        while let Some(line) = entries.next() {
            if let Some(meta) = line.strip_prefix("# ") {
                if let Some((key, value)) = meta.split_once(' ') {
                    match key {
                        "branch.oid" if value != "(initial)" => state.head = Some(value.into()),
                        "branch.head" if value != "(detached)" => state.branch = Some(value.into()),
                        "branch.upstream" => state.upstream = Some(value.into()),
                        "branch.ab" => {
                            if let Some((ahead, behind)) = value.split_once(' ') {
                                state.ahead = ahead.trim_start_matches('+').parse().unwrap_or(0);
                                state.behind = behind.trim_start_matches('-').parse().unwrap_or(0);
                            }
                        }
                        _ => {}
                    }
                }
                continue;
            }
            let mut file = FileChange::default();
            if let Some(path) = line.strip_prefix("? ") {
                file.path = path.into();
                file.y = "?".into();
            } else {
                let count = match line.as_bytes().first() {
                    Some(b'1') => 9,
                    Some(b'2') => 10,
                    Some(b'u') => {
                        file.conflict = true;
                        11
                    }
                    _ => return Err("GIT_STATUS_INVALID".into()),
                };
                let parts = line.splitn(count, ' ').collect::<Vec<_>>();
                if parts.len() != count || parts[1].len() != 2 || !parts[1].is_ascii() {
                    return Err("GIT_STATUS_INVALID".into());
                }
                file.path = parts[count - 1].into();
                file.x = parts[1][..1].trim_matches('.').into();
                file.y = parts[1][1..].trim_matches('.').into();
                file.submodule = parts[2].starts_with('S');
                if count == 10 {
                    file.old = Some(entries.next().ok_or("GIT_STATUS_INVALID")?.into());
                }
            }
            safe_relative(&file.path)?;
            if let Some(old) = &file.old {
                safe_relative(old)?;
            }
            state.files.push(file);
        }
        Ok(state)
    }

    pub async fn read(repo: &Repo) -> GitResult<Self> {
        let git = &repo.git;
        let bytes = git
            .bytes(&[
                "status",
                "--porcelain=v2",
                "--branch",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=none",
                "--renames",
            ])
            .await?;
        let mut state = Self::parse(&bytes)?;
        let mut hash = Sha256::new();
        hash.update(display_path(&git.path));
        hash.update(&bytes);
        for name in [
            "MERGE_HEAD",
            "REBASE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-merge",
            "rebase-apply",
            "sequencer",
        ] {
            if repo.admin.join(name).exists() {
                state.operation = Some(name.to_owned());
                hash.update(name);
                break;
            }
        }
        let index = repo.admin.join("index");
        let mut files = Vec::new();
        for file in &state.files {
            if file.submodule {
                hash.update(
                    git.bytes(&[
                        "diff",
                        "--no-ext-diff",
                        "--no-textconv",
                        "--submodule=short",
                        "--",
                        &file.path,
                    ])
                    .await?,
                );
            }
            files.push(git.path.join(&file.path));
        }
        // File content, not just porcelain status flags, prevents replay after
        // an edit that leaves the same filename and XY code in the list.
        let git = git.clone();
        state.version = tokio::task::spawn_blocking(move || -> GitResult<String> {
            fingerprint(&index, &mut hash, &git)?;
            for path in files {
                fingerprint(&path, &mut hash, &git)?;
            }
            Ok(format!("{:x}", hash.finalize()))
        })
        .await
        .map_err(|_| "GIT_SNAPSHOT_FAILED")??;
        Ok(state)
    }

    pub fn check(&self, params: &Value) -> GitResult<()> {
        if params["version"].as_str() != Some(&self.version) {
            return Err("GIT_VERSION_CONFLICT".into());
        }
        Ok(())
    }

    pub async fn recheck(&self, repo: &Repo) -> GitResult<()> {
        if Self::read(repo).await?.version != self.version {
            return Err("GIT_VERSION_CONFLICT".into());
        }
        Ok(())
    }

    pub fn clean(&self) -> bool {
        self.files.is_empty() && self.operation.is_none()
    }

    pub fn lookup(&self, path: &str) -> GitResult<&FileChange> {
        self.files
            .iter()
            .find(|f| f.path == path)
            .ok_or_else(|| "GIT_FILE_CHANGED".into())
    }

    pub async fn with_base(&self, repo: &Repo, base: &str) -> GitResult<Vec<FileChange>> {
        let mut files = self.files.clone();
        let mut positions: HashMap<String, usize> = files
            .iter()
            .enumerate()
            .map(|(i, f)| (f.path.clone(), i))
            .collect();
        let raw = repo
            .git
            .bytes(&[
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--name-status",
                "-z",
                "--find-renames",
                base,
                "--",
            ])
            .await?;
        let mut values = utf8(&raw)?.split_terminator('\0');
        while let Some(status) = values.next() {
            let first = values.next().ok_or("GIT_STATUS_INVALID")?;
            safe_relative(first)?;
            let (path, old) = if status.starts_with(['R', 'C']) {
                (
                    values.next().ok_or("GIT_STATUS_INVALID")?,
                    Some(first.to_owned()),
                )
            } else {
                (first, None)
            };
            safe_relative(path)?;
            let index = *positions.entry(path.to_owned()).or_insert_with(|| {
                files.push(FileChange {
                    path: path.into(),
                    ..Default::default()
                });
                files.len() - 1
            });
            files[index].baseline = Some(status.into());
            if files[index].old.is_none() {
                files[index].old = old;
            }
        }
        Ok(files)
    }

    pub async fn inspect(&self, repo: &Repo, p: &Value) -> GitResult<Value> {
        if !p["version"].is_null() {
            self.check(p)?;
        }
        let base = if let Some(name) = p["base"].as_str().filter(|s| !s.trim().is_empty()) {
            Some(repo.git.resolve(name).await?)
        } else {
            self.head.clone()
        };
        let expanded;
        let files = if let Some(id) = base
            .as_deref()
            .filter(|id| Some(*id) != self.head.as_deref())
        {
            expanded = self.with_base(repo, id).await?;
            &expanded
        } else {
            &self.files
        };
        let offset = p["offset"].as_u64().unwrap_or(0) as usize;
        if offset > files.len() {
            return Err("GIT_OFFSET_INVALID".into());
        }
        let end = (offset + 150).min(files.len());
        let rows = files[offset..end]
            .iter()
            .map(FileChange::value)
            .collect::<Vec<_>>();
        let receipts = load(&repo.data.join("receipts.json"), json!([]))?;
        let recent = receipts
            .as_array()
            .ok_or("GIT_METADATA_CORRUPT")?
            .iter()
            .rev()
            .take(12)
            .collect::<Vec<_>>();
        Ok(json!({
            "kind":repo.kind,"git":true,"gh":program("gh").is_some(),
            "path":display_path(&repo.git.path),"repositoryId":digest(display_path(&repo.common)),
            "head":self.head,"branch":self.branch,"upstream":self.upstream,"ahead":self.ahead,"behind":self.behind,
            "clean":self.clean(),"operation":self.operation,"conflicts":self.files.iter().any(|f| f.conflict),
            "version":self.version,"files":rows,"offset":offset,"nextOffset":(end<files.len()).then_some(end),
            "total":files.len(),"base":base,"remotes":remote::list(repo).await?,"receipts":recent,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_porcelain_v2() {
        let state = Snapshot::parse(b"# branch.oid (initial)\0# branch.head main\0# branch.ab +1 -2\02 R. N... 100644 100644 100644 xxx yyy R100 new name\0old name\0? --arg\0u UU N... x x x x a b c conflicted\0").unwrap();
        assert!(state.head.is_none());
        assert_eq!(state.files[0].old.as_deref(), Some("old name"));
        assert_eq!(state.files[1].path, "--arg");
        assert!(state.files[2].conflict);
        assert_eq!((state.ahead, state.behind), (1, 2));
        assert!(Snapshot::parse(b"? ../outer\0").is_err());
    }
}
