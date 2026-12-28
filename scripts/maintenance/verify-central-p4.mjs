// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

await import("./verify-central-p3.mjs");
const cwd = fileURLToPath(new URL("../../", import.meta.url));
for (const test of [
  "central-operations.mjs",
  "gateway-shutdown-smoke.mjs",
  "worker-manager-smoke.mjs",
  "worker-manager-drain-smoke.mjs",
  "model-stream-recovery.test.mjs",
  "model-transport-error.test.mjs",
]) {
  const result = spawnSync(process.execPath, ["tests/smoke/" + test], {
    cwd,
    stdio: "inherit",
    windowsHide: true,
    timeout: 180000,
  });
  if (result.status !== 0) throw Error("P4 failed " + test);
}
console.log(
  "P4 local checks passed. Real hosts, trusted runtime, active client and LAN/VPN acceptance remain separate.",
);
