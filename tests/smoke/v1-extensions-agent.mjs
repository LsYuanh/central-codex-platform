// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from "node:assert/strict";
import {writeFile,mkdir,readFile,appendFile} from "node:fs/promises";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {startV1Agent} from "../support/v1-agent.mjs";

const key=randomUUID(), hits=[], cwd=process.cwd();
let policy="normal", schema=1;
const http=createServer(async(req,res)=>{
  let text=""; for await(const buf of req)text+=buf;
  if(req.headers.authorization!=="Bearer "+key||policy==="expired"){res.writeHead(401);return res.end();}
  if(policy==="limit"){res.writeHead(429);return res.end();}
  const q=JSON.parse(text), name=req.headers["mcp-method"];
  hits.push(name);
  assert.equal(q.params._meta["io.modelcontextprotocol/protocolVersion"],"2026-07-28");
  assert.equal(q.method,name);
  const result=name==="server/discover"?{supportedVersions:["2026-07-28"],capabilities:{tools:{}}}:
    name==="tools/list"?{tools:[{name:"echo",description:"v"+schema,inputSchema:{type:"object",properties:{to:{type:"string","x-mcp-header":"Target"}}}}]}:
    {content:[{type:"text",text:policy==="echo"?key:q.params.arguments.to}]};
  if(name==="tools/call"){
    assert.equal(req.headers["mcp-name"],"echo");
    assert.equal(req.headers["mcp-param-target"],"=?base64?"+Buffer.from(q.params.arguments.to).toString("base64")+"?=");
    if(policy==="lost")return req.socket.destroy();
    if(policy==="slow")return;
  }
  const body=JSON.stringify({jsonrpc:"2.0",id:q.id,result});
  res.writeHead(200,{"content-type":"text/event-stream"});
  res.write(": hello\r\n\r\ndata: "+body.slice(0,12));res.end(body.slice(12)+"\r\n\r\n");
});
http.listen(0,"127.0.0.1");await once(http,"listening");
const a=await startV1Agent({env:{V1_MCP_QA:key}});
const path=join(a.root,"plugin");
const manifest={name:"qa",version:"1.0",mcpServers:{
    local:{command:process.execPath,args:["server.cjs"]},
    remote:{url:"http://127.0.0.1:"+http.address().port+"/mcp",bearer_token_env_var:"V1_MCP_QA"}
  },hooks:{PreToolUse:[{matcher:"^device_exec$",hooks:[{type:"command",command:'node "' +(process.platform==="win32"?"%CODEX_PLUGIN_ROOT%":"$CODEX_PLUGIN_ROOT")+'/hook.cjs"',timeout:2}]}]}};
