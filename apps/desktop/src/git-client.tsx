// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { createContext, useContext } from "react";

export type Change = {
  path:string; oldPath?:string; index:string; worktree:string; baseline?:string;
  conflict:boolean; submodule:boolean;
};
export type Remote = { name:string; fetch:string; push:string[]; project?:string; remoteVersion:string; unavailable?:boolean };
export type Receipt = { id:string; at:number; action:string; target:string; state:string; head?:string; url?:string };
export type Snapshot = {
  kind:string; path:string; git:boolean; gh:boolean; version:string; branch?:string; head?:string; base?:string;
  ahead:number; behind:number; upstream?:string; files:Change[]; clean:boolean; conflicts:boolean; operation?:string;
  total:number; nextOffset:number|null; remotes:Remote[]; receipts:Receipt[];
};
export type GitLabel = (zh:string,en:string)=>string;
export type GitTask = () => Promise<void>;
export type Ask = { title:string; details:string[]; danger?:boolean; execute:GitTask };
export type GitSection = "changes"|"trees"|"actions"|"remote";
export type Session = {
  t:GitLabel; repo:Snapshot; busy:boolean; online:boolean;
  call:<T>(action:string,args?:Record<string,unknown>)=>Promise<T>;
  run:(task:GitTask)=>void; ask:(question:Ask)=>void;
  refresh:(base?:string,append?:boolean)=>Promise<void>;
  open:(path:string,tab?:GitSection)=>void;
  notice:(text:string)=>void;
  delegate?:(scope:Record<string,unknown>)=>Promise<void>;
};
export const GitContext = createContext<Session|null>(null);
export function useGit() {
  const value = useContext(GitContext);
  if (!value) throw new Error("Git context unavailable");
  return value;
}

export function short(value?:string) { return value?.slice(0,9) || "—"; }

const labels: Record<string,[string,string]> = {
  GIT_VERSION_CONFLICT:["文件、暂存区或分支已改变。请刷新后重新选择。","Files, index or branch changed. Refresh and select again."],
  GIT_HUNK_CHANGED:["所选差异块已变化，请重新载入。","Selected hunks changed. Reload the diff."],
  GIT_APPLY_CONFLICT:["差异无法安全应用。请检查冲突并重新选择。","This patch does not apply cleanly. Check conflicts and reselect."],
  GIT_FILE_CHANGED:["该文件已改变，请刷新列表。","This file changed. Refresh the list."],
  GIT_FILE_ONLY:["此项需要按文件操作。","Apply this change as a complete file."],
  GIT_RESOLVE_FIRST:["请先处理现有合并、变基或子模块冲突。","Resolve the current merge, rebase or submodule changes first."],
  GIT_EMPTY_SELECTION:["尚未选择可提交的变更。","Select changes to commit."],
  GIT_REVIEW_CHANGED:["审查依据有变化，请重新查看差异。","The review changed. Check the diff again."],
  GIT_INITIAL_COMMIT_REQUIRED:["请先完成首次提交。","Create the initial commit first."],
  GIT_WORKTREE_OCCUPIED:["目标目录已存在或与源目录重叠。","The destination exists or overlaps the original project."],
  GIT_WORKTREE_NOT_OWNED:["当前任务无权管理这个工作树。","This task does not own that worktree."],
  GIT_WORKTREE_BUSY:["工作树中仍有本机进程，请先停止。","Stop active processes in that worktree first."],
  GIT_WORKTREE_DIRTY:["请先提交、移走或还原未保存的更改。","Commit, move or restore local changes first."],
  GIT_WORKTREE_UNMERGED:["尚有未交回的提交，请交回或明确保留分支。","Hand back pending commits or explicitly keep the branch."],
  GIT_WORKTREE_IGNORED:["忽略文件有变化，请核对清单后重试。","Ignored files changed. Review them again."],
  GIT_HANDOFF_CONFLICT:["交回冲突，源工作树和目标目录已保留。请在设备上解决冲突。","Handback conflict. Both directories are preserved. Resolve it on the device."],
  GIT_REMOTE_CHANGED:["远端地址有变化，请刷新核对。","Remote URLs changed. Refresh and verify the target."],
  GIT_REMOTE_CONFLICT:["远端已分叉或拒绝操作，请先核对提交。","The remote diverged or rejected the operation. Review the commits."],
  GIT_AUTH_REQUIRED:["请先在本机完成远端身份验证。","Authenticate with the remote on this device first."],
  GIT_AUTHOR_REQUIRED:["请在本机配置 Git 提交者姓名和邮箱。","Configure the local Git author name and email."],
  GIT_INVALID_BRANCH:["分支名无效。","Invalid branch name."],
  GIT_BRANCH_EXISTS:["此分支已存在，请选择新分支名。","Branch exists. Choose a new branch name."],
  GIT_INVALID_REF:["找不到指定的基线引用。","Base reference not found."],
  GIT_BUSY:["仓库有其他写操作，请稍后刷新。","Repository busy. Refresh shortly."],
  GIT_UNAVAILABLE:["本机未安装 Git 或未加入 PATH。","Install Git or add it to PATH on this device."],
  GH_UNAVAILABLE:["本机未安装 GitHub CLI。","GitHub CLI is not installed on this device."],
  GH_MISSING:["请安装本机 GitHub CLI 并登录。","Install GitHub CLI and sign in on this device."],
  GH_AUTH_REQUIRED:["请先在本机登录 GitHub CLI。","Sign in with GitHub CLI on this device."],
  GH_PUSH_FIRST:["请先将当前提交推送至对应远端分支。","Push the current commit to its remote branch first."],
  GH_PR_CHANGED:["PR 状态或提交已更新，请重新查询。","The PR or its head changed. Query it again."],
  GH_QUERY_FAILED:["无法查询 GitHub，请核对登录、项目和权限。","Could not query GitHub. Check your login, project and permissions."],
  ACTION_CONFIG_INVALID:["请检查项目动作配置格式。","Check the project action configuration."],
  ACTION_CREDENTIAL_MISSING:["本机缺少动作引用的环境变量。","A referenced environment variable is missing on this device."],
  ACTION_PROGRAM_UNAVAILABLE:["本机找不到项目动作所需的程序。","The action executable is unavailable on this device."],
  ACTION_SOURCE_CHANGED:["项目动作来源已变化，请重新载入并核对。","Action source changed. Reload it before running."],
  COMMAND_CANCELLED:["已请求停止。请检查本机已有变更。","Stopped. Check the device for any partial changes."],
  GIT_COMMAND_FAILED:["Git 拒绝操作，请核对仓库状态、引用和权限。","Git rejected this operation. Check repository status, refs and permissions."],
};
export function gitError(error:unknown, t:GitLabel) {
  const raw = error instanceof Error ? error.message : String(error);
  if (/TIMEOUT|UNKNOWN|DISCONNECTED|超时|断开/i.test(raw))
    return t("结果未确认。请先刷新并核对本机与远端状态，避免重复执行。","Unconfirmed result. Verify local and remote state before retrying.");
  const key = Object.keys(labels).find(k=>raw.includes(k));
  return key ? t(...labels[key]) : raw;
}
