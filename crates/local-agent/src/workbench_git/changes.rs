// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::{snapshot::FileChange, *};
use std::ops::Range;

// The caller selects IDs, never patch text. Rebuild the patch from the current
// file and index so a stale selection cannot be applied to unrelated content.
struct Hunk {
    id: String,
    span: Range<usize>,
}

fn hunks(bytes: &[u8]) -> Vec<Hunk> {
    let mut offsets = Vec::new();
    let mut at = 0;
    for line in bytes.split_inclusive(|b| *b == b'\n') {
        if line.starts_with(b"@@ ") {
            offsets.push(at);
        }
        at += line.len();
    }
    offsets.push(bytes.len());
    offsets
        .windows(2)
        .map(|window| {
            let span = window[0]..window[1];
            Hunk {
                id: digest(&bytes[span.clone()]),
                span,
            }
        })
        .collect()
}

fn selectable(file: &FileChange, scope: &str, patch: &[u8]) -> bool {
    // A path rename, mode change or binary blob is a file-level operation.
    matches!(scope, "index" | "worktree")
        && !file.submodule
        && !file.conflict
        && (if scope == "index" { &file.x } else { &file.y }) == "M"
        && !patch.starts_with(b"diff --cc ")
        && !patch
            .split(|b| *b == b'\n')
            .any(|line| line.starts_with(b"old mode "))
}

pub(super) async fn patch(
    repo: &Repo,
    file: &FileChange,
    scope: &str,
    base: Option<&str>,
    binary: bool,
) -> GitResult<Vec<u8>> {
    let mut args = vec![
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--full-index",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--unified=3",
        "--submodule=short",
    ];
    if binary {
        args.push("--binary");
    }
    if file.untracked() && scope != "index" {
        args.extend(["--no-index", "--", "/dev/null", &file.path]);
        let output = repo.git.run(&args).await?;
        if output.code == Some(1) {
            return Ok(output.bytes);
        }
        return output.checked();
    }
    args.push("--find-renames");
    match scope {
        "index" => args.push("--cached"),
        "base" => args.push(base.ok_or("GIT_BASE_REQUIRED")?),
        "worktree" => {}
        _ => return Err("GIT_SCOPE_INVALID".into()),
    }
    args.push("--");
    if scope == "worktree" {
        args.push(&file.path);
    } else {
        args.extend(file.paths());
    }
    repo.git.bytes(&args).await
}

fn slice(patch: &[u8], file: &FileChange, scope: &str, selection: &Value) -> GitResult<Vec<u8>> {
    if selection["hunks"].is_null() {
        return Ok(patch.to_vec());
    }
    if !selectable(file, scope, patch) {
        return Err("GIT_FILE_ONLY".into());
    }
    let ids = selection["hunks"]
        .as_array()
        .ok_or("GIT_INVALID_SELECTION")?;
    if ids.is_empty() {
        return Err("GIT_EMPTY_SELECTION".into());
    }
    let ranges = hunks(patch);
    let end = ranges.first().ok_or("GIT_HUNK_CHANGED")?.span.start;
    let mut selected = patch[..end].to_vec();
    let mut count = 0;
    for range in ranges {
        if ids.iter().any(|v| v.as_str() == Some(&range.id)) {
            selected.extend_from_slice(&patch[range.span]);
            count += 1;
        }
    }
    if count != ids.len() {
        return Err("GIT_HUNK_CHANGED".into());
    }
    Ok(selected)
}

fn line_start(token: Option<&str>) -> usize {
    token
        .and_then(|v| v.get(1..))
        .and_then(|v| v.split(',').next())
        .and_then(|v| v.parse().ok())
        .unwrap_or(0)
}

