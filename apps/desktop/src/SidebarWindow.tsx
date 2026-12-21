// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

type Props<T extends {id:string}> = {
  rows: readonly T[];
  label: string;
  activeId?: string;
  draggingId?: string;
  /** A project occupies one header plus its visible thread/control rows. */
  projectRows?: (row:T) => number;
  renderRow: (row:T) => ReactNode;
};

function indexAt(offsets:number[], pixel:number):number {
  let lo=0, hi=offsets.length-1;
  while(lo<hi){
    const mid=(lo+hi)>>>1;
    if(offsets[mid+1]<=pixel)lo=mid+1;
    else hi=mid;
  }
  return lo;
}

// A project list contains thread lists. Find only the row owned by this window,
// ignoring focus events from menus and dialogs portaled outside the sidebar.
function ownedRow(list:HTMLElement,target:EventTarget|null) {
  if(!(target instanceof HTMLElement)||!list.contains(target))return;
  let node:HTMLElement|null=target;
  while(node&&node.parentElement!==list)node=node.parentElement;
  return node?.dataset.windowIndex===undefined?undefined:Number(node.dataset.windowIndex);
}

/** Multiple windows share the original sidebar scrollport. Only the visible
 * rows and a small buffer mount. Gaps preserve native scrolling and drop geometry.
 * Keep both ends and focus neighbours mounted for normal Tab / Shift+Tab entry. */
export function SidebarWindow<T extends {id:string}>({rows,label,activeId,draggingId,projectRows,renderRow}:Props<T>) {
  const host=useRef<HTMLDivElement>(null);
  const focusRequest=useRef<string|undefined>(undefined);
  const [focused,setFocused]=useState<string>();
  const [coarse,setCoarse]=useState(()=>matchMedia("(pointer:coarse)").matches);
  const [range,setRange]=useState({start:0,end:16});
  const windowed=rows.length>16;
  const {offsets,positions}=useMemo(()=>{
    const offsets=[0],positions=new Map<string,number>();
    const item=coarse?44:30,heading=coarse?44:32;
    rows.forEach((row,index)=>{
      positions.set(row.id,index);
      offsets.push(offsets[index]+(projectRows?heading+item*projectRows(row):item));
    });
    return {offsets,positions};
  },[rows,coarse,projectRows]);

  useLayoutEffect(()=>{
    if(!windowed)return;
    const list=host.current!, root=list.closest<HTMLElement>(".sidebar-lists");
    if(!root)return;
    const measure=()=>{
      const top=root.getBoundingClientRect().top-list.getBoundingClientRect().top;
      const padding=200;
      const start=indexAt(offsets,top-padding);
      const end=Math.min(rows.length,indexAt(offsets,top+root.clientHeight+padding)+1);
      setRange(old=>old.start===start&&old.end===end?old:{start,end});
    };
    const pointer=matchMedia("(pointer:coarse)");
    const resize=()=>setCoarse(pointer.matches);
    setCoarse(pointer.matches);
    measure();
    const observer=new ResizeObserver(measure);
    observer.observe(root);
    // A project expanding above Recent shifts its origin without resizing it.
    for(const section of root.children)observer.observe(section);
    // Browser scroll events already run once per frame. Deferring a jump
    // another frame leaves an empty viewport when the scrollbar is dragged.
    root.addEventListener("scroll",measure,{passive:true});
    pointer.addEventListener("change",resize);
    return ()=>{
      observer.disconnect();
      root.removeEventListener("scroll",measure);
      pointer.removeEventListener("change",resize);
    };
  },[offsets,rows.length,windowed]);

  const selector=projectRows?".project-select":".conversation-select";
  useLayoutEffect(()=>{
    const id=focusRequest.current;
    if(id===undefined)return;
    focusRequest.current=undefined;
    host.current?.querySelector<HTMLButtonElement>(`:scope > [data-window-index="${positions.get(id)}"] ${selector}`)?.focus();
  },[focused,positions,selector]);

  const mounted=new Set<number>();
  for(let i=windowed?range.start:0;i<(windowed?Math.min(range.end,rows.length):rows.length);i++)mounted.add(i);
  const retain=(index:number)=>{if(index>=0&&index<rows.length)mounted.add(index);};
  retain(0);retain(rows.length-1);
  for(const key of [activeId,draggingId,focused]){
    if(key===undefined)continue;
    const index=positions.get(key);
    if(index===undefined)continue;
    retain(index);
    if(key===focused){retain(index-1);retain(index+1);}
  }
  const slots:ReactNode[]=[];
  let next=0;
  for(const index of [...mounted].sort((a,b)=>a-b)){
    if(next<index)slots.push(<div key={`gap-${index}`} aria-hidden="true" style={{height:offsets[index]-offsets[next]}}/>);
    const row=rows[index];
    slots.push(<div key={`row-${row.id}`} role="listitem" aria-setsize={rows.length} aria-posinset={index+1} data-window-index={index}>
      {renderRow(row)}
    </div>);
    next=index+1;
  }
  return <div ref={host} role="list" aria-label={label} className="sidebar-window"
    data-thread-count={projectRows?undefined:rows.length}
    onFocusCapture={event=>{
      const index=ownedRow(event.currentTarget,event.target);
      if(index!==undefined)setFocused(rows[index].id);
    }}
    onBlurCapture={event=>{
      const target=event.relatedTarget;
      if(target instanceof HTMLElement&&(event.currentTarget.contains(target)||target.closest(".thread-actions-menu,.project-popover")))return;
      setFocused(undefined);
    }}
    onKeyDown={event=>{
      if(event.defaultPrevented||event.nativeEvent.isComposing||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey
        ||!(event.target instanceof HTMLButtonElement)||!event.target.matches(selector))return;
      const index=ownedRow(event.currentTarget,event.target);
      if(index===undefined)return;
      const target=event.key==="ArrowDown"?index+1:event.key==="ArrowUp"?index-1:event.key==="Home"?0:event.key==="End"?rows.length-1:undefined;
      if(target===undefined||!rows[target])return;
      event.preventDefault();
      if(index===target)return;
      if(windowed&&(target<range.start||target>=range.end)){
        // focus() scrolls synchronously. Mount the destination before that
        // scroll so Home/End never paint an isolated row over a spacer.
        const height=event.currentTarget.closest<HTMLElement>(".sidebar-lists")?.clientHeight??0;
        const top=offsets[target];
        setRange({start:indexAt(offsets,top-height),end:indexAt(offsets,top+height)+1});
      }
      focusRequest.current=rows[target].id;
      setFocused(rows[target].id);
    }}>
    {slots}
  </div>;
}
