// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useState } from "react";
import { useGit, short, type Change } from "./git-client";

type Scope="worktree"|"index"|"base";
type Line={text:string; kind:"add"|"delete"|"hunk"|"header"|"context"; left?:number; right?:number; hunk?:string; continued?:boolean};
type Patch={file:string; scope:Scope; version:string; patchId:string; selectable:boolean; binary:boolean; lines:Line[]; offset:number; nextOffset:number|null; bytes:number};
type Note={id:string; revision:string; at:number; file:string; path:string; line:number; side:string; scope:Scope; status:string;
  severity:string; evidence:string; stale:boolean; target:string; base?:string; reviewedVersion?:string; patchId:string; offset:number};
type Notes={rows:Note[];nextOffset:number|null};
type Choice={path:string;hunks?:string[]};

export function GitChanges() {
  const {t,repo,busy,online,call,run,ask,notice,refresh,delegate}=useGit();
  const [scope,setScope]=useState<Scope>(()=>repo.files.some(f=>f.worktree)?"worktree":repo.files.some(f=>f.index)?"index":"base");
  const [patch,setPatch]=useState<Patch>();
  const [chosen,setChosen]=useState<Choice[]>([]);
  const [working,setWorking]=useState<string[]>([]);
  const [message,setMessage]=useState("");
  const [notes,setNotes]=useState<Notes>();
  const [line,setLine]=useState<Line>();
  const [severity,setSeverity]=useState("P2");
  const [evidence,setEvidence]=useState("");
  const disabled=busy||!online;
  const pages:[Scope,string][]=[["worktree",t("工作区","Working")],["index",t("暂存区","Staged")],["base",t("与基线比较","Base diff")]];
  const list=repo.files.filter(file=>scope==="base"?file.baseline||file.worktree||file.index:file[scope]);
  const live=patch?.version===repo.version&&patch.scope===scope?patch:undefined;
  const current=repo.files.find(f=>f.path===live?.file);
  const selected=chosen.find(f=>f.path===current?.path);
  const hunks=scope==="index"?selected?.hunks??[]:working;
  useEffect(()=>{
    setPatch(undefined);
    setLine(undefined);
    setChosen([]);
    setWorking([]);
    setNotes(undefined);
    setEvidence("");
  },[repo.version]);

  function choose(path:string,next?:Choice) {
    setChosen(previous=>[...previous.filter(v=>v.path!==path),...(next?[next]:[])]);
  }
  function toggle(id:string) {
    if(!current)return;
    const next=hunks.includes(id)?hunks.filter(hunk=>hunk!==id):[...hunks,id];
    if(scope==="index")choose(current.path,next.length?{path:current.path,hunks:next}:undefined);
    else setWorking(next);
  }
  function view(file:string,area:Scope=scope,offset=0,patchId?:string) {
    run(async()=>{
      const result=await call<Patch>("diff",{file,scope:area,version:repo.version,base:repo.base,offset,patchId});
      setPatch(result);
      setScope(area);
      setLine(undefined);
      if(!offset||file!==live?.file)setWorking([]);
      setEvidence("");
    });
  }
  function change(action:"stage"|"unstage"|"discard",file:Change,subset:string[]=[]) {
    const files=[{path:file.path,...(subset.length?{hunks:subset}:{})}];
    const execute=async()=>{
      await call(action,{files,version:repo.version,confirmed:true});
      await refresh();
      notice(t("已更新本机 Git 状态。","Local Git state updated."));
    };
    if(action==="discard")ask({
      title:file.worktree==="?"?t("删除未跟踪文件","Delete untracked file"):t("还原工作区改动","Restore working changes"),danger:true,execute,
      details:[file.path,file.worktree==="?"?t("此文件没有 Git 版本，删除后无法从 Git 恢复。","This file has no Git version. Git cannot restore it after deletion."):
        subset.length?t("仅还原已选差异块","Restore selected hunks only")+" · "+subset.length:t("还原整个文件到暂存区版本","Restore entire file from the index"),
        t("未暂存的相应内容将丢失，聊天记录与暂存区不变。","The corresponding unstaged content will be lost. Chat and staged changes stay intact.")],
    }); else run(execute);
  }
  function commit(){
    ask({title:t("提交所选变更","Commit selection"),details:[
      (repo.branch??"HEAD")+" · "+short(repo.head),
      ...chosen.map(item=>item.path+" · "+(item.hunks?t("差异块","Hunks")+" × "+item.hunks.length:t("整个暂存文件","Whole staged file"))),
      message,t("其他暂存内容保持原样。本次不会推送。","Other staged changes remain staged. This commit stays local."),
    ],execute:async()=>{
      const result=await call<{head:string}>("commit",{files:chosen,message,version:repo.version,confirmed:true});
      setMessage("");
      await refresh();
      notice(t("本机提交成功","Committed locally")+" · "+short(result.head));
    }});
  }
  async function readNotes(more=false){
    const result=await call<Notes>("review.list",{offset:more?notes?.nextOffset:undefined});
    setNotes(more&&notes?{...result,rows:[...notes.rows,...result.rows]}:result);
  }
  function saveNote(){
    if(!line||!live)return;
    const side=line.right?"right":"left";
    run(async()=>{
      await call("review.save",{version:repo.version,file:live.file,scope,base:repo.base,patchId:live.patchId,
        line:line[side],side,offset:live.offset,severity,evidence,confirmed:true});
      setLine(undefined);setEvidence("");
      await readNotes();
      notice(t("审查意见已保存在本机。","Review note saved on device."));
    });
  }
  function requestReview(){
    if(!live||!delegate)return;
    const selection={path:repo.path,file:live.file,scope:live.scope,base:repo.base,version:repo.version,patchId:live.patchId};
    ask({title:t("委派只读审查","Delegate read-only review"),details:[
      live.file+" · "+pages.find(([key])=>key===scope)?.[1],
      t("基线","Base")+" · "+(repo.base??"—"),
      t("本机版本","Device version")+" · "+repo.version,
      t("差异版本","Diff version")+" · "+live.patchId,
      t("将向模型发送以上定位信息。子代理会按页读取这个文件的完整差异（包括未显示的部分），报告可在子代理面板查看。请确认其中不含不应提交给模型的信息。",
        "The model receives these coordinates. A read-only agent will fetch the entire file diff, including pages not shown. Check that it can be shared with the model. The report appears in Agents."),
    ],execute:()=>delegate(selection)});
  }
  function update(note:Note,status:string){
    ask({title:status==="resolved"?t("标为已解决","Mark resolved"):t("重新打开","Reopen"),
      details:[note.file+" · "+note.line,note.evidence,
        t("审查版本","Reviewed version")+" "+short(note.target)+" → "+t("当前版本","Current version")+" "+short(repo.version),
        t("只更新复核记录，不会自动应用旧建议。","Only the review status changes. Previous suggestions are never applied automatically.")],
      execute:async()=>{
        await call("review.save",{version:repo.version,id:note.id,revision:note.revision,status,confirmed:true});
        await readNotes();
      }});
  }

  return <div className="git-changes">
    <div className="git-tabs">
      {pages.map(([area,label])=><button key={area} data-git-scope={area} aria-pressed={scope===area}
        disabled={disabled||area==="base"&&!repo.base} onClick={()=>{setScope(area);setPatch(undefined);setWorking([]);setLine(undefined);}}>
        {label}{area==="base"?" · "+short(repo.base):" "+repo.files.filter(f=>f[area]).length+(repo.nextOffset!==null?"+":"")}
      </button>)}
    </div>
    <div className="git-list" data-testid="git-files">
      {list.map(file=>{
        const checked=chosen.find(row=>row.path===file.path);
        return <div className="git-file" key={file.path}>
          {scope==="index"&&<input type="checkbox" disabled={disabled||file.conflict} checked={!!checked}
            aria-label={t("选择提交","Include in commit")+" "+file.path}
            ref={node=>{if(node)node.indeterminate=!!checked?.hunks;}}
            onChange={()=>choose(file.path,checked?undefined:{path:file.path})}/>}
          <button data-git-file={file.path} title={file.path} disabled={disabled} aria-pressed={live?.file===file.path} onClick={()=>view(file.path)}>
            <code>{file.conflict?"!":scope==="base"?file.baseline??"Δ":file[scope]}</code>
            <span>{file.oldPath?file.oldPath+" → ":""}{file.path}</span>{file.submodule&&<small>{t("子模块","Submodule")}</small>}
          </button>
          {scope!=="base"&&<button disabled={disabled||scope==="index"&&file.conflict} data-git-action={scope==="index"?"unstage":"stage"}
            onClick={()=>change(scope==="index"?"unstage":"stage",file)}>{scope==="index"?t("取消暂存","Unstage"):t("暂存","Stage")}</button>}
        </div>;
      })}
      {!list.length&&<p>{repo.nextOffset!==null?t("当前页无此类文件。","No files of this kind here."):t("没有变更","No changes")}</p>}
    </div>
    {repo.nextOffset!==null&&<button className="git-link" disabled={disabled} onClick={()=>run(()=>refresh(undefined,true))}>
      {t("载入更多文件","Load more files")} · {repo.files.length}/{repo.total}
    </button>}
    {live&&current&&<article className="git-diff">
      <div className="git-row"><strong>{live.file}</strong><code title={live.patchId}>{short(live.patchId)}</code></div>
      {live.binary?<p>{t("二进制文件，按整文件处理。","Binary file. Select the whole file.")}</p>:<>
        <div className="git-lines" key={live.patchId+"-"+live.offset} data-testid="git-lines">
          {live.lines.map((row,index)=><div key={index} data-kind={row.kind}>
            {row.kind==="hunk"&&row.hunk&&live.selectable&&!row.continued?
              <input type="checkbox" checked={hunks.includes(row.hunk)} aria-label={t("选择差异块","Select hunk")+" "+row.text} disabled={disabled} onChange={()=>toggle(row.hunk!)}/>:
              row.right||row.left?<button className="git-line-number" aria-label={t("评论行","Comment on line")+" "+(row.right??row.left)}
                title={t("添加行内意见","Add inline note")} disabled={disabled} onClick={()=>{setLine(row);setEvidence("");}}>{row.right??row.left}</button>:<span/>}
            <code>{row.text}</code>
          </div>)}
        </div>
        {!live.lines.length&&<p>{t("该差异为空。","No diff to display.")}</p>}
        <div className="git-row">
          {live.offset>0&&<button className="git-link" disabled={disabled} onClick={()=>view(live.file,scope,0,live.patchId)}>{t("返回开头","Start of diff")}</button>}
          {live.nextOffset!==null&&<button className="git-link" disabled={disabled}
            onClick={()=>view(live.file,scope,live.nextOffset!,live.patchId)}>{t("后续差异未加载，继续","Load next part of diff")}</button>}
        </div>
      </>}
      {scope!=="base"&&<div className="git-row">
        {!!hunks.length&&<button disabled={disabled} className="git-primary"
          onClick={()=>change(scope==="index"?"unstage":"stage",current,hunks)}>
          {scope==="index"?t("取消暂存所选块","Unstage hunks"):t("暂存所选块","Stage hunks")} ({hunks.length})
        </button>}
        {scope==="worktree"&&!current.conflict&&!current.submodule&&
          <button className="git-warning" disabled={disabled} onClick={()=>change("discard",current,hunks)}>{current.worktree==="?"?t("删除未跟踪文件","Delete untracked file"):hunks.length?t("还原所选块","Restore hunks"):t("还原此文件","Restore file")}</button>}
      </div>}
      {delegate&&!live.binary&&<button className="git-link" disabled={disabled||!live.lines.length} onClick={requestReview}>
        {t("委派只读审查","Delegate read-only review")}
      </button>}
      {line&&<div className="git-note-form">
        <div className="git-row"><strong>{t("行内意见","Inline note")} · {line.right??line.left}</strong>
          <select aria-label={t("严重性","Severity")} value={severity} onChange={e=>setSeverity(e.target.value)}>
            {["P0","P1","P2","P3","note"].map(key=><option key={key}>{key}</option>)}
          </select>
        </div>
        <textarea aria-label={t("审查依据","Review evidence")} placeholder={t("说明问题、依据和建议","Explain the issue and a suggested fix")}
          value={evidence} onChange={e=>setEvidence(e.target.value)}/>
        <div className="git-row">
          <button className="git-primary" disabled={disabled||!evidence.trim()} onClick={saveNote}>{t("保存意见","Save note")}</button>
          <button onClick={()=>setLine(undefined)}>{t("取消","Cancel")}</button>
        </div>
      </div>}
    </article>}
    {scope==="index"&&<section className="git-commit">
      <textarea aria-label={t("提交说明","Commit message")} placeholder={t("填写提交说明","Commit message")} rows={2}
        value={message} onChange={e=>setMessage(e.target.value)}/>
      <button className="git-primary" data-testid="git-commit" disabled={disabled||!chosen.length||!message.trim()||repo.conflicts||!!repo.operation} onClick={commit}>
        {t("提交所选变更","Commit selection")} ({chosen.length})
      </button>
    </section>}
    <div className="git-row">
      <button className="git-link" disabled={disabled} onClick={()=>run(()=>readNotes())}>{t("查看审查意见","View review notes")}</button>
    </div>
    {notes&&!notes.rows.length&&<p>{t("当前任务还没有审查意见。","No notes on this task yet.")}</p>}
    {notes?.rows.map(note=><article className="git-card" key={note.id} data-testid="git-review">
      <strong>{note.severity} · {note.file}:{note.line}</strong>
      <small>{short(note.base)} → {short(note.target)} · {note.status==="resolved"?t("已解决","Resolved"):t("待处理","Open")}</small>
      {note.stale&&<p className="git-warning">{t("当前版本已变化，请按新差异复核。","Version changed. Recheck the latest diff.")}</p>}
      <p>{note.evidence}</p>
      <div className="git-row">
        {note.path===repo.path&&repo.files.some(file=>file.path===note.file)&&<button disabled={disabled}
          onClick={()=>view(note.file,note.scope,note.stale?0:note.offset,note.stale?undefined:note.patchId)}>{t("定位差异","Locate diff")}</button>}
        <button disabled={disabled} onClick={()=>update(note,note.status==="open"?"resolved":"open")}>
          {note.status==="open"?t("标为已解决","Mark resolved"):t("重新打开","Reopen")}
        </button>
      </div>
    </article>)}
    {notes&&notes.nextOffset!==null&&<button className="git-link" disabled={disabled} onClick={()=>run(()=>readNotes(true))}>{t("更多意见","More notes")}</button>}
  </div>;
}
