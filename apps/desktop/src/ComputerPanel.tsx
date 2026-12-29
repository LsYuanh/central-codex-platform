// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { invoke } from "./native-invoke";
import { reasons } from "./computer-messages";
import type { WorkbenchProps } from "./workbench-client";
import "./computer-panel.css";

type Phase="selecting"|"confirming"|"reading"|"active"|"approval"|"paused"|"stopped";
type Activity={sessionId?:string;phase:Phase;application?:string;reason?:string};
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
const actions:Record<string,[string,string]>={invoke:["触发","Invoke"],toggle:["切换","Toggle"],select:["选中","Select"],setValue:["替换文字","Replace text"]};
const idle:View={phase:"stopped"};

export function ComputerPanel(props:WorkbenchProps){
  return <WindowSession key={props.threadId} {...props}/>;
}

function WindowSession({call,language,online,available,requestComputer,computerSettings,threadId}:WorkbenchProps){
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
  const automatic=available?.("computer","useApp")===true;
  const [task,setTask]=useState<Activity>();
  const [taskError,setTaskError]=useState(false);
  const [stopping,setStopping]=useState(false);

  // The manual picker owns its lease. This passive status check is local and
  // must never renew or release a chat task when the panel is closed.
  useEffect(()=>{
    if(!automatic||running||!isTauri())return;
    let disposed=false;
    let timeout:number;
    async function refresh(){
      try{
        const state=await invoke<Activity>("workbench_local",{method:"computer/activity",params:{}});
        if(disposed)return;
        if(!Object.hasOwn(phases,state.phase))throw Error("COMPUTER_RESPONSE_INVALID");
        setTask(state.phase==="stopped"?undefined:state);
        setTaskError(false);
      }catch{
        if(!disposed)setTaskError(true);
      }finally{
        if(!disposed)timeout=window.setTimeout(refresh,1500);
      }
    }
    void refresh();
    return ()=>{disposed=true;window.clearTimeout(timeout);};
  },[automatic,running]);
  async function stopTask(){
    if(!task?.sessionId)return;
    setStopping(true);
    try{
      await invoke("workbench_local",{method:"computer/stopTask",params:{sessionId:task.sessionId}});
      setTask(current=>current?.sessionId===task.sessionId?undefined:current);
      setTaskError(false);
    }catch{
      setTaskError(true);
    }finally{setStopping(false);}
  }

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
  if(automatic&&!running&&task){
    return <section className="computer-panel" aria-label={tr("电脑操作","Computer use")}>
      <h3>{tr("对话中的电脑操作","Computer use in chat")}</h3>
      <div role="status" className="computer-state" data-phase={task.phase}>{tr(...phases[task.phase])}</div>
      <div className="computer-target"><strong>{task.application}</strong></div>
      {task.reason&&reasons[task.reason]&&<p>{tr(...reasons[task.reason])}</p>}
      <p>{tr("使用本机浮窗核对操作。移动鼠标或按键可接管。","Use the local controls to review actions. Move the pointer or press a key to take over.")}</p>
      {taskError&&<p role="alert">{tr("无法确认当前状态，请在本机浮窗中结束。","Status unavailable. Stop using the local controls.")}</p>}
      <div className="computer-buttons">
        <button className="computer-stop" disabled={stopping} onClick={()=>void stopTask()}>{tr("结束电脑操作","Stop computer use")}</button>
        {computerSettings&&<button onClick={computerSettings}>{tr("管理应用授权","App permissions")}</button>}
      </div>
    </section>;
  }
  return <section className="computer-panel" aria-label={tr("本机窗口协作","Window collaboration")}>
    {automatic&&!running&&<div className="computer-task">
      <h3>{tr("在对话中操作电脑","Use apps from chat")}</h3>
      <p>{tr("告诉远舟要操作哪个应用、完成什么任务。授权后，远舟会连续查看窗口并在前台操作。","Name the app and describe the task. Once approved, YuanZhou can see the window and work in the foreground.")}</p>
      <blockquote>{tr("@电脑 在记事本中输入一份会议提纲，先不要保存。","@Computer Draft a meeting outline in Notepad. Leave it unsaved.")}</blockquote>
      <p>{tr("请先关闭含有隐私信息的窗口。移动鼠标或按键可接管，也可以在浮窗中结束操作。","Close private windows first. Move the pointer or press a key to take over, or stop from the floating controls.")}</p>
      <div className="computer-buttons">
        {requestComputer&&<button type="button" className="computer-start" disabled={!online} onClick={requestComputer}>{tr("在对话中发起","Start in chat")}</button>}
        {computerSettings&&<button type="button" onClick={computerSettings}>{tr("管理应用授权","App permissions")}</button>}
      </div>
    </div>}
    {reason&&<p>{tr(...reason)}</p>}
    {error&&<p role="alert">{error}</p>}
    {automatic&&!running&&taskError&&<p role="alert">{tr("无法核对本机电脑操作状态，正在重试。","Could not check computer use on this device. Retrying.")}</p>}
    {!online&&<p role="alert">{tr("请重新连接原设备。","Reconnect the original device.")}</p>}
    {!threadId?<p>{tr("发送消息后，也可以在这里手动共享窗口。","After sending a message, you can also share a window here manually.")}</p>:<>
    <h3>{automatic?tr("手动共享窗口","Share a window manually"):tr("窗口协作","Window collaboration")}</h3>
    <div role="status" className="computer-state" data-phase={view.phase}>{tr(...phases[view.phase])}</div>
    {!running?<div>
      <p>{tr("只共享你在本机选定的前台窗口。授权后，当前会话可读取该窗口提供的控件名称。每次操作与截图都需在本机确认。",
        "Share only the foreground window you select locally. This session can read its control labels after approval. Each action and screenshot requires local confirmation.")}</p>
      <label><input type="checkbox" checked={capture} onChange={event=>setCapture(event.target.checked)}/>
        {tr("授权时同时获取单张窗口截图","Request one window screenshot on approval")}</label>
      <button className={automatic?"":"computer-start"} disabled={!online||busy} onClick={()=>void command("start")}>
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
    </>}
    <p className="computer-privacy">{tr("请勿共享私密内容。密码、验证码、登录和提权操作请在原应用手动完成。截图会传到当前会话，暂停或结束时清空面板预览。",
      "Keep private information out of view. Handle passwords, codes, sign-in and elevated tasks manually. Captures go to this session. Pausing or stopping clears the panel preview.")}</p>
  </section>;
}
