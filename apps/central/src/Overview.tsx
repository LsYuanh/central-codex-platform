// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useState } from "react";
import { type Dashboard, type Audit, labels, time, explain } from "./client";
import { Icon, go, type Page, type Glyph } from "./visual";
import { nativeAvailable } from "./native";

type Point = { at: number; devices: number; tasks: number; instance: string | null };
export function useReadings(data: Dashboard) {
  const { snap: s, caps: c } = data;
  const [now, setNow] = useState(Date.now);
  const [points, setPoints] = useState<Point[]>([]);
  useEffect(() => setPoints([]), [s.managementGeneration]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const elapsed = Math.max(0, now - data.received);
  const age = s.metrics ? s.sampledAtMs - s.metrics.observedAt + elapsed : Infinity;
  const stopped = s.business === "stopped" && s.cleanupVerified && elapsed <= 10000;
  const metrics = s.business === "running" && age >= 0 && age <= 10000 ? s.metrics : null;
  const stale = s.business === "running" && !metrics;
  useEffect(() => {
    if (!metrics) return;
    const point = {
      at: metrics.observedAt,
      devices: metrics.onlineDevices,
      tasks: metrics.activeTurns,
      instance: s.instanceId,
    };
    setPoints((prev) => (prev.at(-1)?.at === point.at ? prev : [...prev.slice(-899), point]));
  }, [metrics, s.instanceId]);
  const issues: [string, string, Page][] = [];
  if (s.failureCode) issues.push(["业务异常", explain(s.failureCode), "server"]);
  if (stale) issues.push(["运行统计不可用", "等待首份样本或重新采集", "chart"]);
  if (!s.cleanupVerified && ["failed", "stopped"].includes(s.business))
    issues.push(["进程清理未确认", "请核对原实例，暂缓启动", "server"]);
  if (!c.setup.configRevision) issues.push(["业务尚未配置", "在本机设置目录、证书和运行包", "globe"]);
  if (!c.management.startProfile)
    issues.push([
      "未选择模型账号",
      c.management.macLogin ? "在本机选择 Codex 登录或专用账号" : "在本机完成独立模型授权",
      "box",
    ]);
  if (!c.ownerEnabled || !c.httpsListening)
    issues.push(["远程管理尚未就绪", "检查管理身份与 HTTPS 监听", "shield"]);
  const pending = data.devices.filter((d) => d.state === "pending").length;
  if (pending) issues.push([pending + " 个设备申请", "请与申请人核对短语后处理", "shield"]);
  if (metrics?.workload?.storageHealthy === false)
    issues.push(["存储异常", "检查中央数据盘与写入权限", "chip"]);
  if (metrics?.workload?.unconfirmedTurns)
    issues.push(["有任务结果待核对", "请回原会话查看回执，避免重复执行", "chip"]);
  if (s.monitor) {
    const codes = s.monitor.alerts.filter((a) => !a.resolved).map((a) => a.code);
    const overlap: Record<string, string> = {
      业务异常: "SERVICE_FAULT",
      存储异常: "STORAGE_UNSAFE",
      运行统计不可用: "METRICS_STALE",
      有任务结果待核对: "TURN_UNKNOWN",
    };
    for (let i = issues.length - 1; i >= 0; i--)
      if (codes.includes(overlap[issues[i][0]])) issues.splice(i, 1);
  }
  return { stopped, metrics, stale, points, issues, expired: elapsed > 10000 };
}
export type Readings = ReturnType<typeof useReadings>;
export function Stats({ readings: r }: { readings: Readings }) {
  const m = r.metrics;
  const rows: [Glyph, string, number | undefined, string, Page][] = [
    ["device", "在线设备", m?.onlineDevices, "已连接的工作设备", "users"],
    ["pulse", "活跃任务", m?.activeTurns, "运行中的回合", "chip"],
    [
      "chip",
      "Worker 实例",
      m?.workers,
      m ? "就绪 " + m.readyWorkers + " · 启动中 " + m.startingWorkers : "按用户独立运行",
      "chip",
    ],
    ["list", "排队请求", m?.workload?.queuedRequests, "等待处理的请求", "chart"],
  ];
  return (
    <div className="stats">
      {rows.map(([icon, label, value, hint, id]) => (
        <button key={label} className="panel metric" onClick={() => go(id)}>
          <span className="row">
            <span className="tile">
              <Icon name={icon} />
            </span>
            {label}
          </span>
          <strong className="number">{r.stopped ? "0" : (value ?? "—")}</strong>
          <small>{r.stopped ? "业务已停止" : value === undefined ? "暂无有效采样" : hint}</small>
        </button>
      ))}
    </div>
  );
}
export function Trend({ readings: r }: { readings: Readings }) {
  const [range, setRange] = useState(5);
  const [cursor, setCursor] = useState<number>();
  const end = r.points.at(-1)?.at ?? Date.now();
  const items = r.points.filter((p) => end - p.at <= range * 60000);
  const scale = Math.max(4, ...items.flatMap((p) => [p.devices, p.tasks]));
  const x = (p: Point) => 560 - (536 * (end - p.at)) / (range * 60000);
  const y = (v: number) => 168 - (148 * v) / scale;
  const focus = items[Math.min(cursor ?? Infinity, items.length - 1)];
  return (
    <section className="panel pad">
      <div className="between wrap">
        <h2>运行趋势</h2>
        <div className="seg">
          {[1, 5, 15].map((v) => (
            <button
              key={v}
              aria-pressed={range === v}
              className={range === v ? "sel" : ""}
              onClick={() => {
                setRange(v);
                setCursor(undefined);
              }}
            >
              {v} 分钟
            </button>
          ))}
        </div>
      </div>
      <div className="legends row mt">
        <span className="legend">在线设备</span>
        <span className="legend">活跃任务</span>
      </div>
      <div
        className="plot"
        tabIndex={items.length ? 0 : -1}
        aria-label="当前窗口运行趋势，左右方向键切换采样"
        onPointerMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const pos = ((e.clientX - rect.left) * 570) / rect.width;
          if (items.length)
            setCursor(
              items.reduce(
                (best, p, i) => (Math.abs(x(p) - pos) < Math.abs(x(items[best]) - pos) ? i : best),
                0,
              ),
            );
        }}
        onPointerLeave={() => setCursor(undefined)}
        onKeyDown={(e) => {
          if (["ArrowLeft", "ArrowRight"].includes(e.key)) {
            e.preventDefault();
            setCursor(
              Math.min(
                items.length - 1,
                Math.max(0, (cursor ?? items.length - 1) + (e.key === "ArrowLeft" ? -1 : 1)),
              ),
            );
          }
        }}
      >
        <svg viewBox="0 0 570 182" preserveAspectRatio="none" aria-hidden="true">
          {[0, 1, 2, 3, 4].map((i) => (
            <line
              key={i}
              x1="12"
              x2="560"
              y1={20 + 37 * i}
              y2={20 + 37 * i}
              stroke="var(--line)"
              strokeDasharray="4 4"
            />
          ))}
          {(["devices", "tasks"] as const).map((k, i) => (
            <g key={k} stroke={i ? "var(--green)" : "var(--blue)"} strokeWidth="2" fill="none">
              <path
                d={items
                  .map(
                    (p, j) =>
                      (j && p.instance === items[j - 1].instance && p.at - items[j - 1].at < 10000
                        ? "L"
                        : "M") +
                      x(p) +
                      " " +
                      y(p[k]),
                  )
                  .join(" ")}
              />
              {focus && <circle cx={x(focus)} cy={y(focus[k])} r="4" fill="var(--card)" />}
            </g>
          ))}
        </svg>
        {!focus ? (
          <div className="plot-empty">
            <Icon name="chart" size={26} />
            <strong>{r.stopped ? "业务启动后开始采样" : "等待有效的业务统计"}</strong>
            <small>只显示本窗口采集的记录</small>
          </div>
        ) : (
          <div className="tip" aria-live="polite">
            {time(focus.at / 1000)}　设备 {focus.devices} · 任务 {focus.tasks}
          </div>
        )}
      </div>
      <div className="between">
        <small>{range} 分钟前</small>
        <small>{items.length ? "末次采样 " + time(end / 1000) : "暂无采样"}</small>
      </div>
    </section>
  );
}
export function Services({ data }: { data: Dashboard }) {
  const { snap: s, caps: c } = data;
  const rows: [Glyph, string, string, Page, boolean][] = [
    ["shield", "管理服务", "在线", "shield", true],
    ["server", "中央网关", labels[s.business], "server", s.business === "running"],
    ["globe", "远程管理", c.httpsListening ? "HTTPS 已监听" : "未开启", "globe", c.httpsListening],
    ["box", "模型接入", c.management.startProfile ? "已选择 · 待核验" : "待配置", "box", false],
    [
      "device",
      "管理设备",
      data.devices.filter((d) => d.state === "trusted").length + " 台受信",
      "shield",
      false,
    ],
  ];
  return (
    <section className="panel pad">
      <div className="between">
        <h2>服务状态</h2>
        <button className="link" onClick={() => go("server")}>
          管理
          <Icon name="right" />
        </button>
      </div>
      {rows.map(([i, t, v, p, ok]) => (
        <button key={t} className="svc" onClick={() => go(p)}>
          <span className="tile">
            <Icon name={i} />
          </span>
          <span className="grow">{t}</span>
          <span className={ok ? "dot positive" : "muted"}>{v}</span>
        </button>
      ))}
    </section>
  );
}
export function Issues({ items, all = false }: { items: Readings["issues"]; all?: boolean }) {
  return (
    <section className="panel pad">
      <div className="between">
        <div className="row">
          <h2>待处理事项</h2>
          <span className="tag info">{items.length}</span>
        </div>
        {!all && (
          <button className="link" onClick={() => go("alert")}>
            查看全部
            <Icon name="right" />
          </button>
        )}
      </div>
      {items.slice(0, all ? items.length : 3).map(([label, hint, page]) => (
        <button className="listbtn" key={label} onClick={() => go(page)}>
          <span className="tile warning">
            <Icon name="alert" />
          </span>
          <span className="grow">
            <b>{label}</b>
            <small>{hint}</small>
          </span>
          <Icon name="right" />
        </button>
      ))}
      {!items.length && <p className="empty">当前状态未发现待处理事项</p>}
    </section>
  );
}
const actions: Record<string, string> = {
  pause: "进入维护",
  resume: "恢复接入",
  recover: "自动恢复",
  recovery: "恢复判定",
  "recovery-policy": "恢复策略",
  ack: "接手告警",
  service_worker: "查询 Worker 实例",
  service_verify: "核验运行包",
  activate: "切换受信版本",
  "management-start": "管理服务启动",
  "owner-init": "建立管理所有者",
  "owner-reset": "重建管理身份",
  "owner-disable": "停用管理身份",
  authorize: "校验访问权限",
  approve: "批准管理设备",
  reject: "拒绝申请",
  enroll: "申请管理授权",
  revoke: "撤销管理授权",
  login: "管理员登录",
  logout: "管理员退出",
  renew: "会话续期",
  reuse: "续期凭据复用",
  start: "启动业务",
  stop: "停止业务",
  check: "启动前检查",
  decision: "处理申请",
  profile: "选择启动账号",
  challenge: "申请身份验证",
  config_save: "保存配置",
  initialize: "初始化平台",
  people_login: "平台管理员登录",
  people_pair_code: "创建配对码",
  people_create_user: "创建用户",
  people_disable_user: "停用用户",
  people_revoke_device: "撤销工作设备",
  people_logout: "平台管理员退出",
  runtime_update_check: "检查更新",
  relay_save: "保存中继设置",
  model_login_start: "开始模型授权",
  model_login_cancel: "取消模型授权",
};
export const states: Record<string, string> = {
  ok: "成功",
  failed: "失败",
  pending: "待审批",
  requested: "已提交",
  running: "执行中",
  waiting: "等待确认",
  succeeded: "已完成",
  "needs-review": "待核对",
  revoked: "已撤权",
  AUTH_REQUIRED: "未授权",
};
export function Events({ items, all = false }: { items: Audit[]; all?: boolean }) {
  const [q, filter] = useState(""),
    [kind, setKind] = useState(""),
    [selected, set] = useState<Audit>();
  const rows = items.filter(
    (a) =>
      (!kind || a.action === kind) &&
      [actions[a.action], a.actor, a.target, a.action, a.result, states[a.result]]
        .join(" ")
        .toLowerCase()
        .includes(q.toLowerCase()),
  );
  return (
    <section className="panel pad">
      <div className="between wrap">
        <h2>{all ? "管理操作 · 最近 100 条" : "最近事件"}</h2>
        {all ? (
          <select aria-label="操作类型" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">全部类型</option>
            {[...new Set(items.map((a) => a.action))].map((k) => (
              <option key={k} value={k}>
                {actions[k] || k}
              </option>
            ))}
          </select>
        ) : (
          <button className="link" onClick={() => go("log")}>
            查看全部
            <Icon name="right" />
          </button>
        )}
      </div>
      {all && (
        <input
          type="search"
          placeholder="搜索操作、设备 ID 或结果"
          aria-label="筛选审计"
          value={q}
          onChange={(e) => filter(e.target.value)}
        />
      )}
      {rows.slice(0, all ? 100 : 4).map((a) => (
        <div key={a.seq}>
          <button
            className="listbtn"
            aria-expanded={a.seq === selected?.seq}
            onClick={() => set(a.seq === selected?.seq ? undefined : a)}
          >
            <Icon name="log" />
            <span className="grow">{actions[a.action] || a.action}</span>
            <small className="wide">
              {a.actor === "local" ? "本机" : a.actor === "anonymous" ? "浏览器" : a.actor.slice(0, 8)}
            </small>
            <span className={"tag " + (a.result === "ok" ? "good" : !states[a.result] ? "fail" : "")}>
              {states[a.result] || "未完成"}
            </span>
            <small>{time(a.at)}</small>
          </button>
          {a.seq === selected?.seq && (
            <p className="detail">
              {new Date(a.at * 1000).toLocaleString()} · {a.actor} · {a.result} {a.target && " · " + a.target}
            </p>
          )}
        </div>
      ))}
      {!rows.length && <p className="empty">没有匹配的记录</p>}
      {all && !nativeAvailable && <p className="mt">完整诊断报告可在本机 App 的系统设置中导出。</p>}
    </section>
  );
}
