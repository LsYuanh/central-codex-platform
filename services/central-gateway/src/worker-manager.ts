// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { FairAdmission, type WorkClass } from "./fair-admission.js";

export type WorkerMessage = Record<string, unknown> & {id?: number|string; method?: string; params?: unknown};
export interface WorkerBridge {
  request(method:string, params:unknown):Promise<unknown>;
  respond(id:number|string, result:unknown):void;
  close(idle?:boolean):void;
  readonly enforcedRuntimeReady:boolean;
  readonly alive:boolean;
  readonly pid:number|undefined;
  /** Resolves only after owned process cleanup is verified; rejection means cleanup is unknown. */
  readonly closed?:Promise<void>;
}
/** Gateway-generated identifiers. Never take them from incoming request parameters. */
export type DispatchStamp = {workerEpoch:string; reservationId:string};
type BeforeDispatch = (stamp:DispatchStamp)=>void;
type ActiveTurn = {
  id?:string;
  reservationId:string;
  pendingStart:boolean;
  tracked:boolean;
  dispatched?:boolean;
  unacknowledged?:boolean;
  goalTurns?:Set<string>;
  startedBeforeResponse:Set<string>;
  completedBeforeResponse:Set<string>;
};
type Worker = {
  userId:string; epoch:string; bridge?:WorkerBridge; starting?:Promise<WorkerBridge>; cancelStart?:()=>void;
  startTimer?:NodeJS.Timeout; stopping:boolean; exitConfirmed?:boolean; recycling?:boolean; protectedUntil?:number;
  requests:FairAdmission; calls:number; queued:number; touched:number; turns:Map<string,ActiveTurn>;
  previousTurn:Map<string,string>; goals:Set<string>; pendingGoals:Set<string>;
};
// Allow ordinary bursts to finish, and let a newly rotated process serve
// the follow-up RPCs of initialization/recovery before another handoff.
const HANDOFF_GRACE_MS=750;
function reserve(pendingStart=false,tracked=false):ActiveTurn {
  return {reservationId:randomUUID(),pendingStart,tracked,startedBeforeResponse:new Set(),completedBeforeResponse:new Set()};
}
function terminal(status:unknown):boolean {
  return status==="completed"||status==="failed"||status==="interrupted";
}
/** Only a definite rejection allows a dispatch to be treated as not received. */
export function rejectedBeforeAcceptance(error:unknown):boolean {
  return error instanceof Error && /^(App Server request failed:|WINDOWS_WORKER_RPC_FAILED$|MODEL_|REMOTE_HARNESS_(NOT_READY|UNAVAILABLE):)/.test(error.message);
}
type Options = {
  root:string; perUser:boolean; maxWorkers:number; perUserTurns:number; totalTurns:number; maxRequests:number; idleMs:number; cooldownMs:number;
  create:(userId:string|undefined, paths:{home:string; directory:string}|undefined)=>WorkerBridge|Promise<WorkerBridge>;
  /** Maximum time a bridge factory may remain unresolved; timed out startup keeps its slot until exit. */
  startTimeoutMs?:number;
  /** Native host must create and validate per-user directories before launching. */
  nativeManagedPaths?:boolean;
  event:(action:string,userId:string,status:"started"|"succeeded"|"failed",code?:string)=>void;
};
const record = (v:unknown):v is Record<string,unknown> => !!v && typeof v==="object" && !Array.isArray(v);
/** Process/directory separation only: this is not an OS security boundary. */
export class WorkerManager {
  private readonly workers=new Map<string,Worker>();
  private readonly retryAfter=new Map<string,number>();
  private closed=false;
  private updateQuiesced=false;
  private paused=false;
  private admissionEpoch=0;
  setMaintenance(paused:boolean){
    if(paused!==this.paused){this.paused=paused;this.admissionEpoch++;this.changed();}
  }
  get maintenance(){return this.paused;}
  private readonly exitWaiters=new Set<()=>void>();
  private readonly capacityWaiters=new Set<()=>void>();
  private readonly workerAdmissions=new FairAdmission();
  private readonly turnAdmissions=new FairAdmission();
  private yielding?:Worker;
  private readonly waitingSince=new Map<symbol,number>();
  private trackWait(){
    const id=Symbol();this.waitingSince.set(id,Date.now());
    return ()=>{this.waitingSince.delete(id);};
  }
  workload(){
    let oldestWaitMs=0,unconfirmedTurns=0;
    const now=Date.now();
    for(const since of this.waitingSince.values())oldestWaitMs=Math.max(oldestWaitMs,now-since);
    for(const w of this.workers.values())for(const t of w.turns.values())if(t.unacknowledged)unconfirmedTurns++;
    return {queuedRequests:this.waitingSince.size,oldestWaitMs,unconfirmedTurns};
  }
  private readonly timer:NodeJS.Timeout;
  private readonly startTimeout:number;
  constructor(private options:Options){
    this.startTimeout=options.startTimeoutMs??30_000;
    if(!Number.isSafeInteger(this.startTimeout)||this.startTimeout<100||this.startTimeout>300_000)throw Error("WORKER_START_TIMEOUT_INVALID");
    this.timer=setInterval(()=>this.reap(),Math.min(1000,options.idleMs));this.timer.unref();
    if(!options.perUser)this.get("legacy");
  }
  private key(userId:string){return this.options.perUser?userId:"legacy";}
  private get(userId:string):Worker{
    if(this.closed)throw Error("WORKER_MANAGER_UNAVAILABLE: execution stopped; repair and restart gateway");
    const key=this.key(userId),existing=this.workers.get(key);
    if(existing&&!existing.stopping&&(!this.options.perUser||existing.starting||existing.bridge?.alive)){existing.touched=Date.now();return existing;}
    // Do not overlap a terminated process with its replacement until exit is observed.
    // The single shared bridge never restarts in place, even after a confirmed exit.
    if(!this.options.perUser&&existing?.exitConfirmed)throw Error("REMOTE_HARNESS_NOT_READY: restart the isolated gateway");
    if(existing)throw Error("WORKER_STOPPING: retry after the previous process exits");
    if((this.retryAfter.get(key)??0)>Date.now())throw Error("WORKER_RESTART_BACKOFF: retry shortly; previous operation was not replayed");
    if(this.workers.size>=this.options.maxWorkers){this.reap();if(this.workers.size>=this.options.maxWorkers)throw Error("WORKER_CAPACITY: all worker slots are occupied; retry later");}
    let paths:{home:string;directory:string}|undefined;
    if(this.options.perUser){
      const root=resolve(this.options.root),base=join(root,createHash("sha256").update(userId).digest("hex"));
      for(const directory of (this.options.nativeManagedPaths?[]:[root,base,join(base,"home"),join(base,"runtime")])){
        mkdirSync(directory,{recursive:true,mode:0o700});
        if(lstatSync(directory).isSymbolicLink()||realpathSync(directory)!==directory)throw Error("WORKER_PATH_UNSAFE");
      }
      paths={home:join(base,"home"),directory:join(base,"runtime")};
    }
    this.options.event("worker.start",key,"started");
    let resolveStart!:(bridge:WorkerBridge)=>void,rejectStart!:(error:unknown)=>void;
    const starting=new Promise<WorkerBridge>((resolve,reject)=>{resolveStart=resolve;rejectStart=reject;});
    // Eager legacy construction or a cancelled startup may have no waiter yet.
    void starting.catch(()=>{});
    const worker:Worker={userId:key,epoch:randomUUID(),starting,stopping:false,requests:new FairAdmission(),calls:0,queued:0,touched:Date.now(),turns:new Map(),previousTurn:new Map(),goals:new Set(),pendingGoals:new Set(),
      cancelStart:()=>rejectStart(Error("WORKER_STOPPING: startup cancelled; operation was not sent"))};
    // Reserve before invoking an async factory: both capacity and same-user
    // single-flight admission include workers whose bridge does not exist yet.
    this.workers.set(key,worker);
    worker.startTimer=setTimeout(()=>{
      if(!worker.starting||worker.stopping)return;
      worker.stopping=true;
      this.options.event("worker.start",key,"failed","WORKER_START_TIMEOUT");
      worker.cancelStart?.();
    },this.startTimeout);
    worker.startTimer.unref();
    const failed=(error:unknown)=>{
      // Factories may reject only after proving that no owned process remains.
      if(worker.startTimer)clearTimeout(worker.startTimer);
      worker.startTimer=undefined;
      rejectStart(error);worker.starting=undefined;worker.cancelStart=undefined;
      if(this.workers.get(key)===worker)this.workers.delete(key);
      this.changed();
    };
    const created=(bridge:WorkerBridge)=>{
      if(worker.startTimer)clearTimeout(worker.startTimer);
      worker.startTimer=undefined;
      worker.bridge=bridge;worker.starting=undefined;worker.cancelStart=undefined;
      // A promise replays an exit that happened before factory registration.
      if(bridge.closed)void bridge.closed.then(()=>this.exited(userId,bridge),()=>{
        if(this.workers.get(key)!==worker)return;
        worker.stopping=true;worker.cancelStart?.();
        try{this.options.event("worker.exit",key,"failed","WORKER_CLEANUP_UNVERIFIED");}catch{/* Do not lose the stopping slot if audit storage fails. */}
        this.changed();
      });
      if(this.closed||worker.stopping||this.workers.get(key)!==worker){
        worker.stopping=true;rejectStart(Error("WORKER_STOPPING: startup cancelled; operation was not sent"));
        // Retain the slot until the existing bridge-identity exited callback.
        // Factory resolution and close() alone do not prove process termination.
        bridge.close();return;
      }
      resolveStart(bridge);
    };
    try{
      const result=this.options.create(this.options.perUser?userId:undefined,paths);
      if(typeof (result as Promise<WorkerBridge>).then==="function"){
        void Promise.resolve(result).then(created,failed).catch(error=>{
          // A late bridge's close failure leaves a stopping slot, never a
          // replacement process. Creation failures have already released theirs.
          rejectStart(error);
        });
      }else created(result as WorkerBridge);
    }catch(error){
      if(worker.bridge){worker.stopping=true;rejectStart(error);}else failed(error);
      throw error;
    }
    return worker;
  }
  forUser(userId:string,workClass:WorkClass='interactive'){return {request:(method:string,params:unknown,guard?:()=>void,beforeDispatch?:BeforeDispatch,tracked=!!beforeDispatch)=>this.request(userId,method,params,guard,beforeDispatch,tracked,workClass)};}
  // Only used by the private controller after platform authorization.
  diagnose(userId:string){
    const worker=this.workers.get(this.key(userId));
    const state=!worker?'absent':worker.stopping?'stopping':worker.starting?'starting':worker.bridge?.enforcedRuntimeReady?'ready':'initializing';
    return {state,epoch:worker?.epoch??null,queued:worker?.queued??0,calls:worker?.calls??0,
      turns:worker?.turns.size??0,uncertain:worker?[...worker.turns.values()].filter(t=>t.unacknowledged).length:0};
  }
  currentEpoch(userId:string):string|undefined {
    const worker=this.workers.get(this.key(userId));
    return worker&&!worker.stopping&&(worker.starting||worker.bridge?.alive)?worker.epoch:undefined;
  }
  ownsBridge(userId:string,bridge:WorkerBridge) {
    return this.workers.get(this.key(userId))?.bridge===bridge;
  }
  admittedTurn(userId:string,threadId:string,turnId:string|undefined,bridge:WorkerBridge):boolean {
    const w=this.workers.get(this.key(userId)), active=w?.turns.get(threadId);
    if(!turnId||!w||w.stopping||w.bridge!==bridge||!active)return false;
    return active.id===turnId||!!(active.pendingStart&&active.dispatched&&active.startedBeforeResponse.has(turnId)&&!active.completedBeforeResponse.has(turnId));
  }
  /** Children queue outside their parent's tool response and outside the
   * interactive submission deadline. Ordinary admission rechecks all limits. */
  async waitForAgentCapacity(userId:string,guard:()=>void):Promise<void>{
    const worker=this.workers.get(this.key(userId));
    if(!worker)throw Error("WORKER_UNAVAILABLE");
    const epoch=this.admissionEpoch;
    const finished=this.trackWait();
    worker.queued++;
    try{
      while(true){
        guard();
        if(this.paused||epoch!==this.admissionEpoch)throw Error("CENTRAL_MAINTENANCE");
        if(this.closed||this.updateQuiesced||worker.stopping||worker!==this.workers.get(this.key(userId)))throw Error("WORKER_STOPPING");
        if(worker.turns.size<this.options.perUserTurns&&[...this.workers.values()].reduce((n,w)=>n+w.turns.size,0)<this.options.totalTurns)return;
        await this.waitForCapacity(guard);
      }
    }finally{finished();worker.queued--;this.changed();}
  }
  private async waitForCapacity(guard?:()=>void) {
    guard?.();
    if(this.closed||this.updateQuiesced)throw Error("WORKER_MANAGER_UNAVAILABLE: queued operation was not sent");
    await new Promise<void>(resolve=>{
      const finish=()=>{clearTimeout(timer);this.capacityWaiters.delete(finish);resolve();};
      // Check caller cancellation while waiting, including when no worker emits events.
      const timer=setTimeout(finish,250);
      this.capacityWaiters.add(finish);
    });
  }
  private canYield(w:Worker){
    return !w.stopping&&!w.starting&&w.bridge?.alive&&!w.goals.size&&!w.pendingGoals.size&&
      (w.protectedUntil??0)<=Date.now()&&![...w.turns.values()].some(t=>t.unacknowledged);
  }
  private needsWorker(owner:string,control:boolean,newTurn:boolean,tid?:string){
    const w=this.workers.get(owner);
    if(!w||w.recycling)return true;
    // Keep inspection, continuation and cancellation available throughout
    // an active turn. Stop extending the queue with fresh turns first.
    if(w!==this.yielding||control||tid&&w.turns.has(tid)||!newTurn&&w.turns.size)return false;
    if(!this.canYield(w)||this.workers.size<this.options.maxWorkers||
       !this.workerAdmissions.hasWaiting(other=>!this.workers.has(other))){
      this.yielding=undefined;
      return false;
    }
    return true;
  }
  private makeRoom(){
    if(this.workers.size<this.options.maxWorkers)return;
    const all=[...this.workers.values()];
    if(all.some(w=>w.stopping))return;
    const candidates=all.filter(w=>this.canYield(w))
      .sort((a,b)=>a.turns.size-b.turns.size||a.calls+a.queued-b.calls-b.queued||a.touched-b.touched);
    const next=candidates[0];
    if(!next)return;
    if(!next.calls&&!next.queued&&!next.turns.size){
      this.yielding=undefined;
      next.recycling=true;
      this.stop(next,true);
    }else if((!this.yielding||!this.canYield(this.yielding)||this.yielding.turns.size&&!next.turns.size)&&
             this.workerAdmissions.hasWaiting(owner=>!this.workers.has(owner),HANDOFF_GRACE_MS)){
      // A continuous stream of reads can keep even an otherwise idle worker
      // pinned forever. Hold NEW work outside one worker, drain everything
      // it has admitted, then wait for confirmed exit before reusing its slot.
      this.yielding=next;
    }
  }
  private async request(userId:string,method:string,params:unknown,guard?:()=>void,beforeDispatch?:BeforeDispatch,tracked=false,workClass:WorkClass="interactive"):Promise<unknown>{
    if(this.updateQuiesced)throw Error('CENTRAL_UPDATING: reconnect after the central runtime update');
    guard?.();
    const owner=this.key(userId);
    const tid=record(params)&&typeof params.threadId==="string"?params.threadId:undefined;
    const activatingGoal=method==="thread/goal/set"&&record(params)&&params.status==="active";
    const control=["turn/interrupt","thread/goal/set","thread/goal/clear"].includes(method);
    const epoch=this.admissionEpoch;
    // A queued request can't cross either edge of a maintenance window.
    const checkAdmission=()=>{
      if((!control||activatingGoal)&&(this.paused||epoch!==this.admissionEpoch))throw Error("CENTRAL_MAINTENANCE");
    };
    checkAdmission();
    const needsWorker=()=>this.needsWorker(owner,control&&!activatingGoal,method==="turn/start"||activatingGoal,tid);
    let waited=false;
    if(needsWorker()){
      const done=this.trackWait();
      const ticket=this.workerAdmissions.enter(owner,workClass,()=>!this.workers.has(owner)&&this.workers.size<this.options.maxWorkers);
      try{
        while(needsWorker()){
          checkAdmission();guard?.();
          if(ticket.take())break;
          if(!this.workers.has(owner))this.makeRoom();
          waited=true;
          await this.waitForCapacity(guard);
        }
      }finally{ticket.leave();done();this.changed();}
    }
    const fresh=!this.workers.has(owner),w=this.get(userId);
    let reserved:ActiveTurn|undefined;
    // A queued request pins the Worker. Control requests do not compete with
    // execution slots and a blocked owner cannot hold up other eligible users.
    const needsTurn=()=>!!((method==="turn/start"||activatingGoal)&&tid&&this.options.perUser&&!w.turns.has(tid));
    const callReady=()=>control||w.calls<this.options.maxRequests;
    const turnReady=()=>w.turns.size<this.options.perUserTurns&&[...this.workers.values()].reduce((n,item)=>n+item.turns.size,0)<this.options.totalTurns;
    const done=this.trackWait();
    w.queued++;
    const queuedGuard=()=>{
      checkAdmission();guard?.();
      if(this.closed||this.updateQuiesced||w.stopping||this.workers.get(owner)!==w)throw Error("WORKER_STOPPING: queued operation was not sent");
    };
    // Queue ordinary reads too. Otherwise a hot polling loop can repeatedly
    // take the last RPC slot before an older waiter has a chance to awaken.
    // RPC priority is local. Only turns participate in global user rotation.
    const rpc=w.requests.enter(owner,workClass,()=>!w.stopping&&this.workers.get(owner)===w&&callReady()&&(!needsTurn()||turnReady()));
    let ticket:ReturnType<FairAdmission["enter"]>|undefined;
    let newGoalReservation=false;
    try{
      while(true){
        queuedGuard();
        const active=tid?w.turns.get(tid):undefined;
        if(this.options.perUser&&method==="turn/start"&&tid&&active&&(!w.goals.has(tid)||active.id||active.pendingStart))
          throw Error("THREAD_BUSY: an active or unknown turn must be reconciled before starting another");
        if(needsTurn()){
          ticket??=this.turnAdmissions.enter(owner,workClass,()=>needsTurn()&&rpc.isFirst());
          if(callReady()&&turnReady()&&ticket.take())break;
        }else if(control||rpc.isFirst())break;
        await this.waitForCapacity(queuedGuard);
      }
      if((method==="turn/start"||activatingGoal)&&tid){
        newGoalReservation=activatingGoal&&!w.goals.has(tid);
        if(method==="turn/start"||!w.turns.has(tid)){reserved=reserve(method==="turn/start",tracked);w.turns.set(tid,reserved);}
        if(activatingGoal){w.goals.add(tid);w.pendingGoals.add(tid);}
      }
      w.calls++;
    }finally{ticket?.leave();rpc.leave();done();w.queued--;this.changed();}
    let dispatched=false;
    try{
      const bridge=w.bridge??await w.starting!;
      const assertCurrent=()=>{checkAdmission();guard?.();if(this.closed||w.stopping||this.workers.get(this.key(userId))!==w)throw Error("WORKER_STOPPING: operation was not sent");};
      assertCurrent();
      // Fresh/restarted processes can initialize for read/recovery requests. Never replay the failed request.
      if(this.options.perUser&&method!=="initialize"&&!bridge.enforcedRuntimeReady)await bridge.request("initialize",{clientInfo:{name:"yuan-worker-manager",version:"1"},capabilities:{experimentalApi:true}});
      assertCurrent();
      // Pin a read to the reservation that existed when it was sent. A late read cannot
      // settle a different reservation created while the server was preparing its reply.
      const readReservation=tid&&["thread/read","thread/resume"].includes(method)?w.turns.get(tid):undefined;
      if(beforeDispatch)beforeDispatch({workerEpoch:w.epoch,reservationId:reserved?.reservationId??randomUUID()});
      if(reserved)reserved.dispatched=true;
      dispatched=true;
      const result=await bridge.request(method,params);
      if(activatingGoal&&tid&&record(result)&&record(result.goal)&&result.goal.status!=="active"){
        w.pendingGoals.delete(tid);w.goals.delete(tid);
        if(!w.turns.get(tid)?.id&&!w.turns.get(tid)?.pendingStart)w.turns.delete(tid);
      }
      if(method==="turn/start"&&reserved&&tid&&w.turns.get(tid)===reserved) {
        if(record(result)&&record(result.turn)&&typeof result.turn.id==="string"&&result.turn.id){
          this.identifyTurn(w,tid,reserved,result.turn.id,result.turn.status);
        }else reserved.unacknowledged=true;
      }
      if(tid&&readReservation&&w.turns.get(tid)===readReservation&&record(result)&&record(result.thread)&&result.thread.id===tid&&Array.isArray(result.thread.turns)){
        this.confirmHistory(w,tid,readReservation,result.thread.turns);
      }
      return result;
    }catch(error){
      // A failed preflight is safe to release, even when its own error mentions a timeout.
      // Once dispatched a broken pipe or lost response is not a rejection.
      if(tid&&(!dispatched||rejectedBeforeAcceptance(error))){
        if(activatingGoal)w.pendingGoals.delete(tid);
        if(newGoalReservation)w.goals.delete(tid);
        if(reserved&&w.turns.get(tid)===reserved&&!reserved.id){reserved.pendingStart=false;if(!w.goals.has(tid))w.turns.delete(tid);}
      }else if(reserved?.pendingStart){
        reserved.unacknowledged=true;
      }
      throw error;
    }finally{
      w.calls--;w.touched=Date.now();
      if(fresh&&waited)w.protectedUntil=w.touched+HANDOFF_GRACE_MS;
      this.changed();
    }
  }
  /** Called only for a uniquely matched, persisted user input in native history.
   * A receipt may outlive its Worker or arrive after a newer submission has started. */
  reconcileTurn(userId:string,threadId:string,stamp:DispatchStamp,turnId:string,status:unknown):boolean {
    const worker=this.workers.get(this.key(userId)),active=worker?.turns.get(threadId);
    if(!worker||worker.stopping||worker.epoch!==stamp.workerEpoch||!active?.tracked||
      active.reservationId!==stamp.reservationId||!active.dispatched||!turnId||active.id&&active.id!==turnId)return false;
    this.identifyTurn(worker,threadId,active,turnId,status);
    this.changed();
    return true;
  }

