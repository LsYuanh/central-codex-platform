// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { parseSession, readPage, TerminalInput } from '../../apps/desktop/src/terminal-client.ts';

const base = {sessionId:'one',kind:'shell',shell:'sh',cwd:'.',running:true,status:'running',cols:120,rows:30,totalBytes:0,
  lastAcceptedSequence:0,lastWrittenSequence:0};
assert.throws(()=>parseSession(base, 'another'),/INVALID_RESULT/);
assert.throws(()=>readPage({...base,offset:4,nextOffset:8,dataBase64:'AA=='}, 'one', 4),/INVALID_OFFSET/);
const source = Buffer.from('开头🙂甲乙丙'.repeat(18000));
const blocks=[];
for (let offset=0;offset<source.length;) {
  const data = source.subarray(offset,offset+1021);
  const page = readPage({...base,offset,nextOffset:offset+data.length,totalBytes:source.length,dataBase64:data.toString('base64')}, 'one',offset);
  blocks.push(page.bytes);
  offset = page.next;
}
assert.deepEqual(Buffer.concat(blocks),source);
const sent = [];
const queue = new TerminalInput(base, async (action,{sequence,dataBase64})=>{
  await setImmediate();
  assert.equal(sequence,sent.length+1);
  sent.push(action==='interrupt' ? Buffer.from([3]) : Buffer.from(dataBase64,'base64'));
  return {...base,lastAcceptedSequence:sequence,lastWrittenSequence:sequence};
},()=>assert.fail('unexpected failure'));
queue.send(source);
queue.send('interrupt');
for (let i=0;i<20;i++) await setImmediate();
assert.deepEqual(Buffer.concat(sent),Buffer.concat([source,Buffer.from([3])]));
assert(sent.slice(0,-1).every(b=>!b.toString().includes('\uFFFD')));
let issued=0,uncertain=0;
const lost = new TerminalInput(base, async ()=>{ issued++; throw Error('disconnected'); },()=>uncertain++);
lost.send(source);
lost.send(source);
await setImmediate();
lost.send(source);
assert.deepEqual([issued,uncertain],[1,1]);
const blocked = new TerminalInput({...base,lastAcceptedSequence:1},async ()=>{throw Error('must not replay');},()=>uncertain++);
blocked.send(source);
await setImmediate();
assert.equal(uncertain,1);
console.log('PASS terminal client byte offsets, split UTF-8, Ctrl+C, ambiguous input and no replay');
