// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import test from 'node:test';
import assert from 'node:assert/strict';
import {modelSelection,validateTurnModel} from '../../services/central-gateway/dist/model-selection.js';

const available={model:'last',inputModalities:['text','image'],defaultReasoningEffort:'high',
  supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'medium'}],serviceTiers:[{id:'fast'}]};
const chosen={model:'last',effort:'high',serviceTierForTurn:'fast',collaborationMode:{settings:{model:'last',reasoning_effort:'high'}}};
test('model and effort overrides must agree, provider selection stays server-owned',()=>{
  assert.deepEqual(modelSelection(chosen),{model:'last',effort:'high',tiers:['fast']});
  assert.throws(()=>modelSelection({...chosen,model:'first'}),/MODEL_SELECTION_CONFLICT/);
  assert.throws(()=>modelSelection({...chosen,effort:'medium'}),/MODEL_SELECTION_CONFLICT/);
  assert.throws(()=>modelSelection({...chosen,modelProvider:'different'}),/MODEL_PROVIDER_OVERRIDE_DENIED/);
  assert.equal(modelSelection({model:'first',serviceTier:'fast',serviceTierForTurn:'default'}).model,'first');
});
test('last page, hidden models, advertised options and inherited defaults are honored',async()=>{
  const calls=[];
  const request=async params=>{
    calls.push(params);
    return params.cursor?{data:[available]}:{data:Array.from({length:100},(_,i)=>({id:'model-'+i})),nextCursor:'101'};
  };
  await validateTurnModel(chosen,request,true,true);
  assert.deepEqual(calls,[{includeHidden:true},{includeHidden:true,cursor:'101'}]);
  await validateTurnModel({...chosen,serviceTier:'fast',serviceTierForTurn:'default'},request,true,true);
  await validateTurnModel({model:'custom'},async()=>({data:[{model:'custom',hidden:true}]}),true,true);
  await validateTurnModel({model:'old'},async()=>({}),true,false);
  await assert.rejects(validateTurnModel({model:'old'},async()=>({}),true,true),/MODEL_CATALOG_INVALID/);
});
test('unavailable models and unsupported inputs never silently use a different model',async()=>{
  const request=async()=>({data:[{...available,inputModalities:['text']}]});
  await assert.rejects(validateTurnModel({model:'missing'},request,false,true),/MODEL_SELECTION_UNAVAILABLE/);
  await assert.rejects(validateTurnModel(chosen,request,true,true),/MODEL_IMAGE_UNSUPPORTED/);
  await assert.rejects(validateTurnModel({model:'last',effort:'unsupported'},request,false,true),/MODEL_EFFORT_UNSUPPORTED/);
  await assert.rejects(validateTurnModel({model:'last',serviceTierForTurn:'unsupported'},request,false,true),/MODEL_TIER_UNSUPPORTED/);
  await assert.rejects(validateTurnModel(chosen,async()=>({data:[],nextCursor:'loop'}),true,true),/MODEL_CATALOG_INVALID/);
});
