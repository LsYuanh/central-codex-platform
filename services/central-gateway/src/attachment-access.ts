// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import type {AttachmentSubmission,MessageAttachment} from "@central-codex-spike/agentrpc-types";

type Row=Record<string,unknown>;
type Span={section:number;start:number;end:number;complete:boolean;last:boolean};
type Tracked=MessageAttachment & {internalReadSpans?:Span[]};
const row=(v:unknown):v is Row=>!!v&&typeof v==="object"&&!Array.isArray(v);
const integer=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;

/** Keep byte ranges, never extracted content. Reading just the last page is
 * insufficient. Out-of-order and repeated responses must not inflate coverage. */
export function recordExcerpt(file:Tracked,result:Row){
  if(file.state==="read")return;
  const section=result.section??1,start=result.offset??0;
  if(!integer(section)||!section||!integer(start)||typeof result.content!=="string")return;
  if(result.scanned===true&&!result.image&&!result.content.trim())return;
  const end=start+Buffer.byteLength(result.content);
  if(!Number.isSafeInteger(end)||result.nextOffset!=null&&result.nextOffset!==end)return;
  let complete=result.truncated===false;
  let last=complete&&result.nextSection==null;
  if(file.kind==="text"){
    if(section!==1||end>file.bytes)return;
    complete=last=complete&&end===file.bytes;
  }else if(result.sections!=null){
    if(!integer(result.sections)||result.sections<section)return;
    last=last&&result.sections===section;
  }
  const spans=[...(file.internalReadSpans??[]),{section,start,end,complete,last}]
    .sort((a,b)=>a.section-b.section||a.start-b.start);
  const merged:Span[]=[];
  for(const span of spans){
    const prev=merged.at(-1);
    if(prev&&prev.section===span.section&&prev.end>=span.start){
      prev.end=Math.max(prev.end,span.end);
      prev.complete||=span.complete;
      prev.last||=span.last;
    }else merged.push(span);
  }
  file.state="partial";
  file.internalReadSpans=merged;
  let expected=1;
  for(const span of merged){
    if(span.section!==expected||span.start!==0)break;
    file.readThrough={section:span.section,offset:span.end};
    if(span.last){
      file.state="read";
      delete file.internalReadSpans;
      return;
    }
    if(!span.complete)break;
    expected++;
  }
}

export function publicAttachment(file:Tracked):MessageAttachment{
  const {internalReadSpans:_,...visible}=file;
  return visible;
}

export function pinAttachmentVersion(entries:AttachmentSubmission[],deviceId:string,args:Row){
  if(typeof args.path!=="string"||args.version!=null)return args;
  // A path can occur in several messages. A version explicitly requested by
  // the user/model is authoritative. Otherwise use the newest submitted copy.
  for(let i=entries.length-1;i>=0;i--){
    const entry=entries[i]!;
    if(!["sent","submitting","unknown"].includes(entry.status))continue;
    const file=entry.attachments.findLast(item=>item.path===args.path&&item.deviceId===deviceId);
    if(file)return {...args,version:file.version};
  }
  return args;
}

export function applyAttachmentRead(entries:AttachmentSubmission[],deviceId:string,args:Row,response:{ok:boolean;result?:unknown;errorCode?:string}){
  const result=row(response.result)?response.result:undefined;
  const version=args.version??result?.version;
  if(typeof version!=="string"||!version)return false;
  let changed=false;
  for(const entry of entries)for(const file of entry.attachments){
    if(file.path!==args.path||file.deviceId!==deviceId||file.version!==version||!["text","document"].includes(file.kind))continue;
    if(file.state==="read"||entry.status==="failed")continue;
    if(!response.ok){
      file.state=/VERSION|CHANGED|NOT_FOUND/.test(response.errorCode??"")?"unavailable":"failed";
    }else if(result?.version===version){
      recordExcerpt(file,result);
    }else continue; // An unversioned or unrelated legacy response proves nothing.
    changed=true;
  }
  return changed;
}

/** Explicit input rejection only. Cancellation, connectivity failures and
 * provider authentication errors never imply a rejection of the file itself. */
export function rejectAttachments(entries:AttachmentSubmission[],turn:Row){
  if(typeof turn.id!=="string"||turn.status!=="failed")return false;
  const error=row(turn.error)?turn.error:{message:turn.error};
  if(![error.code,error.message,error.codexErrorInfo].some(v=>typeof v==="string"&&
    /\b(?:MODEL_PROVIDER_HTTP_400_INPUT_INVALID|MODEL_PROVIDER_HTTP_413|invalid_image|invalid_image_format|image_too_large|unsupported_image|context_length_exceeded)\b/i.test(v)))return false;
  let changed=false;
  for(const entry of entries)if(entry.turnId===turn.id){
    for(const file of entry.attachments)if(file.transfer==="uploaded"&&file.providerStatus!=="rejected"){
      file.providerStatus="rejected";changed=true;
    }
  }
  return changed;
}
