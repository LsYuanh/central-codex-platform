// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
type Row = Record<string,unknown>;
type Catalog = (params:Row)=>Promise<unknown>;
const row=(v:unknown):v is Row=>!!v&&typeof v==="object"&&!Array.isArray(v);
const field=(v:unknown)=>{
  if(v==null)return;
  if(typeof v!=="string"||!v.trim()||v.trim()!==v)throw Error("MODEL_SELECTION_INVALID");
  return v;
};

/** Both controls configure the same inference. Avoid a conflicting selector
 * being silently ignored by a native collaboration-mode override. */
export function modelSelection(payload:Row){
  if(payload.modelProvider!=null)throw Error("MODEL_PROVIDER_OVERRIDE_DENIED");
  const settings=row(payload.collaborationMode)&&row(payload.collaborationMode.settings)?payload.collaborationMode.settings:{};
  const model=field(payload.model), nested=field(settings.model);
  const effort=field(payload.effort),modeEffort=field(settings.reasoning_effort);
  if(model&&nested&&model!==nested||effort&&modeEffort&&effort!==modeEffort)throw Error("MODEL_SELECTION_CONFLICT");
  const tiers=[field(payload.serviceTier),field(payload.serviceTierForTurn)].filter((value):value is string=>!!value&&value!=="default");
  return {model:model??nested,effort:effort??modeEffort,tiers};
}

/** Validate advertised options. Older runtimes may omit capabilities, so an
 * absent list is unknown, not evidence that an input type is unsupported. */
export async function validateTurnModel(payload:Row,request:Catalog,containsImage:boolean,required:boolean){
  const {model,effort,tiers}=modelSelection(payload);
  if(!model)return;
  let cursor:string|undefined;
  const seen=new Set<string>();
  for(;;){
    const page=await request({includeHidden:true,...(cursor?{cursor}:{})});
    const rows=row(page)?page.data??page.models:undefined;
    if(!row(page)||!Array.isArray(rows)){
      if(!required&&!cursor)return;
      throw Error("MODEL_CATALOG_INVALID");
    }
    for(const item of rows){
      if(!row(item)||(item.model??item.id)!==model)continue;
      if(containsImage&&Array.isArray(item.inputModalities)&&!item.inputModalities.includes("image"))throw Error("MODEL_IMAGE_UNSUPPORTED");
      if(effort&&Array.isArray(item.supportedReasoningEfforts)
        &&!item.supportedReasoningEfforts.some(entry=>row(entry)&&entry.reasoningEffort===effort)
        &&item.defaultReasoningEffort!==effort)throw Error("MODEL_EFFORT_UNSUPPORTED");
      const available=Array.isArray(item.serviceTiers)?item.serviceTiers.filter(row).map(entry=>entry.id):item.additionalSpeedTiers;
      if(Array.isArray(available)&&tiers.some(tier=>tier!==item.defaultServiceTier&&!available.includes(tier)))throw Error("MODEL_TIER_UNSUPPORTED");
      return;
    }
    const next=page.nextCursor;
    if(next===null||next===undefined||next==="")throw Error("MODEL_SELECTION_UNAVAILABLE");
    if(typeof next!=="string"||seen.has(next))throw Error("MODEL_CATALOG_INVALID");
    seen.add(next);cursor=next;
  }
}
