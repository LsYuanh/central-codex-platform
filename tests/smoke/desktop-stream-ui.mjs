// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// The real desktop UI receives synthetic notifications. No model or device job is requested.
import assert from "node:assert/strict";
import { once } from "node:events";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { respondToAgent, startV1Desktop } from "../support/v1-desktop.mjs";

const gateway = new WebSocketServer({ host: "127.0.0.1", port: 0 });
await once(gateway, "listening");
const en = process.argv.includes("--en");
const errors = [], responses = [];
const threadId = "preview", turnId = "search";
const prompt = "给侧栏的对话搜索加上关键词高亮，深色模式下也要看得清。";
let peer, desktop, sequence = 0;
const send = frame => peer.send(JSON.stringify({ ...frame, sequence: ++sequence }));
const event = (name, data) => send({ type: "event", name, data: { threadId, turnId, ...data } });
const message = (id, text) => event("item/completed", { item: { type: "agentMessage", id, text, phase: "commentary" } });
const start = (requestId, tool) => event("device/tool/started", { requestId, tool, deviceId: "qa-device", streaming: true });
const complete = (requestId, durationMs) => event("device/tool/completed", { requestId, status: "succeeded", durationMs });
gateway.on("connection", socket => socket.on("message", raw => {
  const req = JSON.parse(String(raw));
  if (respondToAgent(socket, req)) return;
  if (req.type === "approval.response") { responses.push(req); return; }
  if (req.type !== "request") return;
  const reply = data => socket.send(JSON.stringify({ type: "response", requestId: req.requestId, ok: true, data }));
  switch (req.operation) {
    case "session.initialize":
      peer = socket;
      send({ type:"gateway.ready", agent:"online", deviceId:"v1-qa" });
      return reply({platformCapabilities:{deviceApproval:true}});
    case "model.list": return reply({data:[]});
    case "conversation.list": return reply({data:[{id:threadId,name:"优化对话搜索高亮"}]});
    case "conversation.resume": return reply({thread:{id:threadId}});
    case "conversation.read": return reply({thread:{id:threadId,turns:[
      {id:turnId,items:[{id:"user",type:"userMessage",content:[{type:"text",text:prompt}]}]}
    ]}});
    default: errors.push(req.operation); return reply({});
  }
}));
try {
  desktop = await startV1Desktop({port:gateway.address().port,language:en?"en":"zh-CN"});
  const {page,output} = desktop;
  page.setDefaultTimeout(8500);
  page.on("pageerror",error=>errors.push(error.message));
  const shot = name => page.screenshot({path:join(output,name+".png")});
  const toggle = page.locator(".turn-process-toggle").last();
  await page.getByText(prompt,{exact:true}).waitFor();
  event("turn/started",{turn:{id:turnId,status:"inProgress"}});
  message("one","我会先看侧栏如何筛选对话，再检查浅色和深色主题的配色。");
  start("search","device_workspace_search"); complete("search",2100);
  for(let i=0;i<3;i++){start("read"+i,"device_read_file");complete("read"+i,1200);}
  message("two","现有搜索已经能筛选标题。我会复用匹配结果，给命中的文字加上 `mark` 样式。");
  await page.locator(".execution-sequence-toggle").click();
  assert.equal(await page.locator(".execution-card").count(),4);
  await page.locator(".execution-sequence-toggle").click();
  assert.equal(await page.locator(".execution-card").count(),1);
  assert.match(await page.locator(".execution-sequence-toggle").innerText(),en?/Show 3 items/:/展开 3 项/);
  send({type:"approval.request",requestId:"patch",kind:"approval",method:"device/fileChange/requestApproval",
    data:{threadId,turnId,deviceId:"qa-device",workspaceRoot:"demo",expectedVersions:{"ThreadSidebar.tsx":"v1","thread-sidebar.css":"v2"},
    patch:"*** Begin Patch\n*** Update File: ThreadSidebar.tsx\n@@\n- title\n+ highlight(title)\n*** Update File: thread-sidebar.css\n@@\n+ mark { color: inherit; }\n*** End Patch"}});
  await page.locator(".approval-file").last().waitFor();
  assert.match(await toggle.innerText(),en?/Waiting for your approval/:/等待你的确认/);
  assert.equal(await page.locator(".approval-file").count(),2);
  assert.match(await page.locator(".approval-file").first().innerText(),/−1/);
  await page.mouse.move(2,2);
  await page.waitForTimeout(180);
  await shot("approval");
  const files = page.locator("summary.approval-file");
  await files.first().click();
  await page.locator(".approval-heading .added").filter({hasText:"highlight(title)"}).waitFor();
  await files.first().click();
  if (!desktop.native) {
    await page.setViewportSize({width:400,height:630});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    await shot("narrow");
  }
  await page.getByText(en?"View full patch":"查看完整补丁",{exact:true}).click();
  await page.locator(".approval-heading pre:visible").filter({hasText:"*** End Patch"}).waitFor();
  await page.locator(".approval-card .button-row button").last().click();
  if (!desktop.native) await page.setViewportSize({width:1240,height:820});
  start("build","device_exec");
  await page.locator(".execution-running").filter({hasText:en?/awaiting device response/i:/等待本机回执/}).waitFor();
  event("device/tool/output",{requestId:"build",stream:"stdout",eventSequence:1,chunk:"tsc --noEmit"});
  await page.locator(".execution-running").filter({hasText:en?/Running a command/:/正在本机执行命令/}).waitFor();
  assert.equal(responses.length,1);
  assert.equal(responses[0].requestId,"patch");
  assert.equal((responses[0].result??responses[0].response).decision,"accept");
  await shot("running");
  await page.locator(".execution-running summary").click();
  await page.getByText(/tsc --noEmit/).first().waitFor();
  complete("build",5200);
  const item={type:"agentMessage",id:"final",phase:"final_answer"};
  event("item/started",{item});
  const delta=text=>event("item/agentMessage/delta",{itemId:"final",delta:text});
  delta("已为侧栏添加**关键词高亮**。");
  const live=page.locator(".bubble-content.is-streaming");
  await live.locator("strong").waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"),"false");
  await page.evaluate(()=>document.documentElement.dataset.theme="dark");
  await shot("writing");
  await toggle.click();
  for(let i=0;i<36;i++)delta("\n\n第 "+i+" 条测试记录");
  await live.getByText("第 35 条测试记录",{exact:true}).waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"),"true");
  const list=page.locator(".message-list");
  await page.waitForFunction(()=>{const el=document.querySelector(".message-list");return el.scrollHeight-el.scrollTop-el.clientHeight<4;});
  await list.evaluate(el=>{el.scrollTop=0});
  await page.locator(".jump-to-latest").waitFor();
  delta("\n\n最后一个片段");
  await live.getByText("最后一个片段",{exact:true}).waitFor();
  assert.equal(await list.evaluate(el=>el.scrollTop),0);
  await page.locator(".jump-to-latest").click();
  delta("待替换");
  event("item/completed",{item:{...item,text:"最终正文已校准。"}});
  delta("迟到片段");
  event("turn/completed",{turn:{id:turnId,status:"completed",durationMs:21000}});
  await page.getByText("最终正文已校准。",{exact:true}).waitFor();
  await live.waitFor({state:"hidden"});
  assert.doesNotMatch(await list.innerText(),/迟到片段|待替换/);
  assert.deepEqual(errors,[]);
  console.log("DESKTOP_STREAM_UI_OK",output,desktop.native?"Tauri":"Edge");
} catch(error) {
  if(desktop)await desktop.page.screenshot({path:join(desktop.output,"failure.png")}).catch(()=>{});
  console.error(desktop?.output,errors);
  throw error;
} finally {
  await desktop?.close();
  for(const socket of gateway.clients)socket.terminate();
  await new Promise(done=>gateway.close(done));
}
