// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import type { ServiceMetrics } from "./service-client";
import "./runtime-workload.css";

function duration(ms:number){
  if(ms<1000)return ms+" 毫秒";
  if(ms<60_000)return Math.floor(ms/100)/10+" 秒";
  return Math.floor(ms/60_000)+" 分 "+Math.floor(ms%60_000/1000)+" 秒";
}

export function RuntimeWorkload({metrics,snapshot=false}:{metrics:ServiceMetrics;snapshot?:boolean}){
  const data=metrics.workload;
  if(!data)return <p className="runtime-workload-missing">
    {snapshot?"本次报告":"当前服务"}未提供有效的排队与设备能力统计。可在核对运行包版本后刷新。
  </p>;
  const missing=metrics.onlineDevices-data.updatedAgents;
  const storageBlocked=!data.storageHealthy;
  const review=data.unconfirmedTurns>0;
  const tips=[
    storageBlocked&&"中央状态或审计写入已受阻。检查数据盘空间与写入权限，恢复后核对待确认任务，再安排更新。",
    review&&"请在原对话核对任务结果和操作回执。未确认前请勿重复发送、写入或触发外部操作。",
    data.waitingApprovals>0&&"请从原对话与执行设备检查待回答的问题和审批请求。请勿在其他设备重复提交。",
    data.queuedRequests>0&&"如果等候持续增长，请核对运行任务、模型进程启动状态与已保存的并发设置。",
    data.deviceOperations>0&&"设备仍有操作进行中。维护前请在原设备确认执行与退出结果。",
    missing>0&&"部分在线设备尚未上报完整能力。请检查客户端版本、设备连接和工作台能力列表。",
    data.unavailableActions>0&&"部分操作暂不可用。请在对应设备的工作台查看缺少的组件或授权。",
  ].filter((tip):tip is string=>typeof tip==="string");
  return <section className="card runtime-workload" aria-label={snapshot?"采集时的任务与设备":"任务与设备"}>
    <header>
      <h2>{snapshot?"采集时的任务与设备":"任务与设备"}</h2>
      <span className={storageBlocked?"workload-issue":""}>{storageBlocked?"存储写入受阻":"存储未报告阻塞"}</span>
    </header>
    <dl>
      <div><dt>排队请求</dt><dd>{data.queuedRequests}</dd></div>
      <div><dt>最长已等待</dt><dd title={data.oldestWaitMs+" 毫秒"}>{data.queuedRequests?duration(data.oldestWaitMs):"无排队"}</dd></div>
      <div><dt>待核对任务</dt><dd className={review?"workload-issue":""}>{data.unconfirmedTurns}</dd></div>
      <div><dt>等待回应或审批</dt><dd>{data.waitingApprovals}</dd></div>
      <div><dt>设备操作</dt><dd>{data.deviceOperations}</dd></div>
      <div><dt>已上报能力 / 在线</dt><dd>{data.updatedAgents} / {metrics.onlineDevices}</dd></div>
      <div><dt>待上报设备</dt><dd>{missing}</dd></div>
      <div><dt>不可用操作条目</dt><dd>{data.updatedAgents?data.unavailableActions:"暂无上报"}</dd></div>
    </dl>
    <details open={snapshot||storageBlocked||review}>
      <summary>{tips.length?"核对与恢复建议":"统计说明"}</summary>
      {tips.length>0&&<ul>{tips.map(tip=><li key={tip}>{tip}</li>)}</ul>}
      <p>等待时长仅计算当前排队时间。设备操作包含在途请求及另有任务的设备。能力只统计已上报完整快照的在线设备，相同操作按设备分别计数。</p>
      <p>这些计数可能重叠。更新或停止前仍需等待服务完成安全检查。</p>
    </details>
  </section>;
}
