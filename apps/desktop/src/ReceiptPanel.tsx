// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {useEffect,useRef,useState} from "react";
import type {WorkbenchProps} from "./workbench-client";

type Cursor={operationId:string;startedAt:number};
type Receipt=Cursor&{family:string;action:string;status:string};
export function ReceiptPanel({call,available,language}:WorkbenchProps){
  const tr=(zh:string,en:string)=>language==="en"?en:zh;
  const labels:Record<string,string>={unknown:tr("待核对","Unconfirmed"),notFound:tr("无回执","Not found"),succeeded:tr("成功","Succeeded"),
    failed:tr("失败","Failed"),all:tr("全部结果","All outcomes")};
  const [status,setStatus]=useState("all"),[id,setId]=useState("");
  const [rows,setRows]=useState<Receipt[]>([]),[next,setNext]=useState<Cursor>();
  const [busy,setBusy]=useState(false),[error,setError]=useState("");
  const version=useRef(0);
  const canList=available?.("receipt","list");
  async function read(filter:string,cursor?:Cursor,operation?:string){
    const n=++version.current;
    setBusy(true);setError("");
    try{
      const result=operation?await call("receipt","status",{operationId:operation}):await call("receipt","list",{status:filter,cursor});
      if(n!==version.current)return;
      if(operation){
        setRows([{...result,operationId:operation} as Receipt]);setNext(undefined);
      }else{
        if(!Array.isArray(result.items))throw Error("RECEIPT_RESULT_INVALID");
        const items=result.items as Receipt[];
        setRows(old=>cursor?[...old,...items]:items);setNext((result.nextCursor as Cursor|null)??undefined);
      }
    }catch(e){if(n===version.current)setError(e instanceof Error?e.message:String(e));}
    finally{if(n===version.current)setBusy(false);}
  }
  useEffect(()=>{if(canList)void read("all");return ()=>{version.current++;};},[canList,call]);
  return <section className="wb-files">
    <h3>{tr("本对话的设备操作","Device actions in this conversation")}</h3>
    <p>{tr("这里只列出设备持久化的操作类型和执行状态。待核对或无回执时，请先检查目标文件或外部服务，避免重复执行。",
      "Only persisted action types and outcomes appear here. For an unconfirmed or missing receipt, check the destination or service before repeating the action.")}</p>
    {canList&&<div className="wb-row">
      <select aria-label={tr("筛选结果","Filter")} disabled={busy} value={status} onChange={e=>{setStatus(e.target.value);setId("");void read(e.target.value);}}>
        {["all","succeeded","failed","unknown"].map(s=><option key={s} value={s}>{labels[s]}</option>)}
      </select>
      <button disabled={busy} onClick={()=>{setId("");void read(status);}}>{tr("刷新","Reload")}</button>
    </div>}
    <form className="wb-row" onSubmit={e=>{e.preventDefault();void read(status,undefined,id.trim());}}>
      <input placeholder={tr("操作 ID","Operation ID")} aria-label={tr("操作 ID","Operation ID")} value={id} onChange={e=>setId(e.target.value)}/>
      <button type="submit" disabled={busy||!id.trim()}>{tr("查询","Check")}</button>
    </form>
    {error&&<p role="alert">{error}</p>}
    {rows.map(row=><article className="wb-receipt" key={row.operationId}>
      <div className="wb-row"><strong>{row.family?row.family+"."+row.action:""}</strong><span>{labels[row.status]??row.status}</span></div>
      {row.startedAt>0&&<time>{new Date(row.startedAt).toLocaleString(language)}</time>}
      <button title={tr("重新查询","Check again")} disabled={busy} onClick={()=>{setId(row.operationId);void read(status,undefined,row.operationId);}}>{row.operationId}</button>
    </article>)}
    {!busy&&!error&&rows.length===0&&<p>{tr("没有可显示的回执。","No matching receipts.")}</p>}
    {busy?<p role="status">{tr("正在核对…","Checking…")}</p>:next&&<button onClick={()=>void read(status,next)}>{tr("加载更多","Load more")}</button>}
  </section>;
}
