// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from "node:assert/strict";
import { plan, main } from "../../scripts/maintenance/central-service.mjs";
import { spawnSync } from "node:child_process";
const mac = {
  account: "yz_host",
  binary: "/Applications/Central App/central-management-service",
  resources: "/Applications/Central App/Resources",
  root: "/Users/yz_host/a&b",
  network: "1".repeat(32),
  web: "2".repeat(32),
  sha256: "e".repeat(64),
};
const win = {
  ...mac,
  binary: "C:\\Program Files\\YZ\\central-management-service.exe",
  resources: "C:\\Program Files\\YZ\\Resources",
  root: "C:\\Users\\yz_host\\private",
};
assert.match(plan(mac, "darwin").registration, /a&amp;b/);
assert.match(plan(win, "win32").registration, /\.exe" "system" "C:\\Users/);
for (const [cfg, platform] of [
  [mac, "darwin"],
  [win, "win32"],
]) {
  const p = plan(cfg, platform);
  assert.equal(p.confirmation, plan({ ...cfg }, platform).confirmation);
  assert.notEqual(p.confirmation, plan({ ...cfg, web: undefined }, platform).confirmation);
  for (const changes of [
    { account: "root" },
    { root: cfg.resources },
    { root: "relative" },
    { password: "x" },
    { root: cfg.root + '"' },
    { network: "x" },
    { sha256: "0" },
    { account: "SYSTEM" },
  ])
    assert.throws(() => plan({ ...cfg, ...changes }, platform));
}
assert.throws(() => main(["delete"]));
if (process.platform === "win32") {
  const parser = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$errors=$null; [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path scripts/maintenance/central-service.ps1),[ref]$null,[ref]$errors) | Out-Null; if ($errors.Count) {throw $errors[0]}",
    ],
    { windowsHide: true, encoding: "utf8" },
  );
  assert.equal(parser.status, 0, parser.stderr);
}
console.log("Windows and macOS registration plans passed, no machine changes");
