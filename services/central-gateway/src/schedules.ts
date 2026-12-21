// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { PermissionMode } from "./device-approvals.js";
import { nextOccurrence, previewOccurrences, scheduleRule, type ScheduleRule } from "./schedule-time.js";

type Row = Record<string, unknown>;
type Principal = { userId: string; deviceId: string };
type Disposition = "skip" | "latest" | "queue";
type RunState = "queued" | "waitingDevice" | "waitingDesktop" | "starting" | "running" | "approval" |
  "stopping" | "unknown" | "succeeded" | "failed" | "skipped" | "cancelled" | "reviewed";
type Skill = {id:string;revision:number};
export type ScheduleGrant = Principal & {
  threadId: string; deviceKey: string; directory: string; project?: unknown;
  model: string; readOnly: boolean; permission: PermissionMode; skills: Skill[];
};
export type ScheduleDefinition = ScheduleGrant & {
  id: string; revision: number; name: string; prompt: string; rule: ScheduleRule;
  missed: Disposition; overlap: "skip" | "queue"; notify: "inbox" | "quiet";
  enabled: boolean; nextAt?: number; changed: number; pausedReason?: string; removed?: boolean;
  requestId: string; requestDigest: string;
};
export type ScheduleExecution = {
  id: string; status: string; threadId?: string; turnId?: string; result?: string; error?: string;
  changedFiles: string[]; outputs?: Row[]; devicePending?: boolean;
  approval?: {method:string; expiresAt?:number};
};
export type ScheduleRun = {
  id: string; definition: ScheduleDefinition; trigger: "timer" | "manual"; dueAt: number;
  status: RunState; created: number; updated: number; admitted?: number; finished?: number;
  execution?: ScheduleExecution; reason?: string; unread: boolean; cancelReason?: string;
};
type SaveReceipt = Pick<ScheduleDefinition,"id"|"requestId"|"requestDigest">;
type Ledger = { version: 1; definitions: ScheduleDefinition[]; runs: ScheduleRun[]; priorSaves?: SaveReceipt[] };
type Availability<Client> = {client: Client} | {waiting: "waitingDevice" | "waitingDesktop" | "revoked"; reason:string};
type ScheduleHost<Client extends Principal> = {
  extensions: Row;
  persist(): void;
  notify?(owner: Principal, run: ScheduleRun): void;
  authorize(client: Client, threadId: string, model: string | undefined, readOnly: boolean, skills: Skill[]): Promise<ScheduleGrant>;
  available(definition: ScheduleDefinition): Availability<Client>;
  launch(client: Client, run: ScheduleRun, guard: () => void): Promise<void>;
  observe(run: ScheduleRun): ScheduleExecution | undefined;
  cancel(run: ScheduleRun): void;
  reconcile(client: Client, run: ScheduleRun): Promise<void>;
};
const row = (v: unknown): v is Row => !!v && typeof v === "object" && !Array.isArray(v);
const string = (v: unknown) => typeof v === "string" && v.trim() ? v.trim() : undefined;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0,1200);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const terminal = (state: RunState) => ["succeeded","failed","skipped","cancelled","reviewed"].includes(state);
const belongs = (client: Principal, grant: Principal) => grant.userId===client.userId && grant.deviceId===client.deviceId;
const matches = (a: ScheduleGrant, b: ScheduleGrant) => belongs(a,b) && a.deviceKey===b.deviceKey && a.threadId===b.threadId
  && a.directory===b.directory && isDeepStrictEqual(a.project,b.project);
const requestKey = (v: unknown) => {
  if (typeof v !== "string" || !/^[a-zA-Z0-9_-]{8,128}$/.test(v)) throw Error("SCHEDULE_REQUEST_ID_INVALID");
  return v;
};
function required(value: unknown, code="SCHEDULE_REQUEST_INVALID"): string {
  const valid = string(value);
  if (!valid) throw Error(code);
  return valid;
}

