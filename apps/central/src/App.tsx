// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useState } from "react";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { WorkerDiagnostics, Alerts, History, Recovery, Resources, useUpdates } from "./Operations";
import { Access } from "./Access";
import { Brand, Icon, groups, pages, pageName, go, type Page } from "./visual";
import { client, explain, key, labels, sample, signedOut, type Dashboard } from "./client";
import { Events, Issues, Services, Stats, Trend, useReadings } from "./Overview";
import { Activate, Devices, Lifecycle, Modal, Receipt } from "./Controls";
import { nativeAvailable } from "./native";
import { logout } from "./management.js";
import { Setup } from "./Setup";
import { Diagnostics } from "./Diagnostics";
import { ModelAccounts } from "./ModelAccounts";
import { Backups, Versions } from "./Backups";
import { RuntimeUpdates } from "./RuntimeUpdates";
import { RuntimeWorkload } from "./RuntimeWorkload";
import { RelaySettings } from "./RelaySettings";
import { PeopleManagement } from "./PeopleManagement";
import "./console.css";
import "./workspace.css";

const local = nativeAvailable;
const queries = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnReconnect: true } } });
const headings: Record<Page, string> = {
  home: "查看中央服务、工作设备和任务状态",
  alert: "接手告警、查看故障证据与恢复进展",
  server: "独立管理进程常驻，业务服务按需启动",
  chip: "查看运行实例、队列和设备执行情况",
  chart: "查看中央主机、网关和模型请求的历史采样",
  users: "管理团队接入、设备配对与平台权限",
  box: "管理中央专用登录与授权续期",
  globe: "分开配置业务连接和管理访问",
  log: "核对操作记录与处理结果",
  up: "检查运行组件及兼容性",
  db: "管理停写快照、隔离演练和本机恢复预检",
  shield: "批准、检查或撤销浏览器访问权限",
  settings: "调整外观、首页和本机诊断偏好",
};
const routes = pages.map(([id]) => id);
function stored(name: string) {
  try {
    return localStorage.getItem("central.v2." + name) || "";
  } catch {
    return "";
  }
}
function save(name: string, value: string) {
  try {
    localStorage.setItem("central.v2." + name, value);
  } catch {
    /* keep the in-memory preference */
  }
}
function route(): Page {
  const id = location.hash.slice(1) || stored("landing");
  return routes.includes(id as Page) ? (id as Page) : "home";
}
function usePreference(name: string, initial: string) {
  const [value, set] = useState(() => stored(name) || initial);
  return [
    value,
    (next: string) => {
      save(name, next);
      set(next);
    },
  ] as const;
}

function Console() {
  const q = useQuery({
    queryKey: key,
    queryFn: sample,
    refetchInterval: (q) => (q.state.error ? false : 4000),
    refetchOnWindowFocus: true,
    refetchIntervalInBackground: typeof Notification !== "undefined" && Notification.permission === "granted",
    gcTime: 0,
  });
  const [theme, choose] = usePreference("theme", "auto");
  useEffect(() => {
    const mode = matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      document.documentElement.dataset.theme = theme === "auto" ? (mode.matches ? "dark" : "light") : theme;
    };
    apply();
    mode.addEventListener("change", apply);
    return () => mode.removeEventListener("change", apply);
  }, [theme]);
  const reload = () => {
    void q.refetch({ cancelRefetch: false });
  };
  if (q.isError && !local && signedOut(q.error)) return <Access error={q.error} onConnect={reload} />;
  if (!q.data || q.isError)
    return (
      <main className="gate">
        <section className="panel login">
          <Brand />
          <h1>{q.isPending ? "正在连接管理服务" : "管理服务不可用"}</h1>
          {q.isError && (
            <>
              <p role="alert">{explain(q.error)}</p>
              <p>当前业务状态未知。请核对原实例，勿重复启动。</p>
              <button className="btn primary" disabled={q.isFetching} onClick={reload}>
                <Icon name="refresh" />
                {q.isFetching ? "连接中…" : "重新连接"}
              </button>
            </>
          )}
        </section>
      </main>
    );
  return <Workspace key={q.data.snap.deviceId} data={q.data} reload={reload} theme={theme} choose={choose} />;
}
export default function App() {
  return (
    <QueryClientProvider client={queries}>
      <Console />
    </QueryClientProvider>
  );
}

