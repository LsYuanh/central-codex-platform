// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import assert from 'node:assert/strict';
import { actionFor, attentionTargets, defaults, nextAttention, readPreferences, rebind, shortcut } from '../../apps/desktop/src/desktop-shortcuts.ts';

for(const mac of [false,true]){
  const key={code:'KeyA',key:'a',ctrlKey:!mac,metaKey:mac,altKey:true,getModifierState:()=>false};
  const original=shortcut(key,mac);
  assert.equal(actionFor(original,defaults(),mac),'attention');
  for(const mask of [{isComposing:true},{keyCode:229},{key:'Process'},{getModifierState:()=>true}]){
    assert.equal(shortcut({...key,...mask},mac),undefined);
  }
  const changed=readPreferences(JSON.stringify(rebind('attention','Mod+Alt+I',defaults(),mac)),mac);
  assert.equal(actionFor(original,changed,mac),undefined);
  assert.equal(actionFor('Mod+Alt+I',changed,mac),'attention');
}
const row=(threadId,kind,read=false)=>({threadId,kind,read});
const order=['C','B','A','Z'];
const request=row('C','approval',true);
const uncertain=row('A','uncertain');
const completion=row('Z','completed');
const history=[row('C','completed'),completion,row('B','running'),row('Z','approval')];
const tasks=attentionTargets([row('C','uncertain'),request,uncertain,row('C','approval')],history);
assert.equal(nextAttention(order,'B',tasks),uncertain);
assert.equal(nextAttention(order,'A',tasks),request);
assert.equal(nextAttention(order,'C',tasks),uncertain);
assert.equal(nextAttention(order,'C',attentionTargets([request],history)),request);
assert.equal(nextAttention(order,'A',attentionTargets([],history)),completion);
assert.equal(nextAttention(order,'B',attentionTargets([], [row('C','approval'),row('A','running'),row('Z','completed',true)])),undefined);
assert.equal(nextAttention(['B'],'B',attentionTargets([request],[])),request);
console.log('PASS attention shortcut, IME, remapping, live requests, wrap, off-page, no-op and unread fallback');