function parseSkills(input: unknown): Skill[] {
  if (input===undefined) return [];
  if (!Array.isArray(input)) throw Error("SCHEDULE_SKILL_INVALID");
  const ids = new Set<string>();
  return input.map(skill => {
    if (!row(skill) || !string(skill.id) || ids.has(String(skill.id)) || !Number.isSafeInteger(skill.revision) || Number(skill.revision)<1) throw Error("SCHEDULE_SKILL_INVALID");
    ids.add(String(skill.id));
    return {id:String(skill.id),revision:Number(skill.revision)};
  });
}

function validateDefinition(value: unknown): asserts value is ScheduleDefinition {
  if (!row(value) || !["id","deviceId","deviceKey","userId","threadId","name","prompt","directory","model","requestId","requestDigest"].every(k=>string(value[k]))
    || typeof value.enabled!=="boolean" || typeof value.readOnly!=="boolean" || !Number.isSafeInteger(value.revision)
    || !["inbox","quiet"].includes(String(value.notify)) || !["skip","queue"].includes(String(value.overlap))
    || !["skip","latest","queue"].includes(String(value.missed)) || !["ask","auto","full"].includes(String(value.permission))
    || value.enabled && !Number.isSafeInteger(value.nextAt)) throw Error("SCHEDULE_STATE_CORRUPT");
  parseSkills(value.skills);
  scheduleRule(value.rule,Date.now());
}

function readLedger(input: unknown): Ledger {
  if (input === undefined) return {version:1,definitions:[],runs:[]};
  if (!row(input) || input.version!==1 || !Array.isArray(input.definitions) || !Array.isArray(input.runs)) throw Error("SCHEDULE_STATE_CORRUPT");
  const definitions = new Map<string, ScheduleDefinition>(), ids = new Set<string>();
  for (const item of input.definitions) {
    validateDefinition(item);
    if (definitions.has(item.id)) throw Error("SCHEDULE_STATE_CORRUPT");
    definitions.set(item.id,item);
  }
  if (input.priorSaves!==undefined) {
    if (!Array.isArray(input.priorSaves)) throw Error("SCHEDULE_STATE_CORRUPT");
    for (const item of input.priorSaves) {
      if (!row(item) || typeof item.id!=="string" || !definitions.has(item.id)
        || typeof item.requestId!=="string" || !/^[a-zA-Z0-9_-]{8,128}$/.test(item.requestId)
        || typeof item.requestDigest!=="string" || !/^[0-9a-f]{64}$/.test(item.requestDigest)) throw Error("SCHEDULE_STATE_CORRUPT");
    }
  }
  for (const item of input.runs) {
    if (!row(item) || typeof item.id!=="string" || ids.has(item.id) || !Number.isSafeInteger(item.dueAt)
      || !["timer","manual"].includes(String(item.trigger)) || !["queued","waitingDevice","waitingDesktop","starting","running","approval","stopping","unknown","succeeded","failed","skipped","cancelled","reviewed"].includes(String(item.status))) throw Error("SCHEDULE_STATE_CORRUPT");
    validateDefinition(item.definition);
    const owner = definitions.get(item.definition.id);
    if (!owner || !matches(owner,item.definition) || (item.admitted!==undefined && !Number.isSafeInteger(item.admitted))
      || ["running","starting","approval","stopping","unknown","succeeded","reviewed"].includes(String(item.status)) && !Number.isSafeInteger(item.admitted)) throw Error("SCHEDULE_STATE_CORRUPT");
    ids.add(item.id);
  }
  return input as Ledger;
}

function publicDefinition(d: ScheduleDefinition) {
  const {userId:_user,deviceKey:_key,requestId:_request,requestDigest:_digest,...record} = d;
  return record;
}

