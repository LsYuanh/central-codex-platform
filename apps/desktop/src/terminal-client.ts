// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
export type Session = {
  sessionId: string;
  kind: "command" | "shell";
  shell: string;
  cwd: string;
  status: "running" | "terminating" | "terminated" | "exited" | "unknown";
  running: boolean;
  processId: number;
  startedAt: number;
  exitCode: number | null;
  signal: string | null;
  totalBytes: number;
  cols: number;
  rows: number;
  lastAcceptedSequence: number;
  lastWrittenSequence: number;
  outputError: boolean;
  inputError: boolean;
};
export type TerminalCall = (action: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>;

export function parseSession(value: unknown, expectedId?: string): Session {
  const item = value as Session;
  if (typeof item?.sessionId !== "string" || !item.sessionId || (expectedId && item.sessionId !== expectedId)
    || typeof item.shell !== "string" || typeof item.cwd !== "string" || typeof item.running !== "boolean"
    || !["running", "terminating", "terminated", "exited", "unknown"].includes(item.status)
    || ![item.totalBytes,item.cols,item.rows,item.lastAcceptedSequence,item.lastWrittenSequence].every(n => Number.isSafeInteger(n) && n >= 0)
    || item.lastAcceptedSequence < item.lastWrittenSequence) throw Error("TERMINAL_INVALID_RESULT");
  return item;
}

export function readPage(value: Record<string, unknown>, id: string, offset: number) {
  const session = parseSession(value, id);
  if (value.offset !== offset || typeof value.dataBase64 !== "string") throw Error("TERMINAL_INVALID_OFFSET");
  const bytes = Uint8Array.from(atob(value.dataBase64), c => c.charCodeAt(0));
  const next = offset + bytes.byteLength;
  if (value.nextOffset !== next || next > session.totalBytes) throw Error("TERMINAL_INVALID_OFFSET");
  return {session, bytes, next};
}

function encode(bytes: Uint8Array): string {
  let value = "";
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    value += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(value);
}

/** One input in flight. A disconnect or indeterminate receipt discards all
 * queued bytes, including paste fragments, and requires an explicit attach. */
export class TerminalInput {
  private queue: (Uint8Array | "interrupt")[] = [];
  private active = false;
  private closed = false;
  private sequence: number;
  private readonly id: string;
  private readonly call: TerminalCall;
  private readonly unknown: () => void;

  constructor(session: Session, call: TerminalCall, unknown: () => void) {
    this.sequence = session.lastWrittenSequence;
    this.id = session.sessionId;
    this.call = call;
    this.unknown = unknown;
    if (session.lastAcceptedSequence !== this.sequence || session.inputError) this.closed = true;
  }

  send(data: Uint8Array | "interrupt") {
    if (this.closed) return;
    this.queue.push(data);
    if (!this.active) void this.flush();
  }

  dispose() { this.closed = true; this.queue = []; }

  private async flush() {
    this.active = true;
    try {
      while (!this.closed && this.queue.length) {
        const entry = this.queue.shift()!;
        const bytes = entry === "interrupt" ? undefined : entry;
        for (let offset = 0; offset < (bytes?.length ?? 1) && !this.closed;) {
          const sequence = this.sequence + 1;
          let end = bytes ? Math.min(bytes.length, offset + 48 * 1024) : 1;
          // Avoid splitting a multibyte codepoint across independent writes.
          if (bytes && end < bytes.length) {
            const boundary = end;
            while (end > offset && (bytes[end] & 0xc0) === 0x80) end--;
            if (end === offset) end = boundary;
          }
          const reply = await this.call(bytes ? "write" : "interrupt", {
            sessionId:this.id, sequence, ...(bytes ? {dataBase64:encode(bytes.subarray(offset,end))} : {}),
          });
          if (this.closed) return;
          const result = parseSession(reply, this.id);
          if (result.lastWrittenSequence !== sequence || result.lastAcceptedSequence !== sequence) throw Error("TERMINAL_INPUT_UNCONFIRMED");
          this.sequence = sequence;
          offset = end;
        }
      }
    } catch {
      if (!this.closed) this.unknown();
      this.dispose();
    } finally { this.active = false; }
  }
}
