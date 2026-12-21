// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
// Mod is Command on macOS and Control on Windows/Linux. Physical key names
// keep shortcuts independent of the active IME and its translated characters.
type Binding={zh:string;en:string;keys:string[]};
const entry=(zh:string,en:string,...keys:string[]):Binding=>({zh,en,keys});
export const commands={
  palette:entry("打开命令面板","Open command menu","Mod+K","Mod+Shift+P"),
  chats:entry("切换对话","Switch chats","Mod+Shift+K"),
  keys:entry("快捷键与辅助功能","Shortcuts and accessibility","Mod+/"),
  activity:entry("任务与通知","Tasks and notifications","Mod+Alt+U"),
  attention:entry("下一条需要处理的对话","Next chat needing attention","Mod+Alt+A"),
  markRead:entry("将通知标为已读","Mark notifications as read","Shift+Esc"),
  new:entry("新对话","New chat","Mod+N","Mod+Shift+O"),
  search:entry("搜索对话","Search chats"),
  find:entry("在此对话中查找","Find in this chat","Mod+F"),
  focus:entry("聚焦输入框","Focus composer","Mod+Shift+L"),
  messages:entry("阅读对话消息","Read chat messages"),
  previous:entry("上一个对话","Previous chat","Mod+Shift+[","Ctrl+Shift+Tab","Mod+PageUp"),
  next:entry("下一个对话","Next chat","Mod+Shift+]","Ctrl+Tab","Mod+PageDown"),
  stop:entry("停止当前任务","Stop current task","Mod+Shift+."),
  retry:entry("恢复对话或核对未决提交","Recover chat or check pending submission","Mod+Shift+Y"),
  approval:entry("查看待确认请求","Review pending requests"),
  sidebar:entry("切换侧边栏","Toggle sidebar","Mod+B","Mod+Shift+S"),
  workbench:entry("切换工作台","Toggle workbench","Mod+J"),
  terminal:entry("打开终端","Open terminal","Ctrl+Backquote"),
  files:entry("打开本机文件","Open local files","Mod+Shift+E","Mod+P"),
  history:entry("查看对话历史与正文搜索","Chat history and message search"),
  receipt:entry("核对设备操作回执","Device operation receipts"),
  artifacts:entry("查看文件产物及版本","Artifacts and revisions"),
  extensions:entry("管理插件和钩子","Plugins and hooks"),
  git:entry("打开 Git 审查","Open Git review","Ctrl+Shift+G"),
  browser:entry("打开本机浏览器面板","Open device browser panel","Mod+T"),
  agents:entry("查看子代理","View agents"),
  schedules:entry("查看计划任务","View scheduled tasks"),
  computer:entry("查看电脑控制","View computer control"),
  settings:entry("打开设置","Open settings","Mod+,"),
  skills:entry("管理技能","Manage skills"),
  archive:entry("查看已归档聊天","View archived chats"),
  updates:entry("检查版本更新","Version updates"),
  larger:entry("放大对话文字","Increase chat text size","Mod+=","Mod+Shift+="),
  smaller:entry("缩小对话文字","Decrease chat text size","Mod+-"),
  reset:entry("恢复默认字号","Reset chat text size","Mod+0"),
};
export type CommandId=keyof typeof commands;
export const commandIds=Object.keys(commands) as CommandId[];
export type Preferences={bindings:Partial<Record<CommandId,string>>;font:number;reduceMotion:boolean;notify:boolean};
export const defaults=():Preferences=>({bindings:{},font:14,reduceMotion:false,notify:false});
type KeyEvent=Pick<KeyboardEvent,"code"|"key"|"ctrlKey"|"metaKey"|"altKey"|"shiftKey"|"isComposing"|"keyCode"|"defaultPrevented"|"getModifierState">;
const special:Record<string,string>={
  Slash:"/",Backquote:"Backquote",BracketLeft:"[",BracketRight:"]",Comma:",",Period:".",Minus:"-",
  Equal:"=",NumpadAdd:"=",NumpadSubtract:"-",Escape:"Esc",PageUp:"PageUp",PageDown:"PageDown",Tab:"Tab",
};
export function shortcut(event:KeyEvent,mac:boolean):string|undefined{
  if(event.isComposing||event.keyCode===229||event.key==="Process"||event.defaultPrevented||event.getModifierState("AltGraph"))return;
  const key=special[event.code]??event.code.match(/^(?:Key|Digit|Numpad)([A-Z0-9])$/)?.[1];
  if(!key)return;
  if(!mac&&event.metaKey)return;
  const primary=mac?event.metaKey:event.ctrlKey;
  const control=mac&&event.ctrlKey;
  if(!primary&&!control&&!event.altKey&&!(event.shiftKey&&key==="Esc"))return;
  return [primary&&"Mod",control&&"Ctrl",event.altKey&&"Alt",event.shiftKey&&"Shift",key].filter(Boolean).join("+");
}
export function bindings(id:CommandId,prefs:Preferences,mac:boolean):string[] {
  if(prefs.bindings[id]!==undefined)return prefs.bindings[id]?[prefs.bindings[id]]:[];
  return commands[id].keys.map(key=>mac?key:key.replace(/^Ctrl\+/,"Mod+"));
}
export function actionFor(key:string|undefined,prefs:Preferences,mac:boolean):CommandId|undefined{
  return key?commandIds.find(id=>bindings(id,prefs,mac).includes(key)):undefined;
}
export function printable(key:string,mac:boolean){
  return key.replace("Mod+",mac?"⌘+":"Ctrl+").replace("Backquote",String.fromCharCode(96));
}
export function rebind(id:CommandId,key:string,prefs:Preferences,mac:boolean):Preferences{
  const existing=actionFor(key,prefs,mac);
  if(existing&&existing!==id)throw Error("SHORTCUT_CONFLICT");
  if(key&&(!/^(Mod\+|Ctrl\+|Alt\+)(Ctrl\+)?(Alt\+)?(Shift\+)?([A-Z0-9/.,=\[\]-]|Backquote|Tab|PageUp|PageDown)$/.test(key)
    || /^(Mod\+([1-9]|C|X|V|A|Z|Y|W|Q|R|S)|Mod\+Shift+[VZ]|Alt\+Tab)$/.test(key))) throw Error("SHORTCUT_RESERVED");
  if(!key&&id==="palette")throw Error("SHORTCUT_RESERVED");
  return {...prefs,bindings:{...prefs.bindings,[id]:key}};
}
export function readPreferences(raw:string|null,mac:boolean):Preferences{
  let prefs=defaults();
  if(!raw)return prefs;
  try{
    const value=JSON.parse(raw);
    if(Number.isInteger(value?.font))prefs.font=Math.min(30,Math.max(11,value.font));
    prefs.reduceMotion=value?.reduceMotion===true;
    prefs.notify=value?.notify===true;
    for(const id of commandIds) {
      const next=value?.bindings?.[id];
      if(typeof next!=="string")continue;
      try{ prefs=rebind(id,next,prefs,mac); }catch{ /* Discard obsolete shortcuts. */ }
    }
  }catch{ /* Invalid storage cannot block normal shortcuts. */ }
  return prefs;
}
// Live requests outrank unread results even after "mark all read". History
// can still contain a resolved request until notification effects run.
export function attentionTargets<T extends {threadId:string;kind:string;read:boolean}>(live:Iterable<T>,history:readonly T[]){
  const targets=new Map<string,T>();
  for(const item of live){
    if(item.kind==="approval"&&targets.get(item.threadId)?.kind!=="approval")targets.set(item.threadId,item);
    if(item.kind==="uncertain"&&!targets.has(item.threadId))targets.set(item.threadId,item);
  }
  if(!targets.size)for(const item of history){
    if(!item.read&&["completed","failed","stopped"].includes(item.kind)&&!targets.has(item.threadId))targets.set(item.threadId,item);
  }
  return targets;
}

export function nextAttention<T>(ids:readonly string[],current:string|undefined,targets:ReadonlyMap<string,T>){
  // Follow sidebar order, including a deterministic tail for unloaded chats.
  const order=[...new Set([...ids,...targets.keys()])];
  const index=current?order.indexOf(current):-1;
  for(let step=1;step<=order.length;step++){
    const item=targets.get(order[(index+step)%order.length]);
    if(item)return item;
  }
}

export function nextChat(ids:string[],current:string|undefined,delta:number) {
  if(!ids.length)return;
  const index=current?ids.indexOf(current):-1;
  if(index<0)return delta>0?ids[0]:ids.at(-1);
  return ids[(index+delta+ids.length)%ids.length];
}
export function commandMatch(query:string,...terms:string[]) {
  const normalized=(input:string)=>input.normalize("NFKC").toLowerCase().trim();
  const text=normalized(terms.join(" "));
  return normalized(query).split(/\s+/).every(word=>text.includes(word));
}
