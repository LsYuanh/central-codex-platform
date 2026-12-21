// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useMemo } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import type { Page, Translate } from "./artifact-model";

// Preview untrusted content as inert structure. Never mount arbitrary HTML,
// script, iframes, links, network resources or user styles in the Tauri page.
const staticSchema={
  tagNames:["p","br","hr","h1","h2","h3","h4","h5","h6","strong","em","b","i","del","blockquote","pre","code",
    "ul","ol","li","table","thead","tbody","tfoot","th","tr","td","section","div","span","small","sup","sub"],
  attributes:{},strip:["script","style","iframe","object","embed","form","template","svg","math","noscript"],
};
const SVG="http://www.w3.org/2000/svg";
const shapeNames=new Set(["svg","g","rect","circle","ellipse","line","polygon","polyline","path","text","tspan","title","desc"]);
const shapeAttrs=new Set(["x","y","x1","x2","y1","y2","cx","cy","r","rx","ry","width","height","viewBox","d","points",
  "fill","stroke","stroke-width","stroke-linecap","stroke-linejoin","opacity","fill-opacity","transform","font-size","font-weight","text-anchor"]);
function svgPreview(text:string){
  if(/<!DOCTYPE|<!ENTITY|<\?xml-stylesheet/i.test(text))return;
  const source=new DOMParser().parseFromString(text,"image/svg+xml").documentElement;
  if(source.localName!=="svg")return;
  const clean=document.implementation.createDocument(SVG,"svg");
  function visit(input:Element,output:Element,depth:number){
    if(depth>80)return;
    for(const attr of input.attributes){
      if(shapeAttrs.has(attr.name)&&!/[\\:;<>]/.test(attr.value)&&!/(?:url|var)\s*\(/i.test(attr.value))output.setAttribute(attr.name,attr.value);
    }
    for(const node of input.childNodes){
      if(node.nodeType===Node.TEXT_NODE)output.append(clean.createTextNode(node.textContent??""));
      if(!(node instanceof Element)||!shapeNames.has(node.localName))continue;
      const child=clean.createElementNS(SVG,node.localName);
      visit(node,child,depth+1);
      output.append(child);
    }
  }
  visit(source,clean.documentElement,0);
  return "data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(clean.documentElement));
}
function cells(text:string,sep:string){
  const rows:string[][]=[];
  let row:string[]=[],entry="",quoted=false;
  for(let i=0;i<text.length;i++){
    const c=text[i];
    if(c==='"'&&(quoted||entry==="")){
      if(quoted&&text[i+1]==='"'){entry+='"';i++;}else quoted=!quoted;
    }else if(!quoted&&c===sep){row.push(entry);entry="";}
    else if(!quoted&&(c==="\n"||c==="\r")){
      if(c==="\r"&&text[i+1]==="\n")i++;
      rows.push([...row,entry]);row=[];entry="";
    }else entry+=c;
  }
  if(row.length||entry)rows.push([...row,entry]);
  return rows;
}
export function ArtifactPreview({page,tr}:{page:Page;tr:Translate}){
  const ext=page.artifact.format;
  const content=page.content??"";
  const svg=useMemo(()=>ext==="svg"&&!page.truncated?svgPreview(content):undefined,[ext,content,page.truncated]);
  const rows=useMemo(()=>["csv","tsv"].includes(ext)?cells(content,ext==="csv"?",":"\t"):undefined,[content,ext]);
  const rich=["md","markdown","html","htm","doc","docx","ppt","pptx","xls","xlsx"].includes(ext);
  return <div className="artifact-preview" data-testid="artifact-preview">
    {page.preview?.mime==="image/png"&&<img src={"data:image/png;base64,"+page.preview.data} alt={tr("已核对版本的本机预览","Verified local preview")}/>}
    {page.scanned&&!page.ocr&&<p>{tr("此页没有可提取文字。显示 PDF 页面图像，尚未进行文字识别。","This page has no extractable text. Showing the page image without OCR.")}</p>}
    {page.ocr&&<section data-testid="artifact-ocr" aria-live="polite">
      <strong>{tr("本机识别结果","Local OCR result")} · {page.ocr.language}</strong>
      <p>{page.ocr.text.trim()?tr("识别可能有误，请对照原件。","Compare the recognized text with the original."):tr("未识别到文字。可换一种语言重试。","No text detected. Try another language.")}</p>
      {page.ocr.text&&<pre>{page.ocr.text}</pre>}
    </section>}
    {page.representation==="external"&&<p>{tr("请导出后用本机播放器查看。","Export this revision and open it in a local player.")}</p>}
    {page.sectionKind!=="page"&&page.sectionKind!=="file"&&<p>{tr("结构化提取预览。复杂版式、图表和嵌入对象可能缺失，公式未重算。请用本机应用核对原件。","Structured preview. Layout, charts and embedded objects may be missing. Formulas are not recalculated. Verify the original in a local app.")}</p>}
    {["html","htm","svg"].includes(ext)&&<p>{tr("静态预览，已排除脚本、外部资源及交互。","Static preview. Scripts, external resources and interactions are excluded.")}</p>}
    {svg?<img alt={tr("静态可视化","Static visualization")} src={svg}/>:rows?<div className="artifact-table">
      <table><tbody>{rows.map((row,i)=><tr key={i}>{row.map((cell,j)=>i===0?<th key={j}>{cell}</th>:<td key={j}>{cell}</td>)}</tr>)}</tbody></table>
    </div>:rich?<div className="artifact-rich"><Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeRaw,[rehypeSanitize,staticSchema]]}>{content}</Markdown></div>:
      content&&<pre>{content}</pre>}
    {page.truncated&&<p>{tr("当前只显示部分内容。","Showing part of the text.")} {page.nextOffset} / {page.contentBytes} B</p>}
  </div>;
}
