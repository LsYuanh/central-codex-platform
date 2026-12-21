// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
export const rate=16_000;
export const frame=rate/10;
export const maxSamples=18*rate;

// Web Audio performs sample-rate conversion. Convert the resulting mono
// stream to 16-bit little endian for the local Agent's private pipe.
export function encodePcm(samples:Float32Array):string {
  if(!samples.length||samples.length>maxSamples)throw Error("VOICE_PCM_REQUIRED");
  const bytes=new Uint8Array(samples.length*2);
  const view=new DataView(bytes.buffer);
  for(let i=0;i<samples.length;i++){
    const amplitude=Math.max(-1,Math.min(1,samples[i]));
    view.setInt16(i*2,Math.round(amplitude*(amplitude<0?32768:32767)),true);
  }
  let raw="";
  for(let i=0;i<bytes.length;i+=8192) raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
  bytes.fill(0);
  return btoa(raw);
}

export class VoiceSegments {
  private buffer=new Float32Array(maxSamples);
  private length=0;
  private quiet=0;
  private heard=false;
  private count=0;
  private readonly output:(samples:Float32Array)=>void;
  constructor(output:(samples:Float32Array)=>void){this.output=output;}
  push(samples:Float32Array) {
    let energy=0;
    for(const v of samples)energy+=v*v;
    const rms=Math.sqrt(energy/Math.max(1,samples.length));
    if(this.length+samples.length>this.buffer.length)this.finish();
    this.buffer.set(samples,this.length);
    this.length+=samples.length;
    this.count+=samples.length;
    this.quiet=rms<0.008?this.quiet+samples.length:0;
    if(rms>0.0005)this.heard=true;
    if(this.length===maxSamples||(this.length>=rate&&this.quiet>=6*frame))this.finish();
    return {level:Math.min(1,Math.sqrt(rms*4)),seconds:Math.floor(this.count/rate)};
  }
  finish(){
    if(this.heard&&this.length)this.output(this.buffer.slice(0,this.length));
    this.clear();
  }
  clear(){
    this.buffer.fill(0);this.length=0;this.quiet=0;this.heard=false;
  }
}
