// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// The QA WebView's audio source is replaced before interacting with the
// recorder. Never invoke a real microphone during this smoke.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { startV1Workbench } from '../support/v1-workbench.mjs';
import { syntheticSpeech } from './v1-voice-fixture.mjs';

assert(process.argv.includes('--native'),'Voice IPC requires the isolated Tauri harness');
const {wav}=syntheticSpeech();
const en=process.argv.includes('--en');
const tr=(cn,english)=>en?english:cn;
const fixture=await startV1Workbench({native:true,language:en?'en':'zh-CN'});
const {page,output,errors,calls}=fixture;
try{
  const guarded=await page.evaluate(base64=>{
    const fixture={streams:[],contexts:[],pending:[],mode:'voice'};
    const getFixture=async()=>{
      if(fixture.mode==='deny')throw new DOMException('Synthetic denial','NotAllowedError');
      const context=new AudioContext({sampleRate:16000});
      fixture.contexts.push(context);
      await context.resume();
      const bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));
      const sample=await context.decodeAudioData(bytes.buffer);
      const destination=context.createMediaStreamDestination();
      const player=context.createBufferSource();
      player.buffer=sample;player.connect(destination);
      fixture.streams.push(destination.stream);
      if(fixture.mode==='delayed')await new Promise(resolve=>fixture.pending.push(resolve));
      player.start(context.currentTime+0.25);
      return destination.stream;
    };
    // Failure to install the fake source must abort the test.
    Object.defineProperty(navigator.mediaDevices,'getUserMedia',{value:getFixture,writable:false,configurable:false});
    window.voiceFixture=fixture;
    return navigator.mediaDevices.getUserMedia===getFixture;
  },wav.toString('base64'));
  assert.equal(guarded,true);
  const trigger=page.getByTestId('voice-input');
  const panel=page.locator('.voice-dialog');
  const button=(cn,english)=>panel.getByRole('button',{name:tr(cn,english),exact:true});
  const transcript=panel.locator('textarea');
  const editor=page.locator('.composer-editor');
  await editor.fill('草稿保留');
  const show=async()=>{
    await trigger.click();
    await panel.getByRole('combobox').selectOption('windows:zh-CN');
  };
  async function ensureStopped(){
    await page.waitForFunction(()=>window.voiceFixture.streams.every(stream=>stream.getTracks().every(track=>track.readyState==='ended')));
  }
  const mode=value=>page.evaluate(value=>{window.voiceFixture.mode=value;},value);
  await show();
  await mode('deny');
  await button('开始录音','Start recording').click();
  await panel.getByRole('alert').filter({hasText:tr('未获准','denied')}).waitFor();
  await button('关闭','Close').click();
  await show();
  await mode('delayed');
  await button('开始录音','Start recording').click();
  await page.waitForFunction(()=>window.voiceFixture.pending.length===1);
  await button('取消并清除','Cancel and discard').click();
  await page.evaluate(()=>window.voiceFixture.pending.shift()());
  await ensureStopped();
  assert.equal(await editor.textContent(),'草稿保留');
  await show();
  await mode('voice');
  await button('开始录音','Start recording').click();
  await panel.locator('.voice-level').waitFor();
  await page.screenshot({path:join(output,'voice-recording.png')});
  await page.waitForFunction(()=>document.querySelector('.voice-level')?.textContent?.includes('4s'));
  await button('停止录音','Stop recording').click();
  await ensureStopped();
  await Promise.race([button('插入草稿','Insert into draft').waitFor(),panel.getByRole('alert').waitFor().then(()=>{throw Error('Recorder failure');})]);
  assert.match(await transcript.inputValue(),/今天|天气|你好|很好/);
  assert.equal(await editor.textContent(),'草稿保留');
  await transcript.fill('核对后的文字');
  await page.screenshot({path:join(output,'voice-review.png')});
  await button('插入草稿','Insert into draft').click();
  await page.waitForFunction(()=>document.querySelector('.composer-editor')?.textContent?.includes('核对后的文字'));
  assert.equal(await editor.textContent(),'草稿保留 核对后的文字');
  await show();
  await panel.locator('input[type=file]').setInputFiles({name:'synthetic.wav',mimeType:'audio/wav',buffer:wav});
  await button('插入草稿','Insert into draft').waitFor();
  assert.match(await transcript.inputValue(),/今天|天气|你好|很好/);
  await button('关闭','Close').click();
  await show();
  await button('开始录音','Start recording').click();
  await panel.locator('.voice-level').waitFor();
  await fixture.disconnectAgent();
  await ensureStopped();
  assert.equal(await editor.textContent(),'草稿保留 核对后的文字');
  assert(!calls.some(item=>item.family==='voice'||item.operation==='turn.start'));
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,output,english:en,source:'synthetic only',checks:['permission denial','late access','indicator','stop','Windows offline speech','draft insertion','file import','disconnect']}));
}catch(error){
  await page.screenshot({path:join(output,'voice-failed.png')}).catch(()=>{});
  console.error(JSON.stringify({output,errors,phase:await page.locator('.voice-dialog').textContent().catch(()=>null)}));
  throw error;
}finally{
  await page.evaluate(()=>Promise.all(window.voiceFixture?.contexts.map(c=>c.close())??[])).catch(()=>{});
  await fixture.close();
}
