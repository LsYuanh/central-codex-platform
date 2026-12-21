// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {startV1Tls} from '../support/v1-tls.mjs';
import {proofWorker} from '../support/v1-proof-worker.mjs';
import {compare,probe,profile,preflight} from '../support/v1-device-proof.mjs';

const run=randomUUID();
const env={QA_CA_FILE:'ca.pem',QA_PAIR_CODE_FILE:'code',QA_SLOT:'A1',QA_RUN_ID:run,QA_MODEL:'selected'};
for(const url of ['ws://localhost:1/ws','wss://localhost:4510/ws','wss://localhost:04510/ws','wss://localhost:9000/ws?x=1',
                  'wss://example.org:9020/ws','wss://me@localhost:9010/ws','wss://localhost:99999/ws']){
  assert.throws(()=>profile({...env,HARNESS_GATEWAY_URL:url}),/QA_GATEWAY_INVALID/);
}
const service=await startV1Tls({worker:proofWorker});
try{
  const rows=[];
  for(const slot of ['A1','B1','A2','B2']){
    const pairPath=join(service.root,slot);
    // Check mode only inspects file metadata. Consume the real one-use code in memory.
    await writeFile(pairPath,'placeholder',{flag:'wx'});
    const config=profile({...env,QA_SLOT:slot,QA_CA_FILE:service.caPath,QA_PAIR_CODE_FILE:pairPath,HARNESS_GATEWAY_URL:service.gateway});
    const authority=await preflight(config);
    const code=await service.issue(slot.startsWith('A')?0:1);
    const {report}=await probe({...config,model:'fixture'},code,authority);
    assert(!JSON.stringify(report).includes(code));
    rows.push({...report,scope:'loopback'});
    console.log('PASS isolated native proof, history and self-revocation '+slot);
  }
  const check=rows=>compare(rows,{fixture:true});
  assert.equal(check(rows).devices,4);
  assert.throws(()=>compare(rows),/INVALID_EVIDENCE/);
  const change=fields=>rows.map((row,i)=>i?row:{...row,...fields});
  assert.throws(()=>check(change({run:'old'})),/DIFFERENT_RUNS/);
  assert.throws(()=>check(change({revoked:false})),/INVALID_EVIDENCE/);
  assert.throws(()=>check(change({owner:rows[1].owner})),/WRONG_OWNERS/);
  assert.throws(()=>check(change({proof:rows[1].proof})),/DUPLICATE_RESULT/);
  const fake=rows.map(row=>({...row,model:'selected',scope:'isolated-central'}));
  assert.throws(()=>compare(fake),/SAME_HOST/);
  assert.equal(compare(fake.map(row=>row.slot.endsWith('1')?row:{...row,machine:row.proof})).users,2);
  console.log('PASS report consistency checks using synthetic records only');
  // A real-model-only plan cannot pass against this Worker. Check error cleanup
  // without sending a real model request or using any operator credentials.
  const probeEnv={...process.env,...env,HARNESS_GATEWAY_URL:service.gateway,QA_CA_FILE:service.caPath,
    QA_PAIR_CODE_FILE:join(service.root,'plan-code'),QA_MODEL:'test-only-model'};
  delete probeEnv.QA_HANDOFF_FILE;
  await writeFile(probeEnv.QA_PAIR_CODE_FILE,await service.issue(),{mode:0o600,flag:'wx'});
  const exec=promisify(execFile);
  const opts={env:probeEnv,windowsHide:true,timeout:45000};
  const result=await exec(process.execPath,['scripts/maintenance/v1-cross-device.mjs','check'],opts);
  assert.deepEqual(JSON.parse(result.stdout),{ready:true,connected:false,modelRequested:false});
  await assert.rejects(exec(process.execPath,['tests/smoke/task-control-live-smoke.mjs'],opts),
    error=>error.code===1&&error.stderr.includes('QA_PLAN_GOAL_FAILED')&&!error.stderr.includes('QA_CLEANUP_UNCONFIRMED'));
  assert.equal((await service.request('/healthz')).devices,0);
  console.log('PASS offline preflight and disposal on rejected model plan');
}finally{await service.close();}
