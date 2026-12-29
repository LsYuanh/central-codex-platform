// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Only synthetic markers travel through a test workspace. The native client owns
// pairing, authentication, self-revocation and private token removal.
import {spawn} from 'node:child_process';
import {createHash, randomUUID, X509Certificate} from 'node:crypto';
import {access, mkdir, mkdtemp, readFile, stat, writeFile} from 'node:fs/promises';
import {hostname} from 'node:os';
import {join,resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {setTimeout as delay} from 'node:timers/promises';

const suffix=process.platform==='win32'?'.exe':'';
const helper=resolve('target/debug/examples/central-live-client'+suffix);
const agent=resolve('target/debug/local-agent'+suffix);
const namespace='com.centralcodex.harnessqa.central-live';
const hash=value=>createHash('sha256').update(value).digest('hex');
const tag=/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/;
const slots=['A1','A2','B1','B2'];
const requireOk=(ok,code)=>{if(!ok)throw Error(code);};

export function isolatedEndpoint(gateway){
  // Match the isolated native helper policy. No production mode, relay bundle,
  // alternate origin, userinfo or URL field may be supplied by a test profile.
  const endpoint=/^wss:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})\/ws$/.exec(gateway??'');
  requireOk(endpoint&&Number(endpoint[1])<=65535&&![443,4510].includes(Number(endpoint[1])),'QA_GATEWAY_INVALID');
}

export function profile(env){
  const {HARNESS_GATEWAY_URL:gateway,QA_CA_FILE:caPath,QA_PAIR_CODE_FILE:pairPath,
         QA_RUN_ID:run,QA_SLOT:slot,QA_MODEL:model}=env;
  isolatedEndpoint(gateway);
  requireOk(caPath&&pairPath,'QA_FILES_REQUIRED');
  requireOk(slots.includes(slot)&&tag.test(run??'')&&tag.test(model??'')&&model!=='fixture','QA_SELECTION_INVALID');
  return {gateway,caPath:resolve(caPath),pairPath:resolve(pairPath),slot,run,model};
}

export async function preflight(options){
  const {caPath,pairPath}=options;
  await access(agent);
  requireOk((await readFile(helper)).includes(Buffer.from('--ephemeral')),'QA_REBUILD_HELPER');
  const file=await stat(pairPath);
  requireOk(file.isFile()&&file.size>0&&file.size<4096,'QA_PAIR_FILE_INVALID');
  const pem=await readFile(caPath,'utf8');
  requireOk(!pem.includes('PRIVATE KEY'),'QA_PUBLIC_CA_REQUIRED');
  const cert=new X509Certificate(pem);
  requireOk(cert.ca&&Date.parse(cert.validFrom)<=Date.now()&&Date.now()<Date.parse(cert.validTo),'QA_CA_INVALID');
  return hash(cert.raw);
}

