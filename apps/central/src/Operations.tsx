// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useState, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import { client, explain, time, type Dashboard, type Incident } from "./client";
import { Modal } from "./Controls";
import { go, type Page, Icon } from "./visual";
import { nativeAvailable, nativeCall } from "./native";
import { peopleList, peopleMessage, type PeopleInventory } from "./people-client";
import type { Readings } from "./Overview";

const rules: Record<string, [string, string, Page]> = {
  SERVICE_FAULT: ["业务进程异常", "先核对退出码、进程树清理与恢复预算。清理未确认时请保留现场。", "server"],
  RECOVERY_LOCKED: ["连续崩溃，已暂停重试", "核对失败原因、运行包和存储，修复后手动解锁并启动。", "server"],
  METRICS_STALE: ["网关统计断流", "核对当前实例与最后采样时间。缺测时不能据此判定空闲。", "chart"],
  TURN_UNKNOWN: ["任务结果待核实", "在原设备和会话核对回执。不要重复提交原命令或补丁。", "chip"],
  STORAGE_UNSAFE: [
    "存储或审计写入失败",
    "暂停变更，核查中央数据卷、剩余空间和服务身份的写入权限。",
    "server",
  ],
  QUEUE_DELAY: ["最长排队超过 60 秒", "检查等待审批、正在执行的设备操作与 Worker 并发上限。", "chip"],
  DRAIN_TIMEOUT: ["维护排空超过 5 分钟", "核对阻塞项后继续等待，或主动恢复接入。不会强制终止。", "server"],
  WORKER_LAUNCHER_CHANGED: [
    "Worker 启动器发生变化",
    "保留文件元数据，核对安装位置、签名、清单和逐文件摘要。通过后再申请维护重启原包，复验新 Worker。",
    "chip",
  ],
  WORKER_START_FAILED: ["Worker 启动失败", "核对运行包、账号权限和资源限制，检查新建实例。", "chip"],
  WORKER_CLEANUP_UNVERIFIED: ["Worker 清理未确认", "保留原进程的退出证据，请勿强行清理或重建。", "chip"],
  WORKER_EXIT: ["Worker 意外退出", "原回合需核对结果。仅在下一次合法请求时按需新建实例。", "chip"],
  MODEL_FAILURES: ["模型请求失败率升高", "对照首响应、断流次数与终态耗时，检查代理网络和模型账号。", "box"],
  MODEL_AUTH: ["模型账号授权异常", "核对启动账号的登录与续期状态，必要时重新授权。", "box"],
  CERTIFICATE_INVALID: ["业务证书校验异常", "检查证书时效、主机名、私钥和信任链。", "globe"],
  CERTIFICATE_EXPIRING: ["业务证书即将到期", "在到期前安排更换并验证客户端信任链。", "globe"],
  BACKUP_FAILED: ["备份或恢复操作未完成", "核对原操作回执、数据锁、密钥和空间，检查业务是否已停止。", "db"],
  BACKUP_OVERDUE: ["日备窗口已过", "请在空闲时补做快照，再检查下一次计划。", "db"],
  DISK_LOW: ["管理资料卷可用空间不足", "核对剩余空间，低于 1 GiB 时暂停指标写入。", "chart"],
  CPU_HIGH: ["中央 CPU 持续偏高", "检查最近五分钟并发与排队趋势。", "chart"],
  MEMORY_HIGH: ["中央内存持续偏高", "检查主机内存、Worker 总数和近期负载。", "chart"],
};
const date = (t: number) => new Date(t * 1000).toLocaleString("zh-CN", { hour12: false });
const ms = (n?: number | null) => (n == null ? "—" : n > 120000 ? ">120 秒" : n + " ms");
const gb = (n?: number | null) => (n == null ? "—" : (n / 1073741824).toFixed(1) + " GiB");
const percent = (n?: number | null) => (n == null ? "—" : n + "%");
const level = ["", "提醒", "警告", "严重"];
export function useUpdates(data: Dashboard, reload: () => void, say: (text: string) => void) {
  const s = data.snap,
    m = s.monitor;
  const [live, set] = useState(false);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    const alerts = m?.alerts.filter((a) => !a.resolved && !a.ack) ?? [];
    const incoming = alerts.filter((a) => !seen.current.has(a.id + a.severity));
    seen.current = new Set(alerts.map((a) => a.id + a.severity));
    if (incoming.length) {
      const a = incoming[0],
        text =
          level[a.severity] +
          " · " +
          (rules[a.code]?.[0] ?? a.code) +
          (incoming.length > 1 ? " 等 " + incoming.length + " 项" : "");
      say(text);
      if (document.hidden && typeof Notification !== "undefined" && Notification.permission === "granted") {
        try {
          new Notification("远舟中央管理", { body: text, tag: a.id });
        } catch {
          /* The console remains authoritative. */
        }
      }
    }
  }, [m?.alerts]);
  useEffect(() => {
    if (nativeAvailable || !m || typeof EventSource === "undefined") return;
    let retry: number | undefined;
    let stream: EventSource | undefined,
      last = m.sequence;
    function connect() {
      window.clearTimeout(retry);
      stream?.close();
      set(false);
      if (document.hidden) return;
      stream = new EventSource("/management/v1/events");
      stream.onmessage = (e) => {
        try {
          const v = JSON.parse(e.data);
          if (v.managementGeneration !== s.managementGeneration || !Number.isSafeInteger(v.sequence)) {
            reload();
            return;
          }
          set(true);
          if (v.sequence <= last) return;
          // Events invalidate a consistent snapshot. Never merge partial states.
          last = v.sequence;
          reload();
        } catch {
          set(false);
          reload();
        }
      };
      stream.onerror = () => {
        if (stream?.readyState === EventSource.CLOSED) retry = window.setTimeout(connect, 8000);
        set(false);
        reload();
      };
    }
    connect();
    document.addEventListener("visibilitychange", connect);
    return () => {
      stream?.close();
      window.clearTimeout(retry);
      document.removeEventListener("visibilitychange", connect);
    };
  }, [s.managementGeneration, s.deviceId, !!m]);

  return live;
}
export function Alerts({ data, reload }: { data: Dashboard; reload: () => void }) {
  const [all, toggle] = useState(false),
    [busy, set] = useState(""),
    [feedback, show] = useState("");
  const alerts = data.snap.monitor?.alerts ?? [],
    todo = alerts.filter((v) => !v.ack && !v.resolved);
  const [permission, update] = useState(typeof Notification === "undefined" ? null : Notification.permission);
  async function ack(a: Incident) {
    set(a.id);
    try {
      await client.change("/alerts/" + a.id + "/ack", {});
      show("已接手。持续状态可在全部事项中跟进。");
    } catch (e) {
      show(explain(e));
    } finally {
      set("");
      reload();
    }
  }
  return (
    <section className="panel pad">
      <div className="between wrap">
        <h2>告警与跟进</h2>
        <div className="seg">
          {["待处理 " + todo.length, "全部 " + alerts.length].map((label, i) => (
            <button
              key={i}
              className={all === !!i ? "sel" : ""}
              aria-pressed={all === !!i}
              onClick={() => toggle(!!i)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <p className="mt">确认后由当前设备接手，连续三次健康采样后自动恢复。最近 100 条，按本地时间显示。</p>
      {feedback && (
        <p role="status" className="mt">
          {feedback}
        </p>
      )}
      {(all ? alerts : todo).map((a) => {
        const [title, hint, page] = rules[a.code] ?? [a.code, "请检查最近事件", "log"];
        const v = a.evidence,
          w = v.workload,
          o = v.operations;
        return (
          <article key={a.id} className="incident">
            <div className="between wrap">
              <div className="row wrap">
                <span className={"pill " + (a.resolved ? "good" : a.severity === 3 ? "fail" : "warning")}>
                  {a.resolved ? "已恢复" : level[a.severity]}
                </span>
                <b>{title}</b>
              </div>
              {!a.resolved && !a.ack && (
                <button className="btn" disabled={!!busy} onClick={() => ack(a)}>
                  {busy === a.id ? "确认中…" : "确认收到"}
                </button>
              )}
            </div>
            <p className="mt">{hint}</p>
            <small>
              {date(a.first)} 首次发现 · 最近 {date(a.last)} · {a.occurrences} 次
              {a.ack ? " · " + (a.ack === "local" ? "本机" : a.ack.slice(0, 8)) + " 已接手" : ""}
              {a.resolved ? " · " + date(a.resolved) + " 恢复" : ""}
            </small>
            <details className="mt">
              <summary>查看诊断 · {a.code}</summary>
              <p>
                实例 {v.instance ?? "无"} · 代次 {v.generation} · {v.failure || v.state} · 采样间隔{" "}
                {v.age == null ? "未知" : v.age + " 秒"}
              </p>
              {w && (
                <p>
                  排队 {w.queuedRequests} · 最长 {ms(w.oldestWaitMs)} · 等待审批 {w.waitingApprovals} ·
                  设备操作 {w.deviceOperations} · 待核实 {w.unconfirmedTurns}
                </p>
              )}
              {o && (
                <p>
                  近 5 分钟失败 {o.failures} / {o.requests} · 断流 {o.streams} · 终态 P95 {ms(o.endP95)} ·
                  Worker 异常累计 {o.workerFailures}
                </p>
              )}
              <p>
                中央 CPU {percent(v.host?.cpu)} · 内存 {percent(v.host?.memory)} · 可用空间{" "}
                {gb(v.host?.freeBytes)}
              </p>
              <p>
                证书{" "}
                {v.checks?.certificateExpiry
                  ? date(v.checks.certificateExpiry / 1000)
                  : v.checks?.certificateError || "未知"}{" "}
                · 授权 {v.checks?.renewal || "未知"} · 恢复 {v.recovery || "—"}
              </p>
              <code>{a.id}</code>
            </details>
            <button className="link mt" onClick={() => go(page)}>
              前往处置
              <Icon name="right" />
            </button>
          </article>
        );
      })}
      {!(all ? alerts : todo).length && (
        <p className="empty">
          {data.snap.monitor?.degraded ? "无法确认告警状态" : all ? "暂无历史告警" : "暂无尚未接手的告警"}
        </p>
      )}
      <div className="between wrap">
        <small>控制台通知已开启 · 系统通知仅在页面后台运行且获准时发送</small>
        {permission === "default" ? (
          <button
            className="btn"
            onClick={async () => {
              try {
                update(await Notification.requestPermission());
              } catch {
                show("当前环境无法请求通知权限");
              }
            }}
          >
            允许系统通知
          </button>
        ) : (
          <small>{permission === "granted" ? "系统通知已获准" : "系统通知不可用"}</small>
        )}
      </div>
    </section>
  );
}

type WorkerReport = {
  state: string;
  epoch: string | null;
  calls: number;
  queued: number;
  turns: number;
  uncertain: number;
  fault: string | null;
};
const phases: Record<string, string> = {
  ready: "就绪",
  absent: "未运行",
  starting: "启动中",
  initializing: "初始化中",
  stopping: "回收中",
};
export function WorkerDiagnostics({ data, r }: { data: Dashboard; r: Readings }) {
  const s = data.snap,
    revision = data.caps.setup.configRevision,
    ops = r.metrics ? s.operations : undefined;
  const [list, set] = useState<PeopleInventory>(),
    [user, choose] = useState("");
  const [result, report] = useState<WorkerReport>(),
    [busy, lock] = useState(""),
    [message, show] = useState("");
  const [stamp, at] = useState(0);
  useEffect(() => {
    if (!stamp) return;
    const timer = setTimeout(() => {
      set(undefined);
      report(undefined);
      choose("");
      show("人员和实例信息已过期，请重新核对。");
    }, 15000);
    return () => clearTimeout(timer);
  }, [stamp]);
  async function run(action: string) {
    lock(action);
    report(undefined);
    show("");
    at(0);
    try {
      if (action === "list") {
        const v = await peopleList(s.instanceId!);
        set(v);
        choose(v.users[0]?.id ?? "");
        at(Date.now());
        if (!v.users.length) show("暂无可查询的用户。");
      } else if (action === "verify") {
        set(undefined);
        choose("");
        const v = await nativeCall<{ verified: boolean; revision: number }>("central_service_verify", 60000, {
          expectedRevision: revision,
        });
        if (!v.verified || v.revision !== revision) throw { code: "CONFIG_REVISION_CONFLICT" };
        show("当前配置对应的受信包内容核验通过。这不能说明文件变化的原因。");
      } else {
        const result = await nativeCall<WorkerReport>("central_service_worker", 60000, {
          expectedInstanceId: s.instanceId,
          userId: user,
        });
        report(result);
        at(Date.now());
      }
    } catch (e) {
      set(undefined);
      choose("");
      show(action === "list" ? peopleMessage(e) : explain(e));
    } finally {
      lock("");
    }
  }
  return (
    <section className="panel pad">
      <div className="between wrap">
        <h2>Worker 异常诊断</h2>
        {ops && <span className="tag info">本实例异常 {ops.workerFailures} 次</span>}
      </div>
      {ops?.workerFault && (
        <p className="error mt">
          {ops.workerFault} · {rules[ops.workerFault]?.[1]}
        </p>
      )}
      <p className="mt">
        {nativeAvailable
          ? "按用户定位需先在「用户与设备」登录平台管理员。查询不会启动 Worker。"
          : "当前仅显示匿名汇总。按用户查看实例代次和核验运行包需在本机 App 操作。"}
      </p>
      {nativeAvailable && (
        <div className="row wrap mt">
          <button className="btn" disabled={!!busy || !ops} onClick={() => run("list")}>
            读取用户列表
          </button>
          {list && (
            <>
              <select
                aria-label="诊断用户"
                disabled={!!busy}
                value={user}
                onChange={(e) => {
                  choose(e.target.value);
                  report(undefined);
                }}
              >
                {list.users.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.username}
                  </option>
                ))}
              </select>
              <button
                className="btn primary"
                disabled={!user || !!busy || !ops}
                onClick={() => run("diagnose")}
              >
                查询实例
              </button>
            </>
          )}
          <button className="btn" disabled={!!busy || !revision || r.expired} onClick={() => run("verify")}>
            核验运行包
          </button>
        </div>
      )}
      {(message || busy) && (
        <p className="mt" role="status">
          {busy ? "正在核对…" : message}
        </p>
      )}
      {result && ops && (
        <div className="mt" role="status">
          <b>
            {phases[result.state]} · {result.epoch || "无活动代次"}
          </b>
          <p>
            排队 {result.queued} · 处理请求 {result.calls} · 活跃回合 {result.turns} · 待核实{" "}
            {result.uncertain}
          </p>
          <p>{result.fault ? result.fault + " · " + rules[result.fault]?.[1] : "未记录该用户的活动故障"}</p>
        </div>
      )}
      <button className="link mt" onClick={() => go("server")}>
        查看维护与排空
        <Icon name="right" />
      </button>
    </section>
  );
}

const windows = {
  "1h": [3600, "1 小时"],
  "24h": [86400, "24 小时"],
  "7d": [604800, "7 天"],
  "30d": [2592000, "30 天"],
} as const;
const series = {
  host: [
    ["cpu", "CPU", "%"],
    ["memory", "内存", "%"],
  ],
  work: [
    ["devices", "在线设备", ""],
    ["tasks", "活跃任务", ""],
  ],
  model: [
    ["requests", "请求", ""],
    ["failures", "失败", ""],
  ],
  latency: [["p95", "终态 P95", " ms"]],
  treeCpu: [["treeCpu", "进程树 CPU", "%"]],
  treeBytes: [["treeBytes", "进程树内存", " GiB"]],
  disk: [["free", "可用空间", " GiB"]],
  net: [["network", "网络收发", " KiB/s"]],
} as const;
type Signal = (typeof series)[keyof typeof series][number][0];
type Point = { at: number; instance: string | null } & Record<Signal, number | null>;
type HistoryData = { points: Point[]; step: number; end: number };
export function History({ data }: { data: Dashboard }) {
  const [range, set] = useState<keyof typeof windows>("1h"),
    [cursor, focus] = useState<number>(),
    [group, select] = useState<keyof typeof series>("host");
  const q = useQuery({
    queryKey: ["history", data.snap.managementGeneration, data.snap.deviceId, range],
    queryFn: () => client.read("/metrics/" + range) as Promise<HistoryData>,
    refetchInterval: range === "1h" ? 10000 : 60000,
    gcTime: 0,
  });
  const rows = q.data?.points ?? [],
    end = q.data?.end ?? 0,
    step = q.data?.step ?? 0;
  const get = (p: Point, k: Signal) =>
    p[k] == null
      ? null
      : k === "free" || k === "treeBytes"
        ? Number((p[k] / 1073741824).toFixed(1))
        : k === "network"
          ? Math.round(p[k] / 1024)
          : p[k];
  const lines = series[group];
  const max =
    group === "host" ? 100 : Math.max(1, ...rows.flatMap((p) => lines.map(([k]) => get(p, k) ?? 0)));
  const x = (p: Point) => 556 - ((end - p.at) * 516) / windows[range][0];
  const y = (v: number) => 168 - (145 * v) / max;
  const points = rows.filter((p) => lines.some(([k]) => get(p, k) != null));
  const active = points[Math.min(cursor ?? Infinity, points.length - 1)];
  return (
    <section className="panel pad">
      <div className="between wrap">
        <h2>运行趋势</h2>
        <div className="seg">
          {(Object.keys(windows) as (keyof typeof windows)[]).map((k) => (
            <button
              key={k}
              aria-pressed={k === range}
              className={range === k ? "sel" : ""}
              onClick={() => {
                set(k);
                focus(undefined);
              }}
            >
              {windows[k][1]}
            </button>
          ))}
        </div>
      </div>
      <div className="between wrap mt">
        <div className="row legends">
          {lines.map(([k, label, unit]) => (
            <span className="legend" key={k}>
              {label}
              {unit && " · " + unit}
            </span>
          ))}
        </div>
        <select
          aria-label="趋势指标"
          value={group}
          onChange={(e) => {
            select(e.target.value as keyof typeof series);
            focus(undefined);
          }}
        >
          <option value="host">中央主机</option>
          <option value="treeCpu">进程树 CPU</option>
          <option value="treeBytes">进程树内存</option>
          <option value="work">业务负载</option>
          <option value="model">请求与失败</option>
          <option value="latency">响应耗时</option>
          <option value="disk">可用空间</option>
          <option value="net">网络收发</option>
        </select>
      </div>
      {q.isError ? (
        <div className="empty" role="alert">
          {explain(q.error)}{" "}
          <button className="btn" onClick={() => q.refetch()}>
            重试
          </button>
        </div>
      ) : (
        <div
          className="plot"
          role="group"
          tabIndex={active ? 0 : -1}
          aria-label="历史采样，左右方向键切换"
          onPointerMove={(e) => {
            const b = e.currentTarget.getBoundingClientRect(),
              pos = ((e.clientX - b.left) * 570) / b.width;
            if (points.length)
              focus(
                points.reduce(
                  (best, p, i) => (Math.abs(x(p) - pos) < Math.abs(x(points[best]) - pos) ? i : best),
                  0,
                ),
              );
          }}
          onPointerLeave={() => focus(undefined)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              focus(
                Math.max(
                  0,
                  Math.min(
                    points.length - 1,
                    (cursor ?? points.length - 1) + (e.key === "ArrowLeft" ? -1 : 1),
                  ),
                ),
              );
            }
          }}
        >
          <svg viewBox="0 0 570 182" preserveAspectRatio="none" aria-hidden="true">
            {[0, 0.25, 0.5, 0.75, 1].map((n) => (
              <g key={n}>
                <line
                  x1="40"
                  x2="556"
                  y1={y(n * max)}
                  y2={y(n * max)}
                  stroke="var(--line)"
                  strokeDasharray="4 4"
                />
                <text x="0" y={y(n * max) + 4} fill="var(--dim)" fontSize="11">
                  {Number((n * max).toFixed(2))}
                </text>
              </g>
            ))}
            {lines.map(([k], i) => (
              <g key={k} stroke={i ? "var(--green)" : "var(--blue)"} strokeWidth="2" fill="none">
                <path
                  d={rows
                    .map((p, j) => {
                      const v = get(p, k),
                        prev = rows[j - 1];
                      if (v == null) return "";
                      const join =
                        prev &&
                        get(prev, k) != null &&
                        p.at - prev.at <= step * 1.6 &&
                        (["host", "disk", "net"].includes(group) || prev.instance === p.instance);
                      return (join ? "L" : "M") + x(p) + " " + y(v);
                    })
                    .join(" ")}
                />
                {active && get(active, k) != null && (
                  <circle cx={x(active)} cy={y(get(active, k)!)} r="4" fill="var(--card)" />
                )}
              </g>
            ))}
          </svg>
          {active ? (
            <div className="tip" aria-live="polite">
              {date(active.at)} ·{" "}
              {lines
                .map(
                  ([k, label, unit]) => label + " " + (get(active, k) == null ? "—" : get(active, k) + unit),
                )
                .join(" · ")}
            </div>
          ) : (
            <div className="plot-empty">
              <Icon name="chart" size={24} />
              <strong>{q.isPending ? "读取历史采样…" : "所选时段暂无有效样本"}</strong>
              <small>缺测时保留空白</small>
            </div>
          )}
        </div>
      )}
      <div className="between wrap">
        <small>{windows[range][1]}前</small>
        <small>
          {step ? step + " 秒取末次观测 · " : ""}
          {["model", "latency"].includes(group) ? "滚动 5 分钟 · " : ""}本地时间
        </small>
      </div>
    </section>
  );
}

