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

test("response-only changes are visible, environment shape does not prove routing, external methods stay separate",()=>{
  const before=snapshot(["environment/info"]);
  const prior=JSON.parse(before.json_schema["ClientRequest.json"]);
  prior.definitions.EnvironmentInfoParams={type:"object"};
  prior.oneOf[0].properties.params={$ref:"#/definitions/EnvironmentInfoParams"};
  before.json_schema["ClientRequest.json"]=JSON.stringify(prior);
  const after=structuredClone(before);
  after.json_schema["v2/EnvironmentInfoResponse.json"]=JSON.stringify({properties:{cwd:{type:"string"}}});
  after.json_schema["v2/EnvironmentAddParams.json"]=JSON.stringify({required:["execServerUrl"]});
  const diff=methodDiff(before,after);
  assert.deepEqual(diff.changes,[]);
  assert.deepEqual(diff.responses,[{file:"v2/EnvironmentInfoResponse.json",change:"added",candidateMethods:["ClientRequest:environment/info"]}]);
  assert.deepEqual(diff.environment.registration.required,["execServerUrl"]);
  assert.equal(diff.environment.verifiedDeviceRouting,false);
  const report=methodDiff(snapshot(["thread/read"]),snapshot(["thread/read","remoteControl/pairing/start"]));
  assert.equal(report.changes[0].capability,"E11");
  assert.equal(report.changes[0].target,"external");
  assert.equal(report.changes[0].adapter,null);
  assert.ok(report.changes[0].tests.includes("T08"));
});

test("response hints include nullable and no-parameter requests but exclude notifications",()=>{
  const before=snapshot([]);
  const after=snapshot(["account/rateLimits/read","configRequirements/read","thread/metadata/list","account/voiceSettings/read"]);
  const methods=JSON.parse(after.json_schema["ClientRequest.json"]);
  methods.definitions.GetAccountRateLimitsParams={type:"object"};
  methods.oneOf[0].properties.params={anyOf:[{$ref:"#/definitions/GetAccountRateLimitsParams"},{type:"null"}]};
  methods.oneOf[1].properties.params={type:"null"};
  after.json_schema["ClientRequest.json"]=JSON.stringify(methods);
  after.json_schema["ServerNotification.json"]=JSON.stringify(methods);
  for(const type of ["ConfigRequirements","GetAccountRateLimits"])after.json_schema[type+"ReadResponse.json"]="{}";
  const diff=methodDiff(before,after);
  assert.equal(diff.changes.find(x=>x.name==="thread/metadata/list").capability,"C03");
  assert.equal(diff.changes.find(x=>x.name==="account/voiceSettings/read").capability,"M05");
  assert.deepEqual(diff.responses.map(r=>r.candidateMethods),[["ClientRequest:configRequirements/read"],[]]);
  after.json_schema["GetAccountRateLimitsResponse.json"]="{}";
  const result=methodDiff(before,after);
  assert.deepEqual(result.responses.find(r=>r.file==="GetAccountRateLimitsResponse.json").candidateMethods,["ClientRequest:account/rateLimits/read"]);
});
