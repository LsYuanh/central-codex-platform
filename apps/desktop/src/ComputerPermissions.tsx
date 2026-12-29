// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useRef, useState } from "react";
import { invoke } from "./native-invoke";
import { currentLanguage } from "./i18n";
import { UiIcon } from "./UiIcon";
import "./computer-panel.css";

// The application list and revocations stay on the inherited Tauri pipe.
// There is deliberately no way to create a grant from a webview.
export function ComputerPermissions(){
  const [apps,setApps]=useState<string[]>([]);
  const [busy,setBusy]=useState(true);
  const [error,setError]=useState(false);
  const [removed,setRemoved]=useState("");
  const sequence=useRef(0);
  const en=currentLanguage()==="en";
  const tr=(zh:string,english:string)=>en?english:zh;
  async function refresh(app?:string){
    const id=++sequence.current;
    setBusy(true);setError(false);setRemoved("");
    try{
      const value=await invoke<{apps:string[]}>("workbench_local",{
        method:app?"computer/revoke":"computer/permissions",params:app?{app}:{}
      });
      if(id!==sequence.current)return;
      if(!Array.isArray(value.apps)||!value.apps.every(item=>typeof item==="string"))throw Error("INVALID_RESPONSE");
      setApps(value.apps);
      setRemoved(app??"");
    }catch{
      if(id===sequence.current)setError(true);
    }finally{
      if(id===sequence.current)setBusy(false);
    }
  }
  useEffect(()=>{void refresh();return ()=>{sequence.current++;};},[]);
  return <div className="settings-content computer-settings">
    <section className="settings-section">
      <div className="settings-section-heading settings-section-heading-with-action">
        <div><h2>{tr("始终允许的应用","Always-allowed apps")}</h2>
          <p>{tr("首次使用时，在本机浮窗选择「本次允许」或「始终允许此应用」。撤销会立即停止该应用的协作。","Choose Allow this time or Always allow this app in the local prompt. Revoking access stops control of the app.")}</p>
        </div>
        <button className="button-secondary" disabled={busy} onClick={()=>void refresh()}>{tr("刷新","Refresh")}</button>
      </div>
      <div className="computer-grants" aria-busy={busy}>
        {error?<div role="alert">{tr("无法核对本机授权。请确认设备端已启动，然后刷新。","Could not verify permissions. Check that the local agent is running, then refresh.")}</div>
          :apps.length?apps.map(app=><div key={app} className="computer-grant">
            <UiIcon name="panel"/><strong>{app}</strong>
            <button className="button-secondary" disabled={busy} aria-label={tr("撤销 ","Revoke ")+app}
              onClick={()=>void refresh(app)}>{tr("撤销","Revoke")}</button>
          </div>)
          :<div className="computer-empty"><UiIcon name="shield"/>{busy?tr("正在核对本机授权…","Checking local permissions…"):
            tr("尚未保存授权。使用新应用前会先询问你。","No saved permissions. You’ll be asked before a new app is used.")}</div>}
      </div>
      {removed&&<p role="status">{tr("已撤销 ","Revoked ")}{removed}</p>}
    </section>
    <section className="settings-section">
      <div className="settings-section-heading"><h2>{tr("操作期间","During a task")}</h2>
        <p>{tr("远舟只在前台操作获准的应用。窗口画面和可交互控件会发送到当前模型会话。请先关闭包含隐私信息的窗口。","Only an approved foreground app can be controlled. Its window images and controls go to the current model session. Close windows containing private information first.")}</p>
        <p>{tr("移动鼠标或按键即可接管。也可以点击本机浮窗的「结束」，或按浮窗显示的紧急停止快捷键。","Move the pointer or press a key to take over. You can also select Stop or use the emergency shortcut shown on the local control strip.")}</p>
        <p>{tr("敏感操作需要单独核对。密码、验证码和系统授权由你手动完成。","Review sensitive actions separately. Enter passwords, verification codes and system approvals yourself.")}</p>
      </div>
    </section>
  </div>;
}
