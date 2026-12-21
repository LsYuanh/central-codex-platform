// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import type { AgentCapabilityReport } from "@central-codex-spike/agentrpc-types";

export type HookEvent = "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "Stop";
export type HookData = {
  event: HookEvent;
  turnId?: string;
  prompt?: string;
  tool?: string;
  toolInput?: Record<string,unknown>;
  success?: boolean;
};
export function subscribed(report: AgentCapabilityReport | undefined,event: HookEvent) {
  return !!report?.features.some(f => f.id === "hooks" && f.version === 1 && f.operations.includes("on."+event));
}

type Item = {plugin:string; event:string; decision:string; error?:string; exitCode?:number};
const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v);

// Never project raw output, input, credentials or commands into the audit trail.
// Only a structured outcome may veto a pending operation.
export function hookReport(value:unknown,event:HookEvent):{accepted:boolean; reports:Item[]; reason?:string}{
  if(!record(value)||!Array.isArray(value.reports)||typeof value.accepted!=="boolean")throw Error("HOOK_RESULT_INVALID");
  const reports=value.reports.map((v):Item=>{
    if(!record(v)||typeof v.plugin!=="string"||v.event!==event||typeof v.decision!=="string"||
       !["deny","continue","error"].includes(v.decision))throw Error("HOOK_RESULT_INVALID");
    return {event,plugin:v.plugin,decision:v.decision,...(typeof v.error==="string"&&/^[A-Z0-9_]+$/.test(v.error)?{error:v.error}:{}),
      ...(typeof v.exitCode==="number"?{exitCode:v.exitCode}:{})};
  });
  const denied=reports.find(row=>row.decision!=="continue");
  if(value.accepted!==!denied)throw Error("HOOK_RESULT_INVALID");
  return {accepted:value.accepted,reports,...(denied?{reason:denied.error??(denied.decision==="deny"?"HOOK_DENIED":"HOOK_FAILED")}:{})};
}

// Multiple events for the same conversation are serialized in event order. Do
// not retain a rejected hook as the predecessor's result for unrelated events.
export class HookQueue {
  private readonly queues=new Map<string,Promise<void>>();
  private readonly started=new Map<string,string>();
  get busy(){return this.queues.size>0;}
  forget(threadId:string){this.started.delete(threadId);}
  async enqueue(threadId:string,subject:string,event:HookEvent,task:()=>Promise<void>){
    const prior=this.queues.get(threadId)??Promise.resolve();
    const pending=prior.catch(()=>{}).then(async()=>{
      if(event==="SessionStart"&&this.started.get(threadId)===subject)return;
      await task();
      if(event==="SessionStart")this.started.set(threadId,subject);
    });
    this.queues.set(threadId,pending);
    try{await pending;}finally{if(this.queues.get(threadId)===pending)this.queues.delete(threadId);}
  }
}
