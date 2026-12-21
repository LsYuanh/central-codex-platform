// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// T08. Real authenticated WSS, per-user protocol Workers and real Local Agents.
// The four OS processes share a test host. This checks platform routing and
// binding, not an OS filesystem sandbox or a live model account.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { basicWorker, startV1Tls } from '../support/v1-tls.mjs';
import { checkMultiDeviceMcp } from '../support/v1-multi-device-mcp.mjs';
import { protectSyntheticFixture } from './windows-private-fixture.mjs';

const windows = process.platform === 'win32';
const executable = windows ? 'local-agent.exe' : 'local-agent';
const namespace = 'com.centralcodex.harnessqa.multi-device';
const label = '同名设备';
const relativePath = 'same-folder/proof.txt';

// The Worker knows only a relative filename. It cannot know the random proof
// unless the correct Agent actually handled its dynamic tool request.
const worker = basicWorker
  .replace('let n=0;', "const {randomUUID}=require('node:crypto');const pending=new Map(), barrier=[];")
  .replace("id:'qa-'+(++n)", "id:'qa-'+randomUUID()")
  .replace('if(!q.method)return;', String.raw`
 if(!q.method){
   const call=pending.get(q.id);
   if(!call)return;
   pending.delete(q.id);
   const {threadId,turn}=call;
   const body=q.result?.contentItems?.[0]?.text;
   let text='unexpected tool response';
   if(q.result?.success){
     try{text=JSON.parse(body).result.content;}catch{}
   }else if(q.result?.success===false && q.result.decision==='reject'){
     text=q.result.reason;
   }else if(q.result?.success===false && body==='AGENT_TURN_NOT_ADMITTED'){
     text=body;
   }
   const item={type:'agentMessage',id:randomUUID(),text};
   emit({method:'item/completed',params:{threadId,turnId:turn.id,item}});
   const done={...turn,status:'completed',items:[item]};
   threads.get(threadId).turns.push(done);
   emit({method:'turn/completed',params:{threadId,turn:done}});
   return;
 }`)
  .replace(/ if\(q\.method==='turn\/start'\)[\s\S]*? if\(q\.id!==undefined\)/, String.raw`
 if(q.method==='turn/start'){
   const turn={id:randomUUID(),status:'inProgress',items:[]};
   const threadId=p.threadId,id=randomUUID();
   emit({id:q.id,result:{turn}});
   emit({method:'turn/started',params:{threadId,turn}});
   pending.set(id,{turn,threadId});
   const target=p.input[0]?.text?.match(/^(foreign|paired) (qa-[a-f0-9-]+)$/);
   const request={id,method:'item/tool/call',params:{threadId:target?.[2]??threadId,turnId:turn.id,tool:'device_read_file',arguments:{path:'same-folder/proof.txt'}}};
   if(target?.[1]==='paired'){
     barrier.push(request);
     if(barrier.length===2)barrier.splice(0).forEach(emit);
   }else emit(request);
   return;
 }
 if(q.id!==undefined)`);
assert(worker.includes('const target=') && !worker.includes('++n'), 'Update Worker fixture');

const fixture = await startV1Tls({ worker });
const sockets = new Set(), agents = new Set();
const checks = [];
const pass = check => { checks.push(check); console.log('PASS ' + check); };
const binary = join(fixture.root, executable);
async function until(check, name) {
  for (let i = 0; i < 150; i++) {
    const result = await check();
    if (result) return result;
    await delay(100);
  }
  throw Error('Timeout waiting for ' + name);
}

// Desktop and Agent share the same newly issued identity. Write only credentials
// issued to the test by its loopback gateway. Never read any installed profile.
// Windows uses current-user DPAPI and a protected ACL, Unix uses 0700/0600.
async function storeSyntheticPairing(data, pairing) {
  const origin = 'https://127.0.0.1:' + fixture.port;
  const entropy = namespace + '\n' + origin;
  const folder = join(data, 'device-auth-v1');
  const file = join(folder, createHash('sha256').update(entropy).digest('hex') + '.bin');
  await mkdir(folder, { mode:0o700, recursive:true });
  const {deviceId, deviceKey, deviceToken, user} = pairing;
  const raw = Buffer.from(JSON.stringify({version:1, namespace, origin, deviceId, deviceKey, deviceToken, user}));
  try {
    let bytes = raw;
    if (windows) {
      const ps = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const script = `
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.Security
$inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
$plain = [Convert]::FromBase64String($inputData.payload)
$entropy = [Convert]::FromBase64String($inputData.context)
$protected = [Security.Cryptography.ProtectedData]::Protect($plain,$entropy,[Security.Cryptography.DataProtectionScope]::CurrentUser)
[Console]::Out.Write([Convert]::ToBase64String($protected))`;
      const r = spawnSync(ps, ['-NoProfile','-NonInteractive','-EncodedCommand', Buffer.from(script,'utf16le').toString('base64')], {
        windowsHide:true, timeout:15000, maxBuffer:16384, encoding:'utf8',
        input: JSON.stringify({payload:raw.toString('base64'),context:Buffer.from(entropy).toString('base64')}),
      });
      assert.equal(r.status, 0, 'Test profile DPAPI protection failed');
      bytes = Buffer.from(r.stdout, 'base64');
      assert(bytes.length > 0 && !bytes.includes(deviceToken), 'Unprotected synthetic credential');
    }
    await writeFile(file, bytes, {flag:'wx',mode:0o600});
    protectSyntheticFixture(await realpath(data), [await realpath(folder), await realpath(file)]);
  } finally {
    raw.fill(0);
  }
  return file;
}

