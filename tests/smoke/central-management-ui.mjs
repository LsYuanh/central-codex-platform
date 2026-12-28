// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Only the debug executable created by verify-central-p3 is launched. The
// webview profile and service root both belong to this isolated test.
import { chromium } from "playwright";
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";
import { createServer } from "vite";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const output = join(cwd, "target", "central-qa");
const names = [
  "运行总览",
  "告警中心",
  "服务管理",
  "Worker 与任务",
  "资源监控",
  "用户与设备",
  "模型接入",
  "网络与证书",
  "日志与审计",
  "版本更新",
  "备份与恢复",
  "管理授权",
  "系统设置",
];
const click = (page, name) =>
  page.getByRole("button", { name, exact: true }).first().click({ timeout: 6000 });
const heading = (page, name) =>
  page.getByRole("heading", { name, level: 1, exact: true }).waitFor({ timeout: 9000 });
async function navigate(page, name) {
  if (!(await page.locator("nav").isVisible())) await click(page, "切换导航");
  await page.locator("nav").getByRole("button", { name, exact: true }).click({ timeout: 5000 });
  await heading(page, name);
}
async function traverse(page, label) {
  for (const name of names) {
    await navigate(page, name);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflow <= 1, label + " " + name + " overflow " + overflow);
  }
  console.log(label + " all 13 routes passed");
}
async function windowSession(root) {
  const server = await createServer({
    root: join(cwd, "apps", "central"),
    server: { host: "127.0.0.1", port: 1422, strictPort: true },
    logLevel: "error",
  });
  await server.listen();
  const profile = join(dirname(root), "webview-qa");
  const child = spawn(process.env.CENTRAL_P3_BIN, [], {
    cwd: dirname(root),
    windowsHide: true,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      YUANZHOU_MANAGEMENT_ROOT: root,
      WEBVIEW2_USER_DATA_FOLDER: profile,
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=0 --remote-debugging-address=127.0.0.1",
    },
  });
  const close = async () => {
    if (child.exitCode === null) child.kill();
    await server.close();
  };
  try {
    let port;
    for (let i = 0; i < 150 && !port; i++) {
      await sleep(150);
      for (const folder of [profile, join(profile, "EBWebView")]) {
        try {
          port = Number((await readFile(join(folder, "DevToolsActivePort"), "utf8")).split("\n")[0]);
          break;
        } catch {}
      }
      if (child.exitCode !== null) throw Error("Tauri exited before ready");
    }
    assert.ok(port, "No temporary WebView2 port");
    const devtools = await chromium.connectOverCDP("http://127.0.0.1:" + port, { timeout: 8000 });
    const tab = devtools.contexts()[0].pages()[0];
    assert.ok(tab, "Tauri window missing");
    tab.setDefaultTimeout(7000);
    await tab.waitForURL("http://127.0.0.1:1422/**");
    await heading(tab, "运行总览");
    assert.ok(await tab.getByText("本机 IPC", { exact: true }).isVisible());
    return {
      tab,
      close,
      exit: async () => {
        // Request a normal close on the native window of this child only.
        assert.equal(child.exitCode, null);
        const result = spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$window=Get-Process -Id " +
              child.pid +
              " -ErrorAction Stop; if(-not $window.CloseMainWindow()){exit 1}",
          ],
          { windowsHide: true, timeout: 8000 },
        );
        assert.equal(result.status, 0, "OS close request failed");
        for (let i = 0; i < 60 && child.exitCode === null; i++) await sleep(100);
        assert.equal(child.exitCode, 0, "Tauri did not close normally");
      },
    };
  } catch (e) {
    await close();
    throw e;
  }
}

