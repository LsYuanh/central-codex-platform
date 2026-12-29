// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Use only fixed, repository-owned programs and disposable fixtures. There is
// deliberately no production endpoint, credential or installation argument.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {access,readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=fileURLToPath(new URL('../../',import.meta.url));
const [suite='core',...options]=process.argv.slice(2);
const suites=['core','gateway','profile','endurance','windows','desktop'];
if(suite==='--help'){
  console.log('npm run verify:v1 -- [core|gateway|profile|endurance|windows|desktop] [--en]\nSee docs/开发指南.md for prerequisites. Windows runs are serial.');
  process.exit(0);
}
assert(suites.includes(suite)&&(!options.length||(suite==='desktop'&&options.length===1&&options[0]==='--en')),'Unexpected suite or arguments. Run with --help.');
const env={...process.env};
delete env.AUDIT_ONLY; // An inherited audit-only override would skip the Worker tests.
const steps=[];
const smoke=(name,...args)=>steps.push(['tests/smoke/'+name+'.mjs',...args]);
const series=names=>names.forEach(name=>smoke(name));
const batch=names=>steps.push(['--test','--test-concurrency=2',...names.map(name=>'tests/smoke/'+name+'.mjs')]);
await access(resolve(root,'services/central-gateway/dist/index.js'));
if(suite==='core'){
  batch(['runtime-capabilities.test','runtime-trial.test','turn-reconciliation-smoke','gateway-storage-smoke','restore-worker-snapshot.test',
    'model-stream-recovery.test','model-transport-error.test',
    'agent-orchestration-smoke','v1-steering','v1-fair-admission','v1-question-recovery',
    'v1-history-action-smoke','v1-schedule-smoke','v1-memory','v1-model-selection',
    'v1-model-grant','v1-attachment-media','v1-computer-tasks']);
  series(['harness-state-smoke','device-approvals-smoke','thread-pagination-client-smoke','v1-shortcuts','v1-attention','v1-browser-client',
    'v1-terminal-client','v1-voice-client','worker-manager-smoke','worker-manager-drain-smoke',
    'worker-manager-start-timeout-smoke','capacity-policy-smoke']);
} else if(suite==='endurance'){
  smoke('v1-worker-endurance');
} else if(suite==='profile'){
  smoke('v1-state-profile');
} else if(suite==='gateway'){
  smoke('thread-pagination-gateway-smoke','--dist');
  series(['v1-schedule-gateway','v1-history-action-gateway','v1-model-media-gateway',
    'task-control-gateway-smoke','steering-gateway-smoke','worker-routing-smoke']);
  smoke('v1-steering-gateway','--timeout');
  for(const argument of ['--device-approval','--agents','--client-updates','--transport'])smoke('worker-routing-smoke',argument);
} else {
  assert.equal(process.platform,'win32','This suite requires a Windows test machine');
  env.AGENT_SMOKE_BINARY=resolve(root,'target/debug/local-agent.exe');
  env.LOCAL_AGENT_BIN=env.AGENT_SMOKE_BINARY;
  await access(env.AGENT_SMOKE_BINARY);
  if(suite==='windows'){
    await access(resolve(root,'target/debug/examples/central-live-client.exe'));
    series(['v1-deferred-ui','markdown-ui-smoke','harness-workspace-smoke','document-capacity-smoke','v1-git-hosting']);
    series(['v1-capabilities','v1-device-smoke','v1-multi-device','v1-cross-device','v1-git-smoke','v1-git-worktree-smoke','v1-git-ignored',
      'v1-terminal-agent','v1-extensions-agent','v1-artifacts-smoke','v1-browser-agent','v1-voice-agent',
      'client-update-session-smoke','skills-smoke','project-gateway-smoke','harness-gateway-smoke',
      'v1-computer-smoke','v1-computer-gateway','v1-computer-edge']);
  }else{
    env.V1_NATIVE_EXE=resolve(root,'target/v1-desktop-qa.exe');
    const qa=await readFile(env.V1_NATIVE_EXE);
    assert(qa.includes(Buffer.from('com.centralcodex.harnessqa.v1')),'Build the isolated QA executable first');
    if(!options.length){
      for(const name of ['v1-tls-workbench','v1-tray-lifecycle','v1-thread-recovery-ui','v1-model-media-native'])smoke(name,'--native');
    }
    for(const name of ['thread-pagination-ui-smoke','v1-sidebar-window','v1-task-reconnect-ui','agent-panel-ui-smoke','v1-history-action-ui',
      'v1-schedule-ui','v1-model-ui','v1-attachment-ui','v1-git-ui-smoke','v1-terminal-ui','v1-artifacts-ui-smoke',
      'v1-ocr-ui','v1-files-ui','v1-browser-ui','v1-computer-ui-smoke','v1-computer-task-ui','v1-commands-ui','v1-command-switch','v1-voice-ui','v1-extensions-ui','v1-memory-ui'])
      smoke(name,'--native',...options);
  }
}
const started=Date.now();
for(const [i,args] of steps.entries()){
  console.log('\n['+suite+' '+(i+1)+'/'+steps.length+'] node '+args.join(' '));
  // Preserve inherited output for test diagnostics and never use an interactive shell.
  await new Promise((done,fail)=>{
    const child=spawn(process.execPath,args,{env,cwd:root,stdio:'inherit',windowsHide:true});
    child.once('error',fail);
    child.once('exit',(code,signal)=>code===0?done():fail(new Error('Failed '+args.join(' ')+' ('+(signal??code)+')')));
  });
}
console.log(JSON.stringify({suite,options,passed:steps.length,elapsedMs:Date.now()-started,scope:'isolated fixtures only'}));
