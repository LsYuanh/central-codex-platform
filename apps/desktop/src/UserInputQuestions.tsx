// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useId, useLayoutEffect, useRef, useState } from "react";
import { t, useLocale } from "./i18n";
import { UiIcon } from "./UiIcon";

interface Question { id: string; header?: string; question: string; options?: {label:string;description?:string}[]; isSecret?: boolean }
export function inputQuestions(params: unknown): Question[] | undefined {
  const rows = (params as {questions?: unknown} | null)?.questions;
  if (!Array.isArray(rows) || !rows.length) return;
  const ids = new Set<string>();
  for (const q of rows) {
    if (!q || typeof q.id !== "string" || !q.id || ids.has(q.id) || typeof q.question !== "string"
      || (q.options != null && (!Array.isArray(q.options) || q.options.some((o: {label?:unknown}) => !o || typeof o.label !== "string")))) return;
    ids.add(q.id);
  }
  return rows;
}
type Progress = { answers: (string | null)[]; draft: string };
type Ticket = string | number;
type Stored = { ticket: Ticket; progress: Progress; timer: number };

// Only the gateway can supply a stable question ID. Drafts never enter storage
// or notifications, and a batch containing a secret is excluded as a whole.
export class QuestionDrafts {
  private readonly rows = new Map<string, Stored>();
  attach(ticket: Ticket, params: unknown) {
    const questions = inputQuestions(params);
    const source = params as { threadId?: string; turnId?: string; platformQuestion?: {id: string; remainingMs: number} };
    const identity = source?.platformQuestion;
    if (!questions || questions.some(q => q.isSecret) || !source.threadId || !source.turnId || !identity?.id
        || !Number.isFinite(identity.remainingMs) || identity.remainingMs <= 0) return;
    const key = JSON.stringify([source.threadId, source.turnId, identity.id, questions]);
    const previous = this.rows.get(key);
    if (previous) clearTimeout(previous.timer);
    const timer = window.setTimeout(() => this.rows.delete(key), Math.min(identity.remainingMs, 120_000));
    this.rows.set(key, { ticket, timer, progress: previous?.progress ?? {answers:[], draft:""} });
  }
  forTicket(ticket: Ticket) {
    for (const row of this.rows.values()) if (row.ticket === ticket) return row.progress;
  }
  forget(ticket?: Ticket) {
    for (const [key, row] of this.rows) if (ticket === undefined || ticket === row.ticket) {
      clearTimeout(row.timer);
      this.rows.delete(key);
    }
  }
}

export function UserInputQuestions({params, progress, disabled, submit}: {params:unknown;progress?:Progress;disabled:boolean;submit:(response:unknown)=>void}) {
  const language = useLocale();
  const restored = (params as { platformQuestion?: { recovered?: boolean } })?.platformQuestion?.recovered === true;
  const titleId = useId(), promptId = useId();
  const [answers, setAnswers] = useState<(string | null)[]>(progress?.answers ?? []);
  const [draft, setDraft] = useState(progress?.draft ?? "");
  const [collapsed, setCollapsed] = useState(false);
  const questionPrompt = useRef<HTMLHeadingElement>(null);
  const cardToggle = useRef<HTMLButtonElement>(null);
  const focusAfterChange = useRef(false);
  const questions = inputQuestions(params);
  const question = questions?.[answers.length];

  useLayoutEffect(() => {
    if (!focusAfterChange.current) return;
    focusAfterChange.current = false;
    (collapsed ? cardToggle.current : questionPrompt.current ?? cardToggle.current)?.focus();
  }, [collapsed, question?.id]);

  function answer(value: string | null) {
    if (disabled || !questions || !question) return;
    const next = [...answers, value];
    if (next.length < questions.length) {
      focusAfterChange.current = true;
      if (progress) { progress.answers = next; progress.draft = ""; }
      setDraft("");
      setAnswers(next);
      return;
    }
    // One request expects a single reply for the whole batch of questions.
    const result = next.every(value => value === null) ? {} : Object.fromEntries(questions.map((row, index) => {
      const value = next[index];
      return [row.id, { answers: value === null ? [] : [value] }];
    }));
    submit({ answers: result });
  }

  const customLabel = t("或自行撰写回复");
  const toggleLabel = collapsed ? t("展开问题") : t("收起问题");
  return <section className="user-input-questions" aria-labelledby={titleId}>
    <header className="question-header">
      <UiIcon name="question" />
      <h2 id={titleId}>{restored ? language === "en" ? "Question restored" : "已恢复问题" : t("问题")}</h2>
      {questions && questions.length > 1 && <span aria-label={t("第 {{p0}} 题，共 {{p1}} 题", { p0: answers.length + 1, p1: questions.length })}>{answers.length + 1}/{questions.length}</span>}
      <button ref={cardToggle} className="question-toggle" type="button" aria-expanded={!collapsed} aria-label={toggleLabel} title={toggleLabel} onClick={() => {
        focusAfterChange.current = true;
        setCollapsed(!collapsed);
      }}><UiIcon name={collapsed ? "chevronDown" : "close"} /></button>
    </header>
    {!collapsed && (question ? <>
      <div className="question-body" key={question.id}>
        <h3 id={promptId} ref={questionPrompt} tabIndex={-1}>{question.question}</h3>
        {Boolean(question.options?.length) && <div className="question-options" role="group" aria-labelledby={promptId}>
          {question.options?.map((option, index) => <button className="question-option" key={index} type="button" disabled={disabled} onClick={() => answer(option.label)}>
            <span className="question-option-number" aria-hidden="true">{index + 1}</span>
            <span className="question-option-copy">{option.label}{typeof option.description === "string" && option.description && <small>{option.description}</small>}</span>
            <UiIcon name="arrowRight" />
          </button>)}
        </div>}
      </div>
      <div className="question-footer">
        <label className="question-custom"><UiIcon name="edit" />
          <input key={question.id} aria-label={customLabel} placeholder={customLabel} type={question.isSecret ? "password" : "text"} autoComplete="off" disabled={disabled} value={draft} onChange={event => {
            if (progress) progress.draft = event.target.value;
            setDraft(event.target.value);
          }} />
        </label>
        <div className="question-actions">
          <button className="question-skip" type="button" disabled={disabled} onClick={() => answer(null)}>{t("跳过")}</button>
          <button className="question-send" type="button" disabled={disabled || !draft.trim()} onClick={() => answer(draft.trim())}>{t("发送")}</button>
        </div>
      </div>
    </> : <p className="question-error" role="alert">{t("问题格式不兼容，请停止本轮后重试。")}</p>)}
  </section>;
}
