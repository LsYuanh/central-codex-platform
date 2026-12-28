// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { client, explain, labels, type Dashboard, type Device, type Operation } from "./client";
import { nativeAvailable, nativeCall } from "./native";
import { states, type Readings } from "./Overview";
import { peopleStatus, peopleMessage } from "./people-client";
import { Icon, go } from "./visual";

export function Modal({ title, close, children }: { title: string; close: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-labelledby="modal-heading"
    >
      <div className="between">
        <h2 id="modal-heading">{title}</h2>
        <button className="icon" aria-label="关闭" onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      <div className="body">{children}</div>
    </dialog>
  );
}

function PlatformGrant({ device, data, done }: { device: Device; data: Dashboard; done: () => void }) {
  const [busy, set] = useState(false),
    [error, fail] = useState("");
  const q = useQuery({
    queryKey: ["grant", device.deviceId, data.snap.instanceId],
    queryFn: peopleStatus,
    enabled: !device.platform && !!data.caps.gateway?.platformAdministration,
    staleTime: 0,
    retry: false,
  });
  const admin = q.data?.admin;
  async function submit() {
    set(true);
    fail("");
    try {
      await client.change(
        "/local/platform",
        device.platform
          ? { deviceId: device.deviceId, remove: true }
          : { deviceId: device.deviceId, instanceId: data.snap.instanceId, adminId: admin?.id },
      );
      done();
    } catch (e) {
      fail(explain(e));
    } finally {
      set(false);
    }
  }
  return (
    <div className="detail stack">
      <b>平台用户管理</b>
      <p>
        {device.platform
          ? "解除关联会保留此浏览器的运维权限。"
          : admin
            ? "将允许此浏览器以 " +
              admin.username +
              " 的权限管理用户、发码和撤销设备。停用该管理员会撤销浏览器授权。"
            : "需运行支持关联的业务包，并先在「用户与设备」登录平台管理员。"}
      </p>
      {q.error && <p role="alert">{peopleMessage(q.error)}</p>}
      {error && <p role="alert">{error}</p>}
      <button
        className="btn"
        disabled={
          busy ||
          (!device.platform && (!admin || q.data?.instanceId !== data.snap.instanceId || q.isFetching))
        }
        onClick={submit}
      >
        {device.platform ? "解除平台关联" : "确认关联平台管理员"}
      </button>
    </div>
  );
}

