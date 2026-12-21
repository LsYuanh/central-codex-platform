// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useRef, useState } from "react";
import type { WorkbenchProps } from "./workbench-client";
type Entry = Record<string,unknown>;
const text=(e:unknown)=>e instanceof Error?e.message:String(e);

export function FilesPanel({call,language,projectRoot,online}:WorkbenchProps){
  const t=(zh:string,en:string)=>language==="en"?en:zh;
  const [path,setPath]=useState(projectRoot??"");
  const [file,setFile]=useState<Entry>();
  const [page,setPage]=useState<Entry>();
  const [editor,setEditor]=useState("default"), [line,setLine]=useState("1");
  const [confirm,setConfirm]=useState<"open"|"reveal">();
  const [busy,setBusy]=useState(false), [error,setError]=useState(""),[notice,setNotice]=useState("");
  const [watch,setWatch]=useState(true);
  const epoch=useRef(0);
  async function preview(current:Entry,offset=0,version?:unknown){
    const result=await call("files","read",{path:current.path,offset,version});
    if(result.nextOffset===offset&&result.truncated)throw Error("FILE_PAGE_INVALID");
    return result;
  }
  async function inspect(){
    const n=++epoch.current;
    setBusy(true);setError("");setNotice("");setConfirm(undefined);
    setPage(undefined);setFile(undefined);
    try{
      const item=await call("files","inspect",{path});
      if(epoch.current!==n)return;
      setFile(item);
      if(item.kind!=="directory"&&item.kind!=="image"&&item.kind!=="document"){
        const result=await preview(item);
        if(epoch.current===n)setPage(result);
      }
    }catch(e){if(epoch.current===n)setError(text(e));}
    finally{if(epoch.current===n)setBusy(false);}
  }
  useEffect(()=>{
    if(!watch||!online||!file||file.kind==="directory"||busy)return;
    const n=epoch.current;
    let disposed=false,inFlight=false;
    // Read metadata only while visible. Refetch the preview only on a version change.
    const timer=window.setInterval(async()=>{
      if(disposed||inFlight||document.hidden)return;
      inFlight=true;
      try {
        const fresh=await call("files","inspect",{path:file.path});
        if(disposed||n!==epoch.current||fresh.version===file.version)return;
        // Swap the preview and metadata together. Clearing the old page here
        // would invalidate this effect while the next device read is in flight.
        setConfirm(undefined);
        const next=page?await preview(fresh):undefined;
        if(!disposed&&n===epoch.current){
          setFile(fresh);setPage(next);setError("");
          setNotice(t("文件已在外部修改，已更新预览。","File changed outside the app. Preview refreshed."));
        }
      }catch(e){if(!disposed&&n===epoch.current){setConfirm(undefined);setPage(undefined);setError(text(e));setWatch(false);}}
      finally{inFlight=false;}
    },2000);
    return ()=>{disposed=true;window.clearInterval(timer);};
  },[call,file,watch,busy,online,page,language]);
  async function act(action:"open"|"reveal"|"next"){
    if(!file)return;
    setBusy(true);setError("");setNotice("");setConfirm(undefined);
    try {
      if(action==="next"){
        const next=await preview(file,Number(page?.nextOffset),page?.version);
        setPage({...next,content:String(page?.content??"")+String(next.content??"")});
      }else{
        await call("files",action,{path:file.path,version:file.version,editor,line:Number(line),confirmed:true});
        setNotice(t("已交给本机应用打开。","Sent to the local application."));
      }
    }catch(e){setError(text(e));}
    finally{setBusy(false);}
  }
  return <section className="wb-files">
    <h3>{t("本机文件","Device files")}</h3>
    <form onSubmit={e=>{e.preventDefault();void inspect();}}>
      <label htmlFor="device-file-path">{t("文件或目录路径","File or directory path")}</label>
      <div className="wb-row"><input id="device-file-path" value={path} disabled={busy} onChange={e=>{
        ++epoch.current;setPath(e.target.value);setFile(undefined);setPage(undefined);setConfirm(undefined);setNotice("");setError("");
      }} placeholder={t("绝对路径或相对项目的路径","Absolute or project-relative path")}/>
      <button className="button-primary" type="submit" disabled={!online||!path.trim()||busy}>{busy?t("处理中","Working"):t("查看","Inspect")}</button></div>
    </form>
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    {file&&<>
      <div className="wb-file-path">{String(file.path)}</div>
      {file.kind!=="directory"&&<div className="wb-row">
        <label><input type="checkbox" checked={watch} onChange={e=>setWatch(e.target.checked)}/> {t("跟踪外部修改","Watch for changes")}</label>
        <span>{String(page?.nextOffset??0)} / {String(file.bytes)} {t("字节","bytes")}</span>
      </div>}
      {page&&<pre tabIndex={0}>{String(page.content)}</pre>}
      {page?.truncated===true&&<button disabled={busy} onClick={()=>void act("next")}>{t("读取下一段","Read more")}</button>}
      <div className="wb-row">
        <select aria-label={t("打开方式","Open with")} value={editor} onChange={e=>{setEditor(e.target.value);setConfirm(undefined);}}>
          <option value="default">{t("默认应用","Default app")}</option><option value="code">VS Code</option><option value="cursor">Cursor</option>
        </select>
        {editor!=="default"&&<label>{t("行","Line")} <input type="number" min="1" value={line} onChange={e=>{setLine(e.target.value);setConfirm(undefined);}}/></label>}
      </div>
      {!confirm?<div className="wb-row">
        <button disabled={busy} onClick={()=>setConfirm("open")}>{t("打开","Open")}</button>
        <button disabled={busy} onClick={()=>setConfirm("reveal")}>{t("在文件夹中显示","Show in folder")}</button>
      </div>:<div className="wb-confirm">
        <p>{confirm==="open"?t("确认使用所选应用打开以下路径？","Open this path with the selected app?"):t("在本机文件夹中显示此路径？","Show this path on this device?")}</p>
        <code>{String(file.path)}</code><div className="wb-row">
          <button onClick={()=>setConfirm(undefined)}>{t("取消","Cancel")}</button>
          <button onClick={()=>void act(confirm)}>{t("确认","Confirm")}</button>
        </div>
      </div>}
    </>}
  </section>;
}
