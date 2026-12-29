// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Windows-only, isolated WinForms application and loopback Agent. The fixture
// can act only on its own controls and its paired Agent's native consent strip.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
export async function until(get,accept,label,timeout=7000) {
  const end=Date.now()+timeout;
  let last;
  do {
    last=await get();
    if(accept(last))return last;
    await delay(80);
  }while(Date.now()<end);
  const diagnostic=typeof last==='object'&&last!==null
    ?[last.phase,last.reason,last.stage].filter(Boolean).join(' '):String(last);
  throw Error(label+' failed. Last state '+diagnostic);
}

export async function startComputerFixture({deferFocus=false}={}) {
  assert.equal(process.platform,'win32','Requires a Windows interactive desktop');
  const output=await mkdtemp(resolve('target','v1-computer-'));
  const framework=join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319');
  const exe=join(output,'YuanWindowFixture.exe');
  execFileSync(join(framework,'csc.exe'),[
    '/nologo','/target:winexe','/out:'+exe,'/reference:System.Windows.Forms.dll','/reference:System.Drawing.dll','/reference:Accessibility.dll',
    '/reference:System.Management.dll',
    ...['UIAutomationClient','UIAutomationTypes','WindowsBase'].map(name=>'/reference:'+join(framework,'WPF',name+'.dll')),
    resolve('tests/smoke/v1-computer-fixture.cs'),
  ],{windowsHide:true,stdio:'inherit'});
  const qa=spawn(exe,['0'],{windowsHide:false,stdio:['pipe','pipe','inherit']});
  qa.stdin.on('error',()=>{}); // A fixture exit is reported by the response reader.
  const lines=createInterface({input:qa.stdout})[Symbol.asyncIterator]();
  async function cmd(name) {
    if(name)qa.stdin.write(name+'\n');
    let timer;
    try {
      const {done,value}=await Promise.race([lines.next(),new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error('Fixture timeout '+(name??'startup'))),7000);
      })]);
      assert(!done,'Fixture unexpectedly stopped');
      if(value.startsWith('ERROR'))throw Error(value);
      return value;
    } finally {clearTimeout(timer);}
  }
  async function close() {
    if(qa.exitCode===null && qa.signalCode===null) {
      const ended=once(qa,'exit');
      qa.stdin.end('close\n');
      const closing=setTimeout(()=>qa.kill(),2000);
      try {await ended;} finally {clearTimeout(closing);}
    }
  }
  try {
    assert.equal(await cmd(),'ready');
    assert.equal(await cmd('pid'),String(qa.pid));
    assert.equal(await cmd('protected'),'no','Fixture must be an ordinary non-privileged process');
    if(!deferFocus&&await cmd('focused')!=='True') {
      console.log('Waiting for foreground on the disposable YuanZhou QA synthetic window.');
      await until(()=>cmd('focused'),result=>result==='True','QA foreground',45000);
    }
    return {qa,cmd,close};
  } catch(error) { await close(); throw error; }
}