function publicRun(run: ScheduleRun, details = false) {
  const {definition, ...item} = run;
  return {...item, scheduleId:definition.id, revision:definition.revision, name:definition.name,
    threadId:definition.threadId, deviceId:definition.deviceId, timeZone:definition.rule.timeZone,
    ...(details ? {snapshot:publicDefinition(definition)} : {})};
}

/** Single-writer coordinator. Every occurrence and its next cursor are saved
 * together before inference. An admitted occurrence is never auto-submitted twice. */
export class ScheduleCoordinator<Client extends Principal> {
  private readonly state: Ledger;
  private readonly byId = new Map<string,ScheduleRun>();
  private readonly saved = new Map<string,SaveReceipt|null>();
  private readonly active = new Set<ScheduleRun>();
  private readonly changed = new Set<ScheduleRun>();
  private dirty = false;
  private failed = false;
  constructor(private readonly host: ScheduleHost<Client>, private readonly clock: () => number = Date.now) {
    this.state = readLedger(host.extensions.schedules);
    const definitions = new Map(this.state.definitions.map(def=>[def.id,def]));
    for (const def of definitions.values()) this.remember(def,def);
    for (const receipt of this.state.priorSaves ?? []) this.remember(definitions.get(receipt.id)!,receipt);
    for (const run of this.state.runs) {
      // Older ledgers may still carry a superseded save in a run snapshot.
      this.remember(run.definition,run.definition);
      this.byId.set(run.id, run);
      if (!terminal(run.status)) this.active.add(run);
    }
  }

  private remember(owner: Principal, receipt: SaveReceipt) {
    const key=JSON.stringify([owner.userId,owner.deviceId,receipt.requestId]);
    const old=this.saved.get(key);
    // Ambiguous historical keys must never authorize another timer.
    if (old===null || old && (old.id!==receipt.id || old.requestDigest!==receipt.requestDigest)) this.saved.set(key,null);
    else this.saved.set(key,{id:receipt.id,requestId:receipt.requestId,requestDigest:receipt.requestDigest});
  }

  private replay(client: Principal, requestId: string, digest: string) {
    const receipt=this.saved.get(JSON.stringify([client.userId,client.deviceId,requestId]));
    if (receipt===undefined) return;
    if (!receipt || receipt.requestDigest!==digest) throw Error("SCHEDULE_REQUEST_CONFLICT");
    const current=this.state.definitions.find(d=>d.id===receipt.id && belongs(client,d));
    if (!current) throw Error("SCHEDULE_STATE_CORRUPT");
    return publicDefinition(current);
  }

  private flush() {
    if (!this.dirty) return;
    if (this.failed) throw Error("SCHEDULE_STORAGE_UNAVAILABLE");
    this.host.extensions.schedules = this.state;
    try { this.host.persist(); }
    catch (error) { this.failed = true; throw error; }
    this.dirty = false;
    const events = [...this.changed];
    this.changed.clear();
    for (const run of events) this.host.notify?.(run.definition, run);
  }

  private update(run: ScheduleRun, status: RunState, reason?: string, force = false) {
    if (terminal(run.status)) return;
    if (!force && run.status===status && run.reason===reason) return;
    run.status = status;
    run.updated = this.clock();
    if (reason) run.reason=reason; else delete run.reason;
    if (terminal(status)) { run.finished=run.updated; this.active.delete(run); }
    run.unread = ["approval","unknown","failed","waitingDevice","waitingDesktop"].includes(status)
      || terminal(status) && run.definition.notify==="inbox";
    this.changed.add(run);
    this.dirty=true;
  }

  private claim(def: ScheduleDefinition, dueAt: number, manual?: string) {
    const id = hash([def.userId,def.id,manual ? "manual" : "timer",manual ?? dueAt]);
    const existing = this.byId.get(id);
    if (existing) return existing;
    const now = this.clock();
    const run: ScheduleRun = {id,definition:structuredClone(def),trigger:manual?"manual":"timer",dueAt,
      status:"queued",created:now,updated:now,unread:false};
    this.byId.set(id,run);
    this.state.runs.push(run);
    this.active.add(run);
    this.changed.add(run);
    this.dirty=true;
    return run;
  }

