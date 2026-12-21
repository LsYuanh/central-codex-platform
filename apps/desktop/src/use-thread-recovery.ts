// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { CodexiaGatewayAdapter } from "./codexia-gateway-adapter";
import type { ChatMessage, ConnectionState } from "./gateway-ui-events";
import { errorMessage, message } from "./i18n";
import { messagesFromThreadRead } from "./thread-history";
import { mergeRecoveredMessages, RecoveryScope, recoverSelectedThread, validateHistory, type RecoveryNotice } from "./thread-recovery";

type RecoveryContext = {
  selected: RefObject<string | undefined>;
  adapter: RefObject<CodexiaGatewayAdapter | undefined>;
  cache: RefObject<Map<string, ChatMessage[]>>;
  syncHistory: (id: string, result: unknown, preserveTurn: boolean) => void;
  updateMessages: (id: string, updater: (current: ChatMessage[]) => ChatMessage[]) => void;
  onUnarchive: (id: string) => void;
  onReady: () => void;
  appState: ConnectionState;
  deviceState: ConnectionState;
};

export function useThreadRecovery({
  selected, adapter, cache, syncHistory, updateMessages, onUnarchive, onReady, appState, deviceState,
}: RecoveryContext) {
  const scope = useRef(new RecoveryScope()).current;
  const [status, setStatus] = useState<RecoveryNotice>();

  const restoreSession = useCallback(async (
    client: CodexiaGatewayAdapter, id: string, reason: "initial" | "manual" | "reconnect" | "retry",
  ) => {
    const ticket = scope.begin(id);
    const current = () => ticket.current() && adapter.current === client && selected.current === id;
    const before = cache.current.get(id) ?? [];
    setStatus({ threadId: id, state: "restoring", notice: message("正在恢复对话，任务不会自动重发。") });
    try {
      const result = await recoverSelectedThread(client, id, current, {
        manual: reason === "manual",
        unarchive: async () => {
          await client.threadUnarchive(id);
          if (current()) onUnarchive(id);
        },
      });
      if (!current() || result.state === "superseded") return;
      if (result.history) {
        syncHistory(id, result.history.result, ticket.turnChanged());
        const snapshot = messagesFromThreadRead(result.history.result);
        updateMessages(id, live => mergeRecoveredMessages(snapshot, before, live));
      }
      if (result.state === "restored") {
        setStatus(undefined);
        onReady();
      } else {
        const issue = {threadId: id, state: result.state, notice: result.notice};
        setStatus(issue);
        return issue;
      }
    } catch (error) {
      if (!current()) return;
      if (reason === "initial" && /AUTH_REQUIRED|AUTH_REVOKED|UNAUTHORIZED|NOT_AUTHENTICATED/.test(String(error))) throw error;
      setStatus({threadId: id, state: "failed", notice: message("对话恢复失败：{{error}}", {error: errorMessage(error)})});
    } finally {
      ticket.finish();
    }
  }, [scope, adapter, selected, cache, syncHistory, updateMessages, onUnarchive, onReady]);

  // Running background chats get a read-only snapshot. Never wake every
  // historical Worker session or interpret a failed read as task completion.
  const recoverBackground = useCallback(async (client: CodexiaGatewayAdapter, id: string) => {
    if (selected.current === id || adapter.current !== client) return;
    const ticket = scope.begin(id, false);
    const before = cache.current.get(id) ?? [];
    try {
      const history = await client.threadRead(id);
      if (!ticket.current() || adapter.current !== client || selected.current === id) return;
      validateHistory(id, history);
      syncHistory(id, history.result, ticket.turnChanged());
      const snapshot = messagesFromThreadRead(history.result);
      updateMessages(id, live => mergeRecoveredMessages(snapshot, before, live));
    } catch {
      // Keep the last cache. Foreground selection will surface any read error.
    } finally {
      ticket.finish();
    }
  }, [scope, adapter, selected, cache, syncHistory, updateMessages]);

  const retry = useCallback(() => {
    const client = adapter.current, id = selected.current;
    if (client && id && client.transport.connected) void restoreSession(client, id, "retry");
  }, [adapter, selected, restoreSession]);

  // One automatic probe per device/Worker recovery. If the new session is
  // still unavailable, leave an actionable error instead of polling forever.
  const retried = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!status || status.threadId !== selected.current || deviceState !== "online" || appState !== "online") {
      retried.current = undefined;
      return;
    }
    if (status.state !== "worker" && status.state !== "offline") return;
    const key = JSON.stringify([scope.connection, status.threadId, status.state]);
    if (retried.current === key) return;
    const timer = window.setTimeout(() => {
      if (selected.current !== status.threadId) return;
      retried.current = key;
      retry();
    }, status.state === "worker" ? 1300 : 0);
    return () => window.clearTimeout(timer);
  }, [scope, selected, appState, deviceState, status, retry]);

  return {scope, status, setStatus, restoreSession, recoverBackground, retry};
}