async function pair(userIndex, slot, previous) {
  const code = await fixture.issue(userIndex);
  const pairing = await fixture.request('/auth/device/pair', {code, name:label});
  const {deviceId, deviceToken, user, name} = pairing;
  assert.equal(user.id, fixture.users[userIndex].id);
  assert.equal(name, label);
  const status = await fixture.request('/auth/device/status', {}, deviceToken);
  assert(status.deviceId === deviceId && status.user.id === user.id && status.status === 'active');
  const visible = await fixture.request('/auth/devices', {}, deviceToken);
  assert.deepEqual(visible.devices.map(d => d.id ?? d.deviceId), [deviceId], 'Unexpected device visibility');
  const home = join(fixture.root, slot), workspace = join(home, 'workspace'), data = join(home, 'data');
  const proof = randomUUID();
  await mkdir(join(workspace, 'same-folder'), {recursive:true});
  await mkdir(data, {mode:0o700,recursive:true});
  if (previous) {
    // Same simulated installation, same private workbench and workspace. Change
    // only the pairing and the marker after the revoked process has exited.
    assert.equal(previous.home, home);
    assert(!agents.has(previous.agent.child));
    await rename(previous.credential, previous.credential + '.retired');
    await rename(join(workspace, relativePath), join(workspace, relativePath + '.retired'));
  }
  await writeFile(join(workspace, relativePath), proof, {flag:'wx'});
  const credential = await storeSyntheticPairing(data, pairing);
  return {pairing, userIndex, home, workspace, data, proof, credential, slot};
}

function launch(device, deviceId = device.pairing.deviceId) {
  const {home, workspace, data} = device;
  const env = {};
  for (const key of ['PATH','SystemRoot','SystemDrive','WINDIR','ComSpec','PATHEXT','LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, {
    HOME:home, USERPROFILE:home, APPDATA:data, LOCALAPPDATA:data, XDG_DATA_HOME:data, TEMP:data, TMP:data,
    YUAN_PLATFORM_DATA_DIR:data, YUAN_PLATFORM_NAMESPACE:namespace, YUAN_PLATFORM_CA:fixture.caPath,
    YUANZHOU_WORKBENCH_DATA_DIR:join(home, 'workbench'),
  });
  const child = spawn(binary, ['--workspace-root',workspace,'--gateway-url',fixture.gateway + '/agent?deviceId=' + deviceId], {
    env, cwd:home, stdio:['ignore','ignore','pipe'], windowsHide:true,
  });
  agents.add(child);
  let result = '';
  // Keep diagnostics to an allowlist. Paths, proofs and credentials stay local.
  child.stderr.on('data', chunk => {
    const code = String(chunk).match(/paired device identity mismatch|DEVICE_TOKEN_STORAGE_(?:UNSAFE|UNAVAILABLE|CORRUPT)|DEVICE_TOKEN_REQUIRED|DEVICE_REVOKED|AUTH_REQUIRED|AUTH_MODE_UNSUPPORTED/)?.[0];
    if (code) result = code;
  });
  child.on('error', () => { result = 'AGENT_SPAWN_FAILED'; });
  child.on('close', () => agents.delete(child));
  return {child, code:() => result};
}

async function online(devices) {
  await until(async () => {
    for (const device of devices) {
      if (!agents.has(device.agent.child)) throw Error('Early Agent exit ' + device.slot + ' ' + device.agent.code());
    }
    return (await fixture.request('/healthz')).devices === devices.length;
  }, devices.length + ' online Agents');
}

