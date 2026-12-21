// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Isolated UI harness only. Fixtures supply their own loopback WebSocket server.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { createServer as createProbe } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'vite';
import react from '@vitejs/plugin-react';
import { loadPlaywright } from './playwright.mjs';

const identifier = 'com.centralcodex.harnessqa.v1';
const host = '127.0.0.1';

export function respondToAgent(socket, message) {
  if (message.protocol !== 'agentrpc') return false;
  if (message.type === 'agent.hello') {
    socket.send(JSON.stringify({
      protocol: 'agentrpc', version: 1, type: 'agent.hello_ack', nonce: randomUUID(), timestamp: new Date().toISOString(),
      payload: { accepted: true, server: 'v1-ui-fixture', capabilities: ['agent.event', 'job.cancel'], heartbeatIntervalMs: 10000 },
    }));
  }
  return true;
}

async function ensureUnused(port) {
  const probe = createProbe();
  await new Promise((done, fail) => probe.once('error', fail).listen(port, host, done));
  await new Promise(done => probe.close(done));
}

export async function startV1Desktop({
  port, userId = 'v1-qa', deviceId = 'v1-qa', workspaceRoot, output, env = {}, pairing,
  native = process.argv.includes('--native'), viewport = { width: 1240, height: 820 }, language = 'zh-CN',
} = {}) {
  assert(Number.isInteger(port) && port > 0 && port < 65536, 'A loopback fixture port is required');
  await mkdir('target', { recursive: true });
  output = output ? resolve(output) : await mkdtemp(resolve('target/v1-ui-'));
  workspaceRoot = resolve(workspaceRoot ?? join(output, 'workspace'));
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(output, { recursive: true });
  if(pairing)assert(native && pairing.startsWith('yzpair1.'),'WSS QA requires the native pairing flow');
  const gatewayUrl = (pairing?'wss://':'ws://')+host+':'+port+'/ws';
  const appUrl = gatewayUrl + '?' + new URLSearchParams({ userId, deviceId });
  const { chromium } = await loadPlaywright();
  let browser, child, page, server, launchCheck, boot = native, closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    if (child?.pid && child.exitCode === null && !child.signalCode) {
      // Terminate only this disposable test process and its WebView/Agent children.
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    }
    await browser?.close().catch(() => {});
    await server?.close();
  }
  try {
    // Hold the isolated WebView at a blank document until the real config IPC
    // has selected the fixture. Windows Known Folders ignore APPDATA overrides.
    const bootstrap = { name: 'v1-native-bootstrap', configureServer(vite) {
      vite.middlewares.use((req, res, next) => {
        if (!boot || req.url !== '/') return next();
        res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
        res.end('<!doctype html><title>V1 native QA</title>');
      });
    } };
    server = await createServer({
      root: resolve('apps/desktop'), configFile: false, plugins: [bootstrap, react()], cacheDir: join(output, '.vite'),
      server: { host, port: native ? 1423 : 0, strictPort: native, hmr: false, watch: null, fs: { allow: [resolve('.')] } },
    });
    await server.listen();
    if (native) {
      const exe = process.env.V1_NATIVE_EXE;
      assert(process.platform === 'win32' && exe && isAbsolute(exe), 'Set V1_NATIVE_EXE to the absolute isolated V1 QA executable path');
      assert((await readFile(exe)).includes(Buffer.from(identifier)), 'Refusing to launch a non-QA application');
      const agent = resolve(process.env.AGENT_SMOKE_BINARY ?? process.env.LOCAL_AGENT_BIN ?? 'target/debug/local-agent.exe');
      await access(agent);
      await ensureUnused(9233);
      // WebView2 and Known Folder APIs require the real profile on Windows.
      // Git is isolated through GIT_CONFIG_GLOBAL, HOME and its disposable working tree.
      const childEnv={...env};
      if(process.platform==='win32') delete childEnv.USERPROFILE;
      const qaEnv = {
        ...process.env, ...childEnv, APPDATA: output, LOCALAPPDATA: output, WEBVIEW2_USER_DATA_FOLDER: join(output, 'webview'),
        YUANZHOU_WORKBENCH_DATA_DIR:env.YUANZHOU_WORKBENCH_DATA_DIR ?? join(output, 'workbench-state'),
        CODEXIA_WORKSPACE_ROOT: workspaceRoot, CODEXIA_LOCAL_AGENT_PATH: agent,
        ...(!pairing?{CODEXIA_GATEWAY_AGENT_URL:gatewayUrl+'/agent?'+new URLSearchParams({deviceId})}:{}),
        WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9233',
      };
      child = spawn(exe, [], { windowsHide: true, stdio: ['ignore','ignore','pipe'], env: qaEnv });
      launchCheck = () => {
        // Reuse the same isolated app identity and configuration as the first launch.
        const second=spawnSync(exe,[],{windowsHide:true,env:qaEnv,stdio:'ignore',timeout:15000});
        assert.equal(second.status,0,second.error?.message ?? 'A second QA instance did not exit');
      };
      let diagnostics='';
      child.stderr.on('data',chunk=>{diagnostics=(diagnostics+chunk).slice(-700);});
      await new Promise((ok, fail) => child.once('spawn', ok).once('error', fail));
      for (let i = 0; i < 50 && child.exitCode === null; i++) {
        try { browser = await chromium.connectOverCDP('http://127.0.0.1:9233', { timeout: 1000 }); break; }
        catch { await delay(400); }
      }
      assert(browser, 'Isolated Tauri WebView did not start, exit '+child.exitCode+' '+diagnostics);
      const context = browser.contexts()[0];
      page = context.pages()[0] ?? await context.waitForEvent('page', { timeout: 15000 });
      page.setDefaultTimeout(15000);
      await page.waitForFunction(() => !!window.__TAURI_INTERNALS__ && document.title === 'V1 native QA');
      assert.equal(await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('plugin:app|identifier')), identifier);
      if(pairing) {
        const identity=await page.evaluate(async ({pairing,gateway})=>{
          const info=await window.__TAURI_INTERNALS__.invoke('platform_account',{gateway,action:'pair-bundle',input:{code:pairing}});
          if(info.gatewayUrl!==gateway||!info.paired)throw Error('QA pairing failed');
          return {deviceId:info.deviceId,userId:info.user.id};
        },{pairing,gateway:gatewayUrl});
        ({deviceId,userId}=identity);
      }
      const status = await page.evaluate(async ({ config, language }) => {
        const invoke = window.__TAURI_INTERNALS__.invoke;
        await invoke('set_desktop_language', { language });
        return invoke('apply_desktop_config', { config });
      }, { config: { gatewayUrl, userId, deviceId, workspaceRoot }, language });
      assert(status.running && !status.error, status.error ?? 'Local Agent unavailable');
      assert.equal(status.uiGatewayUrl, pairing?gatewayUrl+"?deviceId="+encodeURIComponent(deviceId):appUrl);
      boot = false;
      await page.reload();
    } else {
      browser = await chromium.launch({ headless: true, channel: process.env.V1_BROWSER_CHANNEL || 'msedge' });
      page = await browser.newPage({ viewport });
      page.setDefaultTimeout(15000);
      await page.addInitScript(({ appUrl, language }) => {
        localStorage.setItem('codexia.desktop.settings.v1', JSON.stringify({ mode: 'central-gateway', appUrl, theme: 'light' }));
        localStorage.setItem('yuanzhou.desktop.language.v1', language);
      }, { appUrl, language });
      await page.goto(server.resolvedUrls.local[0]);
    }
    await page.locator('.desktop-shell').waitFor();
    return { page, output, close, native, deviceId, userId, gatewayUrl, qaProcess:child, launchCheck };
  } catch (error) {
    await page?.screenshot({ path: join(output, 'startup-failure.png'), timeout: 3000 }).catch(() => {});
    await close();
    throw error;
  }
}
