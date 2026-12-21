// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {useEffect,useRef,useState} from "react";
import type {WorkbenchProps} from "./workbench-client";
import "./extensions-panel.css";

type Scope="personal"|"project";
type Note={id:string;text:string;scope:Scope;source?:string;updatedAt:string};
type View={revision:number;enabled:boolean;temporary:boolean;temporaryByDefault:boolean;notes:Note[];projectName?:string};

export function MemoryPanel({client,language,threadId,openThread}:WorkbenchProps){
  const tr=(zh:string,en:string)=>language==="en"?en:zh;
  const [view,setView]=useState<View>(),[error,setError]=useState(""),[message,setMessage]=useState("");
  const [busy,setBusy]=useState(false),[scope,setScope]=useState<Scope>("personal");
  const [edit,setEdit]=useState<Note>(),[text,setText]=useState("");
  const [confirm,setConfirm]=useState<{id?:string;scope?:Scope|"all"}>();
  const token=useRef(0);
  const reset=()=>{setEdit(undefined);setText("");setConfirm(undefined);};
  const read=async(action="list",p:Record<string,unknown>={})=>{
    const id=++token.current;
    setBusy(true);setError("");setMessage("");
    try{
      const response=await client.request("memory/action",{action,threadId,revision:view?.revision,...p});
      if(token.current!==id)return;
      const current=response.result as View;
      if(!Array.isArray(current?.notes)||!Number.isSafeInteger(current.revision))throw Error("MEMORY_INVALID");
      setView(current);reset();
      if(action!=="list")setMessage(tr("已更新，下一次发送生效。","Updated for future messages."));
    }catch(e){
      if(token.current===id)setError(e instanceof Error?e.message:String(e));
    }finally{if(token.current===id)setBusy(false);}
  };
  useEffect(()=>{
    void read();
    const stop=client.subscribe(event=>{
      if(event.method==="memory/changed"||event.method==="gateway/disconnected"){
        token.current++;setView(undefined);setBusy(false);reset();
        setError(tr("记忆或连接已变化，请重新读取。","Memory or connection changed. Reload before continuing."));
      }
    });
    return ()=>{stop();token.current++;};
  },[client,threadId]);
  const name=(s:Scope)=>s==="project"?tr("当前项目","Current project"):tr("个人","Personal");
  return <section className="wb-files ext-panel">
    <div className="wb-row"><h3>{tr("偏好与记忆","Preferences & memory")}</h3>
      <button disabled={busy} onClick={()=>void read()}>{tr("刷新","Refresh")}</button></div>
    <p>{tr("这里只保存你明确填写的笔记。个人笔记适用于同账号，项目笔记仅用于当前设备上绑定的项目。",
      "Only notes you add here are saved. Personal notes follow your account. Project notes are scoped to this project and device.")}</p>
    {error&&<p role="alert">{error}</p>}{(message||busy)&&<p role="status">{busy?tr("正在处理…","Working…"):message}</p>}
    {view&&<>
      <fieldset disabled={busy||!!confirm}>
        <label className="wb-row"><input type="checkbox" data-memory-enabled checked={view.enabled} onChange={e=>void read("settings",{enabled:e.target.checked,temporaryByDefault:view.temporaryByDefault})}/>
          {tr("在新消息中使用记忆","Include memory in new messages")}</label>
        <label className="wb-row"><input type="checkbox" checked={view.temporaryByDefault} onChange={e=>void read("settings",{enabled:view.enabled,temporaryByDefault:e.target.checked})}/>
          {tr("未单独设置的对话默认跳过记忆","Skip memory unless set for a conversation")}</label>
        {threadId&&<label className="wb-row"><input type="checkbox" data-memory-temporary checked={view.temporary} onChange={e=>void read("temporary",{temporary:e.target.checked})}/>
          {tr("本对话临时跳过记忆","Skip memory for this conversation")}</label>}
      </fieldset>
      <small>{tr("临时模式不向后续请求附加笔记，也不写入新笔记。关闭或清除不会删除原聊天、已发给模型的上下文与备份。",
        "Temporary mode omits notes and prevents new saves. Disabling or clearing notes leaves existing chats, sent context and backups intact.")}</small>
      <fieldset disabled={view.temporary||busy||!!confirm}>
        <div className="wb-row">
          <select aria-label={tr("笔记范围","Note scope")} disabled={!!edit} value={scope} onChange={e=>setScope(e.target.value as Scope)}>
            <option value="personal">{name("personal")}</option>{view.projectName&&<option value="project">{name("project")} · {view.projectName}</option>}
          </select>
        </div>
        <textarea value={text} onChange={e=>setText(e.target.value)} rows={4} placeholder={tr("例如，默认用中文解释测试结果。请勿保存密码和令牌。","For example, explain test results in English. Keep passwords and tokens out.")} aria-label={tr("笔记","Note")}/>
        <div className="wb-row"><button data-memory-save className="button-primary" disabled={!text.trim()}
          onClick={()=>void read("save",{id:edit?.id,text,scope})}>{edit?tr("保存修改","Save changes"):tr("添加笔记","Add note")}</button>
          {edit&&<button onClick={reset}>{tr("取消","Cancel")}</button>}</div>
      </fieldset>
      {confirm&&<div role="alertdialog" aria-label={tr("确认清除","Confirm removal")} className="ext-confirm">
        <p>{confirm.id?tr("删除这条笔记？","Delete this note?"):confirm.scope==="all"?
          tr("清除此账号在所有设备上的全部个人和项目笔记？","Clear all personal and project notes on every device for this account?"):
          tr("清除以下范围的笔记？","Clear notes for this scope?")+" "+name(confirm.scope!)}</p>
        <div className="wb-row"><button onClick={()=>setConfirm(undefined)}>{tr("取消","Cancel")}</button>
          <button data-memory-confirm disabled={busy} onClick={()=>void read(confirm.id?"remove":"clear",{...confirm,confirmed:true})}>{tr("确认","Confirm")}</button></div>
      </div>}
      <fieldset disabled={busy||!!confirm}>
        {view.notes.length===0&&<p>{tr("当前范围还没有笔记。","No notes in this scope yet.")}</p>}
        {view.notes.map(n=><article key={n.id}>
          <hr/><small>{name(n.scope)} · {new Date(n.updatedAt).toLocaleString(language)}</small><pre>{n.text}</pre>
          <div className="wb-row">
            {n.source&&<button onClick={()=>openThread(n.source!)}>{tr("来源对话","Source conversation")}</button>}
            <button data-memory-edit disabled={view.temporary} onClick={()=>{setEdit(n);setScope(n.scope);setText(n.text);}}>{tr("编辑","Edit")}</button>
            <button data-memory-remove onClick={()=>setConfirm({id:n.id})}>{tr("删除","Delete")}</button>
          </div>
        </article>)}
        <hr/><div className="wb-row">
          {(["personal","project"] as Scope[]).filter(s=>view.notes.some(n=>n.scope===s)).map(s=><button key={s} onClick={()=>setConfirm({scope:s})}>{tr("清除","Clear ")}{name(s)}</button>)}
          <button data-memory-all onClick={()=>setConfirm({scope:"all"})}>{tr("清除所有设备的全部记忆","Clear memory on all devices")}</button>
        </div>
      </fieldset>
    </>}
  </section>;
}
