// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// R2/T05: exercise the real gateway + desktop adapter; only the upstream catalog is synthetic.
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { tsImport } from "tsx/esm/api";
import { WebSocket } from "ws";

const { CodexiaGatewayAdapter } = await tsImport("../../apps/desktop/src/codexia-gateway-adapter.ts", import.meta.url);
const root = await mkdtemp(join(tmpdir(), "yuan-thread-pages-"));
const worker = join(root, "remote-worker");
await mkdir(worker);
const sizes = [0, 1, 99, 100, 101, 250, 1000];
const row = (group, i) => ({ id: group + "-" + String(i).padStart(4, "0"), name: "行" + i, updatedAt: 1780000000 - i });
const records = (group, n) => Array.from({ length: n }, (_, i) => row(group, i));
const own = rows => rows.map(item => ({ id: item.id, summary: { ...item, deviceId: "first-device", deviceKey: "private-key-fixture", attachmentSubmissions: [] } }));
const users = Object.fromEntries(sizes.map(size => ["u" + size, own(records("u" + size, size))]));
const mixed = records("mixed", 8);
users.mixed = own(mixed.map((item, i) => ({ ...item, isArchived: i % 2 === 1 })));
users.mixed[2].summary.deviceId = "second-device";
users.mixed[0].summary.clientProject = { id: "p", revision: 1, name: "客户端项目", folders: ["C:\\local"] };
const stateFile = join(root, "gateway.json");
await writeFile(stateFile, JSON.stringify({ version: 1, users }));
const catalog = (rows, options = {}) => writeFile(join(worker, "rows.json"), JSON.stringify({ rows, ...options }));
await writeFile(join(worker, "app-server"), String.raw`
const readline = require("node:readline");
readline.createInterface({input: process.stdin}).on("line", line => {
  const q = JSON.parse(line);
  if (!q.id) return;
  let result = {};
  if (q.method === "initialize") result = { userAgent: "codex yuan-zhou-remote-workspace/1" };
  if (q.method === "thread/list") {
    const {rows, field = "data", malformed, repeat} = JSON.parse(require("node:fs").readFileSync("rows.json"));
    const cursor = q.params.cursor ?? "native-sentinel-0";
    if (!cursor.startsWith("native-sentinel-")) throw Error("gateway cursor leaked to runtime");
    const start = Number(cursor.slice(16));
    const end = start + (q.params.limit ?? 100);
    result = { [field]: rows.slice(start, end), nextCursor: repeat ? "native-sentinel-1" : end < rows.length ? "native-sentinel-" + end : null };
    if (malformed) result = malformed;
  }
  process.stdout.write(JSON.stringify({id:q.id,result}) + "\n");
});
`);
const probe = createServer();
probe.listen(0, "127.0.0.1");
await once(probe, "listening");
const { port } = probe.address();
await new Promise(resolve => probe.close(resolve));
const entry = process.argv.includes("--dist") ? ["services/central-gateway/dist/index.js"] : ["--import", "tsx", "services/central-gateway/src/index.ts"];
const gateway = spawn(process.execPath, entry, {
  env: {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PLATFORM_|CODEX_|TEST_GATEWAY_|YUAN_)/.test(key))),
    TEST_GATEWAY_PORT: String(port), TEST_GATEWAY_HOST: "127.0.0.1", TEST_GATEWAY_STATE_FILE: stateFile,
    CODEX_BIN: process.execPath,
  },
  windowsHide: true, stdio: ["ignore", "pipe", "pipe"], cwd: resolve("."),
});
let logs = "";
for (const source of [gateway.stderr, gateway.stdout]) source.on("data", b => { logs = (logs + b).slice(-4000); });
const sockets = [];
async function connect(userId) {
  const socket = new WebSocket("ws://127.0.0.1:" + port + "/ws?userId=" + userId + "&deviceId=test-device");
  sockets.push(socket);
  await once(socket, "open");
  let seq = 0;
  const pending = new Map();
  socket.on("message", b => {
    const message = JSON.parse(String(b));
    if (message.type === "response") pending.get(message.requestId)?.(message);
  });
  const request = (operation, payload = {}) => new Promise((resolve, reject) => {
    const id = String(++seq);
    const timer = setTimeout(() => { pending.delete(id); reject(Error("No response to " + operation + logs)); }, 8000);
    pending.set(id, response => {
      clearTimeout(timer);
      pending.delete(id);
      if (!response.ok) reject(Error(response.error));
      else resolve(response.data);
    });
    socket.send(JSON.stringify({ type: "request", requestId: id, operation, payload }));
  });
  await request("session.initialize");
  return request;
}
const params = { limit: 100, sortKey: "updated_at" };
async function gather(request, query = params) {
  const pages = [];
  const adapter = new CodexiaGatewayAdapter({ request: async (method, payload) => {
    assert.equal(method, "thread/list");
    const result = await request("conversation.list", payload);
    pages.push(result.data ?? result.threads);
    assert(pages.length < 100, "unexpected paging loop");
    return { result };
  } });
  const { result } = await adapter.threadListAll(query);
  return { rows: result.data ?? result.threads, pages, wire: pages.flat() };
}
try {
  for (let attempt = 0; ; ++attempt) {
    if (gateway.exitCode !== null || attempt >= 150) throw Error("Gateway failed to start: " + logs);
    if (await fetch("http://127.0.0.1:" + port + "/healthz").then(r => r.ok, () => false)) break;
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  const mismatches = [];
  for (const n of sizes) {
    const request = await connect("u" + n);
    const native = records("u" + n, n);
    await catalog(native);
    const { wire, rows, pages } = await gather(request);
    const unique = new Set(wire.map(t => t.id)).size;
    console.log("input=%d pages=%d wire=%d merged=%d distinct=%d", n, pages.length, wire.length, rows.length, unique);
    if (wire.length !== n || rows.length !== n || unique !== n || pages.some(p => p.length > 100)) mismatches.push(n);
  }
  assert.deepEqual(mismatches, [], "page amplification or omissions at these sizes");

  const request = await connect("mixed");
  const foreign = await connect("u1");
  const otherClient = await connect("mixed");
  const query = { ...params, limit: 2 };
  // Includes a full filtered page, interleaved archived rows, a duplicate and two gateway-only rows.
  await catalog([row("u1", 0), row("u100", 5), ...mixed.slice(0, 6), { ...mixed[0], name: "stale" }]);
  for (const archived of [false, true]) {
    const { wire, rows, pages } = await gather(request, { ...query, archived });
    const wanted = mixed.filter((_, i) => !!(i % 2) === archived).map(t => t.id);
    assert.deepEqual(wire.map(t => t.id), wanted);
    assert.deepEqual(rows.map(t => t.id), wanted);
    assert(pages.every(p => p.length <= query.limit));
    assert(!JSON.stringify(wire).includes("private-key-fixture"));
    if (!archived) assert.equal(rows[0].clientProject.id, "p");
  }
  await catalog([], { field: "threads" });
  assert.deepEqual((await gather(request, query)).wire.map(t => t.id), mixed.filter((_, i) => i % 2 === 0).map(t => t.id));
  assert.equal((await gather(request, { ...query, searchTerm: "no-match" })).wire.length, 0, "filtered query cannot reinsert unrelated cached summaries");
  await catalog([mixed[0]]);
  const nativeThenEmpty = await gather(request, { ...query, limit: 100 });
  assert.deepEqual(nativeThenEmpty.pages.map(page => page.length), [1, 3], "gateway-only summaries require a separate page");
  await catalog(mixed);
  const first = await request("conversation.list", query);
  const page = { ...query, cursor: first.nextCursor };
  assert(page.cursor && !page.cursor.includes("native-sentinel-"));
  for (const load of [foreign, otherClient]) await assert.rejects(load("conversation.list", page), /THREAD_LIST_CURSOR/);
  for (const change of [{archived:true}, {sortKey:"created_at"}, {searchTerm:"other"}]) {
    await assert.rejects(request("conversation.list", { ...page, ...change }), /THREAD_LIST_CURSOR/);
  }
  await request("conversation.list", page);
  await assert.rejects(request("conversation.list", page), /THREAD_LIST_CURSOR/);
  for (const operation of ["archive", "unarchive"]) {
    const { nextCursor } = await request("conversation.list", query);
    await otherClient("conversation." + operation, {threadId:mixed[0].id});
    await assert.rejects(request("conversation.list", { ...query, cursor:nextCursor }), /THREAD_LIST_CURSOR/);
    for (const archived of [true, false]) {
      const { wire } = await gather(request, { ...query, archived });
      assert.equal(wire.some(t => t.id === mixed[0].id), archived === (operation === "archive"));
    }
  }
  for (const [operation, target] of [["rename", mixed[2]], ["delete", mixed[7]]]) {
    const { nextCursor } = await request("conversation.list", query);
    await request("conversation." + operation, {threadId:target.id, ...(operation === "rename" ? {name:"已更名"} : {})});
    await assert.rejects(request("conversation.list", { ...query, cursor: nextCursor }), /THREAD_LIST_CURSOR/);
  }
  assert(!(await gather(request, { ...query, archived:true })).wire.some(t => t.id === mixed[7].id));
  await catalog(mixed, {repeat:true});
  await assert.rejects(gather(request, query), /THREAD_LIST_(CURSOR|PAGINATION)/);
  for (const malformed of [{}, {data:[{name:"invalid"}]}, {data:[],nextCursor:4}, {data:[],nextCursor:""}]) {
    await catalog([], {malformed});
    await assert.rejects(gather(request, query), /THREAD_LIST_/);
  }
  console.log("THREAD_PAGINATION_GATEWAY_OK: no amplification, filtered pages, supplemental rows, scoped cursors, mutations, mixed owners");
} finally {
  for (const socket of sockets) socket.terminate();
  if (gateway.exitCode === null) gateway.kill();
}
