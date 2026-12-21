// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import type { GatewayState, GatewayStore } from "./gateway-state.js";
import { ProjectCatalog, projectInput } from "./projects.js";

type Row = Record<string, unknown>;
const isRow = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Startup recovery is an application operation. Offline migration must preserve original states. */
function recoverInterruptedWork(summary: Row) {
  if (Array.isArray(summary.outputs)) for (const output of summary.outputs) {
    if (!isRow(output)) continue;
    if (output.status === "saving") {
      output.status = "failed";
      output.error = "保存过程中网关重启，请重试并核对本机文件";
    } else if (output.status === "generating") {
      output.status = "generationFailed";
      output.error = "生成过程中网关重启，结果尚未确认；恢复对话后核对图片";
    }
  }
  if (Array.isArray(summary.attachmentSubmissions)) for (const submission of summary.attachmentSubmissions) {
    if (!isRow(submission)) throw Error("GATEWAY_SUBMISSION_CORRUPT");
    if (submission.status === "preparing") {
      submission.status = "failed";
      submission.error = "网关重启，消息尚未提交，可重试";
    } else if (submission.status === "submitting") {
      submission.status = "unknown";
    }
  }
}

/** Own all three indexes together and preserve unknown v1 fields across upgrades. */
export class StateCatalog {
  readonly ownedThreadIdsByUser = new Map<string, Set<string>>();
  readonly threadOwnerById = new Map<string, string>();
  readonly threadSummaryById = new Map<string, Row>();
  private readonly entryExtras = new Map<string, Row>();
  readonly extensions: Row;
  readonly projects: ProjectCatalog;

  constructor(private readonly store: GatewayStore) {
    const { version, users, ...extensions } = store.read();
    this.extensions = extensions;
    this.projects = new ProjectCatalog(extensions.projects ?? []);
    for (const [userId, entries] of Object.entries(users)) {
      const ids = new Set<string>();
      for (const { id, summary, ...extras } of entries) {
        if (summary.clientProject !== undefined) {
          const project = summary.clientProject;
          projectInput(project);
          if (!isRow(project) || typeof project.id !== "string" || !project.id ||
            !Number.isSafeInteger(project.revision) || Number(project.revision) < 1) {
            throw Error("PROJECT_SNAPSHOT_CORRUPT");
          }
        }
        ids.add(id);
        this.entryExtras.set(id, extras);
        this.threadOwnerById.set(id, userId);
        this.threadSummaryById.set(id, summary);
        recoverInterruptedWork(summary);
      }
      this.ownedThreadIdsByUser.set(userId, ids);
    }
  }

  forget(threadId: string) {
    const owner = this.threadOwnerById.get(threadId);
    if (owner) this.ownedThreadIdsByUser.get(owner)?.delete(threadId);
    this.threadOwnerById.delete(threadId);
    this.threadSummaryById.delete(threadId);
    this.entryExtras.delete(threadId);
  }

  save(projects: ProjectCatalog) {
    const users = Object.create(null) as GatewayState["users"];
    for (const [userId, ids] of this.ownedThreadIdsByUser) {
      users[userId] = [...ids].map(id => {
        if (this.threadOwnerById.get(id) !== userId) throw Error("GATEWAY_THREAD_OWNER_CONFLICT");
        return { ...this.entryExtras.get(id), id, summary: this.threadSummaryById.get(id) ?? { id } };
      });
    }
    this.store.replace({ ...this.extensions, projects: projects.snapshot(), version: 1, users });
  }
}
