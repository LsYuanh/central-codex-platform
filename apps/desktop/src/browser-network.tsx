// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useState } from "react";
import { pageUrl, type Action, type Retrieval } from "./browser-client";

export function BrowserNetwork({english,disabled,ask,invalid,open,output,more}:{
  english:boolean;disabled:boolean;ask:(request:Action)=>void;invalid:(error:unknown)=>void;
  open:(url:string)=>void;output?:Retrieval;more?:()=>void;
}) {
  const text=(cn:string,en:string)=>english?en:cn;
  const [mode,setMode]=useState("fetch");
  const [url,setUrl]=useState("");
  const [provider,setProvider]=useState("duckduckgo");
  const [endpoint,setEndpoint]=useState("");
  const [query,setQuery]=useState("");
  const [path,setPath]=useState("");
  function prepare(){
    try {
      if(mode==="search"){
        const dest=provider==="custom"?pageUrl(endpoint):provider==="bing"?"https://www.bing.com/search":"https://html.duckduckgo.com/html/";
        ask({action:mode,params:{provider,query:query.trim(),...(provider==="custom"?{endpoint:dest}:{})},
          description:text("使用设备网络向以下站点发送搜索词","Send this search query from the device")+" · "+dest+" · "+query.trim()});
      } else {
        const source=pageUrl(url);
        const save=mode==="download";
        ask({action:mode,params:{url:source,...(save?{savePath:path.trim()}:{})},
          description:(save ? text("在本机下载文件","Download to this device") : text("从本机读取网页","Fetch on this device"))+" · "+source+(save?" → "+path.trim():"")});
      }
    } catch(error){invalid(error);}
  }
  return <details className="browser-network">
    <summary>{text("本机网络搜索与抓取","Device search and fetch")}</summary>
    <p>{text("使用设备网络，独立于浏览器登录状态和模型提供方。网页内容来自外部站点，请核对来源。","Requests use the device network without browser cookies. Web results come from external sites. Check each source.")}</p>
    <form onSubmit={event=>{event.preventDefault();prepare();}}>
      <select aria-label={text("网络操作","Network action")} value={mode} disabled={disabled} onChange={event=>setMode(event.target.value)}>
        <option value="fetch">{text("提取网页正文","Fetch page text")}</option>
        <option value="search">{text("搜索网页","Search the web")}</option>
        <option value="download">{text("下载文件","Download file")}</option>
      </select>
      {mode==="search"?<>
        <select aria-label={text("搜索来源","Search provider")} value={provider} disabled={disabled} onChange={event=>setProvider(event.target.value)}>
          <option value="duckduckgo">DuckDuckGo</option><option value="bing">Bing</option>
          <option value="custom">{text("自定义搜索地址","Custom search endpoint")}</option>
        </select>
        {provider==="custom"&&<input required aria-label={text("搜索地址","Search endpoint")} value={endpoint} disabled={disabled}
          placeholder={text("支持 q 参数的 HTTPS 地址","Search URL accepting q")} onChange={e=>setEndpoint(e.target.value)}/>}
        <input required aria-label={text("搜索词","Search query")} disabled={disabled} value={query} placeholder={text("搜索词","Search query")} onChange={e=>setQuery(e.target.value)}/>
      </>:<input required aria-label={text("来源网址","Source URL")} value={url} disabled={disabled} placeholder="https://" onChange={e=>setUrl(e.target.value)}/>}
      {mode==="download"&&<input required aria-label={text("下载路径","Download path")} disabled={disabled} placeholder={text("本机新文件路径","New file path on device")} value={path} onChange={e=>setPath(e.target.value)}/>}
      <button type="submit" disabled={disabled}>{text("发起请求","Request")}</button>
    </form>
    {output&&<div className="browser-response">
      <strong>{output.title||text("本机网络","Device network")}</strong>
      <small>{new Date(output.retrievedAt).toLocaleString()} {output.status?" · HTTP "+output.status:""}</small>
      <code>{output.sourceUrl}</code>
      {output.partial&&<p className="browser-alert">{text("正文仅读取前 8 MiB。请下载原件查看全文。","Preview uses the first 8 MiB. Download the original for all content.")}</p>}
      {output.text&&<pre>{output.text}</pre>}
      {output.more&&more&&<button disabled={disabled} type="button" onClick={more}>{text("下一段","Next part")}</button>}
      {output.path&&<p>{text("已保存","Saved")} · {output.bytes} B · <code>{output.path}</code></p>}
      {output.needsConfirmation&&<p>{text("未自动跳转。请确认目标地址后重新请求。","Redirect paused. Check the destination before requesting it.")}</p>}
      {output.redirectTo&&<button type="button" disabled={disabled} onClick={()=>setUrl(output.redirectTo!)}>{output.redirectTo}</button>}
      {output.sources?.map((source,index)=><button type="button" key={index} className="browser-source" disabled={disabled} onClick={()=>open(source.url)}>
        <strong>{source.title}</strong><small>{source.url}</small>
      </button>)}
      {output.sources?.length===0&&<p>{text("未提取到可引用的链接。请在隔离浏览器中核对来源。","No links were extracted. Verify the source in the isolated browser.")}</p>}
      <button type="button" disabled={disabled} onClick={()=>open(output.sourceUrl)}>{text("在本机浏览器核对来源","Verify in device browser")}</button>
    </div>}
  </details>;
}
