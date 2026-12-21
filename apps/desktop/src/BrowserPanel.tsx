// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useCallback, useEffect, useRef, useState } from "react";
import type { WorkbenchProps } from "./workbench-client";
import { BrowserCapture } from "./browser-capture";
import { BrowserNetwork } from "./browser-network";
import { errorLabel, pageUrl, readSession, type Action, type Capture, type ElementRef, type Readout, type Retrieval, type Session } from "./browser-client";
import "./browser-panel.css";

export function BrowserPanel(props:WorkbenchProps) {
  return <DeviceBrowser key={props.threadId} {...props}/>;
}

function DeviceBrowser({call,client,online,language}:WorkbenchProps) {
  const english=language.startsWith("en");
  const text=(cn:string,en:string)=>english?en:cn;
  const [sessions,setSessions]=useState<Session[]>([]);
  const [id,setId]=useState("");
  const current=sessions.find(item=>item.sessionId===id);
  const [browsers,setBrowsers]=useState<string[]>([]);
  const [profile,setProfile]=useState("default");
  const [product,setProduct]=useState("default");
  const [visible,setVisible]=useState(true);
  const [address,setAddress]=useState("");
  const [page,setPage]=useState<Readout>();
  const [capture,setCapture]=useState<Capture>();
  const [field,setField]=useState<ElementRef>();
  const [input,setInput]=useState("");
  const [retrieval,setRetrieval]=useState<{output:Retrieval;request:Action}>();
  const [request,setRequest]=useState<Action>();
  const [error,setError]=useState<unknown>();
  const [notice,setNotice]=useState("");
  const [busy,setBusy]=useState(false);
  const epoch=useRef(0);
  const active=useRef(false);
  const dialog=useRef<HTMLDialogElement>(null);
  const latest=useRef(call);
  latest.current=call;
  const clearPage=useCallback(()=>{
    setPage(undefined); setCapture(undefined); setField(undefined); setInput("");
  },[]);
  const disabled=busy || !online;

  useEffect(()=>{
    const node=dialog.current;
    if (request && !node?.open) node?.showModal();
    if (!request && node?.open) node.close();
  },[request]);
  const refresh=useCallback(async()=>{
    if(!online || active.current)return;
    const token=++epoch.current;
    active.current=true;setBusy(true);setRequest(undefined);setError(undefined);clearPage();
    try {
      const response=await latest.current("browser","status",{});
      if(token!==epoch.current)return;
      if(!Array.isArray(response.browsers) || !Array.isArray(response.sessions))throw Error("BROWSER_INVALID_RESULT");
      const rows=response.sessions.map(readSession);
      setSessions(rows);
      setBrowsers(response.browsers.filter((b):b is string=>typeof b==="string"));
      setId(old=>rows.some(item=>item.sessionId===old)?old:rows[0]?.sessionId??"");
    } catch(failure){if(token===epoch.current)setError(failure);}
    finally{if(token===epoch.current){active.current=false;setBusy(false);}}
  },[online,client,clearPage]);
  useEffect(()=>{
    active.current=false;
    setBusy(false);
    if(online)void refresh();
    else { clearPage(); setRequest(undefined); setRetrieval(undefined); }
    return ()=>{epoch.current++;};
  },[online,refresh,clearPage]);
  const run=async (job:Action)=>{
    if(!online || active.current)return;
    const {action,params,target}=job;
    const token=++epoch.current;
    setRequest(undefined);setBusy(true);active.current=true;setNotice("");setError(undefined);
    try {
      if(target && (target.sessionId!==current?.sessionId || target.generation!==current.generation)) throw Error("BROWSER_STALE_PAGE");
      const result=await latest.current("browser",action,{
        ...params,confirmed:true,...(target ? {sessionId:target.sessionId,generation:target.generation} : {}),
      });
      if(token!==epoch.current)return;
      if(["fetch","search","download"].includes(action)){
        if(result.origin!=="deviceNetwork" || typeof result.sourceUrl!=="string")throw Error("BROWSER_INVALID_RESULT");
        setRetrieval({output:result as Retrieval,request:job});
        return;
      }
      if(action==="close"){
        if(!result.closed)throw Error("BROWSER_CLOSE_UNKNOWN");
        setSessions(list=>list.filter(row=>row.sessionId!==id));
        setId("");setAddress("");clearPage();return;
      }
      const changed=readSession(result);
      if(target && changed.sessionId!==target.sessionId)throw Error("BROWSER_STALE_PAGE");
      setSessions(list=>[changed,...list.filter(row=>row.sessionId!==changed.sessionId)]);
      setId(changed.sessionId);setAddress(changed.sourceUrl??"");
      if(action==="inspect") {
        const details=result.page as Readout;
        if(!details || !Array.isArray(details.elements))throw Error("BROWSER_INVALID_RESULT");
        setPage(details);setField(undefined);setInput("");
      } else if (action==="capture"||action==="annotate") {
        const image=result.capture as Capture;
        if(!image || typeof image.dataBase64!=="string" || !Array.isArray(image.marks))throw Error("BROWSER_INVALID_RESULT");
        setCapture(image);
        if(typeof result.path==="string")setNotice(result.path);
      } else clearPage();
    } catch(failure) {
      if(token!==epoch.current)return;
      setError(failure);
      if(/STALE_PAGE|TARGET_GONE|TAKEOVER_ACTIVE/.test(String(failure)))clearPage();
    } finally {
      if(token===epoch.current){active.current=false;setBusy(false);}
    }
  };
  const onPage=(action:string,description:string,params:Record<string,unknown>={})=>{
    if(current)setRequest({action,description,params,target:current});
  };
  const navigate=(raw:string)=>{
    try{
      const url=pageUrl(raw);
      const description=text("在本机浏览器打开并加载该网站及其资源","Open this site and its resources on the device")+" · "+url;
      if(current)onPage("navigate",description,{url});
      else setRequest({action:"open",description:description+" · "+text("资料","Profile")+" "+profile,params:{url,browser:product,profile,visible}});
    }catch(failure){setError(failure);}
  };
  const inspect=(offset=0)=>onPage("inspect",text("读取本机页面可见正文和可操作元素","Read visible page text and controls from this device"),{offset});
  const select=(next:string)=>{
    if(disabled)return;
    clearPage();setId(next);setAddress(sessions.find(row=>row.sessionId===next)?.sourceUrl??"");setNotice("");setError(undefined);
  };
  const paused=current?.paused===true;
  return <section className="browser-panel" aria-label={text("本机浏览器","Device browser")}>
    <div className="browser-row">
      <select aria-label={text("隔离会话","Isolated session")} value={id} disabled={disabled} onChange={e=>select(e.target.value)}>
        <option value="">{text("新建隔离会话","New isolated session")}</option>
        {sessions.map(row=><option key={row.sessionId} value={row.sessionId}>{row.browser} · {row.profile} {row.paused?"Ⅱ":""}</option>)}
      </select>
      <button disabled={disabled} type="button" onClick={()=>void refresh()}>{text("刷新会话","Refresh sessions")}</button>
    </div>
    {!online&&<p role="status">{text("设备离线，恢复连接后请重新核对浏览器。","Device offline. Recheck sessions when it reconnects.")}</p>}
    {!!error&&<p className="browser-alert" role="alert">{errorLabel(error,english)}</p>}
    {busy&&<p role="status">{text("正在等待设备响应…","Waiting for the device…")}</p>}
    {notice&&<p role="status">{text("已保存到本机","Saved on device")} · <code>{notice}</code></p>}
    {!current&&<>
      <p>{text("浏览器资料按用户、设备和对话独立保存。登录与敏感输入请在本机窗口完成。","Profiles are isolated by user, device and chat. Sign in and enter sensitive data in the device window.")}</p>
      {browsers.length===0&&!busy&&<p className="browser-alert">{text("未找到 Edge 或 Chrome，仍可使用本机网络搜索与抓取。","Edge or Chrome was not found. Device search and fetch remain available.")}</p>}
      <div className="browser-row">
        <select disabled={disabled} aria-label={text("浏览器","Browser")} value={product} onChange={e=>setProduct(e.target.value)}>
          <option value="default">{text("自动选择","Automatic")}</option>
          {browsers.map(name=><option key={name}>{name}</option>)}
        </select>
        <input disabled={disabled} aria-label={text("资料名称","Profile name")} value={profile} onChange={e=>setProfile(e.target.value)}/>
      </div>
      <label className="browser-row"><input type="checkbox" checked={visible} disabled={disabled} onChange={e=>setVisible(e.target.checked)}/>
        {text("显示本机窗口，允许人工接管","Show a device window for manual takeover")}</label>
    </>}
    {current&&<>
      <div className="browser-location">
        <small>{text("本机浏览器","Device browser")} · {current.browser} · {current.profile} · {text("页面版本","Page")} {current.generation}</small>
        {!paused&&<code>{current.sourceUrl}</code>}
        {current.blockedUrl&&<small>{text("已阻止未授权请求","Blocked unapproved request")} · {current.blockedUrl}</small>}
      </div>
      {paused&&<p role="status">{text("人工接管中。请在本机完成操作，核对当前账号后再交还。","Manual control is active. Finish on the device and verify the account before resuming.")}</p>}
      <div className="browser-row">
        {current.visible && (paused ? <button disabled={disabled} onClick={()=>onPage("resume",text("已核对本机账号，交还此标签页的操作权限","I verified the local account. Resume control of this tab."))}>{text("交还控制","Resume control")}</button>
          : <button disabled={disabled} onClick={()=>void run({action:"takeover",description:"",target:current,params:{}})}>{text("人工接管","Take over")}</button>)}
        <button disabled={disabled} onClick={()=>onPage("close",text("关闭本机隔离窗口。未保存的页面输入将丢失，登录资料会保留。","Close this isolated browser. Unsaved page input will be lost. The profile will remain."))}>{text("关闭浏览器","Close browser")}</button>
      </div>
    </>}
    {!paused&&<form className="browser-row" onSubmit={event=>{event.preventDefault();navigate(address);}}>
      <input required disabled={disabled} placeholder="http://localhost:3000" aria-label={text("网页地址","Page URL")} value={address} onChange={e=>setAddress(e.target.value)}/>
      <button type="submit" disabled={disabled||(!current&&(!browsers.length||!profile.trim()))}>{text("打开网页","Open page")}</button>
    </form>}
    {current&&!paused&&<>
      <div className="browser-row">
        {([["back","后退","Back"],["forward","前进","Forward"],["reload","重新加载","Reload"]] as const).map(([action,cn,en])=>
          <button key={action} disabled={disabled} type="button" onClick={()=>onPage(action,text(cn,en))}>{text(cn,en)}</button>)}
        <button disabled={disabled} onClick={()=>inspect()}>{text("检查页面","Inspect page")}</button>
        <button disabled={disabled} onClick={()=>onPage("capture",text("截图可能包含私人内容，请先核对本机窗口。","The screenshot may include private information. Check the device window first."))}>{text("截图预览","Preview screenshot")}</button>
        {[-500,500].map(dy=><button key={dy} disabled={disabled} onClick={()=>onPage("scroll",dy>0?text("向下滚动","Scroll down"):text("向上滚动","Scroll up"),{dy})}>
          {dy>0?text("下滚","Down"):text("上滚","Up")}</button>)}
      </div>
      {capture&&<BrowserCapture key={capture.id+":"+capture.version} capture={capture} english={english} disabled={disabled}
        apply={(mark,savePath)=>onPage("annotate",savePath?text("保存本机截图","Save screenshot on device")+" · "+savePath:text("标注当前截图","Annotate the current screenshot"),
          {captureId:capture.id,version:capture.version,...(mark?{marks:[mark]}:{}),...(savePath?{savePath}:{})})}/>}
      {page&&<div className="browser-response">
        <strong>{page.title}</strong>
        {page.sensitive&&<p className="browser-alert">{text("检测到登录或敏感输入，请人工接管。","Sign-in or sensitive input detected. Take over manually.")}</p>}
        {page.text&&<pre>{page.text}</pre>}
        {page.more&&<button disabled={disabled} onClick={()=>inspect(page.nextOffset)}>{text("下一段","Next part")}</button>}
        {page.elements.map(el=><div className="browser-row" key={el.ref}>
          <span>{el.label||el.tag}</span>
          {el.manual ? <small>{text("需人工操作","Manual only")}</small>
            : el.editable ? <button disabled={disabled || el.disabled} onClick={()=>{setField(el);setInput("");}}>{text("填写","Fill")}</button>
            : <button disabled={disabled || el.disabled} onClick={()=>onPage("click",text("点击可能提交或发送内容","Clicking may submit or send data")+" · "+(el.label||el.tag)+(el.href?" → "+el.href:""),{ref:el.ref,allowSubmit:el.submit})}>{text("点击","Click")}</button>}
        </div>)}
        {field&&<form onSubmit={e=>{e.preventDefault();onPage("fill",text("向本机页面填写普通文字","Fill this device field with plain text")+" · "+field.label,{ref:field.ref,text:input});}}>
          <small>{text("请勿填写密码、令牌或验证码。","Never enter passwords, tokens or one-time codes here.")}</small>
          <input autoComplete="off" required disabled={disabled} aria-label={field.label||field.tag} value={input} onChange={e=>setInput(e.target.value)}/>
          <button disabled={disabled}>{text("确认填写","Fill field")}</button>
        </form>}
      </div>}
    </>}
    <BrowserNetwork english={english} disabled={disabled || paused} ask={setRequest} invalid={setError} open={navigate} output={retrieval?.output}
      more={retrieval?()=>setRequest({...retrieval.request,params:{...retrieval.request.params,offset:retrieval.output.nextOffset}}):undefined}/>
    <dialog className="wb-impact" ref={dialog} onCancel={()=>setRequest(undefined)}>
      {request&&<>
        <strong>{text("确认本机浏览器操作","Confirm device browser action")}</strong>
        <p>{request.description}</p>
        {request.target&&!request.target.paused&&<code>{request.target.sourceUrl}</code>}
        <div className="browser-row">
          <button type="button" onClick={()=>setRequest(undefined)}>{text("取消","Cancel")}</button>
          <button type="button" disabled={disabled} onClick={()=>void run(request)}>{text("确认执行","Confirm")}</button>
        </div>
      </>}
    </dialog>
  </section>;
}
