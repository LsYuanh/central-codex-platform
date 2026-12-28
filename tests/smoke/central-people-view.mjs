// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Render the real page with a synthetic local IPC transport and no live accounts.
import { chromium } from "playwright";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const server = await createServer({
  root: fileURLToPath(new URL("../../apps/central", import.meta.url)),
  server: { host: "127.0.0.1", port: 0 },
  logLevel: "error",
  plugins: [{
    name: "people-view-fixture",
    enforce: "pre",
    load(path) {
      if (path.endsWith("/src/main.tsx")) return `
        import React from 'react';
        import {createRoot} from 'react-dom/client';
        import './styles.css';
        import {PeopleManagement} from './PeopleManagement';
        createRoot(document.getElementById('root')).render(<React.StrictMode><div className="native-panel"><PeopleManagement /></div></React.StrictMode>);
      `;
      if (path.endsWith("/src/native.ts")) return `
        export const nativeAvailable=true;
        export async function nativeCall(cmd,_,args){
          const instanceId="fixture", admin={id:"admin",username:"qa-admin",loginMode:"password",disabled:false,role:"admin"};
          window.calls.push(cmd);
          if(cmd==="central_people_login") window.authorized=true;
          if(cmd==="central_people_logout") window.authorized=false;
          if(["central_people_login","central_people_logout","central_people_status"].includes(cmd))
            return {instanceId,serviceState:"running",authenticated:window.authorized,admin:window.authorized?admin:null,expiresAt:window.authorized?Date.now()+300000:null};
          if(cmd!==(window.authorized?"central_people_list":"central_people_inventory")||args.expectedInstanceId!==instanceId) throw Error("unexpected command");
          return {instanceId,users:[admin],devices:[{id:"device",name:"QA Mac",userId:admin.id,online:true,revoked:false,authMode:"device-token-v1"}]};
        }
      `;
    },
  }],
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({channel:process.platform==="win32"?"msedge":undefined,headless:true});
  const page = await browser.newPage({viewport:{width:1280,height:860}});
  page.setDefaultTimeout(10000);
  page.on("pageerror", err=>console.error(err.message));
  await page.addInitScript(()=>{window.calls=[];window.authorized=false;});
  await page.goto(server.resolvedUrls.local[0]);
  const button = name=>page.getByRole("button",{name,exact:true});
  const device = page.getByText("QA Mac",{exact:true});
  await device.waitFor();
  await page.getByRole("table",{name:"用户清单"}).getByText("qa-admin",{exact:true}).waitFor();
  assert.equal(await page.locator("input").count(),0);
  assert.equal(await button("撤销设备").count(),0);
  assert.deepEqual(await page.evaluate(()=>window.calls),["central_people_status","central_people_inventory"]);
  await button("管理用户与设备").click();
  const user = page.getByLabel("管理员用户名");
  await user.fill("qa-admin");
  await page.waitForFunction(()=>window.calls.filter(x=>x==="central_people_inventory").length>=2);
  assert.equal(await user.inputValue(),"qa-admin");
  await page.getByLabel("管理员密码").fill("fixture-only");
  await button("登录管理员").click();
  await button("撤销设备").waitFor();
  await button("退出管理员").click();
  await device.waitFor();
  assert.equal(await page.locator("input").count(),0);
  assert.equal(await button("撤销设备").count(),0);
  console.log("PASS local inventory, automatic refresh, explicit elevation and return to read-only");
} finally {
  await browser?.close();
  await server.close();
}