  private consume(def: ScheduleDefinition, now: number) {
    // Drain a long outage in bounded batches so live cancellation is not starved.
    // Each skipped or coalesced occurrence remains independently inspectable.
    for (let n=0; n<64 && def.enabled && def.nextAt!==undefined && def.nextAt<=now; n++) {
      const due = def.nextAt;
      const run = this.claim(def,due);
      def.nextAt = nextOccurrence(def.rule,due);
      if (def.nextAt === undefined) def.enabled=false;
      this.dirty = true;
      if (run.admitted!==undefined || terminal(run.status)) continue;
      if (def.missed==="skip" && now-due>=60_000) {
        this.update(run,"skipped","SCHEDULE_MISSED");
        continue;
      }
      if (def.missed==="latest") {
        for (const older of this.active) {
          if (older!==run && older.definition.id===def.id && older.admitted===undefined && older.trigger==="timer" && older.dueAt<=due) {
            this.update(older,"skipped","SCHEDULE_SUPERSEDED");
          }
        }
        if (def.nextAt!==undefined && def.nextAt<=now) this.update(run,"skipped","SCHEDULE_SUPERSEDED");
      }
    }
  }

  private cancel(run: ScheduleRun, reason: string) {
    if (terminal(run.status) || run.status==="stopping") return;
    run.cancelReason=reason;
    if (run.admitted===undefined) { this.update(run,"cancelled",reason); return; }
    this.update(run,"stopping",reason);
    this.flush();
    this.interrupt(run,reason);
  }

  private interrupt(run: ScheduleRun, reason: string) {
    try {
      this.host.cancel(run);
      if (!this.host.observe(run)) {
        // Only a local, still-guarded launch can be stopped before a child
        // exists. After restart a missing receipt cannot prove cancellation.
        if (!run.execution && this.launching.has(run.id)) this.update(run,"cancelled",reason);
        else this.update(run,"unknown","SCHEDULE_RECEIPT_MISSING");
      }
    } catch (error) { this.update(run,"unknown",errorText(error)); }
  }

  private observe(run: ScheduleRun) {
    let view: ScheduleExecution | undefined;
    try { view = this.host.observe(run); }
    catch (error) { this.update(run,"unknown",errorText(error)); return; }
    if (!view) {
      if (!this.launching.has(run.id)) this.update(run,"unknown","SCHEDULE_RECEIPT_MISSING");
      return;
    }
    const changed = !isDeepStrictEqual(run.execution,view);
    if (changed) run.execution = structuredClone(view);
    if (view.devicePending && ["completed","failed","stopped"].includes(view.status)) return this.update(run,"unknown","SCHEDULE_DEVICE_RESULT_UNKNOWN",changed);
    if (view.status==="completed" && view.outputs?.some(file=>file.status==="saving" || file.status==="generating"))
      return this.update(run,"running","SCHEDULE_SAVING_OUTPUT",changed);
    if (view.status==="completed" && view.outputs?.some(file=>file.status==="failed" || file.status==="generationFailed"))
      return this.update(run,"failed","SCHEDULE_OUTPUT_FAILED",changed);
    if (view.status==="completed") return this.update(run,"succeeded",undefined,changed);
    if (view.status==="failed") return this.update(run,"failed",view.error ?? "SCHEDULE_FAILED",changed);
    if (view.status==="stopped") return this.update(run,"cancelled",run.cancelReason ?? "SCHEDULE_INTERRUPTED",changed);
    if (view.status==="unknown" || view.status==="orphaned") return this.update(run,"unknown",view.error ?? "SCHEDULE_RESULT_UNKNOWN",changed);
    if (view.status==="stopping" || run.cancelReason) return this.update(run,"stopping",run.cancelReason,changed);
    if (view.approval) return this.update(run,"approval",view.approval.method,changed);
    this.update(run, view.status==="running" ? "running" : view.status==="queued" ? "queued" : "starting",undefined,changed);
  }

