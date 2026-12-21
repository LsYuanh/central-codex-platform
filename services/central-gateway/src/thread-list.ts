// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { randomUUID } from "node:crypto";
import type { StateCatalog } from "./state-catalog.js";

type Row = Record<string, unknown>;
type Client = { userId: string };
type Catalog = Pick<StateCatalog, "ownedThreadIdsByUser" | "threadOwnerById" | "threadSummaryById">;
type PageState = {
  userId: string;
  revision: number;
  query: string;
  expires: number;
  seen: Set<string>;
  upstreamCursors: Set<string>;
  field?: "data" | "threads";
  upstream?: string;
  pending: Row[];
  supplement?: Row[];
  position: number;
};

const record = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const invalidCursor = () => Error("THREAD_LIST_CURSOR_EXPIRED: 对话列表已变化，请从第一页刷新。");
const invalidPage = () => Error("THREAD_LIST_PAGINATION_INVALID: 上游列表分页异常，请刷新后重试。");
const cacheFields = ["name", "preview", "updatedAt", "recencyAt", "createdAt"] as const;

function timestamp(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  return typeof value === "string" ? Date.parse(value) || 0 : 0;
}

function byDate(params: Row) {
  const field = params.sortKey === "created_at" ? "createdAt" : "updatedAt";
  const direction = params.sortDirection === "asc" ? 1 : -1;
  return (a: Row, b: Row) => direction * (timestamp(a[field] ?? a.recencyAt) - timestamp(b[field] ?? b.recencyAt))
    || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0);
}

function archived(row: Row): boolean {
  // An explicit unarchive must win over a stale native archivedAt timestamp.
  if (typeof row.isArchived === "boolean") return row.isArchived;
  return row.archived === true || typeof row.archivedAt === "string";
}

/** Only send display metadata. A persisted summary also contains device keys, submissions and output records. */
function summaryRow(id: string, current: Row, status?: unknown): Row {
  const result: Row = { id, isArchived: archived(current) };
  for (const key of cacheFields) {
    const value = current[key];
    if (typeof value === "string" || (key !== "name" && key !== "preview" && typeof value === "number" && Number.isFinite(value))) {
      result[key] = value;
    }
  }
  if (current.clientProject) result.clientProject = current.clientProject;
  if (result.isArchived && typeof current.archivedAt === "string") result.archivedAt = current.archivedAt;
  if (typeof status === "string") result.status = status;
  if (record(status) && typeof status.type === "string") result.status = { type: status.type };
  return result;
}

/**
 * Each UI cursor represents exactly one position on a single connection and query.
 * Do not mix all cached summaries into every upstream page. Only after the native
 * cursor ends can we identify gateway-only conversations (e.g. empty rollouts).
 */
export class ThreadListPager {
  private readonly cursors = new WeakMap<Client, Map<string, PageState>>();
  private readonly revisions = new Map<string, number>();