export function Devices({ data, reload }: { data: Dashboard; reload: () => void }) {
  const [target, set] = useState<Device>(),
    [busy, work] = useState(false),
    [error, fail] = useState("");
  const [phrase, type] = useState("");
  async function act(decision: "approve" | "reject" | "revoke") {
    if (!target) return;
    work(true);
    fail("");
    try {
      if (decision === "revoke") await client.change("/admin-devices/" + target.deviceId + "/revoke", {});
      else
        await client.change("/enrollments/" + target.deviceId + "/decision", {
          approve: decision === "approve",
          phrase: decision === "approve" ? phrase.trim().toUpperCase() : target.phrase,
        });
      set(undefined);
      reload();
    } catch (e) {
      fail(explain(e));
    } finally {
      work(false);
    }
  }
  return (
    <>
      {nativeAvailable && data.caps.canInitializeOwner && <OwnerSetup reload={reload} />}
      <section className="panel pad">
        <div className="between">
          <h2>受信浏览器与申请</h2>
          <span className="pill info">{data.devices.length} / 32</span>
        </div>
        <p className="mt">仅批准已向你出示核对短语的浏览器。管理授权独立于工作设备配对。</p>
        {data.devices.map((d) => (
          <div className="listbtn wrap" key={d.deviceId}>
            <span className="tile">
              <Icon name="device" />
            </span>
            <div className="grow">
              <b>
                浏览器 · {d.deviceId.slice(0, 8)} {d.deviceId === data.snap.deviceId ? "（当前）" : ""}
              </b>
              <small>
                {d.platform ? "已关联平台管理员 · " : ""}申请于{" "}
                {new Date(d.createdAt * 1000).toLocaleString()}
              </small>
            </div>
            <span className={"tag " + (d.state === "trusted" ? "good" : "warning")}>
              {d.state === "trusted" ? "已授权" : d.state === "pending" ? "待审批" : "等待首次登录"}
            </span>
            <button
              className="btn"
              onClick={() => {
                set(d);
                type("");
                fail("");
              }}
            >
              {d.state === "pending" ? "核对申请" : "查看授权"}
            </button>
          </div>
        ))}
        {!data.devices.length && (
          <div className="empty">暂无设备。请在目标浏览器打开独立管理域名并申请授权。</div>
        )}
      </section>
      <section className="panel pad">
        <h2>应急恢复</h2>
        <p className="mt">
          丢失所有受信设备时，请由中央机服务账号在维护窗口停服并重建管理身份。重置将使所有浏览器授权失效，业务配对保持不变。
        </p>
      </section>
      {target && (
        <Modal
          title={target.state === "pending" ? "核对授权申请" : "管理设备授权"}
          close={() => set(undefined)}
        >
          <p>浏览器 ID · {target.deviceId}</p>
          {target.state === "pending" ? (
            <>
              <p>批准后还需管理口令和设备密钥。申请有效期为 5 分钟。</p>
              <label>
                请输入申请人出示的核对短语
                <input
                  type="text"
                  autoComplete="off"
                  placeholder="XXXX-XXXX-XXXX"
                  value={phrase}
                  onChange={(e) => type(e.target.value)}
                />
              </label>
              <div className="foot">
                <button className="btn" disabled={busy} onClick={() => act("reject")}>
                  拒绝申请
                </button>
                <button
                  className="btn primary"
                  disabled={busy || !phrase.trim()}
                  onClick={() => act("approve")}
                >
                  批准授权
                </button>
              </div>
            </>
          ) : (
            <>
              {nativeAvailable && target.state === "trusted" && (
                <PlatformGrant
                  device={target}
                  data={data}
                  done={() => {
                    set(undefined);
                    reload();
                  }}
                />
              )}
              <p>撤销将终止该浏览器的会话。再次使用时需重新申请。不会关闭中央服务。</p>
              <div className="foot">
                <button className="btn danger" disabled={busy} onClick={() => act("revoke")}>
                  撤销授权
                </button>
              </div>
            </>
          )}
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
        </Modal>
      )}
    </>
  );
}

