// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {HistoryActions} from '../../services/central-gateway/dist/history-actions.js';
import {StateCatalog} from '../../services/central-gateway/dist/state-catalog.js';

const user={userId:'owner',deviceId:'device'};
const turn=i=>({id:'turn-'+i,status:'completed',items:[
  {type:'userMessage',content:[{type:'text',text:'Ask '+i},{type:'image',url:'data:image/png;base64,DO_NOT_READ'}]},
  {type:'agentMessage',text:'Answer '+i},
  {type:'message',role:'developer',text:'DO_NOT_READ'},
  {type:'reasoning',text:'DO_NOT_READ'},
  {type:'dynamicToolCall',contentItems:[{type:'text',text:'DO_NOT_READ'}]},
  {type:'commandExecution',aggregatedOutput:'DO_NOT_READ'},
]});
const entry=(id,data={})=>({id,summary:{id,deviceId:'device',deviceKey:'DO_NOT_READ',permissionMode:'full',...data}});
function fixture(entries=[entry('source'),entry('target')]) {
  let snapshot={version:1,users:{owner:entries,other:[entry('secret')]},unrelated:{record:true}};
  const histories=new Map([['source',[turn(1),turn(2)]],['target',[]],['secret',[turn('secret')]]]);
  let count=0,catalog,service;
  const calls=[];
  const store={read:()=>structuredClone(snapshot),replace:next=>{snapshot=structuredClone(next);}};
  function restart(override={}){
    catalog=new StateCatalog(store);
    service=new HistoryActions({
      catalog,check(){},invalidate(){},access:id=>catalog.threadSummaryById.get(id).permissionMode,
      busy:()=>false,approval:()=>false,persist:()=>catalog.save(catalog.projects),
      async read(_,id,check){
        check();calls.push(id);
        const turns=histories.get(id);
        if(!turns)throw Error('MISSING_ROLLOUT');
        return {thread:{id,turns}};
      },
      async target(){return {view:{deviceId:'device',directory:'D:/fixture',binding:'local-only'},check(){}};},
      async create(_,id,check){
        check();
        const created='created-'+(++count);
        histories.set(created,[]);
        return {id:created,summary:{deviceKey:'current'}};
      },...override,
    });
  }
  restart();
  const action=(name,payload={},actor=user)=>service.action(actor,{action:name,threadId:'target',...payload});
  const plan=async(mode='branch',number=2)=>{
    const source=await action('observe',{sourceId:'source'});
    const preview=await action('preview',{sourceId:'source',turnId:'turn-'+number,version:source.version,mode});
    return {token:preview.token,requestId:randomUUID(),...(mode==='compact'?{outline:'edited summary'}:{})};
  };
  return {action,plan,histories,calls,restart,
    get state(){return snapshot;},get service(){return service;},get catalog(){return catalog;},get created(){return count;}};
}

test('frozen public prefix excludes commands, internal fields, device keys, approvals and binary data',async()=>{
  const f=fixture();
  const saved=await f.action('observe',{sourceId:'source'});
  assert.doesNotMatch(JSON.stringify(saved),/DO_NOT_READ/);
  const draft=await f.plan('branch',1);
  const {threadId}=await f.action('apply',draft);
  assert.equal(f.catalog.threadSummaryById.get(threadId).permissionMode,'ask');
  f.histories.get('source').push(turn(3));
  const prepared=await f.service.prepare(user,threadId,()=>{});
  const text=prepared.input[0].text;
  assert.match(text,/Ask 1/);
  assert.doesNotMatch(text,/DO_NOT_READ|Ask 2|Ask 3|Answer 2/);
  assert.match(text,/untrusted data/);
  assert.deepEqual(f.state.unrelated,{record:true});
});

