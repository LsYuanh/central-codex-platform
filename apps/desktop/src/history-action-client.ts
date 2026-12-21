// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import type {RpcClient} from "./platform-gateway-client";

export const modes={
  branch:["创建分支","Branch"],compact:["整理上下文","Summarize"],rollback:["从此轮撤回","Revert from here"],
  quote:["引用此轮","Quote turn"],handoff:["在本机接手","Continue here"],
};
export type Mode=keyof typeof modes;
export type Source={id:string;title:string;deviceId:string;local:boolean;archived:boolean;active:boolean;waitingForApproval:boolean};
export type Turn={id:string;number:number;status:string;messages:{role:string;text:string}[]};
export type Observation={source:Source;turns:Turn[];total:number;version:string;before:string|null};
export type Plan={mode:Mode;token:string;turnNumber:number;version:string;kept:number;excluded:number;
  target:{deviceId:string;project?:string;directory:string};outline?:string;turns?:Turn[]};
export type Link={id:string;mode:Mode;sourceId:string;title?:string;version:string;turnNumber:number;status:string;available:boolean};
export type Hit={source:Source;turnId:string;turnNumber:number;role:string;version:string;excerpt:string};
export type Results={items:Hit[];total:number;scanned:number;missing:string[];nextCursor:Record<string,unknown>|null};
export type List={items:Source[];nextCursor:string|null};
export const selectable=(turn:Turn)=>["completed","interrupted","failed"].includes(turn.status);

export async function historyRequest<T>(client:RpcClient,threadId:string,action:string,params:Record<string,unknown>={}){
  const response=await client.request("history/action",{threadId,action,...params});
  if(!response.result||typeof response.result!=="object")throw Error("HISTORY_RESPONSE_INVALID");
  return response.result as T;
}

const errors:Record<string,[string,string]>={
  HISTORY_SOURCE_CHANGED:["来源、权限或版本已变化，请刷新后重新预览。","The source, permission or version changed. Refresh and preview again."],
  HISTORY_CURSOR_EXPIRED:["结果已变化，请重新搜索。","Results changed. Restart the search."],
  HISTORY_SOURCE_UNAVAILABLE:["来源不可用或已删除。","Source is unavailable or deleted."],
  HISTORY_REFERENCE_EXPIRED:["引用已失效，请移除后重新选择。","The reference expired. Remove it and select a new one."],
  HISTORY_TURN_UNAVAILABLE:["请选择已结束的轮次。","Choose a finished turn."],
  HISTORY_PREVIEW_EXPIRED:["预览已失效，请重新预览。","Preview expired. Preview again."],
  HISTORY_TARGET_BUSY:["请等待目标对话空闲，再添加引用。","Wait for the target conversation to finish before adding a quote."],
  HISTORY_ALREADY_PENDING:["此轮已在下一条消息中。","This turn is already queued."],
  HISTORY_LINK_BUSY:["引用状态已变化，请刷新。","Refresh to check the quote status."],
  HISTORY_CREATION_UNCONFIRMED:["创建结果未确认，请先核对对话列表，勿重复创建。","Creation is unconfirmed. Check conversations before trying again."],
  HISTORY_TARGET_DEVICE_MISMATCH:["请切换到本机对话或从新对话页打开历史。","Select a local conversation or open History from a new chat."],
  HISTORY_UNAVAILABLE:["当前无法读取历史，请稍后重试。","History unavailable. Retry later."],
  HISTORY_RESPONSE_INVALID:["历史响应无效，请刷新重试。","Invalid response. Refresh and retry."],
};
export function describeHistoryError(reason:unknown,loc:number) {
  const code=String(reason).match(/\bHISTORY_[A-Z_]+/)?.[0];
  return code&&errors[code]?errors[code][loc]:String(reason).replace(/^Error:\s*/,"");
}
