// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Real device Agent, local generated OOXML/PDF fixtures, no application launch.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { startV1Agent } from '../support/v1-agent.mjs';

function pdf(count) {
  const pages=Array.from({length:count},(_,i)=>4+2*i);
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids ['+pages.map(n=>n+' 0 R').join(' ')+'] /Count '+count+' >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  for (const [i,n] of pages.entries()) {
    const content=i===1?'0 0 1 rg 30 30 200 220 re f':'BT /F1 16 Tf 30 220 Td (PAGE '+(i+1)+') Tj ET';
    objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 350] /Resources << /Font << /F1 3 0 R >> >> /Contents '+(n+1)+' 0 R >>');
    objects.push('<< /Length '+content.length+' >>\nstream\n'+content+'\nendstream');
  }
  let data='%PDF-1.4\n';
  const offsets=[];
  for(const [i,definition] of objects.entries()) {
    offsets.push(data.length);
    data+=(i+1)+' 0 obj\n'+definition+'\nendobj\n';
  }
  const base=data.length;
  data+='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
  for(const offset of offsets)data+=String(offset).padStart(10,'0')+' 00000 n \n';
  data+='trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+base+'\n%%EOF\n';
  return data;
}
const sha=data=>createHash('sha256').update(data).digest('hex');
const ag=await startV1Agent();
const {root}=ag;
const call=(action,params={},options={})=>ag.call('artifacts',action,params,options);
const change=(action,params={})=>call(action,{...params,confirmed:true});
const create=(name,content,extra={})=>change('create',{name,content,...extra});
const pin=({artifactId,revision})=>({artifactId,revision});
const read=(item,section=1,extra={})=>call('read',{...pin(item),section,...extra});
const inspect=path=>call('inspect',{path});
const revise=(item,params)=>change('revise',{...pin(item),...params});
const derive=(item,name,startSection,endSection)=>change('create',{
  sourceId:item.artifactId,sourceRevision:item.revision,name,startSection,endSection,
});
const save=(item,file,options={})=>change('export',{...pin(item),path:file.path,expectedVersion:file.version,
  expectedSha256:file.sha256,...options});
async function imported(path){
  const {version,sha256}=await inspect(path);
  return change('import',{path,version,sha256});
}

