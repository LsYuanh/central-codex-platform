// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { WorkbenchProps } from "./workbench-client";
import "./computer-panel.css";

type Phase="selecting"|"confirming"|"reading"|"active"|"approval"|"paused"|"stopped";
type Control={id:string;name:string;actions:string[]};
type Capture={mime:"image/png";width:number;height:number;data:string};
type View={
  sessionId?:string;phase:Phase;reason?:string;version?:string;
  target?:{application:string;pid:number;rect:number[];dpi:number};
  controls?:Control[];capture?:Capture;
};
const phases:Record<Phase,[string,string]>={
  selecting:["请在本机选定目标窗口","Choose a window on this device"],
  confirming:["请核对原生浮窗中的应用并授权","Confirm the app in the native control strip"],
  reading:["正在核对目标窗口…","Checking the selected window…"],
  active:["正在协作","Active"],
  approval:["等待本机逐项批准","Awaiting local approval"],
  paused:["已暂停，旧操作失效","Paused. Previous actions expired."],
  stopped:["未共享窗口","No window shared"],
};
const reasons:Record<string,[string,string]>={
  ACTION_COMPLETED:["已执行一次。继续前请重新选择并观察。","One action completed. Select and observe again to continue."],
  USER_PAUSED:["已手动暂停。","Paused manually."],
  COMPUTER_USER_TAKEOVER:["检测到本机输入，控制权已交还。","Local input detected. Control returned to the user."],
  COMPUTER_WINDOW_CHANGED:["窗口、布局或焦点已变化。","Window, layout or focus changed."],
  COMPUTER_DESKTOP_UNAVAILABLE:["当前桌面已锁定或不可用。","This desktop is locked or unavailable."],
  COMPUTER_SENSITIVE_WINDOW:["受保护窗口或敏感字段不能共享，请手动处理。","Handle protected windows and sensitive fields manually."],
  COMPUTER_PRIVILEGED_WINDOW:["不能共享已提权的窗口，请切换到普通应用。","Elevated windows cannot be shared. Choose a regular app."],
  COMPUTER_PROTECTED_WINDOW:["无法确认这个窗口允许截图，请切换窗口。","This window could not be verified for capture. Choose a different window."],
  COMPUTER_PERMISSION_DENIED:["无法核对窗口所属账号或权限，请切换到当前账号的普通应用。","Window permissions could not be verified. Choose an app under your account."],
  COMPUTER_CAPTURE_FAILED:["应用不支持窗口截图，未采集桌面。","The app did not supply a window image. The desktop was not captured."],
  COMPUTER_CAPTURE_TOO_LARGE:["窗口图像过大，请缩小后重试。","Image too large. Reduce the window size and retry."],
  COMPUTER_ACCESSIBILITY_UNAVAILABLE:["应用没有提供可验证的辅助功能信息。","The app did not provide verifiable accessibility details."],
  COMPUTER_PROVIDER_TIMEOUT:["应用响应超时，已撤销协作。","The app timed out. Collaboration stopped."],
  COMPUTER_RESULT_UNKNOWN:["操作结果未知，请在原应用核对。","Check the original app for the unconfirmed result."],
  COMPUTER_APPROVAL_TIMEOUT:["本机确认已超时，操作已取消。","Local approval expired. The action was cancelled."],
  COMPUTER_MANUAL_ENTRY:["请在原应用手动输入。","Enter the text in the original app."],
  COMPUTER_STALE_VIEW:["画面已变化，请重新观察。","The view changed. Observe it again."],
  COMPUTER_BUSY:["已有会话占用此设备的交互焦点。","Another session holds the interaction focus."],
  COMPUTER_STOPPED:["会话已结束。","The session ended."],
  COMPUTER_PICKER_FAILED:["无法显示本机授权浮窗，协作未启动。","The local consent strip could not open. Collaboration did not start."],
  COMPUTER_REVOKED:["授权已失效，需要重新观察。","Access expired. Observe again before continuing."],
};
const actions:Record<string,[string,string]>={invoke:["触发","Invoke"],toggle:["切换","Toggle"],select:["选中","Select"],setValue:["替换文字","Replace text"]};
const idle:View={phase:"stopped"};

export function ComputerPanel(props:WorkbenchProps){
  return <WindowSession key={props.threadId} {...props}/>;
}

