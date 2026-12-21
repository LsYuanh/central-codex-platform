// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import type { ApprovalRequest } from "./gateway-ui-events";
import { invoke } from "./native-invoke";

type FinishedTask={threadId:string;turnId:string;status:string};
type NoticeKind="completed"|"failed"|"stopped"|"approval"|"uncertain"|"running";
export type TaskNotice={id:string;threadId:string;turnId?:string;kind:NoticeKind;at:number;read:boolean};
const subscribers=new Set<(task:FinishedTask)=>void>();
export function notifyTask(task:FinishedTask) {
  if(task.threadId&&task.turnId)for(const receive of subscribers)receive(task);
}
export const taskLabels:Record<NoticeKind,[string,string]>={
  completed:["任务已完成","Task completed"],failed:["任务失败","Task failed"],stopped:["任务已停止","Task stopped"],
  approval:["有请求等待确认","A request needs your attention"],uncertain:["提交结果待核对","Submission needs review"],running:["任务运行中","Task running"],
};
export type PermissionStatus=NotificationPermission|"unavailable"|"error";
export function currentPermission():PermissionStatus {
  try{return typeof Notification==="function"?Notification.permission:"unavailable";}catch{return "unavailable";}
}
export async function requestNotifications():Promise<PermissionStatus>{
  const state=currentPermission();
  if(state!=="default")return state;
  let timer=0;
  try {
    return await Promise.race([
      Notification.requestPermission(),
      new Promise<"error">(resolve=>{timer=window.setTimeout(()=>resolve("error"),15000);}),
    ]);
  }catch{return "error";}
  finally{window.clearTimeout(timer);}
}

type Sources={
  english:boolean;notify:boolean;threadId?:string;conversation:boolean;running:ReadonlySet<string>;
  approvals:readonly ApprovalRequest[];uncertain:ReadonlyMap<string,{id:string}>;
  open:(item:TaskNotice)=>void;
};
function pending(source:Sources){
  const active=new Map<string,TaskNotice>();
  const add=(kind:NoticeKind,threadId:string,requestId:string|number)=>{
    const id=JSON.stringify([kind,threadId,requestId]);
    active.set(id,{id,kind,threadId,at:Date.now(),read:false});
  };
  for(const request of source.approvals)if(request.threadId)add("approval",request.threadId,request.id);
  for(const [threadId,item] of source.uncertain)add("uncertain",threadId,item.id);
  return active;
}

// The activity list is scoped to the mounted account. OS notifications carry
// generic text only. Clicks route to the original task and never approve it.
export function useTaskNotices(source:Sources){
  const latest=useRef(source);
  latest.current=source;
  const alive=useRef(false);
  const seen=useRef(new Set<string>());
  const native=useRef(new Map<string,Notification>());
  const [history,setHistory]=useState<TaskNotice[]>([]);
  const [permission,setPermission]=useState(currentPermission);
  const valid=(item:TaskNotice)=>!["approval","uncertain"].includes(item.kind)||pending(latest.current).has(item.id);
  function dismiss(id:string){
    const entry=native.current.get(id);
    if(!entry)return;
    entry.onclick=null;
    entry.close();
    native.current.delete(id);
  }
  function mark(id?:string){
    setHistory(old=>old.map(item=>!id||item.id===id?{...item,read:true}:item));
    for(const key of native.current.keys())if(!id||key===id)dismiss(key);
  }
  function record(item:TaskNotice){
    if(!alive.current||seen.current.has(item.id))return;
    seen.current.add(item.id);
    if(seen.current.size>1000)seen.current.delete(seen.current.values().next().value!);
    const current=latest.current;
    const focused=current.conversation&&current.threadId===item.threadId&&document.hasFocus()&&!document.hidden;
    const visible={...item,read:focused&&item.kind!=="approval"&&item.kind!=="uncertain"};
    setHistory(old=>[visible,...old].filter((row,i)=>i<200||row.kind==="approval"||row.kind==="uncertain"));
    if(focused||!current.notify||currentPermission()!=="granted")return;
    try{
      const alert=new Notification(current.english?"Yuanzhou":"远舟",{
        body:taskLabels[item.kind][current.english?1:0],
        tag:crypto.randomUUID(),silent:true,
      });
      native.current.set(item.id,alert);
      alert.onerror=()=>{if(alive.current)setPermission("error");};
      alert.onclose=()=>{native.current.delete(item.id);};
      alert.onclick=async event=>{
        event.preventDefault();
        if(!alive.current||!valid(item)||!latest.current.notify)return;
        try {
          if(isTauri())await invoke("reveal_main_window");else window.focus();
        }catch{window.focus();}
        if(alive.current&&valid(item)&&latest.current.notify)latest.current.open(item);
      };
    }catch{setPermission("error");}
  }
  useEffect(()=>{
    alive.current=true;
    const receive=(task:FinishedTask)=>{
      const kind=task.status==="completed"?"completed":/cancel|interrupt|stop/.test(task.status)?"stopped":"failed";
      record({...task,id:JSON.stringify(["turn",task.threadId,task.turnId]),kind,at:Date.now(),read:false});
    };
    const check=()=>setPermission(currentPermission());
    subscribers.add(receive);window.addEventListener("focus",check);
    return ()=>{
      alive.current=false;subscribers.delete(receive);window.removeEventListener("focus",check);
      for(const key of native.current.keys())dismiss(key);
    };
  },[]);
  useEffect(()=>{
    if(!source.notify||permission==="denied"||permission==="unavailable") {
      for(const key of native.current.keys())dismiss(key);
    }
  },[source.notify,permission]);
  useEffect(()=>{
    const attention=pending(source);
    for(const row of history)if(!valid(row)){
      dismiss(row.id);
      seen.current.delete(row.id);
    }
    setHistory(old=>old.filter(valid));
    for(const row of attention.values())record(row);
  },[source.approvals,source.uncertain]);
  const running:TaskNotice[]=Array.from(source.running,threadId=>({threadId,id:"running-"+threadId,kind:"running" as const,read:true,at:0}));
  return {items:[...history,...running],pending:pending(source),unread:history.filter(item=>!item.read).length,permission,setPermission,mark,valid};
}