  private readonly launching = new Set<string>();
  private launch(run: ScheduleRun, client: Client) {
    const guard = () => {
      const state = this.host.available(run.definition);
      if (this.failed || run.cancelReason || terminal(run.status) || !("client" in state) || state.client!==client) throw Error("SCHEDULE_AUTHORIZATION_CHANGED");
    };
    run.admitted=this.clock();
    this.update(run,"starting",undefined,true);
    this.flush();
    this.launching.add(run.id);
    void this.host.launch(client,run,guard).then(()=>{
      if (!terminal(run.status)) this.observe(run);
    }, error=>{
      if (terminal(run.status)) return;
      if (this.host.observe(run)) this.observe(run);
      else this.update(run,"failed",errorText(error));
    }).finally(()=>{
      this.launching.delete(run.id);
      this.flush();
    }).catch(()=>{this.failed=true;});
  }

  /** Called by a service timer and immediately on device/UI loss. It never awaits
   * a Worker slot while holding the schedule scan or a parent tool request. */
  tick() {
    if (this.failed) throw Error("SCHEDULE_STORAGE_UNAVAILABLE");
    const now = this.clock();
    for (const run of this.active) {
      if (run.admitted===undefined) continue;
      this.observe(run);
      if (terminal(run.status) || run.status==="unknown" || run.status==="stopping") continue;
      const state = this.host.available(run.definition);
      if (!("client" in state)) this.cancel(run,state.reason);
    }
    for (const def of this.state.definitions) if (def.enabled && !def.removed && def.nextAt!==undefined && def.nextAt<=now) this.consume(def,now);
    this.flush();
    const occupied = new Set<string>();
    for (const run of this.active) if (run.admitted!==undefined) occupied.add(run.definition.id);
    for (const run of this.active) {
      if (run.admitted!==undefined) continue;
      const def = run.definition;
      if (occupied.has(def.id)) {
        if (def.overlap==="skip") this.update(run,"skipped","SCHEDULE_OVERLAP");
        else this.update(run,"queued","SCHEDULE_WAIT_PREVIOUS");
        continue;
      }
      const state = this.host.available(def);
      if ("client" in state) this.launch(run,state.client);
      else if (state.waiting==="revoked") {
        this.update(run,"failed",state.reason);
        const current = this.state.definitions.find(item=>item.id===def.id);
        if (current?.enabled) { current.enabled=false; delete current.nextAt; current.pausedReason=state.reason; this.dirty=true; }
      } else if (run.trigger==="timer" && def.missed==="skip") this.update(run,"skipped",state.reason);
      else this.update(run,state.waiting,state.reason);
      if (!terminal(run.status)) occupied.add(def.id);
    }
    this.flush();
  }

  busy(deviceId?: string) {
    return [...this.active].some(r=>(!deviceId || r.definition.deviceId===deviceId) && r.admitted!==undefined && r.status!=="unknown");
  }

  private definition(client: Client, id: unknown) {
    const item = this.state.definitions.find(d=>d.id===id && !d.removed && belongs(client,d));
    if (!item) throw Error("SCHEDULE_NOT_FOUND");
    return item;
  }

  private run(client: Client, id: unknown) {
    const run = this.byId.get(String(id));
    if (!run || !belongs(client,run.definition)) throw Error("SCHEDULE_RUN_NOT_FOUND");
    return run;
  }

