// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { message as uiMessage, errorMessage, text, type UiMessage } from "./i18n.ts";
import type { ChatMessage } from "./gateway-ui-events";

export const unavailableThreadNotice = "该对话绑定的设备或工作区已变化，当前设备无法恢复。请新建对话，或选择属于本机的对话。";

function isBindingRejection(error: unknown): boolean {
  return /\b(REMOTE_WORKSPACE_CHANGED|PROJECT_DIRECTORY_UNAVAILABLE)\b/.test(error instanceof Error ? error.message : String(error));
}

export function threadRecoveryError(error: unknown): string {
  return text(threadRecoveryMessage(error));
}

export function threadRecoveryMessage(error: unknown) {
  const raw = error instanceof Error ? error.message : String(error);
  if (raw.includes("THREAD_EMPTY_HISTORY")) return uiMessage("这段空对话还没有保存的历史。可保留草稿另开对话。");
  if (/THREAD_HISTORY_UNAVAILABLE|no rollout found|thread not found:/i.test(raw)) return uiMessage("未找到原对话历史。请核对已提交的任务或联系管理员恢复历史，系统不会重发。");
  if (raw.includes("AGENT_OFFLINE")) return uiMessage("本机设备离线，仅可查看已加载的历史。设备上线后将重新恢复对话。");
  if (/WORKER_STOPPING|WORKER_RESTART_BACKOFF/.test(raw)) return uiMessage("运行环境已变化，请恢复对话并核对未完成的任务。");
  if (raw.includes("THREAD_STATE_UNKNOWN")) return uiMessage("对话状态暂时无法确认，草稿已保留。请稍后重试恢复。");
  return raw.includes("PROJECT_DIRECTORY_UNAVAILABLE")
    ? uiMessage("该对话的项目目录不可用，请恢复原目录后重试，或选择其他项目新建对话。中央连接仍可使用。")
    : isBindingRejection(error) ? uiMessage(unavailableThreadNotice) : errorMessage(error);
}

export type RecoveryNotice = {
  threadId: string;
  state: "restoring" | "offline" | "worker" | "empty" | "missing" | "unavailable" | "failed";
  notice: UiMessage;
};

type Recovery<T> = { state: "restored"; history: T }
  | (Omit<RecoveryNotice, "threadId"> & {history?: T}) | { state: "superseded" };

export function recoveryIssue(threadId: string, error: unknown): RecoveryNotice | undefined {
  const raw = error instanceof Error ? error.message : String(error);
  const state = raw.includes("THREAD_EMPTY_HISTORY") ? "empty"
    : /THREAD_HISTORY_UNAVAILABLE|no rollout found|thread not found:/i.test(raw) ? "missing"
    : raw.includes("AGENT_OFFLINE") ? "offline"
    : isBindingRejection(error) ? "unavailable"
    : /WORKER_STOPPING|WORKER_RESTART_BACKOFF|THREAD_STATE_UNKNOWN/.test(raw) ? "failed" : undefined;
  if (state) return {threadId, state, notice:threadRecoveryMessage(error)};
}

export function validateHistory(threadId: string, value: unknown) {
  const result = (value as {result?: {thread?: {id?: unknown}}})?.result;
  if (result?.thread?.id !== threadId) throw Error("THREAD_STATE_UNKNOWN");
}

/** A Thread's execution binding may be stale after pairing a new device.
 * Leave that Thread unselected; its rejection does not invalidate the gateway.
 * Login, transport and other protocol errors remain connection failures.
 */
