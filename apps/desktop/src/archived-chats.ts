// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { UiError } from "./i18n.ts";
import { ThreadPages } from "./thread-pages.ts";

import type { CodexiaGatewayAdapter } from "./codexia-gateway-adapter";
import type { ThreadSummary } from "./gateway-ui-events";

/** Resolve every cursor before exposing a complete archive snapshot for deletion. */
export async function loadArchivedChats(client: CodexiaGatewayAdapter, isCurrent: () => boolean, parse: (result: unknown) => ThreadSummary[]) {
  const rows = new Map<string, ThreadSummary>();
  const pages = new ThreadPages(client, { limit: 100, sortKey: "updated_at", archived: true });
  while (pages.hasMore) {
    const { rows: data } = await pages.next(isCurrent);
    const page = parse({ data });
    if (page.length !== data.length) throw new UiError("归档列表包含无效记录，请刷新后重试。");
    for (const thread of page) rows.set(thread.id, { ...thread, archived: true });
  }
  return [...rows.values()];
}
