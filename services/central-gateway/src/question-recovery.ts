// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { randomUUID } from "node:crypto";
import type { WorkerBridge } from "./worker-manager.js";

export type QuestionScope = {
  threadId: string;
  turnId: string;
  epoch: string;
  deviceId: string;
  deviceKey: string;
  workspaceRoot: string;
};
type Incoming = {
  bridge: WorkerBridge;
  upstreamId: number | string;
  userId: string;
  method: string;
  data: Record<string, unknown>;
  scope?: QuestionScope;
};
type Pending = Incoming & {
  questionId: string;
  requestId: string;
  clientId?: string;
  expiresAt: number;
  timer?: NodeJS.Timeout;
};
type Routing = {
  current: (userId: string, scope: QuestionScope, bridge: WorkerBridge) => boolean;
  recipient: (userId: string, scope: QuestionScope, requiredId?: string) => string | undefined;
  send: (clientId: string, event: Record<string, unknown>) => void;
  audit: (userId: string, requestId: string, result: "requested" | "resolved" | "timeout" | "recovered" | "cancelled") => void;
};

/** Only admitted requests for user input can outlive a connection. The question
 * id survives for draft recovery, while the opaque response ticket never does. */
export class QuestionRecovery {
  readonly pending = new Map<string, Pending>();
  constructor(private readonly routing: Routing) {}

  receive(incoming: Incoming, legacyClientId?: string) {
    // A resume can deliver the same still-pending server request again. It
    // keeps the original deadline and one ticket even during a reconnect.
    for (const item of this.pending.values()) {
      if (item.bridge === incoming.bridge && item.upstreamId === incoming.upstreamId) return;
    }
    const item: Pending = { ...incoming, requestId: randomUUID(), questionId: randomUUID(), expiresAt: Date.now() + 120_000 };
    this.pending.set(item.requestId, item);
    // The timer follows the record through ticket rotation and is never reset.
    item.timer = setTimeout(() => this.finish(item, "timeout", "approval_timeout"), 120_000);
    this.offer(item, false, legacyClientId);
  }

  private offer(item: Pending, recovered: boolean, legacyClientId?: string) {
    if (this.expired(item)) return;
    const id = item.scope ? this.routing.recipient(item.userId, item.scope) : legacyClientId;
    if (!id) {
      if (!item.scope) this.finish(item, "cancelled", "owner_client_offline");
      return;
    }
    item.clientId = id;
    const data = { ...item.data };
    delete data.platformQuestion;
    if (item.scope) data.platformQuestion = { id: item.questionId, expiresAt: item.expiresAt, remainingMs: item.expiresAt - Date.now(), recovered };
    this.routing.send(id, {
      type: "approval.request", requestId: item.requestId,
      kind: item.method === "item/tool/requestUserInput" ? "user-input" : "approval",
      method: item.method, data, recovered,
    });
    this.routing.audit(item.userId, item.requestId, recovered ? "recovered" : "requested");
  }

  private expired(item: Pending) {
    if (Date.now() >= item.expiresAt) {
      this.finish(item, "timeout", "approval_timeout");
      return true;
    }
    if (item.scope && !this.routing.current(item.userId, item.scope, item.bridge)) {
      this.finish(item, "cancelled", "question_no_longer_admitted");
      return true;
    }
    return false;
  }

  private finish(item: Pending, status: "cancelled" | "resolved" | "timeout", reason?: string) {
    if (!this.pending.delete(item.requestId)) return;
    clearTimeout(item.timer);
    if (reason && item.bridge.alive) item.bridge.respond(item.upstreamId, { decision: "reject", reason });
    if (item.clientId) this.routing.send(item.clientId, { type: "approval.resolved", requestId: item.requestId, status });
    this.routing.audit(item.userId, item.requestId, status);
  }

  suspend(match: (item: Pending) => boolean) {
    for (const item of [...this.pending.values()]) {
      if (!item.clientId || !match(item)) continue;
      if (!item.scope) {
        this.finish(item, "cancelled", "client_disconnected");
        continue;
      }
      this.routing.send(item.clientId, { type: "approval.resolved", requestId: item.requestId, status: "suspended" });
      this.pending.delete(item.requestId);
      item.clientId = undefined;
      item.requestId = randomUUID();
      this.pending.set(item.requestId, item);
    }
  }

  recover(deviceId: string) {
    for (const item of this.pending.values()) {
      if (!item.clientId && item.scope?.deviceId === deviceId) this.offer(item, true);
    }
  }

  retire(match: (item: Pending) => boolean, reason?: string) {
    for (const item of this.pending.values()) {
      if (match(item)) this.finish(item, reason ? "cancelled" : "resolved", reason);
    }
  }

  answer(requestId: string, clientId: string, result: unknown) {
    const item = this.pending.get(requestId);
    if (!item || item.clientId !== clientId || this.expired(item)) return false;
    if (item.scope && this.routing.recipient(item.userId, item.scope, clientId) !== clientId) return false;
    this.finish(item, "resolved");
    item.bridge.respond(item.upstreamId, result);
    return true;
  }
}
