// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {invoke,isTauri} from "@tauri-apps/api/core";
import {useEffect,useRef,useState} from "react";
import type {WorkbenchProps} from "./workbench-client";
import "./extensions-panel.css";

type Server={name:string;transport:string;command?:string;url?:string;env:string[];credentialSlot?:string};
type Plugin={id:string;revision:string;version:string;previous?:string;enabled?:boolean;source:string;servers?:Server[];
  dependencies?:string[];skills?:string[];hooks?:{event:string;matcher?:string;timeout:number}[];fileCount?:number;error?:string};
type Snapshot={scope:string;catalogRevision:number;packages:Plugin[]};
type Candidate=Plugin&{scope:string;catalogRevision:number;replaces?:string;dependencyError?:string};
type Tool={id:string;name:string;schemaHash:string;descriptor:Record<string,unknown>};
type Action={label:string;details:string;commit:()=>Promise<void>};

const code=(value:unknown)=>JSON.stringify(value,null,2);
const errorText=(e:unknown)=>e instanceof Error?e.message:String(e);

function credentialRequest(scope:string,slot:string,action:string,value?:string){
  return invoke("workbench_local",{method:"connector/credential",params:{scope,slot,action,value}});
}
function Credential({scope,slot,tr,feedback,refresh}:{scope:string;slot:string;tr:(a:string,b:string)=>string;feedback:(err:string)=>void;refresh:()=>void}){
  const input=useRef<HTMLInputElement>(null);
  const [busy,setBusy]=useState(false),[status,setStatus]=useState(""),[remove,setRemove]=useState(false);
  async function update(action:"save"|"remove"){
    setBusy(true);feedback("");setStatus("");
    try{
      const request=credentialRequest(scope,slot,action,action==="save"?input.current?.value:undefined);
      if(input.current)input.current.value="";
      await request;
      setStatus(action==="save"?tr("已保存到本机凭据库","Saved on this device"):tr("本机凭据已移除","Local credential removed"));
      setRemove(false);refresh();
    }catch(e){feedback(errorText(e));}finally{setBusy(false);}
  }
  return <fieldset className="ext-secret" disabled={busy}>
    <legend>{tr("本机连接器凭据","Local connector credential")}</legend>
    <div className="wb-row">
      <input ref={input} aria-label={tr("访问令牌","Access token")} type="password" autoComplete="new-password" placeholder={tr("仅写入系统凭据库","Stored in the OS credential vault")}/>
      <button onClick={()=>void update("save")}>{tr("保存","Save")}</button>
      {remove?<><button onClick={()=>void update("remove")}>{tr("确认移除","Confirm removal")}</button><button onClick={()=>setRemove(false)}>{tr("取消","Cancel")}</button></>:
        <button onClick={()=>setRemove(true)}>{tr("移除","Remove")}</button>}
    </div>
    {status&&<small role="status">{status}</small>}
  </fieldset>;
}