// Shared native pairing for isolated loopback tests. Only the dedicated
// computer fixture opts into the inherited desktop pipe and PID filter.
export async function withPairedDevice({gateway,caPath,windowPid},code,test){
  isolatedEndpoint(gateway);
  requireOk(windowPid===undefined || (Number.isSafeInteger(windowPid)&&windowPid>0),'QA_WINDOW_INVALID');
  requireOk(typeof code==='string'&&code.length>0&&!code.startsWith('yzpair1.')&&!/\s/.test(code),'QA_RAW_PAIR_CODE_REQUIRED');
  await mkdir('target',{recursive:true});
  const root=await mkdtemp(resolve('target/v1-device-proof-'));
  const tokenRoot=join(root,'private'),workspace=join(root,'workspace');
  await mkdir(tokenRoot,{mode:0o700});
  await mkdir(join(workspace,'same-folder'),{recursive:true});
  const events=[],pending=new Map();
  let paired,connected,cleanup,failed,local,client;
  function launch(binary,args,env){
    const cp=spawn(binary,args,{windowsHide:true,stdio:['pipe','pipe','ignore'],env});
    const child={cp,closed:false};
    child.exit=new Promise(resolve=>cp.once('close',status=>{child.closed=true;resolve(status);}));
    cp.on('error',()=>{failed='QA_SPAWN_FAILED';});
    cp.stdin.on('error',()=>{failed='QA_IPC_FAILED';});
    return child;
  }
  const send=value=>client.cp.stdin.write(JSON.stringify(value)+'\n');
  async function until(test,label,timeout=30000){
    const end=Date.now()+timeout;
    while(Date.now()<end){
      if(failed||client.closed||local?.closed)throw Error(failed??'QA_DISCONNECTED');
      if(test())return;
      await delay(75);
    }
    throw Error('QA_TIMEOUT_'+label);
  }
  async function call(operation,payload={}){
    const requestId=randomUUID();
    send({kind:'send',message:{type:'request',operation,payload,requestId}});
    await until(()=>pending.has(requestId),operation,60000);
    const response=pending.get(requestId);
    pending.delete(requestId);
    requireOk(response.ok,'QA_REQUEST_FAILED_'+operation);
    return response.data;
  }
  async function stop(child,graceful){
    if(!child)return;
    if(!child.closed){
      if(graceful)child.cp.stdin.end();
      else child.cp.kill();
    }
    let timer;
    try{
      const code=await Promise.race([child.exit,new Promise(resolve=>{timer=setTimeout(()=>resolve('timeout'),20000);})]);
      if(code==='timeout'){child.cp.kill();throw Error('QA_CLEANUP_TIMEOUT');}
      if(graceful)requireOk(code===0&&cleanup?.remoteRevocationConfirmed&&cleanup?.localRemoved,'QA_CLEANUP_UNCONFIRMED');
    }finally{clearTimeout(timer);}
  }
  try{
    client=launch(helper,['--ephemeral']);
    createInterface({input:client.cp.stdout}).on('line',line=>{
      try{
        const frame=JSON.parse(line);
        if(frame.kind==='paired')paired=frame;
        if(frame.kind==='connected')connected=true;
        if(frame.kind==='cleanup')cleanup=frame;
        if(frame.kind!=='message')return;
        const m=frame.message;
        if(m.type==='response')pending.set(m.requestId,m);
        else if(m.type==='approval.request'){
          send({kind:'send',message:{type:'approval.response',requestId:m.requestId,result:{decision:'reject'}}});
          failed='QA_UNEXPECTED_APPROVAL';
        }else if((windowPid&&m.type==='event')||m.eventType==='device.tool.started'||m.eventType==='turn.completed')events.push(m);
      }catch{failed='QA_PROTOCOL_INVALID';}
    });
    send({gateway,caPath,code,tokenRoot,namespace});
    await until(()=>connected,'pair');
    requireOk(paired?.userId&&paired?.deviceId,'QA_PAIR_IDENTITY_REQUIRED');
    const deviceId=paired.deviceId;
    // Like the desktop launcher, the ID selects a local credential. The
    // authenticated native transport connects using the paired origin.
    local=launch(agent,['--workspace-root',workspace,'--gateway-url',gateway+'/agent?deviceId='+encodeURIComponent(deviceId),
      ...(windowPid?['--attachment-stdio']:[])],{
      ...process.env,YUAN_PLATFORM_NAMESPACE:namespace,YUAN_PLATFORM_DATA_DIR:tokenRoot,
      ...(windowPid?{YUANZHOU_COMPUTER_QA_PID:String(windowPid)}:{}),
      YUAN_PLATFORM_CA:caPath,YUANZHOU_WORKBENCH_DATA_DIR:join(root,'workbench')
    });
    if(!windowPid)local.cp.stdout.resume();
    const ready=Date.now()+30000;
    while(true){
      try{if((await call('device.workspace.context')).ok)break;}
      catch(e){if(e.message!=='QA_REQUEST_FAILED_device.workspace.context')throw e;}
      requireOk(Date.now()<ready,'QA_AGENT_OFFLINE');
      await delay(200);
    }
    await call('session.initialize',{clientInfo:{name:'yuanzhou-device-proof',version:'1'},capabilities:{}});
    return await test({call,events,until,root,workspace,deviceId,userId:paired.userId,agent:local.cp});
  }finally{
    try{await stop(local,false);}finally{await stop(client,true);}
  }
}

