// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useState } from "react";
import { bindings, commandIds, commands, defaults, printable, readPreferences, rebind, shortcut, type CommandId, type Preferences } from "./desktop-shortcuts";
import { requestNotifications, type PermissionStatus } from "./desktop-notifications";

export function useCommandPreferences(scope:string,mac:boolean){
  const [prefs,setPrefs]=useState(defaults);
  const [failed,setFailed]=useState(false);
  const [storage,setStorage]=useState("");
  useEffect(()=>{
    let alive=true;
    void (async()=>{
      try{
        // Never persist raw endpoint or account identifiers in the key.
        const bytes=new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(scope)));
        if(!alive)return;
        const key="yuanzhou.commands.v1."+Array.from(bytes,n=>n.toString(16).padStart(2,"0")).join("");
        setPrefs(readPreferences(localStorage.getItem(key),mac));
        setStorage(key);
      }catch{if(alive)setFailed(true);}
    })();
    return ()=>{alive=false;};
  },[scope,mac]);
  useEffect(()=>{
    const element=document.documentElement;
    element.style.setProperty("--command-font",prefs.font+"px");
    element.toggleAttribute("data-custom-chat-font",prefs.font!==14);
    element.toggleAttribute("data-less-motion",prefs.reduceMotion);
    return ()=>{
      element.style.removeProperty("--command-font");
      element.removeAttribute("data-custom-chat-font");
      element.removeAttribute("data-less-motion");
    };
  },[prefs.font,prefs.reduceMotion]);
  function save(next:Preferences){
    setPrefs(next);
    if(storage)try{localStorage.setItem(storage,JSON.stringify(next));}catch{setFailed(true);}
  }
  return {prefs,failed,save,ready:!!storage||failed};
}

type Props=ReturnType<typeof useCommandPreferences>&{
  english:boolean;mac:boolean;permission:PermissionStatus;setPermission:(state:PermissionStatus)=>void;
};
export function CommandPreferences({english,mac,prefs,failed,save,permission,setPermission,ready}:Props){
  const tr=(zh:string,en:string)=>english?en:zh;
  const [waiting,setWaiting]=useState(false);
  const [listening,setListening]=useState<CommandId>();
  const [message,setMessage]=useState("");
  const [search,setSearch]=useState("");
  const enabled=prefs.notify&&permission==="granted";
  async function toggle(){
    if(enabled){save({...prefs,notify:false});return;}
    setWaiting(true);
    const state=await requestNotifications();
    setWaiting(false);
    setPermission(state);
    save({...prefs,notify:state==="granted"});
  }
  function bind(id:CommandId,key:string){
    try{
      save(rebind(id,key,prefs,mac));
      setMessage(tr("快捷键已更新。","Shortcut updated."));
      setListening(undefined);
    }catch(error){
      setMessage(String(error).includes("CONFLICT")?tr("该组合已被其他命令使用。","That shortcut is in use."):tr("请使用其他组合，保留常用的编辑和系统按键。","Choose a different combination. Common editing and system keys are reserved."));
    }
  }
  return <div className="command-settings">
    <div className="command-setting-row">
      <strong>{tr("系统通知","System notifications")}</strong>
      <button type="button" disabled={!ready||waiting||permission==="unavailable"} onClick={()=>void toggle()}>
        {waiting?tr("等待授权","Waiting for permission"):enabled?tr("关闭系统通知","Disable notifications"):permission==="denied"?tr("重新检查权限","Check permission"):tr("启用系统通知","Enable notifications")}
      </button>
    </div>
    <p role="status">{permission==="denied"?tr("系统已拒绝通知。请在系统或浏览器设置中允许通知，再重新检查权限。","Permission denied. Allow notifications in the system or browser settings, then check again.")
      :permission==="unavailable"||permission==="error"?tr("系统通知暂不可用，仍可从任务面板查看进展。","System notifications are unavailable. Check the Tasks panel for updates.")
      :enabled?tr("通知仅显示任务状态。选择通知即可返回相应对话。","Notifications contain task status only. Select one to return to its chat.")
      :tr("任务面板始终可用。只有授权后才会发送系统通知。","The Tasks panel stays available. System notifications require permission.")}</p>
    {failed&&<p role="alert">{tr("无法保存偏好，更改仅在本次会话生效。","Settings could not be saved. Changes apply to this session only.")}</p>}
    <label className="command-setting-row">{tr("对话字号","Chat text size")} · {prefs.font}px
      <input type="range" min="11" max="30" value={prefs.font} disabled={waiting} onChange={event=>save({...prefs,font:Number(event.target.value)})}/>
    </label>
    <label className="command-setting-row">{tr("减少动态效果","Reduce motion")}
      <input type="checkbox" checked={prefs.reduceMotion} disabled={waiting} onChange={event=>save({...prefs,reduceMotion:event.target.checked})}/>
    </label>
    <div className="command-setting-row">
      <strong>{tr("键盘快捷键","Keyboard shortcuts")}</strong>
      <button type="button" onClick={()=>{save({...prefs,bindings:{}});setListening(undefined);setMessage("");}} disabled={waiting}>{tr("恢复默认快捷键","Reset shortcuts")}</button>
    </div>
    <p>{tr("选择快捷键后按下新的组合。Esc 取消，退格键清除。终端和输入法组合期间保留原有按键。","Choose a shortcut, then press a combination. Escape cancels. Backspace clears it. Terminal and IME input retain their own keys.")}</p>
    <input type="search" aria-label={tr("搜索快捷键","Search shortcuts")} placeholder={tr("搜索快捷键","Search shortcuts")} value={search} onChange={event=>setSearch(event.target.value)}/>
    <div className="command-binding-hint" role="status">{message}</div>
    {commandIds.filter(id=>[commands[id].zh,commands[id].en].join(" ").toLowerCase().includes(search.trim().toLowerCase())).map(id=>{
      const title=commands[id][english?"en":"zh"];
      const current=bindings(id,prefs,mac).map(key=>printable(key,mac)).join(" / ");
      return <div key={id} className="command-setting-row">
        <span>{title}</span>
        <button type="button" disabled={waiting} aria-label={title+" · "+(current||tr("未设置","Unassigned"))} aria-pressed={listening===id}
          onClick={()=>{setListening(id);setMessage("");}} onBlur={()=>setListening(undefined)}
          onKeyDown={event=>{
            if(listening!==id||event.key==="Tab")return;
            const chord=shortcut(event.nativeEvent,mac);
            event.preventDefault();event.stopPropagation();
            if(event.key==="Escape"){setListening(undefined);setMessage("");}
            else if(event.key==="Backspace"||event.key==="Delete")bind(id,"");
            else if(chord)bind(id,chord);
          }}>
          {listening===id?tr("按下组合键","Press keys"):current||tr("未设置","Unassigned")}
        </button>
      </div>;
    })}
  </div>;
}
