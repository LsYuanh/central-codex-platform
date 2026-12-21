// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {createHash, randomUUID} from "node:crypto";
import type {AttachmentRef, AttachmentSubmission} from "@central-codex-spike/agentrpc-types";
import type {DispatchStamp} from "./worker-manager.js";
import {publicAttachment} from "./attachment-access.js";

type Row = Record<string,unknown>;
const row=(v:unknown):v is Row=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const digest=(value:string)=>createHash("sha256").update(value,"utf8").digest("hex");

type Attempt = DispatchStamp & {
  method:"turn/start"|"turn/steer";
  afterTurnId?:string;
  inputDigest:string;
};

/** Durable v1 extension. Neither the scheduling stamp nor the digest is a client capability. */
export type TrackedSubmission = AttachmentSubmission & {
  internalSubmission?:{requestDigest:string; attempt?:Attempt};
};

export function publicSubmission(entry:TrackedSubmission):AttachmentSubmission {
  const {internalSubmission:_,...visible}=entry;
  return {...visible,attachments:visible.attachments.map(publicAttachment)};
}

/** Object key order is immaterial, but the order of text inputs, attachments and skills matters. */
export function requestDigest(payload:Row,refs:AttachmentRef[],steering:boolean):string {
  const normalized={...payload,attachments:refs,skills:payload.skills??[],kind:steering?"steer":"start"};
  return digest(JSON.stringify(normalized,(_key,value:unknown)=>
    row(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])):value));
}

/** A second, attempt-specific marker uses the v1 syntax so older UIs also hide it.
 * The nonce is generated *after* the client input is fixed. A previous submission,
 * quoted prompt or caller-supplied clientMessageId cannot predict this attempt. */
export function submissionMarker(clientMessageId:string):Row {
  return {type:"text",text:`[platform-message:${clientMessageId}][platform-message:${randomUUID()}]`};
}

function inputDigest(content:unknown[]):string {
  // Native history can merge consecutive text parts with newlines. Do not hash skill
  // paths or image bytes: references may be rewritten or redacted on history reads.
  const texts=content.flatMap(part=>row(part)&&(part.type==="text"||part.type==="input_text")&&typeof part.text==="string"?[part.text]:[]);
  return digest(texts.join("\n").replaceAll("\r\n","\n"));
}

export function recordDispatch(entry:TrackedSubmission,stamp:DispatchStamp,method:"turn/start"|"turn/steer",input:unknown[],prior?:string):void {
  if(!entry.internalSubmission||entry.status!=="preparing")throw Error("SUBMISSION_CANCELLED: 提交状态已变化，消息未发送");
  entry.internalSubmission.attempt={
    ...stamp,method,inputDigest:inputDigest(input),
    ...(method==="turn/start"&&prior?{afterTurnId:prior}:{}),
  };
  entry.status="submitting";
}

export type SubmissionMatch = {
  entry:TrackedSubmission;
  attempt:Attempt;
  turnId:string;
  status:unknown;
};

/** Correlate only a full native user input. An arbitrary string in a response,
 * tool result, quoted history or unrelated turn is never acceptance evidence. */
export function matchedSubmissions(threadId:string,entries:TrackedSubmission[],result:unknown):SubmissionMatch[] {
  const pending=entries.filter(e=>(e.status==="submitting"||e.status==="unknown")&&e.internalSubmission?.attempt);
  if(!pending.length||!row(result)||!row(result.thread)||result.thread.id!==threadId||!Array.isArray(result.thread.turns))return [];
  const turns=result.thread.turns;
  const positions=new Map<string,number>();
  const matches=new Map<string,{turnId:string;status:unknown;position:number}|null>();
  const expected=new Set(pending.map(e=>e.internalSubmission!.attempt!.inputDigest));
  for(const [position,turn] of turns.entries()){
    if(!row(turn)||typeof turn.id!=="string"||!turn.id||positions.has(turn.id))return [];
    positions.set(turn.id,position);
    if(!Array.isArray(turn.items))continue;
    for(const item of turn.items){
      if(!row(item)||item.type!=="userMessage"||!Array.isArray(item.content))continue;
      const hash=inputDigest(item.content);
      if(!expected.has(hash))continue;
      matches.set(hash,matches.has(hash)?null:{turnId:turn.id,status:turn.status,position});
    }
  }
  const confirmed:SubmissionMatch[]=[];
  for(const entry of pending){
    const attempt=entry.internalSubmission!.attempt!;
    const match=matches.get(attempt.inputDigest);
    if(!match||!attempt.workerEpoch||!attempt.reservationId||entry.turnId&&entry.turnId!==match.turnId)continue;
    if(attempt.method==="turn/steer"){
      if(entry.kind!=="steer"||match.turnId!==entry.expectedTurnId)continue;
    }else if(attempt.method==="turn/start"){
      if(attempt.afterTurnId&&(positions.get(attempt.afterTurnId)??Infinity)>=match.position)continue;
      if(entry.kind==="steer"&&match.turnId===entry.expectedTurnId)continue;
    }else continue;
    confirmed.push({entry,attempt,turnId:match.turnId,status:match.status});
  }
  return confirmed;
}

/** Queue expiry means nothing was sent. The separate acknowledgement timer can
 * only report uncertainty, never cancel work that might already have started. */
export class SubmissionDeadline {
  private readonly pending=Promise.withResolvers<never>();
  readonly expired=this.pending.promise;
  private timer?:NodeJS.Timeout;
  private closed=false;
  constructor(private readonly waitMs=50_000,private readonly ackMs=50_000){}
  check(){
    if(this.closed)throw Error("SUBMISSION_CANCELLED: 排队已结束，消息未发送");
  }
  arm(dispatched:boolean){
    this.check();
    clearTimeout(this.timer);
    this.timer=setTimeout(()=>{
      this.closed=true;
      this.pending.reject(Error(dispatched?"Turn 提交超时，结果未知，请核对历史":"SUBMISSION_QUEUE_TIMEOUT: 等待模型执行名额超时，消息未发送，请稍后重试"));
    },dispatched?this.ackMs:this.waitMs);
  }
  close(){this.closed=true;clearTimeout(this.timer);}
}
