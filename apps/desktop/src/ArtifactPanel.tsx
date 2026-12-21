// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useRef, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import type { WorkbenchProps } from "./workbench-client";
import { describeFailure,identity,pin,sectionName,size,source,tag,
  type Artifact,type FileVersion,type Listing,type Page,type Prompt } from "./artifact-model";
import { ArtifactPreview } from "./artifact-preview";
import "./artifact-panel.css";

type Section="preview"|"edit"|"history"|"export";
const kinds=["md","docx","xlsx","pptx","html","svg","csv","txt","json"];
const instant=(n:number,language:string)=>new Date(n).toLocaleString(language);
const makePath=(base:string|undefined,name:string)=>base?base.replace(/[\\/]$/,"")+(base.includes("\\")?"\\":"/")+name:name;
const brief=(file:FileVersion)=>file.path+(file.exists?"\n"+size(file.bytes??0)+" · "+file.version+"\nSHA-256 "+file.sha256:"");

export function ArtifactPanel(props:WorkbenchProps){
  return <Library key={JSON.stringify([props.threadId,props.projectRoot])} {...props}/>;
}
function Library({online,language,projectRoot,call:dispatch}:WorkbenchProps){
  const tr=(zh:string,en:string)=>language==="en"?en:zh;
  const [listing,setListing]=useState<Listing>();
  const [history,setHistory]=useState<Listing>();
  const [item,setItem]=useState<Artifact>();
  const [page,setPage]=useState<Page>();
  const [ocrLanguage,setOcrLanguage]=useState("auto");
  const [rangeOcr,setRangeOcr]=useState(false);
  const [section,setSection]=useState<Section>("preview");
  const [index,setIndex]=useState("1");
  const [first,setFirst]=useState("1"),[last,setLast]=useState("1"),[output,setOutput]=useState("md");
  const [path,setPath]=useState(""),[destination,setDestination]=useState("");
  const [external,setExternal]=useState<FileVersion>();
  const [mode,setMode]=useState<"list"|"create"|"import">("list");
  const [name,setName]=useState("notes.md"),[content,setContent]=useState("");
  const [edit,setEdit]=useState(""),[original,setOriginal]=useState(""),[find,setFind]=useState("");
  const [cell,setCell]=useState("A1"),[sheet,setSheet]=useState("1");
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [prompt,setPrompt]=useState<Prompt>();
  const dialog=useRef<HTMLDialogElement>(null);
  const active=useRef(true),ready=useRef(online),running=useRef(false);
  const request=useRef(0);
  ready.current=online;

  async function call<T>(action:string,p:Record<string,unknown>={}):Promise<T>{
    const current=request.current;
    if(!active.current||!ready.current)throw Error("AGENT_DISCONNECTED");
    const data=await dispatch("artifacts",action,p);
    if(!active.current||!ready.current||current!==request.current)throw Error("AGENT_DISCONNECTED");
    return data as T;
  }
  function run(task:()=>Promise<void>){
    if(running.current||!ready.current||!active.current)return;
    running.current=true;
    setBusy(true);setError("");setNotice("");
    void task().catch(e=>{if(active.current)setError(describeFailure(e,tr));})
      .finally(()=>{running.current=false;if(active.current)setBusy(false);});
  }
  async function load(old?:Listing,current?:Artifact){
    const data=await call<Listing>(current?"history":"list",{
      ...(current?{artifactId:current.artifactId}:{}),
      ...(old?{offset:old.nextOffset,snapshot:old.snapshot}:{}),
    });
    if(!Array.isArray(data.rows))throw Error("ARTIFACT_RESPONSE_INVALID");
    if(old)data.rows=[...old.rows,...data.rows];
    if(current)setHistory(data);else setListing(data);
  }
  useEffect(()=>{
    active.current=true;
    if(online)run(()=>load());else{setPrompt(undefined);request.current++;}
    return()=>{active.current=false;};
  },[online]);
  useEffect(()=>{
    const el=dialog.current;if(!el||!prompt)return;
    const previous=document.activeElement;
    el.showModal();
    return()=>{el.close();if(previous instanceof HTMLElement&&previous.isConnected)previous.focus();};
  },[prompt]);
  async function read(target:Artifact,n=1,prior?:Page){
    const row=await call<Page>("read",{...pin(target),section:n,offset:prior?.nextOffset??0,render:true});
    if(!row.artifact||row.revision!==target.revision||row.section!==n||row.artifact.sha256!==target.sha256||
      (prior&&(row.offset!==prior.nextOffset||prior.revision!==row.revision||prior.section!==n))||
      (row.truncated&&(!row.nextOffset||row.nextOffset<=(row.offset??0))))throw Error("ARTIFACT_CONTENT_CHANGED");
    if(prior){
      row.content=(prior.content??"")+(row.content??"");
      row.preview??=prior.preview;
      row.ocrLanguages??=prior.ocrLanguages;
      row.ocr??=prior.ocr;
    }
    return row;
  }
  async function show(target:Artifact,n=1,prior?:Page){
    setPage(undefined);
    setSection("preview");setIndex(String(n));
    const row=await read(target,n,prior);
    setItem(row.artifact);
    setPage(row);setFirst(String(n));setLast(String(n));setSheet(String(n));
  }
  async function recognize(target:Artifact,current:Page) {
    const result=await call<Page>("read",{...pin(target),section:current.section,ocrLanguage});
    // Never replace embedded text or lose a partially expanded page.
    if(result.revision!==target.revision||result.artifact?.artifactId!==target.artifactId||
      result.artifact.sha256!==target.sha256||current.section!==result.section)throw Error("ARTIFACT_CONTENT_CHANGED");
    if(typeof result.ocr?.text!=="string"||!result.ocr.language)throw Error("OCR_UNAVAILABLE");
    setPage({...current,ocr:result.ocr});
  }
  async function select(target:Artifact){
    setOcrLanguage("auto");setRangeOcr(false);
    setItem(target);
    setExternal(undefined);setHistory(undefined);setMode("list");
    setDestination(target.saved?.path??makePath(projectRoot,target.name));
    setEdit("");setOriginal("");setFind("");setOutput(target.format==="pdf"?"pdf":"md");
    await show(target);
  }
  async function publish(action:"create"|"import"|"revise",params:Record<string,unknown>){
    const result=await call<Artifact>(action,{...params,confirmed:true});
    if(!result.revision||!result.artifactId)throw Error("ARTIFACT_RESPONSE_INVALID");
    setNotice(tr("本机版本已保存，尚未导出。","Revision saved on this device. Export is pending."));
    if(action==="create")setContent("");
    if(action==="import")setPath("");
    setListing(undefined);
    await select(result);
  }
  function inspect(path:string){return call<FileVersion>("inspect",{path});}
  const dirty=section==="edit"&&(original!==edit||find!=="");
  function leave(task:()=>Promise<void>){
    if(!dirty){run(task);return;}
    setPrompt({title:tr("放弃未保存的编辑？","Discard unsaved edits?"),description:tr("尚未保存为新版本。","Your edits have no saved revision."),detail:item?.name??"",
      accept:tr("放弃编辑","Discard edits"),task});
  }
  async function back(){
    setItem(undefined);setPage(undefined);setSection("preview");setMode("list");
    await load();
  }
  async function reviewImport(){
    const file=await inspect(path.trim());
    if(!file.exists)throw Error("ARTIFACT_PATH_NOT_FOUND");
    setPrompt({title:tr("保存本机快照","Save local snapshot"),description:tr("原件保持不变。预览内容通过当前对话的设备连接返回。","Keep the original intact. Previews use this conversation’s device connection."),
      detail:brief(file),accept:tr("导入快照","Import snapshot"),task:()=>publish("import",identity(file))});
  }
  async function beginEdit(target:Artifact){
    setEdit("");setFind("");setOriginal("");
    if(target.editable==="text"){
      let full=page??await read(target);
      while(full.truncated)full=await read(target,1,full);
      setPage(full);setOriginal(full.content??"");setEdit(full.content??"");
    }
    setSection("edit");
  }
  async function editVersion(target:Artifact){
    const change=target.editable==="cell"?{sheet:Number(sheet),cell,value:edit}:target.editable==="replace"?{find,replace:edit}:
      target.editable==="pages"?{startSection:Number(first),endSection:Number(last)}:{content:edit};
    await publish("revise",{...pin(target),...change});
  }
  async function reviewExport(target:Artifact){
    const file=await inspect(destination.trim());
    const exists=file.exists;
    const title=exists?tr("覆盖已存在的文件？","Overwrite an existing file?"):tr("导出到本机","Export to this device");
    setPrompt({title,description:exists?tr("目标文件会被替换。如目标有变化，导出将停止。","This replaces the destination file. The export stops if it changes."):
      tr("将创建独立文件。后续编辑会保留历史版本。","Create an independent file. Later edits retain the version history."),
      detail:target.name+" · "+tag(target.revision)+" →\n"+brief(file),
      accept:exists?tr("确认覆盖","Confirm overwrite"):tr("确认导出","Confirm export"),task:async()=>{
        const result=await call<{artifact:Artifact;saved:FileVersion;recorded:boolean}>("export",{
          ...pin(target),path:file.path,expectedVersion:file.version,expectedSha256:file.sha256,overwrite:exists,confirmed:true});
        setItem({...result.artifact,saved:result.saved});setExternal(undefined);setDestination(result.saved.path);
        setNotice(result.recorded?tr("已导出并核对文件摘要。","Export verified against this revision."):
          tr("已导出并核对文件，但历史记录写入失败。请保留路径。","Export verified. Saving its history entry failed. Keep the path.")+"\n"+result.saved.path);
      }});
  }
  async function checkFile(file:FileVersion,open=false){
    const fresh=await inspect(file.path);
    setExternal(fresh);
    if(!fresh.exists)throw Error("ARTIFACT_PATH_NOT_FOUND");
    if(fresh.sha256!==file.sha256||fresh.version!==file.version)throw Error("ARTIFACT_SOURCE_CHANGED");
    if(!open){setNotice(tr("文件与记录的版本一致。","The file matches its recorded version."));return;}
    setPrompt({title:tr("用本机应用打开？","Open in a local app?"),description:tr("由系统默认应用打开。外部应用可能访问网络或运行文档中的活动内容，请先核对来源。","The default app may access the network or run active content. Check the source first."),
      detail:brief(fresh),accept:tr("打开文件","Open file"),task:async()=>{
        await call("open",{...identity(fresh),confirmed:true});
        setNotice(tr("已请求系统打开。外部修改后可重新检查并导入为新版本。","Open requested. Check again after editing to import a new revision."));
      }});
  }
  const ext=name.split(".").pop()?.toLowerCase()??"";
  const frozen=busy||!online;
  const sourceFile=item?.origin.kind==="import"&&item.origin.path&&item.origin.version?
    {path:item.origin.path,version:item.origin.version,sha256:item.origin.sha256,name:item.name,exists:true,bytes:item.bytes}:undefined;
  const latest=item?.revision===item?.head;
  const range=<div className="art-line art-range">
    <label>{tr("起始","From")}<input type="number" min="1" max={page?.sections} value={first} onChange={e=>setFirst(e.target.value)}/></label>
    <label>{tr("结束","Through")}<input type="number" min={Math.max(1,Number(first))} max={page?.sections} value={last} onChange={e=>setLast(e.target.value)}/></label>
  </div>;
  const validRange=Number.isInteger(Number(first))&&Number(first)>0&&Number.isInteger(Number(last))&&Number(last)>=Number(first)&&Number(last)<=(page?.sections??0);
  function fileActions(file:FileVersion,label:string){
    return <div className="art-file"><strong>{label}</strong><p>{file.path}</p>
      <div className="art-line"><button onClick={()=>run(()=>checkFile(file))}>{tr("检查变化","Check changes")}</button>
        <button onClick={()=>run(()=>checkFile(file,true))}>{tr("本机打开","Open locally")}</button></div>
      {item&&latest&&external?.exists&&external.path===file.path&&external.sha256!==file.sha256&&
        <button onClick={()=>setPrompt({title:tr("导入外部编辑？","Import external edits?"),description:tr("原版本保留在历史中。","Keep the previous revision in history."),
          detail:brief(external),accept:tr("保存新版本","Save revision"),task:()=>publish("revise",{...pin(item),...identity(external)})})}>
          {tr("将外部修改导入为新版本","Import external edits as a revision")}</button>}
    </div>;
  }
  const refreshed=section==="history"&&item?()=>load(undefined,item):item?()=>show(item,page?.section):()=>load();
  return <section className="artifact-panel" aria-busy={busy} aria-label={tr("版本化产物","Artifact history")}>
    <div className="art-top"><h3>{tr("产物","Artifacts")}</h3>
      {item&&<button disabled={frozen} onClick={()=>leave(back)}>{tr("全部产物","All artifacts")}</button>}
      <button disabled={frozen} onClick={()=>leave(refreshed)}>{tr("刷新","Refresh")}</button>
    </div>
    {!online&&<p role="alert">{tr("请重新连接原设备。","Reconnect the original device.")}</p>}
    {busy&&<p role="status">{tr("正在核对本机文件…","Checking local files…")}</p>}
    {notice&&<p role="status" className="art-notice">{notice}</p>}
    {error&&<p role="alert">{error}</p>}
    <fieldset disabled={frozen}>
      {!item?<><div className="art-line art-tabs">
        <button aria-pressed={mode==="list"} onClick={()=>setMode("list")}>{tr("当前对话","Conversation")}</button>
        <button aria-pressed={mode==="create"} onClick={()=>setMode("create")}>{tr("新建","Create")}</button>
        <button aria-pressed={mode==="import"} onClick={()=>setMode("import")}>{tr("导入","Import")}</button>
      </div>
      {mode==="create"?<>
        <label>{tr("文件名","File name")}<input value={name} onChange={e=>setName(e.target.value)}/></label>
        <label>{tr("格式","Format")}<select value={ext} onChange={e=>setName((name.replace(/\.[^.]*$/,"")||"notes")+"."+e.target.value)}>
          {kinds.map(kind=><option key={kind} value={kind}>{kind.toUpperCase()}</option>)}
        </select></label>
        <label>{tr("内容","Content")}<textarea className="art-editor" value={content} onChange={e=>setContent(e.target.value)}/></label>
        <p>{ext==="xlsx"?tr("从表格粘贴，用制表符分列。所有值按文字存储。","Paste tab-separated rows. Values are stored as text."):
          ext==="pptx"?tr("每页首行是标题，单独一行 --- 开始新页。","Each slide starts with a title. A line containing --- starts another slide."):
          ext==="docx"?tr("每行一段，# 加空格表示标题。","One paragraph per line. Prefix headings with # and a space."):
          tr("先保存到本机版本库，导出时再选择位置。","Save a local revision first and choose its destination on export.")}</p>
        <button className="art-primary" disabled={!name.trim()||!content} onClick={()=>run(()=>publish("create",{name,content}))}>{tr("创建版本","Create revision")}</button>
      </>:mode==="import"?<>
        <p>{tr("保存原件快照，之后的修改不会直接覆盖来源。支持 PDF、Office、图片、网页与文本。","Keep a snapshot and its source intact. Supports PDF, Office, images, web pages and text.")}</p>
        <label>{tr("本机路径","Local path")}<input value={path} onChange={e=>setPath(e.target.value)}/></label>
        <div className="art-line">{isTauri()&&<button onClick={()=>run(async()=>{
          const files=await invoke<string[]>("select_attachment_paths");
          if(files[0])setPath(files[0]);
          if(files.length>1)setNotice(tr("已填入首个文件。请逐个确认导入。","The first file is ready. Review each import separately."));
        })}>{tr("浏览文件","Browse")}</button>}
        <button className="art-primary" disabled={!path.trim()} onClick={()=>run(reviewImport)}>{tr("核对原件","Review original")}</button></div>
      </>:<>
        {listing?.rows.length===0&&<p>{tr("当前对话还没有产物。新建文件或导入本机快照。","No artifacts in this conversation. Create a file or import a local snapshot.")}</p>}
        {listing?.rows.map(row=><button key={row.artifactId} className="art-row" onClick={()=>run(()=>select(row))}>
          <strong>{row.name}</strong><small>{size(row.bytes)} · {row.revisions} {tr("个版本","versions")} · {instant(row.createdAt,language)}</small>
          <small>{row.saved?tr("有导出记录","Export recorded"):tr("仅本机版本库","Library only")}</small>
        </button>)}
        {listing?.nextOffset!=null&&<button onClick={()=>run(()=>load(listing))}>{tr("加载更多","Load more")}</button>}
      </>}</>:<>
        <div className="art-title"><strong>{item.name}</strong>
          <small>{size(item.bytes)} · {tag(item.revision)} · {latest?tr("最新版本","Latest revision"):tr("历史版本","Earlier revision")}</small>
          <small>{source(item,tr)}</small>
          <details><summary>{tr("来源与版本","Source and version")}</summary>
            <p>{instant(item.createdAt,language)}<br/>{item.revision}<br/>SHA-256 {item.sha256}</p>
            {item.origin.parent&&<p>{tr("上个版本","Parent")} · {item.origin.parent}</p>}
            {item.origin.sha256&&<p>{tr("原件摘要","Source digest")} · {item.origin.sha256}</p>}
          </details>
        </div>
        {!!item.origin.unreadSections?.length&&<p className="art-warning">{tr("以下扫描页未提取文字","No text was extracted from these image-only pages")} · {item.origin.unreadSections.join(", ")}</p>}
        {!!item.origin.ocrSections?.length&&<p>{tr("以下页面由本机文字识别，请对照原件","Check these OCR pages against the original")} · {item.origin.ocrSections.map(r=>r.section+" ("+r.language+")").join(", ")}</p>}
        <div className="art-line art-tabs">
          <button aria-pressed={section==="preview"} onClick={()=>leave(()=>show(item,page?.section))}>{tr("预览","Preview")}</button>
          <button aria-pressed={section==="edit"} disabled={!latest} onClick={()=>{if(section!=="edit")run(()=>beginEdit(item));}}>{tr("编辑","Edit")}</button>
          <button aria-pressed={section==="history"} onClick={()=>leave(async()=>{setSection("history");await load(undefined,item);})}>{tr("历史","History")}</button>
          <button aria-pressed={section==="export"} onClick={()=>leave(async()=>setSection("export"))}>{tr("导出","Export")}</button>
        </div>
        {section==="preview"&&page&&<>
          {page.sectionKind!=="file"&&<>
            <div className="art-line art-pager">
              <button disabled={page.section<=1} onClick={()=>run(()=>show(item,page.section-1))}>{tr("上一项","Previous")}</button>
              <label>{sectionName(page.sectionKind,tr)}<input type="number" min="1" max={page.sections} value={index} onChange={e=>setIndex(e.target.value)}/></label>
              <span>/ {page.sections}</span><button onClick={()=>run(()=>show(item,Number(index)))}>{tr("跳转","Go")}</button>
              <button disabled={page.section>=page.sections} onClick={()=>run(()=>show(item,page.section+1))}>{tr("下一项","Next")}</button>
            </div>
            {page.title&&<strong>{page.title}</strong>}{page.hidden&&<p>{tr("原件中已隐藏","Hidden in the original")}</p>}
          </>}
          {!!page.ocrLanguages?.length&&<div className="art-line">
            <label>{tr("识别语言","OCR language")}<select aria-label={tr("识别语言","OCR language")} value={ocrLanguage} onChange={e=>setOcrLanguage(e.target.value)}>
              <option value="auto">{tr("系统首选","System preference")}</option>
              {page.ocrLanguages.map(code=><option key={code} value={code}>{code}</option>)}
            </select></label>
            <button onClick={()=>run(()=>recognize(item,page))}>{tr("本机识别文字","Recognize text locally")}</button>
          </div>}
          {page.preview&&page.ocrLanguages?.length===0&&<p>{tr("此设备没有可用的文字识别语言。可检查系统 OCR 语言包后刷新。","No recognition languages available. Check local OCR language packs and refresh.")}</p>}
          <ArtifactPreview page={page} tr={tr}/>
          {page.truncated&&<button onClick={()=>run(()=>show(item,page.section,page))}>{tr("继续读本节","Continue reading")}</button>}
          {page.sectionKind!=="file"&&<details className="art-extract">
            <summary>{tr("按范围提取","Extract a range")}</summary>{range}
            <label>{tr("生成格式","Output format")}<select aria-label={tr("生成格式","Output format")} value={output} onChange={e=>setOutput(e.target.value)}>
              {item.format==="pdf"&&<option value="pdf">PDF</option>}<option value="md">Markdown</option>
              <option value="docx">DOCX</option><option value="txt">TXT</option>
            </select></label>
            <p>{output==="pdf"?tr("保留选定页面。生成独立产物，原件不变。","Retain the selected pages in a separate PDF."):
              item.format!=="pdf"?tr("按结构提取文字。","Extract structured text."):
              rangeOcr&&!!page.ocrLanguages?.length?tr("保留原文字层，仅对无文字层的页进行识别。请复核识别结果。","Keep embedded text and recognize image-only pages. Verify OCR results."):
              tr("按结构提取文字。扫描页会标记为未读取。","Extract structured text. Image-only pages are marked unread.")}</p>
            {item.format==="pdf"&&output!=="pdf"&&!!page.ocrLanguages?.length&&<label className="art-ocr-option">
              <input type="checkbox" checked={rangeOcr} onChange={e=>setRangeOcr(e.target.checked)}/>
              {tr("识别范围内的扫描页","Recognize scanned pages in range")}
            </label>}
            <button disabled={!validRange} onClick={()=>run(()=>publish("create",{sourceId:item.artifactId,sourceRevision:item.revision,
              ...(item.format==="pdf"&&rangeOcr&&output!=="pdf"&&page.ocrLanguages?.length?{ocrLanguage}:{}),
              name:item.name.replace(/\.[^.]*$/,"")+"."+first+"-"+last+"."+output,startSection:Number(first),endSection:Number(last)}))}>
              {tr("提取为新产物","Extract to new artifact")}</button>
          </details>}
        </>}
        {section==="edit"&&(item.editable==="external"?<p>{tr("在导出页打开本机文件，修改完成后检查变化并导入为新版本。","Open a local file from Export. After editing, check for changes and import the revision.")}</p>:<>
          {item.editable==="text"&&<label>{tr("编辑源文件","Edit source")}<textarea aria-label={tr("编辑源文件","Edit source")} className="art-editor" value={edit} onChange={e=>setEdit(e.target.value)}/></label>}
          {item.editable==="replace"&&<>
            <p>{tr("将替换全文中所有可匹配的片段。旧版本仍可恢复。","Replace all matching text runs. Previous revisions remain recoverable.")}</p>
            <label>{tr("查找文字","Find text")}<input value={find} onChange={e=>setFind(e.target.value)}/></label>
            <label>{tr("替换为","Replace with")}<input value={edit} onChange={e=>setEdit(e.target.value)}/></label>
          </>}
          {item.editable==="cell"&&<>
            <label>{tr("工作表序号","Sheet number")}<input type="number" min="1" max={page?.sections} value={sheet} onChange={e=>setSheet(e.target.value)}/></label>
            <label>{tr("单元格","Cell")}<input value={cell} onChange={e=>setCell(e.target.value)}/></label>
            <label>{tr("新文字","New text")}<input value={edit} onChange={e=>setEdit(e.target.value)}/></label>
            <p>{tr("此单元格的原值或公式将被新文字替换。","New text replaces this cell’s value or formula.")}</p>
          </>}
          {item.editable==="pages"&&<><p>{tr("新版本将只保留下列页面，原版本不变。","Retain only these pages in the new revision.")}</p>{range}</>}
          <button className="art-primary" disabled={(item.editable==="replace"&&!find)||(item.editable==="text"&&original===edit)||(item.editable==="pages"&&!validRange)}
            onClick={()=>run(()=>editVersion(item))}>{tr("保存新版本","Save revision")}</button>
        </>)}
        {section==="history"&&<>
          {history?.rows.map(row=><div className="art-version" key={row.revision}>
            <button className="art-row" onClick={()=>run(()=>select(row))}><strong>{tag(row.revision)} · {instant(row.createdAt,language)}</strong>
              <small>{source(row,tr)} · {size(row.bytes)}</small>
              {row.saved&&<small>{row.saved.path}</small>}
            </button>
            {row.revision!==row.head&&<button onClick={()=>setPrompt({title:tr("从该版本恢复？","Restore this revision?"),
              description:tr("将创建新版本，已有记录全部保留。","Create a new revision and retain the full history."),detail:row.name+" · "+row.revision,
              accept:tr("恢复版本","Restore revision"),task:()=>publish("revise",{artifactId:row.artifactId,revision:row.head,restoreRevision:row.revision})})}>
              {tr("恢复为新版本","Restore as new revision")}</button>}
          </div>)}
          {history?.nextOffset!=null&&<button onClick={()=>run(()=>load(history,item))}>{tr("加载更早版本","Load earlier revisions")}</button>}
        </>}
        {section==="export"&&<>
          <label>{tr("保存路径","Destination")}<input value={destination} onChange={e=>setDestination(e.target.value)}/></label>
          <button className="art-primary" disabled={!destination.trim()} onClick={()=>run(()=>reviewExport(item))}>{tr("核对并导出","Review export")}</button>
          {!item.saved&&<p>{tr("本版本尚无导出记录。保存失败时可更换路径再次导出。","No export recorded for this revision. If saving fails, choose another path and retry.")}</p>}
          {item.saved&&fileActions(item.saved,tr("最近一次导出","Last export"))}
          {sourceFile&&sourceFile.path!==item.saved?.path&&fileActions(sourceFile,tr("来源原件","Source file"))}
        </>}
      </>}
    </fieldset>
    {prompt&&<dialog className="art-confirm" ref={dialog} aria-labelledby="art-confirm-title" onCancel={event=>{event.preventDefault();setPrompt(undefined);}}>
      <h3 id="art-confirm-title">{prompt.title}</h3><p>{prompt.description}</p><pre>{prompt.detail}</pre>
      <div className="art-line"><button autoFocus onClick={()=>setPrompt(undefined)}>{tr("取消","Cancel")}</button>
        <button className="art-primary" disabled={frozen} onClick={()=>{setPrompt(undefined);run(prompt.task);}}>{prompt.accept}</button></div>
    </dialog>}
  </section>;
}
