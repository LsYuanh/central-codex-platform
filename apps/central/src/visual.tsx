// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
const icons = {
  home: "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  alert: "M12 3 2 20h20L12 3z M12 9v4m0 3v.3",
  server: "M3 4h18v6H3z M3 14h18v6H3z M6 7h.5M6 17h.5",
  pulse: "M2 12h5l3-9 4 18 3-9h5",
  users: "M15 21v-2a6 5 0 0 0-12 0v2 M13 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M17 4q6 3 0 6 M17 14q5 1 4 7",
  device: "M3 4h18v13H3z M12 17v4M8 21h8",
  chip: "M5 5h14v14H5z M9 9h6v6H9z M9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3",
  box: "M12 2 3 7v10l9 5 9-5V7z M3 7l9 5 9-5 M12 12v10 M7.5 4.5l9 5",
  globe: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M2 12h20 M12 2q-9 10 0 20 9-10 0-20",
  list: "M8 5h13M8 12h13M8 19h13 M3 5h.5M3 12h.5M3 19h.5",
  log: "M5 3h14v18H5z M9 7h6m-6 5h6m-6 5h4",
  db: "M4 6a8 3.5 0 1 0 16 0 8 3.5 0 1 0-16 0v12a8 3.5 0 0 0 16 0V6 M4 12a8 3.5 0 0 0 16 0",
  up: "M12 17V3m-6 6 6-6 6 6 M4 16v5h16v-5",
  shield: "M12 2 4 5v7q0 6 8 10 8-4 8-10V5z M8 12l3 3 5-6",
  settings: "M3 6h5m4 0h9M3 12h11m4 0h3M3 18h4m4 0h10 M8 4h4v4H8z M14 10h4v4h-4z M7 16h4v4H7z",
  menu: "M3 4h18v16H3z M9 4v16",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6",
  moon: "M20 14A9 9 0 0 1 10 3a9 9 0 1 0 10 11z",
  sun: "M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1",
  bell: "M4 17h16l-2-4V9A6 6 0 1 0 6 9v4z M10 20q2 3 4 0 M12 2v1",
  down: "M6 9l6 6 6-6",
  right: "M9 6l6 6-6 6",
  arrow: "M4 12h16m-6-6 6 6-6 6",
  check: "M4 12l5 5L20 6",
  close: "M5 5l14 14M19 5 5 19",
  play: "M6 4v16l14-8z",
  stop: "M5 5h14v14H5z",
  refresh: "M4 10a8 8 0 1 1 2 8 M4 4v6h6",
  clock: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M12 6v6l4 2",
  chart: "M4 3v17h17 M8 15v-4m5 4V6m5 9v-6",
  plus: "M12 5v14M5 12h14",
};
export type Glyph = keyof typeof icons;
export function Icon({ name, size = 17 }: { name: Glyph; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icons[name]} />
    </svg>
  );
}
export function Brand() {
  return (
    <div className="brand">
      <svg width="33" height="33" viewBox="0 0 64 64" aria-hidden="true">
        <rect width="64" height="64" rx="15" fill="#2E63E7" />
        <path fill="white" d="M14 41 30 18v23z M50 41 34 18v23z M13 45h38q-3 7-8 7H21q-5 0-8-7" />
      </svg>
      <strong>远舟</strong>
      <span>中央管理</span>
    </div>
  );
}
export const groups = [
  ["工作台", ["home", "运行总览"], ["alert", "告警中心"]],
  ["运行管理", ["server", "服务管理"], ["chip", "Worker 与任务"], ["chart", "资源监控"]],
  ["接入管理", ["users", "用户与设备"], ["box", "模型接入"], ["globe", "网络与证书"]],
  ["运维中心", ["log", "日志与审计"], ["up", "版本更新"], ["db", "备份与恢复"]],
  ["系统", ["shield", "管理授权"], ["settings", "系统设置"]],
] as const;
type Entry = Exclude<(typeof groups)[number][number], string>;
export const pages = groups.flatMap<Entry>(([, ...items]) => items);
export type Page = (typeof pages)[number][0];
export const pageName = (key: Page) => pages.find(([id]) => id === key)![1];
export function go(id: Page) {
  location.hash = id;
}
