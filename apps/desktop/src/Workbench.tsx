// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useCallback, useEffect, useRef, useState } from "react";
import { currentLanguage } from "./i18n";
import { useWorkbenchCatalog } from "./workbench-catalog";
import type { WorkbenchProps } from "./workbench-client";
import { deferredView } from "./deferred-view";
import "./workbench.css";

const AgentPanel=deferredView<WorkbenchProps>(()=>import("./AgentPanel").then(m=>m.AgentPanel));
const FilesPanel=deferredView<WorkbenchProps & {revision?:string;unavailable?:string}>(()=>import("./FilesPanel").then(m=>m.FilesPanel));
const TerminalPanel=deferredView<WorkbenchProps>(()=>import("./TerminalPanel").then(m=>m.TerminalPanel));
const ReceiptPanel=deferredView<WorkbenchProps>(()=>import("./ReceiptPanel").then(m=>m.ReceiptPanel));
const ArtifactPanel=deferredView<WorkbenchProps>(()=>import("./ArtifactPanel").then(m=>m.ArtifactPanel));
const MemoryPanel=deferredView<WorkbenchProps>(()=>import("./MemoryPanel").then(m=>m.MemoryPanel));
const ExtensionsPanel=deferredView<WorkbenchProps>(()=>import("./ExtensionsPanel").then(m=>m.ExtensionsPanel));
const HistoryPanel=deferredView<WorkbenchProps>(()=>import("./HistoryPanel").then(m=>m.HistoryPanel));
const ComputerPanel=deferredView<WorkbenchProps>(()=>import("./ComputerPanel").then(m=>m.ComputerPanel));
const SchedulePanel=deferredView<WorkbenchProps>(()=>import("./SchedulePanel").then(m=>m.SchedulePanel));
const BrowserPanel=deferredView<WorkbenchProps>(()=>import("./BrowserPanel").then(m=>m.BrowserPanel));
const GitPanel=deferredView<WorkbenchProps>(()=>import("./GitPanel").then(m=>m.GitPanel));

const titles: Record<string,[string,string]>={
  artifacts:["产物","Artifacts"],
  memory:["记忆","Memory"],
  extensions:["插件","Plugins"],
  history:["历史","History"],
  computer:["电脑","Computer"],
  schedules:["任务","Tasks"],
  browser:["网页","Browser"],
  agents:["子代理","Agents"], terminal:["终端","Terminal"], git:["Git","Git"],
  files:["文件","Files"], goals:["目标","Goals"], skills:["技能","Skills"],
  models:["模型","Models"], images:["图像生成","Image generation"], receipt:["操作回执","Receipts"],
  overview:["能力","Capabilities"]
};
const labels: Record<string,[string,string]>={
  AGENT_OFFLINE:["请连接原设备","Reconnect the original device"],
  DEVICE_AUTH_REQUIRED:["请登录并配对设备","Sign in and pair the device"],
  AGENT_UPGRADE_REQUIRED:["请更新或重连设备端","Update or reconnect the device"],
  WORKER_UPGRADE_REQUIRED:["请更新中央运行环境","Update the central runtime"],
  GIT_MISSING:["本机未找到 Git","Git not found on device"],
  GH_MISSING:["PR 和 CI 需要本机 GitHub CLI","PR and CI require GitHub CLI on device"],
  PROVIDER_CAPABILITY_UNAVAILABLE:["当前提供方未开放","Unavailable from the current provider"],
  MODEL_CREDENTIAL_UNAVAILABLE:["需检查模型授权","Check model authorization"],
  succeeded:["执行成功","Succeeded"],failed:["失败","Failed"],unknown:["结果未确认","Unconfirmed"],
  notFound:["无回执，请核对原操作","No receipt. Check the original operation."],cancelling:["正在取消","Cancelling"],
  client:["本机","Device"],central:["中央","Central"],provider:["提供方","Provider"]
};

export function WorkbenchButton({open,onClick}:{open:boolean;onClick:()=>void}){
  const title=currentLanguage()==="en"?"Workbench":"工作台";
  return <button type="button" data-testid="workbench-toggle" title={title} aria-label={title} className="wb-toggle" aria-expanded={open} aria-controls={open?"workbench":undefined} onClick={onClick}>
    <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden><rect x="2" y="3" width="16" height="14" rx="3"/><path d="M12 3v14M5 8l2 2-2 2"/></svg>
    <span>{title}</span>
  </button>;
}

