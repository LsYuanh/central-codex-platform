// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Launch a disposable, loopback-only gateway for the existing device:smoke CLI.
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { join,resolve } from 'node:path';
import { mkdir,mkdtemp,writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { basicWorker } from '../support/v1-tls.mjs';
import assert from 'node:assert/strict';

const dir=await mkdtemp(resolve('target/v1-device-'));
await mkdir(join(dir,'remote-worker'));
await writeFile(join(dir,'remote-worker','app-server'),basicWorker);
const socket=createServer();socket.listen(0,'127.0.0.1');await once(socket,'listening');
const port=socket.address().port;await new Promise(done=>socket.close(done));
const url='127.0.0.1:'+port;
const gateway=spawn(process.execPath,[resolve('services/central-gateway/dist/index.js')],{windowsHide:true,env:{
  ...process.env, TEST_GATEWAY_HOST:'127.0.0.1',TEST_GATEWAY_PORT:String(port),TEST_GATEWAY_STATE_FILE:join(dir,'state.json'),
  CODEX_BIN:process.execPath,PLATFORM_AUDIT_DIR:join(dir,'audit')
}});
try{
  let ready=false;
  for(let i=0;i<160&&!ready;i++){
    if(gateway.exitCode!==null)break;
    try{ready=(await fetch('http://'+url+'/healthz')).ok;}catch{await delay(60);}
  }
  assert(ready,'Loopback device gateway failed to start');
  const run=spawn('npm run device:smoke',{shell:true,stdio:'inherit',windowsHide:true,env:{
    ...process.env,DEVICE_GATEWAY_URL:'ws://'+url+'/ws',DEVICE_AGENT_URL:'ws://'+url+'/ws/agent',
    LOCAL_AGENT_BIN:resolve('target/debug',process.platform==='win32'?'local-agent.exe':'local-agent'),
    LOCALAPPDATA:dir,HOME:dir,YUANZHOU_WORKBENCH_DATA_DIR:join(dir,'workbench')
  }});
  const [code]=await once(run,'exit');assert.equal(code,0);
}finally{if(gateway.exitCode===null){const done=once(gateway,'exit');gateway.kill();await done;}}
