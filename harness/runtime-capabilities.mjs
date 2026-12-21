// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Project each method with just its reachable definitions. An unrelated type
// addition must not flag every method in the large top-level JSON Schemas.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";
const hash = input => createHash("sha256").update(input).digest("hex");
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value;

function reachable(doc, entry) {
  const refs = new Map();
  function visit(value) {
    if (!value || typeof value!=="object") return;
    const ref=value.$ref;
    if(typeof ref==="string" && ref.startsWith("#/") && !refs.has(ref)) {
      const schema=ref.slice(2).split("/").reduce((o,k)=>o?.[k.replaceAll("~1","/").replaceAll("~0","~")],doc);
      if(!schema)throw Error("RUNTIME_SCHEMA_REFERENCE_MISSING");
      refs.set(ref,schema);
      visit(schema);
    }
    for(const item of Object.values(value))visit(item);
  }
  visit(entry);
  return hash(JSON.stringify(canonical([entry,Object.fromEntries(refs)])));
}

export function methodIndex(snapshot) {
  const index=new Map();
  for(const kind of ["ClientRequest","ServerRequest","ClientNotification","ServerNotification"]) {
    const schema=JSON.parse(snapshot.json_schema[kind+".json"]);
    if(!Array.isArray(schema.oneOf))throw Error("RUNTIME_SCHEMA_METHODS_INVALID");
    for(const entry of schema.oneOf){
      const method=entry.properties?.method;
      const name=method?.const??method?.enum?.[0];
      const key=kind+":"+name;
      if(typeof name!=="string"||!name||index.has(key)||method?.enum?.length>1)throw Error("RUNTIME_SCHEMA_METHOD_INVALID");
      const params=entry.properties?.params;
      const parameter=params?.$ref?.split("/").at(-1);
      // A nullable request can put its only type reference inside a union.
      // Keep top-level alternatives only, never child fields of a parameter.
      const parameters=[params,...(params?.anyOf??[]),...(params?.oneOf??[])]
        .flatMap(p=>typeof p?.$ref==="string"?[p.$ref.split("/").at(-1)]:[]);
      index.set(key,{kind,name,parameter,parameters,noParams:params?.type==="null",signature:reachable(schema,entry)});
    }
  }
  return index;
}

