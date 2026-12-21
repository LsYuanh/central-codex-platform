// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createServer} from 'vite';
import react from '@vitejs/plugin-react';
import {loadPlaywright} from '../support/playwright.mjs';

const root=await mkdtemp(resolve('target/v1-view-'));
// A relative specifier lets Vite pre-scan the complete dependency graph on Windows.
const src='../../apps/desktop/src';
await writeFile(join(root,'index.html'),'<main></main><script type="module" src="/fixture.tsx"></script>');
await writeFile(join(root,'fixture.tsx'),`
  import React from "react";
  import {createRoot} from "react-dom/client";
  import {deferredView} from "${src}/deferred-view.tsx";
  import {MarkdownMessage} from "${src}/markdown-on-demand.tsx";
  import {initializeLanguage} from "${src}/i18n.ts";
  await initializeLanguage();
  window.calls=0;
  const View=deferredView(()=>{
    window.calls++;
    if(window.calls===1)return new Promise(done=>{window.late=()=>done(()=> <i>stale</i>);});
    if(window.calls===2)return Promise.reject(Error("test failure"));
    return Promise.resolve(({text})=><b>{text}</b>);
  },({text})=><span>{text}</span>,200);
  createRoot(document.querySelector("main")).render(<React.StrictMode>
     <article><MarkdownMessage content={'**formatted** <img src="javascript:alert(1)" onerror="window.unsafe=true"><script>window.unsafe=true</script>'}/></article>
     <aside><View text="one"/><View text="two"/></aside>
  </React.StrictMode>);
`);
const server=await createServer({root,configFile:false,plugins:[react()],cacheDir:join(root,'.vite'),
  server:{host:'127.0.0.1',port:0,hmr:false,watch:null,fs:{allow:[resolve('.')]}}});
let browser;
try{
  await server.listen();
  const {chromium}=await loadPlaywright();
  browser=await chromium.launch({channel:process.env.V1_BROWSER_CHANNEL||'msedge',headless:true});
  const page=await browser.newPage();
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',response=>{if(response.status()>=400)errors.push([response.status(),response.url()]);});
  await page.goto(server.resolvedUrls.local[0]);
  const retry=page.locator('aside [role="alert"] button').first();
  await retry.waitFor();
  assert.equal(await page.evaluate(()=>window.calls),1);
  assert.equal(await page.locator('aside [role="alert"]').count(),2);
  await retry.click();
  await page.waitForFunction(()=>window.calls===2);
  await retry.click();
  await page.locator('aside b').first().waitFor();
  await page.evaluate(()=>window.late());
  await page.locator('article strong,article [role="alert"]').first().waitFor();
  assert.equal(await page.locator('article strong').count(),1,JSON.stringify(errors));
  assert.equal(await page.evaluate(()=>window.calls),3);
  assert.deepEqual(await page.locator('aside b').allTextContents(),['one','two']);
  assert.equal(await page.locator('article script,article [onerror],article img[src^="javascript:"]').count(),0);
  assert.equal(await page.evaluate(()=>!!window.unsafe),false);
  assert.deepEqual(errors,[]);
  console.log('PASS single load, timeout, retry, rejection, late load ignored, safe Markdown');
}finally{await browser?.close();await server.close();}