  private confirmHistory(w:Worker,tid:string,active:ActiveTurn,turns:unknown[]) {
    if(active.id){
      const matches=turns.filter(t=>record(t)&&t.id===active.id);
      const match=matches[0];
      if(matches.length===1&&record(match)&&terminal(match.status))this.finishTurn(w,tid,active,active.id);
      return;
    }
    // Legacy starts have no durable message key. Require both ordered events for the same
    // ID and exactly one new, terminal turn after our last confirmed head. Never infer a
    // submission from the most recent completion alone, or for a tracked submission.
    if(active.tracked||!active.unacknowledged||active.startedBeforeResponse.size!==1||w.goals.has(tid))return;
    const previous=w.previousTurn.get(tid);
    const turn=turns.at(-1),prior=turns.at(-2);
    if(previous ? !record(prior)||prior.id!==previous : turns.length!==1)return;
    if(!record(turn)||typeof turn.id!=="string"||turn.id===previous||!terminal(turn.status)||
      !active.startedBeforeResponse.has(turn.id)||!active.completedBeforeResponse.has(turn.id)||
      turns.some((item,index)=>index!==turns.length-1&&(!record(item)||item.id===turn.id||!terminal(item.status))))return;
    this.finishTurn(w,tid,active,turn.id);
  }