export function Lifecycle({
  data,
  readings: r,
  close,
  reload,
  submitted,
}: {
  data: Dashboard;
  readings: Readings;
  close: () => void;
  reload: () => void;
  submitted: (id: string) => void;
}) {
  // Freeze the confirmation target even when background queries detect a restart.
  const [previous] = useState(data);
  const { snap: s, caps: c } = previous;
  const stop = s.business === "running";
  const init = !stop && c.setup.needsAdmin && nativeAvailable && !!c.setup.configRevision;
  const [username, user] = useState(""),
    [password, pass] = useState(""),
    [busy, start] = useState(false),
    [error, fail] = useState("");
  const check = useQuery({
    queryKey: ["preflight", s.managementGeneration, c.setup.configRevision, c.accountId],
    queryFn: () => client.change("/checks", {}) as Promise<{ configRevision: number; owner: string }>,
    enabled: !stop && !init,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  const changed =
    data.snap.managementGeneration !== s.managementGeneration ||
    data.snap.instanceId !== s.instanceId ||
    data.caps.setup.configRevision !== c.setup.configRevision ||
    data.caps.accountId !== c.accountId ||
    data.snap.business !== s.business;
  const allow =
    !changed &&
    !r.expired &&
    (stop
      ? c.management.stop && !r.stale
      : init
        ? !!c.management.startProfile && !!username && password.length >= 12
        : check.isSuccess &&
          check.data.configRevision === c.setup.configRevision &&
          check.data.owner === s.managementGeneration);
  async function submit() {
    if (!allow || busy) return;
    const requestId = crypto.randomUUID();
    const base = { requestId, managementGeneration: s.managementGeneration };
    start(true);
    fail("");
    try {
      sessionStorage.setItem("central.request." + s.deviceId, requestId);
    } catch {
      /* private browser */
    }
    try {
      if (init)
        await nativeCall("central_control", 65000, {
          command: "initialize",
          body: { ...base, username, password, expectedRevision: c.setup.configRevision },
        });
      else if (stop) await client.change("/service/stop", { ...base, expectedServiceInstance: s.instanceId });
      else
        await client.change("/service/start", {
          ...base,
          profileId: c.management.startProfile,
          expectedRevision: c.setup.configRevision,
          expectedServiceInstance: null,
        });
      submitted(requestId);
      reload();
      close();
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (
        !code ||
        typeof code !== "string" ||
        ["OPERATION_TIMEOUT", "MANAGEMENT_IPC_UNAVAILABLE"].includes(code)
      ) {
        submitted(requestId);
        close();
      } else {
        try {
          sessionStorage.removeItem("central.request." + s.deviceId);
        } catch {
          /* private browser */
        }
        fail(explain(e));
      }
    } finally {
      start(false);
    }
  }
  return (
    <Modal
      title={stop ? "确认停止业务服务" : init ? "建立平台管理员并首次启动" : "确认启动业务服务"}
      close={() => {
        if (!busy) close();
      }}
    >
      <p>
        目标 · {s.instanceId || "中央网关"}　{labels[s.business]} · 配置{" "}
        {c.setup.configRevision ? "v" + c.setup.configRevision : "未保存"}
      </p>
      {stop ? (
        <>
          <p>
            在线设备 {r.metrics?.onlineDevices ?? "未知"} · 活跃任务 {r.metrics?.activeTurns ?? "未知"} · 排队{" "}
            {r.metrics?.workload?.queuedRequests ?? "未知"}
          </p>
          <p>
            只允许空闲停服，网关将再次核对任务。停止后客户端断开，管理服务保持在线。需人工重新启动，耗时取决于进程清理。
          </p>
          {(!c.management.stop || r.stale) && (
            <p className="error">当前运行包不支持安全停止或缺少有效统计。</p>
          )}
        </>
      ) : (
        <>
          <p>
            按已保存配置启动网关，配对设备可以重新连接。此操作不会重放历史任务。需要撤回时可在空闲后停止服务。
          </p>
          {init ? (
            <>
              <p>首次启动需另设业务平台管理员，管理端登录口令不会复用。</p>
              <label>
                平台管理员账号
                <input type="text" value={username} maxLength={64} onChange={(e) => user(e.target.value)} />
              </label>
              <label>
                平台密码（至少 12 个字符）
                <input
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  maxLength={256}
                  onChange={(e) => pass(e.target.value)}
                />
              </label>
              {!c.management.startProfile && <p>请先选择中央专用模型账号。</p>}
            </>
          ) : check.isPending ? (
            <p role="status">正在核对专用账号和业务配置…</p>
          ) : check.isError ? (
            <p className="error" role="alert">
              {explain(check.error)}
            </p>
          ) : (
            <p>本机预检通过，实际可用性以启动后的握手为准。</p>
          )}
        </>
      )}
      {(changed || r.expired) && <p role="alert">状态已变化，请关闭并重新核对。</p>}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <div className="foot">
        <button className="btn" disabled={busy} onClick={close}>
          取消
        </button>
        {!stop && !init && check.isError && (
          <button
            className="btn"
            onClick={() => {
              close();
              go("server");
            }}
          >
            查看启动条件
          </button>
        )}
        <button className={"btn " + (stop ? "danger" : "primary")} disabled={!allow || busy} onClick={submit}>
          {busy ? "提交中…" : stop ? "确认停止" : "确认启动"}
        </button>
      </div>
    </Modal>
  );
}

export function Receipt({ id, done, reload }: { id: string; done: () => void; reload: () => void }) {
  const [since] = useState(Date.now);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    const timeout = setTimeout(() => setExpired(true), 125000);
    return () => clearTimeout(timeout);
  }, []);
  const q = useQuery({
    queryKey: ["op", id],
    queryFn: () => client.read("/operations/by-request/" + id) as Promise<Operation>,
    retry: false,
    refetchInterval: (q) =>
      Date.now() - since < 125000 && ["waiting", "running"].includes(q.state.data?.state || "")
        ? 1500
        : false,
  });
  const state = q.data?.state;
  useEffect(() => {
    if (state && !["running", "waiting"].includes(state)) reload();
  }, [state]);
  return (
    <div
      className={"banner " + (q.error || q.data?.code ? "warning" : state === "succeeded" ? "good" : "info")}
      role="status"
    >
      <div className="grow">
        <b>
          {q.error
            ? "操作结果未知"
            : expired && ["running", "waiting"].includes(state || "")
              ? "等待超时，请核对原操作"
              : state
                ? states[state] || state
                : "核对操作中…"}
        </b>
        <p>
          {q.error ? explain(q.error) : q.data?.code ? explain(q.data.code) : ""} 请求 ID · {id}
        </p>
      </div>
      <button className="btn" onClick={() => q.refetch()}>
        核对原操作
      </button>
      <button className="icon" aria-label="收起操作结果" onClick={done}>
        <Icon name="close" />
      </button>
    </div>
  );
}

