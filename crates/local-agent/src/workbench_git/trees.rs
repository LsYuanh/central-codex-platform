// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::{command::utf8, *};
use std::collections::HashMap;

const MARKER: &str = "yuanzhou-owner-v1";

fn record_path(repo: &Repo, path: &Path) -> PathBuf {
    repo.data
        .join("trees")
        .join(format!("{}.json", digest(display_path(path))))
}

fn busy(path: &Path) -> bool {
    actions::busy_in(path)
        || crate::process_sessions::busy_in(path)
        || crate::workbench_terminal::busy_in(path)
}

fn stable_target(repo: &Repo, path: &str) -> GitResult<PathBuf> {
    validate_path(path)?;
    let target = repo.git.path.parent().ok_or("GIT_INVALID_PATH")?.join(path);
    let parent = target
        .parent()
        .ok_or("GIT_INVALID_PATH")?
        .canonicalize()
        .map_err(io_error)?;
    let leaf = target.file_name().ok_or("GIT_INVALID_PATH")?;
    let path = parent.join(leaf);
    if path.starts_with(&repo.git.path)
        || path.starts_with(&repo.common)
        || fs::symlink_metadata(&path).is_ok()
    {
        return Err("GIT_WORKTREE_OCCUPIED".into());
    }
    Ok(path)
}

#[cfg(windows)]
fn available(parent: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            free: *mut u64,
            total: *mut u64,
            available: *mut u64,
        ) -> i32;
    }
    let name: Vec<_> = parent.as_os_str().encode_wide().chain([0]).collect();
    let mut bytes = 0;
    // SAFETY: the UTF-16 directory string is terminated and the output pointer
    // lives for this synchronous call; Windows accepts null optional outputs.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            name.as_ptr(),
            &mut bytes,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    (ok != 0).then_some(bytes)
}
#[cfg(unix)]
fn available(parent: &Path) -> Option<u64> {
    use std::os::unix::ffi::OsStrExt;
    let path = std::ffi::CString::new(parent.as_os_str().as_bytes()).ok()?;
    let mut info = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: statvfs initializes the structure on success.
    if unsafe { libc::statvfs(path.as_ptr(), info.as_mut_ptr()) } != 0 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    Some((info.f_bavail as u64).saturating_mul(info.f_frsize as u64))
}

async fn ensure_space(git: &Git, base: &str, target: &Path) -> GitResult<()> {
    let parent = target.parent().ok_or("GIT_INVALID_PATH")?;
    if let Some(free) = available(parent) {
        let listing = git.bytes(&["ls-tree", "-rlz", base]).await?;
        let bytes = listing
            .split(|b| *b == 0)
            .filter_map(|line| line.split(|b| *b == b'\t').next())
            .filter_map(|line| {
                std::str::from_utf8(line)
                    .ok()?
                    .split_whitespace()
                    .nth(3)?
                    .parse::<u64>()
                    .ok()
            })
            .fold(0u64, u64::saturating_add);
        if bytes > free {
            return Err("GIT_INSUFFICIENT_SPACE".into());
        }
    }
    Ok(())
}

async fn managed(repo: &Repo, owner: &str, path: &Path) -> GitResult<(Repo, Value)> {
    // Bind both the physical path and the worktree's Git admin directory.
    // Replacing the directory or recreating a Git worktree at the same name
    // must not transfer the original task's permission to clean it up.
    let data = load(&record_path(repo, path), Value::Null)?;
    if data["origin"] != display_path(&repo.git.path) || data["path"] != display_path(path) {
        return Err("GIT_WORKTREE_NOT_OWNED".into());
    }
    let source = Repo::open(repo.git.at(path.to_owned()), owner)
        .await?
        .ok_or("GIT_WORKTREE_NOT_OWNED")?;
    if source.common != repo.common
        || source.git.path != path
        || source.admin == repo.admin
        || !source.admin.starts_with(repo.common.join("worktrees"))
        || data["admin"] != display_path(&source.admin)
        || fs::read_to_string(source.admin.join(MARKER))
            .ok()
            .as_deref()
            != data["id"].as_str()
        || data["id"].as_str().is_none()
    {
        return Err("GIT_WORKTREE_NOT_OWNED".into());
    }
    Ok((source, data))
}