export function Workbench({close,requestedFeature,...base}:Omit<WorkbenchProps,"call">&{close:()=>void;requestedFeature?:{id:string}}){
  const {client,threadId,language}=base;
  const en=language==="en", loc=en?1:0;
  const tr=(zh:string,english:string)=>en?english:zh;
  const [tab,setTab]=useState("overview");
  const [large,setLarge]=useState(false);
  useEffect(()=>{
    if(requestedFeature)setTab(threadId||["history","memory"].includes(requestedFeature.id)?requestedFeature.id:"overview");
  },[requestedFeature,threadId]);
  const {snapshot,refresh,refreshing,error,call,pending,reconcile,dismiss}=useWorkbenchCatalog(client,threadId);
  const root=useRef<HTMLElement>(null);
  const available=useCallback((family:string,action:string)=>!!snapshot?.capabilities.some(f=>f.id===family&&f.operations.includes(action)),[snapshot]);
  const panel={...base,call,available};
  const tools=threadId
    ? ["agents","terminal","git","files","browser","schedules","computer","history","extensions","memory","artifacts","receipt","overview"]
    : ["history","memory",...(available("computer","useApp")?["computer"]:[]),"overview"];
  const selected=snapshot?.capabilities.find(item=>item.id===tab);
  useEffect(()=>{
    const previous=document.activeElement;
    root.current?.focus();
    return ()=>{if(previous instanceof HTMLElement&&previous.isConnected)previous.focus();};
  },[]);
  return <aside className={"wb"+(large?" wb-large":"")} id="workbench" aria-label={tr("工作台","Workbench")} tabIndex={-1} ref={root}
    onKeyDown={event=>{if(event.key==="Escape"&&!event.defaultPrevented&&event.target===root.current)close();}}>
    <header className="wb-header">
      <strong>{tr("工作台","Workbench")}</strong>
      <div>
        <button className="wb-icon" disabled={refreshing} title={tr("刷新能力","Refresh capabilities")} aria-label={tr("刷新能力","Refresh capabilities")} onClick={()=>void refresh()}>↻</button>
        <button className="wb-icon wb-expand" aria-pressed={large} title={tr("调整宽度","Toggle width")} aria-label={tr("调整宽度","Toggle width")} onClick={()=>setLarge(x=>!x)}>{large?"↙":"↗"}</button>
        <button className="wb-icon" aria-label={tr("关闭工作台","Close workbench")} onClick={close}>×</button>
      </div>
    </header>
    <nav className="wb-tabs" aria-label={tr("工作台工具","Workbench tools")} onKeyDown={event=>{
      if(!["ArrowLeft","ArrowRight","Home","End"].includes(event.key))return;
      const buttons=Array.from(event.currentTarget.querySelectorAll("button"));
      const index=buttons.indexOf(event.target as HTMLButtonElement);
      if(index<0)return;
      event.preventDefault();
      const offset=event.key==="ArrowRight"?1:-1;
      const next=event.key==="Home"?0:event.key==="End"?buttons.length-1:(index+offset+buttons.length)%buttons.length;
      buttons[next]?.focus();
    }}>{tools.map(id=>
      <button key={id} data-feature={id} aria-pressed={tab===id} onClick={()=>setTab(id)}>{titles[id]?.[loc]}</button>)}</nav>
    {error&&<div className="wb-notice" role="alert">{labels[error]?.[loc]??error} <button onClick={()=>void refresh()}>{tr("重试","Retry")}</button></div>}
    {pending.length>0 && <div className="wb-operations">{pending.map(q=><div key={q.id} role="status">
      <span>{q.operation} · {labels[q.status??""]?.[loc]??(q.uncertain?tr("待核对","Unconfirmed"):tr("执行中","Running"))}</span>
      <button disabled={q.status==="cancelling"} onClick={()=>void reconcile(q)}>{q.uncertain?tr("核对","Check"):tr("取消","Cancel")}</button>
      {q.uncertain&&<button aria-label={tr("收起回执","Dismiss receipt")} onClick={()=>dismiss(q.id)}>×</button>}
    </div>)}</div>}
    <div className="wb-content">
      {/* Keep a scoped read-only file snapshot during transient device outages.
          A new user, device, conversation, or project gets an empty panel. */}
      {tab==="files"&&threadId ? <FilesPanel {...panel} key={JSON.stringify([threadId,base.projectRoot])}
        revision={snapshot?.revision} unavailable={selected?.state==="ready"?undefined:
          labels[selected?.reason??""]?.[loc]??selected?.reason??tr("文件操作暂不可用，请刷新能力。","Files unavailable. Refresh capabilities.")} /> :
        !snapshot ? !error&&<p role="status">{tr("正在读取支持的操作…","Loading available actions…")}</p> :
        tab==="overview" ? <section className="wb-overview">
          <h3>{tr("当前可用能力","Current capabilities")}</h3>
          {!threadId&&<p>{tr("可以在历史中查看或接手其他对话。使用设备工具前，请先打开对话。","Inspect or take over a conversation in History. Open a conversation to use device tools.")}</p>}
          <div className="wb-features">{snapshot.capabilities.map(f=>{
            const supported=f.state==="ready", reason=f.reason??Object.values(f.unavailable??{})[0];
            const body=<><span><strong>{titles[f.id]?.[loc]??f.id}</strong>
              <small>{labels[f.executionTarget]?.[loc]??f.executionTarget} · {f.implementation==="native"?tr("原生","Native"):tr("远舟","Yuanzhou")}</small>
              {reason&&<small>{labels[reason]?.[loc]??reason}</small>}</span>
              <span className={"wb-state"+(supported?" ready":"")}>{supported?tr("可用","Ready"):tr("未就绪","Unavailable")}</span></>;
            return tools.includes(f.id)?<button key={f.id} onClick={()=>setTab(f.id)}>{body}</button>:<div key={f.id}>{body}</div>;
          })}</div>
        </section> : selected?.state!=="ready" ?
        <div className="wb-unavailable"><h3>{titles[tab]?.[loc]}</h3><p>{labels[selected?.reason??""]?.[loc]??selected?.reason??tr("当前版本暂不支持","Unavailable on this version")}</p>
          <button className="button-secondary" onClick={()=>void refresh()}>{tr("重新检查","Check again")}</button></div> :
        <>
          {tab==="agents"&&<AgentPanel {...panel}/>}
          {tab==="receipt"&&<ReceiptPanel {...panel}/>}
          {tab==="terminal"&&<TerminalPanel {...panel}/>}
          {tab==="artifacts"&&<ArtifactPanel {...panel}/>}
          {tab==="memory"&&<MemoryPanel {...panel}/>}
          {tab==="extensions"&&<ExtensionsPanel {...panel}/>}
          {tab==="history"&&<HistoryPanel {...panel}/>}
          {tab==="computer"&&<ComputerPanel {...panel}/>}
          {tab==="schedules"&&<SchedulePanel {...panel}/>}
          {tab==="browser"&&<BrowserPanel {...panel}/>}
          {tab==="git"&&<GitPanel {...panel}/>}
        </>}
    </div>
  </aside>;
}
