// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from "node:assert/strict";
import { Operations } from "../../services/central-gateway/dist/operations.js";
let clock = 0;
const ops = new Operations(() => clock);
for (let i = 0; i < 20; i++) {
  const id = "private-" + i;
  ops.observe("model.request", "started", id, "alice");
  clock += 75;
  ops.first(id);
  clock += 900;
  ops.observe("model.connect_retry", "started", id);
  ops.observe("model.request", i < 2 ? "failed" : "succeeded", id, "alice", "MODEL_STREAM_FAILED");
  ops.observe("model.request", "failed", id);
}
ops.observe("worker.start", "failed", undefined, "alice", "WORKER_LAUNCHER_CHANGED");
ops.observe("worker.start", "failed", undefined, "bob", "SECRET");
const m = ops.sample();
assert.deepEqual(m, {
  requests: 20,
  failures: 2,
  streams: 2,
  firstP95: 100,
  endP95: 1000,
  workerFailures: 2,
  workerFault: "WORKER_LAUNCHER_CHANGED",
});
ops.workerReady("bob");
assert.equal(ops.sample().workerFault, "WORKER_LAUNCHER_CHANGED");
ops.workerReady("alice");
clock += 301000;
assert.deepEqual(ops.sample(), {
  requests: 0,
  failures: 0,
  streams: 0,
  firstP95: null,
  endP95: null,
  workerFailures: 2,
  workerFault: null,
});
console.log("PASS 5-minute request correlation, P95, terminal deduplication, Worker isolation and redaction");