async fn copied_changes(
    repo: &Repo,
    state: &Snapshot,
    head: &str,
) -> GitResult<(String, Vec<u8>, Vec<u8>)> {
    let temp = tempfile::tempdir().map_err(io_error)?;
    let index = temp.path().join("copy.index");
    fs::copy(repo.admin.join("index"), &index).map_err(io_error)?;
    let git = repo.git.indexed(index);
    let staged = git.text(&["write-tree"]).await?;
    git.bytes(&["add", "--all", "--", "."]).await?;
    let work = git.text(&["write-tree"]).await?;
    let first = git
        .bytes(&[
            "diff",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
            head,
            &staged,
            "--",
        ])
        .await?;
    let second = git
        .bytes(&[
            "diff",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
            &staged,
            &work,
            "--",
        ])
        .await?;
    state.recheck(repo).await?;
    Ok((work, first, second))
}

async fn create(repo: &Repo, state: &Snapshot, owner: &str, p: &Value) -> GitResult<Value> {
    let head = state.head.as_deref().ok_or("GIT_INITIAL_COMMIT_REQUIRED")?;
    let base = repo.git.resolve(p["base"].as_str().unwrap_or(head)).await?;
    let path = stable_target(repo, required(p, "newPath")?)?;
    let branch = p["branch"].as_str().filter(|s| !s.is_empty());
    if let Some(name) = branch {
        repo.git.branch(name).await?;
        if repo
            .git
            .run(&[
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/{name}"),
            ])
            .await?
            .ok()
        {
            return Err("GIT_BRANCH_EXISTS".into());
        }
    }
    let carry = p["includeChanges"] == true && !state.files.is_empty();
    if carry && (state.files.iter().any(|f| f.conflict || f.submodule) || state.operation.is_some())
    {
        return Err("GIT_RESOLVE_FIRST".into());
    }
    ensure_space(&repo.git, &base, &path).await?;
    let changes = if carry {
        Some(copied_changes(repo, state, head).await?)
    } else {
        None
    };
    let target = display_path(&path);
    let mut args = vec!["worktree", "add"];
    if let Some(name) = branch {
        args.extend(["-b", name]);
    } else {
        args.push("--detach");
    }
    args.extend(["--", &target, &base]);
    state.recheck(repo).await?;
    repo.git.bytes(&args).await?;
    // A partial setup is never grounds to recursively delete a directory.
    // Register the worktree first, then let the user retry only preparation.
    let source = Repo::open(repo.git.at(path.clone()), owner)
        .await?
        .ok_or("GIT_WORKTREE_CREATED_CHECK_REQUIRED")?;
    if source.common != repo.common || !source.admin.starts_with(repo.common.join("worktrees")) {
        return Err("GIT_WORKTREE_CREATED_CHECK_REQUIRED".into());
    }
    let id = Uuid::new_v4().to_string();
    let mut marker = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(source.admin.join(MARKER))
        .map_err(io_error)?;
    marker.write_all(id.as_bytes()).map_err(io_error)?;
    let record = record_path(repo, &source.git.path);
    let mut data = json!({"id":id,"path":display_path(&source.git.path),"base":base,"branch":branch,
        "origin":display_path(&repo.git.path),"admin":display_path(&source.admin),"createdAt":now(),"carried":false});
    save(&record, &data)?;
    if let Some((mut work, staged, unstaged)) = changes {
        let copy: GitResult<()> = async {
            if !staged.is_empty() {
                source
                    .git
                    .feed(&["apply", "--index", "--whitespace=nowarn", "-"], &staged)
                    .await?;
            }
            if !unstaged.is_empty() {
                source
                    .git
                    .feed(&["apply", "--whitespace=nowarn", "-"], &unstaged)
                    .await?;
            }
            if head != base {
                let tmp = tempfile::tempdir().map_err(io_error)?;
                let overlay = source.git.indexed(tmp.path().join("baseline.index"));
                overlay.bytes(&["read-tree", &base]).await?;
                overlay.bytes(&["add", "--all", "--", "."]).await?;
                work = overlay.text(&["write-tree"]).await?;
            }
            // Keep the exact carried baseline reachable until the tree is
            // removed. Handback excludes changes already in the origin.
            source
                .git
                .bytes(&[
                    "update-ref",
                    &format!("refs/yuanzhou/baselines/{id}"),
                    &work,
                ])
                .await?;
            Ok(())
        }
        .await;
        if let Err(error) = copy {
            data["warning"] = json!(format!("GIT_WORKTREE_COPY_INCOMPLETE: {error}"));
        } else {
            data["carried"] = json!(true);
            data["baselineTree"] = json!(work);
        }
        save(&record, &data)?;
    }
    Ok(data)
}

