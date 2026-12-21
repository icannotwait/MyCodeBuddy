"use client"

import {
  readKimiMcpOAuth,
  rebindKimiMcpOAuth,
  startKimiMcpOAuth,
  stripKimiMcpOAuth,
  updateKimiMcpOAuth,
} from "@/lib/kimi-mcp-oauth"

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { useTranslations } from "next-intl"
import { getEventStream } from "@/lib/platform"
import { getTransport, isRemoteDesktopMode } from "@/lib/transport"
import { subscribeDesktopAcpEvents } from "@/lib/transport/desktop-acp-events"
import { EventIngestor, prepareEventEnvelope } from "@/lib/acp/event-ingestor"
import { recordFrontendTurnTrace } from "@/lib/acp/frontend-turn-trace"
import {
  getStreamingPerformanceConfig,
  initializeStreamingPerformanceConfig,
  __resetStreamingPerformanceConfigForTests,
} from "@/lib/acp/streaming-performance-config"
import type { LiveTranscriptFrameSink } from "@/stores/live-transcript-store"
import type {
  AttachErrorCode,
  AttachHandlers,
  EventStreamSubscription,
} from "@/lib/transport/types"
import { randomUUID } from "@/lib/utils"
import {
  extractClaudeCodeToolName,
  inferLiveToolName,
} from "@/lib/tool-call-normalization"
import {
  toolStatusTerminal,
  toolStatusUnsettled,
} from "@/lib/tool-call-lifecycle"
import {
  accumulateRequestUsage,
  EMPTY_REQUEST_USAGE,
  resolveRequestUsageSample,
} from "@/lib/request-usage-speed"
import {
  createRequestTokenEstimator,
  discardEstimatedRequest,
  hasUnsettledEstimatedRequest,
  observeEstimatedDelta,
  observeEstimatedSnapshot,
  replaceEstimatorFromHydration,
  settleEstimatedRequest,
  type EstimatorHydrationSeed,
  type EstimatorObservation,
  type RequestTokenEstimatorState,
} from "@/lib/request-token-estimator"
import {
  aliasRequestUsageIds,
  publishRequestUsage,
} from "@/lib/request-usage-live"
import {
  continuationFailureI18nKey,
  isContinuationFailureCode,
} from "@/lib/continuation-waiting"
import {
  acpConnect,
  acpConnectOrAttach,
  acpCursorTrustWorkspace,
  acpGetAgentStatus,
  acpPrompt,
  acpPromptOutcome,
  acpSetMode,
  acpSetConfigOption,
  acpSetComposerMode,
  acpGoalControl,
  acpCancel,
  acpCancelQueuedPrompt,
  acpRespondPermission,
  acpAnswerQuestion,
  acpAnswerPlanApproval,
  acpDisconnect,
  acpReleaseLease,
  acpTerminateSharedSession,
  acpTouchConnection,
  acpGetSessionSnapshot,
  acpFindConnectionForConversation,
  acpGetDesktopDeliveryCapabilities,
  acpGetEventMetrics,
  acpReplayStreamingPerfFixture,
  getSystemRenderingSettings,
  openSettingsWindow,
  type AcpDisconnectLease,
  type AcpDisconnectOrigin,
  type PromptRewindTarget,
} from "@/lib/api"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  getSharedClientIdentity,
  newSharedRequestId,
} from "@/lib/acp/shared-session-client"
import {
  getTransferFence,
  isFrontendDisconnectSuppressed,
  isTransferringOut,
  leaseArgsForDisconnect,
  markMainReleased,
  registerPopoutAcpBridge,
} from "@/lib/conversation-popout-acp-bridge"
import {
  streamingPerfRecorder,
  type PerfRateProfile,
} from "@/lib/perf/streaming-perf-recorder"
import {
  downloadStreamingPerfReport,
  extractWebviewVersion,
  GROK_RICH_V1_EXPECTED_EVENTS,
  GROK_RICH_V1_EXPECTED_TEXT_SHA256,
  legacyStreamingPerformanceFlags,
  type StreamingPerfReport,
} from "@/lib/perf/streaming-perf-report"
import { denormalizeSnapshot } from "@/lib/snapshot-denormalize"
import { filterSessionConfigOptions } from "@/lib/session-config-filter"
import { buildDelegationSeedEnvelopes } from "@/lib/delegation-seed"
import { reduceToolWatchdogProjection as reduceToolWatchdogProjectionMap } from "@/lib/tool-watchdog-projection"
import { isNewerDiagnostic as isNewerDiagnosticProjection } from "@/lib/tool-watchdog-diagnostic"
import {
  extractAppCommandError,
  toLocalizedErrorMessage,
} from "@/lib/app-error"
import {
  CONNECTION_NOT_FOUND_CODE,
  isConnectionBusy,
  isConnectionGoneError,
} from "@/lib/connection-teardown"
import {
  completeLiveTranscriptTurn,
  enterOwnerPreserve,
  getConversationIdByExternalIdFromStore,
  getUserStopFenceToken,
  hasCurrentUserStopTurnOwnership,
  isStaleUserStopEnvelope,
  isUserStopNoCoordinatorCompletion,
  markUserStopNoCoordinatorCompletion,
  noteUserStopTurnOwnership,
  resolveRuntimeConversationIdForOwnership,
  useConversationRuntimeStore,
} from "@/stores/conversation-runtime-store"
import {
  delegatesPermission,
  delegatesPlan,
  delegatesQuestion,
} from "@/lib/ask-delegate"
import type {
  AgentType,
  AcpAgentStatus,
  AcpEvent,
  AskDelegate,
  ActiveDelegationState,
  AsyncTaskDelta,
  AsyncTaskRecord,
  BackgroundOutstandingTask,
  AvailableCommandInfo,
  ConfigStaleKind,
  ConnectionStatus,
  ContentBlock,
  ConversationConnectionInfo,
  DelegationRoutePolicy,
  DelegationRouteSnapshot,
  EventEnvelope,
  PlanEntryInfo,
  PermissionOptionInfo,
  PendingQuestionState,
  QuestionAnswer,
  PendingPlanApprovalState,
  PlanApprovalAnswer,
  SessionConfigKindInfo,
  SessionConfigOptionInfo,
  SessionConfigSelectOptionInfo,
  SessionFailureRecord,
  SessionModeStateInfo,
  SessionUsageUpdateInfo,
  MessageTurn,
  PromptCapabilitiesInfo,
  PromptHandle,
  AcceptedConnectionFrame,
  AcceptedEventFrame,
  DesktopAcpEventBatch,
  DesktopDeliveryCapabilities,
  DesktopDeliveryFailure,
  SequenceGap,
  AcpPromptContext,
  PromptInputBlock,
  RemoteControlInfo,
  ToolApprovalInfo,
  ToolCallImageWire,
  SnapshotTruncation,
  TurnOutcome,
  UserMessageBlock,
  PromptEnqueueResult,
  AcpConnectOrAttachResponse,
  SharedSessionPhase,
  AcpEventDeliverySource,
} from "@/lib/types"
import {
  dismissSessionFailures,
  hasSettleableRetryIncident,
  knownSessionFailureActions,
  latestActiveTerminalFailure,
  mergeSessionFailures,
  sessionFailureCategoryLabelKey,
  sessionFailureNotice,
  settleSessionFailures,
  upsertSessionFailure,
  type SessionFailureAction,
  type SessionFailureSettleScope,
} from "@/lib/session-failures"
import type {
  SharedActiveTurn,
  SharedQueuedPrompt,
  SharedSessionPhaseView,
  SnapshotPatch,
} from "@/lib/snapshot-denormalize"
import {
  adoptUnknownAsyncTasks,
  mergeAsyncTasks,
  upsertAsyncTask,
} from "@/lib/async-tasks"
import {
  EMPTY_TOOL_APPROVALS,
  mergeToolApprovals,
  type ToolApprovalMap,
} from "@/lib/activity/approval"
import { contentBlocksFromUserMessage } from "@/lib/user-message-blocks"
import { presentSessionNotice, splitHeadline } from "@/lib/session-notices"
import { presentPluginLoadFailures } from "@/lib/plugin-load-failures"
import {
  acpErrorNotifiesDesktop,
  cursorUntrustedFolder,
  isFailedTurnVerdict,
  isTurnFailureCode,
  rejectedPromptText,
  routeAcpError,
  type AcpErrorLevel,
} from "@/lib/acp-error-presentation"
import { dismissNotification, notify, type NotifyAction } from "@/lib/notify"
import {
  admittedOrThrow,
  PermissionAnswerRefusedError,
  promptSendArgs,
} from "@/lib/extensions/acp-compat"
import { useAlertContext, type AlertAction } from "@/contexts/alert-context"
import {
  appendLiveToolRawOutput,
  replaceLiveToolRawOutput,
} from "@/lib/live-tool-output"
import { getAgentLabel } from "@/lib/custom-agents"
import {
  localizeConfigOptionLabel,
  localizeConfigValueLabel,
} from "@/lib/agent-label-vocabulary"
import {
  CONNECTION_IDLE_TIMEOUT_MS,
  CONNECTION_KEEPALIVE_INTERVAL_MS,
  IDLE_SWEEP_INTERVAL_MS,
} from "@/lib/constants"
import { sendSystemNotification } from "@/lib/notification"
import {
  notifyDesktop,
  withDesktopNotificationsSuppressed,
} from "@/lib/desktop-notification"
import { sessionNotificationPayload } from "@/lib/notification-session"
import {
  playEventSound,
  primeNotificationSoundOutput,
  withEventSoundsSuppressed,
} from "@/lib/notification-sound"
import {
  requestWindowAttention,
  withWindowAttentionSuppressed,
} from "@/lib/window-attention"
import {
  getSavedPrefsForConnect,
  saveConfigPreference,
} from "@/lib/selector-prefs-storage"
import { rememberAdvertisedCommands } from "@/lib/advertised-commands-store"
import { blockingPrompts } from "@/lib/blocking-prompts"
import {
  buildAttentionIndex,
  EMPTY_ATTENTION_INDEX,
  sameAttentionIndex,
  type AttentionCandidate,
  type AttentionIndex,
} from "@/lib/conversation-attention"
import { rememberModelLabels } from "@/lib/model-label-store"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { noteTurnFailure } from "@/lib/usage-limits/turn-failures"

/**
 * A session id we are willing to interpolate into a shell command we hand the
 * user to run (`codex unarchive <id>`). Anchored and UUID-shaped on purpose:
 * the whole string must be an id, so no whitespace or shell metacharacter can
 * ride along and turn one command into two. Codex rollout ids are UUIDs.
 */
const SESSION_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

// ── Shared types (re-exported for consumers) ──

/** ACP extensibility metadata attached to tool calls. */
export type ToolCallMeta = Record<string, unknown> | null

/**
 * An image attached to a tool call (e.g. codex-acp v0.14+ image generation).
 * Re-exports the wire-level `ToolCallImageWire` from `@/lib/types` so that
 * snapshot, live `tool_call(_update)` events, and `ToolCallInfo` share one
 * shape. `data` is base64 (potentially multi-MB), `mime_type` defaults to
 * `image/png` when the agent omits it, `uri` is the on-disk path when the
 * agent persisted the asset (e.g. codex's `~/.codex/generated_images/...`).
 */
export type ToolCallImage = ToolCallImageWire

export interface ToolCallInfo {
  tool_call_id: string
  title: string
  kind: string
  status: string
  content: string | null
  raw_input: string | null
  raw_output_chunks: string[]
  raw_output_total_bytes: number
  locations: unknown
  meta: ToolCallMeta
  /**
   * Replace-on-update: a fresh ToolCallUpdate carrying images replaces this
   * vec; an absent images field preserves the prior value. Empty array
   * means "no images on this tool call". Persisted via snapshot so a
   * frontend reconnecting mid-turn or after refresh sees the same image.
   */
  images: ToolCallImage[]
}

type PermissionToolContext = Pick<
  ToolCallInfo,
  "tool_call_id" | "title" | "kind" | "raw_input" | "meta"
>

export interface PendingPermission {
  request_id: string
  tool_call: unknown
  options: PermissionOptionInfo[]
  /** Requests queued behind this card (only one shows at a time). */
  queued?: number
}

/** In-flight user prompt carried on a connection (from a `user_message` event
 *  or a snapshot's `pending_user_message`). Mirrored into the runtime as a
 *  synthesized user turn for cross-client VIEWERS so they see the sender's
 *  message (the sender renders its own optimistic turn and ignores it). */
export interface PendingUserMessage {
  messageId: string
  blocks: UserMessageBlock[]
}

/** Build the runtime user turn shared by live and snapshot viewer projection. */
export function buildUserTurnFromMessageBlocks(
  messageId: string,
  blocks: UserMessageBlock[]
): MessageTurn {
  const contentBlocks: ContentBlock[] = blocks.map((block) =>
    block.type === "image"
      ? {
          type: "image",
          data: block.data,
          mime_type: block.mime_type,
          uri: null,
        }
      : { type: "text", text: block.text }
  )
  return {
    id: messageId,
    role: "user",
    blocks: contentBlocks,
    timestamp: new Date().toISOString(),
  }
}

export interface PendingQuestion {
  tool_call_id: string
  question: string
}

export interface ClaudeApiRetryState {
  sessionId: string
  attempt: number | null
  maxRetries: number | null
  error: string | null
  errorStatus: number | null
  retryDelayMs: number | null
  /** Whether this agent reports an error cause for retry events. */
  reportsError: boolean
}

export type LiveContentBlock =
  | { type: "text"; text: string; parentToolUseId?: string }
  | { type: "thinking"; text: string; parentToolUseId?: string }
  | { type: "plan"; entries: PlanEntryInfo[] }
  | { type: "tool_call"; info: ToolCallInfo }
  /**
   * A message the user sent WHILE this turn was running, injected into it via
   * the native `_session/steering` channel. Not agent output: it marks the
   * point in the stream where the user interrupted, so
   * `buildStreamingTurnsFromLiveMessage` can close the assistant turn here,
   * render the message as its own user turn, and start the reply to it as a
   * new turn. Mirrors what a reload draws from the history — Claude Code's own
   * transcript for the built-in agent (`parsers/claude.rs`), the transcript
   * codeg writes for a custom one, where the steer is a marked prompt
   * (`parsers/acp_native.rs`) — so the live view and a reload agree. `id` is
   * the feedback note id.
   *
   * `createdAt` (ISO, the note's `created_at`) is taken before the backend
   * hands the text to the agent (`submit_feedback_native`), on the machine the
   * agent runs on — so it is directly comparable with, and earlier than, the
   * timestamp the history gives this message (the agent's own record, or
   * codeg's once the agent took it in). That ordering is what lets the runtime
   * store tell the history's copy of THIS message from the same words sent in
   * an earlier round (see `suppressPersistedSteeredPrompts`), and it is the
   * time the message shows.
   *
   * `blocks` is what the user actually sent, present only when the draft
   * carried more than plain text (image attachments). `text` alone cannot
   * stand in for it: it is the composer's DISPLAY form, which collapses
   * attachments into words, so a steered image would render as a sentence
   * about an image until a reload replaced it with the agent's own copy.
   * Absent for a text-only steer, where the renderer falls back to `text` and
   * the historical behaviour is unchanged.
   */
  | {
      type: "steering"
      id: string
      text: string
      createdAt: string
      blocks?: ContentBlock[] | null
    }
  /**
   * The turn FAILED: the adapter's typed terminal record, the prompt the agent
   * rejected, or codeg's verdict that nothing came back. Not agent output:
   * like a steer it closes the reply, and it renders as a `system` turn of its
   * own holding a `turn_error` block — what a reload draws from the agent's
   * own record of the failure (`parsers::turn_error_message`). At most one per
   * turn (see `TURN_FAILED`); `fromAgent` is whether `message` is the agent's
   * own words rather than codeg's verdict.
   */
  | { type: "turn_error"; message: string; fromAgent: boolean }

export interface LiveMessage {
  id: string
  role: "assistant" | "tool"
  content: LiveContentBlock[]
  startedAt: number
  /**
   * Active tool calls the attach snapshot did not include. `0` or absent
   * when this message was not hydrated from a truncated snapshot.
   */
  snapshotOmittedToolCalls?: number
  /**
   * `tool_call_ref`s in that snapshot whose tool state was missing. Hydrate
   * will not receive a follow-up `tool_call` for those ids, so the saved
   * transcript has to fill them.
   */
  snapshotOmittedLiveToolRefs?: number
}

/** A stopped turn's record (see `ConnectionState.cancelledTurn`). */
export interface CancelledTurnReports {
  /** The turn's message, with every later report on one of its tool calls
   *  folded in. */
  message: LiveMessage
  /** The tool calls the turn left open when it ended: the cards these reports
   *  may settle, and the only ones. */
  openCalls: ReadonlySet<string>
}

// ── Per-connection state ──

export interface ConnectionState {
  connectionId: string
  contextKey: string
  agentType: AgentType
  workingDir: string | null
  status: ConnectionStatus
  promptCapabilities: PromptCapabilitiesInfo
  supportsFork: boolean
  /** Whether a sent message can be edited and resent in place
   *  (`_session/rewind`; see the `rewind_supported` event). */
  supportsRewind: boolean
  selectorsReady: boolean
  /**
   * The composer's pending mode pick on this connection (codeg#1179): a mode
   * the user picked for a persisted conversation, which the tab applies at
   * its next send. Recorded by the backend (`acp_set_composer_mode`), carried
   * on the snapshot, cleared by the backend once the agent's mode reached it.
   * Absent / `null` when there is none.
   */
  composerModeId?: string | null
  /**
   * True while a draft's first send is being admitted (`beginFirstSend` →
   * `releaseFirstSend`): the surfaces disable the mode / option selectors so
   * the prompt runs with exactly what was showing at submit.
   */
  selectorsLocked?: boolean
  sessionId: string | null
  modes: SessionModeStateInfo | null
  configOptions: SessionConfigOptionInfo[] | null
  availableCommands: AvailableCommandInfo[] | null
  usage: SessionUsageUpdateInfo | null
  requestUsage?: import("@/lib/request-usage-speed").RequestUsageSnapshot
  requestEstimator?: import("@/lib/request-token-estimator").RequestTokenEstimatorState
  generationClockStartedAt?: number | null
  /**
   * The prompt the agent predicts the user will send next (claude-agent-acp
   * 0.92.0), offered as gray text in the empty composer, where Tab fills it in.
   * Set by `prompt_suggestion`, withdrawn by its `null`, and cleared when a
   * prompt starts (STATUS_CHANGED → prompting): it predicted that prompt. The
   * backend keeps the same value for the snapshot.
   */
  promptSuggestion: string | null
  /**
   * Claude Code's Remote Control while it is on (claude-agent-acp 0.93.0's
   * `/remote-control`): the session can be continued from claude.ai/code or a
   * phone for as long as the agent CLI runs. Set by `remote_control`, cleared
   * by its `null`, by a fork (codeg closes the session it leaves) and when the
   * connection goes. While it is set the idle sweep leaves the connection
   * alone — unless it started with the session on its own (`at_startup`,
   * 0.113.0). The backend keeps the same value for the snapshot.
   */
  remoteControl: RemoteControlInfo | null
  /**
   * The usage-limits report this session's own login draws on (its passive
   * binding; an extension's `session.open.before` may have moved it off the
   * configured account). Set by `usage_limits_report`, once per connection;
   * absent or `null` while there is none. The composer's limits follow it.
   */
  usageReportId?: string | null
  liveMessage: LiveMessage | null
  /** Final live message admitted by a runtime-owned turn_complete commit. */
  acceptedCompletionMessageId?: string | null
  /** Runtime aliases allowed to adopt the retained accepted completion. */
  acceptedCompletionRuntimeConversationIds?: readonly number[] | null
  pendingPermission: PendingPermission | null
  /** In-flight user prompt for the current turn — set from a `user_message`
   *  event or a snapshot's `pending_user_message`. A VIEWER mirrors this into
   *  the runtime as a synthesized user turn; `null` outside an active turn. */
  pendingUserMessage: PendingUserMessage | null
  /**
   * Feedback-note ids whose text this turn's `liveMessage` adopted as a
   * `steering` block, i.e. the mid-turn messages now rendered as user turns in
   * the transcript. The notes list above the composer reads this to drop their
   * strips: one message shows in exactly one place. Reset with `liveMessage`
   * at the start of every turn.
   *
   * The reducer is the single decider — a note it could NOT adopt (it arrived
   * out of turn) is absent here, so its strip stays. Deriving this in the
   * notes hook instead would race the reducer's own view of the status and
   * could leave a message showing nowhere at all.
   */
  steeredMessageIds: string[]
  pendingQuestion: PendingQuestion | null
  /** Awaiting-answer multiple-choice `ask_user_question` (the codeg-mcp blocking
   *  tool). Set from a `question_request` event or a snapshot's
   *  `pending_question`; cleared on `question_resolved` or turn end. Distinct
   *  from the free-text `pendingQuestion` above. */
  pendingAskQuestion: PendingQuestionState | null
  /** Awaiting-decision Grok `exit_plan_mode` approval (the plan the agent is
   *  blocked on). Set from a `plan_approval_request` event or a snapshot's
   *  `pending_plan_approval`; cleared on `plan_approval_resolved` or turn end. */
  pendingPlanApproval: PendingPlanApprovalState | null
  /** What the assistant that dispatched this session answers here for the
   *  owner (personal agent 7.3.1): its questions and plan approvals are not
   *  notified here — one forwarded to the owner (`ask_forwarded`) is the
   *  assistant's own notification (1.13). Set from an `ask_delegate` event
   *  or a snapshot's `ask_delegate`. */
  askDelegate?: AskDelegate | null
  claudeApiRetry: ClaudeApiRetryState | null
  /** AIR typed session failure table (see `lib/session-failures.ts` for the
   *  merge/settle contract). Retained resolved — entries double as per-id
   *  revision watermarks; the banner splits active from resolved itself. */
  sessionFailures: SessionFailureRecord[]
  /**
   * This connection's answered permission requests, by tool call id: what the
   * transcript draws as a chip on each call's row. Set by `tool_approval` and
   * merged from a snapshot's `tool_approvals` (`mergeToolApprovals`: the later
   * decision per call wins, so a stale snapshot can only add). Kept for the
   * connection's life, not per turn — a finished turn's rows keep their chips,
   * and the reloaded history carries the backend's stored copy as well.
   */
  toolApprovals: ToolApprovalMap
  /** AIR async tasks — Claude's background shells / workflows / monitors (see
   *  `lib/async-tasks.ts` for the merge contract). Retained after they settle,
   *  because the adapter keeps revising a finished task; the composer's
   *  running list takes the live ones itself (`lib/live-runs.ts`). */
  asyncTasks: AsyncTaskRecord[]
  /**
   * One-line localized message for this session's current turn / connection
   * error — what the connection-status popover shows. Only `session`-kind
   * codes land here (see `routeAcpError`): the verdict on a click (a refused
   * mode switch, a dropped image) is a notification and nothing more. The
   * error itself was notified when it happened; this is the state it left.
   * Cleared when the next prompt starts.
   */
  error: string | null
  /** `error` (red) or `warning` (amber) — how the popover tints `error`. */
  errorLevel: AcpErrorLevel
  /**
   * Recoverable attach-protocol error. The agent process is still alive.
   * Cleared on a successful snapshot hydrate or when the user/WS retries.
   */
  attachError?: { code: AttachErrorCode; retryable: boolean } | null
  /**
   * Set when the agent rejected `session/load` in a way codeg cannot paper
   * over: no record of the session, the session/process died, or it is
   * archived. Distinct from `error` because the UI surfaces it inline in the
   * message list with reload / new-conversation actions, instead of as a
   * toast. Cleared on the next CONNECTION_CREATED for the same key, or by
   * CLEAR_ACP_LOAD_ERROR (Reload button).
   */
  loadError: string | null
  /** Stable backend code for `loadError`, used to choose valid recovery actions. */
  loadErrorCode: string | null
  /**
   * A shell command that undoes the failure in `loadError`, when one exists
   * (today: `codex unarchive <id>` for an archived rollout). Kept beside the
   * localized message rather than only inside it so the banner can offer a
   * copy action — the message renders in a single-line ellipsized strip, and
   * a 36-char session id is exactly what gets truncated away. `null` whenever
   * there is nothing runnable to hand the user. Cleared with `loadError`.
   */
  loadErrorCommand: string | null
  /**
   * Highest envelope.seq applied to this connection. Used to dedup the
   * live `acp://event` stream against the snapshot endpoint: a
   * HYDRATE_FROM_SNAPSHOT sets this to snapshot.event_seq, and incoming
   * envelopes with seq <= lastAppliedSeq are dropped as duplicates.
   * Phase 3b initialises to 0 on CONNECTION_CREATED.
   */
  lastAppliedSeq: number
  /**
   * True when this entry was synthesized for a backend connection that
   * was spawned by the delegation broker (not via a user-driven
   * `connect()`). Such entries piggy-back on the same reducer pipeline
   * as real connections so the child's live message, tool calls, and
   * permission requests reach the UI, but they MUST be hidden from any
   * user-facing connection list / picker, and they MUST NOT be reaped
   * by the idle sweep — their lifetime is governed by the parent's
   * delegation_started / delegation_completed events.
   */
  isDelegationChild: boolean
  /**
   * For delegation-child entries: the parent's `tool_use_id` that owns
   * this child. The delegation row uses this to resolve the child
   * connection state from its parent-side identifier. Null
   * for non-delegation connections.
   */
  parentToolUseId: string | null
  /**
   * For delegation-child entries: the parent connection that spawned
   * this child. Carried for diagnostic / cascade-cancel purposes; not
   * required for the rendering path. Null for non-delegation
   * connections.
   */
  parentConnectionId: string | null
  /**
   * True when this client did NOT spawn the backend connection but attached to
   * one another client already owns (cross-client live streaming, discovered
   * via `acp_find_connection_for_conversation`). A viewer is a NON-OWNING,
   * co-controlling client: it streams the same turn and MAY drive the shared
   * agent (sendPrompt/cancel target the owner's connection, serialized
   * server-side by its prompt_lock; turn-level concurrency rejection is a
   * tracked follow-up). The one hard invariant: on teardown a viewer MUST
   * detach (drop its attach subscription / reverse-map entry) and MUST NOT
   * `acpDisconnect` — that would kill the agent for the owner. Like
   * `isDelegationChild`, viewers are skipped by the idle sweep's disconnect
   * path. Distinct from `isDelegationChild` (broker-owned child bookkeeping);
   * a plain viewer is the lighter cousin with no delegation state.
   */
  isViewer: boolean
  /**
   * True when the agent's effective settings changed after this session was
   * spawned, so the running process is still on its launch-time config (env
   * vars / model provider / native config). Set from a `session_config_stale`
   * event or a hydrated snapshot; cleared when the user reverts the setting or
   * restarts the session via `reapplyConfig`. Drives the per-conversation
   * "restart to apply" banner.
   */
  configStale: boolean
  /** Which settings surface drifted, for the banner's wording. `null` when not stale. */
  configStaleKind: ConfigStaleKind | null
  /**
   * Launched-but-unresolved background tasks (async sub-agents / background
   * shells) on this connection, mirrored from `background_activity` events
   * (authoritative accounting lives in the backend transcript watcher).
   * Non-zero exempts the connection from the frontend idle sweep — killing
   * the connection kills the agent CLI and the background work with it —
   * and drives the "background tasks running" chip.
   */
  backgroundOutstanding: number
  /**
   * Epoch ms of the most recent `background_activity` event that settled a
   * task, cleared when the follow-up overlay turns start arriving. Bridges
   * the otherwise-blank gap between "N tasks running" disappearing and the
   * agent's reaction to the results surfacing (model time-to-first-block +
   * the transcript's record granularity — typically 3–15s): the chip shows a
   * "syncing results" state while this is set. Client-local UI state (not in
   * the snapshot); the chip additionally expires it from display after a
   * fixed window so a killed CLI can't strand the indicator.
   */
  backgroundSettleSyncingSince: number | null
  /**
   * The same tasks one by one, mirrored from the event's `outstanding_tasks`
   * (and the snapshot's `background_outstanding_tasks`): the composer's
   * running list reads the background sub-agents still running after their
   * turn ended from here — the launch cards can't say, a transcript can't tell
   * a live task from a dead one. Every event carries the whole set, so each
   * one replaces it.
   */
  backgroundTasks: readonly BackgroundOutstandingTask[]
  /**
   * Child connection ids of the codeg delegations (`delegate_to_agent`) this
   * connection still has running, mirrored from the backend's
   * `delegated_children`: added and dropped by `delegation_child_running`,
   * recovered from the snapshot by a client that attaches mid-delegation.
   * Every delegation, including one with no card (its parent tool call could
   * not be identified, so `delegation_started` never names it). A busy signal
   * like `backgroundOutstanding`: an async delegation outlives the turn that
   * started it, and the backend cancels every sub-agent a parent has in flight
   * when the parent goes.
   */
  delegatedChildren: string[]
  /**
   * Tool-call context observed OUT-OF-TURN (status !== "prompting"), kept
   * ONLY so a background permission request can still render its command/
   * diff details. Out-of-turn wire tool events are barred from `liveMessage`
   * (the transcript overlay renders that content), but the permission dialog
   * enriches from the live tool registry — this small bounded map
   * (`OUT_OF_TURN_TOOL_CALL_CAP` newest entries) is that registry's
   * out-of-turn stand-in. Cleared when the next prompting turn starts.
   * `null` when empty (the common case allocates nothing).
   */
  outOfTurnToolCalls: ReadonlyMap<string, PermissionToolContext> | null
  /**
   * Whether a turn has run on this connection: it has been `prompting` at
   * least once, or the snapshot it was hydrated from says one has (it is
   * mid-turn, or a prompt has linked it to its conversation row, which the
   * backend does at the first prompt). Never goes back to `false`.
   *
   * Until then, whatever the agent sends outside a turn is its start-up output
   * and not a turn of its own (see `isUnrenderedAgentTurnContent`), so it must
   * not raise the "load background activity" notice. Read at event time, never
   * rendered.
   */
  hasPrompted: boolean
  /**
   * A turn the user stopped, while the agent may still be reporting on it.
   * codeg ends a stopped turn the moment the user asks
   * (`ConnectionCommand::Cancel` emits `turn_complete` before the agent
   * answers), so the reports that close the turn's open tool calls — Claude
   * Code's `failed` with the CLI's refusal for a command, "The turn was
   * cancelled…" for a sub-agent's — land after the panel promoted the turn.
   * Folded into this record and handed to the runtime store
   * (`applyCancelledTurnReports`), they settle its cards as they would have
   * settled inside the turn; left out, a stopped command reads as completed
   * until the conversation is reloaded. Kept until the next prompt starts;
   * `null` otherwise, and for a turn that left no tool call open.
   */
  cancelledTurn: CancelledTurnReports | null
  /**
   * Client-local: the user dismissed (X) the stale banner for the CURRENT
   * drift. Hides the banner without touching the underlying `configStale`
   * state. Reset to `false` whenever a fresh `session_config_stale` arrives (a
   * new change re-shows the banner) and on a new connection. Never sourced from
   * the snapshot — dismissal is per-client UI state.
   */
  configStaleDismissed: boolean
  /**
   * Authoritative route snapshot from the backend (HYDRATE / availability
   * events). Optional so older direct test fixtures remain valid; production
   * constructors set it explicitly (`null` until snapshot arrives).
   */
  delegationRoute?: DelegationRouteSnapshot | null
  /**
   * Conversation id used for the winning connect request (viewer discovery +
   * reapply). Optional for older fixtures.
   */
  conversationId?: number | null
  /**
   * Route override supplied at connect time (reused by reapplyConfig). Optional
   * for older fixtures.
   */
  delegationRouteOverride?: DelegationRoutePolicy | null
  /**
   * Durable continuation waiting projection for this connection's conversation.
   * Independent of `status` and turn_in_flight. `null` when not waiting.
   * Optional on older fixtures; production constructors always set it.
   */
  waitingForSubagents?:
    | import("@/lib/types").ContinuationWaitingProjection
    | null
  /**
   * Currently actionable tool-watchdog projections keyed by `lease_id`.
   * Reduced from snapshot hydrate + live `tool_watchdog_changed` events.
   * Optional on older fixtures; production constructors always set `{}`.
   */
  toolWatchdogProjections?: Record<
    string,
    import("@/lib/types").ToolWatchdogProjection
  >
  /**
   * Per-lease max projection version seen (including after terminal remove).
   * Tombstones block late lower-version Cancelling from resurrecting banners.
   * Optional on older fixtures; production constructors always set `{}`.
   */
  toolWatchdogMaxVersions?: Record<string, number>
  /**
   * Most recent tool-watchdog projection observed on this connection (includes
   * terminal timed_out/cleared). Session details reads secret-safe fields only.
   * Optional on older fixtures.
   */
  lastToolWatchdogDiagnostic?:
    | import("@/lib/types").ToolWatchdogProjection
    | null
  /**
   * Pop-out ownership lease (detached claim). Used so disconnect paths can
   * prefer incarnation-aware teardown and avoid killing a reclaimed main
   * session after reverse rebind. Optional for older fixtures / main-window
   * connects that never rebound.
   */
  ownershipGeneration?: number | null
  ownerOperationId?: string | null
  ownerWindowLabel?: string | null
  /** Server-broker lease and authoritative queue projection. */
  sharedSession: SharedConnectionState | null
  /**
   * Omission counts from the latest accepted snapshot. `null` until a snapshot
   * arrives, and a stale snapshot must not replace a newer value.
   */
  snapshotTruncation: SnapshotTruncation | null
}

export interface SharedConnectionState {
  generation: number
  leaseId: string
  leaseExpiresAt: string
  /** Client-local idempotency key; never serialized into snapshots or events. */
  connectRequestId: string
  phase: SharedSessionPhaseView
  queue: SharedQueuedPrompt[]
  activeTurn: SharedActiveTurn | null
}

/** Owner spawn path vs attach-only observation of an existing broker ACP. */
export type ConnectionIntent = "own_or_observe" | "observe_existing"

type ConnectRequest = {
  agentType: AgentType
  workingDir?: string
  sessionId?: string
  // Persisted conversation id (when known) — drives the cross-client viewer
  // discovery gate in connect() and is sent to acpConnect.
  conversationId?: number
  // Draft/session route override for managed agents (null = inherit global).
  delegationRouteOverride?: DelegationRoutePolicy | null
  /** Detached cold-connect incarnation (pop-out operation id). */
  ownerOperationId?: string | null
  /** Stable for an attach/reconnect incarnation; broker idempotency key. */
  sharedRequestId?: string
  /** Explicit retry fence for a cleanup-complete failed shared generation. */
  retryFailedGeneration?: number
  /** Cursor carried from a terminal shared detach into broker reattachment. */
  sharedReconnect?: { generation: number; sinceSeq: number }
  intent: ConnectionIntent
  /** When true, poll discovery on the full delay schedule (task_running). */
  retryObserverDiscovery: boolean
}

function sameConnectRequest(a: ConnectRequest, b: ConnectRequest) {
  return (
    a.agentType === b.agentType &&
    (a.workingDir ?? null) === (b.workingDir ?? null) &&
    (a.sessionId ?? null) === (b.sessionId ?? null) &&
    (a.conversationId ?? null) === (b.conversationId ?? null) &&
    (a.delegationRouteOverride ?? null) ===
      (b.delegationRouteOverride ?? null) &&
    (a.ownerOperationId ?? null) === (b.ownerOperationId ?? null) &&
    (a.sharedRequestId ?? null) === (b.sharedRequestId ?? null) &&
    (a.retryFailedGeneration ?? null) === (b.retryFailedGeneration ?? null) &&
    (a.sharedReconnect?.generation ?? null) ===
      (b.sharedReconnect?.generation ?? null) &&
    (a.sharedReconnect?.sinceSeq ?? null) ===
      (b.sharedReconnect?.sinceSeq ?? null) &&
    a.intent === b.intent &&
    a.retryObserverDiscovery === b.retryObserverDiscovery
  )
}

/**
 * Classify observer/handoff discovery failures (Amendment 21).
 * Retryable: transport timeout, network reset, HTTP 5xx, temporary "not ready".
 * Non-retryable: auth/401/403, permanent not-found, malformed payload,
 * explicit protocol permanent errors. Auth never spins.
 */
export function isRetryableObserverDiscoveryError(error: unknown): boolean {
  const status = readErrorHttpStatus(error)
  if (status != null) {
    if (status === 401 || status === 403) return false
    if (status === 404) return false
    if (status >= 500 && status <= 599) return true
    if (status >= 400 && status < 500) return false
  }

  const appError = extractAppCommandError(error)
  if (appError) {
    const code = appError.code.toLowerCase()
    if (
      code === "unauthorized" ||
      code === "forbidden" ||
      code === "auth_required" ||
      code === "authentication_failed" ||
      code === "http_401" ||
      code === "http_403" ||
      code.includes("auth")
    ) {
      return false
    }
    if (
      code === "not_found" ||
      code === "conversation_not_found" ||
      code === "permanent_not_found" ||
      code === "http_404"
    ) {
      return false
    }
    if (
      code === "malformed" ||
      code === "invalid_payload" ||
      code === "malformed_payload" ||
      code === "protocol_error" ||
      code === "permanent_error"
    ) {
      return false
    }
    if (
      code === "timeout" ||
      code === "request_timeout" ||
      code === "network_error" ||
      code === "network_reset" ||
      code === "not_ready" ||
      code === "temporarily_unavailable" ||
      code === "service_unavailable" ||
      code === "internal_error" ||
      /^http_5\d\d$/.test(code)
    ) {
      return true
    }
  }

  const message = normalizeErrorMessage(error).toLowerCase()
  if (
    /\b401\b|\b403\b|unauthorized|forbidden|authentication|not authorized/.test(
      message
    )
  ) {
    return false
  }
  if (
    /malformed|invalid payload|protocol (permanent |)error|permanent not.?found/.test(
      message
    )
  ) {
    return false
  }
  // Permanent conversation not-found — but not "not ready".
  if (
    /not found|conversation.*missing|no such conversation/.test(message) &&
    !/not ready/.test(message)
  ) {
    return false
  }
  if (
    /timeout|timed out|network|econnreset|econnrefused|socket hang up|5\d\d|not ready|temporarily|service unavailable/.test(
      message
    )
  ) {
    return true
  }

  // Unknown errors: fail closed (do not spin discovery).
  return false
}

function readErrorHttpStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null
  const obj = error as Record<string, unknown>
  if (typeof obj.status === "number" && Number.isFinite(obj.status)) {
    return obj.status
  }
  if (typeof obj.statusCode === "number" && Number.isFinite(obj.statusCode)) {
    return obj.statusCode
  }
  if (typeof obj.httpStatus === "number" && Number.isFinite(obj.httpStatus)) {
    return obj.httpStatus
  }
  // Nested transport shapes: `{ response: { status } }`, `{ cause: { status } }`.
  for (const nestedKey of ["response", "cause", "error"] as const) {
    const nested = obj[nestedKey]
    if (!nested || typeof nested !== "object") continue
    const n = nested as Record<string, unknown>
    if (typeof n.status === "number" && Number.isFinite(n.status)) {
      return n.status
    }
    if (typeof n.statusCode === "number" && Number.isFinite(n.statusCode)) {
      return n.statusCode
    }
  }
  if (typeof obj.code === "string") {
    const fromCode = obj.code.match(/^http[_-]?(\d{3})$/i)
    if (fromCode) return Number(fromCode[1])
  }
  return null
}

/**
 * Fail-closed validation for observer/handoff discovery payloads.
 * Missing/empty connection_id or non-finite event_seq is treated as malformed
 * (non-retryable) so we never attach/spawn on garbage identity.
 */
export function isValidConversationConnectionInfo(
  value: unknown
): value is ConversationConnectionInfo {
  if (!value || typeof value !== "object") return false
  const obj = value as Record<string, unknown>
  return (
    typeof obj.connection_id === "string" &&
    obj.connection_id.length > 0 &&
    typeof obj.event_seq === "number" &&
    Number.isFinite(obj.event_seq)
  )
}

/** Fixed observer discovery delays (ms). Never falls through to acpConnect. */
const OBSERVER_DISCOVERY_DELAYS_MS = [0, 300, 700, 1500, 2500] as const

// ── Reducer actions ──

type EstimatorActionContext = {
  receivedAt: number
}

type ToolEstimatorActionContext = EstimatorActionContext & {
  raw_input_is_model_authored?: boolean
}

type Action =
  | {
      type: "CONNECTION_CREATED"
      contextKey: string
      connectionId: string
      agentType: AgentType
      workingDir: string | null
      // Set when attaching to a connection another client owns (viewer).
      // Defaults to false (owner) when omitted.
      isViewer?: boolean
      conversationId?: number | null
      delegationRouteOverride?: DelegationRoutePolicy | null
      /** Pop-out claim lease fields (detached owner). */
      ownershipGeneration?: number | null
      ownerOperationId?: string | null
      ownerWindowLabel?: string | null
      sharedSession?: SharedConnectionState | null
    }
  | {
      /** In-place lease refresh after reverse while main still holds the conn. */
      type: "OWNERSHIP_LEASE_UPDATED"
      contextKey: string
      ownershipGeneration?: number | null
      ownerOperationId?: string | null
      ownerWindowLabel?: string | null
    }
  | {
      type: "DELEGATION_ROUTE_AVAILABILITY"
      contextKey: string
      available: boolean
    }
  | {
      type: "CONTINUATION_WAITING_CHANGED"
      contextKey: string
      waiting: import("@/lib/types").ContinuationWaitingProjection | null
    }
  | {
      type: "TOOL_WATCHDOG_CHANGED"
      contextKey: string
      projection: import("@/lib/types").ToolWatchdogProjection
    }
  | {
      type: "HYDRATE_FROM_SNAPSHOT"
      contextKey: string
      patch: import("@/lib/snapshot-denormalize").SnapshotPatch
    }
  | {
      type: "SHARED_SESSION_UPDATED"
      contextKey: string
      generation: number
      update: Partial<
        Pick<
          SharedConnectionState,
          "phase" | "queue" | "activeTurn" | "leaseExpiresAt"
        >
      >
    }
  | {
      type: "SHARED_SESSION_EVENT"
      contextKey: string
      event: Extract<
        AcpEvent,
        | { type: "shared_session_phase_changed" }
        | { type: "prompt_queued" }
        | { type: "prompt_queue_item_cancelled" }
        | { type: "prompt_dispatch_started" }
        | { type: "prompt_queue_item_failed" }
        | { type: "prompt_queue_depth_changed" }
        | { type: "shared_turn_settled" }
      > & { seq: number }
    }
  | {
      type: "DISMISS_FAILED_SHARED_PROMPT"
      contextKey: string
      queueItemId: string
    }
  | { type: "CONNECTION_REMOVED"; contextKey: string }
  | { type: "REMOVE_ALL" }
  | { type: "REKEY_CONNECTION"; fromKey: string; toKey: string }
  | {
      type: "STATUS_CHANGED"
      contextKey: string
      status: ConnectionStatus
      eventSeq?: number
      /** The ending turn's stop reason, when `turn_complete` is what moved
       *  the status. */
      stopReason?: string
    }
  | {
      type: "PENDING_USER_MESSAGE_CHANGED"
      contextKey: string
      message: PendingUserMessage | null
    }
  | {
      type: "TURN_COMPLETION_ACCEPTED"
      contextKey: string
      messageId: string
      runtimeConversationIds: readonly number[]
    }
  | {
      // One AIR typed session-failure upsert (`session_failure` event).
      // Merged monotonically by id+revision; see `lib/session-failures.ts`.
      type: "SESSION_FAILURE"
      contextKey: string
      record: SessionFailureRecord
    }
  | {
      // One AIR async-task delta (`async_task` event). PARTIAL — merged into
      // the task table by `lib/async-tasks.ts`; only a `spawned` delta creates.
      type: "ASYNC_TASK"
      contextKey: string
      delta: AsyncTaskDelta
    }
  | {
      // Lifecycle settle for the AIR failure table (mirrors
      // `SessionState::apply_event`). `retry_incidents` rides turn PROGRESS —
      // fresh output proves the adapter reconnected. `warnings` is dispatched
      // from the `turn_complete` handler on a CLEAN (`end_turn`) end only: a
      // cancelled/failed exit ended a turn that did NOT recover, so its
      // warnings must stay active.
      type: "SETTLE_SESSION_FAILURES"
      contextKey: string
      scope: SessionFailureSettleScope
    }
  | {
      // The user closed a strip. Client-local, like `DISMISS_CONFIG_STALE`.
      // Takes every id that strip stood for: the collapsed warning bar closes
      // its hidden siblings with it.
      type: "DISMISS_SESSION_FAILURES"
      contextKey: string
      ids: string[]
    }
  | {
      // Mirror of a `background_activity` event onto the connection: the
      // `outstanding` count (the backend transcript watcher's authoritative
      // accounting) plus whether this event settled tasks / carried overlay
      // turns, which drive the settle-syncing bridge state. No-op when
      // nothing it mirrors changed, so repeat events don't re-render
      // connection consumers. `outOfTurnSettleCount` counts only settles whose
      // reply arrives OUT OF TURN (a separate overlay turn) — i.e. NOT
      // wire-visible; those are the ones the "syncing results" hint bridges.
      type: "SET_BACKGROUND_OUTSTANDING"
      contextKey: string
      outstanding: number
      outOfTurnSettleCount: number
      turnsCount: number
      /** The event's `outstanding_tasks`, whole (absent on the wire = none). */
      tasks: readonly BackgroundOutstandingTask[]
    }
  | {
      // A codeg delegation this connection started began (`running`) or
      // finished. Idempotent, so a replayed event changes nothing.
      type: "DELEGATION_RUNNING"
      contextKey: string
      childConnectionId: string
      running: boolean
    }
  | StreamingAction
  | { type: "STREAM_BATCH"; actions: StreamingAction[] }
  | ({
      type: "TOOL_CALL"
      contextKey: string
      tool_call_id: string
      title: string
      kind: string
      status: string
      content: string | null
      raw_input: string | null
      raw_output: string | null
      locations: unknown
      meta: ToolCallMeta
      /** `null` when the wire event omitted the field (no images). */
      images: ToolCallImage[] | null
    } & ToolEstimatorActionContext)
  | ({
      type: "TOOL_CALL_UPDATE"
      contextKey: string
      tool_call_id: string
      title: string | null
      fallback_title: string
      fallback_kind: string
      status: string | null
      content: string | null
      raw_input: string | null
      raw_output: string | null
      raw_output_append?: boolean
      locations: unknown
      meta: ToolCallMeta
      /**
       * `null` when the wire event omitted the field — preserve prior images.
       * `[]` (empty array) when the agent explicitly cleared images.
       * `[a, b]` to replace.
       */
      images: ToolCallImage[] | null
    } & ToolEstimatorActionContext)
  | {
      type: "BATCH_TOOL_CALL_UPDATES"
      actions: Array<
        {
          contextKey: string
          tool_call_id: string
          title: string | null
          fallback_title: string
          fallback_kind: string
          status: string | null
          content: string | null
          raw_input: string | null
          raw_output: string | null
          raw_output_append?: boolean
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          locations: any | null
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          meta: any | null
          images: ToolCallImage[] | null
        } & ToolEstimatorActionContext
      >
    }
  | {
      type: "PERMISSION_REQUEST"
      contextKey: string
      request_id: string
      tool_call: unknown
      fallback_title: string
      fallback_kind: string
      options: PermissionOptionInfo[]
      queued?: number
    }
  | {
      type: "PERMISSION_QUEUE_DEPTH"
      contextKey: string
      depth: number
    }
  | {
      type: "PERMISSION_CLEARED"
      contextKey: string
      /**
       * When present, only clear if the current pendingPermission's request_id
       * matches. Guards against a late `permission_resolved` event wiping out a
       * fresh permission that was raised between resolve and dispatch.
       * Omit for unconditional clears (e.g. cancel paths).
       */
      requestId?: string
    }
  | {
      // What an answered permission request decided about its tool call
      // (`tool_approval` event), for the chip on that call's row.
      type: "TOOL_APPROVAL"
      contextKey: string
      approval: ToolApprovalInfo
    }
  | {
      type: "SET_PENDING_QUESTION"
      contextKey: string
      pendingQuestion: PendingQuestion
    }
  | { type: "CLEAR_PENDING_QUESTION"; contextKey: string }
  | {
      type: "SET_ASK_QUESTION"
      contextKey: string
      pendingAskQuestion: PendingQuestionState
    }
  | {
      type: "CLEAR_ASK_QUESTION"
      contextKey: string
      /** When present, only clear if the current question_id matches (guards a
       *  late `question_resolved` from wiping a freshly-raised question). */
      questionId?: string
    }
  | {
      type: "SET_PLAN_APPROVAL"
      contextKey: string
      pendingPlanApproval: PendingPlanApprovalState
    }
  | {
      type: "CLEAR_PLAN_APPROVAL"
      contextKey: string
      /** When present, only clear if the current approval_id matches (guards a
       *  late `plan_approval_resolved` from wiping a freshly-raised approval). */
      approvalId?: string
    }
  | {
      type: "SET_ASK_DELEGATE"
      contextKey: string
      askDelegate: AskDelegate | null
    }
  | { type: "SESSION_STARTED"; contextKey: string; sessionId: string }
  | {
      /** Backend bound a draft/live connection to a persisted conversation row. */
      type: "CONVERSATION_LINKED"
      contextKey: string
      conversationId: number
    }
  | {
      type: "SESSION_MODES"
      contextKey: string
      modes: SessionModeStateInfo
    }
  | {
      type: "SESSION_CONFIG_OPTIONS"
      contextKey: string
      configOptions: SessionConfigOptionInfo[]
    }
  | {
      type: "CONFIG_STALE_CHANGED"
      contextKey: string
      stale: boolean
      kind: ConfigStaleKind
    }
  | {
      type: "DISMISS_CONFIG_STALE"
      contextKey: string
    }
  | {
      type: "SELECTORS_READY"
      contextKey: string
    }
  | {
      type: "PROMPT_CAPABILITIES"
      contextKey: string
      promptCapabilities: PromptCapabilitiesInfo
    }
  | {
      type: "FORK_SUPPORTED"
      contextKey: string
      supported: boolean
    }
  | {
      type: "REWIND_SUPPORTED"
      contextKey: string
      supported: boolean
    }
  | { type: "MODE_CHANGED"; contextKey: string; modeId: string }
  | {
      type: "COMPOSER_MODE_CHANGED"
      contextKey: string
      modeId: string | null
    }
  | { type: "SELECTORS_LOCKED"; contextKey: string; locked: boolean }
  | {
      type: "CONFIG_OPTION_CHANGED"
      contextKey: string
      configId: string
      valueId: string
    }
  | ({
      type: "PLAN_UPDATE"
      contextKey: string
      entries: PlanEntryInfo[]
    } & EstimatorActionContext)
  | { type: "TURN_ATTEMPT_ROLLBACK"; contextKey: string }
  | {
      type: "STEERING_MESSAGE"
      contextKey: string
      id: string
      text: string
      /** The note's `created_at` (ISO) — see the `steering` block. */
      createdAt: string
      /** What the user sent, when it was more than plain text — see the
       *  `steering` block. Absent for a text-only steer. */
      blocks?: ContentBlock[] | null
    }
  | {
      type: "TURN_FAILED"
      contextKey: string
      message: string
      /** The agent's own words, as opposed to codeg's verdict. */
      fromAgent: boolean
      /** `message` also streamed as reply text, which the line replaces
       *  (`SessionFailureRecord.echoed_in_reply`). */
      echoedInReply?: boolean
      /** The failure record's category is `limit`. */
      limit?: boolean
      failedAt?: number
    }
  | {
      type: "CLAUDE_API_RETRY"
      contextKey: string
      retry: ClaudeApiRetryState | null
      /** The retried failure's account, which also streamed as reply text
       *  and is cut out of the live message (`turn_retrying.echoed_in_reply`). */
      echoedText?: string
    }
  | {
      // A `session`-kind `error` event (see `routeAcpError`), localized.
      type: "ERROR"
      contextKey: string
      message: string
      level: AcpErrorLevel
    }
  | {
      type: "ATTACH_ERROR"
      contextKey: string
      code: AttachErrorCode
      retryable: boolean
    }
  | { type: "CLEAR_ATTACH_ERROR"; contextKey: string }
  | {
      type: "ACP_LOAD_ERROR"
      contextKey: string
      message: string
      code: string
      /** Runnable recovery for this failure, or null when there is none. */
      command?: string | null
    }
  | { type: "CLEAR_ACP_LOAD_ERROR"; contextKey: string }
  | {
      type: "AVAILABLE_COMMANDS"
      contextKey: string
      commands: AvailableCommandInfo[]
    }
  | {
      type: "USAGE_UPDATE"
      contextKey: string
      usage: SessionUsageUpdateInfo
      boundaryAt: number
    }
  | {
      type: "REQUEST_USAGE"
      contextKey: string
      outputTokens: number
      durationMs: number | null
      endedAt: number
    }
  | {
      type: "GENERATION_CLOCK_START"
      contextKey: string
      at: number
    }
  | {
      type: "PROMPT_SUGGESTION"
      contextKey: string
      text: string | null
    }
  | {
      type: "REMOTE_CONTROL"
      contextKey: string
      remoteControl: RemoteControlInfo | null
    }
  | {
      type: "USAGE_LIMITS_REPORT"
      contextKey: string
      reportId: string
    }
  | {
      type: "EVENT_APPLIED"
      contextKey: string
      seq: number
    }
  | {
      /**
       * Synthesize a ConnectionState for a delegation-spawned child so
       * its acp://event stream lands in the reducer the same way a
       * user-driven connect() does. contextKey == connectionId for these
       * entries — the child has no user-facing tab to anchor a separate
       * key against.
       */
      type: "DELEGATION_CHILD_ATTACH"
      contextKey: string
      connectionId: string
      agentType: AgentType
      parentConnectionId: string
      parentToolUseId: string
    }
  | {
      /**
       * Remove the synthetic child entry once the delegation has wound
       * down (delegation_completed) and any grace window has elapsed.
       * When `retainObserver` is true, clear only the three delegation
       * fields and keep the canonical viewer entry (an open tab alias
       * still needs the attach).
       * No-op when the entry is already gone.
       */
      type: "DELEGATION_CHILD_DETACH"
      contextKey: string
      retainObserver?: boolean
    }
  | {
      /**
       * Merge non-destructive observer metadata into an existing
       * canonical connection (e.g. a second tab aliases the same
       * backend connectionId). Preserves live stream fields.
       */
      type: "OBSERVER_METADATA_MERGED"
      contextKey: string
      conversationId: number | null
      workingDir: string | null
    }
  | {
      type: "APPLY_EVENT_FRAME"
      frames: readonly PreparedConnectionFrame[]
    }

type StreamingAction =
  | ({
      type: "CONTENT_DELTA"
      contextKey: string
      text: string
      parentToolUseId?: string
    } & EstimatorActionContext)
  | ({
      type: "THINKING"
      contextKey: string
      text: string
      parentToolUseId?: string
    } & EstimatorActionContext)

type MapLevelAction = Extract<
  Action,
  {
    type:
      | "CONNECTION_CREATED"
      | "CONNECTION_REMOVED"
      | "REMOVE_ALL"
      | "REKEY_CONNECTION"
      | "DELEGATION_CHILD_ATTACH"
      | "DELEGATION_CHILD_DETACH"
  }
>

type FrameAction = Exclude<
  Action,
  MapLevelAction | { type: "APPLY_EVENT_FRAME" }
>

interface PreparedConnectionFrame {
  contextKey: string
  deliveryIds: readonly number[]
  actions: readonly FrameAction[]
  highestSeq: number
}

/** One display frame: the narrowest window streaming deltas coalesce into. */
export const STREAM_FLUSH_FRAME_MS = 16
/**
 * The widest — about five batches a second.
 *
 * Kept well under the 500 ms sample period of the tok/s gauge
 * (`useTokenOutputSpeed`), which reads the live message on its own clock: at
 * most one window's worth of text can be un-flushed when it samples, so the
 * reading stays accurate. Raising this past ~250 ms would make that gauge
 * sawtooth, and is not a free knob.
 */
export const STREAM_FLUSH_MAX_MS = 192
/** Characters of re-rendered live content that buy one more frame. */
const STREAM_FLUSH_CHARS_PER_FRAME = 8 * 1024
/**
 * What one non-prose block of the live turn adds to a batch, in
 * prose-equivalent characters.
 *
 * A block no batch changes is no longer drawn again (see `liveRerenderChars`),
 * yet each batch still walks it: the live message is rebuilt into turns and
 * compared, the reply merged and its activity model rebuilt from the parts it
 * kept. Measured in the browser on a reply of 600 calls and 300 stretches of
 * prose (Edge, CPU slowed 4×): a text batch costs 0.02 ms more per block, where
 * the prose it grows costs about 0.006 ms per character — three to four
 * characters a block. 16 keeps a margin over that: a reply of a thousand
 * blocks streams in 32 ms batches instead of being held to the ceiling, five
 * batches a second, as when every block was redrawn on every batch (then 30 to
 * 235 characters each, measured in jsdom).
 *
 * Flat, not proportional to the block's content: what it holds is not drawn.
 */
const STREAM_FLUSH_BLOCK_CHARS = 16
/**
 * Deltas one connection may coalesce before the window is cut short. A safety
 * valve for a burst the timer can't keep up with, not a cadence knob — it
 * bounds one connection's unrendered backlog, so it is per connection like the
 * window it pre-empts.
 */
const STREAM_QUEUE_CAP = 256
/**
 * Backstop for the frame `tool_call_update` batches wait for. A visible page's
 * frame comes first; a hidden page runs none, and the browser stretches this
 * timer to its own hidden-page cadence instead.
 */
const TOOL_CALL_UPDATE_FLUSH_FALLBACK_MS = 250

/**
 * What the next batch will re-render, in prose-equivalent characters, read off
 * the live message as of the LAST batch.
 *
 * Every batch replaces the live message, so the whole turn is re-adapted and
 * handed to the renderer again. What that costs is NOT uniform:
 *
 * - The trailing text/thinking run — the block this batch grows — is
 *   re-rendered whole: normalized, re-lexed into markdown blocks,
 *   re-highlighted. Linear in its length, and the dominant term.
 * - Settled prose above it is FREE: `TextPart` memoizes on the string by
 *   value, so an unchanged run bails out before the markdown renderer.
 *   (Measured: eight extra settled 8 KB blocks cost nothing.)
 * - Everything else — tool cards, closed thinking blocks, plan cards,
 *   steering notes — is not drawn again unless the batch changed it: the
 *   rounds of the live message that read the same keep their objects
 *   (`buildStreamingTurnsFromLiveMessage`), so the adapter, the merged reply
 *   and the rows they feed keep theirs. Each is still walked on every batch,
 *   though, and a long reply's timeline draws only the rows in view: charged
 *   a small flat `STREAM_FLUSH_BLOCK_CHARS` each.
 *
 * A turn that has run a thousand tools and is now writing its summary has a
 * short run and a real per-batch cost; sizing from the run alone would leave
 * it on a single frame while it burns most of every one.
 */
export function liveRerenderChars(
  content: readonly LiveContentBlock[] | undefined
): number {
  if (!content || content.length === 0) return 0
  let chars = 0
  const lastIndex = content.length - 1
  for (let i = 0; i < content.length; i++) {
    const block = content[i]
    if (block.type === "text" || block.type === "thinking") {
      // Only the trailing run is charged per character — it is the one the
      // batch grows, and the only one whose memo the batch invalidates. (A
      // trailing thinking run is charged in full on the assumption it is
      // expanded while it streams; if it is not, this over-charges by one
      // block, which the ceiling bounds. Same for a trailing run that belongs
      // to a sub-agent: `parentToolUseId` is deliberately not read here, so a
      // delegated run is charged as main prose. It renders inside a capsule
      // that may be collapsed, so this errs toward the wider window — the
      // direction that costs latency, never correctness.)
      if (i === lastIndex) chars += block.text.length
      continue
    }
    chars += STREAM_FLUSH_BLOCK_CHARS
  }
  return chars
}

/**
 * How long streaming deltas coalesce before one `STREAM_BATCH` lands, given
 * what that batch will re-render (see `liveRerenderChars`).
 *
 * The cost is linear in that, and the window was a flat 16 ms — so the work a
 * turn cost grew with the SQUARE of its own output, while the rate it arrived
 * at stayed the same. Past a few tens of KB the renderer could no longer keep
 * up with the stream, which is #589: at ~300 tok/s the whole UI stops
 * responding, on hardware with plenty of headroom.
 *
 * Measured on a 300 tok/s stream, counting the characters re-rendered across
 * a turn: 30 s of output cost 32.5M before and 11.1M after; 120 s cost 518.8M
 * before and 59.9M after.
 *
 * Under 8 KB — nearly every reply — keeps the 16 ms window it has today. Past
 * that each further 8 KB buys one more frame, so the cost per second flattens
 * out instead of climbing with the answer.
 *
 * Nothing about WHAT gets delivered changes: the queue merges and dispatches
 * exactly as before, every chunk lands once and in order, and every event that
 * MUTATES the live message — a tool card, a permission prompt, the end of a
 * turn — flushes the queue first, so none of them waits on this window and
 * none of them can land out of wire order. (Events that touch nothing the
 * transcript renders, such as `permission_resolved` or `async_task`, do not
 * flush; that predates this window and is unchanged by it.)
 */
export function streamFlushDelayMs(liveRunChars: number): number {
  const frames = Math.max(
    1,
    Math.ceil(liveRunChars / STREAM_FLUSH_CHARS_PER_FRAME)
  )
  return Math.min(STREAM_FLUSH_MAX_MS, STREAM_FLUSH_FRAME_MS * frames)
}

type ConnectionsMap = Map<string, ConnectionState>
type ReducerEffect = () => void

/** Test-only: counts outer-map clones from writableConnections. */
let writableConnectionsCloneCount = 0

function writableConnections(
  state: ConnectionsMap,
  mutateUnpublished: boolean
): ConnectionsMap {
  if (mutateUnpublished) return state
  if (process.env.NODE_ENV === "test") {
    writableConnectionsCloneCount += 1
  }
  return new Map(state)
}

/** @internal */
export function __getWritableConnectionsCloneCount(): number {
  return writableConnectionsCloneCount
}

/** @internal */
export function __resetWritableConnectionsCloneCount(): void {
  if (process.env.NODE_ENV !== "test") return
  writableConnectionsCloneCount = 0
}

/** @internal */
/** @internal Clear durable desktop delivery failure (tests / HMR). */
export function __resetDesktopDeliveryFailedForTests(): void {
  if (process.env.NODE_ENV !== "test") return
  writeDesktopDeliveryFailed(false)
}

export function __resetStreamingConfigForProviderTests(): void {
  __resetStreamingPerformanceConfigForTests()
}

/** Test-only: keep `pushMapped` on the rAF so one act can mix sources. */
let holdIngestorFlushForTests = false
export function __setHoldIngestorFlushForTests(hold: boolean): void {
  if (process.env.NODE_ENV !== "test") return
  holdIngestorFlushForTests = hold
}

type AcpTranslate = (
  key: string,
  params?: Record<string, string | number>
) => string

/**
 * Localize a backend `error` by its stable `code`. Live events and a
 * snapshot's `last_error` share this so a late attach reads the same sentence.
 * Continuation codes stay param-free (cold projection uses the same keys).
 * Unknown codes fall back to the raw message.
 */
function localizeBackendErrorMessage(
  translate: AcpTranslate,
  code: string | null | undefined,
  message: string,
  agentLabel: string
): string {
  if (isContinuationFailureCode(code)) {
    return translate(continuationFailureI18nKey(code))
  }
  switch (code) {
    case "initialize_timeout":
      return translate("backendErrors.initializeTimeout", { agent: agentLabel })
    case "mcp_rejected_by_agent":
      return translate("backendErrors.mcpRejectedByAgent", {
        agent: agentLabel,
        message,
      })
    case "agent_auth_required":
      return translate("backendErrors.agentAuthRequired", { agent: agentLabel })
    case "agent_runtime_outdated":
      return translate("backendErrors.agentRuntimeOutdated", {
        agent: agentLabel,
      })
    // Cursor refused to open a session in a folder it does not trust.
    // The folder rides in the backend's message, after a fixed prefix.
    case "cursor_workspace_trust_required":
      return translate("backendErrors.cursorWorkspaceTrustRequired", {
        agent: agentLabel,
        path: cursorUntrustedFolder(message) ?? message,
      })
    case "sdk_not_installed":
      return translate("blocked.sdkMissing", { agent: agentLabel })
    case "platform_not_supported":
      return translate("blocked.unavailable", { agent: agentLabel })
    case "process_exited":
      return translate("backendErrors.processExited", { agent: agentLabel })
    case "spawn_failed":
      return translate("backendErrors.spawnFailed", {
        agent: agentLabel,
        message,
      })
    case "download_failed":
      return translate("backendErrors.downloadFailed", {
        agent: agentLabel,
        message,
      })
    case "turn_failed_refusal":
      return translate("backendErrors.turnFailedRefusal", { agent: agentLabel })
    case "turn_failed_max_tokens":
      return translate("backendErrors.turnFailedMaxTokens", {
        agent: agentLabel,
      })
    case "turn_failed_max_turn_requests":
      return translate("backendErrors.turnFailedMaxTurnRequests", {
        agent: agentLabel,
      })
    case "turn_failed_unknown":
      return translate("backendErrors.turnFailedUnknown", { agent: agentLabel })
    case "turn_failed_auth_required":
      return translate("backendErrors.turnFailedAuthRequired", {
        agent: agentLabel,
      })
    case "turn_failed_empty":
      return translate("backendErrors.turnFailedEmpty", { agent: agentLabel })
    case "turn_failed_empty_protocol":
      return translate("backendErrors.turnFailedEmptyProtocol", {
        agent: agentLabel,
      })
    case "turn_failed_empty_metadata":
      return translate("backendErrors.turnFailedEmptyMetadata", {
        agent: agentLabel,
      })
    case "turn_failed_empty_hook":
      return translate("backendErrors.turnFailedEmptyHook", {
        agent: agentLabel,
      })
    case "grok_model_switch_incompatible_agent":
      return translate("backendErrors.grokModelSwitchIncompatibleAgent", {
        agent: agentLabel,
      })
    case "set_mode_failed":
      return translate("backendErrors.setModeFailed", { agent: agentLabel })
    case "set_config_option_failed":
      return translate("backendErrors.setConfigOptionFailed", {
        agent: agentLabel,
      })
    case "goal_control_failed":
      return translate("backendErrors.goalControlFailed", { agent: agentLabel })
    case "image_dropped":
      return translate("backendErrors.imageDropped", { agent: agentLabel })
    case "session_load_fallback":
      return translate("backendErrors.sessionLoadFallback", {
        agent: agentLabel,
      })
    default:
      return message
  }
}

/** Route + localize one backend error. `evidence` stays out of `text`. */
function presentBackendError(
  translate: AcpTranslate,
  code: string | null | undefined,
  message: string,
  details: string | null | undefined,
  agentLabel: string
) {
  const route = routeAcpError(code)
  const text = localizeBackendErrorMessage(translate, code, message, agentLabel)
  const raw = (message ?? "").trim()
  return {
    route,
    text,
    reason: route.rawAsDetail && raw && raw !== text ? raw : undefined,
    evidence: details?.trim() || undefined,
  }
}
const MAX_BUFFERED_UNMAPPED_EVENTS_PER_CONNECTION = 64
const MAX_BUFFERED_UNMAPPED_CONNECTIONS = 128
/**
 * How many times a user-driven `reconnect` will wait for an in-flight
 * `connect()` on the same key before giving up and rebuilding anyway. Small on
 * purpose: this only absorbs a connect that was already running (or the one
 * connect() itself re-dispatches for a superseded request), and a key that
 * keeps reconnecting on its own must not hang the button forever.
 */
const MAX_RECONNECT_SETTLE_WAITS = 3
/**
 * How long each of those waits will hold. A connect settles by resolving its
 * IPC, so one that never answers would otherwise park the reconnect FOREVER —
 * and a wedged connect is the very state this button is clicked from. Generous
 * enough to cover a real agent spawn (the wait exists to let that finish);
 * expiring just returns the button to the user to try again.
 */
const CONNECT_SETTLE_WAIT_TIMEOUT_MS = 15_000

// Per-agentType cache for selectors (modes / configOptions).
// Populated when real data arrives from the backend.
// Used as UI-layer fallback when the connection hasn't received real data yet.
const selectorsCache = new Map<
  string,
  {
    modes: SessionModeStateInfo | null
    configOptions: SessionConfigOptionInfo[] | null
  }
>()

export function getCachedSelectors(agentType: string) {
  return selectorsCache.get(agentType) ?? null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null
  }
  return value as Record<string, unknown>
}

const PERMISSION_TOOL_INPUT_KEYS = [
  "rawInput",
  "raw_input",
  "input",
  "arguments",
  "params",
  "payload",
] as const

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function parseClaudeApiRetryEvent(
  event: Extract<AcpEvent, { type: "claude_sdk_message" }>
): ClaudeApiRetryState | null {
  const message = asRecord(event.message)
  if (!message) return null
  if (message.type !== "system" || message.subtype !== "api_retry") return null

  return {
    sessionId:
      typeof message.session_id === "string"
        ? message.session_id
        : event.session_id,
    attempt: asFiniteNumber(message.attempt),
    maxRetries: asFiniteNumber(message.max_retries),
    error: typeof message.error === "string" ? message.error : null,
    errorStatus: asFiniteNumber(message.error_status),
    retryDelayMs: asFiniteNumber(message.retry_delay_ms),
    reportsError: true,
  }
}

export function extractPermissionToolCallId(toolCall: unknown): string | null {
  const record = asRecord(toolCall)
  if (!record) return null
  const candidates = [
    record.call_id,
    record.callId,
    record.tool_call_id,
    record.toolCallId,
    record.id,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate
    }
  }
  return null
}

function pickPermissionToolInput(record: Record<string, unknown>): unknown {
  for (const key of PERMISSION_TOOL_INPUT_KEYS) {
    const value = record[key]
    if (value === undefined || value === null) continue
    if (typeof value === "string" && value.trim().length === 0) continue
    return value
  }
  return null
}

function serializePermissionInput(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : null
  }
  try {
    return JSON.stringify(value)
  } catch {
    return null
  }
}

function serializePermissionToolCall(toolCall: unknown): string | null {
  const record = asRecord(toolCall)
  if (!record) return null
  try {
    // Extract the actual tool input rather than serializing the entire
    // permission wrapper (which includes internal fields like kind/status/id).
    const nestedInput = pickPermissionToolInput(record)
    const serializedNestedInput = serializePermissionInput(nestedInput)
    if (serializedNestedInput) return serializedNestedInput

    // Fallback: strip wrapper-only fields to avoid rendering internal
    // permission structure as raw text.
    const wrapperKeys = new Set([
      "content",
      "kind",
      "status",
      "title",
      "toolCallId",
      "tool_call_id",
      "callId",
      "call_id",
      ...PERMISSION_TOOL_INPUT_KEYS,
    ])
    const rest: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(record)) {
      if (!wrapperKeys.has(k)) rest[k] = v
    }
    return Object.keys(rest).length > 0 ? JSON.stringify(rest) : null
  } catch {
    return null
  }
}

function findLiveToolCallInfo(
  content: LiveContentBlock[],
  toolCallId: string | null
): ToolCallInfo | null {
  if (!toolCallId) return null
  const block = content.find(
    (item) => item.type === "tool_call" && item.info.tool_call_id === toolCallId
  )
  return block?.type === "tool_call" ? block.info : null
}

/**
 * The keys that carry an edit's text in a file tool's input, in every spelling
 * the permission card reads (`parsePermissionToolCall`).
 */
const EDIT_TEXT_INPUT_KEYS = [
  "old_string",
  "oldString",
  "old_text",
  "oldText",
  "new_string",
  "newString",
  "new_text",
  "newText",
  "content",
  "text",
  "new_source",
  "changes",
  "diff",
  "patch",
  "unified_diff",
  "unifiedDiff",
] as const

/** The file a file tool's input names, in any spelling the card reads. */
const EDIT_PATH_INPUT_KEYS = [
  "file_path",
  "filePath",
  "path",
  "notebook_path",
  "target_file",
  "targetFile",
] as const

function inputFilePath(input: Record<string, unknown>): string | null {
  for (const key of EDIT_PATH_INPUT_KEYS) {
    const value = input[key]
    if (typeof value === "string" && value.trim().length > 0) return value
  }
  return null
}

function parseInputRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value))
    } catch {
      return null
    }
  }
  return asRecord(value)
}

/**
 * A permission request's file-tool input with the edit text put back from the
 * live call, or `null` when nothing is missing.
 *
 * claude-agent-acp 0.82.0 sends an AIR client (codeg) an approval whose
 * `toolCall` is a bare update — `{toolCallId, title, rawInput}`, and for an
 * Edit/Write `rawInput` is `{file_path}` alone: the text lives only in the
 * diff the live call already carries, which the backend rebuilds into the live
 * call's input. Without this the card would name the file and show no diff.
 * Only a request input that has NONE of the text keys (in any spelling) is
 * filled, and only from a live input naming the same file; the request's own
 * keys win.
 */
function fillStrippedEditInput(
  requestInput: unknown,
  liveRawInput: string | null | undefined
): Record<string, unknown> | null {
  const request = parseInputRecord(requestInput)
  const live = parseInputRecord(liveRawInput)
  if (!request || !live) return null
  if (EDIT_TEXT_INPUT_KEYS.some((key) => key in request)) return null
  if (!EDIT_TEXT_INPUT_KEYS.some((key) => key in live)) return null
  // Both must name the same file: the request is the authority on WHAT is
  // being approved, and a live input about another file must never lend it
  // text.
  const requestPath = inputFilePath(request)
  if (requestPath === null || requestPath !== inputFilePath(live)) return null
  return { ...live, ...request }
}

function mergePermissionToolCallWithLiveInfo(
  toolCall: unknown,
  liveInfo: PermissionToolContext | null
): unknown {
  if (!liveInfo) return toolCall

  const rawInput = serializePermissionInput(liveInfo.raw_input)
  const record = asRecord(toolCall)
  if (!record) {
    if (!rawInput) return toolCall
    return {
      toolCallId: liveInfo.tool_call_id,
      title: liveInfo.title,
      kind: liveInfo.kind,
      rawInput,
    }
  }

  const next = { ...record }
  let changed = false
  const requestInput = pickPermissionToolInput(next)
  const existingInput = serializePermissionInput(requestInput)
  if (!existingInput && rawInput) {
    next.rawInput = rawInput
    changed = true
  } else if (existingInput) {
    const filled = fillStrippedEditInput(requestInput, liveInfo.raw_input)
    if (filled) {
      const inputKey =
        PERMISSION_TOOL_INPUT_KEYS.find((key) => next[key] === requestInput) ??
        "rawInput"
      next[inputKey] = filled
      changed = true
    }
  }
  if (typeof next.title !== "string" || next.title.trim().length === 0) {
    next.title = liveInfo.title
    changed = true
  }
  if (typeof next.kind !== "string" || next.kind.trim().length === 0) {
    next.kind = liveInfo.kind
    changed = true
  }
  if (!extractPermissionToolCallId(next)) {
    next.toolCallId = liveInfo.tool_call_id
    changed = true
  }
  // Which tool the request is about, by Claude Code's own name. The request
  // claude-agent-acp sends an AIR client names no tool, only the live call
  // does; the card needs it to recognize a sandbox's network request
  // (`SandboxNetworkAccess {host}`), whose request is a bare host.
  const liveToolName = extractClaudeCodeToolName(liveInfo.meta)
  if (liveToolName) {
    const meta = asRecord(next._meta)
    const claudeCode = asRecord(meta?.claudeCode)
    if (typeof claudeCode?.toolName !== "string") {
      next._meta = {
        ...meta,
        claudeCode: { ...claudeCode, toolName: liveToolName },
      }
      changed = true
    }
  }
  return changed ? next : toolCall
}

function mergePendingPermissionWithLiveInfo(
  pendingPermission: PendingPermission | null,
  liveInfo: PermissionToolContext | null
): PendingPermission | null {
  if (!pendingPermission || !liveInfo) return pendingPermission
  const permissionCallId = extractPermissionToolCallId(
    pendingPermission.tool_call
  )
  if (permissionCallId !== liveInfo.tool_call_id) return pendingPermission

  const toolCall = mergePermissionToolCallWithLiveInfo(
    pendingPermission.tool_call,
    liveInfo
  )
  if (toolCall === pendingPermission.tool_call) return pendingPermission
  return {
    ...pendingPermission,
    tool_call: toolCall,
  }
}

function mergePendingPermissionWithLiveMessage(
  pendingPermission: PendingPermission | null,
  liveMessage: LiveMessage | null
): PendingPermission | null {
  const permissionCallId = extractPermissionToolCallId(
    pendingPermission?.tool_call
  )
  const liveInfo = liveMessage
    ? findLiveToolCallInfo(liveMessage.content, permissionCallId)
    : null
  return mergePendingPermissionWithLiveInfo(pendingPermission, liveInfo)
}

function extractPermissionToolTitle(toolCall: unknown): string | null {
  const record = asRecord(toolCall)
  if (!record) return null
  const candidates = [record.title, record.tool_name, record.name, record.type]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate
    }
  }
  return null
}

function extractPermissionToolKind(toolCall: unknown): string | null {
  const record = asRecord(toolCall)
  if (!record) return null
  const candidates = [record.kind, record.tool_name, record.name, record.type]
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate
    }
  }
  return null
}

/**
 * Extract the free-text question for the LEGACY `QuestionDialog` from a tool
 * call's raw input — gated on a singular `question` STRING field. Exported so a
 * regression test can prove the new multiple-choice `ask_user_question` tool
 * (whose input is `{ questions: [...] }`, plural array) never trips this legacy
 * path even though tool-name normalization classifies it as "question".
 */
export function extractQuestionText(rawInput: string | null): string | null {
  if (!rawInput) return null
  try {
    const parsed = JSON.parse(rawInput)
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.question === "string"
    ) {
      return parsed.question
    }
  } catch {
    // not JSON, try using rawInput as-is if it looks like a question
  }
  return null
}

function sameModes(
  a: SessionModeStateInfo | null,
  b: SessionModeStateInfo
): boolean {
  if (a === b) return true
  if (!a) return false
  if (a.current_mode_id !== b.current_mode_id) return false
  if (a.available_modes.length !== b.available_modes.length) return false
  for (let i = 0; i < a.available_modes.length; i += 1) {
    const left = a.available_modes[i]
    const right = b.available_modes[i]
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.description !== right.description
    ) {
      return false
    }
  }
  return true
}

function samePromptCapabilities(
  a: PromptCapabilitiesInfo,
  b: PromptCapabilitiesInfo
): boolean {
  return (
    a.image === b.image &&
    a.audio === b.audio &&
    a.embedded_context === b.embedded_context
  )
}

function samePlanEntries(a: PlanEntryInfo[], b: PlanEntryInfo[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].content !== b[i].content ||
      a[i].priority !== b[i].priority ||
      a[i].status !== b[i].status
    ) {
      return false
    }
  }
  return true
}

/**
 * One select entry against another, everything rendered included: a model
 * entry's `reasoning_efforts` sets the effort range on its row, and an agent
 * can change it without touching anything else (a codex catalog refresh that
 * gives an unselected model another level) — a push swallowed here would leave
 * the row's range stale.
 */
function sameSelectEntry(
  a: SessionConfigSelectOptionInfo,
  b: SessionConfigSelectOptionInfo
): boolean {
  if (
    a.value !== b.value ||
    a.name !== b.name ||
    a.description !== b.description
  ) {
    return false
  }
  const left = a.reasoning_efforts ?? null
  const right = b.reasoning_efforts ?? null
  if (left === right) return true
  if (!left || !right) return false
  return (
    (left.recommended ?? null) === (right.recommended ?? null) &&
    left.values.length === right.values.length &&
    left.values.every((level, index) => level === right.values[index])
  )
}

/**
 * The session modes once they follow the agent's mode selector (a `select`
 * under the `mode` category or id), when that selector names one of the
 * session's own modes — the live twin of the backend's `SessionState`
 * handling of `SessionConfigOptions`. Antigravity 1.5.2 answers a mode pick
 * made through the selector without a `current_mode_update` (#1309). Grok's
 * effort list shares the category, but its values are no mode, so it never
 * moves one. Returns `modes` itself when nothing changes.
 */
function isModeOption(option: SessionConfigOptionInfo): boolean {
  return option.category === "mode" || option.id === "mode"
}

/**
 * The options with every mode selector that lists `modeId` pointed at it —
 * the live twin of `SessionState`'s handling of `ModeChanged`: Antigravity
 * 1.5.2 answers `session/set_mode` with `{}` and pushes no option list
 * (#1309). Returns `options` itself when nothing changes.
 */
export function modeOptionsPointedAt(
  options: SessionConfigOptionInfo[],
  modeId: string
): SessionConfigOptionInfo[] {
  let next: SessionConfigOptionInfo[] | null = null
  options.forEach((option, i) => {
    if (!isModeOption(option) || option.kind.type !== "select") return
    const kind = option.kind
    const listed =
      kind.options.some((o) => o.value === modeId) ||
      kind.groups.some((g) => g.options.some((o) => o.value === modeId))
    if (!listed || kind.current_value === modeId) return
    next ??= [...options]
    next[i] = { ...option, kind: { ...kind, current_value: modeId } }
  })
  return next ?? options
}

export function modesFollowingModeOption(
  modes: SessionModeStateInfo | null,
  options: SessionConfigOptionInfo[]
): SessionModeStateInfo | null {
  if (!modes) return modes
  for (const option of options) {
    if (!isModeOption(option) || option.kind.type !== "select") continue
    const value = option.kind.current_value
    if (!modes.available_modes.some((mode) => mode.id === value)) continue
    if (value === modes.current_mode_id) return modes
    return { ...modes, current_mode_id: value }
  }
  return modes
}

function sameConfigOptions(
  a: SessionConfigOptionInfo[] | null,
  b: SessionConfigOptionInfo[]
): boolean {
  if (a === b) return true
  if (!a) return false
  if (a.length !== b.length) return false

  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]
    const right = b[i]
    if (
      left.id !== right.id ||
      left.name !== right.name ||
      left.description !== right.description ||
      left.category !== right.category ||
      // Rendered (the "recommended" badge), so it has to be compared or a
      // push that changes ONLY the recommendation is swallowed and the badge
      // goes stale. codex publishes `reasoning_effort`'s recommendation as the
      // CURRENT model's default, so it moves on its own schedule.
      (left.recommended_value ?? null) !== (right.recommended_value ?? null)
    ) {
      return false
    }

    const leftKind = left.kind
    const rightKind = right.kind
    if (leftKind.type !== rightKind.type) return false

    // Every kind must compare its own `current_value`. Falling through as
    // "equal" is how the agent's authoritative answer to a boolean toggle got
    // swallowed (#709) — so an unrecognized kind reports *unequal* instead: a
    // redundant re-render on a cold path is the cheap failure, a dropped state
    // update is the expensive one.
    if (leftKind.type === "boolean") {
      if (leftKind.current_value !== rightKind.current_value) return false
      continue
    }

    if (leftKind.type !== "select") return false

    if (leftKind.current_value !== rightKind.current_value) return false
    if (leftKind.options.length !== rightKind.options.length) return false
    if (leftKind.groups.length !== rightKind.groups.length) return false

    for (let j = 0; j < leftKind.options.length; j += 1) {
      if (!sameSelectEntry(leftKind.options[j], rightKind.options[j])) {
        return false
      }
    }

    for (let j = 0; j < leftKind.groups.length; j += 1) {
      const lg = leftKind.groups[j]
      const rg = rightKind.groups[j]
      if (lg.group !== rg.group || lg.name !== rg.name) return false
      if (lg.options.length !== rg.options.length) return false
      for (let k = 0; k < lg.options.length; k += 1) {
        if (!sameSelectEntry(lg.options[k], rg.options[k])) return false
      }
    }
  }
  return true
}

function sameCommands(
  a: AvailableCommandInfo[] | null,
  b: AvailableCommandInfo[]
): boolean {
  if (a === b) return true
  if (!a) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].name !== b[i].name ||
      a[i].description !== b[i].description ||
      a[i].input_hint !== b[i].input_hint ||
      // claude-agent-acp 0.99.1 sends the list again once it has read Claude
      // Code's skill list, with the same commands and only their skill marks
      // added: that list must replace the one before it.
      Boolean(a[i].skill) !== Boolean(b[i].skill) ||
      (a[i].skill_path ?? null) !== (b[i].skill_path ?? null)
    ) {
      return false
    }
  }
  return true
}

/**
 * The kind an optimistic `setConfigOption` lands on, or `null` when the pick
 * changes nothing — or cannot be interpreted here, in which case the agent's
 * own answer is left to settle it.
 *
 * Config values are opaque strings the whole way down (this store, the Tauri
 * command, the web handler, the preference store); only the backend's wire
 * encoder knows an option's kind decides the payload, turning `"true"` into a
 * real JSON boolean. This is the mirror of that decode, and it is deliberately
 * strict about the two values a toggle emits: guessing "off" for anything else
 * would be a silent lie about whether the agent may run tools unasked.
 */
function nextConfigOptionKind(
  kind: SessionConfigKindInfo,
  valueId: string
): SessionConfigKindInfo | null {
  if (kind.type === "select") {
    if (kind.current_value === valueId) return null
    return { ...kind, current_value: valueId }
  }
  if (kind.type === "boolean") {
    if (valueId !== "true" && valueId !== "false") return null
    const nextValue = valueId === "true"
    if (kind.current_value === nextValue) return null
    return { ...kind, current_value: nextValue }
  }
  return null
}

function dedupeCommandsByName(
  commands: AvailableCommandInfo[]
): AvailableCommandInfo[] {
  const seen = new Set<string>()
  let deduped: AvailableCommandInfo[] | null = null

  for (let i = 0; i < commands.length; i += 1) {
    const command = commands[i]
    if (seen.has(command.name)) {
      deduped ??= commands.slice(0, i)
      continue
    }

    seen.add(command.name)
    deduped?.push(command)
  }

  return deduped ?? commands
}

/**
 * Lazy-create a `LiveMessage` shell mirroring the backend's
 * `ensure_live_message` semantic. Required because the backend only
 * initializes `session_state.live_message` when the first `ContentDelta` /
 * `Thinking` / `ToolCall` / `PlanUpdate` arrives — there's a window between
 * `StatusChanged(Prompting)` and the first content event in which the
 * snapshot reports `live_message: null`. After a browser refresh inside
 * that window, the live `STATUS_CHANGED(prompting)` event won't re-fire
 * (status is already prompting in the snapshot), so without this fallback
 * the reducer would drop every subsequent delta / tool call / plan update.
 */
function ensureLiveMessage(prev: LiveMessage | null): LiveMessage {
  if (prev) return prev
  return {
    id: randomUUID(),
    role: "assistant",
    content: [],
    startedAt: Date.now(),
  }
}

function rollbackLiveMessageAttempt(prev: LiveMessage): LiveMessage {
  let boundary = -1
  for (let index = prev.content.length - 1; index >= 0; index--) {
    if (prev.content[index].type === "tool_call") {
      boundary = index
      break
    }
  }
  const retainedLength = boundary + 1
  if (retainedLength === prev.content.length) return prev
  return { ...prev, content: prev.content.slice(0, retainedLength) }
}

/**
 * `content` without the failure account `message` a reply chunk told (see
 * `SessionFailureRecord.echoed_in_reply`): its LAST occurrence in the last
 * main-thread text block is cut out — anything the agent appended after it
 * (Antigravity's citation notice) stays — and the block goes once nothing is
 * left. Returned as is (same reference) when there is no such occurrence.
 *
 * With `continued` (a retry: the agent is about to be asked to continue, and
 * its reply streams on into this block) what is left ends a paragraph, so the
 * continued reply neither runs into the text before it nor lands on a line it
 * would break (a closing code fence).
 *
 * The backend's `drop_echoed_failure_text` (`acp/session_state.rs`) is the
 * same rule, so a snapshot and a watching client agree; keep them in step.
 */
export function dropEchoedFailureText(
  content: LiveContentBlock[],
  message: string,
  continued = false
): LiveContentBlock[] {
  const account = message.trim()
  if (!account) return content
  let index = -1
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i]
    if (block.type === "text" && block.parentToolUseId === undefined) {
      index = i
      break
    }
  }
  if (index < 0) return content
  const block = content[index] as Extract<LiveContentBlock, { type: "text" }>
  const at = block.text.lastIndexOf(account)
  if (at < 0) return content
  const before = block.text.slice(0, at).trimEnd()
  const after = block.text.slice(at + account.length).trimStart()
  const joined = before && after ? `${before}\n\n${after}` : before || after
  const rest = joined && continued ? `${joined.trimEnd()}\n\n` : joined
  return rest
    ? content.map((b, i) => (i === index ? { ...block, text: rest } : b))
    : content.filter((_, i) => i !== index)
}

/** Shared empty `steeredMessageIds`, so a turn that steers nothing (almost all
 *  of them) keeps a stable reference through `connRenderEqual`. */
const EMPTY_STEERED_MESSAGE_IDS: string[] = []
const EMPTY_DELEGATED_CHILDREN: string[] = []
const EMPTY_BACKGROUND_TASKS: readonly BackgroundOutstandingTask[] = []

/** Whether two outstanding-task sets list the same tasks, the same way. */
function sameBackgroundTasks(
  a: readonly BackgroundOutstandingTask[] | null | undefined,
  b: readonly BackgroundOutstandingTask[] | null | undefined
): boolean {
  if (a === b) return true
  if (a == null || b == null) return false
  if (a.length !== b.length) return false
  return a.every((task, i) => {
    const other = b[i]
    return (
      task.task_id === other.task_id &&
      task.kind === other.kind &&
      (task.tool_use_id ?? null) === (other.tool_use_id ?? null) &&
      (task.description ?? null) === (other.description ?? null) &&
      task.started_at_ms === other.started_at_ms
    )
  })
}

/** Last time an out-of-turn drop was logged — module-level sampling clock. */
let lastOutOfTurnDropLogAt = 0

function estimatorFor(conn: ConnectionState): RequestTokenEstimatorState {
  return conn.requestEstimator ?? createRequestTokenEstimator()
}

function estimatorHydrationSeed(
  liveMessage: LiveMessage | null
): EstimatorHydrationSeed {
  const planEntries: string[] = []
  const toolInputs: Array<readonly [string, string]> = []
  for (const block of liveMessage?.content ?? []) {
    if (block.type === "plan") {
      for (const entry of block.entries) planEntries.push(entry.content)
    }
    if (block.type === "tool_call" && block.info.raw_input != null) {
      toolInputs.push([`tool:${block.info.tool_call_id}`, block.info.raw_input])
    }
  }
  return { planText: planEntries.join("\n"), toolInputs }
}

function estimatorObservation(
  conn: ConnectionState,
  receivedAt: number
): EstimatorObservation {
  return {
    agentType: conn.agentType === "grok" ? "grok" : "codex",
    configOptions: conn.configOptions,
    receivedAt,
  }
}

function requiredReceivedAt(event: EventEnvelope): number {
  if (event.received_at == null) {
    throw new Error("accepted ACP event is missing received_at")
  }
  return event.received_at
}

function turnTraceFrameMilestones(
  previous: ConnectionState | undefined,
  next: ConnectionState,
  frame: AcceptedConnectionFrame
): Array<{
  phase: "prompting_frame" | "first_content"
  event: EventEnvelope
}> {
  const milestones: Array<{
    phase: "prompting_frame" | "first_content"
    event: EventEnvelope
  }> = []
  const promptingIndex = frame.applyEvents.findIndex(
    (event) => event.type === "status_changed" && event.status === "prompting"
  )
  if (promptingIndex >= 0) {
    milestones.push({
      phase: "prompting_frame",
      event: frame.applyEvents[promptingIndex]!,
    })
  }

  const hadContent =
    promptingIndex < 0 && (previous?.liveMessage?.content.length ?? 0) > 0
  const hasContent = (next.liveMessage?.content.length ?? 0) > 0
  if (!hadContent && hasContent) {
    const firstOutput = frame.applyEvents.find(
      (event, index) =>
        index > promptingIndex &&
        ((event.type === "content_delta" &&
          event.text.length > 0 &&
          !event.parent_tool_use_id) ||
          (event.type === "thinking" && !event.parent_tool_use_id) ||
          event.type === "tool_call" ||
          (event.type === "plan_update" && event.entries.length > 0))
    )
    if (firstOutput) {
      milestones.push({ phase: "first_content", event: firstOutput })
    }
  }
  return milestones
}

function applyStreamingAction(
  conn: ConnectionState,
  action: StreamingAction
): ConnectionState | null {
  // OUT-OF-TURN guard: the backend's idle loop forwards session/updates that
  // arrive BETWEEN turns (background sub-agent completions, the agent's
  // continued autonomous work). Appending those here would graft them onto
  // the previous turn's completed liveMessage — the historical "background
  // results render garbled/incomplete" bug. The transcript watcher's
  // `background_activity` overlay is the single render path for out-of-turn
  // content, so wire deltas outside a prompting turn are dropped. Ordering is
  // safe: the backend emits StatusChanged(prompting) before any turn content,
  // and turn_complete flushes queued deltas before flipping status back.
  if (conn.status !== "prompting") {
    // Sampled: an autonomous (cron//loop) turn streams the ENTIRE wire
    // out-of-turn — logging every dropped delta would spam the console and
    // allocate per token for minutes at a time.
    const now = Date.now()
    if (now - lastOutOfTurnDropLogAt > 5_000) {
      lastOutOfTurnDropLogAt = now
      console.debug(
        "[acp] dropping out-of-turn streaming deltas (provider policy owns out-of-turn rendering)",
        { contextKey: conn.contextKey, type: action.type }
      )
    }
    return null
  }
  // CONTENT_DELTA with empty text is a true no-op. THINKING with empty text
  // is allowed to create the initial placeholder block so the UI can show
  // a "Thinking..." indicator immediately (and for newer Claude models that
  // redact thinking text entirely, keeping the empty block as the signal).
  if (action.type === "CONTENT_DELTA" && action.text.length === 0) return null

  if (action.parentToolUseId) {
    const parentPresent = conn.liveMessage?.content.some(
      (block) =>
        block.type === "tool_call" &&
        block.info.tool_call_id === action.parentToolUseId
    )
    if (!parentPresent) return null
  }

  const prev = ensureLiveMessage(conn.liveMessage)
  const lastBlock = prev.content[prev.content.length - 1]
  let newContent: LiveContentBlock[] | null = null

  if (action.type === "CONTENT_DELTA") {
    if (
      lastBlock?.type === "text" &&
      lastBlock.parentToolUseId === action.parentToolUseId
    ) {
      newContent = [
        ...prev.content.slice(0, -1),
        {
          type: "text",
          text: lastBlock.text + action.text,
          parentToolUseId: action.parentToolUseId,
        },
      ]
    } else {
      newContent = [
        ...prev.content,
        {
          type: "text",
          text: action.text,
          parentToolUseId: action.parentToolUseId,
        },
      ]
    }
  } else {
    if (
      action.text.length === 0 &&
      lastBlock?.type === "thinking" &&
      lastBlock.parentToolUseId === action.parentToolUseId
    ) {
      // Already have a thinking block; an empty follow-up event is a no-op.
      return null
    }
    if (
      lastBlock?.type === "thinking" &&
      lastBlock.parentToolUseId === action.parentToolUseId
    ) {
      newContent = [
        ...prev.content.slice(0, -1),
        {
          type: "thinking",
          text: lastBlock.text + action.text,
          parentToolUseId: action.parentToolUseId,
        },
      ]
    } else {
      newContent = [
        ...prev.content,
        {
          type: "thinking",
          text: action.text,
          parentToolUseId: action.parentToolUseId,
        },
      ]
    }
  }

  if (!newContent) return null
  const sessionFailures = hasSettleableRetryIncident(conn.sessionFailures)
    ? settleSessionFailures(conn.sessionFailures, "retry_incidents")
    : conn.sessionFailures
  const requestEstimator =
    conn.agentType === "codex" && !action.parentToolUseId
      ? observeEstimatedDelta(
          estimatorFor(conn),
          action.text,
          estimatorObservation(conn, action.receivedAt)
        )
      : conn.requestEstimator
  return {
    ...conn,
    liveMessage: { ...prev, content: newContent },
    sessionFailures,
    requestEstimator,
    // Streaming content implies the SDK has recovered from any in-flight
    // Claude API retry, so hide the retry banner immediately instead of
    // waiting for the prompt cycle to end.
    claudeApiRetry: null,
  }
}

/** Newest out-of-turn tool-call contexts kept per connection (see
 *  `ConnectionState.outOfTurnToolCalls`). Permission enrichment only ever
 *  needs the last few. */
const OUT_OF_TURN_TOOL_CALL_CAP = 8

/**
 * Overlay-fold refetch: once a conversation's background overlay exceeds this
 * many turns, fold them into persisted turns via a detail refetch (the
 * watermark rule retires covered entries). Keeps a day-long cron//loop
 * session's overlay — which never settles, so nothing else refetches —
 * bounded. Sized so the fold runs every few dozen autonomous turns, not per
 * turn.
 */
const OVERLAY_FOLD_THRESHOLD = 60
/** Floor between overlay-fold refetches per conversation, so a failing
 *  backend (refetch errors, overlay keeps growing) can't escalate into a
 *  refetch per background event. */
const OVERLAY_FOLD_MIN_INTERVAL_MS = 30_000
/** conversationId → epoch ms of the last overlay-fold refetch. Module-level:
 *  survives provider re-renders; a few entries only (conversations with
 *  active background overlay). */
const overlayFoldRefetchAt = new Map<number, number>()

/**
 * Desktop-only: emit one hidden-app system notification per
 * `(lease_id, version)`. Server/Web never reaches this path for watchdog
 * (caller gates on desktop runtime). Never includes tool input.
 */
const notifiedToolWatchdogKeys = new Set<string>()

function maybeNotifyToolWatchdog(
  leaseId: string,
  version: number,
  title: string,
  body: string,
  conversationId: number | null
): void {
  if (!getTransport().isDesktop()) return
  if (typeof document !== "undefined" && !document.hidden) return
  const key = `${leaseId}:${version}`
  // Renderer-local fast path (single window). Host `dedupeKey` is the
  // multi-window authority so two Tauri webviews cannot each notify.
  if (notifiedToolWatchdogKeys.has(key)) return
  notifiedToolWatchdogKeys.add(key)
  // Bound memory: drop oldest when the set grows large (many leases / versions).
  if (notifiedToolWatchdogKeys.size > 256) {
    const first = notifiedToolWatchdogKeys.values().next().value
    if (first !== undefined) notifiedToolWatchdogKeys.delete(first)
  }
  const target =
    conversationId != null && Number.isFinite(conversationId)
      ? { kind: "conversation" as const, conversationId }
      : undefined
  sendSystemNotification(title, body, target, { dedupeKey: key }).catch(
    () => {}
  )
}

/** @internal test helper */
export function __resetToolWatchdogNotifyDedupeForTests(): void {
  notifiedToolWatchdogKeys.clear()
}

/** Upsert one out-of-turn tool-call info into the bounded registry,
 *  evicting the oldest entry past the cap. Returns a fresh map. */
function recordOutOfTurnToolCall(
  existing: ReadonlyMap<string, PermissionToolContext> | null,
  info: PermissionToolContext
): ReadonlyMap<string, PermissionToolContext> {
  const next = new Map(existing ?? [])
  next.delete(info.tool_call_id)
  next.set(info.tool_call_id, info)
  while (next.size > OUT_OF_TURN_TOOL_CALL_CAP) {
    const oldest = next.keys().next().value
    if (oldest === undefined) break
    next.delete(oldest)
  }
  return next
}

/** Keep the Kimi OAuth bindings this client established when a newer snapshot
 *  replaces the live message (see `rebindKimiMcpOAuth`). Matched by tool-call
 *  id; a call the snapshot no longer has, or has settled, loses its binding. */
function carryKimiMcpOAuth(
  previous: LiveMessage | null,
  hydrated: LiveMessage | null
): LiveMessage | null {
  if (!previous || !hydrated) return hydrated
  const bound = new Map<string, ToolCallMeta>()
  for (const block of previous.content) {
    if (block.type === "tool_call" && readKimiMcpOAuth(block.info.meta)) {
      bound.set(block.info.tool_call_id, block.info.meta)
    }
  }
  if (bound.size === 0) return hydrated
  let changed = false
  const content = hydrated.content.map((block) => {
    if (block.type !== "tool_call") return block
    const previousMeta = bound.get(block.info.tool_call_id)
    if (previousMeta === undefined) return block
    changed = true
    return {
      ...block,
      info: {
        ...block.info,
        // The bound name, as `mergeToolCallUpdate` keeps it while live.
        title: readKimiMcpOAuth(previousMeta)?.toolName ?? block.info.title,
        meta: rebindKimiMcpOAuth(previousMeta, block.info),
      },
    }
  })
  return changed ? { ...hydrated, content } : hydrated
}

type ToolCallUpdateAction = Extract<Action, { type: "TOOL_CALL_UPDATE" }>

/** Fold one `tool_call_update` into the tool call it revises. Shared by the
 *  in-turn path and a stopped turn's late reports (`foldCancelledTurnReport`),
 *  so a report lands the same way on either side of the turn's end. */
function mergeToolCallUpdate(
  info: ToolCallInfo,
  update: ToolCallUpdateAction
): ToolCallInfo {
  const output =
    update.raw_output === null || update.raw_output_append
      ? appendLiveToolRawOutput(info, update.raw_output)
      : replaceLiveToolRawOutput(update.raw_output)

  const oauth = readKimiMcpOAuth(info.meta)
  return {
    ...info,
    title: oauth?.toolName ?? update.title ?? info.title,
    status: update.status ?? info.status,
    content: update.content ?? info.content,
    raw_input: update.raw_input ?? info.raw_input,
    ...output,
    locations: update.locations ?? info.locations,
    meta: updateKimiMcpOAuth(info.meta, update, info.status),
    images: update.images !== null ? update.images : info.images,
  }
}

/** A stopped turn's record (`ConnectionState.cancelledTurn`), or `null` when
 *  the turn left no tool call open, which leaves its reports nothing to
 *  settle. */
function cancelledTurnOf(message: LiveMessage): CancelledTurnReports | null {
  const openCalls = new Set<string>()
  for (const block of message.content) {
    if (block.type === "tool_call" && toolStatusUnsettled(block.info.status)) {
      openCalls.add(block.info.tool_call_id)
    }
  }
  return openCalls.size > 0 ? { message, openCalls } : null
}

/** Fold an out-of-turn report into a stopped turn's record when it revises one
 *  of that turn's tool calls. Returns `turn` itself otherwise. */
function foldCancelledTurnReport(
  turn: CancelledTurnReports | null,
  update: ToolCallUpdateAction
): CancelledTurnReports | null {
  if (!turn) return turn
  const { content } = turn.message
  const index = content.findIndex(
    (b) => b.type === "tool_call" && b.info.tool_call_id === update.tool_call_id
  )
  const block = content[index]
  if (!block || block.type !== "tool_call") return turn
  const next = content.slice()
  next[index] = {
    type: "tool_call",
    info: mergeToolCallUpdate(block.info, update),
  }
  return { ...turn, message: { ...turn.message, content: next } }
}

function reduceSingleAction(
  state: ConnectionsMap,
  action: Exclude<Action, { type: "APPLY_EVENT_FRAME" }>,
  mutateUnpublished = false,
  effects?: ReducerEffect[]
): ConnectionsMap {
  switch (action.type) {
    case "CONNECTION_CREATED": {
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        connectionId: action.connectionId,
        contextKey: action.contextKey,
        agentType: action.agentType,
        workingDir: action.workingDir,
        status: "connecting",
        promptCapabilities: {
          image: false,
          audio: false,
          embedded_context: false,
        },
        supportsFork: false,
        supportsRewind: false,
        selectorsReady: false,
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        requestUsage: EMPTY_REQUEST_USAGE,
        requestEstimator: createRequestTokenEstimator(),
        generationClockStartedAt: null,
        promptSuggestion: null,
        remoteControl: null,
        liveMessage: null,
        acceptedCompletionMessageId: null,
        acceptedCompletionRuntimeConversationIds: null,
        pendingPermission: null,
        pendingUserMessage: null,
        steeredMessageIds: EMPTY_STEERED_MESSAGE_IDS,
        pendingQuestion: null,
        pendingAskQuestion: null,
        pendingPlanApproval: null,
        claudeApiRetry: null,
        sessionFailures: [],
        toolApprovals: EMPTY_TOOL_APPROVALS,
        asyncTasks: [],
        error: null,
        attachError: null,
        errorLevel: "error",
        loadError: null,
        loadErrorCode: null,
        loadErrorCommand: null,
        lastAppliedSeq: 0,
        isDelegationChild: false,
        parentToolUseId: null,
        parentConnectionId: null,
        isViewer: action.isViewer ?? false,
        configStale: false,
        configStaleKind: null,
        configStaleDismissed: false,
        backgroundOutstanding: 0,
        backgroundSettleSyncingSince: null,
        backgroundTasks: EMPTY_BACKGROUND_TASKS,
        delegatedChildren: EMPTY_DELEGATED_CHILDREN,
        outOfTurnToolCalls: null,
        hasPrompted: false,
        cancelledTurn: null,
        delegationRoute: null,
        conversationId: action.conversationId ?? null,
        delegationRouteOverride: action.delegationRouteOverride ?? null,
        waitingForSubagents: null,
        toolWatchdogProjections: {},
        toolWatchdogMaxVersions: {},
        lastToolWatchdogDiagnostic: null,
        ownershipGeneration: action.ownershipGeneration ?? null,
        ownerOperationId: action.ownerOperationId ?? null,
        ownerWindowLabel: action.ownerWindowLabel ?? null,
        sharedSession: action.sharedSession ?? null,
        snapshotTruncation: null,
      })
      return next
    }

    case "OWNERSHIP_LEASE_UPDATED": {
      const current = state.get(action.contextKey)
      if (!current) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...current,
        ownershipGeneration:
          action.ownershipGeneration !== undefined
            ? action.ownershipGeneration
            : current.ownershipGeneration,
        ownerOperationId:
          action.ownerOperationId !== undefined
            ? action.ownerOperationId
            : current.ownerOperationId,
        ownerWindowLabel:
          action.ownerWindowLabel !== undefined
            ? action.ownerWindowLabel
            : current.ownerWindowLabel,
      })
      return next
    }

    case "SHARED_SESSION_UPDATED": {
      const current = state.get(action.contextKey)
      const shared = current?.sharedSession
      if (!current || !shared || shared.generation !== action.generation) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...current,
        sharedSession: { ...shared, ...action.update },
      })
      return next
    }

    case "SHARED_SESSION_EVENT": {
      const current = state.get(action.contextKey)
      const shared = current?.sharedSession
      if (
        !current ||
        !shared ||
        shared.generation !== action.event.generation
      ) {
        return state
      }
      let nextShared = shared
      switch (action.event.type) {
        case "shared_session_phase_changed":
          nextShared = {
            ...shared,
            phase: sharedPhaseFromWire(action.event.phase),
          }
          break
        case "prompt_queued": {
          const item = sharedQueueItemFromWire(action.event.item)
          const without = shared.queue.filter(
            (queued) => queued.queueItemId !== item.queueItemId
          )
          nextShared = { ...shared, queue: [...without, item] }
          break
        }
        case "prompt_queue_item_cancelled": {
          const event = action.event as Extract<
            AcpEvent,
            { type: "prompt_queue_item_cancelled" }
          >
          nextShared = {
            ...shared,
            queue: shared.queue.filter(
              (item) => item.queueItemId !== event.queue_item_id
            ),
            activeTurn:
              shared.activeTurn?.queueItemId === event.queue_item_id
                ? { ...shared.activeTurn, promptSummary: null }
                : shared.activeTurn,
          }
          break
        }
        case "prompt_queue_item_failed": {
          const event = action.event as Extract<
            AcpEvent,
            { type: "prompt_queue_item_failed" }
          > & { seq: number }
          const failedItem =
            shared.queue.find(
              (item) => item.queueItemId === event.queue_item_id
            ) ??
            (shared.activeTurn?.queueItemId === event.queue_item_id
              ? shared.activeTurn.promptSummary
              : null)
          if (!failedItem) return state
          const failedRow: SharedQueuedPrompt = {
            ...failedItem,
            state: "failed",
            errorCode: event.error_code,
            failureEventSeq: event.seq,
          }
          nextShared = {
            ...shared,
            queue: [
              ...shared.queue.filter(
                (item) => item.queueItemId !== event.queue_item_id
              ),
              failedRow,
            ],
            activeTurn:
              shared.activeTurn?.queueItemId === event.queue_item_id
                ? { ...shared.activeTurn, promptSummary: null }
                : shared.activeTurn,
          }
          break
        }
        case "prompt_dispatch_started": {
          const turn = action.event.turn
          const promptSummary =
            shared.queue.find(
              (item) => item.queueItemId === turn.queue_item_id
            ) ?? null
          nextShared = {
            ...shared,
            queue: shared.queue.filter(
              (item) => item.queueItemId !== turn.queue_item_id
            ),
            activeTurn: {
              ...sharedTurnFromWire(turn),
              promptSummary,
            },
          }
          break
        }
        case "shared_turn_settled": {
          if (shared.activeTurn?.turnId !== action.event.turn_id) return state
          const settledQueueItemId = shared.activeTurn.queueItemId
          const existingFailedRow = shared.queue.find(
            (item) =>
              item.queueItemId === settledQueueItemId && item.state === "failed"
          )
          const synthesizedFailedRow =
            action.event.outcome === "failed" &&
            !existingFailedRow &&
            shared.activeTurn.promptSummary
              ? {
                  ...shared.activeTurn.promptSummary,
                  state: "failed" as const,
                  errorCode: "shared_turn_failed",
                  failureEventSeq: action.event.seq,
                }
              : null
          nextShared = {
            ...shared,
            queue:
              action.event.outcome === "failed"
                ? existingFailedRow
                  ? shared.queue.map((item) =>
                      item === existingFailedRow
                        ? {
                            ...item,
                            failureEventSeq: Math.max(
                              item.failureEventSeq ?? 0,
                              action.event.seq
                            ),
                          }
                        : item
                    )
                  : synthesizedFailedRow
                    ? [
                        ...shared.queue.filter(
                          (item) => item.queueItemId !== settledQueueItemId
                        ),
                        synthesizedFailedRow,
                      ]
                    : shared.queue
                : shared.queue.filter(
                    (item) => item.queueItemId !== settledQueueItemId
                  ),
            activeTurn: null,
          }
          break
        }
        case "prompt_queue_depth_changed":
          return state
      }
      if (nextShared === shared) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, { ...current, sharedSession: nextShared })
      return next
    }

    case "DISMISS_FAILED_SHARED_PROMPT": {
      const current = state.get(action.contextKey)
      const shared = current?.sharedSession
      if (!current || !shared) return state
      const queue = shared.queue.filter(
        (item) =>
          item.queueItemId !== action.queueItemId || item.state !== "failed"
      )
      if (queue.length === shared.queue.length) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...current,
        sharedSession: { ...shared, queue },
      })
      return next
    }

    case "DELEGATION_CHILD_ATTACH": {
      // Idempotent merge: if an entry already exists for this key with the
      // same connectionId (canonical viewer or prior attach), enrich
      // delegation metadata without blowing away the live stream. If the
      // connectionId differs we replace, since a new spawn won the race.
      const existing = state.get(action.contextKey)
      if (existing && existing.connectionId === action.connectionId) {
        if (
          existing.isDelegationChild &&
          existing.parentConnectionId === action.parentConnectionId &&
          existing.parentToolUseId === action.parentToolUseId
        ) {
          return state
        }
        const next = writableConnections(state, mutateUnpublished)
        next.set(action.contextKey, {
          ...existing,
          isDelegationChild: true,
          parentConnectionId: action.parentConnectionId,
          parentToolUseId: action.parentToolUseId,
        })
        return next
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        connectionId: action.connectionId,
        contextKey: action.contextKey,
        agentType: action.agentType,
        workingDir: null,
        // The child is already alive in the backend by the time
        // delegation_started fires; treat it as connected so any UI
        // surface that gates on status reflects reality.
        status: "connected",
        promptCapabilities: {
          image: false,
          audio: false,
          embedded_context: false,
        },
        supportsFork: false,
        supportsRewind: false,
        selectorsReady: true,
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        requestUsage: EMPTY_REQUEST_USAGE,
        requestEstimator: createRequestTokenEstimator(),
        generationClockStartedAt: null,
        promptSuggestion: null,
        remoteControl: null,
        liveMessage: null,
        acceptedCompletionMessageId: null,
        acceptedCompletionRuntimeConversationIds: null,
        pendingPermission: null,
        pendingUserMessage: null,
        steeredMessageIds: EMPTY_STEERED_MESSAGE_IDS,
        pendingQuestion: null,
        pendingAskQuestion: null,
        pendingPlanApproval: null,
        claudeApiRetry: null,
        sessionFailures: [],
        toolApprovals: EMPTY_TOOL_APPROVALS,
        asyncTasks: [],
        error: null,
        attachError: null,
        errorLevel: "error",
        loadError: null,
        loadErrorCode: null,
        loadErrorCommand: null,
        lastAppliedSeq: 0,
        isDelegationChild: true,
        parentToolUseId: action.parentToolUseId,
        parentConnectionId: action.parentConnectionId,
        isViewer: false,
        configStale: false,
        configStaleKind: null,
        configStaleDismissed: false,
        backgroundOutstanding: 0,
        backgroundSettleSyncingSince: null,
        backgroundTasks: EMPTY_BACKGROUND_TASKS,
        delegatedChildren: EMPTY_DELEGATED_CHILDREN,
        hasPrompted: false,
        cancelledTurn: null,
        outOfTurnToolCalls: null,
        delegationRoute: null,
        conversationId: null,
        delegationRouteOverride: null,
        waitingForSubagents: null,
        toolWatchdogProjections: {},
        toolWatchdogMaxVersions: {},
        lastToolWatchdogDiagnostic: null,
        sharedSession: null,
        snapshotTruncation: null,
      })
      return next
    }

    case "DELEGATION_CHILD_DETACH": {
      const existing = state.get(action.contextKey)
      if (!existing || !existing.isDelegationChild) return state
      const next = writableConnections(state, mutateUnpublished)
      if (action.retainObserver) {
        next.set(action.contextKey, {
          ...existing,
          isDelegationChild: false,
          parentConnectionId: null,
          parentToolUseId: null,
        })
        return next
      }
      next.delete(action.contextKey)
      return next
    }

    case "OBSERVER_METADATA_MERGED": {
      const current = state.get(action.contextKey)
      if (!current) return state
      const nextConversationId =
        action.conversationId != null
          ? action.conversationId
          : current.conversationId
      const nextWorkingDir = current.workingDir ?? action.workingDir
      if (
        current.isViewer &&
        current.conversationId === nextConversationId &&
        current.workingDir === nextWorkingDir
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...current,
        isViewer: true,
        conversationId: nextConversationId,
        workingDir: nextWorkingDir,
      })
      return next
    }

    case "HYDRATE_FROM_SNAPSHOT": {
      const current = state.get(action.contextKey)
      if (!current) return state
      // Identity guard: the connection at this contextKey may have been
      // disconnected and replaced between the snapshot fetch firing and
      // its async response. eventSeq alone is not enough — a stale snapshot
      // from connection A (high seq) would otherwise overwrite a fresh
      // connection B (lastAppliedSeq=0) at the same contextKey.
      if (current.connectionId !== action.patch.connectionId) return state

      // Latched-once / fill-null fields are always safe to merge, even when
      // the snapshot is stale by event_seq. Their producing events
      // (`selectors_ready`, `fork_supported`, `session_modes`,
      // `session_config_options`, `available_commands`, `prompt_capabilities`)
      // typically fire only once during the initial handshake, so the
      // snapshot is the only recovery path after a refresh that missed the
      // original live event. Without this, a mid-stream browser refresh
      // races the snapshot fetch against new content_delta events: the
      // deltas advance lastAppliedSeq past the snapshot's event_seq, the
      // outer guard rejects the patch, and `selectorsReady` never recovers
      // — leaving the bottom status bar stuck on "正在初始化 xxx 会话".
      const mergedSelectorsReady =
        action.patch.selectorsReady || current.selectorsReady
      const mergedSupportsFork =
        action.patch.supportsFork || current.supportsFork
      const mergedSupportsRewind =
        action.patch.supportsRewind || current.supportsRewind
      // Fill-null like `modes`: set once per connection, by an event a
      // refresh may have missed.
      const mergedUsageReportId =
        current.usageReportId ?? action.patch.usageReportId ?? null
      const mergedModes = current.modes ?? action.patch.modes
      const mergedConfigOptions =
        current.configOptions ?? action.patch.configOptions
      const mergedAvailableCommands =
        current.availableCommands ?? action.patch.availableCommands
      const mergedPromptCapabilities =
        action.patch.promptCapabilities ?? current.promptCapabilities
      // Fill-null: recover conversation binding when connect started without a
      // row (draft tab). Never clear an already-bound id with a null patch.
      const mergedConversationId =
        current.conversationId ?? action.patch.conversationId ?? null
      // Shared queue/phase state is authoritative at an equal sequence (the
      // snapshot can carry a projection not represented by a later event), but
      // an older snapshot must never overwrite a newer live projection.
      const mayMergeSharedSession =
        action.patch.eventSeq >= current.lastAppliedSeq
      const mergedSharedSession =
        mayMergeSharedSession &&
        current.sharedSession &&
        action.patch.sharedSession &&
        current.sharedSession.generation ===
          action.patch.sharedSession.generation
          ? {
              ...current.sharedSession,
              phase: action.patch.sharedSession.phase,
              queue: mergeSharedQueueWithRetainedFailures(
                current.sharedSession.queue,
                action.patch.sharedSession.queue,
                action.patch.eventSeq
              ),
              activeTurn: mergeSharedActiveTurnPromptSummary(
                current.sharedSession.activeTurn,
                action.patch.sharedSession.activeTurn
              ),
              leaseExpiresAt:
                action.patch.sharedSession.leaseExpiresAt ??
                current.sharedSession.leaseExpiresAt,
            }
          : current.sharedSession
      // Latched like `selectorsReady`: a turn that ran stays run, however old
      // the snapshot that reports it.
      const mergedHasPrompted = action.patch.hasPrompted || current.hasPrompted

      // Race guard: the snapshot may have been generated BEFORE events
      // that have since arrived and been applied to in-memory state.
      // Mutable fields (status, sessionId, liveMessage, pendingPermission,
      // usage, error) are fresher in memory than in the snapshot and must NOT
      // be overwritten — but the latched/fill-null fields above are still
      // applied so the once-per-lifetime bits can recover. `error` in
      // particular is cleared on a new prompt (STATUS_CHANGED → prompting), so
      // folding a stale snapshot's `lastError` back in here would resurrect an
      // error the current turn already cleared; it is recovered on the fresh
      // path below instead.
      // AIR failure records merge on BOTH branches: the per-id monotonic rule
      // is idempotent and can only add or upgrade entries, never clobber a
      // fresher live one — so even a stale-by-eventSeq snapshot may safely
      // contribute records this client attached too late to see live.
      const mergedSessionFailures = mergeSessionFailures(
        current.sessionFailures,
        action.patch.sessionFailures
      )
      // Approval records merge on both branches too, by the same reasoning:
      // the later decision per call wins, so even a stale snapshot can only
      // add calls this client attached too late to see answered.
      const mergedToolApprovals = mergeToolApprovals(
        current.toolApprovals,
        action.patch.toolApprovals
      )
      // Async tasks contribute on both branches — a client that attached
      // mid-episode has no other way to learn about work already running — but
      // NOT by the same rule, because the rows carry no revision. On the fresh
      // branch the snapshot is the backend's merge of every delta up to a seq
      // this client hasn't reached, so replacing by id is right. On the stale
      // branch it predates deltas already applied here, and replacing would
      // walk a task the client watched finish back to `running` with no live
      // event left to correct it. There it may only ADD ids we don't have.
      //
      // Both branches are additionally gated on the snapshot describing the
      // SESSION we are on. The rows are session-scoped and the fork transition
      // clears them, but a snapshot fetch that started before the fork can land
      // after it — a viewer hydrating while the owner's route consumed the fork
      // event is the ordinary way there — and would re-add rows whose terminal
      // frames now publish on a session id this connection has left. Nothing
      // would ever settle them: no live event, no valid stop target, and a live
      // row defers the idle sweep. The same identity-guard shape as the
      // `connectionId` check above, one level down.
      const sameSession =
        action.patch.sessionId === null ||
        current.sessionId === null ||
        action.patch.sessionId === current.sessionId
      const isStaleSnapshot = action.patch.eventSeq <= current.lastAppliedSeq
      const mergedAsyncTasks = !sameSession
        ? current.asyncTasks
        : isStaleSnapshot
          ? adoptUnknownAsyncTasks(current.asyncTasks, action.patch.asyncTasks)
          : mergeAsyncTasks(current.asyncTasks, action.patch.asyncTasks)

      if (isStaleSnapshot) {
        if (
          mergedSelectorsReady === current.selectorsReady &&
          mergedSupportsFork === current.supportsFork &&
          mergedSupportsRewind === current.supportsRewind &&
          mergedUsageReportId === (current.usageReportId ?? null) &&
          mergedModes === current.modes &&
          mergedConfigOptions === current.configOptions &&
          mergedAvailableCommands === current.availableCommands &&
          mergedPromptCapabilities === current.promptCapabilities &&
          mergedConversationId === current.conversationId &&
          mergedSessionFailures === current.sessionFailures &&
          mergedSharedSession === current.sharedSession &&
          mergedHasPrompted === current.hasPrompted &&
          mergedToolApprovals === current.toolApprovals &&
          mergedAsyncTasks === current.asyncTasks
        ) {
          return state
        }
        const next = writableConnections(state, mutateUnpublished)
        next.set(action.contextKey, {
          ...current,
          modes: mergedModes,
          configOptions: mergedConfigOptions,
          availableCommands: mergedAvailableCommands,
          promptCapabilities: mergedPromptCapabilities,
          selectorsReady: mergedSelectorsReady,
          supportsFork: mergedSupportsFork,
          supportsRewind: mergedSupportsRewind,
          usageReportId: mergedUsageReportId,
          hasPrompted: mergedHasPrompted,
          sessionFailures: mergedSessionFailures,
          sharedSession: mergedSharedSession,
          toolApprovals: mergedToolApprovals,
          asyncTasks: mergedAsyncTasks,
        })
        return next
      }

      const hydratedLiveMessage = retainInFlightLiveMessageIdentity(
        current.liveMessage,
        current.status,
        sameSession
          ? carryKimiMcpOAuth(current.liveMessage, action.patch.liveMessage)
          : action.patch.liveMessage,
        action.patch.status
      )
      const hydratedPendingPermission = mergePendingPermissionWithLiveMessage(
        action.patch.pendingPermission,
        hydratedLiveMessage ?? current.liveMessage
      )
      const hydratedRequestEstimator = replaceEstimatorFromHydration(
        estimatorFor(current),
        estimatorHydrationSeed(hydratedLiveMessage)
      )
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...current,
        status: action.patch.status,
        sessionId: action.patch.sessionId,
        modes: action.patch.modes,
        configOptions: action.patch.configOptions,
        availableCommands: action.patch.availableCommands,
        usage: action.patch.usage,
        requestEstimator: hydratedRequestEstimator,
        requestUsage: EMPTY_REQUEST_USAGE,
        generationClockStartedAt: null,
        // Current state like `usage`; a stale snapshot never reaches here, so
        // it cannot bring back a prediction a later prompt already spent.
        promptSuggestion: action.patch.promptSuggestion,
        remoteControl: action.patch.remoteControl,
        liveMessage: hydratedLiveMessage,
        // A snapshot with a turn in flight carries a prompt newer than any the
        // user stopped, which ends that turn's window as the status event of
        // that prompt would have.
        cancelledTurn:
          action.patch.status === "prompting" ? null : current.cancelledTurn,
        // The snapshot's live message REPLACES the local one, and the wire has
        // no `steering` block (the backend never records one — see
        // `snapshot-denormalize`), so every adopted mid-turn message is gone
        // from the transcript with it. Keeping the adoption ids past that would
        // hide the strips for messages that are no longer rendered anywhere,
        // which is the one failure worse than showing them twice. Drop them:
        // the notes list (hydrated from the same snapshot's `feedback`) shows
        // those messages as strips again.
        //
        // Unconditional, including a null `liveMessage` — where the runtime
        // mirror keeps the previous one (it never writes null) and the steered
        // turn is still on screen for now. Holding the ids would be right for
        // that frame and wrong from the next delta on, which rebuilds the live
        // message without the block and would leave the message nowhere for
        // the rest of the turn. The cost is the opposite way round: a message
        // whose persisted copy the transcript is already showing gets a strip
        // beside it until the turn ends. Turn-scoped, and visible.
        steeredMessageIds: EMPTY_STEERED_MESSAGE_IDS,
        pendingPermission: hydratedPendingPermission,
        pendingAskQuestion: action.patch.pendingAskQuestion,
        pendingPlanApproval: action.patch.pendingPlanApproval,
        askDelegate: action.patch.askDelegate ?? null,
        pendingUserMessage: action.patch.pendingUserMessage,
        promptCapabilities: mergedPromptCapabilities,
        selectorsReady: mergedSelectorsReady,
        // Current state like `status`: the backend's recorded composer pick.
        composerModeId: action.patch.composerModeId,
        supportsFork: mergedSupportsFork,
        supportsRewind: mergedSupportsRewind,
        usageReportId: mergedUsageReportId,
        hasPrompted: mergedHasPrompted,
        // Staleness is a current-state field (like status): apply the snapshot's
        // value on the fresh path. `configStaleDismissed` is client-local and
        // preserved via `...current`.
        configStale: action.patch.configStale,
        configStaleKind: action.patch.configStaleKind,
        // Current-state field like `status`: a client attaching mid-episode
        // recovers the pending-background count the one-shot events won't
        // replay for it (sweep exemption + chip).
        backgroundOutstanding: action.patch.backgroundOutstanding,
        // Authoritative route snapshot — never derived from live settings.
        delegationRoute: action.patch.delegationRoute,
        // Waiting projection is independent of status / turn_in_flight.
        waitingForSubagents: action.patch.waitingForSubagents,
        // Attach-replayable watchdog map (Task 8/9). Always replace with the
        // authoritative snapshot map on a fresh hydrate path.
        toolWatchdogProjections: action.patch.toolWatchdogProjections ?? {},
        // Seed complete per-lease terminal floors from the snapshot field
        // (multi-lease tombstones), then merge live map + last diagnostic so
        // older servers without tool_watchdog_max_versions still work.
        toolWatchdogMaxVersions: (() => {
          const maxVersions: Record<string, number> = {
            ...(action.patch.toolWatchdogMaxVersions ?? {}),
          }
          const map = action.patch.toolWatchdogProjections ?? {}
          for (const [id, p] of Object.entries(map)) {
            maxVersions[id] = Math.max(maxVersions[id] ?? 0, p.version)
          }
          const diag = action.patch.lastToolWatchdogDiagnostic
          if (diag) {
            maxVersions[diag.lease_id] = Math.max(
              maxVersions[diag.lease_id] ?? 0,
              diag.version
            )
          }
          return maxVersions
        })(),
        // Prefer server-retained last diagnostic (survives timed_out). Fall
        // back to the latest live projection by transition wall time — never
        // by per-lease version alone (versions restart at 1 per lease).
        lastToolWatchdogDiagnostic: (() => {
          const retained = action.patch.lastToolWatchdogDiagnostic ?? null
          const map = action.patch.toolWatchdogProjections ?? {}
          let best: import("@/lib/types").ToolWatchdogProjection | null =
            retained
          for (const p of Object.values(map)) {
            if (!best || isNewerDiagnosticProjection(p, best)) {
              best = p
            }
          }
          return best
        })(),
        // Fill-null conversation binding (draft tab → linked row).
        conversationId: mergedConversationId,
        backgroundTasks: action.patch.backgroundTasks,
        // Current state too, and the only way a client that attaches while a
        // delegation runs learns of it: the running frame is one-shot.
        delegatedChildren: action.patch.delegatedChildren,
        sessionFailures: mergedSessionFailures,
        toolApprovals: mergedToolApprovals,
        asyncTasks: mergedAsyncTasks,
        // Fresh snapshot only. The stale path above keeps a cleared in-memory
        // error. Like `status`, this is state — never a notification.
        error: action.patch.lastError,
        errorLevel: action.patch.lastErrorLevel,
        attachError: null,
        lastAppliedSeq: action.patch.eventSeq,
        sharedSession: mergedSharedSession,
        snapshotTruncation: action.patch.snapshotTruncation ?? null,
      })
      effects?.push(() =>
        publishRequestUsage(mergedConversationId, EMPTY_REQUEST_USAGE)
      )
      return next
    }

    case "CONTINUATION_WAITING_CHANGED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if (conn.waitingForSubagents === action.waiting) return state
      // Structural equality: avoid re-render when projection is identical.
      if (
        conn.waitingForSubagents &&
        action.waiting &&
        conn.waitingForSubagents.conversation_id ===
          action.waiting.conversation_id &&
        conn.waitingForSubagents.state === action.waiting.state &&
        conn.waitingForSubagents.generation === action.waiting.generation &&
        conn.waitingForSubagents.armed_at === action.waiting.armed_at &&
        conn.waitingForSubagents.wake_at === action.waiting.wake_at
      ) {
        return state
      }
      if (conn.waitingForSubagents == null && action.waiting == null) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        waitingForSubagents: action.waiting,
      })
      return next
    }

    case "TOOL_WATCHDOG_CHANGED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const current = conn.toolWatchdogProjections ?? {}
      const { map: nextMap, maxVersionByLease: nextMax } =
        reduceToolWatchdogProjectionMap(
          current,
          action.projection,
          conn.toolWatchdogMaxVersions ?? {}
        )
      // Retain the latest transition for session-details (by transition_at),
      // including terminal timed_out/cleared that leave the live map.
      const prevDiag = conn.lastToolWatchdogDiagnostic ?? null
      const nextDiag =
        !prevDiag || isNewerDiagnosticProjection(action.projection, prevDiag)
          ? action.projection
          : prevDiag
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        toolWatchdogProjections: nextMap,
        toolWatchdogMaxVersions: nextMax,
        lastToolWatchdogDiagnostic: nextDiag,
      })
      return next
    }

    case "DELEGATION_ROUTE_AVAILABILITY": {
      const conn = state.get(action.contextKey)
      if (!conn?.delegationRoute) return state
      if (conn.delegationRoute.delegation_available === action.available) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        delegationRoute: {
          ...conn.delegationRoute,
          delegation_available: action.available,
        },
      })
      return next
    }

    case "EVENT_APPLIED": {
      const current = state.get(action.contextKey)
      if (!current) return state
      // Idempotent: only advances if the new seq is strictly higher.
      if (action.seq <= current.lastAppliedSeq) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...current,
        lastAppliedSeq: action.seq,
      })
      return next
    }

    case "CONNECTION_REMOVED": {
      const next = writableConnections(state, mutateUnpublished)
      next.delete(action.contextKey)
      return next
    }

    case "REMOVE_ALL":
      return new Map()

    case "REKEY_CONNECTION": {
      const conn = state.get(action.fromKey)
      if (!conn) return state
      // Defensive: if toKey already has an entry, do not clobber it.
      if (state.has(action.toKey)) return state
      const next = writableConnections(state, mutateUnpublished)
      next.delete(action.fromKey)
      next.set(action.toKey, { ...conn, contextKey: action.toKey })
      return next
    }

    case "STATUS_CHANGED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = writableConnections(state, mutateUnpublished)
      const updated = { ...conn, status: action.status }
      if (action.status === "disconnected" || action.status === "error") {
        // Remote Control ran in the agent CLI, which is gone.
        updated.remoteControl = null
      }
      if (action.status === "prompting") {
        updated.acceptedCompletionMessageId = null
        updated.acceptedCompletionRuntimeConversationIds = null
        updated.hasPrompted = true
        updated.liveMessage = {
          id:
            action.eventSeq == null
              ? randomUUID()
              : `acp:${conn.connectionId}:${action.eventSeq}`,
          role: "assistant",
          content: [],
          startedAt: Date.now(),
        }
        updated.requestEstimator = createRequestTokenEstimator()
        updated.requestUsage = EMPTY_REQUEST_USAGE
        updated.generationClockStartedAt = null
        effects?.push(() =>
          publishRequestUsage(conn.conversationId, EMPTY_REQUEST_USAGE)
        )
        updated.pendingQuestion = null
        updated.claudeApiRetry = null
        updated.error = null
        // Steering adoptions belong to the turn whose stream they split.
        updated.steeredMessageIds = EMPTY_STEERED_MESSAGE_IDS
        // Starting a prompt past an active AIR failure acknowledges it —
        // settle EVERYTHING (watermarks retained). A failure that is still
        // real re-arms via a higher revision on the same id.
        updated.sessionFailures = settleSessionFailures(
          conn.sessionFailures,
          "all"
        )
        // The out-of-turn window ended: its tool-call contexts (kept only for
        // background permission enrichment) are stale for the new turn.
        updated.outOfTurnToolCalls = null
        // A new turn ends the window in which a stopped one's reports land.
        updated.cancelledTurn = null
        // The predicted prompt was for this prompt's place, so it is spent
        // whatever the user sent (the backend clears its copy the same way).
        updated.promptSuggestion = null
      } else if (conn.status === "prompting") {
        updated.pendingUserMessage = null
        updated.requestEstimator = discardEstimatedRequest(estimatorFor(conn))
        updated.generationClockStartedAt = null
        // Prompt cycle ended: clear in-flight Claude API retry banner.
        updated.claudeApiRetry = null
        // AIR failures deliberately NOT settled here: leaving `prompting`
        // covers error/cancel exits too, where the incident did not recover —
        // settling on any exit painted a still-dead connection as a recovered
        // warning. The `turn_complete` handler settles warnings on a clean
        // `end_turn` instead (SETTLE_SESSION_FAILURES), after the response's
        // terminal error escalation (if any) has already landed.
        // A blocked ask_user_question can't outlive its turn. The normal path
        // clears it via `question_resolved`; this is the safety net for a turn
        // that ended without one (agent error / abandoned block).
        updated.pendingAskQuestion = null
        // Likewise a blocked exit_plan_mode approval — cleared via
        // `plan_approval_resolved` normally; this is the turn-end safety net.
        updated.pendingPlanApproval = null
      }
      // Keep a stopped turn for the reports that close its cards (see
      // `ConnectionState.cancelledTurn`). Keyed on the message, so ending the
      // same turn again keeps the reports already folded in.
      if (
        action.stopReason === "cancelled" &&
        conn.liveMessage &&
        conn.cancelledTurn?.message.id !== conn.liveMessage.id
      ) {
        updated.cancelledTurn = cancelledTurnOf(conn.liveMessage)
      }
      next.set(action.contextKey, updated)
      return next
    }

    case "PENDING_USER_MESSAGE_CHANGED": {
      const conn = state.get(action.contextKey)
      if (!conn || conn.pendingUserMessage === action.message) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        pendingUserMessage: action.message,
      })
      return next
    }

    case "TURN_COMPLETION_ACCEPTED": {
      const conn = state.get(action.contextKey)
      if (!conn || conn.liveMessage?.id !== action.messageId) return state
      if (
        conn.acceptedCompletionMessageId === action.messageId &&
        conn.acceptedCompletionRuntimeConversationIds?.length ===
          action.runtimeConversationIds.length &&
        conn.acceptedCompletionRuntimeConversationIds.every(
          (id, index) => id === action.runtimeConversationIds[index]
        )
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        acceptedCompletionMessageId: action.messageId,
        acceptedCompletionRuntimeConversationIds: action.runtimeConversationIds,
      })
      return next
    }

    case "SET_BACKGROUND_OUTSTANDING": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      // Settle-syncing bridge: a settlement whose reply arrives OUT OF TURN
      // (as a separate overlay turn) means that reply is being generated — arm
      // the "syncing results" hint to fill the gap until it surfaces. The
      // backend classifies this per settle via `wire_visible` (folded into
      // `outOfTurnSettleCount` by the handler): under claude-agent-acp #870 the
      // launching turn is held OPEN and the reply streams LIVE as its tail —
      // already on screen, no gap to bridge — so those are excluded. Arming for
      // a held settle would STRAND the hint: its reply never arrives as an
      // overlay `turns` event, so nothing disarms it and it sits until the 30s
      // cap. The first genuinely out-of-turn `turns` event disarms.
      const syncingSince =
        action.outOfTurnSettleCount > 0
          ? Date.now()
          : action.turnsCount > 0
            ? null
            : conn.backgroundSettleSyncingSince
      const sameTasks = sameBackgroundTasks(conn.backgroundTasks, action.tasks)
      if (
        conn.backgroundOutstanding === action.outstanding &&
        conn.backgroundSettleSyncingSince === syncingSince &&
        sameTasks
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        backgroundOutstanding: action.outstanding,
        backgroundSettleSyncingSince: syncingSince,
        backgroundTasks: sameTasks ? conn.backgroundTasks : action.tasks,
      })
      return next
    }

    case "DELEGATION_RUNNING": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const running = conn.delegatedChildren.includes(action.childConnectionId)
      if (running === action.running) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        delegatedChildren: action.running
          ? [...conn.delegatedChildren, action.childConnectionId]
          : conn.delegatedChildren.filter(
              (id) => id !== action.childConnectionId
            ),
      })
      return next
    }

    case "CONTENT_DELTA":
    case "THINKING": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const updated = applyStreamingAction(conn, action)
      if (!updated) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, updated)
      return next
    }

    case "TURN_ATTEMPT_ROLLBACK": {
      const conn = state.get(action.contextKey)
      if (!conn || conn.status !== "prompting" || !conn.liveMessage) {
        return state
      }
      const currentEstimator = estimatorFor(conn)
      const requestEstimator = discardEstimatedRequest(currentEstimator)
      const liveMessage = rollbackLiveMessageAttempt(conn.liveMessage)
      if (
        liveMessage === conn.liveMessage &&
        requestEstimator === currentEstimator
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        liveMessage,
        requestEstimator,
        generationClockStartedAt: null,
      })
      return next
    }

    case "STREAM_BATCH": {
      if (action.actions.length === 0) return state
      const grouped = new Map<string, StreamingAction[]>()
      for (const streamAction of action.actions) {
        const list = grouped.get(streamAction.contextKey)
        if (list) {
          list.push(streamAction)
        } else {
          grouped.set(streamAction.contextKey, [streamAction])
        }
      }

      let next: ConnectionsMap | null = null

      for (const [contextKey, streamActions] of grouped) {
        const source = next ?? state
        const conn = source.get(contextKey)
        if (!conn) continue

        let updatedConn = conn
        let hasChange = false
        for (const streamAction of streamActions) {
          const updated = applyStreamingAction(updatedConn, streamAction)
          if (!updated) continue
          updatedConn = updated
          hasChange = true
        }
        if (!hasChange) continue

        if (!next) {
          next = writableConnections(state, mutateUnpublished)
        }
        next.set(contextKey, updatedConn)
      }

      return next ?? state
    }

    case "TOOL_CALL": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const meta = startKimiMcpOAuth(conn.agentType, action.title, action.meta)
      // Out-of-turn wire tool activity stays OUT of `liveMessage` (the
      // transcript overlay renders that content — grafting it here recreated
      // the garbled-timeline bug), but its context is still recorded so a
      // background permission request can render command/diff details.
      if (conn.status !== "prompting") {
        const info: PermissionToolContext = {
          tool_call_id: action.tool_call_id,
          title: action.title,
          kind: action.kind,
          raw_input: action.raw_input,
          meta,
        }
        const next = writableConnections(state, mutateUnpublished)
        next.set(action.contextKey, {
          ...conn,
          outOfTurnToolCalls: recordOutOfTurnToolCall(
            conn.outOfTurnToolCalls,
            info
          ),
          // A request that came in before the call it is about (as in a turn
          // Claude Code runs on its own) is filled in now, as an update is.
          pendingPermission: mergePendingPermissionWithLiveInfo(
            conn.pendingPermission,
            info
          ),
        })
        return next
      }
      const requestEstimator =
        conn.agentType === "codex" &&
        action.raw_input_is_model_authored === true &&
        action.raw_input != null &&
        action.raw_input.length > 0
          ? observeEstimatedSnapshot(
              estimatorFor(conn),
              `tool:${action.tool_call_id}`,
              action.raw_input,
              estimatorObservation(conn, action.receivedAt)
            )
          : estimatorFor(conn)
      const prev = ensureLiveMessage(conn.liveMessage)
      const existingIndex = prev.content.findIndex(
        (b) =>
          b.type === "tool_call" && b.info.tool_call_id === action.tool_call_id
      )
      let newContent: LiveContentBlock[]
      if (existingIndex !== -1) {
        const block = prev.content[existingIndex]
        if (block.type === "tool_call") {
          newContent = [
            ...prev.content.slice(0, existingIndex),
            {
              type: "tool_call",
              info: {
                ...block.info,
                title: action.title ?? block.info.title,
                kind: action.kind ?? block.info.kind,
                status: action.status ?? block.info.status,
                content: action.content ?? block.info.content,
                raw_input: action.raw_input ?? block.info.raw_input,
                ...(action.raw_output !== null
                  ? replaceLiveToolRawOutput(action.raw_output)
                  : appendLiveToolRawOutput(block.info, null)),
                // The block may be the placeholder a permission request drew
                // before this frame was applied (the agent's announcement and
                // its request reach codeg on separate paths, either first).
                // The announcement is what names the tool
                // (`_meta.claudeCode.toolName`), so its `_meta` must land.
                locations: action.locations ?? block.info.locations,
                meta: meta ?? block.info.meta,
                images:
                  action.images !== null ? action.images : block.info.images,
              },
            },
            ...prev.content.slice(existingIndex + 1),
          ]
        } else {
          newContent = prev.content
        }
      } else {
        newContent = [
          ...prev.content,
          {
            type: "tool_call",
            info: {
              tool_call_id: action.tool_call_id,
              title: action.title,
              kind: action.kind,
              status: action.status,
              content: action.content,
              raw_input: action.raw_input,
              ...replaceLiveToolRawOutput(action.raw_output),
              locations: action.locations ?? null,
              meta,
              images: action.images ?? [],
            },
          },
        ]
      }
      const nextLiveMessage = { ...prev, content: newContent }
      const nextInfo = findLiveToolCallInfo(newContent, action.tool_call_id)
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        liveMessage: nextLiveMessage,
        pendingPermission: mergePendingPermissionWithLiveInfo(
          conn.pendingPermission,
          nextInfo
        ),
        claudeApiRetry: null,
        requestEstimator,
      })
      return next
    }

    case "TOOL_CALL_UPDATE": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      // Out-of-turn: stay out of `liveMessage` (see TOOL_CALL), but merge the
      // registry entry and backfill an open permission dialog waiting for
      // this tool's input — a background permission must still show its
      // command/diff details. A report on a tool call of a turn the user
      // stopped also folds into `cancelledTurn`. In-turn ordering is safe: the
      // panel flushes pending tool-call updates at turn_complete BEFORE status
      // flips back.
      if (conn.status !== "prompting") {
        const existing = conn.outOfTurnToolCalls?.get(action.tool_call_id)
        const merged: PermissionToolContext = {
          tool_call_id: action.tool_call_id,
          title: action.title ?? existing?.title ?? action.fallback_title,
          kind: existing?.kind ?? action.fallback_kind,
          raw_input: action.raw_input ?? existing?.raw_input ?? null,
          meta: action.meta ?? existing?.meta ?? null,
        }
        const next = writableConnections(state, mutateUnpublished)
        next.set(action.contextKey, {
          ...conn,
          outOfTurnToolCalls: recordOutOfTurnToolCall(
            conn.outOfTurnToolCalls,
            merged
          ),
          pendingPermission: mergePendingPermissionWithLiveInfo(
            conn.pendingPermission,
            merged
          ),
          cancelledTurn: foldCancelledTurnReport(conn.cancelledTurn, action),
        })
        return next
      }
      const requestEstimator =
        conn.agentType === "codex" &&
        action.raw_input_is_model_authored === true &&
        action.raw_input != null &&
        action.raw_input.length > 0
          ? observeEstimatedSnapshot(
              estimatorFor(conn),
              `tool:${action.tool_call_id}`,
              action.raw_input,
              estimatorObservation(conn, action.receivedAt)
            )
          : estimatorFor(conn)
      const prev = ensureLiveMessage(conn.liveMessage)
      const existingIndex = prev.content.findIndex(
        (b) =>
          b.type === "tool_call" && b.info.tool_call_id === action.tool_call_id
      )
      let newContent: LiveContentBlock[]

      if (existingIndex === -1) {
        const output = replaceLiveToolRawOutput(action.raw_output)
        newContent = [
          ...prev.content,
          {
            type: "tool_call",
            info: {
              tool_call_id: action.tool_call_id,
              title: action.title ?? action.fallback_title,
              kind: action.fallback_kind,
              status:
                action.status ??
                (output.raw_output_chunks.length > 0
                  ? "in_progress"
                  : "pending"),
              content: action.content,
              raw_input: action.raw_input,
              ...output,
              locations: action.locations ?? null,
              meta: action.meta ?? null,
              images: action.images ?? [],
            },
          },
        ]
      } else {
        const block = prev.content[existingIndex]
        if (block.type !== "tool_call") return state
        newContent = [
          ...prev.content.slice(0, existingIndex),
          {
            type: "tool_call" as const,
            info: mergeToolCallUpdate(block.info, action),
          },
          ...prev.content.slice(existingIndex + 1),
        ]
      }

      const nextLiveMessage = { ...prev, content: newContent }
      const nextInfo = findLiveToolCallInfo(newContent, action.tool_call_id)
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        liveMessage: nextLiveMessage,
        pendingPermission: mergePendingPermissionWithLiveInfo(
          conn.pendingPermission,
          nextInfo
        ),
        claudeApiRetry: null,
        requestEstimator,
      })
      return next
    }

    case "BATCH_TOOL_CALL_UPDATES": {
      let current = state
      for (const sub of action.actions) {
        current = reduceSingleAction(
          current,
          {
            type: "TOOL_CALL_UPDATE",
            ...sub,
          },
          mutateUnpublished,
          effects
        )
      }
      return current
    }

    case "PERMISSION_REQUEST": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      let updatedLiveMessage = conn.liveMessage
      const permissionCallId = extractPermissionToolCallId(action.tool_call)
      // Live tool context first; for an OUT-OF-TURN permission (background
      // sub-agent work — liveMessage intentionally untouched) fall back to
      // the out-of-turn registry so the dialog still shows command/diff.
      const existingInfo =
        (updatedLiveMessage
          ? findLiveToolCallInfo(updatedLiveMessage.content, permissionCallId)
          : null) ??
        (permissionCallId
          ? (conn.outOfTurnToolCalls?.get(permissionCallId) ?? null)
          : null)
      const permissionToolCall = mergePermissionToolCallWithLiveInfo(
        action.tool_call,
        existingInfo
      )
      const permissionToolInput =
        serializePermissionToolCall(permissionToolCall)
      if (
        updatedLiveMessage &&
        permissionCallId &&
        typeof permissionToolInput === "string"
      ) {
        const existingIndex = updatedLiveMessage.content.findIndex(
          (block) =>
            block.type === "tool_call" &&
            block.info.tool_call_id === permissionCallId
        )
        if (existingIndex !== -1) {
          const block = updatedLiveMessage.content[existingIndex]
          if (block.type === "tool_call") {
            const nextContent: LiveContentBlock[] = [
              ...updatedLiveMessage.content.slice(0, existingIndex),
              {
                type: "tool_call",
                info: {
                  ...block.info,
                  raw_input:
                    block.info.raw_input && block.info.raw_input.length > 0
                      ? block.info.raw_input
                      : permissionToolInput,
                },
              },
              ...updatedLiveMessage.content.slice(existingIndex + 1),
            ]
            updatedLiveMessage = {
              ...updatedLiveMessage,
              content: nextContent,
            }
          }
        } else {
          updatedLiveMessage = {
            ...updatedLiveMessage,
            content: [
              ...updatedLiveMessage.content,
              {
                type: "tool_call",
                info: {
                  tool_call_id: permissionCallId,
                  title:
                    extractPermissionToolTitle(action.tool_call) ??
                    action.fallback_title,
                  kind:
                    extractPermissionToolKind(action.tool_call) ??
                    action.fallback_kind,
                  status: "pending",
                  content: null,
                  raw_input: permissionToolInput,
                  raw_output_chunks: [],
                  raw_output_total_bytes: 0,
                  locations: null,
                  meta: null,
                  images: [],
                },
              },
            ],
          }
        }
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        liveMessage: updatedLiveMessage,
        pendingPermission: {
          request_id: action.request_id,
          tool_call: permissionToolCall,
          options: action.options,
          queued: action.queued,
        },
      })
      return next
    }

    case "PERMISSION_QUEUE_DEPTH": {
      // Depth-only: a request queued up behind the visible card, which emits no
      // PERMISSION_REQUEST of its own. No card up → nothing to annotate (a late
      // depth event after a drain must not resurrect one).
      const conn = state.get(action.contextKey)
      if (!conn?.pendingPermission) return state
      if (conn.pendingPermission.queued === action.depth) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        pendingPermission: {
          ...conn.pendingPermission,
          queued: action.depth,
        },
      })
      return next
    }

    case "PERMISSION_CLEARED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if (
        action.requestId !== undefined &&
        conn.pendingPermission?.request_id !== action.requestId
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        pendingPermission: null,
      })
      return next
    }

    case "TOOL_APPROVAL": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const merged = mergeToolApprovals(conn.toolApprovals, [action.approval])
      if (merged === conn.toolApprovals) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, { ...conn, toolApprovals: merged })
      return next
    }

    case "SET_PENDING_QUESTION": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        pendingQuestion: action.pendingQuestion,
      })
      return next
    }

    case "CLEAR_PENDING_QUESTION": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        pendingQuestion: null,
      })
      return next
    }

    case "SET_ASK_QUESTION": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        pendingAskQuestion: action.pendingAskQuestion,
      })
      return next
    }

    case "CLEAR_ASK_QUESTION": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if (
        action.questionId !== undefined &&
        conn.pendingAskQuestion?.question_id !== action.questionId
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        pendingAskQuestion: null,
      })
      return next
    }

    case "SET_PLAN_APPROVAL": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        pendingPlanApproval: action.pendingPlanApproval,
      })
      return next
    }

    case "SET_ASK_DELEGATE": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = new Map(state)
      next.set(action.contextKey, {
        ...conn,
        askDelegate: action.askDelegate,
      })
      return next
    }

    case "CLEAR_PLAN_APPROVAL": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if (
        action.approvalId !== undefined &&
        conn.pendingPlanApproval?.approval_id !== action.approvalId
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        pendingPlanApproval: null,
      })
      return next
    }

    case "SESSION_STARTED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = writableConnections(state, mutateUnpublished)
      // Mirrors the backend's `SessionStarted` arm: a CHANGED session id (a
      // fork) strands the AIR task rows, because their terminal frames are
      // published on the id this connection has left and never route here
      // again. The backend drops its table, and an empty snapshot table can't
      // clear ours for us (`mergeAsyncTasks` treats empty as "nothing to say"),
      // so without this the running list shows tasks that can never finish AND the
      // idle sweep below defers on them forever. Guarded on the id actually
      // changing, so a replayed announcement stays idempotent.
      const forked = conn.sessionId !== action.sessionId
      next.set(action.contextKey, {
        ...conn,
        sessionId: action.sessionId,
        asyncTasks: forked ? [] : conn.asyncTasks,
        // Likewise the predicted prompt: it follows the last turn of the
        // session left behind, and a fork starts from an earlier point of it.
        promptSuggestion: forked ? null : conn.promptSuggestion,
        // And Remote Control: codeg closes the session a fork leaves, and its
        // CLI with it.
        remoteControl: forked ? null : conn.remoteControl,
      })
      return next
    }

    case "CONVERSATION_LINKED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if (conn.conversationId === action.conversationId) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        conversationId: action.conversationId,
      })
      const previousConversationId = conn.conversationId
      if (previousConversationId != null && previousConversationId !== 0) {
        effects?.push(() =>
          aliasRequestUsageIds(previousConversationId, action.conversationId)
        )
      }
      const runtimeId = resolveRuntimeConversationIdForOwnership(
        action.conversationId
      )
      if (runtimeId != null && runtimeId !== action.conversationId) {
        effects?.push(() =>
          aliasRequestUsageIds(runtimeId, action.conversationId)
        )
      }
      effects?.push(() =>
        publishRequestUsage(
          action.conversationId,
          conn.requestUsage ?? EMPTY_REQUEST_USAGE
        )
      )
      return next
    }

    case "SESSION_MODES": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if (sameModes(conn.modes, action.modes)) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        modes: action.modes,
      })
      return next
    }

    case "SESSION_CONFIG_OPTIONS": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const modes = modesFollowingModeOption(conn.modes, action.configOptions)
      if (
        modes === conn.modes &&
        sameConfigOptions(conn.configOptions, action.configOptions)
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        modes,
        configOptions: action.configOptions,
      })
      return next
    }

    case "CONFIG_STALE_CHANGED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const kind = action.stale ? action.kind : null
      // A fresh stale=true is a NEW drift → un-dismiss so the banner reappears
      // even if the user had dismissed a previous one. stale=false clears it.
      const dismissed = action.stale ? false : conn.configStaleDismissed
      if (
        conn.configStale === action.stale &&
        conn.configStaleKind === kind &&
        conn.configStaleDismissed === dismissed
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        configStale: action.stale,
        configStaleKind: kind,
        configStaleDismissed: dismissed,
      })
      return next
    }

    case "DISMISS_CONFIG_STALE": {
      const conn = state.get(action.contextKey)
      if (!conn || conn.configStaleDismissed) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        configStaleDismissed: true,
      })
      return next
    }

    case "SELECTORS_READY": {
      const conn = state.get(action.contextKey)
      if (!conn || conn.selectorsReady) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        selectorsReady: true,
      })
      return next
    }

    case "PROMPT_CAPABILITIES": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if (
        samePromptCapabilities(
          conn.promptCapabilities,
          action.promptCapabilities
        )
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        promptCapabilities: action.promptCapabilities,
      })
      return next
    }

    case "FORK_SUPPORTED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if (conn.supportsFork === action.supported) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        supportsFork: action.supported,
      })
      return next
    }

    case "REWIND_SUPPORTED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if (conn.supportsRewind === action.supported) return state
      const next = new Map(state)
      next.set(action.contextKey, {
        ...conn,
        supportsRewind: action.supported,
      })
      return next
    }

    case "COMPOSER_MODE_CHANGED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if ((conn.composerModeId ?? null) === action.modeId) return state
      const next = new Map(state)
      next.set(action.contextKey, { ...conn, composerModeId: action.modeId })
      return next
    }

    case "SELECTORS_LOCKED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      if ((conn.selectorsLocked ?? false) === action.locked) return state
      const next = new Map(state)
      next.set(action.contextKey, { ...conn, selectorsLocked: action.locked })
      return next
    }

    case "MODE_CHANGED": {
      const conn = state.get(action.contextKey)
      if (!conn?.modes) return state
      const configOptions = conn.configOptions
        ? modeOptionsPointedAt(conn.configOptions, action.modeId)
        : conn.configOptions
      if (
        conn.modes.current_mode_id === action.modeId &&
        configOptions === conn.configOptions
      ) {
        return state
      }
      const next = new Map(state)
      next.set(action.contextKey, {
        ...conn,
        modes: {
          ...conn.modes,
          current_mode_id: action.modeId,
        },
        configOptions,
      })
      return next
    }

    case "CONFIG_OPTION_CHANGED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const options =
        conn.configOptions ??
        selectorsCache.get(conn.agentType)?.configOptions ??
        null
      if (!options) return state
      const idx = options.findIndex((o) => o.id === action.configId)
      if (idx === -1) return state
      const opt = options[idx]
      const kind = nextConfigOptionKind(opt.kind, action.valueId)
      if (!kind) return state
      const updated = [...options]
      updated[idx] = { ...opt, kind }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, { ...conn, configOptions: updated })
      return next
    }

    case "PLAN_UPDATE": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      // Same out-of-turn guard as TOOL_CALL / streaming deltas.
      if (conn.status !== "prompting") return state
      const planText = action.entries.map((entry) => entry.content).join("\n")
      const currentEstimator = estimatorFor(conn)
      const requestEstimator =
        conn.agentType === "codex"
          ? observeEstimatedSnapshot(
              currentEstimator,
              "plan",
              planText,
              estimatorObservation(conn, action.receivedAt)
            )
          : currentEstimator
      const prev = ensureLiveMessage(conn.liveMessage)
      const nonPlanContent = prev.content.filter(
        (block) => block.type !== "plan"
      )
      const currentPlan = [...prev.content]
        .reverse()
        .find((block): block is { type: "plan"; entries: PlanEntryInfo[] } => {
          return block.type === "plan"
        })

      if (
        action.entries.length === 0 &&
        currentPlan === undefined &&
        nonPlanContent.length === prev.content.length
      ) {
        if (requestEstimator === currentEstimator) return state
        const next = writableConnections(state, mutateUnpublished)
        next.set(action.contextKey, { ...conn, requestEstimator })
        return next
      }

      const isAlreadyCanonicalPlan =
        currentPlan !== undefined &&
        samePlanEntries(currentPlan.entries, action.entries) &&
        prev.content.length === nonPlanContent.length + 1 &&
        prev.content[prev.content.length - 1]?.type === "plan"

      if (isAlreadyCanonicalPlan) {
        if (requestEstimator === currentEstimator) return state
        const next = writableConnections(state, mutateUnpublished)
        next.set(action.contextKey, { ...conn, requestEstimator })
        return next
      }

      const newContent =
        action.entries.length === 0
          ? nonPlanContent
          : [
              ...nonPlanContent,
              { type: "plan" as const, entries: action.entries },
            ]

      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        liveMessage: { ...prev, content: newContent },
        claudeApiRetry: null,
        requestEstimator,
      })
      return next
    }

    case "STEERING_MESSAGE": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      // Same out-of-turn guard as PLAN_UPDATE / TOOL_CALL / streaming deltas:
      // there is no running turn to split, and appending would graft the
      // message onto the PREVIOUS turn's completed liveMessage. The note keeps
      // its strip in that case (it is absent from `steeredMessageIds`), and
      // the history holds it either way (see the `steering` block), so a
      // reload still shows it.
      if (conn.status !== "prompting") return state
      // Idempotent by note id: the submit broadcast reaches every attached
      // client, and one client is also the sender.
      if (conn.steeredMessageIds.includes(action.id)) return state
      const prev = ensureLiveMessage(conn.liveMessage)
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        liveMessage: {
          ...prev,
          content: [
            ...prev.content,
            {
              type: "steering" as const,
              id: action.id,
              text: action.text,
              createdAt: action.createdAt,
              blocks: action.blocks ?? null,
            },
          ],
        },
        steeredMessageIds: [...conn.steeredMessageIds, action.id],
      })
      return next
    }

    case "TURN_FAILED": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      // Same out-of-turn guard as STEERING_MESSAGE: with no running turn there
      // is nothing to close, and appending would graft the line onto the
      // PREVIOUS turn's completed liveMessage.
      if (conn.status !== "prompting") return state
      const message = action.message.trim()
      if (!message) return state
      // Idempotent, so a reducer run twice notes it once.
      noteTurnFailure(
        message,
        action.limit === true,
        action.failedAt ?? Date.now()
      )
      const prev = ensureLiveMessage(conn.liveMessage)
      const current = prev.content.find((block) => block.type === "turn_error")
      // One account per turn. The agent's own words win over codeg's verdict
      // whichever arrives first; otherwise the later account replaces the
      // earlier (a revised record), and a replay changes nothing.
      if (current) {
        if (current.fromAgent && !action.fromAgent) return state
        if (
          current.message === message &&
          current.fromAgent === action.fromAgent
        ) {
          return state
        }
      }
      // The account already streamed as reply text (Antigravity tells a dead
      // executor as an ordinary reply chunk, and only its trajectory says it
      // ended the turn): the line takes those words' place, as on reload.
      const content = action.echoedInReply
        ? dropEchoedFailureText(prev.content, message)
        : prev.content
      const next = new Map(state)
      next.set(action.contextKey, {
        ...conn,
        liveMessage: {
          ...prev,
          content: [
            ...content.filter((block) => block.type !== "turn_error"),
            {
              type: "turn_error" as const,
              message,
              fromAgent: action.fromAgent,
            },
          ],
        },
      })
      return next
    }

    case "CLAUDE_API_RETRY": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      // The failure the agent is about to be asked to continue past told
      // itself as reply text (Antigravity): the continued run's reply must
      // not follow it. Same cut as `TURN_FAILED`'s, and as the backend's.
      let liveMessage = conn.liveMessage
      if (action.echoedText && liveMessage) {
        const content = dropEchoedFailureText(
          liveMessage.content,
          action.echoedText,
          true
        )
        if (content !== liveMessage.content) {
          liveMessage = { ...liveMessage, content }
        }
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        liveMessage,
        claudeApiRetry: action.retry,
      })
      return next
    }

    case "SESSION_FAILURE": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const merged = upsertSessionFailure(conn.sessionFailures, action.record)
      // Stale/replayed upserts are rejected by reference — no re-render.
      if (merged === conn.sessionFailures) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, { ...conn, sessionFailures: merged })
      return next
    }

    case "ASYNC_TASK": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const merged = upsertAsyncTask(conn.asyncTasks, action.delta)
      // A delta for a task we never saw announced changes nothing — same
      // reference, no re-render.
      if (merged === conn.asyncTasks) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, { ...conn, asyncTasks: merged })
      return next
    }

    case "SETTLE_SESSION_FAILURES": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const settled = settleSessionFailures(conn.sessionFailures, action.scope)
      // Nothing needed settling — same reference, no re-render.
      if (settled === conn.sessionFailures) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, { ...conn, sessionFailures: settled })
      return next
    }

    case "DISMISS_SESSION_FAILURES": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const dismissed = dismissSessionFailures(conn.sessionFailures, action.ids)
      // Unknown ids / already resolved — same reference, no re-render.
      if (dismissed === conn.sessionFailures) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, { ...conn, sessionFailures: dismissed })
      return next
    }

    case "ERROR": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        claudeApiRetry: null,
        error: action.message,
        errorLevel: action.level,
      })
      return next
    }

    case "ATTACH_ERROR": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        attachError: { code: action.code, retryable: action.retryable },
      })
      return next
    }

    case "CLEAR_ATTACH_ERROR": {
      const conn = state.get(action.contextKey)
      if (!conn || conn.attachError == null) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        attachError: null,
      })
      return next
    }

    case "ACP_LOAD_ERROR": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        loadError: action.message,
        loadErrorCode: action.code,
        loadErrorCommand: action.command ?? null,
      })
      return next
    }

    case "CLEAR_ACP_LOAD_ERROR": {
      const conn = state.get(action.contextKey)
      if (
        !conn ||
        (conn.loadError === null &&
          conn.loadErrorCode === null &&
          conn.loadErrorCommand === null)
      )
        return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        loadError: null,
        loadErrorCode: null,
        loadErrorCommand: null,
      })
      return next
    }

    case "AVAILABLE_COMMANDS": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const commands = dedupeCommandsByName(action.commands)
      if (sameCommands(conn.availableCommands, commands)) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        availableCommands: commands,
      })
      return next
    }

    case "GENERATION_CLOCK_START": {
      const conn = state.get(action.contextKey)
      if (!conn || conn.generationClockStartedAt != null) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        generationClockStartedAt: action.at,
      })
      return next
    }

    case "REQUEST_USAGE": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const estimator = estimatorFor(conn)
      if (
        conn.agentType === "codex" &&
        !hasUnsettledEstimatedRequest(estimator)
      ) {
        return state
      }
      const measuredStart =
        conn.agentType === "codex"
          ? estimator.startedAt
          : conn.generationClockStartedAt
      const measuredDuration =
        measuredStart != null ? action.endedAt - measuredStart : 0
      const sample = resolveRequestUsageSample(
        { outputTokens: action.outputTokens, durationMs: action.durationMs },
        measuredDuration
      )
      const currentRequestUsage = conn.requestUsage ?? EMPTY_REQUEST_USAGE
      const requestUsage = accumulateRequestUsage(currentRequestUsage, sample)
      const requestEstimator =
        conn.agentType === "codex"
          ? discardEstimatedRequest(estimator)
          : estimator
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        requestUsage,
        requestEstimator,
        generationClockStartedAt: null,
      })
      if (requestUsage !== currentRequestUsage) {
        effects?.push(() =>
          publishRequestUsage(conn.conversationId, requestUsage)
        )
      }
      return next
    }

    case "USAGE_UPDATE": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const currentEstimator = estimatorFor(conn)
      const settlement =
        conn.agentType === "codex"
          ? settleEstimatedRequest(currentEstimator, action.boundaryAt)
          : { state: currentEstimator, sample: null }
      const currentRequestUsage = conn.requestUsage ?? EMPTY_REQUEST_USAGE
      const requestUsage = settlement.sample
        ? accumulateRequestUsage(currentRequestUsage, settlement.sample)
        : currentRequestUsage

      let usage = conn.usage
      if (
        action.usage.size > 0 &&
        !(action.usage.used === 0 && usage && usage.used > 0) &&
        (usage?.used !== action.usage.used || usage?.size !== action.usage.size)
      ) {
        usage = action.usage
      }

      if (
        settlement.state === currentEstimator &&
        requestUsage === currentRequestUsage &&
        usage === conn.usage
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, {
        ...conn,
        requestEstimator: settlement.state,
        requestUsage,
        usage,
      })
      if (requestUsage !== currentRequestUsage) {
        effects?.push(() =>
          publishRequestUsage(conn.conversationId, requestUsage)
        )
      }
      return next
    }

    case "PROMPT_SUGGESTION": {
      const conn = state.get(action.contextKey)
      if (!conn || conn.promptSuggestion === action.text) return state
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, { ...conn, promptSuggestion: action.text })
      return next
    }

    case "USAGE_LIMITS_REPORT": {
      const conn = state.get(action.contextKey)
      if (!conn || conn.usageReportId === action.reportId) return state
      const next = new Map(state)
      next.set(action.contextKey, { ...conn, usageReportId: action.reportId })
      return next
    }

    case "REMOTE_CONTROL": {
      const conn = state.get(action.contextKey)
      if (!conn) return state
      const before = conn.remoteControl
      const after = action.remoteControl
      if (
        (before === null && after === null) ||
        (before !== null &&
          after !== null &&
          before.session_url === after.session_url &&
          !before.at_startup === !after.at_startup)
      ) {
        return state
      }
      const next = writableConnections(state, mutateUnpublished)
      next.set(action.contextKey, { ...conn, remoteControl: after })
      return next
    }

    default:
      return state
  }
}

function connectionsReducer(
  state: ConnectionsMap,
  action: Action,
  effects?: ReducerEffect[]
): ConnectionsMap {
  if (action.type === "APPLY_EVENT_FRAME") {
    const next = writableConnections(state, false)
    let changed = false
    for (const frame of action.frames) {
      const beforeConn = next.get(frame.contextKey)
      if (!beforeConn) continue
      let reducedMap = next
      for (const item of frame.actions) {
        reducedMap = reduceSingleAction(reducedMap, item, true, effects)
      }
      if (reducedMap !== next) {
        next.clear()
        for (const [key, value] of reducedMap) next.set(key, value)
      }
      const reduced = next.get(frame.contextKey)
      if (reduced && frame.highestSeq > reduced.lastAppliedSeq) {
        next.set(frame.contextKey, {
          ...reduced,
          lastAppliedSeq: frame.highestSeq,
        })
      }
      if (next.get(frame.contextKey) !== beforeConn) changed = true
    }
    return changed ? next : state
  }
  return reduceSingleAction(state, action, false, effects)
}

/** @internal — for frame-action parity tests. */
export function __connectionsReducerForTests(
  state: ConnectionsMap,
  action: Action
): ConnectionsMap {
  return connectionsReducer(state, action)
}

/** @internal */
export type __FrameActionForTests = FrameAction

// --- prepareMappedEnvelope + frame helpers (inserted before provider) ---

/**
 * Dual-path completion (design): status-edge / COMPLETE_TURN only promotes
 * live buffers. Accepted `turn_complete` with `termination_source ===
 * "user_stop"` is the **sole** starter for `RECORD_TURN_OUTCOME` +
 * `START_CANCEL_RECONCILE` (completion_seq = EventEnvelope.seq).
 *
 * Promotes only while the cancelled completion still owns the session.
 * A late envelope after a next prompt (cancelGeneration advanced past the
 * Stop snapshot — even if the next turn already completed and cleared
 * activeTurnToken) is rejected. When still current, promotes before outcome
 * attach so reverse envelope→status-edge order attaches to the cancelled
 * assistant.
 */
interface UserStopTurnCompleteParams {
  sessionId: string
  connectionId: string
  completionSeq: number
  stopReason: string
  terminationSource?: "user_stop" | null
  providerTurnId?: string | null
  snapshotConversationId?: number | null
  runtimeConversationId?: number | null
  runtimeConversationIds?: readonly number[]
  finalLiveMessage?: LiveMessage | null
}

function resolveUserStopRuntimeConversationIds(
  params: UserStopTurnCompleteParams
): number[] {
  const state = useConversationRuntimeStore.getState()
  const conversationIds = new Set<number>()
  const addCandidate = (conversationId: number | null | undefined) => {
    if (conversationId == null) return
    const runtimeId = resolveRuntimeConversationIdForOwnership(conversationId)
    if (runtimeId == null) return
    const runtime = state.byConversationId.get(runtimeId)
    if (!runtime) return
    if (runtime.externalId && runtime.externalId !== params.sessionId) return
    conversationIds.add(runtimeId)
  }

  if (params.runtimeConversationIds) {
    for (const conversationId of params.runtimeConversationIds) {
      addCandidate(conversationId)
    }
    return [...conversationIds]
  }

  if (params.runtimeConversationId != null) {
    addCandidate(params.runtimeConversationId)
    return [...conversationIds]
  }

  for (const [conversationId, runtime] of state.byConversationId) {
    if (runtime.externalId === params.sessionId) {
      conversationIds.add(conversationId)
    }
  }
  addCandidate(getConversationIdByExternalIdFromStore(params.sessionId))
  addCandidate(params.snapshotConversationId)
  addCandidate(
    useAppWorkspaceStore
      .getState()
      .conversations.find((c) => c.external_id === params.sessionId)?.id
  )
  return [...conversationIds]
}

function persistedRuntimeConversationId(conversationId: number): number | null {
  const runtime = useConversationRuntimeStore
    .getState()
    .byConversationId.get(conversationId)
  if (!runtime) return null
  const persistedId = runtime.dbConversationId ?? conversationId
  return persistedId > 0 ? persistedId : null
}

function electUserStopCoordinatorOwner(
  params: UserStopTurnCompleteParams,
  conversationIds: readonly number[]
): number | null {
  const durable = conversationIds
    .map((conversationId) => ({
      conversationId,
      persistedId: persistedRuntimeConversationId(conversationId),
    }))
    .filter(
      (
        candidate
      ): candidate is { conversationId: number; persistedId: number } =>
        candidate.persistedId != null
    )
  if (durable.length === 0) return null

  const preferredRuntimeId =
    params.snapshotConversationId != null
      ? resolveRuntimeConversationIdForOwnership(params.snapshotConversationId)
      : null
  if (
    preferredRuntimeId != null &&
    durable.some((candidate) => candidate.conversationId === preferredRuntimeId)
  ) {
    return preferredRuntimeId
  }

  const connectionDurableId =
    params.snapshotConversationId != null && params.snapshotConversationId > 0
      ? params.snapshotConversationId
      : null
  const matchingConnection = durable
    .filter((candidate) => candidate.persistedId === connectionDurableId)
    .sort((a, b) => a.conversationId - b.conversationId)[0]
  if (matchingConnection) return matchingConnection.conversationId

  const durabilityRank = (candidate: (typeof durable)[number]) => {
    if (
      candidate.conversationId > 0 &&
      candidate.conversationId === candidate.persistedId
    ) {
      return 0
    }
    return candidate.conversationId > 0 ? 1 : 2
  }
  durable.sort(
    (a, b) =>
      durabilityRank(a) - durabilityRank(b) ||
      a.conversationId - b.conversationId
  )
  return durable[0]!.conversationId
}

function acceptUserStopTurnCompleteForRuntime(
  params: UserStopTurnCompleteParams,
  conversationId: number
): "recorded" | "duplicate" | "skipped" | null {
  // Ownership fence: Cancel snapshotted cancelGeneration (+ token). If a
  // newer prompt (or other lifecycle bump) advanced generation, this envelope
  // is stale — do not promote/attach/start under the newer transcript.
  if (isStaleUserStopEnvelope(conversationId)) {
    return null
  }

  const prePromote = useConversationRuntimeStore
    .getState()
    .byConversationId.get(conversationId)
  if (!prePromote) return null

  // Promote only while undrained cancel buffers remain (avoids COMPLETE_TURN
  // "already-drained" warnings when status-edge already promoted).
  const needsPromote =
    prePromote.liveMessage != null || prePromote.optimisticTurns.length > 0
  if (needsPromote) {
    completeLiveTranscriptTurn(
      conversationId,
      params.finalLiveMessage ?? undefined
    )
  }

  const providerTurnId =
    typeof params.providerTurnId === "string" &&
    params.providerTurnId.length > 0
      ? params.providerTurnId
      : null

  const outcome: TurnOutcome = {
    status: "interrupted",
    stop_reason: "cancelled",
    source: "user_stop",
    provider_turn_id: providerTurnId,
  }

  const runtimeActions = useConversationRuntimeStore.getState().actions
  const outcomeStatus = runtimeActions.recordTurnOutcome({
    conversationId,
    connectionId: params.connectionId,
    completionSeq: params.completionSeq,
    outcome,
  })
  return outcomeStatus
}

export function acceptUserStopTurnComplete(
  params: UserStopTurnCompleteParams
): void {
  if (params.terminationSource !== "user_stop") return
  const accepted: Array<{
    conversationId: number
    outcomeStatus: "recorded" | "duplicate" | "skipped"
  }> = []
  for (const conversationId of resolveUserStopRuntimeConversationIds(params)) {
    const outcomeStatus = acceptUserStopTurnCompleteForRuntime(
      params,
      conversationId
    )
    if (outcomeStatus) accepted.push({ conversationId, outcomeStatus })
  }
  if (accepted.length === 0 || params.stopReason !== "cancelled") return

  const providerTurnId =
    typeof params.providerTurnId === "string" &&
    params.providerTurnId.length > 0
      ? params.providerTurnId
      : null
  const conversationIds = accepted.map((item) => item.conversationId)
  const ownerConversationId = providerTurnId
    ? electUserStopCoordinatorOwner(params, conversationIds)
    : null
  const noCoordinator =
    ownerConversationId == null ||
    isUserStopNoCoordinatorCompletion(params.connectionId, params.completionSeq)

  if (noCoordinator) {
    markUserStopNoCoordinatorCompletion(
      params.connectionId,
      params.completionSeq
    )
    for (const conversationId of conversationIds) {
      enterOwnerPreserve(conversationId)
    }
    return
  }

  const followerConversationIds = conversationIds.filter(
    (conversationId) => conversationId !== ownerConversationId
  )
  for (const conversationId of followerConversationIds) {
    enterOwnerPreserve(conversationId)
  }
  if (!accepted.some((item) => item.outcomeStatus === "recorded")) return
  if (!providerTurnId) return

  useConversationRuntimeStore.getState().actions.startCancelReconcile({
    conversationId: ownerConversationId,
    connectionId: params.connectionId,
    completionSeq: params.completionSeq,
    providerTurnId,
    activeTurnToken: getUserStopFenceToken(ownerConversationId) ?? null,
    sessionId: params.sessionId,
    followerConversationIds,
  })
}

interface PreparedEnvelope {
  actions: FrameAction[]
  afterCommit: Array<() => void>
}

interface PrepareEnv {
  t: (key: string, params?: Record<string, string | number>) => string
  tChat: (key: string, params?: Record<string, string | number>) => string
  vocabularyT: (key: string, params?: Record<string, string | number>) => string
  folderName: string | undefined
  pushAlert: (
    kind: "error" | "warning",
    title: string,
    message: string,
    actions?: AlertAction[],
    evidence?: string
  ) => void
}

function sharedPhaseFromWire(
  phase: SharedSessionPhase
): SharedSessionPhaseView {
  switch (phase.phase) {
    case "reserved":
      return { phase: "reserved" }
    case "bootstrapping":
      return { phase: "bootstrapping" }
    case "ready":
      return { phase: "ready" }
    case "failed":
      return {
        phase: "failed",
        errorCode: phase.error_code,
        cleanupComplete: phase.cleanup_complete,
      }
    case "closing":
      return { phase: "closing" }
  }
}

function sharedPhaseFromResponse(
  response: AcpConnectOrAttachResponse
): SharedSessionPhaseView {
  if (response.phase === "failed") {
    return {
      phase: "failed",
      errorCode: response.error?.code ?? "shared_session_failed",
      cleanupComplete: response.error?.cleanupComplete ?? false,
    }
  }
  return { phase: response.phase }
}

function isSharedInteractionConvergenceError(error: unknown): boolean {
  const code = extractAppCommandError(error)?.code
  return code === "interaction_already_resolved" || code === "stale_turn"
}

function sharedQueueItemFromWire(
  item: import("@/lib/types").SharedQueuedPromptSummary
): SharedQueuedPrompt {
  return {
    queueItemId: item.queue_item_id,
    enqueueSeq: item.enqueue_seq,
    clientMessageId: item.client_message_id,
    visibleText: item.visible_text,
    visibleTextTruncated: item.visible_text_truncated,
    attachmentCount: item.attachment_count,
    submittedAt: item.submitted_at,
    state: item.state,
  }
}

function mergeSharedQueueWithRetainedFailures(
  current: SharedQueuedPrompt[],
  incoming: SharedQueuedPrompt[],
  incomingEventSeq: number
): SharedQueuedPrompt[] {
  const incomingIds = new Set(incoming.map((item) => item.queueItemId))
  const retainedFailures = current.filter(
    (item) =>
      item.state === "failed" &&
      !incomingIds.has(item.queueItemId) &&
      item.failureEventSeq != null &&
      item.failureEventSeq >= incomingEventSeq
  )
  return retainedFailures.length > 0
    ? [...incoming, ...retainedFailures]
    : incoming
}

function mergeSharedActiveTurnPromptSummary(
  current: SharedActiveTurn | null,
  incoming: SharedActiveTurn | null
): SharedActiveTurn | null {
  if (
    !current ||
    !incoming ||
    current.turnId !== incoming.turnId ||
    current.queueItemId !== incoming.queueItemId ||
    current.promptSummary === undefined
  ) {
    return incoming
  }
  return { ...incoming, promptSummary: current.promptSummary }
}

function sharedTurnFromWire(
  turn: import("@/lib/types").SharedActiveTurnProjection
): SharedActiveTurn {
  return {
    turnId: turn.turn_id,
    queueItemId: turn.queue_item_id,
    enqueueSeq: turn.enqueue_seq,
    clientMessageId: turn.client_message_id,
    stopRequested: turn.stop_requested,
  }
}

function prepareMappedEnvelope(
  contextKey: string,
  envelope: EventEnvelope,
  snapshot: ConnectionState,
  env: PrepareEnv
): PreparedEnvelope {
  const actions: FrameAction[] = []
  const afterCommit: Array<() => void> = []
  const e = envelope
  // Sound and OS notifications are owned by the post-commit source gate.
  // Replaying a frame a tick later must not depend on a stack mute.

  switch (e.type) {
    case "shared_session_phase_changed":
    case "prompt_queued":
    case "prompt_queue_item_cancelled":
    case "prompt_dispatch_started":
    case "prompt_queue_item_failed":
    case "prompt_queue_depth_changed":
    case "shared_turn_settled":
      actions.push({ type: "SHARED_SESSION_EVENT", contextKey, event: e })
      break
    case "status_changed":
      actions.push({
        type: "STATUS_CHANGED",
        contextKey,
        status: e.status,
        eventSeq: e.seq,
      })
      break
    case "content_delta":
      if (!e.parent_tool_use_id && snapshot.generationClockStartedAt == null) {
        actions.push({
          type: "GENERATION_CLOCK_START",
          contextKey,
          at: requiredReceivedAt(e),
        })
      }
      actions.push({
        type: "CONTENT_DELTA",
        contextKey,
        text: e.text,
        parentToolUseId: e.parent_tool_use_id ?? undefined,
        receivedAt: requiredReceivedAt(e),
      })
      if (hasSettleableRetryIncident(snapshot.sessionFailures)) {
        actions.push({
          type: "SETTLE_SESSION_FAILURES",
          contextKey,
          scope: "retry_incidents",
        })
      }
      break
    case "thinking":
      if (!e.parent_tool_use_id && snapshot.generationClockStartedAt == null) {
        actions.push({
          type: "GENERATION_CLOCK_START",
          contextKey,
          at: requiredReceivedAt(e),
        })
      }
      actions.push({
        type: "THINKING",
        contextKey,
        text: e.text,
        parentToolUseId: e.parent_tool_use_id ?? undefined,
        receivedAt: requiredReceivedAt(e),
      })
      if (hasSettleableRetryIncident(snapshot.sessionFailures)) {
        actions.push({
          type: "SETTLE_SESSION_FAILURES",
          contextKey,
          scope: "retry_incidents",
        })
      }
      break
    case "turn_attempt_rollback":
      actions.push({ type: "TURN_ATTEMPT_ROLLBACK", contextKey })
      break
    case "claude_sdk_message":
      actions.push({
        type: "CLAUDE_API_RETRY",
        contextKey,
        retry: parseClaudeApiRetryEvent(e),
      })
      break
    case "tool_call":
      if (snapshot.generationClockStartedAt == null) {
        actions.push({
          type: "GENERATION_CLOCK_START",
          contextKey,
          at: e.received_at ?? performance.now(),
        })
      }
      actions.push({
        type: "TOOL_CALL",
        contextKey,
        tool_call_id: e.tool_call_id,
        title: e.title,
        kind: e.kind,
        status: e.status,
        content: e.content,
        raw_input: e.raw_input,
        raw_input_is_model_authored: e.raw_input_is_model_authored,
        raw_output: e.raw_output,
        locations: e.locations ?? null,
        meta: stripKimiMcpOAuth((e.meta as ToolCallMeta) ?? null),
        images: e.images ?? null,
        receivedAt: requiredReceivedAt(e),
      })
      // A new tool call is model output — the same recovery evidence as a
      // content delta. Status-only `tool_call_update` is not.
      if (hasSettleableRetryIncident(snapshot.sessionFailures)) {
        actions.push({
          type: "SETTLE_SESSION_FAILURES",
          contextKey,
          scope: "retry_incidents",
        })
      }
      break
    case "tool_call_update":
      actions.push({
        type: "TOOL_CALL_UPDATE",
        contextKey,
        tool_call_id: e.tool_call_id,
        title: e.title,
        fallback_title: env.t("toolFallbackTitle"),
        fallback_kind: "tool",
        status: e.status,
        content: e.content,
        raw_input: e.raw_input,
        raw_input_is_model_authored: e.raw_input_is_model_authored,
        raw_output: e.raw_output,
        raw_output_append: e.raw_output_append,
        locations: e.locations ?? null,
        meta: stripKimiMcpOAuth((e.meta as ToolCallMeta) ?? null),
        images: e.images ?? null,
        receivedAt: requiredReceivedAt(e),
      })
      break
    case "permission_resolved":
      actions.push({
        type: "PERMISSION_CLEARED",
        contextKey,
        requestId: e.request_id,
      })
      break
    case "permission_queue_depth":
      actions.push({
        type: "PERMISSION_QUEUE_DEPTH",
        contextKey,
        depth: e.depth,
      })
      break
    case "question_request":
      actions.push({
        type: "SET_ASK_QUESTION",
        contextKey,
        pendingAskQuestion: {
          question_id: e.question_id,
          questions: e.questions,
          created_at: new Date().toISOString(),
        },
      })
      break
    case "question_resolved":
      actions.push({
        type: "CLEAR_ASK_QUESTION",
        contextKey,
        questionId: e.question_id,
      })
      break
    case "plan_approval_request":
      actions.push({
        type: "SET_PLAN_APPROVAL",
        contextKey,
        pendingPlanApproval: {
          approval_id: e.approval_id,
          tool_call_id: e.tool_call_id,
          plan_markdown: e.plan_markdown,
          created_at: new Date().toISOString(),
        },
      })
      break
    case "plan_approval_resolved":
      actions.push({
        type: "CLEAR_PLAN_APPROVAL",
        contextKey,
        approvalId: e.approval_id,
      })
      break
    case "ask_delegate":
      actions.push({
        type: "SET_ASK_DELEGATE",
        contextKey,
        askDelegate: e.delegate ?? null,
      })
      break
    case "background_activity": {
      actions.push({
        type: "SET_BACKGROUND_OUTSTANDING",
        contextKey,
        outstanding: e.outstanding,
        outOfTurnSettleCount:
          e.settled?.filter((settlement) => !settlement.wire_visible).length ??
          0,
        turnsCount: e.turns?.length ?? 0,
        tasks:
          e.outstanding_tasks && e.outstanding_tasks.length > 0
            ? e.outstanding_tasks
            : EMPTY_BACKGROUND_TASKS,
      })
      const sessionId = e.session_id
      const turns = e.turns
      const watermark = e.watermark
      const settled = e.settled
      const detailRefetch = e.detail_refetch === true
      const transcriptReset = e.transcript_reset === true
      afterCommit.push(() => {
        const conversationId = getConversationIdByExternalIdFromStore(sessionId)
        if ((turns && turns.length > 0) || transcriptReset) {
          if (conversationId != null) {
            const runtime = useConversationRuntimeStore.getState()
            const overlayEvicted = runtime.actions.applyBackgroundActivity(
              conversationId,
              turns ?? [],
              watermark,
              transcriptReset
            )
            const session = useConversationRuntimeStore
              .getState()
              .byConversationId.get(conversationId)
            const now = Date.now()
            const lastAt = overlayFoldRefetchAt.get(conversationId) ?? 0
            if (
              session &&
              session.backgroundTurns.length > OVERLAY_FOLD_THRESHOLD &&
              !detailRefetch &&
              (overlayEvicted ||
                (!session.detailLoading &&
                  now - lastAt > OVERLAY_FOLD_MIN_INTERVAL_MS))
            ) {
              overlayFoldRefetchAt.set(conversationId, now)
              runtime.actions.refetchDetail(conversationId, {
                preserveLive: true,
              })
            }
          }
        }
        if (detailRefetch && conversationId != null) {
          useConversationRuntimeStore
            .getState()
            .actions.refetchDetail(conversationId, {
              preserveLive: true,
            })
        }
        if (settled && settled.length > 0 && conversationId != null) {
          const runtimeActions = useConversationRuntimeStore.getState().actions
          for (const item of settled) {
            if (!item.tool_use_id) continue
            runtimeActions.resolveBackgroundTask(conversationId, {
              toolUseId: item.tool_use_id,
              taskId: item.task_id,
              status: item.status,
              summary: item.summary ?? null,
              result: item.result ?? null,
              interim: item.interim === true,
            })
          }
        }
      })
      break
    }
    case "permission_request": {
      actions.push({
        type: "PERMISSION_REQUEST",
        contextKey,
        request_id: e.request_id,
        tool_call: e.tool_call,
        fallback_title: env.t("toolFallbackTitle"),
        fallback_kind: "tool",
        options: e.options,
      })
      break
    }
    case "session_started":
      actions.push({
        type: "SESSION_STARTED",
        contextKey,
        sessionId: e.session_id,
      })
      break
    case "native_session_title":
      // The backend applies the title to the conversation row and broadcasts
      // `conversation://changed`; keep the streaming queue untouched.
      break
    case "conversation_linked": {
      actions.push({
        type: "CONVERSATION_LINKED",
        contextKey,
        conversationId: e.conversation_id,
      })
      const payload = {
        contextKey,
        connectionId: e.connection_id,
        conversationId: e.conversation_id,
        folderId: e.folder_id,
      }
      afterCommit.push(() => {
        console.log("[acp-context] conversation_linked", payload)
      })
      break
    }
    case "session_modes": {
      actions.push({
        type: "SESSION_MODES",
        contextKey,
        modes: e.modes,
      })
      const agentType = snapshot.agentType
      const modes = e.modes
      afterCommit.push(() => {
        const entry = selectorsCache.get(agentType) ?? {
          modes: null,
          configOptions: null,
        }
        entry.modes = modes
        selectorsCache.set(agentType, entry)
      })
      break
    }
    case "session_config_options": {
      const configOptions = filterSessionConfigOptions(e.config_options) ?? []
      actions.push({
        type: "SESSION_CONFIG_OPTIONS",
        contextKey,
        configOptions,
      })
      const agentType = snapshot.agentType
      afterCommit.push(() => {
        const entry = selectorsCache.get(agentType) ?? {
          modes: null,
          configOptions: null,
        }
        entry.configOptions = configOptions
        selectorsCache.set(agentType, entry)
        // Only place a model's display name and id are seen together.
        rememberModelLabels(agentType, configOptions)
      })
      break
    }
    case "config_option_rejected":
      // No store mutation. The verdict toast is an after-commit effect, gated
      // on delivery source so a replay does not re-announce it.
      break
    case "session_config_stale":
      actions.push({
        type: "CONFIG_STALE_CHANGED",
        contextKey,
        stale: e.stale,
        kind: e.kind,
      })
      break
    case "delegation_availability_changed":
      actions.push({
        type: "DELEGATION_ROUTE_AVAILABILITY",
        contextKey,
        available: e.available,
      })
      break
    case "continuation_waiting_changed":
      actions.push({
        type: "CONTINUATION_WAITING_CHANGED",
        contextKey,
        waiting: e.waiting,
      })
      break
    case "tool_watchdog_changed": {
      const projection = e.projection
      actions.push({
        type: "TOOL_WATCHDOG_CHANGED",
        contextKey,
        projection,
      })
      // OS notification is owned by the post-commit source gate.
      break
    }
    case "selectors_ready": {
      actions.push({ type: "SELECTORS_READY", contextKey })
      const agentType = snapshot.agentType
      const modes = snapshot.modes
      const configOptions = snapshot.configOptions
      afterCommit.push(() => {
        if (!selectorsCache.has(agentType)) {
          selectorsCache.set(agentType, { modes, configOptions })
        }
        // Replay path: options restored without a fresh session_config_options.
        rememberModelLabels(agentType, configOptions)
      })
      break
    }
    case "prompt_capabilities":
      actions.push({
        type: "PROMPT_CAPABILITIES",
        contextKey,
        promptCapabilities: e.prompt_capabilities,
      })
      break
    case "fork_supported":
      actions.push({
        type: "FORK_SUPPORTED",
        contextKey,
        supported: e.supported,
      })
      break
    case "mode_changed":
      actions.push({
        type: "MODE_CHANGED",
        contextKey,
        modeId: e.mode_id,
      })
      break
    case "plan_update":
      actions.push({
        type: "PLAN_UPDATE",
        contextKey,
        entries: e.entries,
        receivedAt: requiredReceivedAt(e),
      })
      break
    case "session_failure": {
      // JetBrains AIR typed session failure upsert — merged monotonically
      // by id+revision (stale/replayed records are dropped in the reducer).
      const stored = snapshot.sessionFailures.find(
        (failure) => failure.id === e.record.id
      )
      actions.push({
        type: "SESSION_FAILURE",
        contextKey,
        record: e.record,
      })
      // A turn that failed closes on the adapter's own account of it — the
      // record's title — as the failure line (see `TURN_FAILED`).
      if (sessionFailureNotice(stored, e.record) === "terminal") {
        const own = e.record.title.trim()
        actions.push({
          type: "TURN_FAILED",
          contextKey,
          message:
            own ||
            env.tChat(
              `sessionFailure.${sessionFailureCategoryLabelKey(e.record.category)}`
            ),
          fromAgent: own.length > 0,
        })
      }
      break
    }
    case "session_notice":
      // Fire-and-forget. Nothing is stored; the toast is post-commit.
      break
    case "plugin_load_failures":
      // Same as a notice: not replayed, not in the snapshot. The toast is
      // post-commit and gated on delivery source.
      break
    case "async_task":
      actions.push({
        type: "ASYNC_TASK",
        contextKey,
        delta: e.delta,
      })
      break
    case "turn_retrying":
      actions.push({
        type: "CLAUDE_API_RETRY",
        contextKey,
        retry: {
          sessionId: snapshot.sessionId ?? "",
          attempt: e.attempt ?? null,
          maxRetries: e.max_retries ?? null,
          error: e.message || null,
          errorStatus: e.error_status ?? null,
          retryDelayMs: e.retry_delay_ms ?? null,
          reportsError: e.message.trim().length > 0,
        },
        echoedText: e.echoed_in_reply ? e.message : undefined,
      })
      break
    case "turn_complete": {
      // AIR retry warnings settle only at a CLEAN turn end, mirroring the
      // backend's `apply_event`. A failed turn's terminal failure rides the
      // prompt response and was emitted as a `session_failure` event just
      // before this one, so settling here can no longer paint an unrecovered
      // incident as recovered.
      if (e.stop_reason === "end_turn") {
        actions.push({
          type: "SETTLE_SESSION_FAILURES",
          contextKey,
          scope: "warnings",
        })
      }
      actions.push({ type: "PERMISSION_CLEARED", contextKey })
      actions.push({
        type: "STATUS_CHANGED",
        contextKey,
        status: "connected",
        stopReason: e.stop_reason,
      })
      if (snapshot.liveMessage) {
        const blocks = snapshot.liveMessage.content
        for (let i = blocks.length - 1; i >= 0; i--) {
          const block = blocks[i]
          if (block.type !== "tool_call") continue
          const normalized = inferLiveToolName({
            title: block.info.title,
            kind: block.info.kind,
            rawInput: block.info.raw_input,
            meta: block.info.meta,
          })
          if (normalized === "question") {
            const questionText = extractQuestionText(block.info.raw_input)
            if (questionText) {
              actions.push({
                type: "SET_PENDING_QUESTION",
                contextKey,
                pendingQuestion: {
                  tool_call_id: block.info.tool_call_id,
                  question: questionText,
                },
              })
            }
            break
          }
        }
      }
      break
    }
    case "error": {
      const agentLabel = getAgentLabel(snapshot.agentType)
      const { route, text } = presentBackendError(
        env.t,
        e.code,
        e.message,
        null,
        agentLabel
      )
      // A verdict that the turn FAILED, or a prompt the agent rejected (no
      // code: the message is the agent's own), closes the turn with the
      // failure line (see `TURN_FAILED`); outside a turn the reducer ignores it.
      // A hook stop names the agent's reason, same as the live desktop path.
      if (e.code === "turn_failed_empty_hook") {
        actions.push({
          type: "TURN_FAILED",
          contextKey,
          message: e.message,
          fromAgent: true,
        })
      } else if (isFailedTurnVerdict(e.code)) {
        actions.push({
          type: "TURN_FAILED",
          contextKey,
          message: text,
          fromAgent: false,
        })
      } else if (!e.code) {
        actions.push({
          type: "TURN_FAILED",
          contextKey,
          message: rejectedPromptText(e.message),
          fromAgent: true,
        })
      }
      // Transcript cards already show this. Action verdicts are notifications
      // only. Session errors become standing state — without evidence text.
      if (route.kind === "session") {
        actions.push({
          type: "ERROR",
          contextKey,
          message: text,
          level: route.level,
        })
      }
      break
    }
    case "session_load_failed": {
      const agentLabel = getAgentLabel(snapshot.agentType)
      const recoveryCommand =
        e.code === "session_archived" &&
        snapshot.agentType === "codex" &&
        SESSION_UUID.test(e.session_id)
          ? `codex unarchive ${e.session_id}`
          : null
      const localizedMessage = (() => {
        switch (e.code) {
          case "resource_not_found":
            return env.t("backendErrors.sessionLoadResourceNotFound", {
              agent: agentLabel,
            })
          case "session_unavailable":
            return env.t("backendErrors.sessionLoadUnavailable", {
              agent: agentLabel,
            })
          case "session_busy":
            return env.t("backendErrors.sessionLoadBusy", {
              agent: agentLabel,
            })
          case "legacy_cli_session":
            return env.t("backendErrors.sessionLoadLegacyCliSession", {
              agent: agentLabel,
            })
          case "session_archived":
            return recoveryCommand
              ? env.t("backendErrors.sessionArchived", {
                  agent: agentLabel,
                  command: recoveryCommand,
                })
              : e.message
          default:
            return e.message
        }
      })()
      actions.push({
        type: "ACP_LOAD_ERROR",
        contextKey,
        message: localizedMessage,
        code: e.code,
        command: recoveryCommand,
      })
      break
    }
    case "available_commands":
      actions.push({
        type: "AVAILABLE_COMMANDS",
        contextKey,
        commands: e.commands,
      })
      break
    case "usage_update":
      actions.push({
        type: "USAGE_UPDATE",
        contextKey,
        usage: { used: e.used, size: e.size },
        boundaryAt: requiredReceivedAt(e),
      })
      break
    case "request_usage": {
      const endedAt = requiredReceivedAt(e)
      actions.push({
        type: "REQUEST_USAGE",
        contextKey,
        outputTokens: e.output_tokens,
        durationMs: e.duration_ms && e.duration_ms > 0 ? e.duration_ms : null,
        endedAt,
      })
      break
    }
    case "user_message":
      actions.push({
        type: "PENDING_USER_MESSAGE_CHANGED",
        contextKey,
        message: { messageId: e.message_id, blocks: e.blocks },
      })
      break
    case "user_prompt_sent":
    case "conversation_status_changed":
    case "delegation_started":
    case "delegation_completed":
    case "delegation_observation_changed":
    case "delegation_runtime_stats_changed":
    case "delegation_attention_changed":
    case "feedback_consumed":
      // No store mutations; raw subscribers (e.g. DelegationProvider) still run.
      // Do NOT add delegation_availability_changed here — it mutates route
      // availability via DELEGATION_ROUTE_AVAILABILITY above.
      break
    case "feedback_submitted": {
      // A note that is ALREADY `delivered` when it is submitted was pushed
      // into the running turn over the native `_session/steering` channel
      // (`FeedbackItem::new_delivered` is that path's only producer). The
      // agent has the text as a user message, so the transcript shows it
      // as one. A `pending` note is the cooperative pull channel — it is
      // never a user message and stays on the notes strip.
      if (e.item.status !== "delivered") break
      actions.push({
        type: "STEERING_MESSAGE",
        contextKey,
        id: e.item.id,
        text: e.item.text,
        createdAt: e.item.created_at,
        // Present only when the draft carried attachments. Widened through
        // the same mapping a `user_message` echo uses, so one message
        // renders identically whichever of the two routes it arrives by.
        blocks: e.item.blocks
          ? buildUserTurnFromMessageBlocks(e.item.id, e.item.blocks).blocks
          : null,
      })
      break
    }
    case "delegation_child_running":
      actions.push({
        type: "DELEGATION_RUNNING",
        contextKey,
        childConnectionId: e.child_connection_id,
        running: e.running,
      })
      break
    case "tool_approval":
      actions.push({
        type: "TOOL_APPROVAL",
        contextKey,
        approval: e.approval,
      })
      break
    case "background_task_progress": {
      const sessionId = e.session_id
      const toolUseId = e.tool_use_id
      const meta = e.meta
      afterCommit.push(() => {
        const conversationId = getConversationIdByExternalIdFromStore(sessionId)
        if (conversationId == null) return
        useConversationRuntimeStore
          .getState()
          .actions.applyBackgroundTaskProgress(conversationId, toolUseId, meta)
      })
      break
    }
    case "prompt_suggestion":
      actions.push({
        type: "PROMPT_SUGGESTION",
        contextKey,
        text: e.text?.trim() || null,
      })
      break
    case "remote_control":
      actions.push({
        type: "REMOTE_CONTROL",
        contextKey,
        remoteControl: e.remote_control
          ? {
              session_url: e.remote_control.session_url ?? null,
              ...(e.remote_control.at_startup ? { at_startup: true } : {}),
            }
          : null,
      })
      break
    case "transcript_rolled_over":
      // The backend re-points the conversation after Claude `/clear`.
      // The sidebar converges from `conversation://changed`.
      break
    default: {
      const unknown = envelope as EventEnvelope & { type: string }
      console.warn("[acp-context] unknown ACP event type", {
        type: unknown.type,
      })
      break
    }
  }

  return { actions, afterCommit }
}

interface PreparedEventFrame {
  connections: PreparedConnectionFrame[]
  afterCommit: Array<() => void>
  connectionSteps: Array<{
    contextKey: string
    previousConnection: ConnectionState
    nextConnection: ConnectionState
    connectionFrame: AcceptedConnectionFrame
    liveMessageIsLive: boolean | undefined
    checkpointRuntimeConversationIds: readonly number[] | undefined
    completionRuntimeConversationIds: readonly number[] | undefined
  }>
  changedConnections: Array<{
    contextKey: string
    deliveryIds: readonly number[]
    liveMessageIsLive: boolean | undefined
  }>
  renderChangedConnections: Array<{ contextKey: string }>
}

function resolveContextKeyForConnection(
  connectionId: string,
  fallbackKey: string,
  reverseMap: Map<string, ReadonlySet<string>>,
  connections: ConnectionsMap
): string {
  const fromReverse = reverseMap.get(connectionId)?.values().next().value
  if (fromReverse) return fromReverse
  for (const [key, conn] of connections) {
    if (conn.connectionId === connectionId) return key
  }
  return fallbackKey
}

function siblingSurfaceKeys(
  connectionId: string,
  primaryKey: string,
  reverseMap: Map<string, ReadonlySet<string>>,
  connections: ConnectionsMap
): string[] {
  const keys = new Set<string>()
  const mapped = reverseMap.get(connectionId)
  if (mapped) {
    for (const key of mapped) keys.add(key)
  }
  for (const [key, conn] of connections) {
    if (conn.connectionId === connectionId) keys.add(key)
  }
  keys.delete(primaryKey)
  return [...keys].filter((key) => connections.has(key))
}

function mirrorsOntoSiblingSurface(action: FrameAction): boolean {
  switch (action.type) {
    case "PERMISSION_REQUEST":
    case "PERMISSION_CLEARED":
    case "SET_ASK_QUESTION":
    case "CLEAR_ASK_QUESTION":
    case "SET_PLAN_APPROVAL":
    case "CLEAR_PLAN_APPROVAL":
    case "SET_ASK_DELEGATE":
      return true
    default:
      return false
  }
}

function onlyCursorChanged(
  before: ConnectionState | undefined,
  after: ConnectionState | undefined
): boolean {
  if (!before || !after) return false
  if (before === after) return true
  if (before.lastAppliedSeq === after.lastAppliedSeq) return false
  return (
    before.connectionId === after.connectionId &&
    before.status === after.status &&
    before.liveMessage === after.liveMessage &&
    before.acceptedCompletionMessageId === after.acceptedCompletionMessageId &&
    before.acceptedCompletionRuntimeConversationIds ===
      after.acceptedCompletionRuntimeConversationIds &&
    before.pendingPermission === after.pendingPermission &&
    before.pendingQuestion === after.pendingQuestion &&
    before.pendingAskQuestion === after.pendingAskQuestion &&
    before.pendingUserMessage === after.pendingUserMessage &&
    before.sessionId === after.sessionId &&
    before.modes === after.modes &&
    before.configOptions === after.configOptions &&
    before.availableCommands === after.availableCommands &&
    before.usage === after.usage &&
    before.error === after.error &&
    before.errorLevel === after.errorLevel &&
    before.loadError === after.loadError &&
    before.loadErrorCode === after.loadErrorCode &&
    before.loadErrorCommand === after.loadErrorCommand &&
    before.selectorsReady === after.selectorsReady &&
    before.supportsFork === after.supportsFork &&
    before.promptCapabilities === after.promptCapabilities &&
    before.claudeApiRetry === after.claudeApiRetry &&
    before.configStale === after.configStale &&
    before.configStaleKind === after.configStaleKind &&
    before.configStaleDismissed === after.configStaleDismissed &&
    before.backgroundOutstanding === after.backgroundOutstanding &&
    before.backgroundSettleSyncingSince ===
      after.backgroundSettleSyncingSince &&
    before.sharedSession === after.sharedSession &&
    before.sessionFailures === after.sessionFailures &&
    before.asyncTasks === after.asyncTasks &&
    before.outOfTurnToolCalls === after.outOfTurnToolCalls &&
    before.isViewer === after.isViewer &&
    before.isDelegationChild === after.isDelegationChild &&
    before.delegationRoute === after.delegationRoute &&
    before.conversationId === after.conversationId &&
    before.delegationRouteOverride === after.delegationRouteOverride &&
    before.waitingForSubagents === after.waitingForSubagents &&
    before.toolWatchdogProjections === after.toolWatchdogProjections &&
    before.delegatedChildren === after.delegatedChildren &&
    before.remoteControl === after.remoteControl &&
    before.toolApprovals === after.toolApprovals &&
    before.promptSuggestion === after.promptSuggestion &&
    before.backgroundTasks === after.backgroundTasks
  )
}

interface TurnCompleteAdmission {
  accepted: boolean
  runtimeConversationIds: number[]
}

function resolveKnownConnectionSessionId(
  connection: ConnectionState
): string | null {
  if (connection.sessionId != null) return connection.sessionId
  if (connection.conversationId == null) return null
  return (
    useAppWorkspaceStore
      .getState()
      .conversations.find((row) => row.id === connection.conversationId)
      ?.external_id ?? null
  )
}

function liveBlockCompatible(
  left: LiveContentBlock,
  right: LiveContentBlock
): boolean {
  if (left.type !== right.type) return false
  switch (left.type) {
    case "text":
    case "thinking":
      return (
        right.type === left.type &&
        (right.text.startsWith(left.text) || left.text.startsWith(right.text))
      )
    case "plan":
      return true
    case "tool_call":
      return (
        right.type === "tool_call" &&
        left.info.tool_call_id === right.info.tool_call_id
      )
    case "steering":
      return right.type === "steering" && left.id === right.id
    case "turn_error":
      return right.type === "turn_error"
  }
}

/**
 * Frontend `STATUS_CHANGED(prompting)` mints `acp:{connectionId}:{seq}`.
 * Backend `ensure_live_message` mints `live-{uuid}`. A mid-turn snapshot
 * hydrate (sequence-gap recovery, reconnect, canvas re-entry) used to
 * replace the client id wholesale, so `runtime.liveMessage.id ===
 * snapshot.liveMessage.id` failed and `admitTurnComplete` dropped end_turn.
 * Treat a rebase of the same in-flight content as the same turn.
 */
function liveMessageOwnsSameTurn(
  runtimeLive: LiveMessage | null | undefined,
  snapshotLive: LiveMessage
): boolean {
  if (runtimeLive == null) return false
  if (runtimeLive.id === snapshotLive.id) return true
  const [shorter, longer] =
    runtimeLive.content.length <= snapshotLive.content.length
      ? [runtimeLive, snapshotLive]
      : [snapshotLive, runtimeLive]
  for (let index = 0; index < shorter.content.length; index += 1) {
    const left = shorter.content[index]
    const right = longer.content[index]
    if (left == null || right == null || !liveBlockCompatible(left, right)) {
      return false
    }
  }
  return true
}

function adoptLiveMessageIdentity(
  identity: LiveMessage,
  content: LiveMessage
): LiveMessage {
  if (identity.id === content.id && identity.startedAt === content.startedAt) {
    return content
  }
  return {
    ...content,
    id: identity.id,
    startedAt: identity.startedAt,
  }
}

/** Keep the client-minted in-flight id when a snapshot brings backend `live-`. */
function retainInFlightLiveMessageIdentity(
  current: LiveMessage | null,
  currentStatus: ConnectionState["status"],
  incoming: LiveMessage | null,
  incomingStatus: ConnectionState["status"]
): LiveMessage | null {
  if (
    current == null ||
    incoming == null ||
    currentStatus !== "prompting" ||
    incomingStatus !== "prompting" ||
    current.id === incoming.id
  ) {
    return incoming
  }
  return adoptLiveMessageIdentity(current, incoming)
}

function connectionIsIdleWithoutLive(connection: ConnectionState): boolean {
  return (
    connection.liveMessage == null &&
    connection.status !== "prompting" &&
    connection.status !== "connecting"
  )
}

function shouldSettleIdleLiveRuntimes(
  previous: ConnectionState | undefined,
  next: ConnectionState | undefined
): next is ConnectionState {
  if (!next || !connectionIsIdleWithoutLive(next)) return false
  if (previous == null) return true
  return previous.status === "prompting" || previous.status === "connecting"
}

function mappedRuntimeOwnsConnection(
  runtime: {
    externalId: string | null
    conversationId: number
    dbConversationId: number | null
  },
  connection: ConnectionState,
  sessionId: string | null
): boolean {
  return (
    (sessionId != null && runtime.externalId === sessionId) ||
    (connection.conversationId != null &&
      (runtime.conversationId === connection.conversationId ||
        runtime.dbConversationId === connection.conversationId))
  )
}

function settleIdleLiveRuntimes(connection: ConnectionState): void {
  if (!connectionIsIdleWithoutLive(connection)) return
  const sessionId = resolveKnownConnectionSessionId(connection)
  for (const [
    runtimeConversationId,
    runtime,
  ] of useConversationRuntimeStore.getState().byConversationId) {
    if (runtime.liveMessage == null) continue
    if (!mappedRuntimeOwnsConnection(runtime, connection, sessionId)) continue
    completeLiveTranscriptTurn(runtimeConversationId, runtime.liveMessage)
  }
}

/**
 * Runtimes that still hold an in-flight live bubble after a new ACP
 * connection hydrates. Cursor has no BackgroundActivity revision, so cold
 * reconnect must find these explicitly — Grok's snapshot revision gate
 * already covers the same leftover via refetchDetail.
 */
function leftoverLiveRuntimeConversationIds(
  connection: ConnectionState,
  sessionId: string | null
): number[] {
  const ids: number[] = []
  for (const [
    runtimeConversationId,
    runtime,
  ] of useConversationRuntimeStore.getState().byConversationId) {
    if (runtime.liveMessage == null) continue
    if (!mappedRuntimeOwnsConnection(runtime, connection, sessionId)) continue
    ids.push(runtimeConversationId)
  }
  return ids
}

function resolveBackgroundHydrateConversationId(
  patch: SnapshotPatch
): number | null {
  return (
    (patch.sessionId
      ? getConversationIdByExternalIdFromStore(patch.sessionId)
      : null) ?? patch.conversationId
  )
}

function leftoverLiveRuntimeIdsForHydrate(
  connection: ConnectionState | undefined,
  patch: SnapshotPatch
): number[] {
  const sessionId = patch.sessionId ?? connection?.sessionId ?? null
  const conversationId =
    patch.conversationId ?? connection?.conversationId ?? null
  if (connection == null && sessionId == null && conversationId == null) {
    return []
  }
  const probe = {
    conversationId,
    sessionId,
  } as ConnectionState
  return leftoverLiveRuntimeConversationIds(probe, sessionId)
}

function admitTurnComplete(
  snapshot: ConnectionState,
  event: TurnCompleteEnvelope,
  frameInitialLiveMessage: LiveMessage | null,
  terminalDeliveryIsAuthoritative: boolean,
  completedRuntimeSessions: ReadonlyMap<number, string>
): TurnCompleteAdmission {
  if (snapshot.status !== "prompting" || snapshot.liveMessage == null) {
    return { accepted: false, runtimeConversationIds: [] }
  }
  if (snapshot.sessionId != null && snapshot.sessionId !== event.session_id) {
    return { accepted: false, runtimeConversationIds: [] }
  }

  const projectedInFrame = snapshot.liveMessage !== frameInitialLiveMessage
  const owners: number[] = []
  let hasMappedRuntime = false
  for (const [
    runtimeConversationId,
    runtime,
  ] of useConversationRuntimeStore.getState().byConversationId) {
    const mappedToConnection = mappedRuntimeOwnsConnection(
      runtime,
      snapshot,
      event.session_id
    )
    // Content compatibility (including an empty prefix) can only rebase a
    // known owner. Otherwise a sibling's completion can overwrite this turn.
    if (
      !mappedToConnection &&
      runtime.liveMessage?.id !== snapshot.liveMessage.id
    ) {
      continue
    }
    const runtimeLiveMessage = completedRuntimeSessions.has(
      runtimeConversationId
    )
      ? null
      : runtime.liveMessage
    const runtimeLiveMatches = liveMessageOwnsSameTurn(
      runtimeLiveMessage,
      snapshot.liveMessage
    )
    if (!mappedToConnection && !runtimeLiveMatches) {
      continue
    }
    hasMappedRuntime = true
    const sessionMatches =
      runtime.externalId != null
        ? runtime.externalId === event.session_id
        : snapshot.sessionId === event.session_id
    // Live-message identity owns this in-flight turn once the *connection*
    // session is known (top guard already matched it). A draft/virtual
    // runtime can keep a stale persisted `externalId` after a detail refetch
    // / conversation://changed; requiring runtime.externalId === session_id
    // dropped end_turn and left Prompting stuck.
    //
    // When connection.sessionId is still unset, do not let a live match
    // override a concrete runtime.externalId mismatch — that is the
    // wrong-session turn_complete case.
    if (
      runtimeLiveMatches ||
      (completedRuntimeSessions.get(runtimeConversationId) ===
        event.session_id &&
        snapshot.sessionId === event.session_id)
    ) {
      if (
        snapshot.sessionId == null &&
        runtime.externalId != null &&
        !sessionMatches
      ) {
        continue
      }
    } else if (!sessionMatches) {
      continue
    }
    if (runtimeLiveMessage != null && !runtimeLiveMatches) {
      continue
    }
    if (
      !runtimeLiveMatches &&
      !(
        mappedToConnection &&
        (projectedInFrame || terminalDeliveryIsAuthoritative)
      )
    ) {
      continue
    }
    if (
      event.termination_source === "user_stop" &&
      isStaleUserStopEnvelope(runtimeConversationId)
    ) {
      continue
    }
    owners.push(runtimeConversationId)
  }
  const knownSessionId = resolveKnownConnectionSessionId(snapshot)
  return {
    accepted:
      owners.length > 0 ||
      (!hasMappedRuntime &&
        (knownSessionId == null || knownSessionId === event.session_id)),
    runtimeConversationIds: owners,
  }
}

function admitSuspensionCheckpoint(snapshot: ConnectionState): number[] {
  if (snapshot.status !== "prompting" || snapshot.liveMessage == null) {
    return []
  }

  const knownSessionId = resolveKnownConnectionSessionId(snapshot)
  const owners: number[] = []
  for (const [
    runtimeConversationId,
    runtime,
  ] of useConversationRuntimeStore.getState().byConversationId) {
    const mappedToConnection = mappedRuntimeOwnsConnection(
      runtime,
      snapshot,
      knownSessionId
    )
    if (
      !mappedToConnection &&
      runtime.liveMessage?.id !== snapshot.liveMessage.id
    ) {
      continue
    }
    const runtimeLiveMatches = liveMessageOwnsSameTurn(
      runtime.liveMessage,
      snapshot.liveMessage
    )
    if (!mappedToConnection && !runtimeLiveMatches) continue
    // Same stale-externalId exception as admitTurnComplete: a draft/virtual
    // runtime can keep a persisted id after conversation://changed while
    // the live sink still owns this turn. Reconnect Connected must still
    // checkpoint that owner or the composer stays Prompting.
    if (
      !runtimeLiveMatches &&
      knownSessionId != null &&
      runtime.externalId != null &&
      runtime.externalId !== knownSessionId
    ) {
      continue
    }
    if (runtime.liveMessage != null && !runtimeLiveMatches) continue
    owners.push(runtimeConversationId)
  }

  return owners
}

function liveStageAlreadyInRuntime(
  runtime: {
    localTurns: MessageTurn[]
    detail: { turns: MessageTurn[] } | null
  },
  runtimeConversationId: number,
  liveMessage: LiveMessage
): boolean {
  const liveTurnId = `live-${runtimeConversationId}-${liveMessage.id}`
  const turns = runtime.detail
    ? [...runtime.localTurns, ...runtime.detail.turns]
    : runtime.localTurns
  return turns.some((turn) => turn.id === liveTurnId)
}

function hasAuthoritativeTerminalDelivery(
  frame: AcceptedConnectionFrame,
  terminalSeq: number
): boolean {
  const source = frame.eventDeliverySourceBySeq?.get(terminalSeq)
  if (source != null) {
    return (
      source === "desktop" || source === "live" || source === "resume_replay"
    )
  }
  return frame.deliverySource === "desktop"
}

function prepareEventFrame(
  frame: AcceptedEventFrame,
  connections: ConnectionsMap,
  reverseMap: Map<string, ReadonlySet<string>>,
  env: PrepareEnv
): PreparedEventFrame {
  // Progressive draft so later envelopes in the same frame see prior effects.
  let draft = new Map(connections)
  const preparedConnections: PreparedConnectionFrame[] = []
  const afterCommit: Array<() => void> = []
  const connectionSteps: PreparedEventFrame["connectionSteps"] = []
  const changedConnections: PreparedEventFrame["changedConnections"] = []
  const renderChangedConnections: PreparedEventFrame["renderChangedConnections"] =
    []

  for (const connFrame of frame.connections) {
    const contextKey = resolveContextKeyForConnection(
      connFrame.connectionId,
      connFrame.contextKey,
      reverseMap,
      draft
    )
    let snapshot = draft.get(contextKey)
    if (!snapshot) continue

    const before = connections.get(contextKey) ?? snapshot
    const actions: FrameAction[] = []
    let liveMessageIsLive: boolean | undefined
    let stepBefore = before
    let stepEvents: EventEnvelope[] = []
    let stepRawFloor = before.lastAppliedSeq
    let stepLiveMessageIsLive: boolean | undefined
    let stepCheckpointRuntimeConversationIds: readonly number[] | undefined
    let stepCompletionRuntimeConversationIds: readonly number[] | undefined
    const completedRuntimeSessions = new Map<number, string>()
    const pushConnectionStep = (
      highestSeq: number,
      nextSnapshot: ConnectionState
    ) => {
      const stepNext =
        highestSeq > nextSnapshot.lastAppliedSeq
          ? { ...nextSnapshot, lastAppliedSeq: highestSeq }
          : nextSnapshot
      connectionSteps.push({
        contextKey,
        previousConnection: stepBefore,
        nextConnection: stepNext,
        connectionFrame: {
          ...connFrame,
          applyEvents: stepEvents,
          rawEvents: connFrame.rawEvents.filter(
            (event) => event.seq > stepRawFloor && event.seq <= highestSeq
          ),
          highestSeq,
        },
        liveMessageIsLive:
          stepCheckpointRuntimeConversationIds != null
            ? true
            : connFrame.deliverySource === "desktop"
              ? stepLiveMessageIsLive
              : undefined,
        checkpointRuntimeConversationIds: stepCheckpointRuntimeConversationIds,
        completionRuntimeConversationIds: stepCompletionRuntimeConversationIds,
      })
      stepBefore = stepNext
      stepEvents = []
      stepRawFloor = highestSeq
      stepLiveMessageIsLive = undefined
      stepCheckpointRuntimeConversationIds = undefined
      stepCompletionRuntimeConversationIds = undefined
    }

    for (
      let eventIndex = 0;
      eventIndex < connFrame.applyEvents.length;
      eventIndex += 1
    ) {
      const event = connFrame.applyEvents[eventIndex]!
      const checkpointRuntimeConversationIds =
        event.type === "status_changed" &&
        event.status === "connected" &&
        snapshot.status === "prompting" &&
        snapshot.liveMessage != null
          ? admitSuspensionCheckpoint(snapshot)
          : []
      if (checkpointRuntimeConversationIds.length > 0) {
        stepCheckpointRuntimeConversationIds = checkpointRuntimeConversationIds
        stepLiveMessageIsLive = true
      }
      if (event.type === "turn_complete") {
        const admission = admitTurnComplete(
          snapshot,
          event,
          before.liveMessage,
          hasAuthoritativeTerminalDelivery(connFrame, event.seq),
          completedRuntimeSessions
        )
        if (admission.accepted) {
          stepCompletionRuntimeConversationIds =
            admission.runtimeConversationIds
          for (const runtimeId of admission.runtimeConversationIds) {
            completedRuntimeSessions.set(runtimeId, event.session_id)
          }
        } else {
          // Nothing to promote into the transcript. The status transition
          // still has to land: a completion that arrives before `prompting`
          // (or with an empty live message) is the agent going idle, and
          // the sweep ignores `connecting` forever if this event is dropped.
          // A completion for a different session must not end the live turn.
          const sessionOk =
            snapshot.sessionId == null ||
            event.session_id == null ||
            snapshot.sessionId === event.session_id
          const endsIdleTurn =
            sessionOk &&
            (snapshot.status !== "prompting" || snapshot.liveMessage == null)
          if (!endsIdleTurn) continue
        }
      }
      stepEvents.push(event)
      const previousLiveMessage = snapshot.liveMessage
      const prepared = prepareMappedEnvelope(contextKey, event, snapshot, env)
      actions.push(...prepared.actions)
      afterCommit.push(...prepared.afterCommit)
      // The desktop firehose commits to the first reverse-map key. A tab and
      // its transcript viewer are separate rows of one connection, and a
      // blocking prompt has to land on both or the viewer's copy never sees
      // the permission the tab already holds.
      for (const siblingKey of siblingSurfaceKeys(
        connFrame.connectionId,
        contextKey,
        reverseMap,
        draft
      )) {
        for (const item of prepared.actions) {
          if (!mirrorsOntoSiblingSurface(item)) continue
          const mirrored = { ...item, contextKey: siblingKey }
          actions.push(mirrored)
          draft = reduceSingleAction(draft, mirrored, false)
        }
      }
      for (const item of prepared.actions) {
        draft = reduceSingleAction(draft, item, false)
      }
      const nextSnap = draft.get(contextKey)
      if (nextSnap) {
        if (nextSnap.liveMessage !== previousLiveMessage) {
          liveMessageIsLive = nextSnap.status === "prompting"
          stepLiveMessageIsLive = liveMessageIsLive
        }
        snapshot = nextSnap
      }
      if (
        event.type === "turn_complete" ||
        checkpointRuntimeConversationIds.length > 0
      ) {
        pushConnectionStep(event.seq, snapshot)
      }
    }

    // Cursor advance (mirrors APPLY_EVENT_FRAME)
    if (snapshot && connFrame.highestSeq > snapshot.lastAppliedSeq) {
      const advanced: ConnectionState = {
        ...snapshot,
        lastAppliedSeq: connFrame.highestSeq,
      }
      draft.set(contextKey, advanced)
      snapshot = advanced
    }

    if (stepEvents.length > 0) {
      pushConnectionStep(connFrame.highestSeq, snapshot)
    }

    preparedConnections.push({
      contextKey,
      deliveryIds: connFrame.deliveryIds,
      actions,
      highestSeq: connFrame.highestSeq,
    })

    const after = draft.get(contextKey)
    if (after && after !== before) {
      changedConnections.push({
        contextKey,
        deliveryIds: connFrame.deliveryIds,
        liveMessageIsLive:
          connFrame.deliverySource === "desktop"
            ? liveMessageIsLive
            : undefined,
      })
      if (!onlyCursorChanged(before, after)) {
        renderChangedConnections.push({ contextKey })
      }
    }
  }

  return {
    connections: preparedConnections,
    afterCommit,
    connectionSteps,
    changedConnections,
    renderChangedConnections,
  }
}

/** Test-only publication counter for outer connection-map swaps. */
let publishedConnectionMapsCount = 0

/** @internal */
export function __getPublishedConnectionMapsCount(): number {
  return publishedConnectionMapsCount
}

/** @internal */
export function __resetPublishedConnectionMapsCount(): void {
  if (process.env.NODE_ENV !== "test") return
  publishedConnectionMapsCount = 0
}

const LEGACY_DISABLED_CAPABILITIES: DesktopDeliveryCapabilities = {
  mode: "legacy",
  flags: {
    desktop_acp_event_batching: false,
    incremental_live_transcript: false,
    deferred_streaming_rich_content: false,
  },
  perf_replay_available: false,
  failure_event: "acp://delivery-failed",
}

/** sessionStorage key — survives Provider remount / soft WebView reload. */
const DESKTOP_DELIVERY_FAILED_STORAGE_KEY = "codeg.desktopAcpDeliveryFailed"

/** Begin optimistic root activity for real ACP dispatches (prompt / root
 *  structured question). Excludes delegation children and unknown ids. */
function beginRootConversationActivity(
  connection: ConnectionState,
  explicitConversationId?: number | null
): { id: number; token: string } | null {
  if (connection.isDelegationChild) return null
  const id = explicitConversationId ?? connection.conversationId ?? null
  if (id == null) return null
  const token = useAppWorkspaceStore.getState().beginConversationActivity(id)
  return token ? { id, token } : null
}

function rollbackRootConversationActivity(
  activity: { id: number; token: string } | null
) {
  if (!activity) return
  useAppWorkspaceStore
    .getState()
    .rollbackConversationActivity(activity.id, activity.token)
}

function readDesktopDeliveryFailed(): boolean {
  if (typeof sessionStorage === "undefined") return false
  try {
    return sessionStorage.getItem(DESKTOP_DELIVERY_FAILED_STORAGE_KEY) === "1"
  } catch {
    return false
  }
}

function writeDesktopDeliveryFailed(failed: boolean): void {
  if (typeof sessionStorage === "undefined") return
  try {
    if (failed) {
      sessionStorage.setItem(DESKTOP_DELIVERY_FAILED_STORAGE_KEY, "1")
    } else {
      sessionStorage.removeItem(DESKTOP_DELIVERY_FAILED_STORAGE_KEY)
    }
  } catch {
    // Private mode / quota — in-memory ref still holds process-local state.
  }
}

/** Join assistant text blocks from a live message for integrity hashing. */
function extractLiveAssistantText(
  liveMessage: LiveMessage | null | undefined
): string {
  if (!liveMessage) return ""
  let text = ""
  for (const block of liveMessage.content) {
    if (block.type === "text") text += block.text
  }
  return text
}

/**
 * Project only events the canonical reducer would accept into the live
 * transcript. Walks applyEvents with the same prompting-window rules as
 * `applyStreamingAction` / turn_complete status flip — never whole-frame.
 */
export function selectTranscriptApplyEvents(
  events: readonly EventEnvelope[],
  initialStatus: ConnectionState["status"]
): EventEnvelope[] {
  let status = initialStatus
  const out: EventEnvelope[] = []
  for (const event of events) {
    if (event.type === "status_changed") {
      out.push(event)
      status = event.status
      continue
    }
    if (event.type === "turn_complete") {
      // Always project so the sink can mark completing; status leaves prompting
      // after this event (matches prepareMappedEnvelope STATUS_CHANGED).
      out.push(event)
      status = "connected"
      continue
    }
    // Content that the out-of-turn guard drops when not prompting.
    if (
      event.type === "content_delta" ||
      event.type === "thinking" ||
      event.type === "tool_call" ||
      event.type === "tool_call_update" ||
      event.type === "plan_update" ||
      event.type === "turn_attempt_rollback" ||
      event.type === "feedback_submitted"
    ) {
      if (status === "prompting") out.push(event)
      continue
    }
    // Permissions / config / other wire events are not projected by the
    // live-transcript projector path; skip.
  }
  return out
}

type TurnCompleteEnvelope = EventEnvelope &
  Extract<AcpEvent, { type: "turn_complete" }>
type UserMessageEnvelope = EventEnvelope &
  Extract<AcpEvent, { type: "user_message" }>

interface FinalFrameCompletion {
  turnComplete: TurnCompleteEnvelope
  userMessage: UserMessageEnvelope | null
  expectedSharedUserMessageId: string | null
}

/**
 * Select a completion only while it still owns the frame-final live turn.
 * A later accepted prompt/user transition invalidates the earlier completion.
 */
function selectFinalFrameCompletion(
  events: readonly EventEnvelope[],
  sharedSession: SharedConnectionState | null
): FinalFrameCompletion | null {
  let expectedSharedUserMessageId =
    sharedSession?.activeTurn?.clientMessageId ?? null
  let pendingUserMessage: UserMessageEnvelope | null = null
  let selected: FinalFrameCompletion | null = null

  for (const event of events) {
    if (
      event.type === "prompt_dispatch_started" &&
      sharedSession &&
      event.generation === sharedSession.generation
    ) {
      selected = null
      expectedSharedUserMessageId = event.turn.client_message_id
      continue
    }
    if (event.type === "user_message") {
      selected = null
      pendingUserMessage = event
      continue
    }
    if (event.type === "status_changed" && event.status === "prompting") {
      selected = null
      continue
    }
    if (event.type === "turn_complete") {
      selected = {
        turnComplete: event,
        userMessage: pendingUserMessage,
        expectedSharedUserMessageId,
      }
      pendingUserMessage = null
    }
  }

  return selected
}

function resolveCompletionRuntimeConversationId(
  connection: ConnectionState,
  sessionId: string
): number | null {
  const runtimeState = useConversationRuntimeStore.getState()
  const runtimeConversationId =
    runtimeState.conversationIdByExternalId.get(sessionId) ??
    connection.conversationId ??
    null
  if (runtimeConversationId == null) return null

  const runtime = runtimeState.byConversationId.get(runtimeConversationId)
  if (!runtime) return null
  if (connection.sessionId !== sessionId && runtime.externalId !== sessionId) {
    return null
  }
  if (
    connection.conversationId != null &&
    runtime.conversationId !== connection.conversationId &&
    runtime.dbConversationId !== connection.conversationId
  ) {
    return null
  }
  return runtimeConversationId
}

function connectionHasCompletionOwner(
  connection: ConnectionState,
  sessionId: string
): boolean {
  if (connection.sessionId == null) return true
  if (connection.sessionId === sessionId) return true
  if (!connection.liveMessage) return false
  for (const runtime of useConversationRuntimeStore
    .getState()
    .byConversationId.values()) {
    if (
      runtime.liveMessage === connection.liveMessage &&
      runtime.externalId === sessionId
    ) {
      return true
    }
  }
  return false
}

// ── Ref-based store (replaces useReducer + Context) ──

/**
 * A `connect()` that has started but has not yet produced a store entry.
 *
 * The whole establishment leg — agent spawn, ACP `initialize`, then
 * `session/resume|load|new` — happens inside ONE `await acpConnect(...)`, and
 * `CONNECTION_CREATED` (the action that first writes `status: "connecting"`)
 * only runs after it resolves. For a historical conversation that await is the
 * SLOW part (seconds to a minute; see the agent-side resume cost), so without
 * this the UI spent the entire wait reading `status === null` — indistinguishable
 * from "nothing is happening": no composer placeholder, no loading cue, no
 * status-bar task, a "disconnected" heart.
 *
 * Kept OUT of `ConnectionsMap` deliberately: there is no connection yet (no id,
 * no session, nothing to route events to), and every reducer/sweep that walks
 * that map would have to learn about a half-entry. It is a separate, reactive
 * side table read only by `useConnection` (which reports it as `connecting`)
 * and the composer's status chip.
 *
 * It names what the surface is waiting FOR: when a newer `connect()` is parked
 * behind the one in flight (a draft switching agents while it connects), it is
 * that newest request, which the in-flight call only runs ahead of.
 */
export interface ConnectPendingInfo {
  agentType: AgentType
  workingDir: string | null
}

/**
 * Why the last `connect()` for a key failed: the error state of that
 * surface's connection-status heart, and what keeps its notification's Retry
 * live (see `notifyConnectError`).
 *
 * Same side-table shape as `ConnectPendingInfo`, for the same reason: a failed
 * connect never produced a `ConnectionsMap` entry, so there is no
 * `ConnectionState` to hang the failure on. Set by `connect()` alongside the
 * notification; cleared, and its toast dismissed, when the next attempt
 * starts, when the key is disconnected, or on `disconnectAll`.
 */
export interface ConnectErrorInfo {
  agentType: AgentType
  /** One line naming what failed ("Codex connection failed", "Claude Code's
   *  ACP adapter is not installed"). */
  title: string
  /** Why, when there is more to say than the title. */
  detail: string | null
  /** The fix lives in Settings → Agents (install, enable, configure). */
  opensAgentSettings: boolean
}

interface InternalStore {
  connections: ConnectionsMap
  /** contextKey → the in-flight `connect()` for it, or the newest request
   *  parked behind it (see ConnectPendingInfo). */
  connectPending: Map<string, ConnectPendingInfo>
  /** contextKey → why its last `connect()` failed (see ConnectErrorInfo). */
  connectErrors: Map<string, ConnectErrorInfo>
  activeKey: string | null
  keyListeners: Map<string, Set<() => void>>
  activeKeyListeners: Set<() => void>
  /** Which persisted conversations are parked on the user right now, folded
   *  from every connection this window holds (see `conversation-attention`).
   *  Derived, never persisted: it is a property of live connections, not of the
   *  conversation row. Kept here rather than recomputed per subscriber because
   *  the sidebar asks about every row it draws. */
  attention: AttentionIndex
  attentionListeners: Set<() => void>
}

// ── Store API for consumers ──

export interface ConnectionStoreApi {
  getConnection(key: string): ConnectionState | undefined
  /** The in-flight `connect()` for this key (or the newest request parked
   *  behind it), or undefined when none is. The returned object is
   *  reference-stable until the next change, so it is safe as a
   *  `useSyncExternalStore` snapshot. */
  getConnectPending(key: string): ConnectPendingInfo | undefined
  /** Why the last `connect()` for this key failed, or undefined. Reference-
   *  stable until the next change, like `getConnectPending`. */
  getConnectError(key: string): ConnectErrorInfo | undefined
  getActiveKey(): string | null
  subscribeKey(key: string, cb: () => void): () => void
  subscribeActiveKey(cb: () => void): () => void
  /**
   * Which persisted conversations are parked on a decision the user has to make
   * (see `conversation-attention`), for a surface that marks a whole list at
   * once (the sidebar). Reference-stable between changes, so it is safe as a
   * `useSyncExternalStore` snapshot; subscribe ONCE at the list level and pass
   * each row the boolean it needs rather than subscribing per row.
   *
   * Only conversations this window holds a connection for are in it. A session
   * started by an automation or `codeg-cli` in another process, never opened
   * here, is unknown to this client and never marked.
   */
  getAttention(): AttentionIndex
  subscribeAttention(cb: () => void): () => void
}

const ConnectionStoreContext = createContext<ConnectionStoreApi | null>(null)

export function useConnectionStore(): ConnectionStoreApi {
  const ctx = useContext(ConnectionStoreContext)
  if (!ctx) {
    throw new Error(
      "useConnectionStore must be used within AcpConnectionsProvider"
    )
  }
  return ctx
}

/**
 * A fixed store in place of `AcpConnectionsProvider` — for surfaces that render
 * chat cards outside a workspace (the activity gallery page, component tests).
 */
export function StaticConnectionStoreProvider({
  store,
  children,
}: {
  store: ConnectionStoreApi
  children: ReactNode
}) {
  return (
    <ConnectionStoreContext.Provider value={store}>
      {children}
    </ConnectionStoreContext.Provider>
  )
}

/** The store, or `null` outside `AcpConnectionsProvider` — for a card that
 *  renders fine without live state and only enriches itself when it has some
 *  (the `get_delegation_status` row). */
export function useOptionalConnectionStore(): ConnectionStoreApi | null {
  return useContext(ConnectionStoreContext)
}

// ── Actions context (unchanged interface) ──

/**
 * Sink that mirrors a connection's `liveMessage` into the conversation-runtime
 * store OUTSIDE React. Registered per `contextKey` by the conversation panel and
 * invoked synchronously from `dispatch` whenever that connection's `liveMessage`
 * reference changes (streaming deltas, tool updates, the prompt-start reset).
 * Moving this write out of a React effect lets the keep-alive panel stop
 * re-rendering on every streaming token — only the runtime-store subscriber (the
 * message list) re-renders. `isLive` is `status === "prompting"`, which the
 * runtime reducer uses to bypass its stale-reconnect-replay guard.
 * Return `false` when the canonical runtime rejects the message; transcript
 * publication/rebuild is then skipped so stale replay cannot resurrect a footer.
 */
export type LiveMessageSink = (
  liveMessage: LiveMessage,
  isLive: boolean,
  /** Optional ACP delivery IDs for streaming-perf live-publication marks. */
  deliveryIds?: readonly number[]
) => boolean | void

/**
 * Per-connection live sinks: canonical runtime mirror + optional UI transcript
 * projection. Frame commit calls `canonical` once, then `transcript.publish`
 * once with the accepted connection frame unless canonical returns `false`.
 * Registration and snapshot hydrate follow the same acknowledgement before
 * calling `transcript.rebuild` with the current canonical message.
 */
export interface ConnectionLiveSinks {
  /** Runtime session owned by these sinks; terminal projection is owner-gated. */
  runtimeConversationId?: number
  canonical(
    liveMessage: LiveMessage,
    isLive: boolean,
    deliveryIds?: readonly number[]
  ): boolean | void
  transcript?: LiveTranscriptFrameSink
}

export interface AcpActionsValue {
  connect(
    contextKey: string,
    agentType: AgentType,
    workingDir?: string,
    sessionId?: string,
    conversationId?: number,
    delegationRouteOverride?: DelegationRoutePolicy | null,
    ownerOperationId?: string | null,
    intent?: ConnectionIntent,
    retryObserverDiscovery?: boolean
  ): Promise<void>
  /**
   * Release the connection for `contextKey`. The LOCAL entry always goes away
   * — a stranded one would make the next `connect()` take its "already
   * connected" fast path onto a session that may be dead.
   *
   * Resolves `true` when the backend teardown is confirmed (including a
   * connection that was already gone), `false` when it failed for any other
   * reason and the agent process may still be alive. Callers that report a
   * restart to the user gate on it; fire-and-forget teardowns ignore it.
   */
  disconnect(
    contextKey: string,
    reason?: boolean | AcpDisconnectOrigin
  ): Promise<boolean>
  /**
   * Release a connection whose SURFACE went away on its own (a preview tab
   * replaced by the next single-click in the sidebar) — never a user-intent
   * teardown. Disconnects viewers and idle owners; a busy owner (prompting
   * turn, or unresolved background tasks) is left running for the idle sweep,
   * because `acpDisconnect` kills the agent CLI mid-turn and the agent records
   * that as an interrupted request. Use `disconnect` when the user asked to
   * stop.
   */
  disconnectIfIdle(contextKey: string): Promise<void>
  disconnectAll(): Promise<void>
  sendPrompt(
    contextKey: string,
    blocks: PromptInputBlock[],
    opts?: {
      folderId?: number | null
      conversationId?: number | null
      clientMessageId?: string | null
      promptContext?: AcpPromptContext
      rewind?: PromptRewindTarget | null
      /** A held prompt (plan §7.3): the backend sends what it holds for this
       *  handle; `blocks` are not sent. Never with `rewind`. */
      promptHandle?: PromptHandle | null
      /** Called right before the prompt goes to the backend (after the
       *  selector changes it waits for): from then on a stop reaches its
       *  admission. Not called when nothing is sent. */
      onDispatch?: () => void
    }
  ): Promise<PromptEnqueueResult | null>
  setMode(contextKey: string, modeId: string): Promise<void>
  /**
   * Apply a config option pick. `saveAsDefault` also records it as the
   * new-conversation default — only an explicit pick in a DRAFT does that
   * (codeg#1179); a pick in an existing conversation is persisted on its row
   * by the backend and never touches the default.
   */
  setConfigOption(
    contextKey: string,
    configId: string,
    valueId: string,
    opts?: { saveAsDefault?: boolean }
  ): Promise<void>
  /**
   * Record the composer's pending mode pick for a persisted conversation
   * (optimistic; rolled back when the backend refuses or vetoes it).
   * `initial` = a draft's one-time hand-over at its first send. Resolves to
   * whether the backend applied it.
   */
  setComposerMode(
    contextKey: string,
    modeId: string | null,
    opts?: { initial?: boolean }
  ): Promise<boolean>
  /** Lock the selectors at `contextKey` for a draft's first send. Returns
   *  the token `releaseFirstSend` needs. */
  beginFirstSend(contextKey: string): number
  /** Release a first-send lock. Idempotent and token-specific: a stale token
   *  never unlocks a newer attempt. */
  releaseFirstSend(contextKey: string, token: number): void
  cancel(contextKey: string): Promise<void>
  cancelQueuedPrompt(contextKey: string, queueItemId: string): Promise<void>
  dismissFailedSharedPrompt(contextKey: string, queueItemId: string): void
  respondPermission(
    contextKey: string,
    requestId: string,
    optionId: string
  ): Promise<void>
  answerQuestion(
    contextKey: string,
    questionId: string,
    answer: QuestionAnswer
  ): Promise<void>
  answerPlanApproval(
    contextKey: string,
    approvalId: string,
    answer: PlanApprovalAnswer
  ): Promise<void>
  /** Pause or clear the session's active Codex goal (codex-acp #293). */
  goalControl(contextKey: string, action: "pause" | "clear"): Promise<void>
  setActiveKey(key: string | null): void
  /**
   * Give the active key back — but only while it is still `key`. A view that
   * claimed it (`setActiveKey`) calls this when it goes away for good: left
   * claimed, the keepalive would keep touching that connection and the idle
   * sweep would keep skipping it, so the busy owner a closed tab leaves running
   * would never be reclaimed once its work settles. Compare-and-clear, so a
   * view that already took over the key keeps it.
   */
  releaseActiveKey(key: string): void
  touchActivity(contextKey: string): void
  registerOpenTabKeys(keys: Set<string>): void
  /**
   * Register live sinks for this contextKey (canonical runtime mirror + optional
   * transcript projection). Returns an unregister fn and immediately replays
   * the current canonical message through the sinks.
   */
  registerLiveSinks(contextKey: string, sinks: ConnectionLiveSinks): () => void
  /**
   * Keep non-tab surfaces live. The source namespaces each registrar's key set;
   * an empty set unregisters it.
   */
  registerLiveSurfaceKeys(source: string, keys: Set<string>): void
  /**
   * Backward-compatible canonical-only live sink registration.
   */
  registerLiveMessageSink(contextKey: string, sink: LiveMessageSink): () => void
  /**
   * Clear `loadError` (and its `loadErrorCommand`) set by a `session/load`
   * failure so the next auto-connect attempt isn't gated by stale failure
   * state. Wired to the Reload button in the conversation detail panel.
   */
  clearAcpLoadError(contextKey: string): void
  /**
   * Register a delegation-spawned child connection so its acp://event
   * stream lands in the reducer (live message, tool calls, permission
   * requests). The child connection is already alive on the backend —
   * this is a frontend-only attach. Idempotent on connectionId.
   *
   * Routing:
   *   * Tauri: registers the connectionId in the global event router
   *     and drains any envelopes that arrived before registration.
   *   * Web/remote: opens a per-connection WS attach so the snapshot +
   *     replay + live events arrive on a dedicated stream.
   */
  attachDelegationChild(args: {
    connectionId: string
    parentConnectionId: string
    parentToolUseId: string
    agentType: AgentType
    /**
     * Backfill the in-flight turn from a session snapshot before routing
     * live events. Required when attaching MID-TURN, which the desktop
     * firehose cannot serve on its own: `acp://event` only carries FUTURE
     * events, so without a snapshot the viewer misses everything the turn
     * already produced and its status stays `connected` instead of
     * `prompting` (no streaming affordance, empty live message) — and a
     * permission or question it is already parked on never arrives. A
     * delegation child attached on its live `delegation_started` — before the
     * child's first event — leaves this off; one re-seeded from the parent's
     * snapshot (`seedDelegationsFromSnapshot`) is mid-turn and sets it. No
     * effect on web/remote: the attach protocol always opens with a snapshot.
     */
    hydrate?: boolean
  }): void
  /**
   * Tear down a previously-attached delegation child. Releases the
   * synthetic ConnectionState and any per-connection WS attach. Does
   * NOT call acpDisconnect — the broker owns the child's backend
   * lifecycle. No-op when the child isn't attached.
   */
  detachDelegationChild(connectionId: string): void
  /**
   * Restart the session at `contextKey` so it picks up the latest agent/model
   * settings: disconnect the running process, then reconnect with the same
   * `sessionId` (the agent resumes the conversation — history is preserved).
   * The freshly spawned process reads current config, so its recomputed
   * fingerprint matches and `configStale` clears. Wired to the "restart to
   * apply" banner button. Returns `true` if it actually restarted, `false` if
   * it was a no-op (no connection, or a viewer / delegation child that doesn't
   * own the backend process) — callers gate their "applied" confirmation on it.
   */
  reapplyConfig(contextKey: string): Promise<boolean>
  /**
   * User-driven reconnect for the composer's connection-status popover, usable
   * in ANY state — unlike `reapplyConfig`, which only restarts a live owner.
   *
   *   * live owner  → disconnect + connect (a restart; a prompting turn dies
   *     with the agent CLI, which is why the popover warns before offering it)
   *   * viewer      → detach + re-run discovery, so it re-attaches (or spawns
   *     its own agent if the previous owner is gone). Never `acpDisconnect`s.
   *   * no entry    → connect with the params `connect()` last recorded for
   *     this key, which is what makes the button work from `disconnected` /
   *     `error`, where the store holds nothing at all.
   *
   * Returns `false` on a no-op: a delegation child (broker-owned) or a key we
   * have no params for (never connected in this session).
   */
  reconnect(contextKey: string): Promise<boolean>
  /**
   * Re-issue the attach subscription after a recoverable attach error
   * (`snapshot_budget_exceeded` / `oversized_frame`). Does not disconnect
   * the live agent.
   */
  retryAttach(contextKey: string): void
  /**
   * The params `reconnect(contextKey)` would use, or `null` when it would be a
   * no-op. Lets the status popover name the agent and enable its button while
   * NO connection exists. Non-reactive by design — the values only change when
   * `connect()` runs, which also notifies the store.
   */
  getReconnectInfo(contextKey: string): {
    agentType: AgentType
    workingDir: string | null
    sessionId: string | null
  } | null
  /**
   * Dismiss the "restart to apply" banner for the current drift WITHOUT
   * restarting (client-local; the underlying `configStale` is untouched). A
   * subsequent settings change re-shows it. Wired to the banner's X button.
   */
  dismissConfigStale(contextKey: string): void
  /**
   * Close AIR retry-incident strips (client-local, like `dismissConfigStale`)
   * — one call per strip, carrying every record that strip stood for. The
   * records stay in the table as their revision watermarks, so this silences
   * only what was on screen: a failure that is still real re-arms via a higher
   * revision. Unlike the recovery actions this is NOT gated on owning the
   * session — a viewer dismissing a strip only edits its own projection.
   */
  dismissSessionFailures(contextKey: string, ids: string[]): void
  /**
   * Answer the recovery buttons that need the conversation view itself — a
   * failure notification's "retry" (re-send the last prompt) and "new
   * session". The view that owns `contextKey`'s session registers while it is
   * mounted; a notification only offers those buttons while one is, and a
   * click after it unmounted does nothing. Returns the unregister function.
   */
  registerSessionFailureActions(
    contextKey: string,
    handler: (action: SessionFailureAction) => void
  ): () => void
}

function disconnectLeaseWithOrigin(
  lease: AcpDisconnectLease | null | undefined,
  origin: AcpDisconnectOrigin
): AcpDisconnectLease {
  return { ...(lease ?? {}), origin }
}

const AcpActionsContext = createContext<AcpActionsValue | null>(null)

export function useAcpActions(): AcpActionsValue {
  const ctx = useContext(AcpActionsContext)
  if (!ctx) {
    throw new Error("useAcpActions must be used within AcpConnectionsProvider")
  }
  return ctx
}

// ── Event subscriber context ──
//
// JS-level fanout of `acp://event` envelopes. The provider owns the single
// physical Tauri/WebSocket subscription; consumers register callbacks here
// instead of opening a second listener. See `useAcpEvent` below.

/** How an envelope reached the subscribers, when that matters to them. */
export interface AcpEventDelivery {
  /**
   * Synthesized by `seedDelegationsFromSnapshot` from a snapshot's
   * `active_delegations` rather than received live: the `delegation_started`
   * of a delegation that was ALREADY running when this client attached — so its
   * child is mid-turn, and may already be parked on the user.
   */
  seededFromSnapshot: boolean
}

type EventSubscriberHandler = (
  envelope: EventEnvelope,
  delivery?: AcpEventDelivery
) => void
type EventSubscriberRef = { current: EventSubscriberHandler }

interface AcpEventSubscriberApi {
  subscribers: Set<EventSubscriberRef>
}

const AcpEventSubscriberContext = createContext<AcpEventSubscriberApi | null>(
  null
)

/**
 * Subscribe to `acp://event` envelopes via the provider's primary listener.
 *
 * The handler is invoked AFTER the context's reducer has dispatched its own
 * actions for that envelope (state is consistent at fire time). It also
 * inherits the provider's `seq` dedup — duplicates the primary listener
 * would skip are skipped here too. Unmapped events (no `contextKey`) do
 * NOT fan out.
 *
 * Stability: the latest `handler` is stored in a ref each render, so callers
 * may pass an inline function. There is no need for caller-side refs to keep
 * the subscription stable across renders.
 *
 * Errors thrown by `handler` are caught and logged so a single buggy
 * subscriber cannot break the central listener.
 */
export function useAcpEvent(handler: EventSubscriberHandler): void {
  const ctx = useContext(AcpEventSubscriberContext)
  if (!ctx) {
    throw new Error("useAcpEvent must be used within AcpConnectionsProvider")
  }
  const handlerRef = useRef(handler)
  // Re-sync each render so the latest closure is used at fire time.
  useEffect(() => {
    handlerRef.current = handler
  })
  // Register / unregister exactly once. Set-of-refs (not Set-of-functions)
  // so unmount cleanup matches the original entry even though `handler`
  // identity may change between renders.
  useEffect(() => {
    const ref = handlerRef
    ctx.subscribers.add(ref)
    return () => {
      ctx.subscribers.delete(ref)
    }
  }, [ctx])
}

/**
 * The turn `conn` was streaming ended without this client receiving its end —
 * a re-attach after a disconnect found it over. The part of the reply that
 * came before the gap is all this client has, so the conversations showing
 * this session read the reply from the transcript when they settle the turn
 * (`markTurnEndUnseen`), instead of keeping that part as the whole reply.
 */
function noteTurnEndedUnseen(conn: ConnectionState): void {
  if (!conn.sessionId) return
  useConversationRuntimeStore
    .getState()
    .actions.markTurnEndUnseen(conn.sessionId)
}

// ── Helper: extract affected key from action ──

function getAffectedKey(action: Action): string | null {
  if (action.type === "REMOVE_ALL") return null // special: all keys
  if (action.type === "STREAM_BATCH") return null
  if (action.type === "APPLY_EVENT_FRAME") return null
  if (action.type === "BATCH_TOOL_CALL_UPDATES") return null
  if ("contextKey" in action) return action.contextKey
  return null
}

function normalizeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

type AlertedError = Error & { alerted: true }

function createAlertedError(message: string): AlertedError {
  const error = new Error(message) as AlertedError
  error.alerted = true
  return error
}

function isAlertedError(error: unknown): error is AlertedError {
  if (!error || typeof error !== "object") return false
  return (error as { alerted?: unknown }).alerted === true
}

function isSharedSessionConfigConflict(error: unknown): boolean {
  return (
    extractAppCommandError(error)?.code === "shared_session_config_conflict"
  )
}

/**
 * One account of a failed turn (see `notifyTurnFailure`): an AIR terminal
 * record — the adapter's own wording and recovery buttons — or codeg's
 * `turn_failed_*` verdict, which may carry the agent's stderr tail.
 */
type TurnFailurePart =
  | {
      kind: "typed"
      recordId: string
      title: string
      description?: string
      actions: NotifyAction[]
    }
  | {
      kind: "verdict"
      title: string
      /** The agent's own account behind the verdict, as the second line. */
      description?: string
      evidence?: string
      /** Buttons of the verdict's own, for a failure no typed record explains. */
      actions?: NotifyAction[]
      /**
       * The verdict restates the warning the agent raised during the turn
       * (`turn_failed_empty_hook`, whose message is that warning's text):
       * it takes over that notice's notification instead of raising a second
       * one, when this text is the one the notice told.
       */
      explainedBy?: string
    }

/** A connect failure's notification key: one per surface. */
function connectErrorNotificationKey(contextKey: string): string {
  return `acp-connect:${contextKey}`
}

/** What a connection's current turn has told about its failures. */
interface TurnFailureState {
  /** Every notification this turn raised — what the next prompt retires. */
  keys: Set<string>
  /** AIR terminal record id → its notification's key. */
  typedKeys: Map<string, string>
  /** The latest typed account — the one a later verdict belongs with. */
  lastTyped?: {
    key: string
    title: string
    description?: string
    actions: NotifyAction[]
  }
  /** codeg's verdict; `paired` once a typed account carries it. */
  verdict?: { key: string; evidence?: string; paired: boolean }
  /** The last warning or error notice of the turn: its notification's key and
   *  its headline, for a verdict that restates it (see `explainedBy`). */
  lastNotice?: { key: string; title: string }
}

// ── Provider ──

export function AcpConnectionsProvider({ children }: { children: ReactNode }) {
  const t = useTranslations("Folder.chat.acpConnections")
  // Separate namespace: the agent-supplied vocabulary this provider has to
  // re-label lives under its own catalogue (see `lib/agent-label-vocabulary`).
  const vocabularyT = useTranslations("AgentVocabulary")
  const tChat = useTranslations("Folder.chat")
  const tFailure = useTranslations("Folder.chat.sessionFailure")
  // Read through a ref by `respondPermission`, so its identity (and the
  // actions bundle's) does not follow the translator's.
  const tExtensions = useTranslations("extensions.F0")
  const tExtensionsRef = useRef(tExtensions)
  useEffect(() => {
    tExtensionsRef.current = tExtensions
  })
  const { activeFolder: folder } = useActiveFolder()
  const folderNameRef = useRef(folder?.name)
  useEffect(() => {
    folderNameRef.current = folder?.name
  }, [folder?.name])
  const { pushAlert } = useAlertContext()
  const pushAlertRef = useRef(pushAlert)
  useEffect(() => {
    pushAlertRef.current = pushAlert
  }, [pushAlert])
  // Identity until `presentSnapshotPatch` is assigned later this render.
  // Hydrate callbacks are stable and read the ref at call time.
  const presentSnapshotPatchRef = useRef<
    (contextKey: string, patch: SnapshotPatch) => SnapshotPatch
  >((_contextKey, patch) => patch)
  // Notice / OS / sound effects for one accepted frame. Assigned after the
  // turn-failure callbacks exist; `commitEventFrame` only reads `.current`.
  const applyAcceptedEventEffectsRef = useRef<
    (
      event: EventEnvelope,
      byConnection: Map<string, AcceptedConnectionFrame>,
      previous: ConnectionsMap,
      next: ConnectionsMap,
      shadows: Map<string, SessionFailureRecord[]>,
      admittedTurnCompletes: ReadonlySet<string>
    ) => void
  >(() => {})
  // contextKey → the conversation view's answer to a failure notification's
  // "retry" / "new session" (see `registerSessionFailureActions`).
  const sessionFailureActionsRef = useRef(
    new Map<string, (action: SessionFailureAction) => void>()
  )
  // connectionId → what its current turn has told about its failures (see
  // `notifyTurnFailure`); retired when the next prompt starts.
  const turnFailuresRef = useRef(new Map<string, TurnFailureState>())
  const turnFailureSerialRef = useRef(0)

  // Desktop notification click → select/focus the affected conversation.
  // Event name: `notification-navigate`
  // Payload: { kind: "conversation", conversationId: number }
  useEffect(() => {
    if (!getTransport().isDesktop()) return
    let dispose: (() => void) | null = null
    let cancelled = false
    void (async () => {
      try {
        const off = await getTransport().subscribe<{
          kind?: string
          conversationId?: number
          conversation_id?: number
        }>("notification-navigate", (payload) => {
          const conversationId = Number(
            payload?.conversationId ?? payload?.conversation_id
          )
          if (!Number.isFinite(conversationId) || conversationId <= 0) return
          void (async () => {
            try {
              const { useTabStore } = await import("@/stores/tab-store")
              const workspace = useAppWorkspaceStore.getState()
              const conv = workspace.conversations.find(
                (c) => c.id === conversationId
              )
              if (!conv) {
                // Best-effort: focus detached window only when we lack local
                // summary metadata for openTab.
                const { focusConversationWindow } = await import("@/lib/api")
                await focusConversationWindow(conversationId).catch(() => false)
                return
              }
              if (!workspace.folders.some((f) => f.id === conv.folder_id)) {
                await workspace
                  .addFolderToWorkspaceById(conv.folder_id)
                  .catch(() => {})
              }
              await useTabStore
                .getState()
                .openTab(
                  conv.folder_id,
                  conv.id,
                  conv.agent_type,
                  true,
                  conv.title ?? undefined
                )
            } catch (err) {
              console.warn(
                "[acp-context] notification-navigate open failed:",
                err
              )
            }
          })()
        })
        if (cancelled) off()
        else dispose = off
      } catch (err) {
        console.warn(
          "[acp-context] notification-navigate subscription failed:",
          err
        )
      }
    })()
    return () => {
      cancelled = true
      if (dispose) dispose()
    }
  }, [])

  // Notification sounds: browsers only open audio output from inside a user
  // gesture, so start watching for one now. The user's ordinary first click in
  // the workspace unlocks it, well before an agent event needs it — otherwise
  // the session's first cue is lost (the Settings preview cannot stand in for
  // it: that is a different window with its own audio context). No-op while
  // sounds are disabled.
  useEffect(() => primeNotificationSoundOutput(), [])
  // Ref-based store — mutations don't trigger React state updates
  const storeRef = useRef<InternalStore>({
    connections: new Map(),
    connectPending: new Map(),
    connectErrors: new Map(),
    activeKey: null,
    keyListeners: new Map(),
    activeKeyListeners: new Set(),
    attention: EMPTY_ATTENTION_INDEX,
    attentionListeners: new Set(),
  })

  // connectionId → contextKey reverse mapping. Used by the legacy global
  // `acp://event` listener path. Attach-protocol connections (web mode)
  // bypass this entirely — their events are routed by the per-subscription
  // handlers registered in `attachSubscriptionsRef`.
  //
  // One-to-MANY, deliberately. Several surfaces can watch the SAME backend
  // connection at once: a conversation tab plus the work-task transcript
  // viewer (`attachDelegationChild` routes the task's own connection under
  // `contextKey === connectionId`), two split tiles on one conversation, a
  // viewer attach racing an owner re-spawn. While this was a 1:1 Map the last
  // attach silently STOLE routing from the earlier surface and the first
  // detach DELETED routing the surviving surface still depended on. Either way
  // the abandoned surface keeps a live-looking `prompting` ConnectionState that
  // no event can ever settle — and every recovery path (connect()'s fast
  // return, the idle sweep, the keepalive touch) only acts on
  // `disconnected`/`error`, so the tab is stuck on "responding" with a dead
  // Stop button until the app restarts. Always mutate through
  // `bindConnectionRoute` / `releaseConnectionRoute`.
  const reverseMapRef = useRef(new Map<string, Set<string>>())
  // A snapshot may still be pending when its surface closes. Its firehose
  // capture belongs to that surface, not to the lifetime of the IPC promise.
  const hydrationEchoOwnersRef = useRef(
    new Map<string, { connectionId: string; cancel: () => void }>()
  )
  const cancelHydrationEchoes = useCallback(
    (contextKey: string, connectionId?: string) => {
      const owner = hydrationEchoOwnersRef.current.get(contextKey)
      if (owner && (!connectionId || owner.connectionId === connectionId)) {
        owner.cancel()
      }
    },
    []
  )
  const cancelAllHydrationEchoes = useCallback(() => {
    for (const owner of Array.from(hydrationEchoOwnersRef.current.values())) {
      owner.cancel()
    }
  }, [])

  /** Route `connectionId`'s firehose events to `contextKey` too. Idempotent. */
  const bindConnectionRoute = useCallback(
    (connectionId: string, contextKey: string) => {
      const keys = reverseMapRef.current.get(connectionId)
      if (keys) keys.add(contextKey)
      else reverseMapRef.current.set(connectionId, new Set([contextKey]))
      // The desktop ingestor commits to the first key. A row stored under
      // the backend connection id (a delegation child, or a canonical
      // viewer) has to stay first, or a later event is judged against
      // another row's cursor and dropped.
      if (contextKey !== connectionId) return
      const current = reverseMapRef.current.get(connectionId)
      if (!current || current.values().next().value === connectionId) return
      const rest = [...current].filter((key) => key !== connectionId)
      reverseMapRef.current.set(connectionId, new Set([connectionId, ...rest]))
    },
    []
  )

  /**
   * Drop ONLY this surface's route and any snapshot capture it still owns.
   * A hydrating surface may not have a route yet. Every OTHER surface
   * watching or hydrating the same connection remains intact.
   */
  const releaseConnectionRoute = useCallback(
    (connectionId: string, contextKey: string) => {
      cancelHydrationEchoes(contextKey, connectionId)
      const keys = reverseMapRef.current.get(connectionId)
      if (!keys) return
      keys.delete(contextKey)
      if (keys.size === 0) reverseMapRef.current.delete(connectionId)
    },
    [cancelHydrationEchoes]
  )

  // contextKey → active EventStream subscription handle. Populated only for
  // connections established via the Subscribe-with-Snapshot attach
  // protocol (web + remote-desktop). Used to (a) detach on disconnect /
  // tab close, and (b) re-attach with the current cursor when a connection
  // is rekeyed (orphan rescue) so handlers reference the new contextKey.
  const attachSubscriptionsRef = useRef(
    new Map<string, EventStreamSubscription>()
  )
  type AttachRetryRecord = {
    connectionId: string
    sinceSeq: number | undefined
    reconnectMode: "resume" | "cold"
    shared: { generation: number; leaseId: string } | undefined
    autoRetryUsed: boolean
  }
  const attachRetryRef = useRef(new Map<string, AttachRetryRecord>())
  const retryAttachRef = useRef<(contextKey: string, isAuto: boolean) => void>(
    () => {}
  )

  // Open tab keys — updated by child TabProvider via registerOpenTabKeys
  const openTabKeysRef = useRef(new Set<string>())
  // Live surfaces that are NOT tabs, by source. Tabs were the only place a
  // conversation could be live when `openTabKeysRef` was written; the canvas
  // put expanded conversation cards on a board instead, and a surface the idle
  // sweep can't see gets its agent disconnected out from under the user after
  // CONNECTION_IDLE_TIMEOUT_MS while the card is still on screen. Keyed by
  // source so two registrars never clobber each other's set.
  const extraLiveKeysRef = useRef(new Map<string, Set<string>>())

  /** Every contextKey a visible surface is currently holding open. */
  const heldOpenKeys = useCallback((): Set<string> => {
    if (extraLiveKeysRef.current.size === 0) return openTabKeysRef.current
    const all = new Set(openTabKeysRef.current)
    for (const keys of extraLiveKeysRef.current.values()) {
      for (const key of keys) all.add(key)
    }
    return all
  }, [])

  // Guard against concurrent connect() calls
  const connectingKeysRef = useRef(new Set<string>())
  const pendingConnectRequestsRef = useRef(new Map<string, ConnectRequest>())
  // Last params `connect()` was called with, per contextKey — kept AFTER the
  // connection is gone (teardown removes the store entry entirely, so a
  // `disconnected` / `error` composer has nothing left to reconnect from).
  // Recorded even for attempts that fail, which is exactly the `error` case the
  // status popover's Reconnect button has to serve.
  //
  // Backend-RESOLVED identity is folded back in as it arrives (see
  // `rememberResolvedIdentity`): a new conversation connects with no sessionId
  // at all, so the request as issued would reconnect into a FRESH session and
  // silently abandon the conversation's history.
  const lastConnectParamsRef = useRef(new Map<string, ConnectRequest>())
  // How many `connect()` calls each contextKey has seen. A notification whose
  // action reopens a session captures it, so a late click can tell the
  // request it was raised for from one the surface made since (another
  // folder, another agent) — `lastConnectParamsRef` alone holds only the
  // latest.
  const connectAttemptsRef = useRef(new Map<string, number>())
  // Keys whose disconnect was requested while connect was still in flight
  const abandonedKeysRef = useRef(new Set<string>())
  // Per-key rekey generation distinguishes a connection moved to another
  // surface from one removed because its backend disappeared.
  const rekeyGenerationRef = useRef(new Map<string, number>())
  // Resolvers waiting for an in-flight connect() on a key to settle. Only a
  // user-driven `reconnect` uses this: connect() parks a same-parameter request
  // in `pendingConnectRequestsRef` and its `finally` then DROPS it as a
  // duplicate, so a reconnect landing mid-connect would vanish silently.
  const connectSettledWaitersRef = useRef(new Map<string, Array<() => void>>())
  const connectRef = useRef<AcpActionsValue["connect"] | null>(null)
  // `reconnect` for callbacks created before it is (a connect failure's
  // "Retry").
  const reconnectRef = useRef<AcpActionsValue["reconnect"] | null>(null)

  // Cancelable observer/handoff discovery delays (contextKey → cancel).
  const observerDelayCancelsRef = useRef(new Map<string, () => void>())

  // In-flight connect request per contextKey (for identical-vs-superseding races).
  const inflightConnectRequestsRef = useRef(new Map<string, ConnectRequest>())

  // One-shot handoff re-entry: after re-attach during own_or_observe, watch the
  // broker canonical id for removal and re-invoke connect(own_or_observe).
  type HandoffWatcher = {
    brokerConnectionId: string
    request: ConnectRequest
  }
  const handoffWatchersRef = useRef(new Map<string, HandoffWatcher>())
  // Queued re-entry microtasks must be cancellable: close/relock between
  // queueMicrotask and run must not start owner ACP (Task 5 r3 Important 1).
  type HandoffReentryToken = { cancelled: boolean }
  const handoffReentryTokensRef = useRef(new Map<string, HandoffReentryToken>())

  const cancelObserverDelay = (contextKey: string) => {
    const cancel = observerDelayCancelsRef.current.get(contextKey)
    if (!cancel) return
    cancel()
  }

  const cancelAllObserverDelays = () => {
    for (const key of [...observerDelayCancelsRef.current.keys()]) {
      cancelObserverDelay(key)
    }
  }

  const cancelHandoffReentry = (contextKey: string) => {
    const token = handoffReentryTokensRef.current.get(contextKey)
    if (!token) return
    token.cancelled = true
    handoffReentryTokensRef.current.delete(contextKey)
  }

  const cancelAllHandoffReentries = () => {
    for (const token of handoffReentryTokensRef.current.values()) {
      token.cancelled = true
    }
    handoffReentryTokensRef.current.clear()
  }

  const clearAllHandoffWatchers = () => {
    handoffWatchersRef.current.clear()
    cancelAllHandoffReentries()
  }

  const waitObserverDelay = (key: string, delayMs: number) =>
    new Promise<boolean>((resolve) => {
      if (delayMs === 0) return resolve(true)
      const timer = setTimeout(() => {
        observerDelayCancelsRef.current.delete(key)
        resolve(true)
      }, delayMs)
      observerDelayCancelsRef.current.set(key, () => {
        clearTimeout(timer)
        observerDelayCancelsRef.current.delete(key)
        resolve(false)
      })
    })

  const clearHandoffWatcher = (contextKey: string) => {
    handoffWatchersRef.current.delete(contextKey)
    // Fresh connect / disconnect / intent change also drops any already-queued
    // re-entry microtask for this tab.
    cancelHandoffReentry(contextKey)
  }

  /**
   * Queue a one-shot own_or_observe re-entry after broker removal. Cancelable
   * via clearHandoffWatcher / disconnect / disconnectAll / intent supersession.
   * Microtask re-checks abandonedKeys and still-wanted ownership before connect.
   */
  const queueOwnOrObserveReentry = (
    contextKey: string,
    request: ConnectRequest
  ) => {
    cancelHandoffReentry(contextKey)
    const token: HandoffReentryToken = { cancelled: false }
    handoffReentryTokensRef.current.set(contextKey, token)
    queueMicrotask(() => {
      if (handoffReentryTokensRef.current.get(contextKey) === token) {
        handoffReentryTokensRef.current.delete(contextKey)
      }
      if (token.cancelled) return
      if (abandonedKeysRef.current.has(contextKey)) return
      // Still want ownership: a queued relock (observe_existing) or other
      // non-own intent supersedes this re-entry.
      const pending = pendingConnectRequestsRef.current.get(contextKey)
      if (pending != null && pending.intent !== "own_or_observe") return
      const inflight = inflightConnectRequestsRef.current.get(contextKey)
      if (inflight != null && inflight.intent !== "own_or_observe") return
      if (request.intent !== "own_or_observe") return
      connectRef
        .current?.(
          contextKey,
          request.agentType,
          request.workingDir,
          request.sessionId,
          request.conversationId,
          request.delegationRouteOverride,
          request.ownerOperationId,
          "own_or_observe",
          request.retryObserverDiscovery
        )
        .catch(() => {})
    })
  }

  const fireHandoffWatchersForRemoved = (connectionId: string) => {
    const fired: Array<{ contextKey: string; request: ConnectRequest }> = []
    for (const [contextKey, watcher] of handoffWatchersRef.current) {
      if (watcher.brokerConnectionId !== connectionId) continue
      handoffWatchersRef.current.delete(contextKey)
      fired.push({ contextKey, request: watcher.request })
    }
    for (const { contextKey, request } of fired) {
      queueOwnOrObserveReentry(contextKey, request)
    }
  }

  /**
   * Drop a store entry for a connection that is no longer usable locally.
   * Does **not** fire handoff re-entry — use when death is unconfirmed
   * (snapshot throw / discovery error) so we never claim ownership via
   * acpConnect while the broker may still be live (Task 5 r5).
   */
  const removeDeadCanonicalOnly = (contextKey: string) => {
    dispatch({ type: "CONNECTION_REMOVED", contextKey })
  }

  /**
   * Confirmed-dead broker removal: drop the store entry and fire handoff
   * re-entry so own_or_observe can retry. Only for verified-null snapshot
   * or connection_gone — not snapshot throw paths (Task 5 r5).
   * Intentional disconnect / idle teardown must not use this (they cancel
   * watchers instead).
   */
  const removeDeadCanonicalAndFireHandoff = (
    contextKey: string,
    connectionId: string
  ) => {
    removeDeadCanonicalOnly(contextKey)
    fireHandoffWatchersForRemoved(connectionId)
  }

  const scheduleOwnOrObserveOnBrokerRemoved = (
    contextKey: string,
    brokerConnectionId: string,
    request: ConnectRequest
  ) => {
    // clearHandoffWatcher also cancels any prior queued re-entry for this key.
    clearHandoffWatcher(contextKey)
    // Immediate post-registration check: broker already vanished.
    if (!storeRef.current.connections.get(brokerConnectionId)) {
      queueOwnOrObserveReentry(contextKey, request)
      return
    }
    handoffWatchersRef.current.set(contextKey, {
      brokerConnectionId,
      request,
    })
  }

  /**
   * Rebuild the `conversation → blocking prompt` index from every connection
   * this window holds, and wake the whole-list subscribers only when the marks
   * actually changed.
   *
   * Called from `dispatch` after each accepted action, so it covers every route
   * a prompt appears or clears by — the live `question_request` /
   * `permission_request` / `plan_approval_request` events, their resolutions, a
   * turn end that clears them, and a snapshot hydrate that arrives while one is
   * open (the only way a client attaching mid-turn learns of it).
   *
   * The conversation id comes off `lastConnectParamsRef`, NOT off an open tab:
   * a connection outlives its tab (closing a tab whose agent is still busy
   * keeps it running), and that background case is the whole point. The ref
   * holds the id `connect()` was given plus the one a first send linked
   * (`conversation_linked`), both remembered past the surface.
   */
  const refreshAttention = useCallback(() => {
    const store = storeRef.current
    // Backend connection id → the store key it lives under, so a delegated
    // child (keyed by its own connection id) can be walked up to the top-level
    // connection whose conversation the user actually has to open. Several keys
    // can share one connection id (a tab viewing a work task's connection and
    // that task's transcript dialog, attached as a self-parented child), so a
    // top-level entry wins over a child one: the walk must land on a row, not
    // loop back into the viewer.
    const keyByConnectionId = new Map<string, string>()
    for (const [key, conn] of store.connections) {
      const existing = keyByConnectionId.get(conn.connectionId)
      if (
        existing === undefined ||
        (!conn.isDelegationChild &&
          store.connections.get(existing)?.isDelegationChild)
      ) {
        keyByConnectionId.set(conn.connectionId, key)
      }
    }
    const candidates: AttentionCandidate[] = []
    for (const [key, conn] of store.connections) {
      // A connection known to be gone can no longer be answered. Leaving a turn
      // clears the question and plan cards, but a permission survives the
      // settle to `disconnected` (the liveness fallback dispatches the status
      // alone), and marking it would point the user at a prompt that is dead.
      if (conn.status === "disconnected" || conn.status === "error") continue
      const prompts = blockingPrompts(conn)
      let ownerKey: string | undefined = key
      if (conn.isDelegationChild) {
        // A sub-agent's prompt is answered from the PARENT conversation's
        // delegation card (the live-runs chip already reads it as "awaiting
        // you"), so it marks the parent's row. Skip the walk when the child
        // waits on nobody — the common case on every dispatch.
        if (!prompts) continue
        // A self-parented child is a work-task transcript VIEWER, not a
        // sub-agent: it answers to no parent row, and when a tab shares its
        // connection the tab's own entry already carries the prompt. Its
        // copy is also never settled by the liveness sweep, so routing it
        // through the tab could revive a mark the tab's settle just dropped.
        if (conn.parentConnectionId === conn.connectionId) continue
        // Nested delegations chain child → child → root; the guard only stops
        // a malformed cycle from spinning.
        let cursor: ConnectionState = conn
        const seen = new Set<string>()
        while (cursor.isDelegationChild && ownerKey !== undefined) {
          if (seen.has(ownerKey)) {
            ownerKey = undefined
            break
          }
          seen.add(ownerKey)
          const parentKey: string | undefined = cursor.parentConnectionId
            ? keyByConnectionId.get(cursor.parentConnectionId)
            : undefined
          const parent =
            parentKey !== undefined
              ? store.connections.get(parentKey)
              : undefined
          ownerKey = parent ? parentKey : undefined
          if (parent) cursor = parent
        }
        // A child whose parent this window does not hold has no row to mark,
        // and one whose root has gone has no live card to answer it from.
        if (
          ownerKey === undefined ||
          cursor.status === "disconnected" ||
          cursor.status === "error"
        ) {
          continue
        }
      }
      candidates.push({
        conversationId:
          lastConnectParamsRef.current.get(ownerKey)?.conversationId,
        prompts,
      })
    }
    const next = buildAttentionIndex(candidates)
    if (sameAttentionIndex(store.attention, next)) return
    store.attention = next
    for (const cb of store.attentionListeners) cb()
  }, [])

  /**
   * Fold backend-resolved identity into the remembered connect params.
   *
   * `connect()` records what the CALLER asked for, and for a new conversation
   * that request carries no `sessionId` / `conversationId` — the backend mints
   * them later and they only ever land on the store entry. But the entry is
   * exactly what disappears when a connection is removed WITHOUT a user
   * teardown (backend GC via `connection_gone`, the idle sweep, the unmount
   * cleanup), which is the main way a composer ends up needing Reconnect. With
   * only the original request left, that button would start a fresh ACP session
   * instead of resuming the conversation.
   *
   * No-op when nothing was remembered for the key: `agentType` alone makes a
   * request reconnectable, and it can only come from `connect()`.
   */
  const rememberResolvedIdentity = useCallback(
    (
      contextKey: string,
      patch: { sessionId?: string; conversationId?: number }
    ) => {
      const remembered = lastConnectParamsRef.current.get(contextKey)
      if (!remembered) return
      lastConnectParamsRef.current.set(contextKey, { ...remembered, ...patch })
      // A connection that was parked on a prompt before its conversation id was
      // known (a brand-new conversation answers a question in its first turn)
      // becomes markable exactly now — no `dispatch` follows this event, so
      // nothing else would fold it in.
      if (patch.conversationId != null) refreshAttention()
    },
    [refreshAttention]
  )

  /**
   * Snapshot the live entry's resolved identity into the remembered params
   * immediately BEFORE that entry goes away.
   *
   * Identity reaches the entry by several routes — the `session_started` event,
   * a snapshot hydrate on a cold attach (where the event was already consumed
   * before this client attached, so it is never replayed), a replayed event —
   * but it leaves by exactly one: the entry being removed. Capturing at the
   * single exit covers every route in, including ones added later.
   */
  const captureIdentityBeforeRemoval = useCallback(
    (contextKey: string) => {
      const sessionId = storeRef.current.connections.get(contextKey)?.sessionId
      if (!sessionId) return
      rememberResolvedIdentity(contextKey, { sessionId })
    },
    [rememberResolvedIdentity]
  )

  /**
   * An OS notification payload naming the session `contextKey` serves (see
   * `sessionNotificationPayload`).
   *
   * Its conversation is the one `connect()` was given or a first send linked
   * (`conversation_linked`) — both remembered past the surface itself, which
   * is when this matters: a tab closed while its agent is still busy keeps
   * its connection, and the turn finishes under a tab id that no longer
   * exists. Not the agent's session id: a Claude `/clear` re-points the row's
   * `external_id` while the ACP session keeps its own.
   */
  const sessionNotification = useCallback(
    (contextKey: string, content: { body: string; redactedBody?: string }) =>
      sessionNotificationPayload(
        contextKey,
        lastConnectParamsRef.current.get(contextKey)?.conversationId,
        folderNameRef.current,
        content
      ),
    []
  )

  type ConnectBlockState =
    | { kind: "none"; reason: "" }
    | {
        kind: "missing_config" | "disabled" | "unavailable" | "sdk_missing"
        reason: string
      }

  const resolveConnectBlockState = useCallback(
    (agent: AcpAgentStatus | null): ConnectBlockState => {
      if (!agent) {
        return { kind: "missing_config", reason: t("blocked.missingConfig") }
      }

      const agentLabel = getAgentLabel(agent.agent_type)
      if (!agent.enabled) {
        return {
          kind: "disabled",
          reason: t("blocked.disabled", { agent: agentLabel }),
        }
      }

      if (!agent.available) {
        return {
          kind: "unavailable",
          reason: t("blocked.unavailable", { agent: agentLabel }),
        }
      }

      if (agent.installed_version) {
        return { kind: "none", reason: "" }
      }

      return {
        kind: "sdk_missing",
        // Claude Code / Codex install a separate ACP adapter package, not the
        // vendor CLI — saying "{agent} is not installed" to someone who has
        // `claude` on their PATH reads as a bug in codeg. Name what's actually
        // missing instead.
        reason: agent.is_acp_adapter
          ? t("blocked.adapterMissing", { agent: agentLabel })
          : t("blocked.sdkMissing", { agent: agentLabel }),
      }
    },
    [t]
  )

  // Per-contextKey live sinks (canonical runtime mirror + optional transcript).
  // Fired synchronously from frame commit / dispatch when liveMessage changes.
  // A ref → no re-renders.
  const liveSinksRef = useRef(new Map<string, Set<ConnectionLiveSinks>>())

  // Activity tracking (no re-renders)
  const lastActivityRef = useRef(new Map<string, number>())
  // Streaming coalescing queue + its window, PER CONNECTION (see
  // `flushStreamingQueue`). Entries are created on the first delta after a
  // flush and removed by the flush that drains them, so both maps hold only
  // the connections with deltas in flight right now.
  const streamingQueuesRef = useRef(new Map<string, StreamingAction[]>())
  const flushTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout>>()
  )
  const pendingUnmappedEventsRef = useRef(new Map<string, EventEnvelope[]>())
  /**
   * Desktop/attach listener lifecycle.
   * - idle/starting: connect() may wait
   * - ready: only phase that resolves waiters
   * - failed: rejects waiters (capability/subscribe/runtime)
   * - cancelled: effect cleanup; rejects waiters so connect never hangs
   */
  type ListenerPhase = "idle" | "starting" | "ready" | "failed" | "cancelled"
  const listenerPhaseRef = useRef<ListenerPhase>("idle")
  const listenerInitErrorRef = useRef<Error | null>(null)
  const listenerReadyWaitersRef = useRef<
    Array<{ resolve: () => void; reject: (err: Error) => void }>
  >([])
  const eventIngestorRef = useRef<EventIngestor | null>(null)
  const gapRecoveryTimersRef = useRef(
    new Map<string, ReturnType<typeof setTimeout> | null>()
  )
  // Process + session durable: survives Provider remount / WebView soft reload
  // until the app process is fully restarted (batcher is not rebuilt).
  const desktopDeliveryFailedRef = useRef(readDesktopDeliveryFailed())
  // Set of refs (not callbacks) so unmount cleanup matches the original
  // registration even when caller-side handler identity changes per render.
  // Populated by the `useAcpEvent` hook; read by the primary `acp://event`
  // listener and the buffered-events replay loop. The set is created once as
  // part of the context value (`eventSubscriberApi`), so the provider can hand
  // it out without reading the ref during render.
  const [eventSubscriberApi] = useState<AcpEventSubscriberApi>(() => ({
    subscribers: new Set(),
  }))
  const eventSubscribersRef = useRef<Set<EventSubscriberRef>>(
    eventSubscriberApi.subscribers
  )

  // Observer tabs are names only. Canonical ACP state, cursor, subscription and
  // reverse routing stay under the backend connection id.
  const observerAliasesRef = useRef(new Map<string, string>())

  // ── Notify helpers ──

  const notifyKeyListeners = useCallback((key: string) => {
    const listeners = storeRef.current.keyListeners.get(key)
    if (listeners) {
      for (const cb of listeners) cb()
    }
  }, [])

  const aliasKeysFor = useCallback((canonical: string): string[] => {
    const aliases: string[] = []
    for (const [alias, target] of observerAliasesRef.current) {
      if (target === canonical) aliases.push(alias)
    }
    return aliases
  }, [])

  // When a canonical connection is terminal-removed (connection_gone, idle
  // disconnect, etc.), drop every tab alias that still points at it. Leaving
  // those aliases would make getConnection(tabId) resolve to the dead key
  // and block owner reconnect under the tab id.
  const clearAliasesPointingTo = useCallback(
    (canonical: string) => {
      for (const [alias, target] of [...observerAliasesRef.current]) {
        if (target !== canonical) continue
        observerAliasesRef.current.delete(alias)
        liveSinksRef.current.delete(alias)
        notifyKeyListeners(alias)
      }
    },
    [notifyKeyListeners]
  )

  const canonicalKey = useCallback((key: string): string => {
    return observerAliasesRef.current.get(key) ?? key
  }, [])

  const notifyConnectionKeys = useCallback(
    (canonical: string) => {
      notifyKeyListeners(canonical)
      for (const alias of aliasKeysFor(canonical)) notifyKeyListeners(alias)
    },
    [aliasKeysFor, notifyKeyListeners]
  )

  const notifyAllKeyListeners = useCallback(() => {
    for (const [, listeners] of storeRef.current.keyListeners) {
      for (const cb of listeners) cb()
    }
  }, [])

  const notifyActiveKeyListeners = useCallback(() => {
    for (const cb of storeRef.current.activeKeyListeners) cb()
  }, [])

  const notifyRawSubscribers = useCallback((envelope: EventEnvelope) => {
    for (const ref of eventSubscribersRef.current) {
      try {
        ref.current(envelope)
      } catch (err) {
        console.error("[acp-context] subscriber threw:", err)
      }
    }
  }, [])

  const getPrepareEnv = useCallback((): PrepareEnv => {
    return {
      t: (key, params) =>
        // next-intl keys are typed; prepare path uses dynamic keys.
        (t as (k: string, p?: Record<string, string | number>) => string)(
          key,
          params
        ),
      tChat: (key, params) =>
        (tChat as (k: string, p?: Record<string, string | number>) => string)(
          key,
          params
        ),
      vocabularyT: (key, params) =>
        (
          vocabularyT as (
            k: string,
            p?: Record<string, string | number>
          ) => string
        )(key, params),
      folderName: folderNameRef.current,
      pushAlert: (kind, title, message, actions, evidence) => {
        pushAlertRef.current(kind, title, message, actions, evidence)
      },
    }
  }, [t, tChat, vocabularyT])

  const mirrorLiveMessageOnce = useCallback(
    (
      key: string,
      sinks: ConnectionLiveSinks,
      previousConnection: ConnectionState | undefined,
      nextConnection: ConnectionState | undefined,
      deliveryIds: readonly number[],
      connectionFrame?: AcceptedConnectionFrame,
      liveMessageIsLive?: boolean,
      boundaryRuntimeConversationIds?: ReadonlySet<number>,
      rejectedBoundaryRuntimeConversationIds?: Set<number>
    ) => {
      if (
        boundaryRuntimeConversationIds &&
        sinks.runtimeConversationId != null &&
        !boundaryRuntimeConversationIds.has(sinks.runtimeConversationId)
      ) {
        return
      }
      const nextConn = nextConnection
      if (!nextConn || nextConn.liveMessage == null) return
      const traceLiveMessageId = nextConn.liveMessage.id
      const traceMilestone = connectionFrame
        ? turnTraceFrameMilestones(
            previousConnection,
            nextConn,
            connectionFrame
          )[0]
        : undefined
      const recordPublication = (
        canonicalAccepted: boolean,
        transcriptPublished: boolean
      ) => {
        if (!traceMilestone) return
        const committedAt = performance.now()
        const receivedAt = traceMilestone.event.received_at ?? committedAt
        recordFrontendTurnTrace({
          phase: "live_published",
          contextKey: key,
          connectionId: connectionFrame?.connectionId ?? nextConn.connectionId,
          ...(sinks.runtimeConversationId != null
            ? { conversationId: sinks.runtimeConversationId }
            : {}),
          ...(nextConn.pendingUserMessage?.messageId
            ? { clientMessageId: nextConn.pendingUserMessage.messageId }
            : {}),
          liveMessageId: traceLiveMessageId,
          eventSeq: traceMilestone.event.seq,
          receivedAtMs: receivedAt,
          elapsedMs: Math.max(0, committedAt - receivedAt),
          sinkRegistered: true,
          canonicalAccepted,
          transcriptPublished,
        })
      }
      const liveChanged =
        nextConn.liveMessage !== previousConnection?.liveMessage
      if (!liveChanged && !connectionFrame) return
      const hasTurnComplete =
        connectionFrame?.applyEvents.some(
          (event) => event.type === "turn_complete"
        ) ?? false
      const hasTranscriptBoundary =
        hasTurnComplete || boundaryRuntimeConversationIds !== undefined
      let canonicalAccepted = true

      // A terminal or checkpoint frame can leave the canonical object
      // unchanged while transcript.publish still marks it completing.
      // Re-acknowledge that object so an earlier stale-replay rejection
      // cannot be bypassed by either turn_complete or a suspension
      // checkpoint.
      if (liveChanged || hasTranscriptBoundary) {
        streamingPerfRecorder.setCurrentDeliveryIds(deliveryIds)
        try {
          canonicalAccepted =
            sinks.canonical(
              nextConn.liveMessage,
              liveMessageIsLive ?? nextConn.status === "prompting",
              deliveryIds
            ) !== false
          streamingPerfRecorder.flushQueuedLivePublication()
        } finally {
          streamingPerfRecorder.setCurrentDeliveryIds(null)
        }
      }

      if (!canonicalAccepted && sinks.runtimeConversationId != null) {
        rejectedBoundaryRuntimeConversationIds?.add(sinks.runtimeConversationId)
      }
      if (!sinks.transcript || !canonicalAccepted) {
        recordPublication(canonicalAccepted, false)
        return
      }
      let transcriptPublished = false
      if (connectionFrame) {
        // Per-event filter matching canonical out-of-turn transitions — not
        // whole-frame before/after status (mixed turn_complete+delta frames).
        const previousStatus = previousConnection?.status ?? nextConn.status
        const transcriptEvents = connectionFrame.applyEvents.filter((event) => {
          if (event.type !== "turn_complete") {
            return true
          }
          if (!connectionHasCompletionOwner(nextConn, event.session_id)) {
            return false
          }
          if (event.termination_source !== "user_stop") return true
          const conversationId = resolveCompletionRuntimeConversationId(
            nextConn,
            event.session_id
          )
          return (
            conversationId == null || !isStaleUserStopEnvelope(conversationId)
          )
        })
        const projectedEvents = selectTranscriptApplyEvents(
          transcriptEvents,
          previousStatus
        )
        if (projectedEvents.length > 0 || liveChanged) {
          sinks.transcript.publish(
            projectedEvents.length === connectionFrame.applyEvents.length
              ? connectionFrame
              : { ...connectionFrame, applyEvents: projectedEvents },
            nextConn.liveMessage
          )
          transcriptPublished = true
        }
      } else if (liveChanged) {
        // Snapshot hydrate / non-frame dispatches: full rebuild at cursor.
        sinks.transcript.rebuild(nextConn.liveMessage, nextConn.lastAppliedSeq)
        transcriptPublished = true
      }
      recordPublication(canonicalAccepted, transcriptPublished)
    },
    []
  )

  const mirrorLiveMessageForCanonical = useCallback(
    (
      canonical: string,
      previousConnection: ConnectionState | undefined,
      nextConnection: ConnectionState | undefined,
      deliveryIds: readonly number[],
      connectionFrame?: AcceptedConnectionFrame,
      liveMessageIsLive?: boolean,
      boundaryRuntimeConversationIds?: ReadonlySet<number>,
      rejectedBoundaryRuntimeConversationIds?: Set<number>
    ) => {
      for (const key of [canonical, ...aliasKeysFor(canonical)]) {
        for (const sinks of liveSinksRef.current.get(key) ?? []) {
          mirrorLiveMessageOnce(
            key,
            sinks,
            previousConnection,
            nextConnection,
            deliveryIds,
            connectionFrame,
            liveMessageIsLive,
            boundaryRuntimeConversationIds,
            rejectedBoundaryRuntimeConversationIds
          )
        }
      }
    },
    [aliasKeysFor, mirrorLiveMessageOnce]
  )

  const replayLiveMessageToSink = useCallback(
    (key: string, sinks: ConnectionLiveSinks) => {
      const stateKey = observerAliasesRef.current.get(key) ?? key
      const runtimeConversationId = sinks.runtimeConversationId
      let conn = storeRef.current.connections.get(stateKey)
      if (conn == null && runtimeConversationId != null) {
        let retainedMatch: ConnectionState | null = null
        for (const candidate of storeRef.current.connections.values()) {
          if (
            candidate.liveMessage == null ||
            candidate.acceptedCompletionMessageId !==
              candidate.liveMessage.id ||
            !(
              candidate.acceptedCompletionRuntimeConversationIds ?? []
            ).includes(runtimeConversationId)
          ) {
            continue
          }
          if (retainedMatch != null) {
            retainedMatch = null
            break
          }
          retainedMatch = candidate
        }
        conn = retainedMatch ?? undefined
      }
      if (conn?.liveMessage == null) {
        if (conn) settleIdleLiveRuntimes(conn)
        return
      }

      const isLive = conn.status === "prompting"
      const runtime =
        runtimeConversationId == null
          ? null
          : useConversationRuntimeStore
              .getState()
              .byConversationId.get(runtimeConversationId)
      const runtimeOwnsAnotherMessage =
        runtime?.liveMessage != null &&
        !liveMessageOwnsSameTurn(runtime.liveMessage, conn.liveMessage)
      const settledReplayAccepted =
        conn.acceptedCompletionMessageId === conn.liveMessage.id &&
        runtimeConversationId != null &&
        (conn.acceptedCompletionRuntimeConversationIds ?? []).includes(
          runtimeConversationId
        )
      const queuedOptimisticIds = new Set(
        runtime?.queuedOptimisticTurnIds ?? []
      )
      const hasInFlightOptimistic =
        runtime?.optimisticTurns.some(
          (turn) => !queuedOptimisticIds.has(turn.id)
        ) ?? false
      const shouldAdoptSettledReplay =
        settledReplayAccepted &&
        runtime != null &&
        runtime.detail == null &&
        runtime.syncState !== "awaiting_persist" &&
        !hasInFlightOptimistic
      if (
        runtimeOwnsAnotherMessage ||
        (!isLive && runtimeConversationId != null && !shouldAdoptSettledReplay)
      ) {
        return
      }

      const accepted =
        sinks.canonical(
          conn.liveMessage,
          isLive || shouldAdoptSettledReplay
        ) !== false
      if (!accepted) return
      sinks.transcript?.rebuild(conn.liveMessage, conn.lastAppliedSeq)
      if (shouldAdoptSettledReplay) {
        completeLiveTranscriptTurn(runtimeConversationId, conn.liveMessage)
      }
    },
    []
  )

  const replayCurrentLiveMessageToSink = useCallback(
    (key: string) => {
      for (const sinks of liveSinksRef.current.get(key) ?? []) {
        replayLiveMessageToSink(key, sinks)
      }
    },
    [replayLiveMessageToSink]
  )

  const commitEventFrame = useCallback(
    (frame: AcceptedEventFrame): void => {
      // A surface still fetching its snapshot is not routed yet. Events the
      // firehose already handed to another surface of this connection have to
      // be replayed onto it, or a permission raised in that window never
      // arrives. Record them before the reducer applies the frame.
      for (const connFrame of frame.connections) {
        const hydrating = hydrationEchoesRef.current.get(connFrame.connectionId)
        if (!hydrating || hydrating.size === 0) continue
        for (const event of connFrame.rawEvents) {
          for (const echoes of hydrating) echoes.push(event)
        }
      }
      const prepared = prepareEventFrame(
        frame,
        storeRef.current.connections,
        reverseMapRef.current,
        getPrepareEnv()
      )
      const previous = storeRef.current.connections
      const reducerEffects: ReducerEffect[] = []
      const next = connectionsReducer(
        previous,
        {
          type: "APPLY_EVENT_FRAME",
          frames: prepared.connections,
        },
        reducerEffects
      )
      if (next !== previous) {
        storeRef.current.connections = next
        if (process.env.NODE_ENV === "test") {
          publishedConnectionMapsCount += 1
        }
        for (const effect of reducerEffects) effect()
        refreshAttention()
        for (const connFrame of frame.connections) {
          const folded = next.get(connFrame.contextKey)?.cancelledTurn
          if (
            !folded ||
            folded === previous.get(connFrame.contextKey)?.cancelledTurn
          ) {
            continue
          }
          const closesTool = connFrame.rawEvents.some(
            (event) =>
              event.type === "tool_call_update" &&
              toolStatusTerminal(event.status)
          )
          if (!closesTool) continue
          const conn = next.get(connFrame.contextKey)
          const conversationId = conn?.sessionId
            ? getConversationIdByExternalIdFromStore(conn.sessionId)
            : null
          if (conversationId == null) continue
          useConversationRuntimeStore
            .getState()
            .actions.applyCancelledTurnReports(conversationId, folded)
        }
        // Event frames are where a live `available_commands` lands: file a
        // newly advertised list under the connection's OWN agent and cwd
        // (see `rememberCommands` in `dispatch` for the non-frame path).
        const filed = new Set<unknown>()
        for (const { contextKey } of prepared.connections) {
          const conn = next.get(contextKey)
          const commands = conn?.availableCommands
          if (!conn || !commands || filed.has(commands)) continue
          if (commands === previous.get(contextKey)?.availableCommands) continue
          filed.add(commands)
          rememberAdvertisedCommands(conn.agentType, conn.workingDir, commands)
        }
      }
      streamingPerfRecorder.markConnectionFrameCommitted(
        frame.deliveryIds,
        prepared.changedConnections.length,
        next !== previous
      )
      if (streamingPerfRecorder.isActive()) {
        // Only the fixture target connection — never all connections.
        // Count seq-accepted rawEvents (pre-compaction); text hash is taken
        // from final canonical liveMessage after quiet, not raw deltas here.
        const targetId = streamingPerfRecorder.getTargetConnectionId()
        let accepted = 0
        let firstSeq = 0
        let lastSeq = 0
        for (const connFrame of frame.connections) {
          if (targetId && connFrame.connectionId !== targetId) continue
          accepted += connFrame.rawEvents.length
          for (const event of connFrame.rawEvents) {
            if (firstSeq === 0 || event.seq < firstSeq) firstSeq = event.seq
            if (event.seq > lastSeq) lastSeq = event.seq
          }
        }
        if (accepted > 0) {
          streamingPerfRecorder.markFrontendEventsAccepted(accepted)
          if (lastSeq > 0) {
            streamingPerfRecorder.noteFrontendSeqRange(firstSeq, lastSeq)
          }
        }
      }

      const lastStepIndexByContext = new Map<string, number>()
      for (let index = 0; index < prepared.connectionSteps.length; index += 1) {
        lastStepIndexByContext.set(
          prepared.connectionSteps[index]!.contextKey,
          index
        )
      }
      for (
        let stepIndex = 0;
        stepIndex < prepared.connectionSteps.length;
        stepIndex += 1
      ) {
        const step = prepared.connectionSteps[stepIndex]!
        const { contextKey, previousConnection, connectionFrame } = step
        // prepareEventFrame previews reducer state to expose intermediate turn
        // boundaries. Its final prompting transition has a preview UUID; use
        // the already-published reducer object for the last step so runtime and
        // connection state retain exact LiveMessage identity across frames.
        const nextConnection =
          lastStepIndexByContext.get(contextKey) === stepIndex
            ? (next.get(contextKey) ?? step.nextConnection)
            : step.nextConnection
        const finalLiveMessage = nextConnection.liveMessage
        const traceSinkKeys = [contextKey, ...aliasKeysFor(contextKey)]
        const traceSink = traceSinkKeys
          .flatMap((key) => [...(liveSinksRef.current.get(key) ?? [])])
          .find((sinks) => sinks != null)
        const traceCommittedAt = performance.now()
        for (const milestone of turnTraceFrameMilestones(
          previousConnection,
          nextConnection,
          connectionFrame
        )) {
          const receivedAt = milestone.event.received_at ?? traceCommittedAt
          const conversationId =
            traceSink?.runtimeConversationId ?? nextConnection.conversationId
          const clientMessageId =
            nextConnection.pendingUserMessage?.messageId ??
            previousConnection.pendingUserMessage?.messageId
          recordFrontendTurnTrace({
            phase: milestone.phase,
            contextKey,
            connectionId: connectionFrame.connectionId,
            ...(conversationId != null ? { conversationId } : {}),
            ...(clientMessageId ? { clientMessageId } : {}),
            ...(finalLiveMessage ? { liveMessageId: finalLiveMessage.id } : {}),
            eventSeq: milestone.event.seq,
            receivedAtMs: receivedAt,
            elapsedMs: Math.max(0, traceCommittedAt - receivedAt),
            sinkRegistered: traceSink != null,
          })
        }
        const checkpointRuntimeConversationIds =
          step.checkpointRuntimeConversationIds == null
            ? undefined
            : new Set(step.checkpointRuntimeConversationIds)
        const hasCompletion = connectionFrame.applyEvents.some(
          (event) => event.type === "turn_complete"
        )
        const rejectedBoundaryRuntimeConversationIds =
          hasCompletion || checkpointRuntimeConversationIds != null
            ? new Set<number>()
            : undefined
        const sharedSession =
          previousConnection.sharedSession ?? nextConnection.sharedSession
        let dispatchedMessageId: string | null = null
        let checkpointUserMessage =
          checkpointRuntimeConversationIds == null
            ? null
            : previousConnection.pendingUserMessage
        if (sharedSession || checkpointRuntimeConversationIds) {
          for (const event of connectionFrame.applyEvents) {
            if (
              checkpointRuntimeConversationIds &&
              event.type === "user_message"
            ) {
              checkpointUserMessage = {
                messageId: event.message_id,
                blocks: event.blocks,
              }
            }
            if (
              sharedSession &&
              event.type === "prompt_dispatch_started" &&
              event.generation === sharedSession.generation
            ) {
              dispatchedMessageId = event.turn.client_message_id
            }
          }
        }
        if (dispatchedMessageId) {
          for (const [
            runtimeConversationId,
            runtime,
          ] of useConversationRuntimeStore.getState().byConversationId) {
            const mappedToConnection =
              (nextConnection.sessionId != null &&
                runtime.externalId === nextConnection.sessionId) ||
              (nextConnection.conversationId != null &&
                (runtime.conversationId === nextConnection.conversationId ||
                  runtime.dbConversationId === nextConnection.conversationId))
            if (!mappedToConnection) continue
            const queuedTurn = runtime.optimisticTurns.find(
              (turn) =>
                turn.id === dispatchedMessageId &&
                runtime.queuedOptimisticTurnIds?.includes(turn.id)
            )
            if (!queuedTurn) continue
            useConversationRuntimeStore
              .getState()
              .actions.appendOptimisticTurn(
                runtimeConversationId,
                queuedTurn,
                queuedTurn.id
              )
          }
        }
        const completion = selectFinalFrameCompletion(
          connectionFrame.applyEvents,
          sharedSession
        )
        const admittedRuntimeConversationIds = new Set(
          step.completionRuntimeConversationIds ?? []
        )
        const terminalDeliveryIsAuthoritative =
          completion != null &&
          hasAuthoritativeTerminalDelivery(
            connectionFrame,
            completion.turnComplete.seq
          )
        const completionMessageId =
          completion?.userMessage?.message_id ??
          completion?.expectedSharedUserMessageId ??
          previousConnection.pendingUserMessage?.messageId ??
          null
        const completionRuntimeConversationIds =
          completion == null
            ? undefined
            : new Set(
                [...admittedRuntimeConversationIds].filter(
                  (runtimeConversationId) => {
                    if (terminalDeliveryIsAuthoritative) return true
                    const runtime = useConversationRuntimeStore
                      .getState()
                      .byConversationId.get(runtimeConversationId)
                    if (!runtime) return false
                    if (
                      finalLiveMessage != null &&
                      liveMessageOwnsSameTurn(
                        runtime.liveMessage,
                        finalLiveMessage
                      )
                    ) {
                      return true
                    }
                    if (
                      completion.turnComplete.termination_source ===
                        "user_stop" &&
                      hasCurrentUserStopTurnOwnership(
                        runtimeConversationId,
                        completionMessageId
                      )
                    ) {
                      return true
                    }
                    if (completionMessageId == null) return false
                    const queuedIds = new Set(
                      runtime.queuedOptimisticTurnIds ?? []
                    )
                    return runtime.optimisticTurns.some(
                      (turn) =>
                        turn.id === completionMessageId &&
                        !queuedIds.has(turn.id)
                    )
                  }
                )
              )
        const boundaryRuntimeConversationIds =
          completionRuntimeConversationIds ?? checkpointRuntimeConversationIds
        if (
          completion?.userMessage &&
          (!sharedSession ||
            completion.userMessage.message_id ===
              completion.expectedSharedUserMessageId)
        ) {
          const userTurn = buildUserTurnFromMessageBlocks(
            completion.userMessage.message_id,
            completion.userMessage.blocks
          )
          for (const runtimeConversationId of completionRuntimeConversationIds ??
            []) {
            const runtime = useConversationRuntimeStore
              .getState()
              .byConversationId.get(runtimeConversationId)
            if (!runtime) continue
            useConversationRuntimeStore
              .getState()
              .actions.appendViewerUserTurn(
                runtimeConversationId,
                userTurn,
                completion.turnComplete.termination_source === "user_stop"
                  ? { preserveCancelOwnership: true }
                  : undefined
              )
          }
        }

        const sinkKeys = [contextKey, ...aliasKeysFor(contextKey)]
        mirrorLiveMessageForCanonical(
          contextKey,
          previousConnection,
          nextConnection,
          connectionFrame.deliveryIds,
          connectionFrame,
          step.liveMessageIsLive,
          boundaryRuntimeConversationIds,
          rejectedBoundaryRuntimeConversationIds
        )

        if (checkpointRuntimeConversationIds && finalLiveMessage) {
          const checkpointUserTurn =
            checkpointUserMessage &&
            (!sharedSession ||
              checkpointUserMessage.messageId ===
                (dispatchedMessageId ??
                  sharedSession.activeTurn?.clientMessageId ??
                  null))
              ? buildUserTurnFromMessageBlocks(
                  checkpointUserMessage.messageId,
                  checkpointUserMessage.blocks
                )
              : null
          const runtimeState = useConversationRuntimeStore.getState()
          for (const runtimeConversationId of checkpointRuntimeConversationIds) {
            if (
              rejectedBoundaryRuntimeConversationIds?.has(runtimeConversationId)
            ) {
              continue
            }
            const runtime = runtimeState.byConversationId.get(
              runtimeConversationId
            )
            if (!runtime) {
              continue
            }
            if (
              !liveMessageOwnsSameTurn(runtime.liveMessage, finalLiveMessage)
            ) {
              continue
            }
            const checkpointSource = runtime.liveMessage
              ? adoptLiveMessageIdentity(runtime.liveMessage, finalLiveMessage)
              : finalLiveMessage
            if (
              liveStageAlreadyInRuntime(
                runtime,
                runtimeConversationId,
                checkpointSource
              )
            ) {
              for (const key of sinkKeys) {
                for (const sinks of liveSinksRef.current.get(key) ?? []) {
                  if (sinks.runtimeConversationId === runtimeConversationId) {
                    sinks.transcript?.clear(checkpointSource.id)
                  }
                }
              }
              useConversationRuntimeStore
                .getState()
                .actions.setLiveMessage(runtimeConversationId, null, true)
              continue
            }
            if (checkpointUserTurn) {
              runtimeState.actions.appendViewerUserTurn(
                runtimeConversationId,
                checkpointUserTurn
              )
            }
            completeLiveTranscriptTurn(runtimeConversationId, checkpointSource)
          }
        }

        if (!completion) continue
        if (!finalLiveMessage) continue
        const runtimeConversationIds = new Set(
          [...(completionRuntimeConversationIds ?? [])].filter(
            (conversationId) =>
              !rejectedBoundaryRuntimeConversationIds?.has(conversationId)
          )
        )
        const hasRegisteredLiveSink = sinkKeys.some((key) =>
          liveSinksRef.current.has(key)
        )
        if (
          terminalDeliveryIsAuthoritative &&
          runtimeConversationIds.size === 0 &&
          !hasRegisteredLiveSink
        ) {
          const fallbackId = resolveCompletionRuntimeConversationId(
            nextConnection,
            completion.turnComplete.session_id
          )
          if (fallbackId != null) runtimeConversationIds.add(fallbackId)
        }

        for (const runtimeConversationId of runtimeConversationIds) {
          const hasSinkForRuntime = sinkKeys.some((key) => {
            return [...(liveSinksRef.current.get(key) ?? [])].some(
              (sinks) =>
                sinks.runtimeConversationId == null ||
                sinks.runtimeConversationId === runtimeConversationId
            )
          })
          if (
            hasSinkForRuntime ||
            !completionRuntimeConversationIds?.has(runtimeConversationId)
          ) {
            continue
          }
          const runtime = useConversationRuntimeStore
            .getState()
            .byConversationId.get(runtimeConversationId)
          if (!runtime || runtime.liveMessage != null) continue
          useConversationRuntimeStore
            .getState()
            .actions.setLiveMessage(
              runtimeConversationId,
              finalLiveMessage,
              step.liveMessageIsLive ?? nextConnection.status === "prompting",
              connectionFrame.deliveryIds
            )
        }

        if (completionMessageId) {
          for (const runtimeConversationId of runtimeConversationIds) {
            const runtime = useConversationRuntimeStore
              .getState()
              .byConversationId.get(runtimeConversationId)
            if (!runtime) continue
            const queuedIds = new Set(runtime.queuedOptimisticTurnIds ?? [])
            for (const turn of runtime.optimisticTurns) {
              if (turn.id === completionMessageId || queuedIds.has(turn.id)) {
                continue
              }
              useConversationRuntimeStore
                .getState()
                .actions.appendOptimisticTurn(
                  runtimeConversationId,
                  turn,
                  turn.id,
                  { queuePending: true }
                )
            }
          }
        }

        const completionOwnerRuntimeConversationIds = new Set<number>()
        const runtimeState = useConversationRuntimeStore.getState()
        for (const runtimeConversationId of runtimeConversationIds) {
          const runtime = runtimeState.byConversationId.get(
            runtimeConversationId
          )
          if (!runtime) continue
          const queuedIds = new Set(runtime.queuedOptimisticTurnIds ?? [])
          const hasInFlightOptimistic = runtime.optimisticTurns.some(
            (turn) => !queuedIds.has(turn.id)
          )
          const ownsCompletedTurn = runtime.liveMessage
            ? liveMessageOwnsSameTurn(runtime.liveMessage, finalLiveMessage)
            : runtime.syncState === "awaiting_persist" || hasInFlightOptimistic
          if (!ownsCompletedTurn) continue
          completionOwnerRuntimeConversationIds.add(runtimeConversationId)
        }
        if (terminalDeliveryIsAuthoritative) {
          const markerRuntimeConversationIds = new Set<number>()
          for (const runtimeConversationId of completionOwnerRuntimeConversationIds) {
            const runtime = runtimeState.byConversationId.get(
              runtimeConversationId
            )!
            markerRuntimeConversationIds.add(runtimeConversationId)
            const dbConversationId = runtime.dbConversationId
            if (
              dbConversationId != null &&
              (dbConversationId === runtimeConversationId ||
                !runtimeState.byConversationId.has(dbConversationId) ||
                completionOwnerRuntimeConversationIds.has(dbConversationId))
            ) {
              markerRuntimeConversationIds.add(dbConversationId)
            }
          }
          if (
            markerRuntimeConversationIds.size === 0 &&
            !hasRegisteredLiveSink &&
            resolveKnownConnectionSessionId(nextConnection) ===
              completion.turnComplete.session_id &&
            nextConnection.conversationId != null &&
            runtimeState.conversationIdByExternalId.get(
              completion.turnComplete.session_id
            ) == null
          ) {
            markerRuntimeConversationIds.add(nextConnection.conversationId)
          }
          if (markerRuntimeConversationIds.size > 0) {
            reduceSingleAction(
              next,
              {
                type: "TURN_COMPLETION_ACCEPTED",
                contextKey,
                messageId: finalLiveMessage.id,
                runtimeConversationIds: [...markerRuntimeConversationIds].sort(
                  (a, b) => a - b
                ),
              },
              true
            )
          }
        }

        if (completion.turnComplete.termination_source === "user_stop") {
          acceptUserStopTurnComplete({
            sessionId: completion.turnComplete.session_id,
            connectionId: completion.turnComplete.connection_id,
            completionSeq: completion.turnComplete.seq,
            stopReason: completion.turnComplete.stop_reason,
            terminationSource: "user_stop",
            providerTurnId: completion.turnComplete.provider_turn_id ?? null,
            snapshotConversationId: nextConnection.conversationId ?? null,
            runtimeConversationIds: [...completionOwnerRuntimeConversationIds],
            finalLiveMessage,
          })
          for (const runtimeConversationId of completionOwnerRuntimeConversationIds) {
            const runtime = useConversationRuntimeStore
              .getState()
              .byConversationId.get(runtimeConversationId)
            if (runtime?.pendingCleanup) {
              useConversationRuntimeStore
                .getState()
                .actions.removeConversation(runtimeConversationId)
            }
          }
          continue
        }

        for (const runtimeConversationId of completionOwnerRuntimeConversationIds) {
          const runtime = useConversationRuntimeStore
            .getState()
            .byConversationId.get(runtimeConversationId)
          if (!runtime) continue

          const completionSource = runtime.liveMessage
            ? adoptLiveMessageIdentity(runtime.liveMessage, finalLiveMessage)
            : finalLiveMessage
          completeLiveTranscriptTurn(runtimeConversationId, completionSource)
          const completedRuntime = useConversationRuntimeStore
            .getState()
            .byConversationId.get(runtimeConversationId)
          if (completedRuntime?.pendingCleanup) {
            useConversationRuntimeStore
              .getState()
              .actions.removeConversation(runtimeConversationId)
          }
        }
      }
      for (const effect of prepared.afterCommit) effect()
      for (const step of prepared.connectionSteps) {
        if (
          shouldSettleIdleLiveRuntimes(
            step.previousConnection,
            step.nextConnection
          )
        ) {
          settleIdleLiveRuntimes(step.nextConnection)
        }
      }
      for (const connection of prepared.renderChangedConnections) {
        notifyConnectionKeys(connection.contextKey)
      }
      const byConnection = new Map(
        frame.connections.map((part) => [part.connectionId, part])
      )
      // Seq of a turn_complete `admitTurnComplete` accepted. A refusal never
      // reaches the reducer, so it is absent here.
      const admittedTurnCompletes = new Set<string>()
      for (const step of prepared.connectionSteps) {
        if (step.completionRuntimeConversationIds == null) continue
        admittedTurnCompletes.add(
          `${step.connectionFrame.connectionId}:${step.connectionFrame.highestSeq}`
        )
      }
      const failureShadows = new Map<string, SessionFailureRecord[]>()
      for (const event of frame.rawEventsInDeliveryOrder) {
        notifyRawSubscribers(event)
        applyAcceptedEventEffectsRef.current(
          event,
          byConnection,
          previous,
          next,
          failureShadows,
          admittedTurnCompletes
        )
      }
      // Desktop path has no EventStream onDetached: broker exit arrives as
      // status_changed(disconnected). Fire the same one-shot handoff re-entry
      // used by attach-stream connection_gone (idempotent if both fire).
      for (const event of frame.rawEventsInDeliveryOrder) {
        if (
          event.type === "status_changed" &&
          event.status === "disconnected"
        ) {
          fireHandoffWatchersForRemoved(event.connection_id)
        }
      }
    },
    [
      getPrepareEnv,
      aliasKeysFor,
      mirrorLiveMessageForCanonical,
      notifyConnectionKeys,
      notifyRawSubscribers,
    ]
  )

  /**
   * Publish (or retire) the in-flight-`connect()` marker for a key and wake its
   * subscribers. Rides the SAME per-key listener set as the connections map, so
   * a surface watching one key observes the pending → entry handover as one
   * continuous stream rather than two stores it has to reconcile.
   */
  const setConnectPending = useCallback(
    (key: string, info: ConnectPendingInfo | null) => {
      const { connectPending } = storeRef.current
      if (info === null) {
        if (!connectPending.delete(key)) return
      } else {
        connectPending.set(key, info)
      }
      notifyKeyListeners(key)
    },
    [notifyKeyListeners]
  )

  /** Publish (or retire) why the last `connect()` for a key failed — see
   *  `ConnectErrorInfo`. Same per-key listener set as `setConnectPending`.
   *  Retiring one (a new attempt starting, the surface letting go) also takes
   *  its notification's toast off the screen: it no longer says what is true,
   *  and its Retry would act on nothing. */
  const setConnectError = useCallback(
    (key: string, info: ConnectErrorInfo | null) => {
      const { connectErrors } = storeRef.current
      if (info === null) {
        if (!connectErrors.delete(key)) return
        dismissNotification(connectErrorNotificationKey(key))
      } else {
        connectErrors.set(key, info)
      }
      notifyKeyListeners(key)
    },
    [notifyKeyListeners]
  )

  /**
   * Tell the user a `connect()` failed — the notification that goes with
   * `setConnectError` (which the connection-status heart shows). "Open Agents
   * settings" when the fix lives there; "Retry" re-runs the connect, on the
   * toast only, and only while this failure is still the key's latest — the
   * surface closing or a newer attempt starting retires it, and a retry then
   * would spawn an agent for a tab that is gone, or race the attempt running.
   */
  const notifyConnectError = useCallback(
    (contextKey: string, info: ConnectErrorInfo) => {
      const actions: NotifyAction[] = []
      if (info.opensAgentSettings) {
        actions.push({
          label: t("actions.openAgentsSettings"),
          onClick: () => {
            openSettingsWindow("agents", { agentType: info.agentType }).catch(
              (err) => {
                console.error("[AcpConnections] open agent settings:", err)
              }
            )
          },
        })
      }
      actions.push({
        label: t("actions.retry"),
        onClick: () => {
          if (storeRef.current.connectErrors.get(contextKey) !== info) return
          void reconnectRef.current?.(contextKey).catch(() => {
            // A failed retry publishes (and notifies) its own failure.
          })
        },
        toastOnly: true,
      })
      notify({
        level: "error",
        key: connectErrorNotificationKey(contextKey),
        title: info.title,
        description: info.detail,
        actions,
      })
    },
    [t]
  )

  /**
   * The "Trust folder" of Cursor's trust refusal
   * (`cursor_workspace_trust_required`): the user's explicit decision, and the
   * only way codeg trusts a folder for Cursor — it writes the marker Cursor's
   * own interactive prompt writes.
   *
   * Then the session is opened again, the way the connect failure's Retry does
   * it, but only while the surface is still where the refusal left it: holding
   * the refused connection, ended — or, once the backend has collected that
   * connection (`connection_gone` removes the entry), still open with no
   * connect made since the refused one. A surface that closed, or that has
   * since moved on to another connection or request, must not be restarted
   * by a late click.
   * Otherwise the user is told to send their message again.
   */
  const trustCursorFolder = useCallback(
    async ({
      contextKey,
      connectionId,
      attempt,
      refused,
      refusalKey,
      path,
      agentLabel,
    }: {
      contextKey: string
      /** The refused connection, when the surface held one. */
      connectionId: string | undefined
      /** The surface's `connect()` count when the refusal arrived. */
      attempt: number | undefined
      /**
       * The refused connection's agent and folder. The count alone can be a
       * newer request's — the surface may have switched agents while this one
       * was still opening — so the request a reopen would make must also be
       * for what was refused.
       */
      refused: { agentType: AgentType; workingDir: string | null } | undefined
      /** The refusal's notification, taken down once the folder is trusted. */
      refusalKey: string
      path: string
      agentLabel: string
    }) => {
      const key = `cursor-trust:${path}`
      try {
        await acpCursorTrustWorkspace(path)
      } catch (err) {
        notify({
          level: "error",
          key,
          title: t("cursorTrust.failed", { path }),
          description: err instanceof Error ? err.message : String(err),
        })
        return
      }
      dismissNotification(refusalKey)
      // Whichever way the surface holds it, it must still be waiting on the
      // refused request: nothing connecting, no connect since, and the
      // request a reopen would make is for the refused agent and folder.
      const remembered = lastConnectParamsRef.current.get(contextKey)
      const sameRequest =
        !connectingKeysRef.current.has(contextKey) &&
        attempt !== undefined &&
        connectAttemptsRef.current.get(contextKey) === attempt &&
        refused !== undefined &&
        remembered?.agentType === refused.agentType &&
        (remembered.workingDir ?? null) === refused.workingDir
      const conn = storeRef.current.connections.get(contextKey)
      const reopen =
        sameRequest &&
        (conn
          ? connectionId !== undefined &&
            conn.connectionId === connectionId &&
            (conn.status === "error" || conn.status === "disconnected")
          : heldOpenKeys().has(contextKey))
      notify({
        level: "info",
        key,
        title: t("cursorTrust.trusted", { agent: agentLabel, path }),
        description: reopen
          ? t("cursorTrust.reconnecting", { agent: agentLabel })
          : t("cursorTrust.sendAgain"),
      })
      if (reopen) {
        void reconnectRef.current?.(contextKey).catch(() => {
          // A failed reconnect publishes (and notifies) its own failure.
        })
      }
    },
    [heldOpenKeys, t]
  )

  // ── Dispatch (replaces useReducer dispatch) ──

  /**
   * Drop ONE connection's queued deltas and its window, without dispatching.
   *
   * Declared here rather than beside the other streaming helpers because
   * `dispatch` below calls it and needs it in scope; it touches only the two
   * refs, so there is no cycle.
   */
  const discardStreamingKey = useCallback((contextKey: string) => {
    const timer = flushTimersRef.current.get(contextKey)
    if (timer !== undefined) {
      clearTimeout(timer)
      flushTimersRef.current.delete(contextKey)
    }
    streamingQueuesRef.current.delete(contextKey)
  }, [])

  /** The same, for every connection at once. */
  const discardStreamingQueues = useCallback(() => {
    for (const timer of flushTimersRef.current.values()) clearTimeout(timer)
    flushTimersRef.current.clear()
    streamingQueuesRef.current.clear()
  }, [])

  const dispatch = useCallback(
    (action: Action) => {
      if (action.type === "APPLY_EVENT_FRAME") {
        // Frame commits go through commitEventFrame (publish order).
        return
      }
      const prev = storeRef.current.connections
      const reducerEffects: ReducerEffect[] = []
      const next = connectionsReducer(prev, action, reducerEffects)
      if (next === prev) return // no change

      if (
        action.type === "EVENT_APPLIED" ||
        action.type === "GENERATION_CLOCK_START"
      ) {
        // Internal seq-dedup cursor and generation clock only (`useConnection`
        // already ignores `lastAppliedSeq`): neither deletes keys, touches
        // attention, or changes a rendered snapshot. Skip the prev-key scan,
        // the attention walk and the per-token subscriber fan-out.
        storeRef.current.connections = next
        return
      }

      // "No entry, no queue." A removed key must not leave deltas armed behind
      // it: they land up to `STREAM_FLUSH_MAX_MS` later, and context keys are
      // REUSED — the same `conv-<id>-<agent>-<folder>` string is handed to the
      // next connection that opens on that tab — so a late batch does not
      // merely waste a dispatch, it can append a dead turn's prose to a live
      // one.
      //
      // Read off the reducer's OWN result rather than from a list of removal
      // actions, so the rule is exactly "the entry is gone" and cannot drift
      // from what the reducer decided. It also declines where the reducer
      // declines — a rekey onto an occupied key is rejected, and discarding
      // for a connection that is still there and still talking would lose its
      // trailing prose.
      //
      // What IS enumerated is the two hot paths, so that the list fails safe:
      // forget to add a case here and the cost is a walk over the open
      // connections, not a stray window. Listing the removals instead reads
      // cheaper and fails the other way — that is how `DELEGATION_CHILD_DETACH`
      // went uncovered, and a size check alone would miss the next action
      // shaped like `REKEY_CONNECTION`, which removes a key and adds another.
      //
      // Discard rather than flush: a flush would re-enter `dispatch`, and
      // there is no one left to render the result. Callers that DO want the
      // deltas landed first call `flushStreamingQueue(key)` before removing —
      // `connect()`'s orphan rescue is the one that does, ahead of its rekey.
      if (
        action.type !== "STREAM_BATCH" &&
        action.type !== "BATCH_TOOL_CALL_UPDATES"
      ) {
        for (const key of prev.keys()) {
          if (!next.has(key)) discardStreamingKey(key)
        }
      }

      storeRef.current.connections = next
      if (process.env.NODE_ENV === "test") {
        publishedConnectionMapsCount += 1
      }
      for (const effect of reducerEffects) effect()

      // Fold the new state into the attention index. A streaming batch moves
      // no prompt (the deltas touch prose, not the cards), so the two hot paths
      // skip the walk; every other accepted action may have added, moved or
      // cleared one.
      if (
        action.type !== "STREAM_BATCH" &&
        action.type !== "BATCH_TOOL_CALL_UPDATES"
      ) {
        refreshAttention()
      }

      // Mirror a changed liveMessage into the runtime store OUTSIDE React, so
      // the keep-alive conversation panel no longer has to re-render per
      // streaming token just to run a mirror effect. Fires only when the
      // reference actually changed and a sink is registered for the key; writes
      // non-null values (turn-end clearing is owned by COMPLETE_TURN, unmount by
      // removeConversation). `isLive = status === "prompting"`.
      //
      // Ordering: mirror BEFORE notifying the connection's key listeners, so the
      // runtime store is updated before React observes the connection change —
      // the panel and the runtime-store-driven message list then re-render off a
      // consistent snapshot (not relying on React batching to reconcile the two).
      const mirrorLiveMessage = (key: string) => {
        const stateKey = observerAliasesRef.current.get(key) ?? key
        const previousConnection = prev.get(stateKey)
        const nextConnection = next.get(stateKey)
        mirrorLiveMessageForCanonical(
          stateKey,
          previousConnection,
          nextConnection,
          []
        )
        if (shouldSettleIdleLiveRuntimes(previousConnection, nextConnection)) {
          settleIdleLiveRuntimes(nextConnection)
        }
      }

      // A list the connection now advertises is also what its folder's
      // transcripts badge until the next connection there advertises (see
      // `advertised-commands-store`). Read off the reducer's result like the
      // rest of this block, so the live `available_commands` event and a
      // snapshot carrying the list are one path. Filed under the connection's
      // OWN agent and cwd, never a tab's selection, which can lag an agent
      // switch and would file one agent's commands under another.
      const rememberCommands = (key: string) => {
        const nextConn = next.get(key)
        if (!nextConn?.availableCommands) return
        if (nextConn.availableCommands === prev.get(key)?.availableCommands) {
          return
        }
        rememberAdvertisedCommands(
          nextConn.agentType,
          nextConn.workingDir,
          nextConn.availableCommands
        )
      }

      // A stopped turn's late reports (see `cancelledTurn`) settle the cards of
      // the turn the panel promoted. Only once a report in the batch closes a
      // tool call: progress folds in on its own and rides along, rather than
      // having the runtime store rebuild the turn per batch.
      const settleCancelledTurnCards = (
        key: string,
        batch: ReadonlyArray<{ contextKey: string; status: string | null }>
      ) => {
        const nextConn = next.get(key)
        const folded = nextConn?.cancelledTurn
        if (!nextConn || !folded) return
        if (folded === prev.get(key)?.cancelledTurn) return
        if (
          !batch.some(
            (item) => item.contextKey === key && toolStatusTerminal(item.status)
          )
        ) {
          return
        }
        const conversationId = nextConn.sessionId
          ? getConversationIdByExternalIdFromStore(nextConn.sessionId)
          : null
        if (conversationId == null) return
        useConversationRuntimeStore
          .getState()
          .actions.applyCancelledTurnReports(conversationId, folded)
      }

      if (action.type === "REMOVE_ALL") {
        notifyAllKeyListeners()
      } else if (action.type === "STREAM_BATCH") {
        const keys = new Set(action.actions.map((item) => item.contextKey))
        for (const key of keys) {
          mirrorLiveMessage(key)
          notifyConnectionKeys(key)
        }
      } else if (action.type === "BATCH_TOOL_CALL_UPDATES") {
        const keys = new Set(action.actions.map((item) => item.contextKey))
        for (const key of keys) {
          mirrorLiveMessage(key)
          notifyConnectionKeys(key)
          settleCancelledTurnCards(key, action.actions)
        }
      } else if (action.type === "REKEY_CONNECTION") {
        // Move sink registration with the context key; projection IDs unchanged.
        const sinks = liveSinksRef.current.get(action.fromKey)
        if (sinks) {
          liveSinksRef.current.delete(action.fromKey)
          const destination = liveSinksRef.current.get(action.toKey)
          liveSinksRef.current.set(
            action.toKey,
            new Set([...(destination ?? []), ...sinks])
          )
        }
        replayCurrentLiveMessageToSink(action.toKey)
        for (const alias of aliasKeysFor(action.toKey)) {
          replayCurrentLiveMessageToSink(alias)
        }
        notifyKeyListeners(action.fromKey)
        notifyConnectionKeys(action.toKey)
      } else {
        const key = getAffectedKey(action)
        if (key) {
          // A snapshot that takes the connection out of a turn ended a turn
          // this client did not see end: the gap was too long to replay, and
          // the events in it — the rest of the reply among them — are skipped.
          // Marked BEFORE the listeners hear of it, so the turn-end edge that
          // their re-render fires finds the mark.
          if (action.type === "HYDRATE_FROM_SNAPSHOT") {
            const before = prev.get(key)
            const after = next.get(key)
            if (before?.status === "prompting" && after?.status !== "prompting")
              noteTurnEndedUnseen(before)
          }
          mirrorLiveMessage(key)
          notifyConnectionKeys(key)
          rememberCommands(key)
        }
      }
    },
    [
      discardStreamingKey,
      notifyKeyListeners,
      notifyAllKeyListeners,
      refreshAttention,
    ]
  )

  // ── setActiveKey ──

  const setActiveKey = useCallback(
    (key: string | null) => {
      if (storeRef.current.activeKey === key) return
      storeRef.current.activeKey = key
      notifyActiveKeyListeners()
    },
    [notifyActiveKeyListeners]
  )

  const releaseActiveKey = useCallback(
    (key: string) => {
      if (storeRef.current.activeKey !== key) return
      storeRef.current.activeKey = null
      notifyActiveKeyListeners()
    },
    [notifyActiveKeyListeners]
  )

  // ── Store API (stable object — never recreated) ──

  const storeApi = useMemo<ConnectionStoreApi>(() => {
    return {
      getConnection(key: string) {
        const canonical = observerAliasesRef.current.get(key) ?? key
        return storeRef.current.connections.get(canonical)
      },
      getConnectPending(key: string) {
        return storeRef.current.connectPending.get(key)
      },
      getConnectError(key: string) {
        return storeRef.current.connectErrors.get(key)
      },
      getActiveKey() {
        return storeRef.current.activeKey
      },
      subscribeKey(key: string, cb: () => void) {
        const { keyListeners } = storeRef.current
        let set = keyListeners.get(key)
        if (!set) {
          set = new Set()
          keyListeners.set(key, set)
        }
        set.add(cb)
        return () => {
          set!.delete(cb)
          if (set!.size === 0) keyListeners.delete(key)
        }
      },
      subscribeActiveKey(cb: () => void) {
        storeRef.current.activeKeyListeners.add(cb)
        return () => {
          storeRef.current.activeKeyListeners.delete(cb)
        }
      },
      getAttention() {
        return storeRef.current.attention
      },
      subscribeAttention(cb: () => void) {
        const { attentionListeners } = storeRef.current
        attentionListeners.add(cb)
        return () => {
          attentionListeners.delete(cb)
        }
      },
    }
  }, [])

  const touchActivity = useCallback((contextKey: string) => {
    // Alias focus is a UI event, not an ACP keepalive/health event.
    if (observerAliasesRef.current.has(contextKey)) return
    lastActivityRef.current.set(contextKey, Date.now())
  }, [])

  const registerOpenTabKeys = useCallback((keys: Set<string>) => {
    openTabKeysRef.current = keys
  }, [])

  const registerLiveSinks = useCallback(
    (contextKey: string, sinks: ConnectionLiveSinks) => {
      const registration = { ...sinks }
      let registrations = liveSinksRef.current.get(contextKey)
      if (!registrations) {
        registrations = new Set()
        liveSinksRef.current.set(contextKey, registrations)
      }
      registrations.add(registration)
      replayLiveMessageToSink(contextKey, registration)
      return () => {
        for (const [key, current] of liveSinksRef.current) {
          if (current.delete(registration) && current.size === 0) {
            liveSinksRef.current.delete(key)
          }
        }
      }
    },
    [replayLiveMessageToSink]
  )

  const registerLiveSurfaceKeys = useCallback(
    (source: string, keys: Set<string>) => {
      if (keys.size === 0) extraLiveKeysRef.current.delete(source)
      else extraLiveKeysRef.current.set(source, keys)
    },
    []
  )

  const registerLiveMessageSink = useCallback(
    (contextKey: string, sink: LiveMessageSink) => {
      return registerLiveSinks(contextKey, { canonical: sink })
    },
    [registerLiveSinks]
  )

  const clearAcpLoadError = useCallback(
    (contextKey: string) => {
      dispatch({
        type: "CLEAR_ACP_LOAD_ERROR",
        contextKey: canonicalKey(contextKey),
      })
    },
    [canonicalKey, dispatch]
  )

  const settleListenerWaiters = useCallback(
    (outcome: "ready" | "failed" | "cancelled", error?: Error) => {
      if (outcome === "ready") {
        listenerPhaseRef.current = "ready"
        listenerInitErrorRef.current = null
      } else if (outcome === "failed") {
        listenerPhaseRef.current = "failed"
        listenerInitErrorRef.current =
          error ?? new Error("Desktop ACP event listener failed")
      } else {
        listenerPhaseRef.current = "cancelled"
        listenerInitErrorRef.current =
          error ?? new Error("Desktop ACP event listener was cancelled")
      }
      const waiters = listenerReadyWaitersRef.current
      listenerReadyWaitersRef.current = []
      if (outcome === "ready") {
        for (const w of waiters) w.resolve()
      } else {
        const err =
          listenerInitErrorRef.current ??
          new Error("Desktop ACP event listener unavailable")
        for (const w of waiters) w.reject(err)
      }
    },
    []
  )

  /**
   * Drain ONE connection's coalesced deltas into a single `STREAM_BATCH`.
   *
   * Scheduling is PER CONNECTION. The queue and its window used to be global,
   * so the window a batch waited in was whichever connection's delta happened
   * to arm the timer. Harmless while that window was a flat 16 ms; once
   * `streamFlushDelayMs` sizes it from what is being re-rendered, a long reply
   * in one conversation held every OTHER conversation's deltas for up to
   * `STREAM_FLUSH_MAX_MS` — including a background conversation with no panel
   * mounted, which costs nothing to flush and so bought nothing by waiting.
   * Codeg runs several agents at once by design, so that is the normal case,
   * not a corner of one.
   *
   * Connections are independent — own wire, own seq cursor, own
   * `ConnectionState` — so there is nothing to coordinate between them, and
   * per-key ordering is what the reducer and the out-of-turn guards already
   * reason about. Nothing wants "flush everything": teardown discards instead
   * (`discardStreamingQueues`), because a batch dispatched into a key that is
   * being removed is at best wasted and at worst lands on its successor.
   */
  const flushStreamingQueue = useCallback(
    (contextKey: string) => {
      // CANCEL the pending window, don't just forget it. Most callers are
      // event handlers flushing out of turn (a tool card, a permission prompt,
      // a usage update), and a timer that is only dropped from the map still
      // fires: it releases whatever the NEXT window had queued, early, and
      // takes that window's entry with it, so the delta after it arms a third
      // timer. One stray timer per out-of-turn flush, each halving the
      // cadence — which is how a widened window (`streamFlushDelayMs`) decays
      // back to a flat frame over exactly the long turns it exists for.
      const timer = flushTimersRef.current.get(contextKey)
      if (timer !== undefined) {
        clearTimeout(timer)
        flushTimersRef.current.delete(contextKey)
      }
      const queued = streamingQueuesRef.current.get(contextKey)
      if (queued === undefined) return
      streamingQueuesRef.current.delete(contextKey)
      if (queued.length === 0) return

      // Merge adjacent deltas (arrival order preserved), reducing reducer work
      // and string copies under high-frequency streams. Same-type AND same
      // subagent attribution: within one flush window, main-thread and
      // parented deltas (or two different subagents') must not concatenate —
      // this pre-coalescing runs BEFORE the reducer's attribution-aware merge
      // and would otherwise defeat it.
      const compacted: StreamingAction[] = []
      for (const action of queued) {
        const last = compacted[compacted.length - 1]
        if (
          last &&
          last.type === action.type &&
          last.parentToolUseId === action.parentToolUseId
        ) {
          last.text += action.text
        } else {
          compacted.push({ ...action })
        }
      }

      dispatch({ type: "STREAM_BATCH", actions: compacted })
    },
    [dispatch]
  )

  const enqueueStreamingAction = useCallback(
    (action: StreamingAction) => {
      const { contextKey } = action
      let queue = streamingQueuesRef.current.get(contextKey)
      if (queue === undefined) {
        queue = []
        streamingQueuesRef.current.set(contextKey, queue)
      }
      queue.push(action)
      if (queue.length >= STREAM_QUEUE_CAP) {
        // Cap reached — `flushStreamingQueue` clears the pending window itself.
        flushStreamingQueue(contextKey)
        return
      }
      if (!flushTimersRef.current.has(contextKey)) {
        // Size the window from what this batch will re-render, read as of the
        // last batch — so it costs one map lookup plus a walk over the live
        // turn's blocks, and a fresh turn (empty live message) is back to a
        // single frame. See `liveRerenderChars` and `streamFlushDelayMs`.
        const delay = streamFlushDelayMs(
          liveRerenderChars(
            storeRef.current.connections.get(contextKey)?.liveMessage?.content
          )
        )
        flushTimersRef.current.set(
          contextKey,
          setTimeout(() => flushStreamingQueue(contextKey), delay)
        )
      }
    },
    [flushStreamingQueue]
  )

  const registerSessionFailureActions = useCallback(
    (contextKey: string, handler: (action: SessionFailureAction) => void) => {
      const handlers = sessionFailureActionsRef.current
      handlers.set(contextKey, handler)
      return () => {
        if (handlers.get(contextKey) === handler) handlers.delete(contextKey)
      }
    },
    []
  )

  /** The mounted view answering `connectionId`'s failure buttons, if any.
   *  Matched by connection rather than by the key a notification was raised
   *  under: one connection can feed several surfaces, and only the owner's
   *  view registers. */
  const sessionFailureHandlerFor = useCallback((connectionId: string) => {
    for (const [key, handler] of sessionFailureActionsRef.current) {
      if (
        storeRef.current.connections.get(key)?.connectionId === connectionId
      ) {
        return handler
      }
    }
    return null
  }, [])

  /**
   * A failure record's recovery buttons, for its notification. "Sign in" opens
   * the agent's settings page and works from anywhere, the alert list
   * included. "Retry" (re-send the last prompt) and "new session" need the
   * conversation view: offered only while one is registered, looked up again
   * at click time, and kept to the toast — later, in the list, they would act
   * on whatever the conversation has become since.
   */
  const sessionFailureNotifyActions = useCallback(
    (
      connectionId: string,
      agentType: AgentType,
      record: SessionFailureRecord
    ): NotifyAction[] => {
      const actions: NotifyAction[] = []
      for (const action of knownSessionFailureActions(record)) {
        if (action === "login") {
          actions.push({
            label: tFailure("action.login"),
            onClick: () => {
              openSettingsWindow("agents", { agentType }).catch((err) => {
                console.error("[AcpConnections] open agent settings:", err)
              })
            },
          })
        } else if (sessionFailureHandlerFor(connectionId)) {
          actions.push({
            label: tFailure(
              action === "retry" ? "action.retry" : "action.newSession"
            ),
            onClick: () => sessionFailureHandlerFor(connectionId)?.(action),
            toastOnly: true,
          })
        }
      }
      return actions
    },
    [sessionFailureHandlerFor, tFailure]
  )

  /**
   * Tell a failed turn once. claude and codex report one failure twice — their
   * typed AIR record, and codeg's `turn_failed_*` verdict on the same turn —
   * in either order; the two are shown as ONE toast and ONE alert: the typed
   * account's wording and buttons, the verdict's evidence behind the alert's
   * disclosure. A verdict after the typed account only adds that evidence to
   * the latest one's alert (the toast on screen already says it better); a
   * typed account after a lone verdict takes that verdict's notification over.
   * Any OTHER record — a second failure in the same turn, a session-level one
   * while idle — is its own notification, and revisions of a record update it.
   *
   * The toast-only buttons (re-send the prompt, open a new session) act on the
   * turn that failed, so they go inert once the next prompt starts — which
   * also takes the turn's toasts off the screen (see `retireTurnFailures`).
   */
  const notifyTurnFailure = useCallback(
    (connectionId: string, part: TurnFailurePart) => {
      const states = turnFailuresRef.current
      let state = states.get(connectionId)
      if (!state) {
        state = { keys: new Set(), typedKeys: new Map() }
        states.set(connectionId, state)
      }
      const newKey = () =>
        `acp-turn-failure:${connectionId}:${++turnFailureSerialRef.current}`

      if (part.kind === "verdict") {
        const typed = state.lastTyped
        if (typed) {
          state.verdict = {
            key: typed.key,
            evidence: part.evidence,
            paired: true,
          }
          notify({
            level: "error",
            ...typed,
            evidence: part.evidence,
            bellOnly: true,
          })
          return
        }
        const notice = state.lastNotice
        const key =
          state.verdict?.key ??
          (notice &&
          part.explainedBy !== undefined &&
          part.explainedBy.trimStart().startsWith(notice.title)
            ? notice.key
            : newKey())
        state.verdict = { key, evidence: part.evidence, paired: false }
        state.keys.add(key)
        notify({
          level: "error",
          key,
          title: part.title,
          description: part.description,
          evidence: part.evidence,
          actions: part.actions,
        })
        return
      }

      let key = state.typedKeys.get(part.recordId)
      if (!key) {
        if (state.verdict && !state.verdict.paired) {
          key = state.verdict.key
          state.verdict.paired = true
        } else {
          key = newKey()
        }
      }
      state.typedKeys.set(part.recordId, key)
      state.keys.add(key)
      const turnKey = key
      const actions = part.actions.map((action) =>
        action.toastOnly
          ? {
              ...action,
              onClick: () => {
                if (
                  turnFailuresRef.current.get(connectionId)?.keys.has(turnKey)
                ) {
                  action.onClick()
                }
              },
            }
          : action
      )
      state.lastTyped = {
        key,
        title: part.title,
        description: part.description,
        actions,
      }
      notify({
        level: "error",
        key,
        title: part.title,
        description: part.description,
        evidence:
          state.verdict?.key === key ? state.verdict.evidence : undefined,
        actions,
      })
    },
    []
  )

  /** A warning or error notice told during the turn: remembered, so a verdict
   *  that only restates it takes its notification over (see `explainedBy`). */
  const noteTurnNotice = useCallback(
    (connectionId: string, key: string, title: string) => {
      const states = turnFailuresRef.current
      let state = states.get(connectionId)
      if (!state) {
        state = { keys: new Set(), typedKeys: new Map() }
        states.set(connectionId, state)
      }
      state.lastNotice = { key, title }
    },
    []
  )

  /** The turn is over for good — a new prompt, or the connection released:
   *  its failure toasts come off the screen (the alert list keeps them), and
   *  their toast-only buttons go inert with them. */
  const retireTurnFailures = useCallback((connectionId: string) => {
    const state = turnFailuresRef.current.get(connectionId)
    if (!state) return
    turnFailuresRef.current.delete(connectionId)
    for (const key of state.keys) dismissNotification(key)
  }, [])

  const waitForListenerReady = useCallback(async () => {
    const phase = listenerPhaseRef.current
    if (phase === "ready") return
    if (phase === "failed") {
      throw (
        listenerInitErrorRef.current ??
        new Error("Desktop ACP event listener failed")
      )
    }
    if (phase === "cancelled") {
      throw (
        listenerInitErrorRef.current ??
        new Error("Desktop ACP event listener was cancelled")
      )
    }
    // idle | starting — wait for settle (ready resolves; failed/cancelled reject)
    await new Promise<void>((resolve, reject) => {
      listenerReadyWaitersRef.current.push({ resolve, reject })
    })
  }, [])

  const bufferUnmappedEvent = useCallback((event: EventEnvelope) => {
    const connectionId = event.connection_id
    const buffered = pendingUnmappedEventsRef.current.get(connectionId) ?? []
    if (buffered.length >= MAX_BUFFERED_UNMAPPED_EVENTS_PER_CONNECTION) {
      buffered.shift()
    }
    buffered.push(event)
    pendingUnmappedEventsRef.current.set(connectionId, buffered)

    if (
      pendingUnmappedEventsRef.current.size > MAX_BUFFERED_UNMAPPED_CONNECTIONS
    ) {
      const oldest = pendingUnmappedEventsRef.current.keys().next().value
      if (oldest) {
        pendingUnmappedEventsRef.current.delete(oldest)
      }
    }
  }, [])

  const consumeBufferedEvents = useCallback(
    (connectionId: string): EventEnvelope[] => {
      const buffered = pendingUnmappedEventsRef.current.get(connectionId)
      if (!buffered || buffered.length === 0) return []
      pendingUnmappedEventsRef.current.delete(connectionId)
      return buffered
    },
    []
  )

  // connectionId → what each surface still hydrating it has missed.
  //
  // A desktop surface that backfills from a snapshot routes the connection
  // only once the snapshot is in (`connectAsViewer`, `attachDelegationChild`
  // with `hydrate`), so whatever arrives in between must be kept for it. The
  // unmapped buffer does that only while NO surface routes the connection;
  // when another one already does — a tab on a sub-agent's own conversation
  // while its delegation re-attaches, a second tile on one conversation — the
  // firehose hands the event to that surface alone, and a permission raised in
  // the window would never reach this one. So each hydrating attach records
  // those deliveries itself (one list per attach: concurrent attaches of a
  // connection never drain each other) and replays them as echoes once routed
  // (`applyHydrationBacklog`).
  const hydrationEchoesRef = useRef(new Map<string, Set<EventEnvelope[]>>())

  const beginHydrationEchoes = useCallback(
    (contextKey: string, connectionId: string) => {
      cancelHydrationEchoes(contextKey)
      const echoes: EventEnvelope[] = []
      let cancelled = false
      let cancelSnapshot = () => {}
      // Settle the frontend wait when its surface goes away, even if native
      // IPC never answers. Otherwise the suspended async function still owns
      // the old Provider's store/dispatch after its buffers have been cleared.
      const cancelledSnapshot = new Promise<null>((resolve) => {
        cancelSnapshot = () => resolve(null)
      })
      const lists =
        hydrationEchoesRef.current.get(connectionId) ??
        new Set<EventEnvelope[]>()
      lists.add(echoes)
      hydrationEchoesRef.current.set(connectionId, lists)
      const stop = () => {
        lists.delete(echoes)
        if (
          lists.size === 0 &&
          hydrationEchoesRef.current.get(connectionId) === lists
        ) {
          hydrationEchoesRef.current.delete(connectionId)
        }
        if (hydrationEchoOwnersRef.current.get(contextKey)?.cancel === cancel) {
          hydrationEchoOwnersRef.current.delete(contextKey)
        }
      }
      const cancel = () => {
        cancelled = true
        stop()
        echoes.length = 0
        cancelSnapshot()
      }
      hydrationEchoOwnersRef.current.set(contextKey, { connectionId, cancel })
      return {
        echoes,
        /** Successful snapshots keep the backlog for replay after stopping. */
        stop,
        cancelledSnapshot,
        get cancelled() {
          return cancelled
        },
      }
    },
    [cancelHydrationEchoes]
  )

  // ── RAF batching for tool_call_update events ──
  const pendingMappedToolCallUpdates = useRef<
    Array<{
      contextKey: string
      envelope: EventEnvelope
      source: AcpEventDeliverySource
    }>
  >([])
  const pendingToolCallUpdates = useRef<
    Array<{
      contextKey: string
      tool_call_id: string
      title: string | null
      fallback_title: string
      fallback_kind: string
      status: string | null
      content: string | null
      raw_input: string | null
      raw_output: string | null
      raw_output_append?: boolean
      locations: unknown
      meta: ToolCallMeta
      images: ToolCallImage[] | null
      receivedAt: number
    }>
  >([])
  const toolCallUpdateRafId = useRef<number | null>(null)
  // A hidden page runs no animation frames (a minimised or tray-hidden window,
  // a background browser tab), so the frame alone would hold every update of a
  // turn — and of the background work after it — until the window came back.
  // The timer drains the batch anyway: the browser clamps it to about once a
  // second while hidden, and a visible frame beats it.
  const toolCallUpdateTimerId = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )

  const cancelToolCallUpdateFlush = useCallback(() => {
    if (toolCallUpdateRafId.current !== null) {
      cancelAnimationFrame(toolCallUpdateRafId.current)
      toolCallUpdateRafId.current = null
    }
    if (toolCallUpdateTimerId.current !== null) {
      clearTimeout(toolCallUpdateTimerId.current)
      toolCallUpdateTimerId.current = null
    }
  }, [])

  const flushPendingToolCallUpdates = useCallback(() => {
    const mapped = pendingMappedToolCallUpdates.current
    const batch = pendingToolCallUpdates.current
    if (mapped.length === 0 && batch.length === 0) return
    cancelToolCallUpdateFlush()
    pendingMappedToolCallUpdates.current = []
    pendingToolCallUpdates.current = []
    if (batch.length > 0) {
      dispatch({ type: "BATCH_TOOL_CALL_UPDATES", actions: batch })
    }
    const ingestor = eventIngestorRef.current
    if (mapped.length > 0 && ingestor) {
      for (const item of mapped) {
        ingestor.pushMapped(item.contextKey, [item.envelope], item.source)
      }
      if (!holdIngestorFlushForTests) ingestor.flushNow()
    }
  }, [cancelToolCallUpdateFlush, dispatch])

  const scheduleToolCallUpdateFlush = useCallback(() => {
    if (toolCallUpdateRafId.current !== null) return
    const flush = () => {
      cancelToolCallUpdateFlush()
      flushPendingToolCallUpdates()
    }
    toolCallUpdateRafId.current = requestAnimationFrame(flush)
    toolCallUpdateTimerId.current = setTimeout(
      flush,
      TOOL_CALL_UPDATE_FLUSH_FALLBACK_MS
    )
  }, [cancelToolCallUpdateFlush, flushPendingToolCallUpdates])

  useEffect(() => cancelToolCallUpdateFlush, [cancelToolCallUpdateFlush])

  /**
   * Say so when the agent settled a config-option pick somewhere else.
   *
   * `session/set_config_option` is advisory: the agent answers with the option
   * list it adopted and codeg renders that verbatim, so a refused or downgraded
   * pick reads as the selector springing back for no reason. pi does this for a
   * model whose reasoning it can't honour; grok does it for a model switch
   * mid-conversation.
   *
   * The request/answer correlation is the backend's (`ConfigOptionRejected`) —
   * `acpSetConfigOption` resolves as soon as the command is queued, and the
   * resulting option list arrives as a broadcast indistinguishable from an
   * unsolicited update. This side only renders the verdict.
   *
   * Reporting only — the saved preference deliberately keeps the ATTEMPTED value.
   * A rejection is often about this session rather than the pick itself (grok's
   * mid-conversation switch succeeds in a fresh one).
   */
  const reportConfigOptionVerdict = useCallback(
    (
      connectionKey: string,
      agentType: AgentType | undefined,
      rejection: {
        config_id: string
        option_name: string
        requested: string
        actual: string
        requested_value?: string
        actual_value?: string
      }
    ) => {
      // The composer's dropdown is localised, so this notice has to name the
      // same things the user was looking at — otherwise an English selector
      // produces a Chinese "your pick was adjusted" toast. The event carries
      // the raw ids beside the labels precisely so this lookup is possible;
      // the labels remain the fallback for any id we do not own.
      const option = localizeConfigOptionLabel(
        agentType,
        rejection.config_id,
        rejection.option_name,
        vocabularyT
      )
      const value = (id: string | undefined, fallback: string) =>
        localizeConfigValueLabel(
          agentType,
          rejection.config_id,
          id,
          fallback,
          vocabularyT
        )
      notify({
        level: "warning",
        key: `acp-config-adjusted:${connectionKey}:${rejection.config_id}`,
        title: t("configOptionAdjusted", {
          agent: agentType ? getAgentLabel(agentType) : "",
          option,
          requested: value(rejection.requested_value, rejection.requested),
          actual: value(rejection.actual_value, rejection.actual),
        }),
      })
    },
    [t, vocabularyT]
  )

  const seedDelegationsFromSnapshotRef = useRef<
    (
      connectionId: string,
      activeDelegations: ActiveDelegationState[],
      eventSeq: number
    ) => void
  >(() => {})

  const handleSequenceGap = useCallback(
    (gap: SequenceGap) => {
      if (gapRecoveryTimersRef.current.has(gap.connectionId)) return
      if (
        streamingPerfRecorder.isActive() &&
        streamingPerfRecorder.matchesTargetConnection(gap.connectionId)
      ) {
        streamingPerfRecorder.markFrontendSequenceGap()
      }
      const ingestor = eventIngestorRef.current
      if (!ingestor) return
      gapRecoveryTimersRef.current.set(gap.connectionId, null)
      ingestor?.pauseConnection(gap.connectionId)
      const recover = async () => {
        if (eventIngestorRef.current !== ingestor) return
        // After any await, orphan rescue may have rekeyed the store entry.
        // Always re-resolve the live context key before hydrate/remove so we
        // never clear the stale pre-await key while leaving the new canonical
        // entry stranded.
        const resolveGapContextKey = () =>
          resolveContextKeyForConnection(
            gap.connectionId,
            gap.contextKey,
            reverseMapRef.current,
            storeRef.current.connections
          )
        // Only mutate/remove when the resolved entry is still the original
        // connection A. If the tab now holds replacement B, leave it alone.
        const entryStillOriginal = (contextKey: string) => {
          const entry = storeRef.current.connections.get(contextKey)
          return entry?.connectionId === gap.connectionId
        }
        const dropOriginalBookkeepingOnly = () => {
          gapRecoveryTimersRef.current.delete(gap.connectionId)
          reverseMapRef.current.delete(gap.connectionId)
          pendingUnmappedEventsRef.current.delete(gap.connectionId)
          clearAliasesPointingTo(gap.connectionId)
          ingestor?.resumeConnection(gap.connectionId, Number.MAX_SAFE_INTEGER)
        }
        try {
          const snapshot = await acpGetSessionSnapshot(gap.connectionId)
          if (eventIngestorRef.current !== ingestor) return
          const contextKey = resolveGapContextKey()
          if (!entryStillOriginal(contextKey)) {
            dropOriginalBookkeepingOnly()
            return
          }
          if (!snapshot) {
            gapRecoveryTimersRef.current.delete(gap.connectionId)
            reverseMapRef.current.delete(gap.connectionId)
            // Drop tab aliases that still target this dead canonical so a
            // later owner/viewer reconnect under the tab id can resolve.
            clearAliasesPointingTo(contextKey)
            if (gap.connectionId !== contextKey) {
              clearAliasesPointingTo(gap.connectionId)
            }
            removeDeadCanonicalAndFireHandoff(contextKey, gap.connectionId)
            ingestor?.resumeConnection(
              gap.connectionId,
              Number.MAX_SAFE_INTEGER
            )
            return
          }
          flushStreamingQueue(contextKey)
          const patch = presentSnapshotPatchRef.current(
            contextKey,
            denormalizeSnapshot(snapshot)
          )
          dispatch({ type: "HYDRATE_FROM_SNAPSHOT", contextKey, patch })
          seedDelegationsFromSnapshotRef.current(
            patch.connectionId,
            patch.activeDelegations,
            patch.eventSeq
          )
          const applied = storeRef.current.connections.get(contextKey)
          const resumeSeq =
            applied?.connectionId === gap.connectionId
              ? applied.lastAppliedSeq
              : patch.eventSeq
          gapRecoveryTimersRef.current.delete(gap.connectionId)
          ingestor?.resumeConnection(gap.connectionId, resumeSeq)
        } catch (err) {
          if (eventIngestorRef.current !== ingestor) return
          console.warn(
            "[acp-context] sequence gap recovery failed",
            gap.connectionId,
            err
          )
          const contextKey = resolveGapContextKey()
          if (!entryStillOriginal(contextKey)) {
            dropOriginalBookkeepingOnly()
            return
          }
          gapRecoveryTimersRef.current.set(
            gap.connectionId,
            setTimeout(() => {
              void recover()
            }, 1000)
          )
        }
      }
      void recover()
    },
    [clearAliasesPointingTo, dispatch, flushStreamingQueue]
  )

  // While replay applies a gap, skip one-shot toasts, sounds, and attention.
  const envelopeEffectsMutedRef = useRef(0)

  const handleDesktopDeliveryFailure = useCallback(
    (failure: DesktopDeliveryFailure) => {
      // Terminal for this process: batcher is not rebuilt. Persist so Provider
      // remount / soft WebView reload cannot pretend delivery is live again.
      desktopDeliveryFailedRef.current = true
      writeDesktopDeliveryFailed(true)
      const failErr = new Error(
        "Desktop ACP event delivery failed; restart the application"
      )
      settleListenerWaiters("failed", failErr)
      const ingestor = eventIngestorRef.current
      // Commit any contiguous pending work before tearing the ingestor down so
      // a successfully emitted but unflushed batch is not silently discarded.
      try {
        ingestor?.flushNow()
      } catch (err) {
        console.warn(
          "[acp-context] flush before delivery-failure dispose failed",
          err
        )
      }
      ingestor?.dispose()
      eventIngestorRef.current = null

      const failMessage = t("desktopDeliveryFailedRestart")
      for (const range of failure.affected) {
        const fallbackContextKey = reverseMapRef.current
          .get(range.connection_id)
          ?.values()
          .next().value
        if (!fallbackContextKey) continue
        void (async () => {
          // Orphan rescue may rekey during the snapshot await. Re-resolve the
          // current store key before every hydrate/error/removal branch.
          const resolveFailureContextKey = () =>
            resolveContextKeyForConnection(
              range.connection_id,
              fallbackContextKey,
              reverseMapRef.current,
              storeRef.current.connections
            )
          // Only mutate/remove when the resolved entry is still the original
          // connection A. If the tab now holds replacement B, leave it alone.
          const entryStillOriginal = (contextKey: string) => {
            const entry = storeRef.current.connections.get(contextKey)
            return entry?.connectionId === range.connection_id
          }
          const dropOriginalBookkeepingOnly = () => {
            reverseMapRef.current.delete(range.connection_id)
            pendingUnmappedEventsRef.current.delete(range.connection_id)
            clearAliasesPointingTo(range.connection_id)
          }
          try {
            const snapshot = await acpGetSessionSnapshot(range.connection_id)
            const contextKey = resolveFailureContextKey()
            if (!entryStillOriginal(contextKey)) {
              dropOriginalBookkeepingOnly()
              return
            }
            if (!snapshot) {
              reverseMapRef.current.delete(range.connection_id)
              clearAliasesPointingTo(contextKey)
              if (range.connection_id !== contextKey) {
                clearAliasesPointingTo(range.connection_id)
              }
              removeDeadCanonicalAndFireHandoff(contextKey, range.connection_id)
              return
            }
            const patch = presentSnapshotPatchRef.current(
              contextKey,
              denormalizeSnapshot(snapshot)
            )
            dispatch({ type: "HYDRATE_FROM_SNAPSHOT", contextKey, patch })
            seedDelegationsFromSnapshotRef.current(
              patch.connectionId,
              patch.activeDelegations,
              patch.eventSeq
            )
            // Snapshot is a best-effort final view — the producer may still
            // advance SessionState after this; UI must not accept new prompts.
            dispatch({
              type: "ERROR",
              contextKey,
              message: failMessage,
              level: "error",
            })
          } catch (err) {
            console.warn(
              "[acp-context] delivery-failure snapshot recovery failed",
              range.connection_id,
              err
            )
            const contextKey = resolveFailureContextKey()
            if (!entryStillOriginal(contextKey)) {
              dropOriginalBookkeepingOnly()
              return
            }
            reverseMapRef.current.delete(range.connection_id)
            clearAliasesPointingTo(contextKey)
            if (range.connection_id !== contextKey) {
              clearAliasesPointingTo(range.connection_id)
            }
            // Throw ≠ confirmed dead: clean up only; no handoff re-entry spawn.
            removeDeadCanonicalOnly(contextKey)
          }
        })()
      }

      pushAlertRef.current("error", t("eventErrorTitle"), failMessage)
    },
    [clearAliasesPointingTo, dispatch, settleListenerWaiters, t]
  )

  // Mid-turn progress clears a recovered AIR retry incident. The prepare
  // path does the same inline; this callback is the live event-handler path
  // (`content_delta`, `thinking`, `tool_call`).
  const settleRetryIncidentsOnProgress = useCallback(
    (contextKey: string) => {
      const conn = storeRef.current.connections.get(contextKey)
      if (!conn || !hasSettleableRetryIncident(conn.sessionFailures)) return
      dispatch({
        type: "SETTLE_SESSION_FAILURES",
        contextKey,
        scope: "retry_incidents",
      })
    },
    [dispatch]
  )

  // Push envelopes into the frame ingestor. Optional flush for connect-time
  // buffered drains that must apply before the next tick.
  //
  // Streaming deltas (`content_delta` / `thinking`) do NOT go through the
  // ingestor: attach `onEvent` calls this with `flush=true`, and an immediate
  // `commitEventFrame` would apply the text in the same `act()` — defeating
  // the per-connection flush window. Queue them here (upstream capability)
  // while still advancing `lastAppliedSeq`, the generation clock, and the
  // fork estimator / leftover-live side effects.
  const handleMappedEvent = useCallback(
    (
      contextKey: string,
      e: EventEnvelope,
      /**
       * True when this envelope was ALREADY delivered to another surface in
       * this same fan-out (one backend connection can be routed to several
       * contextKeys — see `reverseMapRef`). Store effects still run per
       * surface: each has its own ConnectionState. Effects that belong to the
       * ENVELOPE rather than to a surface — the notification sound, OS
       * notifications, toasts — must fire exactly once, or a tab and the
       * work-task transcript viewer on one session would double every ping.
       */
      echo = false
    ) => {
      // One-shot effects are off for an echo, and equally for REPLAYED
      // history (a reconnect catching up on a gap — see `onReplay`): the store
      // still has to catch up, but a toast for a notice from ten minutes ago
      // is noise, and it already fired once if this client was watching.
      const quiet = echo || envelopeEffectsMutedRef.current > 0
      // Audible cue for the events the user opted into (Settings → General →
      // notification sounds). One call for the whole catalogue rather than a
      // line per case: the mapping — including which events are cues at all —
      // lives in `soundEventIdForEnvelope`, alongside the preference schema it
      // mirrors. Off unless configured, and self-throttling, so this is a
      // cheap no-op on the hot path.
      if (!quiet) playEventSound(e)
      switch (e.type) {
        case "status_changed":
          flushStreamingQueue(contextKey)
          // Updates still batched belong to the turn before this change — a
          // late result of the last turn's tool must not open the next one.
          flushPendingToolCallUpdates()
          if (e.status === "prompting") {
            // A new turn: the last one's failures are behind the user now,
            // and if this one fails, that is a new notification.
            const turnConn = storeRef.current.connections.get(contextKey)
            retireTurnFailures(turnConn?.connectionId ?? contextKey)
          }
          dispatch({ type: "STATUS_CHANGED", contextKey, status: e.status })
          break
        case "content_delta":
          settleRetryIncidentsOnProgress(contextKey)
          enqueueStreamingAction({
            type: "CONTENT_DELTA",
            contextKey,
            text: e.text,
            // Wire `null` normalizes to `undefined` so the reducer's strict
            // attribution equality works on one representation.
            parentToolUseId: e.parent_tool_use_id ?? undefined,
            receivedAt: e.received_at ?? Date.now(),
          })
          break
        case "thinking":
          settleRetryIncidentsOnProgress(contextKey)
          enqueueStreamingAction({
            type: "THINKING",
            contextKey,
            text: e.text,
            parentToolUseId: e.parent_tool_use_id ?? undefined,
            receivedAt: e.received_at ?? Date.now(),
          })
          break
        case "claude_sdk_message":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "CLAUDE_API_RETRY",
            contextKey,
            retry: parseClaudeApiRetryEvent(e),
          })
          break
        case "tool_call":
          settleRetryIncidentsOnProgress(contextKey)
          flushStreamingQueue(contextKey)
          dispatch({
            type: "TOOL_CALL",
            contextKey,
            tool_call_id: e.tool_call_id,
            title: e.title,
            kind: e.kind,
            status: e.status,
            content: e.content,
            raw_input: e.raw_input,
            raw_output: e.raw_output,
            locations: e.locations ?? null,
            meta: stripKimiMcpOAuth((e.meta as ToolCallMeta) ?? null),
            images: e.images ?? null,
            receivedAt: e.received_at ?? Date.now(),
          })
          break
        case "tool_call_update":
          flushStreamingQueue(contextKey)
          pendingToolCallUpdates.current.push({
            contextKey,
            tool_call_id: e.tool_call_id,
            title: e.title,
            fallback_title: t("toolFallbackTitle"),
            fallback_kind: "tool",
            status: e.status,
            content: e.content,
            raw_input: e.raw_input,
            raw_output: e.raw_output,
            raw_output_append: e.raw_output_append,
            locations: e.locations ?? null,
            meta: stripKimiMcpOAuth((e.meta as ToolCallMeta) ?? null),
            images: e.images ?? null,
            receivedAt: e.received_at ?? Date.now(),
          })
          scheduleToolCallUpdateFlush()
          break
        case "feedback_submitted": {
          // Native inputs are user messages. Some adapters acknowledge them
          // at turn end; a pull note is only ever displayed as a note.
          if (e.item.status !== "delivered" && e.item.status !== "sent") break
          flushStreamingQueue(contextKey)
          dispatch({
            type: "STEERING_MESSAGE",
            contextKey,
            id: e.item.id,
            text: e.item.text,
            createdAt: e.item.created_at,
            // Present only when the draft carried attachments. Widened through
            // the same mapping a `user_message` echo uses, so one message
            // renders identically whichever of the two routes it arrives by.
            blocks: e.item.blocks
              ? contentBlocksFromUserMessage(e.item.blocks)
              : null,
          })
          break
        }
        case "permission_resolved":
          // Backend signals a permission was answered (this window's local
          // respondPermission, a sibling window, a server-mode peer, or
          // chat-channel auto-approve). The local-respond path already
          // dispatched PERMISSION_CLEARED synchronously, so this is a no-op
          // there; the other three paths rely on this branch to retire the
          // dialog without waiting for TurnComplete. Matched by request_id so
          // a stale event can't wipe a fresh permission.
          dispatch({
            type: "PERMISSION_CLEARED",
            contextKey,
            requestId: e.request_id,
          })
          break
        case "tool_approval":
          // Touches no live message content (the chip is drawn from the
          // connection's approval map), so like `permission_resolved` it needs
          // no streaming flush.
          dispatch({
            type: "TOOL_APPROVAL",
            contextKey,
            approval: e.approval,
          })
          break
        case "permission_queue_depth":
          // A request queued up behind the visible card. Only the count on the
          // already-rendered card changes, so no streaming flush is needed.
          dispatch({
            type: "PERMISSION_QUEUE_DEPTH",
            contextKey,
            depth: e.depth,
          })
          break
        case "question_request":
          // Agent called the blocking `ask_user_question` MCP tool. Flush any
          // queued streaming so the card renders against current content, then
          // raise the interactive multiple-choice card above the input box.
          flushStreamingQueue(contextKey)
          dispatch({
            type: "SET_ASK_QUESTION",
            contextKey,
            pendingAskQuestion: {
              question_id: e.question_id,
              questions: e.questions,
              created_at: new Date().toISOString(),
            },
          })
          // A blocked agent is exactly what a notification is for — the sound
          // path had covered this one since it shipped. Body names the agent
          // only: the question text is the agent's own prose. One the
          // dispatching assistant answers for the owner waits until it is
          // forwarded to them (`ask_forwarded`).
          {
            const nc = quiet
              ? null
              : storeRef.current.connections.get(contextKey)
            if (nc && !delegatesQuestion(nc.askDelegate, e.questions)) {
              void notifyDesktop(
                "question_request",
                sessionNotification(contextKey, {
                  body: t("notificationQuestion", {
                    agent: getAgentLabel(nc.agentType),
                  }),
                })
              )
              void requestWindowAttention("question_request")
            }
          }
          break
        case "question_resolved":
          // The question was answered (this or another window) or canceled.
          // Matched by question_id so a stale event can't wipe a fresh one.
          dispatch({
            type: "CLEAR_ASK_QUESTION",
            contextKey,
            questionId: e.question_id,
          })
          break
        case "plan_approval_request":
          // Grok called `exit_plan_mode`: it's blocked on the user's approval of
          // the plan. Flush queued streaming so the card renders against current
          // content, then raise the interactive plan-approval card.
          flushStreamingQueue(contextKey)
          dispatch({
            type: "SET_PLAN_APPROVAL",
            contextKey,
            pendingPlanApproval: {
              approval_id: e.approval_id,
              tool_call_id: e.tool_call_id,
              plan_markdown: e.plan_markdown,
              created_at: new Date().toISOString(),
            },
          })
          // Blocked on the user's sign-off exactly like a permission prompt —
          // which is what Claude Code's own ExitPlanMode arrives as — so it
          // asks under that event's switches rather than a row of its own,
          // and every plan approval reads the same whichever agent raised it.
          // Body names the agent only: the plan is the agent's own prose.
          // Held back while the dispatching assistant answers it.
          {
            const nc = quiet
              ? null
              : storeRef.current.connections.get(contextKey)
            if (nc && !delegatesPlan(nc.askDelegate)) {
              void notifyDesktop(
                "permission_request",
                sessionNotification(contextKey, {
                  body: t("notificationPlanApproval", {
                    agent: getAgentLabel(nc.agentType),
                  }),
                })
              )
              void requestWindowAttention("permission_request")
            }
          }
          break
        case "ask_delegate":
          dispatch({
            type: "SET_ASK_DELEGATE",
            contextKey,
            askDelegate: e.delegate ?? null,
          })
          break
        case "ask_forwarded":
          // A question or plan approval the dispatching assistant was
          // answering is the owner's now. The assistant tells them itself
          // (1.13): an urgent notification under its own name, routed by
          // the backend (`personal-agent://notify`) — one here as well
          // would be the same news twice. The card is already up.
          break
        case "plan_approval_resolved":
          // The approval was answered (this or another window) or canceled.
          // Matched by approval_id so a stale event can't wipe a fresh one.
          dispatch({
            type: "CLEAR_PLAN_APPROVAL",
            contextKey,
            approvalId: e.approval_id,
          })
          break
        case "background_activity": {
          // Out-of-turn transcript activity from the backend watcher: async
          // task completions, the agent's continued work after them, cron//
          // loop turns. Three consumers:
          // 1. the outstanding mirror, which gates the teardowns (nothing
          //    renders the count);
          dispatch({
            type: "SET_BACKGROUND_OUTSTANDING",
            contextKey,
            outstanding: e.outstanding,
            outOfTurnSettleCount:
              e.settled?.filter((settlement) => !settlement.wire_visible)
                .length ?? 0,
            turnsCount: e.turns?.length ?? 0,
            tasks:
              e.outstanding_tasks && e.outstanding_tasks.length > 0
                ? e.outstanding_tasks
                : EMPTY_BACKGROUND_TASKS,
          })
          // 2. overlay turns → the conversation runtime store (resolved via
          //    the external-id index; unresolved = this conversation was never
          //    opened in this client, and its cold detail fetch covers it);
          if (e.turns && e.turns.length > 0) {
            const conversationId = getConversationIdByExternalIdFromStore(
              e.session_id
            )
            if (conversationId != null) {
              const runtime = useConversationRuntimeStore.getState()
              runtime.actions.applyBackgroundActivity(
                conversationId,
                e.turns,
                e.watermark
              )
              // Self-healing bound: cron//loop turns never settle, so nothing
              // else would ever refetch — the overlay would grow for as long
              // as the tab stays open. Past the threshold, fold what's
              // accumulated into persisted turns (the watermark rule retires
              // covered entries). Guarded by the in-flight flag and a
              // per-conversation interval so a failing backend can't turn
              // this into a 1Hz fetch loop.
              const session = useConversationRuntimeStore
                .getState()
                .byConversationId.get(conversationId)
              const now = Date.now()
              const lastAt = overlayFoldRefetchAt.get(conversationId) ?? 0
              if (
                session &&
                session.backgroundTurns.length > OVERLAY_FOLD_THRESHOLD &&
                !session.detailLoading &&
                now - lastAt > OVERLAY_FOLD_MIN_INTERVAL_MS
              ) {
                overlayFoldRefetchAt.set(conversationId, now)
                const oc = storeRef.current.connections.get(contextKey)
                runtime.actions.refetchDetail(conversationId, {
                  preserveLive: oc?.status === "prompting",
                })
              }
            }
          }
          // 3. ONE OS notification for the whole batch (matches the permission
          //    notification's shape; the window-state gate and the user's
          //    per-event switch live inside `notifyDesktop`).
          //
          //    Deliberately not one per task: a fan-out of sub-agents settles
          //    together, and the loop this replaced turned that into N banners
          //    the user had to dismiss one by one. Only the single-task case
          //    still carries the agent's own summary — a count says everything
          //    a batch notification usefully can.
          //
          //    An interim notification is no task's end (the sub-agent will
          //    notify again), so it announces nothing; it still flips its card
          //    below, to the interim result.
          const finished = (e.settled ?? []).filter((s) => !s.interim)
          if (e.settled && e.settled.length > 0) {
            if (!quiet && finished.length > 0) {
              const nc = storeRef.current.connections.get(contextKey)
              const agentLabel = nc ? getAgentLabel(nc.agentType) : "Agent"
              const count = finished.length
              const many = tChat("backgroundTasks.notifySettledMany", {
                agent: agentLabel,
                count,
              })
              const single = finished[0]
              void notifyDesktop(
                "background_task",
                sessionNotification(contextKey, {
                  body:
                    count === 1
                      ? `${agentLabel}: ${
                          single.summary ??
                          tChat("backgroundTasks.settledFallback", {
                            status: single.status,
                          })
                        }`
                      : many,
                  // A summary is the sub-agent's own prose; the count form
                  // names nothing and is safe to reuse as the redacted body.
                  redactedBody:
                    count === 1
                      ? tChat("backgroundTasks.notifySettledOne", {
                          agent: agentLabel,
                        })
                      : many,
                })
              )
              void requestWindowAttention("background_task")
            }
            // 4. flip each async sub-agent's launch card to its terminal
            //    (completed + result) state IN-MEMORY, by rewriting the
            //    launching tool call's `[[codeg-background-task]]` marker from
            //    the settle payload's own `tool_use_id`/`status`/`result`. This
            //    deliberately replaces the `refetchDetail` this used to do: that
            //    refetch re-parsed the still-open transcript mid-#870-hold,
            //    double-rendering the held turn AND racing the file's last
            //    write. A background shell's notification names its `Bash` call
            //    too, and the store leaves that command card as it is (see
            //    `applyBackgroundSettlementToTurns`); entries with no
            //    `tool_use_id` (an MCP call moved to the background) are
            //    skipped. The store queues a settlement whose launch turn
            //    hasn't promoted yet and applies it at COMPLETE_TURN.
            const conversationId = getConversationIdByExternalIdFromStore(
              e.session_id
            )
            if (conversationId != null) {
              const runtimeActions =
                useConversationRuntimeStore.getState().actions
              for (const settled of e.settled) {
                if (!settled.tool_use_id) continue
                runtimeActions.resolveBackgroundTask(conversationId, {
                  toolUseId: settled.tool_use_id,
                  taskId: settled.task_id,
                  status: settled.status,
                  summary: settled.summary ?? null,
                  result: settled.result ?? null,
                  interim: settled.interim === true,
                })
              }
            }
          }
          break
        }
        case "background_task_progress": {
          // A background sub-agent reporting while it runs, after its launch
          // turn ended: patch the launch card in memory (resolved like a
          // settle; an unopened conversation has no card to patch).
          const conversationId = getConversationIdByExternalIdFromStore(
            e.session_id
          )
          if (conversationId != null) {
            useConversationRuntimeStore
              .getState()
              .actions.applyBackgroundTaskProgress(
                conversationId,
                e.tool_use_id,
                e.meta
              )
          }
          break
        }
        case "permission_request":
          flushStreamingQueue(contextKey)
          flushPendingToolCallUpdates()
          dispatch({
            type: "PERMISSION_REQUEST",
            contextKey,
            request_id: e.request_id,
            tool_call: e.tool_call,
            fallback_title: t("toolFallbackTitle"),
            fallback_kind: "tool",
            options: e.options,
            queued: e.queued,
          })
          // Send OS notification when permission approval is needed — except
          // a plan approval the dispatching assistant answers for the owner.
          {
            const nc = quiet
              ? null
              : storeRef.current.connections.get(contextKey)
            if (
              nc &&
              !delegatesPermission(nc.askDelegate, e.tool_call, e.options)
            ) {
              const agentLabel = getAgentLabel(nc.agentType)
              // No redacted variant: the body is a fixed localized string
              // plus the agent's name, and names nothing of the user's. (The
              // session title does; `sessionNotificationPayload` redacts it.)
              void notifyDesktop(
                "permission_request",
                sessionNotification(contextKey, {
                  body: `${agentLabel}: ${tChat("permissionDialog.subtitle")}`,
                })
              )
              void requestWindowAttention("permission_request")
            }
          }
          break
        case "session_started":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "SESSION_STARTED",
            contextKey,
            sessionId: e.session_id,
          })
          // The id that turns a later reconnect into a RESUME. It reaches us
          // only here, and only the store entry holds it — which is precisely
          // what a backend GC / idle sweep removes.
          rememberResolvedIdentity(contextKey, { sessionId: e.session_id })
          break
        case "native_session_title":
          // Title is applied on the conversation row by the lifecycle worker
          // and reaches the sidebar via `conversation://changed`. Do not flush
          // the streaming queue: this can arrive mid-turn.
          break
        case "transcript_rolled_over":
          // Backend re-points conversation.external_id after Claude `/clear`.
          // Sidebar converges via `conversation://changed`; do not reconnect.
          break
        case "conversation_linked":
          // Backend just bound (or reaffirmed) the connection's DB conversation
          // row. Phase 3a frontend pre-creates rows for new-tab sends so this
          // event is mostly a confirmation; we log it for visibility. Phase 3b
          // will use this to drive UI mapping when the frontend stops creating
          // rows itself.
          console.log("[acp-context] conversation_linked", {
            contextKey,
            connectionId: e.connection_id,
            conversationId: e.conversation_id,
            folderId: e.folder_id,
          })
          // Same reason as session_started: a reconnect needs the conversation
          // id to be able to attach as a viewer to a surviving owner.
          if (e.conversation_id > 0) {
            rememberResolvedIdentity(contextKey, {
              conversationId: e.conversation_id,
            })
          }
          break
        case "session_modes": {
          flushStreamingQueue(contextKey)
          // Preferences are applied on the backend during connect (see
          // `getSavedPrefsForConnect` + `acp_connect`), so `e.modes` already
          // carries the user's preferred `current_mode_id` — no client-side
          // override or sync-back needed.
          dispatch({
            type: "SESSION_MODES",
            contextKey,
            modes: e.modes,
          })
          const modeConn = storeRef.current.connections.get(contextKey)
          if (modeConn) {
            const entry = selectorsCache.get(modeConn.agentType) ?? {
              modes: null,
              configOptions: null,
            }
            entry.modes = e.modes
            selectorsCache.set(modeConn.agentType, entry)
          }
          break
        }
        case "session_config_options": {
          flushStreamingQueue(contextKey)
          // Same as `session_modes`: backend already merged saved prefs
          // into `current_value` before emitting.
          dispatch({
            type: "SESSION_CONFIG_OPTIONS",
            contextKey,
            configOptions: e.config_options,
          })
          const cfgConn = storeRef.current.connections.get(contextKey)
          if (cfgConn) {
            const entry = selectorsCache.get(cfgConn.agentType) ?? {
              modes: null,
              configOptions: null,
            }
            entry.configOptions = e.config_options
            selectorsCache.set(cfgConn.agentType, entry)
            // This is the only place a model's DISPLAY name and its id are seen
            // together. Transcripts record the id alone, so without capturing
            // the pair here an agent with opaque ids (qoder's `qfmodel`) can
            // never label its own history. The agent comes off the connection,
            // not off whatever is selected in the UI — the settings panels'
            // probe snapshots lag an agent switch by a debounce and would
            // file the labels under the wrong one.
            rememberModelLabels(cfgConn.agentType, e.config_options)
          }
          break
        }
        case "config_option_rejected": {
          // Arrives immediately before the `session_config_options` carrying the
          // value the agent actually adopted, so the notice and the selector
          // settle together.
          if (!quiet) {
            const rejectedConn = storeRef.current.connections.get(contextKey)
            reportConfigOptionVerdict(
              rejectedConn?.connectionId ?? contextKey,
              rejectedConn?.agentType,
              e
            )
          }
          break
        }
        case "session_config_stale": {
          flushStreamingQueue(contextKey)
          dispatch({
            type: "CONFIG_STALE_CHANGED",
            contextKey,
            stale: e.stale,
            kind: e.kind,
          })
          break
        }
        case "selectors_ready": {
          flushStreamingQueue(contextKey)
          dispatch({
            type: "SELECTORS_READY",
            contextKey,
          })
          // Cache for agent types that may not emit session_modes /
          // session_config_options at all (no selectors).
          const rdyConn = storeRef.current.connections.get(contextKey)
          if (rdyConn) {
            if (!selectorsCache.has(rdyConn.agentType)) {
              selectorsCache.set(rdyConn.agentType, {
                modes: rdyConn.modes,
                configOptions: rdyConn.configOptions,
              })
            }
            // Also covers the replay path, where the options were restored onto
            // the connection without a fresh `session_config_options` event.
            rememberModelLabels(rdyConn.agentType, rdyConn.configOptions)
          }
          break
        }
        case "prompt_capabilities":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "PROMPT_CAPABILITIES",
            contextKey,
            promptCapabilities: e.prompt_capabilities,
          })
          break
        case "fork_supported":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "FORK_SUPPORTED",
            contextKey,
            supported: e.supported,
          })
          break
        case "usage_limits_report":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "USAGE_LIMITS_REPORT",
            contextKey,
            reportId: e.report_id,
          })
          break
        case "rewind_supported":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "REWIND_SUPPORTED",
            contextKey,
            supported: e.supported,
          })
          break
        case "mode_changed":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "MODE_CHANGED",
            contextKey,
            modeId: e.mode_id,
          })
          break
        case "composer_mode_changed":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "COMPOSER_MODE_CHANGED",
            contextKey,
            modeId: e.mode_id ?? null,
          })
          break
        case "plan_update":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "PLAN_UPDATE",
            contextKey,
            entries: e.entries,
            receivedAt: e.received_at ?? Date.now(),
          })
          break
        case "session_failure": {
          // JetBrains AIR typed session failure upsert — merged monotonically
          // by id+revision (stale/replayed records are dropped in the
          // reducer); resolution is inferred at turn/prompt boundaries
          // (STATUS_CHANGED). How it is shown depends on what it is (see
          // `sessionFailureNotice`): a retry incident is progress, drawn live
          // under the composer by `SessionFailureBanner`; an advisory or a
          // terminal failure is news, told once as a notification.
          const failureConn = storeRef.current.connections.get(contextKey)
          const stored = failureConn?.sessionFailures.find(
            (f) => f.id === e.record.id
          )
          dispatch({
            type: "SESSION_FAILURE",
            contextKey,
            record: e.record,
          })
          const noticeKind = sessionFailureNotice(stored, e.record)
          // A turn that failed closes on the adapter's own account of it — the
          // record's title, which its transcript keeps too — as the failure
          // line (see `TURN_FAILED`). Store state, so even when `quiet`.
          if (noticeKind === "terminal") {
            // Text still queued for the next streaming flush belongs to the
            // reply this line closes, so it lands first.
            flushStreamingQueue(contextKey)
            const own = e.record.title.trim()
            dispatch({
              type: "TURN_FAILED",
              contextKey,
              message:
                own ||
                tFailure(sessionFailureCategoryLabelKey(e.record.category)),
              fromAgent: own.length > 0,
              echoedInReply:
                own.length > 0 && e.record.echoed_in_reply === true,
              limit: e.record.category === "limit",
              failedAt: Date.now(),
            })
          }
          if (quiet || !failureConn) break
          if (noticeKind === null) break
          const connKey = failureConn.connectionId
          // Adapter-authored English, shown verbatim like a notice's text —
          // first line as the headline, the rest (a passed-through upstream
          // body, the record's details) below it. A blank title falls back to
          // the localized category.
          const headline = splitHeadline(e.record.title, e.record.details)
          const title = t("noticeTitle", {
            agent: getAgentLabel(failureConn.agentType),
            title:
              headline?.title ??
              tFailure(sessionFailureCategoryLabelKey(e.record.category)),
          })
          const description = headline
            ? headline.description
            : e.record.details?.trim() || undefined
          if (noticeKind === "advisory") {
            notify({
              level: "warning",
              key: `acp-failure:${connKey}:${e.record.id}`,
              title,
              description,
            })
            break
          }
          notifyTurnFailure(connKey, {
            kind: "typed",
            recordId: e.record.id,
            title,
            description,
            // A viewer watches the session; recovering it is the owner's call.
            actions: failureConn.isViewer
              ? []
              : sessionFailureNotifyActions(
                  connKey,
                  failureConn.agentType,
                  e.record
                ),
          })
          break
        }
        case "session_notice": {
          // ACP Session Notice — fire-and-forget advisory text: a
          // notification (see `lib/notify`), never also a strip under the
          // composer, which used to put the same sentence on screen twice.
          // Nothing is stored — a notice has no lifecycle to track — and
          // notices that only restate a compaction are dropped: the
          // transcript's compaction card already says it (see
          // `lib/session-notices`).
          //
          // The text is adapter-authored English and is shown verbatim, the
          // same way `SessionFailureRecord.title` already is — localizing it
          // is not possible without re-authoring every adapter's vocabulary.
          // The agent's name leads the title, so a notice raised by a session
          // in another tab still says where it came from.
          if (quiet) break
          const nc = storeRef.current.connections.get(contextKey)
          const notice = presentSessionNotice(
            nc?.connectionId ?? contextKey,
            e.notice
          )
          if (!notice) break
          notify({
            level: notice.level,
            key: notice.id,
            title: nc
              ? t("noticeTitle", {
                  agent: getAgentLabel(nc.agentType),
                  title: notice.title,
                })
              : notice.title,
            description: notice.description,
          })
          // An empty turn this notice accounts for ends on a verdict that
          // restates it (`turn_failed_empty_hook`); that one takes this
          // notification over rather than telling it twice.
          if (notice.level !== "info") {
            noteTurnNotice(
              nc?.connectionId ?? contextKey,
              notice.id,
              notice.title
            )
          }
          break
        }
        case "plugin_load_failures": {
          // Plugins the agent could not load (Claude Code 2.1.283+, read off
          // the raw SDK stream by the backend — the adapter gives them no ACP
          // surface). A warning, so it is kept in the alert list: a missing
          // plugin is missing its commands, skills and MCP servers, and a
          // failed hook may be the one guarding its permissions. Keyed by the
          // failing plugins, so each new session that hits the same broken
          // plugin refreshes one entry (see `lib/plugin-load-failures`). The
          // per-plugin lines are the CLI's own English, shown verbatim.
          if (quiet) break
          const pc = storeRef.current.connections.get(contextKey)
          const agentType: AgentType = pc?.agentType ?? "claude_code"
          const failures = presentPluginLoadFailures(agentType, e.failures)
          if (!failures) break
          notify({
            level: "warning",
            key: failures.key,
            title: t("pluginLoadFailedTitle", {
              agent: getAgentLabel(agentType),
              count: failures.count,
            }),
            description: failures.description,
          })
          break
        }
        case "delegation_child_running":
          // Rides the PARENT's stream, for every delegation (the card events
          // skip one with no card). It keeps the parent's busy signal current:
          // ending the parent cancels every sub-agent it still has running.
          dispatch({
            type: "DELEGATION_RUNNING",
            contextKey,
            childConnectionId: e.child_connection_id,
            running: e.running,
          })
          break
        case "async_task": {
          // JetBrains AIR async-task delta (claude only) — Claude's background
          // shells / workflows / monitors. Merged into the connection's task
          // table; the live rows render in the "N running" list above the
          // composer (`LiveRunsChip`).
          dispatch({
            type: "ASYNC_TASK",
            contextKey,
            delta: e.delta,
          })
          break
        }
        case "turn_retrying": {
          // codex-acp #289: a retryable turn error keeps the turn alive (codex
          // auto-retries). Reuse the Claude API-retry banner — codex doesn't
          // report attempt/limit/delay, so those stay null; the banner clears
          // as soon as streaming content resumes (`applyStreamingAction`).
          //
          // pi (#525) is the opposite shape: it reports all three counters and
          // NO error text, so its empty `message` normalizes to null rather than
          // painting the banner with a blank error slot. `?? null` (not `||`)
          // keeps a genuine attempt 0 / 0ms delay from collapsing to "unknown".
          //
          // Flush FIRST, like the Claude `claude_sdk_message` path: deltas are
          // queued and applied in batches, and applying one clears the banner.
          // Without this, a delta enqueued just BEFORE the retry arrived lands
          // just AFTER it and wipes the banner we are about to raise — which pi
          // reaches routinely, since it retries mid-stream between prose chunks.
          flushStreamingQueue(contextKey)
          const retryConn = storeRef.current.connections.get(contextKey)
          dispatch({
            type: "CLAUDE_API_RETRY",
            contextKey,
            retry: {
              sessionId: retryConn?.sessionId ?? "",
              attempt: e.attempt ?? null,
              maxRetries: e.max_retries ?? null,
              error: e.message || null,
              errorStatus: e.error_status ?? null,
              retryDelayMs: e.retry_delay_ms ?? null,
              reportsError: e.message.trim().length > 0,
            },
            echoedText: e.echoed_in_reply ? e.message : undefined,
          })
          break
        }
        case "turn_complete": {
          flushStreamingQueue(contextKey)
          flushPendingToolCallUpdates()
          // AIR retry warnings settle only at a CLEAN turn end, mirroring the
          // backend's `apply_event`. A failed turn's terminal failure rides
          // the prompt response and was emitted as a `session_failure` event
          // just before this one (same-id higher-revision error escalation),
          // so settling here can no longer paint an unrecovered incident as
          // recovered; any other exit (cancelled/empty/refusal) keeps the
          // warnings active until the next prompt's settle-all.
          //
          // Incidents that recovered MID-turn are already gone (see
          // `settleRetryIncidentsOnProgress`); this boundary catches the ones
          // still in flight at the end, plus the category-"unknown" notices
          // that progress deliberately skips.
          if (e.stop_reason === "end_turn") {
            dispatch({
              type: "SETTLE_SESSION_FAILURES",
              contextKey,
              scope: "warnings",
            })
          }
          dispatch({
            type: "STATUS_CHANGED",
            contextKey,
            status: "connected",
            stopReason: e.stop_reason,
          })
          // Detect pending question from tool calls in the completed turn
          const turnConn = storeRef.current.connections.get(contextKey)
          if (turnConn?.liveMessage) {
            const blocks = turnConn.liveMessage.content
            for (let i = blocks.length - 1; i >= 0; i--) {
              const block = blocks[i]
              if (block.type !== "tool_call") continue
              const normalized = inferLiveToolName({
                title: block.info.title,
                kind: block.info.kind,
                rawInput: block.info.raw_input,
                meta: block.info.meta,
              })
              if (normalized === "question") {
                const questionText = extractQuestionText(block.info.raw_input)
                if (questionText) {
                  dispatch({
                    type: "SET_PENDING_QUESTION",
                    contextKey,
                    pendingQuestion: {
                      tool_call_id: block.info.tool_call_id,
                      question: questionText,
                    },
                  })
                }
                break
              }
            }
          }
          // Send OS notification when the window state allows it — saying
          // how the turn actually ended. Every failed exit the backend
          // diagnoses has already sent its own `error` notification (the
          // error is raised just before this event), and "finished
          // responding" right behind it was only ever kept off screen by the
          // notifier's 400ms global gap; a cancelled turn is one the user
          // stopped, from this window. The failures with no `error` event
          // are the ones a typed terminal failure record (landed just before
          // this event) reports instead: the adapters' disguised `end_turn`,
          // and a prompt rejection carrying the record (codex-acp 2.14's
          // -32003 spend / usage limit, which ends `rejected`; a rejection
          // without one raised its `error`).
          {
            const rejected = e.stop_reason === "rejected"
            const nc =
              quiet || (e.stop_reason !== "end_turn" && !rejected)
                ? null
                : storeRef.current.connections.get(contextKey)
            if (nc) {
              const agentLabel = getAgentLabel(nc.agentType)
              const failure = latestActiveTerminalFailure(nc.sessionFailures)
              if (rejected && !failure) {
                // Notified by its own `error` event.
              } else if (failure) {
                void notifyDesktop(
                  "error",
                  sessionNotification(contextKey, {
                    body: t("notificationError", {
                      agent: agentLabel,
                      message:
                        failure.title.trim() ||
                        tChat("sessionFailure.category.unknown"),
                    }),
                    redactedBody: t("notificationErrorRedacted", {
                      agent: agentLabel,
                    }),
                  })
                )
                void requestWindowAttention("error")
              } else {
                void notifyDesktop(
                  "turn_complete",
                  sessionNotification(contextKey, {
                    body: t("notificationTurnComplete", { agent: agentLabel }),
                  })
                )
                void requestWindowAttention("turn_complete")
              }
            }
          }
          break
        }
        case "error": {
          flushStreamingQueue(contextKey)
          const nc = storeRef.current.connections.get(contextKey)
          const agentLabel = nc
            ? getAgentLabel(nc.agentType)
            : (e.agent_type as string)
          const { route, text, reason, evidence } = presentBackendError(
            t as unknown as AcpTranslate,
            e.code,
            e.message,
            e.details,
            agentLabel
          )

          // A verdict that the turn FAILED, or a prompt the agent rejected (no
          // code: the message is the agent's own), closes the turn with the
          // failure line (see `TURN_FAILED`). Store state, so even when
          // `quiet`; outside a turn the reducer ignores it.
          if (e.code === "turn_failed_empty_hook") {
            // A hook stopped the turn before any reply, as the agent said:
            // its words (the hook's reason included) close the turn, as a
            // typed record's do.
            dispatch({
              type: "TURN_FAILED",
              contextKey,
              message: e.message,
              fromAgent: true,
            })
          } else if (isFailedTurnVerdict(e.code)) {
            dispatch({
              type: "TURN_FAILED",
              contextKey,
              message: text,
              fromAgent: false,
            })
          } else if (!e.code) {
            dispatch({
              type: "TURN_FAILED",
              contextKey,
              message: rejectedPromptText(e.message),
              fromAgent: true,
            })
          }

          // Already shown by a transcript card (a failed compaction): the
          // event exists for the chat-channel bridges and the pet, not for us.
          if (route.kind === "transcript") break

          if (route.kind === "session") {
            // The session's state went wrong, so this is also its current
            // error until the next prompt (the connection-status popover) —
            // always the one localized line.
            dispatch({
              type: "ERROR",
              contextKey,
              message: text,
              level: route.level,
            })
          }
          // OS notification: only for a session that broke, and message-only —
          // notification centers persist their payload outside the app, so
          // agent output must not be forwarded there. The message can still
          // quote agent stderr for codes we don't recognize, which is what the
          // redacted variant drops.
          if (nc && !quiet && acpErrorNotifiesDesktop(route)) {
            void notifyDesktop(
              "error",
              sessionNotification(contextKey, {
                body: t("notificationError", {
                  agent: agentLabel,
                  message: text,
                }),
                redactedBody: t("notificationErrorRedacted", {
                  agent: agentLabel,
                }),
              })
            )
            void requestWindowAttention("error")
          }
          if (quiet) break
          const connKey = nc?.connectionId ?? contextKey
          if (isTurnFailureCode(e.code)) {
            // The same failed turn the adapter may also report as a typed
            // record — told once, together (see `notifyTurnFailure`).
            //
            // A refusal for credentials gets a Sign in button of its own:
            // claude-agent-acp 0.82.0 and codex-acp 2.0.0 stopped publishing
            // the AIR `access` record that used to carry it, and answer with
            // ACP's `authRequired` alone — which is all any non-AIR agent
            // ever sent. If an older adapter still sends the record, its
            // typed account (same button) takes this notification over.
            const signInAgentType = nc?.agentType
            notifyTurnFailure(connKey, {
              kind: "verdict",
              title: text,
              description: reason,
              explainedBy:
                e.code === "turn_failed_empty_hook" ? e.message : undefined,
              evidence,
              actions:
                e.code === "turn_failed_auth_required" && signInAgentType
                  ? [
                      {
                        label: tFailure("action.login"),
                        onClick: () => {
                          openSettingsWindow("agents", {
                            agentType: signInAgentType,
                          }).catch((err) => {
                            console.error(
                              "[AcpConnections] open agent settings:",
                              err
                            )
                          })
                        },
                      },
                    ]
                  : undefined,
            })
            break
          }
          const errorAgentType = nc?.agentType
          // Cursor refused a folder it does not trust: the fix is trusting it,
          // which only the user decides — the notification offers it, and says
          // what trusting allows.
          const untrustedFolder =
            e.code === "cursor_workspace_trust_required"
              ? cursorUntrustedFolder(e.message)
              : null
          // One per connection and code: the same refusal twice in a row, or
          // a second surface on the connection, refreshes it instead.
          const notificationKey = `acp-error:${connKey}:${e.code || e.message}`
          const refusedAttempt = untrustedFolder
            ? connectAttemptsRef.current.get(contextKey)
            : undefined
          notify({
            level: route.level,
            key: notificationKey,
            title: text,
            description: untrustedFolder
              ? t("backendErrors.cursorWorkspaceTrustRequiredDetail", {
                  agent: agentLabel,
                })
              : reason,
            evidence,
            actions: untrustedFolder
              ? [
                  {
                    label: t("actions.trustFolder"),
                    onClick: () => {
                      void trustCursorFolder({
                        contextKey,
                        connectionId: nc?.connectionId,
                        attempt: refusedAttempt,
                        refused: nc
                          ? {
                              agentType: nc.agentType,
                              workingDir: nc.workingDir,
                            }
                          : undefined,
                        refusalKey: notificationKey,
                        path: untrustedFolder,
                        agentLabel,
                      })
                    },
                  },
                ]
              : route.opensAgentSettings && errorAgentType
                ? [
                    {
                      label: t("actions.openAgentsSettings"),
                      onClick: () => {
                        openSettingsWindow("agents", {
                          agentType: errorAgentType,
                        }).catch((err) => {
                          console.error(
                            "[AcpConnections] open agent settings:",
                            err
                          )
                        })
                      },
                    },
                  ]
                : undefined,
          })
          break
        }
        case "session_load_failed": {
          flushStreamingQueue(contextKey)
          // Localize via the stable `code` field ("resource_not_found" —
          // JSON-RPC -32002 — plus "session_unavailable" and
          // "session_archived", both matched on the wire message, and
          // "session_busy", read from codex-acp's typed error reason or
          // matched on Kimi Code's session-lock message). Fall back
          // to the raw agent message so an unknown future code still surfaces
          // something intelligible rather than getting swallowed.
          const nc = storeRef.current.connections.get(contextKey)
          const agentLabel = nc ? getAgentLabel(nc.agentType) : ""
          // The one command that undoes `codex archive`, or null when there is
          // nothing runnable to offer. Derived once, outside the message, so
          // the banner can hand the user the exact string to paste instead of
          // relying on them transcribing a UUID out of prose that a one-line
          // strip may well have ellipsed away.
          //
          // The id comes off the event, not the raw RPC body: `session_id` IS
          // the session the load just failed for, so it is exact by
          // construction, while the body only spells it out by convention and
          // re-parsing it would drift the moment codex rewords the error.
          //
          // The classification is matched on the wire message, so it is not
          // codex-exclusive by construction. Only name the codex command when
          // codex is actually the agent — telling anyone else to run it would
          // be worse than saying nothing. They fall back to the agent's own
          // text, which already carries whatever recovery it wants to offer.
          //
          // The id is also shape-checked before it goes into the string. This
          // is a command we are inviting the user to paste into a shell, so it
          // must not be able to carry anything but a session id — a `session_id`
          // holding a space and a second word would become a second command.
          // Codex rollout ids are UUIDs; anything else falls back to the raw
          // message rather than composing a line we can't vouch for.
          const recoveryCommand =
            e.code === "session_archived" &&
            nc?.agentType === "codex" &&
            SESSION_UUID.test(e.session_id)
              ? `codex unarchive ${e.session_id}`
              : null
          const localizedMessage = (() => {
            switch (e.code) {
              case "resource_not_found":
                return t("backendErrors.sessionLoadResourceNotFound", {
                  agent: agentLabel,
                })
              case "session_unavailable":
                return t("backendErrors.sessionLoadUnavailable", {
                  agent: agentLabel,
                })
              // Unlike its neighbours this one is temporary and self-clearing,
              // so the message says what holds the session rather than what
              // went wrong, and what frees it. Two things can hold it: another
              // Codex client with the same session open (the app, the CLI or an
              // IDE extension), where freeing it can take quitting that client
              // because closing its tab does not always unload the thread; or
              // a fork codeg just made from it, which closes the parent and
              // leaves codex to unload it about a minute later. For Kimi Code
              // the holder is another Kimi process on the same home (its CLI,
              // `kimi web`, another codeg), which lets go 3 s after it goes
              // idle; the same advice holds.
              case "session_busy":
                return t("backendErrors.sessionLoadBusy", {
                  agent: agentLabel,
                })
              // codex keeps a conversation on the model provider it started
              // with. codeg's own Codex settings move the provider between the
              // ChatGPT login and a custom endpoint, so this is what reopening
              // an older conversation after such a switch meets. The fix is to
              // switch back, so the message says that, and quotes codex's
              // sentence, which names both providers.
              case "provider_mismatch":
                return t("backendErrors.sessionLoadProviderMismatch", {
                  agent: agentLabel,
                  detail: e.message,
                })
              case "session_archived":
                return recoveryCommand
                  ? t("backendErrors.sessionArchived", {
                      agent: agentLabel,
                      command: recoveryCommand,
                    })
                  : e.message
              default:
                return e.message
            }
          })()
          dispatch({
            type: "ACP_LOAD_ERROR",
            contextKey,
            message: localizedMessage,
            code: e.code,
            command: recoveryCommand,
          })
          break
        }
        case "available_commands":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "AVAILABLE_COMMANDS",
            contextKey,
            commands: e.commands,
          })
          break
        case "usage_update":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "USAGE_UPDATE",
            contextKey,
            usage: {
              used: e.used,
              size: e.size,
            },
            boundaryAt: e.received_at ?? Date.now(),
          })
          break
        case "prompt_suggestion":
          flushStreamingQueue(contextKey)
          dispatch({
            type: "PROMPT_SUGGESTION",
            contextKey,
            text: e.text?.trim() || null,
          })
          break
        case "remote_control":
          // After the reply it follows, which can still be in the stream queue.
          flushStreamingQueue(contextKey)
          dispatch({
            type: "REMOTE_CONTROL",
            contextKey,
            remoteControl: e.remote_control
              ? {
                  session_url: e.remote_control.session_url ?? null,
                  ...(e.remote_control.at_startup ? { at_startup: true } : {}),
                }
              : null,
          })
          break
      }
    },
    [
      dispatch,
      enqueueStreamingAction,
      flushPendingToolCallUpdates,
      flushStreamingQueue,
      noteTurnNotice,
      notifyTurnFailure,
      rememberResolvedIdentity,
      reportConfigOptionVerdict,
      scheduleToolCallUpdateFlush,
      retireTurnFailures,
      sessionFailureNotifyActions,
      sessionNotification,
      settleRetryIncidentsOnProgress,
      t,
      tChat,
      tFailure,
      trustCursorFolder,
    ]
  )

  // Latest-ref for the event handler, so nothing downstream has to depend on
  // `handleMappedEvent`'s identity. It closes over the i18n `t` / `tChat`,
  // which are only stable while the locale is unchanged — a language switch
  // (or any future unstable dep added to the callback) would otherwise churn
  // both the global `acp://event` subscription below and every
  // `setupAttachSubscription` consumer that hangs off `applyMappedEnvelope`.
  // Tauri's `listen` / `unlisten` are both async IPC, so re-running that
  // effect briefly leaves two listeners registered and every envelope is
  // delivered twice. Duplicate delivery is already idempotent — the
  // `lastAppliedSeq` guard below runs before the synchronous `EVENT_APPLIED`
  // dispatch — but the subscription should simply never churn in the first
  // place. See the mount-once regression test.
  const handleMappedEventRef = useRef(handleMappedEvent)
  useEffect(() => {
    handleMappedEventRef.current = handleMappedEvent
  })

  const pushMappedEvents = useCallback(
    (
      contextKey: string,
      events: readonly EventEnvelope[],
      source: AcpEventDeliverySource,
      flush = false
    ) => {
      if (events.length === 0) return
      lastActivityRef.current.set(contextKey, Date.now())
      const ingestor = eventIngestorRef.current
      if (!ingestor) {
        console.warn(
          "[acp-context] event ingestor not ready; dropping mapped events",
          { contextKey, count: events.length }
        )
        return
      }

      const isStreamingEnvelope = (
        event: EventEnvelope
      ): event is EventEnvelope & {
        type: "content_delta" | "thinking"
      } => event.type === "content_delta" || event.type === "thinking"
      const streamingOnly = events.every(isStreamingEnvelope)

      // A mixed replay (`user_message` + `content_delta` + `turn_complete`)
      // must stay one EventIngestor frame so completion pairing survives.
      // Desktop-sourced deltas (unmapped-buffer drain) also stay on the
      // ingestor so transcript frames keep `deliverySource: "desktop"`.
      // The flush window only holds live attach ticks (`emitAcpEvent`).
      // Replay (and desktop) must enter the ingestor so provenance survives
      // a deferred commit. Only live attach ticks use the flush window.
      const toolUpdatesOnly =
        source === "live" &&
        events.length > 0 &&
        events.every((event) => event.type === "tool_call_update")
      if (toolUpdatesOnly) {
        for (const envelope of events) {
          pendingMappedToolCallUpdates.current.push({
            contextKey,
            envelope,
            source,
          })
        }
        scheduleToolCallUpdateFlush()
        return
      }

      if (!streamingOnly || source !== "live") {
        flushStreamingQueue(contextKey)
        flushPendingToolCallUpdates()
        ingestor.pushMapped(contextKey, events, source)
        if (flush && !holdIngestorFlushForTests) ingestor.flushNow()
        return
      }

      flushPendingToolCallUpdates()
      for (const event of events) {
        if (!isStreamingEnvelope(event)) continue
        const stamped = prepareEventEnvelope(event)
        const conn = storeRef.current.connections.get(contextKey)
        if (
          gapRecoveryTimersRef.current.has(stamped.connection_id) ||
          (conn && stamped.seq > conn.lastAppliedSeq + 1)
        ) {
          ingestor.pushMapped(contextKey, [stamped], source)
          if (flush && !holdIngestorFlushForTests) ingestor.flushNow()
          continue
        }
        if (
          !stamped.parent_tool_use_id &&
          conn?.generationClockStartedAt == null
        ) {
          dispatch({
            type: "GENERATION_CLOCK_START",
            contextKey,
            at: requiredReceivedAt(stamped),
          })
        }
        if (conn && hasSettleableRetryIncident(conn.sessionFailures)) {
          dispatch({
            type: "SETTLE_SESSION_FAILURES",
            contextKey,
            scope: "retry_incidents",
          })
        }
        enqueueStreamingAction({
          type: stamped.type === "thinking" ? "THINKING" : "CONTENT_DELTA",
          contextKey,
          text: stamped.text,
          parentToolUseId: stamped.parent_tool_use_id ?? undefined,
          receivedAt: requiredReceivedAt(stamped),
        })
        dispatch({ type: "EVENT_APPLIED", contextKey, seq: stamped.seq })
        playEventSound(stamped)
        notifyRawSubscribers(stamped)
      }
    },
    [
      dispatch,
      enqueueStreamingAction,
      flushPendingToolCallUpdates,
      flushStreamingQueue,
      notifyRawSubscribers,
      scheduleToolCallUpdateFlush,
    ]
  )

  // Apply a single envelope through the ingestor (attach / buffered drain).
  const applyMappedEnvelope = useCallback(
    (
      contextKey: string,
      envelope: EventEnvelope,
      flush = true,
      source: "desktop" | "live" = "desktop"
    ) => {
      const conn = storeRef.current.connections.get(contextKey)
      if (conn && envelope.seq <= conn.lastAppliedSeq) return
      pushMappedEvents(contextKey, [envelope], source, flush)
    },
    [pushMappedEvents]
  )

  /**
   * Catch a desktop surface up, right after it hydrated and was routed, on
   * what arrived for its connection while the snapshot was in flight — in seq
   * order, the snapshot's own seq deduping whatever it already covered:
   *   - the unmapped buffer: events NO surface routed, applied as a first
   *     delivery (`applyMappedEnvelope` — one-shot effects, subscriber
   *     fan-out);
   *   - `echoes` (`beginHydrationEchoes`): events another surface already
   *     handled, applied to this one's state only, exactly as the listener
   *     applies them to a second route.
   */
  const applyHydrationBacklog = useCallback(
    (contextKey: string, connectionId: string, echoes: EventEnvelope[]) => {
      const backlog = [
        ...consumeBufferedEvents(connectionId).map((envelope) => ({
          envelope,
          echo: false,
        })),
        ...echoes.map((envelope) => ({ envelope, echo: true })),
      ].sort((a, b) => a.envelope.seq - b.envelope.seq)
      for (const { envelope, echo } of backlog) {
        if (!echo) {
          applyMappedEnvelope(contextKey, envelope)
          continue
        }
        const conn = storeRef.current.connections.get(contextKey)
        if (conn && envelope.seq <= conn.lastAppliedSeq) continue
        lastActivityRef.current.set(contextKey, Date.now())
        handleMappedEventRef.current(contextKey, envelope, true)
        dispatch({ type: "EVENT_APPLIED", contextKey, seq: envelope.seq })
      }
    },
    [applyMappedEnvelope, consumeBufferedEvents, dispatch]
  )

  // Re-seed `DelegationProvider` bindings from a snapshot's active_delegations.
  // `delegation_started` / `delegation_completed` are transient — they mutate
  // no SessionState field, so they are NOT in `to_snapshot()` and (on the
  // snapshot attach path) are never replayed. Without this, a web/server client
  // that cold-attaches, re-attaches after a broadcast lag, or refreshes
  // mid-delegation never establishes the live binding: the card shows a
  // premature "completed" and no "查看会话" until the child finally finishes.
  // We synthesize the same envelopes the broker emits live and fan them ONLY to
  // the JS event subscribers (DelegationProvider), bypassing applyMappedEnvelope
  // so we neither run the store reducer (which has no case for these) nor touch
  // `lastAppliedSeq` / trip the seq-dedup. Idempotent with any live/replayed
  // event for the same `parent_tool_use_id` (DelegationProvider overwrites the
  // binding and `attachDelegationChild` early-returns when already attached).
  //
  // Each seed is flagged `seededFromSnapshot`: the child it names is already
  // mid-turn, so a DelegationProvider attaching it for the first time hydrates
  // it from its own snapshot. On the desktop firehose nothing else would carry
  // what it did before this client attached — including a permission it is
  // parked on, which would then be unanswerable from here.
  const seedDelegationsFromSnapshot = useCallback(
    (
      connectionId: string,
      activeDelegations: ActiveDelegationState[],
      eventSeq: number
    ) => {
      const envelopes = buildDelegationSeedEnvelopes(
        connectionId,
        activeDelegations,
        eventSeq
      )
      for (const envelope of envelopes) {
        for (const ref of eventSubscribersRef.current) {
          try {
            ref.current(envelope, { seededFromSnapshot: true })
          } catch (err) {
            console.error(
              "[acp-context] delegation seed subscriber threw:",
              err
            )
          }
        }
      }
    },
    []
  )

  useLayoutEffect(() => {
    seedDelegationsFromSnapshotRef.current = seedDelegationsFromSnapshot
  }, [seedDelegationsFromSnapshot])

  const applyAcceptedEventEffects = useCallback(
    (
      event: EventEnvelope,
      byConnection: Map<string, AcceptedConnectionFrame>,
      previous: ConnectionsMap,
      next: ConnectionsMap,
      shadows: Map<string, SessionFailureRecord[]>,
      admittedTurnCompletes: ReadonlySet<string>
    ) => {
      const source = byConnection
        .get(event.connection_id)
        ?.eventDeliverySourceBySeq?.get(event.seq)
      // Missing provenance fails closed. Never treat it as desktop.
      const mayNotify = source === "desktop" || source === "live"
      const turnCompleteAdmitted =
        event.type === "turn_complete" &&
        admittedTurnCompletes.has(`${event.connection_id}:${event.seq}`)
      const part = byConnection.get(event.connection_id)
      const translate = t as unknown as AcpTranslate
      const contextKey = resolveContextKeyForConnection(
        event.connection_id,
        part?.contextKey ?? event.connection_id,
        reverseMapRef.current,
        previous
      )
      const pre = previous.get(contextKey)
      const resolvedKey = pre
        ? contextKey
        : resolveContextKeyForConnection(
            event.connection_id,
            part?.contextKey ?? event.connection_id,
            reverseMapRef.current,
            next
          )
      // Prefer the pre-frame connection. A connection created in this frame
      // is only on the post-commit map.
      const conn = pre ?? next.get(resolvedKey)
      // The row `prepareEventFrame` updates. Two store rows can share one
      // connectionId; the first of those is not this surface's watermark.
      const shadowKey = pre ? contextKey : resolvedKey
      const shadow = (): SessionFailureRecord[] => {
        const existing = shadows.get(shadowKey)
        if (existing) return existing
        const seeded = pre?.sessionFailures.slice() ?? []
        shadows.set(shadowKey, seeded)
        return seeded
      }
      const replaceShadow = (table: SessionFailureRecord[]) => {
        shadows.set(shadowKey, table)
      }
      const notifySession = (
        kind: Parameters<typeof notifyDesktop>[0],
        content: { body: string; redactedBody?: string }
      ) => {
        void notifyDesktop(kind, sessionNotification(shadowKey, content))
        // Taskbar / Dock attention rides along with every desktop alert.
        // Replay sources never reach here (`mayNotify` is live or desktop).
        void requestWindowAttention(kind)
      }

      // One owner: live streaming deltas that bypass the ingestor play in
      // `pushMappedEvents`. Everything accepted into this frame plays here.
      // A refused turn_complete is not an accepted completion.
      if (
        mayNotify &&
        (event.type !== "turn_complete" || turnCompleteAdmitted)
      ) {
        playEventSound(event)
      }

      switch (event.type) {
        case "session_started":
          rememberResolvedIdentity(shadowKey, { sessionId: event.session_id })
          break
        case "conversation_linked":
          if (event.conversation_id > 0) {
            rememberResolvedIdentity(shadowKey, {
              conversationId: event.conversation_id,
            })
          }
          break
        case "status_changed":
          if (event.status === "prompting") {
            replaceShadow(settleSessionFailures(shadow(), "all"))
            retireTurnFailures(conn?.connectionId ?? event.connection_id)
          }
          break
        case "content_delta":
        case "thinking":
        case "tool_call":
          replaceShadow(settleSessionFailures(shadow(), "retry_incidents"))
          break
        case "turn_complete": {
          if (!turnCompleteAdmitted) break
          if (event.stop_reason === "end_turn") {
            replaceShadow(settleSessionFailures(shadow(), "warnings"))
          }
          const rejected = event.stop_reason === "rejected"
          if (
            !mayNotify ||
            (event.stop_reason !== "end_turn" && !rejected) ||
            !conn
          ) {
            break
          }
          const agentLabel = getAgentLabel(conn.agentType)
          const failure = latestActiveTerminalFailure(shadow())
          if (rejected && !failure) {
            // Notified by its own `error` event.
          } else if (failure) {
            void notifySession("error", {
              body: translate("notificationError", {
                agent: agentLabel,
                message: failure.title.trim() || tFailure("category.unknown"),
              }),
              redactedBody: translate("notificationErrorRedacted", {
                agent: agentLabel,
              }),
            })
          } else {
            void notifySession("turn_complete", {
              body: translate("notificationTurnComplete", {
                agent: agentLabel,
              }),
            })
          }
          break
        }
        case "question_request":
          if (
            mayNotify &&
            conn &&
            !delegatesQuestion(
              (next.get(shadowKey) ?? conn).askDelegate,
              event.questions
            )
          ) {
            void notifySession("question_request", {
              body: translate("notificationQuestion", {
                agent: getAgentLabel(conn.agentType),
              }),
            })
          }
          break
        case "plan_approval_request":
          if (
            mayNotify &&
            conn &&
            !delegatesPlan((next.get(shadowKey) ?? conn).askDelegate)
          ) {
            void notifySession("permission_request", {
              body: translate("notificationPlanApproval", {
                agent: getAgentLabel(conn.agentType),
              }),
            })
          }
          break
        case "permission_request":
          if (
            mayNotify &&
            conn &&
            !delegatesPermission(
              (next.get(shadowKey) ?? conn).askDelegate,
              event.tool_call,
              event.options
            )
          ) {
            const agentLabel = getAgentLabel(conn.agentType)
            void notifySession("permission_request", {
              body: `${agentLabel}: ${tChat("permissionDialog.subtitle")}`,
            })
          }
          break
        case "background_activity":
          if (mayNotify && conn && event.settled && event.settled.length > 0) {
            const finished = event.settled.filter((item) => !item.interim)
            if (finished.length === 0) break
            const agentLabel = getAgentLabel(conn.agentType)
            const count = finished.length
            const many = tChat("backgroundTasks.notifySettledMany", {
              agent: agentLabel,
              count,
            })
            const single = finished[0]!
            void notifySession("background_task", {
              body:
                count === 1
                  ? `${agentLabel}: ${
                      single.summary ??
                      tChat("backgroundTasks.settledFallback", {
                        status: single.status,
                      })
                    }`
                  : many,
              redactedBody:
                count === 1
                  ? tChat("backgroundTasks.notifySettledOne", {
                      agent: agentLabel,
                    })
                  : many,
            })
          }
          break
        case "tool_watchdog_changed": {
          const projection = event.projection
          if (
            mayNotify &&
            conn &&
            (projection.phase === "warning" || projection.phase === "grace") &&
            getTransport().isDesktop()
          ) {
            const fn = folderNameRef.current
            maybeNotifyToolWatchdog(
              projection.lease_id,
              projection.version,
              fn ? `${fn} - DrawCode` : "DrawCode",
              `${getAgentLabel(conn.agentType)}: a foreground tool appears stalled`,
              conn.conversationId ?? null
            )
          }
          break
        }
        case "session_failure": {
          const table = shadow()
          const stored = table.find((f) => f.id === event.record.id)
          const noticeKind = sessionFailureNotice(stored, event.record)
          replaceShadow(upsertSessionFailure(table, event.record))
          if (!mayNotify || noticeKind == null || !conn) break
          const headline = splitHeadline(
            event.record.title,
            event.record.details
          )
          const title = translate("noticeTitle", {
            agent: getAgentLabel(conn.agentType),
            title:
              headline?.title ??
              tFailure(sessionFailureCategoryLabelKey(event.record.category)),
          })
          const description = headline
            ? headline.description
            : event.record.details?.trim() || undefined
          if (noticeKind === "advisory") {
            notify({
              level: "warning",
              key: `acp-failure:${conn.connectionId}:${event.record.id}`,
              title,
              description,
            })
            break
          }
          notifyTurnFailure(conn.connectionId, {
            kind: "typed",
            recordId: event.record.id,
            title,
            description,
            actions: conn.isViewer
              ? []
              : sessionFailureNotifyActions(
                  conn.connectionId,
                  conn.agentType,
                  event.record
                ),
          })
          break
        }
        case "session_notice": {
          if (!mayNotify) break
          const notice = presentSessionNotice(
            conn?.connectionId ?? event.connection_id,
            event.notice
          )
          if (!notice) break
          notify({
            level: notice.level,
            key: notice.id,
            title: conn
              ? translate("noticeTitle", {
                  agent: getAgentLabel(conn.agentType),
                  title: notice.title,
                })
              : notice.title,
            description: notice.description,
          })
          // An empty turn this notice accounts for ends on a verdict that
          // restates it; that verdict takes this notification over.
          if (notice.level !== "info") {
            noteTurnNotice(
              conn?.connectionId ?? event.connection_id,
              notice.id,
              notice.title
            )
          }
          break
        }
        case "config_option_rejected": {
          if (!mayNotify) break
          const agentType = conn?.agentType
          const option = localizeConfigOptionLabel(
            agentType,
            event.config_id,
            event.option_name,
            vocabularyT
          )
          const value = (id: string | undefined, fallback: string) =>
            localizeConfigValueLabel(
              agentType,
              event.config_id,
              id,
              fallback,
              vocabularyT
            )
          notify({
            level: "warning",
            key: `acp-config-adjusted:${conn?.connectionId ?? event.connection_id}:${event.config_id}`,
            title: translate("configOptionAdjusted", {
              agent: agentType ? getAgentLabel(agentType) : "",
              option,
              requested: value(event.requested_value, event.requested),
              actual: value(event.actual_value, event.actual),
            }),
          })
          break
        }
        case "error": {
          const agentLabel = conn
            ? getAgentLabel(conn.agentType)
            : getAgentLabel(event.agent_type as AgentType)
          const presented = presentBackendError(
            translate,
            event.code,
            event.message,
            event.details,
            agentLabel
          )
          if (presented.route.kind === "transcript") break
          if (mayNotify && conn && acpErrorNotifiesDesktop(presented.route)) {
            void notifySession("error", {
              body: translate("notificationError", {
                agent: agentLabel,
                message: presented.text,
              }),
              redactedBody: translate("notificationErrorRedacted", {
                agent: agentLabel,
              }),
            })
          }
          if (!mayNotify) break
          const connKey = conn?.connectionId ?? event.connection_id
          if (isTurnFailureCode(event.code)) {
            // A credential refusal gets its own Sign in button: newer adapters
            // answer with ACP `authRequired` alone. A typed AIR record, when
            // one still arrives, takes this notification over.
            const signInAgentType = conn?.agentType
            notifyTurnFailure(connKey, {
              kind: "verdict",
              title: presented.text,
              description: presented.reason,
              explainedBy:
                event.code === "turn_failed_empty_hook"
                  ? event.message
                  : undefined,
              evidence: presented.evidence,
              actions:
                event.code === "turn_failed_auth_required" && signInAgentType
                  ? [
                      {
                        label: tFailure("action.login"),
                        onClick: () => {
                          openSettingsWindow("agents", {
                            agentType: signInAgentType,
                          }).catch((err) => {
                            console.error(
                              "[AcpConnections] open agent settings:",
                              err
                            )
                          })
                        },
                      },
                    ]
                  : undefined,
            })
            break
          }
          const errorAgentType = conn?.agentType
          // Cursor refused a folder it does not trust: the fix is trusting it,
          // which only the user decides — the notification offers it, and says
          // what trusting allows.
          const untrustedFolder =
            event.code === "cursor_workspace_trust_required"
              ? cursorUntrustedFolder(event.message)
              : null
          const notificationKey = `acp-error:${connKey}:${event.code || event.message}`
          const refusedAttempt = untrustedFolder
            ? connectAttemptsRef.current.get(shadowKey)
            : undefined
          notify({
            level: presented.route.level,
            key: notificationKey,
            title: presented.text,
            description: untrustedFolder
              ? translate("backendErrors.cursorWorkspaceTrustRequiredDetail", {
                  agent: agentLabel,
                })
              : presented.reason,
            evidence: presented.evidence,
            actions: untrustedFolder
              ? [
                  {
                    label: translate("actions.trustFolder"),
                    onClick: () => {
                      void trustCursorFolder({
                        contextKey: shadowKey,
                        connectionId: conn?.connectionId,
                        attempt: refusedAttempt,
                        refused: conn
                          ? {
                              agentType: conn.agentType,
                              workingDir: conn.workingDir,
                            }
                          : undefined,
                        refusalKey: notificationKey,
                        path: untrustedFolder,
                        agentLabel,
                      })
                    },
                  },
                ]
              : presented.route.opensAgentSettings && errorAgentType
                ? [
                    {
                      label: translate("actions.openAgentsSettings"),
                      onClick: () => {
                        openSettingsWindow("agents", {
                          agentType: errorAgentType,
                        }).catch((err) => {
                          console.error(
                            "[AcpConnections] open agent settings:",
                            err
                          )
                        })
                      },
                    },
                  ]
                : undefined,
          })
          break
        }
        case "plugin_load_failures": {
          if (!mayNotify) break
          const agentType: AgentType = conn?.agentType ?? "claude_code"
          const failures = presentPluginLoadFailures(agentType, event.failures)
          if (!failures) break
          notify({
            level: "warning",
            key: failures.key,
            title: translate("pluginLoadFailedTitle", {
              agent: getAgentLabel(agentType),
              count: failures.count,
            }),
            description: failures.description,
          })
          break
        }
        default:
          break
      }
    },
    [
      noteTurnNotice,
      notifyTurnFailure,
      rememberResolvedIdentity,
      retireTurnFailures,
      sessionFailureNotifyActions,
      sessionNotification,
      t,
      tChat,
      tFailure,
      vocabularyT,
    ]
  )

  useLayoutEffect(() => {
    applyAcceptedEventEffectsRef.current = applyAcceptedEventEffects
  }, [applyAcceptedEventEffects])

  // Present a snapshot's `last_error` the way the live `error` event would
  // have been presented, before the patch hydrates the store.
  //
  // The wire carries the backend's raw English message plus its stable code;
  // hydrating that as-is made a refreshed browser (or a second client, or a
  // cold attach mid-session) show a different, untranslated sentence than the
  // client that watched the error happen. And only a `session`-kind error is
  // session state at all: an action verdict or a transcript card, replayed as
  // the session's standing error, would invent a problem.
  //
  // Held in a ref: the attach/hydrate callbacks below are deliberately
  // identity-stable (an empty dep array keeps a re-render from tearing down
  // and re-establishing live subscriptions), so they must not close over a
  // `t`-dependent callback directly.
  const presentSnapshotPatch = useCallback(
    (contextKey: string, patch: SnapshotPatch): SnapshotPatch => {
      // `null` is "no error". A patch that omits the field (test doubles, an
      // older snapshot) is the same: there is nothing to localize.
      if (typeof patch.lastError !== "string") return patch
      const route = routeAcpError(patch.lastErrorCode)
      const conn = storeRef.current.connections.get(contextKey)
      if (route.kind !== "session") {
        // Never session state when it happened. The backend keeps only its
        // LATEST error, so this says nothing about a session error from before
        // it — keep whatever this client still holds (a fresh client simply
        // holds nothing).
        return {
          ...patch,
          lastError: conn?.error ?? null,
          lastErrorLevel: conn?.errorLevel ?? "error",
        }
      }
      const translate = t as unknown as AcpTranslate
      const { text } = presentBackendError(
        translate,
        patch.lastErrorCode,
        patch.lastError,
        null,
        conn ? getAgentLabel(conn.agentType) : ""
      )
      return { ...patch, lastError: text, lastErrorLevel: route.level }
    },
    [t]
  )

  useLayoutEffect(() => {
    presentSnapshotPatchRef.current = presentSnapshotPatch
  }, [presentSnapshotPatch])

  // Open a Subscribe-with-Snapshot stream for `connectionId` and route its
  // frames into the store under `contextKey`. Returns the subscription
  // handle for cleanup, or `null` when the active transport doesn't
  // implement the attach protocol (caller falls back to the legacy
  // snapshot-fetch + global-listener flow).
  //
  // The subscription survives WS reconnects automatically — see
  // `WebEventStream.reattachAll`. Detach reasons are handled here:
  //   - lagged / server_shutdown: re-attach with current cursor so the
  //     consumer doesn't have to think about transient disconnects
  //   - connection_gone: terminal; clean up store entry and let the next
  //     user interaction surface the failure
  const recoverAfterSnapshotHydrate = useCallback(
    (
      contextKey: string,
      patch: SnapshotPatch,
      options: {
        isInitialColdHydrate: boolean
        recoverBackgroundDetail: boolean
        resetBackgroundTranscript: boolean
        leftoverRuntimeIds: readonly number[]
      }
    ) => {
      const applied = storeRef.current.connections.get(contextKey)
      const leftoverIds = options.leftoverRuntimeIds
      const shouldRecoverBackground =
        options.recoverBackgroundDetail || options.resetBackgroundTranscript
      const omittedToolCalls =
        patch.snapshotOmittedToolCalls ??
        patch.liveMessage?.snapshotOmittedToolCalls ??
        0
      const omittedLiveRefs =
        patch.snapshotOmittedLiveToolRefs ??
        patch.liveMessage?.snapshotOmittedLiveToolRefs ??
        0
      // A live message that survived hydrate is not a reason to skip disk
      // when the snapshot itself says tool calls were left out.
      const snapshotToolGap =
        patch.liveMessage != null &&
        (omittedToolCalls > 0 || omittedLiveRefs > 0)
      const shouldRefetch =
        shouldRecoverBackground ||
        snapshotToolGap ||
        (options.isInitialColdHydrate && leftoverIds.length > 0)
      if (!shouldRefetch && leftoverIds.length === 0) return

      const refetchIds = new Set<number>(
        options.isInitialColdHydrate ? leftoverIds : []
      )
      if (shouldRecoverBackground || snapshotToolGap) {
        const backgroundId = resolveBackgroundHydrateConversationId(patch)
        if (backgroundId != null) refetchIds.add(backgroundId)
      }

      if (shouldRefetch && refetchIds.size > 0) {
        const runtimeActions = useConversationRuntimeStore.getState().actions
        if (options.resetBackgroundTranscript) {
          for (const runtimeConversationId of refetchIds) {
            runtimeActions.applyBackgroundActivity(
              runtimeConversationId,
              [],
              0,
              true
            )
          }
        }
        for (const runtimeConversationId of refetchIds) {
          runtimeActions.refetchDetail(runtimeConversationId, {
            preserveLive: true,
          })
        }
      }

      // Cursor session/load can land Prompting with no live turn after a
      // completed end_turn. Flip to connected so PR #16/#17 leftover-live
      // settle (and the composer) can run. Skip when the snapshot still
      // carries an in-flight assistant — that is a real mid-turn reconnect.
      if (
        options.isInitialColdHydrate &&
        leftoverIds.length > 0 &&
        applied?.status === "prompting" &&
        applied.liveMessage == null
      ) {
        dispatch({
          type: "STATUS_CHANGED",
          contextKey,
          status: "connected",
        })
      }
    },
    [dispatch]
  )

  const setupAttachSubscription = useCallback(
    (
      contextKey: string,
      connectionId: string,
      sinceSeq: number | undefined,
      reconnectMode: "resume" | "cold" = "resume",
      shared?: { generation: number; leaseId: string }
    ): EventStreamSubscription | null => {
      const stream = getEventStream()
      if (!stream) return null

      // Reattaching an already-owned connection must retain its heartbeat
      // binding even when the caller only knows the connection id.
      const existing = storeRef.current.connections.get(contextKey)
      if (
        !shared &&
        existing?.connectionId === connectionId &&
        existing.sharedSession
      ) {
        shared = {
          generation: existing.sharedSession.generation,
          leaseId: existing.sharedSession.leaseId,
        }
      }

      let activeSub: EventStreamSubscription | null = null
      let lastBackgroundDetailRevision = 0
      let lastBackgroundTranscriptGeneration = 0
      let hasAppliedSnapshot = false
      const handlers: AttachHandlers = {
        onSnapshot: (snapshot) => {
          const record = attachRetryRef.current.get(contextKey)
          if (record) record.autoRetryUsed = false
          // Land anything still coalescing BEFORE the snapshot replaces the
          // live message. This handler also runs on an attach-stream
          // RECONNECT, mid-turn, so deltas from before the drop can still be
          // queued — and the hydrate would swap `liveMessage` out from under
          // them, so the flush that follows would append a run the snapshot
          // already contains, duplicating it on screen.
          //
          // Flush, not discard: `HYDRATE_FROM_SNAPSHOT` has a stale-snapshot
          // branch that merges selector fields only and leaves `liveMessage`
          // untouched, so discarding would silently drop prose nothing else
          // redelivers. Flushing is what the queue's contract asks for anyway
          // — every path that reads or replaces `liveMessage` from outside
          // should see the same state it would have seen with no coalescing
          // at all.
          flushStreamingQueue(contextKey)
          const rawPatch = denormalizeSnapshot(snapshot)
          const patch = presentSnapshotPatchRef.current(contextKey, rawPatch)
          const detailRevision = patch.backgroundDetailRevision ?? 0
          const transcriptGeneration = patch.backgroundTranscriptGeneration ?? 0
          const recoverBackgroundDetail =
            detailRevision > lastBackgroundDetailRevision
          const resetBackgroundTranscript =
            transcriptGeneration > lastBackgroundTranscriptGeneration
          lastBackgroundDetailRevision = Math.max(
            lastBackgroundDetailRevision,
            detailRevision
          )
          lastBackgroundTranscriptGeneration = Math.max(
            lastBackgroundTranscriptGeneration,
            transcriptGeneration
          )
          const isInitialColdHydrate =
            !hasAppliedSnapshot &&
            (reconnectMode === "cold" || sinceSeq === undefined)
          hasAppliedSnapshot = true
          const leftoverRuntimeIds = leftoverLiveRuntimeIdsForHydrate(
            storeRef.current.connections.get(contextKey),
            patch
          )
          dispatch({ type: "HYDRATE_FROM_SNAPSHOT", contextKey, patch })
          lastActivityRef.current.set(contextKey, Date.now())
          seedDelegationsFromSnapshot(
            patch.connectionId,
            patch.activeDelegations,
            patch.eventSeq
          )
          // Feed cursor back so a queued batch drops old events.
          const applied = storeRef.current.connections.get(contextKey)
          const resumeSeq =
            applied?.connectionId === connectionId
              ? applied.lastAppliedSeq
              : patch.eventSeq
          eventIngestorRef.current?.resumeConnection(connectionId, resumeSeq)
          recoverAfterSnapshotHydrate(contextKey, patch, {
            isInitialColdHydrate,
            recoverBackgroundDetail,
            resetBackgroundTranscript,
            leftoverRuntimeIds,
          })
        },
        onReplay: (events, _highWaterSeq, resumedFromSeq) => {
          // Catching up on a gap (reconnect / lagged detach) re-delivers events
          // that already happened. They belong in the UI, but replaying them
          // must not fire a burst of cues for turns that finished minutes ago.
          // Doubly true of OS notifications, which unlike a tone stay in the
          // notification centre until the user clears them by hand — and of
          // toasts, which would re-announce every notice of the gap at once,
          // and of a taskbar flash for a prompt that was answered long ago.
          envelopeEffectsMutedRef.current += 1
          try {
            withEventSoundsSuppressed(() =>
              withDesktopNotificationsSuppressed(() =>
                withWindowAttentionSuppressed(() => {
                  pushMappedEvents(
                    contextKey,
                    events,
                    resumedFromSeq == null
                      ? "untrusted_replay"
                      : "resume_replay",
                    true
                  )
                })
              )
            )
          } finally {
            envelopeEffectsMutedRef.current -= 1
          }
        },
        onEvent: (envelope) => {
          applyMappedEnvelope(contextKey, envelope, true, "live")
        },
        onAttachError: (code, retryable) => {
          // Agent is still alive; only this attach frame failed. Keep
          // canonical state and wait for a new WS ready or an explicit retry.
          attachSubscriptionsRef.current.delete(contextKey)
          dispatch({
            type: "ATTACH_ERROR",
            contextKey,
            code,
            retryable,
          })
        },
        onDetached: (reason) => {
          if (reason === "lagged" || reason === "server_shutdown") {
            const conn = storeRef.current.connections.get(contextKey)
            const newSinceSeq = conn?.lastAppliedSeq
            const cursorOption =
              newSinceSeq !== undefined ? { sinceSeq: newSinceSeq } : {}
            const newSub = stream.attach(
              connectionId,
              reconnectMode === "cold"
                ? {
                    ...cursorOption,
                    reconnectMode: "cold",
                    ...(shared ? { shared } : {}),
                  }
                : {
                    ...cursorOption,
                    ...(shared ? { shared } : {}),
                  },
              handlers
            )
            activeSub = newSub
            attachSubscriptionsRef.current.set(contextKey, newSub)
            return
          }
          if (
            shared &&
            (reason === "lease_expired" ||
              reason === "generation_stale" ||
              reason === "session_replaced")
          ) {
            // New conversations connect with no sessionId. Capture the live
            // SessionStarted / snapshot id before the store entry goes away
            // so this auto-reconnect can session/load instead of session/new.
            // Cursor advertises resume=false; a null id looks like a storm.
            captureIdentityBeforeRemoval(contextKey)
            const request = lastConnectParamsRef.current.get(contextKey)
            const cursor =
              storeRef.current.connections.get(contextKey)?.lastAppliedSeq
            if (request && cursor != null) {
              lastConnectParamsRef.current.set(contextKey, {
                ...request,
                sharedReconnect: {
                  generation: shared.generation,
                  sinceSeq: cursor,
                },
              })
            }
            const reconnect =
              lastConnectParamsRef.current.get(contextKey) ?? request
            attachSubscriptionsRef.current.delete(contextKey)
            attachRetryRef.current.delete(contextKey)
            acpReleaseLease(
              connectionId,
              shared.generation,
              shared.leaseId
            ).catch(() => {})
            dispatch({ type: "CONNECTION_REMOVED", contextKey })
            if (reconnect) {
              queueMicrotask(() => {
                connectRef
                  .current?.(
                    contextKey,
                    reconnect.agentType,
                    reconnect.workingDir,
                    reconnect.sessionId,
                    reconnect.conversationId,
                    reconnect.delegationRouteOverride,
                    reconnect.ownerOperationId,
                    reconnect.intent,
                    reconnect.retryObserverDiscovery
                  )
                  .catch(() => {})
              })
            }
            return
          }
          // Terminal detach (connection_gone): remove canonical state and every
          // tab alias that pointed at it so a later owner reconnect under the
          // tab key can resolve/getConnection correctly.
          attachSubscriptionsRef.current.delete(contextKey)
          attachRetryRef.current.delete(contextKey)
          clearAliasesPointingTo(contextKey)
          reverseMapRef.current.delete(connectionId)
          pendingUnmappedEventsRef.current.delete(connectionId)
          lastActivityRef.current.delete(contextKey)
          // Still in a turn here: the turn ended without this client.
          const gone = storeRef.current.connections.get(contextKey)
          if (gone?.status === "prompting") noteTurnEndedUnseen(gone)
          captureIdentityBeforeRemoval(contextKey)
          removeDeadCanonicalAndFireHandoff(contextKey, connectionId)
        },
      }

      // Only pass reconnectMode when cold so ordinary resume subscriptions keep
      // the historical attach options shape (`{ sinceSeq }` only).
      const cursorOption = sinceSeq !== undefined ? { sinceSeq } : {}
      activeSub = stream.attach(
        connectionId,
        reconnectMode === "cold"
          ? {
              ...cursorOption,
              reconnectMode: "cold",
              ...(shared ? { shared } : {}),
            }
          : { ...cursorOption, ...(shared ? { shared } : {}) },
        handlers
      )
      attachSubscriptionsRef.current.set(contextKey, activeSub)
      const prior = attachRetryRef.current.get(contextKey)
      attachRetryRef.current.set(contextKey, {
        connectionId,
        sinceSeq,
        reconnectMode,
        shared,
        autoRetryUsed: prior?.autoRetryUsed ?? false,
      })
      return activeSub
    },
    [
      applyMappedEnvelope,
      captureIdentityBeforeRemoval,
      clearAliasesPointingTo,
      dispatch,
      pushMappedEvents,
      recoverAfterSnapshotHydrate,
      flushStreamingQueue,
      seedDelegationsFromSnapshot,
    ]
  )

  // Tear down an attach subscription: detach the WS subscription so the
  // server-side forwarder task exits, and clear the local handle.
  // Idempotent — safe to call from disconnect, idle sweep, REKEY, and
  // REMOVE_ALL paths without checking whether a sub exists. No-op for
  // legacy (Tauri) connections that never went through
  // `setupAttachSubscription`.
  const teardownAttachSubscription = useCallback((contextKey: string) => {
    const sub = attachSubscriptionsRef.current.get(contextKey)
    attachRetryRef.current.delete(contextKey)
    if (!sub) return
    attachSubscriptionsRef.current.delete(contextKey)
    try {
      sub.detach()
    } catch (err) {
      console.warn("[acp-context] attach detach threw:", err)
    }
  }, [])

  const retryAttachNow = useCallback(
    (contextKey: string, isAuto = false) => {
      const canonical = observerAliasesRef.current.get(contextKey) ?? contextKey
      const record = attachRetryRef.current.get(canonical)
      if (!record) return
      const conn = storeRef.current.connections.get(canonical)
      if (!conn?.attachError?.retryable) return
      if (isAuto && record.autoRetryUsed) return
      if (isAuto) record.autoRetryUsed = true
      const errorCode = conn.attachError.code
      const sinceSeq =
        errorCode === "snapshot_budget_exceeded"
          ? undefined
          : conn.lastAppliedSeq > 0
            ? conn.lastAppliedSeq
            : record.sinceSeq
      const reconnectMode =
        errorCode === "snapshot_budget_exceeded" ? "cold" : record.reconnectMode
      dispatch({ type: "CLEAR_ATTACH_ERROR", contextKey: canonical })
      setupAttachSubscription(
        canonical,
        record.connectionId,
        sinceSeq,
        reconnectMode,
        record.shared
      )
    },
    [dispatch, setupAttachSubscription]
  )

  useLayoutEffect(() => {
    retryAttachRef.current = retryAttachNow
  }, [retryAttachNow])

  const retryAttach = useCallback(
    (contextKey: string) => {
      retryAttachNow(contextKey, false)
    },
    [retryAttachNow]
  )

  useEffect(() => {
    const unsub = getTransport().onReconnect?.(() => {
      for (const key of [...attachRetryRef.current.keys()]) {
        retryAttachRef.current(key, true)
      }
    })
    return () => {
      unsub?.()
    }
  }, [])

  // The desktop subscription is process-global for this provider mount. Keep
  // callbacks current without rebuilding the async listener when translations
  // or lifecycle closures change during a render.
  const desktopListenerCallbacksRef = useRef({
    commitEventFrame,
    handleSequenceGap,
    handleDesktopDeliveryFailure,
    t,
  })
  useEffect(() => {
    desktopListenerCallbacksRef.current = {
      commitEventFrame,
      handleSequenceGap,
      handleDesktopDeliveryFailure,
      t,
    }
  })

  // One EventIngestor for desktop + attach. Desktop also subscribes via
  // subscribeDesktopAcpEvents (never hot-switches after failure).
  useEffect(() => {
    let cancelled = false
    let unsubDesktop: (() => void) | null = null

    const buildIngestor = () =>
      new EventIngestor({
        resolveContextKey: (connectionId) =>
          reverseMapRef.current.get(connectionId)?.values().next().value ??
          null,
        readCursor: (contextKey) =>
          storeRef.current.connections.get(contextKey)?.lastAppliedSeq ?? 0,
        commit: (frame) => {
          desktopListenerCallbacksRef.current.commitEventFrame(frame)
        },
        onGap: (gap) => {
          desktopListenerCallbacksRef.current.handleSequenceGap(gap)
        },
        onDuplicate: (info) => {
          if (
            streamingPerfRecorder.isActive() &&
            streamingPerfRecorder.matchesTargetConnection(info.connectionId)
          ) {
            streamingPerfRecorder.markFrontendDuplicate()
          }
        },
        onUnmapped: (event) => {
          bufferUnmappedEvent(event)
        },
        scheduleFrame: (cb) => requestAnimationFrame(cb),
        cancelFrame: (handle) => cancelAnimationFrame(handle),
      })

    const start = async () => {
      listenerPhaseRef.current = "starting"
      listenerInitErrorRef.current = null

      // Re-read durable flag (Provider remount after soft reload).
      if (readDesktopDeliveryFailed()) {
        desktopDeliveryFailedRef.current = true
      }

      if (desktopDeliveryFailedRef.current) {
        // Terminal failure: do not re-subscribe (no hot-switch / no legacy).
        settleListenerWaiters(
          "failed",
          new Error("Desktop ACP delivery previously failed; restart the app")
        )
        return
      }

      const hasAttachStream = getEventStream() !== null

      if (hasAttachStream) {
        // Web / remote: no Tauri capability command; explicit legacy snapshot.
        try {
          initializeStreamingPerformanceConfig(LEGACY_DISABLED_CAPABILITIES)
        } catch {
          // Already initialized in this process (HMR / remount).
        }
        if (cancelled) {
          settleListenerWaiters("cancelled")
          return
        }
        const ingestor = buildIngestor()
        eventIngestorRef.current = ingestor
        settleListenerWaiters("ready")
        return
      }

      // Desktop firehose path.
      // Never invent a delivery mode: if capability query fails we fail closed
      // rather than assume legacy while the backend may be emitting batches.
      let capabilities: DesktopDeliveryCapabilities | null = null
      if (getTransport().isDesktop()) {
        const maxAttempts = 3
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            capabilities = await acpGetDesktopDeliveryCapabilities()
            break
          } catch (err) {
            console.warn(
              `[acp-context] desktop delivery capabilities failed (attempt ${attempt}/${maxAttempts})`,
              err
            )
            if (attempt < maxAttempts) {
              await new Promise((r) => setTimeout(r, 50 * attempt))
            }
          }
        }
        if (!capabilities) {
          console.error(
            "[acp-context] desktop delivery capabilities unavailable; listener failed"
          )
          const err = new Error(
            "Could not negotiate desktop event delivery. Restart the app."
          )
          pushAlertRef.current(
            "error",
            desktopListenerCallbacksRef.current.t("eventErrorTitle"),
            desktopListenerCallbacksRef.current.t(
              "desktopDeliveryNegotiateFailed"
            )
          )
          if (!cancelled) settleListenerWaiters("failed", err)
          return
        }
      } else {
        capabilities = LEGACY_DISABLED_CAPABILITIES
      }
      if (cancelled) {
        settleListenerWaiters("cancelled")
        return
      }
      try {
        capabilities = initializeStreamingPerformanceConfig(capabilities)
      } catch {
        // Already initialized with the same snapshot.
        capabilities =
          getStreamingPerformanceConfig() ?? LEGACY_DISABLED_CAPABILITIES
      }
      if (cancelled) {
        settleListenerWaiters("cancelled")
        return
      }

      const ingestor = buildIngestor()
      eventIngestorRef.current = ingestor

      try {
        unsubDesktop = await subscribeDesktopAcpEvents(capabilities, {
          onBatch: (batch: DesktopAcpEventBatch) => {
            if (streamingPerfRecorder.isActive()) {
              streamingPerfRecorder.markBatchReceived(
                batch.batch_id,
                batch.events.length
              )
            }
            for (const event of batch.events) {
              const keys = reverseMapRef.current.get(event.connection_id)
              if (keys) {
                for (const key of keys)
                  lastActivityRef.current.set(key, Date.now())
              }
            }
            eventIngestorRef.current?.pushBatch(batch)
          },
          onFailure: (failure) => {
            desktopListenerCallbacksRef.current.handleDesktopDeliveryFailure(
              failure
            )
          },
        })
      } catch (err) {
        console.error("[acp-context] desktop ACP subscribe failed", err)
        eventIngestorRef.current?.dispose()
        eventIngestorRef.current = null
        pushAlertRef.current(
          "error",
          desktopListenerCallbacksRef.current.t("eventErrorTitle"),
          desktopListenerCallbacksRef.current.t(
            "desktopDeliverySubscribeFailed"
          )
        )
        if (!cancelled) {
          settleListenerWaiters(
            "failed",
            err instanceof Error
              ? err
              : new Error("Failed to subscribe to desktop ACP events")
          )
        }
        return
      }

      if (cancelled) {
        unsubDesktop?.()
        ingestor.dispose()
        eventIngestorRef.current = null
        settleListenerWaiters("cancelled")
        return
      }
      settleListenerWaiters("ready")
    }

    void start()

    return () => {
      cancelled = true
      // Reject waiters — never resolve when the listener is already torn down.
      if (listenerPhaseRef.current !== "ready") {
        settleListenerWaiters("cancelled")
      } else {
        listenerPhaseRef.current = "cancelled"
      }
      unsubDesktop?.()
      eventIngestorRef.current?.dispose()
      eventIngestorRef.current = null
    }
  }, [bufferUnmappedEvent, settleListenerWaiters])

  // Drop every armed window on unmount. Its own effect, because the listener
  // effect above returns early on web / remote-desktop transports — before it
  // registers any cleanup — and those transports stream through the attach
  // subscriptions, which fill these queues just the same. A timer surviving
  // the provider fires into a `dispatch` whose store nothing is reading, and
  // under a test runner it outlives the test that armed it.
  useEffect(() => discardStreamingQueues, [discardStreamingQueues])

  useEffect(() => {
    const timers = gapRecoveryTimersRef.current
    return () => {
      for (const timer of timers.values()) {
        if (timer != null) clearTimeout(timer)
      }
      timers.clear()
    }
  }, [])

  const isConnectionLiveOnBackend = useCallback(
    async (connectionId: string): Promise<boolean> => {
      try {
        return await acpTouchConnection(connectionId)
      } catch {
        // A transport failure is inconclusive and must not settle a live session.
        return true
      }
    },
    []
  )

  const markConnectionGone = useCallback(
    (contextKey: string, connectionId: string): boolean => {
      const conn = storeRef.current.connections.get(contextKey)
      if (!conn || conn.connectionId !== connectionId) return false
      if (conn.status === "disconnected" || conn.status === "error")
        return false
      teardownAttachSubscription(contextKey)
      if (reverseMapRef.current.get(connectionId)?.has(contextKey)) {
        releaseConnectionRoute(connectionId, contextKey)
      }
      pendingUnmappedEventsRef.current.delete(connectionId)
      // Land what is still coalescing while the turn is still `prompting`.
      // The status change below is dispatched directly rather than through the
      // event handler, so nothing else drains the queue — and once the entry
      // reads `disconnected` the out-of-turn guard drops the batch, taking the
      // last words this connection managed to say with it. Worth a line
      // because the window is no longer a frame: `streamFlushDelayMs` can be
      // holding up to STREAM_FLUSH_MAX_MS of a live reply when the liveness
      // probe settles a connection out from under it.
      flushStreamingQueue(contextKey)
      dispatch({ type: "STATUS_CHANGED", contextKey, status: "disconnected" })
      return true
    },
    [dispatch, flushStreamingQueue, teardownAttachSubscription]
  )

  // ── Backend keepalive + liveness reconciliation timer ──
  // Frontend is the only side that knows which conversation tabs the
  // user has open. Without this, the backend's idle sweep
  // (CODEG_ACP_IDLE_TIMEOUT_SECS, default 180s) would reap connections
  // backing visible tabs whenever the user was just reading without
  // sending — forcing them to re-spawn the agent on next message.
  // Touching only bumps last_activity_at; it does not emit any event.
  useEffect(() => {
    const pending = new Map<string, Set<string>>()
    let disposed = false
    const timer = setInterval(() => {
      const currentActiveKey = storeRef.current.activeKey
      const currentOpenTabKeys = heldOpenKeys()
      const seen = new Set<string>()
      const toTouch: { contextKey: string; connectionId: string }[] = []
      const consider = (contextKey: string) => {
        const canonical = canonicalKey(contextKey)
        if (seen.has(canonical)) return
        seen.add(canonical)
        const conn = storeRef.current.connections.get(canonical)
        if (!conn) return
        if (conn.status === "disconnected" || conn.status === "error") return
        if (conn.isDelegationChild) return
        // Broker-owned roots fence legacy `touch()` so it cannot bump idle
        // activity. A false result is that fence, not proof the ACP child
        // exited. Marking the owner gone detaches the shared subscription
        // and `syncSharedHeartbeat` stops, so the 90s client lease expires
        // while the process stays up — including after a turn returns to
        // `connected`. Shared liveness is the lease ping plus WS detach.
        if (conn.sharedSession) return
        toTouch.push({ contextKey: canonical, connectionId: conn.connectionId })
      }
      if (currentActiveKey) consider(currentActiveKey)
      for (const contextKey of currentOpenTabKeys) consider(contextKey)
      for (const { contextKey, connectionId } of toTouch) {
        // A slow IPC must not leave another unresolved probe on every tick.
        const contexts = pending.get(connectionId) ?? new Set<string>()
        if (contexts.has(contextKey)) continue
        contexts.add(contextKey)
        pending.set(connectionId, contexts)
        void isConnectionLiveOnBackend(connectionId)
          .then((live) => {
            if (!disposed && !live) markConnectionGone(contextKey, connectionId)
          })
          .finally(() => {
            contexts.delete(contextKey)
            if (contexts.size === 0) pending.delete(connectionId)
          })
      }
    }, CONNECTION_KEEPALIVE_INTERVAL_MS)

    return () => {
      disposed = true
      clearInterval(timer)
    }
  }, [
    canonicalKey,
    heldOpenKeys,
    isConnectionLiveOnBackend,
    markConnectionGone,
  ])

  // Pop-out: register release / claim / reclaim so orchestration and detached
  // bootstrap can transfer ownership without acpDisconnect. Cleared on unmount.
  // Released owner snapshots are kept per (conversationId, operationId) so
  // abort/compensation can reclaim as owner without a second acpConnect.
  const releasedForReclaimRef = useRef(
    new Map<
      string,
      Array<{
        contextKey: string
        connectionId: string
        agentType: AgentType
        workingDir: string | null
        conversationId: number
        ownershipGeneration: number | null
        ownerOperationId: string | null
        ownerWindowLabel: string | null
      }>
    >()
  )

  useEffect(() => {
    const releaseKey = (conversationId: number, operationId: string) =>
      `${conversationId}:${operationId}`

    registerPopoutAcpBridge({
      releaseConnectionWithoutDisconnect: (conversationId, operationId) => {
        const store = storeRef.current
        const snapshot: Array<{
          contextKey: string
          connectionId: string
          agentType: AgentType
          workingDir: string | null
          conversationId: number
          ownershipGeneration: number | null
          ownerOperationId: string | null
          ownerWindowLabel: string | null
        }> = []
        for (const [contextKey, conn] of store.connections) {
          if (conn.conversationId !== conversationId) continue
          if (conn.isDelegationChild || conn.isViewer) continue
          snapshot.push({
            contextKey,
            connectionId: conn.connectionId,
            agentType: conn.agentType,
            workingDir: conn.workingDir,
            conversationId,
            ownershipGeneration: conn.ownershipGeneration ?? null,
            ownerOperationId: conn.ownerOperationId ?? operationId,
            ownerWindowLabel: conn.ownerWindowLabel ?? "main",
          })
          // Viewer-style teardown: drop local tracking only.
          teardownAttachSubscription(contextKey)
          reverseMapRef.current.delete(conn.connectionId)
          pendingUnmappedEventsRef.current.delete(conn.connectionId)
          lastActivityRef.current.delete(contextKey)
          clearAliasesPointingTo(contextKey)
          if (conn.connectionId !== contextKey) {
            clearAliasesPointingTo(conn.connectionId)
          }
          dispatch({ type: "CONNECTION_REMOVED", contextKey })
        }
        if (snapshot.length > 0) {
          releasedForReclaimRef.current.set(
            releaseKey(conversationId, operationId),
            snapshot
          )
        }
      },
      releaseWebOwnerAttach: async (conversationId) => {
        if (conversationId <= 0) return
        const abandon: string[] = []
        const inflight = inflightConnectRequestsRef.current
        for (const [contextKey, request] of inflight) {
          if (request.conversationId === conversationId) {
            abandon.push(contextKey)
          }
        }
        const pending = pendingConnectRequestsRef.current
        for (const [contextKey, request] of pending) {
          if (request.conversationId === conversationId) {
            abandon.push(contextKey)
          }
        }
        for (const contextKey of abandon) {
          abandonedKeysRef.current.add(contextKey)
          pending.delete(contextKey)
        }
        const releases: Promise<void>[] = []
        const entries = [...storeRef.current.connections]
        for (const [contextKey, conn] of entries) {
          if (conn.conversationId !== conversationId) continue
          if (conn.isDelegationChild) continue
          const shared = conn.sharedSession
          teardownAttachSubscription(contextKey)
          reverseMapRef.current.delete(conn.connectionId)
          pendingUnmappedEventsRef.current.delete(conn.connectionId)
          lastActivityRef.current.delete(contextKey)
          clearAliasesPointingTo(contextKey)
          if (conn.connectionId !== contextKey) {
            clearAliasesPointingTo(conn.connectionId)
          }
          // Lease only. Terminating or acpDisconnect would kill the agent
          // the pop-out is about to own.
          if (shared && !conn.isViewer) {
            releases.push(
              acpReleaseLease(
                conn.connectionId,
                shared.generation,
                shared.leaseId
              ).catch(() => {})
            )
          }
          dispatch({ type: "CONNECTION_REMOVED", contextKey })
        }
        await Promise.all(releases)
      },
      hasReleasedForReclaim: (conversationId, operationId) => {
        const snap = releasedForReclaimRef.current.get(
          releaseKey(conversationId, operationId)
        )
        return Array.isArray(snap) && snap.length > 0
      },
      reclaimAfterAbort: async (conversationId, operationId, lease) => {
        const key = releaseKey(conversationId, operationId)
        const snapshot = releasedForReclaimRef.current.get(key)
        releasedForReclaimRef.current.delete(key)

        // Prefer an explicit post-reverse lease (operationId + new generation
        // stamped by reverse rebind) over the pre-transfer release snapshot.
        const adoptFromLease = (fallback: {
          ownershipGeneration: number | null
          ownerOperationId: string | null
          ownerWindowLabel: string | null
        }) => ({
          ownershipGeneration:
            lease?.ownershipGeneration !== undefined
              ? lease.ownershipGeneration
              : fallback.ownershipGeneration,
          ownerOperationId:
            lease?.ownershipGeneration !== undefined
              ? operationId
              : (fallback.ownerOperationId ?? operationId),
          ownerWindowLabel:
            lease?.ownerWindowLabel !== undefined &&
            lease.ownerWindowLabel !== null
              ? lease.ownerWindowLabel
              : (fallback.ownerWindowLabel ?? "main"),
        })

        if (!snapshot?.length) {
          // Pre-ready abort: main never released. Refresh lease in place on
          // existing owner entries — never invent CONNECTION_CREATED.
          let refreshed = 0
          if (
            lease?.ownershipGeneration != null &&
            Number.isFinite(lease.ownershipGeneration)
          ) {
            for (const [contextKey, conn] of storeRef.current.connections) {
              if (conn.conversationId !== conversationId) continue
              if (conn.isDelegationChild || conn.isViewer) continue
              dispatch({
                type: "OWNERSHIP_LEASE_UPDATED",
                contextKey,
                ...adoptFromLease({
                  ownershipGeneration: conn.ownershipGeneration ?? null,
                  ownerOperationId: conn.ownerOperationId ?? null,
                  ownerWindowLabel: conn.ownerWindowLabel ?? null,
                }),
              })
              refreshed += 1
            }
          }
          // Map empty + no releasedForReclaim snapshot: cannot adopt a reverse
          // lease. Fail so compensate keeps the transfer fence (do not report
          // success with zero UI owners).
          if (
            refreshed === 0 &&
            lease?.ownershipGeneration != null &&
            Number.isFinite(lease.ownershipGeneration)
          ) {
            throw new Error(
              "reclaim_failed: no main owner entry or releasedForReclaim snapshot"
            )
          }
          return
        }

        for (const entry of snapshot) {
          const {
            contextKey,
            connectionId,
            agentType,
            workingDir,
            ownershipGeneration,
            ownerOperationId,
            ownerWindowLabel,
          } = entry
          const existing = storeRef.current.connections.get(contextKey)
          if (
            existing &&
            existing.connectionId === connectionId &&
            !existing.isViewer
          ) {
            // Already owning this connection — refresh lease, keep live.
            dispatch({
              type: "OWNERSHIP_LEASE_UPDATED",
              contextKey,
              ...adoptFromLease({
                ownershipGeneration: ownershipGeneration ?? null,
                ownerOperationId: ownerOperationId ?? null,
                ownerWindowLabel: ownerWindowLabel ?? null,
              }),
            })
            continue
          }
          if (existing) {
            teardownAttachSubscription(contextKey)
            reverseMapRef.current.delete(existing.connectionId)
            pendingUnmappedEventsRef.current.delete(existing.connectionId)
            lastActivityRef.current.delete(contextKey)
            clearAliasesPointingTo(contextKey)
            if (existing.connectionId !== contextKey) {
              clearAliasesPointingTo(existing.connectionId)
            }
            dispatch({ type: "CONNECTION_REMOVED", contextKey })
          }
          // Prove the backend connection is still live BEFORE publishing a
          // local owner. Ok(None)/failure → ConnectionGone (no dead owner).
          let snapshotPayload: Awaited<
            ReturnType<typeof acpGetSessionSnapshot>
          > = null
          try {
            snapshotPayload = await acpGetSessionSnapshot(connectionId)
          } catch (e) {
            console.warn(
              "[acp-context] reclaimAfterAbort snapshot failed for",
              connectionId,
              e
            )
            throw new Error("connection_gone")
          }
          if (!snapshotPayload) {
            throw new Error("connection_gone")
          }

          // Re-attach as owner for the still-live backend connection.
          // Without the reverse-lease override, a second failed handoff would
          // restore a stale operationId and later disconnect_if_owner no-ops.
          const adoptedLease = adoptFromLease({
            ownershipGeneration: ownershipGeneration ?? null,
            ownerOperationId: ownerOperationId ?? null,
            ownerWindowLabel: ownerWindowLabel ?? null,
          })
          dispatch({
            type: "CONNECTION_CREATED",
            contextKey,
            connectionId,
            agentType,
            workingDir: workingDir ?? null,
            isViewer: false,
            conversationId,
            ...adoptedLease,
          })
          lastActivityRef.current.set(contextKey, Date.now())

          const stream = getEventStream()
          if (stream) {
            setupAttachSubscription(contextKey, connectionId, undefined)
            bindConnectionRoute(connectionId, contextKey)
            continue
          }

          const patch = presentSnapshotPatchRef.current(
            contextKey,
            denormalizeSnapshot(snapshotPayload)
          )
          if (
            storeRef.current.connections.get(contextKey)?.connectionId !==
            connectionId
          ) {
            continue
          }
          dispatch({ type: "HYDRATE_FROM_SNAPSHOT", contextKey, patch })
          seedDelegationsFromSnapshot(
            patch.connectionId,
            patch.activeDelegations,
            patch.eventSeq
          )
          bindConnectionRoute(connectionId, contextKey)
          for (const env of consumeBufferedEvents(connectionId)) {
            applyMappedEnvelope(contextKey, env)
          }
          flushStreamingQueue(contextKey)
        }
      },
      claimConnectionOwnership: async (args) => {
        // Cold: no live connection to claim — surface will connect later.
        if (!args.connectionId) {
          return {}
        }
        // Live takeover: attach as OWNER UI (not permanent viewer) under the
        // detached context key. Rebind is performed by the page before claim
        // (or generation is returned after). Must not spawn a second agent.
        const {
          connectionId,
          contextKey,
          agentType,
          workingDir,
          conversationId,
          operationId,
          ownershipGeneration,
          ownerWindowLabel,
        } = args
        const lease = {
          ownershipGeneration: ownershipGeneration ?? null,
          ownerOperationId: operationId,
          ownerWindowLabel:
            ownerWindowLabel ?? `conversation-${conversationId}`,
        }
        const existing = storeRef.current.connections.get(contextKey)
        if (
          existing &&
          existing.connectionId === connectionId &&
          !existing.isViewer
        ) {
          // Already claimed as owner under this key — keep live state.
          return {
            connectionId,
            ownershipGeneration:
              ownershipGeneration ?? existing.ownershipGeneration ?? undefined,
          }
        }
        // Drop any stale entry at this key first (viewer-style only).
        if (existing) {
          teardownAttachSubscription(contextKey)
          reverseMapRef.current.delete(existing.connectionId)
          pendingUnmappedEventsRef.current.delete(existing.connectionId)
          lastActivityRef.current.delete(contextKey)
          clearAliasesPointingTo(contextKey)
          if (existing.connectionId !== contextKey) {
            clearAliasesPointingTo(existing.connectionId)
          }
          dispatch({ type: "CONNECTION_REMOVED", contextKey })
        }
        dispatch({
          type: "CONNECTION_CREATED",
          contextKey,
          connectionId,
          agentType,
          workingDir: workingDir ?? null,
          isViewer: false,
          conversationId,
          ...lease,
        })
        lastActivityRef.current.set(contextKey, Date.now())

        const stream = getEventStream()
        if (stream) {
          setupAttachSubscription(contextKey, connectionId, undefined)
          return {
            connectionId,
            ownershipGeneration: ownershipGeneration ?? undefined,
          }
        }

        // Desktop firehose: snapshot + reverse-map (same as viewer path, but
        // owner so unmount disconnect uses incarnation CAS / can acpDisconnect).
        let patch: import("@/lib/snapshot-denormalize").SnapshotPatch | null =
          null
        try {
          const snapshot = await acpGetSessionSnapshot(connectionId)
          if (snapshot) {
            patch = presentSnapshotPatchRef.current(
              contextKey,
              denormalizeSnapshot(snapshot)
            )
          }
        } catch (e) {
          console.warn(
            "[acp-context] claim ownership snapshot failed for",
            connectionId,
            e
          )
        }
        if (
          storeRef.current.connections.get(contextKey)?.connectionId !==
          connectionId
        ) {
          return {
            connectionId,
            ownershipGeneration: ownershipGeneration ?? undefined,
          }
        }
        if (patch) {
          dispatch({ type: "HYDRATE_FROM_SNAPSHOT", contextKey, patch })
          seedDelegationsFromSnapshot(
            patch.connectionId,
            patch.activeDelegations,
            patch.eventSeq
          )
        }
        bindConnectionRoute(connectionId, contextKey)
        for (const env of consumeBufferedEvents(connectionId)) {
          applyMappedEnvelope(contextKey, env)
        }
        flushStreamingQueue(contextKey)
        return {
          connectionId,
          ownershipGeneration: ownershipGeneration ?? undefined,
        }
      },
    })
    return () => {
      registerPopoutAcpBridge(null)
    }
  }, [
    applyMappedEnvelope,
    clearAliasesPointingTo,
    consumeBufferedEvents,
    dispatch,
    seedDelegationsFromSnapshot,
    setupAttachSubscription,
    teardownAttachSubscription,
  ])

  // ── Idle sweep timer ──
  // Complements the backend keepalive: this sweep targets connections
  // that are NOT in `openTabKeys ∪ {activeKey}` — i.e. connections the
  // frontend opened but is no longer surfacing to the user (panel
  // dismissed, navigated away). The backend's own idle sweep would
  // reap them on its 60s cadence regardless; doing it here too keeps
  // the React store free of stale entries and triggers an explicit
  // disconnect rather than waiting for the backend's own timeout.
  // Connections backing currently-open tabs are never reaped here —
  // those are kept alive by the keepalive loop above.
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now()
      const currentActiveKey = storeRef.current.activeKey

      const currentOpenTabKeys = heldOpenKeys()
      const toDisconnect: { contextKey: string; connectionId: string }[] = []
      for (const [contextKey, conn] of storeRef.current.connections) {
        if (contextKey === currentActiveKey) continue
        if (currentOpenTabKeys.has(contextKey)) continue
        if (conn.status === "prompting" || conn.status === "connecting") {
          continue
        }
        if (conn.status !== "connected") continue
        // Delegation children are owned by the broker — the
        // delegation_completed event is the only signal that should
        // tear them down (via detachDelegationChild). The idle sweep
        // would otherwise call acpDisconnect on a backend connection
        // still mid-prompt for the parent's tool_use.
        if (conn.isDelegationChild) continue
        // Viewers don't own their backend connection — acpDisconnect here
        // would kill another client's agent. The viewer is torn down when its
        // tab unmounts (disconnect's isViewer branch detaches it).
        if (conn.isViewer) continue
        // Pop-out transfer: main released ownership without disconnect;
        // reaping here would kill the session the detached window just claimed.
        if (
          conn.conversationId != null &&
          (isTransferringOut(conn.conversationId) ||
            isFrontendDisconnectSuppressed(conn.conversationId))
        ) {
          continue
        }
        // Work a disconnect would destroy — background tasks, AIR tasks,
        // Remote Control, or a running delegation (`isConnectionBusy`).
        if (isConnectionBusy(conn)) continue
        const lastActive = lastActivityRef.current.get(contextKey) ?? 0
        if (now - lastActive > CONNECTION_IDLE_TIMEOUT_MS) {
          toDisconnect.push({
            contextKey,
            connectionId: conn.connectionId,
          })
        }
      }

      for (const { contextKey, connectionId } of toDisconnect) {
        void acpDisconnect(connectionId, true)
          .catch((error: unknown) => isConnectionGoneError(error))
          .then((released) => {
            if (
              released === false ||
              storeRef.current.connections.get(contextKey)?.connectionId !==
                connectionId
            )
              return
            releaseConnectionRoute(connectionId, contextKey)
            teardownAttachSubscription(contextKey)
            lastActivityRef.current.delete(contextKey)
            pendingUnmappedEventsRef.current.delete(connectionId)
            // Reclaimed for idleness, not closed: the tab is still open and its
            // Reconnect button must resume this session, not start a new one.
            captureIdentityBeforeRemoval(contextKey)
            dispatch({ type: "CONNECTION_REMOVED", contextKey })
          })
          .catch(() => {})
      }
    }, IDLE_SWEEP_INTERVAL_MS)

    return () => clearInterval(timer)
  }, [
    captureIdentityBeforeRemoval,
    clearAliasesPointingTo,
    dispatch,
    heldOpenKeys,
    teardownAttachSubscription,
  ])

  // Disconnect every idle owned connection on unmount
  useEffect(() => {
    const attachSubs = attachSubscriptionsRef.current
    const hydrationOwners = hydrationEchoOwnersRef.current
    const pendingConnectRequests = pendingConnectRequestsRef.current
    // Capture the store ref at effect-setup time so the cleanup
    // function doesn't read a moving target (`storeRef.current` is the
    // same object across renders by design, but the lint rule
    // `react-hooks/exhaustive-deps` flags reading it inside cleanup
    // because in the general case a ref's `.current` can be replaced).
    const store = storeRef.current
    return () => {
      // Cancelled waits settle immediately; their finally blocks must not
      // replay a queued connect into a Provider that has just unmounted.
      pendingConnectRequests.clear()
      for (const owner of Array.from(hydrationOwners.values())) {
        owner.cancel()
      }
      const reverseMap = reverseMapRef.current
      // A connection can be routed by several surfaces (see `reverseMapRef`);
      // tear it down at most once, only if at least one of them OWNS it, and
      // not while any owner still has work in flight.
      for (const [connectionId, contextKeys] of reverseMap) {
        let owned = false
        let busy = false
        for (const contextKey of contextKeys) {
          const conn = store.connections.get(contextKey)
          if (conn?.isDelegationChild) continue
          if (conn?.isViewer) continue
          if (
            conn?.conversationId != null &&
            (isTransferringOut(conn.conversationId) ||
              isFrontendDisconnectSuppressed(conn.conversationId))
          ) {
            continue
          }
          if (conn?.sharedSession) {
            acpReleaseLease(
              conn.connectionId,
              conn.sharedSession.generation,
              conn.sharedSession.leaseId
            ).catch(() => {})
            continue
          }
          owned = true
          if (conn && isConnectionBusy(conn)) busy = true
        }
        if (owned && !busy) {
          acpDisconnect(connectionId, {
            origin: "provider_unmount",
          }).catch(() => {})
        }
      }
      for (const [, sub] of attachSubs) {
        try {
          sub.detach()
        } catch {
          // best-effort during teardown
        }
      }
    }
  }, [])

  // The contextKey of the local entry that OWNS the given backend connection —
  // i.e. the one whose teardown `acpDisconnect`s the agent — or null when this
  // client doesn't own it.
  //
  // Non-owning entries (viewers, delegation children — the work-task transcript
  // dialog attaches the task's OWN connection that way) are deliberately NOT
  // ownership. Counting them inverted the guard: with the transcript viewer
  // open, a tab opening the same conversation was refused the viewer path,
  // fell through to `acpConnect`, got the SAME backend connection back by
  // reuse, and registered itself as its owner — so closing that tab killed the
  // running task's agent.
  //
  // NOT the predicate for "may I tear this connection down?" — see
  // `isConnectionReferencedLocally`.
  const localOwnerKeyOf = useCallback((connectionId: string) => {
    for (const [key, conn] of storeRef.current.connections) {
      if (conn.connectionId !== connectionId) continue
      if (conn.isViewer || conn.isDelegationChild) continue
      return key
    }
    return null
  }, [])

  // True when ANY local surface references the connection — owner, viewer,
  // delegation child, or a bare firehose route. This is the teardown guard: an
  // abandoned/superseded `connect()` must only `acpDisconnect` a connection it
  // actually created, and the backend dedups by (agent, cwd, session), so
  // `acpConnect` can hand back one that is already on screen somewhere. A
  // transcript viewer counts here even though it does not count as OWNERSHIP:
  // it does not license a teardown, but it does prove someone is watching, and
  // disconnecting would kill the agent out from under them.
  const isConnectionReferencedLocally = useCallback((connectionId: string) => {
    if (reverseMapRef.current.has(connectionId)) return true
    for (const conn of storeRef.current.connections.values()) {
      if (conn.connectionId === connectionId) return true
    }
    return false
  }, [])

  // Attach this client to a backend connection ANOTHER client owns
  // (cross-client live streaming). The viewer is a NON-OWNING, co-controlling
  // client: it streams the same turn and may also drive the shared agent
  // (sendPrompt/cancel go to the owner's connection, serialized server-side by
  // its prompt_lock; turn-level concurrency rejection is tracked as a
  // follow-up). The one hard invariant: a viewer's teardown DETACHES, never
  // `acpDisconnect`s — that would kill the owner's agent. Generalizes
  // `attachDelegationChild`: Subscribe-with-Snapshot attach on web, snapshot-
  // hydrate + firehose reverse-map on desktop.
  //
  // ALWAYS a COLD attach (no `sinceSeq`): the viewer has applied no prior
  // events, so it must receive a full snapshot of the in-flight turn — passing
  // the discovered `event_seq` as a cursor could yield only a post-cursor
  // replay and miss all earlier live state. Reconnects re-attach with the
  // running `lastAppliedSeq` (see `setupAttachSubscription.onDetached`).
  // Returns false only when desktop snapshot lookup confirms the backend
  // connection is gone, allowing the caller to fall through and spawn.
  const releaseObserverAlias = useCallback(
    (alias: string): string | null => {
      const canonical = observerAliasesRef.current.get(alias)
      if (!canonical) return null
      observerAliasesRef.current.delete(alias)
      liveSinksRef.current.delete(alias)
      notifyKeyListeners(alias)

      const hasOtherAlias = aliasKeysFor(canonical).length > 0
      const conn = storeRef.current.connections.get(canonical)
      if (!hasOtherAlias && conn?.isViewer && !conn.isDelegationChild) {
        teardownAttachSubscription(canonical)
        reverseMapRef.current.delete(conn.connectionId)
        pendingUnmappedEventsRef.current.delete(conn.connectionId)
        lastActivityRef.current.delete(canonical)
        dispatch({ type: "CONNECTION_REMOVED", contextKey: canonical })
      }
      return canonical
    },
    [aliasKeysFor, dispatch, notifyKeyListeners, teardownAttachSubscription]
  )

  const bindObserverAlias = useCallback(
    (
      alias: string,
      connectionId: string,
      agentType: AgentType,
      workingDir: string | null,
      conversationId: number | null
    ) => {
      const previous = observerAliasesRef.current.get(alias)
      if (previous && previous !== connectionId) releaseObserverAlias(alias)
      observerAliasesRef.current.set(alias, connectionId)

      const existing = storeRef.current.connections.get(connectionId)
      if (existing) {
        dispatch({
          type: "OBSERVER_METADATA_MERGED",
          contextKey: connectionId,
          conversationId,
          workingDir,
        })
      } else {
        dispatch({
          type: "CONNECTION_CREATED",
          contextKey: connectionId,
          connectionId,
          agentType,
          workingDir,
          isViewer: true,
          conversationId,
        })
      }
      notifyKeyListeners(alias)
    },
    [dispatch, notifyKeyListeners, releaseObserverAlias]
  )

  const connectAsViewer = useCallback(
    async (
      contextKey: string,
      connectionId: string,
      agentType: AgentType,
      workingDir: string | null,
      conversationId: number | null,
      reconnectMode: "resume" | "cold" = "resume"
    ): Promise<boolean> => {
      bindObserverAlias(
        contextKey,
        connectionId,
        agentType,
        workingDir,
        conversationId
      )
      lastActivityRef.current.set(connectionId, Date.now())

      const stream = getEventStream()
      if (stream) {
        // Web / remote: the per-connection WS attach delivers snapshot +
        // replay + live events atomically over the same socket. One
        // subscription per backend connectionId. Cold observers replace any
        // prior resume subscription (e.g. parent DELEGATION_CHILD_ATTACH)
        // so reconnect always requests a full snapshot.
        if (
          reconnectMode === "cold" &&
          attachSubscriptionsRef.current.has(connectionId)
        ) {
          teardownAttachSubscription(connectionId)
        }
        if (!attachSubscriptionsRef.current.has(connectionId)) {
          setupAttachSubscription(
            connectionId,
            connectionId,
            undefined,
            reconnectMode
          )
        }
        return true
      }

      // Desktop firehose: the global `acp://event` stream only carries FUTURE
      // events, so fetch a snapshot to backfill the in-flight turn, then route
      // this connection's events via the reverse-map and drain anything that
      // arrived while the snapshot was in flight — including what another
      // surface already routing it received meanwhile. Mirrors the legacy
      // owner path in `connect()`.
      const backlog = beginHydrationEchoes(contextKey, connectionId)
      let patch: import("@/lib/snapshot-denormalize").SnapshotPatch | null =
        null
      let connectionGone = false
      try {
        const snapshot = await Promise.race([
          acpGetSessionSnapshot(connectionId),
          backlog.cancelledSnapshot,
        ])
        // A closed tab or an unmounted provider cancels the wait. Do not
        // denormalize a snapshot nobody is still watching.
        if (
          backlog.cancelled ||
          observerAliasesRef.current.get(contextKey) !== connectionId
        ) {
          backlog.stop()
          return true
        }
        if (snapshot) patch = denormalizeSnapshot(snapshot)
        else connectionGone = true
      } catch (e) {
        console.warn(
          "[acp-context] viewer snapshot fetch failed for",
          connectionId,
          e
        )
      }
      backlog.stop()
      if (backlog.cancelled) return true
      // Detach race: the tab may have disconnected (disconnect() removed the
      // entry) while the snapshot fetch was in flight. Re-check the store still
      // holds THIS viewer connection BEFORE applying the snapshot, seeding
      // delegations, or installing firehose routing — otherwise we'd hydrate /
      // seed child streams / route for a viewer no one is watching anymore.
      if (observerAliasesRef.current.get(contextKey) !== connectionId) {
        return true
      }
      if (connectionGone) {
        releaseObserverAlias(contextKey)
        pendingUnmappedEventsRef.current.delete(connectionId)
        lastActivityRef.current.delete(connectionId)
        return false
      }
      if (patch) {
        const hydrated = presentSnapshotPatchRef.current(connectionId, patch)
        const leftoverRuntimeIds = leftoverLiveRuntimeIdsForHydrate(
          storeRef.current.connections.get(connectionId),
          hydrated
        )
        dispatch({
          type: "HYDRATE_FROM_SNAPSHOT",
          contextKey: connectionId,
          patch: hydrated,
        })
        seedDelegationsFromSnapshot(
          patch.connectionId,
          patch.activeDelegations,
          patch.eventSeq
        )
        recoverAfterSnapshotHydrate(connectionId, patch, {
          isInitialColdHydrate: true,
          recoverBackgroundDetail: (patch.backgroundDetailRevision ?? 0) > 0,
          resetBackgroundTranscript:
            (patch.backgroundTranscriptGeneration ?? 0) > 0,
          leftoverRuntimeIds,
        })
      }
      // Viewer state lives under the backend connection id. The desktop
      // ingestor commits to the first reverse-map key, so the canonical id
      // has to be registered before this tab's alias.
      bindConnectionRoute(connectionId, connectionId)
      if (contextKey !== connectionId) {
        bindConnectionRoute(connectionId, contextKey)
      }
      applyHydrationBacklog(contextKey, connectionId, backlog.echoes)
      flushStreamingQueue(connectionId)
      return true
    },
    [
      applyHydrationBacklog,
      applyMappedEnvelope,
      beginHydrationEchoes,
      bindConnectionRoute,
      bindObserverAlias,
      dispatch,
      recoverAfterSnapshotHydrate,
      releaseObserverAlias,
      seedDelegationsFromSnapshot,
      setupAttachSubscription,
      teardownAttachSubscription,
    ]
  )

  const connect = useCallback(
    async (
      contextKey: string,
      agentType: AgentType,
      workingDir?: string,
      sessionId?: string,
      conversationId?: number,
      delegationRouteOverride?: DelegationRoutePolicy | null,
      ownerOperationId?: string | null,
      intent: ConnectionIntent = "own_or_observe",
      retryObserverDiscovery = false
    ) => {
      const remembered = lastConnectParamsRef.current.get(contextKey)
      const launchIdentityChanged =
        remembered != null &&
        (remembered.agentType !== agentType ||
          (remembered.workingDir ?? null) !== (workingDir ?? null))
      const request: ConnectRequest = {
        agentType,
        workingDir,
        sessionId:
          sessionId ??
          (launchIdentityChanged ? undefined : remembered?.sessionId),
        conversationId:
          conversationId ??
          (launchIdentityChanged ? undefined : remembered?.conversationId),
        delegationRouteOverride,
        ownerOperationId: ownerOperationId ?? null,
        intent,
        retryObserverDiscovery,
        sharedRequestId: launchIdentityChanged
          ? newSharedRequestId()
          : (remembered?.sharedRequestId ?? newSharedRequestId()),
        retryFailedGeneration: launchIdentityChanged
          ? undefined
          : remembered?.retryFailedGeneration,
        sharedReconnect: launchIdentityChanged
          ? undefined
          : remembered?.sharedReconnect,
      }
      // Remember BEFORE the in-flight early return and before the preflight can
      // throw: a connect that never produced a store entry is precisely when
      // `reconnect()` has nothing else to go on.
      lastConnectParamsRef.current.set(contextKey, request)
      connectAttemptsRef.current.set(
        contextKey,
        (connectAttemptsRef.current.get(contextKey) ?? 0) + 1
      )
      if (connectingKeysRef.current.has(contextKey)) {
        // Parked: the call in flight runs this next, unless a newer request
        // replaces it first. The surface is waiting on THIS request from now
        // on, so it is what the pending marker names — a draft that switched
        // agents mid-connect shows the agent picked last, not the one it left.
        pendingConnectRequestsRef.current.set(contextKey, request)
        // Only cancel in-flight observer/handoff delays when the queued request
        // supersedes the current attempt. An identical reconnect must not abort
        // mid-settle or the tab can strand with neither observer nor owner.
        const inflight = inflightConnectRequestsRef.current.get(contextKey)
        if (!inflight || !sameConnectRequest(inflight, request)) {
          cancelObserverDelay(contextKey)
          // Intent/param change also drops any already-queued re-entry microtask.
          cancelHandoffReentry(contextKey)
        }
        setConnectPending(contextKey, {
          agentType,
          workingDir: workingDir ?? null,
        })
        setConnectError(contextKey, null)
        return
      }
      connectingKeysRef.current.add(contextKey)
      inflightConnectRequestsRef.current.set(contextKey, request)
      // A fresh connect supersedes any prior handoff re-entry watcher / queued
      // re-entry microtask for this tab — the current attempt owns scheduling.
      clearHandoffWatcher(contextKey)

      const isConnectAbandonedOrSuperseded = (
        key: string,
        activeRequest: ConnectRequest
      ): boolean => {
        if (abandonedKeysRef.current.has(key)) return true
        const queued = pendingConnectRequestsRef.current.get(key)
        return queued != null && !sameConnectRequest(queued, activeRequest)
      }

      const reattachHandoffObserver = async (
        handoffKey: string,
        brokerConnectionId: string,
        handoffAgentType: AgentType,
        handoffWorkingDir: string | null,
        handoffConversationId: number,
        handoffRequest: ConnectRequest
      ): Promise<void> => {
        // Re-check after any prior await (discovery failure path) so disconnect
        // / intent supersession cannot reattach a dead or replaced request.
        if (isConnectAbandonedOrSuperseded(handoffKey, handoffRequest)) return
        await connectAsViewer(
          handoffKey,
          brokerConnectionId,
          handoffAgentType,
          handoffWorkingDir,
          handoffConversationId,
          "resume"
        )
        if (isConnectAbandonedOrSuperseded(handoffKey, handoffRequest)) return
        scheduleOwnOrObserveOnBrokerRemoved(
          handoffKey,
          brokerConnectionId,
          handoffRequest
        )
      }

      /**
       * After handoff discovery confirms the broker is gone (`null`), drop any
       * leftover connectionId-keyed entry that `releaseObserverAlias` retained
       * because `isDelegationChild` was still set (e.g. 2s post-detach grace).
       * Without this, orphan rescue re-binds the dead broker as a viewer and
       * the terminal child never proceeds to owner `acpConnect`.
       */
      const dropReleasedHandoffBrokerEntry = (
        brokerConnectionId: string
      ): void => {
        const conn = storeRef.current.connections.get(brokerConnectionId)
        if (!conn) return
        // Only non-owning leftovers; never tear down a true local owner.
        if (!conn.isViewer && !conn.isDelegationChild) return
        // Other tabs may still observe the same canonical connection.
        if (aliasKeysFor(brokerConnectionId).length > 0) return
        teardownAttachSubscription(brokerConnectionId)
        reverseMapRef.current.delete(conn.connectionId)
        pendingUnmappedEventsRef.current.delete(conn.connectionId)
        lastActivityRef.current.delete(brokerConnectionId)
        if (conn.connectionId !== brokerConnectionId) {
          lastActivityRef.current.delete(conn.connectionId)
        }
        clearAliasesPointingTo(brokerConnectionId)
        if (conn.connectionId !== brokerConnectionId) {
          clearAliasesPointingTo(conn.connectionId)
        }
        dispatch({
          type: "CONNECTION_REMOVED",
          contextKey: brokerConnectionId,
        })
      }
      // Reactive twin of `connectingKeysRef` (a plain ref nothing can observe).
      // Published BEFORE the first await so the establishment leg — which for a
      // historical session is the whole multi-second resume — reads as
      // `connecting` in the UI instead of as a blank `null`. Set here, in step
      // with `connectingKeysRef`, so the two retire together: the `finally`
      // clears both, covering the abandoned/superseded returns inside the try
      // as well as a throwing preflight.
      setConnectPending(contextKey, {
        agentType,
        workingDir: workingDir ?? null,
      })
      // A new attempt retires the last one's failure: the heart gives way to
      // the `connecting` state and turns red again only if THIS attempt fails
      // too.
      setConnectError(contextKey, null)
      // Publish THIS attempt's failure — unless the surface let go of the
      // attempt meanwhile (`disconnect()` marks it abandoned) or parked a
      // different request behind it: a late rejection must not report a
      // failure over whatever it does next.
      const publishConnectError = (info: ConnectErrorInfo) => {
        if (abandonedKeysRef.current.has(contextKey)) return
        const pendingRequest = pendingConnectRequestsRef.current.get(contextKey)
        if (pendingRequest && !sameConnectRequest(pendingRequest, request))
          return
        setConnectError(contextKey, info)
        notifyConnectError(contextKey, info)
      }

      let configuredAgent: AcpAgentStatus | null = null
      try {
        // Web and remote-desktop roots are broker-owned. A non-null event
        // stream is the transport capability boundary; pure Tauri continues
        // through the legacy owner/viewer path below.
        if (
          intent === "own_or_observe" &&
          getEventStream() !== null &&
          (!getTransport().isDesktop() || isRemoteDesktopMode())
        ) {
          const nextWorkingDir = workingDir ?? null
          const existing = storeRef.current.connections.get(contextKey)
          if (
            existing &&
            existing.sharedSession &&
            existing.agentType === agentType &&
            existing.workingDir === nextWorkingDir &&
            existing.status !== "disconnected" &&
            existing.status !== "error"
          ) {
            // The store can still hold a lease after the WS subscription was
            // dropped (attach error, missed reattach). Put that binding back
            // on the socket explicitly — do not wait for a later caller that
            // only copies `sharedSession` when the argument was omitted.
            const binding = {
              generation: existing.sharedSession.generation,
              leaseId: existing.sharedSession.leaseId,
            }
            const retry = attachRetryRef.current.get(contextKey)
            const hasLiveSharedAttach =
              attachSubscriptionsRef.current.has(contextKey) &&
              retry?.shared?.generation === binding.generation &&
              retry?.shared?.leaseId === binding.leaseId
            if (!hasLiveSharedAttach) {
              const sinceSeq =
                existing.lastAppliedSeq > 0
                  ? existing.lastAppliedSeq
                  : undefined
              dispatch({ type: "CLEAR_ATTACH_ERROR", contextKey })
              teardownAttachSubscription(contextKey)
              setupAttachSubscription(
                contextKey,
                existing.connectionId,
                sinceSeq,
                "resume",
                binding
              )
            }
            return
          }
          if (existing) {
            teardownAttachSubscription(contextKey)
            if (existing.sharedSession) {
              acpReleaseLease(
                existing.connectionId,
                existing.sharedSession.generation,
                existing.sharedSession.leaseId
              ).catch(() => {})
            }
            dispatch({ type: "CONNECTION_REMOVED", contextKey })
          }
          const prefs = getSavedPrefsForConnect(agentType)
          const attachWith = (connectRequest: ConnectRequest) => {
            const identity = getSharedClientIdentity(
              connectRequest.sharedRequestId
            )
            return acpConnectOrAttach({
              conversationId: conversationId ?? null,
              agentType,
              workingDir: nextWorkingDir,
              externalSessionId: sessionId ?? null,
              delegationRouteOverride: delegationRouteOverride ?? null,
              preferredModeId: prefs.modeId,
              preferredConfigValues: prefs.configValues,
              deviceId: identity.deviceId,
              clientInstanceId: identity.clientInstanceId,
              requestId: connectRequest.sharedRequestId ?? newSharedRequestId(),
              retryFailedGeneration:
                connectRequest.retryFailedGeneration ?? null,
            })
          }
          let activeRequest = request
          let response
          try {
            response = await attachWith(activeRequest)
          } catch (error) {
            if (!isSharedSessionConfigConflict(error)) throw error
            activeRequest = {
              ...activeRequest,
              sharedRequestId: newSharedRequestId(),
            }
            lastConnectParamsRef.current.set(contextKey, activeRequest)
            response = await attachWith(activeRequest)
          }
          if (isConnectAbandonedOrSuperseded(contextKey, activeRequest)) {
            acpReleaseLease(
              response.connectionId,
              response.generation,
              response.leaseId
            ).catch(() => {})
            return
          }
          lastActivityRef.current.set(contextKey, Date.now())
          dispatch({
            type: "CONNECTION_CREATED",
            contextKey,
            connectionId: response.connectionId,
            agentType,
            workingDir: nextWorkingDir,
            conversationId: conversationId ?? null,
            delegationRouteOverride: delegationRouteOverride ?? null,
            isViewer: false,
            sharedSession: {
              generation: response.generation,
              leaseId: response.leaseId,
              leaseExpiresAt: response.leaseExpiresAt,
              connectRequestId:
                activeRequest.sharedRequestId ?? newSharedRequestId(),
              phase: sharedPhaseFromResponse(response),
              queue: [],
              activeTurn: null,
            },
          })
          const sameGeneration =
            response.generation === activeRequest.sharedReconnect?.generation
          const attachSinceSeq = sameGeneration
            ? activeRequest.sharedReconnect?.sinceSeq
            : undefined
          // Fresh broker lease, passed in explicitly. After lease_expired the
          // store entry is already gone, so this must not depend on copying
          // `sharedSession` back out of memory.
          setupAttachSubscription(
            contextKey,
            response.connectionId,
            attachSinceSeq,
            sameGeneration ? "resume" : "cold",
            { generation: response.generation, leaseId: response.leaseId }
          )
          bindConnectionRoute(response.connectionId, contextKey)
          if (
            activeRequest.retryFailedGeneration != null ||
            activeRequest.sharedReconnect != null
          ) {
            lastConnectParamsRef.current.set(contextKey, {
              ...activeRequest,
              retryFailedGeneration: undefined,
              sharedReconnect: undefined,
            })
          }
          return
        }

        // ── observe_existing: bounded discovery only; never preflight/spawn ──
        if (intent === "observe_existing") {
          const direct = storeRef.current.connections.get(contextKey)
          if (direct && !observerAliasesRef.current.has(contextKey)) {
            // Re-locking a locally owned connection changes access, not ownership.
            return
          }
          if (conversationId == null || conversationId <= 0) return

          const delays = retryObserverDiscovery
            ? OBSERVER_DISCOVERY_DELAYS_MS
            : OBSERVER_DISCOVERY_DELAYS_MS.slice(0, 1)
          for (const delay of delays) {
            if (!(await waitObserverDelay(contextKey, delay))) return
            if (abandonedKeysRef.current.has(contextKey)) return
            const queued = pendingConnectRequestsRef.current.get(contextKey)
            if (queued && !sameConnectRequest(queued, request)) return

            let discovered: ConversationConnectionInfo | null = null
            try {
              discovered = await acpFindConnectionForConversation(
                conversationId,
                sessionId,
                agentType
              )
            } catch (error) {
              console.warn("[acp-context] observer discovery failed", error)
              // Classify: transport/timeout/5xx → retryable (continue).
              // Auth, not-found permanent, malformed, explicit unrecoverable → stop.
              // Never fall through to acpConnect from this branch.
              if (!isRetryableObserverDiscoveryError(error)) {
                return
              }
              continue
            }
            if (isConnectAbandonedOrSuperseded(contextKey, request)) return
            // null = not found yet (retryable when more delays remain).
            if (discovered == null) continue
            // Malformed payload: fail closed (never attach on garbage identity).
            if (!isValidConversationConnectionInfo(discovered)) {
              console.warn(
                "[acp-context] observer discovery returned malformed payload",
                discovered
              )
              return
            }
            await connectAsViewer(
              contextKey,
              discovered.connection_id,
              agentType,
              workingDir ?? null,
              conversationId,
              "cold"
            )
            return
          }
          return
        }

        // ── own_or_observe: release alias, wait for broker settle, then spawn ──
        const releasedObserverId =
          observerAliasesRef.current.get(contextKey) ?? null
        if (releasedObserverId) releaseObserverAlias(contextKey)
        // When handoff confirms broker null, never orphan-rescue reattach this
        // tab to that known-dead broker — even if another observer alias keeps
        // the store entry alive (dropReleasedHandoffBrokerEntry early-returns).
        let skipOrphanReattachTo: string | null = null

        if (
          releasedObserverId &&
          conversationId != null &&
          conversationId > 0
        ) {
          let oldStillAlive = true
          for (const delay of OBSERVER_DISCOVERY_DELAYS_MS) {
            if (!(await waitObserverDelay(contextKey, delay))) return
            if (abandonedKeysRef.current.has(contextKey)) return
            const queuedBeforeLookup =
              pendingConnectRequestsRef.current.get(contextKey)
            if (
              queuedBeforeLookup &&
              !sameConnectRequest(queuedBeforeLookup, request)
            ) {
              return
            }
            let found: ConversationConnectionInfo | null = null
            try {
              found = await acpFindConnectionForConversation(
                conversationId,
                sessionId,
                agentType
              )
            } catch (error) {
              // Same classification as observe_existing: do NOT treat errors as
              // confirmed disappearance (that would spawn a second ACP while the
              // broker may still be alive).
              console.warn("[acp-context] handoff discovery failed", error)
              if (!isRetryableObserverDiscoveryError(error)) {
                // reattachHandoffObserver re-checks abandoned/supersession.
                await reattachHandoffObserver(
                  contextKey,
                  releasedObserverId,
                  agentType,
                  workingDir ?? null,
                  conversationId,
                  request
                )
                return
              }
              continue
            }
            if (isConnectAbandonedOrSuperseded(contextKey, request)) return
            if (found == null) {
              oldStillAlive = false
              break
            }
            // Malformed discovery: fail closed — reattach observer, never spawn.
            if (!isValidConversationConnectionInfo(found)) {
              console.warn(
                "[acp-context] handoff discovery returned malformed payload",
                found
              )
              await reattachHandoffObserver(
                contextKey,
                releasedObserverId,
                agentType,
                workingDir ?? null,
                conversationId,
                request
              )
              return
            }
            if (found.connection_id !== releasedObserverId) {
              // Different live owner appeared: attach to it, still register
              // watcher so a subsequent disappearance retries own_or_observe.
              await reattachHandoffObserver(
                contextKey,
                found.connection_id,
                agentType,
                workingDir ?? null,
                conversationId,
                request
              )
              return
            }
          }
          if (oldStillAlive) {
            await reattachHandoffObserver(
              contextKey,
              releasedObserverId,
              agentType,
              workingDir ?? null,
              conversationId,
              request
            )
            return
          }
          // Confirmed-null: broker ACP is gone. Clear any stale
          // isDelegationChild/viewer entry retained through grace so the
          // own_or_observe path can spawn instead of orphan-rescue reattach.
          // When another tab still aliases the same id, drop is a no-op — mark
          // skipOrphanReattachTo so orphan rescue / post-null discovery cannot
          // re-bind this releasing tab to the dead broker without a watcher.
          dropReleasedHandoffBrokerEntry(releasedObserverId)
          skipOrphanReattachTo = releasedObserverId
        }

        // Preflight: read agent status and block if the SDK / binary is
        // not installed. The session page must never trigger a download
        // or install — if the agent is not ready, prompt the user to
        // install it from Agent Settings instead.
        //
        // Every failure below is published with `publishConnectError` — a
        // notification with the settings / retry actions, and the error state
        // of the surface's connection-status heart. It is thrown as an
        // "alerted" error so the catch-all at the bottom doesn't publish a
        // second, vaguer copy of it.
        try {
          configuredAgent = await acpGetAgentStatus(agentType)
        } catch (error) {
          const reason = t("unableReadAgentConfig", {
            message: normalizeErrorMessage(error),
          })
          publishConnectError({
            agentType,
            title: t("connectFailedTitle", { agent: getAgentLabel(agentType) }),
            detail: reason,
            opensAgentSettings: true,
          })
          throw createAlertedError(reason)
        }

        const blocked = resolveConnectBlockState(configuredAgent)
        if (blocked.kind !== "none") {
          // "…is not installed" is a whole headline on its own; the other
          // blocks read as the reason a connect failed.
          publishConnectError(
            blocked.kind === "sdk_missing"
              ? {
                  agentType,
                  title: blocked.reason,
                  detail: null,
                  opensAgentSettings: true,
                }
              : {
                  agentType,
                  title: t("connectFailedTitle", {
                    agent: getAgentLabel(agentType),
                  }),
                  detail: blocked.reason,
                  opensAgentSettings: true,
                }
          )
          throw createAlertedError(blocked.reason)
        }

        const nextWorkingDir = workingDir ?? null
        let existingKey = canonicalKey(contextKey)
        let existing = storeRef.current.connections.get(existingKey)
        if (
          existing &&
          (existing.status === "prompting" || existing.status === "connecting")
        ) {
          const staleId = existing.connectionId
          const sharedOwner = existing.sharedSession != null
          const rekeysBefore = rekeyGenerationRef.current.get(contextKey) ?? 0
          // Same fence as the keepalive loop: a shared owner must not lose
          // its attach subscription because legacy touch returned false.
          if (!sharedOwner && !(await isConnectionLiveOnBackend(staleId))) {
            markConnectionGone(existingKey, staleId)
          }
          existingKey = canonicalKey(contextKey)
          existing = storeRef.current.connections.get(existingKey)
          if (abandonedKeysRef.current.has(contextKey)) return
          if (
            !existing &&
            (rekeyGenerationRef.current.get(contextKey) ?? 0) !== rekeysBefore
          ) {
            return
          }
          const pendingAfterProbe =
            pendingConnectRequestsRef.current.get(contextKey)
          if (
            pendingAfterProbe &&
            !sameConnectRequest(pendingAfterProbe, request)
          ) {
            return
          }
        }
        if (existing) {
          if (
            existing.agentType === agentType &&
            existing.workingDir === nextWorkingDir &&
            existing.status !== "disconnected" &&
            existing.status !== "error"
          ) {
            // Ensure tab alias still points at the live canonical entry
            // (e.g. remount with the same viewer params).
            if (
              existing.isViewer &&
              observerAliasesRef.current.get(contextKey) !==
                existing.connectionId
            ) {
              observerAliasesRef.current.set(contextKey, existing.connectionId)
            }
            return
          }
          if (
            existing.status !== "disconnected" &&
            existing.status !== "error"
          ) {
            // A viewer doesn't own the backend connection — detach only, never
            // acpDisconnect (that would kill the owner's agent). Owners are
            // disconnected normally before re-spawning under new params.
            // Pop-out / detached suppress: also detach-only (keep agent alive).
            if (observerAliasesRef.current.has(contextKey)) {
              releaseObserverAlias(contextKey)
            } else if (!existing.isViewer) {
              const suppressBare =
                existing.conversationId != null &&
                (isTransferringOut(existing.conversationId) ||
                  isFrontendDisconnectSuppressed(existing.conversationId))
              if (!suppressBare) {
                await acpDisconnect(
                  existing.connectionId,
                  disconnectLeaseWithOrigin(
                    leaseArgsForDisconnect(existing),
                    "connection_superseded"
                  )
                ).catch(() => {})
              }
              reverseMapRef.current.delete(existing.connectionId)
              teardownAttachSubscription(existingKey)
              lastActivityRef.current.delete(existingKey)
              pendingUnmappedEventsRef.current.delete(existing.connectionId)
            } else {
              reverseMapRef.current.delete(existing.connectionId)
              teardownAttachSubscription(existingKey)
              lastActivityRef.current.delete(existingKey)
              pendingUnmappedEventsRef.current.delete(existing.connectionId)
            }
          }
        }

        // Orphan rescue: when no entry exists at this contextKey but an
        // alive connection with the same sessionId exists at another
        // contextKey, rekey instead of creating a fresh backend connection.
        // This handles tab close+reopen for newly-created conversations:
        // the original tab's contextKey (e.g. "new-XXXX") differs from
        // the canonical sidebar-reopen contextKey (e.g. "conv-{folderId}-
        // {agent}-{convId}"), and the orphaned connection holds the
        // in-flight live state (live_message, pending_permission, etc.)
        // that we want to preserve across the remount.
        //
        // Invariant: live ACP state for a backend connectionId must remain
        // addressable by that connectionId. Never rekey viewer / delegation /
        // connectionId-keyed rows onto a tab key — alias the tab instead so
        // a later connectAsViewer reuses the same state + subscription.
        if (!existing && sessionId) {
          let orphanKey: string | null = null
          let orphanConn: ConnectionState | null = null
          for (const [key, conn] of storeRef.current.connections) {
            if (key === contextKey) continue
            if (
              conn.sessionId === sessionId &&
              conn.agentType === agentType &&
              conn.workingDir === nextWorkingDir &&
              conn.status !== "disconnected" &&
              conn.status !== "error"
            ) {
              orphanKey = key
              orphanConn = conn
              break
            }
          }
          if (orphanKey && orphanConn) {
            const staysOnConnectionId =
              orphanConn.isViewer ||
              orphanConn.isDelegationChild ||
              orphanKey === orphanConn.connectionId
            // Confirmed-null handoff: skip rebind to the known-dead broker when
            // another observer alias kept the store entry alive. Fall through
            // to owner spawn instead of attach-without-watcher.
            const skipDeadHandoffBroker =
              skipOrphanReattachTo != null &&
              orphanConn.connectionId === skipOrphanReattachTo
            if (staysOnConnectionId && !skipDeadHandoffBroker) {
              await connectAsViewer(
                contextKey,
                orphanConn.connectionId,
                agentType,
                nextWorkingDir,
                conversationId ?? null
              )
              return
            }
            if (!staysOnConnectionId) {
              // Land the orphan's coalesced deltas while it still HAS an entry:
              // the reducer drops a `STREAM_BATCH` for a key with no connection.
              flushStreamingQueue(orphanKey)
              bindConnectionRoute(orphanConn.connectionId, contextKey)
              // The ingestor commits to the first reverse-map key. Leave the
              // orphan key in the set and a frame already queued resolves to
              // a row that this rekey is about to delete.
              releaseConnectionRoute(orphanConn.connectionId, orphanKey)
              const lastActivity = lastActivityRef.current.get(orphanKey)
              lastActivityRef.current.delete(orphanKey)
              lastActivityRef.current.set(
                contextKey,
                lastActivity ?? Date.now()
              )
              if (storeRef.current.activeKey === orphanKey) {
                setActiveKey(contextKey)
              }
              // Migrate any active attach subscription from the orphan key to
              // the new key. The handlers' contextKey was captured by closure
              // at attach time, so a simple Map rename would leave events
              // dispatching to the (now-removed) orphan key. Detach + re-attach
              // with the current cursor is correct: the attach response is
              // either a (possibly empty) replay or a fresh snapshot, both
              // converge on the same state.
              const orphanCursor = orphanConn.lastAppliedSeq
              teardownAttachSubscription(orphanKey)
              // Rekey removes the old store key. Clear any tab aliases that
              // still pointed at the pre-rekey owner key.
              clearAliasesPointingTo(orphanKey)
              if (orphanConn.connectionId !== orphanKey) {
                clearAliasesPointingTo(orphanConn.connectionId)
              }
              rekeyGenerationRef.current.set(
                orphanKey,
                (rekeyGenerationRef.current.get(orphanKey) ?? 0) + 1
              )
              dispatch({
                type: "REKEY_CONNECTION",
                fromKey: orphanKey,
                toKey: contextKey,
              })
              setupAttachSubscription(
                contextKey,
                orphanConn.connectionId,
                orphanCursor
              )
              return
            }
            // staysOnConnectionId && skipDeadHandoffBroker: fall through.
          }
        }

        // Cross-client viewer attach. Before spawning a NEW backend agent, ask
        // whether another client already holds a LIVE connection for this
        // persisted conversation; if so, attach to it as a (co-controlling)
        // both clients stream the same in-flight turn (fixes desktop→browser
        // streaming). Only for real persisted conversations (id > 0) — a
        // brand-new conversation has no live owner yet, so we spawn + own.
        // Best-effort: a discovery failure falls through to the owner spawn.
        if (conversationId != null && conversationId > 0) {
          let discovered: ConversationConnectionInfo | null = null
          try {
            // Pass sessionId so discovery can fall back to external_id when the
            // live owner hasn't bound its conversation_id yet (pre-first-prompt
            // window) — without it a second client would reuse the owner's
            // connection as a mis-tagged owner and kill it on tab close. The
            // external_id fallback is matched WITH agentType (external_id is
            // unique only per agent).
            discovered = await acpFindConnectionForConversation(
              conversationId,
              sessionId,
              agentType
            )
          } catch (e) {
            console.warn(
              "[acp-context] connection discovery failed for conversation",
              conversationId,
              e
            )
          }
          // Discovery awaited: re-check the abandon/supersede guards in case a
          // disconnect() or a newer connect() for this key landed meanwhile
          // (mirrors the post-acpConnect guards below). The finally block
          // clears connectingKeys/abandoned, so a bare return is safe.
          if (abandonedKeysRef.current.has(contextKey)) {
            return
          }
          const pendingAfterDiscovery =
            pendingConnectRequestsRef.current.get(contextKey)
          if (
            pendingAfterDiscovery &&
            !sameConnectRequest(pendingAfterDiscovery, request)
          ) {
            return
          }
          if (discovered != null) {
            // Malformed discovery payload: fail closed and fall through to spawn.
            if (!isValidConversationConnectionInfo(discovered)) {
              console.warn(
                "[acp-context] connection discovery returned malformed payload",
                discovered
              )
            } else if (
              skipOrphanReattachTo == null ||
              discovered.connection_id !== skipOrphanReattachTo
            ) {
              const localOwnerKey = localOwnerKeyOf(discovered.connection_id)
              if (localOwnerKey !== contextKey) {
                const attached = await connectAsViewer(
                  contextKey,
                  discovered.connection_id,
                  agentType,
                  nextWorkingDir,
                  conversationId ?? null
                )
                if (attached) return
              }
            }
          }
        }

        // Wait for the legacy global listener to register so Tauri's drain
        // path picks up any events emitted between acpConnect returning
        // and reverseMap.set below. Web/remote use attach which doesn't
        // need this gate, but the wait is a fast no-op once the initial
        // subscribe resolves.
        await waitForListenerReady()
        // Ship the new-conversation default (mode + per-config values,
        // persisted per agentType in localStorage) up to the backend at
        // connect time, with the conversation's id when it is an existing one:
        // the backend then replays that conversation's OWN stored selection
        // instead, and uses the default only for a draft or (once) a legacy
        // conversation that never recorded one (codeg#1179).
        //
        // Previously: ship the user's saved selector preferences up to the
        // backend at connect time. The backend applies them on the freshly-attached
        // session before emitting `session_modes` / `session_config_options`,
        // so by the time the frontend sees those events (or a snapshot frame
        // on the Subscribe-with-Snapshot attach), `current_mode_id` and
        // `current_value` already reflect the user's preferences. This
        // eliminates the prior "intercept event → overwrite locally → sync
        // back to agent" path, which fixed new-conversation flow but quietly
        // regressed when the snapshot path replaced the event path on tab
        // re-open (the snapshot frame doesn't carry a `session_modes` event,
        // so the apply-on-event hook never fired).
        // With any one-off selection this surface was opened with (the ask
        // composer's pick, `setConnectSelection`) laid over the default.
        const savedPrefs = getSavedPrefsForConnect(agentType, contextKey)
        const coldOwnerOperationId =
          ownerOperationId && ownerOperationId.trim() !== ""
            ? ownerOperationId.trim()
            : null
        const coldOwnerWindowLabel =
          coldOwnerOperationId && conversationId != null
            ? `conversation-${conversationId}`
            : null
        const coldLease = coldOwnerOperationId
          ? {
              expectedOperationId: coldOwnerOperationId,
              expectedOwnerWindow: coldOwnerWindowLabel,
              expectedOwnershipGeneration: 0 as number | null,
            }
          : null
        let connectionId: string
        try {
          connectionId = await acpConnect(
            agentType,
            workingDir,
            sessionId,
            savedPrefs.modeId,
            savedPrefs.configValues,
            conversationId != null && conversationId > 0
              ? conversationId
              : null,
            request.delegationRouteOverride,
            coldOwnerOperationId
          )
        } catch (spawnErr) {
          // Another live connection already owns this conversation under a
          // different route. Attach as a viewer and keep its snapshot route.
          const appErr = extractAppCommandError(spawnErr)
          if (
            appErr?.code === "session_route_conflict" &&
            typeof appErr.detail === "string" &&
            appErr.detail.length > 0
          ) {
            await connectAsViewer(
              contextKey,
              appErr.detail,
              agentType,
              nextWorkingDir,
              conversationId ?? null
            )
            return
          }
          throw spawnErr
        }

        // If disconnect was requested while connect was in flight,
        // tear down immediately instead of registering the connection.
        // Detached suppress / transfer fence: never bare-acpDisconnect.
        const suppressBareSpawn =
          conversationId != null &&
          (isTransferringOut(conversationId) ||
            isFrontendDisconnectSuppressed(conversationId))
        if (abandonedKeysRef.current.has(contextKey)) {
          // The backend dedups by (agent, cwd, session), so `acpConnect` may
          // have handed back a connection this client already holds under
          // another contextKey. Killing that one would end a turn nobody
          // asked to stop.
          if (
            !suppressBareSpawn &&
            !isConnectionReferencedLocally(connectionId)
          ) {
            acpDisconnect(
              connectionId,
              disconnectLeaseWithOrigin(coldLease, "abandoned_connect")
            ).catch(() => {})
          }
          return
        }
        const pendingRequest = pendingConnectRequestsRef.current.get(contextKey)
        if (pendingRequest && !sameConnectRequest(pendingRequest, request)) {
          if (
            !suppressBareSpawn &&
            !isConnectionReferencedLocally(connectionId)
          ) {
            acpDisconnect(
              connectionId,
              disconnectLeaseWithOrigin(coldLease, "abandoned_connect")
            ).catch(() => {})
          }
          return
        }

        lastActivityRef.current.set(contextKey, Date.now())
        dispatch({
          type: "CONNECTION_CREATED",
          contextKey,
          connectionId,
          agentType,
          workingDir: nextWorkingDir,
          conversationId: conversationId ?? null,
          delegationRouteOverride: delegationRouteOverride ?? null,
          ownerOperationId: coldOwnerOperationId,
          ownerWindowLabel: coldOwnerWindowLabel,
          ownershipGeneration: coldOwnerOperationId != null ? 0 : null,
        })

        // Subscribe-with-Snapshot path. When the active transport supports
        // the attach protocol (currently web mode), the per-connection WS
        // stream delivers snapshot + replay + live events atomically — no
        // separate snapshot HTTP fetch, no reverse-map, no unmapped buffer.
        // Returns null on transports without attach support; we fall
        // through to the legacy snapshot+global-listener path below.
        const attachSub = setupAttachSubscription(
          contextKey,
          connectionId,
          undefined
        )
        if (attachSub) {
          // The attach stream delivers events, but provider teardown walks
          // the route table to release a shared lease or disconnect an owner.
          bindConnectionRoute(connectionId, contextKey)
        } else {
          // Legacy path (Tauri desktop, RemoteDesktop): same flow as
          // before Phase 3. Awaits snapshot HTTP first, then registers
          // reverseMap, then drains any envelopes that arrived on the
          // global listener while the snapshot was in flight.
          let snapshotPatch:
            | import("@/lib/snapshot-denormalize").SnapshotPatch
            | null = null
          try {
            const snapshot = await acpGetSessionSnapshot(connectionId)
            if (snapshot) {
              snapshotPatch = denormalizeSnapshot(snapshot)
            }
          } catch (e: unknown) {
            console.warn(
              "[acp-context] snapshot fetch failed for",
              connectionId,
              e
            )
          }

          const current = storeRef.current.connections.get(contextKey)
          if (
            current?.connectionId !== connectionId ||
            abandonedKeysRef.current.has(contextKey)
          ) {
            return
          }

          if (snapshotPatch) {
            const leftoverRuntimeIds = leftoverLiveRuntimeIdsForHydrate(
              storeRef.current.connections.get(contextKey),
              snapshotPatch
            )
            dispatch({
              type: "HYDRATE_FROM_SNAPSHOT",
              contextKey,
              patch: presentSnapshotPatchRef.current(contextKey, snapshotPatch),
            })
            // Recover delegation bindings from the snapshot here too. On
            // Tauri the firehose also delivers the events (so this is an
            // idempotent no-op), but it keeps RemoteDesktop and the legacy
            // path symmetric with the attach path above.
            seedDelegationsFromSnapshot(
              snapshotPatch.connectionId,
              snapshotPatch.activeDelegations,
              snapshotPatch.eventSeq
            )
            recoverAfterSnapshotHydrate(contextKey, snapshotPatch, {
              isInitialColdHydrate: true,
              recoverBackgroundDetail:
                (snapshotPatch.backgroundDetailRevision ?? 0) > 0,
              resetBackgroundTranscript:
                (snapshotPatch.backgroundTranscriptGeneration ?? 0) > 0,
              leftoverRuntimeIds,
            })
          }

          bindConnectionRoute(connectionId, contextKey)

          const buffered = consumeBufferedEvents(connectionId)
          if (buffered.length > 0) {
            for (const event of buffered) {
              applyMappedEnvelope(contextKey, event)
            }
            flushStreamingQueue(contextKey)
          }
        }
      } catch (err) {
        const pendingRequest = pendingConnectRequestsRef.current.get(contextKey)
        const superseded =
          pendingRequest != null && !sameConnectRequest(pendingRequest, request)
        if (!superseded && !isAlertedError(err)) {
          // Prefer structured AppCommandError payloads (shell preflight
          // i18n_key) while keeping the legacy SdkNotInstalled string
          // path. Only shell AcpError variants serialize as objects;
          // all other ACP errors remain bare strings.
          const appError = extractAppCommandError(err)
          const message = toLocalizedErrorMessage(
            err,
            t as unknown as (
              key: string,
              params?: Record<string, string | number>
            ) => string
          )
          const agentLabel = getAgentLabel(agentType)
          // Backend safety net: if the agent turned out to be not
          // installed (e.g. the binary was removed between preflight
          // and spawn), surface the same install prompt with a direct
          // "Open Agent Settings" action. Title is localized via the
          // same i18n key the preflight path uses.
          //
          // INVARIANT: `AcpError::SdkNotInstalled` still serializes as a
          // bare string whose payload contains "is not installed". Shell
          // failures serialize as AppCommandError objects with a stable
          // `code` / `i18n_key` instead.
          const sdkMissing =
            appError?.code === "sdk_not_installed" ||
            message.includes("is not installed")
          if (sdkMissing) {
            publishConnectError({
              agentType,
              title: configuredAgent?.is_acp_adapter
                ? t("blocked.adapterMissing", { agent: agentLabel })
                : t("blocked.sdkMissing", { agent: agentLabel }),
              detail: t("agentsSetupHint"),
              opensAgentSettings: true,
            })
          } else {
            publishConnectError({
              agentType,
              title: t("connectFailedTitle", { agent: agentLabel }),
              detail: message,
              opensAgentSettings: false,
            })
          }
        }
        if (!superseded) {
          throw err
        }
      } finally {
        const wasAbandoned = abandonedKeysRef.current.has(contextKey)
        connectingKeysRef.current.delete(contextKey)
        inflightConnectRequestsRef.current.delete(contextKey)
        setConnectPending(contextKey, null)
        abandonedKeysRef.current.delete(contextKey)
        const settledWaiters = connectSettledWaitersRef.current.get(contextKey)
        if (settledWaiters) {
          connectSettledWaitersRef.current.delete(contextKey)
          for (const resolveWaiter of settledWaiters) resolveWaiter()
        }
        const pendingRequest = pendingConnectRequestsRef.current.get(contextKey)
        if (pendingRequest) {
          pendingConnectRequestsRef.current.delete(contextKey)
          if (wasAbandoned || !sameConnectRequest(pendingRequest, request)) {
            queueMicrotask(() => {
              connectRef
                .current?.(
                  contextKey,
                  pendingRequest.agentType,
                  pendingRequest.workingDir,
                  pendingRequest.sessionId,
                  pendingRequest.conversationId,
                  pendingRequest.delegationRouteOverride,
                  pendingRequest.ownerOperationId,
                  pendingRequest.intent,
                  pendingRequest.retryObserverDiscovery
                )
                .catch(() => {})
            })
          }
        }
      }
    },
    [
      aliasKeysFor,
      applyMappedEnvelope,
      canonicalKey,
      clearAliasesPointingTo,
      captureIdentityBeforeRemoval,
      connectAsViewer,
      consumeBufferedEvents,
      dispatch,
      flushStreamingQueue,
      isConnectionLiveOnBackend,
      isConnectionReferencedLocally,
      localOwnerKeyOf,
      markConnectionGone,
      recoverAfterSnapshotHydrate,
      releaseObserverAlias,
      notifyConnectError,
      resolveConnectBlockState,
      seedDelegationsFromSnapshot,
      setActiveKey,
      setConnectError,
      setConnectPending,
      setupAttachSubscription,
      t,
      teardownAttachSubscription,
      waitForListenerReady,
    ]
  )

  const disconnect = useCallback(
    async (
      contextKey: string,
      reason?: boolean | AcpDisconnectOrigin
    ): Promise<boolean> => {
      const onlyIfIdle = reason === true
      const origin =
        typeof reason === "string"
          ? reason
          : reason === true
            ? undefined
            : "explicit_user"
      pendingConnectRequestsRef.current.delete(contextKey)
      // A snapshot fetch still in flight must settle the connect() promise
      // when this surface goes away. Otherwise the caller waits on native
      // IPC that nobody will watch.
      cancelHydrationEchoes(contextKey)
      // Cancel in-flight observer discovery delays and handoff re-entry.
      cancelObserverDelay(contextKey)
      clearHandoffWatcher(contextKey)
      // The last attempt's failure no longer describes this surface.
      setConnectError(contextKey, null)
      // Always mark abandoned when connect is in flight for this key — even if
      // we only release an observer alias below. Mid-lookup discovery can still
      // complete after the delay is cancelled; without abandonedKeys the
      // post-lookup path would re-bind the broker after the tab closed.
      if (connectingKeysRef.current.has(contextKey)) {
        abandonedKeysRef.current.add(contextKey)
      }
      if (observerAliasesRef.current.has(contextKey)) {
        releaseObserverAlias(contextKey)
        return false
      }
      const conn = storeRef.current.connections.get(contextKey)
      if (!conn) {
        // connect() is still in flight with no store entry yet — abandoned
        // already set above when connectingKeys has the key.
        return false
      }
      // The connection's failure toasts are over once it is torn down (the
      // owner letting go kills the agent) or no surface is left on it — not
      // while a viewer closes and another surface still shows it.
      const connectionStillShown = Array.from(
        storeRef.current.connections
      ).some(
        ([key, other]) =>
          key !== contextKey && other.connectionId === conn.connectionId
      )
      if (!conn.isViewer || !connectionStillShown) {
        retireTurnFailures(conn.connectionId)
      }
      // Before either branch drops the entry: an explicit teardown is also how
      // a `reconnect` starts, and the session it resumes may only ever have
      // been known to the entry (cold attach hydrates it from the snapshot,
      // never from a replayed `session_started`).
      captureIdentityBeforeRemoval(contextKey)
      if (conn.sharedSession) {
        teardownAttachSubscription(contextKey)
        reverseMapRef.current.delete(conn.connectionId)
        pendingUnmappedEventsRef.current.delete(conn.connectionId)
        lastActivityRef.current.delete(contextKey)
        clearAliasesPointingTo(contextKey)
        if (conn.connectionId !== contextKey) {
          clearAliasesPointingTo(conn.connectionId)
        }
        await acpReleaseLease(
          conn.connectionId,
          conn.sharedSession.generation,
          conn.sharedSession.leaseId
        ).catch(() => {})
        if (origin === "explicit_user") {
          await acpTerminateSharedSession(
            conn.connectionId,
            conn.sharedSession.generation
          )
        }
        dispatch({ type: "CONNECTION_REMOVED", contextKey })
        return true
      }
      if (conn.isViewer) {
        // Viewer teardown: drop our read-only attachment WITHOUT
        // `acpDisconnect` — the backend connection belongs to another client,
        // and disconnecting it would kill the owner's agent mid-turn. Mirrors
        // detachDelegationChild. The owner's own disconnect / the idle sweep
        // governs the connection's real lifetime.
        teardownAttachSubscription(contextKey)
        reverseMapRef.current.delete(conn.connectionId)
        pendingUnmappedEventsRef.current.delete(conn.connectionId)
        lastActivityRef.current.delete(contextKey)
        // Drop any tab aliases that pointed at this canonical entry.
        clearAliasesPointingTo(contextKey)
        dispatch({ type: "CONNECTION_REMOVED", contextKey })
        return true
      }
      // Pop-out transfer / detached suppress: release local UI ownership without
      // killing the agent (transfer fence or pre-commit-ack suppress).
      if (
        conn.conversationId != null &&
        (isTransferringOut(conn.conversationId) ||
          isFrontendDisconnectSuppressed(conn.conversationId))
      ) {
        // Fenced source-tab teardown (e.g. user closes main tab while reverse
        // is still pending): snapshot into releasedForReclaim so late Reversed
        // can full-reclaim a main owner. Without this, reclaim only updates
        // in-place and returns success with zero owners → agent orphan.
        if (
          isTransferringOut(conn.conversationId) &&
          !conn.isDelegationChild &&
          !conn.isViewer
        ) {
          const fence = getTransferFence(conn.conversationId)
          if (fence) {
            const reclaimKey = `${conn.conversationId}:${fence.operationId}`
            const prev = releasedForReclaimRef.current.get(reclaimKey) ?? []
            if (!prev.some((e) => e.contextKey === contextKey)) {
              prev.push({
                contextKey,
                connectionId: conn.connectionId,
                agentType: conn.agentType,
                workingDir: conn.workingDir,
                conversationId: conn.conversationId,
                ownershipGeneration: conn.ownershipGeneration ?? null,
                ownerOperationId: conn.ownerOperationId ?? fence.operationId,
                ownerWindowLabel: conn.ownerWindowLabel ?? "main",
              })
              releasedForReclaimRef.current.set(reclaimKey, prev)
            }
            markMainReleased(conn.conversationId, fence.operationId)
          }
        }
        teardownAttachSubscription(contextKey)
        reverseMapRef.current.delete(conn.connectionId)
        pendingUnmappedEventsRef.current.delete(conn.connectionId)
        lastActivityRef.current.delete(contextKey)
        clearAliasesPointingTo(contextKey)
        if (conn.connectionId !== contextKey) {
          clearAliasesPointingTo(conn.connectionId)
        }
        dispatch({ type: "CONNECTION_REMOVED", contextKey })
        return true
      }
      // A failed backend teardown must not strand the local entry: propagating
      // would leak the attach subscription and leave an entry that makes the
      // next `connect()` take its "already connected" fast path. Release
      // locally either way, and report whether the backend is actually gone.
      let tornDown = true
      const released = await (
        onlyIfIdle
          ? acpDisconnect(conn.connectionId, true)
          : acpDisconnect(
              conn.connectionId,
              disconnectLeaseWithOrigin(
                leaseArgsForDisconnect(conn),
                origin ?? "explicit_user"
              )
            )
      ).catch((error: unknown) => {
        if (isConnectionGoneError(error)) return
        console.warn("[Acp] backend teardown failed, releasing locally:", error)
        tornDown = false
      })
      if (released === false) return false
      releaseConnectionRoute(conn.connectionId, contextKey)
      teardownAttachSubscription(contextKey)
      lastActivityRef.current.delete(contextKey)
      pendingUnmappedEventsRef.current.delete(conn.connectionId)
      // Owner teardown under the canonical key may still have tab aliases
      // from a prior observer bind that re-bound ownership; clear them.
      clearAliasesPointingTo(contextKey)
      // Also clear aliases that pointed at the backend connectionId when the
      // owner was stored under a different context key.
      if (conn.connectionId !== contextKey) {
        clearAliasesPointingTo(conn.connectionId)
      }
      dispatch({ type: "CONNECTION_REMOVED", contextKey })
      return tornDown
    },
    [
      cancelHydrationEchoes,
      clearAliasesPointingTo,
      dispatch,
      releaseObserverAlias,
      retireTurnFailures,
      setConnectError,
      teardownAttachSubscription,
    ]
  )

  const reapplyConfig = useCallback(
    async (contextKey: string): Promise<boolean> => {
      const conn = storeRef.current.connections.get(contextKey)
      // Viewers / delegation children don't own the process, and shared roots
      // need a coordinated broker recreate transition rather than reattach.
      // The banner hides restart for all three, but guard here too so callers
      // cannot report a false "applied" confirmation for a no-op.
      if (
        !conn ||
        conn.isViewer ||
        conn.isDelegationChild ||
        conn.sharedSession
      )
        return false
      // Capture identity BEFORE teardown. `sessionId` is what makes the new
      // process resume this conversation (session/load) rather than start fresh.
      // conversationId + route override are also reused so reconnect keeps the
      // same route plan inputs the user last chose.
      const {
        agentType,
        workingDir,
        sessionId,
        conversationId: boundConversationId,
        delegationRouteOverride: boundRouteOverride,
        ownerOperationId: boundOwnerOperationId,
      } = conn
      const tornDown = await disconnect(contextKey, "config_reapply")
      await connect(
        contextKey,
        agentType,
        workingDir ?? undefined,
        sessionId ?? undefined,
        boundConversationId ?? undefined,
        boundRouteOverride ?? undefined,
        boundOwnerOperationId
      )
      // Reconnect regardless — the user is left with a working connection
      // either way — but an unconfirmed teardown means the old process may
      // still be alive and holding the OLD config, and `connect()` can land
      // right back on it. Returning false keeps the caller from showing an
      // "applied" confirmation it can't stand behind.
      return tornDown
    },
    [connect, disconnect]
  )

  // Params a reconnect would use: the LIVE connection wins (it carries what the
  // backend actually resolved — notably a sessionId minted after connect), with
  // the remembered request filling in what the store doesn't hold
  // (conversationId, and everything at all once the entry is gone).
  const resolveReconnectRequest = useCallback(
    (contextKey: string): ConnectRequest | null => {
      const conn = storeRef.current.connections.get(canonicalKey(contextKey))
      // Broker-owned: its lifetime is the parent's delegation_started /
      // _completed pair, and disconnecting would kill a child the user never
      // spawned. Bail before falling back to any remembered params.
      if (conn?.isDelegationChild) return null
      const remembered = lastConnectParamsRef.current.get(contextKey)
      const agentType = conn?.agentType ?? remembered?.agentType
      if (!agentType) return null
      return {
        agentType,
        workingDir: conn?.workingDir ?? remembered?.workingDir ?? undefined,
        sessionId: conn?.sessionId ?? remembered?.sessionId ?? undefined,
        conversationId: conn?.conversationId ?? remembered?.conversationId,
        delegationRouteOverride: remembered?.delegationRouteOverride,
        ownerOperationId: remembered?.ownerOperationId,
        sharedRequestId: remembered?.sharedRequestId,
        retryFailedGeneration: remembered?.retryFailedGeneration,
        sharedReconnect: remembered?.sharedReconnect,
        intent: remembered?.intent ?? "own_or_observe",
        retryObserverDiscovery: remembered?.retryObserverDiscovery ?? false,
      }
    },
    [canonicalKey]
  )

  const getReconnectInfo = useCallback(
    (contextKey: string) => {
      const request = resolveReconnectRequest(contextKey)
      if (!request) return null
      return {
        agentType: request.agentType,
        workingDir: request.workingDir ?? null,
        sessionId: request.sessionId ?? null,
      }
    },
    [resolveReconnectRequest]
  )

  // Settle-point for an in-flight connect() on a key. Resolves `true` once that
  // connect finishes (immediately when nothing is connecting), `false` if it
  // has not answered within the timeout — a connect whose IPC never settles
  // must not hold the caller forever.
  const waitForConnectSettled = useCallback(
    (contextKey: string): Promise<boolean> => {
      if (!connectingKeysRef.current.has(contextKey))
        return Promise.resolve(true)
      return new Promise<boolean>((resolve) => {
        const onSettled = () => {
          clearTimeout(timer)
          resolve(true)
        }
        const timer = setTimeout(() => {
          // Drop our resolver so the abandoned wait can't accumulate on a key
          // that keeps failing to settle — including the key itself once the
          // last waiter gives up, since a connect that never answers would
          // otherwise leave the empty list behind for good.
          const waiters = connectSettledWaitersRef.current.get(contextKey)
          const at = waiters?.indexOf(onSettled) ?? -1
          if (waiters && at >= 0) waiters.splice(at, 1)
          if (waiters?.length === 0) {
            connectSettledWaitersRef.current.delete(contextKey)
          }
          resolve(false)
        }, CONNECT_SETTLE_WAIT_TIMEOUT_MS)
        const waiters = connectSettledWaitersRef.current.get(contextKey)
        if (waiters) waiters.push(onSettled)
        else connectSettledWaitersRef.current.set(contextKey, [onSettled])
      })
    },
    []
  )

  const reconnect = useCallback(
    async (contextKey: string): Promise<boolean> => {
      // A connect() already in flight would SWALLOW this one: connect() parks a
      // same-parameter request as pending and its `finally` discards it as a
      // duplicate, so the button would spin once and change nothing — with no
      // store entry yet, the teardown below wouldn't run either. Wait for the
      // attempt to settle and then rebuild: the user asked for a new
      // connection, not to join whatever is already running (they typically
      // click precisely BECAUSE the connecting state is stuck).
      //
      // Bounded rather than looped-to-clear: a key that keeps reconnecting on
      // its own must not hang the button forever, and one more contending
      // connect is what connectingKeysRef already exists to serialise.
      //
      // Each wait is also time-bounded, because the connect this one is stuck
      // behind may never answer at all. Rebuilding anyway would be worse than
      // useless — connect() would park it as a duplicate and drop it — so give
      // up and hand the button back instead of spinning on a wedged IPC.
      for (let i = 0; i < MAX_RECONNECT_SETTLE_WAITS; i++) {
        if (!connectingKeysRef.current.has(contextKey)) break
        if (!(await waitForConnectSettled(contextKey))) return false
      }
      // Resolved AFTER the wait: the connect we just waited on may have minted
      // the sessionId that makes this a resume rather than a fresh session.
      let request = resolveReconnectRequest(contextKey)
      if (!request) return false
      const shared = storeRef.current.connections.get(contextKey)?.sharedSession
      if (shared?.phase.phase === "failed") {
        if (!shared.phase.cleanupComplete) return false
        request = {
          ...request,
          sharedRequestId: newSharedRequestId(),
          retryFailedGeneration: shared.generation,
        }
        lastConnectParamsRef.current.set(contextKey, request)
      }
      // Tear down first even though connect() would: its "same params, still
      // alive → no-op" fast path would otherwise swallow the whole thing, and
      // this button exists precisely to rebuild a connection whose params did
      // NOT change. `disconnect` detaches viewers without killing the owner's
      // agent, so this stays safe for them too.
      //
      // An unconfirmed teardown is deliberately NOT fatal here: the local entry
      // is released either way, and refusing to reconnect would strand the user
      // on the dead connection this button exists to replace.
      // Viewers live under the backend connectionId with the tab as an
      // alias, so `connections.has(tabKey)` is false. Still detach first:
      // otherwise `connect()` treats the leftover alias as a broker handoff
      // and waits out the discovery delay ladder for the owner to die.
      if (
        storeRef.current.connections.has(contextKey) ||
        observerAliasesRef.current.has(contextKey)
      ) {
        await disconnect(contextKey, "connection_superseded")
      }
      await connect(
        contextKey,
        request.agentType,
        request.workingDir,
        request.sessionId,
        request.conversationId
      )
      return true
    },
    [connect, disconnect, resolveReconnectRequest, waitForConnectSettled]
  )

  // Synced in a layout effect rather than during render. Every reader runs
  // after the commit: `connectRef` from a connect() `finally` (async, so past
  // any awaiting), `reconnectRef` from a toast's Retry click.
  useLayoutEffect(() => {
    connectRef.current = connect
    reconnectRef.current = reconnect
  })

  const dismissConfigStale = useCallback(
    (contextKey: string) => {
      dispatch({ type: "DISMISS_CONFIG_STALE", contextKey })
    },
    [dispatch]
  )

  const dismissSessionFailuresAction = useCallback(
    (contextKey: string, ids: string[]) => {
      dispatch({
        type: "DISMISS_SESSION_FAILURES",
        contextKey: canonicalKey(contextKey),
        ids,
      })
    },
    [canonicalKey, dispatch]
  )

  const disconnectAll = useCallback(async () => {
    const promises: Promise<void>[] = []
    cancelAllHydrationEchoes()
    pendingConnectRequestsRef.current.clear()
    // Abort any in-flight observer/handoff settle so disconnectAll cannot leave
    // delayed reconnects firing after the store is cleared.
    cancelAllObserverDelays()
    clearAllHandoffWatchers()
    inflightConnectRequestsRef.current.clear()
    for (const contextKey of connectingKeysRef.current) {
      abandonedKeysRef.current.add(contextKey)
    }
    for (const [contextKey, conn] of storeRef.current.connections) {
      // Viewers attach to a connection another client owns — detach our
      // read-only subscription but never acpDisconnect (that would kill the
      // owner's agent). Owners are torn down normally unless pop-out suppress
      // / transfer fence is active (detached keepalive). Delegation children
      // also attach without owning the process — detach only.
      if (conn.sharedSession) {
        promises.push(
          acpReleaseLease(
            conn.connectionId,
            conn.sharedSession.generation,
            conn.sharedSession.leaseId
          ).catch(() => {})
        )
      } else if (!conn.isViewer && !conn.isDelegationChild) {
        const suppressBare =
          conn.conversationId != null &&
          (isTransferringOut(conn.conversationId) ||
            isFrontendDisconnectSuppressed(conn.conversationId))
        if (!suppressBare) {
          promises.push(
            acpDisconnect(
              conn.connectionId,
              disconnectLeaseWithOrigin(
                leaseArgsForDisconnect(conn),
                "disconnect_all"
              )
            ).catch(() => {})
          )
        }
      }
      reverseMapRef.current.delete(conn.connectionId)
      teardownAttachSubscription(contextKey)
      pendingUnmappedEventsRef.current.delete(conn.connectionId)
    }
    observerAliasesRef.current.clear()
    lastActivityRef.current.clear()
    // Same reuse hazard as the caches below, on a clock: a delta queued just
    // before this would otherwise dispatch up to STREAM_FLUSH_MAX_MS later,
    // into whatever now holds its contextKey. `dispatch` repeats this for
    // REMOVE_ALL; this call is the one ahead of the await below, which is the
    // window a still-armed timer would fire in.
    discardStreamingQueues()
    // Context keys are reused across backends: a connect failure recorded for
    // one must not greet whatever session reuses its key.
    for (const key of Array.from(storeRef.current.connectErrors.keys())) {
      setConnectError(key, null)
    }
    // Same reuse hazard: remembered connect params must not let a reconnect
    // resurrect the previous backend's session under a recycled key.
    lastConnectParamsRef.current.clear()
    for (const connectionId of Array.from(turnFailuresRef.current.keys())) {
      retireTurnFailures(connectionId)
    }
    rekeyGenerationRef.current.clear()
    await Promise.all(promises)
    dispatch({ type: "REMOVE_ALL" })
  }, [
    cancelAllHydrationEchoes,
    discardStreamingQueues,
    dispatch,
    retireTurnFailures,
    setConnectError,
    teardownAttachSubscription,
  ])

  // The newest setter still in flight per contextKey and selector. A
  // setter's IPC returns once its command is enqueued on the connection, and
  // the prompt goes through the same queue — so a prompt issued after the
  // newest pick of every selector was enqueued runs with what the composer
  // showed (codeg#1179). Only the NEWEST per selector is waited for: waiting
  // for a superseded one too would hold the prompt until that stale request
  // landed. Setters are issued at once, as before; the row records whatever
  // the session ends up running with.
  const inflightSettersRef = useRef(
    new Map<string, Map<string, Promise<unknown>>>()
  )
  const trackSetter = useCallback(
    <T,>(contextKey: string, selector: string, p: Promise<T>): Promise<T> => {
      let bySelector = inflightSettersRef.current.get(contextKey)
      if (!bySelector) {
        bySelector = new Map()
        inflightSettersRef.current.set(contextKey, bySelector)
      }
      const tracked = Promise.resolve(p).finally(() => {
        const cur = inflightSettersRef.current.get(contextKey)
        if (cur?.get(selector) === tracked) cur.delete(selector)
        if (cur && cur.size === 0) inflightSettersRef.current.delete(contextKey)
      })
      bySelector.set(selector, tracked)
      return tracked
    },
    []
  )

  const sendPrompt = useCallback(
    async (
      contextKey: string,
      blocks: PromptInputBlock[],
      opts?: {
        folderId?: number | null
        conversationId?: number | null
        clientMessageId?: string | null
        promptContext?: AcpPromptContext
        rewind?: PromptRewindTarget | null
        promptHandle?: PromptHandle | null
        onDispatch?: () => void
      }
    ) => {
      if (desktopDeliveryFailedRef.current || readDesktopDeliveryFailed()) {
        throw new Error(
          "Desktop ACP delivery failed; restart the application before sending"
        )
      }
      if (
        getTransport().isDesktop() &&
        getEventStream() === null &&
        listenerPhaseRef.current !== "ready"
      ) {
        throw new Error(
          "Desktop ACP event listener is not ready; cannot send prompt"
        )
      }
      const pendingSetters = [
        ...(inflightSettersRef.current.get(contextKey)?.values() ?? []),
      ]
      if (pendingSetters.length > 0) {
        await Promise.allSettled(pendingSetters)
      }
      const key = canonicalKey(contextKey)
      const conn = storeRef.current.connections.get(key)
      if (!conn) {
        if (opts?.rewind) throw new Error("The connection is gone; try again")
        throw Object.assign(new Error(`connection not found: ${contextKey}`), {
          code: CONNECTION_NOT_FOUND_CODE,
        })
      }
      lastActivityRef.current.set(key, Date.now())
      const promptContext = opts?.promptContext ?? {
        visibleText: null,
        locale: null,
      }
      const activity = beginRootConversationActivity(conn, opts?.conversationId)
      try {
        opts?.onDispatch?.()
        const shared = conn.sharedSession
        const identity = shared
          ? getSharedClientIdentity(shared.connectRequestId)
          : null
        if (opts?.promptHandle && !shared) {
          // `acpPrompt`'s contract (rejections included), plus the held prompt
          // a rerouted send carries (`heldPromptOf`) and a handle to send.
          const send = promptSendArgs(blocks, opts)
          admittedOrThrow(
            await acpPromptOutcome(conn.connectionId, send.blocks, {
              ...send.options,
              context: promptContext,
            })
          )
          return null
        }
        const result = shared
          ? await acpPrompt(
              conn.connectionId,
              blocks,
              opts?.folderId ?? null,
              opts?.conversationId ?? null,
              opts?.clientMessageId ?? null,
              promptContext,
              {
                generation: shared.generation,
                leaseId: shared.leaseId,
                clientInstanceId: identity!.clientInstanceId,
                clientRequestId: opts?.clientMessageId ?? newSharedRequestId(),
              },
              opts?.rewind ?? null
            )
          : await acpPrompt(
              conn.connectionId,
              blocks,
              opts?.folderId ?? null,
              opts?.conversationId ?? null,
              opts?.clientMessageId ?? null,
              promptContext,
              undefined,
              opts?.rewind ?? null
            )
        return result
      } catch (e) {
        rollbackRootConversationActivity(activity)
        if (isConnectionGoneError(e)) {
          markConnectionGone(key, conn.connectionId)
        }
        throw e
      }
    },
    [canonicalKey, markConnectionGone]
  )

  // Never writes the new-conversation default: this mostly runs as a send's
  // catch-up for the composer's mode, and the default is the draft
  // surfaces' to write at pick time (codeg#1179).
  const setMode = useCallback(
    async (contextKey: string, modeId: string) => {
      const key = canonicalKey(contextKey)
      const conn = storeRef.current.connections.get(key)
      if (!conn) return
      lastActivityRef.current.set(key, Date.now())
      const shared = conn.sharedSession
        ? {
            generation: conn.sharedSession.generation,
            leaseId: conn.sharedSession.leaseId,
          }
        : null
      await trackSetter(
        key,
        "mode",
        shared
          ? acpSetMode(conn.connectionId, modeId, shared)
          : acpSetMode(conn.connectionId, modeId)
      )
    },
    [canonicalKey, trackSetter]
  )

  const setConfigOption = useCallback(
    async (
      contextKey: string,
      configId: string,
      valueId: string,
      opts?: { saveAsDefault?: boolean }
    ) => {
      const key = canonicalKey(contextKey)
      const conn = storeRef.current.connections.get(key)
      if (!conn) return
      dispatch({
        type: "CONFIG_OPTION_CHANGED",
        contextKey: key,
        configId,
        valueId,
      })
      // The pick is the new-conversation default for this agent. An existing
      // conversation's row is updated by the backend from the same call.
      saveConfigPreference(conn.agentType, configId, valueId)
      void opts
      lastActivityRef.current.set(key, Date.now())
      const shared = conn.sharedSession
        ? {
            generation: conn.sharedSession.generation,
            leaseId: conn.sharedSession.leaseId,
          }
        : null
      await trackSetter(
        key,
        `config:${configId}`,
        shared
          ? acpSetConfigOption(conn.connectionId, configId, valueId, shared)
          : acpSetConfigOption(conn.connectionId, configId, valueId)
      )
    },
    [canonicalKey, dispatch, trackSetter]
  )

  const setComposerMode = useCallback(
    async (
      contextKey: string,
      modeId: string | null,
      opts?: { initial?: boolean }
    ): Promise<boolean> => {
      const conn = storeRef.current.connections.get(contextKey)
      if (!conn) return false
      const previous = conn.composerModeId ?? null
      dispatch({ type: "COMPOSER_MODE_CHANGED", contextKey, modeId })
      lastActivityRef.current.set(contextKey, Date.now())
      const rollback = () => {
        const cur = storeRef.current.connections.get(contextKey)
        if (
          cur?.connectionId === conn.connectionId &&
          (cur.composerModeId ?? null) === modeId
        ) {
          dispatch({
            type: "COMPOSER_MODE_CHANGED",
            contextKey,
            modeId: previous,
          })
        }
      }
      try {
        const applied = await acpSetComposerMode(
          conn.connectionId,
          modeId,
          opts?.initial ?? false
        )
        if (!applied) rollback()
        return applied
      } catch (e) {
        rollback()
        throw e
      }
    },
    [dispatch]
  )

  // First-send locks by contextKey (survives a canvas card replacement).
  const firstSendTokenRef = useRef(new Map<string, number>())
  const firstSendSeqRef = useRef(0)
  const beginFirstSend = useCallback(
    (contextKey: string) => {
      firstSendSeqRef.current += 1
      const token = firstSendSeqRef.current
      firstSendTokenRef.current.set(contextKey, token)
      dispatch({ type: "SELECTORS_LOCKED", contextKey, locked: true })
      return token
    },
    [dispatch]
  )
  const releaseFirstSend = useCallback(
    (contextKey: string, token: number) => {
      if (firstSendTokenRef.current.get(contextKey) !== token) return
      firstSendTokenRef.current.delete(contextKey)
      dispatch({ type: "SELECTORS_LOCKED", contextKey, locked: false })
    },
    [canonicalKey, dispatch]
  )

  const convergeSharedMutation = useCallback(
    (contextKey: string, conn: ConnectionState, error: unknown): boolean => {
      const shared = conn.sharedSession
      if (!shared || !isSharedInteractionConvergenceError(error)) return false
      const current = storeRef.current.connections.get(contextKey)
      if (
        current?.connectionId !== conn.connectionId ||
        current.sharedSession?.generation !== shared.generation
      ) {
        return true
      }
      teardownAttachSubscription(contextKey)
      setupAttachSubscription(
        contextKey,
        conn.connectionId,
        undefined,
        "cold",
        { generation: shared.generation, leaseId: shared.leaseId }
      )
      return true
    },
    [setupAttachSubscription, teardownAttachSubscription]
  )

  const cancel = useCallback(
    async (contextKey: string) => {
      const key = canonicalKey(contextKey)
      const conn = storeRef.current.connections.get(key)
      if (!conn) return
      // Snapshot cancelled-turn ownership before turn_complete may arrive late.
      // Every open alias needs its own fence; the external-id index is
      // intentionally one-to-one and therefore cannot represent them all.
      const runtimeConversationIds = new Set<number>()
      for (const [
        runtimeConversationId,
        runtime,
      ] of useConversationRuntimeStore.getState().byConversationId) {
        if (
          (conn.sessionId != null && runtime.externalId === conn.sessionId) ||
          (conn.liveMessage != null && runtime.liveMessage === conn.liveMessage)
        ) {
          runtimeConversationIds.add(runtimeConversationId)
        }
      }
      if (conn.sessionId) {
        const indexed = getConversationIdByExternalIdFromStore(conn.sessionId)
        if (indexed != null) runtimeConversationIds.add(indexed)
      }
      if (conn.conversationId != null) {
        runtimeConversationIds.add(conn.conversationId)
      }
      for (const runtimeConversationId of runtimeConversationIds) {
        noteUserStopTurnOwnership(runtimeConversationId)
      }
      const shared = conn.sharedSession
      if (shared) {
        const turnId = shared.activeTurn?.turnId
        if (!turnId) return
        try {
          await acpCancel(conn.connectionId, {
            generation: shared.generation,
            leaseId: shared.leaseId,
            turnId,
          })
        } catch (error) {
          if (!convergeSharedMutation(key, conn, error)) throw error
        }
        return
      }
      try {
        await acpCancel(conn.connectionId)
      } catch (error) {
        if (isConnectionGoneError(error)) {
          markConnectionGone(key, conn.connectionId)
          return
        }
        throw error
      }
    },
    [canonicalKey, convergeSharedMutation, markConnectionGone]
  )

  const cancelQueuedPrompt = useCallback(
    async (contextKey: string, queueItemId: string) => {
      const key = canonicalKey(contextKey)
      const conn = storeRef.current.connections.get(key)
      const shared = conn?.sharedSession
      if (!conn || !shared) return
      try {
        await acpCancelQueuedPrompt(conn.connectionId, queueItemId, {
          generation: shared.generation,
          leaseId: shared.leaseId,
        })
      } catch (error) {
        if (!convergeSharedMutation(key, conn, error)) throw error
      }
    },
    [canonicalKey, convergeSharedMutation]
  )

  const dismissFailedSharedPrompt = useCallback(
    (contextKey: string, queueItemId: string) => {
      dispatch({
        type: "DISMISS_FAILED_SHARED_PROMPT",
        contextKey: canonicalKey(contextKey),
        queueItemId,
      })
    },
    [canonicalKey, dispatch]
  )

  const goalControl = useCallback(
    async (contextKey: string, action: "pause" | "clear") => {
      const key = canonicalKey(contextKey)
      const conn = storeRef.current.connections.get(key)
      if (!conn) return
      // Fire-and-forget: there is no in-flight card UI to settle (unlike
      // answerQuestion). The resulting goal snapshot arrives as a normal
      // session_info_update, and a wire failure is surfaced by the backend's
      // recoverable Error event — so log here and don't rethrow.
      try {
        lastActivityRef.current.set(key, Date.now())
        const shared = conn.sharedSession
        if (shared) {
          await acpGoalControl(conn.connectionId, action, {
            generation: shared.generation,
            leaseId: shared.leaseId,
          })
        } else {
          await acpGoalControl(conn.connectionId, action)
        }
      } catch (e) {
        console.error("[AcpConnections] goalControl failed:", e)
      }
    },
    [canonicalKey]
  )

  const respondPermission = useCallback(
    async (contextKey: string, requestId: string, optionId: string) => {
      const key = canonicalKey(contextKey)
      const conn = storeRef.current.connections.get(key)
      if (!conn) {
        console.error(
          "[AcpConnections] respondPermission: no connection for",
          contextKey
        )
        return
      }
      try {
        lastActivityRef.current.set(key, Date.now())
        const shared = conn.sharedSession
        if (shared) {
          await acpRespondPermission(conn.connectionId, requestId, optionId, {
            generation: shared.generation,
            leaseId: shared.leaseId,
          })
        } else {
          await acpRespondPermission(conn.connectionId, requestId, optionId)
        }
        dispatch({ type: "PERMISSION_CLEARED", contextKey: key, requestId })
      } catch (e) {
        if (convergeSharedMutation(key, conn, e)) return
        console.error("[AcpConnections] respondPermission failed:", e)
        if (e instanceof PermissionAnswerRefusedError) {
          // The request is still open: the card stays, and the user learns
          // why the answer did not take.
          notify({
            level: "warning",
            key: `permission-refused:${key}:${requestId}`,
            title: tExtensionsRef.current("permission.answerRefused"),
            description: e.reason,
          })
        }
        throw e
      }
    },
    [canonicalKey, convergeSharedMutation, dispatch]
  )

  const answerQuestion = useCallback(
    async (contextKey: string, questionId: string, answer: QuestionAnswer) => {
      const key = canonicalKey(contextKey)
      const conn = storeRef.current.connections.get(key)
      if (!conn) {
        // Throw, don't silently return: AskQuestionCard awaits this and holds a
        // disabled in-flight state (spinner) until it resolves, only re-enabling
        // on rejection. A silent resolve here would leave the card stuck. The
        // throw routes to the card's retryable inline error instead.
        throw new Error(
          `[AcpConnections] answerQuestion: no connection for ${contextKey}`
        )
      }
      // Root structured answers promote sidebar activity; delegation children
      // stay excluded (no conversation id / isDelegationChild guard).
      const activity = beginRootConversationActivity(conn)
      try {
        lastActivityRef.current.set(key, Date.now())
        const shared = conn.sharedSession
        if (shared) {
          await acpAnswerQuestion(conn.connectionId, questionId, answer, {
            generation: shared.generation,
            leaseId: shared.leaseId,
          })
        } else {
          await acpAnswerQuestion(conn.connectionId, questionId, answer)
        }
        // Optimistically clear; the backend also broadcasts question_resolved
        // (idempotent on the matched id).
        dispatch({ type: "CLEAR_ASK_QUESTION", contextKey: key, questionId })
      } catch (e) {
        if (convergeSharedMutation(key, conn, e)) return
        rollbackRootConversationActivity(activity)
        console.error("[AcpConnections] answerQuestion failed:", e)
        throw e
      }
    },
    [canonicalKey, convergeSharedMutation, dispatch]
  )

  const answerPlanApproval = useCallback(
    async (
      contextKey: string,
      approvalId: string,
      answer: PlanApprovalAnswer
    ) => {
      const conn = storeRef.current.connections.get(contextKey)
      if (!conn) {
        // Throw, don't silently return: PlanApprovalCard awaits this and holds a
        // disabled in-flight state until it resolves. A silent resolve would
        // leave the card stuck; the throw routes to its retryable inline error.
        throw new Error(
          `[AcpConnections] answerPlanApproval: no connection for ${contextKey}`
        )
      }
      try {
        lastActivityRef.current.set(contextKey, Date.now())
        const shared = conn.sharedSession
        if (shared) {
          await acpAnswerPlanApproval(conn.connectionId, approvalId, answer, {
            generation: shared.generation,
            leaseId: shared.leaseId,
          })
        } else {
          await acpAnswerPlanApproval(conn.connectionId, approvalId, answer)
        }
        // Optimistically clear; the backend also broadcasts
        // plan_approval_resolved (idempotent on the matched id).
        dispatch({ type: "CLEAR_PLAN_APPROVAL", contextKey, approvalId })
      } catch (e) {
        if (convergeSharedMutation(contextKey, conn, e)) return
        console.error("[AcpConnections] answerPlanApproval failed:", e)
        throw e
      }
    },
    [convergeSharedMutation, dispatch]
  )

  const attachDelegationChild = useCallback(
    (args: {
      connectionId: string
      parentConnectionId: string
      parentToolUseId: string
      agentType: AgentType
      hydrate?: boolean
    }) => {
      const {
        connectionId,
        parentConnectionId,
        parentToolUseId,
        agentType,
        hydrate,
      } = args
      const existing = storeRef.current.connections.get(connectionId)
      if (
        existing &&
        existing.isDelegationChild &&
        existing.connectionId === connectionId &&
        existing.parentConnectionId === parentConnectionId &&
        existing.parentToolUseId === parentToolUseId
      ) {
        // Already attached with the same metadata; just refresh activity so
        // the idle sweep doesn't trip on a duplicate delegation_started.
        lastActivityRef.current.set(connectionId, Date.now())
        return
      }
      dispatch({
        type: "DELEGATION_CHILD_ATTACH",
        contextKey: connectionId,
        connectionId,
        agentType,
        parentConnectionId,
        parentToolUseId,
      })
      lastActivityRef.current.set(connectionId, Date.now())

      const stream = getEventStream()
      if (stream) {
        // One attach subscription per backend connectionId. A viewer
        // discovery that already opened the stream is reused when a later
        // delegation_started event enriches the same canonical entry.
        if (!attachSubscriptionsRef.current.has(connectionId)) {
          setupAttachSubscription(connectionId, connectionId, undefined)
        }
        return
      }

      // Tauri desktop: the global acp://event listener routes by
      // reverseMap. Register the identity mapping and drain any
      // envelopes that arrived between the child's spawn and now.
      const route = () => {
        bindConnectionRoute(connectionId, connectionId)
        for (const env of consumeBufferedEvents(connectionId)) {
          applyMappedEnvelope(connectionId, env)
        }
        flushStreamingQueue(connectionId)
      }
      if (!hydrate) {
        route()
        return
      }
      // Mid-turn attach: the firehose carries only future events, so backfill
      // the turn already in flight from a snapshot FIRST, then route (same
      // order as `connectAsViewer` — anything that lands while the fetch is in
      // flight is kept, in the unmapped buffer or as an echo of another
      // surface's delivery, and deduped by seq once routed).
      const backlog = beginHydrationEchoes(connectionId, connectionId)
      void (async () => {
        let patch: import("@/lib/snapshot-denormalize").SnapshotPatch | null =
          null
        try {
          const snapshot = await Promise.race([
            acpGetSessionSnapshot(connectionId),
            backlog.cancelledSnapshot,
          ])
          if (snapshot && !backlog.cancelled)
            patch = denormalizeSnapshot(snapshot)
        } catch (e) {
          console.warn(
            "[acp-context] child snapshot fetch failed for",
            connectionId,
            e
          )
        }
        backlog.stop()
        if (backlog.cancelled) return
        // The viewer may have closed while the snapshot was in flight —
        // never hydrate or install routing for a detached child.
        const still = storeRef.current.connections.get(connectionId)
        if (!still?.isDelegationChild || still.connectionId !== connectionId) {
          return
        }
        if (patch) {
          dispatch({
            type: "HYDRATE_FROM_SNAPSHOT",
            contextKey: connectionId,
            patch: presentSnapshotPatchRef.current(connectionId, patch),
          })
          // Same recovery the other three snapshot consumers do
          // (`setupAttachSubscription.onSnapshot`, `connectAsViewer`,
          // `connect()`'s legacy branch): `delegation_started` is transient and
          // never replayed, so a viewer opening onto a turn that ALREADY
          // delegated (the work-task transcript dialog is the case) would
          // otherwise establish no binding — no agent icon/label, no child
          // sub-stream, no "待批准" badge on the sub-agent card. Idempotent
          // against any live event for the same `parent_tool_use_id`.
          seedDelegationsFromSnapshot(
            patch.connectionId,
            patch.activeDelegations,
            patch.eventSeq
          )
        }
        bindConnectionRoute(connectionId, connectionId)
        applyHydrationBacklog(connectionId, connectionId, backlog.echoes)
      })()
    },
    [
      applyHydrationBacklog,
      applyMappedEnvelope,
      beginHydrationEchoes,
      bindConnectionRoute,
      consumeBufferedEvents,
      dispatch,
      seedDelegationsFromSnapshot,
      setupAttachSubscription,
    ]
  )

  const detachDelegationChild = useCallback(
    (connectionId: string) => {
      const existing = storeRef.current.connections.get(connectionId)
      if (!existing || !existing.isDelegationChild) return
      const retainObserver = aliasKeysFor(connectionId).length > 0
      if (retainObserver) {
        // Open tab aliases still need the canonical attach; only clear
        // delegation parent fields in place.
        dispatch({
          type: "DELEGATION_CHILD_DETACH",
          contextKey: connectionId,
          retainObserver: true,
        })
        return
      }
      teardownAttachSubscription(connectionId)
      reverseMapRef.current.delete(connectionId)
      pendingUnmappedEventsRef.current.delete(connectionId)
      lastActivityRef.current.delete(connectionId)
      dispatch({ type: "DELEGATION_CHILD_DETACH", contextKey: connectionId })
    },
    [aliasKeysFor, dispatch, teardownAttachSubscription]
  )

  const disconnectIfIdle = useCallback(
    async (contextKey: string) => {
      const conn = storeRef.current.connections.get(contextKey)
      if (
        conn &&
        !conn.isViewer &&
        !conn.sharedSession &&
        isConnectionBusy(conn)
      )
        return
      await disconnect(
        contextKey,
        conn?.sharedSession ? "idle_timeout" : "explicit_user"
      )
    },
    [disconnect]
  )

  const actions = useMemo<AcpActionsValue>(
    () => ({
      connect,
      disconnect,
      disconnectIfIdle,
      disconnectAll,
      sendPrompt,
      setMode,
      setConfigOption,
      setComposerMode,
      beginFirstSend,
      releaseFirstSend,
      cancel,
      cancelQueuedPrompt,
      dismissFailedSharedPrompt,
      goalControl,
      respondPermission,
      answerQuestion,
      answerPlanApproval,
      setActiveKey,
      releaseActiveKey,
      touchActivity,
      registerOpenTabKeys,
      registerLiveSinks,
      registerLiveSurfaceKeys,
      registerLiveMessageSink,
      clearAcpLoadError,
      attachDelegationChild,
      detachDelegationChild,
      reapplyConfig,
      reconnect,
      retryAttach,
      getReconnectInfo,
      dismissConfigStale,
      dismissSessionFailures: dismissSessionFailuresAction,
      registerSessionFailureActions,
    }),
    [
      setComposerMode,
      beginFirstSend,
      releaseFirstSend,
      connect,
      disconnect,
      disconnectIfIdle,
      disconnectAll,
      sendPrompt,
      setMode,
      setConfigOption,
      cancel,
      cancelQueuedPrompt,
      dismissFailedSharedPrompt,
      goalControl,
      respondPermission,
      answerQuestion,
      answerPlanApproval,
      setActiveKey,
      releaseActiveKey,
      touchActivity,
      registerOpenTabKeys,
      registerLiveSinks,
      registerLiveSurfaceKeys,
      registerLiveMessageSink,
      clearAcpLoadError,
      attachDelegationChild,
      detachDelegationChild,
      reapplyConfig,
      reconnect,
      retryAttach,
      getReconnectInfo,
      dismissConfigStale,
      dismissSessionFailuresAction,
      registerSessionFailureActions,
    ]
  )

  // Install `window.__codegStreamingPerf` only when the test-utils replay
  // command is available. Removed on provider unmount; never persists content.
  useEffect(() => {
    let cancelled = false

    const waitTwoRafs = () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve())
        })
      })

    const buildEnvironment = async (): Promise<
      StreamingPerfReport["environment"]
    > => {
      let hardwareAcceleration: "enabled" | "disabled" | "unknown" = "unknown"
      try {
        const settings = await getSystemRenderingSettings()
        hardwareAcceleration = settings.disable_hardware_acceleration
          ? "disabled"
          : "enabled"
      } catch {
        hardwareAcceleration = "unknown"
      }
      const userAgent =
        typeof navigator !== "undefined" ? navigator.userAgent : "unknown"
      const caps = getStreamingPerformanceConfig()
      const deliveryMode: "legacy" | "batched" =
        caps?.mode === "batched" ? "batched" : "legacy"
      const flags = caps?.flags ?? legacyStreamingPerformanceFlags()
      return {
        platform:
          typeof navigator !== "undefined" ? navigator.platform : "unknown",
        userAgent,
        webviewVersion: extractWebviewVersion(userAgent),
        buildMode:
          process.env.NODE_ENV === "production" ? "production" : "development",
        hardwareAcceleration,
        deliveryMode,
        flags: {
          desktop_acp_event_batching: flags.desktop_acp_event_batching,
          incremental_live_transcript: flags.incremental_live_transcript,
          deferred_streaming_rich_content:
            flags.deferred_streaming_rich_content,
        },
      }
    }

    const isReplayCommandMissing = (error: unknown): boolean => {
      const msg = error instanceof Error ? error.message : String(error)
      // Domain errors from the registered command (e.g. empty connectionId →
      // "connection not found") must NOT be treated as a missing command; the
      // probe intentionally uses an empty id so a domain error means "present".
      if (/connection not found/i.test(msg)) {
        return false
      }
      return /not found|unknown command|does not exist|not available|no such command|Command.*not found/i.test(
        msg
      )
    }

    const installHarness = () => {
      if (cancelled || typeof window === "undefined") return

      window.__codegStreamingPerf = {
        debugState() {
          return {
            activeKey: storeRef.current.activeKey,
            connections: Array.from(storeRef.current.connections.entries()).map(
              ([key, value]) => ({
                key,
                connectionId: value.connectionId,
                status: value.status,
                agentType: value.agentType,
              })
            ),
          }
        },
        async ensureConnected(options?: {
          agentType?: string
          workingDir?: string
          conversationId?: number
          contextKey?: string
        }) {
          const agentType = (options?.agentType ??
            "grok") as import("@/lib/types").AgentType
          const workingDir = options?.workingDir ?? "D:\\MyCodeBuddy"
          const contextKey =
            options?.contextKey ??
            `perf-${agentType}-${options?.conversationId ?? "chat"}`
          const existing = storeRef.current.connections.get(contextKey)
          if (
            existing?.connectionId &&
            existing.status !== "error" &&
            existing.status !== "disconnected"
          ) {
            setActiveKey(contextKey)
            return {
              contextKey,
              connectionId: existing.connectionId,
              status: existing.status,
            }
          }
          await connect(
            contextKey,
            agentType,
            workingDir,
            undefined,
            options?.conversationId
          )
          setActiveKey(contextKey)
          const conn = storeRef.current.connections.get(contextKey)
          if (!conn?.connectionId) {
            throw new Error(
              `streaming perf: ensureConnected failed for ${contextKey}`
            )
          }
          return {
            contextKey,
            connectionId: conn.connectionId,
            status: conn.status,
          }
        },
        async run(options) {
          const rateProfile = options.rateProfile as PerfRateProfile
          const seed = options.seed ?? 0xc0de
          const activeKey = storeRef.current.activeKey
          if (!activeKey) {
            throw new Error(
              "streaming perf: no active connection (setActiveKey first)"
            )
          }
          const conn = storeRef.current.connections.get(activeKey)
          if (!conn?.connectionId) {
            throw new Error(
              "streaming perf: active connection has no connectionId"
            )
          }

          const metricsBefore = await acpGetEventMetrics()
          const environment = await buildEnvironment()

          streamingPerfRecorder.start({
            seed,
            rateProfile,
            expectedEvents: GROK_RICH_V1_EXPECTED_EVENTS,
            expectedTextSha256: GROK_RICH_V1_EXPECTED_TEXT_SHA256,
            targetConnectionId: conn.connectionId,
          })
          streamingPerfRecorder.setEnvironment(environment)

          try {
            const result = await acpReplayStreamingPerfFixture(
              conn.connectionId,
              {
                fixture_id: "grok_rich_v1",
                seed,
                rate_profile: rateProfile,
              }
            )

            await streamingPerfRecorder.waitForQuiet()
            await waitTwoRafs()

            const metricsAfter = await acpGetEventMetrics()
            // Frontend-committed counts for the target connection only.
            // Text digest from final canonical liveMessage (not raw deltas).
            const appliedEvents =
              streamingPerfRecorder.getFrontendAcceptedEvents()
            const finalConn = storeRef.current.connections.get(activeKey)
            const finalText = extractLiveAssistantText(finalConn?.liveMessage)
            streamingPerfRecorder.setFrontendText(finalText)
            const finalTextSha256 =
              await streamingPerfRecorder.computeFrontendTextSha256()
            const integrityOk =
              appliedEvents === GROK_RICH_V1_EXPECTED_EVENTS &&
              finalTextSha256 === GROK_RICH_V1_EXPECTED_TEXT_SHA256 &&
              result.event_count === GROK_RICH_V1_EXPECTED_EVENTS

            streamingPerfRecorder.setDeliverySnapshot(metricsAfter)
            streamingPerfRecorder.setIntegrity({
              expectedEvents: GROK_RICH_V1_EXPECTED_EVENTS,
              appliedEvents,
              firstSeq: appliedEvents > 0 ? 1 : 0,
              lastSeq: result.final_event_seq,
              // gap/duplicate come from recorder marks during the run
              finalTextSha256,
              ok: integrityOk,
            })

            // Silence unused metricsBefore (kept for delivery delta diagnostics).
            void metricsBefore

            const report = streamingPerfRecorder.buildReport({
              delivery: metricsAfter,
              environment,
            })

            if (options.download) {
              downloadStreamingPerfReport(report)
            }
            return report
          } finally {
            streamingPerfRecorder.stop()
          }
        },
      }
    }

    void (async () => {
      try {
        // Probe: empty connectionId. If the command is registered we get a
        // domain error; if it is absent we get a missing-command error.
        await acpReplayStreamingPerfFixture("", {
          fixture_id: "grok_rich_v1",
          seed: 0,
          rate_profile: "eps_100",
        })
        if (!cancelled) installHarness()
      } catch (error) {
        if (cancelled) return
        if (!isReplayCommandMissing(error)) {
          installHarness()
        }
      }
    })()

    return () => {
      cancelled = true
      if (typeof window !== "undefined") {
        delete window.__codegStreamingPerf
      }
    }
  }, [])

  return (
    <AcpActionsContext.Provider value={actions}>
      <ConnectionStoreContext.Provider value={storeApi}>
        <AcpEventSubscriberContext.Provider value={eventSubscriberApi}>
          {children}
        </AcpEventSubscriberContext.Provider>
      </ConnectionStoreContext.Provider>
    </AcpActionsContext.Provider>
  )
}