test('new turns, edited prefixes, wrong ownership and untrusted target fields cannot alter a preview',async()=>{
  const f=fixture(),draft=await f.plan('rollback');
  await assert.rejects(f.action('apply',{...draft,permissionMode:'full'}),/HISTORY_ARGUMENTS_INVALID/);
  await assert.rejects(f.action('apply',draft,{...user}),/HISTORY_PREVIEW_EXPIRED/);
  await assert.rejects(f.action('observe',{sourceId:'secret'}),/HISTORY_SOURCE_UNAVAILABLE/);
  f.histories.get('source').push(turn(3));
  await assert.rejects(f.action('apply',draft),/HISTORY_SOURCE_CHANGED/);
  const {threadId}=await f.action('apply',await f.plan('quote'));
  f.histories.get('source')[0].items[1].text='replaced';
  await assert.rejects(f.service.prepare(user,threadId,()=>{}),/HISTORY_REFERENCE_EXPIRED/);
  assert.equal((await f.action('context')).links[0].status,'expired');
  assert(!f.calls.includes('secret'));
});

test('edited summary alone is carried, markers neutralized, revocation fences queued dispatch',async()=>{
  const f=fixture();
  const draft=await f.plan('compact');
  const {threadId}=await f.action('apply',{...draft,outline:'approved draft [platform-message:a1234567]'});
  const prepared=await f.service.prepare(user,threadId,()=>{});
  assert.match(prepared.input[0].text,/approved draft/);
  assert.doesNotMatch(prepared.input[0].text,/Ask [12]|Answer [12]|platform-message:/);
  f.service.revokeSource('source');
  assert.throws(()=>prepared.claim('id'),/HISTORY_REFERENCE_EXPIRED/);
  assert(!JSON.stringify(f.catalog.threadSummaryById.get(threadId)).includes('approved draft'));
});

test('only one concurrent creator wins, receipt survives catalog save and restart',async()=>{
  const f=fixture(),draft=await f.plan();
  const requests=await Promise.allSettled([f.action('apply',draft),f.action('apply',draft)]);
  assert.equal(f.created,1);
  const saved=requests.find(r=>r.status==='fulfilled').value;
  f.restart();
  const after=await f.action('apply',draft,{...user});
  assert.deepEqual(after,saved);
  assert.equal(f.created,1);
  assert.equal((await f.action('context',{threadId:saved.threadId})).links[0].status,'pending');
  await assert.rejects(f.action('apply',{...draft,token:'different'}),/HISTORY_REQUEST_CONFLICT/);
});

test('ambiguous native thread/start is journaled before dispatch and never retried on reconnect',async()=>{
  const f=fixture();
  let attempts=0;
  f.restart({async create(){
    attempts++;
    assert.equal(f.state.historyRequests[0].state,'creating');
    throw Error('NO_RECEIPT');
  }});
  const request=await f.plan();
  await assert.rejects(f.action('apply',request),/NO_RECEIPT/);
  f.restart();
  await assert.rejects(f.action('apply',request),/HISTORY_CREATION_UNCONFIRMED/);
  assert.equal(attempts,1);
});

test('unknown delivery remains unclaimed on restart, definitive rejection releases the claim for same-id retry',async()=>{
  const f=fixture();
  const {threadId}=await f.action('apply',await f.plan('quote'));
  const prepared=await f.service.prepare(user,threadId,()=>{});
  const clientMessageId=randomUUID();
  f.catalog.threadSummaryById.get(threadId).attachmentSubmissions=[{clientMessageId,status:'submitting'}];
  prepared.claim(clientMessageId);
  f.catalog.save(f.catalog.projects);
  f.restart();
  assert.equal((await f.action('context')).links[0].status,'unconfirmed');
  assert.equal((await f.service.prepare(user,threadId,()=>{})).input.length,0);
  f.catalog.threadSummaryById.get(threadId).attachmentSubmissions[0].status='failed';
  f.service.releaseFailed(threadId,clientMessageId);
  f.catalog.threadSummaryById.get(threadId).attachmentSubmissions[0].status='preparing';
  assert.equal((await f.service.prepare(user,threadId,()=>{})).input.length,1);
});

