// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { useEffect, useState } from "react";
import { Brand, Icon } from "./visual";
import { enroll, identity, login } from "./management.js";
import { codeOf, explain } from "./client";

export function Access({ error, onConnect }: { error: unknown; onConnect: () => void }) {
  const [known, setKnown] = useState(false);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<Awaited<ReturnType<typeof enroll>>>();
  const [message, setMessage] = useState(codeOf(error) === "SESSION_REUSED" ? explain(error) : "");
  const [busy, setBusy] = useState(false);
  const [password, setPassword] = useState("");
  const [remember, setRemember] = useState(true);
  const [remaining, setRemaining] = useState(0);
  useEffect(() => {
    identity()
      .then((id) => setKnown(!!id))
      .catch(() => setMessage("无法读取浏览器密钥，请检查站点权限。"))
      .finally(() => setReady(true));
  }, []);
  useEffect(() => {
    if (!pending) return;
    const until = Date.now() + pending.expiresIn * 1000;
    const timer = setInterval(() => setRemaining(Math.max(0, Math.ceil((until - Date.now()) / 1000))), 1000);
    return () => clearInterval(timer);
  }, [pending]);
  async function apply() {
    setBusy(true);
    setMessage("");
    try {
      const request = await enroll();
      setPending(request);
      setRemaining(request.expiresIn);
      setKnown(true);
    } catch (e) {
      setMessage(explain(e));
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    setBusy(true);
    setMessage("");
    try {
      await login(password, remember);
      setPassword("");
      onConnect();
    } catch (e) {
      setMessage(explain(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="gate">
      <section className="panel login">
        <Brand />
        <h1>{known ? "管理员登录" : "授权此浏览器"}</h1>
        <p>管理入口 · {location.host}</p>
        {!known ? (
          <>
            <p>申请后，在中央机或已授权浏览器的「管理授权」中核对短语。工作设备配对码不能用于管理。</p>
            <button className="btn primary" disabled={busy || !ready} onClick={apply}>
              <Icon name="shield" />
              {busy ? "正在申请…" : "申请管理授权"}
            </button>
          </>
        ) : (
          <>
            {pending && (
              <div className="proof">
                <p>请在受信设备核对以下短语并批准申请</p>
                <strong>{pending.phrase}</strong>
                <small>{remaining > 0 ? "剩余 " + remaining + " 秒" : "申请已过期，请重新申请"}</small>
              </div>
            )}
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <label>
                管理口令
                <input
                  type="password"
                  autoComplete="current-password"
                  required
                  maxLength={256}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                />
              </label>
              <label className="row">
                <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
                记住此浏览器，下次自动登录
              </label>
              <button disabled={busy || !password} className="btn primary">
                {busy ? "处理中…" : remember ? "登录并记住" : "仅此次登录（15 分钟）"}
              </button>
            </form>
            <button
              type="button"
              className="link"
              disabled={busy}
              onClick={() => {
                setKnown(false);
                setPending(undefined);
                setPassword("");
                setMessage("");
              }}
            >
              重新申请设备授权
            </button>
          </>
        )}
        {message && (
          <p className="error" role="alert">
            {message}
          </p>
        )}
      </section>
    </main>
  );
}
