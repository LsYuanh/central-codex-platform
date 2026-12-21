// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// This tool has no activation command. It only reads a supplied copy and writes
// to a new, private rehearsal directory. Never load auth, history or model keys.
import { readFileSync, realpathSync, lstatSync, mkdtempSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { parseGatewayState, writeGatewayState } from "../../services/central-gateway/dist/gateway-state.js";

function parseCopy(path) {
  if (!lstatSync(path).isFile()) throw Error("STATE_SOURCE_NOT_REGULAR");
  const raw = new TextDecoder("utf-8",{fatal:true}).decode(readFileSync(path));
  // JSON.parse alone silently accepts repeated member names. Check decoded
  // names (including escapes) before projecting owners into a keyed database.
  const objects = [];
  for (const token of raw.matchAll(/"(?:\\[\s\S]|[^"\\])*"\s*:?|[{}]/g)) {
    const part=token[0];
    if (part==="{") objects.push(new Set());
    else if (part==="}") objects.pop();
    else if (part.endsWith(":")) {
      const name=JSON.parse(part.slice(0,-1));
      if (objects.at(-1)?.has(name)) throw Error("STATE_DUPLICATE_KEY");
      objects.at(-1)?.add(name);
    }
  }
  const parsed=parseGatewayState(raw);
  // A prospective migration must not silently coerce numeric extension fields.
  JSON.parse(raw,(_k,v,context)=>{
    if(typeof v==="number" && (!Number.isFinite(v) || (Number.isInteger(v)&&!Number.isSafeInteger(v)) ||
      Object.is(v,-0))) throw Error("STATE_NUMBER_OUT_OF_RANGE");
    return v;
  });
  return parsed;
}

function same(a,b) {
  if (!isDeepStrictEqual(a,b)) throw Error("STATE_ROUND_TRIP_MISMATCH");
}

async function rehearse({source,output}) {
  const {SqliteGatewayStore}=await import("../../services/central-gateway/dist/sqlite-store.js");
  const state=parseCopy(source);
  mkdirSync(output,{recursive:true,mode:0o700});
  const dir=mkdtempSync(join(realpathSync(output),"gateway-rehearsal-"));
  const database=join(dir,"candidate.sqlite");
  const backup=join(dir,"backup.sqlite");
  const exported=join(dir,"export.json");
  const db=SqliteGatewayStore.open(database,"create");
  let threads=0,unconfirmed=0,submissions=0,artifacts=0;
  try {
    db.replace(state);
    db.check();
    same(state,db.read());
    for(const [owner,entries] of Object.entries(state.users)) for(const entry of entries) {
      same(entry,db.readThread(owner,entry.id));
      threads++;
      const messages=entry.summary.attachmentSubmissions??[];
      submissions+=messages.length;
      artifacts+=entry.summary.outputs?.length??0;
      unconfirmed+=messages.filter(item=>["unknown","submitting","preparing"].includes(item.status)).length;
    }
    await db.backupTo(backup);
  } finally { db.close(); }
  for(const path of [database,backup]) {
    const reopened=SqliteGatewayStore.open(path,"reopen");
    try {
      reopened.check();
      const copy=reopened.read();
      same(state,copy);
      if(path===backup)writeGatewayState(exported,copy);
    } finally { reopened.close(); }
  }
  same(state,parseCopy(exported));
  same(state,parseCopy(source));
  const result={kind:"offline-rehearsal",activated:false,readyForCutover:false,
    sqlite:process.versions.sqlite,users:Object.keys(state.users).length,threads,submissions,artifacts,unconfirmed,
    checks:["integrity","foreign-keys","shadow-read","thread-owners","reopen","backup-restore","json-round-trip","source-unchanged"]};
  writeGatewayState(join(dir,"report.json"),result);
  return result;
}

if(!isMainThread){
  try { parentPort.postMessage({ok:true,result:await rehearse(workerData)}); }
  catch(error){
    const message=/^(STATE_[A-Z_]+|PROJECT_[A-Z_]+|GATEWAY_STATE_[A-Z_]+)/.exec(error.message)?.[1];
    parentPort.postMessage({ok:false,code:message??"STATE_REHEARSAL_FAILED"});
  }
} else if(process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [source,output,...rest]=process.argv.slice(2);
  if (!source||!output||rest.length){
    console.error("Usage: node scripts/maintenance/gateway-state-rehearsal.mjs <offline-json-copy> <private-output-parent>");
    process.exitCode=2;
  }else{
    const worker=new Worker(new URL(import.meta.url),{workerData:{source:resolve(source),output:resolve(output)}});
    let received=false;
    worker.once("message",response=>{
      received=true;
      console.log(JSON.stringify(response));
      if(!response.ok)process.exitCode=1;
    });
    worker.once("error",()=>{console.error("STATE_REHEARSAL_WORKER_FAILED");process.exitCode=1;});
    worker.once("exit",code=>{if(!received||code)process.exitCode=1;});
  }
}