export async function verify({ context, local, origin, password, root }) {
  await mkdir(output, { recursive: true });
  await context.clearCookies();
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.name));
  page.on("console", (msg) => {
    if (msg.type() === "error" && /Content Security Policy/i.test(msg.text())) errors.push("CSP");
  });
  let app;
  try {
    const before = local("GET", "/snapshot");
    await page.goto(origin);
    await heading(page, "管理员登录");
    await click(page, "重新申请设备授权");
    await click(page, "申请管理授权");
    const phrase = await page.locator(".proof strong").innerText();
    const [record] = local("GET", "/admin-devices");
    assert.ok(record.phrase === phrase);
    if (process.env.CENTRAL_P3_BIN) {
      app = await windowSession(root);
      app.tab.on("pageerror", (err) => errors.push("Tauri " + err.name));
      await app.tab.screenshot({ path: join(output, "tauri.png") });
      await navigate(app.tab, "管理授权");
      await click(app.tab, "核对申请");
      await app.tab.getByLabel("请输入申请人出示的核对短语").fill(phrase);
      await click(app.tab, "批准授权");
      await app.tab.getByText("等待首次登录", { exact: true }).waitFor();
    } else local("POST", "/enrollments/" + record.deviceId + "/decision", { approve: true, phrase });
    await page.getByLabel("管理口令").fill(password);
    await click(page, "登录并记住");
    await heading(page, "运行总览");
    if (process.env.CENTRAL_P5_UI) {
      // The Rust harness provisioned these two siblings of its temporary web root.
      const { PlatformAuth } = await import("../../services/central-gateway/dist/platform-auth.js");
      const { randomBytes } = await import("node:crypto");
      const { DatabaseSync } = await import("node:sqlite");
      const business = join(dirname(root), "business");
      const fixture = new PlatformAuth(join(business, "platform-auth.json"));
      const pass = randomBytes(32).toString("hex");
      await fixture.createUser("testowner", pass, "admin");
      const user = await fixture.createUser("testmember", pass);
      const login = await fixture.login("testowner", pass, "local");
      const admin = fixture.bearer("Bearer " + login.accessToken);
      const pair = (name) => fixture.pairDeviceToken(fixture.adminPairCode(admin, user.id).code, name);
      const keep = pair("active"),
        revoke = pair("to-revoke");
      const history = new DatabaseSync(join(business, "sample.sqlite"));
      history.exec("CREATE TABLE messages(content TEXT); INSERT INTO messages VALUES('before')");
      history.close();
      await navigate(page, "备份与恢复");
      await click(page, "创建备份");
      await click(page, "确认创建备份");
      await page.getByText("完整性通过", { exact: true }).waitFor({ timeout: 15000 });
      fixture.revokeDevice(admin, revoke.deviceId);
      fixture.close();
      await click(page, "隔离演练");
      await click(page, "确认隔离演练");
      await page.getByText("离线检查通过", { exact: true }).waitFor({ timeout: 15000 });
      assert.equal(await page.getByRole("button", { name: "恢复预检" }).count(), 0);
      await page.getByText("已完成", { exact: true }).first().waitFor({ timeout: 10000 });
      await page.screenshot({ path: join(output, "backups.png") });
      await page.setViewportSize({ width: 390, height: 844 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 391));
      if (app) {
        await navigate(app.tab, "备份与恢复");
        await click(app.tab, "恢复预检");
        const submit = app.tab.getByRole("button", { name: "保全并恢复到新目录" });
        assert.ok(await submit.isDisabled());
        const id = local("GET", "/capabilities").backups.items[0].id;
        await app.tab.getByLabel(/输入快照编号末六位/).fill(id.slice(-6));
        await app.tab.screenshot({ path: join(output, "restore.png") });
        await submit.click();
        await app.tab
          .getByText(/恢复前保全/)
          .first()
          .waitFor({ timeout: 15000 });
        await app.tab.getByText("已完成", { exact: true }).first().waitFor({ timeout: 15000 });
        const review = local("GET", "/audit").find((e) => e.result === "review-only");
        assert.match(review.target, /^review-[0-9a-f]{32}$/);
        for (const action of ["切换恢复数据", "撤回恢复"]) {
          await click(app.tab, action);
          const confirm = app.tab.getByRole("button", { name: "确认" + action, exact: true });
          assert.ok(await confirm.isDisabled());
          await app.tab.getByLabel(/输入复查编号末六位/).fill(review.target.slice(-6));
          await confirm.click();
          if (action === "切换恢复数据") {
            await app.tab.getByText("恢复已切换 · 启动受限").waitFor({ timeout: 15000 });
            await app.tab.screenshot({ path: join(output, "sealed.png") });
          } else
            await app.tab.getByText("恢复已切换 · 启动受限").waitFor({ state: "detached", timeout: 15000 });
        }
        assert.equal(local("GET", "/capabilities").backups.restore, null);
        const dir = join(dirname(root), "vault", review.target);
        const restored = new PlatformAuth(join(dir, "platform-auth.json"));
        assert.equal(restored.bearer("Bearer " + keep.deviceToken).userId, user.id);
        assert.throws(() => restored.bearer("Bearer " + revoke.deviceToken), /DEVICE_REVOKED/);
        assert.throws(() => restored.refresh(login.refreshToken), /AUTH_REQUIRED/);
        restored.close();
        const index = join(dir, "sample.sqlite");
        const copy = new DatabaseSync(index);
        assert.equal(copy.prepare("SELECT content FROM messages").get().content, "before");
        copy.exec("INSERT INTO messages VALUES('after')");
        copy.close();
        const cold = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            "import {DatabaseSync} from 'node:sqlite'; const db=new DatabaseSync(process.argv[1], {readOnly:true}); if(db.prepare('SELECT count(*) n FROM messages').get().n!==2)process.exit(1); db.close()",
            index,
          ],
          { windowsHide: true, timeout: 10000 },
        );
        assert.equal(cold.status, 0);
        const original = new DatabaseSync(join(business, "sample.sqlite"), { readOnly: true });
        assert.equal(original.prepare("SELECT count(*) n FROM messages").get().n, 1);
        original.close();
        console.log("P5 real PlatformAuth active/revoked pair and isolated SQLite process readback passed");
        await app.exit();
      }
      assert.equal(local("GET", "/snapshot").business, "stopped");
      assert.deepEqual(errors, []);
      console.log("P5 encrypted snapshot, drill and native review passed");
      return;
    }
    for (const width of [1440, 1024, 768, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 940 });
      await navigate(page, "运行总览");
      await page.screenshot({ path: join(output, "browser-" + width + ".png") });
      await traverse(page, String(width));
    }
    await page.setViewportSize({ width: 1440, height: 960 });
    await page.getByRole("button", { name: "深色", exact: true }).click();
    await navigate(page, "运行总览");
    await page.reload();
    await heading(page, "运行总览");
    assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
    await page.screenshot({ path: join(output, "dark.png") });
    await page.keyboard.press("Control+k");
    await page.getByRole("searchbox").fill("管理授权");
    await page.locator("dialog").getByText("管理授权", { exact: true }).click();
    await heading(page, "管理授权");
    await navigate(page, "服务管理");
    await click(page, "关闭自动恢复");
    await click(page, "确认关闭自动恢复");
    await page.getByText("自动恢复已关闭", { exact: true }).waitFor();
    assert.equal(local("GET", "/snapshot").monitor.recovery.enabled, false);
    await click(page, "开启自动恢复");
    await click(page, "确认开启自动恢复");
    await page.getByRole("button", { name: "关闭自动恢复", exact: true }).waitFor();
    await page.screenshot({ path: join(output, "recovery.png") });
    await navigate(page, "资源监控");
    for (const label of ["24 小时", "7 天", "30 天", "1 小时"]) {
      await click(page, label);
      await page.locator(".plot .tip").waitFor();
    }
    assert.match(await page.locator(".metric").filter({ hasText: "可用磁盘" }).innerText(), /GiB/);
    await page.locator(".plot").press("ArrowLeft");
    await page.screenshot({ path: join(output, "resources.png") });
    await page.getByLabel("趋势指标").selectOption("model");
    await page.getByText("所选时段暂无有效样本", { exact: true }).waitFor();
    await navigate(page, "服务管理");
    await click(page, "启动服务");
    await page
      .getByText(/CONFIG_INVALID/)
      .first()
      .waitFor();
    await page.keyboard.press("Escape");
    assert.equal(local("GET", "/snapshot").business, "stopped");
    if (app) {
      await traverse(app.tab, "Tauri");
      await navigate(app.tab, "版本更新");
      await app.tab.getByText("此平台暂不支持自动更新", { exact: true }).waitFor();
      assert.ok(await app.tab.getByRole("button", { name: "检查更新", exact: true }).isDisabled());
      await navigate(app.tab, "网络与证书");
      await app.tab.getByText("下一步", { exact: false }).first().click();
      await app.tab.getByPlaceholder("例如 192.168.1.20").fill("127.0.0.1");
      await app.tab.getByPlaceholder("wss://central.example:4510/ws").fill("wss://qa.example:4510/ws");
      await app.tab.getByText("下一步", { exact: false }).first().click();
      await app.tab.getByRole("button", { name: "仅保存页面草稿" }).click();
      await app.tab.getByText(/草稿已保存在此窗口/).waitFor();
      assert.equal(local("GET", "/capabilities").setup.configRevision, 0);
      await app.tab.screenshot({ path: join(output, "setup.png") });
      await app.exit();
      assert.equal(local("GET", "/snapshot").managementGeneration, before.managementGeneration);
      console.log("Tauri window exit kept the same management owner");
    }
    await click(page, "管理员账户");
    await click(page, "退出登录");
    await heading(page, "管理员登录");
    await page.getByLabel("管理口令").fill(password);
    await page.getByRole("checkbox").uncheck();
    await click(page, "仅此次登录（15 分钟）");
    await heading(page, "服务管理");
    assert.ok(!(await context.cookies()).some((c) => c.name === "__Host-yz-refresh"));
    local("POST", "/admin-devices/" + record.deviceId + "/revoke", {});
    await heading(page, "管理员登录");
    assert.deepEqual(errors, []);
    console.log("Shared UI auth, settings, confirmation, revocation and keyboard checks passed");
  } catch (error) {
    await page
      .screenshot({
        path: join(output, "failure.png"),
        mask: [page.locator(".proof"), page.locator("input")],
      })
      .catch(() => {});
    if (app)
      await app.tab
        .screenshot({ path: join(output, "tauri-failure.png"), mask: [app.tab.locator("input")] })
        .catch(() => {});
    throw error;
  } finally {
    await app?.close();
  }
}
