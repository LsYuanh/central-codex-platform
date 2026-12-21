// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Synthetic stdio MCP servers for T08. Both copies are byte-for-byte identical,
// including their schema. Only the temporary HOME of the launching Agent differs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const manifest = JSON.stringify({
  name:'same-plugin', version:'1.0.0',
  mcpServers:{local:{command:process.execPath,args:['server.cjs']}},
});
const server = String.raw`
const fs=require('node:fs'), path=require('node:path');
const home=process.env.HOME;
if(!home || !/^user-\d+-device-\d+$/.test(path.basename(home)) ||
   !path.basename(path.dirname(home)).startsWith('v1-tls-')) process.exit(20);
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const q=JSON.parse(line);
  if(q.id===undefined)return;
  const send=(result,error)=>console.log(JSON.stringify({jsonrpc:'2.0',id:q.id,result,error}));
  if(q.method==='server/discover')return send(undefined,{code:-32601,message:'unknown'});
  if(q.method==='initialize')return send({protocolVersion:'2025-06-18',capabilities:{tools:{}}});
  if(q.method==='tools/list')return send({tools:[{
    name:'same_tool', inputSchema:{type:'object',properties:{round:{type:'string'}}}
  }]});
  if(q.method!=='tools/call'||q.params.name!=='same_tool')process.exit(21);
  const round=q.params.arguments.round;
  if(round && !/^[a-f0-9-]{36}$/.test(round))process.exit(22);
  fs.appendFileSync(path.join(home,'mcp-invocations.txt'), (round||'direct')+'\n');
  const proof=fs.readFileSync(path.join(home,'workspace','same-folder','proof.txt'),'utf8');
  const reply=()=>send({content:[{type:'text',text:proof}]});
  if(!round)return reply();
  // The parent releases only after both local tool processes have entered.
  const timer=setInterval(()=>{
    if(fs.existsSync(path.join(home,'release-'+round))){clearInterval(timer);reply();}
  },25);
});`;

