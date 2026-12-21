// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {startV1Tls,basicWorker} from '../support/v1-tls.mjs';
import {startV1Desktop} from '../support/v1-desktop.mjs';

const en=process.argv.includes("--en");
const language=en?"en":"zh-CN";
const proof=randomUUID();
const worker=basicWorker.replace("text:'Protocol fixture received one turn'",`text:p.input[0].text+" "+(p.input.some(v=>v.text?.includes("${proof}"))?"including preference":"without preference")`);
const fixture=await startV1Tls({worker});
let desktop;
try{
  desktop=await startV1Desktop({port:fixture.port,pairing:await fixture.pairing(),output:fixture.root,native:true,language});
  const {page}=desktop;
  const errors=[];
  page.on("pageerror",e=>errors.push(e.message));
  const send=async (text,memory)=>{
    await page.locator(".composer-editor").fill(text);
    await page.locator(".send-button[type=submit]").click();
    await page.getByText(text+(memory?" including preference":" without preference"),{exact:true}).first().waitFor();
    await page.locator(".send-button[type=submit]").waitFor();
  };
  const workbench=page.getByTestId("workbench-toggle");
  const open=async()=>{
    if((await workbench.getAttribute("aria-expanded"))!=="true")await workbench.click();
    await page.locator('[data-feature=memory]').click();
    await page.locator('[data-memory-enabled]').waitFor();
  };
  await open();
  const panel=page.locator("#workbench");
  await panel.locator('[data-memory-enabled]').click();
  await page.waitForFunction(()=>document.querySelector('[data-memory-enabled]')?.checked);
  await panel.locator("textarea").fill(proof);
  await panel.locator('[data-memory-save]').click();
  await panel.locator("pre").getByText(proof).waitFor();
  await workbench.click();
  await send("first",true);
  await open();
  await panel.locator('[data-memory-edit]').click();
  await panel.locator("textarea").fill(proof+" second revision");
  await panel.locator('[data-memory-save]').click();
  await panel.getByText(proof+" second revision",{exact:true}).first().waitFor();
  await panel.locator('[data-memory-temporary]').click();
  await page.waitForFunction(()=>document.querySelector('[data-memory-temporary]')?.checked);
  await page.screenshot({path:join(fixture.root,'memory.png')});
  await send("temporary",false);
  await panel.locator('[data-memory-temporary]').click();
  await page.waitForFunction(()=>document.querySelector('[data-memory-temporary]')?.checked===false);
  await send("restored",true);
  await panel.locator('[data-memory-all]').click();
  await panel.locator('[data-memory-confirm]').click();
  await panel.locator('[data-memory-edit]').waitFor({state:"detached"});
  await send("cleared",false);
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,language,path:fixture.root,checks:['create before first turn','opt-in projection','edit','temporary','restore','clear','no replay']}));
}catch(e){
  console.error("Test path",fixture.root);
  await desktop?.page.screenshot({path:join(fixture.root,'memory-failed.png')}).catch(()=>{});
  throw e;
}finally{
  if(desktop){
    await desktop.page.evaluate(async gateway=>{await window.__TAURI_INTERNALS__.invoke('platform_account',{gateway,action:'disconnect',input:{}});},desktop.gatewayUrl).catch(()=>{});
    await desktop.close();
  }
  await fixture.close();
}
