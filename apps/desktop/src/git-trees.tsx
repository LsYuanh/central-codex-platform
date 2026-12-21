// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useRef, useState } from "react";
import { gitError, short, useGit } from "./git-client";

type Tree={
  path:string;branch?:string;head?:string;version:string;managed:boolean;locked:boolean;
  current:boolean;dirty:boolean;busy:boolean;ignored:number;ignoredVersion:string;ignoredPreview:string[];
  pending:boolean;warning?:string;prunable:boolean;
};
type Handoff={
  previewId:string;sourceVersion:string;targetHead:string;head:string;version:string;tree:string;
  target:string;summary:string;commits:string;truncated:boolean;canPatch:boolean;canFastForward:boolean;
  targetChanges:number;sourceChanges:number;patchBytes:number;
};
type Actions={
  source:string;version:string;os:string;
  actions:{id:string;label:string;program:string;args:string[];env:Record<string,string>}[];
};
type Output={stdout:string;stderr:string;state:string;exitCode:number;truncated:boolean};

export function GitTrees() {
  const {t,repo,online,call,busy,open,run,ask,refresh,notice}=useGit();
  const [rows,setRows]=useState<Tree[]>([]);
  const [path,setPath]=useState("");
  const [branch,setBranch]=useState("");
  const [carry,setCarry]=useState(false);
  const [preview,setPreview]=useState<Handoff>();
  const [keepName,setKeepName]=useState("");
  const disabled=busy||!online;
  const loaded=useRef("");
  async function read(){
    setPreview(undefined);
    const result=await call<{rows:Tree[]}>("worktrees");
    setRows(result.rows);
  }
  useEffect(()=>{
    if(!disabled&&loaded.current!==repo.version){loaded.current=repo.version;run(read);}
  },[disabled,repo.version]);
  function create(){
    const folder=path.trim(),name=branch.trim();
    ask({title:t("创建工作树","Create worktree"),
      details:[folder,(name||t("分离 HEAD","Detached HEAD"))+" · "+repo.base,
        carry?t("复制暂存、未暂存和未跟踪改动。忽略文件保留在原目录。","Copy staged, unstaged and untracked changes. Ignored files remain in the source."):t("从基线创建干净目录。","Start from the base commit.")],
      execute:async()=>{
        const result=await call<{path:string;warning?:string}>("worktree.create",{newPath:folder,branch:name,
          base:repo.base,includeChanges:carry,version:repo.version,confirmed:true});
        setPath("");setBranch("");setCarry(false);
        await read();
        notice(result.warning?t("创建成功，但改动复制未完成，请核对两处目录。","Created, but copying changes was incomplete. Check both folders."):t("已创建","Created")+" "+result.path);
      }});
  }
  function handback(item:Handoff,mode:"commits"|"patch"){
    ask({title:mode==="patch"?t("应用交回补丁","Apply handback patch"):t("快进交回提交","Fast-forward commits"),
      details:[item.tree+" → "+item.target,short(item.targetHead)+" → "+short(item.head),
        t("原目录已有改动","Existing changes in target")+" · "+item.targetChanges,
        mode==="patch"?item.summary:item.commits,
        t("保留源工作树。交回后请检查实际差异并运行项目测试。","Source retained. Check the resulting diff and run project tests.")],
      execute:async()=>{
        const result=await call<{head:string;changed:number}>("handoff.apply",{mode,tree:item.tree,sourceVersion:item.sourceVersion,
          version:item.version,previewId:item.previewId,confirmed:true});
        await refresh();
        await read();
        notice(t("交回完成","Handback complete")+" · "+short(result.head)+" · "+t("改动文件","Changed files")+" "+result.changed);
      }});
  }
  function remove(row:Tree){
    ask({title:t("移除工作树","Remove worktree"),danger:true,details:[
      row.path,(row.branch??keepName)+" · "+short(row.head),
      ...(row.pending?[t("未交回的提交保留在分支上。","Pending commits will stay on the branch.")]:[]),
      ...(row.ignored?[t("这将永久删除以下忽略项，包括这些目录中的所有文件","Permanently deletes ignored entries, including files inside listed folders")+" · "+row.ignored,...row.ignoredPreview]:[]),
      t("请核对没有其他程序正在使用此目录。目录将被移除，已有分支和聊天记录保留。","Verify that no other programs use this folder. Removes the directory, keeping existing branches and chats."),
    ],execute:async()=>{
      const result=await call<{metadataPending:boolean}>("worktree.remove",{tree:row.path,version:repo.version,sourceVersion:row.version,
        keepBranch:row.pending,keepBranchName:keepName.trim(),deleteIgnored:row.ignored>0,ignoredVersion:row.ignoredVersion,confirmed:true});
      await read();
      notice(result.metadataPending?t("已移除，管理记录待核对。","Removed. Check remaining metadata."):t("工作树已移除，分支保留。","Worktree removed. Branch retained."));
    }});
  }

  return <>
    <section className="git-card">
      <strong>{t("独立工作树","New worktree")} · {short(repo.base)}</strong>
      <p>{t("目标路径请填写绝对路径或相对原目录上级的路径。","Enter an absolute path or one relative to the parent folder.")}</p>
      <input aria-label={t("新工作树路径","New worktree path")} placeholder={t("新工作树路径","New worktree path")} value={path} onChange={e=>setPath(e.target.value)}/>
      <input aria-label={t("新分支名","New branch")} placeholder={t("新分支名，留空则分离 HEAD","New branch, blank for detached HEAD")} value={branch} onChange={e=>setBranch(e.target.value)}/>
      <label className="git-check"><input type="checkbox" checked={carry} onChange={e=>setCarry(e.target.checked)}/>
        {t("带入现有改动","Include local changes")}</label>
      <button className="git-primary" disabled={disabled||!path.trim()||!repo.head} onClick={create}>{t("创建工作树","Create worktree")}</button>
    </section>
    <div className="git-row">
      <button disabled={disabled} onClick={()=>run(read)}>{t("刷新工作树","Refresh worktrees")}</button>
    </div>
    <p>{t("打开目录仅切换本面板，已有对话的执行目录保持不变。","Opening a folder changes this panel only. The chat keeps its execution directory.")}</p>
    {rows.map(row=><article key={row.path} className="git-card" data-git-tree={row.branch||row.path}>
      <strong>{row.branch||t("分离 HEAD","Detached HEAD")} · {short(row.head)}</strong>
      <code>{row.path}</code>
      <small>{row.current?t("当前目录","Current folder"):row.managed?t("本任务创建","Created by this task"):t("外部工作树","External worktree")}
        {row.pending?" · "+t("待交回","Pending handback"):""}{row.dirty?" · "+t("有改动","Dirty"):""}{row.busy?" · "+t("运行中","Active"):""}
        {row.locked?" · "+t("已锁定","Locked"):""}{row.ignored?" · "+t("忽略项","Ignored")+" "+row.ignored:""}</small>
      {row.warning&&<p role="alert">{t("改动复制不完整，请先检查文件。","Partial copy. Inspect files first.")}</p>}
      <div className="git-row">
        {!row.current&&<button disabled={disabled||row.prunable} onClick={()=>open(row.path)}>{t("打开目录","Open folder")}</button>}
        <button disabled={disabled||row.prunable} onClick={()=>open(row.path,"actions")}>{t("准备与测试","Prepare & test")}</button>
        {row.managed&&<button disabled={disabled||row.busy} onClick={()=>run(async()=>setPreview(await call<Handoff>("handoff.preview",{tree:row.path})))}>
          {t("预览交回","Preview handback")}</button>}
      </div>
      {preview?.tree===row.path&&<article className="git-preview">
        <p>{t("交回到","Hand back to")} {preview.target} · {short(preview.targetHead)}</p>
        <p>{t("原目录改动","Target changes")} {preview.targetChanges} · {t("工作树改动","Source changes")} {preview.sourceChanges}</p>
        {preview.commits&&<pre>{preview.commits}</pre>}
        {preview.summary&&<pre>{preview.summary}{preview.truncated?"…":""}</pre>}
        <div className="git-row">
          {preview.canFastForward&&<button disabled={disabled} className="git-primary" onClick={()=>handback(preview,"commits")}>{t("快进交回提交","Fast-forward commits")}</button>}
          {preview.canPatch&&<button disabled={disabled} onClick={()=>handback(preview,"patch")}>{t("应用交回补丁","Apply handback patch")}</button>}
          <button disabled={busy} onClick={()=>setPreview(undefined)}>{t("取消","Cancel")}</button>
        </div>
        {!preview.canFastForward&&!preview.canPatch&&<p className="git-warning">
          {preview.patchBytes?t("无法直接交回，请保留工作树并在本机处理冲突。","Handback blocked. Keep this tree and resolve conflicts locally."):t("没有可交回的差异。","No changes to hand back.")}</p>}
      </article>}
      {row.managed&&<details>
        <summary>{t("清理工作树","Clean up worktree")}</summary>
        {row.pending&&!row.branch&&<input placeholder={t("保留提交的新分支名","Branch to retain commits")} value={keepName} onChange={e=>setKeepName(e.target.value)}/>}
        {(row.dirty||row.busy)&&<p>{t("请先停止活动进程，并提交、移走或还原本机改动。","Stop active processes, then commit, move or restore changes.")}</p>}
        <button className="git-warning" disabled={disabled||row.locked||row.dirty||row.busy||row.pending&&!row.branch&&!keepName.trim()} onClick={()=>remove(row)}>
          {t("移除工作树","Remove worktree")}
        </button>
      </details>}
    </article>)}
  </>;
}

