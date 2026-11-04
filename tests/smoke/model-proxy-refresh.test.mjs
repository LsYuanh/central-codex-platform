// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {ModelProxyRefresher} from '../../services/central-gateway/dist/model-proxy.js';
import {explainRuntimeError} from '../../services/central-gateway/dist/remote-workspace.js';

test('concurrent requests share discovery, later requests refresh, and stale replies cannot restore old settings',async()=>{
  const sent=[];const refresh=new ModelProxyRefresher(id=>sent.push(id));
  const a=refresh.refresh(),b=refresh.refresh();assert.equal(a,b);assert.equal(sent.length,1);
  refresh.accept(sent[0],{httpsProxy:'http://127.0.0.1:10808'});
  assert.equal((await a).httpsProxy,'http://127.0.0.1:10808');
  const c=refresh.refresh();assert.equal(sent.length,2);
  refresh.accept(sent[0],{httpsProxy:'http://127.0.0.1:10808'});
  assert.equal(refresh.status().state,'checking');
  refresh.accept(sent[1],{});assert.deepEqual(await c,{});assert.equal(refresh.status().state,'ready');
  refresh.close();await assert.rejects(refresh.refresh(),/MODEL_PROXY_REFRESH_UNAVAILABLE/);
});

test('invalid/error/late native results fail closed; a subsequent valid lookup recovers',async()=>{
  let id;const refresh=new ModelProxyRefresher(value=>{id=value;},30);
  for(const [proxy,code] of [[undefined,'MODEL_PROXY_SYSTEM_UNAVAILABLE'],[{httpsProxy:'socks5://secret.invalid:1'}], [undefined,'PRIVATE_PASSWORD']]){
    const p=refresh.refresh();refresh.accept(id,proxy,code);
    await assert.rejects(p,/^Error: MODEL_PROXY_(SYSTEM_UNAVAILABLE|CONFIG_INVALID)$/);
    assert.equal(refresh.status().state,'unavailable');
  }
  const timeout=assert.rejects(refresh.refresh(),/MODEL_PROXY_REFRESH_TIMEOUT/);
  const old=id;await delay(40);await timeout;
  const recovery=refresh.refresh();refresh.accept(old,{});assert.equal(refresh.status().state,'checking');
  refresh.accept(id,{});await recovery;
  const stopping=refresh.refresh();refresh.close();await assert.rejects(stopping,/MODEL_PROXY_REFRESH_UNAVAILABLE/);
  refresh.accept(id,{});assert.equal(refresh.status().state,'unavailable');
});

test('native send failure and user-facing errors never expose private diagnostics or request a restart',async()=>{
  const refresh=new ModelProxyRefresher(()=>{throw Error('PRIVATE_PROXY_PASSWORD');});
  await assert.rejects(refresh.refresh(),{message:'MODEL_PROXY_REFRESH_UNAVAILABLE'});
  for(const code of ['MODEL_PROXY_REFRESH_TIMEOUT','MODEL_PROXY_SYSTEM_UNAVAILABLE','MODEL_PROXY_CONFIG_INVALID']){
    const text=explainRuntimeError(code+': PRIVATE_PROXY_PASSWORD');
    assert(text.includes('尚未发送'));assert(text.includes('自动重新检查代理'));
    assert(!text.includes('PRIVATE_PROXY_PASSWORD'));assert(!text.includes('检查授权'));
  }
  refresh.close();
});
