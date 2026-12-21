// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { parseSession, readPage, TerminalInput, type Session, type TerminalCall } from "./terminal-client";

type Props = {
  id: string;
  call: TerminalCall;
  online: boolean;
  revision: number;
  english: boolean;
  changed: (value: Session) => void;
  totalBytes: number;
};

export function TerminalViewport({id, call, online, revision, english, changed, totalBytes}: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<{terminal:Terminal; fit:FitAddon} | null>(null);
  const input = useRef<TerminalInput | null>(null);
  const [pendingPaste,setPendingPaste] = useState<string>();
  const [received,setReceived] = useState(0);
  const [phase,setPhase] = useState<"attaching"|"ready"|"readonly"|"failed"|"uncertain">("attaching");
  const [resizeError,setResizeError] = useState(false);
  const [retry,setRetry] = useState(0);
  const text = (cn:string,en:string) => english ? en : cn;

  useLayoutEffect(() => {
    if (!host.current) return;
    const terminal = new Terminal({
      allowProposedApi:true, disableStdin:true, cursorBlink:true, scrollback:5000,
      fontFamily:'"Cascadia Mono", Menlo, Consolas, monospace', fontSize:13, lineHeight:1.15,
      theme:{background:"#14171b", foreground:"#e1e7ef", cursor:"#f3f6fb", selectionBackground:"#385381"},
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.loadAddon(new Unicode11Addon());
    terminal.unicode.activeVersion = "11";
    terminal.open(host.current);
    view.current = {terminal,fit};
    const resize = new ResizeObserver(() => {
      if (host.current?.clientWidth && host.current.clientHeight) fit.fit();
    });
    resize.observe(host.current);
    fit.fit();
    return () => {
      resize.disconnect();
      view.current = null;
      terminal.dispose();
    };
  }, []);

  useEffect(() => {
    setPendingPaste(undefined);
    const terminal = view.current?.terminal;
    if (!terminal || !online) return;
    let closed = false;
    let offset = 0;
    let timer: number | undefined, sizeTimer: number | undefined;
    let active = false, resizing = false, failedInput = false;
    let applied = "";
    const disable = () => {
      terminal.options.disableStdin = true;
      input.current?.dispose();
      input.current = null;
    };
    const unknown = () => {
      if (closed) return;
      failedInput = true;
      disable();
      setPhase("uncertain");
    };
    const resize = async () => {
      if (closed || !active || resizing) return;
      const {cols,rows} = terminal;
      const key = cols+"x"+rows;
      if (key === applied) return;
      resizing = true;
      try {
        parseSession(await call("resize",{sessionId:id,cols,rows}),id);
        if (!closed) { applied = key; setResizeError(false); }
      } catch { if (!closed) setResizeError(true); }
      finally {
        resizing = false;
        if (!closed && (terminal.cols !== cols || terminal.rows !== rows)) void resize();
      }
    };
    const sizeListener = terminal.onResize(() => {
      window.clearTimeout(sizeTimer);
      sizeTimer = window.setTimeout(() => void resize(), 120);
    });
    const encoder = new TextEncoder();
    const listener = terminal.onData(value => input.current?.send(value === "\x03" ? "interrupt" : encoder.encode(value)));
    const binary = terminal.onBinary(value => input.current?.send(Uint8Array.from(value, ch => ch.charCodeAt(0))));

    // A single bounded pull is outstanding. The emulator acknowledges each
    // byte page before we request more. Its UTF-8 decoder spans page edges.
    async function attach(emulator:Terminal) {
      setPhase("attaching");
      setResizeError(false);
      setReceived(0);
      const info = parseSession(await call("attach",{sessionId:id}),id);
      if (closed) return;
      emulator.reset();
      emulator.options.disableStdin = true;
      changed(info);
      active = info.status === "running";
      applied = info.cols+"x"+info.rows;
      if (active) void resize();
      async function poll() {
        const block = await call("read",{sessionId:id,offset,limit:64*1024});
        if (closed) return;
        const {session,bytes,next} = readPage(block,id,offset);
        if (bytes.length) await new Promise<void>(resolve => emulator.write(bytes,resolve));
        if (closed) return;
        changed(session);
        active = session.status === "running";
        offset = next;
        setReceived(next);
        if (!active) {
          disable();
          setPhase("readonly");
        } else if (!input.current && !failedInput && offset >= info.totalBytes) {
          // The historical terminal can contain cursor/device queries. Only
          // attach stdin after replay to avoid answering old requests twice.
          if (session.inputError || session.lastAcceptedSequence !== session.lastWrittenSequence) unknown();
          else {
            input.current = new TerminalInput(session,call,unknown);
            emulator.options.disableStdin = false;
            setPhase("ready");
          }
        }
        if (offset < session.totalBytes || session.running) {
          const delay = offset < session.totalBytes ? 0 : document.hidden ? 1000 : bytes.length ? 30 : 180;
          timer = window.setTimeout(() => void poll().catch(failed), delay);
        }
      }
      await poll();
    }
    const failed = () => {
      if (closed) return;
      disable();
      setPhase("failed");
    };
    void attach(terminal).catch(failed);
    return () => {
      closed = true;
      window.clearTimeout(timer);
      window.clearTimeout(sizeTimer);
      sizeListener.dispose();
      listener.dispose();
      binary.dispose();
      if (view.current?.terminal === terminal) disable();
      else { input.current?.dispose(); input.current = null; }
    };
  }, [id, call, online, changed, revision, retry]);

  return <>
    <div className="terminal-viewport" ref={host} data-terminal-phase={online?phase:"offline"} data-terminal-offset={received}
      onKeyDown={event => event.stopPropagation()}
      onPasteCapture={event => {
        const data = event.clipboardData.getData("text/plain");
        if (/[\r\n\x1b]/.test(data)) {
          event.preventDefault();
          event.stopPropagation();
          if (input.current) setPendingPaste(data);
        }
      }} />
    {pendingPaste && online && <div className="terminal-confirm" role="alert">
      {text("粘贴内容可能立即执行命令。确认粘贴吗？","The pasted text may run commands immediately. Paste it?")}
      <button type="button" onClick={()=>setPendingPaste(undefined)}>{text("取消","Cancel")}</button>
      <button type="button" onClick={()=>{if (input.current) view.current?.terminal.paste(pendingPaste);setPendingPaste(undefined);}}>{text("确认粘贴","Paste")}</button>
    </div>}
    <div className="terminal-stream-state" role="status">
      <span>{text("已读取","Read")} {received.toLocaleString()}{totalBytes > received ? " / " + totalBytes.toLocaleString() : ""} B</span>
      {!online ? <span>{text("设备连接已断开。恢复后将核对会话，输入不会重发。","Disconnected. The session will be checked on reconnect. Input will not be resent.")}</span>
        : phase === "ready" ? <button type="button" onClick={()=>input.current?.send("interrupt")}>{text("中断","Interrupt")} Ctrl+C</button>
        : phase === "attaching" ? <span>{text("正在恢复终端…","Restoring terminal…")}</span>
        : phase === "readonly" ? <span>{text("只读记录","Read-only log")}</span>
        : <span className="terminal-warning">{phase === "uncertain"
          ? text("输入结果待核对，未自动重发。","Input unconfirmed. Nothing was resent.")
          : text("无法读取终端，请重新连接或刷新列表。","Cannot read this terminal. Reconnect or refresh the list.")}</span>}
      {online && resizeError && <span className="terminal-warning">{text("尺寸更新失败","Resize failed")}</span>}
      {online && (phase === "failed" || phase === "uncertain" || resizeError) &&
        <button type="button" onClick={()=>setRetry(value=>value+1)}>{text("重新核对","Check again")}</button>}
    </div>
  </>;
}
