// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { UiError } from "./i18n.ts";
import type { AppServerMessage } from "./app-server-client";
import type { CodexiaGatewayAdapter } from "./codexia-gateway-adapter";
import type { ThreadSummary } from "./gateway-ui-events";

type RawThread = Record<string, unknown> & { id: string };
type Source = Pick<CodexiaGatewayAdapter, "threadList">;
const pageSize = { limit: 100, sortKey: "updated_at" };

function version(row: RawThread): number {
  const date = row.updatedAt ?? row.recencyAt ?? row.createdAt;
  if (typeof date === "number" && Number.isFinite(date)) return date < 1e12 ? date * 1000 : date;
  return typeof date === "string" ? Date.parse(date) || 0 : 0;
}

function sorted(rows: Iterable<RawThread>, params: Record<string, unknown>) {
  const direction = params.sortDirection === "asc" ? 1 : -1;
  const time = (row: RawThread) => params.sortKey === "created_at" ? version({ id: row.id, createdAt: row.createdAt }) : version(row);
  return [...rows].sort((a, b) => direction * (time(a) - time(b)) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A single cursor chain. Validation also applies when an older gateway sends all cached rows on every page. */
export class ThreadPages {
  private readonly cursors = new Set<string>();
  private readonly versions = new Map<string, number>();
  private cursor?: string;
  private finished = false;
  private idleMs = 0;

  constructor(private readonly source: Source, private readonly params: Record<string, unknown> = pageSize) {
    const cursor = params.cursor;
    if (cursor != null) {
      if (typeof cursor !== "string" || !cursor.trim()) throw this.invalidCursor();
      this.cursor = cursor;
      this.cursors.add(cursor);
    }
  }

  get hasMore() { return !this.finished; }

  private invalidCursor() {
    return new UiError(this.params.archived ? "归档列表分页异常，请刷新后重试。" : "对话列表分页异常，请刷新后重试。");
  }

  async next(isCurrent: () => boolean = () => true) {
    const archived = this.params.archived;
    const check = () => {
      if (!isCurrent()) throw new UiError(archived ? "连接已变化，请刷新已归档聊天。" : "连接已变化，请刷新对话列表。");
    };
    check();
    if (this.finished) throw this.invalidCursor();
    const started = Date.now();
    const response = await this.source.threadList({ ...this.params, ...(this.cursor ? { cursor: this.cursor } : {}) });
    check();
    const result = response.result as Record<string, unknown> | undefined;
    const key = Array.isArray(result?.data) ? "data" : "threads";
    const raw = result?.[key];
    if (!Array.isArray(raw)) throw new UiError(archived ? "归档列表返回格式异常，请刷新后重试。" : "对话列表返回格式异常，请刷新后重试。");
    const next = result?.nextCursor;
    if (next != null && (typeof next !== "string" || !next.trim() || this.cursors.has(next))) throw this.invalidCursor();
    if (raw.some(row => typeof row?.id !== "string" || !row.id.trim())) {
      throw new UiError(archived ? "归档列表包含无效记录，请刷新后重试。" : "对话列表包含无效记录，请刷新后重试。");
    }

    const rows = new Map<string, RawThread>();
    const count = this.versions.size;
    for (const row of raw as RawThread[]) {
      const updated = version(row);
      const previous = this.versions.get(row.id);
      if (previous !== undefined && previous >= updated) continue;
      this.versions.set(row.id, updated);
      rows.set(row.id, row);
    }
    // No cap on total pages. A provider issuing fresh, empty cursors forever
    // still has a bounded wait. Time spent reading the sidebar is excluded.
    this.idleMs = count === this.versions.size ? this.idleMs + Math.max(1, Date.now() - started) : 0;
    if (next != null && this.idleMs >= 60_000) {
      throw new UiError(archived ? "归档列表加载超时，请刷新后重试。" : "对话列表加载超时，请刷新后重试。");
    }
    this.cursor = typeof next === "string" ? next : undefined;
    if (this.cursor) this.cursors.add(this.cursor);
    this.finished = !this.cursor;
    return { response, key, rows: sorted(rows.values(), this.params) };
  }

  async all(isCurrent?: () => boolean): Promise<AppServerMessage> {
    const rows = new Map<string, RawThread>();
    for (;;) {
      const page = await this.next(isCurrent);
      for (const row of page.rows) rows.set(row.id, row);
      if (!this.hasMore) return {
        ...page.response, result: { ...(page.response.result as object), [page.key]: sorted(rows.values(), this.params), nextCursor: null },
      };
    }
  }
}

export function mergeThreadRows(current: ThreadSummary[], added: ThreadSummary[]) {
  const combined = new Map(current.map(row => [row.id, row]));
  for (const row of added) combined.set(row.id, row);
  return [...combined.values()];
}

export function matchesThread(thread: ThreadSummary, normalizedQuery: string) {
  return [thread.name, thread.preview, thread.id].some(value => value?.toLowerCase().includes(normalizedQuery));
}
