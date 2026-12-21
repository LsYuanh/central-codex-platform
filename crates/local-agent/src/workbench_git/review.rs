// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
use super::*;

// Review data belongs to the task and references immutable diff coordinates.
// A status update records the version actually rechecked; it never edits files.
pub(super) async fn call(
    repo: &Repo,
    state: &Snapshot,
    action: &str,
    p: &Value,
) -> GitResult<Value> {
    let path = repo.data.join("reviews.json");
    let mut data = load(&path, json!([]))?;
    let rows = data.as_array_mut().ok_or("GIT_METADATA_CORRUPT")?;
    if action == "review.list" {
        let offset = p["offset"].as_u64().unwrap_or(0) as usize;
        if offset > rows.len() {
            return Err("GIT_OFFSET_INVALID".into());
        }
        let end = (offset + 100).min(rows.len());
        let visible = rows
            .iter()
            .rev()
            .skip(offset)
            .take(end - offset)
            .cloned()
            .map(|mut row| {
                row["stale"] = json!(row["target"] != state.version);
                row
            })
            .collect::<Vec<_>>();
        return Ok(
            json!({"version":state.version,"rows":visible,"nextOffset":(end<rows.len()).then_some(end)}),
        );
    }
    state.check(p)?;
    let result = if let Some(id) = p["id"].as_str() {
        let current = rows
            .iter_mut()
            .find(|v| v["id"] == id)
            .ok_or("GIT_REVIEW_NOT_FOUND")?;
        if current["revision"] != p["revision"] {
            return Err("GIT_REVIEW_CHANGED".into());
        }
        let status = required(p, "status")?;
        if !matches!(status, "open" | "resolved" | "dismissed") {
            return Err("GIT_REVIEW_INVALID".into());
        }
        current["status"] = json!(status);
        current["revision"] = json!(Uuid::new_v4().to_string());
        current["reviewedVersion"] = json!(state.version);
        current["reviewedAt"] = json!(now());
        current.clone()
    } else {
        let evidence = required(p, "evidence")?;
        let severity = required(p, "severity")?;
        let side = required(p, "side")?;
        let line = p["line"]
            .as_u64()
            .filter(|v| *v > 0)
            .ok_or("GIT_REVIEW_INVALID")?;
        if !matches!(severity, "P0" | "P1" | "P2" | "P3" | "note")
            || !matches!(side, "left" | "right")
        {
            return Err("GIT_REVIEW_INVALID".into());
        }
        let diff = changes::diff(repo, state, p).await?;
        if required(p, "patchId")? != diff["patchId"]
            || !diff["lines"]
                .as_array()
                .is_some_and(|rows| rows.iter().any(|row| row[side].as_u64() == Some(line)))
        {
            return Err("GIT_REVIEW_CHANGED".into());
        }
        let note = json!({
            "id":Uuid::new_v4().to_string(),"revision":Uuid::new_v4().to_string(),"at":now(),
            "file":diff["file"],"path":display_path(&repo.git.path),"scope":diff["scope"],
            "base":diff["base"],"head":state.head,"target":state.version,"patchId":diff["patchId"],
            "offset":diff["offset"],"line":line,"side":side,"severity":severity,
            "evidence":evidence,"status":"open",
        });
        rows.push(note.clone());
        note
    };
    state.recheck(repo).await?;
    save(&path, &data)?;
    Ok(result)
}