  constructor(
    private readonly catalog: Catalog,
    private readonly sanitize: (value: unknown) => unknown,
    private readonly persist: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(userId: string): void {
    this.revisions.set(userId, (this.revisions.get(userId) ?? 0) + 1);
  }

  async list(client: Client, params: Row, fetch: (params: Row) => Promise<unknown>): Promise<Row> {
    const {cursor, ...query} = params;
    const limit = query.limit ?? 100;
    if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1
      || (query.archived != null && typeof query.archived !== "boolean")) throw invalidPage();

    const book = this.cursors.get(client) ?? new Map<string, PageState>();
    this.cursors.set(client, book);
    const now = this.now();
    for (const [id, page] of book) if (page.expires <= now) book.delete(id);
    const scope = JSON.stringify(Object.entries(query).sort(([a], [b]) => a.localeCompare(b)));
    const revision = this.revisions.get(client.userId) ?? 0;
    let page: PageState;
    if (cursor == null) {
      page = {
        revision, query: scope, userId: client.userId, expires: 0,
        seen: new Set(), upstreamCursors: new Set(), pending: [], position: 0,
      };
    } else {
      const previous = typeof cursor === "string" && book.get(cursor);
      if (!previous || previous.userId !== client.userId || previous.query !== scope || previous.revision !== revision) throw invalidCursor();
      book.delete(cursor as string); // consume before awaiting, preventing duplicate in-flight reads
      page = previous;
    }

    if (page.position === page.pending.length && page.supplement) {
      page.pending = page.supplement;
      page.position = 0;
      page.supplement = undefined;
    } else if (page.position === page.pending.length) {
      let result: unknown;
      try {
        result = await fetch({ ...query, ...(page.upstream ? { cursor: page.upstream } : {}) });
      } catch (error) {
        // A failed upstream request has not advanced this chain. Allow an
        // explicit retry, subject to the original expiration and revision.
        if (typeof cursor === "string" && page.expires > this.now()) book.set(cursor, page);
        throw error;
      }
      if ((this.revisions.get(client.userId) ?? 0) !== revision) throw invalidCursor();
      if (!record(result)) throw invalidPage();
      const field = Array.isArray(result.data) ? "data" : "threads";
      const rows = result[field];
      if (!Array.isArray(rows) || (page.field && page.field !== field)
        || rows.some(r => !record(r) || typeof r.id !== "string" || !r.id.trim())) throw invalidPage();
      page.field = field;
      const next = result.nextCursor;
      if (next != null && (typeof next !== "string" || !next.trim() || page.upstreamCursors.has(next))) throw invalidPage();
      page.upstream = typeof next === "string" ? next : undefined;
      if (page.upstream) page.upstreamCursors.add(page.upstream);
      page.pending = [];
      page.position = 0;
      this.merge(page, rows, query);
    }

    const data = page.pending.slice(page.position, page.position + limit);
    page.position += data.length;
    const more = !!page.upstream || !!page.supplement || page.position < page.pending.length;
    const nextCursor = more ? randomUUID() : null;
    if (nextCursor) {
      page.expires = this.now() + 10 * 60_000;
      book.set(nextCursor, page);
    }
    return { [page.field!]: data, nextCursor };
  }

  private merge(page: PageState, rows: Row[], query: Row): void {
    const { ownedThreadIdsByUser, threadOwnerById, threadSummaryById } = this.catalog;
    const owned = ownedThreadIdsByUser.get(page.userId);
    if (!owned) return;
    const onlyArchived = query.archived === true;
    let changed = false;

    for (const row of rows) {
      const id = row.id as string;
      if (!owned.has(id) || threadOwnerById.get(id) !== page.userId || page.seen.has(id)) continue;
      page.seen.add(id);
      const current = threadSummaryById.get(id);
      if (!current) continue;
      // Never import native policy, binding or unrelated payload fields into the gateway.
      const incoming = this.sanitize(summaryRow(id, row)) as Row;
      for (const key of cacheFields) {
        if (Object.hasOwn(incoming, key) && incoming[key] !== current[key]) {
          current[key] = incoming[key];
          changed = true;
        }
      }
      if (typeof current.isArchived !== "boolean" && archived(current) !== archived(row)
        && (typeof row.isArchived === "boolean" || typeof row.archived === "boolean" || typeof row.archivedAt === "string")) {
        current.isArchived = archived(row);
        changed = true;
      }
      if (archived(current) === onlyArchived) page.pending.push(summaryRow(id, current, row.status));
    }
    if (changed) this.persist();

    // Additional native filters (search, provider, project...) cannot be inferred
    // from metadata. Never reinsert unrelated threads into a filtered query.
    if (page.upstream || Object.keys(query).some(key => !["limit", "sortKey", "sortDirection", "archived"].includes(key))) return;
    const missing: Row[] = [];
    for (const id of owned) {
      if (page.seen.has(id) || threadOwnerById.get(id) !== page.userId) continue;
      const current = threadSummaryById.get(id);
      if (current && archived(current) === onlyArchived) missing.push(summaryRow(id, current));
    }
    if (missing.length) {
      missing.sort(byDate(query));
      if (page.pending.length) page.supplement = missing;
      else page.pending = missing;
    }
  }
}
