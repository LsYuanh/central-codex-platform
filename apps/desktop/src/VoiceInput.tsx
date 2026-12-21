// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { VoiceSession, voiceProviders } from "./voice-client";
import "./voice-input.css";

type VoiceProps={threadId?:string|null;online:boolean;language:string;onInsert:(text:string)=>void};

export function VoiceInput(props:VoiceProps){
  return <Dictation key={JSON.stringify([props.threadId,props.language])} {...props}/>;
}

function Dictation({threadId,online,language,onInsert}:VoiceProps){
  const english=language.startsWith("en");
  const tr=(cn:string,en:string)=>english?en:cn;
  const dialog=useRef<HTMLDialogElement>(null);
  const session=useRef<VoiceSession|undefined>(undefined);
  const epoch=useRef(0);
  const [open,setOpen]=useState(false);
  const [providers,setProviders]=useState<string[]>([]);
  const [provider,setProvider]=useState("");
  const [phase,setPhase]=useState<"checking"|"ready"|"asking"|"recording"|"transcribing"|"review">("checking");
  const [error,setError]=useState("");
  const [draft,setDraft]=useState("");
  const [progress,setProgress]=useState({level:0,seconds:0});
  const file=useRef<HTMLInputElement>(null);
  const busy=phase==="recording"||phase==="asking"||phase==="transcribing";
  const label=tr("语音输入","Voice input");
  function cancel(){
    epoch.current++;
    session.current?.cancel();
    session.current=undefined;
  }
  function close(){
    cancel();dialog.current?.close();setDraft("");setError("");setOpen(false);
  }
  function stopOnLoss(){
    if(!session.current&&!dialog.current?.open)return;
    cancel();setDraft("");setPhase("ready");
    setError(tr("录音和本机转写已停止，未确认内容已清除。","Recording and local transcription stopped. Unconfirmed input was cleared."));
  }
  useEffect(()=>{
    if(!online)stopOnLoss();
  },[online]);
  useEffect(()=>{
    const hidden=()=>{if(document.hidden&&session.current)stopOnLoss();};
    document.addEventListener("visibilitychange",hidden);
    window.addEventListener("pagehide",stopOnLoss);
    return ()=>{
      document.removeEventListener("visibilitychange",hidden);
      window.removeEventListener("pagehide",stopOnLoss);
      cancel();
    };
  },[english]);
  async function show(){
    const token=++epoch.current;
    setOpen(true);setPhase("checking");setError("");setProvider("");setProviders([]);
    dialog.current?.showModal();
    try{
      const values=await voiceProviders();
      if(token!==epoch.current)return;
      setProviders(values);setProvider(values.find(name=>name.startsWith(english?"windows:en":"windows:zh"))??values[0]??"");
    }catch{
      if(token===epoch.current)setError(tr("本机转写服务暂不可用，请检查设备连接。","Local transcription is unavailable. Check the device connection."));
    }finally{if(token===epoch.current)setPhase("ready");}
  }
  async function start(audio?:File){
    if(!online||!provider||busy||session.current)return;
    const token=++epoch.current;
    setError("");setProgress({level:0,seconds:0});
    setPhase(audio?"transcribing":"asking");
    const fail=(reason:unknown)=>{
      if(token!==epoch.current)return;
      cancel();setPhase("review");
      const code=String(reason).match(/VOICE_[A-Z_]+/)?.[0]??(reason instanceof Error?reason.name:undefined);
      const message=/NotAllowedError|SecurityError/.test(String(reason)) ? tr("麦克风权限未获准，请检查系统隐私设置。","Microphone access was denied. Check the system privacy settings.")
        : /VOICE_BUSY/.test(String(reason)) ? tr("本机识别速度跟不上录音，录音已停止。请检查已识别部分。","The local recognizer could not keep up. Recording stopped. Check the partial transcript.")
        : /VOICE_TIMEOUT/.test(String(reason)) ? tr("请求超时，录音已停止。","The request timed out. Recording stopped.")
        : audio ? tr("无法完成本机转写，请检查音频格式和识别引擎。","Check the audio format and local recognizer.")
        : tr("录音或转写中断，请检查麦克风和本机识别引擎。","Recording or transcription stopped. Check the microphone and local recognizer.");
      setError(code?message+" "+code:message);
    };
    const voice=new VoiceSession(threadId||"draft",provider,{
      onLevel:value=>{if(token===epoch.current)setProgress(value);},
      onText:value=>{if(token===epoch.current)setDraft(old=>old?old+"\n"+value:value);},
      onFailure:fail,
    });
    session.current=voice;
    const timer=audio?undefined:window.setTimeout(()=>fail(Error("VOICE_TIMEOUT")),30000);
    try {
      if(audio)await voice.importFile(audio);else await voice.record();
      if(token!==epoch.current)return;
      if(audio)session.current=undefined;
      setPhase(audio?"review":"recording");
    }catch(reason){fail(reason);}
    finally{window.clearTimeout(timer);}
  }
  async function stop(){
    const voice=session.current;
    if(!voice)return;
    setPhase("transcribing");
    await voice.stop();
    if(session.current!==voice)return;
    session.current=undefined;setPhase("review");
  }
  return <>
    <button type="button" className="voice-trigger" aria-label={label} title={label} disabled={!online} data-testid="voice-input" onClick={()=>void show()}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
        <rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M9 22h6"/>
      </svg>
    </button>
    {createPortal(<dialog className="voice-dialog" ref={dialog} aria-label={label} onCancel={event=>{event.preventDefault();close();}}>
      {open&&<>
        <strong>{tr("本机语音输入","On-device dictation")}</strong>
        <p>{tr("音频只在本机转写。请在插入草稿前核对文字。此处未接入模型提供方的实时语音通话。","Audio is transcribed on this device. Review text before adding it to the draft. Provider realtime voice calls are unavailable here.")}</p>
        {!online&&<p role="alert">{tr("设备连接已断开。","Device disconnected.")}</p>}
        {error&&<p role="alert">{error}</p>}
        {phase==="checking"?<p role="status">{tr("正在检查离线识别引擎…","Checking offline recognizers…")}</p>:providers.length===0?
          <p>{tr("请安装系统的离线语音识别语言包，或在本机配置 whisper.cpp。","Install an offline recognition language pack or configure whisper.cpp on this device.")}</p>
          :<select aria-label={tr("识别引擎","Recognizer")} disabled={busy||!online} value={provider} onChange={e=>setProvider(e.target.value)}>
            {providers.map(id=><option key={id} value={id}>{id.startsWith("windows:")?"Windows · "+id.slice(8):"whisper.cpp"}</option>)}
          </select>}
        {phase==="asking"&&<p role="status">{tr("正在等待麦克风授权…","Waiting for microphone permission…")}</p>}
        {phase==="recording"&&<div className="voice-level" role="status">
          <strong>{tr("正在录音","Recording")} · {progress.seconds}s</strong>
          <meter value={progress.level} max={1} aria-label={tr("麦克风音量","Microphone level")}/>
        </div>}
        {phase==="transcribing"&&<p role="status">{tr("正在本机转写…","Transcribing on this device…")}</p>}
        {phase==="review"&&!draft&&!error&&<p role="status">{tr("未识别到文字，请检查录音或更换识别引擎。","No speech recognized. Check the audio or select another recognizer.")}</p>}
        {(!!draft||phase==="review")&&<textarea aria-label={tr("转写文字","Transcript")} value={draft} rows={5} readOnly={busy} onChange={e=>setDraft(e.target.value)}/>}
        <input hidden ref={file} type="file" accept="audio/*" onChange={e=>{const audio=e.target.files?.[0];e.target.value="";if(audio)void start(audio);}}/>
        <div className="voice-controls">
          <button type="button" onClick={close}>{busy?tr("取消并清除","Cancel and discard"):tr("关闭","Close")}</button>
          {phase==="recording"?<button type="button" className="voice-stop" onClick={()=>void stop()}>{tr("停止录音","Stop recording")}</button>:!busy&&provider&&<>
            <button type="button" disabled={!online} onClick={()=>file.current?.click()}>{tr("选择本机音频","Select audio")}</button>
            <button type="button" disabled={!online} onClick={()=>void start()}>{tr("开始录音","Start recording")}</button>
          </>}
          {!busy&&draft.trim()&&<button className="voice-insert" type="button" disabled={!online} onClick={()=>{onInsert(draft.trim());close();}}>{tr("插入草稿","Insert into draft")}</button>}
        </div>
      </>}
    </dialog>,document.body)}
  </>;
}
