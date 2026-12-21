// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import type { CodexiaGatewayAdapter } from "./codexia-gateway-adapter";
import type { ThreadSummary } from "./gateway-ui-events";
import { errorMessage, message, useMessageState } from "./i18n";
import { mergeThreadRows, ThreadPages } from "./thread-pages";

type ThreadListOptions = {
  state: string;
  client: RefObject<CodexiaGatewayAdapter | undefined>;
  selected: RefObject<string | undefined>;
  archived: RefObject<Set<string>>;
  restored: RefObject<Set<string>>;
  runtime: RefObject<Set<string>>;
  setRuntimeCount: Dispatch<SetStateAction<number>>;
  setRunning: Dispatch<SetStateAction<Set<string>>>;
  setThreads: Dispatch<SetStateAction<ThreadSummary[]>>;
  parse: (result: unknown) => ThreadSummary[];
};

export function useThreadSidebar({
  state, client, selected, archived, restored, runtime, setRuntimeCount, setRunning, setThreads, parse,
}: ThreadListOptions) {
  const chain = useRef<ThreadPages | undefined>(undefined);
  const generation = useRef(0);
  const busy = useRef(false);
  const scanning = useRef(false);
  const [loading, setLoading] = useState(false);
  const [searching, setSearching] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useMessageState("");

  const stop = useCallback(() => { scanning.current = false; setSearching(false); }, []);
  const search = useCallback((value: string) => {
    setQuery(value);
    if (!value.trim()) stop();
  }, [stop]);

  const reset = useCallback((clearQuery = true) => {
    generation.current++;
    chain.current = undefined;
    busy.current = false;
    setLoading(false);
    setHasMore(false);
    setError("");
    stop();
    if (clearQuery) setQuery("");
  }, [stop, setError]);

  const read = useCallback(async (pages: ThreadPages, isCurrent: () => boolean) => {
    const before = new Set(runtime.current);
    const { rows: data } = await pages.next(isCurrent);
    const rows = parse({ data }).filter(row => (!row.archived && !archived.current.has(row.id)) || restored.current.has(row.id));
    // A list request may overlap a live turn start/completion notification.
    // Only apply status where no activity changed during the round trip.
    const activity = rows.filter(row => row.active !== undefined
      && before.has(`turn:${row.id}`) === runtime.current.has(`turn:${row.id}`));
    if (activity.length) {
      for (const row of activity) {
        if (row.active) runtime.current.add(`turn:${row.id}`);
        else runtime.current.delete(`turn:${row.id}`);
      }
      setRuntimeCount(runtime.current.size);
      setRunning(current => {
        const next = new Set(current);
        for (const row of activity) {
          if (row.active) next.add(row.id);
          else next.delete(row.id);
        }
        return next;
      });
    }
    return rows;
  }, [runtime, archived, restored, parse, setRuntimeCount, setRunning]);

  const initial = useCallback(async (source: CodexiaGatewayAdapter, preferred?: string) => {
    const epoch = ++generation.current;
    const pages = new ThreadPages(source);
    const current = () => epoch === generation.current && client.current === source;
    const gathered = new Map<string, ThreadSummary>();
    do {
      const rows = await read(pages, current);
      for (const row of rows) gathered.set(row.id, row);
      // Empty filtered pages are not an end marker. An explicitly selected
      // conversation may also need to be recovered outside the first page.
    } while (pages.hasMore && (!gathered.size || (preferred && !gathered.has(preferred))));
    if (!current()) return [];
    chain.current = pages;
    setHasMore(pages.hasMore);
    return [...gathered.values()];
  }, [client, read]);

  const refresh = useCallback(async (action: "refresh" | "more" | "search" = "refresh") => {
    const source = client.current;
    if (!source || state !== "online" || busy.current) return;
    const append = action !== "refresh";
    const pages = append ? chain.current : new ThreadPages(source);
    if (!pages?.hasMore) return;
    const epoch = generation.current;
    const current = () => epoch === generation.current && client.current === source;
    busy.current = true;
    scanning.current = action === "search";
    setSearching(scanning.current);
    setLoading(true);
    setError("");
    try {
      let first = !append;
      do {
        const rows = await read(pages, current);
        if (!current()) return;
        if (rows.length || !pages.hasMore) {
          const replace = first;
          const keepSelection = pages.hasMore ? selected.current : undefined;
          setThreads(previous => {
            if (!replace) return mergeThreadRows(previous, rows);
            const active = previous.find(row => row.id === keepSelection);
            return active && !rows.some(row => row.id === active.id) ? [...rows, active] : rows;
          });
          first = false;
          chain.current = pages;
          setHasMore(pages.hasMore);
          if (!scanning.current) break;
        }
      } while (pages.hasMore && (action !== "search" || scanning.current));
    } catch (failure) {
      if (current()) setError(String(failure).includes("THREAD_LIST_CURSOR_EXPIRED")
        ? message("对话列表已变化，请刷新后继续。") : errorMessage(failure));
    } finally {
      if (current()) {
        busy.current = false;
        setLoading(false);
        stop();
      }
    }
  }, [state, client, selected, read, setThreads, setError, stop]);

  useEffect(() => {
    if (state === "online" && !chain.current) void refresh();
    if (state === "reconnecting" || state === "offline" || state === "error") reset(false);
  }, [state, refresh, reset]);

  return { initial, refresh, reset, query, search, stop, searching, hasMore, loading, error };
}