  private list(client: Client, cursor?: unknown) {
    const definitions = this.state.definitions.filter(d=>belongs(client,d) && !d.removed).map(publicDefinition);
    const relevant = this.state.runs.filter(r=>belongs(client,r.definition)).reverse();
    const from = cursor===undefined ? 0 : relevant.findIndex(r=>r.id===cursor) + 1;
    if (cursor!==undefined && !from) throw Error("SCHEDULE_CURSOR_EXPIRED");
    const page = relevant.slice(from,from+30);
    return {definitions, runs:page.map(r=>publicRun(r)), unread:relevant.filter(r=>r.unread).length,
      nextCursor:from+page.length<relevant.length ? page.at(-1)?.id : null};
  }

  private revision(def: ScheduleDefinition, provided: unknown) {
    if (provided!==def.revision || def.removed || !this.state.definitions.includes(def)) throw Error("SCHEDULE_REVISION_CONFLICT");
  }

  private handleExisting(def: ScheduleDefinition, disposition: unknown, reason: string) {
    const runs = [...this.active].filter(run=>run.definition.id===def.id);
    if (runs.length && disposition!=="keep" && disposition!=="cancel") throw Error("SCHEDULE_ACTIVE_CHOICE_REQUIRED");
    const stops: ScheduleRun[] = [];
    for (const run of runs) {
      if (run.admitted===undefined) this.update(run,"cancelled",reason);
      else if (disposition==="cancel" && run.status!=="stopping") {
        run.cancelReason=reason;
        this.update(run,"stopping",reason);
        stops.push(run);
      }
    }
    // First atomically close old admission and mark all requested stops. Only
    // after that commit may an interrupt or externally visible effect be sent.
    return () => {
      this.flush();
      for (const run of stops) this.interrupt(run,reason);
      this.flush();
    };
  }

  private async save(client: Client, input: Row) {
    const requestId = requestKey(input.requestId);
    const threadId = required(input.threadId);
    const key = hash([threadId,input.id,input.revision,input.name,input.prompt,input.model,input.readOnly,input.skills,
      input.rule,input.overlap,input.missed,input.notify,input.enabled,input.running]);
    const previous = this.replay(client,requestId,key);
    if (previous) return previous;
    const old = input.id===undefined ? undefined : this.definition(client,input.id);
    if (old) this.revision(old,input.revision);
    const name = required(input.name), prompt = required(input.prompt);
    const model = input.model===undefined ? undefined : required(input.model);
    const readOnly = input.readOnly ?? true;
    const skills = parseSkills(input.skills);
    const enabled = input.enabled ?? false;
    const missed = input.missed ?? "skip", overlap = input.overlap ?? "queue", notify = input.notify ?? "inbox";
    if (typeof enabled!=="boolean" || typeof readOnly!=="boolean" || !["skip","latest","queue"].includes(String(missed))
      || overlap!=="skip" && overlap!=="queue" || notify!=="inbox" && notify!=="quiet") throw Error("SCHEDULE_REQUEST_INVALID");
    if (readOnly && skills.length) throw Error("SCHEDULE_READ_ONLY_SKILLS: 只读计划不加载技能文件包");
    const rule = scheduleRule(input.rule,this.clock());
    const grant = await this.host.authorize(client,threadId,model,readOnly,skills);
    const now = this.clock();
    const nextAt = enabled ? nextOccurrence(rule,now) : undefined;
    if (enabled && nextAt===undefined) throw Error("SCHEDULE_TIME_PAST");
    // A save may have awaited model/skill verification while another client
    // changed the same definition. Re-check both revision and request id.
    const duplicate = this.replay(client,requestId,key);
    if (duplicate) return duplicate;
    let applyStops: (()=>void) | undefined;
    if (old) {
      this.revision(old,input.revision);
      if (!matches(old,grant)) throw Error("SCHEDULE_BINDING_CHANGED");
      applyStops=this.handleExisting(old,input.running,"SCHEDULE_EDITED");
    }
    const next: ScheduleDefinition = { ...grant, id:old?.id ?? randomUUID(), requestId, requestDigest:key, revision:(old?.revision ?? 0)+1,
      name,prompt,rule,enabled,missed:missed as Disposition,overlap,notify,nextAt,changed:now };
    if (old) {
      // Store only the displaced receipt, in the same commit as the edit.
      // A delayed create retry must not restore old instructions or duplicate a timer.
      (this.state.priorSaves??=[]).push({id:old.id,requestId:old.requestId,requestDigest:old.requestDigest});
      this.state.definitions[this.state.definitions.indexOf(old)] = next;
    } else this.state.definitions.push(next);
    this.remember(next,next);
    this.dirty=true;
    if (applyStops) applyStops(); else this.flush();
    return publicDefinition(next);
  }

