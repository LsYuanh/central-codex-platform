// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { nativeAvailable, nativeCall } from "./native";
import * as web from "./management.js";
import {
  readServiceMetrics,
  serviceMessage,
  type ServiceMetrics,
  type ServiceSnapshot,
} from "./service-client";

export type Device = {
  deviceId: string;
  phrase: string | null;
  createdAt: number;
  state: "trusted" | "approved" | "pending";
};
export type Audit = {
  seq: number;
  at: number;
  actor: string;
  action: string;
  result: string;
  target: string;
};
export type Operation = {
  requestId: string;
  operationId: string;
  action: string;
  state: string;
  code?: string;
};
export type HostSample = {
  tree?: { instance: string; count: number; cpu: number | null; bytes: number } | null;
  at: number;
  cpu: number | null;
  cores: number;
  memory: number | null;
  freeBytes: number | null;
  network: number | null;
  totalBytes: number;
};
export type Ops = {
  maintenance: boolean;
  idle: boolean;
  clients: number;
  requests: number;
  failures: number;
  streams: number;
  firstP95: number | null;
  endP95: number | null;
  workerFailures: number;
  workerFault: string | null;
};
export type Incident = {
  id: string;
  code: string;
  severity: number;
  first: number;
  last: number;
  occurrences: number;
  ack: string | null;
  acknowledged: number | null;
  resolved: number | null;
  evidence: {
    state: string;
    instance: string | null;
    generation: number;
    failure: string | null;
    age: number | null;
    operations: Ops | null;
    workload: ServiceMetrics["workload"];
    host: HostSample | null;
    checks: { certificateExpiry?: number; certificateError?: string; renewal?: string } | null;
    recovery: string | null;
  };
};
type Snapshot = {
  monitor?: {
    sequence: number;
    degraded: boolean;
    host: HostSample | null;
    alerts: Incident[];
    dependencies: Incident["evidence"]["checks"];
    recovery: {
      enabled: boolean;
      due: number | null;
      locked: boolean;
      reason: string;
      attempts: number;
      maintenance: number | null;
    };
  };
  operations?: Ops;
  managementGeneration: string;
  business: ServiceSnapshot["state"];
  cleanupVerified: boolean;
  instanceId: string | null;
  failureCode: string | null;
  deviceId: string;
  sampledAt: number;
  sampledAtMs: number;
  metrics: ServiceMetrics | null;
};
type Capabilities = {
  version: number;
  managementGeneration: string;
  serviceInstance: string | null;
  ownerEnabled: boolean;
  httpsListening: boolean;
  accountId?: string;
  profilePinned?: boolean;
  canInitializeOwner?: boolean;
  candidate?: { version: string; id: string } | null;
  management: { startProfile: string | null; stop: boolean };
  setup: {
    configRevision: number | null;
    configError: string | null;
    needsAdmin: boolean | null;
    candidateStartAvailable: boolean;
    relay: string | null;
    updates: { state: string; currentVersion: string; latestVersion: string | null; code: string | null };
  };
};
export type Dashboard = {
  snap: Snapshot;
  caps: Capabilities;
  devices: Device[];
  audit: Audit[];
  received: number;
};

interface ManagementClient {
  read(path: string): Promise<unknown>;
  change(path: string, body: unknown): Promise<unknown>;
}
const ipc: ManagementClient = {
  read: (path) => nativeCall("central_control", 10000, { command: "management", method: "GET", path }),
  change: (path, body) =>
    nativeCall("central_control", path === "/checks" ? 60000 : 15000, {
      command: "management",
      method: "POST",
      path,
      body,
    }),
};
export const client: ManagementClient = nativeAvailable ? ipc : web;
export const key = ["management", "dashboard"];
export const codeOf = (e: unknown) => String((e as { code?: string })?.code || "CONNECTION_FAILED");
export const signedOut = (e: unknown) =>
  ["ENROLLMENT_REQUIRED", "AUTH_REQUIRED", "SESSION_REUSED", "OWNER_UNAVAILABLE"].includes(codeOf(e));