function Workspace({
  data,
  reload,
  theme,
  choose,
}: {
  data: Dashboard;
  reload: () => void;
  theme: string;
  choose: (v: string) => void;
}) {
  const [page, setPage] = useState(route);
  const [popup, show] = useState(""),
    [search, type] = useState(""),
    [notice, say] = useState("");
  const [slim, collapse] = usePreference("slim", "off"),
    [layout, setLayout] = usePreference("layout", "all"),
    [landing, setLanding] = usePreference("landing", "home");
  const [menu, open] = useState(false);
  // Persist only a lookup key. Reloading never submits a second mutation.
  const requestKey = "central.request." + data.snap.deviceId;
  const [operation, setOperation] = useState(() => {
    try {
      return sessionStorage.getItem(requestKey) || "";
    } catch {
      return "";
    }
  });
  function remember(id: string) {
    setOperation(id);
    try {
      sessionStorage.setItem(requestKey, id);
    } catch {
      /* unavailable storage */
    }
  }
  const [saving, lock] = useState(false);
  const { snap: s, caps: c, devices, audit } = data;
  const r = useReadings(data);
  const live = useUpdates(data, reload, say);
  const pendingAlerts = s.monitor?.alerts.filter((a) => !a.ack && !a.resolved) ?? [];
  const total = r.issues.length + pendingAlerts.length;
  const guide = !c.setup.configRevision || !c.management.startProfile || c.setup.needsAdmin === true;
  const started = s.business === "running",
    canStart =
      ["stopped", "failed"].includes(s.business) &&
      s.cleanupVerified &&
      !["prepared", "aborted"].includes(c.migration?.phase ?? "") &&
      (!c.backups?.restore || c.backups.restore.phase === "review") &&
      !s.monitor?.recovery.locked &&
      !s.monitor?.recovery.due;
  const available = !r.expired && (started || canStart);
  const close = () => show("");
  function jump(id: Page) {
    go(id);
    open(false);
    close();
  }
  useEffect(() => {
    const change = () => {
      setPage(route());
      open(false);
      close();
      window.scrollTo(0, 0);
    };
    const shortcuts = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "k" &&
        !document.querySelector("dialog[open]")
      ) {
        e.preventDefault();
        type("");
        show("search");
      }
      if (e.key === "Escape") open(false);
    };
    window.addEventListener("hashchange", change);
    window.addEventListener("keydown", shortcuts);
    return () => {
      window.removeEventListener("hashchange", change);
      window.removeEventListener("keydown", shortcuts);
    };
  }, []);
  useEffect(() => {
    document.title = pageName(page) + " · 远舟中央管理";
  }, [page]);
  useEffect(() => {
    if (notice) {
      const timer = setTimeout(() => say(""), 7000);
      return () => clearTimeout(timer);
    }
  }, [notice]);
  async function selectAccount(id: string) {
    if (!id || id === c.accountId) return;
    if (c.profilePinned) {
      say("当前启动账号由本机管理策略指定，请在维护窗口更新策略。");
      return;
    }
    lock(true);
    try {
      await client.change("/local/profile", { accountId: id });
      say("已保存启动账号，下次启动时生效。");
      reload();
    } catch (e) {
      say(explain(e));
    } finally {
      lock(false);
    }
  }
  async function leave() {
    lock(true);
    try {
      await logout();
      remember("");
      queries.removeQueries({ queryKey: ["op"] });
      close();
      reload();
    } catch (e) {
      say(explain(e));
    } finally {
      lock(false);
    }
  }
  const light = theme === "auto" ? !matchMedia("(prefers-color-scheme: dark)").matches : theme === "light";
  const toggle = () => choose(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
  const launch = (
    <button
      className={"btn " + (started ? "" : "primary")}
      disabled={!available}
      onClick={() => show("lifecycle")}
    >
      <Icon name={started ? "stop" : "play"} />
      {started ? "停止服务" : canStart ? "启动服务" : labels[s.business]}
    </button>
  );
  const details = (
    <section className="panel pad">
      <h2>启动条件</h2>
      {c.migration && (
        <p className="mt">
          迁移 ·{" "}
          {
            {
              prepared: "已保全，等待本机确认",
              ready: "等待首次手动启动",
              opened: "已提交首次启动，须保留新增写入",
              aborted: "已中止，禁止启动",
            }[c.migration.phase]
          }
        </p>
      )}
      {c.backups?.restore && c.backups.restore.phase !== "review" && (
        <button className="btn mt" onClick={() => jump("db")}>
          恢复尚未结束 · 核对限制
        </button>
      )}
      {(
        [
          [
            "数据目录、证书与运行包",
            c.setup.configRevision ? "已保存 · v" + c.setup.configRevision : "待配置",
            "globe",
          ],
          ["管理身份与受信设备", c.ownerEnabled ? "已建立" : "仅本机身份", "shield"],
          ["模型账号与网络策略", c.management.startProfile ? "启动前核验" : "待选择", "box"],
          [
            "业务平台管理员",
            c.setup.needsAdmin === null ? "未知" : c.setup.needsAdmin ? "需在本机首次建立" : "已建立",
            "users",
          ],
        ] as const
      ).map(([name, status, id]) => (
        <button key={name} className="svc" onClick={() => jump(id)}>
          <span className="grow">{name}</span>
          <small>{status}</small>
          <Icon name="right" />
        </button>
      ))}
      <p className="mt">
        {c.setup.configError
          ? explain(c.setup.configError)
          : "保存配置后，仍需检查账号、证书、运行包及端口。启动不会自动重放任务。"}
      </p>
    </section>
  );
  const hint = (title: string, text: string, id?: Page) => (
    <section className="panel pad">
      <h2>{title}</h2>
      <p className="mt">{text}</p>
      {id && (
        <button className="btn mt" onClick={() => jump(id)}>
          前往{pageName(id)}
          <Icon name="right" />
        </button>
      )}
    </section>
  );
  const auth = (
    <section className="panel pad">
      <h2>管理入口</h2>
      <div className="svc">
        <span className="grow">当前连接</span>
        <b>{local ? "本机 · 受限 IPC" : location.host}</b>
      </div>
      <div className="svc">
        <span className="grow">管理所有者</span>
        <span>{c.ownerEnabled ? "已启用" : "尚未启用"}</span>
      </div>
      <div className="svc">
        <span className="grow">独立 HTTPS</span>
        <span>{c.httpsListening ? "正在监听" : "未开启"}</span>
      </div>
      <p className="mt">
        仅限局域网和已有 VPN。管理证书、域名和来源范围由中央机服务身份预置，独立于业务网关和中继。
      </p>
    </section>
  );
  const worker = r.metrics ? (
    <div className="native-panel">
      <RuntimeWorkload metrics={r.metrics} />
    </div>
  ) : (
    hint(
      "暂无任务采样",
      r.stopped ? "业务服务已停止。启动后可以查看队列和设备操作。" : "尚无可验证的实时数据，请检查服务状态。",
      "server",
    )
  );
  const filter = (input: string) => input.toLowerCase().includes(search.trim().toLowerCase());
  return (
    <div className={(slim === "yes" ? "slim " : "") + (menu ? "open" : "")}>
      {menu && <button id="shade" aria-label="关闭导航" onClick={() => open(false)} />}
      <aside className="rail" aria-label="主导航">
        <Brand />
        <nav>
          {groups.map(([heading, ...items]) => (
            <div key={heading}>
              <small>{heading}</small>
              {items.map(([id, label]) => (
                <button
                  key={id}
                  className={"nav " + (page === id ? "active" : "")}
                  aria-current={page === id ? "page" : undefined}
                  aria-label={label}
                  title={label}
                  onClick={() => jump(id)}
                >
                  <Icon name={id} size={18} />
                  <span>{label}</span>
                  {id === "alert" && total > 0 && <span className="count">{total}</span>}
                </button>
              ))}
            </div>
          ))}
        </nav>
        <button className="profile" aria-label="管理员账户" onClick={() => show("account")}>
          <span className="avatar">舟</span>
          <span className="grow">
            <strong>中央管理员</strong>
            <small>{local ? "本机系统身份" : "已授权浏览器"}</small>
          </span>
          <Icon name="down" />
        </button>
      </aside>
      <div id="shell">
        <header className="bar">
          <button
            className="icon"
            aria-label="切换导航"
            onClick={() =>
              matchMedia("(max-width:1030px)").matches
                ? open(!menu)
                : collapse(slim === "yes" ? "off" : "yes")
            }
          >
            <Icon name="menu" size={19} />
          </button>
          <div className="sep" />
          <div className="row screen">
            <Icon name="server" />
            <b>{local ? "本机中央服务" : "中央服务"}</b>
            <span className="narrow muted">/</span>
            <span className="narrow muted">{local ? "本机 IPC" : location.hostname}</span>
          </div>
          <div className="grow" />
          <button
            className="find between"
            aria-label="全局搜索"
            onClick={() => {
              type("");
              show("search");
            }}
          >
            <Icon name="search" />
            <span className="grow">搜索</span>
            <kbd>Ctrl K</kbd>
          </button>
          <span className="pill good wide">{local ? "管理在线" : live ? "事件流在线" : "轮询同步"}</span>
          <button className="icon" aria-label="切换主题" onClick={toggle}>
            <Icon name={light ? "moon" : "sun"} size={19} />
          </button>
          <button className="icon" aria-label="待处理事项" onClick={() => jump("alert")}>
            <Icon name="bell" size={19} />
            {total > 0 && <i className="notice" />}
          </button>
        </header>
        <main>
          <div className="between header">
            <div>
              <div className="row wrap">
                <h1>{pageName(page)}</h1>
                {["home", "server"].includes(page) && (
                  <span className={"pill " + (started ? "good" : s.business === "failed" ? "fail" : "")}>
                    {labels[s.business]}
                  </span>
                )}
              </div>
              <p>
                {headings[page]} · {new Date(s.sampledAtMs).toLocaleTimeString("zh-CN", { hour12: false })}
              </p>
            </div>
            <div className="row actions">
              <button
                className="btn"
                onClick={() => {
                  reload();
                  say("已请求刷新管理状态");
                }}
              >
                <Icon name="refresh" />
                刷新
              </button>
              {["server", "home"].includes(page) && launch}
            </div>
          </div>
          <div className="stack">
            {s.monitor?.degraded && (
              <div className="banner warning" role="alert">
                监控写入受限，历史可能缺失。请检查管理资料卷空间、权限和指标库。
              </div>
            )}
            {page !== "alert" && pendingAlerts.length > 0 && (
              <div className="banner warning" role="status">
                <Icon name="bell" />
                <b className="grow">有 {pendingAlerts.length} 条告警待确认</b>
                <button className="link" onClick={() => jump("alert")}>
                  查看告警
                </button>
              </div>
            )}
            {operation && (
              <Receipt key={operation} id={operation} done={() => remember("")} reload={reload} />
            )}
            {(r.stale || r.expired) && (
              <div className="banner warning" role="alert">
                <Icon name="alert" />
                运行统计过期或未到达。已隐藏未核实的指标，请刷新后再操作。
              </div>
            )}
            {page === "home" && (
              <>
                {!started && (
                  <div className={"banner " + (s.business === "failed" ? "fail" : "info")}>
                    <Icon name={s.business === "failed" ? "alert" : "server"} size={20} />
                    <div className="grow">
                      <b>
                        {s.failureCode
                          ? explain(s.failureCode)
                          : guide
                            ? "完成首次配置，准备启动业务"
                            : r.stopped
                              ? "管理服务已就绪，业务等待启动"
                              : labels[s.business]}
                      </b>
                      <p>
                        {guide
                          ? "核对业务连接、模型账号和平台身份。配置不会触发自动启动。"
                          : "关闭管理窗口不影响后台服务。"}
                      </p>
                    </div>
                    <button className="link" onClick={() => jump("server")}>
                      {guide ? "查看配置引导" : "启动前检查"}
                      <Icon name="right" />
                    </button>
                  </div>
                )}
                <Stats readings={r} />
                <div className="grid">
                  {s.monitor ? <History data={data} /> : <Trend readings={r} />}
                  <Services data={data} />
                </div>
                {layout === "all" && (
                  <div className="grid">
                    <Events items={audit} />
                    <Issues items={r.issues} />
                  </div>
                )}
              </>
            )}
            {page === "alert" && (
              <>
                {s.monitor && <Alerts data={data} reload={reload} />}
                <Issues items={r.issues} all />
              </>
            )}
            {page === "server" && (
              <>
                <div className="grid">
                  {details}
                  <Services data={data} />
                </div>
                <Recovery data={data} r={r} reload={reload} remember={remember} />
                <section className="panel pad">
                  <h2>服务归属</h2>
                  <p className="mt">
                    管理代次 · <code>{s.managementGeneration}</code>
                  </p>
                  <p>
                    业务实例 · <code>{s.instanceId || "无活动实例"}</code>
                  </p>
                  <p className="mt">
                    系统启动后由管理员手动启动业务。停止需网关确认空闲，当前不提供强制排空。
                  </p>
                  {s.failureCode && <p className="error">{explain(s.failureCode)}</p>}
                </section>
                <Events
                  items={audit.filter((a) =>
                    [
                      "initialize",
                      "start",
                      "stop",
                      "check",
                      "pause",
                      "resume",
                      "recover",
                      "recovery",
                      "recovery-policy",
                    ].includes(a.action),
                  )}
                />
              </>
            )}
            {page === "chip" && (
              <>
                <Stats readings={r} />
                {worker}
                {s.monitor && (
                  <WorkerDiagnostics
                    key={s.managementGeneration + s.instanceId + c.setup.configRevision}
                    data={data}
                    r={r}
                  />
                )}
                {r.metrics &&
                  hint(
                    "Worker 分布",
                    "就绪 " +
                      r.metrics.readyWorkers +
                      " · 启动中 " +
                      r.metrics.startingWorkers +
                      " · 停止中 " +
                      r.metrics.stoppingWorkers +
                      (s.operations ? " · 在线客户端 " + s.operations.clients : "。当前运行包仅提供汇总。"),
                  )}
              </>
            )}
            {page === "chart" && (
              <>
                <Stats readings={r} />
                {s.monitor ? <Resources data={data} r={r} /> : <Trend readings={r} />}
              </>
            )}
            {page === "users" &&
              (local ||
              (c.gateway?.platformAdministration &&
                devices.some((d) => d.deviceId === s.deviceId && d.platform)) ? (
                <div className="native-panel" key={s.instanceId}>
                  <PeopleManagement onGoOverview={() => jump("home")} />
                </div>
              ) : (
                hint(
                  "平台用户管理",
                  s.business !== "running"
                    ? "请启动业务服务后再查看用户和设备。"
                    : !c.gateway?.platformAdministration
                      ? "当前运行包未提供受管平台权限。请核对受信版本。"
                      : "请在本机「用户与设备」验证平台管理员，再到「管理授权」关联此浏览器。",
                  "server",
                )
              ))}
            {page === "box" &&
              (local ? (
                <div className="native-panel">
                  <ModelAccounts
                    macLogin={c.management.macLogin}
                    selectedId={c.accountId || ""}
                    onSelect={selectAccount}
                    disabled={saving}
                  />
                </div>
              ) : (
                hint(
                  c.management.startProfile ? "已绑定启动账号" : "尚未绑定模型账号",
                  "模型登录与代理由本机配置。浏览器启动使用已批准的账号，实际可用性由启动前检查确认。",
                  "server",
                )
              ))}
            {page === "globe" && (
              <>
                {auth}
                {local ? (
                  <>
                    <Setup accountId={c.accountId || ""} selectAccount={selectAccount} />
                    <div className="native-panel">
                      <RelaySettings />
                    </div>
                  </>
                ) : (
                  hint("业务连接", "目录选择、证书导入、运行包和中继配置须在本机 App 完成。", "server")
                )}
              </>
            )}
            {page === "log" && <Events items={audit} all />}
            {page === "up" && (
              <>
                {local ? (
                  <>
                    <div className="native-panel">
                      <RuntimeUpdates />
                    </div>
                    {c.candidate && <Activate data={data} readings={r} submitted={remember} />}
                  </>
                ) : (
                  hint(
                    "App Server · " + c.setup.updates.currentVersion,
                    c.setup.updates.latestVersion
                      ? "最新兼容版本 " + c.setup.updates.latestVersion
                      : "请在本机检查更新。",
                  )
                )}
                <Versions data={data} />
              </>
            )}
            {page === "db" && <Backups data={data} r={r} remember={remember} reload={reload} />}
            {page === "shield" && (
              <>
                {auth}
                <Devices data={data} reload={reload} />
              </>
            )}
            {page === "settings" && (
              <>
                <section className="panel pad stack">
                  <h2>后台服务与救援</h2>
                  <p>
                    管理服务在线 · {c.management.macLogin ? "Mac 登录后自启 · " : ""}{" "}
                    {c.httpsListening ? "内网管理已监听" : "本机管理"} · 业务重启后等待手动启动
                  </p>
                  {c.migration && <p>迁移保全编号 {c.migration.archive}</p>}
                  <p className="sub">
                    {local
                      ? "系统注册和迁移须在中央机离线执行。先停止业务并核对清理，再停止管理服务，使用 rescue-status 检查中断记录。"
                      : "系统注册、迁移与紧急恢复由中央机管理员操作。"}
                  </p>
                </section>
                <section className="panel pad stack">
                  <h2>外观与工作台</h2>
                  <div className="between wrap">
                    <span>界面主题</span>
                    <div className="seg">
                      {["auto", "light", "dark"].map((v, i) => (
                        <button
                          key={v}
                          aria-pressed={theme === v}
                          className={theme === v ? "sel" : ""}
                          onClick={() => choose(v)}
                        >
                          {["跟随系统", "浅色", "深色"][i]}
                        </button>
                      ))}
                    </div>
                  </div>
                  <label className="between wrap">
                    默认首页
                    <select value={landing} onChange={(e) => setLanding(e.target.value)}>
                      {pages.map(([id, label]) => (
                        <option key={id} value={id}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="row">
                    <input
                      type="checkbox"
                      checked={layout === "all"}
                      onChange={(e) => setLayout(e.target.checked ? "all" : "simple")}
                    />
                    总览显示最近事件和待处理事项
                  </label>
                </section>
                {local ? (
                  <div className="native-panel">
                    <Diagnostics onConfigure={() => jump("globe")} />
                  </div>
                ) : (
                  hint("本机诊断与资源限制", "请在中央机 App 查看脱敏报告并调整并发配置。", "log")
                )}
              </>
            )}
          </div>
        </main>
      </div>
      {popup === "search" && (
        <Modal title="搜索工作台" close={close}>
          <input
            autoFocus
            type="search"
            placeholder="搜索页面、操作或管理设备"
            aria-label="搜索页面、操作或管理设备"
            value={search}
            onChange={(e) => type(e.target.value)}
          />
          {pages
            .filter(([, label]) => filter(label))
            .map(([id, label]) => (
              <button key={id} className="listbtn" onClick={() => jump(id)}>
                <Icon name={id} />
                {label}
              </button>
            ))}
          {available && filter(started ? "停止服务" : "启动服务") && (
            <button className="listbtn" onClick={() => show("lifecycle")}>
              <Icon name="server" />
              {started ? "停止服务" : "启动服务"}
            </button>
          )}
          {devices
            .filter((d) => filter("浏览器" + d.deviceId))
            .map((d) => (
              <button key={d.deviceId} className="listbtn" onClick={() => jump("shield")}>
                浏览器 · {d.deviceId.slice(0, 8)}
              </button>
            ))}
        </Modal>
      )}
      {popup === "account" && (
        <Modal title="中央管理员" close={close}>
          <p>{local ? "本机系统身份 · 仅同一系统用户可访问" : "受信浏览器 · " + s.deviceId.slice(0, 8)}</p>
          <button className="listbtn" onClick={() => jump("shield")}>
            管理授权
            <Icon name="right" />
          </button>
          {!local && (
            <button disabled={saving} className="btn mt" onClick={leave}>
              退出登录
            </button>
          )}
        </Modal>
      )}
      {popup === "lifecycle" && (
        <Lifecycle data={data} readings={r} close={close} reload={reload} submitted={remember} />
      )}
      <div role="status" id="toast">
        {notice}
      </div>
    </div>
  );
}
