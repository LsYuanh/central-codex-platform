// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtempDisposable, realpath } from 'node:fs/promises';
import { resolve,dirname } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function temporaryBrowserStore() {
  await mkdir('target',{recursive:true});
  const root=await realpath('target');
  const temporary=await mkdtempDisposable(resolve(root,'v1-browser-disposable-'));
  return {
    env:{YUANZHOU_WORKBENCH_DATA_DIR:temporary.path},
    async close(){
      const path=await realpath(temporary.path);
      assert.equal(dirname(path),root);
      assert.equal(path,temporary.path);
      // Windows may briefly retain a process-owned file lock after exit.
      for(let attempt=0;;attempt++){
        try { await temporary.remove(); break; }
        catch(error) {
          if(attempt>=35 || !['EBUSY','EPERM','ENOTEMPTY'].includes(error.code))throw error;
          await delay(200);
        }
      }
      await assert.rejects(realpath(path),{code:'ENOENT'});
    },
  };
}

export async function startBrowserFixture() {
  const requests=[];
  const server=createServer((req,res)=>{
    const url=new URL(req.url,'http://127.0.0.1/');
    requests.push({path:url.pathname,method:req.method,query:url.searchParams.get('q')});
    if(url.pathname==='/favicon.ico'){res.writeHead(204).end();return;}
    if(url.pathname==='/redirect'){res.writeHead(302,{location:'/two'}).end();return;}
    if(url.pathname==='/bytes'){
      res.writeHead(200,{'content-type':'application/octet-stream'});
      res.end(Buffer.from([0,1,2,3,4,255]));return;
    }
    const html=body=>res.writeHead(200,{'content-type':'text/html; charset=utf-8'})
      .end('<!doctype html><html><head><meta charset=utf-8><title>Local browser fixture</title><style>body{padding:16px;font:18px system-ui}button,input,a{margin:8px;padding:10px}h1{color:#a12448}</style></head><body>'+body+'</body></html>');
    if(url.pathname==='/two'){html('<h1>Second local page</h1><a href="/">Home</a>');return;}
    if(url.pathname==='/search'){html('<h1>Local search</h1><a href="/two">Fixture result</a><a href="javascript:void(0)">bad scheme</a>');return;}
    if(url.pathname==='/login'){html('<h1>Manual input</h1><input type="password" aria-label="Private field">');return;}
    if(url.pathname==='/post'){html('<h1>Accepted fixture form</h1>');return;}
    html([
      '<h1>本机浏览器验收</h1>',
      '<p id="result">Ready</p><p id="identity"></p>',
      '<input id="field" aria-label="文本框"><button id="save">应用文字</button>',
      '<a href="/two">下一页</a><button id="replace">替换元素</button>',
      '<button id="store">设置本机标记</button><button id="auto">尝试未授权提交</button>',
      '<form method="post" action="/post"><button type="submit">提交本机表单</button></form>',
      '<p style="margin-top:1800px">Bottom of local page</p>',
      '<script>const byId=id=>document.getElementById(id);',
      'byId("save").onclick=()=>byId("result").textContent="收到 "+byId("field").value;',
      'byId("replace").onclick=()=>byId("field").replaceWith(byId("field").cloneNode());',
      'byId("auto").onclick=()=>fetch("/post",{method:"POST"}).catch(()=>{});',
      'byId("identity").textContent=localStorage.fixtureLabel||"No local label";',
      'byId("store").onclick=()=>{localStorage.fixtureLabel="Saved local label";byId("identity").textContent=localStorage.fixtureLabel;};',
      '</script>',
    ].join(''));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {url:'http://127.0.0.1:'+server.address().port+'/',requests,
    close:()=>new Promise(done=>{server.close(done);server.closeAllConnections();})};
}
