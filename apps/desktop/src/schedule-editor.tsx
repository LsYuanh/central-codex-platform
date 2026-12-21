// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useId, useState } from "react";
import { CodexiaGatewayAdapter } from "./codexia-gateway-adapter";
import type { RpcClient } from "./platform-gateway-client";
import { frequencies, formatInstant, reason, scheduleRequest, type Draft, type Preview, type Rule } from "./schedule-client";

type EditorProps = { client:RpcClient;threadId:string;directory?:string;loc:0|1;busy:boolean;online:boolean;initial:Draft;canLoadSkills:boolean;
  onSave:(draft:Draft,cancelRunning:boolean)=>void;onBack:()=>void };
type Skill = {id:string;name:string;revision:number;enabled:boolean};
type Model = {id:string;model?:string;displayName?:string};
const weekNames = [["日","Sun"],["一","Mon"],["二","Tue"],["三","Wed"],["四","Thu"],["五","Fri"],["六","Sat"]];
const zones = typeof Intl.supportedValuesOf==="function" ? ["UTC",...Intl.supportedValuesOf("timeZone")] : ["UTC","Asia/Shanghai"];

export function ScheduleEditor({client,threadId,directory,loc,busy,online,initial,canLoadSkills,onSave,onBack}:EditorProps) {
  const tr=(zh:string,en:string)=>loc?en:zh;
  const [draft,setDraft]=useState(initial);
  const [preview,setPreview]=useState<Preview>();
  const [previewing,setPreviewing]=useState(false);
  const [models,setModels]=useState<Model[]>([]);
  const [skills,setSkills]=useState<Skill[]>([]);
  const [error,setError]=useState("");
  const [cancelRunning,setCancelRunning]=useState(false);
  const zoneList=useId();
  const update=(fields:Partial<Draft>)=>setDraft(before=>({...before,...fields}));
  const changeRule=(rule:Rule)=>{setPreview(undefined);update({rule});};
  const rule=draft.rule;
  const stamp=(instant:number)=>formatInstant(instant,rule.timeZone,loc);
  const valid=!!draft.name.trim() && !!draft.prompt.trim() && !!rule.timeZone
    && (rule.kind!=="weekly" || !!rule.days?.length) && (rule.kind!=="once" || !!rule.date);
  useEffect(()=>{
    let current=true;
    void new CodexiaGatewayAdapter(client).modelList().then(({result})=>{
      const data=result as {data?:Model[];models?:Model[]};
      if(current)setModels(data?.data ?? data?.models ?? []);
    }).catch(e=>{if(current)setError(reason(e,loc));});
    if(canLoadSkills)void client.request("skill/list").then(({result})=>{
      const enabled=(result as {skills?:Skill[]})?.skills?.filter(item=>item.enabled) ?? [];
      if(current)setSkills(enabled);
    }).catch(e=>{if(current)setError(reason(e,loc));});
    return ()=>{current=false;};
  },[client,loc,canLoadSkills]);

  async function inspect() {
    setPreviewing(true);
    setError("");
    setPreview(undefined);
    try { setPreview(await scheduleRequest<Preview>(client,threadId,"preview",{rule})); }
    catch(e){setError(reason(e,loc));}
    finally{setPreviewing(false);}
  }

  return <form className="sch-editor" onSubmit={event=>{
    event.preventDefault();
    if(valid && (!draft.enabled || preview?.instants.length))onSave({...draft,rule:preview?.rule??rule},cancelRunning);
  }}>
    <header className="sch-line"><strong>{draft.id?tr("编辑日程","Edit schedule"):tr("新建日程","New schedule")}</strong>
      <button type="button" disabled={busy} onClick={onBack}>{tr("返回","Back")}</button></header>
    <fieldset disabled={busy || previewing}>
      <label>{tr("名称","Name")}<input required aria-label={tr("名称","Name")} value={draft.name} onChange={e=>update({name:e.target.value})}/></label>
      <label>{tr("任务指令","Instructions")}<textarea rows={3} required aria-label={tr("任务指令","Instructions")} value={draft.prompt}
        placeholder={tr("说明目标、范围与预期产物","Describe the task, scope and expected output")} onChange={e=>update({prompt:e.target.value})}/></label>
      <label>{tr("模型","Model")}<select aria-label={tr("模型","Model")} value={draft.model??""} onChange={e=>update({model:e.target.value||undefined})}>
        <option value="">{tr("保存时采用当前模型","Use the current model at save time")}</option>
        {draft.model && !models.some(m=>(m.model||m.id)===draft.model) && <option value={draft.model}>{draft.model}</option>}
        {models.map(m=><option key={m.model||m.id} value={m.model||m.id}>{m.displayName || m.model || m.id}</option>)}
      </select></label>
      <label className="sch-check"><input type="checkbox" checked={draft.readOnly} onChange={e=>update({readOnly:e.target.checked,skills:e.target.checked?[]:draft.skills})}/>{tr("只读分析","Read only")}</label>
      <p>{tr("沿用本对话的设备、目录与权限上限。","Uses the device, directory and permission ceiling of this chat.")} {directory}</p>
      {!draft.readOnly && <p className="sch-warning">{tr("任务可能修改本机文件。共用项目时请分开写入范围。","This task can modify files on the device. Keep edits separate in a shared project.")}</p>}
      {!draft.readOnly && (skills.length>0 || draft.skills.length>0) && <details>
        <summary>{tr("固定技能修订","Pin skill revisions")} · {draft.skills.length}</summary>
        {skills.map(skill=><label key={skill.id} className="sch-check"><input type="checkbox"
          checked={draft.skills.some(s=>s.id===skill.id && s.revision===skill.revision)} onChange={e=>{
            const rest=draft.skills.filter(s=>s.id!==skill.id);
            if(e.target.checked)rest.push({id:skill.id,revision:skill.revision});
            update({skills:rest});
          }}/>{skill.name} · {skill.revision}</label>)}
        {draft.skills.some(s=>!skills.some(k=>k.id===s.id && k.revision===s.revision)) && <button type="button" onClick={()=>update({skills:[]})}>{tr("清除过期技能并重新选择","Clear outdated skills and reselect")}</button>}
      </details>}
      <div className="sch-fields">
        <label>{tr("频率","Frequency")}<select aria-label={tr("频率","Frequency")} value={rule.kind} onChange={e=>{
          const kind=e.target.value as Rule["kind"];
          changeRule({kind,timeZone:rule.timeZone,...(kind==="interval"?{minutes:60}:{at:rule.at??"09:00"}),...(kind==="weekly"?{days:[1]}:{})});
        }}>{Object.entries(frequencies).map(([id,names])=><option key={id} value={id}>{names[loc]}</option>)}</select></label>
        {rule.kind==="interval"?<label>{tr("间隔分钟数","Minutes")}<input type="number" min={1} step={1} required value={rule.minutes??""}
          onChange={e=>changeRule({...rule,minutes:e.target.value?Number(e.target.value):undefined,anchor:undefined})}/></label> :
          <label>{tr("当地时间","Local time")}<input type="time" required value={rule.at??""} onChange={e=>changeRule({...rule,at:e.target.value})}/></label>}
      </div>
      {rule.kind==="once" && <label>{tr("日期","Date")}<input type="date" required value={rule.date??""} onChange={e=>changeRule({...rule,date:e.target.value})}/></label>}
      {rule.kind==="weekly" && <div className="sch-week">{weekNames.map((name,n)=><button type="button" key={n}
        aria-pressed={rule.days?.includes(n) ?? false} onClick={()=>changeRule({...rule,days:rule.days?.includes(n)?rule.days.filter(v=>v!==n):[...(rule.days??[]),n]})}>{name[loc]}</button>)}</div>}
      <label>{tr("时区","Time zone")}<input aria-label={tr("时区","Time zone")} list={zoneList} required value={rule.timeZone} onChange={e=>changeRule({...rule,timeZone:e.target.value})}/></label>
      <datalist id={zoneList}>{zones.map(z=><option key={z} value={z}/>)}</datalist>
      <button type="button" className="sch-preview" onClick={()=>void inspect()}>{previewing?tr("计算中…","Calculating…"):tr("预览触发时间","Preview times")}</button>
      {preview && <div className="sch-times" role="status">
        {preview.instants.length?preview.instants.map(t=><div key={t}>{stamp(t)}</div>):<p>{tr("没有未来触发时间。","No future occurrences.")}</p>}
        <p>{rule.kind==="interval" ? tr("按实际经过分钟数计算。","Uses elapsed minutes.") : tr("夏令时跳过不存在的时刻，重复时刻只执行第一次。","Skipped clock times are omitted. Repeated times run once at the earlier instant.")}</p>
      </div>}
      <label>{tr("错过触发时","Missed runs")}<select aria-label={tr("错过触发时","Missed runs")} value={draft.missed} onChange={e=>update({missed:e.target.value as Draft["missed"]})}>
        <option value="skip">{tr("跳过","Skip")}</option><option value="latest">{tr("仅补最近一次","Latest only")}</option><option value="queue">{tr("按顺序补跑","Queue all")}</option>
      </select></label>
      <label>{tr("上次尚未结束时","Overlapping runs")}<select aria-label={tr("上次尚未结束时","Overlapping runs")} value={draft.overlap} onChange={e=>update({overlap:e.target.value as Draft["overlap"]})}>
        <option value="queue">{tr("等待上次完成","Wait for the previous run")}</option><option value="skip">{tr("跳过本次","Skip this occurrence")}</option>
      </select></label>
      <label className="sch-check"><input type="checkbox" checked={draft.notify==="inbox"} onChange={e=>update({notify:e.target.checked?"inbox":"quiet"})}/>{tr("完成后在收件箱提醒","Notify on completion")}</label>
      {draft.id && <label className="sch-check"><input type="checkbox" checked={cancelRunning} onChange={e=>setCancelRunning(e.target.checked)}/>{tr("保存时停止正在运行的旧修订","Stop the active revision when saving")}</label>}
      <label className="sch-check"><input type="checkbox" checked={draft.enabled} onChange={e=>update({enabled:e.target.checked})}/>{tr("启用定时触发","Enable scheduled runs")}</label>
      <p>{draft.enabled ? tr("请先预览时间。关闭窗口后可继续，退出应用后按错过策略处理。","Preview the times first. Tray mode keeps tasks available. Quitting applies the missed-run policy.") :
        tr("仅手动运行。可以先试运行，确认后再启用。","Manual only. Try a manual run before enabling the schedule.")}</p>
      {error && <div role="alert">{error}</div>}
      {!online && <p role="status">{tr("请连接原设备后保存。","Reconnect the original device to save.")}</p>}
      <button type="submit" className="sch-primary" disabled={!online || !valid || draft.enabled && !preview?.instants.length}>{tr("保存日程","Save schedule")}</button>
    </fieldset>
  </form>;
}
