// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { setTimeout as delay } from "node:timers/promises";
import type { AgentRpcResponsePayload as Response } from "@central-codex-spike/agentrpc-types";

type Row = Record<string, unknown>;
type Scope = { clientId: string; threadId: string; turnId: string };
type Task = Scope & {
  sessionId: string;
  validate: () => void;
  send: (action: "heartbeat" | "stop") => Promise<Response>;
  timer?: NodeJS.Timeout;
};

const record = (item: unknown): item is Row =>
  !!item && typeof item === "object" && !Array.isArray(item);
const key = (scope: Scope) => JSON.stringify([scope.threadId, scope.turnId]);
const code = (v: unknown) =>
  typeof v === "string" && /^COMPUTER_[A-Z_]{1,64}$/.test(v) ? v : "COMPUTER_STOPPED";
const automaticOnly = new Set(["click", "move", "drag", "scroll", "type", "press", "finish"]);
const livePhases = new Set(["selecting", "confirming", "reading", "active", "approval"]);

// The task belongs to one admitted turn. A new desktop connection may not
// inherit foreground access. A takeover blocks reopening even on that turn.
export class ComputerTasks {
  private readonly active = new Map<string, Task>();
  private readonly revoked = new Set<string>();

  check(scope: Scope, action: string, params: Row) {
    const id = key(scope);
    const task = this.active.get(id);
    if (this.revoked.has(id)) throw Error("COMPUTER_TAKEN_OVER");
    if (!task) {
      if (automaticOnly.has(action)) throw Error("COMPUTER_APP_CONSENT_REQUIRED");
      return;
    }
    if (task.clientId !== scope.clientId) throw Error("COMPUTER_SESSION_CHANGED");
    if (action === "useApp") throw Error("COMPUTER_BUSY: finish the current app before switching");
    if (action !== "status" && params.sessionId !== task.sessionId) throw Error("COMPUTER_SESSION_CHANGED");
    task.validate();
  }

  // Switching back to the main window would revoke the foreground target.
  // The native prompt only records consent. It cannot dispatch the input.
  async review(scope: Scope, action: string, operationId: string, params: Row, send: () => Promise<Response>) {
    this.check(scope, action, params);
    const task = this.active.get(key(scope));
    if (!task) return false; // The original manually shared window keeps its existing flow.
    try {
      const response = await send();
      if (this.active.get(key(scope)) !== task) throw Error("COMPUTER_STOPPED");
      task.validate();
      const data = response.result;
      if (!response.ok) throw Error(code(response.errorCode));
      if (!record(data) || data.approved !== true || data.sessionId !== task.sessionId ||
          data.operationId !== operationId || data.version !== params.version || typeof data.version !== "string") {
        throw Error("COMPUTER_REVOKED");
      }
      return true;
    } catch (error) {
      this.end(task, true);
      throw error;
    }
  }

  private end(task: Task, revoked: boolean, stop = true) {
    const id = key(task);
    if (this.active.get(id) !== task) return;
    this.active.delete(id);
    clearTimeout(task.timer);
    if (revoked) this.revoked.add(id);
    // The Agent also expires the lease after eight seconds of silence.
    if (stop) void task.send("stop").catch(() => {});
  }

  private async beat(task: Task) {
    const ensure = () => {
      if (this.active.get(key(task)) !== task) throw Error("COMPUTER_STOPPED");
      task.validate();
    };
    ensure();
    const response = await task.send("heartbeat");
    ensure();
    const data = response.result;
    if (!response.ok || !record(data) || data.automatic !== true ||
        data.sessionId !== task.sessionId || !livePhases.has(String(data.phase))) {
      throw Error(code(record(data) ? data.reason : response.errorCode));
    }
    return data;
  }

  private watch(task: Task) {
    task.timer = setTimeout(async () => {
      try {
        await this.beat(task);
        if (this.active.get(key(task)) === task) this.watch(task);
      } catch {
        this.end(task, true);
      }
    }, 1500);
    task.timer.unref();
  }

  async open(task: Task) {
    const id = key(task);
    if (this.active.has(id) || this.revoked.has(id)) {
      void task.send("stop").catch(() => {});
      throw Error("COMPUTER_BUSY");
    }
    this.active.set(id, task);
    const limit = Date.now() + 85_000;
    try {
      // Only the first active heartbeat can consume the approved capture.
      // Subsequent image responses travel with the action itself.
      while (Date.now() < limit) {
        const data = await this.beat(task);
        if (data.phase === "active") {
          if (!record(data.capture) || typeof data.version !== "string") throw Error("COMPUTER_CAPTURE_FAILED");
          this.watch(task);
          return data;
        }
        await delay(250);
      }
      throw Error("COMPUTER_APPROVAL_TIMEOUT");
    } catch (error) {
      this.end(task, true);
      throw error;
    }
  }

