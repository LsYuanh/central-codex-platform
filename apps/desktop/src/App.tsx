// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
import { t, useLocale, message as uiMessage, errorMessage, UiError, useMessageState, text as formatMessage, currentLanguage } from "./i18n";


import { useSkills, SkillsPanel, type Skill } from "./skills";
import { SkillComposer, type ComposerDocument, type SkillMention } from "./SkillComposer";
import { PermissionPicker, isPermissionMode, type PermissionMode } from "./PermissionPicker";
import { ProjectSidebar } from "./ProjectSidebar";
import { SidebarWindow } from "./SidebarWindow";
import { matchesThread } from "./thread-pages";
import { useThreadSidebar } from "./useThreadSidebar";
import "./thread-sidebar.css";
import { ComposerProjectPicker } from "./ComposerProjectPicker";
import { useSidebarOrganization, useThreadDrag } from "./SidebarOrganization";
import { useProjects, readProject, type ClientProject } from "./projects";
import { getVersion } from "@tauri-apps/api/app";
import { useTrayNewConversation } from "./use-tray-new-conversation";
import { invoke } from "./native-invoke";
import { isTauri } from "@tauri-apps/api/core";
import { RuntimeSettings, type ConfigView, type DesktopConfig } from "./runtime-settings";
import { ComputerPermissions } from "./ComputerPermissions";
import { computerError } from "./computer-messages";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MarkdownImageReference } from "./markdown-images";
import { AppServerClient, type AppServerMessage, threadIdFromResult } from "./app-server-client";
import { reduceExecutions, type GatewayUiEvent, type ExecutionActivity, type ExecutionStatus, type ConnectionState, type DeviceState, type ChatMessage, type ThreadSummary, type ApprovalRequest, type PlatformCapabilities, type CentralEngineState } from "./gateway-ui-events";
import { CodexiaGatewayAdapter } from "./codexia-gateway-adapter";
import { PlatformGatewayClient, type RpcClient } from "./platform-gateway-client";
import { MarkdownMessage } from "./markdown-on-demand";
import { messagesFromThreadRead } from "./thread-history";
import { confirmedNotSubmitted, pendingSubmissionId, recoveryIssue, threadRecoveryMessage } from "./thread-recovery";
import { useThreadRecovery } from "./use-thread-recovery";
import { useAttachments, MessageAttachments, localAttachment, type DraftAttachment } from "./attachments";
import { OutputCard, type OutputArtifact } from "./outputs";
import { ExecutionLog } from "./ExecutionLog";
import { DiffView } from "./DiffView";
import { withThreadRunning, withThreadTurn } from "./thread-session-state";
import { appendStreamDelta } from "./chat-stream";
import { UiIcon } from "./UiIcon";
import { ThemePicker } from "./ThemePicker";
import { LanguagePicker } from "./LanguagePicker";
import { ConnectionModePicker, type TestMode } from "./ConnectionModePicker";
import { ThreadActions } from "./ThreadActions";
import { Workbench, WorkbenchButton } from "./Workbench";
import { HookWarning } from "./HookWarning";
import { VoiceInput } from "./VoiceInput";
import { CommandMenuButton, DesktopCommands, notifyTask, openTaskNotice } from "./DesktopCommands";
import { useAgentImpact } from "./use-agent-impact";
import { ThreadDeleteDialog } from "./ThreadDeleteDialog";
import { ArchivedChats } from "./ArchivedChats";
import { loadArchivedChats } from "./archived-chats";
import { useThreadIdCopy } from "./useThreadIdCopy";
import { TurnTimingStore, timingScope, formatTurnDuration } from "./turn-timing";
import { ApprovalSummary } from "./ApprovalSummary";
import { groupConversation, reduceConversationEvent } from "./conversation-content";
import { TurnConversation, executionName } from "./TurnConversation";
import { QuestionDrafts, UserInputQuestions } from "./UserInputQuestions";
import { ComposerActions, type ComposerPopover } from "./ComposerActions";
import { GoalEditorPanel, GoalStatusBar, readGoal, useGoalControl } from "./GoalPanel";
import { ClientUpdatePanel, SidebarSettingsRow, useClientUpdates } from "./client-updates";
import { applyTheme, settingsStorageKey, type ThemeMode } from "./theme";

type AppPage = "conversation" | "settings";
type SettingsSection = "skills" | "connection" | "conversations" | "updates" | "computer";
type ModelPickerSubmenu = "model" | "effort" | "speed";

interface ModelReasoningOption {
  reasoningEffort: string;
  description: string;
}

interface ModelServiceTier {
  id: string;
  name: string;
  description: string;
}

interface ModelDescriptor {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  isDefault: boolean;
  defaultReasoningEffort: string;
  defaultServiceTier?: string;
  supportedReasoningEfforts: ModelReasoningOption[];
  inputModalities?: string[];
  serviceTiers: ModelServiceTier[];
}

interface GatewayStatus {
  gateway: ConnectionState;
  agent: ConnectionState;
  worker?: { workerId: string; state: string; threadCount: number };
}

interface ThreadDraft {
  goalMode?: boolean;
  mentions?: SkillMention[];
  text: string;
  attachments: DraftAttachment[];
}

interface BackgroundNotice {
  id: string;
  threadId: string;
  turnId?: string;
  approvalId?: ApprovalRequest["id"];
  message: import("./i18n").UiMessage;
}

const gatewayUrl = "ws://127.0.0.1:4310/ws/ui";
const configuredGatewayUrl = import.meta.env.VITE_PLATFORM_GATEWAY_URL?.trim();
const defaultCentralHost = import.meta.env.VITE_CENTRAL_HOST?.trim() || "central.example";
const defaultGatewayUrl = configuredGatewayUrl || `wss://${defaultCentralHost}:4510/ws`;
const defaultAppServerUrl = import.meta.env.VITE_CODEX_APP_SERVER_URL ?? "ws://127.0.0.1:4501";
const defaultAppServerCwd = import.meta.env.VITE_CODEX_APP_SERVER_CWD ?? "";
const desktopRuntime = isTauri();
const windowsComputer = desktopRuntime && /Windows/i.test(navigator.userAgent);
const computerMention = /^\s*@(电脑|Computer)(?=\s|$)/i;

function loadSavedSettings(): Partial<{ mode: TestMode; appUrl: string; appCwd: string; appModel: string; appEffort: string; appServiceTier: string; theme: ThemeMode }> {
  try {
    const value = JSON.parse(window.localStorage.getItem(settingsStorageKey) ?? "null") as Record<string, unknown> | null;
    return {
      mode: value?.mode === "central-gateway" || value?.mode === "local-app-server" || value?.mode === "fake-central" ? value.mode : undefined,
      appUrl: typeof value?.appUrl === "string" ? value.appUrl : undefined,
      appCwd: typeof value?.appCwd === "string" ? value.appCwd : undefined,
      appModel: typeof value?.appModel === "string" ? value.appModel : undefined,
      appEffort: typeof value?.appEffort === "string" ? value.appEffort : undefined,
      appServiceTier: typeof value?.appServiceTier === "string" ? value.appServiceTier : undefined,
      theme: value?.theme === "dark" || value?.theme === "light" || value?.theme === "system" ? value.theme : undefined,
    };
  } catch {
    return {};
  }
}

