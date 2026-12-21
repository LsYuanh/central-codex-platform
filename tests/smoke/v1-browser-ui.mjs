// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { startV1Workbench } from '../support/v1-workbench.mjs';
import { startBrowserFixture, temporaryBrowserStore } from './v1-browser-fixture.mjs';

const store=await temporaryBrowserStore();
const english=process.argv.includes('--en');
const text=(cn,en)=>english?en:cn;
const site=await startBrowserFixture();
let fixture;
try {
  fixture=await startV1Workbench({language:english?'en':'zh-CN',env:store.env});
  const {page,root,output,calls,errors}=fixture;
  await fixture.openPanel('browser');
  const panel=page.locator('.browser-panel');
  const button=name=>panel.getByRole('button',{name,exact:true});
  const confirm=async()=>button(text('确认执行','Confirm')).click();
  const inspect=async()=>{
    await button(text('检查页面','Inspect page')).click();
    await confirm();
    await panel.locator('.browser-response pre').first().waitFor();
  };
  await panel.getByRole('checkbox').uncheck();
  const address=panel.getByRole('textbox',{name:text('网页地址','Page URL')});
  await address.fill(site.url+'?access_token=local-fixture');
  await button(text('打开网页','Open page')).click();
  await panel.getByRole('alert').waitFor();
  assert(!calls.some(row=>row.action==='open'),'credentials must not cross the UI boundary');
  await address.fill(site.url);
  await button(text('打开网页','Open page')).click();
  assert(!calls.some(row=>row.action==='open'));
  await confirm();
  await inspect();
  await panel.locator('pre').filter({hasText:'本机浏览器验收'}).waitFor();
  const row=name=>panel.locator('.browser-response > .browser-row').filter({hasText:name});
  await row('文本框').getByRole('button').click();
  await panel.getByRole('textbox',{name:'文本框'}).fill('中文测试');
  await button(text('确认填写','Fill field')).click();
  await confirm();
  await inspect();
  await row('应用文字').getByRole('button').click();
  await confirm();
  await inspect();
  await panel.locator('pre').filter({hasText:'收到 中文测试'}).waitFor();
  await button(text('截图预览','Preview screenshot')).click();
  await confirm();
  const screen=panel.locator('.browser-screen');
  await screen.waitFor();
  await screen.locator('img').evaluate(image=>image.decode());
  await screen.scrollIntoViewIfNeeded();
  const box=await screen.boundingBox();
  assert(box.width>90&&box.height>30);
  await page.mouse.move(box.x+box.width*0.04,box.y+box.height*0.06);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width*0.62,box.y+box.height*0.27);
  await page.mouse.up();
  await panel.getByRole('textbox',{name:text('标注说明','Annotation note')}).fill('Local QA');
  await button(text('应用标注','Apply mark')).click();
  await confirm();
  await panel.getByText('Local QA',{exact:true}).waitFor();
  await page.screenshot({path:join(output,'browser-mark.png')});
  await panel.getByRole('textbox',{name:text('截图保存路径','Screenshot path')}).fill('local-browser.png');
  await button(text('保存截图','Save PNG')).click();
  await confirm();
  await panel.getByText(/local-browser\.png/).waitFor();
  assert((await readFile(join(root,'local-browser.png'))).length>300);
  await button(text('关闭浏览器','Close browser')).click();
  await confirm();
  await panel.getByRole('checkbox').waitFor();
  await panel.locator('.browser-network summary').click();
  await panel.getByLabel(text('网络操作','Network action')).selectOption('search');
  await panel.getByLabel(text('搜索来源','Search provider')).selectOption('custom');
  await panel.getByLabel(text('搜索地址','Search endpoint')).fill(site.url+'search');
  await panel.getByLabel(text('搜索词','Search query')).fill('根目录');
  await button(text('发起请求','Request')).click();
  await confirm();
  await panel.locator('.browser-source').filter({hasText:'Fixture result'}).waitFor();
  assert(site.requests.some(row=>row.path==='/search'&&row.query==='根目录'));
  if(!fixture.native)await page.setViewportSize({width:680,height:620});
  assert(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth+2));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,output,native:fixture.native,english,
    checks:['URL rejection','approval','local page','fill','click','capture','annotation','save','search source']}));
} catch(error) {
  if(fixture) {
    await fixture.page.screenshot({path:join(fixture.output,'browser-failed.png')}).catch(()=>{});
    console.error(JSON.stringify({output:fixture.output,errors:fixture.errors,latest:fixture.calls.slice(-8)}));
  }
  throw error;
} finally {
  if(fixture) {
    const info=await fixture.call('browser','status').catch(()=>({sessions:[]}));
    for(const {sessionId} of info.sessions)await fixture.call('browser','close',{sessionId}).catch(()=>{});
    await fixture.close();
  }
  await site.close();
  await store.close();
}
