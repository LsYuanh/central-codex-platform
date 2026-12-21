// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ApprovalRequest, ThreadSummary } from "./gateway-ui-events";
import type { useThreadSidebar } from "./useThreadSidebar";
import { actionFor, attentionTargets, bindings, commandIds, commandMatch, commands, nextAttention, nextChat, printable, shortcut, type CommandId } from "./desktop-shortcuts";
import { CommandPreferences, useCommandPreferences } from "./CommandPreferences";
import { taskLabels, useTaskNotices, type TaskNotice } from "./desktop-notifications";
import "./desktop-commands.css";
export { notifyTask } from "./desktop-notifications";

type Props={
  scope:string;language:string;threadId?:string;threads:ThreadSummary[];title:(item:ThreadSummary)=>string;
  pages:Pick<ReturnType<typeof useThreadSidebar>,"hasMore"|"loading"|"searching"|"stop"|"refresh"|"error">;
  approvals:ApprovalRequest[];uncertain:ReadonlyMap<string,{id:string}>;running:ReadonlySet<string>;
  online:boolean;conversation:boolean;busy:boolean;canNew:boolean;canStop:boolean;canRetry:boolean;
  onNew:()=>void;onThread:(id:string)=>Promise<void>;onSettings:(part:"connection"|"skills"|"conversations"|"updates")=>void;
  onStop:()=>void;onRetry:()=>void;onSidebar:(open?:boolean)=>void;onWorkbench?:(feature?:string)=>void;
};
type Tab="actions"|"chats"|"tasks"|"keys"|"find";
const pageSize=40;
type Row={id:string;name:string;detail?:string;shortcut?:string;blocked?:boolean;unread?:boolean;run:()=>void};
const events=new EventTarget();
type NoticeTarget={threadId:string;turnId?:string;approvalId?:ApprovalRequest["id"]};
export function openTaskNotice(target:NoticeTarget){
  events.dispatchEvent(new CustomEvent("target",{detail:target}));
}
const mac=/Mac|iPhone|iPad/.test(navigator.platform);
const afterPaint=()=>new Promise<void>(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done())));
function focus(item?:HTMLElement|null) {
  if(!item)return;
  if(!item.matches("button,input,[contenteditable=true],[tabindex]"))item.tabIndex=-1;
  item.focus({preventScroll:true});
  item.scrollIntoView({block:"nearest"});
}
export function CommandMenuButton({language}:{language:string}){
  const english=language.startsWith("en");
  const [{count,keyLabel,expanded},setIndicator]=useState({count:0,keyLabel:printable("Mod+K",mac),expanded:false});
  useEffect(()=>{
    const receive=(event:Event)=>setIndicator((event as CustomEvent).detail);
    events.addEventListener("count",receive);events.dispatchEvent(new Event("read"));
    return ()=>events.removeEventListener("count",receive);
  },[]);
  const label=english?"Commands and notifications":"命令与通知";
  return <button className="command-trigger" data-testid="command-menu" type="button" aria-haspopup="dialog" aria-expanded={expanded}
    aria-label={label+(count?english?", "+count+" unread":"，"+count+" 条未读":"")} title={label+" · "+keyLabel}
    onClick={()=>events.dispatchEvent(new Event("show"))}>
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="2" y="5" width="20" height="14" rx="3"/><path d="M6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M9 15.5h6"/>
    </svg>
    <kbd>{keyLabel}</kbd>
    {count>0&&<span aria-hidden="true">{count}</span>}
  </button>;
}