  private identifyTurn(w:Worker,tid:string,active:ActiveTurn,id:string,status:unknown){
    if(active.id&&active.id!==id)return;
    active.pendingStart=false;
    active.id=id;
    if(active.completedBeforeResponse.has(id)||terminal(status))this.finishTurn(w,tid,active,id);
    active.startedBeforeResponse.clear();
    active.completedBeforeResponse.clear();
  }

  private finishTurn(w:Worker,tid:string,active:ActiveTurn,id:string) {
    w.previousTurn.set(tid,id);
    // Keep a new goal turn that already started while the previous start response was in flight.
    let successor:string|undefined;
    for(const candidate of active.goalTurns??[])if(candidate!==id&&!active.completedBeforeResponse.has(candidate))successor=candidate;
    // A pause ends automatic continuation, not an already-running successor.
    if(w.goals.has(tid)||successor)w.turns.set(tid,{...reserve(),id:successor});
    else w.turns.delete(tid);
  }

  notification(userId:string|undefined,bridge:WorkerBridge,message:WorkerMessage){
    const key=this.key(userId??"legacy"),w=this.workers.get(key);
    if(!w||w.bridge!==bridge)return;
    const p=record(message.params)?message.params:{};
    if(typeof p.threadId==="string") {
      const tid=p.threadId;
      if(message.method==="thread/goal/updated"&&record(p.goal)&&p.goal.status==="active"){
        // Native create_goal can only run inside an already admitted turn.
        if(!w.turns.has(tid)){this.options.event("worker.quota",w.userId,"failed","UNADMITTED_GOAL");this.stop(w);return;}
        w.pendingGoals.delete(tid);
        w.goals.add(tid);
      }else if(message.method==="thread/goal/cleared"||(message.method==="thread/goal/updated"&&record(p.goal)&&p.goal.status!=="active")){
        // Resume snapshots may arrive after the activation request/response. Hold
        // admission until its ordered active event (or non-active RPC result).
        if(!w.pendingGoals.has(tid)){w.goals.delete(tid);if(!w.turns.get(tid)?.id&&!w.turns.get(tid)?.pendingStart)w.turns.delete(tid);}
      }
      if(message.method==="turn/started"&&record(p.turn)&&typeof p.turn.id==="string"&&p.turn.id){
        const active=w.turns.get(tid),id=p.turn.id;
        if(active?.pendingStart&&active.dispatched){
          if(!active.completedBeforeResponse.has(id)&&id!==w.previousTurn.get(tid)){
            active.startedBeforeResponse.add(id);
            if(w.goals.has(tid))(active.goalTurns??=new Set()).add(id);
          }
        }else if(w.goals.has(tid)&&active&&!active.id&&id!==w.previousTurn.get(tid)){
          active.id=id;
        }
      }
    }
    if(message.method==="turn/completed"&&typeof p.threadId==="string"&&record(p.turn)&&typeof p.turn.id==="string"){
      const active=w.turns.get(p.threadId);
      if(active?.id===p.turn.id)this.finishTurn(w,p.threadId,active,p.turn.id);
      else if(active?.pendingStart&&active.dispatched){
        // A previous Turn can finish late while a new start still awaits its ID.
        // Retain the reservation until the start response identifies a matching completion.
        active.completedBeforeResponse.add(p.turn.id);
        active.goalTurns?.delete(p.turn.id);
        if(active.completedBeforeResponse.size>256)active.completedBeforeResponse.delete(active.completedBeforeResponse.values().next().value!);
      }
    }
    if(message.method==="gateway/runtimeUnavailable"){
      // A disconnect does not prove process exit. Keep the occupied slot until exited().
      w.stopping=true;this.options.event("worker.exit",key,"failed","RUNTIME_UNAVAILABLE");
    }
    w.touched=Date.now();
    this.changed();
  }
  exited(userId:string|undefined,bridge:WorkerBridge){
    const key=this.key(userId??"legacy");
    const worker=this.workers.get(key);
    if(worker?.bridge!==bridge)return;
    worker.exitConfirmed=true;
    worker.turns.clear();worker.goals.clear();worker.pendingGoals.clear();worker.previousTurn.clear();
    if(this.yielding===worker)this.yielding=undefined;
    if(this.options.perUser){
      this.workers.delete(key);
      if(!worker.recycling)this.retryAfter.set(key,Date.now()+this.options.cooldownMs);
    }
    this.changed();
  }
  private reap(){
    for(const [key,until] of this.retryAfter)if(until<=Date.now())this.retryAfter.delete(key);
    if(!this.options.perUser)return;
    for(const w of this.workers.values())if(!w.stopping&&w.bridge?.alive&&!w.calls&&!w.queued&&!w.turns.size&&Date.now()-w.touched>=this.options.idleMs){this.options.event("worker.idle_stop",w.userId,"succeeded");this.stop(w,true);}
  }
  hasActiveThreads(matches:(threadId:string)=>boolean){return [...this.workers.values()].some(w=>[...w.turns.keys()].some(matches));}
  hasGoal(userId:string,threadId:string){return this.workers.get(this.key(userId))?.goals.has(threadId)===true;}
  activeTurnId(userId:string,threadId:string){return this.workers.get(this.key(userId))?.turns.get(threadId)?.id;}
  snapshot(){return [...this.workers.values()].map(w=>({userId:w.userId,pid:w.bridge?.pid,ready:!w.stopping&&(w.bridge?.enforcedRuntimeReady??false),alive:w.bridge?.alive??false,starting:!!w.starting,stopping:w.stopping,pendingRequests:w.calls,activeTurns:w.turns.size}));}
  /** Check and close admission in one event-loop turn; polling metrics is insufficient. */
  idleForMaintenance(){
    return !this.closed&&!this.waitingSince.size&&![...this.workers.values()].some(w=>w.starting||w.stopping||w.calls||w.queued||w.turns.size||w.goals.size||w.pendingGoals.size);
  }
  quiesceIfIdle(){
    if(!this.idleForMaintenance())return false;
    this.updateQuiesced=true;return true;
  }
  get enforcedRuntimeReady(){const entries=[...this.workers.values()];return entries.length>0&&entries.every(w=>!w.stopping&&w.bridge?.enforcedRuntimeReady);}
  private stop(w:Worker,idle=false){if(w.stopping)return;w.stopping=true;if(w.startTimer)clearTimeout(w.startTimer);w.startTimer=undefined;w.cancelStart?.();w.bridge?.close(idle);}
  stopUser(userId:string){const w=this.workers.get(this.key(userId));if(w)this.stop(w);}
  close(){
    if(this.closed)return;
    this.closed=true;clearInterval(this.timer);
    for(const w of this.workers.values()){
      try{this.stop(w);}catch{/* Keep every failed stop reserved and continue stopping the others. */}
    }
    this.changed();
  }
  private changed(){for(const notify of this.exitWaiters)notify();for(const notify of this.capacityWaiters)notify();}
  /** Closing a bridge is not exit evidence. A deadline never frees a stopping slot. */
  drain(timeoutMs=20_000):Promise<void>{
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>300_000)return Promise.reject(Error("WORKER_SHUTDOWN_TIMEOUT_INVALID"));
    this.close();
    return new Promise((resolve,reject)=>{
      const finish=()=>{if([...this.workers.values()].some(w=>!w.exitConfirmed))return;clearTimeout(timer);this.exitWaiters.delete(finish);resolve();};
      const timer=setTimeout(()=>{this.exitWaiters.delete(finish);reject(Error("WORKER_SHUTDOWN_TIMEOUT: process cleanup remains unverified"));},timeoutMs);
      this.exitWaiters.add(finish);finish();
    });
  }
}

export function workerLimit(name:string,fallback:number,min=1,max=1000){const raw=process.env[name];if(raw===undefined)return fallback;const n=Number(raw);if(!Number.isSafeInteger(n)||n<min||n>max)throw Error(`Invalid ${name}`);return n;}
