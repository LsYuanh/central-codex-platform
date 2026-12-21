// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useState } from "react";
import { short, useGit } from "./git-client";

type PullRequest={number:number; title:string; state:string; url:string; headRefName:string; headRefOid:string; baseRefName:string; isDraft:boolean; mergeable?:string;reviewDecision?:string};
type Check={databaseId:number;name:string;status:string;conclusion:string;url:string;headSha:string};
type Page<T>={rows:T[];nextOffset:number|null};
type Result={url?:string;head?:string};

export function GitRemote(){
  const {t,repo,online,busy,call,run,refresh,ask,notice}=useGit();
  const [name,setName]=useState(repo.remotes[0]?.name??"");
  const remote=repo.remotes.find(r=>r.name===name);
  const [branch,setBranch]=useState(repo.branch??"");
  const [baseBranch,setBaseBranch]=useState("main");
  const [title,setTitle]=useState("");
  const [body,setBody]=useState("");
  const [draft,setDraft]=useState(true);
  const [prs,setPrs]=useState<Page<PullRequest>>();
  const [pr,setPr]=useState<PullRequest>();
  const [checks,setChecks]=useState<Page<Check>>();
  const [comment,setComment]=useState("");
  const [method,setMethod]=useState("merge");
  const disabled=busy||!online||!remote||!!remote.unavailable;
  const params={remote:name,branch:branch.trim(),remoteVersion:remote?.remoteVersion,confirmed:true,version:repo.version};
  const reset=()=>{setPrs(undefined);setPr(undefined);setChecks(undefined);setComment("");};
  function sync(action:"fetch"|"pull"|"push"){
    if(!remote)return;
    const title=action==="fetch"?t("获取远端提交","Fetch"):action==="pull"?t("快进拉取","Pull fast-forward"):t("推送提交","Push");
    ask({title,danger:action!=="fetch",details:[
      name+" · "+(action==="push"?remote.push.join("\n"):remote.fetch),
      action==="push"?short(repo.head)+" → refs/heads/"+branch:branch+" → "+(action==="pull"?repo.branch??"HEAD":"FETCH_HEAD"),
      action==="push"?t("将本机所选提交发送到以上远端分支。不会强制覆盖。","Send this local commit to the remote branch without force."):
      action==="pull"?t("仅允许干净工作区快进。分支分叉时保留本机提交。","Requires a clean tree and a fast-forward. Divergent commits are kept."):
      t("会联系远端并更新本机跟踪引用。","Contacts the remote and updates local tracking refs."),
    ],execute:async()=>{
      const result=await call<Result>(action,params);
      await refresh();
      notice(title+" · "+t("已完成","Completed")+" · "+short(result.head));
    }});
  }
  function query(action:"pr.list"|"ci",more=false){
    if(!remote?.project)return;
    const offset=more?(action==="ci"?checks?.nextOffset:prs?.nextOffset):undefined;
    ask({title:action==="ci"?t("查询 CI","Query CI"):t("查询 PR","List PRs"),
      details:[remote.project,...(action==="ci"?[branch]:[]),t("使用本机 GitHub CLI 当前授权读取。","Reads with the current GitHub CLI login on this device.")],
      execute:async()=>{
        if(action==="ci"){
          const data=await call<Page<Check>>(action,{...params,offset});
          setChecks(checks&&more?{...data,rows:[...checks.rows,...data.rows]}:data);
        }else{
          const data=await call<Page<PullRequest>>(action,{...params,offset});
          setPrs(prs&&more?{...data,rows:[...prs.rows,...data.rows]}:data);
          setPr(undefined);
        }
      }});
  }
  function publish(action:"pr.create"|"pr.comment"|"pr.merge"){
    if(!remote?.project)return;
    const create=action==="pr.create";
    const label=create?t("创建 PR","Create PR"):action==="pr.comment"?t("发送评论","Post comment"):t("合并 PR","Merge PR");
    const request=create?{...params,title,body,baseBranch,draft}:
      {...params,number:pr?.number,headCommit:pr?.headRefOid,...(action==="pr.comment"?{body:comment}:{method})};
    ask({title:label,danger:true,details:[
      remote.project+(create?"":" #"+pr?.number),
      create?branch+" → "+baseBranch+" · "+short(repo.head):pr?.headRefName+" → "+pr?.baseRefName+" · "+short(pr?.headRefOid),
      ...(create?[draft?t("草稿 PR","Draft PR"):t("正式 PR","Ready for review"),title,body]:[action==="pr.comment"?comment:method]),
      t("这会直接更改外部仓库。若结果未确认，请先核对远端记录。","Changes the external repository. Verify any uncertain outcome before retrying."),
    ],execute:async()=>{
      const result=await call<Result>(action,request);
      if(create){setTitle("");setBody("");}else setComment("");
      setPr(undefined);setPrs(undefined);
      await refresh();
      notice(label+" · "+(result.url??t("已提交，请查询远端状态。","Submitted. Query the remote to verify.")));
    }});
  }

  return <>
    {!repo.remotes.length?<p>{t("本机仓库尚未配置远端。","This local repository has no configured remote.")}</p>:<>
      <div className="git-row">
        <select aria-label={t("远端仓库","Remote")} value={name} disabled={busy} onChange={e=>{setName(e.target.value);reset();}}>
          {repo.remotes.map(row=><option key={row.name}>{row.name}</option>)}
        </select>
        <input aria-label={t("远端分支","Remote branch")} value={branch} placeholder={t("远端分支","Remote branch")} disabled={busy}
          onChange={e=>{setBranch(e.target.value);setChecks(undefined);}}/>
      </div>
      {remote?.unavailable?<p role="alert">{t("此远端配置无法验证。","Could not verify this remote configuration.")}</p>:
        <code>{remote?.fetch}</code>}
      <div className="git-row">
        <button disabled={disabled||!branch.trim()} onClick={()=>sync("fetch")}>{t("获取","Fetch")}</button>
        <button disabled={disabled||!branch.trim()||!repo.clean} onClick={()=>sync("pull")}>{t("快进拉取","Pull fast-forward")}</button>
        <button disabled={disabled||!branch.trim()||!repo.head} onClick={()=>sync("push")}>{t("推送","Push")}</button>
      </div>
      {!repo.clean&&<p>{t("请先妥善处理本机改动再拉取。","Handle local changes before pulling.")}</p>}
      <h3>GitHub · PR / CI</h3>
      {!repo.gh?<p>{t("请在本机安装并登录 GitHub CLI。","Install and authenticate GitHub CLI on the device.")}</p>:
      !remote?.project?<p>{t("此远端无法解析为 GitHub 项目。","This remote does not identify a GitHub project.")}</p>:<>
        <code>{remote.project}</code>
        <div className="git-row">
          <button disabled={disabled} onClick={()=>query("pr.list")}>{t("查询 PR","List PRs")}</button>
          <button disabled={disabled||!branch.trim()} onClick={()=>query("ci")}>{t("查询 CI","Query CI")}</button>
        </div>
        <details className="git-card">
          <summary>{t("创建 PR","Create PR")}</summary>
          <p>{t("请先推送本机分支。","Push this local branch first.")} {repo.branch} → {baseBranch}</p>
          <input aria-label={t("目标分支","Base branch")} placeholder={t("目标分支","Base branch")} value={baseBranch} onChange={e=>setBaseBranch(e.target.value)}/>
          <input aria-label={t("PR 标题","PR title")} placeholder={t("PR 标题","PR title")} value={title} onChange={e=>setTitle(e.target.value)}/>
          <textarea aria-label={t("PR 正文","PR body")} placeholder={t("PR 正文","PR body")} value={body} onChange={e=>setBody(e.target.value)}/>
          <label className="git-check"><input type="checkbox" checked={draft} onChange={e=>setDraft(e.target.checked)}/>{t("创建为草稿","Create as draft")}</label>
          <button disabled={disabled||!title.trim()||!baseBranch.trim()||branch!==repo.branch||branch===baseBranch} onClick={()=>publish("pr.create")}>{t("创建 PR","Create PR")}</button>
        </details>
        {checks&&<section><h3>CI · {branch}</h3>
          {!checks.rows.length&&<p>{t("没有运行记录。","No runs found.")}</p>}
          {checks.rows.map(check=><div className="git-card" key={check.databaseId}>
            <strong>{check.name} · {check.conclusion||check.status}</strong><small>{short(check.headSha)}</small><code>{check.url}</code>
          </div>)}
          {checks.nextOffset!==null&&<button disabled={disabled} onClick={()=>query("ci",true)}>{t("更多检查","More runs")}</button>}
        </section>}
        {prs&&<section><h3>PR</h3>
          {!prs.rows.length&&<p>{t("没有 PR。","No PRs found.")}</p>}
          {prs.rows.map(row=><div className="git-card" key={row.number}>
            <strong>#{row.number} · {row.title}</strong>
            <small>{row.state} · {row.headRefName} → {row.baseRefName}</small>
            <button disabled={disabled} onClick={()=>run(async()=>setPr(await call<PullRequest>("pr.view",{...params,number:row.number})))}>
              {t("查询详情","Query details")} · #{row.number}
            </button>
          </div>)}
          {prs.nextOffset!==null&&<button disabled={disabled} onClick={()=>query("pr.list",true)}>{t("更多 PR","More PRs")}</button>}
        </section>}
        {pr&&<section className="git-card"><strong>#{pr.number} · {pr.title}</strong>
          <code>{pr.url}</code><small>{short(pr.headRefOid)} · {pr.mergeable} · {pr.reviewDecision}</small>
          {pr.state==="OPEN"&&<>
            <textarea aria-label={t("PR 评论","PR comment")} value={comment} onChange={e=>setComment(e.target.value)}/>
            <div className="git-row">
              <button disabled={disabled||!comment.trim()} onClick={()=>publish("pr.comment")}>{t("发送评论","Post comment")}</button>
              <select aria-label={t("合并方式","Merge strategy")} value={method} onChange={e=>setMethod(e.target.value)}>
                {["merge","squash","rebase"].map(v=><option key={v}>{v}</option>)}
              </select>
              <button className="git-warning" disabled={disabled||pr.isDraft} onClick={()=>publish("pr.merge")}>{t("合并 PR","Merge PR")}</button>
            </div>
          </>}
        </section>}
      </>}
    </>}
    {!!repo.receipts.length&&<section><h3>{t("近期操作回执","Recent receipts")}</h3>
      {repo.receipts.map(row=><div className="git-card" key={row.id}>
        <strong>{row.action} · {row.state==="succeeded"?t("已完成","Completed"):row.state==="failed"?t("失败","Failed"):t("待核对","Unconfirmed")}</strong>
        <small>{new Date(row.at).toLocaleString()} · {short(row.head)}</small>
        <code>{row.target}</code>{row.url&&<code>{row.url}</code>}
      </div>)}
    </section>}
  </>;
}
