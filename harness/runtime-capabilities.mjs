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
      index.set(key,{kind,name,signature:reachable(schema,entry)});
    }
  }
  return index;
}

function classify(name) {
  const rules=[
    [/^thread\/(fork|compact|revert)/,"C08","conversation"],
    [/^thread\/(turns|items|list|search)/,"C03","history"],
    [/^thread\/(resume|read|loaded)/,"C04","recovery"],
    [/^(thread\/memory|memory\/)/,"E07","personal-context"],
    [/^thread\/realtime\//,"M05","media"],
    [/^(process|command|thread\/shellCommand|thread\/backgroundTerminals)/,"D03","device-only"],
    [/^(fs\/|file\/|item\/fileChange)/,"D01","device-only"],
    [/^(mcp|item\/mcp)/i,"E04","extension"],
    [/^(marketplace|plugin|app\/)/,"E05","extension"],
    [/^hooks\//,"E06","extension"],
    [/^skills\//,"E03","extension"],
    [/^(model|account|userVerification)/,"C01","identity"],
    [/^(thread\/environment|environment|project)/,"C07","device-only"],
    [/^review\//,"D07","review"],
    [/^(turn|item|thread)\//,"C05","orchestration"],
  ];
  const [,capability,area]=rules.find(([pattern])=>pattern.test(name))??[null,"M06","needs-classification"];
  return {capability,area};
}

export function methodDiff(before,after) {
  const previous=methodIndex(before), current=methodIndex(after);
  const changes=[];
  for(const id of [...new Set([...previous.keys(),...current.keys()])].sort()) {
    const a=previous.get(id),b=current.get(id);
    if(a?.signature===b?.signature)continue;
    const {name,kind}=b??a;
    changes.push({name,kind,change:!a?"added":!b?"removed":"modified",...classify(name)});
  }
  return {before:previous.size,after:current.size,changes};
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
  return {format:1,from,to,automaticEnablement:false,modes};
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const [from,oldDir,to,newDir,out]=process.argv.slice(2);
  if(!out)throw Error("Usage: node harness/runtime-capabilities.mjs FROM_VERSION BEFORE_DIR TO_VERSION AFTER_DIR NEW_REPORT");
  const report=releaseDiff(from,oldDir,to,newDir);
  writeFileSync(out,JSON.stringify(report,null,2)+"\n",{flag:"wx"});
  for(const [kind,mode] of Object.entries(report.modes))console.log(kind,mode.changes.length,"RPC differences");
}
