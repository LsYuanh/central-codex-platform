// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { t, useLocale, text as formatMessage } from "./i18n";
import { UiIcon } from "./UiIcon";

import { useId, useState, type ReactNode } from "react";
import type { ChatMessage, ExecutionActivity } from "./gateway-ui-events";
import { isProcessMessage, compactConversationRows, type ConversationGroup } from "./conversation-content";
import { formatTurnDuration, type TurnTiming } from "./turn-timing";

interface Props {
  group: ConversationGroup;
  timing?: TurnTiming;
  running: boolean;
  waiting?: "answer" | "approval";
  readingHistory?: boolean;
  now: number;
  executions: ExecutionActivity[];
  renderMessage: (message: ChatMessage) => ReactNode;
  renderExecution: (execution: ExecutionActivity) => ReactNode;
}

export function executionName(tool: string) {
  if(tool.startsWith("device_computer_")){
    const action=tool.slice("device_computer_".length);
    const name:Record<string,string>={
      useApp:t("连接本机应用"),finish:t("结束应用协作"),status:t("检查窗口状态"),
      observe:t("识别窗口控件"),screenshot:t("查看窗口画面"),click:t("点击"),move:t("移动指针"),
      drag:t("拖动"),scroll:t("滚动"),press:t("按键"),type:t("输入文字"),invoke:t("触发控件"),
      toggle:t("切换控件"),select:t("选中控件"),setValue:t("填写文本")
    };
    return t("电脑操作")+(name[action]?" · "+name[action]:"");
  }
  switch (tool) {
    case "device_exec": return t("本机命令");
    case "device_workspace_search": return t("本机代码搜索");
    case "device_workspace_apply_patch":
    case "device_write_file": return t("本机文件修改");
    case "device_workspace_read_text":
    case "device_read_file":
    case "device_read_text": return t("本机文件读取");
    case "device_workspace_list": return t("本机目录");
    case "device_workspace_git_status": return t("本机 Git 状态");
    case "device_workspace_git_diff": return t("本机 Git 差异");
    default: return `${t("本机操作")} · ${tool}`;
  }
}

function ExecutionSequence({ rows, renderRow, reveal, execution }: {
  execution?: ExecutionActivity;
  rows: ChatMessage[];
  renderRow: (row: ChatMessage) => ReactNode;
  reveal: boolean;
}) {
  useLocale();
  const contentId = useId();
  const [expanded, setExpanded] = useState(false);
  const grouped = rows.length > 1 && !reveal;
  const open = expanded || !grouped;
  const first = rows[0];
  const label = execution ? executionName(execution.tool) : formatMessage(first.uiMessage ?? first.content);
  return <div className={`execution-sequence${grouped ? " is-grouped" : ""}`}>
    {grouped && <button type="button" className="execution-sequence-toggle"
      aria-label={t("{{p0}}执行步骤", { p0: open ? t("收起") : t("展开全部") })} aria-expanded={open} aria-controls={contentId}
      onClick={() => setExpanded(!open)}>
      <UiIcon name="check" /><span>{label}</span><small>{open ? t("收起") : t("展开项目数量", { count: rows.length })}</small>
      <span className={`turn-process-chevron${open ? " is-open" : ""}`} aria-hidden="true">›</span>
    </button>}
    <div className="execution-sequence-rows" id={contentId} hidden={!open}>
      {open && rows.map(renderRow)}
    </div>
  </div>;
}

// Only contiguous, successful calls of the same kind can share a disclosure.
// Never hide an active operation, a failed step or an uncertain write behind the last row.
function batchKey(row: ChatMessage, executions: ExecutionActivity[]) {
  if (row.kind === "tool" && row.itemStatus === "completed" && row.toolName) return "tool:" + row.toolName;
  if (row.kind !== "execution") return;
  const action = executions.find(e => e.requestId === row.executionId);
  if (action?.status === "succeeded" && (!action.patch || action.patch.outcome === "completed")) {
    return "local:" + action.tool;
  }
}

