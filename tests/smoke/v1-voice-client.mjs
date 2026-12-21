// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { encodePcm, frame, maxSamples, rate, VoiceSegments } from '../../apps/desktop/src/voice-pcm.ts';

assert.deepEqual(Buffer.from(encodePcm(Float32Array.from([-1,0,1])),'base64'),Buffer.from([0,128,0,0,255,127]));
assert.throws(()=>encodePcm(new Float32Array(maxSamples+1)),/VOICE_PCM_REQUIRED/);
const sizes=[];
const source=new VoiceSegments(samples=>sizes.push(samples.length));
const tone=new Float32Array(frame).fill(0.2);
const silence=new Float32Array(frame);
for(let index=0;index<20;index++)source.push(silence);
assert.deepEqual(sizes,[]);
for(let index=0;index<5;index++)source.push(tone);
for(let index=0;index<6;index++)source.push(silence);
assert.deepEqual(sizes,[11*frame]);
for(let index=0;index<21*rate/frame;index++)source.push(tone);
source.finish();
assert.deepEqual(sizes,[11*frame,maxSamples,3*rate]);
source.push(tone);
source.clear();
source.finish();
assert.equal(sizes.length,3);
console.log('PASS silence, segmentation, bounded frames, PCM encoding and discard');
