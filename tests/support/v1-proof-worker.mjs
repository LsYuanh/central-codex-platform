// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {basicWorker} from './v1-tls.mjs';
// The Worker knows only a relative filename. It cannot know the random proof
// unless the correct Agent actually handled its dynamic tool request.
export const proofWorker = basicWorker
  .replace('let n=0;', "const {randomUUID}=require('node:crypto');const pending=new Map(), barrier=[];")
  .replace("id:'qa-'+(++n)", "id:'qa-'+randomUUID()")
  .replace('if(!q.method)return;', String.raw`
 if(!q.method){
   const call=pending.get(q.id);
   if(!call)return;
   pending.delete(q.id);
   const {threadId,turn}=call;
   const body=q.result?.contentItems?.[0]?.text;
   let text='unexpected tool response';
   if(q.result?.success){
     try{text=JSON.parse(body).result.content;}catch{}
   }else if(q.result?.success===false && q.result.decision==='reject'){
     text=q.result.reason;
   }else if(q.result?.success===false && body==='AGENT_TURN_NOT_ADMITTED'){
     text=body;
   }
   const item={type:'agentMessage',id:randomUUID(),text};
   emit({method:'item/completed',params:{threadId,turnId:turn.id,item}});
   const done={...turn,status:'completed',items:[item]};
   threads.get(threadId).turns.push(done);
   emit({method:'turn/completed',params:{threadId,turn:done}});
   return;
 }`)
  .replace(/ if\(q\.method==='turn\/start'\)[\s\S]*? if\(q\.id!==undefined\)/, String.raw`
 if(q.method==='turn/start'){
   const turn={id:randomUUID(),status:'inProgress',items:[]};
   const threadId=p.threadId,id=randomUUID();
   emit({id:q.id,result:{turn}});
   emit({method:'turn/started',params:{threadId,turn}});
   pending.set(id,{turn,threadId});
   const target=p.input[0]?.text?.match(/^(foreign|paired) (qa-[a-f0-9-]+)$/);
   const request={id,method:'item/tool/call',params:{threadId:target?.[2]??threadId,turnId:turn.id,tool:'device_read_file',arguments:{path:'same-folder/proof.txt'}}};
   if(target?.[1]==='paired'){
     barrier.push(request);
     if(barrier.length===2)barrier.splice(0).forEach(emit);
   }else emit(request);
   return;
 }
 if(q.id!==undefined)`);