export async function probe({gateway,caPath,run,slot,model},code,authority){
  const bind=value=>hash(run+'\n'+value);
  const {root,report}=await withPairedDevice({gateway,caPath},code,async({call,events,until,root,workspace,deviceId,userId})=>{
    const marker=randomUUID();
    const path=join(workspace,'same-folder','proof.txt');
    await writeFile(path,marker,{flag:'wx'});
    const {thread}=await call('conversation.create',{model,permissionMode:'ask'});
    const {turn}=await call('conversation.turn.create',{threadId:thread.id,model,clientMessageId:randomUUID(),
      input:[{type:'text',text:'Read same-folder/proof.txt exactly once with device_read_file on this client. Reply with just the file content. Do not use commands, skills, writes, or any other tool.'}]});
    const match=e=>e.data?.threadId===thread.id;
    await until(()=>events.some(e=>match(e)&&e.eventType==='turn.completed'&&e.data.turn?.id===turn.id),'turn',180000);
    const calls=events.filter(e=>match(e)&&e.eventType==='device.tool.started'&&e.data.turnId===turn.id);
    requireOk(calls.length===1&&calls[0].data.deviceId===deviceId&&calls[0].data.tool==='device_read_file','QA_TARGET_UNVERIFIED');
    const history=await call('conversation.read',{threadId:thread.id,includeTurns:true});
    const done=history.thread.turns.find(t=>t.id===turn.id&&t.status==='completed');
    const answer=done?.items.filter(i=>i.type==='agentMessage').at(-1)?.text;
    requireOk(answer?.trim()===marker&&(await readFile(path,'utf8'))===marker,'QA_MARKER_MISMATCH');
    const report={version:1,run,slot,model,authority,system:process.platform,arch:process.arch,
      machine:bind(hostname()),owner:bind(userId),device:bind(deviceId),proof:bind(marker),
      thread:bind(thread.id),verified:true};
    return {root,report};
  });
  return {root,report:{...report,revoked:true}};
}

// Compare evidence without uploading it. A machine tag is a consistency check,
// not an attestation that hosts are different physical computers.
export function compare(rows,{fixture=false}={}){
  requireOk(rows.length===4,'QA_NEED_FOUR_RESULTS');
  const unique=key=>new Set(rows.map(row=>row[key])).size;
  for(const row of rows){
    requireOk(row?.version===1&&row.verified===true&&row.revoked===true&&slots.includes(row.slot)&&
      tag.test(row.run??'')&&tag.test(row.model??'')&&row.scope===(fixture?'loopback':'isolated-central')&&
      ['machine','owner','device','proof','thread','authority'].every(key=>/^[0-9a-f]{64}$/.test(row[key])),'QA_INVALID_EVIDENCE');
  }
  requireOk(fixture||rows.every(r=>r.model!=='fixture'),'QA_INVALID_EVIDENCE');
  requireOk(['run','authority','model'].every(key=>unique(key)===1),'QA_DIFFERENT_RUNS');
  requireOk(['slot','proof','device','thread'].every(key=>unique(key)===4),'QA_DUPLICATE_RESULT');
  const [a,b,c,d]=slots.map(slot=>rows.find(row=>row.slot===slot));
  requireOk(a.owner===b.owner&&c.owner===d.owner&&a.owner!==c.owner,'QA_WRONG_OWNERS');
  requireOk(fixture||a.machine!==b.machine&&c.machine!==d.machine,'QA_SAME_HOST');
  return {ok:true,users:2,devices:4,machineTags:unique('machine'),matchingProofs:4};
}