async function connect(device) {
  const socket = new WebSocket(fixture.gateway, {
    ca:fixture.ca, headers:{Authorization:'Bearer ' + device.pairing.deviceToken}, handshakeTimeout:6500,
  });
  sockets.add(socket);
  const waiting = new Map(), events = [];
  socket.on('message', raw => {
    const message = JSON.parse(String(raw));
    if (message.type === 'response') waiting.get(message.requestId)?.(message);
    else events.push(message);
  });
  socket.on('close', () => {
    for (const finish of waiting.values()) finish({error:'SOCKET_CLOSED'});
    sockets.delete(socket);
  });
  socket.on('error', () => {});
  await once(socket, 'open');
  const request = (operation, payload={}) => new Promise((resolve, reject) => {
    if (socket.readyState !== WebSocket.OPEN) return reject(Error('SOCKET_CLOSED'));
    const requestId = randomUUID();
    const timer = setTimeout(() => { waiting.delete(requestId); reject(Error('Timeout ' + operation)); }, 9000);
    waiting.set(requestId, message => {
      clearTimeout(timer);
      waiting.delete(requestId);
      if (message.ok) resolve(message.data);
      else reject(Error(message.error));
    });
    socket.send(JSON.stringify({type:'request',operation,payload,requestId}));
  });
  device.ui = {socket, request, events};
  await request('session.initialize', {clientInfo:{name:'multi-device-fixture',version:'1'},capabilities:{}});
  device.threadId = (await request('conversation.create', {permissionMode:'auto'})).thread.id;
  const info = await until(async () => {
    const c = await request('capability.list');
    return c.capabilities.some(e => e.id === 'files' && e.state === 'ready' && e.operations.includes('read')) && c;
  }, 'files capability');
  device.revision = info.revision;
}

function workbench(device, family, action, params, overrides = {}) {
  return device.ui.request('workbench.action', {
    threadId:device.threadId, revision:device.revision, operationId:randomUUID(),
    family, action, params, ...overrides,
  });
}
const read = (device, overrides) => workbench(device, 'files', 'read', {path:relativePath}, overrides);
async function readOwn(device) {
  const response = await read(device);
  assert.equal(response.content, device.proof, 'Workbench read reached the wrong device');
}

const artifact = (device, action, params, operationId=randomUUID()) =>
  workbench(device, 'artifacts', action, params, {operationId});
const receipt = (device, operationId) =>
  workbench(device, 'receipt', 'status', {operationId});
async function localDraft(device) {
  const operation = randomUUID();
  const {artifactId, revision} = await artifact(device, 'create', {name:'same.md', content:device.proof, confirmed:true}, operation);
  assert.equal((await receipt(device, operation)).status, 'succeeded');
  const pin = {artifactId, revision};
  assert.equal((await artifact(device, 'read', pin)).content, device.proof);
  device.draft = {operation, pin};
}
async function denyDraft(device, other) {
  await assert.rejects(artifact(device, 'read', other.draft.pin), /ARTIFACT_NOT_FOUND/);
  assert.equal((await receipt(device, other.draft.operation)).status, 'notFound');
}

const send = (device, threadId, text) => device.ui.request('conversation.turn.create', {
  threadId, input:[{type:'text',text}], clientMessageId:randomUUID(),
});
async function turn(device, foreign, paired=false) {
  const target = foreign ? (paired ? 'paired ' : 'foreign ') + foreign.threadId : 'read the local proof';
  const turnId = (await send(device, device.threadId, target)).turn.id;
  const thread = await until(async () => {
    const r = await device.ui.request('conversation.read', {threadId:device.threadId,includeTurns:true});
    return r.thread?.turns?.find(t => t.id === turnId && t.status === 'completed');
  }, 'Worker read');
  const reply = thread.items.find(item => item.type === 'agentMessage')?.text;
  const started = event => event.eventType === 'device.tool.started' && event.data?.turnId === turnId;
  if (foreign) {
    const expected = device.userIndex === foreign.userIndex ? 'AGENT_TURN_NOT_ADMITTED' : 'worker_thread_owner_mismatch';
    assert(reply !== foreign.proof, 'Wrong device proof returned for an unbound turn');
    assert.equal(reply, expected, 'Unexpected Worker rejection');
    await foreign.ui.request('capability.list'); // Drain preceding event frames on this socket.
    assert(!foreign.ui.events.some(started), 'Foreign device received a spurious tool start');
  } else {
    assert.equal(reply, device.proof, 'Unexpected Worker device tool result');
    const calls = device.ui.events.filter(started);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].data.threadId, device.threadId);
    assert.equal(calls[0].data.deviceId, device.pairing.deviceId);
  }
}

async function deny(device, other) {
  const reason = device.userIndex === other.userIndex ? /REMOTE_WORKSPACE_CHANGED/ : /thread does not belong/;
  await assert.rejects(read(device, {threadId:other.threadId}), reason);
  await assert.rejects(read(device, {revision:other.revision}), /CAPABILITIES_CHANGED/);
  await assert.rejects(read(device, {params:{path:relativePath,deviceId:other.pairing.deviceId}}), /RESERVED_WORKBENCH_FIELD/);
  await assert.rejects(send(device, other.threadId, 'wrong binding'), reason);
}