  result(scope: Scope, action: string, response: Response) {
    const task = this.active.get(key(scope));
    const data = response.result;
    if (!task) {
      // An in-flight device image may arrive after disconnect or cancellation.
      if (record(data) && data.automatic === true) throw Error("COMPUTER_STOPPED");
      return;
    }
    if (task.clientId !== scope.clientId) throw Error("COMPUTER_SESSION_CHANGED");
    if (action === "finish" && response.ok && record(data) && data.phase === "stopped") {
      this.end(task, false, false);
    } else if (!response.ok || (record(data) && ["stopped", "paused"].includes(String(data.phase)))) {
      this.end(task, true);
    } else if (!record(data) || data.automatic !== true || data.sessionId !== task.sessionId ||
               !livePhases.has(String(data.phase)) || action === "finish") {
      this.end(task, true);
      throw Error("COMPUTER_SESSION_CHANGED");
    }
  }

  // A post-tool hook may still be pending when the user revokes control.
  // Recheck the exact session immediately before giving the Worker a frame.
  content(scope: Scope, response: Response) {
    const data = response.result;
    if (record(data) && data.automatic === true && data.phase === "active") {
      const task = this.active.get(key(scope));
      if (!task || task.clientId !== scope.clientId || task.sessionId !== data.sessionId) {
        throw Error("COMPUTER_STOPPED");
      }
      task.validate();
    }
    return computerContent(response);
  }

  abort(scope: Scope) {
    const task = this.active.get(key(scope));
    if (task?.clientId === scope.clientId) this.end(task, true);
  }

  disconnect(clientId: string) {
    for (const task of this.active.values()) {
      if (task.clientId === clientId) this.end(task, true);
    }
  }

  stop(threadId: string, turnId?: string) {
    for (const task of this.active.values()) {
      if (task.threadId === threadId && (!turnId || task.turnId === turnId)) this.end(task, false);
    }
    if (turnId) this.revoked.delete(JSON.stringify([threadId, turnId]));
    else for (const id of this.revoked) if (JSON.parse(id)[0] === threadId) this.revoked.delete(id);
  }
}

// UIA reports absolute physical pixels, which can be negative on a secondary
// display. Give the model an unambiguous point in the scaled image as well.
function imagePoints(view: Row, width: number, height: number) {
  const rect = (v: unknown): v is [number, number, number, number] =>
    Array.isArray(v) && v.length === 4 && v.every(Number.isSafeInteger) && v[2] > v[0] && v[3] > v[1];
  if (!record(view.target) || !rect(view.target.rect) || !Array.isArray(view.controls)) return;
  const [left, top, right, bottom] = view.target.rect;
  view.controls = view.controls.map(control => {
    if (!record(control) || !rect(control.rect)) return control;
    const [l, t, r, b] = control.rect;
    if (l < left || t < top || r > right || b > bottom) return control;
    return {...control, imagePoint: {
      x: Math.floor(((l + r) / 2 - left) * width / (right - left)),
      y: Math.floor(((t + b) / 2 - top) * height / (bottom - top)),
    }};
  });
}

// Only the image content item may contain the PNG. The text receipt contains
// the frame geometry, not the image data or a persistent file reference.
export function computerContent(response: Response): Row[] {
  const data = response.result;
  if (!record(data) || !("capture" in data)) return [{type: "inputText", text: JSON.stringify(response)}];
  const {capture, ...view} = data;
  const invalid = () => Error("COMPUTER_CAPTURE_INVALID");
  if (!response.ok || data.phase !== "active" || !record(capture) || capture.mime !== "image/png" ||
      typeof capture.data !== "string" || capture.data.length > 11_184_812) throw invalid();

  const bytes = Buffer.from(capture.data, "base64");
  if (bytes.length < 45 || bytes.length > 8 * 1024 * 1024 || bytes.toString("base64") !== capture.data ||
      bytes.toString("hex", 0, 16) !== "89504e470d0a1a0a0000000d49484452" ||
      bytes.readUInt32BE(16) !== capture.width || bytes.readUInt32BE(20) !== capture.height ||
      typeof capture.width !== "number" || typeof capture.height !== "number" ||
      capture.width < 1 || capture.height < 1 || capture.width > 1920 || capture.height > 1440 ||
      bytes.toString("hex", bytes.length - 12) !== "0000000049454e44ae426082") throw invalid();

  const frame = {width: capture.width, height: capture.height, coordinates: "image-relative, top-left origin"};
  if (view.automatic === true) imagePoints(view, frame.width, frame.height);
  return [
    {type: "inputText", text: JSON.stringify({...response, result: {...view, frame}})},
    {type: "inputImage", imageUrl: "data:image/png;base64," + capture.data},
  ];
}
