// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

export type ThreadEntry = { id: string; summary: Record<string, unknown>; [key: string]: unknown };
export type GatewayState = { version: 1; users: Record<string, ThreadEntry[]>; [key: string]: unknown };

/** Project metadata and ownership only. Never migrate auth or skills through this store. */
export interface GatewayStore {
  read(): GatewayState;
  replace(state: GatewayState): void;
  putThread(userId: string, entry: ThreadEntry): void;
  close(): void;
}

export class JsonGatewayStore implements GatewayStore {
  constructor(private readonly path: string) {}
  read() { return readGatewayState(this.path); }
  replace(state: GatewayState) { writeGatewayState(this.path, state); }
  putThread(userId: string, entry: ThreadEntry) {
    const state = this.read();
    const existing = Object.hasOwn(state.users, userId)
      ? state.users[userId]?.findIndex(row => row.id === entry.id) : undefined;
    if (existing === undefined || existing < 0) throw Error("GATEWAY_THREAD_NOT_OWNED");
    state.users[userId]![existing] = entry;
    this.replace(state);
  }
  close() { /* File descriptors are closed on every atomic replacement. */ }
}
const record = (value: unknown): value is Record<string,unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Preserve v1 metadata. Malformed ownership/submission data must never become an empty database. */
export function readGatewayState(path: string): GatewayState {
  let raw: string;
  try { raw = new TextDecoder("utf-8",{fatal:true}).decode(readFileSync(path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {version:1,users:{}};
    throw new Error("GATEWAY_STATE_UNREADABLE: preserve the state file and verify file access and UTF-8 encoding");
  }
  return parseGatewayState(raw);
}

/** The caller has already checked JSON grammar. Revisit only lexical information
 * lost by JSON.parse, without recursing or expanding long message strings. */
function checkJsonTokens(raw: string) {
  const objects: Set<string>[] = [];
  for (let i=0; i<raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c===123) objects.push(new Set()); // {
    else if (c===125) objects.pop(); // }
    else if (c===34) {
      const start=i;
      let escaped=false;
      while (raw.charCodeAt(++i)!==34) {
        if (raw.charCodeAt(i)===92) { escaped=true; i++; }
      }
      let after=i+1;
      while (raw.charCodeAt(after)<=32) after++;
      if (raw[after]!==":") continue;
      const name:string=escaped ? JSON.parse(raw.slice(start,i+1)) : raw.slice(start+1,i);
      const current=objects.at(-1)!;
      if (current.has(name)) throw Error("STATE_DUPLICATE_KEY");
      current.add(name);
    } else if (c===45 || (c>=48 && c<=57)) {
      const start=i;
      while (i+1<raw.length && /[0-9.eE+-]/.test(raw[i+1]!)) i++;
      const n=Number(raw.slice(start,i+1));
      if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n)) || Object.is(n,-0)) {
        throw Error("STATE_NUMBER_OUT_OF_RANGE");
      }
    }
  }
}

export function parseGatewayState(raw: string): GatewayState {
  let parsed: unknown;
  try {
    parsed=JSON.parse(raw);
    checkJsonTokens(raw);
    return validateGatewayState(parsed);
  } catch (error) {
    // Native SyntaxError messages may contain the user's text near the error.
    const reason=error instanceof Error && /^STATE_(DUPLICATE_KEY|NUMBER_OUT_OF_RANGE)$/.test(error.message)
      ? error.message : "invalid structure";
    throw new Error(`GATEWAY_STATE_CORRUPT: preserve the state file and restore a verified backup before restarting (${reason})`);
  }
}

/** Database rows are already decoded. Check ownership without serializing the entire catalog again. */
export function validateGatewayState(parsed: unknown): GatewayState {
  if (!record(parsed) || parsed.version !== 1 || !record(parsed.users)) throw new Error("unsupported state version or users");
  const ids = new Set<string>();
  for (const [userId, entries] of Object.entries(parsed.users)) {
    if (!userId || !Array.isArray(entries)) throw new Error("invalid user entries");
    for (const entry of entries) {
      if (!record(entry) || typeof entry.id !== "string" || !entry.id || !record(entry.summary) || ids.has(entry.id)) throw new Error("invalid or duplicate thread ownership");
      ids.add(entry.id);
    }
  }
  return parsed as GatewayState;
}

/** Sync a new sibling before rename; interrupted writes leave the last committed file intact. */
export function writeGatewayState(path: string, state: unknown): void {
  mkdirSync(dirname(path), {recursive:true});
  const pending = `${path}.${process.pid}.${randomUUID()}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(pending, "wx", 0o600);
    writeFileSync(fd, JSON.stringify(state, null, 2), "utf8");
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    renameSync(pending, path);
    // Directory fsync is supported on the central macOS/Linux host, not Windows.
    if (process.platform !== "win32") {
      const directory = openSync(dirname(path), "r");
      try { fsyncSync(directory); } finally { closeSync(directory); }
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    try { unlinkSync(pending); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
