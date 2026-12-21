// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Executed only in the Agent's isolated Chromium world. Page content never
// supplies expressions, selectors or executable source.
(request) => {
  // A frame navigation commits before the compositor presents its contents.
  // Avoid dispatching the first pointer event to the previous surface.
  if(request.op==='ready') {
    if(document.readyState==='loading') return {ready:false};
    if(!globalThis.__yzPaint){
      globalThis.__yzPendingAt=performance.now();
      globalThis.__yzPaint='pending';
      requestAnimationFrame(()=>requestAnimationFrame(()=>globalThis.__yzPaint='ready'));
    }
    // Chromium can suspend callbacks on an occluded or minimised window.
    // A completed DOM can still be checked there without a compositor tick.
    return {ready:globalThis.__yzPaint==='ready'||(document.readyState==='complete'&&performance.now()-globalThis.__yzPendingAt>=900)};
  }
  const sensitive = el => el.matches('input[type=password], input[type=email], input[autocomplete=username], input[autocomplete=one-time-code], input[autocomplete*=password], input[autocomplete^=cc-]') ||
    /pass(code|word)?|secret|token|one.?time|otp|credential|pin.?code|验证码|密码/i.test([el.name,el.id,el.placeholder,el.getAttribute('aria-label')].join(' '));
  const rect = el => {
    const {left,top,right,bottom}=el.getBoundingClientRect();
    const x=Math.max(0,left),y=Math.max(0,top);
    return {x,y,width:Math.min(innerWidth,right)-x,height:Math.min(innerHeight,bottom)-y};
  };
  const visible = (el,r) => {
    if (!el.isConnected || r.width<=0 || r.height<=0 || el.closest('[inert],[hidden]')) return false;
    const style=getComputedStyle(el);
    return style.visibility!=='hidden' && style.display!=='none' && Number(style.opacity)>0;
  };
  const description = el => (el.getAttribute('aria-label')||(!el.isContentEditable && el.localName!=='textarea' && el.innerText)||el.title||el.placeholder||el.getAttribute('alt')||'').trim().slice(0,160);
  const target = el => {
    const submit=!!el.form && ['submit','image'].includes(el.type);
    const url=el.href || (submit && (el.getAttribute('formaction') ? el.formAction : el.form.action));
    return {url:url?String(url):null,submit,blank:el.target==='_blank'};
  };
  const protectedFields = Array.from(document.querySelectorAll('input')).filter(el => sensitive(el) && visible(el,rect(el)));
  if (request.op==='safe') return {sensitive:protectedFields.length>0};
  if (request.op==='scroll') {
    window.scrollBy({top:request.dy,left:request.dx,behavior:'instant'});
    return {x:window.scrollX,y:window.scrollY};
  }
  if (request.op==='inspect') {
    const elements=[];
    const refs=new Map();
    globalThis.__yzElements=refs;
    for (const el of document.querySelectorAll('a[href], button, input, textarea, select, [role=link], [role=button], [contenteditable=true]')) {
      if (elements.length>=160) break;
      const bounds=rect(el);
      if (!visible(el,bounds)) continue;
      const ref=request.batch+'-'+elements.length;
      const dest=target(el), label=description(el);
      const manual=sensitive(el)||el.type==='file'||el.type==='hidden'||protectedFields.length>0;
      refs.set(ref,{el,label,url:dest.url,manual});
      elements.push({ref,tag:el.localName,role:el.getAttribute('role'),label,rect:bounds,
        href:dest.url,submit:dest.submit,manual,disabled:!!el.disabled,
        editable:!manual&&(el.localName==='textarea'||(el.localName==='input'&&['text','search','url','number','tel'].includes(el.type))||el.isContentEditable)});
    }
    const content=protectedFields.length?'':(document.body?.innerText||'');
    let next=Math.min(request.offset+request.limit,content.length);
    if(next<content.length && /[\uD800-\uDBFF]/.test(content[next-1]))next++;
    return {title:document.title.slice(0,256),width:innerWidth,height:innerHeight,scrollX,scrollY,
      sensitive:protectedFields.length>0,text:content.slice(request.offset,next),offset:request.offset,nextOffset:next,
      more:next<content.length,totalCharacters:content.length,elements};
  }
  const record=globalThis.__yzElements?.get(request.ref);
  if(!record) return {error:'BROWSER_STALE_ELEMENT'};
  const {el,label,url,manual}=record;
  if(manual||sensitive(el)||protectedFields.length) return {error:'BROWSER_MANUAL_LOGIN_REQUIRED'};
  const bounds=rect(el),dest=target(el);
  if(!visible(el,bounds)||el.disabled||description(el)!==label||dest.url!==url)return {error:'BROWSER_STALE_ELEMENT'};
  const x=bounds.x+bounds.width/2,y=bounds.y+bounds.height/2;
  const top=document.elementFromPoint(x,y);
  if(!top || (top!==el&&!el.contains(top)))return {error:'BROWSER_ELEMENT_COVERED'};
  if(request.op==='fill'){
    if(el.readOnly || !((el.localName==='input'&&['text','search','url','number','tel'].includes(el.type))||el.localName==='textarea'||el.isContentEditable))
      return {error:'BROWSER_ELEMENT_NOT_EDITABLE'};
    el.focus({preventScroll:true});
    if(document.activeElement!==el || !el.isConnected || sensitive(el))return {error:'BROWSER_STALE_ELEMENT'};
    if(el.isContentEditable){
      const range=document.createRange();range.selectNodeContents(el);
      const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
    } else {el.select();}
  }
  if(request.op==='click' && typeof el.click==='function' && (document.hidden || !document.hasFocus() || globalThis.__yzPaint==='pending')){
    // Hidden tabs do not receive synthetic pointer dispatch reliably. Keep
    // the reference until the Agent has checked the exact link/form grant.
    return {domActivation:true,...dest};
  }
  globalThis.__yzElements.delete(request.ref);
  if(request.op==='activate'){
    if(dest.submit!==request.submit || dest.url!==request.url) return {error:'BROWSER_STALE_ELEMENT'};
    el.click();
  }
  return {x,y,...dest};
}
