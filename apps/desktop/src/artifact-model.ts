// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
export type Translate=(zh:string,en:string)=>string;
export type FileVersion={
  path:string;name:string;exists:boolean;version:string;sha256?:string;bytes?:number;
};
export type Artifact={
  artifactId:string;revision:string;head:string;revisions:number;
  name:string;format:string;bytes:number;sha256:string;createdAt:number;
  editable:"text"|"replace"|"cell"|"pages"|"external";
  origin:{kind:string;path?:string;name?:string;version?:string;sha256?:string;
    parent?:string;revision?:string;startSection?:number;endSection?:number;sheet?:number;
    cell?:string;count?:number;unreadSections?:number[];ocrSections?:{section:number;language:string}[];restored?:string};
  saved?:FileVersion;exports:number;
};
export type Listing={rows:Artifact[];snapshot:string;total:number;nextOffset?:number|null};
export type Page={
  ocrLanguages?:string[];
  ocr?:{engine:string;language:string;text:string};
  artifact:Artifact;revision:string;content?:string;offset?:number;nextOffset?:number;contentBytes?:number;
  section:number;sections:number;title?:string;scanned?:boolean;hidden?:boolean;truncated?:boolean;
  representation?:string;sectionKind:"page"|"slide"|"section"|"worksheet"|"file";
  preview?:{mime:string;data:string;width:number;height:number};
};
export type Prompt={title:string;description:string;detail:string;accept:string;task:()=>Promise<void>};
export const pin=(item:Artifact)=>({artifactId:item.artifactId,revision:item.revision});
export const identity=(item:FileVersion)=>({path:item.path,version:item.version,sha256:item.sha256});
export const tag=(value?:string)=>value?.slice(0,8)??"—";
export function size(bytes:number){
  return bytes<1024?bytes+" B":(bytes<1024*1024?(bytes/1024).toFixed(1)+" KiB":(bytes/1024/1024).toFixed(2)+" MiB");
}
export function sectionName(kind:Page["sectionKind"],tr:Translate){
  return kind==="page"?tr("页","Page"):kind==="worksheet"?tr("工作表","Sheet"):kind==="slide"?tr("幻灯片","Slide"):
    kind==="section"?tr("节","Section"):tr("文件","File");
}
export function source(item:Artifact,tr:Translate){
  const row=item.origin;
  switch(row.kind){
    case "created":return tr("在本机生成","Generated on device");
    case "import":return tr("本机快照","Local snapshot")+" · "+row.path+" · "+row.version;
    case "restore":return tr("从历史版本恢复","Restored from")+" "+tag(row.restored);
    case "extract":return row.name+" · "+tag(row.revision)+" · "+row.startSection+"–"+row.endSection;
    case "pages":return tr("保留页码","Pages retained")+" "+row.startSection+"–"+row.endSection;
    case "replace":return tr("已替换","Replaced")+" × "+row.count;
    case "cell":return tr("工作表","Sheet")+" "+row.sheet+" · "+row.cell;
    default:return tr("编辑生成","Edited");
  }
}
const errors:Record<string,[string,string]>={
  OCR_UNAVAILABLE:["设备不支持本机文字识别。请检查语言包后刷新。","Local OCR unavailable. Check the language pack and refresh."],
  OCR_LANGUAGE_UNAVAILABLE:["识别语言不可用。请重新选择。","Select an installed recognition language."],
  OCR_TIMEOUT:["文字识别超时。请重试或单页识别。","OCR timed out. Retry or recognize one page at a time."],
  OCR_FAILED:["本机识别失败。请检查语言包后重试。","Local OCR failed. Check the language pack and retry."],
  OCR_IMAGE_REQUIRED:["请选择 PDF 页面或图片。","Select a PDF page or image."],
  OCR_IMAGE_TOO_LARGE:["图像超出本机识别尺寸。","Image too large for local OCR."],
  ARTIFACT_TARGET_CHANGED:["保存位置已发生变化。请重新核对目标版本或选择其他路径。原产物仍在版本库中。","The destination changed. Review it again or choose a new path. Your revision remains in the library."],
  ARTIFACT_SOURCE_CHANGED:["来源文件已变化。请重新检查并确认当前版本。","The source changed. Check it again and confirm the current version."],
  ARTIFACT_CONTENT_CHANGED:["本机版本内容与已记录的摘要不符。请检查历史版本或重新导入原件。","This revision no longer matches its digest. Check history or import the original again."],
  ARTIFACT_CONTENT_MISSING:["本机版本文件已丢失。请检查其他版本或重新导入。","Revision file missing. Check other versions or import the original again."],
  ARTIFACT_VERSION_CONFLICT:["产物已有新版本。请保留编辑内容，刷新并检查历史后再保存。","A newer revision exists. Keep your edits, refresh and review history before saving."],
  ARTIFACT_LIST_CHANGED:["版本列表已变化，请刷新。","The list changed. Refresh it."],
  ARTIFACT_UNCHANGED:["内容未变化，已保留原版本。","The contents did not change. The existing revision was kept."],
  ARTIFACT_INVALID_CONTENT:["请检查输入内容与所选格式。","Check the contents against the selected format."],
  ARTIFACT_INVALID_NAME:["文件名只能包含名称和扩展名，保存路径请在导出时指定。","Enter only a name and extension. Choose a path when exporting."],
  ARTIFACT_INVALID_PATH:["请指定普通文件路径，避开目录、链接与内部版本库。","Choose a regular file outside the internal library. Links and directories are unsupported."],
  ARTIFACT_EXTENSION_MISMATCH:["文件类型不同。请选择与产物同类型的文件。","Choose a file with the same extension as this revision."],
  ARTIFACT_FORMAT_UNSUPPORTED:["当前格式不支持此操作。可尝试导出原件后使用本机应用。","This format does not support the operation. Export the original and use its local app."],
  ARTIFACT_CELL_INVALID:["请填写有效的单元格地址，如 B3。","Use a valid cell reference such as B3."],
  ARTIFACT_TEXT_NOT_FOUND:["没有找到可替换的文本。跨格式片段请在原应用中编辑。","No matching text run. Edit text that spans multiple formats in the original app."],
  ARTIFACT_TEXT_UNAVAILABLE:["选定范围没有可提取的文字。请查看扫描页图像或保留 PDF 页面。","No extractable text in this range. Inspect image-only pages or retain the PDF pages."],
  ARTIFACT_OFFICE_FAILED:["Office 文件生成或修改失败。请核对内容或使用本机应用编辑原件。","The Office change failed. Check the contents or edit the original in its local app."],
  ARTIFACT_BUSY:["版本库繁忙，请稍后重试。","The library is busy. Try again shortly."],
  ARTIFACT_PATH_NOT_FOUND:["找不到本机文件，请检查路径。","Check the local file path."],
  ARTIFACT_ACCESS_DENIED:["本机文件访问被拒绝。请检查权限或更换位置。","Access denied. Check permissions or choose a different path."],
  DOCUMENT_SECTION_INVALID:["页码、章节或工作表序号超出范围。","Page, section or sheet out of range."],
  DOCUMENT_PASSWORD_REQUIRED:["原件已加密。请在本机应用中手动处理。","This document is encrypted. Handle it in the local app."],
  DOCUMENT_RUNTIME_MISSING:["此设备缺少 PDFium。请修复安装或使用本机应用。","PDFium is unavailable. Repair the installation or use a local app."],
  DOCUMENT_PARSE_FAILED:["文件损坏或格式不受支持，无法读取。","The file is damaged or in an unsupported format."],
  ENCODING_UNSUPPORTED:["文本不是可直接编辑的 UTF-8，请用本机应用进行转换。","Convert this file to UTF-8 in a local app before editing."],
  OPEN_FAILED:["本机应用未能启动。请检查文件关联。","The local app did not start. Check the file association."],
  AGENT_DISCONNECTED:["设备已断开。请重新连接并核对版本和操作回执。","Reconnect the original device and check versions and receipts."],
};
export function describeFailure(error:unknown,tr:Translate){
  const message=String(error);
  const code=Object.keys(errors).find(key=>message.includes(key));
  if(code)return tr(...errors[code]);
  const tag=message.match(/\b[A-Z][A-Z_]{4,}\b/)?.[0]??"";
  return tr("操作未确认。请核对文件、历史版本与操作回执。","Operation unconfirmed. Check the file, version history and receipt.")+(tag?" · "+tag:"");
}
