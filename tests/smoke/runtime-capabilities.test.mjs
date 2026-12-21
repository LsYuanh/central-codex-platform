// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import test from "node:test";
import assert from "node:assert/strict";
import {methodDiff,releaseDiff} from "../../harness/runtime-capabilities.mjs";
import {fileURLToPath} from "node:url";
function snapshot(methods,secret="number",unused="boolean") {
  const json_schema={};
  for(const family of ["ClientRequest","ClientNotification","ServerRequest","ServerNotification"]) {
    const names=family==="ClientRequest"?methods:["event"];
    json_schema[family+".json"]=JSON.stringify({
      definitions:{Args:{type:secret,items:{$ref:"#/definitions/Args"}},Other:{type:unused}},
      oneOf:names.map(name=>({properties:{method:{enum:[name]},params:name==="fs/writeFile"?{$ref:"#/definitions/Args"}:{type:"string"}}}))});
  }
  return {json_schema};
}
test("schema report follows reachable refs, tolerates cycles and ignores unrelated type churn",()=>{
  const base=snapshot(["removed","fs/writeFile","turn/start"]);
  const next=snapshot(["fs/writeFile","turn/start","plugin/install"],"string","object");
  assert.deepEqual(methodDiff(base,next).changes.map(v=>[v.name,v.change,v.capability]),[
    ["fs/writeFile","modified","D01"],["plugin/install","added","E05"],["removed","removed","M06"]]);
  assert.throws(()=>methodDiff(base,snapshot(["bad","bad"])),/METHOD_INVALID/);
});
test("reviewed version and archive must match independently; no automatic tool activation",()=>{
  const dir=fileURLToPath(new URL("../../harness/schema",import.meta.url));
  const result=releaseDiff("0.156.1",dir,"0.156.1",dir);
  assert.equal(result.automaticEnablement,false);
  assert.deepEqual(result.modes.experimental.changes,[]);
  assert.ok(result.modes.stable.before>20);
  assert.throws(()=>releaseDiff("0.177.4",dir,"0.156.1",dir),/ARCHIVE_MISMATCH/);
});
