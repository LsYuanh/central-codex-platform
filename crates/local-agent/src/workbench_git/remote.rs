// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;
use url::Url;

struct Remote {
    name: String,
    fetch: String,
    push: Vec<String>,
    version: String,
    project: Option<String>,
}

fn sanitize(raw: &str) -> GitResult<String> {
    if raw.contains(['\n', '\r', '\0']) || raw.starts_with('-') {
        return Err("GIT_REMOTE_INVALID".into());
    }
    if Path::new(raw).is_absolute() {
        return Ok(raw.to_owned());
    }
    let copy;
    let value = if !raw.contains("://") && raw.contains('@') && raw.contains(':') {
        let (host, path) = raw.split_once(':').ok_or("GIT_REMOTE_INVALID")?;
        copy = format!("ssh://{host}/{path}");
        &copy
    } else {
        raw
    };
    if let Ok(mut url) = Url::parse(value) {
        if !matches!(url.scheme(), "http" | "https" | "ssh" | "git" | "file") {
            return Err("GIT_REMOTE_INVALID".into());
        }
        let _ = url.set_username("");
        let _ = url.set_password(None);
        url.set_query(None);
        url.set_fragment(None);
        return Ok(url.to_string());
    }
    if raw.contains(['@', ':', '?', '#']) {
        return Err("GIT_REMOTE_INVALID".into());
    }
    Ok(raw.to_owned())
}

fn project(remote: &str) -> Option<String> {
    let url = Url::parse(remote).ok()?;
    let host = url.host_str()?;
    let path = url.path().trim_matches('/').trim_end_matches(".git");
    let parts = path.split('/').collect::<Vec<_>>();
    if parts.len() != 2
        || parts.iter().any(|p| {
            p.is_empty()
                || !p
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        })
    {
        return None;
    }
    Some(format!("{host}/{path}"))
}

async fn read(repo: &Repo, name: &str) -> GitResult<Remote> {
    if name.is_empty() || name.starts_with('-') || name.contains(['\r', '\n', '\0']) {
        return Err("GIT_REMOTE_INVALID".into());
    }
    let git = &repo.git;
    let raw = git.text(&["remote", "get-url", name]).await?;
    let pushes = git
        .text(&["remote", "get-url", "--push", "--all", name])
        .await?;
    let fetch = sanitize(&raw)?;
    let push = pushes
        .lines()
        .map(sanitize)
        .collect::<GitResult<Vec<_>>>()?;
    let project = project(&fetch);
    Ok(Remote {
        name: name.to_owned(),
        version: digest(format!("{name}\0{raw}\0{pushes}")),
        fetch,
        push,
        project,
    })
}

pub(super) async fn list(repo: &Repo) -> GitResult<Vec<Value>> {
    let mut rows = Vec::new();
    for name in repo.git.text(&["remote"]).await?.lines() {
        match read(repo, name).await {
            Ok(remote) => rows.push(
                json!({"name":remote.name,"fetch":remote.fetch,"push":remote.push,
                "project":remote.project,"remoteVersion":remote.version}),
            ),
            Err(_) => rows.push(json!({"name":name,"unavailable":true})),
        }
    }
    Ok(rows)
}

async fn github(
    repo: &Repo,
    project: &str,
    args: &[&str],
    input: Option<&[u8]>,
) -> GitResult<command::Output> {
    let mut command = repo.git.command("gh")?;
    command.args(args).args(["--repo", project]);
    command::execute(
        command,
        input,
        repo.git.deadline,
        repo.git.cancel.clone(),
        2 * 1024 * 1024,
    )
    .await
}

async fn query(repo: &Repo, project: &str, args: &[&str]) -> GitResult<Value> {
    let out = github(repo, project, args, None).await?;
    if out.code == Some(4) {
        return Err("GH_AUTH_REQUIRED".into());
    }
    if !out.ok() || out.truncated {
        return Err("GH_QUERY_FAILED".into());
    }
    serde_json::from_slice(&out.bytes).map_err(|_| "GH_QUERY_FAILED".into())
}

fn number(params: &Value) -> GitResult<String> {
    params["number"]
        .as_u64()
        .filter(|id| *id > 0)
        .map(|id| id.to_string())
        .ok_or_else(|| "GH_PR_REQUIRED".into())
}

