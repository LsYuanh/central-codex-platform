// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Correlation stays in the gateway. Only bounded aggregates cross the host pipe.
const limits = [50, 100, 250, 500, 1000, 2000, 5000, 10000, 30000, 60000, 120000, Infinity];
const histogram = () => limits.map(() => 0);
const bucket = () => ({ requests: 0, failures: 0, streams: 0, first: histogram(), end: histogram() });
function percentile(counts: number[]) {
  let left = Math.ceil(counts.reduce((a, b) => a + b, 0) * 0.95);
  if (!left) return null;
  for (const [index, value] of counts.entries()) {
    left -= value;
    if (left <= 0) return limits[index] === Infinity ? 120001 : limits[index]!;
  }
  return null;
}
export class Operations {
  private readonly pending = new Map<string, { at: number; first?: number }>();
  private readonly buckets = new Map<number, ReturnType<typeof bucket>>();
  private readonly faults = new Map<string, string>();
  private workerFailures = 0;
  constructor(private readonly clock = () => performance.now()) {}
  first(id: string) {
    const request = this.pending.get(id);
    if (request) request.first ??= this.clock() - request.at;
  }
  workerFault(user: string) {
    return this.faults.get(user) ?? null;
  }
  workerReady(user: string) {
    this.faults.delete(user);
  }
  observe(action: string, status: string, id?: string, user?: string, code?: string) {
    if ((action === "worker.start" || action === "worker.exit") && status === "failed" && user) {
      this.workerFailures++;
      if (this.faults.size < 1024 || this.faults.has(user))
        this.faults.set(
          user,
          code === "WORKER_LAUNCHER_CHANGED" || code === "WORKER_CLEANUP_UNVERIFIED"
            ? code
            : action === "worker.start"
              ? "WORKER_START_FAILED"
              : "WORKER_EXIT",
        );
    }
    if (action !== "model.request" || !id) return;
    const now = this.clock();
    if (status === "started") {
      if (this.pending.size < 4096) this.pending.set(id, { at: now });
      return;
    }
    const req = this.pending.get(id);
    if (!req) return;
    this.pending.delete(id);
    const sec = Math.floor(now / 1000);
    this.prune(sec);
    const b = this.buckets.get(sec) ?? bucket();
    this.buckets.set(sec, b);
    b.requests++;
    if (status === "failed") {
      b.failures++;
      if (code?.includes("STREAM") || code?.includes("SSE")) b.streams++;
    }
    if (req.first !== undefined) b.first[limits.findIndex((v) => v >= req.first!)]!++;
    b.end[limits.findIndex((v) => v >= now - req.at)]!++;
  }
  private prune(sec: number) {
    for (const t of this.buckets.keys()) if (t <= sec - 300) this.buckets.delete(t);
  }
  sample() {
    this.prune(Math.floor(this.clock() / 1000));
    const total = bucket();
    for (const b of this.buckets.values()) {
      total.requests += b.requests;
      total.failures += b.failures;
      total.streams += b.streams;
      for (let i = 0; i < limits.length; i++) {
        total.first[i]! += b.first[i]!;
        total.end[i]! += b.end[i]!;
      }
    }
    const codes = new Set(this.faults.values());
    const workerFault =
      ["WORKER_LAUNCHER_CHANGED", "WORKER_CLEANUP_UNVERIFIED", "WORKER_START_FAILED", "WORKER_EXIT"].find(
        (x) => codes.has(x),
      ) ?? null;
    return {
      requests: total.requests,
      failures: total.failures,
      streams: total.streams,
      firstP95: percentile(total.first),
      endP95: percentile(total.end),
      workerFailures: this.workerFailures,
      workerFault,
    };
  }
}
