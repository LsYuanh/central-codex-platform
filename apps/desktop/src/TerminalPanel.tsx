// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkbenchProps } from "./workbench-client";
import { parseSession, type Session, type TerminalCall } from "./terminal-client";
import { TerminalViewport } from "./terminal-viewport";
import "./terminal-panel.css";

type Confirm = "command" | "terminate" | "export" | "forget";

export function TerminalPanel(props: WorkbenchProps) {
  return <TerminalWorkspace key={props.threadId} {...props}/>;
}

function TerminalWorkspace({call,client,language,online,projectRoot}:WorkbenchProps) {
  const english = language.startsWith("en");
  const text = (cn:string,en:string) => english ? en : cn;
  const latest = useRef(call);
  latest.current = call;
  const rpc = useCallback<TerminalCall>((action,params) => latest.current("terminal",action,params), [client]);
  const [sessions,setSessions] = useState<Session[]>([]);
  const [id,setId] = useState("");
  const session = sessions.find(row => row.sessionId === id);
  const [profiles,setProfiles] = useState<string[]>([]);
  const [shell,setShell] = useState("default");
  const [backend,setBackend] = useState("");
  const [cwd,setCwd] = useState(projectRoot ?? "");
  const [command,setCommand] = useState("");
  const [path,setPath] = useState("");
  const [launch,setLaunch] = useState(false);
  const [confirm,setConfirm] = useState<Confirm>();
  const [busy,setBusy] = useState(false);
  const [revision,setRevision] = useState(0);
  const [failure,setFailure] = useState("");
  const [saved,setSaved] = useState<{path:string,bytes:number}>();
  const generation = useRef(0);
  const locked = useRef(false);

  const refresh = useCallback(async () => {
    if (!online || locked.current) return;
    const token = ++generation.current;
    setBusy(true);
    setFailure("");
    setConfirm(undefined);
    try {
      const result = await rpc("list");
      if (token !== generation.current) return;
      if (!Array.isArray(result.sessions) || !Array.isArray(result.profiles)) throw Error("TERMINAL_INVALID_RESULT");
      const available = result.sessions.map(item => parseSession(item));
      setSessions(available);
      setProfiles(result.profiles.filter((item):item is string => typeof item === "string"));
      setBackend(typeof result.backend === "string" ? result.backend : "");
      setId(current => available.some(s => s.sessionId === current) ? current : available[0]?.sessionId ?? "");
      setLaunch(!available.length);
      setRevision(value=>value+1);
    } catch {
      if (token === generation.current) setFailure("list");
    } finally {
      if (token === generation.current) setBusy(false);
    }
  },[rpc,online]);

  useEffect(() => {
    setBusy(false);
    if (online) void refresh();
    return () => { generation.current++; locked.current = false; };
  },[online,refresh]);

  const changed = useCallback((value:Session) => {
    setSessions(current => {
      const previous = current.find(item => item.sessionId === value.sessionId);
      if (!previous || (!previous.running && value.running)) return current;
      if (previous.status === value.status && previous.totalBytes === value.totalBytes && previous.cols === value.cols
        && previous.rows === value.rows && previous.outputError === value.outputError) return current;
      return current.map(item => item === previous ? value : item);
    });
  },[]);

  const perform = async (action:"open"|"terminate"|"export"|"forget") => {
    if (!online || busy || locked.current || (action !== "open" && !session)) return;
    locked.current = true;
    setBusy(true);
    setConfirm(undefined);
    setSaved(undefined);
    setFailure("");
    const token = ++generation.current;
    try {
      const value = await rpc(action, action === "open" ? {
        shell, ...(cwd.trim() ? {cwd:cwd.trim()} : {}), ...(command.trim() ? {command} : {}),
        cols:100, rows:30, confirmed:true,
      } : {sessionId:id,confirmed:true,...(action === "export" ? {path:path.trim()} : {})});
      if (token !== generation.current) return;
      switch(action) {
        case "open": {
          const opened = parseSession(value);
          setSessions(current => [opened,...current.filter(s=>s.sessionId!==opened.sessionId)]);
          setId(opened.sessionId);
          setLaunch(false);
          setCommand("");
          break;
        }
        case "terminate":
          changed(parseSession(value,id));
          if (value.running || value.status === "unknown") setFailure("stopping");
          break;
        case "forget": {
          if (value.forgotten !== true) throw Error("TERMINAL_FORGET_UNKNOWN");
          const remaining = sessions.filter(s=>s.sessionId!==id);
          setSessions(remaining);
          setId(remaining[0]?.sessionId ?? "");
          setLaunch(!remaining.length);
          break;
        }
        case "export":
          if (typeof value.path !== "string" || typeof value.bytes !== "number") throw Error("TERMINAL_LOG_EXPORT_UNKNOWN");
          setSaved({path:value.path,bytes:value.bytes});
          setPath("");
          break;
      }
    } catch (error) {
      if (token !== generation.current) return;
      const code = String(error).match(/TERMINAL_[A-Z_]+/)?.[0];
      setFailure(code ?? action);
    } finally {
      if (token === generation.current) { locked.current=false; setBusy(false); }
    }
  };

  function label(s:Session) {
    return s.status === "running" ? text("运行中","Running")
      : s.status === "terminating" ? text("正在终止","Stopping")
      : s.status === "unknown" ? text("退出结果待核对","Exit unconfirmed")
      : s.status === "terminated" ? text("已终止","Terminated") : text("已退出","Exited");
  }
  const disabled = !online || busy;
  const explanation = failure === "TERMINAL_DESTINATION_EXISTS" ? text("目标文件已存在，请使用新文件名。","The destination exists. Choose a new file name.")
    : failure === "TERMINAL_SHELL_UNAVAILABLE" ? text("无法启动该 Shell，请检查安装和目录。","Cannot start this shell. Check the installation and directory.")
    : failure === "TERMINAL_INVALID_DIRECTORY" ? text("工作目录不可用，请核对路径。","Check the working directory path.")
    : failure === "TERMINAL_PTY_UNAVAILABLE" ? text("系统无法创建伪终端。","The system could not create a pseudo terminal.")
    : failure === "list" ? text("无法读取会话，请刷新。","Could not list sessions. Refresh to retry.")
    : failure === "stopping" ? text("尚未确认进程树已回收，请刷新核对。","Process tree cleanup is not confirmed. Refresh to check.")
    : text("操作结果未确认。请先刷新核对会话或目标文件，系统不会重试。","Result unconfirmed. Refresh to check the session or destination before retrying.");

  return <section className="terminal-panel" aria-label={text("本机终端","Local terminal")}>
    <div className="terminal-tools">
      <span className="terminal-backend">{backend || "PTY"}</span>
      {!!sessions.length && <select aria-label={text("选择终端","Select terminal")} value={id} disabled={busy} onChange={event=>{
        setId(event.target.value); setLaunch(false); setConfirm(undefined); setSaved(undefined); setFailure("");
      }}>{sessions.map(s=><option key={s.sessionId} value={s.sessionId}>{s.shell} · {s.processId}</option>)}</select>}
      <button type="button" disabled={disabled} onClick={()=>{setLaunch(true);setConfirm(undefined);setSaved(undefined);setFailure("");}}>
        {text("新建终端","New terminal")}
      </button>
      <button type="button" disabled={disabled} aria-label={text("刷新","Refresh")} title={text("刷新","Refresh")} onClick={()=>void refresh()}>↻</button>
    </div>
    {!online && <p className="terminal-warning" role="status">{text("设备离线。请在设备上线后核对状态。","Device offline. Check status after reconnecting.")}</p>}
    {failure && <p className="terminal-warning" role="alert">{explanation} {failure.startsWith("TERMINAL_") && <code>{failure}</code>}</p>}
    {saved && <p role="status">{text("已保存原始日志","Saved raw log")} · {saved.bytes.toLocaleString()} B · <code>{saved.path}</code></p>}
    {launch && <form className="terminal-launch" onSubmit={event=>{
      event.preventDefault();
      if (command.trim()) setConfirm("command"); else void perform("open");
    }}>
      <label>Shell<select value={shell} onChange={event=>{setShell(event.target.value);setConfirm(undefined);}} disabled={disabled}>
        <option value="default">{text("系统默认","Default")} · {profiles[0]}</option>
        {profiles.map(item=><option key={item}>{item}</option>)}
      </select></label>
      <label>{text("本机工作目录","Local working directory")}
        <input disabled={disabled} value={cwd} placeholder={text("设备默认目录","Device default directory")} onChange={event=>{setCwd(event.target.value);setConfirm(undefined);}}/>
      </label>
      <label>{text("后台命令（可选）","Background command (optional)")}
        <textarea rows={2} spellCheck={false} disabled={disabled} value={command} placeholder={text("留空可打开交互式 Shell","Leave blank for an interactive shell")} onChange={event=>{setCommand(event.target.value);setConfirm(undefined);}}/>
      </label>
      <div className="terminal-actions">
        {session && <button type="button" disabled={busy} onClick={()=>{setLaunch(false);setConfirm(undefined);}}>{text("取消","Cancel")}</button>}
        <button type="submit" className="terminal-primary" disabled={disabled || !!confirm}>{command.trim()?text("运行命令","Run command"):text("启动交互终端","Start shell")}</button>
      </div>
    </form>}
    {confirm && <div className="terminal-confirm" role="alert">
      <span>{confirm === "command" ? text("将在本机执行上方命令。退出面板后任务会继续运行。","Run the command on this device? It will keep running after this panel closes.")
        : confirm === "terminate" ? text("终止此会话及其子进程？未保存的修改可能丢失。","Stop this session and its child processes? Unsaved work may be lost.")
        : confirm === "forget" ? text("移除此会话及其临时日志？已导出的文件会保留。","Remove this session and its temporary log? Exported files will remain.")
        : text("原始日志包含控制字符，可能含敏感信息。请指定本机新文件。","Raw output includes control codes and may contain sensitive data. Specify a new local file.")}</span>
      {confirm === "export" && <input value={path} aria-label={text("保存日志路径","Log file path")} placeholder={text("新文件路径","New file path")} onChange={e=>setPath(e.target.value)}/>}
      <button type="button" onClick={()=>setConfirm(undefined)}>{text("取消","Cancel")}</button>
      <button type="button" disabled={disabled || (confirm==="export" && !path.trim())}
        onClick={()=>void perform(confirm==="command"?"open":confirm)}>{text("确认","Confirm")}</button>
    </div>}
    {session && <>
      <div className="terminal-detail">
        <strong>{label(session)}</strong>
        <span>{session.cols} × {session.rows}</span>
        {session.exitCode != null && <span>{text("退出码","Exit")} {session.exitCode}</span>}
        {session.signal && <span>{session.signal}</span>}
        <code title={session.cwd}>{session.cwd}</code>
      </div>
      {session.outputError && <p role="alert" className="terminal-warning">{text("日志写入或读取失败，输出可能不完整。","The log could not be read or written. Output may be incomplete.")}</p>}
      <TerminalViewport key={id} id={id} changed={changed} online={online} call={rpc} revision={revision} english={english} totalBytes={session.totalBytes}/>
      <div className="terminal-actions">
        <button type="button" disabled={disabled} onClick={()=>setConfirm("export")}>{text("导出原始日志","Export raw log")}</button>
        <button type="button" className="terminal-stop" disabled={disabled || session.status === "terminating"} onClick={()=>setConfirm(session.running?"terminate":"forget")}>
          {session.running?text("终止进程树","Stop process tree"):text("移除记录","Remove log")}
        </button>
      </div>
    </>}
    {busy && <p role="status">{text("正在核对终端状态…","Checking terminal status…")}</p>}
    <p className="terminal-hint">{text("关闭面板后进程继续运行。设备代理断开连接会结束进程，临时日志在代理退出时清除。","Closing the panel keeps processes running. Agent disconnection stops them. Temporary logs expire when the Agent exits.")}</p>
  </section>;
}