export function ExtensionsPanel({call,language,client,threadId,online}:WorkbenchProps){
  const tr=(zh:string,en:string)=>language==="en"?en:zh;
  const [data,setData]=useState<Snapshot>();
  const [path,setPath]=useState(""),[candidate,setCandidate]=useState<Candidate>(),[localDetail,setLocalDetail]=useState<string>();
  const [selected,setSelected]=useState(""),[server,setServer]=useState(""),[kind,setKind]=useState("tools");
  const [query,setQuery]=useState(""),[tools,setTools]=useState<Tool[]>(),[toolId,setToolId]=useState("");
  const [args,setArgs]=useState("{}"),[output,setOutput]=useState(""),[notice,setNotice]=useState(""),[error,setError]=useState("");
  const [confirm,setConfirm]=useState<Action>(),[busy,setBusy]=useState(false),[hooks,setHooks]=useState<string[]>([]);
  const plugin=data?.packages.find(p=>p.id===selected);
  const service=plugin?.servers?.find(s=>s.name===server);
  const tool=tools?.find(t=>t.id===toolId);
  const locked=!online||busy||!!confirm;
  const action=(op:string,params:Record<string,unknown>={})=>call("extensions",op,params);
  const refreshTools=()=>{setTools(undefined);setToolId("");setOutput("");setArgs("{}");};
  const choose=(p?:Plugin)=>{setSelected(p?.id??"");setServer(p?.servers?.[0]?.name??"");refreshTools();};
  const accept=(snapshot:unknown,id?:string)=>{
    const view=snapshot as Snapshot;
    if(!Array.isArray(view?.packages)||!view.scope||!Number.isSafeInteger(view.catalogRevision))throw Error("PLUGIN_CATALOG_INVALID");
    setData(view);choose(view.packages.find(p=>p.id===id)??view.packages[0]);setCandidate(undefined);
  };
  const perform=async(fn:()=>Promise<void>)=>{
    setBusy(true);setError("");setNotice("");setConfirm(undefined);
    try{await fn();}catch(e){setError(errorText(e));}finally{setBusy(false);}
  };
  const load=()=>perform(async()=>accept(await action("list"),selected));
  useEffect(()=>{
    if(online)void load();
    return client.subscribe(msg=>{
      if(msg.method==="hook/result"&&(msg.params as {threadId?:string})?.threadId===threadId){
        setHooks(rows=>[code(msg.params),...rows].slice(0,20));
      }
    });
  },[client,threadId,online]);
  async function details(p:Plugin,scope:string,source?:string,revision=p.revision){
    if(!isTauri())return tr("只能在本机客户端核对脚本参数","Script arguments can be inspected in the local desktop app.");
    const view=await invoke("workbench_local",{method:"connector/details",params:{id:p.id,revision,scope,path:source}});
    return code(view);
  }
  const inspect=()=>perform(async()=>{
    setCandidate(undefined);setLocalDetail(undefined);
    const entry=await action("preview",{path:path.trim()}) as unknown as Candidate;
    const text=await details(entry,entry.scope,entry.source);
    setCandidate(entry);setLocalDetail(text);
  });
  const change=(op:string,p:Plugin,label:string)=>perform(async()=>{
    const install=op==="install", preview=install?candidate:undefined;
    if(!data||install&&!preview)return;
    const value=preview?.catalogRevision??data.catalogRevision;
    const identity={id:p.id,revision:p.revision,catalogRevision:value,confirmed:true};
    const command=install?localDetail:["enable","rollback"].includes(op)?await details(p,data.scope,undefined,op==="rollback"?p.previous:p.revision):undefined;
    const warning=["install","enable","rollback"].includes(op)?tr(
      "脚本可使用此电脑上你的系统权限。启用和升级会连接服务并检查工具。钩子将收到对应事件，包含提交的正文或工具元数据。请先核对来源和命令。",
      "Scripts run with your OS permissions. Enabling or updating contacts services to check tools. Hooks receive applicable prompts or tool metadata. Verify the source and commands."
    ):op==="remove"?tr("撤销本机连接器凭据并移除登记，保留原目录。","Revoke local credentials and remove the registration. Source files stay intact."):"";
    setConfirm({label,details:[p.id+" · "+p.version,p.source,warning,command].filter(Boolean).join("\n"),commit:async()=>{
      const result=await action(op,{...identity,...(install?{path:preview!.source,replaceSource:!!preview!.replaces}:op==="rollback"?{previous:p.previous}:{})});
      accept(result,p.id);
      setNotice(label+tr("成功"," succeeded"));
    }});
  });
  function requestMcp(invokeTool:boolean){
    if(!plugin||!service||invokeTool&&!tool)return;
    const params={id:plugin.id,revision:plugin.revision,server:service.name,kind,confirmed:true};
    const label=invokeTool?tr("调用","Run"):tr("发现","Discover");
    let input:unknown;
    if(invokeTool&&kind!=="resources"){
      try{input=JSON.parse(args);if(!input||Array.isArray(input)||typeof input!=="object")throw Error();}
      catch{setError(tr("请输入 JSON 对象","Enter a JSON object"));return;}
    }
    setConfirm({label,details:[plugin.id+" / "+service.name,service.command??service.url,kind,invokeTool?tool?.name:"",input?code(input):""].filter(Boolean).join("\n"),
      commit:async()=>{
        setOutput("");
        if(!invokeTool){
          const result=await action("discover",params);
          const entries=result.entries as Tool[];
          if(!Array.isArray(entries))throw Error("MCP_CATALOG_INVALID");
          setTools(entries);setToolId(entries[0]?.id??"");setArgs("{}");setQuery("");
          setNotice(String(result.protocol)+" · "+entries.length+tr(" 项"," entries"));
        }else{
          const response=await action("call",{...params,entryId:tool!.id,schemaHash:tool!.schemaHash,arguments:input??{}});
          setOutput(code(response));
          if((response.result as {isError?:boolean})?.isError)setError(tr("服务报告执行失败，请查看结果。","The service reported a failure. Check the result."));
        }
      }});
  }
  const info=(p:Plugin)=><div className="ext-detail">
    <strong>{p.id} · {p.version}</strong>
    <small>{p.source}</small><small title={p.revision}>SHA-256 · {p.revision.slice(0,16)} · {p.fileCount} {tr("个文件","files")}</small>
    {(p.dependencies?.length??0)>0&&<small>{tr("依赖 ","Dependencies ")}{p.dependencies!.join(", ")}</small>}
    {p.servers?.map(s=><div key={s.name}><b>{s.name}</b> · {s.transport} · {s.url??s.command}
      {!!s.env?.length&&<small>{tr("环境引用 ","Environment references ")}{s.env.join(", ")}</small>}</div>)}
    {p.hooks?.map((h,i)=><div key={i}>Hook · {h.event} · {h.matcher??"*"} · {h.timeout}s</div>)}
    {p.skills?.map(name=><div key={name}>{tr("技能","Skill")} · {name}</div>)}
  </div>;
  return <section className="wb-files ext-panel">
    <div className="wb-row"><h3>{tr("本机插件与 MCP","Local plugins & MCP")}</h3>
      <button disabled={locked} onClick={()=>void load()}>{tr("刷新","Refresh")}</button></div>
    {!online&&<p role="alert">{tr("请连接原设备","Reconnect the bound device.")}</p>}
    {error&&<p role="alert">{error}</p>}{(busy||notice)&&<p role="status">{busy?tr("正在处理…","Working…"):notice}</p>}
    {confirm&&<div role="alertdialog" aria-label={confirm.label} className="ext-confirm">
      <strong>{confirm.label}</strong><pre>{confirm.details}</pre>
      <div className="wb-row"><button onClick={()=>setConfirm(undefined)}>{tr("取消","Cancel")}</button>
        <button className="button-primary" disabled={!online||busy} data-ext-confirm onClick={()=>void perform(confirm.commit)}>{tr("确认","Confirm")}</button></div>
    </div>}
    <fieldset disabled={locked}>
      <label htmlFor="ext-path">{tr("本机插件目录","Local plugin directory")}</label>
      <div className="wb-row">
        <input id="ext-path" placeholder="plugin.json · .mcp.json" value={path} onChange={e=>{setPath(e.target.value);setCandidate(undefined);}}/>
        <button disabled={!path.trim()} data-ext-preview onClick={inspect}>{tr("检查","Inspect")}</button>
      </div>
      {candidate&&<div className="ext-candidate">
        {info(candidate)}
        {candidate.replaces&&<p>{tr("将替换已有版本 ","Replacing version ")}{candidate.replaces.slice(0,16)}</p>}
        {candidate.dependencyError&&<p role="alert">{candidate.dependencyError}</p>}
        <div className="wb-row"><button disabled={!!candidate.dependencyError} data-ext-install className="button-primary" onClick={()=>change("install",candidate,
          candidate.replaces?tr("更新插件","Update plugin"):tr("安装插件","Install plugin"))}>{candidate.replaces?tr("更新","Update"):tr("安装","Install")}</button>
          <button onClick={()=>setCandidate(undefined)}>{tr("取消","Cancel")}</button></div>
      </div>}
      <hr/>
      {data?.packages.length?<div className="wb-row"><select aria-label={tr("已安装插件","Installed plugins")} value={selected} onChange={e=>choose(data.packages.find(p=>p.id===e.target.value))}>
        {data.packages.map(p=><option key={p.id} value={p.id}>{p.id} · {p.enabled?tr("已启用","Enabled"):tr("未启用","Disabled")}</option>)}
      </select></div>:<p>{tr("尚未安装插件。选择含插件清单或 MCP 配置的目录。","No plugins installed. Choose a directory with a plugin manifest or MCP configuration.")}</p>}
      {plugin&&<>
        {info(plugin)}
        {plugin.error&&<p role="alert">{plugin.error}</p>}
        <div className="wb-row">
          <button data-ext-toggle disabled={!!plugin.error&&!plugin.enabled} onClick={()=>change(plugin.enabled?"disable":"enable",plugin,plugin.enabled?tr("停用","Disable"):tr("启用","Enable"))}>
            {plugin.enabled?tr("停用","Disable"):tr("启用","Enable")}</button>
          {plugin.previous&&<button onClick={()=>change("rollback",plugin,tr("回退到上一版","Roll back"))}>{tr("回退","Roll back")}</button>}
          <button data-ext-remove onClick={()=>change("remove",plugin,tr("卸载","Uninstall"))}>{tr("卸载","Uninstall")}</button>
        </div>
        {plugin.skills?.map(name=><button className="ext-skill" key={name} disabled={!plugin.enabled}
          onClick={()=>perform(async()=>setOutput(String((await action("skill.read",{id:plugin.id,revision:plugin.revision,skill:name})).content)))}>
          {tr("查看","Read")} {name}</button>)}
        {!!plugin.servers?.length&&<>
          <label htmlFor="ext-server">MCP</label>
          <div className="wb-row">
            <select id="ext-server" value={server} onChange={e=>{setServer(e.target.value);refreshTools();}}>
              {plugin.servers.map(s=><option key={s.name}>{s.name}</option>)}
            </select>
            <select value={kind} aria-label={tr("组件","Component")} onChange={e=>{setKind(e.target.value);refreshTools();}}>
              <option value="tools">{tr("工具","Tools")}</option><option value="prompts">{tr("提示","Prompts")}</option><option value="resources">{tr("资源","Resources")}</option>
            </select>
            <button data-ext-discover disabled={!plugin.enabled} onClick={()=>requestMcp(false)}>{tr("发现","Discover")}</button>
          </div>
          {service?.credentialSlot&&data&&<Credential key={service.credentialSlot} scope={data.scope} slot={service.credentialSlot} tr={tr} feedback={setError} refresh={refreshTools}/>}
          {tools&&tools.length>0&&<>
            <div className="wb-row">
              <input aria-label={tr("搜索清单","Search entries")} value={query} onChange={e=>setQuery(e.target.value)} placeholder={tr("按名称筛选","Filter by name")}/>
            </div>
            <div className="ext-tools">{tools.filter(item=>item.name.toLowerCase().includes(query.toLowerCase())).map(item=>
              <button aria-pressed={item.id===toolId} key={item.id} onClick={()=>{setToolId(item.id);setArgs("{}");setOutput("");}}>{item.name}</button>)}</div>
            {tool&&<><details><summary>{tool.name} · {tr("外部声明","External descriptor")}</summary><pre>{code(tool.descriptor)}</pre></details>
              {kind!=="resources"&&<textarea aria-label={tr("JSON 参数","JSON arguments")} rows={4} spellCheck={false} value={args} onChange={e=>setArgs(e.target.value)}/>}
              <button data-ext-call onClick={()=>requestMcp(true)}>{tr("调用","Run")} {tool.name}</button>
            </>}
          </>}
        </>}
      </>}
    </fieldset>
    {output&&<pre data-ext-output>{output}</pre>}
    {hooks.length>0&&<details><summary>{tr("本次钩子记录","Recent hook outcomes")}</summary><pre>{hooks.join("\n")}</pre></details>}
  </section>;
}