fn render(patch: &[u8], offset: usize) -> (Vec<Value>, Option<usize>) {
    let ranges = hunks(patch);
    let mut hunk = None;
    let (mut position, mut old, mut new, mut ordinal, mut size) = (0, 0, 0, 0, 0);
    let mut rows = Vec::new();
    let mut ranges = ranges.into_iter().peekable();
    for line in patch.split_inclusive(|b| *b == b'\n') {
        let text = String::from_utf8_lossy(line);
        let (kind, left, right) = if ranges.peek().is_some_and(|h| h.span.start == position) {
            hunk = ranges.next().map(|h| h.id);
            let mut parts = text.split_whitespace().skip(1);
            old = line_start(parts.next());
            new = line_start(parts.next());
            ("hunk", None, None)
        } else if hunk.is_none() || line.starts_with(b"\\") {
            ("header", None, None)
        } else if line.starts_with(b"+") {
            new += 1;
            ("add", None, Some(new - 1))
        } else if line.starts_with(b"-") {
            old += 1;
            ("delete", Some(old - 1), None)
        } else {
            new += 1;
            old += 1;
            ("context", Some(old - 1), Some(new - 1))
        };
        position += line.len();
        let text = text.trim_end_matches(['\r', '\n']);
        let mut start = 0;
        loop {
            // Split exceptionally long lines only at UTF-8 boundaries. Each
            // continuation retains its source location and hunk identity.
            let mut end = (start + 4096).min(text.len());
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            if ordinal >= offset {
                if rows.len() >= 160 || size >= 64 * 1024 {
                    return (rows, Some(ordinal));
                }
                rows.push(
                    json!({"kind":kind,"text":&text[start..end],"left":left,"right":right,
                    "hunk":hunk,"continued":start>0}),
                );
                size += end - start;
            }
            ordinal += 1;
            if end == text.len() {
                break;
            }
            start = end;
        }
    }
    (rows, None)
}

pub(super) async fn diff(repo: &Repo, state: &Snapshot, p: &Value) -> GitResult<Value> {
    state.check(p)?;
    let path = required(p, "file")?;
    let scope = required(p, "scope")?;
    if !matches!(scope, "worktree" | "index" | "base") {
        return Err("GIT_SCOPE_INVALID".into());
    }
    let base = if scope == "base" {
        Some(repo.git.resolve(required(p, "base")?).await?)
    } else {
        state.head.clone()
    };
    let expanded;
    let file = if scope == "base" {
        expanded = state
            .with_base(repo, base.as_deref().ok_or("GIT_BASE_REQUIRED")?)
            .await?;
        expanded
            .iter()
            .find(|entry| entry.path == path)
            .ok_or("GIT_FILE_CHANGED")?
    } else {
        state.lookup(path)?
    };
    let bytes = patch(repo, file, scope, base.as_deref(), false).await?;
    let patch_id = digest(&bytes);
    if p["patchId"].as_str().is_some_and(|id| id != patch_id) {
        return Err("GIT_VERSION_CONFLICT".into());
    }
    let offset = p["offset"].as_u64().unwrap_or(0) as usize;
    let (lines, next) = render(&bytes, offset);
    let binary = bytes
        .split(|b| *b == b'\n')
        .any(|line| line.starts_with(b"Binary files "));
    Ok(
        json!({"file":path,"scope":scope,"base":base,"version":state.version,"patchId":patch_id,
        "selectable":!binary && selectable(file,scope,&bytes),"binary":binary,"lines":lines,
        "offset":offset,"nextOffset":next,"bytes":bytes.len()}),
    )
}

fn selections<'a>(
    state: &'a Snapshot,
    p: &'a Value,
) -> GitResult<Vec<(&'a FileChange, &'a Value)>> {
    let mut result = Vec::new();
    let mut seen = HashSet::new();
    for selection in p["files"].as_array().ok_or("GIT_EMPTY_SELECTION")? {
        let path = required(selection, "path")?;
        if !seen.insert(path) {
            return Err("GIT_INVALID_SELECTION".into());
        }
        let file = state.lookup(path)?;
        result.push((file, selection));
    }
    if result.is_empty() {
        return Err("GIT_EMPTY_SELECTION".into());
    }
    Ok(result)
}