async fn is_ancestor(git: &Git, left: &str, right: &str) -> GitResult<bool> {
    let result = git
        .run(&["merge-base", "--is-ancestor", left, right])
        .await?;
    match result.code {
        Some(0) => Ok(true),
        Some(1) => Ok(false),
        _ => Err("GIT_HISTORY_UNAVAILABLE".into()),
    }
}

async fn ignored(source: &Repo) -> GitResult<Vec<String>> {
    let bytes = source
        .git
        .bytes(&[
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "-z",
        ])
        .await?;
    Ok(utf8(&bytes)?
        .split_terminator('\0')
        .map(str::to_owned)
        .collect())
}

// Git status omits ignored files. Bind explicit deletion confirmation to
// their contents as well as names, including same-size, same-mtime rewrites.
async fn ignored_version(source: &Repo, names: &[String]) -> GitResult<String> {
    let git = source.git.clone();
    let names = names.to_owned();
    tokio::task::spawn_blocking(move || {
        let mut hash = Sha256::new();
        for name in names {
            let path = git.path.join(&name);
            let info = fs::symlink_metadata(&path).map_err(io_error)?;
            if !info.is_file() && !info.is_symlink() {
                return Err("GIT_WORKTREE_IGNORED".into());
            }
            let mut content = Sha256::new();
            snapshot::fingerprint(&path, &mut content, &git)?;
            hash.update(name.as_bytes());
            hash.update([0]);
            hash.update(content.finalize());
        }
        Ok(format!("{:x}", hash.finalize()))
    })
    .await
    .map_err(|_| "GIT_SNAPSHOT_FAILED")?
}

async fn rows(repo: &Repo, state: &Snapshot, owner: &str) -> GitResult<Value> {
    let raw = repo
        .git
        .bytes(&["worktree", "list", "--porcelain", "-z"])
        .await?;
    let mut entries = Vec::new();
    for group in utf8(&raw)?.split("\0\0") {
        let fields = group
            .split('\0')
            .map(|line| line.split_once(' ').unwrap_or((line, "")))
            .collect::<HashMap<_, _>>();
        let Some(raw_path) = fields.get("worktree") else {
            continue;
        };
        let path = Path::new(raw_path).canonicalize().ok();
        let mut row = json!({"path":raw_path,"head":fields.get("HEAD"),
            "branch":fields.get("branch").map(|v|v.trim_start_matches("refs/heads/")),
            "locked":fields.contains_key("locked"),"prunable":fields.contains_key("prunable"),
            "current":path.as_ref()==Some(&repo.git.path),"managed":false});
        if let Some(path) = path {
            row["path"] = json!(display_path(&path));
            if let Ok((source, record)) = managed(repo, owner, &path).await {
                let active = Snapshot::read(&source).await?;
                let ignored = ignored(&source).await?;
                row["managed"] = json!(true);
                row["base"] = record["base"].clone();
                row["warning"] = record["warning"].clone();
                row["handed"] = record["handed"].clone();
                row["dirty"] = json!(!active.clean());
                row["busy"] = json!(busy(&path));
                row["version"] = json!(active.version);
                row["ignored"] = json!(ignored.len());
                row["ignoredPreview"] = json!(ignored.iter().take(8).collect::<Vec<_>>());
                row["ignoredVersion"] = json!(ignored_version(&source, &ignored).await?);
                if let (Some(left), Some(right)) = (&active.head, &state.head) {
                    row["pending"] = json!(
                        record["handed"] != *left && !is_ancestor(&source.git, left, right).await?
                    );
                }
            }
        }
        entries.push(row);
    }
    Ok(json!({"rows":entries,"version":state.version}))
}