  async action(client: Client, input: Row) {
    if (this.failed) throw Error("SCHEDULE_STORAGE_UNAVAILABLE");
    const action = required(input.action);
    const allowed: Record<string,string[]> = {
      preview:["rule"], list:["cursor"], save:["requestId","id","revision","name","prompt","model","readOnly","skills","rule","missed","overlap","enabled","notify","running"],
      pause:["id","revision","running"], remove:["id","revision","running"], resume:["id","revision"], run:["id","revision","requestId"],
      read:["runId"], cancel:["runId"], reconcile:["runId","acknowledge"],
    };
    if (!Object.hasOwn(allowed,action) || Object.keys(input).some(key=>!["action","threadId",...allowed[action]!].includes(key))) throw Error("SCHEDULE_REQUEST_INVALID");
    if (action==="preview") {
      const rule=scheduleRule(input.rule,this.clock());
      return {rule,instants:previewOccurrences(rule,this.clock()),ambiguity:"earliest",gap:"skip"};
    }
    if (action==="list") return this.list(client,input.cursor);
    if (action==="save") return {definition:await this.save(client,input)};
    if (["read","cancel","reconcile"].includes(action)) {
      const run=this.run(client,input.runId);
      if (action==="read") {
        if (run.unread) {run.unread=false;this.changed.add(run);this.dirty=true;}
      } else if (action==="cancel") this.cancel(run,"SCHEDULE_USER_CANCELLED");
      else {
        await this.host.reconcile(client,run);
        if (!terminal(run.status)) this.observe(run);
        if (run.status==="unknown" && input.acknowledge===true) {
          if (run.execution?.devicePending) throw Error("SCHEDULE_DEVICE_RESULT_UNKNOWN");
          this.update(run,"reviewed","SCHEDULE_UNCERTAIN_REVIEWED");
        }
      }
      this.flush();
      return {run:publicRun(run,true)};
    }
    const def=this.definition(client,input.id);
    this.revision(def,input.revision);
    if (action==="run") {
      const key=requestKey(input.requestId);
      const run=this.claim(def,this.clock(),key);
      this.flush();
      this.tick();
      return {run:publicRun(run,true)};
    }
    let applyStops: (()=>void) | undefined;
    if (action==="resume") {
      const grant=await this.host.authorize(client,def.threadId,def.model,def.readOnly,def.skills);
      this.revision(def,input.revision);
      if (!matches(def,grant)) throw Error("SCHEDULE_BINDING_CHANGED");
      const next=nextOccurrence(def.rule,this.clock());
      if (next===undefined) throw Error("SCHEDULE_TIME_PAST");
      def.enabled=true;
      def.nextAt=next;
      // A resumed plan retains its original ceiling. Broader grants require an edit.
      if (grant.permission==="ask" || def.permission==="full") def.permission=grant.permission;
      delete def.pausedReason;
    } else {
      applyStops=this.handleExisting(def,input.running,action==="remove"?"SCHEDULE_REMOVED":"SCHEDULE_PAUSED");
      def.enabled=false;
      delete def.nextAt;
      if (action==="remove") def.removed=true;
    }
    def.revision++;
    def.changed=this.clock();
    this.dirty=true;
    if (applyStops) applyStops(); else this.flush();
    return {definition:publicDefinition(def)};
  }
}
