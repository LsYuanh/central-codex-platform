// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Paired real Tauri, real gateway and Agent; the upstream model is a local protocol fixture.
import assert from 'node:assert/strict';
import {writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {startV1Desktop} from '../support/v1-desktop.mjs';
import {startV1Tls} from '../support/v1-tls.mjs';

const fixture=await startV1Tls();
let desktop;
try {
  desktop=await startV1Desktop({port:fixture.port,pairing:await fixture.pairing(),output:fixture.root,native:true});
  const {page,output,deviceId,userId}=desktop;
  assert.equal(userId,fixture.users[0].id);
  assert(deviceId);
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const sample=join(output,'workspace','client-local.txt');
  const marker=randomUUID();
  await writeFile(sample,marker);
  const input=page.locator('.composer-editor');
  await input.fill('local fixture');
  await page.locator('.send-button[type="submit"]').click();
  await page.getByTestId('workbench-toggle').click();
  await page.locator('[data-feature="files"]').click();
  await page.locator('#device-file-path').fill(sample);
  await page.locator('#device-file-path').press('Enter');
  await page.locator('.wb-files pre').getByText(marker).waitFor();
  await writeFile(sample,'客户端外部变更 '+marker);
  await page.locator('.wb-files pre').getByText('客户端外部变更').waitFor();
  await page.screenshot({path:join(output,'paired.png')});
  await page.locator('[data-feature="terminal"]').click();
  const panel=page.locator('.terminal-panel');
  const proof=randomUUID();
  await panel.locator('.terminal-launch textarea').fill("Set-Content -LiteralPath ./proof.txt -Encoding Ascii -NoNewline -Value '"+proof+"'; exit 0");
  await panel.getByRole('button',{name:'运行命令',exact:true}).click();
  const proofPath=join(output,'workspace','proof.txt');
  await assert.rejects(readFile(proofPath),{code:'ENOENT'});
  await panel.getByRole('button',{name:'确认',exact:true}).click();
  await panel.getByText('退出码 0',{exact:true}).waitFor();
  assert.equal(await readFile(proofPath,'utf8'),proof);
  await page.screenshot({path:join(output,'paired-terminal.png')});
  await page.locator('[data-feature="receipt"]').click();
  const receipt=page.locator('.wb-receipt').filter({hasText:'terminal.open'}).first();
  await receipt.waitFor();
  const operation=await receipt.getByRole('button').innerText();
  assert.ok(operation);
  await page.getByRole('combobox',{name:'筛选结果'}).selectOption('succeeded');
  await receipt.getByText(operation,{exact:true}).waitFor();
  await receipt.getByRole('button').click();
  await page.getByRole('textbox',{name:'操作 ID'}).waitFor();
  await page.locator('.wb-files [role="status"]').waitFor({state:'hidden'});
  assert.equal(await page.getByRole('textbox',{name:'操作 ID'}).inputValue(),operation);
  assert.equal(await page.locator('.wb-receipt').count(),1);
  assert.ok(!(await receipt.innerText()).includes(proof));
  await page.screenshot({path:join(output,'paired-receipt.png')});
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,output,checks:['paired native WSS','client input','file preview','external change','confirmed PTY write and readback','scoped receipt list, filter and status']}));
} catch(err){
  await desktop?.page.screenshot({path:join(fixture.root,'failed.png')}).catch(()=>{});
  console.error('Run artifacts:',fixture.root);
  throw err;
}finally{
  if(desktop) {
    await desktop.page.evaluate(async gateway=>{await window.__TAURI_INTERNALS__.invoke('platform_account',{gateway,action:'disconnect',input:{}});},desktop.gatewayUrl).catch(()=>{});
    await desktop.close();
  }
  await fixture.close();
}