async fn remove(
    repo: &Repo,
    state: &Snapshot,
    source: &Repo,
    current: &Snapshot,
    data: &Value,
    p: &Value,
) -> GitResult<Value> {
    if !current.clean() {
        return Err("GIT_WORKTREE_DIRTY".into());
    }
    if busy(&source.git.path) {
        return Err("GIT_WORKTREE_BUSY".into());
    }
    let head = current
        .head
        .as_deref()
        .ok_or("GIT_INITIAL_COMMIT_REQUIRED")?;
    let origin = state.head.as_deref().ok_or("GIT_INITIAL_COMMIT_REQUIRED")?;
    let mut rescue_branch = None;
    if data["handed"] != head && !is_ancestor(&repo.git, head, origin).await? {
        if p["keepBranch"] != true {
            return Err("GIT_WORKTREE_UNMERGED".into());
        }
        if current.branch.is_none() {
            let name = required(p, "keepBranchName")?;
            repo.git.branch(name).await?;
            rescue_branch = Some(name);
        }
    }
    let files = ignored(source).await?;
    if !files.is_empty()
        && (p["deleteIgnored"] != true
            || p["ignoredVersion"] != ignored_version(source, &files).await?)
    {
        return Err("GIT_WORKTREE_IGNORED".into());
    }
    state.recheck(repo).await?;
    current.recheck(source).await?;
    if busy(&source.git.path) {
        return Err("GIT_WORKTREE_BUSY".into());
    }
    if ignored(source).await? != files {
        return Err("GIT_WORKTREE_IGNORED".into());
    }
    if let Some(name) = rescue_branch {
        repo.git.bytes(&["branch", name, head]).await?;
    }
    let target = display_path(&source.git.path);
    // No --force, branch deletion or recursive filesystem fallback.
    repo.git
        .bytes(&["worktree", "remove", "--", &target])
        .await?;
    let mut notice = false;
    if data["baselineTree"].is_string() {
        let reference = format!("refs/yuanzhou/baselines/{}", required(data, "id")?);
        notice = repo
            .git
            .bytes(&[
                "update-ref",
                "-d",
                &reference,
                required(data, "baselineTree")?,
            ])
            .await
            .is_err();
    }
    if fs::remove_file(record_path(repo, &source.git.path)).is_err() {
        notice = true;
    }
    Ok(json!({"path":target,"removed":true,"metadataPending":notice,"branchRetained":true}))
}

