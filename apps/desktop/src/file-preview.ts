// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { errorMessage, UiError, useMessageState } from "./i18n.ts";

import { invoke } from "./native-invoke";
import { isTauri } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
type LocalFile = { deviceId: string; deviceKey?: string; path?: string; version?: string; status?: string };
type FileChunk={data:string;offset:number;done:boolean;transferId?:string;totalBytes?:number;sequence?:number};
const request = <T>(method: string, params: Record<string, unknown> = {}) => invoke<T>("attachment_request", { method, params });

export async function checkLocalFile(file: LocalFile) {
  if (!isTauri()) throw new UiError("请在来源桌面设备查看此文件");
  if (file.status && file.status !== "saved") throw new UiError("文件尚未保存");
  const identity = await request<{deviceId: string; deviceKey: string}>("attachment/identity");
  if (identity.deviceId !== file.deviceId || (file.deviceKey && identity.deviceKey !== file.deviceKey)) throw new UiError("请在来源设备查看此文件");
  if (!file.path || !file.version) throw new UiError("文件尚未保存或缺少版本信息");
  const stat = await request<{version: string}>("file/stat", {path: file.path});
  if (stat.version !== file.version) throw new UiError("文件已变化，请重新提供最新文件");
}
export async function revealLocalFile(file: LocalFile) {
  await checkLocalFile(file);
  await request("file/reveal", {path: file.path});
}

/** Returns a caller-owned object URL. Always close the bounded Agent transfer. */
export async function readFullImage(file: LocalFile, cancelled: () => boolean) {
  await checkLocalFile(file);
  let transferId: string | undefined;
  try {
    if (cancelled()) throw new UiError("图片读取已取消");
    const opened = await request<{transferId: string; totalBytes: number; chunkBytes: number; mimeType: string; version?:string}>("file/read_image", {path: file.path, version: file.version});
    transferId = opened.transferId;
    if(opened.version!==undefined&&opened.version!==file.version)throw new UiError("文件已变化，请重新提供最新文件");
    if (!Number.isSafeInteger(opened.totalBytes) || opened.totalBytes <= 0 || opened.chunkBytes !== 256 * 1024 || !/^image\/[a-z0-9.+-]+$/i.test(opened.mimeType)) throw new UiError("图片预览格式或大小不受支持");
    const parts:BlobPart[]=[];
    for (let offset = 0; offset < opened.totalBytes; offset += opened.chunkBytes) {
      if (cancelled()) throw new UiError("图片读取已取消或超时");
      const chunk:FileChunk = await request<FileChunk>("file/read_chunk", {transferId, offset});
      const raw = atob(chunk.data), expected = Math.min(opened.chunkBytes, opened.totalBytes - offset);
      if (chunk.offset !== offset || raw.length !== expected || chunk.done !== (offset + expected === opened.totalBytes)
        ||chunk.transferId!==undefined&&chunk.transferId!==transferId||chunk.totalBytes!==undefined&&chunk.totalBytes!==opened.totalBytes
        ||chunk.sequence!==undefined&&chunk.sequence!==offset/opened.chunkBytes) throw new UiError("图片内容校验失败");
      const part=new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) part[i] = raw.charCodeAt(i);
      parts.push(part);
    }
    if(opened.version===undefined)await checkLocalFile(file);
    if (cancelled()) throw new UiError("图片读取已取消");
    return URL.createObjectURL(new Blob(parts, {type: opened.mimeType}));
  } finally { if (transferId) await request("file/close_transfer", {transferId}).catch(() => undefined); }
}

export function useFullImage(file?: LocalFile, remoteUrl?: string) {
  const [full, setFull] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useMessageState("");
  const generation = useRef(0), owned = useRef("");
  const returnFocus = useRef<HTMLElement | null>(null);
  const close = useCallback(() => { generation.current++; if (owned.current) URL.revokeObjectURL(owned.current); owned.current = ""; setFull(""); setBusy(false); }, []);
  useEffect(() => { close(); setError(""); return () => { generation.current++; if (owned.current) URL.revokeObjectURL(owned.current); owned.current = ""; }; }, [file?.path, file?.version, file?.deviceId, file?.deviceKey, file?.status, remoteUrl, close]);
  async function open() {
    if (busy) return;
    returnFocus.current = document.activeElement as HTMLElement | null;
    const attempt = ++generation.current;
    setBusy(true); setError("");
    try {
      if (!file && !/^https:\/\//i.test(remoteUrl ?? "")) throw new UiError("图片不可用");
      const url = file ? await readFullImage(file, () => generation.current !== attempt) : remoteUrl!;
      if (generation.current !== attempt) { if (file) URL.revokeObjectURL(url); return; }
      if (owned.current) URL.revokeObjectURL(owned.current);
      owned.current = file ? url : ""; setFull(url);
    } catch (reason) { if (generation.current === attempt) setError(errorMessage(reason)); }
    finally { if (generation.current === attempt) setBusy(false); }
  }
  return {full, busy, error, open, close, returnFocus: returnFocus.current};
}
