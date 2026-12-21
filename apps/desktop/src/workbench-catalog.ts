// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useCallback, useEffect, useRef, useState } from "react";
import type { RpcClient } from "./platform-gateway-client";

type Args=Record<string,unknown>;
export type Feature={id:string; version:number; operations:string[]; state:string; reason?:string;
  unavailable:Record<string,string>; executionTarget:"central"|"client"|"provider"; implementation:string};
export type Snapshot={revision:string;generation:number;capabilities:Feature[]};
const record=(v:unknown):v is Args=>!!v&&typeof v==="object"&&!Array.isArray(v);
export function parseCapabilities(input:unknown):Snapshot {
  if(!record(input)||typeof input.revision!=="string"||!input.revision||!Number.isSafeInteger(input.generation)
    ||!Array.isArray(input.capabilities)||!input.capabilities.every(v=>record(v)&&typeof v.id==="string"
      &&Array.isArray(v.operations)&&v.operations.every(x=>typeof x==="string")&&typeof v.state==="string"))
    throw Error("CAPABILITY_RESPONSE_INVALID");
  return input as Snapshot;
}
type Pending={id:string;operation:string;time:number;uncertain?:boolean;status?:string};

export function useWorkbenchCatalog(client:RpcClient,threadId:string) {
  const [snapshot,setSnapshot]=useState<Snapshot>();
  const [error,setError]=useState("");
  const [refreshing,setRefreshing]=useState(false);
  const [pending,setPending]=useState<Pending[]>([]);
  const current=useRef<Snapshot|undefined>(undefined);
  const load=useRef(0);
  const active=useRef(false);
  const waiting=useRef(new Map<string,Pending>());
  const refresh=useCallback(async()=>{
    const attempt=++load.current;
    setRefreshing(true);
    try{
      const result=await client.request("capability/list",{});
      if(attempt!==load.current||!active.current)return;
      const view=parseCapabilities(result.result);
      if(!current.current||view.generation>=current.current.generation) {
        current.current=view;
        setSnapshot(view);setError("");
      }
    }catch(e){
      if(attempt===load.current&&active.current){
        current.current=undefined;setSnapshot(undefined);
        setError(e instanceof Error?e.message:String(e));
      }
    }finally{if(attempt===load.current&&active.current)setRefreshing(false);}
  },[client]);
  useEffect(()=>{
    active.current=true;
    current.current=undefined;
    setSnapshot(undefined);
    void refresh();
    const off=client.subscribe(message=>{
      const p=message.params;
      if(message.method==="gateway/disconnected"){
        load.current++; current.current=undefined;setSnapshot(undefined);setRefreshing(false);setError("DISCONNECTED");
      }
      if(message.method==="gateway/capabilities"||(message.method==="device/status"&&record(p)&&p.capabilityRevision&&p.capabilityRevision!==current.current?.revision)) {
        // Invalidate immediately. A stale visible button must never reissue a write.
        if(message.method==="gateway/capabilities")current.current=undefined;
        void refresh();
      }
    });
    const calls=waiting.current;
    return ()=>{
      off();active.current=false;load.current++;current.current=undefined;
      // Emergency stop must complete even when closing the workbench triggered it.
      for(const q of calls.values())if(client.connected&&!q.uncertain&&q.operation!=="computer.stop")
        void client.request("workbench/cancel",{threadId,operationId:q.id}).catch(()=>{});
    };
  },[client,threadId,refresh]);
  const call=useCallback(async(family:string,action:string,params:Args={})=>{
    const view=current.current;
    const feature=view?.capabilities.find(v=>v.id===family);
    if(!view||!feature?.operations.includes(action))
      throw Error(feature?.unavailable?.[action]??feature?.reason??"CAPABILITIES_CHANGED");
    const operationId=crypto.randomUUID();
    const entry:Pending={id:operationId,operation:family+"."+action,time:Date.now()};
    waiting.current.set(operationId,entry);
    // Keep fast terminal reads out of React render traffic.
    const timer=window.setTimeout(()=>{if(active.current)setPending([...waiting.current.values()]);},900);
    try{
      const response=await client.request("workbench/action",{threadId,family,action,params,operationId,revision:view.revision});
      if(!record(response.result))throw Error("WORKBENCH_RESPONSE_INVALID");
      return response.result;
    }catch(e){
      const message=e instanceof Error?e.message:String(e);
      if(active.current&&message.includes("CAPABILITIES_CHANGED"))void refresh();
      if(/RESULT_UNKNOWN|AGENT_DISCONNECTED|OPERATION_ALREADY_DISPATCHED|timeout|超时|断开|disconnected/i.test(message)){
        entry.uncertain=true;
        if(active.current)setPending([...waiting.current.values()]);
      }
      throw e;
    }finally{
      clearTimeout(timer);
      if(!entry.uncertain){
        waiting.current.delete(operationId);
        if(active.current)setPending(items=>items.some(x=>x.id===operationId)?items.filter(x=>x.id!==operationId):items);
      }
    }
  },[client,threadId,refresh]);
  async function reconcile(q:Pending){
    try{
      if(q.uncertain){
        const result=await call("receipt","status",{operationId:q.id});
        q.status=String(result.status);
      }else{
        await client.request("workbench/cancel",{threadId,operationId:q.id});
        q.status="cancelling";
      }
      setPending([...waiting.current.values()]);
    }catch(e){setError(e instanceof Error?e.message:String(e));}
  }
  const dismiss=(id:string)=>{waiting.current.delete(id);setPending([...waiting.current.values()]);};
  return {snapshot,refresh,error,refreshing,call,pending,reconcile,dismiss};
}
