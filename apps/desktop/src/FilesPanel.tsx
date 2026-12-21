// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { WorkbenchProps } from "./workbench-client";
import "./files-panel.css";

type Entry=Record<string,unknown>;
type Call=WorkbenchProps["call"];
type FileInfo={
  origin:string;path:string;kind:string;version?:string;contentVersion?:string;
  bytes?:number;childCount?:number;
};
type Page={content:string;version:string;nextOffset:number;truncated:boolean;parts:number};
type Snapshot=FileInfo & {page?:Page;binary?:boolean};
type Action="open"|"reveal";
type Props=WorkbenchProps & {revision?:string;unavailable?:string};
const message=(e:unknown)=>e instanceof Error?e.message:String(e);
const safeNumber=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const position=(value:string)=>/^\d+$/.test(value)&&Number.isSafeInteger(Number(value))&&Number(value)>0;
const wrongBinding=/BINDING_MISMATCH|OWNER_MISMATCH|REMOTE_WORKSPACE_CHANGED|DEVICE_AUTH_REQUIRED|THREAD_DEVICE_MISMATCH/;
const changed=/VERSION_CONFLICT|FILE_TARGET_CHANGED|PATH_NOT_FOUND|NOT_A_FILE/;

function describe(code:string,en:boolean){
  const reasons:[RegExp,string,string][]=[
    [/FILE_TARGET_CHANGED/,"路径指向的目标已变更，请重新查看。","This path now points to a different target. Inspect it again."],
    [/VERSION_CONFLICT/,"文件版本已变化，请重新查看。","The file version changed. Inspect it again."],
    [/PATH_NOT_FOUND/,"未找到路径，文件可能已移走或删除。","Path not found. It may have been moved or deleted."],
    [/PERMISSION_DENIED/,"本机账号无权访问此路径。","Your device account cannot access this path."],
    [/EDITOR_MISSING|OPEN_FAILED/,"无法启动所选应用，请检查本机安装或改用其他应用。","Could not start the selected app. Check its installation or choose another app."],
    [/EDITOR_POSITION_INVALID/,"行号和列号须为正整数。","Line and column must be positive integers."],
    [/FILE_PAGE_INVALID|FILE_STATE_INVALID/,"设备返回的文件信息不完整，请刷新重试。","Incomplete file data from the device. Refresh to retry."],
    [/OPEN_UNCONFIRMED|RESULT_UNKNOWN|timeout|AGENT_DISCONNECTED/i,"操作结果未确认，请核对本机状态和操作回执。不会自动重试打开操作。","Result unconfirmed. Check the device and receipts. Open requests are never repeated automatically."],
    [wrongBinding,"设备或用户已变化，请检查绑定后重新查看。","User or device changed. Verify the binding and inspect again."],
  ];
  const match=reasons.find(([pattern])=>pattern.test(code));
  return match?match[en?2:1]:code;
}

async function inspect(call:Call,origin:string,verifyContent:boolean,expectedPath?:string):Promise<FileInfo>{
  const r=await call("files","inspect",{path:origin,verifyContent,expectedPath});
  if(r.source!=="client"||typeof r.path!=="string"||!r.path||typeof r.kind!=="string"
    ||(r.kind!=="directory"&&(!safeNumber(r.bytes)||typeof r.version!=="string")))throw Error("FILE_STATE_INVALID");
  if(expectedPath&&r.path!==expectedPath)throw Error("FILE_TARGET_CHANGED");
  return {origin,path:r.path,kind:r.kind,version:typeof r.version==="string"?r.version:undefined,
    contentVersion:typeof r.contentVersion==="string"?r.contentVersion:undefined,
    bytes:safeNumber(r.bytes)?r.bytes:undefined,childCount:safeNumber(r.childCount)?r.childCount:undefined};
}

async function read(call:Call,file:FileInfo,previous?:Page):Promise<Page>{
  const offset=previous?.nextOffset??0,version=previous?.version??file.contentVersion;
  const r=await call("files","read",{path:file.path,expectedPath:file.path,expectedVersion:file.version,offset,version});
  if(r.source!=="client"||r.path!==file.path||r.bytes!==file.bytes||version&&r.version!==version)
    throw Error("VERSION_CONFLICT");
  if(r.offset!==offset||!safeNumber(r.nextOffset)||!safeNumber(r.bytes)||r.nextOffset>r.bytes||r.nextOffset<offset
    ||r.truncated!==(r.nextOffset<r.bytes)||r.truncated&&r.nextOffset===offset
    ||typeof r.version!=="string"||typeof r.content!=="string")throw Error("FILE_PAGE_INVALID");
  return {content:(previous?.content??"")+r.content,version:r.version,nextOffset:r.nextOffset,
    truncated:r.truncated,parts:(previous?.parts??0)+1};
}
async function snapshot(call:Call,file:FileInfo):Promise<Snapshot>{
  if(["directory","image","document"].includes(file.kind))return file;
  try{return {...file,page:await read(call,file)};}
  catch(e){if(message(e).includes("ENCODING_UNSUPPORTED"))return {...file,binary:true};throw e;}
}