function WindowSession({call,language,online}:WorkbenchProps){
  const en=language==="en";
  const tr=(zh:string,english:string)=>en?english:zh;
  const [view,setView]=useState<View>(idle);
  const [capture,setCapture]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const connection=useRef(call);
  connection.current=call;
  const session=useRef<string|undefined>(undefined);
  const tick=useRef(0);
  const request=useRef(false);
  const active=useRef(false);
  const running=!!view.sessionId&&view.phase!=="stopped";

  function clear(){
    tick.current++;
    const id=session.current;
    session.current=undefined;
    setView(idle);
    return id;
  }
  function show(data:Record<string,unknown>){
    const value=data as View;
    if(!Object.hasOwn(phases,value.phase))throw Error("COMPUTER_RESPONSE_INVALID");
    if(value.phase==="stopped"){clear();return;}
    if(!value.sessionId)throw Error("COMPUTER_RESPONSE_INVALID");
    session.current=value.sessionId;
    setView(previous=>({...value,capture:value.phase==="active"?
      value.capture??(value.version===previous.version?previous.capture:undefined):undefined}));
  }
  async function command(action:"start"|"pause"|"stop"|"heartbeat"){
    if(!online||!active.current||request.current&&action==="heartbeat")return;
    const revision=++tick.current;
    const params=action==="start"?{confirmed:true,capture,language}:{sessionId:session.current};
    request.current=true;
    if(action!=="heartbeat"){setBusy(true);setError("");}
    try{
      const result=await connection.current("computer",action,params);
      if(!active.current||revision!==tick.current){
        if(action==="start"&&result.sessionId)void connection.current("computer","stop",{sessionId:result.sessionId}).catch(()=>{});
        return;
      }
      show(result);
    }catch(failure){
      if(!active.current||revision!==tick.current)return;
      const message=String(failure);
      const code=Object.keys(reasons).find(key=>message.includes(key));
      setError(code?tr(...reasons[code]):tr("设备协作中断。请核对本机浮窗并重新授权。","Session interrupted. Check the device control strip and authorize again."));
      const id=clear();
      if(id&&action!=="stop")void connection.current("computer","stop",{sessionId:id}).catch(()=>{});
    }finally{
      if(active.current){request.current=false;if(action!=="heartbeat")setBusy(false);}
    }
  }
  // Release the lease before the parent clears its capability snapshot.
  useLayoutEffect(()=>{
    active.current=true;
    function release(){
      const id=clear();
      if(id)void connection.current("computer","stop",{sessionId:id}).catch(()=>{});
    }
    const hidden=()=>{if(document.hidden)release();};
    document.addEventListener("visibilitychange",hidden);
    window.addEventListener("pagehide",release);
    return()=>{
      active.current=false;
      document.removeEventListener("visibilitychange",hidden);
      window.removeEventListener("pagehide",release);
      release();
    };
  },[]);
  useEffect(()=>{
    if(!online){clear();return;}
    if(!running)return;
    const interval=window.setInterval(()=>void command("heartbeat"),1000);
    return()=>window.clearInterval(interval);
  },[online,running]);

  const reason=view.reason?reasons[view.reason]:undefined;
  return <section className="computer-panel" aria-label={tr("本机窗口协作","Window collaboration")}>
    <h3>{tr("窗口协作","Window collaboration")}</h3>
    <div role="status" className="computer-state" data-phase={view.phase}>{tr(...phases[view.phase])}</div>
    {reason&&<p>{tr(...reason)}</p>}
    {error&&<p role="alert">{error}</p>}
    {!online&&<p role="alert">{tr("请重新连接原设备。","Reconnect the original device.")}</p>}
    {!running?<div>
      <p>{tr("只共享你在本机选定的前台窗口。授权后，当前会话可读取该窗口提供的控件名称。每次操作与截图都需在本机确认。",
        "Share only the foreground window you select locally. This session can read its control labels after approval. Each action and screenshot requires local confirmation.")}</p>
      <label><input type="checkbox" checked={capture} onChange={event=>setCapture(event.target.checked)}/>
        {tr("授权时同时获取单张窗口截图","Request one window screenshot on approval")}</label>
      <button className="computer-start" disabled={!online||busy} onClick={()=>void command("start")}>
        {busy?tr("正在启动…","Starting…"):tr("打开本机选择浮窗","Open local window picker")}
      </button>
    </div>:<>
      {view.target&&<div className="computer-target">
        <strong>{view.target.application}</strong>
        <small>PID {view.target.pid} · {view.target.dpi} DPI</small>
      </div>}
      <div className="computer-buttons">
        <button disabled={busy||view.phase==="paused"} onClick={()=>void command("pause")}>{tr("暂停协作","Pause")}</button>
        <button className="computer-stop" onClick={()=>void command("stop")}>{tr("结束协作","Stop sharing")}</button>
      </div>
      <p>{tr("使用原生浮窗选择、授权或停止。切换应用、移动窗口、在目标中输入或离开本面板都会撤销旧操作。暂停后请在浮窗重新选择。",
        "Choose, approve or stop in the native strip. Switching apps, moving the target, manual input or leaving this panel revokes pending actions. Select the target again after pausing.")}</p>
      {view.capture?.mime==="image/png"&&<figure>
        <img src={"data:image/png;base64,"+view.capture.data} alt={tr("已授权的窗口截图","Approved window capture")}/>
        <figcaption>{tr("单次截图","Single capture")} · {view.capture.width} × {view.capture.height}</figcaption>
      </figure>}
      {Array.isArray(view.controls)&&<div>
        <h4>{tr("可交互控件","Available controls")} · {view.controls.length}</h4>
        {view.controls.map(row=><div className="computer-control" key={row.id}>
          <span>{row.name}</span><small>{row.actions.map(key=>actions[key]?tr(...actions[key]):key).join(" · ")}</small>
        </div>)}
      </div>}
    </>}
    <p className="computer-privacy">{tr("请勿共享私密内容。密码、验证码、登录和提权操作请在原应用手动完成。截图会传到当前会话，暂停或结束时清空面板预览。",
      "Keep private information out of view. Handle passwords, codes, sign-in and elevated tasks manually. Captures go to this session. Pausing or stopping clears the panel preview.")}</p>
  </section>;
}