pub(super) async fn apply(
    repo: &Repo,
    state: &Snapshot,
    action: &str,
    p: &Value,
) -> GitResult<Value> {
    let choices = selections(state, p)?;
    if action == "commit" {
        if state.operation.is_some() || state.files.iter().any(|f| f.conflict) {
            return Err("GIT_RESOLVE_FIRST".into());
        }
        let message = required(p, "message")?;
        // The real index stays intact. Only the selected staged changes are
        // applied to a temporary index based on HEAD. After commit any other
        // staged or unstaged changes remain in their original areas.
        let tmp = tempfile::tempdir().map_err(io_error)?;
        let selected = repo.git.indexed(tmp.path().join("selected.index"));
        if let Some(head) = &state.head {
            selected.bytes(&["read-tree", head]).await?;
        } else {
            selected.bytes(&["read-tree", "--empty"]).await?;
        }
        for (file, selection) in &choices {
            if file.x.is_empty() {
                return Err("GIT_STAGE_FIRST".into());
            }
            let bytes = patch(repo, file, "index", None, true).await?;
            let piece = slice(&bytes, file, "index", selection)?;
            selected
                .feed(&["apply", "--cached", "--whitespace=nowarn", "-"], &piece)
                .await?;
        }
        state.recheck(repo).await?;
        let receipt = receipt(
            repo,
            action,
            state
                .branch
                .as_deref()
                .or(state.head.as_deref())
                .unwrap_or("HEAD"),
        )?;
        let result = async {
            selected
                .feed(&["commit", "--file=-"], message.as_bytes())
                .await?;
            let id = selected
                .resolve("HEAD")
                .await
                .map_err(|_| "GIT_RESULT_UNKNOWN")?;
            Ok(json!({"head":id,"files":choices.len()}))
        }
        .await;
        return finish(repo, receipt, result);
    }
    let scope = if action == "unstage" {
        "index"
    } else {
        "worktree"
    };
    // Never run a blanket git clean. For a deliberately selected untracked
    // file reverse exactly the generated creation patch (including binary data).
    let partial = choices
        .iter()
        .any(|(file, s)| !s["hunks"].is_null() || action == "discard" && file.untracked());
    let mut paths = Vec::new();
    for (file, _) in &choices {
        if file.conflict && action != "stage" {
            return Err("GIT_RESOLVE_FIRST".into());
        }
        if (scope == "index" && file.x.is_empty()) || (scope == "worktree" && file.y.is_empty()) {
            return Err("GIT_FILE_CHANGED".into());
        }
        if scope == "index" || file.y == "R" {
            paths.extend(file.paths());
        } else {
            paths.push(&file.path);
        }
    }
    if partial {
        let mut patchset = Vec::new();
        for (file, selection) in &choices {
            let bytes = patch(repo, file, scope, None, true).await?;
            patchset.extend_from_slice(&slice(&bytes, file, scope, selection)?);
        }
        state.recheck(repo).await?;
        let mut args = vec!["apply", "--whitespace=nowarn"];
        if action != "discard" {
            args.push("--cached");
        }
        if action != "stage" {
            args.push("--reverse");
        }
        args.push("-");
        repo.git.feed(&args, &patchset).await?;
    } else {
        let mut args = match action {
            "stage" => vec!["add", "--all", "--"],
            "unstage" if state.head.is_none() => vec!["update-index", "--force-remove", "--"],
            "unstage" => vec!["restore", "--staged", "--"],
            "discard" => vec!["restore", "--worktree", "--"],
            _ => return Err("GIT_ACTION_UNSUPPORTED".into()),
        };
        args.extend(paths);
        state.recheck(repo).await?;
        repo.git.bytes(&args).await?;
    }
    Ok(json!({"action":action,"files":choices.len()}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hunk_ids_are_bound_to_the_generated_patch() {
        let patch =
            b"diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-a\n+b\n@@ -9 +9 @@\n-c\n+d\n";
        let file = FileChange {
            x: "M".into(),
            ..Default::default()
        };
        let ranges = hunks(patch);
        assert_eq!(ranges.len(), 2);
        let first = slice(patch, &file, "index", &json!({"hunks":[ranges[0].id]})).unwrap();
        assert!(first.ends_with(b"+b\n"));
        assert!(slice(patch, &file, "index", &json!({"hunks":["wrong"]})).is_err());
        let (rows, next) = render(patch, 0);
        assert!(next.is_none());
        assert_eq!(rows.last().unwrap()["right"], 9);
    }
}