try {
  await copyFile(resolve(process.env.AGENT_SMOKE_BINARY ?? join('target','debug',executable)), binary);
  // Pair sequentially because an issuer has one outstanding code per target user.
  const devices = [];
  for (let u = 0; u < 2; u++) for (let d = 0; d < 2; d++) devices.push(await pair(u, 'user-' + u + '-device-' + d));
  const [a,b,c,d] = devices;
  for (const key of ['deviceId','deviceKey','deviceToken']) assert.equal(new Set(devices.map(e => e.pairing[key])).size, 4);
  assert.equal(new Set(devices.map(e => e.credential)).size, 4);
  const mismatch = launch(a, b.pairing.deviceId);
  await until(() => !agents.has(mismatch.child), 'identity mismatch rejection');
  assert.equal(mismatch.code(), 'paired device identity mismatch');
  assert.equal((await fixture.request('/healthz')).devices, 0);
  pass('four distinct credentials, mismatched local identity rejected before registration');
  for (const device of devices) device.agent = launch(device);
  await online(devices);
  await Promise.all(devices.map(connect));
  assert.equal(new Set(devices.map(e => e.threadId)).size, 4);
  await Promise.all(devices.map(readOwn));
  pass('2 users × 2 real Agents, identical display name and relative path, independent workbench proofs');
  await Promise.all(devices.map(device => turn(device)));
  pass('both protocol Workers dispatch the same dynamic device_read_file concurrently');
  await Promise.all(devices.map(localDraft));
  for (const device of devices) {
    const list = (await device.ui.request('conversation.list', {limit:50})).data;
    for (const other of devices) {
      assert.equal(list.some(t => t.id === other.threadId), device.userIndex === other.userIndex, 'Conversation list owner mismatch');
      if (device === other) continue;
      await deny(device, other);
      await denyDraft(device, other);
      if (device.userIndex !== other.userIndex) {
        await assert.rejects(device.ui.request('conversation.read', {threadId:other.threadId,includeTurns:true}), /thread does not belong/);
        assert(!JSON.stringify(device.ui.events).includes(other.proof), 'Foreign proof leaked in an event');
      }
    }
  }
  await Promise.all([turn(a,c), turn(c,a)]);
  pass('all 12 wrong bindings blocked, private artifacts, receipts and catalog revisions scoped, foreign Worker calls rejected');
  // A single user shares a Worker across two installations. A tool carrying
  // the active Turn ID of A and the unrelated Thread ID of B must not run on B.
  await Promise.all([turn(a,b), turn(c,d)]);
  // The barrier in each Worker guarantees both sibling Turns have started.
  await Promise.all([turn(a,b,true),turn(b,a,true),turn(c,d,true),turn(d,c,true)]);
  pass('same-user Worker cannot mix a running turn with an idle or active sibling device thread');
  const checkReplacementMcp = await checkMultiDeviceMcp({a,b,c,d,workbench,until,pass});
  const revoked = await fixture.request('/auth/device/disconnect', {}, a.pairing.deviceToken);
  assert(revoked.disconnected);
  await until(() => !sockets.has(a.ui.socket) && !agents.has(a.agent.child), 'revoked session shutdown');
  await assert.rejects(fixture.request('/auth/device/status', {}, a.pairing.deviceToken), /DEVICE_REVOKED/);
  await online([b,c,d]);
  await Promise.all([b,c,d].map(readOwn));
  pass('revocation closes the original desktop and Agent without disrupting other devices');
  const fresh = await pair(a.userIndex, a.slot, a);
  for (const key of ['deviceId','deviceKey','deviceToken']) assert(fresh.pairing[key] !== a.pairing[key]);
  fresh.agent = launch(fresh);
  await online([fresh,b,c,d]);
  await connect(fresh);
  await deny(fresh, a);
  await denyDraft(fresh, a);
  assert.equal((await artifact(fresh, 'list', {})).total, 0);
  await localDraft(fresh);
  await readOwn(fresh);
  await turn(fresh);
  await checkReplacementMcp(fresh);
  await Promise.all([b,c,d].map(readOwn));
  pass('same-name re-pair on the same storage cannot inherit the previous binding, drafts or receipts');
  const disk = await readFile(join(fixture.root,'auth.json'), 'utf8');
  for (const entry of [...devices, fresh]) assert(!disk.includes(entry.pairing.deviceToken), 'Plaintext token in platform store');
  console.log(JSON.stringify({ok:true, users:2, concurrentDevices:4, replacementDevices:1, checks}));
} finally {
  for (const socket of sockets) socket.terminate();
  await Promise.all([...agents].map(async child => {
    const closed = once(child, 'close');
    child.kill();
    await closed;
  }));
  await fixture.close();
}
