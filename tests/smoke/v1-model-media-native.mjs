// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Real native desktop, TLS gateway and outbound Local Agent. Only the Worker is
// simulated. The image is a small single-colour synthetic test pattern.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {appendFile,mkdir,readFile,writeFile,rename} from 'node:fs/promises';
import {join} from 'node:path';
import {startV1Desktop} from '../support/v1-desktop.mjs';
import {basicWorker,startV1Tls} from '../support/v1-tls.mjs';

assert(process.argv.includes('--native'),'Requires an isolated QA desktop');
const png='iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR4nO3NMQ0AAAwDoPpXVllVsWMJGCA9FoFAIBAIBAKBQPAlGGDXYIj+Um+RAAAAAElFTkSuQmCC';
const worker=basicWorker.replace('const threads=new Map();','const threads=new Map();const png='+JSON.stringify(png)+';')
  .replace("isDefault:true","isDefault:true,inputModalities:['text','image']")
  .replace("const item={type:'agentMessage',id:'a-'+n,text:'Protocol fixture received one turn'};",
    String.raw`const first=p.input[0].text==='receive fixture';
      const picture={type:'imageGeneration',id:'sample',status:'completed',result:png,savedPath:'/central/ignored.png'};
      const exact=p.model==='fixture'&&p.collaborationMode?.settings?.model==='fixture'
        &&p.input.filter(i=>i.type==='image'&&i.url==='data:image/png;base64,'+png).length===1;
      const item={type:'agentMessage',id:'a-'+n,text:first?'Synthetic result':exact?'Exact image reference verified':'Reference mismatch'};`)
  .replace("const done={...turn,status:'completed',items:[item]};",String.raw`
    if(first)emit({method:'item/completed',params:{threadId:p.threadId,turnId:turn.id,item:picture}});
    const done={...turn,status:'completed',items:[item,...(first?[picture]:[])]};`);
const fixture=await startV1Tls({worker});
const workspace=join(fixture.root,'workspace');
let desktop;
try{
  await mkdir(workspace,{recursive:true});
  const name='generated-'+createHash('sha256').update('qa-1/sample').digest('hex').slice(0,16)+'.png';
  const output=join(workspace,name);
  await writeFile(output,'Existing local file',{flag:'wx'});
  desktop=await startV1Desktop({port:fixture.port,pairing:await fixture.pairing(),output:fixture.root,native:true,workspaceRoot:workspace});
  const {page}=desktop;
  const errors=[];page.on('pageerror',error=>errors.push(error.message));
  const submit=async text=>{
    await page.locator('.composer-editor').fill(text);
    await page.locator('.send-button[type="submit"]').click();
  };
  await submit('receive fixture');
  const retry=page.getByRole('button',{name:'重试保存',exact:true});
  await retry.waitFor();
  assert.equal(await readFile(output,'utf8'),'Existing local file');
  await page.screenshot({path:join(fixture.root,'retry.png')});
  await rename(output,join(workspace,'preserved-fixture.txt'));
  await retry.click();
  await page.locator('.output-image-button img').waitFor();
  assert.equal((await readFile(output)).toString('base64'),png);
  assert.equal(await page.getByText('Synthetic result',{exact:true}).count(),1);
  await page.getByRole('button',{name:'用作参考图',exact:true}).click();
  await page.locator('.attachment-card .composer-remove-button').waitFor();
  await submit('verify fixture');
  await page.getByText('Exact image reference verified',{exact:true}).waitFor();
  await page.getByText('已上传至中央',{exact:false}).waitFor();
  await page.locator('.attachment-card .result-image-button img').waitFor();
  await page.screenshot({path:join(fixture.root,'verified.png')});
  await appendFile(output,'changed synthetic fixture');
  await page.getByRole('button',{name:'用作参考图',exact:true}).click();
  await page.locator('.output-card [role="alert"]').filter({hasText:'文件已变化'}).waitFor();
  assert.equal(await page.locator('.attachment-card .composer-remove-button').count(),0);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,output:fixture.root,checks:['paired TLS','collision protected','retry only save','verified local PNG','reference to actual Worker input','selected model','uploaded state','changed version rejected']}));
}catch(error){
  console.error('Native synthetic fixture:',fixture.root);
  await desktop?.page.screenshot({path:join(fixture.root,'failed.png'),timeout:2000}).catch(()=>{});
  throw error;
}finally{
  if(desktop){
    await desktop.page.evaluate(async gateway=>{await window.__TAURI_INTERNALS__.invoke('platform_account',{gateway,action:'disconnect',input:{}});},desktop.gatewayUrl).catch(()=>{});
    await desktop.close();
  }
  await fixture.close();
}
