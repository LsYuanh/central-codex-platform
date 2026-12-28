// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { invoke, isTauri } from "@tauri-apps/api/core";

export type NativeContext = { dataDirectory: string; platform: string; runtimeAvailable: false; reason: string };
export const nativeAvailable = isTauri();
export async function nativeCall<T>(
  command: string,
  timeoutMs = 10000,
  args?: Record<string, unknown>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      dispatch<T>(command, args),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject({ code: "OPERATION_TIMEOUT", recoverable: true, diagnosticId: "ui-timeout" }),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

type Envelope<T> = { ok: true; result: T } | { ok: false; code: string };
async function dispatch<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (command === "central_diagnostics_export") return invoke<T>("central_export_report");
  if (
    command === "central_control" ||
    /^central_(people_|service_|relay_|config_save|model_login_(start|poll|cancel)|runtime_update_|diagnostics_read)/.test(
      command,
    )
  ) {
    const body =
      command === "central_control"
        ? args
        : { command: "desktop", payload: { ...args, action: command.slice(8) } };
    const answer = await invoke<Envelope<T>>("central_control", { body });
    if (!answer.ok) throw { code: answer.code };
    return answer.result;
  }
  return invoke<T>(command, args);
}
