// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { memo, useMemo } from "react";
import type { ApprovalRequest } from "./gateway-ui-events";
import { t, useLocale } from "./i18n";
import { UiIcon } from "./UiIcon";

// The Agent's preview is authoritative for the set of targets. Patch markers
// are used only for display counts, never for choosing what to approve.
function previewPaths(params: Record<string, unknown>, patch: string) {
  const paths = params.expectedPaths;
  const versions = params.expectedVersions;
  const source = paths ?? versions;
  if (!source || typeof source !== "object" || Array.isArray(source)) return [];
  const files = Object.keys(source).map(path => {
    const resolved = paths && (paths as Record<string, unknown>)[path];
    return { path, target: typeof resolved === "string" ? resolved : path, added: 0, removed: 0, lines: [] as string[] };
  });
  const byPath = new Map(files.map(file => [file.path, file]));
  let file: typeof files[number] | undefined;
  for (const line of patch.split(/\r?\n/)) {
    const match = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (match) file = byPath.get(match[2]);
    if (line === "*** End Patch") file = undefined;
    if (!file) continue;
    file.lines.push(line);
    if (line.startsWith("+")) file.added++;
    if (line.startsWith("-")) file.removed++;
  }
  return files;
}

function FileReview({ file }: { file: ReturnType<typeof previewPaths>[number] }) {
  const label = <><UiIcon name="file" /><bdi>{file.target}</bdi></>;
  if (!file.lines.length) return <div className="approval-file">{label}</div>;
  return <details>
    <summary className="approval-file">
      {label}
      {(file.added > 0 || file.removed > 0) && <><span className="added">+{file.added}</span><span className="removed">−{file.removed}</span></>}
      <UiIcon name="chevronDown" />
    </summary>
    <pre tabIndex={0}>{file.lines.length > 1000 ? file.lines.join("\n") : file.lines.map((line,i) =>
      <span key={i} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : undefined}>{line}{"\n"}</span>)}</pre>
  </details>;
}

export const ApprovalSummary = memo(function ApprovalSummary({ request }: { request: ApprovalRequest }) {
  useLocale();
  const data = request.params && typeof request.params === "object" ? request.params as Record<string, unknown> : {};
  const patch = request.method === "device/fileChange/requestApproval" && typeof data.patch === "string" ? data.patch : "";
  const files = useMemo(() => patch ? previewPaths(data, patch) : [], [patch, data]);
  return <div className="approval-heading">
    <span className="approval-icon"><UiIcon name="shield" /></span>
    <div>
      <strong>{files.length ? t("允许修改以下本机文件吗？") : t("需要你的确认")}</strong>
      {!patch && <p>{typeof data.operation === "string" ? data.operation : t("Codex 请求执行一项操作")}</p>}
      <div className="approval-target">
        {typeof data.deviceId === "string" && <span>{t("目标设备：")}<bdi>{data.deviceId}</bdi></span>}
        {typeof data.workspaceRoot === "string" && <span>{t("工作目录：")}<bdi>{data.workspaceRoot}</bdi></span>}
      </div>
      {patch && <>
        <p>{t("仅允许本次修改，执行前将重新核对文件版本。")}</p>
        {files.map(file => <FileReview key={file.path} file={file} />)}
        <details open={!files.length || files.some(file => !file.lines.length)}><summary>{t("查看完整补丁")}</summary><pre tabIndex={0}>{patch}</pre></details>
      </>}
      <details open={!patch}><summary>{t("查看完整请求")}</summary>
        <code className="approval-method">{request.method}</code>
        <pre tabIndex={0}>{JSON.stringify(request.params, null, 2)}</pre>
      </details>
    </div>
  </div>;
});
