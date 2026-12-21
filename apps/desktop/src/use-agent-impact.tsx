// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useCallback, useEffect, useRef, useState } from "react";
import type { RpcClient } from "./platform-gateway-client";
type Prompt = { operation: "archive" | "restore" | "delete"; names:string[]; decide:(answer:boolean)=>void };
const record = (v:unknown) => v && typeof v==="object" ? v as Record<string,unknown> : {};

export function useAgentImpact(enabled:boolean,english:boolean) {
  const [prompt,setPrompt] = useState<Prompt>();
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const d=ref.current;
    if (!prompt || !d) return;
    if (!d.open) d.showModal();
    return ()=>{ d.close(); prompt.decide(false); };
  },[prompt]);
  const check = useCallback(async(client:RpcClient,threadId:string,operation:Prompt["operation"])=>{
    if (!enabled) return undefined;
    const result=record((await client.request("agent/action",{threadId,action:"list"})).result);
    if (!Array.isArray(result.descendants) || !result.descendants.every(id=>typeof id==="string"))
      throw Error(english?"Could not verify affected conversations.":"暂时无法核对受影响的对话。");
    const ids=result.descendants as string[];
    if (!ids.length) return [];
    const rows=Array.isArray(result.records)?result.records.map(record):[];
    const names=ids.map(id=>{
      const row=rows.find(x=>x.threadId===id);
      return row ? [row.role,row.task,"("+id+")"].filter(Boolean).join(" · ") : id;
    });
    const accept=await new Promise<boolean>(decide=>setPrompt({operation,names,decide}));
    setPrompt(undefined);
    if (!accept) return null;
    return ids;
  },[enabled,english]);
  const title = prompt && ({
    delete:english?"Delete only the parent conversation?":"仅删除父对话？",
    archive:english?"Archive only this conversation?":"仅归档此对话？",
    restore:english?"Restore only this conversation?":"仅还原此对话？"
  })[prompt.operation];
  const dialog=prompt && <dialog ref={ref} className="wb-impact" aria-labelledby="wb-impact-title" onCancel={event=>{event.preventDefault();prompt.decide(false);}}>
    <h3 id="wb-impact-title">{title}</h3>
    <p>{prompt.operation==="delete"
      ? english?"These child conversations will remain, with their existing permission limits. The parent link will be removed.":"以下子对话会保留原权限上限，解除与父对话的关联。"
      : english?"These child conversations will keep their current state.":"以下子对话将保留当前状态。"}</p>
    <ul>{prompt.names.map(name=><li key={name}>{name}</li>)}</ul>
    <footer><button type="button" autoFocus onClick={()=>prompt.decide(false)}>{english?"Cancel":"取消"}</button>
      <button type="button" className="button-primary" onClick={()=>prompt.decide(true)}>{english?"Continue":"继续"}</button></footer>
  </dialog>;
  return {check,dialog};
}
