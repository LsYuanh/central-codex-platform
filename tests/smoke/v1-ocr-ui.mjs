// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Build an image-only PDF page from test pixels, without an invisible text layer.
import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {deflateSync} from 'node:zlib';
import {startV1Workbench} from '../support/v1-workbench.mjs';

function scanPdf(raw) {
  const compressed=deflateSync(raw).toString('latin1');
  const stream=(data,fields='')=>'<< '+fields+' /Length '+data.length+' >>\nstream\n'+data+'\nendstream';
  const objects=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 6 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 350] /Resources << /XObject << /Scan 5 0 R >> >> /Contents 4 0 R >>',
    stream('q 600 0 0 110 0 100 cm /Scan Do Q'),
    stream(compressed,'/Type /XObject /Subtype /Image /Width 1200 /Height 220 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 350] /Resources << /Font << /F 8 0 R >> >> /Contents 7 0 R >>',
    stream('BT /F 24 Tf 80 200 Td (Native control page) Tj ET'),
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body='%PDF-1.4\n',xref='xref\n0 9\n0000000000 65535 f \n';
  for(const [i,obj] of objects.entries()) {
    xref+=String(body.length).padStart(10,'0')+' 00000 n \n';
    body+=(i+1)+' 0 obj\n'+obj+'\nendobj\n';
  }
  return Buffer.from(body+xref+'trailer\n<< /Size 9 /Root 1 0 R >>\nstartxref\n'+body.length+'\n%%EOF','latin1');
}
const en=process.argv.includes('--en'),tr=(zh,eng)=>en?eng:zh;
const desktop=await startV1Workbench({language:en?'en':'zh-CN'});
const {page,output,root,errors,call,native}=desktop;
const panel=page.locator('.artifact-panel');
const click=(zh,eng)=>panel.getByRole('button',{name:tr(zh,eng),exact:true}).click();
const input=(zh,eng)=>panel.getByLabel(tr(zh,eng),{exact:true});
const wait=()=>page.locator('.artifact-panel[aria-busy=false]').waitFor();
const proof=text=>assert.match(text.replaceAll(/\s/g,''),/72485/);
try{
  await desktop.openPanel('artifacts');
  await wait();
  const {gray,png}=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');
    canvas.width=1200;canvas.height=220;
    const ctx=canvas.getContext('2d');
    ctx.fillStyle='white';ctx.fillRect(0,0,1200,220);
    ctx.fillStyle='black';ctx.font='68px Arial';ctx.fillText('INVOICE 72485',120,135);
    const bytes=ctx.getImageData(0,0,1200,220).data;
    const gray=Array.from({length:220},(_,y)=>String.fromCharCode(...bytes.slice(y*4800,(y+1)*4800).filter((_,i)=>i%4===0))).join('');
    return {gray:btoa(gray),png:canvas.toDataURL().split(',')[1]};
  });
  const pdf=scanPdf(Buffer.from(gray,'base64'));
  const path=join(root,'scan.pdf');
  await writeFile(path,pdf);
  await click('导入','Import');
  await input('本机路径','Local path').fill(path);
  await click('核对原件','Review original');
  await click('导入快照','Import snapshot');
  await panel.getByTestId('artifact-preview').waitFor();
  await wait();
  const item=(await call('artifacts','list')).rows[0];
  const pin={artifactId:item.artifactId,revision:item.revision};
  const read=p=>call('artifacts','read',{...pin,section:1,...p});
  const plain=await read({});
  assert(plain.scanned&&!plain.content&&!plain.ocr);
  assert(plain.ocrLanguages?.length,'Install a Windows OCR language pack to run this test');
  const lang=plain.ocrLanguages.find(l=>l.startsWith('en'))??plain.ocrLanguages[0];
  await assert.rejects(read({ocrLanguage:'unsupported-test-language'}),/OCR_LANGUAGE_UNAVAILABLE/);
  await input('识别语言','OCR language').selectOption(lang);
  await click('本机识别文字','Recognize text locally');
  await panel.getByTestId('artifact-ocr').waitFor();
  proof(await panel.getByTestId('artifact-ocr').innerText());
  await page.screenshot({path:join(output,'ocr.png')});
  await panel.locator('.art-extract summary').click();
  await input('结束','Through').fill('2');
  await input('生成格式','Output format').selectOption('txt');
  await input('识别范围内的扫描页','Recognize scanned pages in range').check();
  await click('提取为新产物','Extract to new artifact');
  await panel.locator('.art-title strong').filter({hasText:'scan.1-2.txt'}).waitFor();
  await wait();
  const text=await panel.getByTestId('artifact-preview').innerText();
  proof(text);assert.match(text,/Native control page/);
  const extracted=(await call('artifacts','list')).rows.find(r=>r.name==='scan.1-2.txt');
  assert.deepEqual(extracted.origin.ocrSections.map(v=>[v.section,v.language]),[[1,lang]]);
  assert.deepEqual(extracted.origin.unreadSections,[]);
  const image=join(root,'photo.png');
  await writeFile(image,Buffer.from(png,'base64'));
  const info=await call('artifacts','inspect',{path:image});
  const photo=await call('artifacts','import',{path:image,version:info.version,sha256:info.sha256,confirmed:true});
  const row=await read({artifactId:photo.artifactId,revision:photo.revision,ocrLanguage:'auto'});
  proof(row.ocr.text);assert(row.ocr.untrusted);
  assert.deepEqual(await readFile(path),pdf);
  assert.deepEqual(errors,[]);
  console.log('PASS scan, native text retained, OCR provenance, image, unsupported language, unchanged PDF',lang,en,native,output);
}catch(e){
  console.error(await panel.innerText({timeout:1000}).catch(()=>''));throw e;
}finally{await desktop.close();}
