// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
export type Session = {
  sessionId:string; generation:number; browser:string; profile:string; paused:boolean;
  visible:boolean; sourceUrl?:string; blockedUrl?:string;
};
export type ElementRef = {
  ref:string; label:string; tag:string; href?:string; submit:boolean;
  manual:boolean; disabled:boolean; editable:boolean;
};
export type Readout = {
  title:string; text:string; sensitive:boolean; elements:ElementRef[];
  more:boolean; offset:number; nextOffset:number;
};
export type Retrieval = {
  title?:string; text?:string; sourceUrl:string; status:number; retrievedAt:number; partial?:boolean;
  offset?:number; nextOffset?:number; more?:boolean; redirectTo?:string; needsConfirmation?:boolean;
  sources?:{title:string;url:string}[]; path?:string; bytes?:number;
};
export type Mark = {x:number;y:number;width:number;height:number;label:string};
export type Capture = {
  id:string;version:number;dataBase64:string;width:number;height:number;marks:Mark[];
};
export type Action = {action:string;description:string;params:Record<string,unknown>;target?:Session};

// Refuse credential-bearing browser requests locally before the RPC boundary.
export function pageUrl(value:string):string {
  let url:URL;
  try { url=new URL(value); } catch { throw Error("BROWSER_HTTP_URL_REQUIRED"); }
  if (!["http:","https:"].includes(url.protocol)) throw Error("BROWSER_HTTP_URL_REQUIRED");
  const sensitive=/^(code|key|sid|session|session[_-]?id|state|jwt|ticket|sig|signature|access[_-]?key|nonce|assertion|samlresponse)$|token|auth|password|credential|secret|api[_-]?key/i;
  const fragmentKeys = url.hash.slice(1).split("?").flatMap(part => [...new URLSearchParams(part).keys()]);
  if (url.username || url.password || [...url.searchParams.keys()].some(key=>sensitive.test(key))
    || (url.hash.includes("=") && fragmentKeys.some(key=>sensitive.test(key)))) throw Error("BROWSER_MANUAL_LOGIN_REQUIRED");
  return url.toString();
}

export function readSession(value:unknown):Session {
  const item=value as Session;
  if (typeof item?.sessionId!=="string" || !item.sessionId || !Number.isSafeInteger(item.generation)
    || typeof item.profile!=="string" || typeof item.browser!=="string" || typeof item.paused!=="boolean") throw Error("BROWSER_INVALID_RESULT");
  return item;
}

export function errorLabel(error:unknown,english:boolean):string {
  const descriptions:Record<string,[string,string]>={
    BROWSER_MANUAL_LOGIN_REQUIRED:["请在设备上的隔离浏览器中手动登录或处理敏感字段。","Use the isolated browser on the device for sign-in or sensitive fields."],
    BROWSER_HTTP_URL_REQUIRED:["请输入完整的 HTTP 或 HTTPS 地址。","Enter an HTTP or HTTPS URL."],
    BROWSER_NO_HISTORY:["没有可用的历史页面。","No history entry is available."],
    BROWSER_PROFILE_ACTIVE:["该浏览器资料正在使用。请切换到已有会话或选择其他资料。","This profile is in use. Select its open session or use another profile."],
    BROWSER_STALE_PAGE:["页面已变化，请刷新会话并重新检查页面。","The page changed. Refresh the sessions and inspect it again."],
    BROWSER_STALE_ELEMENT:["元素已经变化，请重新检查页面。","The element changed. Inspect the page again."],
    BROWSER_ELEMENT_COVERED:["元素当前不可见，请滚动或使用手动接管。","The element is obscured. Scroll or take over manually."],
    BROWSER_TARGET_GONE:["原浏览器或标签页已关闭，请刷新会话。","The browser or tab was closed. Refresh the sessions."],
    BROWSER_TAKEOVER_ACTIVE:["浏览器已切换到人工接管。","The browser is under manual control."],
    BROWSER_STALE_CAPTURE:["截图版本已变化，请重新截图。","The screenshot changed. Capture it again."],
    BROWSER_NETWORK_FAILED:["设备网络请求失败，请检查地址、连接和证书。","The device request failed. Check the address, connection and certificate."],
    BROWSER_BINARY_DOWNLOAD_REQUIRED:["此内容需要下载到设备后查看。","Download this file to the device to inspect it."],
    BROWSER_DESTINATION_EXISTS:["目标文件已存在，请指定新文件。","The destination exists. Choose a new file."],
    BROWSER_BUSY:["本次操作尚未执行，请等待上次操作结束。","Wait for the previous action to finish."],
    BROWSER_PAGE_UNAVAILABLE:["页面未完成绘制，请检查窗口和网络后重新加载。","The page did not finish rendering. Check its window and network before reloading."],
    BROWSER_NOT_INSTALLED:["未检测到支持的本机浏览器。仍可使用下方的网络请求。","No supported browser was found on this device. Device network requests are still available below."],
    BROWSER_NAVIGATION_DENIED:["跳转未获确认或加载失败。请核对来源与地址。","Navigation was not approved or failed to load. Check the source and address."],
  };
  const code=String(error).match(/BROWSER_[A-Z_0-9]+/)?.[0];
  const fallback=english?"Result unconfirmed. Check the browser or saved file before retrying.":"结果待核对。请先检查浏览器或已保存文件，再决定是否重试。";
  return (code && descriptions[code]?.[english?1:0]) || (code ? fallback+" "+code : fallback);
}
