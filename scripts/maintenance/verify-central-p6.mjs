// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const cwd = fileURLToPath(new URL("../../", import.meta.url));
const dir = join(cwd, "target", "central-qa");
mkdirSync(dir, { recursive: true });
const report = {
  startedAt: new Date().toISOString(),
  platform: process.platform,
  architecture: process.arch,
  node: process.version,
  scope: "disposable local host only",
  status: "running",
  releaseApproved: false,
  completed: [],
  pending: [
    "A01 cold OS boot",
    "A02 logout and credentials",
    "A03 real process interruption",
    "A04 direct LAN/VPN and browser profiles",
    "A05 service identities",
    "A06 real Worker and Agent",
    "A07 host sleep",
    "A08 signed release switch",
    "A09 cold restore and live continuation",
    "A10 client 0.3.8",
    "A11 macOS and assistive technology",
    "A12 isolated 72h with live traffic",
  ],
};
function record() {
  writeFileSync(join(dir, "p6-local.json"), JSON.stringify(report, null, 2) + "\n");
}
function run(command, args, timeout) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout,
    stdio: ["ignore", "pipe", "inherit"],
  });
  process.stdout.write(result.stdout ?? "");
  if (result.status !== 0) throw Error("P6 local check failed " + args.join(" "));
  return result.stdout;
}
record();
try {
  if (process.argv.length !== 2) throw Error("P6 requires the full suite");
  await import("./verify-central-p5.mjs");
  report.completed.push("P1-P5 regression");
  run(process.execPath, ["tests/smoke/central-service-plan.mjs"], 30000);
  run(process.execPath, ["tests/smoke/central-managed-grants.mjs"], 30000);
  report.completed.push("Service registration plans and gateway grants");
  run(process.execPath, ["tests/smoke/restore-worker-snapshot.test.mjs"], 120000);
  report.completed.push("Worker relocation and negative cases");
  const seconds = Number(process.env.CENTRAL_P6_SECONDS ?? 20);
  if (!Number.isInteger(seconds) || seconds < 10 || seconds > 259200)
    throw Error("Invalid CENTRAL_P6_SECONDS");
  const out = run(
    "cargo",
    [
      "test",
      "--offline",
      "--locked",
      "-p",
      "central-management-service",
      "--test",
      "host",
      "p6::migration_and_sample",
      "--",
      "--ignored",
      "--exact",
      "--nocapture",
    ],
    seconds * 1000 + 180000,
  );
  const matched = out.match(/^P6_SAMPLE (.+)$/m);
  if (!matched || !out.includes("test result: ok. 1 passed")) throw Error("P6 evidence missing");
  report.sample = JSON.parse(matched[1]);
  if (report.sample.seconds < seconds || report.sample.gateway !== "stopped")
    throw Error("P6 incomplete sample");
  report.completed.push("Migration, interruption, replay and management-only resource sampling");
  report.status = "local-passed";
  console.log("Local P6 evidence in target/central-qa/p6-local.json. Field acceptance outstanding.");
} finally {
  if (report.status === "running") report.status = "incomplete";
  report.finishedAt = new Date().toISOString();
  record();
}
