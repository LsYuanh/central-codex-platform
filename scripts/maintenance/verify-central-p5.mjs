// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
await import("./verify-central-p4.mjs");
// Use a separate fixture. The setup and failure tests in P3 require a blank profile.
const test = spawnSync(process.execPath, ["scripts/maintenance/verify-central-p2.mjs", "--browser-only"], {
  cwd: fileURLToPath(new URL("../../", import.meta.url)),
  windowsHide: true,
  timeout: 240000,
  stdio: "inherit",
  env: { ...process.env, CENTRAL_P3_UI: "1", CENTRAL_P5_UI: "1" },
});
if (test.status !== 0) throw Error("P5 UI regression");
console.log(
  "P5 local passed. Signed live switch, cross-host recovery and real session continuation pending.",
);
