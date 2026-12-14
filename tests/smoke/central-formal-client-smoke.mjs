// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import {remoteRoot, sshTarget, formalGateway, sshKey, remoteCommand} from '../../scripts/maintenance/operator-config.mjs';
// Explicit operator acceptance against the authorized central LAN endpoint.
// SSH manages test pairing only; inference/client runtime still uses WSS+Local Agent.
import {spawn,execFileSync} from 'node:child_process';
import {mkdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
if(process.platform!=='win32')throw Error('WINDOWS_REQUIRED');
const model=process.env.CENTRAL_QA_MODEL??'gpt-6-astra';
if(!['gpt-6-astra','gpt-6-sol','gpt-6.2-sol','gpt-6.2-astra','gpt-6.3-astra'].includes(model))throw Error('INVALID_QA_MODEL');
const remote=remoteRoot();
// The deployed Mac checkout is migrated separately from this local workspace.
const remoteLayout=process.env.CENTRAL_REMOTE_SOURCE_LAYOUT??'root';
if(!['legacy','root'].includes(remoteLayout))throw Error('INVALID_REMOTE_SOURCE_LAYOUT');
const remoteManagement=remoteLayout==='root'?'scripts/maintenance/macos-formal-management.mjs':'spikes/local-dev/scripts/macos-formal-management.mjs';
const sshArgs=['-i',sshKey(),'-o','BatchMode=yes',sshTarget()];
function management(action,id){
  if(id&&!/^[a-f0-9-]{36}$/.test(id))throw Error('INVALID_DEVICE_ID');
  const command=remoteCommand(`${remote}/${remoteManagement}`, [action, ...(id ? [id] : [])], {formal:true});
  const bytes=execFileSync('ssh.exe',[...sshArgs,command],{windowsHide:true,timeout:30000,maxBuffer:65536});
  try{return JSON.parse(bytes);}finally{bytes.fill(0);}
}
const output=path.join(root,'target/central-macos/formal-client',String(Date.now()));
mkdirSync(path.join(output,'workspace'),{recursive:true});
const bundled=process.argv.includes('--bundle');
const installed=process.argv.includes('--installed');
const legacyWorkspace=process.argv.includes('--legacy');
const projects=process.argv.includes('--projects');
const skills=process.argv.includes('--skills');
const creator=process.argv.includes('--creator-explicit')?'explicit':process.argv.includes('--creator-implicit')?'implicit':undefined;
if(creator&&(skills||projects||legacyWorkspace||installed))throw Error('CREATOR_REQUIRE_CURRENT_AGENT_ONLY');
if(skills&&(projects||legacyWorkspace||installed))throw Error('SKILLS_REQUIRE_CURRENT_AGENT_ONLY');
if(projects&&legacyWorkspace)throw Error('PROJECTS_REQUIRE_CLIENT_PATHS');
if(legacyWorkspace&&installed)throw Error('CHOOSE_LEGACY_OR_INSTALLED');
const pair=management(bundled?'pair-bundle':'pair');
// The native five-minute ceiling uses the client clock. Allow transport time
// for the observed sub-second central clock lead without changing code expiry.
if(bundled)await new Promise(resolve=>setTimeout(resolve,2000));
const child=spawn(process.execPath,[path.join(root,'scripts/maintenance/central-live-client-qa.mjs'),'--formal-4510'],{cwd:root,stdio:['pipe','pipe','pipe'],windowsHide:true});
const config={gateway:formalGateway(),caPath:bundled?'':path.join(root,'target/central-macos/formal-ca.pem'),code:pair.code,agentBinary:legacyWorkspace?path.resolve(root,'artifacts/client-paths-20260914/windows-installed-before/local-agent.exe'):installed?path.join(process.env.LOCALAPPDATA,'远舟/local-agent.exe'):path.join(root,'target/debug/local-agent.exe'),helperBinary:path.join(root,'target/debug/examples/central-live-client.exe'),workspace:path.join(output,'workspace'),output:path.join(output,'client-result.json'),model,legacyWorkspace};
if(projects)config.projects=true;
if(skills)config.skills=true;
if(creator)config.creator=creator;
if(process.argv.includes('--read-only'))config.readOnly=true;
const bytes=Buffer.from(JSON.stringify(config)+'\n');child.stdin.write(bytes,()=>bytes.fill(0));pair.code='';config.code='';
let buffer='',deviceId,failed=false;const phases=[];
child.stdout.on('data',chunk=>{buffer+=chunk;let end;while((end=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,end);buffer=buffer.slice(end+1);try{
  const value=JSON.parse(line);phases.push(value);if(value.deviceId)deviceId=value.deviceId;
  if(value.phase==='completed')management('revoke',deviceId);
  if(value.phase==='failed')failed=true;
  console.log(JSON.stringify(value));
}catch{failed=true;console.log(JSON.stringify({phase:'failed',code:'FORMAL_CONTROLLER_FAILED'}));child.stdin.end();}}});
child.stderr.on('data',()=>{});
const timer=setTimeout(()=>child.stdin.end(),290000);
child.on('close',code=>{clearTimeout(timer);if(failed&&deviceId){try{management('revoke',deviceId);}catch{}}
  writeFileSync(path.join(output,'controller-result.json'),JSON.stringify({code,phases},null,2));
  process.exitCode=code===0&&!failed?0:1;console.log(JSON.stringify({output,passed:process.exitCode===0}));
});
