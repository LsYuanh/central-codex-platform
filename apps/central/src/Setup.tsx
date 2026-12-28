// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useRef, useState, type ReactNode } from "react";
import { UiIcon } from "../../desktop/src/UiIcon";
import { loadDraft, saveDraft, validateDraft, type DraftErrors, type SetupDraft } from "./setup-draft";
import { nativeAvailable, nativeCall, type NativeContext } from "./native";
import { configToDraft, matchesDraft } from "./central-management";
import { useCentralManagement } from "./use-central-management";
import { NativeConfiguration, RuntimeInspectionPanel } from "./NativeConfiguration";
import { ModelAccounts } from "./ModelAccounts";

import { go } from "./visual";
const steps = ["中央数据", "连接设置", "模型与检查"];
function Badge({ children, tone = "neutral" }: { children: ReactNode; tone?: "neutral" | "warning" | "success" }) {
  return (
    <span className={`badge ${tone}`}>
      <i />
      {children}
    </span>
  );
}
function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string;
  hint?: string;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="field">
      <label>
        {label}
        {children}
      </label>
      {error ? (
        <p className="field-error" role="alert">
          {error}
        </p>
      ) : (
        hint && <p className="field-hint">{hint}</p>
      )}
    </div>
  );
}

export function Setup({ accountId, selectAccount }: { accountId: string; selectAccount: (id: string) => void }) {
  const [initial] = useState(loadDraft);
  const [draft, setDraft] = useState(initial.draft);
  const [saved, setSaved] = useState(initial.draft.savedAt ? initial.draft : null);
  const [step, setStep] = useState(0);
  const [errors, setErrors] = useState<DraftErrors>({});
  const [notice, setNotice] = useState(initial.warning ?? "");
  const [contextError, setContextError] = useState("");
  const [checking, setChecking] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const management = useCentralManagement();
  const edited = useRef(false);
  const restored = useRef(false);
  const dirty = ["dataDirectory", "host", "port", "clientUrl"].some(
    (key) => draft[key as keyof SetupDraft] !== saved?.[key as keyof SetupDraft],
  );

  useEffect(() => {
    if (!management.loaded || restored.current) return;
    restored.current = true;
    if (management.config && !edited.current) setDraft(configToDraft(management.config));
  }, [management.loaded, management.config]);

  useEffect(() => {
    if (!nativeAvailable) return;
    let active = true;
    setChecking(true);
    setContextError("");
    nativeCall<NativeContext>("central_ui_context")
      .then((value) => {
        if (!active) return;

        setDraft((previous) =>
          previous.dataDirectory ? previous : { ...previous, dataDirectory: value.dataDirectory },
        );
      })
      .catch(() => {
        if (active) {
          setContextError("无法读取本机应用信息，请重试。");
        }
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => {
      active = false;
    };
  }, [refreshKey]);

  function update(key: keyof DraftErrors, value: string) {
    edited.current = true;
    setDraft((previous) => ({ ...previous, [key]: value }));
    setErrors((previous) => ({ ...previous, [key]: undefined }));
    setNotice("");
  }
  function next() {
    const all = validateDraft(draft);
    const relevant: DraftErrors =
      step === 0
        ? { dataDirectory: all.dataDirectory }
        : { host: all.host, port: all.port, clientUrl: all.clientUrl };
    setErrors(relevant);
    if (Object.values(relevant).some(Boolean)) return;
    setStep(step + 1);
  }
  function persist() {
    const validation = validateDraft(draft);
    setErrors(validation);
    if (Object.keys(validation).length) {
      setStep(validation.dataDirectory ? 0 : 1);
      return;
    }
    try {
      const value = saveDraft(draft);
      setSaved(value);
      setDraft(value);
      setNotice("草稿已保存在此窗口。请保存本机配置并完成启动前检查。");
    } catch {
      setNotice("草稿保存失败，填写内容仍保留在页面中。请检查存储权限后重试。");
    }
  }
  async function chooseDirectory() {
    setChoosing(true);
    try {
      const directory = await nativeCall<string | null>("central_choose_directory", 120000);
      if (directory) update("dataDirectory", directory);
    } catch {
      setNotice("未能完成目录选择。可以直接输入绝对路径；若选择窗口仍打开，请先关闭它。");
    } finally {
      setChoosing(false);
    }
  }

  return (
    <div className="native-panel">
      {contextError && (
        <p role="alert">
          {contextError}
          <button className="text-button" disabled={checking} onClick={() => setRefreshKey((v) => v + 1)}>
            重试
          </button>
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {management.config && (
        <div className="native-config-banner">
          <span>
            本机配置 · 版本 {management.config.revision}
            {matchesDraft(management.config, draft) ? " · 地址与目录已保存" : " · 当前填写内容有差异"}
          </span>
          {!matchesDraft(management.config, draft) && (
            <button
              className="text-button"
              disabled={!!management.busy}
              onClick={() => {
                setDraft(configToDraft(management.config!));
                setErrors({});
                setNotice("已载入本机保存的目录和连接地址。");
              }}
            >
              载入已保存的地址与目录
            </button>
          )}
        </div>
      )}
      <div className="page-heading">
        <div>
          <h2>业务配置</h2>
          <p>为安装此 App 的电脑准备中央配置。</p>
        </div>
        <Badge tone={saved && !dirty ? "success" : "neutral"}>
          {management.config
            ? `本机配置 v${management.config.revision}`
            : saved && !dirty
              ? "草稿已保存"
              : "未保存的草稿"}
        </Badge>
      </div>
      <div className="setup-layout">
        <div className="setup-main">
          <ol className="stepper" aria-label="配置步骤">
            {steps.map((label, index) => (
              <li
                key={label}
                className={step === index ? "active" : step > index ? "complete" : ""}
                aria-current={step === index ? "step" : undefined}
              >
                <span>{step > index ? <UiIcon name="check" /> : index + 1}</span>
                {label}
              </li>
            ))}
          </ol>
          <section className="card setup-form">
            <div className="form-heading">
              <span className="large-icon">
                <UiIcon name={step === 0 ? "folder" : step === 1 ? "review" : "activity"} />
              </span>
              <h2>{["中央数据存放在哪里？", "客户端如何连接？", "准备模型接入"][step]}</h2>
              <p>
                {
                  [
                    "请选择用于中央配置与用户历史的本机目录。",
                    "分别设置本机监听地址和提供给客户端的连接地址。",
                    "选择可由管理服务独立续期的中央专用登录。",
                  ][step]
                }
              </p>
            </div>
            {step === 0 && (
              <>
                <Field
                  label="中央数据目录"
                  error={errors.dataDirectory}
                  hint="此处记录目录路径，不会创建用户库。保存本机配置后可检查目录状态。"
                >
                  <input
                    value={draft.dataDirectory}
                    onChange={(event) => update("dataDirectory", event.target.value)}
                    placeholder="例如 C:\Yuanzhou\Central"
                    spellCheck={false}
                    aria-invalid={Boolean(errors.dataDirectory)}
                  />
                </Field>
                <button
                  className="button secondary"
                  onClick={chooseDirectory}
                  disabled={!nativeAvailable || choosing}
                >
                  <UiIcon name="folder" />
                  {choosing ? "选择窗口已打开…" : "选择本机目录"}
                </button>
                {!nativeAvailable && (
                  <p className="field-hint">浏览器预览可直接填写路径；系统目录选择仅在桌面 App 中可用。</p>
                )}
                <div className="info-box">
                  <UiIcon name="file" />
                  <div>
                    <strong>为中央数据保留独立空间</strong>
                    <p>工作文件仍由各客户端的 Local Agent 读写。正式初始化前，还会检查目录是否已有数据。</p>
                  </div>
                </div>
              </>
            )}
            {step === 1 && (
              <>
                <div className="field-columns">
                  <Field
                    label="本机监听地址"
                    hint="填写本机网卡 IP；0.0.0.0 或 :: 表示监听所有对应网卡。客户端连接地址仍须填写可访问的具体地址。"
                    error={errors.host}
                  >
                    <input
                      value={draft.host}
                      onChange={(event) => update("host", event.target.value)}
                      placeholder="例如 192.168.1.20"
                      spellCheck={false}
                      aria-invalid={Boolean(errors.host)}
                    />
                  </Field>
                  <Field label="监听端口" error={errors.port}>
                    <input
                      value={draft.port}
                      onChange={(event) => update("port", event.target.value)}
                      inputMode="numeric"
                      aria-invalid={Boolean(errors.port)}
                    />
                  </Field>
                </div>
                <Field
                  label="客户端连接地址"
                  hint="客户端需能访问此地址；后续运行检查还需验证服务器证书。"
                  error={errors.clientUrl}
                >
                  <input
                    value={draft.clientUrl}
                    onChange={(event) => update("clientUrl", event.target.value)}
                    placeholder="wss://central.example:4510/ws"
                    spellCheck={false}
                    aria-invalid={Boolean(errors.clientUrl)}
                  />
                </Field>
                <div className="info-box">
                  <UiIcon name="monitor" />
                  <div>
                    <strong>让客户端主动连接中央</strong>
                    <p>中央网关接收客户端的出站连接。此处填写配置不会开放端口或修改系统网络。</p>
                  </div>
                </div>
              </>
            )}
            {step === 2 && (
              <>
                <div className="account-option">
                  <span className="account-logo">
                    <UiIcon name="activity" />
                  </span>
                  <div>
                    <strong>中央专用登录</strong>
                    <p>配置保存后仍需手动启动。</p>
                  </div>
                  <Badge>{accountId ? "已选择" : "待选择"}</Badge>
                </div>
                <div className="review-list">
                  <div>
                    <span>数据目录</span>
                    <strong>{draft.dataDirectory}</strong>
                  </div>
                  <div>
                    <span>监听地址</span>
                    <strong>
                      {draft.host.includes(":") ? `[${draft.host}]` : draft.host}:{draft.port}
                    </strong>
                  </div>
                  <div>
                    <span>客户端地址</span>
                    <strong>{draft.clientUrl}</strong>
                  </div>
                </div>
                <div className="info-box warning-box">
                  <UiIcon name="activity" />
                  <div>
                    <strong>保存配置后，请检查本机环境</strong>
                    <p>在下方选择完整运行包、导入证书和模型账号，再到运行总览启动验证服务。</p>
                  </div>
                </div>
              </>
            )}
            {step === 2 && (
              <>
                <NativeConfiguration
                  key={management.config?.revision ?? 0}
                  draft={draft}
                  management={management}
                  onOverview={() => go("home")}
                />
                <ModelAccounts selectedId={accountId} onSelect={selectAccount} disabled={!!management.busy} />
              </>
            )}
            <div className="form-actions">
              <button
                className="button secondary"
                disabled={management.busy === "save"}
                onClick={() => (step ? setStep(step - 1) : go("home"))}
              >
                {step ? "上一步" : "返回概览"}
              </button>
              {step < 2 ? (
                <button className="button primary" onClick={next}>
                  下一步 <span aria-hidden="true">→</span>
                </button>
              ) : (
                <button className="button secondary" onClick={persist}>
                  仅保存页面草稿
                </button>
              )}
            </div>
          </section>
        </div>
        <aside className="setup-aside">
          <span className="eyebrow">配置说明</span>
          <h3>先准备，再启动</h3>
          <p>这份草稿帮助你确定中央数据和连接方式。</p>
          <div className="aside-rule" />
          <h4>本机操作</h4>
          <p>选择业务证书与运行包，完成专用登录并保存配置。</p>
          <h4>下一步</h4>
          <p>检查本机环境，再到服务管理手动启动。</p>
          <div className="aside-rule" />
          <p className="caption">
            草稿保存在当前应用的本地存储中，不含账号密码或登录凭据。浏览器预览与桌面 App 的草稿分别保存。
          </p>
        </aside>
      </div>

      <RuntimeInspectionPanel management={management} showFeedback={step !== 2} onConfigure={() => setStep(0)} />
    </div>
  );
}