export function GitActions() {
  const {t,repo,call,busy,online,ask,run}=useGit();
  const [actions,setActions]=useState<Actions>();
  const [running,setRunning]=useState("");
  const [output,setOutput]=useState<Output>();
  const [stopError,setStopError]=useState("");
  const loaded=useRef(false);
  const read=async()=>setActions(await call<Actions>("actions"));
  useEffect(()=>{if(!busy&&online&&!loaded.current){loaded.current=true;run(read);}},[busy,online]);
  function start(item:Actions["actions"][number]){
    if(!actions)return;
    ask({title:t("运行项目动作","Run project action"),danger:true,details:[
      item.label+" · "+actions.os,actions.source+" · "+short(actions.version),
      [item.program,...item.args].map(v=>JSON.stringify(v)).join(" "),
      ...Object.entries(item.env).map(([dest,source])=>dest+" ← "+source),
      t("项目脚本会以本机当前账号运行，可能修改文件或访问网络。","Project scripts run as your device account and may edit files or access the network."),
    ],execute:async()=>{
      const runId=crypto.randomUUID();
      setRunning(runId);setOutput(undefined);setStopError("");
      try{
        const result=await call<Output>("action.run",{path:repo.path,id:item.id,sourceVersion:actions.version,runId,confirmed:true});
        setOutput(result);
      }finally{setRunning("");}
    }});
  }
  return <>
    <div className="git-row">
      <button disabled={busy||!online} onClick={()=>run(read)}>{t("重新读取动作","Reload actions")}</button>
      {running&&<button className="git-warning" onClick={()=>void call("action.cancel",{runId:running}).catch(e=>setStopError(gitError(e,t)))}>
        {t("停止动作","Stop action")}</button>}
    </div>
    {stopError&&<p role="alert">{stopError}</p>}
    {actions&&<>
      <code>{actions.source}</code>
      {!actions.actions.length&&<p>{t("可在项目中定义 .yuanzhou/actions.json，或使用 package.json 与 Cargo.toml 中的动作。","Define .yuanzhou/actions.json or use package.json and Cargo.toml actions.")}</p>}
      {actions.actions.map(item=><div className="git-card" key={item.id}>
        <div className="git-row"><strong>{item.label}</strong><button disabled={busy||!online} onClick={()=>start(item)}>{t("运行","Run")}</button></div>
        <code>{[item.program,...item.args].join(" ")}</code>
        {Object.entries(item.env).map(([name,source])=><small key={name}>{name} ← {source}</small>)}
      </div>)}
    </>}
    {output&&<article className="git-card" data-testid="git-action-output">
      <strong>{output.state==="succeeded"?t("执行成功","Succeeded"):t("执行失败","Failed")} · {output.exitCode}</strong>
      <pre>{output.stdout}{output.stderr}</pre>
      {output.truncated&&<p>{t("输出较长，仅显示部分内容。","Showing partial output.")}</p>}
    </article>}
  </>;
}
