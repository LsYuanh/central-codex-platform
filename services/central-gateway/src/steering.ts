// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue => value !== null && typeof value === "object" ? value as RecordValue : {};

// Only an explicit upstream rejection proves that steering was not accepted.
// A transport failure, timeout or mismatched Turn must never trigger a new Turn.
export function isNoActiveTurn(error: unknown): boolean {
  if (!(error instanceof Error) || !error.message.startsWith("App Server request failed:")) return false;
  try {
    const detail = JSON.parse(error.message.slice("App Server request failed:".length));
    // 0.177.4 uses invalid_request with no auxiliary cause. Older builds omit
    // "to steer". An internal error or an interrupt error is not this refusal.
    return detail.code === -32600 && detail.data == null
      && (detail.message === "no active turn to steer" || detail.message === "no active turn");
  } catch { return false; }
}

export async function steerOrStart(
  request: (method: string, params: RecordValue) => Promise<unknown>,
  params: { threadId: string; expectedTurnId: string; input: unknown[] },
  cancelled: () => boolean,
  accepted: () => boolean = () => false,
): Promise<{ turnId: string; started: boolean }> {
  try {
    const result = record(await request("turn/steer", params));
    if (result.turnId !== params.expectedTurnId) throw new Error("追加返回的 Turn ID 不一致，请核对历史");
    return { turnId: params.expectedTurnId, started: false };
  } catch (error) {
    if (!isNoActiveTurn(error)) throw error;
    if (accepted()) return { turnId: params.expectedTurnId, started: false };
    if (cancelled()) throw error;
    const history = record(await request("thread/read", { threadId: params.threadId, includeTurns: true }));
    // The gateway reconciles this read against the exact original submission.
    // A native receipt can race another read that already proved acceptance.
    if (accepted()) return { turnId: params.expectedTurnId, started: false };
    const thread = record(history.thread);
    const turns = Array.isArray(thread.turns) ? thread.turns.map(record) : undefined;
    const previous = turns?.at(-1);
    // A missing or corrupt status gives no permission to create another turn.
    if (thread.id !== params.threadId || record(thread.status).type !== "idle"
      || !turns || previous?.id !== params.expectedTurnId || previous.status !== "completed" || previous.error != null
      || turns.some(turn => typeof turn.id !== "string" || !turn.id.trim() || typeof turn.status !== "string" || !["completed", "failed", "interrupted"].includes(turn.status))
      || new Set(turns.map(turn => turn.id)).size !== turns.length || cancelled()) throw error;
    const result = record(await request("turn/start", { threadId: params.threadId, input: params.input }));
    const turn = record(result.turn);
    if (typeof turn.id !== "string" || !turn.id.trim() || turns.some(known => known.id === turn.id))
      throw new Error("续发未返回有效的新 Turn ID，请核对历史");
    return { turnId: turn.id, started: true };
  }
}