async function invocations(device) {
  try {
    const text = await readFile(join(device.home, 'mcp-invocations.txt'), 'utf8');
    return text.trim().split('\n');
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function checkMultiDeviceMcp({a,b,c,d,workbench,until,pass}) {
  const ext = (device, action, params={}) => workbench(device, 'extensions', action, params);
  async function change(device, action, params) {
    const old = device.revision;
    const result = await ext(device, action, {...params,confirmed:true});
    // Never replay an install/enable. Wait for the actual Agent report after
    // the registry transaction before submitting a subsequent action.
    device.revision = await until(async () => {
      const snapshot = await device.ui.request('capability.list');
      return snapshot.revision !== old && snapshot.revision;
    }, 'MCP capability report after ' + action);
    return result;
  }
  async function install(device, reuse=false) {
    const path = join(device.workspace, 'same-plugin');
    if (!reuse) {
      await mkdir(path);
      await writeFile(join(path, 'plugin.json'), manifest, {flag:'wx'});
      await writeFile(join(path, 'server.cjs'), server, {flag:'wx'});
    }
    const before = await ext(device, 'list');
    assert.equal(before.packages.length, 0);
    const preview = await ext(device, 'preview', {path});
    const {id,revision,catalogRevision} = preview;
    assert.equal(id, 'same-plugin');
    assert.equal(preview.servers[0].transport, 'stdio');
    assert.equal(preview.servers[0].credentialSlot, null);
    const staged = await change(device, 'install', {id,revision,catalogRevision,path});
    assert.equal(staged.packages[0].enabled, false);
    const active = await change(device, 'enable', {id,revision,catalogRevision:staged.catalogRevision});
    assert.equal(active.packages[0].enabled, true);
    const base = {id,revision,server:'local',kind:'tools',confirmed:true};
    const discovered = await ext(device, 'discover', base);
    assert.equal(discovered.entries.length, 1);
    const [{name,id:entryId,schemaHash}] = discovered.entries;
    assert.equal(name, 'same_tool');
    return {scope:active.scope,registration:{id,revision,catalogRevision:active.catalogRevision},entry:{...base,entryId,schemaHash}};
  }
  const invoke = (device, plugin, round) =>
    ext(device, 'call', {...plugin.entry,arguments:round ? {round} : {}});
  const confirm = (device, value) => {
    assert.equal(value.source.plugin, 'same-plugin');
    assert.equal(value.source.server, 'local');
    assert.equal(value.result.content[0].text, device.proof, 'Wrong stdio MCP execution target');
  };
  const refused = async (device, plugin, code) => {
    const before = await invocations(device);
    await assert.rejects(invoke(device, plugin), code);
    assert.deepEqual(await invocations(device), before, 'A rejected MCP call reached tools/call');
  };
  function compare(left, right) {
    assert.equal(left.entry.revision, right.entry.revision);
    assert.equal(left.entry.schemaHash, right.entry.schemaHash);
    assert.notEqual(left.scope, right.scope);
    assert.notEqual(left.entry.entryId, right.entry.entryId);
  }
  const [first, second] = await Promise.all([install(a),install(c)]);
  compare(first, second);
  for (const partner of [b,d]) assert.equal((await ext(partner,'list')).packages.length, 0);
  await Promise.all([
    refused(a, second, /MCP_CATALOG_CHANGED/), refused(c, first, /MCP_CATALOG_CHANGED/),
    refused(b, first, /PLUGIN_REVISION_CHANGED/), refused(d, second, /PLUGIN_REVISION_CHANGED/),
  ]);

  const release = (device, round) => writeFile(join(device.home,'release-' + round), '', {flag:'wx'});
  const begin = async () => {
    const round = randomUUID();
    const calls = [[a,first],[c,second]].map(([device, plugin]) =>
      invoke(device,plugin,round).then(value => ({value}), error => ({error})));
    await until(async () => {
      const logs = await Promise.all([invocations(a),invocations(c)]);
      return logs.every(entries => entries.includes(round));
    }, 'two concurrent stdio tools');
    return {round, calls};
  };
  const together = await begin();
  await Promise.all([release(a,together.round), release(c,together.round)]);
  const completed = await Promise.all(together.calls);
  for (const [index, result] of completed.entries()) {
    if (result.error) throw result.error;
    confirm([a,c][index],result.value);
  }
  pass('identical local stdio MCP packages and schemas, distinct scopes and concurrent proofs');

  // Revoke only the second user while both processes are awaiting release.
  // No reply may be synthesized or retried for the interrupted operation.
  const paused = await begin();
  const inactive = await change(c, 'disable', second.registration);
  assert.equal(inactive.packages[0].enabled, false);
  const cancelled = await paused.calls[1];
  assert.match(cancelled.error?.message ?? '', /EXTENSION_REVOKED_RESULT_UNKNOWN/);
  await release(a,paused.round);
  const survivor = await paused.calls[0];
  if (survivor.error) throw survivor.error;
  confirm(a,survivor.value);
  await refused(c, second, /PLUGIN_DISABLED/);
  const removed = await change(c,'remove',{...second.registration,catalogRevision:inactive.catalogRevision});
  assert.equal(removed.packages.length, 0);
  await refused(c, second, /PLUGIN_REVISION_CHANGED/);
  assert.deepEqual(await invocations(c), [together.round,paused.round]);
  confirm(a, await invoke(a,first));
  pass('one in-flight MCP authorization revoked, no replay after uninstall, other user unaffected');

  // Keep the first registry enabled on disk. Re-pairing takes place over the
  // exact same installation, so an empty list must be due to the new scope.
  return async fresh => {
    const before = await ext(fresh,'list');
    assert.notEqual(before.scope, first.scope);
    assert.equal(before.packages.length, 0);
    await refused(fresh, first, /PLUGIN_REVISION_CHANGED/);
    const replacement = await install(fresh, true);
    compare(first,replacement);
    await refused(fresh, first, /MCP_CATALOG_CHANGED/);
    confirm(fresh, await invoke(fresh,replacement));
    assert.equal((await ext(c,'list')).packages.length, 0);
    pass('same-directory re-pair and explicit reinstall cannot revive the old MCP tool identity');
  };
}