async fn handoff(
    repo: &Repo,
    state: &Snapshot,
    source: &Repo,
    current: &Snapshot,
    mut data: Value,
    p: &Value,
    apply: bool,
) -> GitResult<Value> {
    if current.operation.is_some()
        || state.operation.is_some()
        || current
            .files
            .iter()
            .chain(state.files.iter())
            .any(|file| file.conflict)
    {
        return Err("GIT_RESOLVE_FIRST".into());
    }
    let head = current
        .head
        .as_deref()
        .ok_or("GIT_INITIAL_COMMIT_REQUIRED")?;
    let target = state.head.as_deref().ok_or("GIT_INITIAL_COMMIT_REQUIRED")?;
    let base = data["baselineTree"]
        .as_str()
        .unwrap_or(required(&data, "base")?);
    let temp = tempfile::tempdir().map_err(io_error)?;
    let index = temp.path().join("preview.index");
    fs::copy(source.admin.join("index"), &index).map_err(io_error)?;
    let snapshot = source.git.indexed(index);
    let mut names = Vec::new();
    for entry in current.files.iter().filter(|f| f.untracked()) {
        names.extend_from_slice(entry.path.as_bytes());
        names.push(0);
    }
    if !names.is_empty() {
        snapshot
            .feed(
                &[
                    "add",
                    "--intent-to-add",
                    "--pathspec-from-file=-",
                    "--pathspec-file-nul",
                ],
                &names,
            )
            .await?;
    }
    let patch = snapshot
        .bytes(&[
            "diff",
            "--binary",
            "--no-ext-diff",
            "--no-textconv",
            "--full-index",
            base,
            "--",
        ])
        .await?;
    let summary = snapshot
        .text(&[
            "diff",
            "--stat",
            "--no-ext-diff",
            "--no-textconv",
            base,
            "--",
        ])
        .await?;
    let commits = source
        .git
        .text(&["log", "--format=%h %s", "-30", &format!("{target}..{head}")])
        .await?;
    let ff = current.clean()
        && state.clean()
        && head != target
        && is_ancestor(&source.git, target, head).await?;
    let can_patch = !patch.is_empty()
        && repo
            .git
            .feed(&["apply", "--check", "--whitespace=nowarn", "-"], &patch)
            .await
            .is_ok();
    let preview = digest(format!(
        "{}:{}:{}",
        state.version,
        current.version,
        digest(&patch)
    ));
    if !apply {
        return Ok(
            json!({"previewId":preview,"target":display_path(&repo.git.path),"tree":display_path(&source.git.path),
            "version":state.version,"sourceVersion":current.version,"targetHead":target,"head":head,
            "commits":commits,"patchBytes":patch.len(),"canPatch":can_patch,"canFastForward":ff,
            "summary":summary.chars().take(64000).collect::<String>(),"truncated":summary.chars().count()>64000,
            "targetChanges":state.files.len(),"sourceChanges":current.files.len()}),
        );
    }
    if p["previewId"] != preview {
        return Err("GIT_VERSION_CONFLICT".into());
    }
    if busy(&source.git.path) {
        return Err("GIT_WORKTREE_BUSY".into());
    }
    // Keep an incremental handback anchor. A later patch should contain only
    // edits made since the last accepted transfer, even on a dirty tree.
    snapshot.bytes(&["add", "--all", "--", "."]).await?;
    let accepted = snapshot.text(&["write-tree"]).await?;
    current.recheck(source).await?;
    state.recheck(repo).await?;
    match required(p, "mode")? {
        "commits" if ff => {
            repo.git
                .bytes(&[
                    "merge",
                    "--ff-only",
                    "--no-autostash",
                    "--no-overwrite-ignore",
                    head,
                ])
                .await?;
        }
        "patch" if can_patch => {
            repo.git
                .feed(&["apply", "--whitespace=nowarn", "-"], &patch)
                .await?;
        }
        _ => return Err("GIT_HANDOFF_CONFLICT".into()),
    }
    let reference = format!("refs/yuanzhou/baselines/{}", required(&data, "id")?);
    source
        .git
        .bytes(&["update-ref", &reference, &accepted])
        .await
        .map_err(|_| "GIT_RESULT_UNKNOWN")?;
    data["baselineTree"] = json!(accepted);
    data["handed"] = json!(head);
    data["handedAt"] = json!(now());
    save(&record_path(repo, &source.git.path), &data).map_err(|_| "GIT_RESULT_UNKNOWN")?;
    let result = Snapshot::read(repo)
        .await
        .map_err(|_| "GIT_RESULT_UNKNOWN")?;
    Ok(
        json!({"head":result.head,"version":result.version,"changed":result.files.len(),"sourceRetained":true}),
    )
}

pub(super) async fn call(
    repo: &Repo,
    state: &Snapshot,
    owner: &str,
    action: &str,
    p: &Value,
) -> GitResult<Value> {
    match action {
        "worktrees" => return rows(repo, state, owner).await,
        "worktree.create" => return create(repo, state, owner, p).await,
        _ => {}
    }
    let path = crate::workspace::resolve(&repo.git.path, required(p, "tree")?)?;
    let (source, data) = managed(repo, owner, &path).await?;
    let current = Snapshot::read(&source).await?;
    if action == "handoff.preview" {
        return handoff(repo, state, &source, &current, data, p, false).await;
    }
    if p["sourceVersion"] != current.version {
        return Err("GIT_VERSION_CONFLICT".into());
    }
    match action {
        "worktree.remove" => remove(repo, state, &source, &current, &data, p).await,
        "handoff.apply" => handoff(repo, state, &source, &current, data, p, true).await,
        _ => Err("GIT_ACTION_UNSUPPORTED".into()),
    }
}
