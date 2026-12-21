// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkbenchProps } from "./workbench-client";
import { active, editDraft, formatInstant, frequencies, newDraft, reason, scheduleRequest, states,
  type Definition, type Draft, type Inbox, type Run } from "./schedule-client";
import { ScheduleEditor } from "./schedule-editor";
import "./schedule-panel.css";

type Props=WorkbenchProps & {available?:(family:string,action:string)=>boolean};
type Choice={def:Definition;action:"pause"|"remove"};
const started=(r:Run)=>active(r.status) && r.status!=="unknown";

export function SchedulePanel(props:Props) {
  return <Schedules key={props.threadId} {...props}/>;
}

function Schedules({threadId,client,language,projectRoot,online,openThread,available}:Props) {
  const loc=language.startsWith("en")?1:0;
  const tr=(zh:string,en:string)=>loc?en:zh;
  const [inbox,setInbox]=useState<Inbox>();
  const [view,setView]=useState<"plans"|"inbox">("plans");
  const [draft,setDraft]=useState<Draft>();
  const [choice,setChoice]=useState<Choice>();
  const [selection,setSelection]=useState<Run>();
  const [reviewing,setReviewing]=useState<string>();
  const [loading,setLoading]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [loadError,setLoadError]=useState("");
  const writing=useRef(false), generation=useRef(0), mounted=useRef(false);
  const visiblePages=useRef(1);
  const attempted=useRef(new Map<string,{digest:string;key:string}>());
  const refresh=useCallback(async(cursor?:string)=>{
    if(writing.current)return;
    const ticket=++generation.current;
    setLoading(true);
    try {
      const page=await scheduleRequest<Inbox>(client,threadId,"list",cursor?{cursor}:{});
      if(!mounted.current || ticket!==generation.current)return;
      if(!Array.isArray(page.runs)||!Array.isArray(page.definitions))throw Error("SCHEDULE_RESPONSE_INVALID");
      if (cursor) visiblePages.current++;
      // Refresh the pages already opened by the user. A new event must not
      // collapse the page containing the selected historical run.
      else for (let n=1; n<visiblePages.current && page.nextCursor; n++) {
        const next=await scheduleRequest<Inbox>(client,threadId,"list",{cursor:page.nextCursor});
        if(!mounted.current || ticket!==generation.current)return;
        if (next.nextCursor===page.nextCursor) throw Error("SCHEDULE_CURSOR_EXPIRED");
        page.runs.push(...next.runs);
        page.nextCursor=next.nextCursor;
      }
      setInbox(prev=>{
        if (cursor && prev) {
          const prior=new Set(prev.runs.map(r=>r.id));
          return {...page,runs:[...prev.runs,...page.runs.filter(r=>!prior.has(r.id))]};
        }
        return page;
      });
      setLoadError("");
    }catch(e){if(ticket===generation.current)setLoadError(reason(e,loc));}
    finally{if(ticket===generation.current)setLoading(false);}
  },[client,threadId,loc]);
  useEffect(()=>{
    mounted.current=true;
    void refresh();
    let queued:number|undefined;
    const unsubscribe=client.subscribe(event=>{
      if(!["schedule/changed","gateway/reconnected","device/status"].includes(event.method??"") || queued!==undefined)return;
      queued=window.setTimeout(()=>{queued=undefined;void refresh();},350);
    });
    return ()=>{mounted.current=false;generation.current++;window.clearTimeout(queued);unsubscribe();};
  },[client,refresh]);

  async function act(action:string,params:Record<string,unknown>) {
    if(writing.current)return;
    writing.current=true;
    generation.current++;
    setLoading(false);
    setBusy(true);
    setError("");
    const key=action+"/"+(params.id??"new");
    if(action==="run" || action==="save") {
      const digest=JSON.stringify(params),last=attempted.current.get(key);
      const requestId=last?.digest===digest ? last.key : crypto.randomUUID();
      attempted.current.set(key,{digest,key:requestId});
      params={...params,requestId};
    }
    try {
      const data=await scheduleRequest<{run?:Run;definition?:Definition}>(client,threadId,action,params);
      if(!mounted.current)return;
      attempted.current.delete(key);
      if(action==="save"){setDraft(undefined);setView("plans");}
      if(action==="run")setView("inbox");
      if(data.run)setSelection(data.run);
      setReviewing(undefined);
      setChoice(undefined);
    } catch (e) {if(mounted.current)setError(reason(e,loc));}
    finally {
      writing.current=false;
      if(mounted.current){setBusy(false);void refresh();}
    }
  }

  function edit(def?:Definition) {
    setChoice(undefined);
    setSelection(undefined);
    setReviewing(undefined);
    setError("");
    setDraft(def?editDraft(def):newDraft());
  }
  const targets=inbox?.definitions??[],runs=inbox?.runs??[];
  const outputStatus:Record<string,string>={saved:tr("已保存","Saved"),failed:tr("保存失败","Save failed"),saving:tr("保存中","Saving"),
    generating:tr("生成中","Generating"),generationFailed:tr("生成失败","Generation failed")};
  const permission:Record<string,string>={ask:tr("每次询问","Ask"),auto:tr("自动审批","Auto review"),full:tr("完全访问","Full access")};
  const command=(d:Definition)=>({id:d.id,revision:d.revision});
  const when=(d:Definition)=>d.nextAt!==undefined?formatInstant(d.nextAt,d.rule.timeZone,loc):tr("手动运行","Manual only");
  const selectTab=(next:"plans"|"inbox")=>{setView(next);setChoice(undefined);setError("");};
  return <section className="sch-panel" aria-label={tr("日程与收件箱","Schedules and inbox")}>
    {loadError && <div role="alert">{loadError}</div>}
    {error && <div role="alert">{error}</div>}
    {draft ? <ScheduleEditor initial={draft} loc={loc} client={client} threadId={threadId} online={online} busy={busy}
      directory={projectRoot} canLoadSkills={!!available?.("skills","list")}
      onBack={()=>{setDraft(undefined);setError("");}}
      onSave={(fields,cancel)=>void act("save",{...fields,running:cancel?"cancel":"keep"})}/> :
      <>
      <header className="sch-line">
        <button type="button" aria-pressed={view==="plans"} onClick={()=>selectTab("plans")}>{tr("日程","Schedules")} · {targets.length}</button>
        <button type="button" aria-pressed={view==="inbox"} onClick={()=>selectTab("inbox")}>{tr("收件箱","Inbox")}{inbox?.unread?` · ${inbox.unread}`:""}</button>
        <button type="button" className="sch-refresh" disabled={busy||loading} onClick={()=>void refresh()}>{tr("刷新","Refresh")}</button>
      </header>
      {loading && !inbox && <p role="status">{tr("正在读取日程…","Loading schedules…")}</p>}
      {!online && <p role="status">{tr("设备离线。手动运行将等待原设备重新连接。","Device offline. Manual runs will wait for the original device.")}</p>}
      {view==="plans" && <>
        <p>{tr("关闭窗口后可在托盘继续。执行需要原设备和已登录的桌面，审批仍由本人处理。","Tray mode keeps tasks running. The original device and a signed-in desktop are required. Approvals remain yours.")}</p>
        <button type="button" className="sch-primary" disabled={busy || !inbox} onClick={()=>edit()}>{tr("新建日程","New schedule")}</button>
        {inbox && !targets.length && <p>{tr("此设备暂无日程。新建后可以先手动试运行。","No schedules on this device. Start with a manual run.")}</p>}
        {targets.map(d=><article key={d.id} className="sch-card">
          <div className="sch-line"><strong>{d.name}</strong><span>{d.enabled?tr("已启用","Enabled"):tr("已暂停","Paused")}</span></div>
          <p>{frequencies[d.rule.kind]?.[loc]} · {d.rule.timeZone} · {d.model}</p>
          <p>{d.enabled?tr("下次触发 ","Next run "):""}{when(d)}</p>
          <p>{d.readOnly?tr("只读","Read only"):permission[d.permission]} · {d.directory}</p>
          {d.pausedReason && <p role="alert">{reason(d.pausedReason,loc)}</p>}
          <details><summary>{tr("任务指令","Instructions")} · V{d.revision}</summary><p className="sch-body">{d.prompt}</p></details>
          <div className="sch-line">
            <button type="button" disabled={busy} onClick={()=>void act("run",{...command(d)})}>{tr("立即运行","Run now")}</button>
            <button type="button" disabled={busy||!online && !d.enabled} onClick={()=>d.enabled?setChoice({def:d,action:"pause"}):void act("resume",command(d))}>{d.enabled?tr("暂停","Pause"):tr("启用","Enable")}</button>
            {d.threadId===threadId ? <button type="button" disabled={busy} onClick={()=>edit(d)}>{tr("编辑","Edit")}</button> :
              <button type="button" onClick={()=>openThread(d.threadId)}>{tr("打开来源对话","Open source chat")}</button>}
            <button type="button" disabled={busy} onClick={()=>setChoice({def:d,action:"remove"})}>{tr("删除","Delete")}</button>
          </div>
          {choice?.def.id===d.id && <div className="sch-confirm">
            <strong>{choice.action==="remove"?tr("删除日程并保留历史？","Delete the schedule and keep its history?"):tr("暂停定时触发？","Pause scheduled runs?")}</strong>
            <p>{tr("未派发的排队任务将取消。请选择如何处理正在执行的任务。","Queued runs will be cancelled. Choose what happens to active runs.")}</p>
            <div className="sch-line">{(["keep","cancel"] as const).map(value=><button type="button" key={value} disabled={busy}
              onClick={()=>void act(choice.action,{...command(choice.def),running:value})}>{value==="keep"?tr("保留执行","Keep active runs"):tr("一并停止","Stop active runs")}</button>)}
              <button type="button" onClick={()=>setChoice(undefined)}>{tr("返回","Back")}</button></div>
          </div>}
        </article>)}
      </>}
      {view==="inbox" && <>
        {inbox && !runs.length && <p>{tr("暂无运行记录。每次触发的结果和待处理项会显示在这里。","No run history. Results and requests for attention appear here.")}</p>}
        {runs.map(item=>{
          const execution=item.execution, chosen=selection?.id===item.id;
          return <article key={item.id} className="sch-card">
            <div className="sch-line"><strong>{item.unread?"● ":""}{item.name}</strong><span data-status={item.status}>{states[item.status]?.[loc]??item.status}</span></div>
            <p>{item.trigger==="manual"?tr("手动","Manual"):tr("定时","Scheduled")} · {formatInstant(item.dueAt,item.timeZone,loc)} · {item.timeZone}</p>
            <p>{item.deviceId} · V{item.revision}</p>
            {item.reason && <p>{reason(item.reason,loc)}</p>}
            {execution?.approval?.expiresAt && <p className="sch-warning">{tr("请在以下时间前处理 ","Respond before ")}{formatInstant(execution.approval.expiresAt,item.timeZone,loc)}</p>}
            {execution?.result && <p className="sch-body">{execution.result}</p>}
            <div className="sch-line">
              {execution?.threadId && <button type="button" onClick={()=>openThread(execution.threadId!)}>{tr("打开执行对话","Open run")}</button>}
              <button type="button" disabled={busy} onClick={()=>chosen?setSelection(undefined):void act("read",{runId:item.id})}>{chosen?tr("收起","Hide"):tr("查看详情","Details")}</button>
              {active(item.status) && <button type="button" disabled={busy || item.status==="stopping"} onClick={()=>void act("cancel",{runId:item.id})}>{tr("停止","Stop")}</button>}
              {item.status==="unknown" && <button type="button" disabled={busy || !online} onClick={()=>{setReviewing(item.id);void act("reconcile",{runId:item.id});}}>{tr("核对历史","Check history")}</button>}
            </div>
            {chosen && selection?.snapshot && <div className="sch-detail">
              <p className="sch-body">{selection.snapshot.prompt}</p>
              <p>{selection.snapshot.directory} · {selection.snapshot.model}</p>
              {item.admitted!==undefined && <p>{tr("准入时间 ","Admitted ")}{formatInstant(item.admitted,item.timeZone,loc)}</p>}
              {item.finished!==undefined && <p>{tr("结束时间 ","Finished ")}{formatInstant(item.finished,item.timeZone,loc)}</p>}
              {execution?.changedFiles?.map(file=><p key={file}>{file}</p>)}
              {execution?.outputs?.map(file=><p key={file.id}>{file.path || file.name} · {file.error || outputStatus[file.status] || file.status}</p>)}
              {item.status==="unknown" && !execution?.devicePending && <div className="sch-confirm">
                <p>{tr("请先核对对话与本机结果。确认后解除排队阻塞，不重发本次任务。","Verify the chat and device results first. Confirmation releases the queue without retrying this run.")}</p>
                {reviewing===item.id ? <button type="button" disabled={busy || !online} onClick={()=>void act("reconcile",{runId:item.id,acknowledge:true})}>{tr("确认已核对","Confirm review")}</button> :
                  <button type="button" onClick={()=>setReviewing(item.id)}>{tr("我已人工核对","I checked the results")}</button>}
              </div>}
            </div>}
          </article>;
        })}
        {inbox?.nextCursor && <button type="button" disabled={busy||loading} onClick={()=>void refresh(inbox.nextCursor!)}>{tr("加载更多记录","Load more runs")}</button>}
        {runs.some(started) && <p>{tr("运行状态会自动更新。","Run status updates automatically.")}</p>}
      </>}
      </>}
  </section>;
}
