// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { invoke } from "./native-invoke";
import { encodePcm, frame, rate, VoiceSegments } from "./voice-pcm";

const local=<T,>(method:string,params:Record<string,unknown>={})=>invoke<T>("workbench_local",{method:"voice/"+method,params});
const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
export async function voiceProviders() {
  const data=await local<{origin:string;providers:unknown}>("status");
  if(data.origin!=="localVoice"||!Array.isArray(data.providers))throw Error("VOICE_ENGINE_UNAVAILABLE");
  return data.providers.filter((item):item is string=>typeof item==="string");
}
type Progress={level:number;seconds:number};
type Callbacks={onLevel:(value:Progress)=>void;onText:(text:string)=>void;onFailure:(error:unknown)=>void};

export class VoiceSession {
  private stream?:MediaStream;
  private context?:AudioContext;
  private processor?:AudioWorkletNode;
  private complete?:()=>void;
  private stopped=false;
  private cancelled=false;
  private pending?:string;
  private jobs:Float32Array[]=[];
  private tail=Promise.resolve();
  private segments=new VoiceSegments(samples=>this.append(samples));
  private readonly threadId:string;
  private readonly provider:string;
  private readonly callbacks:Callbacks;
  constructor(threadId:string, provider:string, callbacks:Callbacks){
    this.threadId=threadId;this.provider=provider;this.callbacks=callbacks;
  }

  async record(){
    if(!navigator.mediaDevices?.getUserMedia||!window.AudioWorkletNode)throw Error("VOICE_MEDIA_UNAVAILABLE");
    this.context=new AudioContext({sampleRate:rate});
    const context=this.context;
    await context.resume();
    await context.audioWorklet.addModule("/voice-processor.js");
    if(this.cancelled)return;
    const stream=await navigator.mediaDevices.getUserMedia({video:false,audio:{channelCount:1,echoCancellation:true}});
    if(this.cancelled){stream.getTracks().forEach(track=>track.stop());return;}
    this.stream=stream;
    const lost=()=>{if(!this.stopped&&!this.cancelled)this.fail(Error("VOICE_MEDIA_LOST"));};
    stream.getTracks().forEach(track=>track.addEventListener("ended",lost,{once:true}));
    const input=context.createMediaStreamSource(stream);
    const node=new AudioWorkletNode(context,"yuanzhou-voice",{channelCount:1,channelCountMode:"explicit"});
    this.processor=node;
    node.onprocessorerror=lost;
    node.port.onmessage=({data})=>{
      if(this.cancelled)return;
      if(data==="stopped"){this.complete?.();return;}
      if(data instanceof Float32Array) {
        this.callbacks.onLevel(this.segments.push(data));
        data.fill(0);
      }
    };
    input.connect(node);
    const silence=context.createGain();
    silence.gain.value=0;
    node.connect(silence).connect(context.destination);
  }
  private release(){
    this.stream?.getTracks().forEach(track=>track.stop());
    this.stream=undefined;
    this.processor?.port.close();
    this.processor?.disconnect();
    this.processor=undefined;
    if(this.context)void this.context.close().catch(()=>{});
    this.context=undefined;
  }
  // Stop the physical microphone before waiting for any pending transcript.
  async stop(){
    if(this.stopped||this.cancelled)return;
    this.stopped=true;
    const drained=new Promise<void>(done=>{this.complete=done;});
    this.processor?.port.postMessage("stop");
    this.stream?.getTracks().forEach(track=>track.stop());
    await Promise.race([drained,delay(400)]);
    this.release();
    if(this.cancelled)return;
    this.segments.finish();
    await this.tail;
  }
  async importFile(file:File){
    const context=new AudioContext({sampleRate:rate});
    this.context=context;
    const data=await context.decodeAudioData(await file.arrayBuffer());
    if(this.cancelled)return;
    this.release();
    const channels=Array.from({length:data.numberOfChannels},(_,index)=>data.getChannelData(index));
    try {
      for(let offset=0;offset<data.length&&!this.cancelled;offset+=frame){
        const block=new Float32Array(Math.min(frame,data.length-offset));
        for(const channel of channels)for(let i=0;i<block.length;i++)block[i]+=channel[i+offset]/channels.length;
        const progress=this.segments.push(block);
        if(offset%rate===0)this.callbacks.onLevel(progress);
        if(this.jobs.length>=2)await this.tail;
      }
      if(!this.cancelled){this.segments.finish();await this.tail;}
    } finally {channels.forEach(channel=>channel.fill(0));}
  }
  cancel(){
    this.cancelled=true;
    this.complete?.();
    this.release();
    if(this.pending)void local("cancel",{threadId:this.threadId,requestId:this.pending}).catch(()=>{});
    for(const item of this.jobs)item.fill(0);
    this.jobs=[];
    this.segments.clear();
  }
  private fail(error:unknown){
    if(this.cancelled)return;
    this.cancel();
    this.callbacks.onFailure(error);
  }
  private append(samples:Float32Array){
    if(this.cancelled){samples.fill(0);return;}
    if(this.jobs.length>=6){samples.fill(0);this.fail(Error("VOICE_BUSY"));return;}
    this.jobs.push(samples);
    this.tail=this.tail.then(async()=>{
      if(this.cancelled)return;
      this.jobs.shift();
      const pcm=encodePcm(samples);
      samples.fill(0);
      const requestId=crypto.randomUUID();
      this.pending=requestId;
      const ids={threadId:this.threadId,requestId};
      await local("transcribe",{...ids,confirmed:true,provider:this.provider,format:"s16le-mono",sampleRate:rate,pcm});
      if(this.cancelled){
        // A timeout or tab change can race a late acceptance from native IPC.
        await local("cancel",ids).catch(()=>{});
        return;
      }
      const until=Date.now()+90000;
      while(!this.cancelled){
        if(Date.now()>until)throw Error("VOICE_TIMEOUT");
        await delay(200);
        if(this.cancelled)return;
        const result=await local<{state:string;text?:string;origin?:string}>("result",ids);
        if(this.cancelled)return;
        if(result.state==="running")continue;
        if(result.origin!=="localVoice"||result.state!=="completed"||typeof result.text!=="string")throw Error("VOICE_INVALID_RESULT");
        this.pending=undefined;
        if(result.text.trim())this.callbacks.onText(result.text.trim());
        return;
      }
    }).catch(error=>this.fail(error));
  }
}