export function Resources({ data, r }: { data: Dashboard; r: Readings }) {
  const m = data.snap.monitor;
  const h = m?.host && !r.expired && Math.abs(data.snap.sampledAt - m.host.at) < 15 ? m.host : null;
  const tree =
    h?.tree && h.tree.instance === data.snap.instanceId && data.snap.business === "running" ? h.tree : null;
  const o = r.metrics ? data.snap.operations : null;
  return (
    <>
      <div className="stats">
        {[
          ["CPU 使用率", percent(h?.cpu), h ? h.cores + " 个逻辑核心" : "等待采集"],
          ["内存使用率", percent(h?.memory), "总计 " + gb(h?.totalBytes)],
          ["可用磁盘", gb(h?.freeBytes), "管理资料所在卷"],
          ["网络收发", h?.network == null ? "—" : (h.network / 1024).toFixed(1), "全接口合计 · KiB/s"],
        ].map(([label, value, hint]) => (
          <section className="panel metric" key={label}>
            <span className="row">{label}</span>
            <strong className="number">{value}</strong>
            <small>{hint}</small>
          </section>
        ))}
      </div>
      <section className="panel pad">
        <div className="between wrap">
          <h2>受管进程树</h2>
          <small>{tree ? tree.count + " 个可观测进程" : "暂无可核实的业务进程"}</small>
        </div>
        <div className="svc wrap">
          <span className="grow">
            CPU {percent(tree?.cpu)} · 常驻内存 {gb(tree?.bytes)}
          </span>
          <small>CPU 按整机逻辑核心折算，内存可能重复计算共享页</small>
        </div>
      </section>
      <History data={data} />
      <section className="panel pad">
        <div className="between wrap">
          <h2>模型请求 · 近 5 分钟</h2>
          <small>按请求统计，独立于回合完成状态</small>
        </div>
        <div className="svc">
          <span className="grow">失败 / 总数</span>
          <b>
            {o
              ? o.failures +
                " / " +
                o.requests +
                (o.requests >= 20
                  ? " · " + ((100 * o.failures) / o.requests).toFixed(1) + "%"
                  : " · 样本不足")
              : "—"}
          </b>
        </div>
        <div className="svc">
          <span className="grow">首响应 P95</span>
          <b>{ms(o?.firstP95)}</b>
        </div>
        <div className="svc">
          <span className="grow">终态 P95</span>
          <b>{ms(o?.endP95)}</b>
        </div>
        <div className="svc">
          <span className="grow">流式传输错误</span>
          <b>{o?.streams ?? "—"}</b>
        </div>
        <p className="mt">耗时显示直方图区间上界。主机资源来自中央系统，未采集工作设备资源。</p>
      </section>
    </>
  );
}
const reasons: Record<string, string> = {
  MANUAL_REQUIRED: "等待人工操作",
  CHECK_REQUIRED: "等待健康与空闲证据",
  ARMED: "符合自动恢复条件",
  MAINTENANCE: "维护保护中",
  START_PENDING: "等待启动完成",
  START_UNVERIFIED: "启动结果待核对",
  BACKOFF: "等待重试",
  BUDGET_EXHAUSTED: "次数已用尽",
  SAFETY_BLOCK: "安全条件异常，需人工核对",
  CANCELLED: "已取消恢复",
  AWAITING_SAMPLE: "等待首次采样",
};
export function Recovery({
  data,
  r,
  reload,
  remember,
}: {
  data: Dashboard;
  r: Readings;
  reload: () => void;
  remember: (id: string) => void;
}) {
  const s = data.snap,
    m = s.monitor,
    o = r.metrics ? s.operations : undefined,
    w = r.metrics?.workload;
  const [pending, ask] = useState<{ label: string; path: string; body: Record<string, unknown> }>();
  const [busy, lock] = useState(false),
    [msg, show] = useState("");
  if (!m) return null;
  const p = m.recovery;
  function button(label: string, path: string, disabled = false) {
    const body = {
      managementGeneration: s.managementGeneration,
      expectedServiceInstance: s.instanceId,
      ...(path.startsWith("/maintenance") ? { requestId: crypto.randomUUID() } : { expectedDue: p.due }),
    };
    return (
      <button
        className="btn"
        disabled={disabled || busy || r.expired}
        onClick={() => ask({ label, path, body })}
      >
        {label}
      </button>
    );
  }
  async function submit() {
    if (!pending) return;
    lock(true);
    const id = pending.body.requestId;
    try {
      await client.change(pending.path, pending.body);
      if (typeof id === "string") remember(id);
      show(typeof id === "string" ? "已提交，正在核对网关回执。" : "已更新恢复策略。");
    } catch (e) {
      if (typeof id === "string") remember(id);
      show(explain(e));
    } finally {
      ask(undefined);
      lock(false);
      reload();
    }
  }
  return (
    <>
      <div className="grid">
        <section className="panel pad">
          <div className="between wrap">
            <h2>维护与排空</h2>
            <span className="tag info">
              {o?.maintenance
                ? o.idle
                  ? "维护空闲"
                  : "正在排空"
                : p.maintenance
                  ? "状态待核对"
                  : o
                    ? "正常接入"
                    : "未就绪"}
            </span>
          </div>
          <p className="mt">
            {o
              ? "暂停新任务，保留已派发任务、审批回执和取消操作。最终停服仍会核对空闲。"
              : "需运行支持维护的网关，并收到有效的工作负载采样。"}
          </p>
          {w && (
            <p className="mt">
              活跃 {r.metrics?.activeTurns} · 排队 {w.queuedRequests} · 审批 {w.waitingApprovals} · 设备操作{" "}
              {w.deviceOperations} · 待核实 {w.unconfirmedTurns}
            </p>
          )}
          {p.maintenance && (
            <p className="mt">
              自 {date(p.maintenance)} 起暂停恢复。排空超时将保持暂停，请核对设备活动与后台任务。
            </p>
          )}
          <div className="row wrap mt">
            {p.maintenance || o?.maintenance
              ? button("恢复接入", "/maintenance/leave", !o)
              : button("进入维护", "/maintenance/enter", !o)}
          </div>
        </section>
        <section className="panel pad">
          <div className="between wrap">
            <h2>异常恢复</h2>
            <b>{p.attempts} / 3 次</b>
          </div>
          <p className="mt">
            {p.locked ? "连续崩溃，已锁定" : !p.enabled ? "自动恢复已关闭" : reasons[p.reason] || "待核对"}
            {p.due ? " · 预计 " + time(p.due) + " 重试" : ""}
          </p>
          <p className="mt">
            仅恢复已核实的空闲网关崩溃。10 分钟内依次等待 5、20、60 秒并随机延迟 0–2 秒，不重放任务。
          </p>
          <div className="row wrap mt">
            {p.due && button("取消本次恢复", "/recovery/cancel")}
            {p.locked && button("解除锁定", "/recovery/unlock", !s.cleanupVerified)}
            {p.enabled
              ? button("关闭自动恢复", "/recovery/disable")
              : button("开启自动恢复", "/recovery/enable")}
          </div>
        </section>
      </div>
      {msg && <p role="status">{msg}</p>}
      {pending && (
        <Modal
          title={pending.label}
          close={() => {
            if (!busy) ask(undefined);
          }}
        >
          <p>
            {pending.path.endsWith("enter")
              ? "将暂停新任务、日程和子代理派发。现有任务可以继续完成。"
              : pending.path.endsWith("leave")
                ? "允许接收新工作。不会重新提交已拒绝的任务。"
                : "此操作影响所有管理员。解锁或启用策略后不会自动启动已停止的业务。"}
          </p>
          <div className="row mt">
            <button className="btn" disabled={busy} onClick={() => ask(undefined)}>
              取消
            </button>
            <button className="btn primary" disabled={busy} onClick={submit}>
              {busy ? "提交中…" : "确认" + pending.label}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