export function DesktopCommands(props:Props){
  const en=props.language.startsWith("en");
  const tr=(zh:string,english:string)=>en?english:zh;
  const latest=useRef(props);latest.current=props;
  const preferences=useCommandPreferences(props.scope,mac);
  const {prefs,save}=preferences;
  const dialog=useRef<HTMLDialogElement>(null);
  const search=useRef<HTMLInputElement>(null);
  const [tab,setTab]=useState<Tab>();
  const [filter,setFilter]=useState("");
  const [selected,setSelected]=useState(0);
  const [selectedChat,setSelectedChat]=useState<string>();
  const scanning=useRef(false);
  const {pages}=props;
  const [hint,setHint]=useState("");
  const [hidden,setHidden]=useState(false);
  const [matches,setMatches]=useState<HTMLElement[]>([]);
  const tasks=useTaskNotices({...props,english:en,notify:prefs.notify,open:item=>void go(item.threadId,item)});
  const tabs:[Tab,string][]=[["actions",tr("命令","Commands")],["chats",tr("对话","Chats")],["tasks",tr("任务与通知","Tasks")],["keys",tr("快捷键与偏好","Shortcuts & preferences")]];
  if(props.conversation)tabs.push(["find",tr("查找","Find")]);
  const available=props.online&&!props.busy;
  const threads=props.threads;
  const attention=attentionTargets(tasks.pending.values(),tasks.items);
  const work=["workbench","terminal","git","agents","files","schedules","browser","computer","history","receipt","artifacts","extensions"];
  const blocked=(id:CommandId)=>{
    if(work.includes(id))return !props.conversation||!props.onWorkbench;
    switch(id){
      case "new":return !props.canNew||props.busy;
      case "next":case "previous":return !available||!threads.length;
      case "attention":return !available||!attention.size;
      case "stop":return !available||!props.canStop||!props.conversation;
      case "retry":return !available||!props.canRetry||!props.conversation;
      case "approval":return !available||!props.approvals.length;
      case "find":case "search":case "messages":case "focus":return !props.conversation;
      case "markRead":return !tasks.unread;
      default:return false;
    }
  };
  function show(next:Tab){
    if(!dialog.current||document.querySelector("dialog[open]:not(.command-dialog)"))return;
    stopOwnSearch();
    setFilter("");setSelected(0);setSelectedChat(undefined);setTab(next);
    if(next==="find")setMatches(Array.from(document.querySelectorAll<HTMLElement>(".message-list .chat-bubble")));
    if(!dialog.current.open)dialog.current.showModal();
    requestAnimationFrame(()=>(search.current??dialog.current?.querySelector<HTMLInputElement>("input[type=search]"))?.focus());
  }
  // A sidebar search may already be in progress. Closing this dialog must
  // stop only a search it initiated, leaving the loaded pages and draft intact.
  function stopOwnSearch(){
    if(scanning.current){pages.stop();scanning.current=false;}
  }
  async function scan(){
    if(pages.loading||!props.online||!pages.hasMore)return;
    scanning.current=true;
    search.current?.focus();
    try{await pages.refresh("search");}finally{scanning.current=false;}
  }
  function close(){
    stopOwnSearch();
    dialog.current?.close();
    setTab(undefined);setFilter("");setMatches([]);setSelectedChat(undefined);
  }
  async function go(threadId:string,item?:TaskNotice){
    if(!available||document.querySelector("dialog[open]:not(.command-dialog)")){
      setHint(tr("请先完成当前操作或恢复连接，再从任务面板打开对话。","Finish the current action or reconnect, then open the chat from Tasks."));return;
    }
    if(item&&!tasks.valid(item))return;
    close();
    await props.onThread(threadId);
    await afterPaint();
    if(!dialog.current||latest.current.threadId!==threadId||!latest.current.conversation||document.querySelector("dialog[open]"))return;
    if(item&&!tasks.valid(item))return;
    if(item)tasks.mark(item.id);
    const target=item?.turnId ? Array.from(document.querySelectorAll<HTMLElement>(".message-list [data-turn-id]")).find(el=>el.dataset.turnId===item.turnId)
      :item?.kind==="approval"?document.querySelector<HTMLElement>(".approval-card, .user-input-questions")
      :item?.kind==="uncertain"?document.querySelector<HTMLElement>(".attachment-error-text")
      :document.querySelector<HTMLElement>(".message-list");
    focus(target);
    if(!target&&item)setHint(tr("已打开原对话，原任务当前不可见。请检查历史。","Chat opened. Check history for the original task."));
  }
  function act(id:CommandId){
    if(blocked(id))return;
    if(id==="palette"||id==="keys"||id==="activity"||id==="find"||id==="chats"){
      show(id==="palette"?"actions":id==="activity"?"tasks":id);return;
    }
    close();
    if(work.includes(id)){props.onWorkbench?.(id==="workbench"?undefined:id);return;}
    switch(id){
      case "new":props.onNew();break;
      case "settings":props.onSettings("connection");break;
      case "archive":props.onSettings("conversations");break;
      case "updates":case "skills":props.onSettings(id);break;
      case "stop":props.onStop();break;
      case "retry":props.onRetry();break;
      case "sidebar":
        if(matchMedia("(max-width:959px)").matches)props.onSidebar();else setHidden(previous=>!previous);
        break;
      case "focus":focus(document.querySelector(".composer-editor"));break;
      case "messages":focus(document.querySelector(".message-list"));break;
      case "search":
        setHidden(false);props.onSidebar(true);
        void afterPaint().then(()=>focus(document.querySelector(".thread-search input")));
        break;
      case "approval":{
        const request=props.approvals[0];
        if(request.threadId)void go(request.threadId,tasks.items.find(n=>n.threadId===request.threadId&&n.kind==="approval"));
        else focus(document.querySelector(".approval-card, .user-input-questions"));
        break;
      }
      case "markRead":tasks.mark();break;
      case "attention":{
        const target=nextAttention(threads.map(row=>row.id),props.threadId,attention);
        if(target)void go(target.threadId,target);
        break;
      }
      case "previous":case "next":{
        const target=nextChat(threads.map(row=>row.id),props.threadId,id==="previous"?-1:1);
        if(target)void go(target);
        break;
      }
      case "reset":case "larger":case "smaller":
        save({...prefs,font:id==="reset"?14:Math.max(11,Math.min(30,prefs.font+(id==="larger"?1:-1)))});
        break;
    }
  }
  const listen=useRef<(event:KeyboardEvent)=>void>(()=>{});
  const selectNotice=useRef<(target:NoticeTarget)=>void>(()=>{});
  selectNotice.current=target=>{
    if(target.approvalId!==undefined&&!props.approvals.some(row=>row.id===target.approvalId&&row.threadId===target.threadId))return;
    const notice=tasks.items.find(row=>row.threadId===target.threadId&&(target.turnId?row.turnId===target.turnId:row.kind==="approval"));
    void go(target.threadId,notice);
  };
  listen.current=event=>{
    if(event.repeat||document.querySelector("dialog[open]")||event.target instanceof Element&&event.target.closest(".xterm,input[type=password],[role=dialog],[role=menu]"))return;
    const key=shortcut(event,mac);
    if(!key)return;
    const digit=key.match(/^Mod\+([1-9])$/);
    if(digit&&available){
      const thread=threads[Number(digit[1])-1];
      if(thread){event.preventDefault();void go(thread.id);}
      return;
    }
    const id=actionFor(key,prefs,mac);
    if(id&&!blocked(id)){event.preventDefault();act(id);}
  };
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>listen.current(event);
    const select=(event:Event)=>selectNotice.current((event as CustomEvent<NoticeTarget>).detail);
    const open=()=>show("actions");
    window.addEventListener("keydown",key);
    events.addEventListener("show",open);
    events.addEventListener("target",select);
    return ()=>{window.removeEventListener("keydown",key);events.removeEventListener("show",open);events.removeEventListener("target",select);};
  },[]);
  const keyLabel=printable(bindings("palette",prefs,mac)[0]??"Mod+K",mac);
  useEffect(()=>{
    const report=()=>events.dispatchEvent(new CustomEvent("count",{detail:{count:tasks.unread,keyLabel,expanded:!!tab}}));
    report();events.addEventListener("read",report);
    return ()=>events.removeEventListener("read",report);
  },[tasks.unread,keyLabel,tab]);
  useEffect(()=>{
    document.documentElement.toggleAttribute("data-hide-sidebar",hidden&&props.conversation);
    return ()=>document.documentElement.removeAttribute("data-hide-sidebar");
  },[hidden,props.conversation]);
  useEffect(()=>{
    if(!hint)return;
    const timer=setTimeout(()=>setHint(""),5500);
    return ()=>clearTimeout(timer);
  },[hint]);
  const rows:Row[]=[];
  if(tab==="actions"){
    for(const id of commandIds){
      if(id==="palette"||!commandMatch(filter,commands[id].zh,commands[id].en))continue;
      const key=bindings(id,prefs,mac)[0];
      rows.push({id,name:commands[id][en?"en":"zh"],shortcut:key?printable(key,mac):undefined,blocked:blocked(id),run:()=>act(id)});
    }
  }
  if(tab==="actions"||tab==="chats"){
    const approvals=new Set(props.approvals.map(item=>item.threadId));
    for(const [index,row] of (filter||tab==="chats"?threads:threads.slice(0,9)).entries()){
      const name=props.title(row);
      const status=approvals.has(row.id)?tr("待确认","Needs approval"):props.uncertain.has(row.id)?tr("待核对","Needs review"):
        props.running.has(row.id)?tr("运行中","Running"):"";
      const current=row.id===props.threadId?tr("当前","Current"):"";
      const project=row.clientProject?.name??"";
      const detail=[current,status,project,row.id].filter(Boolean).join(" · ");
      if(commandMatch(filter,name,row.id,row.preview??"",project,status,current))rows.push({id:"chat-"+row.id,name,detail,
        shortcut:index<9?printable("Mod+"+(index+1),mac):undefined,blocked:!available,run:()=>void go(row.id)});
    }
  }
  if(tab==="tasks"){
    const names=new Map(threads.map(row=>[row.id,props.title(row)]));
    for(const item of tasks.items){
      const name=names.get(item.threadId)??item.threadId;
      const detail=taskLabels[item.kind][en?1:0];
      if(commandMatch(filter,name,item.threadId,item.turnId??"",detail))rows.push({id:item.id,name,unread:!item.read,
        detail:detail+(item.at?" · "+new Date(item.at).toLocaleTimeString(props.language):""),blocked:!available,run:()=>void go(item.threadId,item)});
    }
  }
  if(tab==="find"&&filter)matches.forEach((node,index)=>{
    const content=node.textContent??"";
    const match=content.toLowerCase().indexOf(filter.toLowerCase());
    if(match>=0&&node.isConnected)rows.push({id:"match-"+index,name:content.slice(Math.max(0,match-28),match+96),run:()=>{close();focus(node);}});
  });
  // Keep the keyboard selection on its original chat during live reordering.
  const fixed=selectedChat?rows.findIndex(row=>row.id===selectedChat):-1;
  const index=fixed>=0?fixed:Math.min(selected,rows.length-1);
  const start=Math.floor(Math.max(0,index)/pageSize)*pageSize;
  const showSearch=tab==="chats"||tab==="actions"&&!!filter.trim();
  function select(next:number){
    setSelected(next);
    setSelectedChat(rows[next]?.id.startsWith("chat-")?rows[next].id:undefined);
  }
  useEffect(()=>{
    if(tab&&index>=0)document.getElementById("command-option-"+index)?.scrollIntoView({block:"nearest"});
  },[index,tab,filter]);
  return createPortal(<>
    {hint&&<div className="command-toast" role="status">{hint}</div>}
    <dialog ref={dialog} className="command-dialog" aria-label={tr("命令与通知","Commands and notifications")} onCancel={event=>{event.preventDefault();close();}}>
      {tab&&<>
        <div className="command-sections">
          {tabs.map(([id,title])=><button key={id} type="button" aria-pressed={tab===id} onClick={()=>show(id)}>{id==="keys"?
            <><span className="command-full">{title}</span><span className="command-short">{tr("快捷键","Shortcuts")}</span></>:title}
            {id==="tasks"&&tasks.unread?" · "+tasks.unread:""}</button>)}
          <button className="command-close" aria-label={tr("关闭","Close")} type="button" onClick={close}>×</button>
        </div>
        {tab==="keys"?<CommandPreferences {...preferences} english={en} mac={mac} permission={tasks.permission} setPermission={tasks.setPermission}/>:<>
          <input ref={search} type="text" role="combobox" aria-expanded="true" aria-controls="command-items" aria-autocomplete="list"
            aria-label={tr("搜索面板","Search menu")} aria-activedescendant={index>=0?"command-option-"+index:undefined}
            placeholder={tab==="chats"?tr("搜索标题、摘要、项目或对话 ID","Find title, preview, project or chat ID"):tab==="tasks"?tr("搜索任务或回合 ID","Find a task or turn ID"):tab==="find"?tr("查找已显示的消息","Find visible messages"):tr("搜索命令或已加载的对话","Find commands or loaded chats")}
            value={filter} onChange={event=>{setFilter(event.target.value);setSelected(0);setSelectedChat(undefined);}}
            onKeyDown={event=>{
              if(event.nativeEvent.isComposing||event.keyCode===229)return;
              if(event.key==="Enter"){
                event.preventDefault();
                if(event.repeat)return;
                if(showSearch&&(event.ctrlKey||event.metaKey)){void scan();return;}
                if(rows[index]&&!rows[index].blocked)rows[index].run();
              }
              if(rows.length&&(event.key==="PageDown"||event.key==="PageUp")){
                event.preventDefault();
                select(Math.max(0,Math.min(rows.length-1,index+(event.key==="PageDown"?pageSize:-pageSize))));
              }
              if(rows.length&&["ArrowDown","ArrowUp"].includes(event.key)){
                event.preventDefault();select((index+(event.key==="ArrowDown"?1:-1)+rows.length)%rows.length);
              }
            }}/>
          {showSearch&&<div className="command-task-head command-scope">
            <span>{pages.hasMore?tr(`已加载 ${threads.length} 条对话`,`${threads.length} chats loaded`):tr(`全部 ${threads.length} 条对话`,`All ${threads.length} chats`)}</span>
            {tab==="chats"&&props.onWorkbench&&props.conversation&&<button type="button" onClick={()=>act("history")}>{tr("历史与正文搜索","History & message search")}</button>}
            {pages.hasMore&&<button type="button" disabled={!props.online||pages.loading&&!pages.searching}
              onClick={()=>pages.searching?pages.stop():void scan()}>
              {pages.searching?tr("停止搜索","Stop search"):tr("搜索全部对话","Search all chats")}
              {!pages.searching&&<kbd>{mac?"⌘":"Ctrl"}+Enter</kbd>}
            </button>}
            {pages.error&&<><span role="alert">{pages.error}</span><button type="button" disabled={pages.loading||!props.online}
              onClick={()=>void pages.refresh()}>{tr("刷新列表","Refresh list")}</button></>}
          </div>}
          {tab==="tasks"&&<div className="command-task-head">
            <span>{tr("当前会话中的任务","Tasks in this session")}</span>
            <button type="button" disabled={!tasks.unread} onClick={()=>tasks.mark()}>{tr("全部标为已读","Mark all read")}</button>
          </div>}
          <div id="command-items" role="listbox" aria-label={tr("结果","Results")}>
            {rows.slice(start,start+pageSize).map((item,offset)=><div role="option" key={item.id} id={"command-option-"+(start+offset)} aria-selected={start+offset===index} aria-disabled={!!item.blocked}
              aria-posinset={start+offset+1} aria-setsize={rows.length} className={item.id.startsWith("chat-")?"command-chat":undefined} title={item.detail}
              onMouseDown={event=>event.preventDefault()} onClick={()=>{if(!item.blocked)item.run();}}>
              <div>{item.unread&&<span className="command-dot" aria-label={tr("未读","Unread")}/>}<span>{item.name}</span>{item.detail&&<small>{item.detail}</small>}</div>
              {item.shortcut&&<kbd>{item.shortcut}</kbd>}
            </div>)}
          </div>
          <div className="command-count">
            <span role="status">{rows.length?rows.length>pageSize?`${start+1}–${Math.min(start+pageSize,rows.length)} / ${rows.length}`:
              tr(rows.length+" 项 · ↑↓ 选择，Enter 打开",rows.length+(rows.length===1?" item":" items")+" · ↑↓ to select, Enter to open"):
              showSearch&&pages.hasMore?tr("已加载的对话中没有匹配项","No matches in loaded chats"):tr("没有匹配项","No matches")}</span>
            {rows.length>pageSize&&<div>
              <button type="button" disabled={!start} onClick={()=>{select(start-pageSize);search.current?.focus();}}>{tr("上一页","Previous")}</button>
              <button type="button" disabled={start+pageSize>=rows.length} onClick={()=>{select(start+pageSize);search.current?.focus();}}>{tr("下一页","Next")}</button>
            </div>}
          </div>
        </>}
      </>}
    </dialog>
  </>,document.body);
}