async fn view(repo: &Repo, project: &str, p: &Value) -> GitResult<Value> {
    query(repo,project,&["pr","view",&number(p)?,"--json",
        "number,title,state,url,baseRefName,headRefName,headRefOid,isDraft,mergeable,reviewDecision"]).await
}

async fn publish(
    repo: &Repo,
    state: &Snapshot,
    action: &str,
    p: &Value,
    project: &str,
) -> GitResult<Value> {
    let id;
    let mut args = Vec::new();
    let mut input = None;
    if action == "pr.create" {
        let title = required(p, "title")?;
        let base = required(p, "baseBranch")?;
        let head = required(p, "branch")?;
        repo.git.branch(base).await?;
        repo.git.branch(head).await?;
        if state.branch.as_deref() != Some(head) {
            return Err("GIT_BRANCH_CHANGED".into());
        }
        let output = repo
            .git
            .text(&[
                "ls-remote",
                "--heads",
                required(p, "remote")?,
                &format!("refs/heads/{head}"),
            ])
            .await?;
        if state.head.is_none() || output.split_whitespace().next() != state.head.as_deref() {
            return Err("GH_PUSH_FIRST".into());
        }
        args.extend([
            "pr",
            "create",
            "--head",
            head,
            "--base",
            base,
            "--title",
            title,
            "--body-file",
            "-",
        ]);
        if p["draft"] != false {
            args.push("--draft");
        }
        input = Some(p["body"].as_str().unwrap_or("").as_bytes());
    } else {
        id = number(p)?;
        let current = view(repo, project, p).await?;
        if current["headRefOid"] != required(p, "headCommit")? || current["state"] != "OPEN" {
            return Err("GH_PR_CHANGED".into());
        }
        if action == "pr.comment" {
            args.extend(["pr", "comment", &id, "--body-file", "-"]);
            input = Some(required(p, "body")?.as_bytes());
        } else if action == "pr.merge" {
            let method = match p["method"].as_str().unwrap_or("merge") {
                "merge" => "--merge",
                "squash" => "--squash",
                "rebase" => "--rebase",
                _ => return Err("GH_MERGE_METHOD".into()),
            };
            args.extend([
                "pr",
                "merge",
                &id,
                method,
                "--match-head-commit",
                required(p, "headCommit")?,
            ]);
        } else {
            return Err("GIT_ACTION_UNSUPPORTED".into());
        }
    }
    state.recheck(repo).await?;
    let out = github(repo, project, &args, input).await?;
    if out.code == Some(4) {
        return Err("GH_AUTH_REQUIRED".into());
    }
    if !out.ok() {
        return Err("GIT_REMOTE_RESULT_UNKNOWN".into());
    }
    let url = String::from_utf8_lossy(&out.bytes)
        .lines()
        .find_map(|line| {
            let link = sanitize(line.trim()).ok()?;
            (link.starts_with("https://") && link.contains("/pull/")).then_some(link)
        });
    Ok(json!({"project":project,"action":action,"url":url,"number":p["number"]}))
}