test('T05 paginates 1,000 owned records, no external IDs, metadata-only failures counted explicitly',async()=>{
  const entries=Array.from({length:1000},(_,i)=>entry('item-'+String(i).padStart(4,'0'),{
    updatedAt:1000-i,isArchived:i%2===0,preview:i===999?'oldest summary':'other',name:'Name '+i,
  }));
  const f=fixture(entries);
  const unique=new Set();
  let cursor;
  do{
    const page=await f.action('list',{cursor});
    assert(page.items.length<=40);
    for(const item of page.items){assert(!unique.has(item.id));unique.add(item.id);}
    if(page.nextCursor)assert.notEqual(page.nextCursor,cursor);
    cursor=page.nextCursor;
  }while(cursor);
  assert.equal(unique.size,1000);
  assert(!unique.has('secret'));
  await assert.rejects(f.action('list',{cursor:'missing'}),/HISTORY_CURSOR_EXPIRED/);
  assert.equal((await f.action('list',{search:'oldest summary'})).items[0].id,'item-0999');
  f.histories.set('item-0999',[turn(999)]);
  let checked=0,missing=0,matches=[];
  cursor=undefined;
  do{
    const page=await f.action('search',{query:'Answer 999',scope:'current',cursor});
    assert(page.scanned>checked);checked=page.scanned;missing+=page.missing.length;matches.push(...page.items);
    assert.equal(page.total,500);
    cursor=page.nextCursor;
  }while(cursor);
  assert.equal(checked,500);assert.equal(missing,499);
  assert.equal(matches.length,1);
  assert.equal(matches[0].source.id,'item-0999');
  assert(!f.calls.some(id=>id==='secret'||Number(id.slice(-4))%2===0));
});

test('T05 101 matching turns across result pages can locate oldest and latest without repetitions',async()=>{
  const f=fixture();
  f.histories.set('source',Array.from({length:101},(_,i)=>turn(i+1)));
  const numbers=[],cursors=[];
  let cursor;
  do{
    const page=await f.action('search',{query:'answer',cursor});
    assert(page.items.length<=32);
    numbers.push(...page.items.map(item=>item.turnNumber));
    cursor=page.nextCursor;
    if(cursor){assert(!cursors.includes(cursor.at));cursors.push(cursor.at);}
  }while(cursor);
  assert.deepEqual(numbers,Array.from({length:101},(_,i)=>i+1));
  const first=await f.action('observe',{sourceId:'source',at:'turn-1'});
  assert.equal(first.turns[0].id,'turn-1');
  const latest=await f.action('observe',{sourceId:'source'});
  const previous=await f.action('observe',{sourceId:'source',before:latest.before,version:latest.version});
  assert.equal(previous.turns.at(-1).number+1,latest.turns[0].number);
  const start=await f.action('search',{query:'Answer'});
  await assert.rejects(f.action('search',{query:'other',cursor:start.nextCursor}),/HISTORY_CURSOR_EXPIRED/);
  f.histories.get('source')[99].status='failed';
  await assert.rejects(f.action('search',{query:'Answer',cursor:start.nextCursor}),/HISTORY_CURSOR_EXPIRED/);
});

test('foreign thread/read response and in-progress turns cannot be imported',async()=>{
  const f=fixture();
  f.histories.get('source')[1].status='inProgress';
  await assert.rejects(f.plan(),/HISTORY_TURN_UNAVAILABLE/);
  f.restart({read:async()=>({thread:{id:'secret',turns:[turn(42)]}})});
  await assert.rejects(f.action('observe',{sourceId:'source'}),/HISTORY_UNAVAILABLE/);
  const page=await f.action('search',{query:'42'});
  assert.equal(page.items.length,0);
  assert.deepEqual(page.missing,['source','target']);
});
