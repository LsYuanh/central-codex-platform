// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
//! Scheduling metadata only. WorkerManager validates identity, reservations
//! and current ceilings immediately before it actually consumes a slot.
export type WorkClass="interactive"|"background";
type Candidate={owner:string;workClass:WorkClass;since:number;ready:()=>boolean};

/** Round robin across eligible users, FIFO by class within a user. Waiting
 * background work joins the interactive queue at its original position. */
export class FairAdmission {
  private readonly queues=new Map<string,Set<Candidate>>();
  private last?:string;
  constructor(private clock:()=>number=Date.now, private promoteAfterMs=5_000){}
  enter(owner:string,workClass:WorkClass,ready:()=>boolean){
    const queue=this.queues.get(owner)??new Set<Candidate>();
    const item={owner,workClass,ready,since:this.clock()};
    queue.add(item);
    this.queues.set(owner,queue);
    const leave=()=>{
      if(!queue.delete(item))return;
      if(!queue.size)this.queues.delete(owner);
    };
    const isFirst=()=>queue.has(item)&&this.first()===item;
    return {
      isFirst,
      take:()=>{
        if(!isFirst())return false;
        leave();
        // The previous winner can re-enter with a burst while no other
        // ticket exists. Put its queue behind peers that arrived since then.
        const old=this.last && this.queues.get(this.last);
        if(this.last && old && this.last!==owner){
          this.queues.delete(this.last);
          this.queues.set(this.last,old);
        }
        this.last=owner;
        if(queue.size){
          this.queues.delete(owner);
          this.queues.set(owner,queue);
        }
        return true;
      },
      leave
    };
  }
  /** Includes tickets blocked by process capacity. Only the oldest ticket
   * per owner matters here, and Set iteration preserves arrival order. */
  hasWaiting(matches:(owner:string)=>boolean,minAgeMs=0){
    const cutoff=this.clock()-minAgeMs;
    for(const [owner,queue] of this.queues){
      const oldest=queue.values().next().value;
      if(oldest&&oldest.since<=cutoff&&matches(owner))return true;
    }
    return false;
  }
  private first(){
    const now=this.clock();
    let previous:Candidate|undefined;
    for(const [owner,queue] of this.queues){
      let preferred:Candidate|undefined;
      for(const entry of queue){
        if(!entry.ready())continue;
        preferred??=entry;
        if(entry.workClass==="interactive"||now-entry.since>=this.promoteAfterMs){preferred=entry;break;}
      }
      if(!preferred)continue;
      if(owner!==this.last)return preferred;
      previous=preferred;
    }
    return previous;
  }
  get size(){let n=0;for(const queue of this.queues.values())n+=queue.size;return n;}
  get oldestWaitMs(){
    const now=this.clock();
    let age=0;
    for(const queue of this.queues.values())for(const candidate of queue)age=Math.max(age,now-candidate.since);
    return age;
  }
}
