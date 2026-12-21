// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {useEffect,useState} from "react";
import type {RpcClient} from "./platform-gateway-client";

type Failure={event:string;code:string;after:boolean};

// Keep warnings visible outside the extensions tab. Never persist the prompt,
// script output or the content of an operation in the notification.
export function HookWarning({client,threadId,language}:{client:RpcClient;threadId?:string;language:string}){
  const [failures,setFailures]=useState<Map<string,Failure>>(new Map());
  useEffect(()=>client.subscribe(message=>{
    if(message.method!=="hook/result")return;
    const p=message.params as Record<string,unknown>|undefined;
    if(p?.accepted!==false||typeof p.threadId!=="string"||typeof p.errorCode!=="string")return;
    const id=p.threadId;
    const event=String(p.event);
    if(!["SessionStart","UserPromptSubmit","PreToolUse","PostToolUse","Stop"].includes(event))return;
    const failure={event,code:/^[A-Z_0-9]+$/.test(p.errorCode)?p.errorCode:"HOOK_FAILED",after:p.afterEffect===true};
    setFailures(old=>new Map(old).set(id,failure));
  }),[client]);
  const active=threadId&&failures.get(threadId);
  if(!active)return null;
  const tr=(zh:string,en:string)=>language==="en"?en:zh;
  return <div className="hook-warning" role="alert" data-testid="hook-warning">
    <span><strong>{active.event} · {active.code}</strong>{" "}
      {active.after?tr("操作后的钩子未完成。请核对原操作结果，避免重复执行。","A follow-up hook failed. Check the original result before repeating the action."):
        tr("扩展已阻止本次操作。请在工作台的扩展页核对已启用的钩子。","A hook blocked the action. Check enabled hooks in Workbench under Extensions.")}</span>
    <button type="button" aria-label={tr("关闭钩子提示","Dismiss hook warning")} onClick={()=>setFailures(old=>{
      const next=new Map(old);next.delete(threadId);return next;
    })}>×</button>
  </div>;
}
