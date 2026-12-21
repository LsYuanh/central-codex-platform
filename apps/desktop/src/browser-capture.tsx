// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useRef,useState,type PointerEvent } from "react";
import type { Capture, Mark } from "./browser-client";

type Point={x:number;y:number};
export function BrowserCapture({capture,english,disabled,apply}:{
  capture:Capture;english:boolean;disabled:boolean;
  apply:(mark?:Mark,savePath?:string)=>void;
}) {
  const text=(cn:string,en:string)=>english?en:cn;
  const origin=useRef<Point|null>(null);
  const [mark,setMark]=useState<Mark>();
  const [label,setLabel]=useState("");
  const [path,setPath]=useState("");
  const position=(event:PointerEvent<HTMLDivElement>)=>{
    const bounds=event.currentTarget.getBoundingClientRect();
    return {x:Math.min(1,Math.max(0,(event.clientX-bounds.left)/bounds.width)),
            y:Math.min(1,Math.max(0,(event.clientY-bounds.top)/bounds.height))};
  };
  function update(event:PointerEvent<HTMLDivElement>){
    const start=origin.current;
    if (!start)return;
    const end=position(event);
    const width=Math.abs(end.x-start.x),height=Math.abs(end.y-start.y);
    setMark(width>0 && height>0 ? {x:Math.min(start.x,end.x),y:Math.min(start.y,end.y),width,height,label} : undefined);
  }
  return <div className="browser-capture">
    <small>{capture.width} × {capture.height} · {text("截图版本","Capture version")} {capture.version} · {text("拖动框选标注","Drag to annotate")}</small>
    <div className="browser-screen" onPointerDown={event=>{
      if(disabled || event.button!==0)return;
      event.currentTarget.setPointerCapture(event.pointerId);origin.current=position(event);
    }} onPointerMove={update} onPointerUp={event=>{update(event);origin.current=null;}} onPointerCancel={()=>{origin.current=null;setMark(undefined);}}>
      <img src={"data:image/png;base64,"+capture.dataBase64} alt={text("本机浏览器截图","Device browser screenshot")} draggable={false}/>
      {mark && <span style={{left:mark.x*100+"%",top:mark.y*100+"%",width:mark.width*100+"%",height:mark.height*100+"%"}}/>}
    </div>
    {capture.marks?.some(item=>item.label) && <ol>{capture.marks.map((item,i)=><li key={i}>{item.label||text("标注","Mark")}</li>)}</ol>}
    {mark && <div className="browser-row">
      <input placeholder={text("标注说明","Annotation note")} aria-label={text("标注说明","Annotation note")} value={label} onChange={e=>setLabel(e.target.value)}/>
      <button type="button" disabled={disabled} onClick={()=>apply({...mark,label})}>{text("应用标注","Apply mark")}</button>
    </div>}
    <div className="browser-row">
      <input aria-label={text("截图保存路径","Screenshot path")} placeholder={text("设备上的新 PNG 路径","New PNG path on device")} value={path} onChange={e=>setPath(e.target.value)}/>
      <button type="button" disabled={!path.trim() || disabled} onClick={()=>apply(mark?{...mark,label}:undefined,path.trim())}>{text("保存截图","Save PNG")}</button>
    </div>
  </div>;
}