export async function recoverSelectedThread<T>(
  client: { threadResume(id: string): Promise<unknown>; threadRead(id: string): Promise<T> },
  threadId: string,
  current: () => boolean,
  options: { manual?: boolean; unarchive?: () => Promise<void> } = {},
): Promise<Recovery<T>> {
  if (!current()) return { state:"superseded" };
  try {
    try {
      await client.threadResume(threadId);
    } catch (error) {
      if (!current()) return { state:"superseded" };
      // Repair a stale, archived list entry only after a deliberate selection.
      if (!options.manual || !options.unarchive || !/(?:is archived|codex\s+unarchive)/i.test(String(error))) throw error;
      await options.unarchive();
      if (!current()) return { state:"superseded" };
      await client.threadResume(threadId);
    }
    if (!current()) return { state: "superseded" };
    const history = await client.threadRead(threadId);
    validateHistory(threadId,history);
    return current() ? { state: "restored", history } : { state: "superseded" };
  } catch (error) {
    if (!current()) return { state: "superseded" };
    const issue = recoveryIssue(threadId,error);
    if (!issue) throw error;
    if (issue.state === "offline" || (options.manual && issue.state === "unavailable")) {
      try {
        const history = await client.threadRead(threadId);
        validateHistory(threadId,history);
        return current() ? { ...issue, history } : {state:"superseded"};
      } catch (readError) {
        if (!current()) return {state:"superseded"};
        // Losing access to a device never grants access to another user's history.
        const readIssue = recoveryIssue(threadId, readError);
        if (!readIssue) throw readError;
        return readIssue;
      }
    }
    return issue;
  }
}

export const recoverInitialThread = recoverSelectedThread;

/** A reconnect reuses the same transport instance. Use independent connection
 * and selection tokens to reject late snapshots, including A → B → A. */
export class RecoveryScope {
  connection = 0;
  private pending = new Map<string, {turnChanged: boolean}>();
  private selection?: object;

  disconnect() {
    this.connection++;
    this.pending.clear();
    this.selection = undefined;
  }

  deselect() { this.selection = undefined; }

  begin(threadId: string, foreground = true) {
    const ticket = {turnChanged:false};
    if (foreground) this.selection = ticket;
    this.pending.set(threadId,ticket);
    return {
      current: () => this.pending.get(threadId) === ticket && (!foreground || this.selection === ticket),
      turnChanged: () => ticket.turnChanged,
      finish: () => { if (this.pending.get(threadId) === ticket) this.pending.delete(threadId); },
    };
  }

  observeTurn(threadId: string) {
    const ticket = this.pending.get(threadId);
    if (ticket) ticket.turnChanged = true;
  }
}

/** Keep live changes made after the read started without restoring stale
 * cache-only rows. A completed item supersedes a partial historical copy. */
export function mergeRecoveredMessages(history: ChatMessage[], before: ChatMessage[], live: ChatMessage[]): ChatMessage[] {
  const start = new Map(before.map(row => [row.id,row]));
  const byId = new Map<string,ChatMessage>(history.map(row => [row.id,row]));
  for (const row of live) {
    const initial = start.get(row.id);
    if (initial === row) continue;
    const stored = byId.get(row.id);
    if (!stored || row.itemStatus === "completed" || row.itemStatus === "failed" || row.outputs || row.executionId) {
      byId.set(row.id, row);
      continue;
    }
    if (row.role !== "assistant" || row.kind === "tool") continue;
    const delta = initial && row.content.startsWith(initial.content) ? row.content.slice(initial.content.length) : row.content;
    const content = row.content.startsWith(stored.content) ? row.content
      : stored.content.startsWith(row.content) || stored.content.endsWith(delta) ? stored.content : stored.content + delta;
    byId.set(row.id,{...stored,...row,content});
  }
  return [...byId.values()];
}

export function pendingSubmissionId(result: unknown): string | undefined {
  const entries = (result as {attachmentSubmissions?: unknown})?.attachmentSubmissions;
  if (!Array.isArray(entries)) return;
  return entries.find(item => typeof item?.clientMessageId === "string" && ["preparing","submitting","unknown"].includes(item.status))?.clientMessageId;
}

export function confirmedNotSubmitted(status: unknown, error?: unknown): boolean {
  return status === "failed" || (status === "absent" && (error as {gatewayRejected?: unknown})?.gatewayRejected === true);
}
