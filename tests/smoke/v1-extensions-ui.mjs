// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Full Windows loopback with an isolated Tauri profile, test-only gateway, private
// CA and a dedicated connector. The disposable vault entry is never logged.
import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {startV1Tls,basicWorker} from '../support/v1-tls.mjs';
import {startV1Desktop} from '../support/v1-desktop.mjs';

// A real Worker waits for the device reply before completing the turn.
const worker=basicWorker
  .replace("let n=0;","let n=0, resume;")
  .replace("if(!q.method)return;",'if(!q.method){if(q.id==="qa-hook-tool")resume(q.result);return;}')
  .replace("   setTimeout(()=>{","   setTimeout(async()=>{")
  .replace("    emit({method:'item/completed'",`    if(p.input[0].text==="QA Hook run"){
      await new Promise(resolve=>{resume=resolve;
        emit({id:"qa-hook-tool",method:"item/tool/call",params:{threadId:p.threadId,turnId:turn.id,callId:"hook-test",tool:"device_workspace_list",arguments:{path:"."}}});
      });
    }
    emit({method:'item/completed'`);
const fixture=await startV1Tls({worker});
const key=randomUUID();
let authenticated=0;
const http=createServer(async(req,res)=>{
  if(req.headers.authorization!=="Bearer "+key){res.writeHead(401);return res.end();}
  authenticated++;
  let text="";for await(const bytes of req)text+=bytes;
  const {id,method,params}=JSON.parse(text);
  const result=method==="server/discover"?{supportedVersions:["2026-07-28"],capabilities:{tools:{}}}:
    method==="tools/list"?{tools:[{name:"local.echo",inputSchema:{type:"object"}}]}:
    {content:[{type:"text",text:"loopback says "+params.arguments.value}]};
  res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({jsonrpc:"2.0",id,result}));
});
http.listen(0,"127.0.0.1");await once(http,"listening");
const dir=join(fixture.root,"qa-extension"),log=join(fixture.root,"lifecycle.jsonl");
const lang=process.argv.includes('--en')?'en':'zh-CN';
const cmd='"'+process.execPath+'" "%CODEX_PLUGIN_ROOT%\\hook.cjs"';
const hookNames=["SessionStart","UserPromptSubmit","PreToolUse","PostToolUse","Stop"];
let desktop;
try{
  await mkdir(dir);
  await writeFile(join(dir,"plugin.json"),JSON.stringify({name:"qa-plugin",version:"1.0",
    mcpServers:{loopback:{url:"http://127.0.0.1:"+http.address().port+"/mcp",credential:"system"}},
    hooks:Object.fromEntries(hookNames.map(event=>[event,[{hooks:[{type:"command",command:cmd,timeout:5}]}]]))}));
  await writeFile(join(dir,"hook.cjs"),`let raw="";process.stdin.on("data",b=>raw+=b).on("end",()=>{
    const input=JSON.parse(raw);
    require("node:fs").appendFileSync(${JSON.stringify(log)},JSON.stringify([input.hook_event_name,input.tool_name])+"\\n");
    if(input.hook_event_name==="Stop")process.exitCode=1;
    if(input.prompt==="QA Hook deny")process.exitCode=2;
  });`);
  desktop=await startV1Desktop({port:fixture.port,pairing:await fixture.pairing(),output:fixture.root,native:true,language:lang});
  const {page,output}=desktop;
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  page.on('console',e=>{if(e.type()==="error" && /children with the same key/i.test(e.text()))errors.push("Duplicate component key");});
  const send=async text=>{
    await page.locator('.composer-editor').fill(text);
    await page.locator('.send-button[type=submit]').click();
  };
  await send("prime");
  await page.locator('.send-button[type=submit]').waitFor();
  await page.getByTestId('workbench-toggle').click();
  await page.locator('[data-feature=extensions]').click();
  const panel=page.locator('.ext-panel');
  const perform=async name=>{
    await panel.locator('[data-ext-'+name+']').click();
    await panel.locator('[data-ext-confirm]').click();
    await panel.locator('[data-ext-confirm]').waitFor({state:'hidden'});
  };
  await panel.locator('#ext-path').fill(dir);
  await panel.locator('[data-ext-preview]').click();
  await perform('install');
  const secret=panel.locator('.ext-secret');
  await secret.locator('input').fill(key);
  await secret.locator('button').first().click();
  await secret.locator('[role=status]').waitFor();
  assert.equal(await secret.locator('input').inputValue(),'');
  await perform('toggle');
  await perform('discover');
  await panel.locator('textarea').fill('{"value":"windows-local-mcp"}');
  await perform('call');
  await panel.locator('[data-ext-output]').getByText(/loopback says windows-local-mcp/).waitFor();
  assert(authenticated>=5);
  await page.screenshot({path:join(output,'extension.png')});
  await page.getByTestId('workbench-toggle').click();
  await panel.waitFor({state:'hidden'});
  await send("QA Hook run");
  const events=async()=>JSON.parse("["+(await readFile(log,"utf8").catch(()=>"")).trim().split("\n").filter(Boolean).join(",")+"]");
  for(let i=0;i<100;i++){if((await events()).some(([name])=>name==="Stop"))break;await delay(100);}
  const records=await events();
  assert.deepEqual(records.map(r=>r[0]),hookNames);
  const warning=page.getByTestId('hook-warning');
  await warning.getByText(/Stop · HOOK_/).waitFor();
  assert.match(await warning.innerText(),/原操作结果|original result/);
  await warning.getByRole('button').click();await warning.waitFor({state:'hidden'});
  await send("QA Hook deny");
  await warning.getByText(/UserPromptSubmit · HOOK_DENIED/).waitFor();
  assert.match(await warning.innerText(),/已阻止|blocked/);
  await warning.getByRole('button').click();
  await page.getByTestId('workbench-toggle').click();
  await page.locator('[data-feature=extensions]').click();
  assert.deepEqual((await events()).map(r=>r[0]),[...hookNames,"UserPromptSubmit"]);
  await secret.locator('button').nth(1).click();
  await secret.locator('button').nth(1).click();
  await secret.locator('[role=status]').filter({hasText:/已移除|removed/}).waitFor();
  await perform('discover');
  await panel.getByText(/CONNECTOR_SIGN_IN_REQUIRED/).waitFor();
  await perform("remove");
  await panel.locator(".ext-detail").waitFor({state:"hidden"});
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,output,checks:["native local commands","paired TLS","vault write","http call","five events","prompt denied","vault revocation","uninstall"]}));
} catch(e) {
  console.error("Test path",fixture.root);
  await desktop?.page.screenshot({path:join(fixture.root,'extension-failed.png')}).catch(()=>{});
  throw e;
} finally{
  if(desktop){
    const base=join(fixture.root,"workbench-state","extensions");
    for(const scope of await readdir(base).catch(()=>[])){
      const reg=JSON.parse(await readFile(join(base,scope,"installed.json"),"utf8").catch(()=>"{}"));
      for(const slot of reg.packages?.["qa-plugin"]?.slots??[]){
        await desktop.page.evaluate(params=>window.__TAURI_INTERNALS__.invoke("workbench_local",{method:"connector/credential",params}),{scope,slot,action:"remove"}).catch(()=>{});
      }
    }
    await desktop.page.evaluate(async gateway=>{await window.__TAURI_INTERNALS__.invoke('platform_account',{gateway,action:'disconnect',input:{}});},desktop.gatewayUrl).catch(()=>{});
    await desktop.close();
  }
  http.close();http.closeAllConnections();await fixture.close();
}