function classify(name) {
  const rules=[
    [/^thread\/(fork|compact|revert)/,"C08","conversation"],
    [/^thread\/(archive|unarchive|delete)/,"C02","conversation"],
    [/^remoteControl\//,"E11","external-service"],
    [/^thread\/guardianReview/,"C06","review"],
    [/^thread\/(turns|items|list|search|metadata\/list)/,"C03","history"],
    [/^thread\/(resume|read|loaded)/,"C04","recovery"],
    [/^(thread\/memory|memory\/)/,"E07","personal-context"],
    [/^thread\/realtime\//,"M05","media"],
    [/^account\/voiceSettings\//,"M05","voice-settings"],
    [/^(process|command|thread\/shellCommand|thread\/backgroundTerminals)/,"D03","device-only"],
    [/^(fs\/|file\/|item\/fileChange)/,"D01","device-only"],
    [/^(mcp|item\/mcp)/i,"E04","extension"],
    [/^(marketplace|plugin|app\/)/,"E05","extension"],
    [/^hooks\//,"E06","extension"],
    [/^skills\//,"E03","extension"],
    [/^(model|account|userVerification)/,"C01","identity"],
    [/^(thread\/environment|environment|project)/,"C07","device-only"],
    [/^review\//,"D07","review"],
    [/^(turn|item|thread)\/|^error$/,"C05","orchestration"],
  ];
  const [,capability,area]=rules.find(([pattern])=>pattern.test(name))??[null,"M06","needs-classification"];
  return {capability,area};
}

// Response definitions can change even when a request and its parameters
// remain identical. Record them independently. A name match is a review hint,
// never evidence that a method can be forwarded.
function responseIndex(snapshot) {
  return new Map(Object.entries(snapshot.json_schema)
    .filter(([key])=>key.endsWith("Response.json")&&!key.endsWith("JSONRPCResponse.json"))
    .map(([key,json])=>[key,hash(JSON.stringify(canonical(JSON.parse(json))))]));
}
function responseDiff(before,after,methods) {
  const a=responseIndex(before),b=responseIndex(after);
  const result=[];
  for(const file of [...new Set([...a.keys(),...b.keys()])].sort()){
    if(a.get(file)===b.get(file))continue;
    const stem=file.split("/").at(-1).replace(/Response\.json$/,"");
    const candidates=[...new Set(methods.filter(m=>{
      if(!m.kind.endsWith("Request"))return false;
      if(m.parameters.some(type=>type.replace(/^Nullable/,"")===stem+"Params"))return true;
      // Null requests have no parameter schema. Match the entire method name
      // as an inspection hint only (e.g. configRequirements/read).
      return m.noParams && m.name.split("/").map(part=>part.charAt(0).toUpperCase()+part.slice(1)).join("")===stem;
    }).map(m=>m.kind+":"+m.name))].sort();
    result.push({file,change:!a.has(file)?"added":!b.has(file)?"removed":"modified",candidateMethods:candidates});
  }
  return result;
}

const routes={
  conversation:["history-actions.ts","worker",["T05","T06","T12","T15"]],
  history:["conversation-reader.ts","worker",["T05","T08"]],
  recovery:["submission-recovery.ts","worker",["T01","T02","T06"]],
  orchestration:["worker-manager.ts","worker",["T01","T03","T04","T20"]],
  "device-only":["remote-workspace.ts","client",["T03","T08","T09","T11"]],
  extension:["capability-catalog.ts","client",["T08","T11","T13"]],
  media:["capability-catalog.ts","client/provider",["T13","T17","T18"]],
  "voice-settings":["model-credential-broker.ts","broker/provider",["T08","T11","T13","T17"]],
  review:["device-approvals.ts","gateway/client",["T07","T09","T15"]],
  identity:["model-credential-broker.ts","broker",["T08","T11","T13"]],
  "personal-context":["personal-memory.ts","gateway",["T08","T13"]],
  "external-service":[null,"external",["T08","T11","T19"]],
};
function reviewRoute(name) {
  const classification=classify(name);
  const [adapter,target,tests]=routes[classification.area]??[null,"unverified",["T11","T19"]];
  return {...classification,adapter,target,tests,
    review:adapter?"verify-owner-effects-and-compatibility":"manual-classification-required"};
}

function environmentContract(snapshot,index) {
  const fields=file=>{
    const json=snapshot.json_schema["v2/"+file+".json"];
    if(!json)return null;
    const {properties={},required=[]}=JSON.parse(json);
    return {fields:Object.keys(properties).sort(),required:[...required].sort()};
  };
  const names=["environment/add","environment/info","environment/status","thread/environment/attach"];
  return {
    requests:names.filter(name=>index.has("ClientRequest:"+name)),
    registration:fields("EnvironmentAddParams"),info:fields("EnvironmentInfoResponse"),
    attachment:fields("ThreadEnvironmentAttachParams"),
    verifiedDeviceRouting:false,
    compareAgainst:"AgentRPC",
    checks:["T03","T08","T09","T11","T19"],
  };
}

export function methodDiff(before,after) {
  const previous=methodIndex(before), current=methodIndex(after);
  const changes=[];
  for(const id of [...new Set([...previous.keys(),...current.keys()])].sort()) {
    const a=previous.get(id),b=current.get(id);
    if(a?.signature===b?.signature)continue;
    const {name,kind}=b??a;
    changes.push({name,kind,change:!a?"added":!b?"removed":"modified",...reviewRoute(name)});
  }
  return {before:previous.size,after:current.size,changes,
    responses:responseDiff(before,after,[...previous.values(),...current.values()]),
    environment:environmentContract(after,current)};
}

function reviewedSnapshot(version,folder,mode) {
  if(!/^\d+\.\d+\.\d+$/.test(version))throw Error("RUNTIME_SCHEMA_VERSION_INVALID");
  const pin=JSON.parse(readFileSync(new URL("./upstream.json",import.meta.url)));
  const review=pin.version===version?pin:JSON.parse(readFileSync(new URL(`./schema/reviews/`+version+".json",import.meta.url)));
  if(review.version!==version||review.commit!==(version===pin.version?pin.commit:pin.candidatePatches[version]?.commit))throw Error("RUNTIME_SCHEMA_IDENTITY_MISMATCH");
  const bytes=readFileSync(join(folder,"app-server-exports-"+mode+".json.zst"));
  if(hash(bytes)!==review.schema[mode].sha256)throw Error("RUNTIME_SCHEMA_ARCHIVE_MISMATCH");
  return {commit:review.commit,sha256:hash(bytes),schema:JSON.parse(zstdDecompressSync(bytes))};
}

/** Compare the previous deployed snapshot separately from the immutable patch base. */
export function releaseDiff(from,oldDir,to,newDir) {
  const modes={};
  for(const mode of ["stable","experimental"]){
    const a=reviewedSnapshot(from,oldDir,mode),b=reviewedSnapshot(to,newDir,mode);
    modes[mode]={fromCommit:a.commit,toCommit:b.commit,fromSha256:a.sha256,toSha256:b.sha256,...methodDiff(a.schema,b.schema)};
  }
  return {format:1,from,to,automaticEnablement:false,rollbackVersion:from,
    verificationTargets:["windows","macos-arm64","macos-x64"],modes};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [from,oldDir,to,newDir,out]=process.argv.slice(2);
  if(!out)throw Error("Usage: node harness/runtime-capabilities.mjs FROM_VERSION BEFORE_DIR TO_VERSION AFTER_DIR NEW_REPORT");
  const report=releaseDiff(from,oldDir,to,newDir);
  writeFileSync(out,JSON.stringify(report,null,2)+"\n",{flag:"wx"});
  for(const [kind,mode] of Object.entries(report.modes))console.log(kind,mode.changes.length,"RPC differences");
}
