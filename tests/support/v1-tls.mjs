// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Real gateway, two ephemeral users, a loopback CA and a protocol Worker.
// All application paths live under a new ignored test directory.
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdir,mkdtemp,writeFile,readFile} from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import {join,resolve} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {PlatformAuth} from '../../services/central-gateway/dist/platform-auth.js';

export const basicWorker = String.raw`
const readline=require('node:readline');
const threads=new Map();
let n=0;
const emit=m=>process.stdout.write(JSON.stringify(m)+'\n');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const q=JSON.parse(line),p=q.params||{};
 if(!q.method)return;
 let result={};
 if(q.method==='initialize')result={userAgent:'v1-fixture yuan-zhou-remote-workspace/1 yuan-zhou-device-approval/1 yuan-zhou-conversation-read/1 yuan-zhou-plan-goal/1'};
 if(q.method==='model/list')result={data:[{id:'fixture',model:'fixture',displayName:'Local protocol test',isDefault:true}],nextCursor:null};
 if(q.method==='thread/list')result={data:p.archived?[]:[...threads.values()],nextCursor:null};
 if(q.method==='thread/loaded/list')result={data:[...threads.keys()],nextCursor:null};
 if(q.method==='thread/start'){
   const thread={id:'qa-'+(++n),turns:[],updatedAt:Math.floor(Date.now()/1000)};
   threads.set(thread.id,thread);result={thread};
 }
 if(['thread/read','thread/resume'].includes(q.method))result={thread:threads.get(p.threadId)};
 if(q.method==='turn/start') {
   const turn={id:'turn-'+(++n),status:'inProgress',items:[]};
   result={turn};
   setTimeout(()=>{
    const item={type:'agentMessage',id:'a-'+n,text:'Protocol fixture received one turn'};
    emit({method:'turn/started',params:{threadId:p.threadId,turn}});
    emit({method:'item/completed',params:{threadId:p.threadId,turnId:turn.id,item}});
    const done={...turn,status:'completed',items:[item]};
    threads.get(p.threadId)?.turns.push(done);
    emit({method:'turn/completed',params:{threadId:p.threadId,turn:done}});
   },150);
 }
 if(q.id!==undefined)emit({id:q.id,result});
});
`;

export async function startV1Tls({worker=basicWorker}={}) {
  await mkdir('target',{recursive:true});
  const root=await mkdtemp(resolve('target/v1-tls-'));
  const caPath=join(root,'ca.pem'),caKey=join(root,'ca.key'),cert=join(root,'server.pem'),key=join(root,'server.key');
  const config=join(root,'ca.cnf'),leaf=join(root,'leaf.cnf'),csr=join(root,'server.csr');
  await writeFile(config,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\nCN=Yuanzhou Loopback QA\n[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n');
  await writeFile(leaf,'[server]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:localhost,IP:127.0.0.1\n');
  const openssl=(args)=>{
    const r=spawnSync(process.env.OPENSSL_BIN??(process.platform==='win32'?'C:/Program Files/Git/usr/bin/openssl.exe':'openssl'),args,{windowsHide:true,timeout:20000});
    assert.equal(r.status,0,'loopback certificate setup failed');
  };
  openssl(['req','-new','-x509','-newkey','rsa:2048','-nodes','-days','2','-sha256','-keyout',caKey,'-out',caPath,'-config',config]);
  openssl(['req','-new','-newkey','rsa:2048','-nodes','-keyout',key,'-out',csr,'-subj','/CN=localhost']);
  openssl(['x509','-req','-in',csr,'-CA',caPath,'-CAkey',caKey,'-set_serial','1','-days','2','-sha256','-out',cert,'-extfile',leaf,'-extensions','server']);
  const ca=await readFile(caPath);
  const authFile=join(root,'auth.json'),workerRoot=join(root,'workers'),stateFile=join(root,'state.json');
  const auth=new PlatformAuth(authFile,undefined,undefined,'device-token-v1');
  const password=randomBytes(28).toString('hex');
  const users=[await auth.createUser('tester',password,'admin'),await auth.createUser('observer',password)];
  auth.close();
  for(const user of users) {
    const runtime=join(workerRoot,createHash('sha256').update(user.id).digest('hex'),'runtime');
    await mkdir(runtime,{recursive:true});await writeFile(join(runtime,'app-server'),worker);
  }
  const probe=net.createServer();probe.listen(0,'127.0.0.1');await once(probe,'listening');
  const port=probe.address().port;await new Promise(done=>probe.close(done));
  const url='https://127.0.0.1:'+port,gateway='wss://127.0.0.1:'+port+'/ws';
  const env={...process.env,CODEX_BIN:process.execPath,PLATFORM_DEVICE_AUTH_MODE:'device-token-v1',PLATFORM_WORKER_ISOLATION:'protocol-fixture',
    TEST_GATEWAY_HOST:'127.0.0.1',TEST_GATEWAY_PORT:String(port),TEST_GATEWAY_STATE_FILE:stateFile,PLATFORM_AUTH_FILE:authFile,
    PLATFORM_TLS_CERT:cert,PLATFORM_TLS_KEY:key,PLATFORM_WORKER_ROOT:workerRoot,PLATFORM_AUDIT_DIR:join(root,'audit'),PLATFORM_WORKER_RESTART_MS:'100'};
  let child;
  const request=(path,body,token)=>new Promise((resolve,reject)=>{
    const req=https.request(url+path,{method:body?'POST':'GET',ca,agent:false,timeout:6000,
      headers:{...(body?{'Content-Type':'application/json'}:{}),...(token?{Authorization:'Bearer '+token}:{})}},res=>{
      let data='';res.on('data',chunk=>data+=chunk);res.on('end',()=>{
        try{const v=JSON.parse(data);if(v.ok===false||res.statusCode>=400)throw Error(v.error||'TLS test rejected'); resolve(v.data??v);}
        catch(e){reject(e);}
      });
    });
    req.on('error',reject);req.on('timeout',()=>req.destroy(Error('TLS test timeout')));req.end(body?JSON.stringify(body):undefined);
  });
  const close=async()=>{
    if(child && child.exitCode===null && !child.signalCode) {
      const stopped=once(child,'exit');child.kill();await stopped;
    }
  };
  const start=async()=>{
    let diag='';
    child=spawn(process.execPath,[resolve('services/central-gateway/dist/index.js')],{env,windowsHide:true,stdio:['ignore','pipe','pipe']});
    for(const s of [child.stdout,child.stderr]) s.on('data',v=>diag=(diag+v).slice(-1400));
    for(let i=0;i<200;i++){
      if(child.exitCode!==null)break;
      try{await request('/healthz');return;}catch{await delay(50);}
    }
    await close();throw Error('Gateway did not start: '+diag);
  };
  await start();
  try {
    const {accessToken}=await request('/auth/login',{username:'tester',password});
    const issue=async(index=0)=>(await request('/auth/admin/pair-code',{userId:users[index].id},accessToken)).code;
    const pairing=async(index=0)=>'yzpair1.'+Buffer.from(JSON.stringify({
      version:1,gateway,caPem:ca.toString(),token:await issue(index),expiresAt:Date.now()+290000,
    })).toString('base64url');
    return {port,root,users,ca,caPath,gateway,issue,pairing,request,close,start,stateFile};
  }catch(e){await close();throw e;}
}
