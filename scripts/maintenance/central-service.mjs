// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Offline only. Never run installers, shells or credential prompts through IPC.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, lstatSync, existsSync, unlinkSync } from "node:fs";
import { win32, posix } from "node:path";
import { fileURLToPath } from "node:url";

const label = "com.yuanzhou.central.management",
  file = "/Library/LaunchDaemons/" + label + ".plist";
function requireValue(ok) {
  if (!ok) throw Error("SERVICE_PLAN_REJECTED");
}
const digest = (data) => createHash("sha256").update(data).digest("hex");
const xml = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export function plan(c, platform = process.platform) {
  const win = platform === "win32",
    p = win ? win32 : posix;
  requireValue(win || platform === "darwin");
  const { binary, root, resources, network, web, account, sha256 } = c;
  requireValue(
    Object.keys(c).every((k) =>
      ["binary", "root", "resources", "network", "web", "account", "sha256"].includes(k),
    ),
  );
  requireValue(
    typeof account === "string" &&
      /^[a-z_][a-z0-9_-]{1,30}$/i.test(account) &&
      !/^(root|administrator|system|localsystem|guest|nobody|localservice|networkservice)$/i.test(account),
  );
  for (const s of [binary, root, resources]) {
    requireValue(
      typeof s === "string" &&
        p.isAbsolute(s) &&
        s === p.normalize(s) &&
        !s.endsWith(p.sep) &&
        !s.split(p.sep).some((part) => /[. ]$/.test(part)) &&
        !/["\x00-\x1f%]/.test(s),
    );
    if (win) requireValue(/^[a-z]:\\[^:]+$/i.test(s));
  }
  requireValue(p.basename(binary) === "central-management-service" + (win ? ".exe" : ""));
  for (const path of [binary, resources]) {
    for (const [a, b] of [
      [root, path],
      [path, root],
    ])
      requireValue(
        p.relative(a, b).split(p.sep)[0] === ".." ||
          p.parse(a).root.toLowerCase() !== p.parse(b).root.toLowerCase(),
      );
  }
  for (const id of web === undefined ? [network] : [network, web])
    requireValue(typeof id === "string" && /^[a-f0-9]{32}$/.test(id));
  requireValue(typeof sha256 === "string" && /^[a-f0-9]{64}$/.test(sha256));
  const argv = [binary, "system", root, resources, network, ...(web ? [web] : [])];
  const registration = win
    ? argv.map((v) => '"' + v + '"').join(" ")
    : '<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>' +
      "<key>Label</key><string>" +
      label +
      "</string><key>UserName</key><string>" +
      account +
      "</string>" +
      "<key>ProgramArguments</key><array>" +
      argv.map((v) => "<string>" + xml(v) + "</string>").join("") +
      "</array><key>RunAtLoad</key><true/><key>ExitTimeOut</key><integer>100</integer>" +
      "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict></dict></plist>\n";
  return {
    platform,
    registration,
    account,
    sha256,
    confirmation: digest(JSON.stringify([platform, registration, account, sha256])),
  };
}
function execute(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 120000, windowsHide: true, ...options });
  if (r.status !== 0 || r.error) throw Error("SERVICE_COMMAND_FAILED " + cmd);
  return r.stdout?.trim();
}
function protectedPath(path) {
  for (let x = path; ; x = posix.dirname(x)) {
    const s = lstatSync(x);
    requireValue(!s.isSymbolicLink() && s.uid === 0 && (s.mode & 0o022) === 0);
    if (x === "/") break;
  }
}
function mac(action, c, p) {
  requireValue(process.getuid() === 0);
  protectedPath(posix.dirname(file));
  if (existsSync(file)) {
    protectedPath(file);
    requireValue(lstatSync(file).isFile() && readFileSync(file, "utf8") === p.registration);
  } else if (action !== "install") throw Error("REGISTRATION_MISSING");
  const domain = "system/" + label;
  const loaded = () => spawnSync("/bin/launchctl", ["print", domain], { timeout: 10000 }).status === 0;
  if (action === "status") return console.log(loaded() ? "LOADED" : "NOT_LOADED");
  if (action === "stop") return execute("/bin/launchctl", ["bootout", domain]);
  requireValue(!loaded());
  if (action === "uninstall") {
    unlinkSync(file);
    return;
  }
  protectedPath(c.binary);
  protectedPath(c.resources);
  requireValue(Number(execute("/usr/bin/id", ["-u", c.account])) > 0);
  requireValue(!execute("/usr/bin/id", ["-Gn", c.account]).split(/\s+/).includes("admin"));
  requireValue(digest(readFileSync(c.binary)) === c.sha256);
  execute("/usr/bin/codesign", ["--verify", "--strict", c.binary]);
  execute("/usr/bin/plutil", ["-lint", "-"], { input: p.registration });
  if (action === "install") {
    writeFileSync(file, p.registration, { flag: "wx", mode: 0o644 });
    return;
  }
  execute("/bin/launchctl", ["bootstrap", "system", file]);
}
export function main([action, path, confirm, ...extra]) {
  requireValue(
    ["plan", "install", "start", "status", "stop", "uninstall"].includes(action) && path && !extra.length,
  );
  const c = JSON.parse(readFileSync(path, "utf8"));
  const p = plan(c);
  if (action === "plan") return console.log(JSON.stringify(p, null, 2));
  if (action !== "status") requireValue(confirm === p.confirmation);
  if (process.platform === "darwin") return mac(action, c, p);
  const ps = win32.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  execute(
    ps,
    ["-NoProfile", "-File", fileURLToPath(new URL("./central-service.ps1", import.meta.url)), action],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        YZ_SERVICE_PLAN: JSON.stringify({ ...p, binary: c.binary, resources: c.resources }),
      },
    },
  );
}
if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