export default function App() {
  useLocale();
  const savedSettings = useRef<ReturnType<typeof loadSavedSettings> | undefined>(undefined);
  if (!savedSettings.current) savedSettings.current = loadSavedSettings();
  const persisted = savedSettings.current;
  const gatewaySocketRef = useRef<WebSocket | undefined>(undefined);
  const gatewayReconnectRef = useRef<number | undefined>(undefined);
  const connectionGenerationRef = useRef(0);
  const connectionInFlightRef = useRef(false);
  const appClientRef = useRef<RpcClient | undefined>(undefined);
  const codexiaRef = useRef<CodexiaGatewayAdapter | undefined>(undefined);
  const appUnsubscribeRef = useRef<(() => void) | undefined>(undefined);
  const [gateway, setGateway] = useState<GatewayStatus>({ gateway: "connecting", agent: "offline" });
  const [deviceState, setDeviceState] = useState<DeviceState>("offline");
  const [platformCapabilities, setPlatformCapabilities] = useState<PlatformCapabilities>({});
  const [showWorkbench,setShowWorkbench] = useState(false);
  const [requestedFeature,setRequestedFeature] = useState<{id:string}>();
  const {check:checkAgentImpact,dialog:impactDialog} = useAgentImpact(!!platformCapabilities.subagents,currentLanguage()==="en");
  const [engineState, setEngineState] = useState<CentralEngineState>("unknown");
  const [deviceId, setDeviceId] = useState("");
  const [runtimeVersion, setRuntimeVersion] = useState("browser preview");
  const [activePage, setActivePage] = useState<AppPage>("conversation");
  const [pendingNavigation, setPendingNavigation] = useState<{ page: AppPage; section: SettingsSection; newConversation?: boolean }>();
  const unsavedDialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = unsavedDialogRef.current;
    if (pendingNavigation && dialog && !dialog.open) dialog.showModal();
    return () => { if (dialog?.open) dialog.close(); };
  }, [pendingNavigation]);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("connection");
  const [mode, setMode] = useState<TestMode>(import.meta.env.PROD ? "central-gateway" : persisted.mode ?? "central-gateway");
  const runtimeModeRef = useRef(mode);
  runtimeModeRef.current = mode;
  const [appUrl, setAppUrl] = useState(persisted.appUrl ?? defaultGatewayUrl);
  const [appCwd] = useState(persisted.appCwd ?? defaultAppServerCwd);
  const [runtimeConfig, setRuntimeConfig] = useState<ConfigView>();
  const [configDraft, setConfigDraft] = useState<DesktopConfig>({ gatewayUrl: "", userId: "", deviceId: "", workspaceRoot: "" });
  const [configReady, setConfigReady] = useState(!desktopRuntime);
  const [configApplying, setConfigApplying] = useState(false);
  const configApplyingRef = useRef(false);
  const configLoadingRef = useRef(false);
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useMessageState("");
  const [configNotice, setConfigNotice] = useMessageState("");
  const runtimeWorkRef = useRef(new Set<string>());
  const [runtimeWorkCount, setRuntimeWorkCount] = useState(0);
  const [runningThreadIds, setRunningThreadIds] = useState<Set<string>>(() => new Set());
  const runningThreadIdsRef = useRef<Set<string>>(new Set());
  const reconnectThreadIdsRef = useRef<Set<string>>(new Set());
  const [appModel, setAppModel] = useState(persisted.appModel ?? "");
  const [appEffort, setAppEffort] = useState(persisted.appEffort ?? "");
  const [appServiceTier, setAppServiceTier] = useState(persisted.appServiceTier ?? "");
  const [models, setModels] = useState<ModelDescriptor[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useMessageState("");
  const modelPickerRef = useRef<HTMLDetailsElement | null>(null);
  const [openModelSubmenu, setOpenModelSubmenu] = useState<ModelPickerSubmenu | null>(null);
  const appModelRef = useRef(appModel);
  const appEffortRef = useRef(appEffort);
  const appServiceTierRef = useRef(appServiceTier);
  const modelRefreshVersion=useRef(0);
  appModelRef.current = appModel;
  appEffortRef.current = appEffort;
  appServiceTierRef.current = appServiceTier;
  const [theme, setTheme] = useState<ThemeMode>(persisted.theme ?? "light");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const sidebarWasOpenRef = useRef(false);
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const sidebarRef = useRef<HTMLElement>(null);
  const [compactLayout, setCompactLayout] = useState(() => window.matchMedia("(max-width: 959px)").matches);
  const [appState, setAppState] = useState<ConnectionState>("offline");
  const [appError, setAppError] = useMessageState("");
  const [threadId, setThreadId] = useState<string | undefined>();
  const threadIdRef = useRef<string | undefined>(undefined);
  threadIdRef.current = threadId;
  const [collaborationModes,setCollaborationModes] = useState<Record<string,"default"|"plan">>({});
  const [composerPopover,setComposerPopover] = useState<ComposerPopover>(null);
  const showComposerPopover = useCallback((value:ComposerPopover)=>{if(value&&modelPickerRef.current)modelPickerRef.current.open=false;setComposerPopover(value);},[]);
  const [permissionModes,setPermissionModes] = useState<Record<string,PermissionMode>>({});
  const [permissionSaving,setPermissionSaving] = useState(false);
  const permission = permissionModes[threadId ?? "__new__"] ?? (threadId ? "ask" : "auto");
  const collaboration = collaborationModes[threadId ?? "__new__"] ?? "default";
  const [goalDraft,setGoalDraft]=useState(false);
  const closeGoalDetails=useCallback(()=>setComposerPopover(null),[]);
  // Do not briefly show an old goal editor under the newly selected thread.
  useLayoutEffect(()=>{setComposerPopover(null);},[threadId]);
  const selectCollaboration = (value:"default"|"plan") => setCollaborationModes(current=>({...current,[threadId??"__new__"]:value}));
  const [draftProject, setDraftProject] = useState<ClientProject>();
  const projectScope = JSON.stringify([mode, appUrl, runtimeConfig?.effective.userId, deviceId]);
  const skillService = useSkills(projectScope, appClientRef.current, mode === "central-gateway" && appState === "online" && platformCapabilities.skills === true);
  const projectService = useProjects(projectScope, appClientRef.current, mode === "central-gateway" && appState === "online" && platformCapabilities.projects === true);
  // The selector changes this draft's destination; sidebar navigation switches draft slots.
  const newDraftSlotRef = useRef("__new__:");
  useEffect(() => { setDraftProject(undefined); setGoalDraft(false); setCollaborationModes({}); setPermissionModes({}); setPermissionSaving(false); setComposerPopover(null); newDraftSlotRef.current = "__new__:"; }, [projectScope]);

  const newDraftKey = () => newDraftSlotRef.current;
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const sidebarOrder = useSidebarOrganization(projectScope, threads, projectService.projects);
  const threadDrag = useThreadDrag(projectScope, sidebarOrder.move);
  const [archivedThreads, setArchivedThreads] = useState<ThreadSummary[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<{ threads: ThreadSummary[]; all: boolean; completed: Set<string>; client: CodexiaGatewayAdapter | undefined; trigger: HTMLElement }>();
  const [archiveComplete, setArchiveComplete] = useState(false);
  const [archiveError, setArchiveError] = useMessageState("");
  const [archiveNotice, setArchiveNotice] = useMessageState("");
  const [deleteProgress, setDeleteProgress] = useMessageState("");
  const archivedRefreshRef = useRef<HTMLButtonElement>(null);
  const [threadBusy, setThreadBusy] = useState<string | undefined>();
  const [renameTarget, setRenameTarget] = useState<ThreadSummary | undefined>();
  const [renameDraft, setRenameDraft] = useState("");
  const [archivedThreadsLoading, setArchivedThreadsLoading] = useState(false);
  const archivedThreadsLoadingRef = useRef(false);
  const archivedThreadIdsRef = useRef<Set<string>>(new Set());
  const restoredThreadIdsRef = useRef<Set<string>>(new Set());
  const threadList = useThreadSidebar({
    state: appState, client: codexiaRef, selected: threadIdRef, archived: archivedThreadIdsRef,
    restored: restoredThreadIdsRef, runtime: runtimeWorkRef, setRuntimeCount: setRuntimeWorkCount,
    setRunning: setRunningThreadIds, setThreads, parse: threadSummariesFromResult,
  });
  const { reset: resetThreadList, initial: initialThreads } = threadList;
  const sidebarListsRef = useRef<HTMLDivElement>(null);
  const [turnIdsByThread, setTurnIdsByThread] = useState<Map<string, string>>(() => new Map());
  const [composerDoc, setComposerDoc] = useState<ComposerDocument>({text:"",mentions:[]});
  const composer = composerDoc.text;
  const setComposer = useCallback((next:string|((text:string)=>string)) => setComposerDoc(current => {
    const text=typeof next === "function" ? next(current.text) : next;
    return {text,mentions:current.mentions.filter(m=>text.slice(m.start,m.end)==="$"+m.name)};
  }), []);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const latestPlanId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      const row = messages[i];
      if (row.kind === "plan") return row.itemStatus === "completed" ? row.id : undefined;
      if (row.role === "user") break;
    }
  }, [messages]);
  const markdownImageCache = useRef<MarkdownImageReference[]>([]);
  const markdownImages = useMemo(() => {
    const next = messages.flatMap(message => [...(message.attachments ?? []), ...(message.outputs ?? [])]);
    if (next.length !== markdownImageCache.current.length || next.some((image, index) => image !== markdownImageCache.current[index])) markdownImageCache.current = next;
    return markdownImageCache.current;
  }, [messages]);
  const threadMessageCacheRef = useRef(new Map<string, ChatMessage[]>());
  const threadDraftsRef = useRef(new Map<string, ThreadDraft>());
  const messageListRef = useRef<HTMLDivElement | null>(null);
  const conversationSurfaceRef = useRef<HTMLElement | null>(null);
  const composerRef = useRef<HTMLFormElement | null>(null);
  const composerInputRef = useRef<HTMLDivElement>(null);
  const restoreComposerFocusRef = useRef<HTMLDivElement | null>(null);
  const followMessagesRef = useRef(true);
  const scrollThreadRef = useRef<string | undefined>(undefined);
  const [showLatest, setShowLatest] = useState(false);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [questionDrafts] = useState(() => new QuestionDrafts());
  const goalDeviceGeneration = useRef(0);
  useEffect(() => () => questionDrafts.forget(), [questionDrafts]);
  const [backgroundNotices, setBackgroundNotices] = useState<BackgroundNotice[]>([]);
  useEffect(() => {
    // Approval notices disappear on resolution, disconnect or worker reset.
    setBackgroundNotices(previous=>previous.some(row=>row.approvalId!==undefined)
      ? previous.filter(row=>row.approvalId===undefined||approvals.some(item=>item.id===row.approvalId&&item.threadId===row.threadId))
      : previous);
  },[approvals]);
  const [approvalResponse, setApprovalResponse] = useState('{"decision":"accept"}');
  const [executions, setExecutions] = useState<ExecutionActivity[]>([]);
  const [executionClock, setExecutionClock] = useState(() => Date.now());
  const timingStoreRef = useRef<TurnTimingStore | null>(null);
  if (!timingStoreRef.current) {
    try { timingStoreRef.current = new TurnTimingStore(window.localStorage); }
    catch { timingStoreRef.current = new TurnTimingStore(); }
  }
  const [timingVersion, setTimingVersion] = useState(0);
  const refreshTimings = useCallback(() => setTimingVersion(version => version + 1), []);
  const [sending, setSending] = useState(false);
  // Snapshot the submitted draft: later draft changes must not relabel this send.
  const [sendingAttachments, setSendingAttachments] = useState(false);
  const sendGuard = useRef(false);
  const steeringRequestRef = useRef(false);
  const cancelSendRef = useRef(false);
  const pendingMessageRef = useRef<{threadId:string;clientMessageId:string} | undefined>(undefined);
  const pendingDraftIds = useRef(new Set<string>());
  const [sendStage, setSendStage] = useMessageState("");
  const [uncertainSubmissions, setUncertainSubmissions] = useState<Map<string, {id:string;threadId:string}>>(() => new Map());
  const uncertainSubmission = threadId ? uncertainSubmissions.get(threadId) : undefined;
  const attachments = useAttachments(sending || configApplying || Boolean(uncertainSubmission), mode === "central-gateway");
  const turnId = threadId ? turnIdsByThread.get(threadId) : undefined;
  const turnRunning = Boolean(threadId && runningThreadIds.has(threadId));
  const approval = approvals.find((item) => !item.threadId || item.threadId === threadId);
  const hasRunningExecution = executions.some((execution) => execution.status === "running");

  const updateThreadRunning = useCallback((id: string, running: boolean) => {
    setRunningThreadIds((current) => {
      const next = withThreadRunning(current, id, running);
      runningThreadIdsRef.current = next;
      return next;
    });
  }, []);

  const updateThreadTurnId = useCallback((id: string, nextTurnId?: string) => {
    setTurnIdsByThread((current) => withThreadTurn(current, id, nextTurnId));
  }, []);

  const updateUncertainSubmission = useCallback((id: string, submission?: {id:string;threadId:string}) => {
    setUncertainSubmissions((current) => {
      const next = new Map(current);
      if (submission) next.set(id, submission); else next.delete(id);
      return next;
    });
  }, []);

  const updateThreadMessages = useCallback((id: string, updater: (current: ChatMessage[]) => ChatMessage[]) => {
    if (threadIdRef.current === id) {
      setMessages((current) => {
        const next = updater(current);
        threadMessageCacheRef.current.set(id, next);
        return next;
      });
      return;
    }
    const next = updater(threadMessageCacheRef.current.get(id) ?? []);
    threadMessageCacheRef.current.set(id, next);
  }, []);

  const persistCurrentDraft = useCallback(() => {
    threadDraftsRef.current.set(threadIdRef.current ?? newDraftKey(), { text: composer, mentions: composerDoc.mentions, attachments: attachments.drafts, goalMode:goalDraft });
  }, [attachments.drafts, composerDoc, composer, goalDraft]);

  const restoreThreadDraft = useCallback((id?: string) => {
    const draft = threadDraftsRef.current.get(id ?? newDraftKey());
    setGoalDraft(draft?.goalMode??false);
    setComposerDoc({text:draft?.text ?? "",mentions:draft?.mentions ?? []});
    attachments.setDrafts(draft?.attachments ?? []);
  }, [attachments]);

  useEffect(() => {
    if (!hasRunningExecution && !turnRunning) return;
    setExecutionClock(Date.now());
    const timer = window.setInterval(() => setExecutionClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hasRunningExecution, turnRunning]);

  useEffect(() => {
    if (threadId) threadMessageCacheRef.current.set(threadId, messages);
  }, [messages, threadId]);

  useEffect(() => { runningThreadIdsRef.current = runningThreadIds; }, [runningThreadIds]);

  useEffect(() => {
    threadDraftsRef.current.set(threadId ?? newDraftKey(), { text: composer, mentions: composerDoc.mentions, attachments: attachments.drafts, goalMode:goalDraft });
  }, [attachments.drafts, composerDoc, composer, threadId, draftProject, goalDraft]);

  useEffect(() => {
    if (!approval) return;
    setApprovalResponse(approval.kind === "user-input" ? '{"answers":{}}' : '{"decision":"accept"}');
  }, [approval?.id, approval?.kind]);

  const loadRuntimeConfig = useCallback(async () => {
    if (configLoadingRef.current) return;
    configLoadingRef.current = true; setConfigLoading(true);
    setConfigError(""); setConfigNotice("");
    try {
      let view = await invoke<ConfigView>("desktop_config");
      // Adopt the existing saved gateway once. The former Thread cwd was never an Agent workspace.
      if (!view.hasSaved && !view.needsSetup && persisted.mode !== "local-app-server" && persisted.mode !== "fake-central" && persisted.appUrl && !view.overrides.includes("CODEXIA_GATEWAY_AGENT_URL") && persisted.appUrl !== view.uiGatewayUrl) {
        try { view = await invoke<ConfigView>("apply_desktop_config", { config: { ...view.saved, gatewayUrl: persisted.appUrl } }); }
        catch (error) { setConfigError(uiMessage("旧连接配置迁移失败：{{p0}}。请检查后保存并应用。", { p0: errorMessage(error) })); setRuntimeConfig(view); setConfigDraft({ ...view.saved, gatewayUrl: persisted.appUrl }); return; }
      }
      setRuntimeConfig(view); setConfigDraft(view.saved);
      if (view.needsSetup) {
        setMode("central-gateway"); setActivePage("settings"); setSettingsSection("connection");
      }
      if (runtimeModeRef.current === "central-gateway") setAppUrl(view.uiGatewayUrl);
      setConfigReady(!view.needsSetup && !view.error);
    } catch (error) { setConfigError(errorMessage(error)); }
    finally { configLoadingRef.current = false; setConfigLoading(false); }
  }, []);

  useEffect(() => { if (desktopRuntime) void loadRuntimeConfig(); }, [loadRuntimeConfig]);

  const syncRuntimeHistory = useCallback((id: string, result: unknown, preserveLiveTurn = false) => {
    const restoredPermission = asRecord(result)?.permissionMode;
    setPermissionModes(current=>({...current,[id]:isPermissionMode(restoredPermission)?restoredPermission:"ask"}));
    const restoredMode = asRecord(result)?.collaborationMode;
    if(restoredMode === "default" || restoredMode === "plan") setCollaborationModes(current=>({...current,[id]:restoredMode}));
    const thread = asRecord(asRecord(result)?.thread);
    if (!thread) return;
    const turns = Array.isArray(thread.turns) ? thread.turns : [];
    if (!preserveLiveTurn) {
      for (const turn of turns) timingStoreRef.current?.observe(id, turn, "history");
      refreshTimings();
      const activeTurn = turns.find(turn => ["inProgress", "in_progress"].includes(String(asRecord(turn)?.status)));
      const active = asRecord(thread.status)?.type === "active" || Boolean(activeTurn);
      if (active) runtimeWorkRef.current.add(`turn:${id}`); else runtimeWorkRef.current.delete(`turn:${id}`);
      updateThreadRunning(id, active);
      const restoredTurnId = asRecord(activeTurn)?.id;
      updateThreadTurnId(id, typeof restoredTurnId === "string" ? restoredTurnId : undefined);
    }
    const rows = messagesFromThreadRead(result);
    const pending = pendingSubmissionId(result) ?? rows.find(row => row.delivery === "unknown")?.id;
    if (pending) updateUncertainSubmission(id, {id:pending,threadId:id});
    for (const row of rows) for (const output of row.outputs ?? []) {
      if (output.status === "saving") runtimeWorkRef.current.add(`output:${output.id}`); else runtimeWorkRef.current.delete(`output:${output.id}`);
    }
    setRuntimeWorkCount(runtimeWorkRef.current.size);
  }, [updateThreadRunning, updateThreadTurnId, updateUncertainSubmission, refreshTimings]);

  const markUnarchived = useCallback((id: string) => {
    archivedThreadIdsRef.current.delete(id);
    restoredThreadIdsRef.current.add(id);
    setArchivedThreads(current => current.filter(thread => thread.id !== id));
    setThreads(current => current.map(thread => thread.id === id ? { ...thread, archived: false } : thread));
  }, []);
  const markSessionReady = useCallback(() => { setEngineState("ready"); setAppError(""); }, []);
  const { scope: recoveryScope, status: recoveryStatus, setStatus: setRecoveryStatus, restoreSession, recoverBackground, retry: retryRecovery } = useThreadRecovery({
    selected: threadIdRef, adapter: codexiaRef, cache: threadMessageCacheRef,
    syncHistory: syncRuntimeHistory, updateMessages: updateThreadMessages, onUnarchive: markUnarchived,
    onReady: markSessionReady, appState, deviceState,
  });
  const recovery = recoveryStatus?.threadId === threadId ? recoveryStatus : undefined;
  const executionBlocked = Boolean(recovery) || (mode === "central-gateway" && deviceState !== "online");
  const goalControl=useGoalControl({client:appClientRef.current,threadId,scope:projectScope,online:appState==="online"&&deviceState==="online"&&engineState==="ready",disabled:sending||Boolean(threadBusy)||executionBlocked||Boolean(uncertainSubmission),planMode:collaboration==="plan",enabled:mode==="central-gateway"&&platformCapabilities.goals===true});

  useEffect(() => {
    const media = window.matchMedia("(max-width: 959px)");
    const update = () => { setCompactLayout(media.matches); setSidebarOpen(false); };
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    const wasOpen = sidebarWasOpenRef.current;
    sidebarWasOpenRef.current = sidebarOpen;
    const frame = requestAnimationFrame(() => {
      if (sidebarOpen && compactLayout) sidebarRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      else if (wasOpen && compactLayout) sidebarToggleRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [sidebarOpen, compactLayout]);

  useEffect(() => {
    const input = composerInputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(180, Math.max(34, input.scrollHeight))}px`;
  }, [composer, activePage]);

  useEffect(() => {
    const cancel = () => { restoreComposerFocusRef.current = null; };
    const onFocus = (event: FocusEvent) => {
      if (event.target !== document.body && event.target !== restoreComposerFocusRef.current) cancel();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Tab") cancel(); };
    // A send temporarily disables the textarea. Restore only if the user has
    // not since clicked elsewhere, moved keyboard focus, or left the window.
    document.addEventListener("pointerdown", cancel, true);
    document.addEventListener("focusin", onFocus, true);
    document.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("pointerdown", cancel, true);
      document.removeEventListener("focusin", onFocus, true);
      document.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", cancel);
    };
  }, []);

  useLayoutEffect(() => {
    if (activePage !== "conversation") restoreComposerFocusRef.current = null;
    if (sending) return;
    const input = restoreComposerFocusRef.current;
    restoreComposerFocusRef.current = null;
    // Run after React has removed disabled, without moving the message scroller.
    // A newly created Thread remounts the editor to isolate its undo history.
    // Pointer/focus changes above still cancel this pending restoration.
    if (input && composerInputRef.current?.isContentEditable && document.hasFocus()) {
      composerInputRef.current.focus({ preventScroll: true });
    }
  }, [sending, activePage]);

  useEffect(() => {
    try {
      window.localStorage.setItem(settingsStorageKey, JSON.stringify({ mode, appUrl, appCwd, appModel, appEffort, appServiceTier, theme }));
    } catch {
      // Settings persistence is best-effort in restricted webviews.
    }
  }, [appCwd, appEffort, appModel, appServiceTier, appUrl, mode, theme]);

  useEffect(() => {
    applyTheme(theme);
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => { if (theme === "system") applyTheme(theme); };
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [theme]);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      const picker = modelPickerRef.current;
      if (picker?.open && event.target instanceof Node && !picker.contains(event.target)) {
        picker.open = false;
        setOpenModelSubmenu(null);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, []);

  useEffect(() => {
    getVersion().then(setRuntimeVersion).catch(() => setRuntimeVersion("browser preview"));
  }, []);

  useEffect(() => {
    if (mode !== "fake-central") {
      window.clearTimeout(gatewayReconnectRef.current);
      gatewaySocketRef.current?.close();
      gatewaySocketRef.current = undefined;
      setGateway({ gateway: "offline", agent: "offline" });
      return;
    }

    let disposed = false;

    const connect = () => {
      if (disposed) return;
      setGateway((current) => ({ ...current, gateway: "connecting" }));
      const socket = new WebSocket(gatewayUrl);
      gatewaySocketRef.current = socket;

      socket.addEventListener("open", () => setGateway((current) => ({ ...current, gateway: "online" })));
      socket.addEventListener("message", (event) => {
        try {
          const message = JSON.parse(String(event.data)) as {
            type?: string;
            gateway?: ConnectionState;
            agent?: ConnectionState;
            worker?: GatewayStatus["worker"];
            error?: string;
          };
          if (message.type === "gateway.status") {
            setGateway({ gateway: message.gateway ?? "online", agent: message.agent ?? "offline", worker: message.worker });
          } else if (message.type === "gateway.error") {
            setAppError(message.error ?? uiMessage("Fake Central 返回未知错误"));
          }
        } catch {
          setAppError(uiMessage("Fake Central 返回了无法解析的消息"));
        }
      });
      socket.addEventListener("close", () => {
        if (disposed) return;
        setGateway({ gateway: "offline", agent: "offline" });
        gatewayReconnectRef.current = window.setTimeout(connect, 1500);
      });
    };

    connect();
    return () => {
      disposed = true;
      window.clearTimeout(gatewayReconnectRef.current);
      gatewaySocketRef.current?.close();
      gatewaySocketRef.current = undefined;
    };
  }, [mode]);

  const appendAssistantDelta = useCallback((delta: string, targetThreadId: string, itemId?: string, targetTurnId?: string) => {
    if (!delta) return;
    updateThreadMessages(targetThreadId, (current) => appendStreamDelta(current, delta, itemId, targetTurnId));
  }, [updateThreadMessages]);

  const handleDynamicToolCall = useCallback(async (message: AppServerMessage) => {
    const toolParams = asRecord(message.params);
    const tool = typeof toolParams?.tool === "string" ? toolParams.tool : "";
    const args = asRecord(toolParams?.arguments) ?? {};
    const client = appClientRef.current;
    const codexia = codexiaRef.current;
    if (!client?.requestDevice || !codexia || message.id === undefined) return;

    const toolMap: Record<string, "workspace/list" | "read_file" | "exec"> = {
      device_workspace_list: "workspace/list",
      device_read_file: "read_file",
      device_exec: "exec",
    };
    const method = toolMap[tool];
    if (!method) {
      codexia.respond(message.id, { success: false, contentItems: [{ type: "inputText", text: `Unsupported client device tool: ${tool}` }] });
      return;
    }

    try {
      const response = await client.requestDevice(method, args);
      const result = response.result ?? {};
      codexia.respond(message.id, {
        success: asRecord(result)?.ok !== false,
        contentItems: [{ type: "inputText", text: JSON.stringify(result) }],
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      codexia.respond(message.id, { success: false, contentItems: [{ type: "inputText", text }] });
    }
  }, []);

  const refreshModels = useCallback(async (codexia: CodexiaGatewayAdapter) => {
    const epoch = recoveryScope.connection;
    const version=++modelRefreshVersion.current;
    const current = () => codexiaRef.current === codexia && recoveryScope.connection === epoch && modelRefreshVersion.current===version;
    setModelsLoading(true);
    setModelsError("");
    try {
      const modelResponse = await codexia.modelList({ limit: 100, includeHidden: false });
      if (!current()) return;
      const availableModels = modelsFromResult(modelResponse.result);
      setModels(availableModels);
      const defaultModel = availableModels.find((model) => model.isDefault) ?? availableModels[0];
      const desired=appModelRef.current.trim();
      const currentModel=desired?availableModels.find(item=>item.model===desired||item.id===desired):defaultModel;
      if(currentModel){
        // Effort and service tier belong to the selected model. Do not copy
        // the catalog default's options to another saved selection.
        setAppModel(currentModel.model);
        if(!currentModel.supportedReasoningEfforts.some(v=>v.reasoningEffort===appEffortRef.current))
          setAppEffort(currentModel.defaultReasoningEffort||"");
        if(!desired||appServiceTierRef.current&&!currentModel.serviceTiers.some(t=>t.id===appServiceTierRef.current))
          setAppServiceTier(currentModel.defaultServiceTier??"");
      }
    } catch (error) {
      if (!current()) return;
      setModels([]);
      setModelsError(errorMessage(error));
    } finally {
      if (current()) setModelsLoading(false);
    }
  }, [recoveryScope]);

  const handleAppServerMessage = useCallback(
    (event: GatewayUiEvent) => {
      const message = event.message;
      if (event.kind === "invalid") { setAppError(event.uiError ?? event.error); return; }
      setExecutions(current => reduceExecutions(current, event));
      if (event.kind === "capabilities") { setPlatformCapabilities(event.capabilities); setEngineState("ready"); return; }
      if (event.kind === "runtime-unavailable") {
        recoveryScope.disconnect();
        questionDrafts.forget();
        setApprovals([]);
        setModelsLoading(false);
        const recoverable = asRecord(message.params)?.recoverable === true;
        setEngineState(recoverable ? "unknown" : "unavailable");
        if (threadIdRef.current) setRecoveryStatus({
          threadId: threadIdRef.current, state: recoverable ? "worker" : "failed",
          notice: recoverable ? uiMessage("运行环境已变化，请恢复对话并核对未完成的任务。") : event.uiError ?? event.error,
        });
        setAppError(event.uiError ?? event.error);
        timingStoreRef.current?.uncertain(); refreshTimings();
        for (const id of runningThreadIdsRef.current) reconnectThreadIdsRef.current.add(id);
        for (const key of runtimeWorkRef.current) if (key.startsWith("turn:")) runtimeWorkRef.current.delete(key);
        setRuntimeWorkCount(runtimeWorkRef.current.size);
        setRunningThreadIds(new Set()); setTurnIdsByThread(new Map());
        return;
      }
      const params = asRecord(message.params);
      // The gateway can interleave events from several owned Threads. Update
      // lifecycle/tool/approval state globally, then route visible messages to
      // the selected Thread or its background cache.
      const eventThreadId = typeof params?.threadId === "string" ? params.threadId : undefined;
      const eventTurn = asRecord(params?.turn);
      const timingThreadId = eventThreadId ?? threadIdRef.current;
      const eventTurnId = typeof eventTurn?.id === "string" ? eventTurn.id : typeof params?.turnId === "string" ? params.turnId
        : timingThreadId ? timingStoreRef.current?.forThread(timingThreadId).find(row => row.status === "running")?.turnId : undefined;
      const terminalEvent = message.method === "turn/completed" || message.method === "turn/failed" || message.method === "turn/cancelled";
      if (terminalEvent && eventThreadId && eventTurnId) notifyTask({
        threadId: eventThreadId, turnId: eventTurnId, status: String(eventTurn?.status ?? message.method?.replace("turn/", "")),
      });
      if (timingThreadId && (message.method === "turn/started" || terminalEvent || message.method === "error")) recoveryScope.observeTurn(timingThreadId);
      const activityItem = asRecord(params?.item);
      if (eventThreadId && eventTurnId && (message.method === "turn/started" || message.method === "item/agentMessage/delta" || (message.method === "item/completed" && activityItem?.type === "agentMessage"))) sidebarOrder.activity(eventThreadId, `turn:${eventTurnId}`);
      if (timingThreadId && eventTurnId && (message.method === "turn/started" || terminalEvent)) {
        timingStoreRef.current?.observe(timingThreadId, {
          ...params, ...eventTurn, id: eventTurnId,
          status: eventTurn?.status ?? message.method?.replace("turn/", ""),
        }, terminalEvent ? "finish" : "start");
        refreshTimings();
        if (terminalEvent) {
          const succeeded = (eventTurn?.status ?? message.method?.replace("turn/", "")) === "completed";
          updateThreadMessages(timingThreadId, rows => rows.map(row => row.turnId === eventTurnId && row.kind === "plan"
            && (!succeeded || row.itemStatus === "running") ? {...row, itemStatus:succeeded ? "completed" : "failed"} : row));
        }
        if (message.method === "turn/started") {
          const pending = pendingMessageRef.current;
          if (pending?.threadId === timingThreadId) updateThreadMessages(timingThreadId, rows => rows.map(row => row.id === pending.clientMessageId ? { ...row, turnId: eventTurnId } : row));
        }
      }
      if (timingThreadId && eventTurnId && reduceConversationEvent([], message, eventTurnId) !== undefined) {
        updateThreadMessages(timingThreadId, rows => reduceConversationEvent(rows, message, eventTurnId) ?? rows);
        return;
      }
      if (eventThreadId && message.method === "turn/started") {
        runtimeWorkRef.current.add(`turn:${eventThreadId}`);
        updateThreadRunning(eventThreadId, true);
        const startedTurnId = typeof eventTurn?.id === "string" ? eventTurn.id : typeof params?.turnId === "string" ? params.turnId : undefined;
        updateThreadTurnId(eventThreadId, startedTurnId);
      }
      if (!eventThreadId && message.method === "turn/started" && threadIdRef.current) {
        const startedTurnId = typeof eventTurn?.id === "string" ? eventTurn.id : typeof params?.turnId === "string" ? params.turnId : undefined;
        runtimeWorkRef.current.add(`turn:${threadIdRef.current}`);
        updateThreadRunning(threadIdRef.current, true);
        updateThreadTurnId(threadIdRef.current, startedTurnId);
      }
      const turnFinished = message.method === "turn/completed" || message.method === "turn/failed" || message.method === "turn/cancelled";
      if (eventThreadId && turnFinished) {
        runtimeWorkRef.current.delete(`turn:${eventThreadId}`);
        updateThreadRunning(eventThreadId, false);
        updateThreadTurnId(eventThreadId, undefined);
        if (eventThreadId !== threadIdRef.current) {
          const status = typeof eventTurn?.status === "string" ? eventTurn.status : message.method?.replace("turn/", "") ?? "completed";
          setBackgroundNotices((current) => [...current.filter((notice) => notice.threadId !== eventThreadId), { id: crypto.randomUUID(), threadId: eventThreadId, turnId:eventTurnId, message: status === "completed" ? uiMessage("后台对话已完成") : uiMessage("后台对话 {{p0}}", { p0: status }) }].slice(-3));
        }
      }
      if (!eventThreadId && turnFinished && threadIdRef.current) {
        runtimeWorkRef.current.delete(`turn:${threadIdRef.current}`);
        updateThreadRunning(threadIdRef.current, false);
        updateThreadTurnId(threadIdRef.current, undefined);
      }
      if (eventThreadId && (message.method === "error" || message.error)) {
        if (params?.willRetry !== true) { timingStoreRef.current?.uncertain(eventThreadId); refreshTimings(); }
        runtimeWorkRef.current.delete(`turn:${eventThreadId}`);
        updateThreadRunning(eventThreadId, false);
        updateThreadTurnId(eventThreadId, undefined);
        if (eventThreadId !== threadIdRef.current) {
          setBackgroundNotices((current) => [...current.filter((notice) => notice.threadId !== eventThreadId), { id: crypto.randomUUID(), threadId: eventThreadId, turnId:eventTurnId, message: uiMessage("后台对话执行失败") }].slice(-3));
        }
      }
      if (event.kind === "output") {
        const output = event.output;
        if (output.status === "saving") runtimeWorkRef.current.add(`output:${output.id}`); else runtimeWorkRef.current.delete(`output:${output.id}`);
      }
      setRuntimeWorkCount(runtimeWorkRef.current.size);

      if (message.method === "turn/started") {
        return;
      }

      if (event.kind === "device") {
        setDeviceState(event.state);
        if (event.state === "offline") {
          goalDeviceGeneration.current++;
          setApprovals([]);
        }
        if (event.state === "offline" && threadIdRef.current) {
          const id = threadIdRef.current;
          setRecoveryStatus(value => value?.threadId === id && value.state !== "worker" ? value
            : {threadId: id, state: "offline", notice: threadRecoveryMessage("AGENT_OFFLINE")});
        }
        if (event.deviceId) setDeviceId(event.deviceId);
        return;
      }
      if (event.kind === "execution-start" || event.kind === "execution-end") {
        const execution = event.kind === "execution-start" ? event.execution : event;
        const target = execution.threadId ?? timingThreadId;
        if(event.kind==='execution-end'&&target===threadIdRef.current&&event.error?.includes('SKILL_CREATOR_NEW_THREAD_REQUIRED'))setAppError(event.uiError ?? event.error);
        if (target) updateThreadMessages(target, rows => rows.some(row => row.executionId === execution.requestId) ? rows : [...rows, {
          id: `execution-${execution.requestId}`, role: "assistant", content: "", kind: "execution", executionId: execution.requestId, turnId: execution.turnId ?? eventTurnId,
        }]);
        return;
      }
      if (event.kind === "execution-output") return;
      if (message.method === "attachment/progress") {
        if (!eventThreadId || eventThreadId === pendingMessageRef.current?.threadId) setSendStage(typeof params?.stage === "string" ? params.stage : uiMessage("正在准备附件"));
        return;
      }
      if(event.kind==="output"){
        const output=event.output;
        const targetThreadId = eventThreadId ?? output.threadId ?? threadIdRef.current;
        if (!targetThreadId) return;
        updateThreadMessages(targetThreadId, current=>{
          const id=`output-${output.id}`;
          return current.some(item=>item.id===id)
            ?current.map(item=>item.id===id?{...item,turnId:output.turnId ?? item.turnId,outputs:[output]}:item)
            :[...current,{id,role:"assistant",content:"",turnId:output.turnId,outputs:[output]}];
        });return;
      }
      if (message.method === "attachment/state") {
        const submissions = Array.isArray(params?.submissions) ? params.submissions : [];
        const targetThreadId = eventThreadId ?? threadIdRef.current;
        if (!targetThreadId) return;
        updateThreadMessages(targetThreadId, current=>current.map(item=>{
          const submission=submissions.find((s:{clientMessageId:string})=>s.clientMessageId===item.id);
          return submission?{...item,attachments:submission.attachments}:item;
        })); return;
      }
      if (event.kind === "connection" && event.state === "offline") {
        recoveryScope.disconnect();
        setModelsLoading(false);
        setApprovals([]);
        setRecoveryStatus(undefined);
        timingStoreRef.current?.uncertain();
        refreshTimings();
        setAppState(event.retryable===false?"error":"offline");
        if(event.retryable===false){
          questionDrafts.forget();
          const error=event.uiError ?? event.error ?? uiMessage("本机授权已失效，请在设置中重新配对。");
          setAppError(error);setConfigReady(false);
          setMessages(current=>[...current,{id:crypto.randomUUID(),role:"system",content:formatMessage(error),uiMessage:error}]);
        }
        setDeviceState("offline");
        for (const id of runningThreadIdsRef.current) reconnectThreadIdsRef.current.add(id);
        runtimeWorkRef.current.clear();
        setRuntimeWorkCount(0);
        setRunningThreadIds(new Set());
        setTurnIdsByThread(new Map());
        return;
      }
      if (event.kind === "connection" && event.state === "reconnecting") {
        setAppState("reconnecting");
        setDeviceState("offline");
        const attempt = event.attempt;
        setMessages((current) => [...current, { id: crypto.randomUUID(), role: "system", content: attempt ? t("中央连接已断开，正在重连（第 {{p0}} 次）……", { p0: attempt }) : t("中央连接已断开，正在重连……"), uiMessage: attempt ? uiMessage("中央连接已断开，正在重连（第 {{p0}} 次）……", { p0: attempt }) : uiMessage("中央连接已断开，正在重连……") }]);
        return;
      }
      if (event.kind === "connection" && event.state === "online") {
        // Preserve the selected Thread and its draft. Restoring a session
        // may read history and reattach subscriptions, never replay a write.
        setAppState("online");
        // gateway.ready/device.status already reported this connection's
        // device state; initialization completion must not overwrite it.
        const activeThreadId = threadIdRef.current;
        setMessages((current) => [...current, { id: crypto.randomUUID(), role: "system", content: activeThreadId ? t("中央连接已恢复，正在恢复当前 Thread；中断中的写操作不会自动重试。") : t("中央连接已恢复，请创建或恢复 Thread 后继续。"), uiMessage: activeThreadId ? uiMessage("中央连接已恢复，正在恢复当前 Thread；中断中的写操作不会自动重试。") : uiMessage("中央连接已恢复，请创建或恢复 Thread 后继续。") }]);
        const codexia = codexiaRef.current;
        if (codexia) void refreshModels(codexia);
        if (codexia) {
          const epoch = recoveryScope.connection;
          const restored = activeThreadId ? restoreSession(codexia, activeThreadId, "reconnect") : Promise.resolve();
          void restored.then(() => {
            if (codexiaRef.current !== codexia || recoveryScope.connection !== epoch) return;
            for (const id of reconnectThreadIdsRef.current) if (id !== activeThreadId) void recoverBackground(codexia, id);
            reconnectThreadIdsRef.current.clear();
          });
        }
        return;
      }
      if (message.method === "gateway/sequenceGap") {
        const gap = asRecord(message.params);
        setMessages((current) => [...current, { id: crypto.randomUUID(), role: "system", content: t("检测到事件流缺口（收到序号 {{p0}}），请刷新 Thread 历史。", { p0: String(gap?.received ?? "?") }), uiMessage: uiMessage("检测到事件流缺口（收到序号 {{p0}}），请刷新 Thread 历史。", { p0: String(gap?.received ?? "?") }) }]);
        return;
      }

      if (message.id !== undefined && message.method === "item/tool/call") {
        void handleDynamicToolCall(message);
        return;
      }

      if (event.kind === "approval") {
        const { kind } = event.approval;
        if (kind === "user-input") questionDrafts.attach(event.approval.id, event.approval.params);
        setApprovals((current) => [...current.filter((item) => item.id !== event.approval.id), event.approval]);
        setApprovalResponse(kind === "user-input" ? '{"answers":{}}' : '{"decision":"accept"}');
        if (eventThreadId && eventThreadId !== threadIdRef.current) {
          setBackgroundNotices((current) => [...current.filter((notice) => notice.threadId !== eventThreadId), { id: crypto.randomUUID(), threadId: eventThreadId, approvalId:event.approval.id, message: uiMessage("后台对话需要你的确认") }].slice(-3));
        }
        return;
      }

      if (event.kind === "approval-resolved") {
        if (params?.status !== "suspended") questionDrafts.forget(event.requestId);
        setApprovals((current) => current.filter((item) => item.id !== event.requestId));
        return;
      }

      if (eventThreadId && eventThreadId !== threadIdRef.current) {
        if (message.method === "item/agentMessage/delta") {
          const delta = typeof params?.delta === "string" ? params.delta : typeof params?.text === "string" ? params.text : "";
          appendAssistantDelta(delta, eventThreadId, typeof params?.itemId === "string" ? params.itemId : undefined, eventTurnId);
        } else if (turnFinished) {
          const status = typeof eventTurn?.status === "string" ? eventTurn.status : message.method?.replace("turn/", "") ?? "completed";
          updateThreadMessages(eventThreadId, (current) => eventTurnId ? current.some(row => row.id === `timing-${eventTurnId}`) ? current : [...current, { id: `timing-${eventTurnId}`, role: "system", content: "", turnId: eventTurnId, timingOnly: true }] : [...current, { id: crypto.randomUUID(), role: "system", content: t("回合 {{p0}}", { p0: status }), uiMessage: uiMessage("回合 {{p0}}", { p0: status }) }]);
        }
        return;
      }

      if (message.method === "item/agentMessage/delta") {
        const delta = typeof params?.delta === "string" ? params.delta : typeof params?.text === "string" ? params.text : "";
        const targetThreadId = eventThreadId ?? threadIdRef.current;
        if (targetThreadId) appendAssistantDelta(delta, targetThreadId, typeof params?.itemId === "string" ? params.itemId : undefined, eventTurnId);
      } else if (turnFinished) {
        const turn = asRecord(params?.turn);
        const status = typeof turn?.status === "string" ? turn.status : message.method?.replace("turn/", "") ?? "completed";
        setMessages((current) => eventTurnId ? current.some(row => row.id === `timing-${eventTurnId}`) ? current : [...current, { id: `timing-${eventTurnId}`, role: "system", content: "", turnId: eventTurnId, timingOnly: true }] : [...current, { id: crypto.randomUUID(), role: "system", content: t("回合 {{p0}}", { p0: status }), uiMessage: uiMessage("回合 {{p0}}", { p0: status }) }]);
      } else if (message.method === "error" || message.error) {
        const failedThreadId = eventThreadId ?? threadIdRef.current;
        if (failedThreadId) {
          if (params?.willRetry !== true) { timingStoreRef.current?.uncertain(failedThreadId); refreshTimings(); }
          runtimeWorkRef.current.delete(`turn:${failedThreadId}`);
          updateThreadRunning(failedThreadId, false);
          setRuntimeWorkCount(runtimeWorkRef.current.size);
        }
        const turnError = asRecord(params?.error);
        const errorMessage = typeof turnError?.message === "string" ? turnError.message : message.error?.message ?? t("App Server 返回错误");
        setMessages((current) => [
          ...current,
          { id: crypto.randomUUID(), role: "system", content: errorMessage },
        ]);
      }
    },
    [appendAssistantDelta, handleDynamicToolCall, refreshModels, recoveryScope, restoreSession, recoverBackground, updateThreadMessages, updateThreadRunning, updateThreadTurnId, refreshTimings],
  );

  const disconnectAppServer = useCallback(() => {
    recoveryScope.disconnect();
    setRecoveryStatus(undefined);
    setModelsLoading(false);
    timingStoreRef.current?.uncertain();
    refreshTimings();
    connectionGenerationRef.current += 1;
    connectionInFlightRef.current = false;
    appUnsubscribeRef.current?.();
    appUnsubscribeRef.current = undefined;
    appClientRef.current?.close();
    appClientRef.current = undefined;
    codexiaRef.current = undefined;
    setAppState("offline");
    setPlatformCapabilities({});
    setEngineState("unknown");
    setThreadId(undefined);
    threadIdRef.current = undefined;
    setTurnIdsByThread(new Map());
    setApprovals([]);
    questionDrafts.forget();
    setUncertainSubmissions(new Map());
    pendingDraftIds.current.clear();
    setApprovalResponse('{"decision":"accept"}');
    reconnectThreadIdsRef.current.clear();
    runtimeWorkRef.current.clear();
    setRuntimeWorkCount(0);
    setRunningThreadIds(new Set());
    setExecutions([]);
    setThreadBusy(undefined);
    resetThreadList();
    archivedThreadsLoadingRef.current = false;
    setArchivedThreadsLoading(false);
    setArchiveComplete(false);
    setArchiveError("");
    setArchiveNotice("");
    setDeviceState("offline");
    setThreads([]);
    setArchivedThreads([]);
  }, [resetThreadList]);

  const refreshArchivedThreads = useCallback(async () => {
    const codexia = codexiaRef.current;
    if (!codexia || appState !== "online" || archivedThreadsLoadingRef.current) return;
    archivedThreadsLoadingRef.current = true;
    setArchivedThreadsLoading(true);
    setArchiveComplete(false);
    setArchiveError("");
    setArchiveNotice("");
    try {
      const fetched = (await loadArchivedChats(codexia, () => codexiaRef.current === codexia, threadSummariesFromResult))
        .filter((thread) => !restoredThreadIdsRef.current.has(thread.id));
      setArchivedThreads((current) => {
        const fetchedIds = new Set(fetched.map((thread) => thread.id));
        return [...fetched, ...current.filter((thread) => archivedThreadIdsRef.current.has(thread.id) && !fetchedIds.has(thread.id))];
      });
      setArchiveComplete(true);
    } catch (error) {
      if (codexiaRef.current === codexia) setArchiveError(errorMessage(error));
    } finally {
      if (codexiaRef.current === codexia) {
        archivedThreadsLoadingRef.current = false;
        setArchivedThreadsLoading(false);
      }
    }
  }, [appState]);

  useEffect(() => {
    if (appState === "online" && activePage === "settings" && settingsSection === "conversations") {
      void refreshArchivedThreads();
    }
  }, [activePage, appState, refreshArchivedThreads, settingsSection]);

  const renameThread = useCallback((thread: ThreadSummary) => {
    setRenameTarget(thread);
    setRenameDraft(threadDisplayTitle(thread));
  }, []);

  const confirmRenameThread = useCallback(async () => {
    const codexia = codexiaRef.current;
    const thread = renameTarget;
    const nextName = renameDraft.trim();
    if (!codexia || !thread || !nextName || nextName === threadDisplayTitle(thread)) return;
    setThreadBusy(`${thread.id}:rename`);
    setAppError("");
    try {
      await codexia.threadRename(thread.id, nextName);
      setThreads((current) => current.map((item) => item.id === thread.id ? { ...item, name: nextName } : item));
      setRenameTarget(undefined);
      setRenameDraft("");
    } catch (error) {
      setAppError(errorMessage(error));
    } finally {
      setThreadBusy(undefined);
    }
  }, [renameDraft, renameTarget]);

  const closeRenameDialog = useCallback(() => {
    if (threadBusy?.endsWith(":rename")) return;
    setRenameTarget(undefined);
    setRenameDraft("");
  }, [threadBusy]);

  const archiveThread = useCallback(async (thread: ThreadSummary) => {
    const codexia = codexiaRef.current;
    if (!codexia || thread.archived) return;
    if (runtimeWorkRef.current.has(`turn:${thread.id}`)) {
      setAppError(uiMessage("运行中的对话不能归档，请先等待完成或中断该对话"));
      return;
    }
    setThreadBusy(`${thread.id}:archive`);
    setAppError("");
    try {
      try {
        const affected = await checkAgentImpact(codexia.transport,thread.id,"archive");
        if (affected === null) return;
        if (codexiaRef.current !== codexia) throw new UiError("连接已变化，请关闭弹窗并刷新列表后重试。");
        await codexia.threadArchive(thread.id,affected);
      } catch (error) {
        if (!isMissingRolloutError(error)) throw error;
      }
      archivedThreadIdsRef.current.add(thread.id);
      restoredThreadIdsRef.current.delete(thread.id);
      setThreads((current) => current.filter((item) => item.id !== thread.id));
      setArchivedThreads((current) => [{ ...thread, archived: true }, ...current.filter((item) => item.id !== thread.id)]);
      if (thread.id === threadIdRef.current) {
        persistCurrentDraft();
        recoveryScope.deselect();
        setRecoveryStatus(undefined);
        setThreadId(undefined);
        threadIdRef.current = undefined;
        updateThreadTurnId(thread.id, undefined);
        restoreThreadDraft(undefined);
        setMessages([]);
      }
    } catch (error) {
      setAppError(errorMessage(error));
    } finally {
      setThreadBusy(undefined);
    }
  }, [persistCurrentDraft, restoreThreadDraft, updateThreadTurnId, checkAgentImpact]);

  const restoreThread = useCallback(async (thread: ThreadSummary) => {
    const codexia = codexiaRef.current;
    if (!codexia || !thread.archived) return;
    setThreadBusy(`${thread.id}:unarchive`);
    setArchiveError("");
    setArchiveNotice("");
    try {
      try {
        const affected = await checkAgentImpact(codexia.transport,thread.id,"restore");
        if (affected === null) return;
        if (codexiaRef.current !== codexia) throw new UiError("连接已变化，请关闭弹窗并刷新列表后重试。");
        await codexia.threadUnarchive(thread.id,affected);
      } catch (error) {
        if (!isMissingRolloutError(error)) throw error;
      }
      if (codexiaRef.current !== codexia) return;
      archivedThreadIdsRef.current.delete(thread.id);
      restoredThreadIdsRef.current.add(thread.id);
      setArchivedThreads((current) => current.filter((item) => item.id !== thread.id));
      setThreads((current) => [{ ...thread, archived: false }, ...current.filter((item) => item.id !== thread.id)]);
      setArchiveNotice(uiMessage("已取消归档，可在主页继续聊天。"));
    } catch (error) {
      if (codexiaRef.current === codexia) setArchiveError(errorMessage(error));
    } finally {
      if (codexiaRef.current === codexia) setThreadBusy(undefined);
    }
  }, [checkAgentImpact]);

  const deleteThread = useCallback(async (thread: ThreadSummary, expectedClient: CodexiaGatewayAdapter | undefined) => {
    const codexia = codexiaRef.current;
    if (!codexia || codexia !== expectedClient) throw new UiError("连接已变化，请关闭弹窗并刷新列表后重试。");
    if (!codexia.transport.connected) throw new UiError("中央连接已断开，请恢复连接并核对列表后重试。");
    if (runtimeWorkRef.current.has(`turn:${thread.id}`)) {
      throw new UiError("运行中的对话不能删除，请先等待完成或中断该对话。");
    }
    setThreadBusy(`${thread.id}:delete`);
    setAppError("");
    try {
      try {
        const affected = await checkAgentImpact(codexia.transport,thread.id,"delete");
        if (affected === null) return false;
        if (codexiaRef.current !== codexia) throw new UiError("连接已变化，请关闭弹窗并刷新列表后重试。");
        await codexia.threadDelete(thread.id,affected);
      } catch (error) {
        if (!isMissingRolloutError(error)) throw error;
      }
      if (codexiaRef.current !== codexia) throw new UiError("连接已变化，请关闭弹窗并刷新列表核对删除结果。");
      timingStoreRef.current?.removeThread(thread.id);
      refreshTimings();
      archivedThreadIdsRef.current.delete(thread.id);
      restoredThreadIdsRef.current.delete(thread.id);
      setArchivedThreads((current) => current.filter((item) => item.id !== thread.id));
    } finally {
      if (codexiaRef.current === codexia) setThreadBusy(undefined);
    }
  }, [checkAgentImpact]);

  const confirmArchiveDelete = async () => {
    if (!deleteTarget) return;
    const target = deleteTarget;
    let failed = 0;
    let firstError: unknown = "";
    setArchiveNotice("");
    for (const thread of target.threads) {
      if (target.completed.has(thread.id)) continue;
      setDeleteProgress(uiMessage("已删除 {{p0}} / {{p1}} 个聊天", { p0: target.completed.size, p1: target.threads.length }));
      try {
        if (await deleteThread(thread, target.client) === false) {
          // Cancelling a child-impact preview stops the whole batch, including later roots.
          const progress=uiMessage("已删除 {{p0}} / {{p1}} 个聊天", {p0:target.completed.size,p1:target.threads.length});
          setArchiveNotice(progress+" · "+(currentLanguage()==="en"?"Cancelled. Check the archived list.":"已取消，请核对已归档列表。"));
          return;
        }
        target.completed.add(thread.id);
      } catch (error) {
        failed++;
        firstError ||= error;
        if (codexiaRef.current !== target.client || !target.client?.transport.connected) break;
      }
    }
    setDeleteProgress(uiMessage("已删除 {{p0}} / {{p1}} 个聊天", { p0: target.completed.size, p1: target.threads.length }));
    if (failed) throw target.all ? new UiError("已删除 {{p0}} 个，{{p1}} 个未删除。{{p2}}", { p0: target.completed.size, p1: target.threads.length - target.completed.size, p2: errorMessage(firstError) }) : firstError;
    setArchiveNotice(uiMessage("已删除 {{p0}} 个已归档聊天。", { p0: target.completed.size }));
  };

  const connectAppServer = useCallback(async (overrideUrl?: string, preferredThreadId?: string) => {
    if (connectionInFlightRef.current) return false;
    disconnectAppServer();
    timingStoreRef.current?.useScope(timingScope((overrideUrl ?? appUrl).trim()));
    refreshTimings();
    const generation = ++connectionGenerationRef.current;
    connectionInFlightRef.current = true;
    setAppError("");
    setAppState("connecting");
    const client: RpcClient = mode === "central-gateway"
      ? new PlatformGatewayClient((overrideUrl ?? appUrl).trim(), undefined, { autoReconnect: true })
      : new AppServerClient(appUrl.trim());
    const codexia = new CodexiaGatewayAdapter(client);
    appClientRef.current = client;
    codexiaRef.current = codexia;
    appUnsubscribeRef.current = codexia.subscribeUi(handleAppServerMessage);
    try {
      await codexia.initialize();
      if (connectionGenerationRef.current !== generation) return;

      const epoch = recoveryScope.connection;
      await refreshModels(codexia);
      if (connectionGenerationRef.current !== generation || epoch !== recoveryScope.connection) return;

      const summaries = await initialThreads(codexia, preferredThreadId);
      if (connectionGenerationRef.current !== generation || epoch !== recoveryScope.connection) return;
      const nextThreadId = summaries.find(thread => thread.id === preferredThreadId)?.id ?? summaries[0]?.id;
      setThreadId(nextThreadId);
      threadIdRef.current = nextThreadId;
      setMessages([]);
      setThreads(summaries);
      if (nextThreadId) {
        const issue = await restoreSession(codexia, nextThreadId, "initial");
        if (connectionGenerationRef.current !== generation || epoch !== recoveryScope.connection) return;
        if (issue?.state === "unavailable" && threadIdRef.current === nextThreadId) {
          setAppError(issue.notice);
          setRecoveryStatus(undefined);
          threadIdRef.current = undefined;
          setThreadId(undefined);
          setMessages([]);
        }
      }
      setAppState("online");
      return true;
    } catch (error) {
      client.close();
      if (connectionGenerationRef.current === generation) {
        if (appClientRef.current === client) appClientRef.current = undefined;
        appUnsubscribeRef.current?.();
        appUnsubscribeRef.current = undefined;
        setAppState("error");
        setAppError(errorMessage(error));
      }
      return false;
    } finally {
      if (connectionGenerationRef.current === generation) connectionInFlightRef.current = false;
    }
  }, [appUrl, disconnectAppServer, handleAppServerMessage, initialThreads, mode, refreshModels, restoreSession, recoveryScope]);

  const configBusy = sending || uncertainSubmissions.size > 0 || approvals.length > 0 || attachments.adding || Boolean(threadBusy) || runtimeWorkCount > 0 || messages.some(message => message.outputs?.some(output => output.status === "saving"));
  const updateEnabled = desktopRuntime && mode === "central-gateway" && configReady && !configApplying && !configLoading;
  const clientUpdate = useClientUpdates(`${runtimeConfig?.effective.gatewayUrl}:${runtimeConfig?.effective.deviceId}`, updateEnabled);
  const updateBusy = configBusy || runningThreadIds.size > 0 || Boolean(composer.trim()) || attachments.drafts.length > 0 || [...threadDraftsRef.current.values()].some(d => d.text.trim() || d.attachments.length);
  const applyRuntimeConfig = async (selectedConfig?: DesktopConfig) => {
    if (configApplyingRef.current || configLoadingRef.current || configBusy || !runtimeConfig) return false;
    configApplyingRef.current = true; setConfigApplying(true); setConfigError(""); setConfigNotice("");
    const previousUrl = runtimeConfig.uiGatewayUrl;
    const previousThread = threadIdRef.current;
    try {
      // Check a restored/running Turn before changing the target workspace.
      if (previousThread && codexiaRef.current && appState === "online") {
        const history = await codexiaRef.current.threadRead(previousThread);
        syncRuntimeHistory(previousThread, history.result);
        if (runtimeWorkRef.current.size) throw new UiError("任务或文件保存尚未结束，请完成后再应用配置");
      }
      disconnectAppServer();
      const view = await invoke<ConfigView>("apply_desktop_config", { config: selectedConfig ?? configDraft });
      setRuntimeConfig(view); setConfigDraft(view.saved); setAppUrl(view.uiGatewayUrl); setConfigReady(true);
      if (previousUrl !== view.uiGatewayUrl) {
        archivedThreadIdsRef.current.clear(); restoredThreadIdsRef.current.clear(); runtimeWorkRef.current.clear(); setRuntimeWorkCount(0); setRunningThreadIds(new Set()); setMessages([]);
      }
      setConfigNotice(uiMessage("配置已保存，Local Agent 已启动，正在连接中央网关…"));
      const connected = await connectAppServer(view.uiGatewayUrl, previousUrl === view.uiGatewayUrl ? previousThread : undefined);
      setConfigNotice(connected ? uiMessage("配置已保存并应用。中央网关已连接；设备在线状态见上方。") : uiMessage("配置已保存，Local Agent 已启动；中央连接失败，请重试连接或修改地址后重新应用。"));
      return Boolean(connected);
    } catch (error) {
      setConfigError(errorMessage(error));
      try {
        const current = await invoke<ConfigView>("desktop_config"); setRuntimeConfig(current); setAppUrl(current.uiGatewayUrl);
        setConfigReady(!current.needsSetup && !current.error);
        if (!current.needsSetup && current.running && !appClientRef.current) await connectAppServer(previousUrl, previousThread);
      }
      catch { /* Preserve the explicit apply error; the reload button remains available. */ }
      return false;
    } finally { configApplyingRef.current = false; setConfigApplying(false); }
  };

  // Central Gateway is the product's primary transport. Start its handshake
  // as soon as the project opens; development-only transports remain manual.
  useEffect(() => {
    if (mode !== "central-gateway" || !configReady || configApplyingRef.current || appClientRef.current) return;
    void connectAppServer();
  }, [mode, configReady]);

  useEffect(() => disconnectAppServer, [disconnectAppServer]);

  useLayoutEffect(() => {
    const surface = conversationSurfaceRef.current;
    const composerElement = composerRef.current;
    const messagesElement = messageListRef.current;
    if (!surface || !composerElement || !messagesElement) return;
    const approvalElement = surface.querySelector<HTMLElement>(".approval-card, .user-input-questions");
    let frame = 0;
    const measure = () => {
      surface.style.setProperty("--composer-height", `${composerElement.getBoundingClientRect().height}px`);
      if (approvalElement) {
        const { marginTop, marginBottom } = getComputedStyle(approvalElement);
        surface.style.setProperty("--approval-height", `${approvalElement.getBoundingClientRect().height + parseFloat(marginTop) + parseFloat(marginBottom)}px`);
      } else surface.style.setProperty("--approval-height", "0px");
      window.cancelAnimationFrame(frame);
      if (followMessagesRef.current) frame = window.requestAnimationFrame(() => {
        if (followMessagesRef.current) messagesElement.scrollTo({ top: messagesElement.scrollHeight, behavior: "auto" });
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(composerElement);
    observer.observe(surface);
    if (approvalElement) observer.observe(approvalElement);
    measure();
    return () => { observer.disconnect(); window.cancelAnimationFrame(frame); };
  }, [activePage, approval?.id]);

  // Markdown and logs can change height after the network event is committed.
  // Observe the rendered tail, not every token. An upward scroll cancels following.
  const tailId = messages.at(-1)?.id;
  useLayoutEffect(() => {
    const element = messageListRef.current;
    if (!element) return;
    if (scrollThreadRef.current !== threadId) {
      scrollThreadRef.current = threadId;
      followMessagesRef.current = true;
      setShowLatest(false);
    }
    const follow = () => {
      if (followMessagesRef.current) element.scrollTop = element.scrollHeight;
    };
    const observer = new ResizeObserver(follow);
    if (element.lastElementChild) observer.observe(element.lastElementChild);
    // A later system notice can follow a still-streaming turn.
    const activeTurn = element.querySelector(".conversation-turn[data-running=true]");
    if (activeTurn) observer.observe(activeTurn);
    follow();
    return () => observer.disconnect();
  }, [threadId, activePage, tailId, turnId, turnRunning, timingVersion]);

  const sendSteering = useCallback(async () => {
    const codexia = codexiaRef.current;
    if (executionBlocked) return;
    if (engineState === "unavailable" || !codexia || !threadId || (!composer.trim() && !attachments.drafts.length) || sendGuard.current || uncertainSubmission || appState !== "online") return;
    if (mode !== "central-gateway") { setAppError(uiMessage("运行中追加需要中央网关连接")); return; }
    if (!turnId) { setAppError(uiMessage("当前轮次尚未确认，请等待启动完成或重新选择对话")); return; }
    const target = threadId;
    const epoch = recoveryScope.connection;
    const current = () => epoch === recoveryScope.connection && codexiaRef.current === codexia && threadIdRef.current === target;
    let submitted = false;
    const selectedSkills = new Map<string, {id:string;revision:number}>();
    for (const mention of composerDoc.mentions) {
      const skill = skillService.rows.find(row => row.id === mention.id);
      if (!skill?.enabled || skill.revision !== mention.revision) { setAppError(uiMessage("技能 {{p0}} 已更新、停用或移除，请删除标记并重新选择；草稿已保留", {p0:mention.name})); return; }
      selectedSkills.set(mention.id, {id:mention.id,revision:mention.revision});
    }
    if (attachments.drafts.length && deviceState !== "online") { setAppError(uiMessage("Local Agent 离线，请等待设备上线后重试")); return; }
    const text = composer;
    const clientMessageId = crypto.randomUUID();
    restoreComposerFocusRef.current = composerInputRef.current;
    sendGuard.current = true; cancelSendRef.current = false; steeringRequestRef.current = true; setSendingAttachments(attachments.drafts.length > 0); setSending(true); setSendStage(uiMessage("正在追加要求…")); setAppError("");
    const delivery = (state: ChatMessage["delivery"]) => updateThreadMessages(target, rows => rows.map(row => row.id === clientMessageId ? {...row,delivery:state} : row));
    updateThreadMessages(target, rows => [...rows,{id:clientMessageId,role:"user",content:text,delivery:"sending",turnId}]);
    const accepted = () => {
      delivery("sent");
      sidebarOrder.activity(target, `message:${clientMessageId}`);
      threadDraftsRef.current.set(target, {text:"",attachments:[]});
      if (threadIdRef.current === target) { setComposer(""); attachments.setDrafts([]); }
      updateUncertainSubmission(target, undefined);
    };
    const unknown = () => {
      if (codexiaRef.current !== codexia) return;
      pendingDraftIds.current.add(clientMessageId);
      delivery("unknown");
      updateUncertainSubmission(target, {id:clientMessageId,threadId:target});
    };
    try {
      const refs = await attachments.prepare(deviceId);
      const identity = refs.length ? await localAttachment<{deviceKey:string}>("attachment/identity") : undefined;
      if (cancelSendRef.current) throw new UiError("已取消附件准备，草稿已保留");
      if (!current()) throw new UiError("连接已变化，消息尚未发出，草稿已保留。");
      updateThreadMessages(target, rows => rows.map(row => row.id === clientMessageId ? {...row,attachments:refs.map(ref=>({...ref,deviceId,state:"referenced" as const}))} : row));
      submitted = true;
      const reply = await codexia.turnSteer({threadId:target,expectedTurnId:turnId,clientMessageId,input:[{type:"text",text}],attachments:refs,...(identity?{deviceKey:identity.deviceKey}:{}),...(selectedSkills.size?{skills:[...selectedSkills.values()]}:{})});
      if (!current()) return unknown();
      const result = asRecord(reply.result);
      const submission = asRecord(result?.submission);
      // Reflect confirmed attachment reads without waiting for a history refresh.
      updateThreadMessages(target, rows => rows.map(row => row.id === clientMessageId ? {
        ...row, ...(typeof result?.turnId === "string" ? {turnId:result.turnId} : {}),
        ...(Array.isArray(submission?.attachments) ? {attachments:submission.attachments as ChatMessage["attachments"]} : {}),
      } : row));
      // turn/steer emits no new turn/started. Existing lifecycle events remain authoritative.
      accepted();
    } catch (error) {
      if (codexiaRef.current !== codexia) return;
      if (submitted && !current()) return unknown();
      setAppError(errorMessage(error));
      if (!submitted) { delivery("failed"); return; }
      const issue = recoveryIssue(target, error);
      if (issue) setRecoveryStatus(issue);
      try {
        const status = asRecord((await codexia.transport.request("message/status", {threadId:target,clientMessageId})).result);
        if (!current()) return unknown();
        if (status?.status === "sent") { accepted(); setAppError(""); }
        else if (confirmedNotSubmitted(status?.status, error)) { delivery("failed"); updateUncertainSubmission(target, undefined); }
        else unknown();
        if (!issue) await restoreSession(codexia, target, "retry");
      } catch {
        unknown();
      }
    } finally { sendGuard.current = false; steeringRequestRef.current = false; setSending(false); setSendingAttachments(false); setSendStage(""); }
  }, [threadId,turnId,composerDoc,composer,uncertainSubmission,appState,engineState,mode,attachments,deviceId,deviceState,skillService.rows,updateThreadMessages,updateUncertainSubmission,restoreSession,recoveryScope,executionBlocked]);

  const sendTurn = useCallback(async (approvedPlan = false) => {
    if (configApplyingRef.current || permissionSaving || executionBlocked) return;
    const computerRequest=mode==="central-gateway"&&!approvedPlan&&computerMention.test(composer);
    if(computerRequest&&!composer.replace(computerMention,"").trim()&&!attachments.drafts.length){
      setAppError(currentLanguage()==="en"?"Add the app name and what you want to do.":"请补充要使用的应用和具体任务。");
      return;
    }
    if (turnRunning) { if (!threadBusy && !attachments.adding) await sendSteering(); return; }
    const text = approvedPlan ? [t("请按上述计划开始实施。"),composer].filter(Boolean).join("\n\n") : composer;
    const selectedCollaboration = approvedPlan ? "default" : collaboration;
    const codexia = codexiaRef.current;
    if (engineState === "unavailable" || (!text.trim() && !attachments.drafts.length) || !codexia || appState !== "online" || turnRunning || threadBusy || sendGuard.current || attachments.adding || uncertainSubmission) return;
    const selected=appModel.trim()?models.find(item=>item.model===appModel.trim()||item.id===appModel.trim()):models.find(item=>item.isDefault)??models[0];
    const effectiveModel=selected?.model||appModel.trim();
    if((models.length&&!selected)||(!effectiveModel&&selectedCollaboration==="plan")){
      setAppError(currentLanguage()==="en"?"Select an available model. Your draft was kept.":"请重新选择可用模型，草稿已保留。");return;
    }
    if(((computerRequest&&selectedCollaboration!=="plan")||attachments.drafts.some(item=>item.kind==="image"))&&selected?.inputModalities&&!selected.inputModalities.includes("image")){
      setAppError(currentLanguage()==="en"?"Choose a model that accepts images. Your draft was kept.":"请选择支持图片输入的模型，草稿已保留。");return;
    }
    const selectedSkills = new Map<string, {id:string;revision:number}>();
    for (const mention of composerDoc.mentions) {
      const skill = skillService.rows.find(row => row.id === mention.id);
      if (!skill?.enabled || skill.revision !== mention.revision) { setAppError(uiMessage("技能 {{p0}} 已更新、停用或移除，请删除标记并重新选择；草稿已保留", { p0: mention.name })); return; }
      selectedSkills.set(mention.id, {id:mention.id,revision:mention.revision});
    }
    if (attachments.drafts.length && deviceState !== "online") { setAppError(uiMessage("Local Agent 离线，请等待设备上线后重试")); return; }
    sendGuard.current = true; cancelSendRef.current = false;
    restoreComposerFocusRef.current = composerInputRef.current;
    setSendingAttachments(attachments.drafts.length > 0);
    setSending(true); setSendStage(attachments.drafts.length ? uiMessage("正在客户端校验附件") : ""); setAppError("");
    const clientMessageId = crypto.randomUUID();
    let submitted = false;
    let targetThreadId = threadId;
    const epoch = recoveryScope.connection;
    const current = () => epoch === recoveryScope.connection && codexiaRef.current === codexia && threadIdRef.current === targetThreadId;
    const unknown = (id: string) => {
      if (codexiaRef.current !== codexia) return;
      pendingDraftIds.current.add(clientMessageId);
      updateUncertainSubmission(id, {id:clientMessageId,threadId:id});
    };
    const creatingThread = !targetThreadId;
    if (targetThreadId) updateThreadRunning(targetThreadId, true);
    if (creatingThread) setThreadBusy("__new__:create");
    try {
      const refs = await attachments.prepare(deviceId);
      const identity = refs.length ? await localAttachment<{deviceKey:string}>("attachment/identity") : undefined;
      if (cancelSendRef.current) throw new UiError("已取消附件准备，草稿已保留");
      if (!current()) throw new UiError("连接已变化，消息尚未发出，草稿已保留。");
      if (!targetThreadId) {
        const project = draftProject ? projectService.projects.find(p => p.id === draftProject.id) : undefined;
        if (draftProject && (!project || !platformCapabilities.projects)) throw new UiError("项目暂不可用，请刷新项目列表或重新选择项目；草稿已保留");
        const response = await codexia.threadStart({
          ...(platformCapabilities.deviceApproval ? {permissionMode:permission} : {}),
          ...(project ? {projectId:project.id,projectRevision:project.revision} : {}),
          ...(effectiveModel ? {model:effectiveModel} : {}),
          ...(appServiceTier.trim() ? { serviceTier: appServiceTier.trim() } : {}),
          ...(mode !== "central-gateway" && appCwd.trim() ? { cwd: appCwd.trim() } : {}),
        });
        if (!current()) throw new UiError("连接已变化，消息尚未发出，草稿已保留。");
        targetThreadId = threadIdFromResult(response.result);
        if (!targetThreadId) throw new UiError("thread/start 返回中没有 thread.id");
        setThreadId(targetThreadId); threadIdRef.current = targetThreadId;
        setPermissionModes(current=>({...current,[targetThreadId!]:platformCapabilities.deviceApproval?permission:"ask"}));
        setThreads(current => [{id:targetThreadId!,preview:text || refs[0]?.name,updatedAt:new Date().toISOString(),clientProject:readProject(asRecord(asRecord(response.result)?.thread)?.clientProject)},...current.filter(t=>t.id!==targetThreadId)]);
        updateThreadRunning(targetThreadId, true);
      }
      if (cancelSendRef.current) throw new UiError("已取消附件准备，草稿已保留");
      if (!current()) throw new UiError("连接已变化，消息尚未发出，草稿已保留。");
      updateThreadMessages(targetThreadId, current => [...current,{id:clientMessageId,role:"user",content:text,attachments:refs.map(ref=>({...ref,deviceId,state:"referenced" as const})),createdAt:new Date().toISOString()}]);
      setSendStage(refs.some(ref=>ref.kind==="image")?uiMessage("正在通过 Agent 准备图片"):uiMessage("正在提交中央网关"));
      submitted = true;
      runtimeWorkRef.current.add(`turn:${targetThreadId}`); setRuntimeWorkCount(runtimeWorkRef.current.size);
      pendingMessageRef.current = {threadId:targetThreadId,clientMessageId};
      const response = await codexia.turnStart({
        threadId:targetThreadId, input:[{type:"text",text}],
        ...(platformCapabilities.planMode&&effectiveModel ? {collaborationMode:{mode:selectedCollaboration,settings:{model:effectiveModel, reasoning_effort:appEffort.trim()||null, developer_instructions:null}}} : {}),
        ...(mode === "central-gateway" ? {clientMessageId,attachments:refs,...(selectedSkills.size?{skills:[...selectedSkills.values()]}:{}),...(identity?{deviceKey:identity.deviceKey}:{})} : {}),
        ...(effectiveModel ? {model:effectiveModel} : {}),
        ...(appEffort.trim() ? {effort:appEffort.trim()} : {}),
        ...(appServiceTier.trim() ? {serviceTierForTurn:appServiceTier.trim()} : selected?{serviceTierForTurn:"default"}:{}),
      });
      if (!current()) return unknown(targetThreadId);
      const result = asRecord(response.result);
      const turn = asRecord(result?.turn);
      setCollaborationModes(current=>({...current,[targetThreadId!]:selectedCollaboration}));
      if (typeof turn?.id === "string") {
        timingStoreRef.current?.observe(targetThreadId, turn, "start");
        refreshTimings();
        updateThreadMessages(targetThreadId, rows => rows.map(row => row.id === clientMessageId ? { ...row, turnId: turn.id as string } : row));
      }
      const submission = asRecord(result?.submission);
      if (typeof turn?.id === "string") sidebarOrder.activity(targetThreadId, `turn:${turn.id}`);
      if (submission?.attachments) setMessages(current=>current.map(item=>item.id===clientMessageId?{...item,attachments:submission.attachments}:item));
      threadDraftsRef.current.set(targetThreadId, { text: "", attachments: [] });
      if (creatingThread) threadDraftsRef.current.delete(newDraftKey());
      setComposer(""); attachments.setDrafts([]);
      if (typeof turn?.id === "string") updateThreadTurnId(targetThreadId, turn.id);
    } catch (error) {
      if (codexiaRef.current !== codexia) return;
      if (!current() && submitted && targetThreadId) return unknown(targetThreadId);
      if (targetThreadId) updateThreadTurnId(targetThreadId, undefined);
      if (targetThreadId) updateThreadMessages(targetThreadId, current=>current.filter(item=>item.id!==clientMessageId));
      setAppError(errorMessage(error));
      if (!submitted && targetThreadId) updateThreadRunning(targetThreadId, false);
      if (submitted && targetThreadId && mode === "central-gateway") {
        const issue = recoveryIssue(targetThreadId, error);
        if (issue) setRecoveryStatus(issue);
        try {
          const status = asRecord((await codexia.transport.request("message/status",{threadId:targetThreadId,clientMessageId})).result);
          if (!current()) return unknown(targetThreadId);
          if (status?.status === "sent") {
            threadDraftsRef.current.set(targetThreadId, { text: "", attachments: [] });
            setComposer(""); attachments.setDrafts([]);
            await restoreSession(codexia, targetThreadId, "retry");
          } else if (!confirmedNotSubmitted(status?.status, error)) unknown(targetThreadId);
          else { runtimeWorkRef.current.delete(`turn:${targetThreadId}`); setRuntimeWorkCount(runtimeWorkRef.current.size); updateThreadRunning(targetThreadId, false); }
        } catch { unknown(targetThreadId); }
      } else if (submitted && targetThreadId) updateThreadRunning(targetThreadId, false);
    } finally {
      sendGuard.current=false;pendingMessageRef.current=undefined;setSending(false);setSendingAttachments(false);setSendStage("");
      if (creatingThread) setThreadBusy(undefined);
    }
  }, [executionBlocked,recoveryScope,restoreSession,permissionSaving,permission,platformCapabilities.deviceApproval,collaboration,models,platformCapabilities.planMode,draftProject,projectService.projects,platformCapabilities.projects,appCwd,appEffort,appModel,appServiceTier,appState,engineState,composerDoc,composer,skillService.rows,threadBusy,threadId,turnRunning,attachments,deviceId,deviceState,mode,uncertainSubmission,updateThreadMessages,updateThreadRunning,updateThreadTurnId,updateUncertainSubmission,sendSteering]);

  const reconcileSubmission = async () => {
    const client = codexiaRef.current;
    if (!uncertainSubmission || !client || sendGuard.current || recovery?.state === "restoring") return;
    const {id, threadId: target} = uncertainSubmission;
    const epoch = recoveryScope.connection;
    const current = () => client === codexiaRef.current && epoch === recoveryScope.connection && target === threadIdRef.current;
    sendGuard.current = true;
    setSending(true);
    try {
      // Query the durable receipt first. Missing history or an absent receipt
      // cannot turn a disconnected submission into permission to replay.
      const status = asRecord((await client.transport.request("message/status", {threadId:target, clientMessageId:id})).result);
      if (!current()) return;
      if (status?.status !== "sent" && !confirmedNotSubmitted(status?.status)) {
        setAppError(uiMessage("提交结果仍未确认，请稍后再次核对历史；草稿已保留"));
        return;
      }
      updateUncertainSubmission(target, undefined);
      if (status?.status === "sent" && pendingDraftIds.current.has(id)) {
        threadDraftsRef.current.set(target, {text:"", attachments:[]});
        setComposer("");
        attachments.setDrafts([]);
      }
      pendingDraftIds.current.delete(id);
      if (status?.status === "failed" && !composer.trim() && typeof status.content === "string") setComposer(status.content);
      await restoreSession(client, target, "retry");
      if (current() && status?.status === "failed") setAppError(uiMessage("该消息尚未提交，可以重试发送"));
    } catch (error) {
      if (current()) setAppError(errorMessage(error));
    } finally {
      setSending(false);
      sendGuard.current = false;
    }
  };

  const startNewConversation = useCallback((project?: ClientProject, initialSkill?: Skill, initialPrompt = "") => {
    setPermissionModes(current=>({...current,__new__:"auto"}));
    if (appState !== "online" || threadBusy || sendGuard.current) return;
    persistCurrentDraft();
    recoveryScope.deselect();
    setRecoveryStatus(undefined);
    setAppError("");
    setThreadId(undefined);
    threadIdRef.current = undefined;
    setDraftProject(project);
    // Keep the ordinary new-conversation draft when launching a skill from settings.
    newDraftSlotRef.current = initialSkill ? `__skill__:${crypto.randomUUID()}` : `__new__:${project?.id ?? ""}`;
    if (initialSkill) {
      setGoalDraft(false);
      const text = '$' + initialSkill.name;
      setComposerDoc({text:text+' '+initialPrompt,mentions:[{id:initialSkill.id,revision:initialSkill.revision,name:initialSkill.name,...(initialSkill.displayName?{displayName:initialSkill.displayName}:{}),start:0,end:text.length}]});
      attachments.setDrafts([]);
    } else restoreThreadDraft(undefined);
    setMessages([]);
  }, [appState, persistCurrentDraft, restoreThreadDraft, threadBusy, attachments]);

  const resumeThread = useCallback(async (nextThreadId: string) => {
    const codexia = codexiaRef.current;
    if (!codexia || appState !== "online" || threadBusy || sendGuard.current || nextThreadId === threadIdRef.current) return;
    persistCurrentDraft();
    setAppError("");
    setThreadId(nextThreadId);
    threadIdRef.current = nextThreadId;
    restoreThreadDraft(nextThreadId);
    setBackgroundNotices(current => current.filter(notice => notice.threadId !== nextThreadId));
    setMessages(threadMessageCacheRef.current.get(nextThreadId) ?? []);
    await restoreSession(codexia, nextThreadId, "manual");
  }, [appState, persistCurrentDraft, restoreThreadDraft, restoreSession, threadBusy]);

  const interruptTurn = useCallback(async () => {
    const codexia = codexiaRef.current;
    if (!codexia || !threadId) return;
    goalControl.cancelSave();
    try {
      await codexia.turnInterrupt({ threadId, ...(turnId ? { turnId } : {}) });
    } catch (error) {
      setAppError(errorMessage(error));
    }
  }, [threadId, turnId, goalControl.cancelSave]);

  const sendApprovalResponse = useCallback((response: unknown) => {
    const client = appClientRef.current;
    if (!client || !approval) return;
    try {
      client.respond(approval.id, response);
      setApprovals((current) => current.filter((item) => item.id !== approval.id));
    } catch (error) {
      setAppError(errorMessage(error));
    }
  }, [approval]);

  const decideApproval = useCallback((decision: "accept" | "acceptForSession" | "decline" | "cancel") => {
    sendApprovalResponse({ decision });
  }, [sendApprovalResponse]);

  const sendCustomApprovalResponse = useCallback(() => {
    setAppError("");
    try {
      sendApprovalResponse(JSON.parse(approvalResponse));
    } catch {
      setAppError(uiMessage("审批响应必须是合法 JSON"));
    }
  }, [approvalResponse, sendApprovalResponse]);

  const visibleThreads = sidebarOrder.rows;
  const threadIdCopy = useThreadIdCopy();
  const threadQuery = threadList.query.trim().toLowerCase();
  const recentThreads = useMemo(() => visibleThreads.filter(row => threadQuery ? matchesThread(row, threadQuery) : sidebarOrder.group(row) === null),
    [visibleThreads, threadQuery, sidebarOrder.group]);
  const currentProject = threadId ? threads.find(t => t.id === threadId)?.clientProject : projectService.projects.find(p => p.id === draftProject?.id) ?? draftProject;
  const renderThread = (thread: ThreadSummary) => {
                  const busy = threadBusy?.startsWith(`${thread.id}:`);
                  const running = runningThreadIds.has(thread.id);
                  const needsApproval = approvals.some((item) => item.threadId === thread.id);
                  const needsReconcile = uncertainSubmissions.has(thread.id);
                  const drop = threadDrag.drag?.target;
                  return <div key={thread.id} data-thread-id={thread.id} className={`conversation-item ${thread.id === threadId ? "active" : ""} ${thread.archived ? "archived" : ""} ${running ? "running" : ""} ${threadDrag.drag?.id === thread.id ? "thread-drag-source" : ""} ${drop?.anchor === thread.id && threadDrag.drag?.id !== thread.id ? drop.after ? "thread-drop-after" : "thread-drop-before" : ""}`}>
                    <button className="conversation-select" aria-current={thread.id === threadId ? "page" : undefined} onClick={() => { void resumeThread(thread.id); setSidebarOpen(false); }} disabled={sending || Boolean(busy) || Boolean(threadBusy)}>
                      <span className="conversation-copy"><strong title={threadDisplayTitle(thread)}>{threadDisplayTitle(thread)}</strong></span>
                    </button>
                    <div className="conversation-actions">{busy ? <span className="thread-spinner" aria-label={t("处理中")}>…</span> : needsApproval || needsReconcile ? <span className="conversation-attention" role="status" aria-label={needsApproval ? t("对话等待确认") : t("对话等待核对")} title={needsApproval ? t("这个对话需要你的确认") : t("这个对话的提交结果需要核对")}><span aria-hidden="true">!</span><span>{needsApproval ? t("待确认") : t("待核对")}</span></span> : running ? <span className="conversation-loading" role="status" aria-label={t("对话进行中")} title={t("Codex 正在处理这个对话")}><span className="conversation-loading-spinner" aria-hidden="true" /><span>{t("进行中")}</span></span> : null}<ThreadActions title={threadDisplayTitle(thread)} disabled={Boolean(threadBusy) || running || needsApproval || needsReconcile} copyId={() => threadIdCopy.copy(thread.id)} rename={() => void renameThread(thread)} archive={() => void archiveThread(thread)} /></div>
                  </div>;
  };
  const primaryConnectionState = mode === "fake-central" ? gateway.gateway : appState;
  const connectionTitle = mode === "central-gateway" ? t("中央网关") : mode === "local-app-server" ? t("本机 App Server") : "Fake Central";
  const connectionStateLabel = primaryConnectionState === "online" ? t("已连接") : primaryConnectionState === "connecting" ? t("连接中") : primaryConnectionState === "reconnecting" ? t("重连中") : primaryConnectionState === "error" ? t("连接错误") : t("未连接");
  const connectionOverview = <div className="connection-status-grid">
    <div className="connection-status-item"><strong>{connectionTitle}</strong><StatusPill value={primaryConnectionState}/></div>
    <div className="connection-status-item"><strong>{t("本机设备")}</strong><StatusPill value={deviceState} onlineLabel={t("在线")}/></div>
  </div>;
  const connectionAction = appState === "online" ? <button className="button-secondary" disabled={configApplying || configBusy} onClick={disconnectAppServer}>{t("断开连接")}</button> : <button className="button-secondary" disabled={configApplying || (desktopRuntime && mode === "central-gateway" && !configReady) || appState === "connecting" || appState === "reconnecting"} onClick={() => void connectAppServer()}>{appState === "connecting" ? t("正在连接…") : appState === "reconnecting" ? t("正在重连…") : appState === "error" ? t("重试连接") : t("连接")}</button>;
  const canStartConversation = mode !== "fake-central" && appState === "online" && engineState !== "unavailable";
  const selectedModel = appModel?models.find((model) => (model.model || model.id) === appModel || model.id === appModel):models.find(item=>item.isDefault)??models[0];
  const modelLabel = selectedModel?.displayName || selectedModel?.model || appModel || t("服务端默认模型");
  const reasoningOptions = selectedModel?.supportedReasoningEfforts ?? [];
  const serviceTierOptions = selectedModel?.serviceTiers ?? [];
  const selectedServiceTier = serviceTierOptions.find(tier => tier.id === appServiceTier);
  const acceleratedSpeed = selectedServiceTier && ["priority", "fast"].includes(selectedServiceTier.id);
  const speedIndicatorLabel = acceleratedSpeed ? t("加速模式：{{p0}}", { p0: selectedServiceTier.name }) : "";
  const visibleExecutions = executions.filter((execution) => !execution.threadId || execution.threadId === threadId);
  const threadTimings = threadId ? timingStoreRef.current?.forThread(threadId) ?? [] : [];
  const conversationGroups = groupConversation([...messages, ...visibleExecutions.filter(execution => !messages.some(row => row.executionId === execution.requestId)).map(execution => ({
    id: `execution-${execution.requestId}`, role: "assistant" as const, content: "", kind: "execution" as const, executionId: execution.requestId, turnId: execution.turnId,
  }))]);
  const createGoalThread = async ():Promise<string> => {
    if(threadIdRef.current)return threadIdRef.current;
    const client=codexiaRef.current;
    if(!client||appState!=="online"||threadBusy)throw new UiError("请先连接中央网关");
    const generation=recoveryScope.connection;
    setThreadBusy("__new__:goal");
    try {
      const project=draftProject?projectService.projects.find(p=>p.id===draftProject.id):undefined;
      if(draftProject&&!project)throw new UiError("项目暂不可用，请刷新项目列表或重新选择项目；草稿已保留");
      const response=await client.threadStart({...(platformCapabilities.deviceApproval?{permissionMode:permission}:{}),...(project?{projectId:project.id,projectRevision:project.revision}:{}),...(appModel?{model:appModel}:{}),...(appServiceTier?{serviceTier:appServiceTier}:{})});
      const id=threadIdFromResult(response.result);
      if(!id||generation!==recoveryScope.connection)throw new Error(t("目标对话创建结果待核对"));
      setThreadId(id);threadIdRef.current=id;
      setPermissionModes(current=>({...current,[id]:platformCapabilities.deviceApproval?permission:"ask"}));
      setCollaborationModes(current=>({...current,[id]:collaboration}));
      setThreads(rows=>[{id,updatedAt:new Date().toISOString(),clientProject:project},...rows.filter(row=>row.id!==id)]);
      return id;
    }finally{setThreadBusy(undefined);}
  };

  const selectPermission = async (next: PermissionMode) => {
    if (executionBlocked || permissionSaving || turnRunning || sending || threadBusy || !platformCapabilities.deviceApproval) return;
    const target = threadId, client = appClientRef.current, generation = recoveryScope.connection;
    if (!target) {setPermissionModes(current=>({...current,__new__:next}));return;}
    setPermissionSaving(true);
    try {
      await client!.request("thread/permissions/set",{threadId:target,permissionMode:next});
      if(recoveryScope.connection!==generation || appClientRef.current!==client)return;
      setPermissionModes(current=>({...current,[target]:next}));
    } catch(error) {setAppError(errorMessage(error));}
    finally {setPermissionSaving(false);}
  };

  const sendComposer = async () => {
    if(executionBlocked || permissionSaving)return;
    if(!goalDraft){await sendTurn();return;}
    if(sendGuard.current||sending||threadBusy||turnRunning||configApplying||uncertainSubmission||appState!=="online"||deviceState!=="online"||!platformCapabilities.goals||collaboration==="plan")return;
    const objective=composer.trim(),client=appClientRef.current,generation=recoveryScope.connection;
    const deviceGeneration=goalDeviceGeneration.current;
    const currentGoal=()=>generation===recoveryScope.connection && deviceGeneration===goalDeviceGeneration.current && client===appClientRef.current;
    if(!objective||!client)return;
    if(attachments.drafts.length||composerDoc.mentions.length){setAppError(t("目标仅支持文字，请先移除附件或技能标记；草稿已保留。"));return;}
    if(Array.from(objective).length>4000){setAppError(t("目标不能超过 4000 个字符；草稿已保留。"));return;}
    sendGuard.current=true;setSending(true);setSendStage("");setAppError("");
    const draftKey=threadIdRef.current??newDraftKey();
    let target:string|undefined;
    try {
      target=await createGoalThread();
      if (!currentGoal()) return;
      // Reconcile the authoritative state before retrying an interrupted submission.
      const existing=readGoal(((await client.request("thread/goal/get",{threadId:target})).result as {goal:unknown}).goal,target);
      if (!currentGoal()) return;
      if(existing&&existing.objective!==objective)throw Error(t("已有目标，请先清除后再设置新目标。"));
      if(!existing)await client.request("thread/goal/set",{threadId:target,objective,status:"active",tokenBudget:null});
      if(!currentGoal())return;
      threadDraftsRef.current.delete(draftKey);
      threadDraftsRef.current.set(target,{text:"",mentions:[],attachments:[],goalMode:false});
      if(threadIdRef.current===target){setComposerDoc({text:"",mentions:[]});setGoalDraft(false);setComposerPopover(null);requestAnimationFrame(()=>composerInputRef.current?.focus());}
    } catch(error) {
      if(generation===recoveryScope.connection)setAppError(errorMessage(error));
    } finally {sendGuard.current=false;setSending(false);}
  };

  const configDirty = runtimeConfig && (Object.keys(configDraft) as (keyof DesktopConfig)[]).some(key => configDraft[key] !== runtimeConfig.saved[key]);
  const finishNavigation = (page: AppPage, section: SettingsSection, newConversation = false) => {
    setSettingsSection(section); setActivePage(page); setPendingNavigation(undefined);
    setSidebarOpen(false);
    if (newConversation) {
      startNewConversation();
      requestAnimationFrame(() => composerInputRef.current?.focus());
    }
  };
  const navigatePage = (page: AppPage, section: SettingsSection = "connection", newConversation = false) => {
    if (activePage === "settings" && settingsSection === "connection" && configDirty && (page !== "settings" || section !== "connection")) {
      setPendingNavigation({ page, section, newConversation });
    } else finishNavigation(page, section, newConversation);
  };
  const openSettings = (section: SettingsSection = "connection") => navigatePage("settings", section);

  const closeSidebar = () => setSidebarOpen(false);

  const startConversationFromSidebar = () => {
    if (canStartConversation) navigatePage("conversation", "connection", true);
    else openSettings("connection");
  };

  useTrayNewConversation(
    !sending && !threadBusy && appState !== "connecting" && !configApplying && !pendingNavigation && clientUpdate.phase !== "installing",
    () => {
      // A tray action must not bypass an open confirmation or editing dialog.
      if (document.querySelector("dialog[open]")) return;
      startConversationFromSidebar();
    },
    setAppError,
  );

  return (
    <main className={`desktop-shell ${sidebarOpen ? "sidebar-open" : ""}`}>
      <DesktopCommands key={projectScope} scope={projectScope} language={currentLanguage()} threadId={threadId}
        threads={visibleThreads} pages={threadList} title={threadDisplayTitle} approvals={approvals} uncertain={uncertainSubmissions} running={runningThreadIds}
        online={appState==="online"} conversation={activePage==="conversation"}
        busy={sending||!!threadBusy||configApplying||!!configDirty||!!pendingNavigation||clientUpdate.phase==="installing"}
        canNew={canStartConversation} canStop={turnRunning||goalControl.goal?.status==="active"}
        canRetry={(!!recovery||!!uncertainSubmission)&&recovery?.state!=="restoring"}
        onNew={startConversationFromSidebar} onThread={id=>{
          setSidebarOpen(false);
          if(compactLayout&&id!==threadId)setShowWorkbench(false);
          navigatePage("conversation");return resumeThread(id);
        }}
        onSettings={openSettings} onStop={()=>void interruptTurn()}
        onRetry={()=>uncertainSubmission?void reconcileSubmission():retryRecovery()}
        onSidebar={open=>setSidebarOpen(value=>open??!value)}
        onWorkbench={mode==="central-gateway"&&platformCapabilities.catalog?feature=>{
          setComposerPopover(null);setRequestedFeature(feature?{id:feature}:undefined);
          setShowWorkbench(previous=>feature?true:!previous);
        }:undefined}/>
      {threadIdCopy.feedback}
      {threadDrag.overlay}
      {clientUpdate.phase === "installing" && <div className="update-install-overlay" role="status" aria-live="assertive"><strong>{t("正在安装更新")}</strong><p>{t("远舟即将关闭并重新启动，请稍候。")}</p></div>}
      {sidebarOpen && compactLayout && <button className="sidebar-backdrop" aria-label={t("关闭导航")} onClick={closeSidebar} />}
      <aside ref={sidebarRef} id="app-sidebar" className="codex-sidebar" inert={compactLayout && !sidebarOpen} aria-label={t("应用导航")} onKeyDown={(event) => {
        if (!compactLayout || !sidebarOpen) return;
        if (event.key === "Escape") { event.preventDefault(); closeSidebar(); }
        if (event.key === "Tab") {
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]'));
          const first = items[0], last = items.at(-1);
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        }
      }}>
        <button className="sidebar-close text-icon-button" aria-label={t("关闭导航")} onClick={closeSidebar}><UiIcon name="close" /></button>
        {activePage === "conversation" ? (
          <>
            <nav className="conversation-nav" aria-label={t("对话导航")}>
              <button className="sidebar-primary-action" onClick={() => { startConversationFromSidebar(); setSidebarOpen(false); }} disabled={sending || Boolean(threadBusy) || appState === "connecting"}>
                <UiIcon name="edit" /><strong>{t("新对话")}</strong>
              </button>
            </nav>

            {mode !== "fake-central" && <label className="thread-search">
              <UiIcon name="search" />
              <input type="search" aria-label={t("搜索对话")} placeholder={t("搜索标题、摘要或对话 ID")} value={threadList.query}
                onChange={event => { threadList.search(event.target.value); sidebarListsRef.current?.scrollTo(0, 0); }}
                onKeyDown={event => {
                  if (event.key === "Enter" && !event.nativeEvent.isComposing && threadQuery && threadList.hasMore) {
                    event.preventDefault(); void threadList.refresh("search");
                  }
                }} />
            </label>}
            <div ref={sidebarListsRef} className={`sidebar-lists${threadDrag.drag ? " thread-dragging" : ""}`} {...(threadQuery ? {} : threadDrag.handlers)}>
            {sidebarOrder.error && <p role="alert" className="project-list-notice">{sidebarOrder.error}</p>}
            {!threadQuery && mode === "central-gateway" && <ProjectSidebar key={projectScope} scope={projectScope} projects={projectService.projects} threads={visibleThreads} partial={threadList.hasMore} activeProjectId={threadId ? sidebarOrder.group(threads.find(t => t.id === threadId) ?? {id:threadId}) ?? undefined : currentProject?.id}
              activeThreadId={threadId} draggingId={threadDrag.drag?.id}
              disabled={sending || Boolean(threadBusy)} loading={projectService.loading} error={projectService.error}
              unavailable={appState !== "online" ? t("连接后管理本机项目") : !platformCapabilities.projects ? t("中央服务需更新后启用项目") : ""}
              refresh={projectService.refresh} save={projectService.save} remove={projectService.remove}
              newThread={p => {startNewConversation(p);setSidebarOpen(false);}} renderThread={renderThread} groupFor={sidebarOrder.group} dropGroup={threadDrag.drag?.target && !threadDrag.drag.target.anchor ? threadDrag.drag.target.group : undefined} dragging={!!threadDrag.drag} />}
            <section data-thread-group="" className={`conversation-list-section${threadDrag.drag?.target?.group === null && !threadDrag.drag.target.anchor ? " thread-drop-group" : ""}`}>
              <div className="conversation-list-heading">
                <div><span>{threadQuery ? t("对话搜索结果") : t("最近")}</span>{runningThreadIds.size > 0 && !threadQuery && <small>{runningThreadIds.size}{t(" 个进行中")}</small>}</div>
                <button className="text-icon-button" title={t("刷新")} aria-label={t("刷新对话")} disabled={appState !== "online" || threadList.loading} onClick={() => void threadList.refresh()}>{threadList.loading ? <span className="icon-loading">…</span> : <UiIcon name="refresh" />}</button>
              </div>
              {threadQuery && threadList.hasMore && <button className="thread-page-action" disabled={appState !== "online" || (threadList.loading && !threadList.searching)}
                onClick={() => threadList.searching ? threadList.stop() : void threadList.refresh("search")}>{threadList.searching ? t("停止搜索") : t("搜索全部对话")}</button>}
              <div className="conversation-list" aria-busy={threadList.loading}>
                {recentThreads.length === 0 ? (
                  <div className="sidebar-empty">{appState !== "online" ? t("连接后显示对话") : threadList.loading ? t("正在加载对话…")
                    : threadQuery ? (threadList.hasMore ? t("已加载的对话中没有匹配项") : t("没有匹配的对话")) : t("还没有对话")}</div>
                ) : <SidebarWindow rows={recentThreads} label={threadQuery ? t("对话搜索结果") : t("最近")}
                  activeId={threadId} draggingId={threadDrag.drag?.id} renderRow={renderThread} />}
              </div>
              {threadList.error && <div className="project-list-notice" role="alert">{threadList.error}
                <button className="button-quiet" disabled={appState !== "online" || threadList.loading} onClick={() => void threadList.refresh()}>{t("刷新")}</button>
              </div>}
              {!threadQuery && threadList.hasMore && <button className="thread-page-action" disabled={appState !== "online" || threadList.loading}
                onClick={() => void threadList.refresh("more")}>{threadList.loading ? t("正在加载对话…") : t("加载更多对话")}</button>}
            </section>
            </div>

            <div className="sidebar-footer">
              <div className="connection-summary" role="status" aria-label={t("连接状态")}>
                <span className="connection-summary-lines"><span><i className={`connection-dot dot-${primaryConnectionState}`} />{connectionTitle} · {connectionStateLabel}</span><span><i className={`connection-dot dot-${deviceState}`} />{t("本机设备 · ")}{deviceState === "online" ? t("在线") : deviceState === "connecting" || deviceState === "reconnecting" ? t("连接中") : t("离线")}</span></span>
              </div>
              <button className="sidebar-settings-button" onClick={() => openSettings("skills")}><UiIcon name="skill" /><span>{t("我的技能")}</span></button>
              <SidebarSettingsRow release={clientUpdate.release} previewAvailable={import.meta.env.DEV && import.meta.env.VITE_PREVIEW_UPDATE_BUTTON === "1"} openSettings={() => openSettings()} openUpdates={() => openSettings("updates")} />
            </div>
          </>
        ) : (
          <>
            <button className="back-to-app" onClick={() => navigatePage("conversation")}><UiIcon name="arrow" />{t(" 返回应用")}</button>
            <div className="settings-nav-title">{t("设置")}</div>
            <nav className="settings-nav" aria-label={t("设置分类")}>
              <button className={settingsSection === "connection" ? "active" : ""} onClick={() => openSettings("connection")}><UiIcon name="sliders" /><strong>{t("常规与连接")}</strong></button>
              {windowsComputer&&<button className={settingsSection === "computer" ? "active" : ""} onClick={()=>openSettings("computer")}><UiIcon name="panel"/><strong>{t("电脑操作")}</strong></button>}
              <button className={settingsSection === "skills" ? "active" : ""} onClick={() => openSettings("skills")}><UiIcon name="skill" /><strong>{t("我的技能")}</strong></button>
              <button className={settingsSection === "conversations" ? "active" : ""} onClick={() => openSettings("conversations")}><UiIcon name="archive" /><strong>{t("已归档聊天")}</strong></button>
              <button className={settingsSection === "updates" ? "active" : ""} onClick={() => openSettings("updates")}><UiIcon name="update" /><strong>{t("版本更新")}{clientUpdate.release.version ? t(" · 有更新") : ""}</strong></button>
            </nav>
            <div className="settings-connection-summary"><span><i className={`connection-dot dot-${primaryConnectionState}`} />{connectionTitle} · {connectionStateLabel}</span><span><i className={`connection-dot dot-${deviceState}`} />{t("本机设备 · ")}{deviceState === "online" ? t("在线") : deviceState === "offline" ? t("离线") : t("状态待核对")}</span></div>
          </>
        )}
      </aside>

      {impactDialog}
      <section className="main-stage" inert={compactLayout && sidebarOpen}>
        <button ref={sidebarToggleRef} className="sidebar-toggle text-icon-button" aria-label={t("打开导航")} aria-controls="app-sidebar" aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(true)}><UiIcon name="panel" /></button>
        {activePage === "conversation" ? (
          <div className="conversation-workspace">
          <div className="conversation-page" inert={compactLayout&&composerPopover==="goal"}>
            <header className="conversation-header">
              <div className="conversation-title">
                <UiIcon name="folder" />
                <div><strong>{threadId ? threadDisplayTitle(threads.find((thread) => thread.id === threadId)) : t("新对话")}</strong></div>
              </div>
              {threadId && currentProject && <details className="conversation-project-context"><summary>{projectService.projects.find(p => p.id === currentProject.id)?.name ?? currentProject.name}</summary><div>{currentProject.folders.map((path,i) => <p key={path}><span>{i === 0 ? t("工作目录") : t("关联目录")}</span><code>{path}</code></p>)}</div></details>}
              <CommandMenuButton language={currentLanguage()}/>
              {mode==="central-gateway" && platformCapabilities.catalog && <WorkbenchButton open={showWorkbench} onClick={()=>{setComposerPopover(null);setRequestedFeature(undefined);setShowWorkbench(value=>!value);}}/>}
            </header>

            {appError && (
              <div className="conversation-error-region">
                <div className="error-banner" role="alert" aria-live="assertive">
                  <span className="error-banner-icon" aria-hidden="true">!</span>
                  <span className="error-banner-copy"><strong>{t("发生错误")}</strong><span>{appError}</span></span>
                  {appError.includes('SKILL_CREATOR_NEW_THREAD_REQUIRED')&&<button type="button" className="button-secondary" disabled={!canStartConversation||!!threadBusy||sending} onClick={()=>{const creator=skillService.rows.find(s=>s.source==='builtin'&&s.name==='yuan-zhou-skill-creator');if(creator){const pendingDoc=composerDoc,pendingAttachments=attachments.drafts;startNewConversation(undefined,creator);if(pendingDoc.text.trim()){setComposerDoc(pendingDoc);attachments.setDrafts(pendingAttachments);}requestAnimationFrame(()=>composerInputRef.current?.focus());}}}>{t("新对话创建技能")}</button>}
                  <button type="button" aria-label={t("关闭错误")} title={t("关闭")} onClick={() => setAppError("")}>×</button>
                </div>
              </div>
            )}

            <section ref={conversationSurfaceRef} className={`conversation-surface${approval ? " has-approval" : ""}`}>
              <div ref={messageListRef} className="message-list" tabIndex={-1} onScroll={(event) => { const el = event.currentTarget; followMessagesRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48; setShowLatest(!followMessagesRef.current); }} role="log" aria-live="polite" aria-label={t("对话消息")}>
                {messages.length === 0 ? (
                  <div className="conversation-empty-state">
                    <img className="welcome-brand-logo" src={new URL("./assets/logo.svg", import.meta.url).href} width={48} height={48} alt={t("远舟")} />
                    <h1>{runtimeConfig?.needsSetup ? t("先连接这台电脑") : appState === "online" ? t("今天想完成什么？") : t("连接后开始工作")}</h1>
                    <p>{appState === "online" ? t("从一个想法开始，让远舟帮你把工作往前推进。") : t("在设置中完成配对与连接，即可开始对话。")}</p>
                    {canStartConversation && !threadId && <div className="conversation-starters">{([
                      ["search", t("了解一个项目"), t("请先梳理项目结构，解释主要模块及其关系。")],
                      ["folder", t("整理本机文件"), t("帮我制定本机文件整理方案，先列出建议。")],
                      ["file", t("起草一份文档"), t("帮我起草一份文档，先和我确认内容。")],
                    ] as const).map(([icon, label, prompt]) => <button key={icon} type="button" onClick={() => { setComposer(current => current ? `${current}\n${prompt}` : prompt); composerInputRef.current?.focus(); }}><UiIcon name={icon} /><span>{label}</span></button>)}</div>}
                    {!canStartConversation && <button className="empty-action" onClick={() => openSettings("connection")}>{t("打开连接设置")}</button>}
                  </div>
                ) : conversationGroups.map(group => <TurnConversation key={`${threadId}:${group.id}`} group={group}
                  timing={threadTimings.find(timing => timing.turnId === group.turnId)}
                  running={turnRunning && Boolean(group.turnId) && group.turnId === turnId} now={executionClock}
                  readingHistory={showLatest}
                  waiting={approval && approval.threadId === threadId && group.turnId && group.turnId === turnId
                    && (!asRecord(approval.params)?.turnId || asRecord(approval.params)?.turnId === group.turnId)
                    ? approval.kind === "user-input" ? "answer" : "approval" : undefined}
                  executions={visibleExecutions.filter(execution => execution.turnId === group.turnId)}
                  renderExecution={execution => <ExecutionPanel executions={[execution]} now={executionClock} continuing={false} />}
                  renderMessage={message => <Fragment key={message.id}><ChatBubble message={message} images={markdownImages}
                    reference={attachments.pickerDisabled?undefined:async output=>{
                      const source=threadIdRef.current;
                      await attachments.addReference(output,()=>threadIdRef.current===source&&source===output.threadId&&!sendGuard.current);
                      composerInputRef.current?.focus();
                    }} retryOutput={async(output)=>{
                  if(!appClientRef.current)throw new UiError("请先连接中央网关");
                  const reply=await appClientRef.current.request("output/retry",{threadId:output.threadId,outputId:output.id});
                  const result=asRecord(reply.result);
                  if(asRecord(result?.output))setMessages(current=>current.map(item=>item.id===`output-${output.id}`?{...item,outputs:[result!.output as OutputArtifact]}:item));
                }}/>{platformCapabilities.planMode&&collaboration==="plan"&&message.id===latestPlanId&&<button className="implement-plan-button" type="button" disabled={turnRunning||sending||!!threadBusy||appState!=="online"||executionBlocked||!!uncertainSubmission||!!approval} onClick={()=>void sendTurn(true)}>{t("开始实施")}</button>}</Fragment>} />)}
              </div>

              {showLatest && messages.length > 0 && <button className="jump-to-latest" type="button" aria-label={t("回到最新")} title={t("回到最新")} onClick={() => {
                followMessagesRef.current = true;
                setShowLatest(false);
                const element = messageListRef.current;
                element?.scrollTo({ top: element.scrollHeight, behavior: "auto" });
                element?.focus({ preventScroll: true });
              }}><UiIcon name="arrowDown" /></button>}

              {approval?.kind === "user-input" ? (
                <UserInputQuestions key={String(approval.id)} params={approval.params} progress={questionDrafts.forTicket(approval.id)}
                  disabled={appState !== "online" || mode === "central-gateway" && deviceState !== "online"} submit={sendApprovalResponse} />
              ) : approval && (
                <div className="approval-card" key={String(approval.id)} role="alert">
                  <ApprovalSummary request={approval} />
                  {approval.kind === "approval" ? (
                    <div className="button-row">
                      <button className="button-quiet" onClick={() => decideApproval("cancel")}>{t("取消")}</button>
                      <button className="button-secondary" onClick={() => decideApproval("decline")}>{t("拒绝")}</button>
                      {!approval.method.startsWith("device/") && <button className="button-secondary" onClick={() => decideApproval("acceptForSession")}>{t("本会话允许")}</button>}
                      <button onClick={() => decideApproval("accept")}>{t("允许一次")}</button>
                    </div>
                  ) : (
                    <div className="custom-response"><p>{t("该请求需要自定义 JSON 响应。")}</p><textarea value={approvalResponse} onChange={(event) => setApprovalResponse(event.target.value)} rows={4} /><button onClick={sendCustomApprovalResponse}>{t("发送 JSON 响应")}</button></div>
                  )}
                </div>
              )}

              <form ref={composerRef} className={`composer ${turnRunning ? "composer-running" : ""}`} onSubmit={(event) => { event.preventDefault(); if (mode !== "fake-central") void sendComposer(); }}>
                {mode==="central-gateway" && platformCapabilities.catalog && appClientRef.current &&
                  <HookWarning key={"hooks:"+projectScope} client={appClientRef.current} threadId={threadId} language={currentLanguage()}/>}
                {!threadId && mode === "central-gateway" && <ComposerProjectPicker key={projectScope}
                  selected={projectService.projects.find(p => p.id === draftProject?.id) ?? draftProject} projects={projectService.projects}
                  disabled={sending || Boolean(threadBusy) || configApplying} loading={projectService.loading} error={projectService.error}
                  unavailable={appState !== "online" ? t("连接后选择项目") : !platformCapabilities.projects ? t("中央服务需更新后启用项目") : ""}
                  refresh={projectService.refresh} save={projectService.save} remove={projectService.remove}
                  choose={project => { if (threadIdRef.current || sendGuard.current || configApplyingRef.current || threadBusy) return; setDraftProject(project); }} />}
                {mode==="central-gateway"&&platformCapabilities.goals&&<GoalStatusBar control={goalControl} expanded={composerPopover==="goal"} showDetails={()=>showComposerPopover("goal")} close={closeGoalDetails}/>}
                <div className="composer-shell" onClick={(event) => {
                  const target = event.target;
                  if (!(target instanceof Element) || target.closest("button, a, input, textarea, select, label, summary, [role='button'], [role='menu'], [role='dialog'], [contenteditable='true'], .model-picker-popover")) return;
                  const input = composerInputRef.current;
                  if (input && input.isContentEditable && !window.getSelection()?.toString()) input.focus({ preventScroll: true });
                }}>
                  <div className="composer-body">
                    {mode === "central-gateway" && attachments.controls}
                    {sending && sendingAttachments && <p className="attachment-notice" role="status">{sendStage || t("正在核对提交结果…")}{sendStage && sendStage !== t("正在追加要求…") && sendStage !== t("正在提交中央模型") && <button type="button" onClick={()=>{cancelSendRef.current=true;if(pendingMessageRef.current)void appClientRef.current?.request("message/cancel",pendingMessageRef.current).catch(e=>setAppError(errorMessage(e)));}}>{t("取消准备")}</button>}</p>}
                    {recovery && <div className="attachment-notice" role="status" data-recovery={recovery.state}>
                      {formatMessage(recovery.notice)}
                      {recovery.state !== "restoring" && <button type="button" disabled={sending || !!threadBusy || appState !== "online"} onClick={retryRecovery}>{t("重试恢复")}</button>}
                      {recovery.state === "empty" && !uncertainSubmission && <button type="button" disabled={sending || !!threadBusy || appState !== "online"} onClick={() => {
                        startNewConversation(currentProject);
                        // Do not overwrite a separate unsent new-chat draft.
                        newDraftSlotRef.current = `__recovered__:${crypto.randomUUID()}`;
                        setComposerDoc(composerDoc);
                        attachments.setDrafts(attachments.drafts);
                        setGoalDraft(goalDraft);
                        setPermissionModes(value => ({...value, __new__: permission}));
                        setCollaborationModes(value => ({...value, __new__: collaboration}));
                      }}>{t("保留草稿另开对话")}</button>}
                    </div>}
                    {uncertainSubmission && <div className="attachment-error-text">{t("提交结果未知，草稿已保留。")}<button type="button" disabled={sending||recovery?.state==="restoring"||appState!=="online"} onClick={()=>void reconcileSubmission()}>{t("核对历史")}</button></div>}
                  <div className="composer-input-wrap"><SkillComposer key={`${projectScope}:${threadId ?? newDraftKey()}`} editorRef={composerInputRef} value={composerDoc} onChange={setComposerDoc}
                    scope={`${projectScope}:${threadId ?? newDraftKey()}`} service={skillService} skillsDisabled={goalDraft || mode !== "central-gateway"}
                    onPaste={attachments.paste} onSend={() => { if (mode !== "fake-central") void sendComposer(); }} manage={() => openSettings("skills")}
                    disabled={engineState === "unavailable" || sending || Boolean(uncertainSubmission) || mode === "fake-central" || appState !== "online"} placeholder={engineState === "unavailable" ? t("中央引擎不可用，请重新连接并核对任务状态") : mode === "fake-central" ? t("Fake Central 仅用于设置页的工具验证") : appState !== "online" ? t("请先在设置中连接中央网关") : goalDraft?t("描述你的目标，定义可衡量的成果，以获得最佳效果"):t("描述任务，按 Enter 发送")} /></div>
                  </div>
                  <div className="composer-footer">
                    {mode === "central-gateway" && <ComposerActions control={goalControl} planMode={collaboration==="plan"} goalDraft={goalDraft} selectGoal={setGoalDraft} enabled={platformCapabilities.goals===true}
                      planSupported={platformCapabilities.planMode===true} planLocked={!!recovery||turnRunning||sending||!!threadBusy||appState!=="online"||!!uncertainSubmission} selectPlan={plan=>{setGoalDraft(false);selectCollaboration(plan?"plan":"default");}} focusComposer={()=>composerInputRef.current?.focus({preventScroll:true})}
                      pickFiles={attachments.pickFiles} pickerDisabled={attachments.pickerDisabled||goalDraft} popover={composerPopover} showPopover={showComposerPopover}/>}
                    {mode === "central-gateway" && <PermissionPicker value={platformCapabilities.deviceApproval?permission:"ask"} supported={platformCapabilities.deviceApproval===true}
                      disabled={executionBlocked||turnRunning||sending||!!threadBusy||appState!=="online"||!!uncertainSubmission||goalControl.goal?.status==="active"} saving={permissionSaving} onChange={selectPermission}/>}
                    <details ref={modelPickerRef} className="model-picker" onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus(); } }} onToggle={(event) => { if (!event.currentTarget.open) setOpenModelSubmenu(null); else setComposerPopover(null); }}>
                      <summary aria-label={[t("切换模型、推理强度和速度"), speedIndicatorLabel].filter(Boolean).join(". ")}>{acceleratedSpeed && <span className="model-picker-fast" title={speedIndicatorLabel} aria-hidden="true"><UiIcon name="bolt" /></span>}<span className="model-picker-name">{modelLabel}</span><span className="model-picker-meta">{appEffort || selectedModel?.defaultReasoningEffort || t("自动")}</span><span className="model-picker-chevron" aria-hidden="true"><UiIcon name="chevronDown" /></span></summary>
                      <div className="model-picker-popover">
                        <details className="model-picker-submenu" open={openModelSubmenu === "model"}>
                          <summary className="model-picker-row" onClick={(event) => { event.preventDefault(); setOpenModelSubmenu((current) => current === "model" ? null : "model"); }}><span>{t("模型")}</span><span className="model-picker-row-value">{modelLabel}</span><span className="model-picker-row-arrow">›</span></summary>
                          <div className="model-picker-submenu-panel"><span className="model-picker-submenu-title">{t("模型")}</span><button type="button" aria-pressed={appModel === ""} className={appModel === "" ? "selected" : ""} onClick={() => { setAppModel(""); setAppEffort(""); setAppServiceTier(""); }}><span>{t("服务端默认")}</span>{appModel === "" && <UiIcon name="check" />}</button>{models.map((model) => { const key = model.model || model.id; return <button type="button" key={model.id} aria-pressed={appModel === key} className={appModel === key ? "selected" : ""} onClick={() => { setAppModel(key); setAppEffort(model.defaultReasoningEffort||""); setAppServiceTier(model.defaultServiceTier ?? ""); }}><span>{model.displayName || key}{model.isDefault ? t(" · 默认") : ""}</span>{appModel === key && <UiIcon name="check" />}</button>; })}{modelsLoading && <span className="model-picker-hint">{t("正在读取中央模型列表…")}</span>}</div>
                        </details>
                        <details className="model-picker-submenu" open={openModelSubmenu === "effort"}>
                          <summary className="model-picker-row" onClick={(event) => { event.preventDefault(); setOpenModelSubmenu((current) => current === "effort" ? null : "effort"); }}><span>{t("推理强度")}</span><span className="model-picker-row-value">{appEffort || selectedModel?.defaultReasoningEffort || t("自动")}</span><span className="model-picker-row-arrow">›</span></summary>
                          <div className="model-picker-submenu-panel"><span className="model-picker-submenu-title">{t("推理强度")}</span>{reasoningOptions.length === 0 ? <span className="model-picker-hint">{t("当前模型不提供推理强度选项")}</span> : reasoningOptions.map((option) => <button type="button" key={option.reasoningEffort} aria-pressed={appEffort === option.reasoningEffort} className={appEffort === option.reasoningEffort ? "selected" : ""} onClick={() => setAppEffort(option.reasoningEffort)}><span>{option.reasoningEffort}</span>{appEffort === option.reasoningEffort && <UiIcon name="check" />}</button>)}</div>
                        </details>
                        <details className="model-picker-submenu" open={openModelSubmenu === "speed"}>
                          <summary className="model-picker-row" onClick={(event) => { event.preventDefault(); setOpenModelSubmenu((current) => current === "speed" ? null : "speed"); }}><span>{t("速度")}</span><span className="model-picker-row-value">{serviceTierOptions.find((tier) => tier.id === appServiceTier)?.name || t("标准")}</span><span className="model-picker-row-arrow">›</span></summary>
                          <div className="model-picker-submenu-panel"><span className="model-picker-submenu-title">{t("速度")}</span><button type="button" aria-pressed={appServiceTier === ""} className={appServiceTier === "" ? "selected" : ""} onClick={() => setAppServiceTier("")}><span>{t("标准")}</span>{appServiceTier === "" && <UiIcon name="check" />}</button>{serviceTierOptions.map((tier) => <button type="button" key={tier.id} aria-pressed={appServiceTier === tier.id} className={appServiceTier === tier.id ? "selected" : ""} onClick={() => setAppServiceTier(tier.id)}><span>{tier.name}</span>{appServiceTier === tier.id && <UiIcon name="check" />}</button>)}{serviceTierOptions.length === 0 && <span className="model-picker-hint">{t("当前模型不提供额外速度选项")}</span>}</div>
                        </details>
                        {selectedModel?.inputModalities&&<small className="model-picker-hint">{currentLanguage()==="en"?"Inputs · ":"输入 · "}{selectedModel.inputModalities.map(tag=>currentLanguage()==="en"?tag:({text:"文字",image:"图片",audio:"音频"} as Record<string,string>)[tag]??tag).join(" / ")}</small>}
                        {!!models.length&&!selectedModel&&<small className="model-picker-error">{currentLanguage()==="en"?"Saved model unavailable. Select a model.":"原模型已不可用，请重新选择。"}</small>}
                        {modelsError && <small className="model-picker-error">{t("无法读取中央模型列表：")}{modelsError}</small>}
                        {!modelsLoading && !modelsError && models.length === 0 && <small className="model-picker-hint">{t("连接中央网关后获取可用模型")}</small>}
                      </div>
                    </details>
                    <div className="button-row">
                      {desktopRuntime && mode==="central-gateway" && <VoiceInput threadId={projectScope+":"+(threadId??newDraftKey())}
                        language={currentLanguage()} online={appState==="online"&&deviceState==="online"&&!sending&&!uncertainSubmission}
                        onInsert={value=>{setComposer(text=>text+(text&&!/\s$/.test(text)?" ":"")+value);requestAnimationFrame(()=>composerInputRef.current?.focus());}}/>}
                      {sending && !steeringRequestRef.current ? (
                        <button className="send-button" type="button" aria-label={uncertainSubmission ? t("正在核对提交结果…") : t("正在发送…")} title={uncertainSubmission ? t("正在核对提交结果…") : t("正在发送…")} aria-busy="true" disabled><span className="spinner" aria-hidden="true" /></button>
                      ) : turnRunning||goalControl.goal?.status==="active" ? (
                        <button className="send-button send-button-stop" type="button" aria-label={t("停止当前任务")} title={t("停止当前任务")} aria-busy={sending} disabled={appState !== "online"} onClick={() => void interruptTurn()}>{sending ? <span className="spinner" aria-hidden="true" /> : <PauseIcon />}</button>
                      ) : (
                        <button className="send-button" type="submit" aria-label={t("发送")} title={t("发送")} disabled={executionBlocked || engineState === "unavailable" || sending || permissionSaving || attachments.adding || Boolean(uncertainSubmission) || appState !== "online" || Boolean(threadBusy) || (goalDraft&&(deviceState!=="online"||goalControl.loading||collaboration==="plan")) || !composer.trim() && !attachments.drafts.length}><SendIcon /></button>
                      )}
                    </div>
                  </div>
                </div>
              </form>
            </section>
          </div>
          {mode==="central-gateway"&&platformCapabilities.goals&&composerPopover==="goal"&&<GoalEditorPanel key={`${projectScope}:${threadId}`} control={goalControl} compact={compactLayout} close={closeGoalDetails}/>}
          {showWorkbench && mode==="central-gateway" && platformCapabilities.catalog && composerPopover!=="goal" && appClientRef.current &&
            <Workbench key={projectScope+":"+threadId} client={appClientRef.current} threadId={threadId??""} language={currentLanguage()} requestedFeature={requestedFeature}
              computerSettings={windowsComputer?()=>openSettings("computer"):undefined}
              requestComputer={()=>{
                const prefix=currentLanguage()==="en"?"@Computer ":"@电脑 ";
                setComposerDoc(doc=>computerMention.test(doc.text)?doc:{
                  text:prefix+doc.text,
                  mentions:doc.mentions.map(m=>({...m,start:m.start+prefix.length,end:m.end+prefix.length}))
                });
                setShowWorkbench(false);
                requestAnimationFrame(()=>{
                  const editor=composerInputRef.current;
                  if(!editor)return;
                  editor.focus();
                  const range=document.createRange();
                  range.selectNodeContents(editor);range.collapse(false);
                  const selection=window.getSelection();selection?.removeAllRanges();selection?.addRange(range);
                });
              }}
              online={appState==="online"&&deviceState==="online"} projectRoot={currentProject?.folders[0]}
              openThread={id=>{setShowWorkbench(false);void resumeThread(id);}} close={()=>setShowWorkbench(false)} />}
          </div>
        ) : (
          <div className={`settings-page${settingsSection === "connection" ? " connection-settings-page" : settingsSection === "conversations" ? " archived-settings-page" : ""}`}>
            {settingsSection === "connection" && <header className="settings-header"><div><h1>{t("常规与连接")}</h1><p>{t("外观、设备连接与文件保存位置。")}</p></div></header>}
            {settingsSection==="computer"&&<header className="settings-header"><div><h1>{t("电脑操作")}</h1><p>{t("管理远舟对本机 Windows 应用的访问。")}</p></div></header>}
            <div className="settings-scroll">
              {windowsComputer&&settingsSection==="computer"&&<ComputerPermissions/>}
              {settingsSection === "skills" && <SkillsPanel key={projectScope} service={skillService} disabled={sending || Boolean(threadBusy) || deviceState !== "online" || !canStartConversation} useSkill={(skill, prompt) => { if (!canStartConversation || threadBusy || sendGuard.current || !skill.enabled) return; startNewConversation(undefined, skill, prompt); navigatePage("conversation"); requestAnimationFrame(() => { const editor=composerInputRef.current; if(editor){editor.focus();const range=document.createRange();range.selectNodeContents(editor);range.collapse(false);const selection=window.getSelection();selection?.removeAllRanges();selection?.addRange(range);} }); }} startDraft={prompt => { startNewConversation(); setComposer(prompt); navigatePage("conversation"); requestAnimationFrame(() => composerInputRef.current?.focus()); }} />}
              {settingsSection === "connection" && (
                <div className="settings-content connection-settings">
                  <section className="settings-section">
                    <div className="settings-section-heading"><h2>{t("外观")}</h2></div>
                    <div className="theme-settings-card">
                      <div className="settings-field"><span><strong>{t("主题")}</strong><small>{t("立即应用，下次启动时保留。")}</small></span><ThemePicker value={theme} onChange={setTheme} /></div>
                      <LanguagePicker />
                    </div>
                  </section>
                  {desktopRuntime && mode === "central-gateway" ? <RuntimeSettings connectionStatus={connectionOverview} connectionAction={connectionAction} connectionError={appError} view={runtimeConfig} draft={configDraft} setDraft={setConfigDraft} applying={configApplying || configLoading} busy={configBusy} error={configError} notice={configNotice} apply={applyRuntimeConfig} reload={() => void loadRuntimeConfig()} onAuthBoundary={() => { disconnectAppServer(); setConfigReady(false); threadMessageCacheRef.current.clear(); threadDraftsRef.current.clear(); setMessages([]); setComposer(""); attachments.setDrafts([]); setBackgroundNotices([]); archivedThreadIdsRef.current.clear(); restoredThreadIdsRef.current.clear(); }} /> : <section className="settings-section"><div className="settings-section-heading settings-section-heading-with-action"><h2>{t("连接与设备")}</h2>{mode !== "fake-central" && connectionAction}</div><div className="connection-group">{connectionOverview}{mode === "fake-central" && <StatusLine label="Worker" value={gateway.worker?.state ?? "unknown"} />}</div>{appError && <p className="settings-error" role="alert">{appError}</p>}</section>}

                  {import.meta.env.DEV && <details className="connection-dev-options">
                    <summary>{t("开发选项")}<span>{t("开发版")}</span></summary>
                    <ConnectionModePicker value={mode} disabled={configApplying || configBusy} onChange={next => {
                      disconnectAppServer();
                      if (next === "central-gateway") setAppUrl(runtimeConfig?.uiGatewayUrl ?? defaultGatewayUrl);
                      else if (next === "local-app-server") setAppUrl(defaultAppServerUrl);
                      setMode(next);
                    }} />
                  </details>}
                </div>
              )}

              {settingsSection === "conversations" && (
                <ArchivedChats key={projectScope} threads={archivedThreads} projects={projectService.projects} groupFor={sidebarOrder.group}
                  online={appState === "online"} loading={archivedThreadsLoading} complete={archiveComplete} busy={threadBusy}
                  error={archiveError} notice={archiveNotice} refreshRef={archivedRefreshRef} refresh={() => void refreshArchivedThreads()}
                  restore={thread => void restoreThread(thread)} copyId={id => threadIdCopy.copy(id)}
                  remove={(thread, trigger) => { setDeleteProgress(""); setDeleteTarget({threads:[thread], all:false, completed:new Set(), client:codexiaRef.current, trigger}); }}
                  removeAll={trigger => { setDeleteProgress(""); setDeleteTarget({threads:[...archivedThreads], all:true, completed:new Set(), client:codexiaRef.current, trigger}); }} />
              )}

              {settingsSection === "updates" && <ClientUpdatePanel update={clientUpdate} version={runtimeVersion} busy={updateBusy} enabled={updateEnabled} />}
            </div>
          </div>
        )}
      </section>
      {backgroundNotices.length > 0 && <div className="background-notices" aria-live="polite">
        {backgroundNotices.map((notice) => <button key={notice.id} className="background-notice" disabled={sending || Boolean(threadBusy) || !!configDirty || appState!=="online"} onClick={() => openTaskNotice(notice)}>
          <span><strong>{formatMessage(notice.message)}</strong><small>{threadDisplayTitle(threads.find((thread) => thread.id === notice.threadId))}</small></span><span>{t("查看")}</span>
        </button>)}
      </div>}
      {deleteTarget && <ThreadDeleteDialog title={deleteTarget.all ? undefined : threadDisplayTitle(deleteTarget.threads[0])} count={deleteTarget.all ? deleteTarget.threads.length : undefined} progress={deleteProgress} trigger={deleteTarget.trigger}
        fallbackFocus={() => archivedRefreshRef.current} onConfirm={confirmArchiveDelete} onClose={() => setDeleteTarget(undefined)} />}
      {pendingNavigation && <dialog ref={unsavedDialogRef} className="unsaved-dialog" aria-labelledby="unsaved-title" onCancel={event => { event.preventDefault(); if (!configApplying) setPendingNavigation(undefined); }}>
        <h2 id="unsaved-title">{t("连接配置尚未保存")}</h2>
        <p>{t("保存并应用后生效。你也可以放弃修改，或返回继续编辑。")}</p>
        {(configError || configNotice) && <p role="status">{configError || configNotice}</p>}
        <div className="button-row">
          <button type="button" disabled={configApplying || configBusy || configLoading} onClick={async () => {
            const target = pendingNavigation;
            if (await applyRuntimeConfig()) finishNavigation(target.page, target.section, target.newConversation);
          }}>{configApplying ? t("正在保存…") : t("保存并应用")}</button>
          <button type="button" className="button-secondary" disabled={configApplying} onClick={() => {
            if (runtimeConfig) setConfigDraft(runtimeConfig.saved);
            finishNavigation(pendingNavigation.page, pendingNavigation.section, pendingNavigation.newConversation);
          }}>{t("放弃修改")}</button>
          <button type="button" className="button-quiet" disabled={configApplying} autoFocus onClick={() => setPendingNavigation(undefined)}>{t("继续编辑")}</button>
        </div>
        {configBusy && <p>{t("任务尚未结束，暂时不能应用配置。")}</p>}
      </dialog>}
      {renameTarget && (
        <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) closeRenameDialog(); }}>
          <form className="rename-dialog" role="dialog" aria-modal="true" aria-labelledby="rename-dialog-title" onSubmit={(event) => { event.preventDefault(); void confirmRenameThread(); }} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); closeRenameDialog(); } }} onMouseDown={(event) => event.stopPropagation()}>
            <div className="rename-dialog-heading"><div><span className="rename-dialog-kicker">{t("对话管理")}</span><h2 id="rename-dialog-title">{t("重命名对话")}</h2></div><button type="button" className="modal-close-button" aria-label={t("关闭重命名对话框")} onClick={closeRenameDialog}>×</button></div>
            <label className="rename-field"><span>{t("对话名称")}</span><input autoFocus value={renameDraft} onChange={(event) => setRenameDraft(event.target.value)} placeholder={t("输入对话名称")} maxLength={120} /></label>
            <p className="rename-dialog-hint">{t("名称只用于本地对话列表展示，不会影响对话内容。")}</p>
            <div className="rename-dialog-actions"><button type="button" className="button-secondary" onClick={closeRenameDialog}>{t("取消")}</button><button type="submit" disabled={!renameDraft.trim() || renameDraft.trim() === threadDisplayTitle(renameTarget) || Boolean(threadBusy)}>{t("保存")}</button></div>
          </form>
        </div>
      )}
    </main>
  );
}

function SendIcon() {
  useLocale();
  return <svg className="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13.2V2.8" /><path d="m4.5 6.3 3.5-3.5 3.5 3.5" /></svg>;
}

function PauseIcon() {
  useLocale();
  return <svg className="ui-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4h8v8H4z" /></svg>;
}

function ExecutionPanel({ executions, now, continuing }: { executions: ExecutionActivity[]; now: number; continuing: boolean }) {
  useLocale();
  return <aside className="execution-dock" aria-label={t("本机任务执行状态")} aria-live="polite">
    {executions.map((execution) => {
      const live = execution.status === "running";
      const elapsed = execution.durationMs ?? (live ? Math.max(0, now - execution.startedAt) : undefined);
      const duration = elapsed === undefined ? undefined : !live && elapsed < 1000 ? t("不足 1 秒") : formatTurnDuration(elapsed);
      const waiting = live && execution.phase === "dispatched";
      const title = live && !waiting ? execution.tool === "device_exec" ? t("正在本机执行命令")
        : executionToolLabel(execution.tool) : executionName(execution.tool);
      const status = waiting ? t("中央已发起，等待本机回执") : live ? undefined : executionStatusLabel(execution.status);
      return <details className={`execution-card execution-${execution.status}`} key={execution.requestId}>
        <summary>
          {live ? <span className="spinner" aria-hidden="true" /> : <UiIcon name={execution.status !== "succeeded" ? "attention"
            : execution.tool === "device_exec" ? "terminal" : execution.tool.includes("search") ? "search"
            : execution.tool.includes("patch") ? "edit" : "file"} />}
          <span className="execution-summary-copy"><strong>{title}</strong><small>{[status,duration].filter(Boolean).join(" · ")}</small></span>
          <span className="execution-chevron">›</span>
        </summary>
        <div className="execution-body">
          {execution.program && <div className="execution-cwd">{t("命令：")}{execution.program}</div>}
          {typeof execution.exitCode === "number" && <div className="execution-cwd">{t("退出码：")}{execution.exitCode}</div>}
          {execution.deviceId && <div className="execution-cwd">{t("目标设备：")}{execution.deviceId}</div>}
          {execution.cwd && <div className="execution-cwd" title={execution.cwd}>{t("目录：")}{execution.cwd}</div>}
          {execution.logs.length > 0 ? <ExecutionLog logs={execution.logs} /> : <div className="execution-waiting">{execution.status === "running" ? execution.tool !== "device_exec" ? t("正在等待本机操作结果…") : execution.streaming ? t("等待命令输出…") : t("当前 Local Agent 不支持实时输出，正在等待最终结果…") : t("该操作没有命令行输出")}</div>}
          {execution.truncated && <div className="execution-notice">{t("输出过长，界面仅保留受限内容。")}</div>}
          {execution.error && <div className="execution-error">{execution.tool.startsWith("device_computer_")
            ? computerError(execution.error, currentLanguage())
            : formatMessage(execution.uiError ?? execution.error)}</div>}
          {execution.patch && <div className="workspace-file-view"><div className="workspace-file-heading"><span>{execution.patch.outcome === "partial" ? t("补丁部分已应用") : execution.patch.outcome === "unknown" ? t("补丁结果未知") : execution.patch.outcome === "completed" ? t("补丁已应用") : t("补丁失败")}</span></div><pre>{execution.patch.applied.length ? execution.patch.applied.map(file => `${file.path} · ${file.version}`).join("\n") : t("未收到已应用文件的确认。")}</pre>{execution.patch.failedPath && <p>{t("失败路径：")}{execution.patch.failedPath}</p>}{execution.patch.error && <p className="execution-error">{execution.patch.error}</p>}<p className="execution-notice">{t("多文件修改不保证整体回滚；请核对本机实际 diff 与文件版本后继续，不会自动重试。")}</p></div>}
          {execution.diff && <div className="workspace-file-view"><div className="workspace-file-heading"><span>{t("本机实际 diff · ")}{execution.diff.repositoryRoot} · {execution.diff.staged ? t("已暂存") : t("未暂存")}</span></div><DiffView text={execution.diff.stdout} truncated={execution.diff.truncated}/></div>}
        </div>
      </details>;
    })}
    {continuing && <div className="execution-followup" role="status"><span className="spinner" aria-hidden="true" />{t("本机操作已结束，Codex 正在继续处理")}<span>{t("等待下一步输出")}</span></div>}
  </aside>;
}

function executionToolLabel(tool: string): string {
  if(tool.startsWith("device_computer_"))return executionName(tool);
  return ({
    device_workspace_list:t("正在读取本机目录"),
    device_workspace_context:t("正在读取本机项目规则"),
    device_workspace_search:t("正在搜索本机代码"),
    device_workspace_read_text:t("正在读取本机文本"),
    device_workspace_git_status:t("正在核对本机 Git 状态"),
    device_workspace_git_diff:t("正在读取本机实际 diff"),
    device_workspace_apply_patch:t("正在应用本机补丁"),
    device_read_file:t("正在读取本机文件"),
    device_read_text:t("正在读取本机文本"),
    device_write_file:t("正在写入本机文件"),
    device_publish_file:t("正在核验本机文件"),
    device_copy_file:t("正在复制本机文件"),
    device_output_paths:t("正在查询本机输出目录"),
    device_list_outputs:t("正在核对本机输出"),
  } as Record<string,string>)[tool] ?? t("正在执行本机操作");
}

function executionStatusLabel(status: ExecutionStatus): string {
  return ({running:t("执行中"),succeeded:t("已完成"),failed:t("执行失败"),cancelled:t("已中断"),timed_out:t("执行超时"),denied:t("权限拒绝"),offline:t("设备离线"),unknown:t("结果未知")} as Record<ExecutionStatus,string>)[status];
}


function ChatBubble({ message, images, retryOutput,reference }: { message: ChatMessage; images: MarkdownImageReference[]; retryOutput:(output:OutputArtifact)=>Promise<void>;reference?:(output:OutputArtifact)=>Promise<void> }) {
  useLocale();
  const imageReferences = useMemo(() => [...(message.attachments ?? []), ...(message.outputs ?? []), ...images.slice().reverse()], [message.attachments, message.outputs, images]);
  const displayTime = formatMessageTime(message.createdAt);
  if (message.timingOnly) return null;
  if (message.kind === "tool") return <div className="process-tool-summary" data-state={message.itemStatus}>
    {message.itemStatus === "running" ? <span className="spinner" aria-hidden="true" /> :
      <UiIcon name={message.itemStatus === "completed" ? "check" : "attention"} />}
    <span>{formatMessage(message.uiMessage ?? message.content)}</span>
    <span>{message.itemStatus === "running" ? t("处理中") : message.itemStatus === "failed" ? t("未成功") : message.itemStatus === "unknown" ? t("状态待核对") : t("已结束")}</span>
  </div>;
  if (!message.content && !message.outputs?.length && !message.attachments?.length) return null;
  return (
    <div className={`chat-message-row chat-message-row-${message.role}`}>
      <article className={`chat-bubble bubble-${message.role}`}>
        {message.attachments?.length ? <MessageAttachments attachments={message.attachments}/> : null}
        {message.outputs?.map(output=><OutputCard key={output.id} output={output} retry={retryOutput} reference={reference}/>)}
        <div className={message.itemStatus === "running" && message.role === "assistant" ? "bubble-content is-streaming" : "bubble-content"}>
          <MarkdownMessage content={formatMessage(message.uiMessage ?? message.content)} streaming={message.itemStatus === "running"} images={imageReferences} />
        </div>
      </article>
      {displayTime && <time className="bubble-meta" dateTime={message.createdAt}>{displayTime}</time>}
      {message.delivery && <span className="bubble-meta" role="status">{({sending:t("正在发送追加要求…"),sent:t("追加要求已接收"),failed:t("追加未发送，可在输入框重试"),unknown:t("追加结果待核对")})[message.delivery]}</span>}
    </div>
  );
}

function StatusPill({ value, onlineLabel = t("已连接") }: { value: string; onlineLabel?: string }) {
  useLocale();
  const label: Record<string, string> = { online: onlineLabel, offline: t("离线"), connecting: t("连接中"), reconnecting: t("重连中"), error: t("连接错误"), ready: t("就绪"), unknown: t("未知") };
  return <span className={`status-pill pill-${value}`}><span />{label[value] ?? value}</span>;
}

function StatusLine({ label, value }: { label: string; value: string }) {
  useLocale();
  return <div className="status-line"><span>{label}</span><StatusPill value={value} /></div>;
}

function asRecord(value: unknown): Record<string, any> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function threadSummariesFromResult(result: unknown): ThreadSummary[] {
  const record = asRecord(result);
  const items = Array.isArray(record?.data) ? record.data : Array.isArray(record?.threads) ? record.threads : [];
  return items.flatMap((item) => {
    const value = asRecord(item);
    if (!value || typeof value.id !== "string") return [];
    return [{
      id: value.id,
      name: typeof value.name === "string" ? value.name : undefined,
      preview: typeof value.preview === "string" && value.preview.trim() ? normalizeThreadPreview(value.preview) : undefined,
      clientProject: readProject(value.clientProject),
      cwd: typeof value.cwd === "string" ? value.cwd : undefined,
      updatedAt: threadDateFromValue(value.updatedAt ?? value.recencyAt),
      archived: value.archived === true || value.isArchived === true || typeof value.archivedAt === "string",
      active: threadActiveFromValue(value),
    }];
  });
}

function threadActiveFromValue(value: Record<string, any>): boolean | undefined {
  const status = asRecord(value.status);
  const type = typeof status?.type === "string" ? status.type : typeof value.status === "string" ? value.status : undefined;
  if (!type) return undefined;
  const normalized = type.toLowerCase();
  if (["active", "inprogress", "in_progress", "running"].includes(normalized)) return true;
  if (["idle", "completed", "failed", "cancelled", "canceled"].includes(normalized)) return false;
  return undefined;
}

function threadDisplayTitle(thread: ThreadSummary | undefined): string {
  if (!thread) return t("当前对话");
  return thread.name?.trim() || thread.preview?.trim() || t("新对话");
}

function formatMessageTime(value: string | undefined): string {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(currentLanguage(), { hour: "2-digit", minute: "2-digit", hour12: false }).format(date);
}

function normalizeThreadPreview(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function threadDateFromValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value;
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const milliseconds = value < 1_000_000_000_000 ? value * 1_000 : value;
  return new Date(milliseconds).toISOString();
}

function isMissingRolloutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /no rollout found/i.test(message);
}

function modelsFromResult(result: unknown): ModelDescriptor[] {
  const record = asRecord(result) ?? {};
  const values = Array.isArray(record.data) ? record.data : Array.isArray(record.models) ? record.models : [];
  return values.flatMap((value): ModelDescriptor[] => {
    const item = asRecord(value);
    if (!item) return [];
    const id = typeof item.id === "string" ? item.id : "";
    const model = typeof item.model === "string" ? item.model : id;
    if (!id || !model) return [];
    const reasoning = Array.isArray(item.supportedReasoningEfforts)
      ? item.supportedReasoningEfforts.flatMap((option): ModelReasoningOption[] => {
        const value = asRecord(option);
        if (!value) return [];
        return typeof value.reasoningEffort === "string" ? [{ reasoningEffort: value.reasoningEffort, description: typeof value.description === "string" ? value.description : "" }] : [];
      })
      : [];
    const tiers = Array.isArray(item.serviceTiers)
      ? item.serviceTiers.flatMap((tier): ModelServiceTier[] => {
        const value = asRecord(tier);
        if (!value) return [];
        return typeof value.id === "string" ? [{ id: value.id, name: typeof value.name === "string" ? value.name : value.id, description: typeof value.description === "string" ? value.description : "" }] : [];
      })
      : [];
    return [{
      id,
      model,
      displayName: typeof item.displayName === "string" ? item.displayName : model,
      description: typeof item.description === "string" ? item.description : "",
      hidden: item.hidden === true,
      isDefault: item.isDefault === true,
      defaultReasoningEffort: typeof item.defaultReasoningEffort === "string" ? item.defaultReasoningEffort : "",
      defaultServiceTier: typeof item.defaultServiceTier === "string" ? item.defaultServiceTier : undefined,
      supportedReasoningEfforts: reasoning,
      ...(Array.isArray(item.inputModalities)?{inputModalities:item.inputModalities.filter((v):v is string=>typeof v==="string")}:{ }),
      serviceTiers: tiers,
    }];
  });
}