export function TurnConversation({ group, timing, running, waiting, readingHistory, now, executions, renderMessage, renderExecution }: Props) {
  useLocale();
  const contentId = useId();
  const mode = running ? "running" : timing?.status ?? "completed";
  const hasFinalAnswer = group.messages.some(row => row.role === "assistant" && row.phase === "final_answer"
    && (row.content.trim().length > 0 || Boolean(row.outputs?.length)));
  // Final text can start streaming before the turn completes. Collapse once at
  // that boundary, while preserving manual toggles during subsequent deltas.
  const disclosureMode = hasFinalAnswer && (running || mode === "completed") ? "answer" : mode;
  const [choice, setChoice] = useState({ mode: disclosureMode, open: disclosureMode === "running" });
  const [revealExecutions, setRevealExecutions] = useState(false);
  // Keep the reader's place if they scrolled up to inspect a step. Only
  // capture this at the answer boundary, never on a timer or a later delta.
  if (choice.mode !== disclosureMode) {
    const preserve = choice.mode === "running" && disclosureMode === "answer" && readingHistory && choice.open;
    setChoice({ mode: disclosureMode, open: disclosureMode === "running" || Boolean(preserve) });
  }
  const open = choice.open;
  const rows = compactConversationRows(group.messages.filter(row => !row.timingOnly), executions);
  const firstReply = rows.findIndex(row => row.role !== "user");
  const leading = firstReply < 0 ? rows : rows.slice(0, firstReply);
  const replies = firstReply < 0 ? [] : rows.slice(firstReply);
  const processRows = replies.filter(isProcessMessage);
  const hasProcess = processRows.length > 0 || running;
  const completedCount = processRows.filter(row => row.kind === "execution"
    ? Boolean(batchKey(row, executions)) : row.kind === "tool" && row.itemStatus === "completed").length;
  const active = executions.find(row => row.status === "running");
  const activeTool = processRows.some(row => row.kind === "tool" && row.itemStatus === "running");
  const waitingLabel = !running ? undefined : waiting === "answer" ? t("等待你的回答") : waiting ? t("等待你的确认") : undefined;
  const collapsedAction = active?.phase === "dispatched" ? t("中央已发起，等待本机回执") : active?.tool === "device_exec" ? t("正在本机执行命令")
    : active?.tool.includes("search") ? t("正在搜索代码") : active?.tool.includes("read") ? t("正在读取文件") : t("正在执行本机操作");
  const activity = waitingLabel ?? (hasFinalAnswer ? t("正在生成回复")
    : active && !open ? collapsedAction : active || activeTool ? t("处理过程") : t("中央处理中"));
  const status = mode === "failed" ? t("任务失败 · ") : mode === "interrupted" ? t("已停止 · ") : "";
  const label = running ? [activity, completedCount ? t("完成操作数量", { count: completedCount }) : undefined,
    timing?.startedAt !== undefined ? t("本轮 {{time}}", { time: formatTurnDuration(Math.max(0, now - timing.startedAt)) }) : undefined].filter(Boolean).join(" · ")
    : mode === "unknown" ? t("连接中断，结果待核对")
    : `${status}${timing?.durationMs !== undefined ? t("用时 {{p0}}", { p0: formatTurnDuration(timing.durationMs) }) : hasProcess ? t("处理过程") : t("用时未记录")}`;
  const uncertainChanges = executions.some(row => row.patch?.outcome === "partial" || row.patch?.outcome === "unknown");
  const needsReview = executions.some(row => !["succeeded", "running"].includes(row.status) || row.patch?.outcome === "failed")
    || processRows.some(row => row.kind === "tool" && (row.itemStatus === "failed" || row.itemStatus === "unknown" || (!running && row.itemStatus === "running")));
  const warning = uncertainChanges ? t("文件修改结果需要核对，查看详情") : !open && needsReview
    ? t("操作未成功或结果待核对，查看详情") : !open && active && (!running || hasFinalAnswer) ? t("有操作仍在进行") : undefined;
  const showHeader = hasProcess || Boolean(timing);
  const visible = replies.filter(row => !isProcessMessage(row) || open);
  const entries: (ChatMessage | ChatMessage[])[] = [];
  for (const row of visible) {
    if (isProcessMessage(row) && (row.kind === "tool" || row.kind === "execution")) {
      const last = entries[entries.length - 1];
      const key = batchKey(row, executions);
      if (key && Array.isArray(last) && batchKey(last[0], executions) === key) last.push(row);
      else entries.push([row]);
    } else entries.push(row);
  }
  const renderRow = (row: ChatMessage) => {
    if (!running && row.itemStatus === "running") row = { ...row, itemStatus: "unknown" };
    if (row.kind === "execution") {
      const execution = executions.find(item => item.requestId === row.executionId);
      return execution ? <div className="turn-process-entry" key={row.id}>{renderExecution(execution)}</div> : null;
    }
    if (row.kind === "reasoning" && !row.content) return null;
    if (isProcessMessage(row)) return <div className={`turn-process-entry turn-process-${row.kind ?? "commentary"}`} key={row.id}>
      {row.kind === "reasoning" && <span className="turn-process-label">{t("思考摘要")}</span>}
      {renderMessage(row)}
    </div>;
    return renderMessage(row);
  };
  return <section className="conversation-turn" aria-label={t("本轮对话")} data-turn-id={group.turnId} data-running={running} tabIndex={-1}>
    {leading.map(renderMessage)}
    {showHeader && <div className="turn-process-header" data-state={waitingLabel ? "waiting" : mode}>
      <button type="button" className="turn-process-toggle" aria-label={t("{{p0}}处理过程", { p0: open ? t("收起") : t("展开") })} aria-expanded={open} aria-controls={contentId}
        aria-describedby={contentId + "-status"} disabled={!hasProcess} onClick={() => { setChoice({ mode: disclosureMode, open: !open }); setRevealExecutions(false); }}>
        {waitingLabel ? <UiIcon name={waiting === "answer" ? "question" : "pause"} />
          : running ? <span className="spinner" aria-hidden="true" />
          : <UiIcon name={mode === "completed" ? "check" : mode === "interrupted" ? "pause" : "attention"} />}
        <span id={contentId + "-status"}>{label}</span>{hasProcess && <span className={`turn-process-chevron${open ? " is-open" : ""}`} aria-hidden="true">›</span>}
      </button>
      {warning && <button type="button" className="turn-process-warning" onClick={() => { setChoice({mode: disclosureMode, open:true}); setRevealExecutions(true); }}><UiIcon name="attention" />{warning}</button>}
    </div>}
    <div className="turn-content" id={contentId}>
      {entries.map(entry => Array.isArray(entry)
        ? <ExecutionSequence key={entry[0].id} rows={entry} renderRow={renderRow} reveal={revealExecutions}
            execution={executions.find(e => e.requestId === entry[0].executionId)} />
        : renderRow(entry))}

    </div>
  </section>;
}
