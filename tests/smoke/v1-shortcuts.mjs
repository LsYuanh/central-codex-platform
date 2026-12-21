// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { actionFor, bindings, commandIds, commandMatch, defaults, nextChat, readPreferences, rebind, shortcut } from '../../apps/desktop/src/desktop-shortcuts.ts';

const event={code:'KeyK',key:'k',ctrlKey:true,getModifierState:()=>false};
assert.equal(shortcut(event,false),'Mod+K');
assert.equal(shortcut({...event,ctrlKey:false,metaKey:true},true),'Mod+K');
assert.equal(shortcut({...event,ctrlKey:false,metaKey:true},false),undefined);
for(const mask of [{keyCode:229},{key:'Process'},{isComposing:true},{defaultPrevented:true},{getModifierState:()=>true}]){
  assert.equal(shortcut({...event,...mask},false),undefined);
}
for(const mac of [false,true]){
  const prefs=defaults();
  for(const id of commandIds)for(const key of bindings(id,prefs,mac))assert.equal(actionFor(key,prefs,mac),id);
  assert.throws(()=>rebind('retry','Mod+K',prefs,mac),/CONFLICT/);
  assert.throws(()=>rebind('stop','Mod+V',prefs,mac),/RESERVED/);
  const custom=rebind('retry','Mod+Alt+I',prefs,mac);
  assert.equal(actionFor('Mod+Alt+I',readPreferences(JSON.stringify(custom),mac),mac),'retry');
  assert.deepEqual(readPreferences('bad',mac),prefs);
}
assert(commandMatch('查看 子代理','查看子代理','View agents'));
assert(commandMatch('Ｇｉｔ Review','Git review'));
assert.equal(nextChat(['A','B','C'],'A',-1),'C');
assert.equal(nextChat(['A','B','C'],'C',1),'A');
assert.equal(nextChat([],undefined,1),undefined);
console.log('PASS cross-platform keyboard mapping, IME, conflicts, preferences and navigation');
