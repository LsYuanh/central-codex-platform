// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { currentLanguage } from "./i18n";

// A whole transcript can ask for Markdown at once. Share a single load and a
// single deadline, without letting a late import replace a newer retry.
export function deferredView<P extends object>(
  load: () => Promise<ComponentType<P>>,
  preview?: (props:P) => ReactNode,
  timeoutMs=15_000,
) {
  type State = {phase:"idle"|"pending"|"failed"} | {phase:"ready"; View:ComponentType<P>};
  let state:State={phase:"idle"};
  let generation=0;
  const snapshot=()=>state;
  const listeners=new Set<()=>void>();
  const subscribe=(listener:()=>void)=>{
    listeners.add(listener);
    return ()=>{listeners.delete(listener);};
  };
  function update(next:State){
    state=next;
    for(const notify of listeners)notify();
  }
  function start(){
    if(state.phase==="ready"||state.phase==="pending")return;
    const own=++generation;
    update({phase:"pending"});
    const finish=(next:State)=>{
      if(generation!==own||state.phase!=="pending")return;
      clearTimeout(deadline);
      update(next);
    };
    const deadline=setTimeout(()=>finish({phase:"failed"}),timeoutMs);
    void Promise.resolve().then(load).then(View=>{
      finish(View?{phase:"ready",View}:{phase:"failed"});
    },()=>finish({phase:"failed"}));
  }
  return function DeferredView(props:P){
    const result=useSyncExternalStore(subscribe,snapshot);
    useEffect(()=>{if(state.phase==="idle")start();},[]);
    if(result.phase==="ready")return <result.View {...props}/>;
    const en=currentLanguage()==="en";
    if(result.phase!=="failed")return preview?.(props)??<p role="status">{en?"Loading…":"正在载入…"}</p>;
    return <>
      {preview?.(props)}
      <div role="alert" className="deferred-error">
        <span>{preview?(en?"Showing plain text.":"暂以纯文本显示。"):(en?"Could not load the panel.":"面板未能加载。")}</span>
        <button type="button" className="button-secondary" onClick={start}>{en?"Retry":"重新加载"}</button>
      </div>
    </>;
  };
}