const setConfig=()=>writeFile(join(path,"plugin.json"),JSON.stringify(manifest));
const call=(action,p={},options)=>a.call("extensions",action,p,options);
const preview=()=>call("preview",{path});
const install=({id,revision,catalogRevision})=>call("install",{path,id,revision,catalogRevision,confirmed:true});
const change=(action,r)=>call(action,{id:r.packages[0].id,revision:r.packages[0].revision,previous:r.packages[0].previous,catalogRevision:r.catalogRevision,confirmed:true});
const waitFor=async(fn)=>{for(let i=0;i<80;i++){if(fn())return;await delay(50);}throw Error("event did not arrive");};
try{
  await mkdir(join(path,"skills","first"),{recursive:true});
  await writeFile(join(path,"skills","first","SKILL.md"),"test skill");
  await writeFile(join(path,"hook.cjs"),`process.stdin.on("data",s=>{
    const input=JSON.parse(s);
    if(input.tool_input?.slow)setTimeout(()=>{},9000);
    else if(input.tool_input?.deny)process.exitCode=2;
    else console.log(JSON.stringify({decision:"continue"}));
  });`);
  await writeFile(join(path,"server.cjs"),`require("readline").createInterface({input:process.stdin}).on("line",line=>{
    const q=JSON.parse(line);
    if(!q.id)return;
    const send=(result,error)=>console.log(JSON.stringify({jsonrpc:"2.0",id:q.id,result,error}));
    if(q.method==="server/discover")return send(undefined,{code:-32601,message:"unknown"});
    if(q.method==="initialize")return send({protocolVersion:"2025-06-18",capabilities:{tools:{},prompts:{},resources:{}}});
    if(q.method==="tools/list")return send(q.params.cursor?{tools:[{name:"echo",inputSchema:{type:"object"}}]}:{tools:[{name:"first",inputSchema:{type:"object"}}],nextCursor:"2"});
    if(q.method==="resources/list")return send({resources:[{uri:"example:read"}]});
    if(q.method==="resources/read")return send({contents:[{uri:q.params.uri,text:"resource ok"}]});
    if(q.method==="prompts/list")return send({prompts:[{name:"prompt"}]});
    if(q.method==="prompts/get")return send({messages:[{role:"user",content:{type:"text",text:"prompt ok"}}]});
    if(q.params.arguments.crash)return process.exit(7);
    send({content:[{type:"text",text:q.params.arguments.text}],structuredContent:{from:"device"}});
  });`);
  await setConfig();
  const p=await preview();
  assert.deepEqual(p.skills,["skills/first/SKILL.md"]);assert(!JSON.stringify(p).includes(key));
  await appendFile(join(path,"hook.cjs"),"\n");
  await assert.rejects(install(p),/PREVIEW_CHANGED/);
  const fresh=await preview(), reg=await install(fresh);
  assert.equal(reg.packages[0].enabled,false);
  await assert.rejects(install(fresh),/PREVIEW_CHANGED/);
  const base={id:"qa",revision:fresh.revision,confirmed:true};
  await assert.rejects(call("discover",{...base,server:"local"}),/PLUGIN_DISABLED/);
  let active=await change("enable",reg);
  assert.equal(active.packages[0].enabled,true);
  await waitFor(()=>a.report.features.some(f=>f.id==="hooks"&&f.operations.includes("on.PreToolUse")));
  assert.equal((await call("skill.read",{...base,skill:fresh.skills[0]})).content,"test skill");
  await assert.rejects(call("skill.read",{...base,skill:"../other"}),/SKILL_INVALID/);
  const local=await call("discover",{...base,server:"local"});
  assert.equal(local.protocol,"2025-06-18");
  assert.equal(local.entries.length,2);
  const choose=(entry,server,kind="tools")=>({...base,server,kind,entryId:entry.id,schemaHash:entry.schemaHash});
  const invoke=(p,args,options)=>call("call",{...p,arguments:args},options);
  const std=choose(local.entries[1],"local");
  assert.equal((await invoke(std,{text:"你好"})).result.content[0].text,"你好");
  await assert.rejects(invoke(std,{crash:true}),/RESULT_UNKNOWN/);
  assert.equal((await invoke(std,{text:"recovered"})).result.structuredContent.from,"device");
  for(const kind of ["resources","prompts"]){
    const [entry]=(await call("discover",{...base,server:"local",kind})).entries;
    assert.match(JSON.stringify((await invoke(choose(entry,"local",kind),{})).result),/ ok/);
  }
  const remote=await call("discover",{...base,server:"remote"});
  const web=choose(remote.entries[0],"remote");
  assert.notEqual(std.entryId,web.entryId);
  const input={to:"上海"};
  assert.equal((await invoke(web,input)).result.content[0].text,input.to);
  schema++;
  await assert.rejects(invoke(web,input),/CATALOG_CHANGED/);
  assert.equal(hits.filter(x=>x==="tools/call").length,1);schema--;
  for(const [status,code] of [["expired",/MCP_AUTH_EXPIRED/],["limit",/MCP_RATE_LIMITED/],["echo",/CONTAINS_CREDENTIAL/],["lost",/RESULT_UNKNOWN/]]){
    policy=status;await assert.rejects(invoke(web,input),code);
  }
  assert.equal(hits.filter(x=>x==="tools/call").length,3);policy="normal";
  const event={event:"PreToolUse",tool:"device_exec"};
  const accepted=await call("hook",event);assert.equal(accepted.accepted,true,JSON.stringify(accepted));
  assert.equal((await call("hook",{...event,toolInput:{deny:true}})).reports[0].exitCode,2);
  assert.equal((await call("hook",{...event,tool:"other"})).reports.length,0);
  assert.equal((await call("hook",{...event,toolInput:{slow:true}})).reports[0].error,"HOOK_TIMEOUT");
  await assert.rejects(call("hook",{...event,depth:1}),/RECURSION_BLOCKED/);
  manifest.mcpServers.local.command=join(path,"missing.exe");await setConfig();
  await assert.rejects(install(await preview()),/SPAWN_FAILED/);
  assert.equal((await call("list")).packages[0].revision,fresh.revision);
  manifest.mcpServers.local.command=process.execPath;manifest.version="2";await setConfig();
  let second=await install(await preview());
  assert.equal(second.packages[0].version,"2");await assert.rejects(invoke(std,{}),/REVISION_CHANGED/);
  active=await change("rollback",second);assert.equal(active.packages[0].revision,fresh.revision);
  policy="slow";
  const ctrl=new AbortController();
  const pending=assert.rejects(invoke(web,input,{signal:ctrl.signal}),/CANCEL/);
  await waitFor(()=>hits.filter(x=>x==="tools/call").length>=4);ctrl.abort();await pending;
  const revoked=assert.rejects(invoke(web,input),/REVOKED/);
  await waitFor(()=>hits.filter(x=>x==="tools/call").length>=5);
  const off=await change("disable",active);await revoked;
  await assert.rejects(invoke(web,input),/DISABLED/);
  const result=await change("remove",off);assert.equal(result.packages.length,0);
  assert((await readFile(join(path,"plugin.json"),"utf8")).includes("qa"));
  assert.equal(process.cwd(),cwd);
  console.log(JSON.stringify({ok:true,checks:["hash","disabled","subscriptions","skills","stdio fallback","pagination","crash recovery","prompts","resources","HTTP SSE","unicode header","schema drift","auth","rate","redaction","no replay","hooks","exit2","matcher","timeout","recursion","failed upgrade","rollback","cancel","revocation","remove"]}));
}finally{
  http.close();http.closeAllConnections();await a.close();
}