try{
  assert(ag.report.features.some(f=>f.id==='artifacts'));
  assert.equal((await call('list')).total,0);
  await assert.rejects(call('create',{name:'x.md',content:'A'}),/CONFIRMATION_REQUIRED/);
  await assert.rejects(create('../x.md','A'),/INVALID_NAME/);
  await assert.rejects(create('x.exe','A'),/UNSUPPORTED/);
  const longText='x'.repeat(65535)+'远舟'.repeat(10650)+'XYZ';
  const first=await create('draft.md',longText);
  assert(!first.saved);
  assert.equal(first.sha256,sha(longText));
  const head=await read(first);
  assert(head.truncated);
  const tail=await read(first,1,{offset:head.nextOffset});
  assert.equal(head.content+tail.content,longText);
  assert(!tail.truncated);
  await assert.rejects(read(first,1,{offset:65536}),/ENCODING_UNSUPPORTED/);
  assert.equal((await call('list',{}, {threadId:'different'})).total,0);
  await assert.rejects(call('read',pin(first),{threadId:'different'}),/ARTIFACT_NOT_FOUND/);
  const second=await revise(first,{content:'after'});
  await assert.rejects(revise(first,{content:'stale'}),/VERSION_CONFLICT/);
  const history=await call('history',{artifactId:first.artifactId});
  assert.deepEqual(history.rows.map(r=>r.revision),[second.revision,first.revision]);
  assert.equal((await read(first)).content,head.content);
  const third=await revise(second,{restoreRevision:first.revision});
  assert.equal(third.sha256,first.sha256);
  assert.notEqual(third.revision,first.revision);
  const simultaneous=await Promise.allSettled(['left','right'].map(content=>revise(third,{content})));
  assert.equal(simultaneous.filter(r=>r.status==='fulfilled').length,1);
  assert.match(simultaneous.find(r=>r.status==='rejected').reason.message,/VERSION_CONFLICT/);
  console.log('Passed immutable history, Unicode continuation, concurrent edit and owner isolation');

  const path=join(root,'outside','saved.md');
  const missing=await inspect(path);
  assert(!missing.exists&&missing.version==='missing');
  const exported=await save(second,missing);
  assert.equal(exported.status,'saved');
  assert.equal(exported.saved.sha256,sha('after'));
  assert.equal(await readFile(path,'utf8'),'after');
  await assert.rejects(save(first,missing),/TARGET_CHANGED/);
  await assert.rejects(save(first,await inspect(path)),/OVERWRITE_REQUIRED/);
  await assert.rejects(save(first,await inspect(join(root,'x.html'))),/EXTENSION_MISMATCH/);
  const time=new Date(1700000000000);
  await utimes(path,time,time);
  const pinned=await inspect(path);
  await writeFile(path,'edits');
  await utimes(path,time,time);
  assert.equal((await inspect(path)).version,pinned.version);
  await assert.rejects(save(first,pinned,{overwrite:true}),/TARGET_CHANGED/);
  await assert.rejects(change('open',{path,version:pinned.version,sha256:pinned.sha256}),/SOURCE_CHANGED/);
  assert.equal(await readFile(path,'utf8'),'edits');
  const copy=await imported(path);
  await writeFile(path,'edited externally');
  const changed=await inspect(path);
  const updated=await revise(copy,{path,version:changed.version,sha256:changed.sha256});
  assert.equal((await read(updated)).content,'edited externally');
  assert.equal((await read(copy)).content,'edits');
  const saved=await save(second,changed,{overwrite:true});
  assert(saved.recorded);
  assert.equal(await readFile(path,'utf8'),'after');
  const impossible=join(root,'not-a-directory.md');
  await writeFile(impossible,'not a directory');
  await assert.rejects(save(first,{path:join(impossible,'a.md'),version:'missing'}),/INVALID_PATH|ARTIFACT_IO/);
  assert.equal((await read(first)).artifact.sha256,first.sha256);
  console.log('Passed export failure recovery, digest conflict and externally edited import');

  const doc=await create('说明.docx','# 远舟\ninitial paragraph\n其他内容');
  assert.match((await read(doc)).content,/initial paragraph/);
  const fixed=await revise(doc,{find:'initial',replace:'revised'});
  assert.match((await read(fixed)).content,/revised paragraph/);
  await assert.rejects(revise(fixed,{find:'notpresent',replace:'unused'}),/TEXT_NOT_FOUND/);
  const deck=await create('slides.pptx','First slide\nOne\n---\nLast slide\nTail');
  const last=await read(deck,2);
  assert.equal(last.sectionKind,'slide');
  assert.equal(last.sections,2);
  assert.match(last.content,/Tail/);
  const updatedDeck=await revise(deck,{find:'Tail',replace:'Final'});
  assert.match((await read(updatedDeck,2)).content,/Final/);
  assert.match((await read(await derive(updatedDeck,'slide.md',2,2))).content,/Final/);
  const book=await create('report.xlsx',undefined,{sheets:[
    {name:'Inputs',rows:[['name','value'],['A',24],['B','=1+1']]},
    {name:'结果',rows:[['状态','人数'],['初始',7]]},
  ]});
  const sheet=await read(book,2);
  assert.equal(sheet.sectionKind,'worksheet');
  assert.equal(sheet.title,'结果');
  assert.match(sheet.content,/初始/);
  const cells=await revise(book,{sheet:2,cell:'A2',value:'已核对'});
  assert.match((await read(cells,2)).content,/已核对/);
  await assert.rejects(revise(cells,{sheet:2,cell:'XFE2',value:1}),/CELL_INVALID/);
  await assert.rejects(read(cells,3),/SECTION_INVALID/);
  for(const row of [fixed,cells,updatedDeck]){
    const destination=join(root,row.name);
    await save(row,await inspect(destination));
    const data=await readFile(destination);
    assert.equal(data.subarray(0,2).toString('ascii'),'PK');
    assert.equal(sha(data),row.sha256);
    assert.equal((await read(await imported(destination))).artifact.sha256,row.sha256);
  }
  console.log('Passed Office generation, independent package verification, structured extraction and edits');

  const pdfPath=join(root,'pages.pdf');
  await writeFile(pdfPath,pdf(101));
  const pdfItem=await imported(pdfPath);
  const lastPage=await read(pdfItem,101,{render:true});
  assert.equal(lastPage.sections,101);
  assert.match(lastPage.content,/PAGE 101/);
  assert.equal(lastPage.preview.mime,'image/png');
  assert.equal(Buffer.from(lastPage.preview.data,'base64').subarray(1,4).toString(),'PNG');
  assert(!JSON.stringify(lastPage).includes('artifacts-v1'));
  const scanned=await read(pdfItem,2);
  assert(scanned.scanned && scanned.preview.data.length>100);
  const slice=await derive(pdfItem,'selected.pdf',99,101);
  const sliceEnd=await read(slice,3);
  assert.equal(sliceEnd.sections,3);
  assert.match(sliceEnd.content,/PAGE 101/);
  const single=await revise(slice,{startSection:1,endSection:1});
  assert.match((await read(single)).content,/PAGE 99/);
  assert.equal((await read(slice)).sections,3);
  const text=await derive(pdfItem,'selected.md',1,3);
  assert.deepEqual(text.origin.unreadSections,[2]);
  assert.match((await read(text)).content,/PAGE 3/);
  await assert.rejects(derive(pdfItem,'nothing.md',2,2),/TEXT_UNAVAILABLE/);
  await assert.rejects(derive(pdfItem,'wrong.pdf',99,102),/SECTION_INVALID/);
  assert.equal((await read(pdfItem)).sections,101);
  console.log('Passed PDF rendering, image-only pages, page 101, selected range and original preservation');

  const listing=await call('list');
  for(let i=listing.total;i<51;i++)await create('fixture-'+i+'.txt','row '+i);
  const batch=await call('list');
  assert.equal(batch.nextOffset,50);
  const final=await call('list',{offset:batch.nextOffset,snapshot:batch.snapshot});
  assert.equal(final.rows.length,1);
  assert.equal(new Set([...batch.rows,...final.rows].map(row=>row.artifactId)).size,51);
  await create('extra.txt','new version');
  await assert.rejects(call('list',{offset:50,snapshot:batch.snapshot}),/LIST_CHANGED/);
  console.log('Passed snapshot pagination');
}finally{await ag.close();}
