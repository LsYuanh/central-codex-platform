// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial

type Check = () => void;
type Session = {
  userId: string;
  threadId: string;
  currentEpoch: () => string | undefined;
  check: Check;
  loadedPage: (cursor: string | undefined, check: Check) => Promise<unknown>;
  resume: (check: Check) => Promise<unknown>;
};
type Flight = { epoch?: string; result: Promise<Recovery> };
type Recovery = { epoch: string; resumed?: unknown };

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Absence on the first page is not evidence that a thread was evicted. */
async function loaded(session: Session, check: Check): Promise<boolean> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    check();
    const page = await session.loadedPage(cursor, check);
    check();
    if (!record(page) || !Array.isArray(page.data) || !page.data.every(id => typeof id === "string" && id)) {
      throw Error("THREAD_STATE_UNKNOWN: 无法确认当前会话，稍后请重新恢复对话");
    }
    if (page.data.includes(session.threadId)) return true;
    if (page.nextCursor == null) return false;
    if (typeof page.nextCursor !== "string" || !page.nextCursor || seen.has(page.nextCursor)) {
      throw Error("THREAD_STATE_UNKNOWN: 会话分页异常，请重新恢复对话");
    }
    cursor = page.nextCursor;
    seen.add(cursor);
  } while (true);
}

/** Only coalesce concurrent probes. Never cache "loaded" between requests:
 * a Worker can evict a session without changing its own identity. */
export class ThreadRecoveryCoordinator {
  private readonly pending = new Map<string, Flight>();

  async ensure(session: Session): Promise<Recovery> {
    session.check();
    const key = JSON.stringify([session.userId, session.threadId]);
    const epoch = session.currentEpoch();
    let flight = this.pending.get(key);
    if (!flight || (flight.epoch !== undefined && flight.epoch !== epoch)) {
      // The first request may lazily start a new Worker. Pin the epoch at
      // admission and reject every continuation crossing a process boundary.
      const candidate: Flight = { epoch, result: Promise.resolve().then(async () => {
        const check = () => {
          session.check();
          const current = session.currentEpoch();
          candidate.epoch ??= current;
          if (candidate.epoch !== current) throw Error("WORKER_STOPPING: 对话恢复期间运行环境已切换");
        };
        const hot = await loaded(session, check);
        if (!candidate.epoch) throw Error("WORKER_STOPPING: 对话恢复期间运行环境不可用");
        check();
        if (hot) return { epoch: candidate.epoch };
        const resumed = await session.resume(check);
        check();
        if (!record(resumed) || !record(resumed.thread) || resumed.thread.id !== session.threadId) {
          throw Error("THREAD_STATE_UNKNOWN: 恢复结果与请求的对话不一致");
        }
        return { epoch: candidate.epoch, resumed };
      }).finally(() => {
        if (this.pending.get(key) === candidate) this.pending.delete(key);
      }) };
      this.pending.set(key, candidate);
      flight = candidate;
    }
    const recovery = await flight.result;
    // Followers share the native resume, never the initiator's authorization.
    session.check();
    if (session.currentEpoch() !== recovery.epoch) throw Error("WORKER_STOPPING: 对话恢复期间运行环境已切换");
    return recovery;
  }
}

/** Only a newly created, positively unsubmitted chat can be called empty.
 * Legacy summaries and unresolved operations must keep their uncertainty. */
export function knownEmptyThread(summary: Record<string, unknown> | undefined): boolean {
  if (summary?.awaitingFirstTurn !== true || summary.goalStatus || summary.preview) return false;
  if (Array.isArray(summary.turns) && summary.turns.length) return false;
  if (Array.isArray(summary.outputs) && summary.outputs.length) return false;
  return summary.attachmentSubmissions == null || (Array.isArray(summary.attachmentSubmissions)
    && summary.attachmentSubmissions.every(entry => record(entry) && ["preparing","failed"].includes(String(entry.status))));
}

export function missingThreadHistory(empty: boolean): Error {
  return empty ? Error("THREAD_EMPTY_HISTORY: 空对话尚未建立历史，草稿已保留")
    : Error("THREAD_HISTORY_UNAVAILABLE: 无法找到原对话历史，请核对已提交任务，系统不会重发");
}
