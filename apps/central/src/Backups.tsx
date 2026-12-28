// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useState } from "react";
import { client, explain, codeOf, type Archive, type Dashboard } from "./client";
import { Modal } from "./Controls";
import type { Readings } from "./Overview";
import { nativeAvailable as local } from "./native";
import { go } from "./visual";
import { version } from "../package.json";

const date = (at: number) => new Date(at * 1000).toLocaleString("zh-CN", { hour12: false });
const size = (v: number) => (v >= 1048576 ? (v / 1048576).toFixed(1) + " MiB" : Math.ceil(v / 1024) + " KiB");
const kinds: Record<string, string> = {
  migration: "迁移保全",
  daily: "日计划",
  manual: "手动",
  update: "升级前",
  preserve: "恢复前保全",
};
const labels = {
  backup: "创建备份",
  stage: "恢复预检",
  drill: "隔离演练",
  schedule: "备份计划",
  install: "切换恢复数据",
  undo: "撤回恢复",
  release: "解除启动限制",
};
type Intent = { action: keyof typeof labels; snap: Dashboard; item?: Archive };

export function Backups({
  data,
  r,
  remember,
  reload,
}: {
  data: Dashboard;
  r: Readings;
  remember: (id: string) => void;
  reload: () => void;
}) {
  const { caps, snap } = data,
    plan = caps.backups,
    enabled = !!plan?.due;
  const [holdError, holdFail] = useState("");
  const [intent, open] = useState<Intent>(),
    [input, type] = useState(""),
    [busy, work] = useState(false),
    [error, fail] = useState("");
  const review = plan?.restore;
  const ready = !!plan?.configured && !r.expired && !!caps.setup.configRevision;
  const canStop =
    r.stopped ||
    (r.metrics?.workload?.storageHealthy === true &&
      snap.operations?.idle &&
      !snap.operations.maintenance &&
      !!caps.management.startProfile);
  const latest = plan?.items.find((i) => i.drilled && !i.invalid);
  function choose(action: Intent["action"], item?: Archive) {
    type("");
    fail("");
    open({ action, item, snap: data });
  }
  const changed =
    !!intent &&
    (intent.snap.snap.managementGeneration !== snap.managementGeneration ||
      intent.snap.snap.instanceId !== snap.instanceId ||
      intent.snap.caps.setup.configRevision !== caps.setup.configRevision ||
      intent.snap.caps.backups?.due !== plan?.due ||
      intent.snap.caps.backups?.restore?.id !== review?.id ||
      intent.snap.caps.backups?.restore?.phase !== review?.phase);
  async function run() {
    if (!intent || busy || changed) return;
    const { action, item } = intent,
      requestId = crypto.randomUUID(),
      managementGeneration = intent.snap.snap.managementGeneration;
    work(true);
    fail("");
    try {
      if (action === "schedule") {
        await client.change("/backups/schedule", { enabled: !enabled, managementGeneration });
      } else {
        await client.change("/backups/" + action, {
          requestId,
          managementGeneration,
          expectedServiceInstance: snap.instanceId,
          expectedRevision: caps.setup.configRevision,
          archive: switching ? review?.id : item?.id,
          confirm: switching ? review?.id : action === "stage" ? item?.id : undefined,
        });
        remember(requestId);
      }
      open(undefined);
      reload();
    } catch (e) {
      fail(explain(e));
      if (
        action !== "schedule" &&
        ["CONNECTION_FAILED", "MANAGEMENT_IPC_UNAVAILABLE", "OPERATION_TIMEOUT"].includes(codeOf(e))
      ) {
        remember(requestId);
        open(undefined);
      }
    } finally {
      work(false);
    }
  }
  const item = intent?.item,
    action = intent?.action;
  const switching = action === "install" || action === "release" || action === "undo";
  const blocked = !!review && review.phase !== "review";
  return (
    <>
      {review && (
        <section className="panel pad stack">
          <h2>
            {review.phase === "review"
              ? "待核对恢复副本"
              : review.phase === "sealed"
                ? "恢复已切换 · 启动受限"
                : "恢复未完成 · 启动受限"}
          </h2>
          <p className="sub">
            复查编号 {review.id}
            <br />
            来源 {review.archive}
            <br />
            保全 {review.preserved}
          </p>
          <p>
            {review.different
              ? "副本与原目录有差异。请逐项核对快照之后的会话、配对和撤销记录。"
              : "两份资料摘要一致。"}
          </p>
          {local ? (
            <div className="between wrap">
              {(review.phase === "review"
                ? (["install"] as const)
                : review.phase === "sealed"
                  ? (["undo", "release"] as const)
                  : (["undo"] as const)
              ).map((x) => (
                <button
                  key={x}
                  className="btn"
                  disabled={!ready || !r.stopped || busy || review.revision !== caps.setup.configRevision}
                  onClick={() => choose(x)}
                >
                  {labels[x]}
                </button>
              ))}
            </div>
          ) : (
            <p className="sub">请在中央机管理 App 中核对和处理。</p>
          )}
        </section>
      )}
      <section className="panel pad stack">
        <div className="between wrap">
          <div>
            <h2>数据快照</h2>
            <p className="sub mt">
              {plan?.configured ? "已预置私有目标 · 独立密钥加密 · 写入后完整回读" : "尚未配置私有目标"}
            </p>
          </div>
          <button
            className="btn primary"
            disabled={blocked || !ready || !canStop}
            onClick={() => choose("backup")}
          >
            创建备份
          </button>
        </div>
        {plan?.configured && (
          <p className="sub">
            目标可用空间 ·{" "}
            {plan.freeBytes == null ? "暂不可读" : (plan.freeBytes / 1073741824).toFixed(1) + " GiB"}
            {" · 预留至少 1 GiB"}
          </p>
        )}
        {plan?.active && (
          <div className="banner info">
            <span className="grow">
              正在备份 · {plan.stayStopped ? "完成后保持停服" : "正在核对原业务状态"}
            </span>
            {!plan.stayStopped && (
              <button
                className="btn"
                onClick={async () => {
                  try {
                    await client.change("/backups/" + plan.active + "/hold", {});
                    holdFail("");
                    reload();
                  } catch (e) {
                    holdFail(explain(e));
                  }
                }}
              >
                备份后保持停止
              </button>
            )}
          </div>
        )}
        {holdError && <p role="alert">{holdError}</p>}
        {!plan?.configured ? (
          <div className="banner info">
            <div>
              <b>先在中央机配置备份目录</b>
              <p>
                请用管理服务的系统身份在停机时执行
                backup-target，选择业务资料和管理目录之外的新目录。浏览器只能使用预置目标。
              </p>
            </div>
          </div>
        ) : (
          !canStop && <p role="status">请等待网关空闲，或先安全停止业务并确认进程已清理。</p>
        )}
        {(plan?.failed || plan?.overdue) && (
          <div className="banner warning" role="alert">
            {plan.overdue ? "日备窗口已过，请手动补备。" : ""}
            {plan.failed ? "最近一次操作未完成，请核对审计与业务状态。" : ""}
            <button className="btn" onClick={() => go("log")}>
              查看审计
            </button>
          </div>
        )}
        <div className="between wrap">
          <div>
            <b>定时备份 · {enabled ? "已启用" : "未启用"}</b>
            <p className="sub">
              {plan?.due
                ? "下次 " + date(plan.due) + "（本地时间）"
                : "每天北京时间 03:00 开始，忙碌时最多延后 1 小时"}
            </p>
          </div>
          {local ? (
            <button className="btn" disabled={!ready} onClick={() => choose("schedule")}>
              备份计划
            </button>
          ) : (
            <span className="sub">本机管理计划</span>
          )}
        </div>
        <div>
          <b>最近一次隔离演练</b>
          <p className="sub">
            {latest?.drilled
              ? date(latest.drilled) + " · " + latest.id.slice(0, 10) + " · 离线检查通过"
              : "还没有通过离线检查的快照"}
            。实机续聊和冷重启需单独验收。
          </p>
        </div>
      </section>
      <section className="panel pad stack">
        <div className="between wrap">
          <h2>快照记录</h2>
          <span className="sub">最多显示最近 30 份</span>
        </div>
        {plan?.items.length ? (
          plan.items.map((x) => (
            <article className="between wrap" key={x.id}>
              <div>
                <b>
                  {date(x.created)} · {kinds[x.kind]}
                </b>
                <p className="sub">
                  {x.id.slice(0, 10)} · 修订 {x.revision} · {size(x.bytes)} · {x.files} 项
                </p>
              </div>
              <span className={x.invalid ? "error" : "positive"}>
                {x.invalid ? "校验失败" : x.drilled ? "离线检查通过" : "完整性通过"}
              </span>
              <div className="row wrap">
                <button className="btn" disabled={!ready || x.invalid} onClick={() => choose("drill", x)}>
                  隔离演练
                </button>
                {local && (
                  <button
                    className="btn"
                    disabled={!ready || !r.stopped || x.invalid || !x.drilled}
                    onClick={() => choose("stage", x)}
                  >
                    恢复预检
                  </button>
                )}
              </div>
            </article>
          ))
        ) : (
          <p className="sub">暂无快照。完成预置后，可在业务停止或网关确认空闲时创建第一份。</p>
        )}
        <p className="sub">
          建议保留 7
          份有效日备与两套可用回退资料。系统不会按数量自动删除。恢复预检仅限本机，需先完成演练并停服。
        </p>
      </section>
      {intent && action && (
        <Modal
          title={labels[action]}
          close={() => {
            if (!busy) open(undefined);
          }}
        >
          {item && (
            <p>
              快照 {item.id} · {date(item.created)} · {size(item.bytes)}
            </p>
          )}
          {switching && review ? (
            <>
              <p>
                {action === "install"
                  ? "原资料将移至保留目录，当前业务切换到复查版本。快照之后的新增内容将不再可见，浏览器的平台授权将清除。切换后仍禁止启动。"
                  : action === "undo"
                    ? "将使用恢复前保全副本重建原资料，完成后保持停止。"
                    : "核对无误后允许手动启动。解除后将不能直接撤回，新增写入需要单独保全。"}
              </p>
              <label className="restore-confirm">
                输入复查编号末六位 {review.id.slice(-6)} 确认
                <input
                  maxLength={6}
                  autoComplete="off"
                  value={input}
                  onChange={(e) => type(e.target.value)}
                />
              </label>
            </>
          ) : action === "schedule" ? (
            <p>
              {enabled
                ? "暂停后将不再自动创建快照。已有快照保留。"
                : "每天北京时间 03:00 至 04:00，在空闲时停服备份。若原服务正在运行，完成后尝试恢复。失败时请核对告警。"}
            </p>
          ) : action === "backup" ? (
            <p>
              {r.stopped
                ? "业务已停止，完成后仍保持停止。"
                : "在线设备 " +
                  (r.metrics?.onlineDevices ?? "未知") +
                  " · 活跃任务 " +
                  (r.metrics?.activeTurns ?? "未知") +
                  "。将断开连接并停服，完成后尝试恢复原实例配置。"}
              用时取决于数据量和磁盘速度，失败时请先核对服务状态。
            </p>
          ) : action === "drill" ? (
            <p>
              在临时目录回读解密内容，检查配对库、历史格式和
              SQLite，再验证文件写入与重新打开。不会连接正式端点或运行日程。
            </p>
          ) : (
            <>
              <p>
                业务须保持停止。先保全当前完整副本，再恢复到新私有目录并应用最新撤销记录。原目录保持不变，不会开放准入。请在审计中核对复查目录编号。
              </p>
              <label className="restore-confirm">
                输入快照编号末六位 {item?.id.slice(-6)} 确认
                <input
                  maxLength={6}
                  spellCheck={false}
                  value={input}
                  onChange={(e) => type(e.target.value)}
                  autoComplete="off"
                />
              </label>
            </>
          )}
          {(changed || error) && (
            <p className="error" role="alert">
              {changed ? "实例、计划或配置已变化，请关闭后重新核对。" : error}
            </p>
          )}
          <button
            className="btn primary"
            disabled={
              !ready ||
              busy ||
              changed ||
              (switching && (!local || !r.stopped || input !== review?.id.slice(-6))) ||
              (action === "backup" && !canStop) ||
              (action === "stage" && (!r.stopped || input !== item?.id.slice(-6)))
            }
            onClick={run}
          >
            {busy
              ? "正在提交…"
              : action === "schedule"
                ? enabled
                  ? "暂停计划"
                  : "启用计划"
                : action === "stage"
                  ? "保全并恢复到新目录"
                  : "确认" + labels[action]}
          </button>
        </Modal>
      )}
    </>
  );
}
export function Versions({ data }: { data: Dashboard }) {
  const v = data.caps.versions;
  const [result, set] = useState(""),
    [busy, work] = useState(false);
  async function check() {
    work(true);
    try {
      await client.change("/updates/check", {});
      set("已安排检查，请稍后核对版本。");
    } catch (e) {
      set(explain(e));
    } finally {
      work(false);
    }
  }
  return (
    <section className="panel pad stack">
      <div className="between wrap">
        <h2>组件与版本</h2>
        {!local && (
          <button
            className="btn"
            onClick={check}
            disabled={busy || data.caps.setup.updates.state === "unsupported"}
          >
            检查更新
          </button>
        )}
      </div>
      {result && <p role="status">{result}</p>}
      {Object.entries({
        "管理 App": local ? version : "仅本机可查",
        管理服务: v?.host,
        "网关与 Worker": v?.selected || v?.baseline,
        "App Server": v?.appServer,
        客户端渠道: v?.client ? "清单 " + v.client : "未读取到有效版本",
      }).map(([k, x]) => (
        <div className="between wrap" key={k}>
          <b>{k}</b>
          <span className="sub">{x || "待核对"}</span>
        </div>
      ))}
      <p className="sub">
        管理服务需本机独立安装。开放新连接前可按更新日志回退。开放后保留新增写入，旧程序兼容性未经确认时须维持维护状态。
      </p>
    </section>
  );
}