export const labels: Record<Snapshot["business"], string> = {
  running: "运行中",
  failed: "启动或运行失败",
  starting: "正在启动",
  stopped: "业务已停止",
  stopping: "正在停止",
};
export const time = (at: number) => new Date(at * 1000).toLocaleTimeString("zh-CN", { hour12: false });
const errors: Record<string, string> = {
  PASSWORD_POLICY: "口令至少 12 个字符，最多 256 字节。",
  OWNER_STATE_CONFLICT: "所有者已存在，请刷新后核对。",
  UPDATE_CANDIDATE_CHANGED: "候选包已变化，请重新检查版本。",
  SERVICE_UPDATE_BUSY: "仍有任务，未切换版本。请核对空闲状态。",
  AUTH_REQUIRED: "设备尚未获批、授权已撤销或口令不正确。请核对申请和管理口令。",
  ENROLLMENT_REQUIRED: "请先申请管理授权。",
  OWNER_UNAVAILABLE: "请由中央机管理员初始化或恢复管理所有者。",
  MANAGEMENT_IPC_UNAVAILABLE: "无法连接本机管理服务。请检查服务进程、资料目录和系统身份。",
  CONNECTION_FAILED: "无法读取管理服务，请检查内网连接及证书后重试。",
  ENROLLMENT_INVALID: "申请已过期或已处理，请刷新授权列表。",
  SESSION_REUSED: "凭据复用，已终止会话。请重新登录。",
  SECURE_BROWSER_REQUIRED: "请使用支持 Web Crypto 和 Web Locks 的浏览器。",
  KEY_STORE_UNAVAILABLE: "无法访问浏览器安全存储。",
  RATE_LIMITED: "请求过于频繁，请一分钟后重试。",
  PROFILE_UNAVAILABLE: "请先在本机选择中央专用模型账号。",
  MANAGEMENT_DEDICATED_ACCOUNT_REQUIRED: "此账号不能独立续期，请在本机完成中央专用登录。",
  MANAGEMENT_GENERATION_CHANGED: "管理服务已重启，请刷新后重新核对。",
  SERVICE_INSTANCE_MISMATCH: "业务实例已变化，请重新检查状态。",
  CONFIG_INVALID: "请在本机完成数据目录、证书和运行包配置。",
  ADMIN_AUTH_REQUIRED: "请在本机首次启动时建立平台管理员。",
  OPERATION_UNKNOWN: "尚未找到原请求。请核对服务状态和审计，避免重复提交。",
  DISK_RESERVE_REQUIRED: "请确认管理资料卷至少有 5 GiB 可用空间，等待有效采样后再切换。",
  SERVICE_PROCESS_CRASH: "运行中的网关异常退出，请查看恢复记录。",
  RECOVERY_LOCKED: "自动恢复已锁定，请先在服务管理核对故障并手动解除。",
  RECOVERY_STATE_CHANGED: "恢复状态已变化，请刷新后核对。",
  ALERT_CHANGED: "事项已由他人接手或已经恢复，请刷新。",
  MAINTENANCE_UNAVAILABLE: "运行包尚未支持维护或缺少有效样本。",
  MAINTENANCE_UNCONFIRMED: "网关未确认维护变更，请重新读取准入状态。",
  OPERATION_BUSY: "另一项操作尚未完成，请稍后核对。",
  OPERATION_TIMEOUT: "请求超时，请核对原操作。",
  MANAGEMENT_REQUEST_INVALID: "管理接口或请求版本不匹配，请检查版本。",
  OWNER_RESTARTED: "管理服务已重启，请核对原操作和业务进程。",
  VERIFY_TIMEOUT: "尚无完成证据，请检查业务实例。",
};
export function explain(e: unknown) {
  const code = typeof e === "string" ? e : codeOf(e);
  return (errors[code] || serviceMessage({ code })) + " · " + code;
}
export async function sample(): Promise<Dashboard> {
  const received = Date.now();
  const snap = (await client.read("/snapshot")) as Snapshot;
  const [caps, devices, audit] = await Promise.all([
    client.read("/capabilities") as Promise<Capabilities>,
    client.read("/admin-devices") as Promise<Device[]>,
    client.read("/audit") as Promise<Audit[]>,
  ]);
  if (
    !snap?.managementGeneration ||
    !Object.hasOwn(labels, snap.business) ||
    !Number.isSafeInteger(snap.sampledAtMs) ||
    caps?.version !== 1 ||
    !caps.setup ||
    !caps.management ||
    !Array.isArray(devices) ||
    !Array.isArray(audit)
  )
    throw { code: "MANAGEMENT_REQUEST_INVALID" };
  if (
    caps.managementGeneration !== snap.managementGeneration ||
    (!snap.cleanupVerified && caps.serviceInstance !== snap.instanceId)
  )
    throw { code: "MANAGEMENT_GENERATION_CHANGED" };
  if (snap.metrics) {
    snap.operations = (snap.metrics as ServiceMetrics & { operations?: Ops }).operations;
    snap.metrics = readServiceMetrics(snap.metrics);
  }
  return { snap, caps, devices, audit, received };
}
