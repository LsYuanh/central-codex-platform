// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import http from 'node:http';
import https from 'node:https';
import {BlockList, isIP} from 'node:net';
import type {Duplex} from 'node:stream';
import {randomBytes} from 'node:crypto';

export type ModelProxy = {httpProxy?:string;httpsProxy?:string;noProxy?:string};
export const modelProxyErrorCodes = new Set([
  'MODEL_PROXY_CONFIG_INVALID','MODEL_PROXY_CONFIG_UNAVAILABLE','MODEL_PROXY_URL_INVALID',
  'MODEL_PROXY_SYSTEM_UNAVAILABLE','MODEL_PROXY_SYSTEM_UNSUPPORTED','MODEL_PROXY_REFRESH_TIMEOUT',
  'MODEL_PROXY_REFRESH_UNAVAILABLE',
]);

/** One native lookup per concurrent batch. Never reuse a successful startup snapshot on failure. */
export class ModelProxyRefresher {
  private pending?:{id:string;promise:Promise<ModelProxy>;resolve:(proxy:ModelProxy)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout};
  private stopped=false;
  private current:{state:'checking'|'ready'|'unavailable';code?:string}={state:'checking'};
  constructor(private readonly send:(id:string)=>void,private readonly timeoutMs=5000){}
  status(){return {...this.current};}
  refresh():Promise<ModelProxy>{
    if(this.stopped)return Promise.reject(Error('MODEL_PROXY_REFRESH_UNAVAILABLE'));
    if(this.pending)return this.pending.promise;
    const id=randomBytes(16).toString('hex');
    let resolve!:(proxy:ModelProxy)=>void,reject!:(error:Error)=>void;
    const promise=new Promise<ModelProxy>((yes,no)=>{resolve=yes;reject=no;});
    const timer=setTimeout(()=>this.fail('MODEL_PROXY_REFRESH_TIMEOUT'),this.timeoutMs);timer.unref();
    this.pending={id,promise,resolve,reject,timer};this.current={state:'checking'};
    try{this.send(id);}catch{this.fail('MODEL_PROXY_REFRESH_UNAVAILABLE');}
    return promise;
  }
  private fail(code:string){
    const pending=this.pending;if(!pending)return;
    this.pending=undefined;clearTimeout(pending.timer);this.current={state:'unavailable',code};pending.reject(Error(code));
  }
  accept(id:string,proxy:unknown,errorCode?:unknown){
    // Timed-out replies cannot overwrite newer lookups or revive a stopped host.
    if(!this.pending||this.pending.id!==id)return;
    if(errorCode!==undefined){this.fail(typeof errorCode==='string'&&modelProxyErrorCodes.has(errorCode)?errorCode:'MODEL_PROXY_CONFIG_INVALID');return;}
    let validated:ModelProxy;try{validated=validateModelProxy(proxy);}catch{this.fail('MODEL_PROXY_CONFIG_INVALID');return;}
    const pending=this.pending;this.pending=undefined;clearTimeout(pending.timer);
    this.current={state:'ready'};pending.resolve(validated);
  }
  close(){this.stopped=true;this.fail('MODEL_PROXY_REFRESH_UNAVAILABLE');}
}
/** This DTO comes only from the native parent's private bootstrap, never a Worker or renderer. */
export function validateModelProxy(value:unknown):ModelProxy {
  const fail=():never=>{throw Error('MODEL_PROXY_CONFIG_INVALID');};
  if(!value||typeof value!=='object'||Array.isArray(value))return fail();
  const v=value as Record<string,unknown>;
  if(Object.keys(v).some(k=>!['httpProxy','httpsProxy','noProxy'].includes(k)))return fail();
  for(const key of ['httpProxy','httpsProxy'])if(v[key]!==undefined){
    if(typeof v[key]!=='string'||v[key].length>4096||/[\x00-\x1f\x7f]/.test(v[key]))return fail();
    let url:URL;try{url=new URL(v[key]);}catch{return fail();}
    if(!['http:','https:'].includes(url.protocol)||!url.hostname||url.pathname!=='/'||url.search||url.hash)return fail();
  }
  if(v.noProxy!==undefined&&(typeof v.noProxy!=='string'||v.noProxy.length>16384||/[\x00-\x1f\x7f]/.test(v.noProxy)||v.noProxy.split(',').some(r=>/[<>]/.test(r)&&r.trim().toLowerCase()!=='<local>')))return fail();
  return {...v} as ModelProxy;
}

/** Match reqwest's host/domain/IP/CIDR exclusions; Node's NO_PROXY lacks CIDR support. */
export function bypassModelProxy(url:URL, noProxy:string|undefined):boolean {
  const host=url.hostname.replace(/^\[|\]$/g,'').toLowerCase();
  return (noProxy??'').split(',').some(raw=>{
    const rule=raw.trim().toLowerCase();
    if(!rule)return false;
    // Match the native client's system-proxy exception for unqualified names.
    if(rule==='<local>')return !host.includes('.')&&!isIP(host);
    if(rule==='*')return true;
    const [address,prefix]=rule.split('/');
    if(prefix!==undefined){
      const family=isIP(address!);if(!family||family!==isIP(host)||!/^\d+$/.test(prefix))return false;
      try{const list=new BlockList();list.addSubnet(address!,Number(prefix),family===6?'ipv6':'ipv4');return list.check(host,family===6?'ipv6':'ipv4');}catch{return false;}
    }
    const domain=rule.replace(/^\[|\]$/g,'').replace(/^\./,'');
    return host===domain||host.endsWith('.'+domain);
  });
}

/** Dedicated agents keep proxy settings out of global networking and Worker environments. */
export class ModelTransport {
  private readonly proxy:ModelProxy;
  private readonly active=new Set<()=>void>();
  constructor(proxy:ModelProxy={}){
    this.proxy=validateModelProxy(proxy);
  }
  agent(url:URL,signal?:AbortSignal,proxy:ModelProxy=this.proxy):http.Agent{
    // Each request owns its validated snapshot; replacing it never destroys older streams.
    const snapshot=validateModelProxy(proxy);
    const direct=bypassModelProxy(url,snapshot.noProxy);
    const proxyEnv=direct?{}:{HTTP_PROXY:snapshot.httpProxy,HTTPS_PROXY:snapshot.httpsProxy,NO_PROXY:''};
    const options={keepAlive:false,proxyEnv,timeout:15_000};
    const agent=url.protocol==='https:'?new https.Agent(options):new http.Agent(options);
    // Node 24 does not register a CONNECT socket in agent.sockets until the
    // tunnel succeeds. Track the returned socket too, or cancellation leaks it.
    let socket:Duplex|undefined;
    const dispose=()=>{signal?.removeEventListener('abort',abort);this.active.delete(dispose);socket?.destroy();agent.destroy();};
    const abort=()=>{socket?.destroy(Object.assign(new Error('Model request cancelled'),{code:'ABORT_ERR'}));dispose();};
    const create=agent.createConnection;
    agent.createConnection=(connectionOptions,callback)=>{
      try{
        const result=create.call(agent,connectionOptions,callback);
        if(result){socket=result;socket.once('close',dispose);if(signal?.aborted)abort();}
        return result;
      }catch(error){dispose();throw error;}
    };
    this.active.add(dispose);signal?.addEventListener('abort',abort,{once:true});
    return agent;
  }
  close(){for(const dispose of this.active)dispose();}
}
