// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { tsImport } from 'tsx/esm/api';
const { CodexiaGatewayAdapter } = await tsImport('../../apps/desktop/src/codexia-gateway-adapter.ts', import.meta.url);
const { ThreadPages } = await tsImport('../../apps/desktop/src/thread-pages.ts', import.meta.url);
const { orderedThreads } = await tsImport('../../apps/desktop/src/sidebar-order.ts', import.meta.url);
const { loadArchivedChats } = await tsImport('../../apps/desktop/src/archived-chats.ts', import.meta.url);
const sequence = results => new CodexiaGatewayAdapter({ request: async () => ({ result: results.shift() }) });
const row = (id, updatedAt, name = id) => ({ id, updatedAt, name });
const pages = () => [
  { data: [row('b', 25), row('a', 10), row('c', 20)], nextCursor: 'first' },
  { threads: [], nextCursor: 'filtered' },
  { threads: [row('a', 25, 'new'), row('c', 11, 'old')], nextCursor: null },
];
const { result } = await sequence(pages()).threadListAll({ sortKey: 'updated_at' });
assert.deepEqual(result.threads, [row('a', 25, 'new'), row('b', 25), row('c', 20)]);
const archive = await loadArchivedChats(sequence(pages()), () => true, page => page.data);
assert.equal(archive.length, 3);
assert.equal(archive.find(item => item.id === 'a').name, 'new');
assert(archive.every(item => item.archived));
for (const malformed of [{}, [], { data: {} }, { data: [null] }, { data: [{ id: ' ' }] }, { data: [], nextCursor: ' ' }, { data: [], nextCursor: 0 }]) {
  await assert.rejects(sequence([{ data: [], nextCursor: 'a' }, malformed]).threadListAll(), /格式异常|分页异常|无效记录/);
}
await assert.rejects(sequence(['b', 'a', 'b'].map(nextCursor => ({ data: [], nextCursor }))).threadListAll(), /分页异常/);
let current = true;
const chain = new ThreadPages({ threadList: async () => { current = false; return { result: { data: [row('a', 10)] } }; } });
await assert.rejects(chain.next(() => current), /连接已变化/);
const many = Array.from({ length: 1001 }, (_, i) => ({ data: [row(String(i), i)], nextCursor: i < 1000 ? String(i + 1) : null }));
assert.equal((await loadArchivedChats(sequence(many), () => true, page => page.data)).length, 1001);
const dated = (id, n) => ({ id, updatedAt: new Date(n).toISOString() });
const rows = [dated('c', 99), dated('z', 20), dated('b', 23), dated('a', 23), dated('d', 80)];
assert.deepEqual(orderedThreads(rows, { order: ['d', 'c'], seen: [], groups: {} }).map(row => row.id), ['d', 'c', 'a', 'b', 'z']);
console.log('THREAD_PAGINATION_CLIENT_OK: aliases, equal timestamps, newer duplicate, malformed results, cycles, generations, large archive, saved order');
