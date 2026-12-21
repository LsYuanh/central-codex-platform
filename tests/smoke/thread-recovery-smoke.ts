// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from "node:assert/strict";
import {confirmedNotSubmitted, mergeRecoveredMessages, pendingSubmissionId, recoverInitialThread, recoverSelectedThread, RecoveryScope, threadRecoveryError, unavailableThreadNotice} from "../../apps/desktop/src/thread-recovery.ts";
import {messagesFromThreadRead} from "../../apps/desktop/src/thread-history.ts";
import {ThreadRecoveryCoordinator, knownEmptyThread} from "../../services/central-gateway/src/thread-recovery.ts";
import { text, i18n } from "../../apps/desktop/src/i18n.ts";

const calls: string[] = [];
const rejected = await recoverInitialThread({
  async threadResume(id: string) { calls.push(`resume:${id}`); throw Error("REMOTE_WORKSPACE_CHANGED: thread belongs to another device"); },
  async threadRead(id: string) { calls.push(`read:${id}`); return {}; },
}, "previous-device-thread", () => true);
assert.equal(rejected.state, "unavailable");
if (rejected.state === "unavailable") {
  assert.equal(text(rejected.notice), unavailableThreadNotice);
  await i18n.changeLanguage("en");
  assert.match(text(rejected.notice), /device or workspace has changed/);
  await i18n.changeLanguage("zh-CN");
}
assert.deepEqual(calls, ["resume:previous-device-thread"], "Do not read or automatically retry another device's Thread");

const normal = await recoverInitialThread({
  async threadResume() {}, async threadRead(id: string) { return {result: {thread: {id}}}; },
}, "current-device-thread", () => true);
assert.deepEqual(normal, {state: "restored", history: {result: {thread: {id: "current-device-thread"}}}});

await assert.rejects(recoverInitialThread({
  async threadResume() { throw Error("AUTH_REQUIRED"); }, async threadRead() { return {}; },
}, "thread", () => true), /AUTH_REQUIRED/, "A login/transport failure must not be treated as a harmless Thread binding rejection");
assert.equal(threadRecoveryError(Error("socket disconnected")), "socket disconnected");

let read = false;
const superseded = await recoverInitialThread({
  async threadResume() {}, async threadRead() { read = true; return {}; },
}, "old-connection-thread", () => false);
assert.deepEqual(superseded, {state: "superseded"});assert.equal(read, false);
assert.equal(threadRecoveryError(Error("REMOTE_WORKSPACE_CHANGED: workspaceRoot")), unavailableThreadNotice);

const offline = await recoverSelectedThread({
  async threadResume() { throw Error("AGENT_OFFLINE"); },
  async threadRead(id) { return {result:{thread:{id}}}; },
}, "old", () => true);
assert.equal(offline.state, "offline");
assert("history" in offline && offline.history?.result.thread.id === "old");
const wrong = await recoverSelectedThread({
  async threadResume() {}, async threadRead() { return {result:{thread:{id:"other"}}}; },
}, "active", () => true);
assert.equal(wrong.state, "failed");

const scope = new RecoveryScope();
const previous = scope.begin("A");
const b = scope.begin("B");
const latest = scope.begin("A");
previous.finish();
assert(!previous.current() && !b.current() && latest.current(), "A → B → A rejects the stale first response");
scope.observeTurn("A");
assert(latest.turnChanged());
scope.disconnect();
assert(!latest.current());
assert.equal(scope.connection,1);
const obsolete = scope.begin("A");
const late = await recoverSelectedThread({
  async threadResume() {},
  async threadRead() { scope.disconnect(); return {result:{thread:{id:"A"}}}; },
}, "A", obsolete.current);
assert.equal(late.state, "superseded");

const row = (content:string) => ({id:"assistant-one",role:"assistant" as const,content});
assert.deepEqual(mergeRecoveredMessages([row("hello")],[row("hel")],[row("hel!")]),[row("hello!")]);
assert.deepEqual(mergeRecoveredMessages([row("hello!")],[],[row("!")]),[row("hello!")]);
const uncertain = {thread:{turns:[]},attachmentSubmissions:[{clientMessageId:"ordinary",kind:"start",status:"unknown",content:"test",attachments:[]}]};
assert.equal(pendingSubmissionId(uncertain),"ordinary");
assert.equal(messagesFromThreadRead(uncertain)[0].delivery,"unknown");
assert.equal(confirmedNotSubmitted("absent", Error("transport timeout")),false);
assert.equal(confirmedNotSubmitted("absent",{gatewayRejected:true}),true);
assert.equal(confirmedNotSubmitted("failed"),true);
assert.equal(knownEmptyThread({awaitingFirstTurn:true}),true);
assert.equal(knownEmptyThread({awaitingFirstTurn:true,...uncertain}),false);
assert.equal(knownEmptyThread({}),false);

const coordinator = new ThreadRecoveryCoordinator();
let epoch:string|undefined;
let resumes = 0;
const session = {
  userId:"u",threadId:"A",currentEpoch:()=>epoch,check:()=>{},
  async loadedPage(cursor?:string) {
    epoch ??= "worker-1";
    return cursor ? {data:[],nextCursor:null} : {data:["B"],nextCursor:"next"};
  },
  async resume(){resumes++;return {thread:{id:"A"}};},
};
await Promise.all([coordinator.ensure(session),coordinator.ensure(session)]);
assert.equal(resumes,1);
await coordinator.ensure({...session,async loadedPage(cursor){return cursor?{data:["A"]}:{data:[],nextCursor:"next"};}});
assert.equal(resumes,1,"a hot session on a later page must not be resumed");
await assert.rejects(coordinator.ensure({...session,async loadedPage(){return {data:[],nextCursor:"loop"};}}), /THREAD_STATE_UNKNOWN/);
await assert.rejects(coordinator.ensure({...session,async loadedPage(){epoch="worker-2";return {data:[]};}}), /WORKER_STOPPING/);
assert.equal(resumes,1,"stale and malformed evidence cannot trigger resume");
let checks=0;
const first = coordinator.ensure(session);
const follower = coordinator.ensure({...session,check(){if(++checks > 1) throw Error("REVOKED");}});
await first;
await assert.rejects(follower,/REVOKED/);
assert.equal(resumes,2,"coalesced followers still need their own current authorization");
console.log("THREAD_RECOVERY_SMOKE_OK");