function OwnerSetup({ reload }: { reload: () => void }) {
  const [first, setFirst] = useState(""),
    [second, setSecond] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function create() {
    if (first !== second) {
      setError("两次输入的口令不一致。");
      return;
    }
    setBusy(true);
    setError("");
    try {
      await client.change("/local/owner", { password: first });
      setFirst("");
      setSecond("");
      reload();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form
      className="panel pad stack"
      onSubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <h2>建立管理所有者</h2>
      <p>使用当前系统身份创建独立的管理口令。此口令只用于获批浏览器首次登录或退出后重新登录。</p>
      <label>
        管理口令（至少 12 个字符）
        <input
          required
          minLength={12}
          maxLength={256}
          type="password"
          autoComplete="new-password"
          value={first}
          onChange={(e) => setFirst(e.target.value)}
        />
      </label>
      <label>
        确认管理口令
        <input
          required
          type="password"
          autoComplete="new-password"
          value={second}
          onChange={(e) => setSecond(e.target.value)}
        />
      </label>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <button className="btn primary" disabled={busy}>
        建立管理所有者
      </button>
    </form>
  );
}

export function Activate({
  data,
  readings,
  submitted,
}: {
  data: Dashboard;
  readings: Readings;
  submitted: (id: string) => void;
}) {
  const [frozen, show] = useState<Dashboard>(),
    [error, fail] = useState(""),
    [busy, work] = useState(false);
  const target = frozen?.caps.candidate;
  const ready =
    data.snap.business === "running" &&
    data.caps.management.stop &&
    !readings.stale &&
    !readings.expired &&
    data.caps.backups?.configured &&
    data.snap.operations?.idle &&
    data.snap.operations.maintenance &&
    readings.metrics?.workload?.storageHealthy === true;
  async function apply() {
    if (!frozen || !target || busy) return;
    const requestId = crypto.randomUUID();
    work(true);
    fail("");
    try {
      await client.change("/local/activate", {
        requestId,
        managementGeneration: frozen.snap.managementGeneration,
        expectedServiceInstance: frozen.snap.instanceId,
        target: target.id,
      });
      submitted(requestId);
      show(undefined);
    } catch (e) {
      fail(explain(e));
      submitted(requestId);
    } finally {
      work(false);
    }
  }
  return (
    <section className="panel pad">
      <h2>
        {data.caps.candidate?.rollback ? "已授权兼容回退" : "已校验候选版本"} · {data.caps.candidate?.version}
      </h2>
      <p className="mt">
        请先配置快照目标，再到服务管理暂停准入，等待网关确认空闲。切换前将创建并回读加密快照。
      </p>
      <button className="btn mt" disabled={!ready} onClick={() => show(data)}>
        核对切换影响
      </button>
      {frozen && target && (
        <Modal
          title={"切换至 " + target.version}
          close={() => {
            if (!busy) show(undefined);
          }}
        >
          <p>实例 · {frozen.snap.instanceId}</p>
          <p>
            在线设备 {readings.metrics?.onlineDevices ?? "未知"} · 活跃任务{" "}
            {readings.metrics?.activeTurns ?? "未知"}
            。仅在网关确认空闲后断开连接，重启耗时取决于备份和启动验证。
          </p>
          {target.rollback && (
            <p>仅回退到签名指定的上一程序包，保留最新业务数据。验证失败时使用本次停服检查点恢复。</p>
          )}
          <p>开放新连接前验证失败会尝试回退。开放后不会自动覆盖新数据。</p>
          {error && (
            <p role="alert" className="error">
              {error}
            </p>
          )}
          <button
            className="btn primary"
            disabled={!ready || busy || !!error || data.snap.instanceId !== frozen.snap.instanceId}
            onClick={apply}
          >
            {target.rollback ? "确认兼容回退" : "确认切换受信版本"}
          </button>
        </Modal>
      )}
    </section>
  );
}
