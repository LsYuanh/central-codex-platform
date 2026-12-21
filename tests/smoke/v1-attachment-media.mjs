// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {parseAttachments,prepareAttachments} from '../../services/central-gateway/dist/attachments.js';
import {applyAttachmentRead,recordExcerpt,pinAttachmentVersion,rejectAttachments} from '../../services/central-gateway/dist/attachment-access.js';
import {publicSubmission} from '../../services/central-gateway/dist/submission-recovery.js';
import {OutputBroker} from '../../services/central-gateway/dist/outputs.js';

const file={id:'asset',kind:'image',name:'reference.png',path:'D:/reference.png',mimeType:'image/png',version:'v2',source:'localFile',bytes:0};
const image=Buffer.alloc(256*1024*3+7,3);
Buffer.from([137,80,78,71,13,10,26,10]).copy(image);
function receive({version='v2',wrongSequence=false,legacy=false,changeOnClose=false}={}){
  const attachment={...file,bytes:image.length};
  let closed=false,checks=0;
  const call=async(method,args)=>{
    let result={};
    if(method==='file/stat')result={...attachment,version:++checks>1&&changeOnClose?'changed':'v2'};
    if(method==='file/read_image')result={transferId:'id',mimeType:file.mimeType,totalBytes:image.length,...(legacy?{}:{version})};
    if(method==='file/read_chunk'){
      const data=image.subarray(args.offset,args.offset+256*1024);
      result={transferId:'id',totalBytes:image.length,data:data.toString('base64'),offset:args.offset,
        sequence:wrongSequence?8:args.offset/(256*1024),done:args.offset+data.length===image.length};
    }
    if(method==='file/close_transfer')closed=true;
    return {ok:true,result};
  };
  return {start:(alive=()=>true)=>prepareAttachments(parseAttachments([attachment]),'active',call,alive,()=>{}),
    get closed(){return closed;},get checks(){return checks;}};
}
test('full image crosses multiple non-base64-aligned chunks, closure and preview metadata are independent',async()=>{
  const fixture=receive(),result=await fixture.start();
  assert.equal(result.input[1].url,'data:image/png;base64,'+image.toString('base64'));
  assert.equal(result.attachments[0].transfer,'uploaded');
  assert.equal(fixture.closed,true);
  assert(!JSON.stringify(result.attachments).includes('data:'));
});
test('changed image, changed legacy source, malformed transfer and cancellation all release the transfer',async()=>{
  for(const options of [{version:'old'},{wrongSequence:true},{legacy:true,changeOnClose:true}]){
    const fixture=receive(options);
    await assert.rejects(fixture.start(),/ATTACHMENT_SOURCE_CHANGED|图片块校验失败/);
    assert(fixture.closed);
  }
  for(const cancelledAfter of [4,6]){
    let calls=0;
    const fixture=receive();
    await assert.rejects(fixture.start(()=>++calls<cancelledAfter),/取消/);
    assert(fixture.closed);
  }
});
test('changed Office/PDF versions and recursive renderer responses cannot be imported',async()=>{
  const doc={...file,kind:'document',bytes:10};
  const prepare=async page=>prepareAttachments([doc],'active',async method=>({ok:true,result:method==='file/stat'?doc:page}),()=>true,()=>{});
  await assert.rejects(prepare({version:'wrong',content:'changed',truncated:false}),/ATTACHMENT_SOURCE_CHANGED/);
  await assert.rejects(prepare({version:'v2',content:'',image:doc}),/ATTACHMENT_RENDER_INVALID/);
  assert.throws(()=>parseAttachments([{...doc,version:''}]),/附件引用无效/);
});
test('last page first, overlapping text, offset gaps and restart retain exact coverage without exposing private spans',()=>{
  let doc={...file,kind:'document',deviceId:'active',state:'referenced'};
  recordExcerpt(doc,{section:3,sections:3,offset:0,content:'DONE',truncated:false});
  assert.equal(doc.state,'partial');
  recordExcerpt(doc,{section:1,sections:3,offset:0,content:'一',nextOffset:3,truncated:false,nextSection:2});
  assert.deepEqual(doc.readThrough,{section:1,offset:3});
  recordExcerpt(doc,{section:2,sections:3,offset:2,content:'CD',truncated:false,nextSection:3});
  doc=JSON.parse(JSON.stringify(doc));
  assert(!JSON.stringify(publicSubmission({attachments:[doc]})).includes('internalReadSpans'));
  assert.equal(doc.state,'partial');
  recordExcerpt(doc,{section:2,sections:3,offset:0,content:'ABC',truncated:true,nextSection:3});
  assert.equal(doc.state,'read');
  assert.deepEqual(doc.readThrough,{section:3,offset:4});
  assert.equal(doc.internalReadSpans,undefined);
});
test('the same path on other devices or at old versions is never marked read',()=>{
  const current={...file,kind:'text',bytes:9,state:'referenced',deviceId:'active'};
  const old={...current,version:'old'},other={...current,deviceId:'second'};
  const entries=[old,other,current].map(item=>({status:'sent',attachments:[item]}));
  const params=pinAttachmentVersion(entries,'active',{path:file.path});
  assert.equal(params.version,'v2');
  assert.equal(pinAttachmentVersion(entries,'active',{path:file.path,version:'old'}).version,'old');
  const apply=result=>applyAttachmentRead(entries,'active',params,{ok:true,result});
  assert.equal(apply({offset:0,content:'123456789',truncated:false,version:'old'}),false);
  apply({offset:0,content:'123',nextOffset:3,truncated:true,version:'v2'});
  apply({offset:6,content:'789',nextOffset:9,truncated:false,version:'v2'});
  assert.equal(current.state,'partial');
  apply({offset:3,content:'456',nextOffset:6,truncated:true,version:'v2'});
  assert.equal(current.state,'read');
  assert.equal(old.state,'referenced');assert.equal(other.state,'referenced');
});
test('only explicit provider input failure marks the matching turn, not cancellation or a referenced-only file',()=>{
  const entries=[{turnId:'a',attachments:[{transfer:'uploaded'},{state:'referenced'}]},{turnId:'b',attachments:[{transfer:'uploaded'}]}];
  const apply=message=>rejectAttachments(entries,{id:'a',status:'failed',error:{message}});
  assert(!apply('MODEL_REQUEST_TIMEOUT'));assert(!apply('MODEL_CREDENTIAL_REJECTED'));
  assert(apply('MODEL_PROVIDER_HTTP_400_INPUT_INVALID'));
  assert.equal(entries[0].attachments[0].providerStatus,'rejected');
  assert.equal(entries[0].attachments[1].providerStatus,undefined);
  assert.equal(entries[1].attachments[0].providerStatus,undefined);
});
test('generation and verified local save stay separate, retries require matching thread, turn and image and preserve one commit',async()=>{
  const state={deviceId:'desktop',deviceKey:'A'};
  let online=false,saves=0,bytes=0;
  const broker=new OutputBroker({summary:()=>state,deviceKey:()=>online?'A':undefined,changed(){},async call(_,method,p){
    if(method==='file/write_begin'){saves++;return {ok:true,result:{transferId:'once'}};}
    if(method==='file/write_chunk'){bytes+=Buffer.from(p.data,'base64').length;return {ok:true,result:{nextOffset:bytes}};}
    if(method==='file/write_commit')return {ok:true,result:{verified:true,path:'D:/only.png',kind:'image',version:'saved',name:'only.png',bytes,sha256:createHash('sha256').update(image).digest('hex')}};
    return {ok:true,result:{}};
  }});
  const item={id:'output',type:'imageGeneration',status:'completed',result:image.toString('base64'),savedPath:'/central/NEVER_READ'};
  await broker.image('owner','turn',item);
  assert.equal(broker.list('owner')[0].status,'failed');online=true;
  const retry=(id,turnId,items=[item])=>broker.retry('owner','output',{thread:{id,turns:[{id:turnId,items}]}});
  await assert.rejects(retry('other','turn'),/OUTPUT_HISTORY_MISMATCH/);
  await assert.rejects(retry('owner','wrong'),/OUTPUT_IMAGE_UNAVAILABLE/);
  await assert.rejects(retry('owner','turn',[item,item]),/OUTPUT_IMAGE_UNAVAILABLE/);
  assert.equal(saves,0);
  const [saved]=await Promise.all([retry('owner','turn'),retry('owner','turn')]);
  assert.equal(saved.path,'D:/only.png');assert.equal(saved.status,'saved');assert.equal(saves,1);
});
