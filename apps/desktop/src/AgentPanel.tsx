// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useCallback, useEffect, useRef, useState } from "react";
import { CodexiaGatewayAdapter } from "./codexia-gateway-adapter";
import { UiIcon } from "./UiIcon";
import type { WorkbenchProps } from "./workbench-client";
import "./AgentPanel.css";

type AgentTask = {
  id: string; parentId: string; threadId?: string; depth: number; role: string; model?: string; task: string;
  deviceId: string; status: string; elapsedMs: number; readOnly: boolean; permission: string;
  result?: string; error?: string; guideError?: string; archived?: boolean; waitingForApproval?: boolean; devicePending?: boolean;
  changedFiles: string[];
};
type Snapshot = { records: AgentTask[]; readOnly: boolean; parentId?: string; unfinished: number; next?: string };
type Model = { model?: string; id: string; displayName?: string };

const stateNames: Record<string, [string, string]> = {
  creating: ["正在创建", "Creating"], queued: ["等待名额", "Queued"], submitting: ["正在提交", "Submitting"],
  running: ["执行中", "Running"], stopping: ["正在停止", "Stopping"], stopped: ["已停止", "Stopped"],
  completed: ["已完成", "Completed"], failed: ["失败", "Failed"], unknown: ["待核对", "Unconfirmed"],
  orphaned: ["连接中断，待核对", "Disconnected, check status"],
};
const modes: Record<string, [string, string]> = {ask:["每次询问","Ask"],auto:["自动审批","Auto review"],full:["完全访问","Full access"]};
const settled = (status: string) => ["failed","stopped","completed"].includes(status);
const running = (status: string) => !settled(status) && status !== "unknown" && status !== "orphaned";
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function treeOrder(records: AgentTask[], parent: string) {
  const children = new Map<string, AgentTask[]>();
  for (const item of records) {
    const list = children.get(item.parentId) ?? [];
    list.push(item);
    children.set(item.parentId, list);
  }
  const ordered: AgentTask[] = [], seen = new Set<AgentTask>();
  const stack = [...(children.get(parent) ?? [])].reverse();
  while (stack.length) {
    const item = stack.pop()!;
    if (seen.has(item)) continue;
    seen.add(item);
    ordered.push(item);
    if (item.threadId) stack.push(...[...(children.get(item.threadId) ?? [])].reverse());
  }
  return ordered.concat(records.filter(item => !seen.has(item)));
}

export function AgentPanel(props: WorkbenchProps) {
  // Reset drafts and pending updates together when navigating between threads.
  return <AgentBoard key={props.threadId} {...props} />;
}