function same(file:FileInfo,next:FileInfo){
  return file.path===next.path&&file.kind===next.kind&&file.version===next.version
    &&file.bytes===next.bytes&&(!next.contentVersion||next.contentVersion===file.contentVersion);
}
function reading(node:HTMLPreElement|null,page?:Page){
  return !!node&&(document.activeElement===node||node.scrollTop!==0||node.scrollLeft!==0
    ||window.getSelection()?.containsNode(node,true)||(page?.parts??0)>1);
}

export function FilesPanel({call,client,language,projectRoot,online,available,revision,unavailable}:Props){
  const en=language==="en",t=(zh:string,english:string)=>en?english:zh;
  const ready=online&&!unavailable&&(available?.("files","inspect")??true);
  const [path,setPath]=useState(projectRoot??"");
  const [file,setFile]=useState<Snapshot>();
  const [editor,setEditor]=useState("default"),[line,setLine]=useState("1"),[column,setColumn]=useState("1");
  const [confirm,setConfirm]=useState<Action>();
  const [busy,setBusy]=useState(false),[watch,setWatch]=useState(true);
  const [stale,setStale]=useState(""),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [changes,setChanges]=useState(0);
  const preview=useRef<HTMLPreElement>(null);
  const epoch=useRef(0),session=useRef(client),recheck=useRef(false);
  const deviceKey=useRef<string|undefined>(undefined);
  const pending=useRef<Action|undefined>(undefined),held=useRef(false),lastSeen=useRef("");
  const canWatch=!!file&&(file.kind!=="directory"||!!file.version);
  const location=editor!=="default"&&file?.kind!=="directory";
  const valid=!location||position(line)&&position(column);
  const blocked=!ready||busy||!!stale;

  function clearSelection(){
    ++epoch.current;
    held.current=false;lastSeen.current="";pending.current=undefined;
    setFile(undefined);setConfirm(undefined);setStale("");setNotice("");setError("");setChanges(0);
  }
  function failed(e:unknown){
    const code=message(e);
    setConfirm(undefined);
    if(wrongBinding.test(code)){
      clearSelection();setPath("");setLine("1");setColumn("1");setBusy(false);setError(code);
    }
    else setStale(code);
  }
  useEffect(()=>client.subscribe(event=>{
    if(event.method!=="device/status")return;
    const key=(event.params as {agentInfo?:{deviceKey?:unknown}}|undefined)?.agentInfo?.deviceKey;
    if(typeof key!=="string"||!key)return;
    if(deviceKey.current&&deviceKey.current!==key)failed(Error("BINDING_MISMATCH"));
    deviceKey.current=key;
  }),[client]);
  // Capability loss invalidates confirmations and responses. Only a read-only
  // check may resume on the same client; a new binding must start empty.
  useLayoutEffect(()=>{
    ++epoch.current;
    setBusy(false);setConfirm(undefined);
    if(session.current!==client){
      session.current=client;deviceKey.current=undefined;
      clearSelection();setPath(projectRoot??"");setLine("1");setColumn("1");
    }else if(file){
      setStale("CHECK_AGAIN");recheck.current=true;
      if(pending.current)setError("OPEN_UNCONFIRMED");
    }
    pending.current=undefined;
    return ()=>{++epoch.current;};
  },[client,ready,revision]);

  async function load(refresh=false){
    if(!ready||busy||!path.trim())return;
    const n=++epoch.current;
    setBusy(true);setError("");setConfirm(undefined);setNotice("");
    try{
      let item:FileInfo;
      // Try a literal path first. A colon is a valid filename character on
      // some clients, and the drive prefix on Windows is not a line number.
      try{item=await inspect(call,refresh&&file?file.origin:path,true,refresh?file?.path:undefined);}
      catch(e){
        const parsed=/^(.+?):(\d+)(?::(\d+))?$/.exec(path);
        if(n!==epoch.current||refresh||!parsed||/^[A-Za-z]$/.test(parsed[1])
          ||!/INVALID_WINDOWS_PATH|PATH_NOT_FOUND/.test(message(e)))throw e;
        if(!position(parsed[2])||!position(parsed[3]??"1"))throw Error("EDITOR_POSITION_INVALID");
        item=await inspect(call,parsed[1],true);
        if(n!==epoch.current)return;
        setPath(parsed[1]);setLine(parsed[2]);setColumn(parsed[3]??"1");
        if(editor==="default")setNotice(t("选择 VS Code 或 Cursor 可定位到指定行列。","Choose VS Code or Cursor to jump to the specified line and column."));
      }
      if(n!==epoch.current)return;
      const fresh=await snapshot(call,item);
      if(n!==epoch.current)return;
      held.current=false;lastSeen.current="";recheck.current=false;
      setFile(fresh);setStale("");setChanges(0);
      preview.current?.scrollTo(0,0);
    }catch(e){
      if(n!==epoch.current)return;
      if(file)failed(e);else setError(message(e));
    }finally{if(n===epoch.current)setBusy(false);}
  }

  useEffect(()=>{
    if(!watch||!canWatch||!ready||!file||busy)return;
    const n=epoch.current,selected=file;
    let stopped=false,running=false,timer=0,lastDigest=performance.now(),failures=0;
    const current=()=>!stopped&&n===epoch.current;
    const schedule=(ms:number)=>{clearTimeout(timer);timer=window.setTimeout(check,ms);};
    async function check(){
      if(!current()||running||document.hidden)return;
      running=true;
      const started=performance.now();
      try{
        // Metadata checks stay inexpensive for large files. Recheck content
        // periodically even when another editor preserved size and mtime.
        const verify=recheck.current||selected.kind==="directory"||
          started-lastDigest>=Math.max(1800,(selected.bytes??0)/(8*1024));
        let fresh=await inspect(call,selected.origin,verify,selected.path);
        if(!current())return;
        if(verify)lastDigest=started;
        recheck.current=false;
        if(!verify&&!same(selected,fresh)){
          fresh=await inspect(call,selected.origin,true,selected.path);
          if(!current())return;
        }
        failures=0;
        if(same(selected,fresh)){
          if(!held.current)setStale("");
          return;
        }
        setConfirm(undefined);
        const stamp=JSON.stringify([fresh.version,fresh.contentVersion]);
        if(lastSeen.current!==stamp){lastSeen.current=stamp;setChanges(count=>count+1);}
        const node=preview.current;
        if(held.current||reading(node,selected.page)||confirm){
          held.current=true;setStale("REVIEW_CHANGE");return;
        }
        const next=await snapshot(call,fresh);
        if(!current())return;
        // A reader may have selected text while the device was fetching it.
        if(reading(node,selected.page)){
          held.current=true;setStale("REVIEW_CHANGE");return;
        }
        setFile(next);setStale("");setNotice("");
      }catch(e){
        if(current()){
          ++failures;recheck.current=true;
          failed(e);
        }
      }finally{
        running=false;
        if(current()&&!document.hidden)schedule(Math.max(Math.min(30000,2000*2**failures),(performance.now()-started)*4));
      }
    }
    const visible=()=>{
      if(document.hidden)clearTimeout(timer);
      else{recheck.current=true;void check();}
    };
    document.addEventListener("visibilitychange",visible);
    if(recheck.current)void check();else schedule(2000);
    return ()=>{stopped=true;clearTimeout(timer);document.removeEventListener("visibilitychange",visible);};
  },[call,file,watch,canWatch,busy,ready,revision,confirm]);

  async function act(action:Action|"next"){
    if(!file||blocked||action==="open"&&!valid)return;
    const n=++epoch.current;
    setBusy(true);setError("");setNotice("");setConfirm(undefined);
    try{
      if(action==="next"){
        if(!file.page?.truncated)return;
        const next=await read(call,file,file.page);
        if(n===epoch.current)setFile({...file,page:next});
      }else{
        if(confirm!==action)return;
        pending.current=action;
        const params:Entry={path:file.origin,expectedPath:file.path,version:file.version,
          contentVersion:file.contentVersion,confirmed:true};
        if(action==="open"){
          params.editor=editor;
          if(location){params.line=Number(line);params.column=Number(column);}
        }
        const result=await call("files",action,params);
        if(n!==epoch.current)return;
        if(result.source!=="client"||result.path!==file.path||result.status!=="launched")throw Error("OPEN_UNCONFIRMED");
        setNotice(t("已将打开请求交给本机应用。","Sent the open request to the device application."));
      }
    }catch(e){
      if(n!==epoch.current)return;
      if(action==="next"||changed.test(message(e))||wrongBinding.test(message(e))){
        if(message(e).includes("VERSION_CONFLICT"))held.current=true;
        failed(e);
      }
      else setError(message(e));
    }finally{if(n===epoch.current){pending.current=undefined;setBusy(false);}}
  }

  return <section className="wb-files">
    <h3>{t("本机文件","Device files")}</h3>
    <form onSubmit={event=>{event.preventDefault();void load();}}>
      <label htmlFor="device-file-path">{t("文件或目录路径","File or directory path")}</label>
      <div className="wb-row"><input id="device-file-path" value={path} readOnly={busy} onChange={event=>{
        clearSelection();setPath(event.target.value);setLine("1");setColumn("1");
      }} placeholder={t("绝对路径或相对项目的路径","Absolute or project-relative path")}/>
      <button className="button-primary" type="submit" disabled={!ready||!path.trim()||busy}>{busy?t("处理中","Working"):t("查看","Inspect")}</button></div>
      <small>{t("也可粘贴 文件路径:行号:列号。","You can also paste path:line:column.")}</small>
    </form>
    {!ready&&<p role="status" className="file-offline">{!online?t("设备离线。","Device offline."):unavailable??t("文件检查暂不可用。","File inspection unavailable.")}
      {file&&t(" 当前显示上次读取的快照，重新核对前无法打开。"," Showing the last snapshot. Opening is disabled until rechecked.")}</p>}
    {error&&<p role="alert">{describe(error,en)}</p>}
    {notice&&<p role="status">{notice}</p>}
    {file&&<>
      <div className="wb-file-path" dir="auto">{file.path}</div>
      <div className="wb-row file-watch">
        {canWatch&&<label><input type="checkbox" checked={watch} onChange={event=>{
          recheck.current=event.target.checked;setWatch(event.target.checked);
        }}/> {t("跟踪外部修改","Watch for changes")}</label>}
        <button disabled={!ready||busy} onClick={()=>void load(true)}>{t("刷新预览","Refresh preview")}</button>
      </div>
      <p className="file-meta">
        {file.kind==="directory"?(file.childCount===undefined?t("目录","Directory"):t(`本层 ${file.childCount} 项 · 不含子目录内容`,`${file.childCount} direct entries · Not recursive`))
          :`${file.page?file.page.nextOffset+" / ":""}${file.bytes} ${t("字节","bytes")}`}
        {canWatch&&!watch&&t(" · 已暂停跟踪"," · Watching paused")}
      </p>
      {changes>0&&<p className="file-changes" role="status">{t(`已检测到 ${changes} 次外部变更`,`External changes detected · ${changes}`)}
        {!stale&&ready&&t("，预览已更新。",". Preview updated.")}</p>}
      {ready&&stale&&<p role="alert" className="file-stale">
        {stale==="REVIEW_CHANGE"?t("文件已变化。已保留当前预览，刷新后查看新版本。","The file changed. Your current preview is retained. Refresh to see the latest version."):
          stale==="CHECK_AGAIN"?t("显示上次快照，需重新核对文件状态。","Showing the previous snapshot until the file is rechecked."):describe(stale,en)}
        {watch&&canWatch&&stale!=="REVIEW_CHANGE"&&t(" 正在定期复查。"," Checking again automatically.")}
      </p>}
      {file.page&&<pre ref={preview} tabIndex={0} aria-label={t("文件预览","File preview")}>{file.page.content}</pre>}
      {file.binary&&<p>{t("此文件无法以 UTF-8 文本预览。","UTF-8 preview is unavailable for this file.")}</p>}
      {file.page?.truncated&&<button disabled={blocked} onClick={()=>void act("next")}>{t("读取下一段","Read more")}</button>}
      <div className="wb-row file-editor">
        <select aria-label={t("打开方式","Open with")} disabled={busy} value={editor} onChange={event=>{setEditor(event.target.value);setConfirm(undefined);}}>
          <option value="default">{t("默认应用","Default app")}</option><option value="code">VS Code</option><option value="cursor">Cursor</option>
        </select>
        {location&&<>
          <label>{t("行","Line")} <input type="number" min="1" disabled={busy} value={line} onChange={event=>{setLine(event.target.value);setConfirm(undefined);}}/></label>
          <label>{t("列","Column")} <input type="number" min="1" disabled={busy} value={column} onChange={event=>{setColumn(event.target.value);setConfirm(undefined);}}/></label>
        </>}
      </div>
      {!valid&&<p role="alert">{describe("EDITOR_POSITION_INVALID",en)}</p>}
      {!confirm?<div className="wb-row">
        <button disabled={blocked||!valid||available?.("files","open")===false} onClick={()=>setConfirm("open")}>{t("打开","Open")}</button>
        <button disabled={blocked||available?.("files","reveal")===false} onClick={()=>setConfirm("reveal")}>{t("在文件夹中显示","Show in folder")}</button>
      </div>:<div className="wb-confirm">
        <p>{confirm==="open"?t("确认使用所选应用打开以下路径？","Open this path with the selected app?"):t("在本机文件夹中显示此路径？","Show this path on this device?")}</p>
        <code>{file.path}{confirm==="open"&&location?`:${line}:${column}`:""}</code>
        <div className="wb-row">
          <button onClick={()=>setConfirm(undefined)}>{t("取消","Cancel")}</button>
          <button disabled={blocked} onClick={()=>void act(confirm)}>{t("确认","Confirm")}</button>
        </div>
      </div>}
    </>}
  </section>;
}
