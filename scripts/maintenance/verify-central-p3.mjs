// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
const cwd = fileURLToPath(new URL("../../", import.meta.url));
function run(exe, args, pipe = false) {
  const p = spawnSync(exe, args, {
    cwd,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", pipe ? "pipe" : "inherit", "inherit"],
    timeout: 900000,
  });
  if (p.status !== 0) throw Error("P3 failed " + args.join(" "));
  return p.stdout;
}
run(process.execPath, ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "apps/central"]);
run(process.execPath, ["node_modules/vite/bin/vite.js", "build", "apps/central"]);
if (process.platform === "win32") {
  if (!process.argv.includes("--browser-only")) run(process.execPath, ["tests/smoke/central-config-ui-smoke.mjs"]);
  run("cargo", ["build", "--locked", "--offline", "-p", "central-app"]);
  const meta = JSON.parse(
    run("cargo", ["metadata", "--format-version", "1", "--no-deps", "--locked", "--offline"], true),
  );
  process.env.CENTRAL_P3_BIN = path.join(meta.target_directory, "debug", "central-app.exe");
}
process.env.CENTRAL_P3_UI = "1";
await import("./verify-central-p2.mjs");
console.log("P3 shared UI passed. Pending separate OS account, native macOS and LAN/VPN direct TLS.");