function AgentBoard({ threadId, client, online, openThread, language, projectRoot }: WorkbenchProps) {
  const english = language.startsWith("en"), locale = english ? 1 : 0;
  const tr = (zh: string, en: string) => english ? en : zh;
  const [snapshot,setSnapshot] = useState<Snapshot>();
  const [models,setModels] = useState<Model[]>([]);
  const [modelError,setModelError] = useState("");
  const [error,setError] = useState("");
  const [actionError,setActionError] = useState("");
  const [role,setRole] = useState(""), [task,setTask] = useState(""), [model,setModel] = useState("");
  const [readOnly,setReadOnly] = useState(true);
  const [guide,setGuide] = useState<{id:string;message:string}>();
  const [report,setReport] = useState(false);
  const [busy,setBusy] = useState(false);
  const generation = useRef(0), writing = useRef(false), reading = useRef(false);
  const retries = useRef(new Map<string,{ signature:string; id:string }>());
  const records = treeOrder(snapshot?.records ?? [],threadId);
  const active = records.some(r => running(r.status) || r.devicePending);
  const canStop = records.some(r => !!r.id && (!settled(r.status) || r.devicePending) && r.status !== "stopping");

  const request = useCallback(async (action: string, params: Record<string,unknown> = {}) => {
    const { result } = await client.request("agent/action", { threadId, action, ...params });
    const value = result as Snapshot;
    if (!value || !Array.isArray(value.records)) throw Error("AGENT_RESPONSE_INVALID");
    return value;
  }, [client,threadId]);

  const refresh = useCallback(async () => {
    if (writing.current || reading.current) return;
    reading.current = true;
    const version = ++generation.current;
    try {
      const value = await request("list");
      if (version === generation.current) { setSnapshot(value); setError(""); }
    } catch (reason) {
      if (version === generation.current) setError(errorText(reason));
    } finally { reading.current = false; }
  }, [request]);

  useEffect(() => {
    let closed = false, timer: number | undefined;
    void refresh();
    void new CodexiaGatewayAdapter(client).modelList().then(({result}) => {
      if (closed) return;
      const values = result as {data?:Model[]; models?:Model[]} | undefined;
      setModels(values?.data ?? values?.models ?? []);
      setModelError("");
    }).catch(reason => { if (!closed) setModelError(errorText(reason)); });
    const unsubscribe = client.subscribe(event => {
      if (!["gateway/reconnected","gateway/runtimeUnavailable","turn/completed","device/tool/completed","item/completed"].includes(event.method ?? "")) return;
      if (timer === undefined) timer = window.setTimeout(() => { timer = undefined; void refresh(); }, 250);
    });
    return () => {
      generation.current++;
      closed = true;
      reading.current = false;
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, [client, refresh]);
  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => void refresh(), 2200);
    return () => window.clearInterval(timer);
  }, [active,refresh]);

  async function act(action: string, params: Record<string, unknown> = {}) {
    if (writing.current) return;
    const key = action + "/" + (params.id ?? "");
    if (action === "spawn" || action === "guide") {
      const signature = JSON.stringify(params);
      const retry = retries.current.get(key);
      const id = retry?.signature === signature ? retry.id : crypto.randomUUID();
      // A transport timeout does not authorize a second delegation.
      retries.current.set(key, { signature, id });
      params = { ...params, requestId: id };
    }
    const version = ++generation.current;
    writing.current = true;
    setBusy(true);
    setActionError("");
    try {
      const value = await request(action, params);
      if (version !== generation.current) return;
      retries.current.delete(key);
      setSnapshot(value);
      setError("");
      if (action === "spawn") { setTask(""); setReport(false); }
      if (action === "guide") setGuide(undefined);
      if (action === "collect") setReport(true);
    } catch (reason) {
      if (version === generation.current) setActionError(errorText(reason));
    } finally { writing.current = false; setBusy(false); }
  }

  return <section className="agent-board" aria-label={tr("子代理任务","Agent tasks")}>
    <header className="agent-line">
      <strong>{tr("子任务","Agent tasks")}{snapshot ? ` · ${records.length}` : ""}</strong>
      {snapshot?.parentId && <button type="button" onClick={() => openThread(snapshot.parentId!)}>{tr("上级对话","Parent")}</button>}
      <button type="button" disabled={busy} onClick={() => void refresh()}><UiIcon name="refresh"/>{tr("刷新","Refresh")}</button>
      {canStop && <button className="agent-stop" type="button" disabled={busy} onClick={() => void act("stopAll")}>{tr("停止全部子任务","Stop all children")}</button>}
    </header>
    {error && <div role="alert">{error}</div>}
    {actionError && <div role="alert"><span>{actionError}</span>
      {/timeout|timed out|connection|RESPONSE_LOST|超时|断开/i.test(actionError) && <p>{tr("请求未确认。保持内容不变重试，系统会核对原提交。","The request is unconfirmed. Retry with the same details to check the original submission.")}</p>}
    </div>}
    {!snapshot && !error && <p role="status">{tr("正在读取任务…","Loading tasks…")}</p>}
    {!online && <p role="status">{tr("设备离线，可查看记录和请求停止。请连接原设备后再委派。","Device offline. You can inspect or stop tasks. Reconnect the original device before delegating.")}</p>}
    {snapshot && <form className="agent-new" onSubmit={e => {
      e.preventDefault();
      void act("spawn", {role:role.trim(),task:task.trim(),readOnly:readOnly || snapshot.readOnly,...(model ? {model} : {})});
    }}>
      <div className="agent-fields">
        <label>{tr("代理角色","Role")}<input aria-label={tr("代理角色","Role")} required disabled={busy} value={role} placeholder={tr("例如，代码审查员","e.g. Code reviewer")} onChange={e => setRole(e.target.value)}/></label>
        <label>{tr("模型","Model")}<select disabled={busy} value={model} onChange={e => setModel(e.target.value)}>
          <option value="">{tr("沿用当前模型","Inherit model")}</option>
          {models.map(row => <option key={row.model || row.id} value={row.model || row.id}>{row.displayName || row.model || row.id}</option>)}
        </select></label>
      </div>
      {modelError && <p role="alert">{modelError}</p>}
      <label>{tr("任务范围与交付内容","Scope and deliverable")}<textarea aria-label={tr("任务范围与交付内容","Scope and deliverable")} rows={3} required disabled={busy} value={task} onChange={e => setTask(e.target.value)} placeholder={tr("说明目标、涉及的文件及如何验证","Describe the goal, files and verification steps")}/></label>
      <div className="agent-line">
        <label className="agent-scope"><input type="checkbox" checked={snapshot.readOnly || readOnly} disabled={busy || snapshot.readOnly} onChange={e => setReadOnly(e.target.checked)}/>{tr("只读分析","Read only")}</label>
        <button type="submit" className="agent-primary" disabled={busy || !online || !task.trim() || !role.trim()}>{tr("委派任务","Delegate")}</button>
      </div>
      <p>{tr("沿用当前设备、项目规则和权限上限。","Inherits this device, project rules and permission ceiling.")} {projectRoot}</p>
      {!readOnly && !snapshot.readOnly && <p className="agent-warning">{tr("多个任务共用工作区。请分开写入范围并核对文件版本，命令也可能修改目录外的文件。","Tasks share a workspace. Assign separate files and check versions. Commands can also modify files outside this folder.")}</p>}
    </form>}
    {snapshot && !records.length && <p>{tr("暂无子任务。可以在这里委派，也可以在对话中要求模型分工。","No child tasks yet. Delegate here or ask the model to divide the work in chat.")}</p>}
    {!!records.length && <div className="agent-line" aria-live="polite">
      <strong>{tr("已完成","Completed")} {records.length - (snapshot?.unfinished ?? 0)} / {records.length}</strong>
      <button type="button" disabled={busy} onClick={() => report ? setReport(false) : void act("collect")}>{report ? tr("查看详情","Details") : tr("汇总结果","Collect results")}</button>
    </div>}
    {snapshot?.next && <p role="status">{tr("有任务在排队。若当前对话占用了最后一个名额，请先结束当前轮次，系统会继续调度。","Some tasks are queued. Finish the current turn to free a slot if needed.")}</p>}
    {records.map((r,index) => !r.id ? <p role="alert" key={index}>{tr("归属无法核实，已阻止操作。","Unverified ownership. Actions are blocked.")}</p> :
      <article key={r.id} className="agent-record" style={{marginInlineStart: Math.min(4, Math.max(0,r.depth - 1)) * 12}}>
        <div className="agent-line">
          <strong>{r.role}</strong>
          <span className="agent-status" data-state={r.status}>{r.waitingForApproval ? tr("等待审批","Awaiting approval") : stateNames[r.status]?.[locale] ?? r.status}</span>
        </div>
        {!report && <p className="agent-meta">{[r.model, r.deviceId, r.readOnly ? tr("只读","Read only") : modes[r.permission]?.[locale], `${Math.floor(r.elapsedMs / 1000)}s`, r.archived ? tr("已归档","Archived") : ""].filter(Boolean).join(" · ")}</p>}
        <p className="agent-task">{r.task}</p>
        {r.devicePending && <p role="status">{tr("设备操作尚未确认结束，汇总结果可重新核对。","Device work may still be running. Collect results to check again.")}</p>}
        {r.result && <p className="agent-result">{r.result}{r.result.length === 4000 && tr("… 详见子对话","… See child conversation")}</p>}
        {report && !r.result && <p>{r.status === "completed" ? tr("未收到摘要，请查看子对话。","No summary received. Open the child conversation.") : tr("此项尚未完成。","This task is incomplete.")}</p>}
        {r.error && <div role="alert">{r.error}</div>}
        {r.guideError && <div role="alert">{r.guideError}</div>}
        {!!r.changedFiles?.length && <details><summary>{tr("已确认的文件改动","Confirmed file changes")} · {r.changedFiles.length}</summary>{r.changedFiles.map(file => <p key={file}>{file}</p>)}</details>}
        <div className="agent-line">
          {r.threadId && <button type="button" onClick={() => openThread(r.threadId!)}><UiIcon name="chat"/>{tr("打开对话","Open chat")}</button>}
          {!report && r.threadId && !r.archived && (settled(r.status) || r.status === "running") &&
            <button type="button" disabled={busy || !online} onClick={() => setGuide(guide?.id === r.id ? undefined : {id:r.id,message:""})}>{tr("追加指导","Guide")}</button>}
          {!report && <button type="button" disabled={busy} onClick={() => { setRole(r.role); setReadOnly(r.readOnly); setModel(models.some(m => (m.model || m.id) === r.model) ? r.model! : ""); }}>{tr("复用角色","Reuse role")}</button>}
          {(!settled(r.status) || r.devicePending) && <button className="agent-stop" type="button" disabled={busy || r.status === "stopping"} onClick={() => void act("stop",{id:r.id})}>{tr("停止","Stop")}</button>}
        </div>
        {guide?.id === r.id && !report && <form className="agent-guide" onSubmit={e => {e.preventDefault();void act("guide",{id:r.id,message:guide.message.trim()});}}>
          <textarea rows={2} aria-label={tr("指导内容","Guidance")} required disabled={busy} value={guide.message} onChange={e => setGuide({...guide,message:e.target.value})}/>
          <button type="submit" className="agent-primary" disabled={busy || !online || !guide.message.trim()}>{tr("发送指导","Send guidance")}</button>
        </form>}
      </article>)}
  </section>;
}
