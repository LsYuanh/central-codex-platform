// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import type { RpcClient } from "./platform-gateway-client";

export type Rule = {kind:"interval"|"once"|"weekdays"|"weekly"|"daily";timeZone:string;at?:string;date?:string;minutes?:number;anchor?:number;days?:number[]};
export type Draft = {
  id?:string;revision?:number;name:string;prompt:string;rule:Rule;model?:string;readOnly:boolean;enabled:boolean;
  missed:"skip"|"latest"|"queue";overlap:"skip"|"queue";notify:"quiet"|"inbox";skills:{id:string;revision:number}[];
};
export type Definition = Draft & {id:string;revision:number;nextAt?:number;permission:string;threadId:string;directory:string;pausedReason?:string};
export type Execution = {
  threadId?:string;status:string;turnId?:string;changedFiles:string[];result?:string;error?:string;devicePending?:boolean;
  outputs?:{id:string;name:string;status:string;path?:string;error?:string}[];approval?:{method:string;expiresAt?:number};
};
export type Run = {
  id:string;threadId:string;scheduleId:string;revision:number;name:string;trigger:"timer"|"manual";timeZone:string;dueAt:number;
  status:string;execution?:Execution;reason?:string;deviceId:string;admitted?:number;finished?:number;unread:boolean;snapshot?:Definition;
};
export type Inbox = {definitions:Definition[];runs:Run[];unread:number;nextCursor?:string|null};
export type Preview = {rule:Rule;instants:number[]};

type Pair = [string,string];
export const frequencies: Record<Rule["kind"],Pair> = {
  weekdays:["工作日","Weekdays"],daily:["每天","Daily"],weekly:["每周","Weekly"],interval:["按间隔","Interval"],once:["仅一次","Once"],
};
export const states: Record<string,Pair> = {
  queued:["排队中","Queued"],waitingDevice:["等待原设备","Waiting for device"],waitingDesktop:["等待桌面连接","Waiting for desktop"],
  starting:["正在准备","Preparing"],running:["执行中","Running"],approval:["等待处理","Needs attention"],stopping:["正在停止","Stopping"],
  unknown:["待核对","Unconfirmed"],succeeded:["已完成","Completed"],failed:["失败","Failed"],skipped:["已跳过","Skipped"],
  cancelled:["已取消","Cancelled"],reviewed:["已人工核对","Reviewed by user"],
};
const reasons: Record<string,Pair> = {
  AGENT_OFFLINE:["设备离线，请连接原设备。","Reconnect the original device."],
  SCHEDULE_DESKTOP_REQUIRED:["需要原用户登录并保持桌面连接。","Sign in and keep the desktop connected."],
  SCHEDULE_SOURCE_UNAVAILABLE:["原对话或项目不可用，日程已暂停。","The original chat or project is unavailable."],
  SCHEDULE_READ_ONLY:["当前对话仅允许只读任务。","This chat only allows read-only tasks."],
  SCHEDULE_BINDING_CHANGED:["设备安装身份或执行目录已变化，请重新配置。","The device installation or directory changed. Set up a new schedule."],
  SCHEDULE_AUTHORIZATION_CHANGED:["授权或技能修订已变化，请重新确认。","Authorization or a selected skill changed. Review the schedule."],
  SCHEDULE_DEVICE_RESULT_UNKNOWN:["设备操作可能仍在运行，请核对后再继续。","Device work may still be running. Check before continuing."],
  SCHEDULE_WAIT_PREVIOUS:["等待上一次运行结束或核对。","Waiting for the previous run to finish or be reviewed."],
  SCHEDULE_USER_CANCELLED:["用户已请求停止。","Stopped by user."], SCHEDULE_INTERRUPTED:["运行已中断。","Run interrupted."],
  SCHEDULE_SUPERSEDED:["已由较新的触发替代。","Superseded by a newer occurrence."],
  SCHEDULE_MISSED:["错过触发，按设置跳过。","Missed occurrence skipped by policy."],
  SCHEDULE_OVERLAP:["上一次运行尚未结束，按设置跳过。","An earlier run is still active. Skipped by policy."],
  SCHEDULE_TIME_PAST:["该时刻已过去，请修改。","Choose a future time."],
  SCHEDULE_DATE_INVALID:["请填写有效日期。","Enter a valid date."], SCHEDULE_TIME_INVALID:["请填写有效时间。","Enter a valid time."],
  SCHEDULE_ZONE_INVALID:["请填写有效的 IANA 时区。","Enter a valid IANA time zone."],
  SCHEDULE_LOCAL_TIME_MISSING:["该时刻因夏令时切换而不存在。","This clock time does not exist due to the time change."],
  SCHEDULE_REVISION_CONFLICT:["日程已变化，请刷新后重试。","Schedule changed. Refresh and try again."],
  SCHEDULE_SAVING_OUTPUT:["正在确认产物保存结果。","Checking saved output."],
  SCHEDULE_OUTPUT_FAILED:["产物未能完整保存，请打开执行对话核对。","Some outputs could not be saved. Open the run to check."],
  SCHEDULE_UNCERTAIN_REVIEWED:["已人工核对，未自动重试。","Reviewed without an automatic retry."],
  SCHEDULE_RECEIPT_MISSING:["执行回执缺失，不会重复派发。","Missing execution receipt. The task will not be replayed."],
  SCHEDULE_PAUSED:["日程已暂停。","Schedule paused."],SCHEDULE_REMOVED:["日程已删除。","Schedule removed."],
  SCHEDULE_EDITED:["日程已修改。","Schedule changed."],
};
export function reason(value:unknown,loc:0|1) {
  const text=value instanceof Error ? value.message : String(value);
  const key=text.replace(/^Error:\s*/,"").split(":")[0];
  return reasons[key]?.[loc] ?? text;
}
export function formatInstant(value:number,zone:string,loc:0|1) {
  return new Intl.DateTimeFormat(loc===1?"en-GB":"zh-CN",{timeZone:zone,dateStyle:"medium",timeStyle:"short",hourCycle:"h23"}).format(value);
}
export const active = (status:string)=>["queued","waitingDevice","waitingDesktop","starting","running","approval","stopping","unknown"].includes(status);

export function newDraft(): Draft {
  return {name:"",prompt:"",rule:{kind:"weekdays",at:"09:00",timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"},
    missed:"skip",overlap:"queue",notify:"inbox",enabled:false,readOnly:true,skills:[]};
}

export function editDraft(d:Definition):Draft {
  const {id,revision,name,prompt,rule,model,readOnly,enabled,missed,overlap,notify,skills}=d;
  return {id,revision,name,prompt,rule,model,readOnly,enabled,missed,overlap,notify,skills};
}

export async function scheduleRequest<T>(client:RpcClient,threadId:string,action:string,params:Record<string,unknown>={}) {
  const response=await client.request("schedule/action",{threadId,action,...params});
  if (!response.result || typeof response.result!=="object") throw Error("SCHEDULE_RESPONSE_INVALID");
  return response.result as T;
}
