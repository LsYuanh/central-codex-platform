// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Isolate the catalog and the pager. No deployed source path or URL is accepted.
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, statSync} from 'node:fs';
import {join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {JsonGatewayStore} from '../../services/central-gateway/dist/gateway-state.js';
import {SqliteGatewayStore} from '../../services/central-gateway/dist/sqlite-store.js';
import {StateCatalog} from '../../services/central-gateway/dist/state-catalog.js';
import {ThreadListPager} from '../../services/central-gateway/dist/thread-list.js';

assert.equal(process.argv.length, 2, 'This test only uses synthetic data');
mkdirSync('target', {recursive:true});
const folder=mkdtempSync(resolve('target/v1-profile-'));
const samples=30;
const users=['one','two','three'];
const rows=1000, limit=100;
function fixture() {
  return {version:1, projects:[], users:Object.fromEntries(users.map(owner=>[owner,
    Array.from({length:rows},(_,i)=>{
      const id=owner+'-'+i;
      return {id,summary:{id,updatedAt:1_700_000_000-i,name:'测试 '+i,preview:'same synthetic preview',
        ...(i%10===0?{attachmentSubmissions:[{clientMessageId:id+'-msg',status:'unknown'}]}:{})}};
    })]))};
}
function stats(values) {
  assert.equal(values.length,samples);
  const sorted=values.toSorted((a,b)=>a-b);
  const at=p=>Number(sorted[Math.ceil(p*sorted.length)-1].toFixed(3));
  return {n:values.length,medianMs:Number(((sorted[14]+sorted[15])/2).toFixed(3)),p95Ms:at(.95),maxMs:at(1)};
}

async function pages(pager,owner) {
  const client={userId:owner};
  let calls=0;
  const fetch=async ({cursor='0',limit:size})=>{
    const from=Number(cursor);
    assert.equal(from,calls++*limit);
    assert.equal(size,limit);
    const data=Array.from({length:size},(_,i)=>({id:owner+'-'+(i+from)}));
    return {data,nextCursor:from+size<rows?String(from+size):null};
  };
  const start=performance.now();
  let result=await pager.list(client,{limit},fetch);
  const first=performance.now()-start;
  assert.equal(calls,1,'First page must not fetch the rest');
  assert.equal(result.data.length,limit);
  const ids=result.data.map(row=>row.id);
  while(result.nextCursor){
    assert(calls<rows/limit,'Unexpected extra page');
    result=await pager.list(client,{limit,cursor:result.nextCursor},fetch);
    ids.push(...result.data.map(row=>row.id));
  }
  const all=performance.now()-start;
  assert.equal(calls,rows/limit);
  assert.equal(ids.length,rows);
  for(const [i,id] of ids.entries())assert.equal(id,owner+'-'+i);
  return {first,all};
}

const report={platform:process.platform,arch:process.arch,node:process.version,sqlite:process.versions.sqlite,
  scope:'offline synthetic, same process, filesystem cache retained, no network or model',
  users:users.length,rowsPerUser:rows,limit,stores:{},paging:{}};
let catalog;
for (const kind of ['json','sqlite']) {
  const path=join(folder,kind);
  const create=mode=>kind==='json'?new JsonGatewayStore(path):SqliteGatewayStore.open(path,mode);
  const data=fixture();
  const reopen=[], putThread=[];
  let walBytes=0;
  let store=create('create');
  try {
    store.replace(data);
    for(let i=0;i<samples;i++){
      store.close();
      const start=performance.now();
      store=create('reopen');
      catalog=new StateCatalog(store);
      reopen.push(performance.now()-start);
      assert.equal(catalog.threadOwnerById.size,rows*users.length);
      const owner=users[i%users.length];
      const entry=data.users[owner][i];
      entry.summary.name='updated '+i;
      const before=performance.now();
      store.putThread(owner,entry);
      putThread.push(performance.now()-before);
      if(kind==='sqlite'){
        walBytes=Math.max(walBytes,statSync(path+'-wal').size);
        assert.deepEqual(store.readThread(owner,entry.id),entry);
      }
    }
    assert.deepEqual(store.read(),data,'Every single-row update must survive subsequent reopen');
    if(kind==='sqlite')store.check();
  } finally {store.close();}
  report.stores[kind]={openAndLoad:stats(reopen),putThread:stats(putThread),
    closedBytes:statSync(path).size,peakObservedWalBytes:walBytes};
}

// Pagination uses the same in-memory maps after either loader. The fetch
// callback returns only IDs so no cached field needs to be written back.
for(const count of [1,3]){
  const pager=new ThreadListPager(catalog,v=>v,()=>assert.fail('unexpected write'));
  const first=[], all=[];
  for(let i=0;i<samples;i++){
    const durations=await Promise.all(users.slice(0,count).map(owner=>pages(pager,owner)));
    first.push(Math.max(...durations.map(v=>v.first)));
    all.push(Math.max(...durations.map(v=>v.all)));
  }
  report.paging[count]={slowestFirstPage:stats(first),slowestAllPages:stats(all)};
}
console.log(JSON.stringify({...report,failures:0}));