async fn synchronize(
    repo: &Repo,
    state: &Snapshot,
    remote: &Remote,
    action: &str,
    branch: &str,
) -> GitResult<Value> {
    let reference = format!("refs/heads/{branch}");
    repo.git.branch(branch).await?;
    if action == "push" {
        if remote.push.is_empty() || state.head.is_none() {
            return Err("GIT_REMOTE_INVALID".into());
        }
        let head = state.head.as_deref().ok_or("GIT_INITIAL_COMMIT_REQUIRED")?;
        // The exact reviewed commit is pushed. Never force, mirror, delete
        // or silently push tags or submodules along with this selection.
        let result = repo
            .git
            .run(&[
                "-c",
                "push.followTags=false",
                "-c",
                "push.recurseSubmodules=no",
                "push",
                "--porcelain",
                "--no-force",
                &remote.name,
                &format!("{head}:{reference}"),
            ])
            .await?;
        match result.checked() {
            Ok(_) => return Ok(json!({"head":head,"remote":remote.name,"branch":branch})),
            Err(code) if code == "GIT_REMOTE_CONFLICT" || code == "GIT_AUTH_REQUIRED" => {
                return Err(code);
            }
            Err(_) => return Err("GIT_REMOTE_RESULT_UNKNOWN".into()),
        }
    }
    if action == "pull" && !state.clean() {
        return Err("GIT_WORKTREE_DIRTY".into());
    }
    repo.git
        .bytes(&[
            "fetch",
            "--no-recurse-submodules",
            "--no-tags",
            "--no-prune",
            &remote.name,
            &reference,
        ])
        .await?;
    let fetched = repo.git.resolve("FETCH_HEAD").await?;
    if action == "pull" {
        // Fetch updates tracking metadata, so compare the checked-out HEAD,
        // local branch and actual cleanliness again before fast-forwarding.
        let live = Snapshot::read(repo).await?;
        if !live.clean() || live.head != state.head || live.branch != state.branch {
            return Err("GIT_VERSION_CONFLICT".into());
        }
        repo.git
            .bytes(&["merge", "--ff-only", "--no-autostash", &fetched])
            .await?;
    }
    Ok(json!({"head":fetched,"remote":remote.name,"branch":branch}))
}

pub(super) async fn call(
    repo: &Repo,
    state: &Snapshot,
    action: &str,
    p: &Value,
) -> GitResult<Value> {
    let name = required(p, "remote")?;
    let remote = read(repo, name).await?;
    if remote.version != required(p, "remoteVersion")? {
        return Err("GIT_REMOTE_CHANGED".into());
    }
    if matches!(action, "fetch" | "pull" | "push") {
        let branch = required(p, "branch")?;
        let target = if action == "push" {
            remote.push.join(", ")
        } else {
            remote.fetch.clone()
        };
        let item = receipt(repo, action, &format!("{name} {target} → {branch}"))?;
        let result = synchronize(repo, state, &remote, action, branch).await;
        return finish(repo, item, result);
    }
    let project = remote.project.as_deref().ok_or("GH_REMOTE_UNSUPPORTED")?;
    match action {
        "pr.list" | "ci" => {
            let offset = p["offset"].as_u64().unwrap_or(0) as usize;
            let end = offset
                .checked_add(51)
                .ok_or("GIT_OFFSET_INVALID")?
                .to_string();
            let result = if action == "pr.list" {
                query(
                    repo,
                    project,
                    &[
                        "pr",
                        "list",
                        "--state",
                        "all",
                        "--json",
                        "number,title,state,url,baseRefName,headRefName,headRefOid,isDraft",
                        "--limit",
                        &end,
                    ],
                )
                .await?
            } else {
                let branch = required(p, "branch")?;
                repo.git.branch(branch).await?;
                query(
                    repo,
                    project,
                    &[
                        "run",
                        "list",
                        "--branch",
                        branch,
                        "--json",
                        "databaseId,name,status,conclusion,url,headSha",
                        "--limit",
                        &end,
                    ],
                )
                .await?
            };
            let rows = result.as_array().ok_or("GH_QUERY_FAILED")?;
            let next = (rows.len() > offset + 50).then_some(offset + 50);
            Ok(
                json!({"project":project,"rows":rows.iter().skip(offset).take(50).collect::<Vec<_>>(),"nextOffset":next}),
            )
        }
        "pr.view" => view(repo, project, p).await,
        "pr.create" | "pr.comment" | "pr.merge" => {
            let target = if action == "pr.create" {
                format!(
                    "{project} {} → {}",
                    required(p, "branch")?,
                    required(p, "baseBranch")?
                )
            } else {
                format!("{project} #{}", number(p)?)
            };
            let item = receipt(repo, action, &target)?;
            let result = publish(repo, state, action, p, project).await;
            finish(repo, item, result)
        }
        _ => Err("GIT_ACTION_UNSUPPORTED".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_redacted_remote_targets_leave_the_device() {
        assert_eq!(
            sanitize("https://test:secret@github.com/team/project.git?token=hidden").unwrap(),
            "https://github.com/team/project.git"
        );
        assert_eq!(
            project(&sanitize("git@github.com:team/project.git").unwrap()).as_deref(),
            Some("github.com/team/project")
        );
        assert!(sanitize("ext::not-a-url").is_err());
    }
}
