// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {useCallback, useEffect, useRef, useState} from "react";
import type {WorkbenchProps} from "./workbench-client";
import {describeHistoryError, historyRequest, modes, selectable,
  type Link,type List,type Mode,type Observation,type Plan,type Results,type Source,type Turn} from "./history-action-client";
import "./history-action-panel.css";

export function HistoryPanel(props:WorkbenchProps){
  return <HistoryBrowser key={props.threadId} {...props}/>;
}

function HistoryBrowser({client,threadId,language,online,openThread,available}:WorkbenchProps){
  const loc=language.startsWith("en")?1:0;
  const tr=(zh:string,en:string)=>loc?en:zh;
  const [query,setQuery]=useState("");
  const [body,setBody]=useState(false);
  const [scope,setScope]=useState("all");
  const [list,setList]=useState<List>();
  const [results,setResults]=useState<Results>();
  const [links,setLinks]=useState<Link[]>([]);
  const [view,setView]=useState<Observation>();
  const [selection,choose]=useState("");
  const [plan,setPlan]=useState<Plan>();
  const [outline,setOutline]=useState("");
  const [note,setNote]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [searching,setSearching]=useState(false);
  const panel=useRef<HTMLElement>(null),sequence=useRef(0);
  const requestId=useRef("");
  const request=useCallback(<T,>(action:string,args?:Record<string,unknown>)=>historyRequest<T>(client,threadId,action,args),[client,threadId]);
  const run=useCallback(async(task:(alive:()=>boolean)=>Promise<void>)=>{
    const order=++sequence.current;
    const alive=()=>order===sequence.current;
    setBusy(true);setError("");setNote("");
    try{await task(alive);}
    catch(reason){if(alive())setError(describeHistoryError(reason,loc));}
    finally{if(alive()){setBusy(false);setSearching(false);}}
  },[loc]);

  const reload=useCallback((search="",cursor?:string)=>run(async alive=>{
    const [page,context]=await Promise.all([request<List>("list",{search,cursor}),request<{links:Link[]}>("context")]);
    if(!alive())return;
    if(!Array.isArray(page.items)||!Array.isArray(context.links)||cursor&&page.nextCursor===cursor)throw Error("HISTORY_RESPONSE_INVALID");
    setResults(undefined);
    setLinks(context.links);
    setList(previous=>{
      if(!cursor||!previous)return page;
      const seen=new Set(previous.items.map(item=>item.id));
      return {...page,items:[...previous.items,...page.items.filter(x=>!seen.has(x.id))]};
    });
  }),[request,run]);
  useEffect(()=>{
    void reload();
    return ()=>{sequence.current++;};
  },[reload]);
  useEffect(()=>{
    if(!view||plan)return;
    const target=panel.current?.querySelector<HTMLElement>(".hist-turns .selected");
    if(target)target.scrollIntoView({block:"nearest"});
  },[view,plan]);

  const search=(more=false)=>run(async alive=>{
    setSearching(true);
    const scanned=new Set<string>();
    let page:Results=more&&results?results:{items:[],total:0,scanned:0,missing:[],nextCursor:null};
    const previousCount=page.items.length;
    setResults(page);
    // Advance through empty pages. Pause after a page of matches so the
    // browser stays responsive even with thousands of archived threads.
    do{
      const cursor=page.nextCursor??undefined;
      const key=JSON.stringify(cursor);
      if(scanned.has(key))throw Error("HISTORY_CURSOR_EXPIRED");
      scanned.add(key);
      const next=await request<Results>("search",{query,scope,cursor});
      if(!alive())return;
      if(!Array.isArray(next.items)||!Array.isArray(next.missing)||next.scanned<page.scanned)throw Error("HISTORY_RESPONSE_INVALID");
      page={...next,items:[...page.items,...next.items],missing:[...page.missing,...next.missing]};
      setResults(page);
    }while(page.nextCursor && page.items.length-previousCount<32);
  });

  const observe=(sourceId:string,at?:string,version?:string,before?:string)=>run(async alive=>{
    const page=await request<Observation>("observe",{sourceId,at,version,before});
    if(!alive())return;
    if(!Array.isArray(page.turns)||page.source?.id!==sourceId||before&&page.before===before)throw Error("HISTORY_RESPONSE_INVALID");
    setView(page);
    choose(at??page.turns.findLast(selectable)?.id??"");
    setPlan(undefined);
    panel.current?.scrollIntoView({block:"start"});
  });
  const preview=(mode:Mode)=>run(async alive=>{
    if(!view||!selection)return;
    const value=await request<Plan>("preview",{mode,sourceId:view.source.id,turnId:selection,version:view.version});
    if(!alive())return;
    if(!value.token||value.mode!==mode||!value.target)throw Error("HISTORY_RESPONSE_INVALID");
    setPlan(value);
    setOutline(value.outline??"");
    requestId.current=crypto.randomUUID();
    panel.current?.scrollIntoView({block:"start"});
  });
  const apply=()=>run(async alive=>{
    if(!plan)return;
    const result=await request<{threadId:string}>("apply",{token:plan.token,requestId:requestId.current,...(plan.mode==="compact"?{outline}:{})});
    if(!alive())return;
    if(!result.threadId)throw Error("HISTORY_RESPONSE_INVALID");
    setPlan(undefined);setView(undefined);
    if(result.threadId!==threadId){
      setNote(tr("已创建独立对话，发送新消息后才使用所选背景。","Created a conversation. Send your new request to use the context."));
      openThread(result.threadId);
    }else{
      const context=await request<{links:Link[]}>("context");
      if(alive()){
        setLinks(context.links);
        setNote(tr("已添加到下一条消息。可在发送前移除。","Added to your next message. You can remove it before sending."));
      }
    }
  });
  const clear=(linkId:string)=>run(async alive=>{
    const result=await request<{links:Link[]}>("clear",{linkId});
    if(alive())setLinks(result.links);
  });
  const localState=(item:Source)=>[
    item.local?tr("本机","This device"):tr("其他设备","Other device"),
    item.archived?tr("归档","Archived"):"",
    item.waitingForApproval?tr("待原设备审批","Awaiting original device approval"):item.active?tr("运行中","Running"):"",
  ].filter(Boolean).join(" · ");
  const messages=(turn:Turn)=><>
    {!turn.messages.length&&<small>{tr("本轮无已保存的公开文本","No saved public text for this turn")}</small>}
    {turn.messages.map((message,i)=><p key={i}>
      <b>{message.role==="user"?tr("你","You"):tr("助手","Assistant")}</b>{message.text}
    </p>)}
  </>;
  const source=view?.source;
  const allowed:Mode[]=source?.local?["branch","compact","rollback"]:["handoff"];
  if(threadId)allowed.push("quote");
  const statuses:Record<string,string>={
    sent:tr("已发送","Sent"),pending:tr("下一条消息","Next message"),expired:tr("引用已失效","Expired"),
    unconfirmed:tr("待核对","Unconfirmed"),completed:tr("完成","Completed"),failed:tr("失败","Failed"),
    interrupted:tr("已中断","Interrupted"),inProgress:tr("进行中","In progress"),
  };
  const enabled=(operation:string)=>!available||available("history",operation);

  return <section className="hist-panel" data-testid="history-panel" ref={panel} aria-busy={busy}>
    {error&&<p role="alert">{error}</p>}
    {note&&<p role="status">{note}</p>}
    {busy&&<div className="hist-line" role="status">
      {searching?tr("正在检索正文…","Searching messages…"):tr("正在读取…","Working…")}
      {searching&&<button onClick={()=>{sequence.current++;setBusy(false);setSearching(false);}}>{tr("暂停","Pause")}</button>}
    </div>}
    {!online&&<p>{tr("本机设备离线。可查看历史，创建或引用需连接本机。","Device offline. You can read history. Reconnect to create or quote.")}</p>}
    {!view&&<>
      {!!links.length&&<div className="hist-context" data-testid="history-links">
        <h3>{tr("当前对话的来源","Sources for this conversation")}</h3>
        {links.map(link=><div key={link.id} className="hist-link">
          <div>
            <strong>{modes[link.mode]?.[loc]} · #{link.turnNumber}</strong>
            <small>{link.title??link.sourceId} · {link.version.slice(0,10)}</small>
            <small>{statuses[link.status]??link.status}{!link.available&&link.status!=="expired"&&tr(" · 来源失效"," · Source unavailable")}</small>
          </div>
          {["pending","expired"].includes(link.status)&&<button disabled={busy} onClick={()=>void clear(link.id)}>{tr("移除","Remove")}</button>}
        </div>)}
      </div>}
      <h3>{tr("查找对话","Find conversations")}</h3>
      <form onSubmit={e=>{e.preventDefault();if(!busy)void(body?search():reload(query));}}>
        <div className="hist-line">
          <input type="search" data-testid="history-query" aria-label={tr("查找对话","Find conversations")} value={query} disabled={busy}
            placeholder={body?tr("用户和助手的文字","User and assistant text"):tr("标题、摘要或对话 ID","Title, preview or ID")}
            onChange={e=>{setQuery(e.target.value);setResults(undefined);setList(undefined);}}/>
          <button className="button-primary" disabled={busy||body&&!query.trim()}>{tr("搜索","Search")}</button>
        </div>
        <div className="hist-line">
          {enabled("search")&&<label><input type="checkbox" checked={body} disabled={busy} data-testid="history-body"
            onChange={e=>{setBody(e.target.checked);setResults(undefined);if(!e.target.checked)void reload(query);}}/>{tr("检索正文","Search messages")}</label>}
          {body?<select aria-label={tr("检索范围","Search scope")} value={scope} disabled={busy} onChange={e=>{setScope(e.target.value);setResults(undefined);}}>
            <option value="all">{tr("含归档","Include archived")}</option>
            <option value="current">{tr("未归档","Current only")}</option>
            <option value="archived">{tr("仅归档","Archived only")}</option>
          </select>:<small>{tr("含归档和其他设备","Includes archived and other devices")}</small>}
        </div>
      </form>
      {body?<div>
        <p>{tr("只查找已保存的用户与助手文字，不检索工具输出或附件正文。","Saved user and assistant text only. Tool output and attachment contents are excluded.")}</p>
        {results&&<>
          <p role="status">{tr(`已检查 ${results.scanned} / ${results.total} 个对话，命中 ${results.items.length} 轮`,
            `Checked ${results.scanned} / ${results.total} conversations · ${results.items.length} matching turns`)}</p>
          {!!results.missing.length&&<details><summary>{tr(`${results.missing.length} 个对话无法读取`,`${results.missing.length} unreadable conversations`)}</summary>
            {results.missing.map(id=><small key={id}>{id}</small>)}</details>}
          {results.items.map(hit=><button className="hist-item" key={hit.source.id+":"+hit.turnId} disabled={busy}
            onClick={()=>void observe(hit.source.id,hit.turnId,hit.version)}>
            <strong>#{hit.turnNumber} · {hit.source.title}</strong>
            <small>{localState(hit.source)}</small>
            <span>{hit.excerpt}</span>
          </button>)}
          {results.nextCursor&&<button disabled={busy} onClick={()=>void search(true)}>{tr("继续检索","Continue search")}</button>}
        </>}
      </div>:<>
        {list?.items.map(item=><button key={item.id} className="hist-item" data-source={item.id} disabled={busy} onClick={()=>void observe(item.id)}>
          <strong>{item.title}</strong>
          <small>{localState(item)} · {item.id}</small>
        </button>)}
        {list?.nextCursor&&<button disabled={busy} onClick={()=>void reload(query,list.nextCursor!)}>{tr("显示更多","Show more")}</button>}
        {!list?.items.length&&!busy&&<p>{tr("未找到对话。","No conversations found.")}</p>}
      </>}
    </>}

    {view&&source&&<>
      <div className="hist-line">
        <button disabled={busy} onClick={()=>{setError("");if(plan)setPlan(undefined);else setView(undefined);}}>{tr("返回","Back")}</button>
        {!plan&&<button disabled={busy} onClick={()=>void observe(source.id)}>{tr("刷新最新进度","Refresh progress")}</button>}
      </div>
      <h3>{source.title}</h3>
      <small>{localState(source)}</small>
      <small>{tr("来源","Source")} · {source.id} · {source.deviceId}</small>
      <small title={plan?.version??view.version}>{tr("版本","Version")} · {(plan?.version??view.version).slice(0,16)}</small>
      {!plan?<div>
        <p>{tr("这里只读查看。执行和审批仍在原设备，选择已结束的一轮继续。","Read-only view. Actions and approvals stay on the source device. Choose a finished turn to continue.")}</p>
        <div className="hist-turns">
          {view.before&&<button disabled={busy} onClick={()=>void observe(source.id,undefined,view.version,view.before!)}>{tr("查看更早的轮次","Earlier turns")}</button>}
          {view.turns.map(turn=><article key={turn.id} className={turn.id===selection?"selected":""}>
            <label><input type="radio" name="history-turn" data-turn={turn.id} checked={turn.id===selection} disabled={busy||!selectable(turn)} onChange={()=>choose(turn.id)}/>
              <strong>#{turn.number} / {view.total}</strong>{statuses[turn.status]??turn.status}
            </label>
            {messages(turn)}
          </article>)}
          {!view.turns.length&&<p>{tr("此对话还没有保存的轮次。","No saved turns yet.")}</p>}
        </div>
        <div className="hist-line">
          {allowed.map(mode=><button key={mode} data-history={mode} disabled={busy||!online||!selection||!enabled("preview")}
            onClick={()=>void preview(mode)}>{modes[mode][loc]}</button>)}
        </div>
      </div>:<div className="hist-preview" data-testid="history-preview">
        <h3>{modes[plan.mode][loc]} · #{plan.turnNumber}</h3>
        <p>{plan.mode==="rollback"
          ?tr("所选轮次及之后的消息不会进入新对话。原对话和工作区文件保持不变。","Excludes the selected turn and later messages. Original conversation and workspace files stay unchanged.")
          :plan.mode==="quote"?tr("仅为当前对话添加这一轮的文字引用。","Adds this turn as a text quote to the current conversation.")
          :tr("创建独立对话，权限默认为每次询问。原任务继续绑定原设备。","Creates a conversation with approval required. The original task stays on its device.")}</p>
        <p>{tr(`保留 ${plan.kept} 轮，排除 ${plan.excluded} 轮`,`Keep ${plan.kept} turns · exclude ${plan.excluded}`)}</p>
        <small>{tr("目标设备","Target device")} · {plan.target.deviceId}</small>
        <small>{plan.target.project} {plan.target.directory}</small>
        {plan.mode==="compact"?<label>{tr("编辑文字摘要，只有摘要会随下一条消息发送。","Edit the extract. Only your summary accompanies the next message.")}
          <textarea data-testid="history-outline" rows={9} disabled={busy} value={outline} onChange={e=>setOutline(e.target.value)}/>
        </label>:<div className="hist-turns">{plan.turns?.map(turn=><article key={turn.id}><strong>#{turn.number}</strong>{messages(turn)}</article>)}</div>}
        <p>{tr("发送新消息时才附带以上背景。不会复制工具操作、文件、权限或审批。","Context is attached only when you send a new request. Tools, files, permissions and approvals are excluded.")}</p>
        <button className="button-primary" data-testid="history-confirm" disabled={busy||!online||!enabled("apply")||plan.mode==="compact"&&!outline.trim()} onClick={()=>void apply()}>
          {plan.mode==="quote"?tr("确认引用","Confirm quote"):tr("确认创建独立对话","Create new conversation")}
        </button>
      </div>}
    </>}
  </section>;
}
