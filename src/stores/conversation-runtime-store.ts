import { create } from "zustand"
import type {
  CancelledTurnReports,
  LiveContentBlock,
  LiveMessage,
  ToolCallInfo,
} from "@/contexts/acp-connections-context"
import {
  acpGetPromptOriginal,
  getFolderConversation,
  getFolderConversationTurns,
  saveTurnGenerationStat,
} from "@/lib/api"
import type { InstanceId } from "@/lib/extensions/types.gen"
import {
  aliasRequestUsageIds,
  getPublishedRequestUsage,
} from "@/lib/request-usage-live"
import {
  hiddenUserTurnsFromDetail,
  userOrdinalForCurrentTurn,
} from "@/lib/request-usage-speed"
import {
  coldHistoryFetchOptions,
  countUserTurns,
  loadOlderHistoryFetchOptions,
  prependHistoryPage,
  preserveLoadedHistoryOnRefetch,
  refetchHistoryFetchOptions,
} from "@/lib/history-window"
import { useWorkflowGraphStore } from "@/lib/workflow-graph-store"
import {
  cacheCompletedStreamingPartition,
  clearCompletedStreamingPartitions,
  completeStreamingMarkdown,
  joinStreamingMarkdown,
} from "@/lib/markdown/incremental-stream-blocks"
import { streamingPerfRecorder } from "@/lib/perf/streaming-perf-recorder"
import { registerBackendScopedStoreReset } from "@/stores/backend-scoped-store-reset"
import { liveTranscriptStore } from "@/stores/live-transcript-store"
import type {
  AgentExecutionStats,
  AgentType,
  ContentBlock,
  AgentTranscriptEntry,
  ConversationTurnsPage,
  DbConversationDetail,
  DelegationActivityView,
  FeedbackRewrite,
  MessageTurn,
  PlanEntryInfo,
  PromptOriginal,
  SessionStats,
  ToolCallStatus,
  TurnOutcome,
  TurnUsage,
} from "@/lib/types"
import {
  extendPrefixFingerprint,
  FNV_SEED_HEX,
  isWindowedDetail,
  turnsOffsetOf,
  turnsTotalOf,
} from "@/lib/turn-window"
import {
  inferLiveToolName,
  PARENT_TOOL_CALL_META_KEY,
  parseGoalUpdateTitle,
} from "@/lib/tool-call-normalization"
import {
  parseCodexListFilesTitle,
  parseCodexSearchTitle,
} from "@/lib/codex-command-action"
import { COLLAB_AGENT_TOOL_NAME, mergeCollabOp } from "@/lib/collab-tool"
import { collapseLiveCollabBlocks } from "@/lib/collab-collapse"
import { antigravityStepsOfCall, kimiTodoWriteEntries } from "@/lib/plan-parse"
import { toErrorMessage } from "@/lib/app-error"
import {
  deriveNativeActivitiesFromToolCalls,
  type ToolFieldForActivity,
} from "@/lib/delegation-activity"
import {
  BACKGROUND_TASK_MARKER,
  isAsyncLaunchAckText,
  parseBackgroundTaskMarker,
} from "@/lib/background-agent"
import { imageCardLabel, imageCardText } from "@/lib/image-tool-label"
import { isContextCompactionMeta } from "@/lib/context-compaction"

/**
 * Conversation-runtime shared state as a Zustand store — the per-conversation
 * session map (DB detail, optimistic/local/streaming turns, live message, sync
 * state) plus the reducer that drives it.
 *
 * Migrated from a React `useReducer` context whose single merged value flipped
 * on every ~16ms streaming token, re-rendering every consumer. The reducer and
 * all pure timeline-building helpers below are preserved verbatim; only the
 * React wiring (context value, per-render callbacks) is replaced. Components
 * subscribe to the narrowest slice — their own session
 * (`byConversationId.get(id)`) or derived timeline (`selectTimelineTurns`) — so
 * an unrelated conversation's stream no longer re-renders them; callbacks read
 * fresh state via `useConversationRuntimeStore.getState()`.
 *
 * The thin `ConversationRuntimeProvider` / `useConversationRuntime()` shim in
 * `contexts/conversation-runtime-context.tsx` re-exports this module for
 * backwards compatibility.
 */
export type ConversationSyncState = "idle" | "awaiting_persist"

export type ConversationTimelinePhase = "persisted" | "optimistic" | "streaming"

/**
 * Abort-fence identity for a user-stop cancel reconciliation coordinator.
 * `completionSeq` is the accepted `turn_complete` EventEnvelope.seq.
 * `cancelGeneration` is a dedicated per-session counter (not `fetchGeneration`).
 */
export interface CancelCompletionKey {
  conversationId: number
  connectionId: string
  completionSeq: number
  activeTurnToken: string | null
  providerTurnId: string
  cancelGeneration: number
}

/** Sequential delays (ms) before each raw detail attempt — non-overlapping. */
export const CANCEL_RECONCILE_DELAYS_MS = [100, 300, 1000] as const

/**
 * Soft-fence age-out after Stop when no typed `user_stop` envelope is accepted.
 * Transitions to `ownerPreserve` (does **not** re-enable automatic destructive
 * sync). See design soft-fence state machine.
 */
export const SOFT_FENCE_AGE_OUT_MS = 30_000

/** Stable empty list for Zustand selectors when no activities exist. */
export const EMPTY_DELEGATION_ACTIVITIES: DelegationActivityView[] = []

export interface ConversationTimelineTurn {
  key: string
  turn: MessageTurn
  phase: ConversationTimelinePhase
  // Tool call IDs whose results are still streaming (only set for streaming-phase items).
  // The adapter uses this to keep the tool in "running" state while exposing partial output.
  inProgressToolCallIds?: Set<string>
  /**
   * This is a DB-persisted record of the round the backend says is STILL
   * RUNNING (it follows `detail.in_flight_user_turn_id`), so its "persisted"
   * phase does NOT mean finished — a passive viewer reads these blocks as the
   * agent writes them. Consumers that treat persisted as complete (the
   * completed-turn collapse, the per-reply stats row and artifacts card) must
   * check this too.
   *
   * Only ever set on turns projected from `detail.turns`. A locally promoted
   * turn is complete by construction (`COMPLETE_TURN` fires at TurnComplete),
   * and the marker in `detail` can outlive that completion indefinitely —
   * `completeTurn` does not refetch on the same tick (and only hydrates a
   * richer persist after tool-using turns), and the live-transcript viewer
   * has no settle-time refetch — so deriving this from the raw marker over the
   * whole timeline would strand a finished reply as "running" for the life of
   * the view.
   */
  isInFlightRound?: boolean
}

/**
 * One out-of-turn overlay turn pushed by the backend transcript watcher via a
 * `background_activity` event, tagged with the transcript byte offset it was
 * parsed through. `FETCH_DETAIL_SUCCESS` retires entries whose watermark the
 * refetched detail's `transcript_watermark` has caught up to (`>=`) — the
 * race-free hand-off from overlay to persisted turns (both sides measure the
 * SAME file, so "caught up" means the detail literally contains those bytes).
 */
export interface BackgroundOverlayEntry {
  turn: MessageTurn
  watermark: number
}

/**
 * A settled async sub-agent whose launch card couldn't be flipped yet because
 * its launching turn hasn't been promoted into `localTurns` (the dominant case:
 * with #870 holding the turn open, the task settles seconds BEFORE the turn
 * completes, so at settle time the launch tool call is still in `liveMessage`,
 * un-patchable). Queued by `RESOLVE_BACKGROUND_TASK`, drained by `COMPLETE_TURN`
 * once promotion surfaces the tool_result block. Matched by `toolUseId`.
 */
export interface PendingBackgroundSettlement {
  toolUseId: string
  taskId: string
  status: string
  summary: string | null
  result: string | null
  /** See `BackgroundSettledInfo.interim`. */
  interim?: boolean
}

/**
 * Backstop bound on the overlay when retirement can't run (a refetch that
 * keeps failing — server unreachable — while cron//loop turns keep arriving).
 * Oldest entries are dropped first: they are already-persisted facts, so the
 * next SUCCESSFUL detail fetch shows them again; only the degraded window
 * loses scrollback. The normal bound is much tighter — the connections layer
 * triggers a self-healing refetch well below this (see the
 * `background_activity` handler).
 */
export const BACKGROUND_OVERLAY_HARD_CAP = 300

/**
 * Default tail window for a cold detail load, and the page size for
 * reverse-infinite-scroll history pages. Rendering is virtualized (virtua), so
 * the only real constraint is transfer size; the server clamps both to 1..=500.
 */
export const TAIL_TURNS_DEFAULT = 120
export const OLDER_TURNS_PAGE_SIZE = 120

export interface ConversationRuntimeSession {
  conversationId: number
  externalId: string | null

  // The DB row id behind this runtime session, when it differs from the
  // session key. A conversation started as a new-chat draft keeps its
  // virtual (negative) `conversationId` as the runtime key for the tab's
  // whole life, while the real row is created on first send — any fetch on
  // behalf of this session must use THIS id (`refetchDetail` resolves it),
  // or the backend is asked for a conversation that doesn't exist and the
  // stale live buffers silently never get replaced. Null until bound; for
  // sessions keyed by a real DB id the key itself is the fallback.
  dbConversationId: number | null

  // DB data (cold open only)
  detail: DbConversationDetail | null
  detailLoading: boolean
  detailError: string | null
  /** True while a "load older history" page fetch is in flight. */
  detailHistoryLoadingOlder: boolean

  // ACP `session/load` failed in a way codeg cannot paper over: the agent
  // reports ResourceNotFound for the historical session_id, the session or
  // process died, or the session is archived. Set by the connections layer
  // via setAcpLoadError; cleared by the user pressing Reload, by a successful
  // detail refetch, or when a new ACP session takes over.
  acpLoadError: string | null

  // Active session accumulated turns (promoted optimistic + completed streaming)
  localTurns: MessageTurn[]

  // Out-of-turn transcript overlay: async task-notification completions, the
  // agent's continued work after them, cron//loop autonomous turns — parsed
  // from the agent's own session file by the backend watcher and upserted here
  // by `background_activity` events (keyed by turn id; a still-growing turn is
  // replaced in place). These are already-persisted facts shown ahead of the
  // next detail refetch; the watermark rule above retires them once a refetch
  // catches up, so overlay and persisted copies never coexist in the timeline.
  backgroundTurns: BackgroundOverlayEntry[]

  // Settled async sub-agents awaiting their launch card's in-memory flip until
  // the launching turn promotes into `localTurns` (see
  // `PendingBackgroundSettlement`). Drained by `COMPLETE_TURN`.
  pendingBackgroundSettlements: PendingBackgroundSettlement[]

  // A stopped turn's late tool-call reports that arrived while the turn was
  // still the live message (see `APPLY_CANCELLED_TURN_REPORTS`). Applied and
  // cleared by `COMPLETE_TURN`.
  pendingCancelledTurnReports: CancelledTurnReports | null

  // Temporary state
  optimisticTurns: MessageTurn[]
  /**
   * Optimistic user-turn ids that are queued locally and not yet on the wire.
   * They stay visible in the timeline but must not flip `awaiting_persist` or
   * be promoted by `COMPLETE_TURN` of a different in-flight prompt.
   */
  queuedOptimisticTurnIds?: string[]
  liveMessage: LiveMessage | null

  // Sync
  syncState: ConversationSyncState
  activeTurnToken: string | null

  // True when THIS client DROVE the most recently promoted turn (an owner send,
  // `awaiting_persist`), false when it merely VIEWED that turn. An owner's just-
  // promoted reply lives only in `localTurns` and may not be flushed to the
  // transcript yet (an ~8ms write race — see `completeTurn`'s no-refetch note),
  // so a viewer-sync refetch must never clobber it; a VIEWED turn's reply is
  // already persisted (it completed on the owner before this client saw the
  // edge) and is safe to fold from disk. `completeTurn` collapses both owner and
  // viewer to `idle`, erasing the live distinction, so it is captured here at
  // promotion time. Consumed by `isPureViewerSession`.
  lastTurnOwned: boolean

  // Read-only delegation-child viewer marker. When true, `getTimelineTurns`
  // suppresses the persisted copy of the active reply while this session is
  // showing a live assistant turn or holds a just-promoted assistant in
  // `localTurns`. An empty live message renders nothing and must not hide the
  // persisted reply. Off for normal panels (which never set it). See
  // `getTimelineTurns`.
  liveOwnsActiveTurn: boolean

  // Known kickoff prompt text for a delegation-child viewer (the parent's
  // `delegate_to_agent` task, available synchronously in the card). While
  // `liveOwnsActiveTurn` is set and the persisted transcript has not yet
  // surfaced the child's user turn (the agent CLI writes its JSONL
  // asynchronously, so the DB read lags the stream by up to seconds),
  // `getTimelineTurns` synthesizes the kickoff user turn from this so it
  // shows immediately above the streaming reply instead of after the child
  // finishes. Cleared automatically once the real persisted user turn lands.
  delegationKickoffText: string | null

  // Session-level stats (token usage, context window, etc.)
  sessionStats: SessionStats | null

  /**
   * Read-only native/Codeg activity projection for the latest assistant
   * materialization (live stream and COMPLETE_TURN). Never replaces tool
   * blocks; consumed by the sub-agent overlay when present.
   */
  delegationActivities: DelegationActivityView[]
  // Number of persisted assistant turns that predate this session's `localTurns`
  // — captured at send time (first optimistic turn of a batch), when `detail`
  // is settled history. A GLOBAL count over the full transcript
  // (`assistant_turns_before_offset` + the loaded window's share), so it stays
  // valid however the loaded window moves. Consumed only on the LEGACY sync
  // path (old server, full reparse): the reparse slices this many turns off
  // the front before aligning the rest to `localTurns`. The windowed sync
  // path replaces it with the fingerprint gate below. `null` when no
  // user-initiated batch is in flight (e.g. the sub-agent adopt path); the
  // reparse then treats the whole parse as this session's, matching the
  // pre-capture behavior. See `computeTurnMetadataPatches`.
  historyAssistantBaseline: number | null

  // Windowed-sync anchor, captured together with the baseline at batch start:
  // the batch's first turn will persist at global index `batchBoundaryIndex`,
  // and `batchBoundaryPrefixHash` fingerprints full[0..batchBoundaryIndex) at
  // capture time (client-side chain extension of the window fingerprint).
  // `syncTurnMetadata` refetches `{ fromIndex: batchBoundaryIndex }` and
  // applies turn patches ONLY when the response's prefix_hash equals the
  // captured hash — a mismatch means the history the baseline counted was
  // rewritten (compaction) between capture and sync, where aligning by counts
  // would pin wrong metadata onto local turns (first-write-wins makes that
  // permanent). `batchBoundaryPrefixHash` null = captured under a legacy
  // (non-windowed) detail: the windowed gate cannot run, only the legacy
  // full-reparse math may patch.
  batchBoundaryIndex: number | null
  batchBoundaryPrefixHash: string | null

  // A reverse-infinite-scroll page request is in flight (drives the loader
  // row and the single-flight guard).
  loadingOlderTurns: boolean

  // The wire carried turn content while this session was NOT prompting, and
  // nothing rendered it. `applyStreamingAction`'s out-of-turn guard drops such
  // content because the `background_activity` overlay is supposed to own that
  // render path — but that overlay only has a producer for Claude Code (see
  // `hasTranscriptOverlay`), so for every other agent the content is simply
  // lost until the transcript is re-read. It IS on disk and the agent's parser
  // renders it correctly, so the fix is a re-read; this flag drives the pill
  // that offers one. Cleared by FETCH_DETAIL_SUCCESS — any successful load has
  // just re-parsed the transcript, so whatever was missing is now covered.
  pendingOutOfTurnContent: boolean

  // Monotonic counter bumped on every SUCCESSFUL older-page prepend. The
  // virtualized thread derives virtua's `shift` flag from this explicit
  // signal instead of guessing from item keys: a window starting mid-way
  // through a consecutive-assistant run gets MERGED with prepended page
  // turns into one render item whose key changes, so "is the old first key
  // still present" would read false on exactly the render that needs
  // shift=true and the viewport would jump.
  olderTurnsPrependEpoch: number

  // Cleanup
  pendingCleanup: boolean
  /**
   * An edited message was sent but its cut could not be applied to the view
   * (the message was not found): the next detail load re-anchors the batch on
   * the history it brings (`recaptureBatchStart`), whichever load that is.
   */
  rebaseBatchOnNextLoad?: boolean
  /** With `rebaseBatchOnNextLoad`: the live turns that predate that cut, which
   *  the next load drops whichever load it is (`dropLiveTurnIds`). */
  pendingDropLiveTurnIds?: string[]
  /** Optimistic turns whose send never went out (no connection to send on by
   *  the time it got there). They stay on screen as before; an edit does not
   *  wait on them (`handleEditUserTurn`). */
  unsentOptimisticIds?: string[]
  /** The extension that sent each prompt an extension sent (plan deltas D4),
   *  by the prompt's message id. Live only. */
  promptSenders?: ReadonlyMap<string, InstanceId>
  /** The send id of each prompt an extension rewrote, by its message id
   *  (plan §7.3 "display"). A reloaded turn carries its own (`send_id`). */
  promptSendIds?: ReadonlyMap<string, string>
  /** What is known of each rewritten prompt, by send id. */
  promptRewrites?: ReadonlyMap<string, PromptRewriteRecord>

  /** Terminal persistence failed to replace the last visible delegate reply. */
  delegateSyncError: string | null

  /**
   * Pending user-stop cancel reconciliation fence. While non-null, automatic
   * destructive detail commits (`FETCH_DETAIL_SUCCESS` without preserveLive /
   * viewer + delegate terminal sync) are suppressed. Cleared on the lifecycle
   * table paths (success, exhaustion, Manual Reload, new prompt, remove, rebind).
   */
  pendingCancel: CancelCompletionKey | null

  /**
   * Stop-time soft cancel fence (pre-envelope). Suppresses automatic destructive
   * detail commits until a full `pendingCancel` key starts, age-out →
   * `ownerPreserve`, or an explicit exit clears suppress.
   */
  softFence: boolean

  /**
   * Durable suppress after soft-fence age-out, missing provider id, unbound
   * detail id, Branch B, or coordinator retry exhaustion. Cleared only on new
   * prompt, Manual Reload, session remove, or identity reset.
   */
  ownerPreserve: boolean
}

/** A prompt an extension rewrote, as this session knows it. */
export interface PromptRewriteRecord {
  /** The extensions that rewrote it, in chain order; empty while unknown. */
  extensions: InstanceId[]
  /** What the user sent: `undefined` until asked for, `null` when Codeg
   *  holds no original for it (`acp_get_prompt_original` answered nothing). */
  original?: string | null
}

/** What a `user_message` / `prompt_rewritten` echo says about where its
 *  prompt came from and what happened to it (`appendViewerUserTurn`). */
export interface ViewerUserTurnMarks {
  /** Sent by this extension (`user_message.origin`, plan deltas D4). */
  sentBy?: InstanceId | null
  /** Rewritten by extensions (`prompt_rewritten`): the echo's blocks are the
   *  approved display copy, which takes the place of the optimistic copy. */
  rewrite?: { sendId: string; extensions: InstanceId[] } | null
  /** The echo of a held prompt this client sent by its handle: the backend
   *  may have admitted its original afresh, so the echo's blocks — what was
   *  actually sent — take the place of the display copy shown meanwhile. */
  replacesCopy?: boolean
}

/** The extension traces a user turn shows (`promptExtensionMarkOf`). */
export interface PromptExtensionMark {
  /** The extension that sent the prompt. */
  sentBy: InstanceId | null
  /** The extensions that rewrote it; `null` when it was not rewritten, or
   *  when the rewrite cannot be found again (nothing is guessed). */
  rewrittenBy: InstanceId[] | null
  /** Its send id, to ask for the original by. */
  sendId: string | null
  /** The original, when it was asked for (see `PromptRewriteRecord`). */
  original: string | null | undefined
}

interface ConversationRuntimeState {
  byConversationId: Map<number, ConversationRuntimeSession>
  conversationIdByExternalId: Map<string, number>
}

const initialState: ConversationRuntimeState = {
  byConversationId: new Map(),
  conversationIdByExternalId: new Map(),
}

// Shared stable reference for the "no session" timeline result, so callers
// memoizing on the returned array (MessageListView's `threadItems`) don't see
// a fresh array on every render for conversations that don't exist yet.
const EMPTY_TIMELINE: ConversationTimelineTurn[] = []

/**
 * Cache key for the historical (non-streaming) timeline. Ordinary live token
 * text is excluded so content-only `SET_LIVE_MESSAGE` appends reuse the same
 * historical array and entry references. Live identity (`id` / `startedAt`)
 * still invalidates once at turn start and once at handoff. `liveShowsReply`
 * and `steeringContentSignature` are the only live-content facts this scan
 * reads. The live message object itself is not part of the key.
 */
interface HistoricalTimelineCacheKey {
  detail: DbConversationDetail | null
  localTurns: MessageTurn[]
  backgroundTurns: BackgroundOverlayEntry[]
  optimisticTurns: MessageTurn[]
  queuedOptimisticTurnIds?: string[]
  batchBoundaryIndex: number | null
  batchBoundaryPrefixHash: string | null
  lastTurnOwned: boolean
  liveOwnsActiveTurn: boolean
  delegationKickoffText: string | null
  liveMessageId: string | null
  liveStartedAt: number | null
  /** True when the built live stream contains an assistant turn. */
  liveShowsReply: boolean
  /**
   * Steering blocks only: text, blocks, and createdAt via `steeredContentKey`.
   * A normal text delta does not change this.
   */
  steeringContentSignature: string
  /**
   * Invalidates the hide-persisted-reply decision when a truncated snapshot
   * replaces a complete live message with the same id.
   */
  liveSnapshotOmittedToolCalls: number
  liveSnapshotOmittedLiveToolRefs: number
}

interface HistoricalTimelineCacheEntry {
  key: HistoricalTimelineCacheKey
  value: ConversationTimelineTurn[]
}

/** Per-conversation historical timeline cache (session-keyed via conversationId). */
const historicalTimelineCache = new Map<number, HistoricalTimelineCacheEntry>()

function sameHistoricalKey(
  left: HistoricalTimelineCacheKey,
  right: HistoricalTimelineCacheKey
): boolean {
  return (
    left.detail === right.detail &&
    left.localTurns === right.localTurns &&
    left.backgroundTurns === right.backgroundTurns &&
    left.optimisticTurns === right.optimisticTurns &&
    left.queuedOptimisticTurnIds === right.queuedOptimisticTurnIds &&
    left.batchBoundaryIndex === right.batchBoundaryIndex &&
    left.batchBoundaryPrefixHash === right.batchBoundaryPrefixHash &&
    left.lastTurnOwned === right.lastTurnOwned &&
    left.liveOwnsActiveTurn === right.liveOwnsActiveTurn &&
    left.delegationKickoffText === right.delegationKickoffText &&
    left.liveMessageId === right.liveMessageId &&
    left.liveStartedAt === right.liveStartedAt &&
    left.liveShowsReply === right.liveShowsReply &&
    left.steeringContentSignature === right.steeringContentSignature &&
    left.liveSnapshotOmittedToolCalls === right.liveSnapshotOmittedToolCalls &&
    left.liveSnapshotOmittedLiveToolRefs ===
      right.liveSnapshotOmittedLiveToolRefs
  )
}

/**
 * Stable signature of steering blocks only (text, blocks, createdAt).
 * A normal text delta does not change it, and the live message object is
 * not stored on the historical key.
 */
function steeringContentSignature(liveMessage: LiveMessage | null): string {
  if (!liveMessage) return ""
  let signature = ""
  for (const block of liveMessage.content) {
    if (block.type !== "steering") continue
    signature += steeredContentKey(block.text, block.blocks)
    signature += "\x1e"
    signature += block.createdAt
    signature += "\x1f"
  }
  return signature
}

function buildHistoricalKey(
  session: ConversationRuntimeSession,
  liveShowsReply: boolean
): HistoricalTimelineCacheKey {
  return {
    detail: session.detail,
    localTurns: session.localTurns,
    backgroundTurns: session.backgroundTurns,
    optimisticTurns: session.optimisticTurns,
    queuedOptimisticTurnIds: session.queuedOptimisticTurnIds,
    batchBoundaryIndex: session.batchBoundaryIndex,
    batchBoundaryPrefixHash: session.batchBoundaryPrefixHash,
    lastTurnOwned: session.lastTurnOwned,
    liveOwnsActiveTurn: session.liveOwnsActiveTurn,
    delegationKickoffText: session.delegationKickoffText,
    liveMessageId: session.liveMessage?.id ?? null,
    liveStartedAt: session.liveMessage?.startedAt ?? null,
    liveShowsReply,
    steeringContentSignature: steeringContentSignature(session.liveMessage),
    liveSnapshotOmittedToolCalls:
      session.liveMessage?.snapshotOmittedToolCalls ?? 0,
    liveSnapshotOmittedLiveToolRefs:
      session.liveMessage?.snapshotOmittedLiveToolRefs ?? 0,
  }
}

type Action =
  | {
      type: "FETCH_DETAIL_START"
      conversationId: number
      authoritative?: boolean
    }
  | {
      type: "FETCH_DETAIL_SUCCESS"
      conversationId: number
      detail: DbConversationDetail
      /** Content present when this read started, before any newer wire events. */
      readSnapshot?: ConversationRuntimeSession | null
      /**
       * Keep `liveMessage` / `optimisticTurns` / `localTurns` across this
       * detail load even though `syncState` isn't "awaiting_persist". The
       * sub-agent dialog sets this for a fetch issued while the child is
       * mid-stream: it loads the persisted detail to surface the user kickoff
       * turn, but the bridged/promoted reply must survive the fetch (otherwise
       * the streamed turn would blank until the next ContentDelta re-bridges
       * it, and a late-resolving partial could momentarily replace it).
       */
      preserveLive?: boolean
      /** Manual Reload explicitly authorizes disk to replace all live overlays. */
      authoritative?: boolean
      /** Proven absolute transcript boundary for aligning this local overlay. */
      localAlignmentBoundaryIndex?: number
      /**
       * Live turns this response supersedes, by id. Set only by a fork: it
       * re-points the row at a session whose history stops at the chosen turn,
       * so only the completed turns present when the fork started are stale.
       */
      dropLiveTurnIds?: string[]
    }
  | {
      type: "LOAD_OLDER_HISTORY_START"
      conversationId: number
    }
  | {
      type: "LOAD_OLDER_HISTORY_SUCCESS"
      conversationId: number
      page: DbConversationDetail
    }
  | {
      type: "LOAD_OLDER_HISTORY_ERROR"
      conversationId: number
    }
  | {
      type: "SET_DELEGATE_SYNC_ERROR"
      conversationId: number
      error: string | null
    }
  | {
      type: "MARK_OUT_OF_TURN_CONTENT"
      conversationId: number
    }
  | {
      type: "LOAD_OLDER_TURNS_START"
      conversationId: number
    }
  | {
      type: "LOAD_OLDER_TURNS_DONE"
      conversationId: number
    }
  | {
      type: "PREPEND_OLDER_TURNS"
      conversationId: number
      page: ConversationTurnsPage
      /**
       * `detail.prefix_hash` at request time. The reducer re-verifies it
       * against the CURRENT detail before merging — the window may have been
       * replaced (reset, refetch) while the page was in flight, and a page
       * from another lineage must never be stitched in.
       */
      expectedSeamHash: string
    }
  | {
      type: "SET_LIVE_OWNS_ACTIVE_TURN"
      conversationId: number
      value: boolean
      /**
       * Optional kickoff prompt text to store alongside the flag. `undefined`
       * leaves the existing `delegationKickoffText` untouched (e.g. a pure
       * clear); a string (or null) overwrites it. The sub-agent dialog passes
       * the parent's known `delegate_to_agent` task so the kickoff user turn
       * can be synthesized before the async transcript catches up.
       */
      kickoffText?: string | null
    }
  | {
      type: "FETCH_DETAIL_ERROR"
      conversationId: number
      error: string
    }
  | {
      type: "COMPLETE_TURN"
      conversationId: number
      /**
       * Optional authoritative liveMessage from the caller. `session.liveMessage`
       * is kept current by the connection dispatch's liveMessage sink (writes
       * synchronously as each batch is applied — see `registerLiveMessageSink`),
       * so the fallback already holds the final chunk. The conversation panel
       * therefore omits it (it no longer subscribes to conn.liveMessage) and
       * relies on the sink-synced value; the sub-agent dialog's own child bridge
       * still passes it explicitly. When provided, it is preferred.
       */
      liveMessage?: LiveMessage | null
    }
  | {
      // Upsert out-of-turn overlay turns from a `background_activity` event
      // (see `BackgroundOverlayEntry`). Turns are keyed by id: new ids append
      // in event order, a re-emitted (still-growing) turn replaces its entry
      // in place, and every upserted entry adopts the event's watermark.
      type: "APPLY_BACKGROUND_ACTIVITY"
      conversationId: number
      turns: MessageTurn[]
      watermark: number
      transcriptReset: boolean
    }
  | {
      // An async sub-agent settled: flip its launch card in-memory by rewriting
      // the launching tool_result's `[[codeg-background-task]]` marker. If the
      // launching turn hasn't promoted into `localTurns` yet (settle precedes
      // turn completion under #870), queue it for `COMPLETE_TURN` to apply.
      type: "RESOLVE_BACKGROUND_TASK"
      conversationId: number
      settlement: PendingBackgroundSettlement
    }
  | {
      // A background sub-agent's live progress tick, out of its launching turn
      // (`background_task_progress`): merge `meta` into its launch card's
      // `meta` in memory, wherever the card sits now. Ephemeral — a later
      // detail fetch drops it until the next tick re-applies it.
      type: "APPLY_BACKGROUND_TASK_PROGRESS"
      conversationId: number
      toolUseId: string
      meta: Record<string, unknown>
    }
  | {
      // A stopped turn with the reports the agent sent after it ended folded
      // in (`ConnectionState.cancelledTurn`): settle the promoted cards of the
      // calls it left open (`applyLateToolCallReports`), or hold the reports
      // for `COMPLETE_TURN` while the turn is still the live message.
      type: "APPLY_CANCELLED_TURN_REPORTS"
      conversationId: number
      reports: CancelledTurnReports
    }
  | {
      type: "APPEND_OPTIMISTIC_TURN"
      conversationId: number
      turn: MessageTurn
      turnToken: string
      queuePending?: boolean
    }
  | {
      // Roll back an optimistic user turn that never reached the backend
      // (e.g. the send was rejected because a turn was already in flight, and
      // the draft is being re-queued instead). Resets syncState to idle when no
      // other optimistic turns remain so a stranded `awaiting_persist` doesn't
      // block the next detail reconciliation.
      type: "REMOVE_OPTIMISTIC_TURN"
      conversationId: number
      id: string
      /** Also out of `localTurns`: a prompt the backend did not take (an
       *  extension refused or held it) whose copy a turn completing
       *  meanwhile (another client's) already promoted. */
      alsoPromoted?: boolean
    }
  | {
      type: "TRUNCATE_AT_TURN"
      conversationId: number
      /** The edited message: its id, or the agent's id for it (a reload may
       *  have renamed a message this session sent to its parser id). */
      turnId: string
      agentMessageId: string
      /** The edited message's own prompt (its client message id), already
       *  sent: it and whatever followed it are kept. */
      keepFromTurnId: string
    }
  | {
      type: "REQUEST_BATCH_REBASE"
      conversationId: number
      dropLiveTurnIds: string[]
    }
  | { type: "MARK_OPTIMISTIC_UNSENT"; conversationId: number; id: string }
  | {
      // Cross-client VIEWER synthesizes the sender's user turn from a
      // `user_message` event / snapshot. Idempotent + sender-guarded in the
      // reducer (never fires on a client that has its own in-flight send).
      type: "APPEND_VIEWER_USER_TURN"
      conversationId: number
      turn: MessageTurn
      /** Extension traces the echo carries; absent on every echo before
       *  extensions, which the reducer handles exactly as it always did. */
      marks?: ViewerUserTurnMarks
    }
  | {
      // `acp_get_prompt_original`'s answer for a rewritten prompt.
      type: "SET_PROMPT_ORIGINAL"
      conversationId: number
      sendId: string
      original: PromptOriginal | null
    }
  | {
      // A mid-turn note an extension rewrote, steered into the running turn:
      // its mark, on the user turn the live message shows it as.
      type: "SET_STEER_REWRITE"
      conversationId: number
      noteId: string
      rewrite: FeedbackRewrite
    }
  | {
      type: "SET_LIVE_MESSAGE"
      conversationId: number
      liveMessage: LiveMessage | null
      /**
       * When true, bypass the stale-reconnect-replay guard. The caller has
       * verified that the source connection is currently producing this
       * liveMessage (e.g. status === "prompting"), so the content is fresh
       * rather than a post-completion replay. Required for the rekey path
       * (close+reopen mid-turn): the runtime session for the persisted
       * conversation id is brand-new, has no liveMessage, and may already
       * see the user turn in `detail.turns` once cold-load resolves —
       * which would otherwise trigger the guard and drop the live
       * assistant content.
       */
      isLive?: boolean
    }
  | {
      type: "SET_EXTERNAL_ID"
      conversationId: number
      externalId: string | null
    }
  | {
      type: "SET_DB_CONVERSATION_ID"
      conversationId: number
      dbConversationId: number | null
    }
  | {
      type: "SET_SYNC_STATE"
      conversationId: number
      syncState: ConversationSyncState
    }
  | {
      type: "MIGRATE_CONVERSATION"
      fromConversationId: number
      toConversationId: number
    }
  | {
      type: "SET_PENDING_CLEANUP"
      conversationId: number
      pendingCleanup: boolean
    }
  | {
      type: "PATCH_TURN_METADATA"
      conversationId: number
      turnPatches: TurnMetadataPatch[]
      sessionStats?: SessionStats | null
    }
  | {
      type: "SET_ACP_LOAD_ERROR"
      conversationId: number
      error: string | null
    }
  | {
      type: "RECORD_TURN_OUTCOME"
      conversationId: number
      connectionId: string
      completionSeq: number
      outcome: TurnOutcome
    }
  | {
      type: "START_CANCEL_RECONCILE"
      conversationId: number
      key: CancelCompletionKey
    }
  | {
      type: "RECONCILE_CANCELLED_TURN"
      conversationId: number
      detail: DbConversationDetail
      key: CancelCompletionKey
    }
  | {
      type: "CLEAR_CANCEL_RECONCILE"
      conversationId: number
    }
  | {
      type: "ARM_SOFT_FENCE"
      conversationId: number
    }
  | {
      type: "SOFT_FENCE_AGE_OUT"
      conversationId: number
    }
  | {
      type: "ENTER_OWNER_PRESERVE"
      conversationId: number
    }
  | {
      /** Clear softFence + ownerPreserve (pending cleared separately or via clearAll). */
      type: "CLEAR_CANCEL_SUPPRESS_FLAGS"
      conversationId: number
    }
  | { type: "REMOVE_CONVERSATION"; conversationId: number }
  | { type: "RESET" }

function createEmptySession(
  conversationId: number
): ConversationRuntimeSession {
  return {
    conversationId,
    externalId: null,
    dbConversationId: null,
    detail: null,
    detailLoading: false,
    detailError: null,
    detailHistoryLoadingOlder: false,
    acpLoadError: null,
    localTurns: [],
    backgroundTurns: [],
    pendingBackgroundSettlements: [],
    pendingCancelledTurnReports: null,
    optimisticTurns: [],
    queuedOptimisticTurnIds: [],
    liveMessage: null,
    syncState: "idle",
    activeTurnToken: null,
    lastTurnOwned: false,
    liveOwnsActiveTurn: false,
    delegationKickoffText: null,
    sessionStats: null,
    delegationActivities: EMPTY_DELEGATION_ACTIVITIES,
    historyAssistantBaseline: null,
    batchBoundaryIndex: null,
    batchBoundaryPrefixHash: null,
    loadingOlderTurns: false,
    olderTurnsPrependEpoch: 0,
    pendingOutOfTurnContent: false,
    pendingCleanup: false,
    delegateSyncError: null,
    pendingCancel: null,
    softFence: false,
    ownerPreserve: false,
  }
}

function runtimeRefetchHistoryFetchOptions(
  session: ConversationRuntimeSession | null | undefined
) {
  const additionalUserTurns =
    countUserTurns(session?.localTurns) +
    countUserTurns(session?.optimisticTurns)
  return refetchHistoryFetchOptions(
    session?.detail,
    session?.detailHistoryLoadingOlder ?? false,
    additionalUserTurns
  )
}

/** Resolve session agent type from loaded detail (conversation summary). */
function resolveSessionAgentType(
  session: ConversationRuntimeSession | null | undefined
): AgentType | null {
  return session?.detail?.summary.agent_type ?? null
}

/**
 * Derive native activities from the last assistant turn's content blocks
 * (historical / promoted local turns). Uses tool_use + paired tool_result.
 */
function deriveActivitiesFromAssistantTurns(
  turns: ReadonlyArray<MessageTurn>,
  agentType: AgentType | null
): DelegationActivityView[] {
  let lastAssistant: MessageTurn | null = null
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i].role === "assistant") {
      lastAssistant = turns[i]
      break
    }
  }
  if (!lastAssistant) return []

  const resultById = new Map<
    string,
    { output: string | null; status: string | null }
  >()
  for (const block of lastAssistant.blocks) {
    if (block.type === "tool_result" && block.tool_use_id) {
      resultById.set(block.tool_use_id, {
        output: block.output_preview ?? null,
        status: block.is_error ? "failed" : "completed",
      })
    }
  }

  const tools: ToolFieldForActivity[] = []
  const at = lastAssistant.timestamp
  for (const block of lastAssistant.blocks) {
    if (block.type !== "tool_use") continue
    const id = block.tool_use_id ?? `anon-${tools.length}`
    const result = block.tool_use_id
      ? resultById.get(block.tool_use_id)
      : undefined
    tools.push({
      toolCallId: id,
      toolName: block.tool_name,
      input: block.input_preview ?? null,
      output: result?.output ?? null,
      status: result?.status ?? "in_progress",
      at,
      meta: block.meta ?? null,
    })
  }
  return deriveNativeActivitiesFromToolCalls(tools, agentType)
}

// Snapshot the batch's history boundary when its FIRST turn enters the buffers
// (no local/optimistic turns yet); otherwise keep the batch-start values so
// follow-up prompts in the same batch don't move them. BOTH batch-start paths
// route through this — the owner's own send (APPEND_OPTIMISTIC_TURN) and a
// co-controller's echoed prompt (APPEND_VIEWER_USER_TURN, on every exit incl.
// dedup) — so every disjoint batch that later reaches `syncTurnMetadata`
// carries a boundary; `null` values then mean only the overlap paths (e.g. the
// sub-agent adopt, which promotes via COMPLETE_TURN with no user-turn append),
// where the whole parse is this session's.
//
// `promptId` is the id of the prompt starting this batch. Usually `detail` here
// is settled history (owner send / a fresh viewer prompt not yet persisted):
// count every assistant. The ONE exception is a viewer attaching mid-stream,
// where `detail` already holds THIS prompt — and, for OpenCode/Gemini, a PARTIAL
// reply after it — with the backend stamping it as `in_flight_user_turn_id`.
// Only then (marker === promptId) do we cut off at the prompt so the partial
// stays out of history. The marker alone is not enough: it can linger stale
// after completion (see the APPEND_VIEWER content-dedup notes), so trusting it
// for an owner send / distinct prompt would drop a real prior reply from history.
//
// Three values are captured together (see the session field docs):
// - `baseline`: GLOBAL assistant count over full[0..boundary) — legacy path.
// - `boundaryIndex`: the global turn index the batch's first turn lands at.
// - `boundaryHash`: client-extended fingerprint of full[0..boundaryIndex);
//   null when `detail` is a legacy full response (no fingerprint to extend)
//   or the extension failed (unparseable timestamp) — the windowed sync gate
//   then refuses to patch rather than guess.
interface BatchStartCapture {
  baseline: number | null
  boundaryIndex: number | null
  boundaryHash: string | null
}

/**
 * Watermark-based overlay retirement with window-coverage awareness (see the
 * FETCH_DETAIL_SUCCESS comment for the full rationale). `uncoveredMaxTs` is
 * the response's `uncovered_prefix_max_ts`: null means the response covered
 * the whole transcript (offset 0 or a legacy full response) and the plain
 * watermark rule applies; otherwise an entry is retired only when its
 * timestamp is STRICTLY greater (its persisted twin is provably inside the
 * returned window). Returns the input array identity when nothing retires.
 */
function retireCoveredBackgroundTurns(
  backgroundTurns: BackgroundOverlayEntry[],
  detailWatermark: number | null,
  uncoveredMaxTs: string | null
): BackgroundOverlayEntry[] {
  if (detailWatermark === null || backgroundTurns.length === 0) {
    return backgroundTurns
  }
  const uncoveredMaxMs =
    uncoveredMaxTs === null ? null : Date.parse(uncoveredMaxTs)
  const retained = backgroundTurns.filter((e) => {
    if (e.watermark > detailWatermark) return true
    if (uncoveredMaxMs === null) return false
    if (!Number.isFinite(uncoveredMaxMs)) return true
    const entryMs = Date.parse(e.turn.timestamp)
    if (!Number.isFinite(entryMs)) return true
    return entryMs <= uncoveredMaxMs
  })
  return retained.length === backgroundTurns.length ? backgroundTurns : retained
}

function batchStartCapture(
  current: ConversationRuntimeSession,
  promptId: string
): BatchStartCapture {
  if (current.localTurns.length > 0 || current.optimisticTurns.length > 0) {
    return {
      baseline: current.historyAssistantBaseline,
      boundaryIndex: current.batchBoundaryIndex,
      boundaryHash: current.batchBoundaryPrefixHash,
    }
  }
  const detail = current.detail
  // No detail on a conversation that already has a row: its history exists
  // but was never read — a tab kept hidden since the workspace restored loads
  // its detail only when first shown, and a load can fail. Claiming index 0
  // (the fresh chat's boundary, below) would put that whole history at the
  // front of this batch, so claim nothing: the sync then reads the full
  // transcript and aligns this batch from its end. A fresh chat streams under
  // a virtual (negative) runtime id until its first send creates the row.
  if (detail === null && current.conversationId > 0) {
    return { baseline: null, boundaryIndex: null, boundaryHash: null }
  }
  const turns = detail?.turns ?? []
  const inFlightId = detail?.in_flight_user_turn_id ?? null
  const cutoff =
    inFlightId !== null && inFlightId === promptId
      ? turns.findIndex((t) => t.role === "user" && t.id === inFlightId)
      : -1
  // History within the window: everything, or up to and including the
  // in-flight prompt (a user turn — it never moves the assistant count).
  return captureAt(detail, cutoff === -1 ? turns.length : cutoff + 1)
}

/** Where an edited message's cut lands: the message in `detail` (looked up
 *  first — a mid-turn reload can hold a copy of a turn `localTurns` also
 *  holds, and the earlier copy is where the history has to end) or in
 *  `localTurns`, by its id or by the agent's id for it. */
function locateCutTarget(
  session: ConversationRuntimeSession,
  cut: { turnId: string; agentMessageId: string }
): { where: "detail" | "local"; index: number; timestamp: string } | null {
  // The agent's id names the message wherever it now sits; a turn id alone
  // only counts on a turn that names no other message (a parse reuses its
  // positional ids — the edited message's replacement can be `turn-2` too).
  const matches = (t: MessageTurn) =>
    t.role === "user" &&
    (t.agent_message_id === cut.agentMessageId ||
      (t.id === cut.turnId && t.agent_message_id == null))
  const turns = session.detail?.turns ?? []
  const inDetail = turns.findIndex(matches)
  if (inDetail !== -1) {
    return {
      where: "detail",
      index: inDetail,
      timestamp: turns[inDetail].timestamp,
    }
  }
  const inLocal = session.localTurns.findIndex(matches)
  if (inLocal !== -1) {
    return {
      where: "local",
      index: inLocal,
      timestamp: session.localTurns[inLocal].timestamp,
    }
  }
  return null
}

/** The capture for a batch whose first turn lands at `boundaryRel` within
 *  `detail`'s loaded turns. */
function captureAt(
  detail: DbConversationDetail | null,
  boundaryRel: number
): BatchStartCapture {
  const turns = detail?.turns ?? []
  const offset = turnsOffsetOf(detail)
  const assistantsBefore = detail?.assistant_turns_before_offset ?? 0
  const baseline =
    assistantsBefore +
    turns.slice(0, boundaryRel).filter((t) => t.role === "assistant").length
  // No detail at all (first send of a fresh chat): the transcript is empty,
  // so the boundary is index 0 with the empty-prefix fingerprint — the
  // windowed sync gate then verifies against the seed.
  const seedHash =
    detail === null
      ? FNV_SEED_HEX
      : isWindowedDetail(detail)
        ? (detail.prefix_hash ?? null)
        : null
  const boundaryHash =
    seedHash === null
      ? null
      : extendPrefixFingerprint(seedHash, turns.slice(0, boundaryRel))
  return { baseline, boundaryIndex: offset + boundaryRel, boundaryHash }
}
/**
 * Persist proof for an overlay turn. Parsers never write `live-*` ids
 * (those are client-only promote keys), so id match alone never retires
 * a production overlay. Role + timestamp is the same-turn identity the
 * persist snapshot can prove; empty timestamps are not a proof.
 */
function persistIdentityKey(turn: MessageTurn): string | null {
  if (!turn.timestamp) return null
  // User turns: timestamp + role alone collides across rounds that share a
  // clock second. Content keeps an earlier local "continue" from replacing
  // this round's persisted prompt. Assistant turns stay timestamp-only so a
  // live launch ack can still align to the parser's folded background card.
  if (turn.role === "user") {
    return `${turn.role}\0${turn.timestamp}\0${userTurnContentKey(turn)}`
  }
  return `${turn.role}\0${turn.timestamp}`
}

function turnHasBackgroundTaskMarker(turn: MessageTurn | undefined): boolean {
  return (
    turn?.blocks.some(
      (block) =>
        block.type === "tool_result" &&
        parseBackgroundTaskMarker(block.output_preview) != null
    ) === true
  )
}

interface TurnGroup {
  start: number
  end: number
}

/** One turn under construction inside a live message. Assistant groups are the
 *  reply's rounds; a `user` group is a message the user sent mid-turn. */
interface StreamingGroup {
  role: "assistant" | "user" | "system"
  blocks: MessageTurn["blocks"]
  /** Overrides the positional id: a mid-turn steered message is the turn
   *  `steeredTurnId` names, so its extension mark can find it. */
  id?: string
  /**
   * Overrides the live message's start for this group. Only a `user` group sets
   * it, to the instant the message was actually sent (the note's `created_at`)
   * rather than the moment the reply it interrupted began. Display only —
   * `suppressPersistedSteeredPrompts` reads that instant off the block itself,
   * so an unreadable stamp falling back here can never widen its bound.
   */
  timestamp?: string
}

interface TurnGroupAlignment {
  localGroups: TurnGroup[]
  persistedRangeByLocalGroup: Map<number, TurnGroup>
  verifiedBoundaryIndex: number | null
}

function splitTurnGroups(turns: readonly MessageTurn[]): TurnGroup[] {
  const groups: TurnGroup[] = []
  for (let start = 0; start < turns.length; ) {
    let end = start + 1
    if (turns[start]!.role === "user") {
      while (
        end < turns.length &&
        turns[end]!.role === "assistant" &&
        turns[end]!.autonomous_origin == null
      ) {
        end += 1
      }
    }
    groups.push({ start, end })
    start = end
  }
  return groups
}

/** A continuation may have several assistant fragments and no visible prompt. */
function lastReplyGroup(turns: readonly MessageTurn[]): TurnGroup | undefined {
  let start = turns.length
  while (
    start > 0 &&
    turns[start - 1]!.role === "assistant" &&
    turns[start - 1]!.autonomous_origin == null
  ) {
    start -= 1
  }
  if (start === turns.length) return undefined
  if (start > 0 && turns[start - 1]!.role === "user") start -= 1
  return { start, end: turns.length }
}

function contentValueEquivalent(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left == null || right == null) return left == null && right == null
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => contentValueEquivalent(value, right[index]))
    )
  }
  if (typeof left !== "object" || typeof right !== "object") return false
  const leftRecord = left as Record<string, unknown>
  const rightRecord = right as Record<string, unknown>
  const leftKeys = Object.keys(leftRecord)
    .filter((key) => leftRecord[key] !== undefined)
    .sort()
  const rightKeys = Object.keys(rightRecord)
    .filter((key) => rightRecord[key] !== undefined)
    .sort()
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every(
      (key, index) =>
        key === rightKeys[index] &&
        contentValueEquivalent(leftRecord[key], rightRecord[key])
    )
  )
}

function contentBlockEquivalent(
  left: ContentBlock,
  right: ContentBlock
): boolean {
  if (left.type !== right.type) return false
  switch (left.type) {
    case "turn_error":
      return left.message === (right as typeof left).message
    case "text":
    case "thinking":
      return left.text === (right as typeof left).text
    case "image": {
      const other = right as typeof left
      return (
        left.data === other.data &&
        left.mime_type === other.mime_type &&
        (left.uri ?? null) === (other.uri ?? null)
      )
    }
    case "image_generation": {
      const other = right as typeof left
      return (
        (left.revised_prompt ?? null) === (other.revised_prompt ?? null) &&
        contentValueEquivalent(left.image ?? null, other.image ?? null)
      )
    }
    case "tool_use": {
      const other = right as typeof left
      return (
        left.tool_use_id === other.tool_use_id &&
        left.tool_name === other.tool_name &&
        left.input_preview === other.input_preview &&
        contentValueEquivalent(left.meta ?? null, other.meta ?? null)
      )
    }
    case "tool_result": {
      const other = right as typeof left
      return (
        left.tool_use_id === other.tool_use_id &&
        left.output_preview === other.output_preview &&
        left.is_error === other.is_error &&
        contentValueEquivalent(
          left.agent_stats ?? null,
          other.agent_stats ?? null
        ) &&
        contentValueEquivalent(left.images ?? [], other.images ?? [])
      )
    }
    case "plan":
      return contentValueEquivalent(
        left.entries,
        (right as typeof left).entries
      )
  }
}

function contentBlocksEquivalent(
  left: readonly ContentBlock[],
  right: readonly ContentBlock[]
): boolean {
  return (
    left.length === right.length &&
    left.every((block, index) => contentBlockEquivalent(block, right[index]!))
  )
}

function turnGroupsContentEquivalent(
  localTurns: readonly MessageTurn[],
  localGroup: TurnGroup,
  persisted: readonly MessageTurn[],
  persistedGroup: TurnGroup
): boolean {
  return (
    localGroup.end - localGroup.start ===
      persistedGroup.end - persistedGroup.start &&
    localTurns.slice(localGroup.start, localGroup.end).every((turn, index) => {
      const other = persisted[persistedGroup.start + index]!
      return (
        turn.role === other.role &&
        contentBlocksEquivalent(turn.blocks, other.blocks) &&
        contentValueEquivalent(turn.outcome ?? null, other.outcome ?? null)
      )
    })
  )
}

function turnVisibleText(turn: MessageTurn): string {
  return turn.blocks
    .filter(
      (block): block is Extract<ContentBlock, { type: "text" }> =>
        block.type === "text"
    )
    .map((block) => block.text)
    .join("")
}

function assistantToolUseIds(turns: readonly MessageTurn[]): Set<string> {
  const ids = new Set<string>()
  for (const turn of turns) {
    if (turn.role !== "assistant") continue
    for (const block of turn.blocks) {
      if (block.type === "tool_use" && block.tool_use_id) {
        ids.add(block.tool_use_id)
      }
    }
  }
  return ids
}

/**
 * Merge a richer same-round reply while retaining blocks the parser omitted.
 * Only a merge with no uncovered blocks permits retirement of the local copy.
 */
function mergeRicherPersistedReply(
  localTurns: readonly MessageTurn[],
  localGroup: TurnGroup,
  persisted: readonly MessageTurn[],
  persistedGroup: TurnGroup,
  detail: DbConversationDetail,
  alignment: TurnGroupAlignment
): { turns: MessageTurn[]; coversLocal: boolean } | null {
  if (
    alignment.verifiedBoundaryIndex != null &&
    turnsOffsetOf(detail) + persistedGroup.end <=
      alignment.verifiedBoundaryIndex
  )
    return null
  const localSlice = localTurns.slice(localGroup.start, localGroup.end)
  const persistedSlice = persisted.slice(
    persistedGroup.start,
    persistedGroup.end
  )
  if (localSlice.length === 0 || persistedSlice.length === 0) return null
  const localAssistants = localSlice.filter((turn) => turn.role === "assistant")
  const persistedAssistants = persistedSlice.filter(
    (turn) => turn.role === "assistant"
  )
  if (localAssistants.length === 0 || persistedAssistants.length === 0) {
    return null
  }
  const localUser = localSlice.find((turn) => turn.role === "user")
  const persistedUser = persistedSlice.find((turn) => turn.role === "user")
  const localGroupIndex = alignment.localGroups.findIndex(
    (group) => group.start === localGroup.start
  )
  for (const [ownerIndex, range] of alignment.persistedRangeByLocalGroup) {
    const owner = alignment.localGroups[ownerIndex]!
    if (
      (owner.start < localGroup.start || owner.end > localGroup.end) &&
      range.start < persistedGroup.end &&
      persistedGroup.start < range.end
    )
      return null
  }
  const alignedRange = alignment.persistedRangeByLocalGroup.get(localGroupIndex)
  const boundaryAligned =
    alignment.verifiedBoundaryIndex != null &&
    alignedRange?.start === persistedGroup.start &&
    alignedRange.end === persistedGroup.end
  const usersMatch =
    localUser != null &&
    persistedUser != null &&
    contentBlocksEquivalent(localUser.blocks, persistedUser.blocks) &&
    (boundaryAligned ||
      localUser.id === persistedUser.id ||
      (persistIdentityKey(localUser) != null &&
        persistIdentityKey(localUser) === persistIdentityKey(persistedUser)))
  if (localUser && persistedUser && !usersMatch) {
    return null
  }
  const localToolIds = assistantToolUseIds(localAssistants)
  const persistedToolIds = assistantToolUseIds(persistedAssistants)
  const toolsMatch =
    localToolIds.size > 0 &&
    [...localToolIds].every((id) => persistedToolIds.has(id))
  const matchedAssistants = localAssistants.flatMap((local) => {
    const matches = persistedAssistants.filter(
      (turn) =>
        local.id === turn.id ||
        (persistIdentityKey(local) != null &&
          persistIdentityKey(local) === persistIdentityKey(turn))
    )
    return matches.length === 1 ? matches : []
  })
  // A shared text prefix is content, not turn identity. In particular an
  // assistant-only continuation must not match a later unrelated answer.
  if (!usersMatch && !toolsMatch) {
    if (matchedAssistants.length === 0 || localToolIds.size > 0) return null
    if (
      !localUser &&
      persistedUser &&
      Date.parse(persistedUser.timestamp) >=
        Date.parse(localAssistants[0]!.timestamp)
    )
      return null
  }
  const localText = localAssistants.map(turnVisibleText).join("")
  const persistedText = persistedAssistants.map(turnVisibleText).join("")
  if (persistedText.length <= localText.length) return null
  // Empty local text is a prefix of every persist string; that would retire
  // a fresh tool-only replay against a previous turn with the same prompt.
  let textCovered = localText.length > 0 && persistedText.startsWith(localText)
  if (localText.length === 0) {
    const thoughts = localAssistants.flatMap((turn) =>
      turn.blocks.filter((block) => block.type === "thinking" && block.text)
    )
    if (localToolIds.size === 0) {
      if (
        !(
          thoughts.length > 0 &&
          thoughts.every((thought) =>
            (usersMatch ? persistedAssistants : matchedAssistants).some(
              (turn) =>
                turn.blocks.some((block) =>
                  contentBlockEquivalent(thought, block)
                )
            )
          )
        )
      )
        return null
    }
    for (const id of localToolIds) {
      if (!persistedToolIds.has(id)) return null
    }
    // Older replies can share the persisted user group with a continuation.
    // Their text is not its final: wait for text after this reply's reasoning
    // or tool evidence instead of stopping on the first partial disk write.
    const blocksWithTurn = persistedAssistants.flatMap((turn) =>
      turn.blocks.map((block) => ({ turn, block }))
    )
    const lastEvidence = blocksWithTurn.reduce(
      (last, { turn, block }, index) =>
        (block.type === "tool_use" &&
          block.tool_use_id != null &&
          localToolIds.has(block.tool_use_id)) ||
        (block.type === "thinking" &&
          (usersMatch || matchedAssistants.includes(turn)) &&
          thoughts.some((thought) => contentBlockEquivalent(thought, block)))
          ? index
          : last,
      -1
    )
    if (
      lastEvidence < 0 ||
      !blocksWithTurn
        .slice(lastEvidence + 1)
        .some(({ block }) => block.type === "text" && block.text.length > 0)
    )
      return null
    textCovered = true
  }
  // Hidden continuation prompts leave the older reply in this same persisted
  // group. Match the continuation by its tool ids and text, and require NEW
  // trailing text rather than counting that older reply as growth.
  if (!localUser && localToolIds.size > 0) {
    const offset = persistedText.lastIndexOf(localText)
    if (offset >= 0 && offset + localText.length < persistedText.length) {
      textCovered = toolsMatch
    }
  }
  // Distinct trailing summary on the same user turn (Grok chat_history after
  // extension turn_completed). Without a matching user, a longer unrelated
  // last assistant must not retire an overlay.
  if (!textCovered && !usersMatch) return null
  const persistedBlocks = persistedAssistants.flatMap((turn) => turn.blocks)
  let coveredTextEnd = 0
  const uncovered = localAssistants
    .flatMap((turn) => turn.blocks)
    .filter((block) => {
      if (block.type === "text") {
        const offset = persistedText.indexOf(block.text, coveredTextEnd)
        if (offset < 0) return true
        coveredTextEnd = offset + block.text.length
        return false
      }
      return !persistedBlocks.some((other) =>
        contentBlockEquivalent(block, other)
      )
    })
  if (uncovered.length === 0)
    return { turns: persistedSlice, coversLocal: true }
  const firstAssistant = persistedSlice.findIndex(
    (turn) => turn.role === "assistant"
  )
  return {
    turns: persistedSlice.map((turn, index) =>
      index === firstAssistant
        ? { ...turn, blocks: [...uncovered, ...turn.blocks] }
        : turn
    ),
    coversLocal: false,
  }
}

function uniqueTurnIndexes(
  turns: readonly MessageTurn[],
  keyForTurn: (turn: MessageTurn) => string | null
): Map<string, number> {
  const indexes = new Map<string, number>()
  const duplicates = new Set<string>()
  turns.forEach((turn, index) => {
    const key = keyForTurn(turn)
    if (key == null || duplicates.has(key)) return
    if (indexes.has(key)) {
      indexes.delete(key)
      duplicates.add(key)
    } else {
      indexes.set(key, index)
    }
  })
  return indexes
}

function verifiedAlignmentBoundaryIndex(
  detail: DbConversationDetail | null,
  boundaryIndex: number | null,
  boundaryPrefixHash: string | null | undefined
): number | null {
  if (detail == null || boundaryIndex == null) return null
  if (boundaryPrefixHash === undefined) return boundaryIndex
  if (!isWindowedDetail(detail)) {
    return boundaryPrefixHash === null ? boundaryIndex : null
  }
  if (boundaryPrefixHash === null) return null
  const relativeIndex = boundaryIndex - detail.turns_offset
  if (relativeIndex < 0 || relativeIndex > detail.turns.length) return null
  return extendPrefixFingerprint(
    detail.prefix_hash,
    detail.turns.slice(0, relativeIndex)
  ) === boundaryPrefixHash
    ? boundaryIndex
    : null
}

function alignTurnGroups(
  localTurns: readonly MessageTurn[],
  detail: DbConversationDetail | null,
  batchBoundaryIndex: number | null,
  batchBoundaryPrefixHash: string | null | undefined
): TurnGroupAlignment {
  const persisted = detail?.turns ?? []
  const localGroups = splitTurnGroups(localTurns)
  const persistedGroups = splitTurnGroups(persisted)
  const persistedRangeByLocalGroup = new Map<number, TurnGroup>()
  const verifiedBoundaryIndex = verifiedAlignmentBoundaryIndex(
    detail,
    batchBoundaryIndex,
    batchBoundaryPrefixHash
  )
  if (localGroups.length === 0 || persistedGroups.length === 0) {
    return { localGroups, persistedRangeByLocalGroup, verifiedBoundaryIndex }
  }

  const localGroupByTurn = new Array<number>(localTurns.length)
  const persistedGroupByTurn = new Array<number>(persisted.length)
  localGroups.forEach((group, groupIndex) => {
    for (let index = group.start; index < group.end; index += 1) {
      localGroupByTurn[index] = groupIndex
    }
  })
  persistedGroups.forEach((group, groupIndex) => {
    for (let index = group.start; index < group.end; index += 1) {
      persistedGroupByTurn[index] = groupIndex
    }
  })
  const usedPersistedTurns = new Set<number>()
  const rangeIsFree = (range: TurnGroup) => {
    for (let index = range.start; index < range.end; index += 1) {
      if (usedPersistedTurns.has(index)) return false
    }
    return true
  }
  const occupyRange = (range: TurnGroup) => {
    for (let index = range.start; index < range.end; index += 1) {
      usedPersistedTurns.add(index)
    }
  }
  const persistedRangeForMatch = (
    localGroup: number,
    persistedIndex: number
  ): TurnGroup =>
    localTurns[localGroups[localGroup]!.start]!.role === "user"
      ? persistedGroups[persistedGroupByTurn[persistedIndex]!]!
      : { start: persistedIndex, end: persistedIndex + 1 }

  const matchByUniqueTurnKey = (
    keyForTurn: (turn: MessageTurn) => string | null
  ) => {
    const localIndexes = uniqueTurnIndexes(localTurns, keyForTurn)
    const persistedIndexes = uniqueTurnIndexes(persisted, keyForTurn)
    const candidates = new Map<number, Map<string, TurnGroup>>()
    for (const [key, localIndex] of localIndexes) {
      const persistedIndex = persistedIndexes.get(key)
      if (persistedIndex === undefined) continue
      const localGroup = localGroupByTurn[localIndex]!
      const range = persistedRangeForMatch(localGroup, persistedIndex)
      if (
        verifiedBoundaryIndex != null &&
        turnsOffsetOf(detail) + range.end <= verifiedBoundaryIndex
      )
        continue
      const groupCandidates =
        candidates.get(localGroup) ?? new Map<string, TurnGroup>()
      groupCandidates.set(`${range.start}:${range.end}`, range)
      candidates.set(localGroup, groupCandidates)
    }
    const targetCounts = new Map<string, number>()
    for (const groupCandidates of candidates.values()) {
      if (groupCandidates.size !== 1) continue
      const target = groupCandidates.keys().next().value as string
      targetCounts.set(target, (targetCounts.get(target) ?? 0) + 1)
    }
    for (const [localGroup, groupCandidates] of candidates) {
      if (
        persistedRangeByLocalGroup.has(localGroup) ||
        groupCandidates.size !== 1
      ) {
        continue
      }
      const target = groupCandidates.keys().next().value as string
      const range = groupCandidates.values().next().value as TurnGroup
      if (targetCounts.get(target) === 1 && rangeIsFree(range)) {
        persistedRangeByLocalGroup.set(localGroup, range)
        occupyRange(range)
      }
    }
  }

  if (
    detail?.in_flight_user_turn_id == null &&
    verifiedBoundaryIndex != null &&
    !persisted.some((turn) => turn.role === "user")
  ) {
    let localGroup = -1
    for (let index = localGroups.length - 1; index >= 0; index -= 1) {
      const group = localGroups[index]!
      if (
        localTurns[group.start]!.role === "user" &&
        group.end > group.start + 1
      ) {
        localGroup = index
        break
      }
    }
    let persistedGroup = -1
    for (let index = persistedGroups.length - 1; index >= 0; index -= 1) {
      const group = persistedGroups[index]!
      if (
        persisted[group.start]!.role === "assistant" &&
        turnsOffsetOf(detail) + group.start >= verifiedBoundaryIndex
      ) {
        persistedGroup = index
        break
      }
    }
    if (localGroup >= 0 && persistedGroup >= 0) {
      let firstPersistedGroup = persistedGroup
      if (
        !turnHasBackgroundTaskMarker(
          persisted[persistedGroups[persistedGroup]!.start]
        )
      ) {
        while (firstPersistedGroup > 0) {
          const previous = persistedGroups[firstPersistedGroup - 1]!
          if (
            turnsOffsetOf(detail) + previous.start < verifiedBoundaryIndex ||
            turnHasBackgroundTaskMarker(persisted[previous.start])
          ) {
            break
          }
          firstPersistedGroup -= 1
        }
      }
      const range = {
        start: persistedGroups[firstPersistedGroup]!.start,
        end: persistedGroups[persistedGroup]!.end,
      }
      persistedRangeByLocalGroup.set(localGroup, range)
      occupyRange(range)
    }
  }

  matchByUniqueTurnKey((turn) => `${turn.role}\0${turn.id}`)
  matchByUniqueTurnKey(persistIdentityKey)

  const boundaryIndex =
    detail == null || verifiedBoundaryIndex == null
      ? -1
      : verifiedBoundaryIndex - turnsOffsetOf(detail)
  if (boundaryIndex >= 0 && boundaryIndex < persisted.length) {
    const localGroup = 0
    const persistedGroup = persistedGroupByTurn[boundaryIndex]!
    const localFirst = localTurns[localGroups[localGroup]!.start]!
    const persistedFirst = persisted[persistedGroups[persistedGroup]!.start]!
    if (
      !persistedRangeByLocalGroup.has(localGroup) &&
      rangeIsFree(persistedGroups[persistedGroup]!) &&
      localFirst.role === "user" &&
      localGroups[localGroup]!.end > localGroups[localGroup]!.start + 1 &&
      persistedFirst.role === "user" &&
      contentBlocksEquivalent(localFirst.blocks, persistedFirst.blocks)
    ) {
      const range = persistedGroups[persistedGroup]!
      persistedRangeByLocalGroup.set(localGroup, range)
      occupyRange(range)
    }
  }

  let previousPersistedEnd = -1
  for (const localGroup of [...persistedRangeByLocalGroup.keys()].sort(
    (left, right) => left - right
  )) {
    const range = persistedRangeByLocalGroup.get(localGroup)!
    if (range.start < previousPersistedEnd) {
      persistedRangeByLocalGroup.clear()
      break
    }
    previousPersistedEnd = range.end
  }

  return { localGroups, persistedRangeByLocalGroup, verifiedBoundaryIndex }
}

function foldedBackgroundGroupCovers(
  localTurns: readonly MessageTurn[],
  localGroup: TurnGroup,
  detail: DbConversationDetail,
  persistedRange: TurnGroup,
  batchBoundaryIndex: number | null
): boolean {
  if (
    detail.in_flight_user_turn_id != null ||
    localTurns[localGroup.start]!.role !== "user" ||
    detail.turns.some((turn) => turn.role === "user") ||
    (batchBoundaryIndex != null && turnsTotalOf(detail) <= batchBoundaryIndex)
  ) {
    return false
  }
  const lastPersistedAssistant = [...detail.turns]
    .reverse()
    .find((turn) => turn.role === "assistant")
  return (
    lastPersistedAssistant != null &&
    persistedRange.end - 1 === detail.turns.indexOf(lastPersistedAssistant) &&
    turnHasBackgroundTaskMarker(lastPersistedAssistant)
  )
}

/**
 * Drop local groups only after the aligned persisted group has equivalent
 * content. IDs and timestamps align records; neither proves a parser snapshot
 * is complete. Unpersisted or partial groups remain the authoritative overlay.
 */
function retireCoveredLocalTurns(
  localTurns: MessageTurn[],
  detail: DbConversationDetail | null,
  batchBoundaryIndex: number | null,
  batchBoundaryPrefixHash: string | null | undefined,
  options?: { allowRicherCover?: boolean }
): MessageTurn[] {
  if (localTurns.length === 0) return localTurns
  const persisted = detail?.turns ?? []
  if (persisted.length === 0 || detail == null) return localTurns
  const alignment = alignTurnGroups(
    localTurns,
    detail,
    batchBoundaryIndex,
    batchBoundaryPrefixHash
  )
  let retiredGroupCount = 0
  for (
    let localGroupIndex = 0;
    localGroupIndex < alignment.localGroups.length;
    localGroupIndex += 1
  ) {
    const persistedRange =
      alignment.persistedRangeByLocalGroup.get(localGroupIndex)
    if (!persistedRange) break
    const localGroup = alignment.localGroups[localGroupIndex]!
    if (
      turnGroupsContentEquivalent(
        localTurns,
        localGroup,
        persisted,
        persistedRange
      ) ||
      foldedBackgroundGroupCovers(
        localTurns,
        localGroup,
        detail,
        persistedRange,
        alignment.verifiedBoundaryIndex
      )
    ) {
      retiredGroupCount += 1
    } else {
      break
    }
  }
  const lastLocal = lastReplyGroup(localTurns)
  const lastPersisted = lastReplyGroup(persisted)
  // Richer coverage requires same-turn evidence, not growth since the last
  // read: the complete transcript may already have arrived before promotion.
  const dropLastCovered =
    options?.allowRicherCover === true &&
    lastLocal != null &&
    lastPersisted != null &&
    mergeRicherPersistedReply(
      localTurns,
      lastLocal,
      persisted,
      lastPersisted,
      detail,
      alignment
    )?.coversLocal === true
  const firstRetained =
    retiredGroupCount === 0
      ? 0
      : (alignment.localGroups[retiredGroupCount]?.start ?? localTurns.length)
  const lastRetainedEnd = dropLastCovered ? lastLocal.start : localTurns.length
  if (firstRetained >= lastRetainedEnd) return []
  if (firstRetained === 0 && lastRetainedEnd === localTurns.length) {
    return localTurns
  }
  return localTurns.slice(firstRetained, lastRetainedEnd)
}

function recaptureBatchStart(
  session: ConversationRuntimeSession
): BatchStartCapture {
  const prompt = session.optimisticTurns[0]
  const detail = session.detail
  if (session.localTurns.length > 0 || !prompt || !detail) {
    return { baseline: null, boundaryIndex: null, boundaryHash: null }
  }
  const turns = detail.turns
  const stamped =
    detail.in_flight_user_turn_id === prompt.id
      ? turns.findIndex((t) => t.role === "user" && t.id === prompt.id)
      : -1
  return captureAt(detail, stamped !== -1 ? stamped : turns.length)
}

interface BuiltStreamingTurns {
  turns: MessageTurn[]
  inProgressToolCallIds: Set<string>
  /**
   * Read-only native/Codeg activity projection derived alongside tool blocks.
   * Never replaces or filters the original `tool_call` content.
   */
  delegationActivities: DelegationActivityView[]
}

// Cache joined chunk output keyed by chunks-array identity. The ACP reducer
// creates a new chunks array only when streaming output actually changes, so
// a WeakMap keyed on the array reference lets repeated renders reuse the
// joined string without re-running O(n) concatenation.
const joinedOutputCache = new WeakMap<readonly string[], string>()

function getJoinedChunks(chunks: readonly string[]): string {
  if (chunks.length === 0) return ""
  if (chunks.length === 1) return chunks[0]
  const cached = joinedOutputCache.get(chunks)
  if (cached !== undefined) return cached
  const joined = chunks.join("")
  joinedOutputCache.set(chunks, joined)
  return joined
}

/**
 * Clean raw Agent tool output that may be JSON or XML wrapped.
 *
 * Streaming Agent results often arrive as raw JSON (e.g. content block
 * arrays from Claude Code, or status wrappers from Codex) or with
 * `<task_result>` XML tags (OpenCode). This function extracts the human-
 * readable text so the Agent card displays clean output.
 */
function cleanAgentOutput(output: string | null): string | null {
  if (!output) return null
  let text = output.trim()
  if (!text) return null

  // Step 1: Unwrap JSON containers (no recursion — single-level unwrap)
  // JSON array of content blocks: [{"type":"text","text":"..."},...]
  if (text.startsWith("[")) {
    try {
      const arr = JSON.parse(text)
      if (Array.isArray(arr)) {
        const texts: string[] = []
        for (const item of arr) {
          if (
            item &&
            typeof item === "object" &&
            typeof item.text === "string"
          ) {
            texts.push(item.text)
          }
        }
        if (texts.length > 0) text = texts.join("\n")
      }
    } catch {
      /* not valid JSON */
    }
  } else if (text.startsWith("{")) {
    // JSON object with common result fields
    try {
      const obj = JSON.parse(text) as Record<string, unknown>
      for (const key of ["result", "output", "text", "content", "completed"]) {
        if (typeof obj[key] === "string") {
          text = (obj[key] as string).trim()
          break
        }
      }
    } catch {
      /* not valid JSON */
    }
  }

  // Step 2: Strip leading session / task_id lines that some agents prepend
  // before the actual result (e.g. "task_id: ses_xxx (for resuming ...)").
  text = text.replace(/^task_id:\s*\S+[^\n]*\n+/, "").trim()
  if (!text) return null

  // Step 3: Extract from <task_result> XML wrapper (OpenCode)
  const tagStart = text.indexOf("<task_result>")
  if (tagStart !== -1) {
    const contentStart = tagStart + "<task_result>".length
    const contentEnd = text.indexOf("</task_result>", contentStart)
    const extracted = text
      .substring(contentStart, contentEnd === -1 ? undefined : contentEnd)
      .trim()
    if (extracted) return extracted
  }

  return text
}

/**
 * Decide whether a live `ToolCallInfo` is codex-acp's image-generation
 * tool call. Detection has to fire during the in-flight window
 * (ImageGenerationBegin, no images yet) so we can't rely on `images.length`
 * alone — the load-bearing signal during that window is the title.
 *
 * Layered detection:
 *   1. `title === "Image generation"` — codex-acp PR #271 hardcodes this
 *      exact English string in `start_image_generation` and
 *      `end_image_generation`. Primary path.
 *   2. Case-insensitive title match — defensive for any future codex-acp
 *      casing/whitespace drift.
 *   3. `images.length > 0` — defensive when title is somehow lost but
 *      images are present (e.g. a snapshot replay that drops the title).
 *
 * The function is intentionally NOT a generic `kind === "other"` matcher
 * because many tools surface as ToolKind::Other.
 */
function isImageGenerationToolCall(info: {
  title?: string | null
  images?: { length: number } | null
}): boolean {
  const title = (info.title ?? "").trim()
  if (title === "Image generation") return true
  if (title.toLowerCase() === "image generation") return true
  return (info.images?.length ?? 0) > 0
}

/**
 * Narrow the wire-typed `ToolCallInfo.status` (declared as `string`) into
 * the strict `ToolCallStatus` union — the reducer only ever stores wire
 * values, but the type system doesn't see that. Anything else falls back
 * to `null` and the renderer treats it as in-flight.
 */
function stampGenerationOnAssistantTurns(
  turns: MessageTurn[],
  snap: { generationMs: number; outputTokens: number }
): MessageTurn[] {
  let lastAssistant = -1
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "assistant") {
      lastAssistant = i
      break
    }
  }
  if (lastAssistant < 0) return turns
  const next = turns.slice()
  next[lastAssistant] = {
    ...next[lastAssistant],
    generation_ms: snap.generationMs,
    generation_tokens: snap.outputTokens,
  }
  return next
}

function persistTurnGenerationFromSession(
  conversationId: number,
  session: ConversationRuntimeSession | undefined
): void {
  const snap = getPublishedRequestUsage(conversationId)
  if (
    snap.sampleCount <= 0 ||
    snap.outputTokens <= 0 ||
    snap.generationMs <= 0 ||
    snap.estimatedSampleCount > 0
  ) {
    return
  }
  const dbId = session?.dbConversationId ?? conversationId
  if (dbId <= 0) return
  const loadedUser = countUserTurns(session?.detail?.turns)
  const hidden = hiddenUserTurnsFromDetail(session?.detail)
  const ordinal = userOrdinalForCurrentTurn({
    totalUserTurnCount: hidden + loadedUser,
    returnedUserTurnCount: loadedUser,
    loadedTurns: session?.detail?.turns ?? [],
    localTurns: [
      ...(session?.localTurns ?? []),
      ...(session?.optimisticTurns ?? []),
    ],
  })
  void saveTurnGenerationStat({
    conversationId: dbId,
    userOrdinal: ordinal,
    generationMs: snap.generationMs,
    generationTokens: snap.outputTokens,
  }).catch(() => {})
}

function narrowToolCallStatus(status: string): ToolCallStatus | null {
  switch (status) {
    case "pending":
    case "in_progress":
    case "completed":
    case "failed":
      return status
    default:
      return null
  }
}

/**
 * Fold a Cursor task's wire title ("Task: <description>") into its rawInput
 * as `description`. Applies only when the input carries Cursor's
 * `_toolName:"task"` identity stamp and no description of its own; every
 * other shape returns null (caller falls through to the raw input).
 */
function mergeCursorTaskTitle(
  rawInput: string,
  title: string | null | undefined
): string | null {
  const match = /^task:\s*(\S.*)$/i.exec(title?.trim() ?? "")
  if (!match) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(rawInput)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null
  }
  const obj = parsed as Record<string, unknown>
  if (obj._toolName !== "task") return null
  if (typeof obj.description === "string" && obj.description.length > 0) {
    return null
  }
  return JSON.stringify({ ...obj, description: match[1].trim() })
}

/** First filesystem path from an ACP tool call's `locations` (`[{ path }]`), or null. */
function firstLocationPath(locations: unknown): string | null {
  if (!Array.isArray(locations)) return null
  for (const loc of locations) {
    if (loc && typeof loc === "object") {
      const p = (loc as { path?: unknown }).path
      if (typeof p === "string" && p.length > 0) return p
    }
  }
  return null
}

function resolveLiveToolInput(
  toolName: string,
  info: ToolCallInfo
): string | null {
  // codex collab tool calls drop the ACP `title` (the op: spawnAgent/wait/
  // closeAgent/…) downstream — only `meta` is forwarded. Merge it back into the
  // rawInput so the card can render an op-aware title. Live-only path; falls
  // through to the raw input when there's no op or it isn't a JSON object.
  if (toolName === COLLAB_AGENT_TOOL_NAME && info.raw_input) {
    const merged = mergeCollabOp(info.raw_input, info.title, info)
    if (merged) return merged
  }

  // Cursor announces its task tool before the args stream in, so the live
  // rawInput is often just the `{_toolName:"task"}` identity stamp — and the
  // CLI never resends rawInput on later updates. The wire title
  // ("Task: <description>") is the only human-readable label; fold it into
  // the input as `description` so the Agent card doesn't sit on its
  // "starting…" placeholder forever. Never overwrites a real description.
  if (toolName === "agent" && info.raw_input) {
    const merged = mergeCursorTaskTitle(info.raw_input, info.title)
    if (merged) return merged
  }

  if (info.raw_input && info.raw_input.trim().length > 0) {
    return info.raw_input
  }

  // codex classifies file-reading shell commands (sed/cat/head) as ACP `read`
  // commandActions: kind="read", the path only in `locations`/`title`, and NO
  // raw_input (codex-acp createCommandActionEvent). Synthesize a `file_path` from
  // the location so the read card derives a "Read <path>" title + file view,
  // matching a normal read instead of falling back to "read: <output>".
  if (toolName === "read") {
    const path = firstLocationPath(info.locations)
    if (path) return JSON.stringify({ file_path: path })
  }

  // The sibling `search` / `listFiles` command actions have neither raw_input
  // NOR `locations` — their query and path live only in the ACP title. Recover
  // the canonical grep/glob input from it so the card shows the pattern chip and
  // scope path, and derives a real title instead of a "<whole title>: <first
  // line of output>" echo. See parseCodexSearchTitle.
  if (toolName === "grep") {
    const search = parseCodexSearchTitle(info.title)
    if (search && (search.query || search.path)) {
      return JSON.stringify({
        ...(search.query ? { pattern: search.query } : {}),
        ...(search.path ? { path: search.path } : {}),
      })
    }
  }
  if (toolName === "glob") {
    const listFiles = parseCodexListFilesTitle(info.title)
    if (listFiles?.path) return JSON.stringify({ path: listFiles.path })
  }

  const goal = parseGoalUpdateTitle(info.title)
  if (!goal) return info.raw_input

  if (toolName === "create_goal") {
    return JSON.stringify({ objective: goal.objective })
  }
  if (toolName === "update_goal") {
    return JSON.stringify({
      status: goal.status,
      objective: goal.objective,
    })
  }

  return info.raw_input
}

/**
 * Append a main-thread prose block, re-joining it with the trailing block when
 * `continuesRun` says the two were one run the wire happened to tear apart.
 *
 * `liveMessage.content` is split at kind AND subagent-attribution boundaries
 * (the reducer and the backend's `append_text_delta` share that predicate, so
 * a snapshot-hydrated client sees the same block list a streaming one does).
 * Attribution is a wire-level property, though, not a rendering one: parented
 * blocks are routed out to their Agent capsule above, and what is left is one
 * uninterrupted run of the main agent's own output that only *looks* split
 * because a sub-agent chunk landed between two of its deltas.
 *
 * Rejoining is therefore a display concern and belongs here, not in the split
 * predicate — moving it there would merge a sub-agent's prose into the main
 * thread's. Without it, one thought renders as a wall of separate reasoning
 * cards torn mid-word whenever sub-agents stream concurrently (#494).
 *
 * The tail check is a guard, not the decision: `continuesRun` is computed
 * against the ORIGINAL event stream by `mainProseContinuations`, because a
 * same-kind tail alone cannot tell a sub-agent tear from a real boundary that
 * something upstream removed.
 */
function appendProse(
  blocks: MessageTurn["blocks"],
  type: "text" | "thinking",
  text: string,
  continuesRun: boolean
): void {
  const tail = blocks[blocks.length - 1]
  if (continuesRun && tail && tail.type === type) {
    blocks[blocks.length - 1] = { type, text: tail.text + text }
    return
  }
  blocks.push({ type, text })
}

/**
 * The main-thread prose blocks that continue the previous one — i.e. the wire
 * put at least one SUB-AGENT block between them (parented prose, routed to the
 * Agent capsule; or the sub-agent's own child tool calls, nested into the Agent
 * card) and nothing else. Those are out-of-band for the main thread, so the
 * split they caused is an artifact, not a boundary.
 *
 * Two rules keep this from fusing across a real boundary that something
 * upstream erased:
 *
 * 1. Computed over `liveMessage.content`, NOT the array Phase 2 walks: by then
 *    `collapseLiveCollabBlocks` has dropped a completed codex `closeAgent`,
 *    and prose on either side of it must stay two blocks. That collapse never
 *    drops or rewrites prose and preserves order, so prose blocks are
 *    identity-stable across it.
 * 2. A sub-agent block must ACTUALLY sit between the two. The split predicate
 *    (`applyStreamingAction` / `append_text_delta`) merges same-kind same-
 *    attribution deltas, so it can never leave two same-kind main-thread prose
 *    blocks directly adjacent — that shape means something was removed. The
 *    `PLAN_UPDATE` reducer is one such remover: it keeps at most one plan block
 *    and relocates it to the end, so `thinking → plan(v1) → thinking → plan(v2)`
 *    reaches us as two adjacent thinking blocks.
 *
 * Rule 2 is positional, so it cannot recover a plan that was relocated out from
 * between two prose blocks that ALSO have a sub-agent block between them; the
 * plan's original position is simply not in the state we are given. Closing
 * that would mean making `PLAN_UPDATE` replace in place instead of relocating —
 * a deliberate, separately-specified invariant on both sides of the wire.
 */
function mainProseContinuations(
  content: LiveContentBlock[],
  childToolCallIds: Set<string>
): Set<LiveContentBlock> {
  const continues = new Set<LiveContentBlock>()
  let run: "text" | "thinking" | null = null
  let bridgedBySubAgent = false
  for (const block of content) {
    if (block.type === "text" || block.type === "thinking") {
      // A sub-agent's own prose: out-of-band, and not a boundary either.
      if (block.parentToolUseId) {
        bridgedBySubAgent = true
        continue
      }
      // Phase 2 drops an empty main-thread text block, so it renders nothing
      // and cannot be a boundary — it bridges, like a sub-agent block. Neither
      // producer of `content` should emit one (the reducer drops empty
      // `CONTENT_DELTA`, and so does `append_text_delta`), but a snapshot from
      // a build that predates that symmetry would otherwise re-split a run.
      if (block.type === "text" && block.text.length === 0) {
        bridgedBySubAgent = true
        continue
      }
      if (run === block.type && bridgedBySubAgent) continues.add(block)
      run = block.type
      bridgedBySubAgent = false
      continue
    }
    if (
      block.type === "tool_call" &&
      childToolCallIds.has(block.info.tool_call_id)
    ) {
      bridgedBySubAgent = true
      continue
    }
    run = null
    bridgedBySubAgent = false
  }
  return continues
}

/** Prefix of every turn id minted from a live message below. */
const LIVE_TURN_ID_PREFIX = "live-"

/** The id of the user turn a live message shows mid-turn note `noteId` as
 *  (a native steer), in runtime session `conversationId`. */
export function steeredTurnId(conversationId: number, noteId: string): string {
  return `${LIVE_TURN_ID_PREFIX}${conversationId}-steer-${noteId}`
}

/**
 * True for a turn this client streamed itself, which therefore has no name in
 * the agent's transcript yet. The backend cannot resolve such an id against its
 * own parse — `fork_session` degrades an unresolvable fork point to a TAIL fork
 * rather than refusing the click — so anything that sends a turn id to the
 * backend must prefer the parser's name (`MessageTurn.source_turn_id`, filled
 * in by the post-turn reparse) and treat this as "not namable yet".
 */
export function isLiveTurnId(id: string): boolean {
  return id.startsWith(LIVE_TURN_ID_PREFIX)
}

/**
 * The tool name `inferLiveToolName` reads off each live tool call, by the
 * call's info. A live message is rebuilt into turns on every token, and an
 * info is replaced rather than changed when its call updates, so a name holds
 * for as long as its info does.
 */
const inferredToolNames = new WeakMap<ToolCallInfo, string>()

/**
 * A call's Kimi todo write (`kimiTodoWriteEntries` of its input), by the call's
 * info, for the same reason as `inferredToolNames`: the builder asks of every
 * call twice per token, and each ask parses the call's input.
 */
const kimiTodosByInfo = new WeakMap<ToolCallInfo, PlanEntryInfo[] | null>()

function kimiTodosOf(info: ToolCallInfo): PlanEntryInfo[] | null {
  let entries = kimiTodosByInfo.get(info)
  if (entries === undefined) {
    entries = kimiTodoWriteEntries(info.raw_input, info)
    kimiTodosByInfo.set(info, entries)
  }
  return entries
}

export function buildStreamingTurnsFromLiveMessage(
  conversationId: number,
  liveMessage: LiveMessage,
  options?: {
    agentType?: AgentType | null
    /**
     * When false, parented subagent text/thinking is still routed out of the
     * main thread but no `agent_transcript` is attached. COMPLETE_TURN
     * promotion passes true: the settled card keeps the interleaved order it
     * showed live until history reload supplies `agent_stats.timeline`.
     */
    attachAgentTranscripts?: boolean
  }
): BuiltStreamingTurns {
  const attachAgentTranscripts = options?.attachAgentTranscripts !== false
  // Consolidate codex collab capsules first (spawn execution + per-wait result,
  // close folded in) so live matches the history reconstruction. No-op when the
  // message has no collab tool calls. See collab-collapse.ts.
  const content = collapseLiveCollabBlocks(liveMessage.content)

  // Kimi Code live TodoList handling. Kimi emits BOTH a `TodoList` tool_call AND
  // a canonical `plan` update for each write; the reducer collapses all plan
  // updates into a single latest `plan` block. `hasLivePlan` gates the one-frame
  // pre-plan fallback in the tool_call case. `latestKimiTodoEntries` is the
  // canonical plan content: the LAST Kimi write's todos, which are always as
  // fresh as — and, in the one-event window before that write's own `plan`
  // update lands, fresher than — the (collapsed) plan block. Rendering the plan
  // block from these avoids showing the previous write's stale plan during that
  // window. Null for non-Kimi sessions (e.g. Claude Code), where the synthetic
  // plan block is the sole source and is used verbatim.
  const hasLivePlan = content.some((block) => block.type === "plan")
  let latestKimiTodoEntries: PlanEntryInfo[] | null = null
  for (const block of content) {
    if (block.type === "tool_call") {
      const entries = kimiTodosOf(block.info)
      if (entries) latestKimiTodoEntries = entries
    }
  }

  // ── Phase 1: Identify agent → child relationships ──────────────────
  // Uses meta.claudeCode.parentToolUseId when available (precise), with
  // position-based fallback for agents that don't provide it.
  const agentChildren = new Map<
    string,
    Array<{ info: ToolCallInfo; toolName: string }>
  >()
  const childToolCallIds = new Set<string>()
  // Live subagent transcripts, keyed by the launching Agent tool call's id.
  // Fed by parented text/thinking blocks (claude-agent-acp ≥0.63 subagent
  // transcripts) and a marker per child tool call; attached to the Agent
  // card's tool_result, running or settled, as `agent_transcript`.
  const agentTranscripts = new Map<string, AgentTranscriptEntry[]>()
  // Agent id → the kind of prose that agent is currently in the middle of, or
  // absent once its own tool call ended that run. Drives the rejoin above.
  const transcriptRun = new Map<string, "text" | "thinking">()

  // Inferred tool names are cached per call info (see `inferredToolNames`):
  // both phases below ask for every tool_call's name.
  const getToolName = (info: ToolCallInfo): string => {
    const cached = inferredToolNames.get(info)
    if (cached !== undefined) return cached
    const name = inferLiveToolName({
      title: info.title,
      kind: info.kind,
      rawInput: info.raw_input,
      meta: info.meta,
      owner: info,
    })
    inferredToolNames.set(info, name)
    return name
  }

  // First pass: register all agent tool_call IDs
  const agentIds = new Set<string>()
  for (const block of content) {
    if (block.type !== "tool_call") continue
    if (getToolName(block.info) === "agent") {
      agentIds.add(block.info.tool_call_id)
      agentChildren.set(block.info.tool_call_id, [])
    }
  }

  // Second pass: assign children using parentToolUseId or position fallback.
  // Positional fallback only captures while the agent is still in-progress;
  // once it completes/fails, subsequent tool calls are treated as top-level.
  let positionalAgentId: string | null = null

  for (const block of content) {
    if (block.type === "tool_call") {
      const toolName = getToolName(block.info)

      if (toolName === "agent") {
        const isFinal =
          block.info.status === "completed" || block.info.status === "failed"
        // Only capture children while the agent is still running
        positionalAgentId = isFinal ? null : block.info.tool_call_id
      } else {
        // Extract the parent tool-call id from ACP meta. Claude Code, CodeBuddy
        // and OpenCode all link a native sub-agent's child tool calls to the
        // parent Agent tool call this way — just under different keys:
        //   - Claude Code: nested `meta.claudeCode.parentToolUseId`
        //   - CodeBuddy:   flat  `meta["codebuddy.ai/parentToolCallId"]`
        //   - OpenCode 2:  flat  `meta["codeg.parentToolCallId"]`, stamped by
        //     the backend (`opencode_frame_route`), since OpenCode marks a
        //     sub-agent's calls only with the child SESSION they ran in
        // Reading them makes those sub-agents nest precisely (like Claude
        // Code) instead of falling back to the positional heuristic, which the
        // sub-agent's interleaved thinking blocks break. Guard each access level
        // to avoid crashes on unexpected shapes from other agents.
        const meta = block.info.meta
        let parentId: string | undefined
        if (meta && typeof meta === "object") {
          if ("claudeCode" in meta) {
            const cc = (meta as Record<string, unknown>).claudeCode
            if (cc && typeof cc === "object" && "parentToolUseId" in cc) {
              const pid = (cc as Record<string, unknown>).parentToolUseId
              if (typeof pid === "string") parentId = pid
            }
          }
          if (!parentId) {
            const cbParent = (meta as Record<string, unknown>)[
              "codebuddy.ai/parentToolCallId"
            ]
            if (typeof cbParent === "string") parentId = cbParent
          }
          if (!parentId) {
            const codegParent = (meta as Record<string, unknown>)[
              PARENT_TOOL_CALL_META_KEY
            ]
            if (typeof codegParent === "string") parentId = codegParent
          }
        }

        // Use explicit parent id when available, positional fallback only for
        // in-progress agents. Antigravity's own checklist is the parent's
        // plan, not a call the launch made — leave it on the main timeline.
        const resolvedParent = antigravityStepsOfCall(block.info)
          ? null
          : parentId && agentIds.has(parentId)
            ? parentId
            : positionalAgentId

        if (resolvedParent) {
          childToolCallIds.add(block.info.tool_call_id)
          const children = agentChildren.get(resolvedParent)
          const childIndex = children?.length ?? 0
          children?.push({ info: block.info, toolName })
          // Keep the child's work in ONE timeline: the marker preserves this
          // tool call's position among the prose around it (the capsule
          // resolves it back through `agent_stats.tool_calls` by ordinal —
          // the stats carry no ids, and both lists are appended in this same
          // arrival pass, so the ordinal is exact). The list is created on
          // demand so a tool call arriving before any prose still anchors the
          // timeline's start.
          const timeline = agentTranscripts.get(resolvedParent) ?? []
          timeline.push({ type: "tool_call", childIndex })
          agentTranscripts.set(resolvedParent, timeline)
          // This agent stopped talking to run a tool: its next chunk starts a
          // new transcript entry rather than rejoining the previous one.
          transcriptRun.delete(resolvedParent)
        }
      }
    } else {
      // Subagent-attributed text/thinking (claude-agent-acp ≥0.63
      // transcripts) is collected here — BEFORE Phase 2 — so the transcript
      // is complete when Phase 2 visits the (earlier-positioned) Agent
      // tool_call and attaches it. A parented block whose parent is not a
      // classified agent (snapshot-path orphan — the reducer's
      // parent-presence gate does not cover snapshot-sourced content) is
      // dropped by the `agentIds` check.
      //
      // The reducer splits blocks at kind/attribution boundaries, so ONE
      // subagent's prose arrives pre-merged only while nothing else streams:
      // with two sub-agents running (or any main-thread chunk in between),
      // sub-A → sub-B → sub-A is three blocks, and this transcript would show
      // A's single paragraph as two entries torn at a chunk boundary. Re-join
      // them via `transcriptRun`, which tracks each agent's OWN run: another
      // agent's chunk (or the main thread's) never interrupts it, but this
      // agent's own tool call does — that is a real boundary in its output,
      // and fusing across it would run two paragraphs together. See #494.
      if (
        (block.type === "text" || block.type === "thinking") &&
        block.parentToolUseId
      ) {
        if (agentIds.has(block.parentToolUseId)) {
          const list = agentTranscripts.get(block.parentToolUseId) ?? []
          const tail = list[list.length - 1]
          if (
            transcriptRun.get(block.parentToolUseId) === block.type &&
            tail &&
            tail.type === block.type
          ) {
            list[list.length - 1] = {
              type: tail.type,
              text: tail.text + block.text,
            }
          } else {
            list.push({ type: block.type, text: block.text })
          }
          agentTranscripts.set(block.parentToolUseId, list)
          transcriptRun.set(block.parentToolUseId, block.type)
        }
      } else if (positionalAgentId) {
        // A non-tool block (text/thinking/plan) means the main agent is
        // producing new content — stop position-based capture. (A parented
        // block took the branch above: it is the SUBAGENT's own prose, so
        // the positional window survives it — a child tool call arriving
        // right after subagent text still nests.)
        positionalAgentId = null
      }
    }
  }

  // ── Phase 2: Build turns, nesting children inside Agent results ────
  // Split streaming content into multiple turns matching the historical
  // pattern: each "round" (text/thinking + tool calls + tool results) is a
  // separate turn. A new turn starts when a text/thinking/plan block appears
  // after completed tool calls in the current group.
  // Each group becomes one turn. Assistant groups are the reply, split into
  // rounds as before; a `user` group is a message the user sent mid-turn
  // (native steering), which both ends the round before it and keeps the reply
  // to it in a round of its own.
  const groups: StreamingGroup[] = [{ role: "assistant", blocks: [] }]
  let currentGroupHasCompletedTool = false
  const inProgressToolCallIds = new Set<string>()
  // Which main-thread prose blocks are a continuation of the previous one
  // (computed against the pre-collapse stream — see mainProseContinuations).
  const continuesProse = mainProseContinuations(
    liveMessage.content,
    childToolCallIds
  )

  for (const block of content) {
    // Parented subagent text/thinking never enters the main thread: it was
    // already collected into `agentTranscripts` during Phase 1 (which is why
    // an Agent tool_call positioned EARLIER in content sees its full
    // transcript when Phase 2 attaches it below). Skipping here also means
    // it never starts a new turn group and never counts as main content.
    if (
      (block.type === "text" || block.type === "thinking") &&
      block.parentToolUseId
    ) {
      continue
    }

    // A mid-turn user message is a hard turn boundary in both directions: it
    // closes whatever the agent had said so far and opens a fresh assistant
    // group for the reply to it, so the two replies can never render as one
    // run-on bubble. Unconditional — unlike a content block, it splits even
    // when the current group has no completed tool call.
    if (block.type === "steering") {
      groups.push({
        role: "user",
        id: steeredTurnId(conversationId, block.id),
        // `blocks` is what the user actually sent and wins whenever it is
        // there; `text` is the composer's display form, which collapses
        // attachments into words, so falling back to it for a draft that had
        // an image would print a sentence about the image instead of the
        // image. Absent for a text-only steer, which is the historical shape.
        blocks: block.blocks?.length
          ? block.blocks
          : [{ type: "text", text: block.text }],
        // Display only; an unreadable stamp falls back to the turn's start.
        // The persisted-copy match reads the stamp itself, not this, so it is
        // never fooled by that fallback.
        timestamp: Number.isFinite(Date.parse(block.createdAt))
          ? new Date(block.createdAt).toISOString()
          : undefined,
      })
      groups.push({ role: "assistant", blocks: [] })
      currentGroupHasCompletedTool = false
      continue
    }

    // A failed turn's account closes the reply the same way, as a `system`
    // turn of its own holding the `turn_error` block — what a reload draws
    // from the agent's record of the failure.
    if (block.type === "turn_error") {
      groups.push({
        role: "system",
        blocks: [{ type: "turn_error", message: block.message }],
      })
      groups.push({ role: "assistant", blocks: [] })
      currentGroupHasCompletedTool = false
      continue
    }

    const isContentBlock =
      block.type === "text" ||
      block.type === "thinking" ||
      block.type === "plan"

    if (isContentBlock && currentGroupHasCompletedTool) {
      groups.push({ role: "assistant", blocks: [] })
      currentGroupHasCompletedTool = false
    }

    const currentBlocks = groups[groups.length - 1].blocks

    switch (block.type) {
      case "text":
        if (block.text.length > 0) {
          appendProse(
            currentBlocks,
            "text",
            block.text,
            continuesProse.has(block)
          )
        }
        break
      case "thinking":
        // Keep empty thinking blocks during streaming so the reasoning UI
        // can show its "Thinking..." indicator before any reasoning text
        // arrives (and for newer Claude models that redact reasoning text
        // entirely while still emitting thinking blocks).
        appendProse(
          currentBlocks,
          "thinking",
          block.text,
          continuesProse.has(block)
        )
        break
      case "plan": {
        // Carry the live plan through as a first-class `plan` block so it is
        // drawn as a plan instead of being down-converted into a
        // `thinking`/reasoning block. For a Kimi Code session, prefer the
        // latest TodoList write's todos over this (possibly one-event-stale)
        // collapsed plan, so a new write's content shows immediately rather than
        // the previous write's until Kimi's own `plan` update catches up.
        currentBlocks.push({
          type: "plan",
          entries: latestKimiTodoEntries ?? block.entries,
        })
        break
      }
      case "tool_call": {
        // Skip child tool calls — they are nested inside Agent cards
        if (childToolCallIds.has(block.info.tool_call_id)) break

        // codex-acp v0.14+ image generation surfaces as a `ToolCall` whose
        // ACP-wire shape is `(title="Image generation", kind=Other,
        // content=[Text("Revised prompt: ..."), Image{...}])`. Render this
        // as a dedicated `image_generation` block instead of the generic
        // tool_use + tool_result pair so:
        //   - live and historical (JSONL) paths converge on the same
        //     ContentBlock variant (zero asymmetry)
        //   - the user sees one labeled "Image generation" card instead of
        //     a generic tool card sitting above a detached image
        if (isImageGenerationToolCall(block.info)) {
          // codex-acp emits one image per ToolCall (each `call_id` is a
          // single ImageGenerationBegin/End pair). One block per image —
          // multiple images in a turn become multiple consecutive blocks.
          // Defensive fallback: if a future agent ever sends multiple
          // images in one ToolCall, we still emit one block per image so
          // each renders as its own card.
          const imgs = block.info.images ?? []
          const { revisedPrompt, outputText } = imageCardText({
            title: block.info.title,
            content: block.info.content,
          })
          const label = imageCardLabel({
            title: block.info.title,
            input: block.info.raw_input,
          })
          // Live ToolCallStatus is forwarded so the renderer can show a
          // failure slot when codex reports the call failed before any
          // image bytes arrived. Without this the in-flight skeleton would
          // sit there until TurnComplete clears `active_tool_calls`.
          const status = narrowToolCallStatus(block.info.status)
          if (imgs.length === 0) {
            // In-flight placeholder: title arrived, image hasn't (or the
            // call failed without producing one).
            currentBlocks.push({
              type: "image_generation",
              revised_prompt: revisedPrompt,
              image: null,
              status,
              label,
              output_text: outputText,
            })
          } else {
            imgs.forEach((img, imgIndex) => {
              currentBlocks.push({
                type: "image_generation",
                revised_prompt: revisedPrompt,
                image: {
                  data: img.data,
                  mime_type: img.mime_type,
                  uri: img.uri ?? null,
                },
                status,
                label,
                // One call, one text: repeating it under every page of a
                // multi-image result would bury the pictures.
                output_text: imgIndex === 0 ? outputText : null,
              })
            })
          }
          if (status === "completed" || status === "failed") {
            currentGroupHasCompletedTool = true
          }
          break
        }

        // Kimi Code emits BOTH a `TodoList` tool_call AND a canonical `plan`
        // update for the same write (claude-code-acp instead replaces the
        // tool_call with the plan). Render exactly one plan with no
        // duplicate flash: once Kimi's own `plan` block is in this live
        // message, drop the redundant tool card (the synthetic plan renders it);
        // in the one-frame window before that plan block arrives (the tool_call
        // is processed one event earlier), render the plan from the call's own
        // todos so a plan — never a generic tool call — shows immediately and
        // continues seamlessly (identical entries) when the synthetic block takes
        // over. Fail-safe: if Kimi never emitted the plan, the converted plan
        // still shows (no data loss). Identity is the exact Kimi todo-write input
        //         shape because the real tool name "TodoList" is never on the live wire.
        const agySteps = antigravityStepsOfCall(block.info)
        if (agySteps) {
          currentBlocks.push({ type: "plan", entries: agySteps })
          break
        }

        const kimiTodos = kimiTodosOf(block.info)
        if (kimiTodos) {
          if (!hasLivePlan) {
            currentBlocks.push({ type: "plan", entries: kimiTodos })
          }
          // `break` precedes the tool_use and tool_result pushes — no orphan
          // tool-result and no generic tool card for the suppressed write.
          break
        }

        const toolName = getToolName(block.info)
        currentBlocks.push({
          type: "tool_use",
          tool_use_id: block.info.tool_call_id,
          tool_name: toolName,
          input_preview: resolveLiveToolInput(toolName, block.info),
          // Forward the ACP status so the render layer can drop an interrupted
          // arg-less orphan that survives promotion into `localTurns` at
          // COMPLETE_TURN: post-completion its adapted state is no longer
          // "running", but this status stays unsettled (pending/in_progress)
          // until an authoritative detail reload. See dropEmptyInFlightToolCalls.
          status: block.info.status ?? null,
          // Forward the ACP `meta` field downstream so the renderer can
          // read delegation state (`meta["codeg.delegation"]`) for
          // pre-binding / post-refresh fallback rendering of the
          // delegation row. Opaque pass-through — adapter layer
          // does not interpret.
          meta: block.info.meta,
        })
        const isFinalState =
          block.info.status === "completed" || block.info.status === "failed"
        // Output precedence: raw_output_chunks (terminal polling / SDK
        // raw_output field) wins over content. Some agents stream bash output
        // via raw_output with raw_output_append, others via content-only
        // tool_call_update notifications — we support both.
        const resolvedOutput =
          block.info.raw_output_chunks.length > 0
            ? getJoinedChunks(block.info.raw_output_chunks)
            : block.info.content

        // For agent tool calls, build agent_stats from collected children
        const isAgent = toolName === "agent"
        const children = isAgent
          ? (agentChildren.get(block.info.tool_call_id) ?? [])
          : []
        // The subagent transcript stays attached at settle, so the finished
        // card keeps the interleaved order it showed live; once history
        // reloads from disk the parsed `agent_stats.timeline` takes over as
        // the card's timeline source.
        const transcript =
          isAgent && attachAgentTranscripts
            ? agentTranscripts.get(block.info.tool_call_id)
            : undefined

        const agentStats: AgentExecutionStats | undefined =
          isAgent && children.length > 0
            ? {
                tool_calls: children.map(({ info: ci, toolName: cn }) => {
                  const cFinal =
                    ci.status === "completed" || ci.status === "failed"
                  const cOutput =
                    ci.raw_output_chunks.length > 0
                      ? getJoinedChunks(ci.raw_output_chunks)
                      : ci.content
                  return {
                    tool_name: cn,
                    input_preview: ci.raw_input?.substring(0, 500) ?? null,
                    output_preview: cFinal
                      ? (cOutput?.substring(0, 500) ?? null)
                      : null,
                    is_error: ci.status === "failed",
                  }
                }),
              }
            : undefined

        if (isFinalState) {
          currentBlocks.push({
            type: "tool_result",
            tool_use_id: block.info.tool_call_id,
            output_preview: isAgent
              ? cleanAgentOutput(resolvedOutput)
              : resolvedOutput,
            is_error: block.info.status === "failed",
            ...(agentStats ? { agent_stats: agentStats } : {}),
            ...(transcript?.length ? { agent_transcript: transcript } : {}),
          })
          currentGroupHasCompletedTool = true
        } else if (
          resolvedOutput ||
          (isAgent && (children.length > 0 || (transcript?.length ?? 0) > 0))
        ) {
          // In-progress tool that already produced partial output (or an
          // agent with child calls or a streaming transcript — a text-only
          // subagent has no child tools yet but still needs the carrier
          // block). Emit the running result so the renderer can display live
          // output / nested tool calls, and flag the tool_call so the
          // adapter keeps state="input-available".
          //
          // For Agents specifically, partial `content` from Claude Code's
          // Task tool echoes the prompt (and subagent message fragments)
          // before the real result arrives — suppress it so the Agent card
          // doesn't duplicate the prompt already shown in the collapsible.
          currentBlocks.push({
            type: "tool_result",
            tool_use_id: block.info.tool_call_id,
            output_preview: isAgent ? null : (resolvedOutput ?? null),
            is_error: false,
            ...(agentStats ? { agent_stats: agentStats } : {}),
            ...(transcript?.length ? { agent_transcript: transcript } : {}),
          })
          inProgressToolCallIds.add(block.info.tool_call_id)
        }
        break
      }
    }
  }

  const timestamp = new Date(liveMessage.startedAt).toISOString()
  const turns = groups
    .filter((group) => group.blocks.length > 0)
    .map((group, i) => ({
      id:
        group.id ??
        (i === 0
          ? `${LIVE_TURN_ID_PREFIX}${conversationId}-${liveMessage.id}`
          : `${LIVE_TURN_ID_PREFIX}${conversationId}-${liveMessage.id}-${i}`),
      role: group.role,
      blocks: group.blocks,
      timestamp: group.timestamp ?? timestamp,
    }))

  // Derive native activity alongside tool blocks — never filter/replace them.
  // Use the pre-collapse tool stream so Codex collab ops keep their native
  // names (`spawn_agent` / `wait_agent` / …) rather than the collapsed
  // collab capsule title. Source tool blocks in `turns` remain unchanged.
  const activityToolInputs: Array<{
    toolCallId: string
    toolName: string
    input?: string | null
    output?: string | null
    status?: string | null
    at?: string
  }> = []
  for (const block of liveMessage.content) {
    if (block.type !== "tool_call") continue
    const resolvedOutput =
      block.info.raw_output_chunks.length > 0
        ? getJoinedChunks(block.info.raw_output_chunks)
        : (block.info.content ?? null)
    // Prefer ACP title (spawn_agent / TaskOutput / …) so native mapping
    // sees the platform tool identity before freeform name collapse.
    const title = block.info.title?.trim() || ""
    // Same per-info cache as the turn blocks. A title already names the call,
    // so the activity row does not parse the input again.
    const inferred = title ? "" : getToolName(block.info)
    activityToolInputs.push({
      toolCallId: block.info.tool_call_id,
      toolName: title || inferred,
      input: block.info.raw_input ?? null,
      output: resolvedOutput,
      status: block.info.status ?? null,
      at: timestamp,
    })
  }
  const delegationActivities = deriveNativeActivitiesFromToolCalls(
    activityToolInputs,
    options?.agentType ?? null
  )

  return keepUnchangedStreamingTurns(`${conversationId}:${liveMessage.id}`, {
    turns,
    inProgressToolCallIds,
    delegationActivities,
  })
}

/**
 * Build streaming turns with session agentType resolved from detail when the
 * caller does not pass an explicit hint.
 */
function buildStreamingTurnsForSession(
  session: ConversationRuntimeSession,
  liveMessage: LiveMessage,
  agentTypeOverride?: AgentType | null,
  attachAgentTranscripts = true
): BuiltStreamingTurns {
  const agentType =
    agentTypeOverride !== undefined
      ? agentTypeOverride
      : resolveSessionAgentType(session)
  return buildStreamingTurnsFromLiveMessage(
    session.conversationId,
    liveMessage,
    {
      agentType,
      attachAgentTranscripts,
    }
  )
}

/**
 * The last build of each live message (`<conversation>:<message id>`), so the
 * next one can hand back what did not change. A live message is rebuilt into
 * turns on every batch, yet nearly all of a long reply reads as it did the
 * batch before — only the round being written moves. Kept, its turns keep
 * their objects, and everything downstream that caches by identity (the turn
 * adapter, the merged reply, the activity model, the per-turn file changes)
 * keeps its work: a batch then costs what it changed, not the whole reply. A
 * few at a time — the messages streaming now.
 */
const lastStreamingBuilds = new Map<string, BuiltStreamingTurns>()
const LAST_STREAMING_BUILDS = 8

/** Retain only the message the runtime session is still streaming. */
function releaseInactiveStreamingBuilds(
  conversationId: number,
  liveMessageId: string | null
): void {
  const prefix = `${conversationId}:`
  const activeKey = liveMessageId === null ? null : `${prefix}${liveMessageId}`
  for (const key of lastStreamingBuilds.keys()) {
    if (key.startsWith(prefix) && key !== activeKey) {
      lastStreamingBuilds.delete(key)
    }
  }
}

/** Whether two values built from the same live content read the same: equal
 *  primitives, or plain objects and arrays of such, field by field. */
function sameBuiltValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null
  ) {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false
    }
    for (let i = 0; i < a.length; i++) {
      if (!sameBuiltValue(a[i], b[i])) return false
    }
    return true
  }
  const left = a as Record<string, unknown>
  const right = b as Record<string, unknown>
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  for (const key of keys) {
    if (!(key in right) || !sameBuiltValue(left[key], right[key])) return false
  }
  return true
}

function sameBuiltTurn(a: MessageTurn, b: MessageTurn): boolean {
  if (a.role !== b.role || a.timestamp !== b.timestamp) return false
  if (a.blocks.length !== b.blocks.length) return false
  for (let i = 0; i < a.blocks.length; i++) {
    if (!sameBuiltValue(a.blocks[i], b.blocks[i])) return false
  }
  return true
}

function keepUnchangedStreamingTurns(
  key: string,
  built: BuiltStreamingTurns
): BuiltStreamingTurns {
  const previous = lastStreamingBuilds.get(key)
  let kept = built
  if (previous) {
    const previousById = new Map(previous.turns.map((turn) => [turn.id, turn]))
    let unchanged = built.turns.length === previous.turns.length
    const turns = built.turns.map((turn, index) => {
      const before = previousById.get(turn.id)
      if (before && sameBuiltTurn(before, turn)) {
        if (previous.turns[index] !== before) unchanged = false
        return before
      }
      unchanged = false
      return turn
    })
    const before = previous.inProgressToolCallIds
    const now = built.inProgressToolCallIds
    let sameIds = before.size === now.size
    if (sameIds) {
      for (const id of now) {
        if (!before.has(id)) {
          sameIds = false
          break
        }
      }
    }
    kept = {
      ...built,
      turns: unchanged ? previous.turns : turns,
      inProgressToolCallIds: sameIds ? before : now,
    }
  }
  lastStreamingBuilds.delete(key)
  lastStreamingBuilds.set(key, kept)
  if (lastStreamingBuilds.size > LAST_STREAMING_BUILDS) {
    lastStreamingBuilds.delete(lastStreamingBuilds.keys().next().value!)
  }
  return kept
}

/** Metadata backfilled onto a local assistant turn by the post-turn reparse. */
export interface TurnMetadataPatch {
  index: number
  usage?: TurnUsage | null
  duration_ms?: number | null
  model?: string | null
  reasoning_effort?: string | null
  completed_at?: string | null
  tool_meta?: Array<{
    tool_use_id: string
    meta: Record<string, unknown> | null
  }>
  /** The id the PARSER gave this turn (`turn-3`). A turn produced in this
   *  session is named `live-<conversationId>-<liveMessageId>` and the backend
   *  has never heard of that id, so anything asking the backend to act on "this
   *  turn" — "fork from here" is the one today — has to send the parser's name
   *  instead. See `MessageTurn.source_turn_id`. */
  source_turn_id?: string | null
  /** Provider message identity copied from the same safely matched parse turn. */
  agent_message_id?: string | null
}

/** A failed round's closing line: a `system` turn of `turn_error` blocks. */
function isTurnErrorTurn(turn: MessageTurn): boolean {
  return (
    turn.role === "system" &&
    turn.blocks.length > 0 &&
    turn.blocks.every((block) => block.type === "turn_error")
  )
}

/**
 * Whether the parse holds the round that just ended — `parseEndsWithAssistant`
 * below. It does when its last turn is the reply. Agents write the prompt
 * before anything else of a round, so a trailing USER turn still means the
 * transcript is behind.
 *
 * It also does when it ends on a FAILED round's line (written as that round's
 * last record) — but only if the round that just ended here failed too.
 * Otherwise the line is an EARLIER round's: the transcript has not reached
 * this client's newest round at all, and a parser split of the failed reply
 * could cancel the deficit `offset` would show, naming the newest reply after
 * the failed one.
 */
export function parseHoldsTheLatestRound(
  parsedTurns: MessageTurn[],
  localTurns: MessageTurn[]
): boolean {
  const last = parsedTurns[parsedTurns.length - 1]
  if (!last) return false
  if (last.role === "assistant") return true
  const newestLocal = localTurns[localTurns.length - 1]
  return (
    isTurnErrorTurn(last) &&
    newestLocal !== undefined &&
    isTurnErrorTurn(newestLocal)
  )
}

/**
 * The assistant turns of each ROUND of `turns`, as positions into `turns`.
 *
 * A round is what one user turn set off: every assistant turn after it, up to
 * the next user turn. Round 0 holds the assistant turns before the first user
 * turn — empty for an owner's batch, which opens on the prompt the user sent,
 * and the whole reply where that prompt is not on this side (a viewer whose
 * echo deduped against `detail`, the sub-agent adopt path). Empty rounds are
 * kept, so there is always one round per user turn plus one, and two sequences
 * can be paired round by round.
 *
 * A `system` turn — a failed round's closing line — belongs to the round it
 * closes and opens none.
 */
function assistantTurnRounds(turns: readonly MessageTurn[]): number[][] {
  const rounds: number[][] = [[]]
  turns.forEach((turn, index) => {
    if (turn.role === "user") rounds.push([])
    else if (turn.role === "assistant") rounds[rounds.length - 1].push(index)
  })
  return rounds
}

/**
 * Where the parse leaves its first `count` assistant turns behind: the
 * position right after the `count`-th one. `turns.length` when the parse holds
 * fewer, so a detail/parse count skew (e.g. a transient in-flight partial in
 * `detail`) leaves nothing to align instead of slicing in the wrong place.
 */
function positionPastAssistantTurns(
  turns: readonly MessageTurn[],
  count: number
): number {
  if (count <= 0) return 0
  let seen = 0
  for (let i = 0; i < turns.length; i++) {
    if (turns[i].role === "assistant" && ++seen === count) return i + 1
  }
  return turns.length
}

type TurnStatsPatch = Pick<
  TurnMetadataPatch,
  | "usage"
  | "duration_ms"
  | "model"
  | "completed_at"
  | "reasoning_effort"
  | "agent_message_id"
>

/**
 * Spread one round's parsed sub-turns over the same round's local assistant
 * turns, keyed by local position into `out`.
 *
 * The live stream and the parser split a reply into sub-turns by different
 * rules, so their counts rarely agree. Tail-align: the parse's last sub-turn
 * lands on the round's last local turn, and a leading surplus (the parser split
 * the reply finer) is summed into the round's FIRST local turn, so the round's
 * local turns add up to the reply's parsed total — what the merged reply header
 * shows, and what a fresh reload renders. A deficit (the live stream split the
 * reply finer, or the parse holds only part of it so far) head-aligns: parsed
 * sub-turns land on the earliest local turns and the rest stay unpatched for
 * the caller's retry. Nothing ever crosses into a neighbouring round.
 */
function alignRoundStats(
  localRound: readonly number[],
  parsedRound: readonly MessageTurn[],
  out: Map<number, TurnStatsPatch>
): void {
  const offset = parsedRound.length - localRound.length
  for (let i = 0; i < localRound.length; i++) {
    const parsedIdx = Math.max(offset, 0) + i
    if (parsedIdx >= parsedRound.length) return
    const matched = parsedRound[parsedIdx]
    let usage = matched.usage
    let duration = matched.duration_ms
    let model = matched.model
    let reasoning = matched.reasoning_effort
    // Roll the leading surplus into the round's first local turn. Only usage,
    // duration and model aggregate: the rolled-in sub-turns all precede the
    // matched one, so its completion time is already the latest.
    for (let j = 0; i === 0 && j < offset; j++) {
      const extra = parsedRound[j]
      if (extra.usage) {
        usage = usage
          ? {
              input_tokens: usage.input_tokens + extra.usage.input_tokens,
              output_tokens: usage.output_tokens + extra.usage.output_tokens,
              cache_creation_input_tokens:
                usage.cache_creation_input_tokens +
                extra.usage.cache_creation_input_tokens,
              cache_read_input_tokens:
                usage.cache_read_input_tokens +
                extra.usage.cache_read_input_tokens,
            }
          : { ...extra.usage }
      }
      if (typeof extra.duration_ms === "number") {
        duration = (duration ?? 0) + extra.duration_ms
      }
      if (!model && extra.model) model = extra.model
      // Same first-hit fallback as model: the aligned sub-turn often carries
      // the reply's model with no effort of its own, and the effort was
      // recorded on an earlier folded sub-turn.
      if (!reasoning && extra.reasoning_effort) {
        reasoning = extra.reasoning_effort
      }
    }
    out.set(localRound[i], {
      usage,
      duration_ms: duration,
      model,
      completed_at: matched.completed_at,
      reasoning_effort: reasoning,
      agent_message_id: matched.agent_message_id,
    })
  }
}

/**
 * Align a fresh parse onto this session's completed local turns and emit the
 * metadata (usage / duration / model / completed_at, and the parser's name for
 * the turn) to backfill onto each local assistant turn.
 *
 * History first. `localTurns` holds ONLY turns completed in the current
 * session; persisted history lives in `detail`. The fresh parse returns history
 * + this session's turns in order, so this session's turns are the parse past
 * its first `persistedAssistantCount` assistant turns — hence the slice before
 * anything is aligned. Folding the FULL parse instead — the original bug —
 * summed every historical turn's duration/usage into the first reply after
 * resuming a conversation; because {@link conversationRuntimeReducer}'s
 * PATCH_TURN_METADATA is first-write-wins, that wrong value then stuck until a
 * full reload cleared localTurns and rendered each parsed turn directly.
 *
 * The stats then align ROUND by round (`assistantTurnRounds`), each round
 * spread by `alignRoundStats`. A reply is several sub-turns on both sides,
 * split by different rules, and only a user turn says where one reply ends and
 * the next begins. Aligning the session's sub-turns as one flat list instead
 * rolled every surplus into the session's FIRST reply: right while a tab had
 * produced one reply, but each later reply in a tab left open got only its
 * last few parsed sub-turns — as many as the live stream had split it into —
 * so an 87-minute Claude reply came out as its final seconds.
 *
 * Where the rounds pair up from depends on what the parse is known to start
 * with (`parseOpensAtBatch`). From the START when it opens where `localTurns`
 * does: a parse that has not caught up with the newest round leaves that round
 * unpatched for the caller's retry rather than handing it an earlier reply's
 * stats, which first-write-wins would lock in, and rounds the parse holds
 * beyond the tab's are simply not this batch's yet; a round of the tab's the
 * agent never wrote down pairs with nothing (`pairRoundsFromStart`). From the
 * END when the
 * parse may hold more at its front and holds more rounds than the tab: the
 * sub-agent adopt path's reply has no prompt on this side while the parse is
 * the child's whole transcript, so the parse's leading rounds fold into local
 * round 0, as the flat alignment always did for it; where local round 0 is
 * empty (a batch that opens on the user's prompt) they belong to no local
 * reply and are dropped.
 *
 * `persistedAssistantCount` is the caller's send-time history baseline (see the
 * session's `historyAssistantBaseline`), so it is immune to a mid-stream detail
 * refetch folding this session's own partial into `detail`. `0` treats the
 * whole parse as this session's — a parse already cut at the batch boundary,
 * and the sub-agent adopt path.
 */
export function computeTurnMetadataPatches(params: {
  /** This session's completed turns (`localTurns`), every role. */
  localTurns: readonly MessageTurn[]
  /** The fresh parse, every role: the full transcript, or the window that
   *  opens at the batch boundary. */
  parsedTurns: readonly MessageTurn[]
  persistedAssistantCount: number
  /**
   * Whether `parsedTurns`, past the history above, opens exactly where
   * `localTurns` does: the windowed response, or a full parse cut at the
   * batch boundary. Rounds then pair from the START, which is right however
   * far the transcript is behind or ahead — a prompt this tab has not taken
   * in yet (another client's, say) only adds rounds at the end. Otherwise the
   * parse may still hold earlier rounds at its front (the sub-agent adopt
   * path, history that was never loaded) and rounds pair from the END.
   */
  parseOpensAtBatch: boolean
  /**
   * Whether the LAST turn of the parse (any role) is an assistant turn — i.e.
   * the reply that just completed has reached disk — or the line closing the
   * failed round that just ended (see `parseHoldsTheLatestRound`). Agents
   * append the user prompt before the reply, so a trailing USER turn is the
   * transcript telling us it is still behind. Only the names consult this; a
   * stats round the parse does not hold yet simply stays unpatched.
   */
  parseEndsWithAssistant: boolean
}): TurnMetadataPatch[] {
  const { localTurns } = params
  const sessionTurns = params.parsedTurns.slice(
    positionPastAssistantTurns(
      params.parsedTurns,
      params.persistedAssistantCount
    )
  )

  const localRounds = assistantTurnRounds(localTurns)
  const parsedRoundIndices = assistantTurnRounds(sessionTurns)
  const parsedRounds = parsedRoundIndices.map((round) =>
    round.map((index) => sessionTurns[index])
  )
  const surplus = parsedRounds.length - localRounds.length
  const fromEnd = !params.parseOpensAtBatch && surplus > 0
  const pairing = fromEnd
    ? null
    : pairRoundsFromStart(localTurns, sessionTurns, params.parseOpensAtBatch)

  const stats = new Map<number, TurnStatsPatch>()
  localRounds.forEach((localRound, r) => {
    let parsedRound: readonly MessageTurn[]
    if (pairing === null) {
      parsedRound =
        r === 0
          ? parsedRounds.slice(0, surplus + 1).flat()
          : parsedRounds[r + surplus]
    } else {
      const p = pairing.parsedRoundOf[r]
      parsedRound = p < 0 ? [] : (parsedRounds[p] ?? [])
    }
    alignRoundStats(localRound, parsedRound, stats)
  })

  // The parser's name for each turn. Naming a turn is a POSITION claim — a
  // fork from it keeps everything up to and including that record — so a name
  // is placed only where the pairing says which reply it is AND the record
  // says the reply is whole:
  //
  // 1. The rounds pair up for certain (`pairing.proven`, see
  //    `pairRoundsFromStart`). A pairing that had to guess (from the end, or
  //    around a repeated prompt) names nothing.
  // 2. The parsed round is CLOSED: a later prompt follows it in the
  //    transcript (agents write a round's records before the next prompt).
  //    Names are first-write-wins, so nothing weaker will do: a transcript
  //    that merely ends on a reply may hold only part of it. The round the
  //    tab ended on is the thread's tail, where an unnamed reply forks at the
  //    right place anyway; the next round's sync names it. So is a reply
  //    followed only by rounds the agent never wrote down (a command it
  //    answered itself): it is named once a prompt the agent records follows.
  //
  // The live stream and the parser split a reply into sub-turns by different
  // rules, so their counts rarely agree, and requiring them to (as this once
  // did) left a tab's replies unnamed for good: "fork from here" greyed out
  // and "edit" missing until the conversation was reopened. A name is needed
  // only where the thread offers a fork: the last turn of each run of a
  // reply's turns (the thread merges a run into one message), not counting a
  // compaction record that ends it (drawn as a divider of its own). It takes
  // the last such record of the same run on disk — where a reopened
  // conversation forks from that message. Runs are what a failed attempt's
  // line splits a round into; where the two sides hold different numbers of
  // runs, only the round's last run is named.
  const patches: TurnMetadataPatch[] = []
  const names = new Map<number, string>()
  const userNames: { index: number; parsed: MessageTurn }[] = []
  if (pairing?.proven) {
    const localUsers = turnsOfRole(localTurns, "user")
    const parsedUsers = turnsOfRole(sessionTurns, "user")
    const localRuns = replyRunsPerRound(localTurns)
    const parsedRuns = replyRunsPerRound(sessionTurns)
    const lastParsedRound = parsedRounds.length - 1
    localRounds.forEach((_, r) => {
      const p = pairing.parsedRoundOf[r]
      if (p < 0) return
      // Agents write a round's records before the next prompt, so a parsed
      // prompt after this round is what proves the round whole on disk.
      const closed = p < lastParsedRound
      if (closed) {
        const ours = localRuns[r] ?? []
        const theirs = parsedRuns[p] ?? []
        const pairs: [number[], number[]][] =
          ours.length === theirs.length
            ? ours.map((run, i) => [run, theirs[i]])
            : ours.length > 0 && theirs.length > 0
              ? [[ours[ours.length - 1], theirs[theirs.length - 1]]]
              : []
        for (const [localRun, parsedRun] of pairs) {
          const at = lastForkablePosition(localTurns, localRun)
          const to = lastForkablePosition(sessionTurns, parsedRun)
          if (at !== null && to !== null) names.set(at, sessionTurns[to].id)
        }
      }
      // A user turn's agent id is what "edit and resend" cuts the agent's
      // session at, so a wrong one cuts the conversation somewhere the user
      // did not point: placed only on a parse cut at the batch, on a prompt
      // that paired by its very text, once its reply is on disk.
      if (r === 0 || !params.parseOpensAtBatch || !pairing.byText[r]) return
      const replyOnDisk =
        closed || (p === lastParsedRound && params.parseEndsWithAssistant)
      const localUser = localUsers[r - 1]
      const parsedUser = parsedUsers[p - 1]
      if (replyOnDisk && localUser !== undefined && parsedUser !== undefined) {
        userNames.push({ index: localUser, parsed: sessionTurns[parsedUser] })
      }
    })
  }

  localTurns.forEach((turn, index) => {
    if (turn.role !== "assistant") return
    const turnStats = stats.get(index)
    const sourceTurnId = names.get(index)
    // `source_turn_id` counts as something worth emitting on its own: a turn
    // the parser recorded with no stats at all (a plain codex reply carries no
    // per-turn usage) still needs its name, or "fork from here" on it stays
    // greyed out.
    if (
      !turnStats?.usage &&
      !turnStats?.duration_ms &&
      !turnStats?.model &&
      !turnStats?.completed_at &&
      !turnStats?.reasoning_effort &&
      !turnStats?.agent_message_id &&
      !sourceTurnId
    ) {
      return
    }
    patches.push({
      index,
      usage: turnStats?.usage,
      duration_ms: turnStats?.duration_ms,
      model: turnStats?.model,
      reasoning_effort: turnStats?.reasoning_effort,
      completed_at: turnStats?.completed_at,
      source_turn_id: sourceTurnId,
      agent_message_id: turnStats?.agent_message_id,
    })
  })

  for (const { index, parsed } of userNames) {
    if (!parsed.agent_message_id) continue
    patches.push({
      index,
      source_turn_id: parsed.id,
      agent_message_id: parsed.agent_message_id,
    })
  }

  return patches
}

function turnsOfRole(
  turns: readonly MessageTurn[],
  role: MessageTurn["role"]
): number[] {
  const out: number[] = []
  turns.forEach((turn, index) => {
    if (turn.role === role) out.push(index)
  })
  return out
}

/**
 * Each round's runs of reply turns, as positions into `turns`: rounds as
 * `assistantTurnRounds` cuts them, each split again where a failed attempt's
 * line (a `system` turn) sits between its replies. Empty runs are left out.
 */
function replyRunsPerRound(turns: readonly MessageTurn[]): number[][][] {
  const rounds: number[][][] = [[[]]]
  turns.forEach((turn, index) => {
    const round = rounds[rounds.length - 1]
    if (turn.role === "user") rounds.push([[]])
    else if (turn.role === "system") round.push([])
    else if (turn.role === "assistant") round[round.length - 1].push(index)
  })
  return rounds.map((round) => round.filter((run) => run.length > 0))
}

/** A reply turn that is nothing but a context compaction, which the thread
 *  draws as a divider of its own when it ends a run (`hoistedCompaction`). */
function isCompactionOnlyTurn(turn: MessageTurn): boolean {
  let compaction = false
  for (const block of turn.blocks) {
    if (block.type === "text" && block.text.trim().length === 0) continue
    if (block.type === "tool_result") continue
    if (
      block.type !== "tool_use" ||
      compaction ||
      !isContextCompactionMeta(block.meta)
    ) {
      return false
    }
    compaction = true
  }
  return compaction
}

/** The run's last turn the thread offers a fork from: its last turn, passing
 *  over compaction-only turns that end it. `null` when it is only those. */
function lastForkablePosition(
  turns: readonly MessageTurn[],
  run: readonly number[]
): number | null {
  for (let i = run.length - 1; i >= 0; i--) {
    if (!isCompactionOnlyTurn(turns[run[i]])) return run[i]
  }
  return null
}

/** How many failed-round lines each round of `turns` holds, round by round
 *  as `assistantTurnRounds` counts them. */
function systemTurnsPerRound(turns: readonly MessageTurn[]): number[] {
  const counts = [0]
  for (const turn of turns) {
    if (turn.role === "user") counts.push(0)
    else if (turn.role === "system") counts[counts.length - 1] += 1
  }
  return counts
}

/**
 * Which parsed round each local round is, pairing from the START, for a
 * parse that holds no extra rounds at its front.
 *
 * Prompts of the same text anchor the pairing, as many as can pair in order
 * (a longest common subsequence). The prompts left over between anchors are
 * ones the parser records in other words (an image-only prompt, say), or ones
 * one side has no record of: a command the agent answered itself and never
 * wrote down (Antigravity's `/usage`, Kiro's text commands), a prompt the
 * transcript has not reached yet, another client's. They pair by position
 * only where position can tell: between two anchors when both sides hold as
 * many; before the first anchor or after the last only one to one (more on
 * each side, and an unwritten command beside another client's prompt reads
 * the same as two reworded prompts); and, with no anchor at all, when both
 * sides hold as many — every prompt reworded, as rounds always paired before
 * there was text to go by. Leftovers before the first anchor pair only when
 * the parse is known to open at the batch (`opensAtBatch`): otherwise history
 * it still holds could stand in for them. A round that pairs with nothing
 * takes no reply's stats.
 *
 * A repeated text with a copy that is not an anchor, on either side, makes the
 * whole pairing a guess — codex drops a prompt repeated within two minutes,
 * so which copy is on disk no text says — and then only the anchors pair, and
 * nothing is `proven`.
 *
 * `proven`: the pairing says which reply is which for certain — no such
 * repeat, and each pair holds as many failed-attempt lines on both sides.
 * Names need it; stats do not. `byText`: per local round, whether it paired
 * on its prompt's very text, which a user turn's rewind point needs on top.
 */
function pairRoundsFromStart(
  localTurns: readonly MessageTurn[],
  sessionTurns: readonly MessageTurn[],
  opensAtBatch: boolean
): { parsedRoundOf: number[]; byText: boolean[]; proven: boolean } {
  const local = turnsOfRole(localTurns, "user").map((index) =>
    userTurnText(localTurns[index])
  )
  const parsed = turnsOfRole(sessionTurns, "user").map((index) =>
    userTurnText(sessionTurns[index])
  )
  const n = local.length
  const m = parsed.length
  // lcs[i][j]: how many prompts of local[i..] and parsed[j..] pair by text.
  const lcs: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0)
  )
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] =
        local[i] === parsed[j]
          ? lcs[i + 1][j + 1] + 1
          : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  const anchors: [number, number][] = []
  for (let i = 0, j = 0; i < n && j < m; ) {
    if (local[i] === parsed[j] && lcs[i][j] === lcs[i + 1][j + 1] + 1) {
      anchors.push([i, j])
      i += 1
      j += 1
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      i += 1
    } else {
      j += 1
    }
  }

  // A repeated text pairs for certain only when every copy of it, on both
  // sides, is an anchor.
  const anchoredLocal = new Set(anchors.map(([i]) => i))
  const anchoredParsed = new Set(anchors.map(([, j]) => j))
  const repeated = (texts: readonly string[], text: string) =>
    texts.indexOf(text) !== texts.lastIndexOf(text)
  const unanchoredRepeat = (
    texts: readonly string[],
    anchored: ReadonlySet<number>
  ) =>
    texts.some(
      (text, k) =>
        !anchored.has(k) && (repeated(local, text) || repeated(parsed, text))
    )
  const repeatsDisagree =
    unanchoredRepeat(local, anchoredLocal) ||
    unanchoredRepeat(parsed, anchoredParsed)

  // Prompt k of the tab is local round k + 1; the same for the parse.
  const parsedRoundOf = new Array<number>(n + 1).fill(-1)
  const byText = new Array<boolean>(n + 1).fill(false)
  parsedRoundOf[0] = 0
  let prevI = -1
  let prevJ = -1
  for (const [ai, aj] of [...anchors, [n, m] as [number, number]]) {
    const gap = ai - prevI - 1
    const leading = prevI < 0 && prevJ < 0
    const trailing = ai === n && aj === m
    const fills =
      !repeatsDisagree &&
      gap > 0 &&
      gap === aj - prevJ - 1 &&
      (!leading || opensAtBatch) &&
      (anchors.length === 0 || (!leading && !trailing) || gap === 1)
    if (fills) {
      for (let k = 1; k <= gap; k++) {
        parsedRoundOf[prevI + k + 1] = prevJ + k + 1
      }
    }
    if (ai < n) {
      parsedRoundOf[ai + 1] = aj + 1
      byText[ai + 1] = true
    }
    prevI = ai
    prevJ = aj
  }

  const localSystems = systemTurnsPerRound(localTurns)
  const parsedSystems = systemTurnsPerRound(sessionTurns)
  const proven =
    !repeatsDisagree &&
    parsedRoundOf.every((p, r) => p < 0 || localSystems[r] === parsedSystems[p])
  return { parsedRoundOf, byText, proven }
}

/** A user turn's text as the rewind compares it (`user_turn_text` in
 *  `crate::acp::rewind`): its text blocks joined, whitespace runs collapsed. */
export function userTurnText(turn: MessageTurn): string {
  return turn.blocks
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ")
}

function rebuildExternalIdIndex(
  sessions: Map<number, ConversationRuntimeSession>,
  previous: Map<string, number>
): Map<string, number> {
  const candidates = new Map<string, ConversationRuntimeSession[]>()
  for (const session of sessions.values()) {
    if (!session.externalId) continue
    const entries = candidates.get(session.externalId) ?? []
    entries.push(session)
    candidates.set(session.externalId, entries)
  }

  const rank = (session: ConversationRuntimeSession): number => {
    const persistedId = session.dbConversationId ?? session.conversationId
    if (session.conversationId > 0 && session.conversationId === persistedId) {
      return 0
    }
    if (session.conversationId > 0) return 1
    return persistedId > 0 ? 2 : 3
  }

  const next = new Map<string, number>()
  for (const [externalId, entries] of candidates) {
    const previousId = previous.get(externalId)
    let selected = entries.find(
      (session) => session.conversationId === previousId
    )
    for (const candidate of entries) {
      if (
        !selected ||
        rank(candidate) < rank(selected) ||
        (rank(candidate) === rank(selected) &&
          previousId == null &&
          candidate.conversationId < selected.conversationId)
      ) {
        selected = candidate
      }
    }
    if (selected) next.set(externalId, selected.conversationId)
  }
  return next
}

function updateSessionInState(
  state: ConversationRuntimeState,
  conversationId: number,
  updater: (current: ConversationRuntimeSession) => ConversationRuntimeSession
): ConversationRuntimeState {
  const current =
    state.byConversationId.get(conversationId) ??
    createEmptySession(conversationId)
  const nextSession = updater(current)
  const nextByConversationId = new Map(state.byConversationId)
  nextByConversationId.set(conversationId, nextSession)
  return { ...state, byConversationId: nextByConversationId }
}

/**
 * Stable content signature for a USER turn. The same prompt surfaces under two
 * unrelated id namespaces: a cross-client viewer's synthesized turn uses the
 * broadcast `message_id`, while the SAME prompt, once the agent has written it
 * to its JSONL transcript, comes back from the parser (in `detail.turns`) under
 * a parser-assigned id. Id-based dedup therefore can't recognize the two as one
 * message — only content can. Ids and timestamps are deliberately excluded.
 * The encoding is structurally unambiguous (JSON, so block boundaries can't
 * collide) and compares FULL payload — text verbatim and full image data — so a
 * genuinely different prompt is never mistaken for a match. That matters because
 * a match SUPPRESSES a visible user turn (see `APPEND_VIEWER_USER_TURN`), and it
 * runs only on the rare cross-client viewer append, so comparing full data is
 * fine. Unknown block types are serialized whole rather than collapsed to their
 * tag, so no distinguishing content is silently dropped.
 */
function userTurnContentKey(turn: MessageTurn): string {
  return JSON.stringify(
    turn.blocks.map((b) => {
      switch (b.type) {
        case "text":
          return { t: b.text }
        case "image":
          return { i: b.mime_type, d: b.data }
        default:
          return b
      }
    })
  )
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

function collectToolMetaPatches(
  localTurn: MessageTurn,
  parsedTurns: MessageTurn[]
): Array<{ tool_use_id: string; meta: Record<string, unknown> | null }> {
  const localToolUseIds = new Set<string>()
  for (const block of localTurn.blocks) {
    if (block.type === "tool_use" && block.tool_use_id) {
      localToolUseIds.add(block.tool_use_id)
    }
  }
  if (localToolUseIds.size === 0) return []

  const byId = new Map<string, Record<string, unknown> | null>()
  for (const turn of parsedTurns) {
    for (const block of turn.blocks) {
      if (
        block.type === "tool_use" &&
        block.tool_use_id &&
        localToolUseIds.has(block.tool_use_id) &&
        block.meta !== undefined
      ) {
        byId.set(block.tool_use_id, block.meta ?? null)
      }
    }
  }

  const patches: Array<{
    tool_use_id: string
    meta: Record<string, unknown> | null
  }> = []
  for (const block of localTurn.blocks) {
    if (
      block.type === "tool_use" &&
      block.tool_use_id &&
      byId.has(block.tool_use_id)
    ) {
      const parsedMeta = byId.get(block.tool_use_id) ?? null
      if (!sameJsonValue(block.meta ?? null, parsedMeta)) {
        patches.push({ tool_use_id: block.tool_use_id, meta: parsedMeta })
      }
    }
  }
  return patches
}

function sameInstanceIds(
  a: readonly InstanceId[],
  b: readonly InstanceId[]
): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i])
}

/**
 * `session` with the extension traces of prompt `messageId` recorded; the
 * very same object when they add nothing (so an echo repeated changes
 * nothing).
 */
function withPromptMarks(
  session: ConversationRuntimeSession,
  messageId: string,
  marks: ViewerUserTurnMarks | undefined
): ConversationRuntimeSession {
  if (!marks) return session
  let next = session
  const sentBy = marks.sentBy
  if (sentBy && session.promptSenders?.get(messageId) !== sentBy) {
    const senders = new Map<string, InstanceId>(session.promptSenders ?? [])
    senders.set(messageId, sentBy)
    next = { ...next, promptSenders: senders }
  }
  const rewrite = marks.rewrite
  if (rewrite) {
    if (session.promptSendIds?.get(messageId) !== rewrite.sendId) {
      const sendIds = new Map<string, string>(session.promptSendIds ?? [])
      sendIds.set(messageId, rewrite.sendId)
      next = { ...next, promptSendIds: sendIds }
    }
    const known = session.promptRewrites?.get(rewrite.sendId)
    if (!known || !sameInstanceIds(known.extensions, rewrite.extensions)) {
      const rewrites = new Map<string, PromptRewriteRecord>(
        session.promptRewrites ?? []
      )
      rewrites.set(rewrite.sendId, {
        ...known,
        extensions: rewrite.extensions,
      })
      next = { ...next, promptRewrites: rewrites }
    }
  }
  return next
}

/**
 * Show `blocks` (a rewritten prompt's approved display copy) in place of the
 * live copy of user turn `id` (plan deltas D46). Only the turns this client
 * holds in memory: a persisted turn already is what the agent got. The very
 * same object when nothing differs.
 */
function withRewrittenUserTurn(
  session: ConversationRuntimeSession,
  id: string,
  blocks: ContentBlock[]
): ConversationRuntimeSession {
  const key = userTurnContentKey({ id, role: "user", blocks, timestamp: "" })
  const swap = (turns: MessageTurn[]): MessageTurn[] => {
    let changed = false
    const next = turns.map((turn) => {
      if (turn.id !== id || turn.role !== "user") return turn
      if (userTurnContentKey(turn) === key) return turn
      changed = true
      return { ...turn, blocks }
    })
    return changed ? next : turns
  }
  const optimisticTurns = swap(session.optimisticTurns)
  const localTurns = swap(session.localTurns)
  if (
    optimisticTurns === session.optimisticTurns &&
    localTurns === session.localTurns
  ) {
    return session
  }
  return { ...session, optimisticTurns, localTurns }
}

/** What the copies of the user turn `turnId` held by a runtime session say
 *  about extensions. The same turn can be held twice — the persisted copy
 *  the timeline shows and a same-id optimistic one — and only the persisted
 *  copy carries what the history kept (its send id, appended text), so each
 *  field comes from the first copy that has it, persisted first. */
export function userTurnExtensionFieldsOf(
  session:
    | Pick<
        ConversationRuntimeSession,
        "detail" | "localTurns" | "optimisticTurns"
      >
    | null
    | undefined,
  turnId: string
): {
  sendId: string | null
  appended: MessageTurn["extension_appended"]
} {
  if (!session) return { sendId: null, appended: undefined }
  const isIt = (turn: MessageTurn) => turn.id === turnId && turn.role === "user"
  const copies = [
    session.detail?.turns.find(isIt),
    session.localTurns.find(isIt),
    session.optimisticTurns.find(isIt),
  ]
  let sendId: string | null = null
  let appended: MessageTurn["extension_appended"] = undefined
  for (const turn of copies) {
    if (!turn) continue
    sendId ??= turn.send_id ?? null
    if (!appended?.length && turn.extension_appended?.length) {
      appended = turn.extension_appended
    }
  }
  return { sendId, appended }
}

/**
 * The extension traces of a user turn: the extension that sent it (live
 * only), and the extensions that rewrote it — by the send id the reloaded
 * turn carries, else by the one its live echo named. A rewrite whose
 * extensions are not known (an original Codeg cannot find) shows no mark.
 * `null` when there is nothing to show.
 */
export function promptExtensionMarkOf(
  session:
    | Pick<
        ConversationRuntimeSession,
        "promptSenders" | "promptSendIds" | "promptRewrites"
      >
    | null
    | undefined,
  turn: Pick<MessageTurn, "id" | "send_id">
): PromptExtensionMark | null {
  if (!session) return null
  const sentBy = session.promptSenders?.get(turn.id) ?? null
  const sendId = turn.send_id ?? session.promptSendIds?.get(turn.id) ?? null
  const record = sendId ? session.promptRewrites?.get(sendId) : undefined
  const rewrittenBy =
    record && record.extensions.length > 0 ? record.extensions : null
  if (!sentBy && !rewrittenBy) return null
  return {
    sentBy,
    rewrittenBy,
    sendId: rewrittenBy ? sendId : null,
    original: rewrittenBy ? record?.original : undefined,
  }
}

/**
 * The same key for a mid-turn steered message, whose persisted copy is a user
 * turn carrying exactly what was sent (see `suppressPersistedSteeredPrompts`).
 *
 * Keyed on `blocks` whenever the steer carried them, because that is what the
 * agent wrote to its transcript: keying an image-bearing steer on its text
 * alone could never match the persisted copy (whose key folds in the full image
 * data), so the suppression would silently stop working for exactly the
 * messages it was added to handle. `text` remains the key for a text-only
 * steer, which is the shape that has always come through here.
 */
function steeredContentKey(
  text: string,
  blocks?: ContentBlock[] | null
): string {
  return userTurnContentKey({
    id: "",
    role: "user",
    blocks: blocks?.length ? blocks : [{ type: "text", text }],
    timestamp: "",
  })
}

/**
 * Rewrite the launching tool call's `[[codeg-background-task]]` marker in a turn
 * list so the sub-agent row flips from "running in background" to its
 * completed/result form — the same marker shape the disk parser
 * (`apply_background_lifecycle`) produces, so live and cold-open render
 * identically. Locates the `tool_result` block by `toolUseId` (how the adapter's
 * `buildToolResultMap` pairs the card).
 *
 * Returns `matched` (a block with this `toolUseId` exists here) SEPARATELY from
 * `changed` (its `output_preview` was actually rewritten). The distinction is
 * load-bearing: a settlement whose card is already showing exactly this result
 * is `matched` but not `changed` — callers must treat it as handled (NOT queue
 * it), or an idempotent re-settle would be buffered and later re-applied over a
 * newer result. `turns` keeps its original reference when nothing changed.
 *
 * Only a sub-agent's launch card is rewritten: one still showing its launch ack,
 * or the marker a cold parse or an earlier settlement left there — the same
 * calls the sub-agent row reads a lifecycle from. A background shell's
 * notification names the `Bash` call that started it as well, so its
 * settlement matches that command card, which shows the command and its launch
 * notice rather than a lifecycle: it is `matched` (handled, never queued) and
 * left as it is, as the cold parse leaves it.
 */
function applyBackgroundSettlementToTurns(
  turns: MessageTurn[],
  settlement: PendingBackgroundSettlement
): { turns: MessageTurn[]; matched: boolean; changed: boolean } {
  // Same payload, key order included, as the detail parse writes
  // (`apply_background_lifecycle`): `interim` only when set.
  const marker =
    BACKGROUND_TASK_MARKER +
    JSON.stringify({
      task_id: settlement.taskId,
      status: settlement.status,
      summary: settlement.summary,
      result: settlement.result,
      ...(settlement.interim ? { interim: true } : {}),
    })
  let matched = false
  let changed = false
  const nextTurns = turns.map((turn) => {
    let turnChanged = false
    const nextBlocks = turn.blocks.map((block) => {
      if (
        block.type === "tool_result" &&
        block.tool_use_id === settlement.toolUseId
      ) {
        matched = true
        const isLaunchCard =
          isAsyncLaunchAckText(block.output_preview) ||
          parseBackgroundTaskMarker(block.output_preview) !== null
        if (isLaunchCard && block.output_preview !== marker) {
          turnChanged = true
          changed = true
          return { ...block, output_preview: marker }
        }
      }
      return block
    })
    return turnChanged ? { ...turn, blocks: nextBlocks } : turn
  })
  return { turns: changed ? nextTurns : turns, matched, changed }
}

function applyBackgroundSettlementToOverlay(
  entries: readonly BackgroundOverlayEntry[],
  settlement: PendingBackgroundSettlement
): {
  entries: BackgroundOverlayEntry[]
  matched: boolean
  changed: boolean
} {
  const settled = applyBackgroundSettlementToTurns(
    entries.map((entry) => entry.turn),
    settlement
  )
  if (!settled.changed) {
    return {
      entries: entries.slice(),
      matched: settled.matched,
      changed: false,
    }
  }
  return {
    entries: entries.map((entry, index) =>
      entry.turn === settled.turns[index]
        ? entry
        : { ...entry, turn: settled.turns[index]! }
    ),
    matched: settled.matched,
    changed: true,
  }
}

/**
 * Merge a background sub-agent's progress `meta` into its launch card's
 * `tool_use` block (`APPLY_BACKGROUND_TASK_PROGRESS`). Keys the tick carries
 * replace the card's; every other key (`x.ai/tool`, …) stays. `turns` keeps its
 * original reference when no block matched.
 */
function applyBackgroundProgressToTurns(
  turns: MessageTurn[],
  toolUseId: string,
  meta: Record<string, unknown>
): { turns: MessageTurn[]; changed: boolean } {
  let changed = false
  const nextTurns = turns.map((turn) => {
    let turnChanged = false
    const nextBlocks = turn.blocks.map((block) => {
      if (block.type !== "tool_use" || block.tool_use_id !== toolUseId) {
        return block
      }
      turnChanged = true
      changed = true
      return { ...block, meta: { ...(block.meta ?? {}), ...meta } }
    })
    return turnChanged ? { ...turn, blocks: nextBlocks } : turn
  })
  return { turns: changed ? nextTurns : turns, changed }
}

type ToolUseBlock = Extract<ContentBlock, { type: "tool_use" }>
type ToolResultBlock = Extract<ContentBlock, { type: "tool_result" }>

/**
 * Settle a promoted turn's cards from the reports the agent sent after the turn
 * ended. `reports.message` is the turn's message with those reports folded in
 * (`ConnectionState.cancelledTurn`), so rebuilding it the way `COMPLETE_TURN`
 * promotes a message yields every card exactly as the turn would have shown it
 * had the reports landed inside it — a sub-agent's card with its child calls'
 * outcomes included. The card of each call the turn left open
 * (`reports.openCalls`) takes its rebuilt `tool_use` and `tool_result`, again
 * on every later application, so a sub-agent card that settled first still
 * takes its child's closing. Any other card is never revised: a call that
 * settled inside the turn, such as an async sub-agent's launch, keeps what was
 * written on its card since (the lifecycle marker `RESOLVE_BACKGROUND_TASK`
 * writes). Returns `turns` itself when nothing changed.
 */
export function applyLateToolCallReports(
  conversationId: number,
  turns: MessageTurn[],
  reports: CancelledTurnReports
): MessageTurn[] {
  const rebuilt = new Map<
    string,
    { use: ToolUseBlock; result: ToolResultBlock | undefined }
  >()
  for (const turn of buildStreamingTurnsFromLiveMessage(
    conversationId,
    reports.message
  ).turns) {
    for (const block of turn.blocks) {
      if (block.type !== "tool_use" || !block.tool_use_id) continue
      const id = block.tool_use_id
      if (!reports.openCalls.has(id)) continue
      rebuilt.set(id, {
        use: block,
        result: turn.blocks.find(
          (b): b is ToolResultBlock =>
            b.type === "tool_result" && b.tool_use_id === id
        ),
      })
    }
  }
  if (rebuilt.size === 0) return turns

  let changed = false
  const nextTurns = turns.map((turn) => {
    let blocks: MessageTurn["blocks"] | null = null
    for (const block of turn.blocks) {
      if (block.type !== "tool_use" || !block.tool_use_id) continue
      const card = rebuilt.get(block.tool_use_id)
      if (!card) continue
      const current: MessageTurn["blocks"] = blocks ?? turn.blocks
      const resultIndex = current.findIndex(
        (b) => b.type === "tool_result" && b.tool_use_id === block.tool_use_id
      )
      const result = resultIndex === -1 ? undefined : current[resultIndex]
      if (
        JSON.stringify(card.use) === JSON.stringify(block) &&
        (card.result === undefined ||
          JSON.stringify(card.result) === JSON.stringify(result))
      ) {
        continue
      }
      const next: MessageTurn["blocks"] = current.slice()
      const useIndex = next.indexOf(block)
      next[useIndex] = card.use
      if (card.result) {
        if (resultIndex === -1) next.splice(useIndex + 1, 0, card.result)
        else next[resultIndex] = card.result
      }
      blocks = next
    }
    if (!blocks) return turn
    changed = true
    return { ...turn, blocks }
  })
  return changed ? nextTurns : turns
}

function reducer(
  state: ConversationRuntimeState,
  action: Action
): ConversationRuntimeState {
  switch (action.type) {
    case "FETCH_DETAIL_START":
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        detailLoading: true,
        detailError: null,
        detailHistoryLoadingOlder: action.authoritative
          ? false
          : current.detailHistoryLoadingOlder,
        loadingOlderTurns: action.authoritative
          ? false
          : current.loadingOlderTurns,
      }))

    case "FETCH_DETAIL_SUCCESS": {
      const current =
        state.byConversationId.get(action.conversationId) ??
        createEmptySession(action.conversationId)
      const readSnapshot = action.readSnapshot
      // Read generations order reads, not wire activity. Even Manual Reload
      // only owns buffers present when it started, never a newer completed turn.
      const contentAdvanced =
        readSnapshot !== undefined &&
        (readSnapshot === null
          ? current.liveMessage != null ||
            current.localTurns.length > 0 ||
            current.optimisticTurns.length > 0 ||
            current.backgroundTurns.length > 0
          : current.liveMessage !== readSnapshot.liveMessage ||
            current.localTurns !== readSnapshot.localTurns ||
            current.optimisticTurns !== readSnapshot.optimisticTurns ||
            current.queuedOptimisticTurnIds !==
              readSnapshot.queuedOptimisticTurnIds ||
            current.activeTurnToken !== readSnapshot.activeTurnToken ||
            current.backgroundTurns !== readSnapshot.backgroundTurns)
      const authoritative = action.authoritative === true && !contentAdvanced
      const detail = authoritative
        ? action.detail
        : preserveLoadedHistoryOnRefetch(current.detail, action.detail)
      const nextExternalId = detail.summary.external_id ?? null

      // DB data is authoritative for completed turns. Normally clear all the
      // in-flight buffers (localTurns/optimisticTurns/liveMessage). Preserve
      // liveMessage / optimisticTurns when the user actively sent a message
      // and is awaiting the agent response (awaiting_persist), OR the caller
      // asked to keep the live state via `preserveLive` (the sub-agent dialog,
      // folding the persisted user kickoff in while the child still
      // streams/just-finished its reply — the bridged/promoted reply must
      // outlive the fetch so a late partial can't momentarily replace it).
      //
      // A detail that carries `in_flight_user_turn_id` is itself a MID-TURN
      // snapshot (the backend only stamps it while a turn is running). Such a
      // response must not clobber a more-complete live/promoted reply: a stale
      // one landing just after `completeTurn` promoted the reply would
      // otherwise clear `localTurns`, and the next live turn's in-flight
      // suppression (keyed off the stale id) could then hide that completed
      // reply. So skip overlay retirement while in-flight; a settled
      // (non-in-flight) load still retires overlays the persist snapshot
      // proves — even when `preserveLive` keeps liveMessage.
      const detailIsInFlight = detail.in_flight_user_turn_id != null
      const isActivelyInteracting =
        !authoritative &&
        (current.syncState === "awaiting_persist" ||
          contentAdvanced ||
          action.preserveLive === true ||
          detailIsInFlight)
      const keepAllLiveBuffers =
        !authoritative &&
        (contentAdvanced || action.preserveLive === true || detailIsInFlight)
      const dropIds =
        !authoritative && action.dropLiveTurnIds?.length
          ? new Set(action.dropLiveTurnIds)
          : null

      // Retire overlay turns the refetched detail now covers: both sides
      // measure byte offsets of the SAME transcript, so `entry.watermark <=
      // detail.transcript_watermark` means this detail literally contains
      // those bytes. Entries beyond the detail's watermark stay (they were
      // parsed from bytes appended after this fetch read the file). A detail
      // without a watermark (non-Claude parser) retires nothing — its overlay
      // is never populated anyway.
      const nextBackgroundTurns = authoritative
        ? []
        : retireCoveredBackgroundTurns(
            current.backgroundTurns,
            detail.transcript_watermark ?? null,
            detail.uncovered_prefix_max_ts ?? null
          )
      // Mid-turn snapshots can carry a partial persist of the same reply.
      // Do not retire the more-complete overlay against that partial.
      // Settled refetches — including idle `preserveLive` detail_refetch —
      // still drop overlays whose aligned persisted content is complete.
      const nextLocalTurns = authoritative
        ? []
        : detailIsInFlight || contentAdvanced
          ? current.localTurns
          : // A send is in flight and this load is settled. The finished
            // rounds it now holds leave `localTurns`; what remains of the
            // batch is the prompt still in `optimisticTurns`, which
            // `recaptureBatchStart` re-anchors. Content equality cannot see
            // that move: the live ids are not the persisted ids.
            current.syncState === "awaiting_persist" && !keepAllLiveBuffers
            ? []
            : retireCoveredLocalTurns(
                current.localTurns,
                detail,
                action.localAlignmentBoundaryIndex ??
                  current.batchBoundaryIndex,
                action.localAlignmentBoundaryIndex !== undefined
                  ? undefined
                  : current.batchBoundaryPrefixHash,
                {
                  allowRicherCover: true,
                }
              )
      const retiredLocalPrefix =
        nextLocalTurns.length < current.localTurns.length

      const nextSessionBase: ConversationRuntimeSession = {
        ...current,
        detail,
        detailLoading: false,
        detailError: null,
        detailHistoryLoadingOlder: false,
        delegateSyncError: null,
        // This response re-parsed the transcript, so any out-of-turn content
        // the wire dropped is either in `detail.turns` now or never persisted.
        // Either way the pill has nothing left to offer. Deliberately NOT
        // cleared on FETCH_DETAIL_ERROR: a failed load covered nothing, and
        // the pill is the only way back to that content.
        pendingOutOfTurnContent: false,
        externalId: nextExternalId ?? current.externalId,
        sessionStats: detail.session_stats ?? current.sessionStats,
        backgroundTurns: nextBackgroundTurns,
        syncState: authoritative ? "idle" : current.syncState,
        activeTurnToken: authoritative ? null : current.activeTurnToken,
        lastTurnOwned: authoritative ? false : current.lastTurnOwned,
        liveOwnsActiveTurn: authoritative ? false : current.liveOwnsActiveTurn,
        historyAssistantBaseline: authoritative
          ? null
          : current.historyAssistantBaseline,
        batchBoundaryIndex:
          authoritative || retiredLocalPrefix
            ? null
            : current.batchBoundaryIndex,
        batchBoundaryPrefixHash:
          authoritative || retiredLocalPrefix
            ? null
            : current.batchBoundaryPrefixHash,
        ...(isActivelyInteracting
          ? { localTurns: nextLocalTurns }
          : {
              localTurns: nextLocalTurns,
              optimisticTurns: (current.optimisticTurns ?? []).filter((turn) =>
                (current.queuedOptimisticTurnIds ?? []).includes(turn.id)
              ),
              queuedOptimisticTurnIds: current.queuedOptimisticTurnIds ?? [],
              liveMessage: null,
            }),
        ...(dropIds
          ? {
              localTurns: nextLocalTurns.filter(
                (turn) => !dropIds.has(turn.id)
              ),
              optimisticTurns: current.optimisticTurns.filter(
                (turn) => !dropIds.has(turn.id)
              ),
            }
          : {}),
      }
      // When live buffers are cleared, re-derive activities from the last
      // assistant turn in detail (+ any remaining localTurns). While live is
      // preserved, keep existing store activities (live path owns them).
      const agentType = detail.summary.agent_type
      let delegationActivities = nextSessionBase.delegationActivities
      if (dropIds || !isActivelyInteracting || !keepAllLiveBuffers) {
        const sourceTurns = [...detail.turns, ...nextSessionBase.localTurns]
        delegationActivities = deriveActivitiesFromAssistantTurns(
          sourceTurns,
          agentType
        )
      } else if (
        nextSessionBase.liveMessage &&
        nextSessionBase.delegationActivities.length === 0
      ) {
        delegationActivities = buildStreamingTurnsForSession(
          nextSessionBase,
          nextSessionBase.liveMessage,
          agentType
        ).delegationActivities
      }
      const nextSession: ConversationRuntimeSession = {
        ...nextSessionBase,
        delegationActivities,
      }
      // A load that drops replies the batch already held leaves the batch's
      // anchor pointing at where THEY began, while what remains of the batch
      // (a prompt still in flight, its reply to come) starts somewhere else:
      // where this transcript now ends. A settled load clearing a send's
      // earlier replies moves them into `detail`; a fork cuts the transcript
      // back to its fork point, which may sit before the anchor, on it, or
      // inside the batch. A sync paired from the old anchor would hand the
      // next reply some other round's stats, so the batch is re-anchored on
      // the transcript just loaded (`recaptureBatchStart`). A batch left with
      // nothing at all is captured afresh by its next send anyway.
      // Authoritative Manual Reload already cleared the batch anchor. Recapture
      // is for a settled refetch that folded finished rounds into detail while
      // a prompt is still in flight — not for a reload that dropped ownership.
      if (
        !authoritative &&
        nextSession.localTurns.length < current.localTurns.length
      ) {
        const capture = recaptureBatchStart(nextSession)
        nextSession.historyAssistantBaseline = capture.baseline
        nextSession.batchBoundaryIndex = capture.boundaryIndex
        nextSession.batchBoundaryPrefixHash = capture.boundaryHash
      }

      const nextByConversationId = new Map(state.byConversationId)
      nextByConversationId.set(action.conversationId, nextSession)
      const nextExternalIndex = rebuildExternalIdIndex(
        nextByConversationId,
        state.conversationIdByExternalId
      )

      return {
        byConversationId: nextByConversationId,
        conversationIdByExternalId: nextExternalIndex,
      }
    }

    case "LOAD_OLDER_HISTORY_START":
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        detailHistoryLoadingOlder: true,
      }))

    case "LOAD_OLDER_HISTORY_SUCCESS": {
      return updateSessionInState(state, action.conversationId, (current) => {
        if (!current.detail) {
          return {
            ...current,
            detailHistoryLoadingOlder: false,
          }
        }
        return {
          ...current,
          detail: prependHistoryPage(current.detail, action.page),
          detailHistoryLoadingOlder: false,
        }
      })
    }

    case "LOAD_OLDER_HISTORY_ERROR":
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        detailHistoryLoadingOlder: false,
      }))

    case "FETCH_DETAIL_ERROR":
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        detailLoading: false,
        detailError: action.error,
      }))

    case "SET_DELEGATE_SYNC_ERROR":
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        delegateSyncError: action.error,
      }))

    // Session-existence guarded for the same reason as the LOAD_OLDER cases
    // below: an event for a conversation whose tab already closed must not
    // resurrect a ghost session just to hang a pill on it.
    case "MARK_OUT_OF_TURN_CONTENT": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current || current.pendingOutOfTurnContent) return state
      return updateSessionInState(state, action.conversationId, (session) => ({
        ...session,
        pendingOutOfTurnContent: true,
      }))
    }

    // The three LOAD_OLDER/PREPEND cases guard on session existence instead
    // of using the create-if-missing update helper: a page response landing
    // after the tab closed must not resurrect a ghost session.
    case "LOAD_OLDER_TURNS_START": {
      if (!state.byConversationId.has(action.conversationId)) return state
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        loadingOlderTurns: true,
      }))
    }
    case "LOAD_OLDER_TURNS_DONE": {
      if (!state.byConversationId.has(action.conversationId)) return state
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        loadingOlderTurns: false,
      }))
    }
    case "PREPEND_OLDER_TURNS": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      const detail = current.detail
      const page = action.page
      // Merge only when the loaded window is still the one the page was
      // requested against AND the page provably joins it: the seam proof
      // (H(0..beforeIndex) from the same parse that produced the page) must
      // equal the window fingerprint both at request time and now. Any
      // mismatch — window replaced mid-flight, prefix rewritten between
      // requests — drops the page; the action layer falls back to a tail
      // reset for the rewrite case.
      if (
        !detail ||
        !isWindowedDetail(detail) ||
        detail.prefix_hash !== action.expectedSeamHash ||
        page.prefix_hash_before_index !== detail.prefix_hash ||
        page.turns_offset > turnsOffsetOf(detail)
      ) {
        return updateSessionInState(state, action.conversationId, (s) => ({
          ...s,
          loadingOlderTurns: false,
        }))
      }
      // Defensive id-dedup at the seam (ranges are disjoint by construction;
      // an in-flight id stamp only ever touches the tail, never a page).
      const existingIds = new Set(detail.turns.map((t) => t.id))
      const prependTurns = page.turns.filter((t) => !existingIds.has(t.id))
      // A NEW detail object on purpose: the historical timeline cache compares
      // detail by identity, so an in-place turns mutation would render stale.
      const nextDetail: DbConversationDetail = {
        ...detail,
        turns: [...prependTurns, ...detail.turns],
        turns_offset: page.turns_offset,
        assistant_turns_before_offset: page.assistant_turns_before_offset,
        user_turns_before_offset: page.user_turns_before_offset ?? null,
        prefix_hash: page.prefix_hash,
        uncovered_prefix_max_ts: page.uncovered_prefix_max_ts ?? null,
        // `turns_total` stays the window's own (newer) value: the page's
        // total reflects the same parse but the loaded tail wasn't refreshed
        // by it, and total only drives hasMore/convergence checks.
      }
      // The revealed region may contain persisted twins of overlay turns the
      // narrower coverage previously had to keep — re-run retirement against
      // the widened coverage with the last known watermark.
      const nextBackgroundTurns = retireCoveredBackgroundTurns(
        current.backgroundTurns,
        detail.transcript_watermark ?? null,
        page.uncovered_prefix_max_ts ?? null
      )
      const nextLocalTurns = retireCoveredLocalTurns(
        current.localTurns,
        nextDetail,
        current.batchBoundaryIndex,
        current.batchBoundaryPrefixHash
      )
      const retiredLocalPrefix =
        nextLocalTurns.length < current.localTurns.length
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        detail: nextDetail,
        backgroundTurns: nextBackgroundTurns,
        localTurns: nextLocalTurns,
        batchBoundaryIndex: retiredLocalPrefix ? null : s.batchBoundaryIndex,
        batchBoundaryPrefixHash: retiredLocalPrefix
          ? null
          : s.batchBoundaryPrefixHash,
        loadingOlderTurns: false,
        // Explicit prepend signal for the virtualized thread's `shift`
        // derivation — see the field doc.
        olderTurnsPrependEpoch: s.olderTurnsPrependEpoch + 1,
      }))
    }
    case "COMPLETE_TURN": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state

      // Idempotency guard — callers may retry a completion after the provider
      // already drained liveMessage + optimisticTurns into localTurns. A second
      // pass with a caller-provided action.liveMessage would otherwise rebuild
      // streamingTurns and duplicate the assistant message. If the session is
      // already drained, the turn is a no-op regardless of action.liveMessage.
      if (
        current.liveMessage === null &&
        current.optimisticTurns.length === 0 &&
        current.syncState === "idle"
      ) {
        // Surface unexpected duplicate completion so regressions are noticed
        // in the console rather than silently swallowed.
        console.warn(
          "[conversation-runtime] COMPLETE_TURN dispatched on an already-drained session; ignoring",
          { conversationId: action.conversationId }
        )
        return state
      }

      // Prefer the caller-provided liveMessage when present. `current.liveMessage`
      // is kept in sync by the connection dispatch's liveMessage sink (see
      // `registerLiveMessageSink` in the connections context), which writes
      // synchronously as each batch is applied — so by turn-end it already holds
      // the final chunk. Callers can still omit it and rely on this sink-synced
      // fallback.
      const sourceLiveMessage =
        action.liveMessage !== undefined
          ? action.liveMessage
          : current.liveMessage

      // Convert liveMessage to completed MessageTurns (split into rounds).
      // Promotion keeps the subagent transcript on the settled card. History
      // reload later replaces that live order with `agent_stats.timeline`.
      const built = sourceLiveMessage
        ? buildStreamingTurnsForSession(
            current,
            sourceLiveMessage,
            undefined,
            true
          )
        : null
      const streamingTurns = built?.turns ?? []
      const delegationActivities =
        built && built.delegationActivities.length > 0
          ? built.delegationActivities
          : EMPTY_DELEGATION_ACTIVITIES

      // Promote: optimisticTurns + streamingTurns → localTurns. Dedup by turn
      // id (keep the latest copy) so a re-promotion of an already-promoted turn
      // doesn't leave two same-id turns in `localTurns`. Identical ids mean the
      // same underlying turn, so the later (most complete) copy supersedes.
      const usageSnap = getPublishedRequestUsage(action.conversationId)
      const stampedStreaming =
        usageSnap.sampleCount > 0 && usageSnap.estimatedSampleCount === 0
          ? stampGenerationOnAssistantTurns(streamingTurns, usageSnap)
          : streamingTurns

      const queuedIds = new Set(current.queuedOptimisticTurnIds ?? [])
      const inFlightOptimistic = current.optimisticTurns.filter(
        (turn) => !queuedIds.has(turn.id)
      )
      const queuedOptimistic = current.optimisticTurns.filter((turn) =>
        queuedIds.has(turn.id)
      )
      const wasAwaitingPersist = current.syncState === "awaiting_persist"
      const previousLocalTurns = wasAwaitingPersist
        ? retireCoveredLocalTurns(
            current.localTurns,
            current.detail,
            current.batchBoundaryIndex,
            current.batchBoundaryPrefixHash
          )
        : current.localTurns
      const retiredBeforePromotion =
        previousLocalTurns.length < current.localTurns.length
      const promotedRaw = [
        ...previousLocalTurns,
        ...inFlightOptimistic,
        ...stampedStreaming,
      ]
      const promotedLastIndexById = new Map<string, number>()
      promotedRaw.forEach((turn, i) => promotedLastIndexById.set(turn.id, i))
      const promotedDeduped =
        promotedLastIndexById.size === promotedRaw.length
          ? promotedRaw
          : promotedRaw.filter(
              (turn, i) => promotedLastIndexById.get(turn.id) === i
            )

      // Drain queued async-sub-agent settlements against the just-promoted
      // turns: a task that settled while this turn was still held open (#870)
      // couldn't flip its launch card then (the tool call was in `liveMessage`,
      // un-patchable); now it's in `promoted`. Apply each, keep the ones that
      // still don't match (their launch turn belongs to a different, not-yet-
      // promoted turn — or never will, e.g. an abandoned turn — leaving the card
      // no worse off than before, and bounded to this small buffer).
      let promoted = promotedDeduped
      let remainingSettlements = current.pendingBackgroundSettlements
      if (current.pendingBackgroundSettlements.length > 0) {
        const stillPending: PendingBackgroundSettlement[] = []
        for (const settlement of current.pendingBackgroundSettlements) {
          const res = applyBackgroundSettlementToTurns(promoted, settlement)
          // Consume on `matched` (the block surfaced), not just `changed`: if
          // the promoted card already shows this result, the entry is still
          // handled and must not linger to be re-applied later.
          if (res.matched) {
            promoted = res.turns
          } else {
            stillPending.push(settlement)
          }
        }
        remainingSettlements =
          stillPending.length === current.pendingBackgroundSettlements.length
            ? current.pendingBackgroundSettlements
            : stillPending
      }

      // A stopped turn's reports that arrived before this promotion (see
      // `APPLY_CANCELLED_TURN_REPORTS`), when this promotes that turn. Held
      // reports of any other message are dropped below: that message was
      // replaced before it was promoted, and its turn is read from the
      // transcript, which records how each call ended.
      const heldReports = current.pendingCancelledTurnReports
      if (heldReports && heldReports.message.id === sourceLiveMessage?.id) {
        promoted = applyLateToolCallReports(
          action.conversationId,
          promoted,
          heldReports
        )
      }
      const completedLocalTurns = wasAwaitingPersist
        ? promoted
        : retireCoveredLocalTurns(
            promoted,
            current.detail,
            current.batchBoundaryIndex,
            current.batchBoundaryPrefixHash
          )
      const retiredLocalPrefix =
        retiredBeforePromotion || completedLocalTurns.length < promoted.length

      return updateSessionInState(state, action.conversationId, () => ({
        ...current,
        localTurns: completedLocalTurns,
        optimisticTurns: queuedOptimistic,
        queuedOptimisticTurnIds: queuedOptimistic.map((turn) => turn.id),
        liveMessage: null,
        syncState: "idle",
        activeTurnToken: null,
        batchBoundaryIndex: retiredLocalPrefix
          ? null
          : current.batchBoundaryIndex,
        batchBoundaryPrefixHash: retiredLocalPrefix
          ? null
          : current.batchBoundaryPrefixHash,
        // Persist projected activities for overlay consumers (I3).
        delegationActivities,
        // Capture WHO drove this turn before `syncState` collapses to `idle`:
        // an owner send is `awaiting_persist`, a viewer's watched turn is not.
        // `isPureViewerSession` uses this to keep an owner's possibly-unflushed
        // reply out of viewer-sync while still admitting a viewer whose promoted
        // reply is already persisted.
        lastTurnOwned: wasAwaitingPersist,
        pendingBackgroundSettlements: remainingSettlements,
        pendingCancelledTurnReports: null,
      }))
    }

    case "APPLY_BACKGROUND_ACTIVITY": {
      if (action.turns.length === 0 && !action.transcriptReset) return state
      // `updateSessionInState` materializes an empty session when the
      // conversation isn't loaded here yet — the overlay survives until the
      // tab opens and the cold detail fetch reconciles it away (its watermark
      // rule), so a completion landing on a closed tab isn't lost.
      return updateSessionInState(state, action.conversationId, (current) => {
        const indexById = new Map<string, number>()
        const currentEntries = action.transcriptReset
          ? []
          : current.backgroundTurns
        currentEntries.forEach((entry, i) => indexById.set(entry.turn.id, i))
        const next = currentEntries.slice()
        for (const turn of action.turns) {
          const entry: BackgroundOverlayEntry = {
            turn,
            watermark: action.watermark,
          }
          const existing = indexById.get(turn.id)
          if (existing === undefined) {
            indexById.set(turn.id, next.length)
            next.push(entry)
          } else {
            next[existing] = entry
          }
        }
        const bounded =
          next.length > BACKGROUND_OVERLAY_HARD_CAP
            ? next.slice(next.length - BACKGROUND_OVERLAY_HARD_CAP)
            : next
        // A settle that arrived before this overlay reply stays queued (the
        // reply can be re-delivered with the pending marker) and is folded
        // into the card now.
        let overlay = bounded
        let overlayChanged = false
        for (const settlement of current.pendingBackgroundSettlements) {
          const settled = applyBackgroundSettlementToOverlay(
            overlay,
            settlement
          )
          if (!settled.changed) continue
          overlay = settled.entries
          overlayChanged = true
        }
        return {
          ...current,
          backgroundTurns: overlayChanged ? overlay : bounded,
        }
      })
    }

    case "RESOLVE_BACKGROUND_TASK": {
      // Only meaningful for an open session (a closed tab renders from the
      // disk parse, which already carries the marker). No-op otherwise — do
      // NOT materialize a session just to queue a settlement it'll never apply.
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state

      // The launch card can live in any of three places:
      //  - `optimisticTurns` (a foreground launch whose turn is mid-flight),
      //  - `localTurns` (already promoted this session), or
      //  - `detail.turns` (cold-loaded persisted history — e.g. a resumed
      //    sub-agent notifying after the tab was reopened, whose ORIGINAL card
      //    sits in detail while the newly promoted turn holds only the
      //    `SendMessage` call). We patch the in-memory `detail` copy too; the DB
      //    is never written (a later cold parse reconciles it anyway).
      const opt = applyBackgroundSettlementToTurns(
        current.optimisticTurns,
        action.settlement
      )
      const local = applyBackgroundSettlementToTurns(
        current.localTurns,
        action.settlement
      )
      const detailTurns = current.detail?.turns
      const detailRes = detailTurns
        ? applyBackgroundSettlementToTurns(detailTurns, action.settlement)
        : null
      const overlay = applyBackgroundSettlementToOverlay(
        current.backgroundTurns,
        action.settlement
      )

      const matched =
        opt.matched ||
        local.matched ||
        overlay.matched ||
        (detailRes?.matched ?? false)

      if (matched) {
        // Found the card — flip it (if not already showing this result) and
        // clear any stale queued copy of the same task. Both must be able to
        // fire independently: an idempotent re-settle is `matched` but not
        // `changed`, yet may still need to drop a queued entry.
        const changed =
          opt.changed ||
          local.changed ||
          overlay.changed ||
          (detailRes?.changed ?? false)
        const withoutDup = current.pendingBackgroundSettlements.filter(
          (p) => p.toolUseId !== action.settlement.toolUseId
        )
        const pendingChanged =
          withoutDup.length !== current.pendingBackgroundSettlements.length
        if (!changed && !pendingChanged) return state
        return updateSessionInState(state, action.conversationId, (s) => ({
          ...s,
          optimisticTurns: opt.turns,
          localTurns: local.turns,
          backgroundTurns: overlay.changed
            ? overlay.entries
            : s.backgroundTurns,
          detail:
            detailRes && detailRes.changed && s.detail
              ? { ...s.detail, turns: detailRes.turns }
              : s.detail,
          pendingBackgroundSettlements: pendingChanged
            ? withoutDup
            : current.pendingBackgroundSettlements,
        }))
      }

      // Not present in any buffer yet (the #870 case: the launch tool call is
      // still in `liveMessage`, whose blocks carry no inline tool output — see
      // `LiveMessage`). Queue for `COMPLETE_TURN` to apply post-promotion.
      // De-dupe by `toolUseId` so a re-settle (resumed sub-agent) replaces the
      // queued entry instead of stacking.
      const withoutDup = current.pendingBackgroundSettlements.filter(
        (p) => p.toolUseId !== action.settlement.toolUseId
      )
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        pendingBackgroundSettlements: [...withoutDup, action.settlement],
      }))
    }

    case "APPLY_BACKGROUND_TASK_PROGRESS": {
      // Same three homes as a settle (see RESOLVE_BACKGROUND_TASK). Never
      // queued: a tick that finds no card (the launch turn still live, or a
      // closed tab) is simply superseded by the next one.
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      const opt = applyBackgroundProgressToTurns(
        current.optimisticTurns,
        action.toolUseId,
        action.meta
      )
      const local = applyBackgroundProgressToTurns(
        current.localTurns,
        action.toolUseId,
        action.meta
      )
      const detailTurns = current.detail?.turns
      const detailRes = detailTurns
        ? applyBackgroundProgressToTurns(
            detailTurns,
            action.toolUseId,
            action.meta
          )
        : null
      if (!opt.changed && !local.changed && !detailRes?.changed) return state
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        optimisticTurns: opt.turns,
        localTurns: local.turns,
        detail:
          detailRes && detailRes.changed && s.detail
            ? { ...s.detail, turns: detailRes.turns }
            : s.detail,
      }))
    }

    case "APPLY_CANCELLED_TURN_REPORTS": {
      // Only meaningful for an open session: a closed tab renders from the
      // disk parse, which records how each call ended.
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      // Not promoted yet (the panel promotes on the status edge, ahead of any
      // report, but the delegated-child view promotes from an effect): hold
      // the reports for `COMPLETE_TURN`, which applies them to whatever copy
      // of the message it is handed.
      if (current.liveMessage?.id === action.reports.message.id) {
        if (current.pendingCancelledTurnReports === action.reports) return state
        return updateSessionInState(state, action.conversationId, (s) => ({
          ...s,
          pendingCancelledTurnReports: action.reports,
        }))
      }
      const localTurns = applyLateToolCallReports(
        action.conversationId,
        current.localTurns,
        action.reports
      )
      if (localTurns === current.localTurns) return state
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        localTurns,
      }))
    }

    case "APPEND_OPTIMISTIC_TURN":
      // New prompt replaces activeTurnToken and cancels any pending cancel
      // reconciliation (coordinator timers are stopped by the action layer).
      // Explicit exit: clear soft fence + owner_preserve + pending.
      return updateSessionInState(state, action.conversationId, (current) => {
        const existingIds = new Set(current.optimisticTurns.map((t) => t.id))
        const alreadyPresent = existingIds.has(action.turn.id)
        const queuedIds = new Set(current.queuedOptimisticTurnIds ?? [])
        if (action.queuePending) {
          queuedIds.add(action.turn.id)
          const optimisticTurns = alreadyPresent
            ? current.optimisticTurns
            : [...current.optimisticTurns, action.turn]
          const inFlightId =
            current.activeTurnToken === action.turn.id
              ? null
              : current.activeTurnToken
          const hasInFlight =
            inFlightId != null &&
            optimisticTurns.some(
              (turn) => turn.id === inFlightId && !queuedIds.has(turn.id)
            )
          return {
            ...current,
            optimisticTurns,
            queuedOptimisticTurnIds: [...queuedIds],
            activeTurnToken: hasInFlight ? inFlightId : null,
            syncState: hasInFlight ? current.syncState : "idle",
          }
        }
        queuedIds.delete(action.turn.id)
        const capture = batchStartCapture(current, action.turn.id)
        return {
          ...current,
          optimisticTurns: alreadyPresent
            ? current.optimisticTurns
            : [...current.optimisticTurns, action.turn],
          queuedOptimisticTurnIds: [...queuedIds],
          syncState: "awaiting_persist",
          activeTurnToken: action.turnToken,
          historyAssistantBaseline: capture.baseline,
          batchBoundaryIndex: capture.boundaryIndex,
          batchBoundaryPrefixHash: capture.boundaryHash,
          pendingCancel: null,
          softFence: false,
          ownerPreserve: false,
        }
      })

    case "REMOVE_OPTIMISTIC_TURN": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      const remaining = current.optimisticTurns.filter(
        (t) => t.id !== action.id
      )
      const remainingQueued = (current.queuedOptimisticTurnIds ?? []).filter(
        (id) => id !== action.id
      )
      const remainingUnsent = (current.unsentOptimisticIds ?? []).filter(
        (id) => id !== action.id
      )
      const promoted = action.alsoPromoted
        ? current.localTurns.filter(
            (t) => !(t.id === action.id && t.role === "user")
          )
        : current.localTurns
      const removedOptimistic =
        remaining.length !== current.optimisticTurns.length
      // Not found → no-op (avoid a needless re-render / identity change).
      if (
        !removedOptimistic &&
        promoted.length === current.localTurns.length &&
        remainingQueued.length ===
          (current.queuedOptimisticTurnIds ?? []).length &&
        remainingUnsent.length === (current.unsentOptimisticIds ?? []).length
      ) {
        return state
      }
      if (!removedOptimistic) {
        return updateSessionInState(state, action.conversationId, (s) => ({
          ...s,
          localTurns: promoted,
        }))
      }
      const inFlightRemaining = remaining.some(
        (turn) =>
          turn.id === current.activeTurnToken &&
          !remainingQueued.includes(turn.id)
      )
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        ...(promoted.length !== current.localTurns.length
          ? { localTurns: promoted }
          : {}),
        optimisticTurns: remaining,
        queuedOptimisticTurnIds: remainingQueued,
        unsentOptimisticIds: remainingUnsent,
        activeTurnToken: inFlightRemaining ? s.activeTurnToken : null,
        // Drop back to idle once the last in-flight optimistic turn is rolled
        // back, so the `awaiting_persist` set on append doesn't linger and
        // suppress the next detail reconciliation. Concurrent optimistic turns
        // (if any) keep us awaiting_persist.
        syncState: inFlightRemaining ? s.syncState : "idle",
      }))
    }

    case "APPEND_VIEWER_USER_TURN": {
      const current =
        state.byConversationId.get(action.conversationId) ??
        createEmptySession(action.conversationId)
      const id = action.turn.id
      // The history boundary must be captured for this disjoint viewer batch
      // even when the prompt is DEDUPED below — a viewer attaching mid-stream
      // sees the prompt already in `detail`, so both dedup guards fire, yet the
      // reply still promotes (COMPLETE_TURN) and syncs. Without capturing here
      // the boundary stays `null`/stale and `syncTurnMetadata` folds history in.
      // `batchStartCapture` is a no-op once the batch has turns, so a dup echo
      // mid-batch doesn't move it.
      const capture = batchStartCapture(current, id)
      const captureOnly = (): ConversationRuntimeState =>
        capture.baseline === current.historyAssistantBaseline &&
        capture.boundaryIndex === current.batchBoundaryIndex &&
        capture.boundaryHash === current.batchBoundaryPrefixHash
          ? state
          : updateSessionInState(state, action.conversationId, (s) => ({
              ...s,
              historyAssistantBaseline: capture.baseline,
              batchBoundaryIndex: capture.boundaryIndex,
              batchBoundaryPrefixHash: capture.boundaryHash,
            }))
      // Cancel invalidation:
      // - Exact-id dedup (sender echo / re-delivery): keep pending cancel.
      // - Content-dedup of a *new* id (same text, distinct message id): clear
      //   pending cancel — display suppresses the optimistic copy, but this is
      //   still a new user_message that must not leave the old fence authorized.
      // - Real append: clear pending cancel.
      // Action layer always stops timers + bumps cancelGeneration for non-echo
      // paths (even when pendingCancel was already null — e.g. Stop before the
      // typed user_stop envelope), so noteUserStopTurnOwnership snapshots go
      // stale for co-controller prompts.
      // EXACT-id dedup (not a heuristic): the sender's OWN optimistic turn
      // shares this id — the UI threaded its optimistic turn id to the backend,
      // which echoed it as the `user_message` message_id — so the sender drops
      // its own echo here. Also covers an already-promoted turn (localTurns) and
      // a snapshot re-deliver. Keyed on exact id so an UNRELATED optimistic turn
      // on a co-controlling client never suppresses a DIFFERENT sender's prompt.
      //
      // `detail.turns` is checked too: while a turn is in flight the detail
      // endpoint stamps the persisted in-flight user turn with this same
      // broadcast id (see `apply_in_flight_message_id` in the backend), so the
      // synthesized copy defers to the persisted turn in its correct position.
      // This covers OpenCode and Gemini, whose transcript tail mid-stream is
      // `[.., user X, partial assistant Y]` rather than ending at the user turn —
      // the content guard below (which only matches a trailing user turn) can't
      // see X, but the backend stamp (matched by content + turn-start recency)
      // makes this id match X directly.
      //
      // Role-scoped to USER turns: every legitimate match (the sender's optimistic
      // turn, a promoted local turn, the stamped persisted prompt) is a user turn.
      // Requiring the role guards against an id collision — an unrelated ASSISTANT
      // turn that happens to share this id (only reachable via a client id that
      // slipped into another namespace) must never suppress the new prompt.
      // An echo that carries extension traces (plan deltas D4, D46) records
      // them, and a rewrite's display copy takes the place of the copy on
      // screen. Every other echo goes exactly the way it always did, and a
      // trace already recorded changes nothing (`captureOnly` again).
      const marks = action.marks
      const captureMarked = (
        marked: ConversationRuntimeSession
      ): ConversationRuntimeState =>
        marked === current
          ? captureOnly()
          : updateSessionInState(state, action.conversationId, () => ({
              ...marked,
              historyAssistantBaseline: capture.baseline,
              batchBoundaryIndex: capture.boundaryIndex,
              batchBoundaryPrefixHash: capture.boundaryHash,
            }))
      if (isExactIdViewerUserEcho(current, id)) {
        if (!marks) return captureOnly()
        const marked = withPromptMarks(current, id, marks)
        return captureMarked(
          marks.rewrite || marks.replacesCopy
            ? withRewrittenUserTurn(marked, id, action.turn.blocks)
            : marked
        )
      }
      // CONTENT dedup against persisted history. The exact-id guard above is
      // blind to the prompt once the agent has written it to its JSONL
      // transcript and it has been reloaded into `detail.turns`: the parser
      // assigns it an unrelated id there, so the synthesized turn (keyed by the
      // broadcast message_id) and the persisted turn never share an id. Without
      // this, a viewer that attaches mid-stream after the prompt was persisted
      // renders the user message twice.
      //
      // Suppress ONLY when the synthesized prompt equals the LAST persisted turn
      // AND that turn is a user turn — i.e. the transcript currently ends exactly
      // at the in-flight prompt, its reply still streaming in `liveMessage` and
      // not yet written (the normal mid-stream shape for Claude/Codex, whose
      // assistant turn is appended to the JSONL only on completion). We must NOT
      // look past a trailing assistant turn: a PREVIOUS, already-answered user
      // turn with identical text (e.g. a repeated "continue") ends with its
      // completed assistant reply, so doing so would wrongly suppress a genuinely
      // new prompt the transcript hasn't captured yet. When in doubt we keep the
      // synthesized turn visible — a transient duplicate is recoverable, a hidden
      // prompt is not. (Agents that persist a PARTIAL assistant turn mid-stream —
      // OpenCode and Gemini — end with that partial rather than the user turn, so
      // they fall through this content guard; the backend instead stamps their
      // persisted user turn with this broadcast id, handled by the exact-id guard
      // above.)
      //
      // Invariant: a trailing persisted user turn is the in-flight prompt. If a
      // prior run instead left a bare trailing user turn (crash/cancel before any
      // reply) and the user re-sends identical text, this self-corrects — the new
      // prompt is written to the transcript near-instantly, becoming the trailing
      // turn, at which point suppression of the (now redundant) synthesized copy
      // is correct. The only-suppress-on-exact-trailing-match keeps the worst case
      // a sub-second transient, never a stuck hidden prompt.
      const persistedTurns = current.detail?.turns
      const lastPersisted = persistedTurns?.[persistedTurns.length - 1]
      if (
        lastPersisted?.role === "user" &&
        userTurnContentKey(lastPersisted) === userTurnContentKey(action.turn)
      ) {
        // Same-text content dedup of a distinct message id: do not append a
        // visible optimistic copy, but still invalidate a pending cancel fence
        // so a late RECONCILE cannot clear the new prompt's live turn.
        if (
          capture.baseline === current.historyAssistantBaseline &&
          capture.boundaryIndex === current.batchBoundaryIndex &&
          capture.boundaryHash === current.batchBoundaryPrefixHash &&
          current.pendingCancel == null &&
          !current.softFence &&
          !current.ownerPreserve
        ) {
          return captureMarked(withPromptMarks(current, id, marks))
        }
        return updateSessionInState(state, action.conversationId, (s) => ({
          ...withPromptMarks(s, id, marks),
          historyAssistantBaseline: capture.baseline,
          batchBoundaryIndex: capture.boundaryIndex,
          batchBoundaryPrefixHash: capture.boundaryHash,
          pendingCancel: null,
          softFence: false,
          ownerPreserve: false,
        }))
      }
      // Append as an optimistic turn so it flows through the EXISTING promotion
      // (COMPLETE_TURN → localTurns) and reset-on-fetch machinery, identical to
      // the owner's own user turn. Deliberately does NOT set
      // `syncState: "awaiting_persist"` — the viewer didn't send, so a later
      // detail fetch should cleanly replace the synthesized turn with persisted
      // truth (awaiting_persist would preserve it and risk a duplicate).
      //
      // New prompt from another client: clear pending cancel fence so a late
      // RECONCILE_CANCELLED_TURN cannot wipe this prompt (timers/generation are
      // always stopped in the action layer for non-exact-id paths). Explicit
      // exit also clears soft fence + owner_preserve.
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...withPromptMarks(s, id, marks),
        optimisticTurns: [...s.optimisticTurns, action.turn],
        historyAssistantBaseline: capture.baseline,
        batchBoundaryIndex: capture.boundaryIndex,
        batchBoundaryPrefixHash: capture.boundaryHash,
        pendingCancel: null,
        softFence: false,
        ownerPreserve: false,
      }))
    }

    case "SET_PROMPT_ORIGINAL": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      const known = current.promptRewrites?.get(action.sendId)
      const answer = action.original
      // The live echo's extensions stand if the answer names none; with no
      // answer, a reloaded turn stays without extensions — and without a mark.
      const extensions =
        answer && answer.extensions.length > 0
          ? answer.extensions
          : (known?.extensions ?? [])
      const original = answer ? answer.original : null
      if (
        known &&
        known.original === original &&
        sameInstanceIds(known.extensions, extensions)
      ) {
        return state
      }
      const rewrites = new Map<string, PromptRewriteRecord>(
        current.promptRewrites ?? []
      )
      rewrites.set(action.sendId, { extensions, original })
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        promptRewrites: rewrites,
      }))
    }

    case "SET_STEER_REWRITE": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      const turnId = steeredTurnId(action.conversationId, action.noteId)
      const { send_id: sendId, extensions, original } = action.rewrite
      const known = current.promptRewrites?.get(sendId)
      if (
        current.promptSendIds?.get(turnId) === sendId &&
        known &&
        known.original === original &&
        sameInstanceIds(known.extensions, extensions)
      ) {
        return state
      }
      const sendIds = new Map<string, string>(current.promptSendIds ?? [])
      sendIds.set(turnId, sendId)
      const rewrites = new Map<string, PromptRewriteRecord>(
        current.promptRewrites ?? []
      )
      rewrites.set(sendId, { extensions, original })
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        promptSendIds: sendIds,
        promptRewrites: rewrites,
      }))
    }

    case "SET_LIVE_MESSAGE": {
      const current = state.byConversationId.get(action.conversationId)

      // Avoid creating a ghost session when clearing liveMessage on a deleted session
      if (!current && action.liveMessage === null) return state

      const session = current ?? createEmptySession(action.conversationId)

      // Guard: prevent stale liveMessage from ACP reconnects overriding
      // persisted data. When a session has no active liveMessage and no
      // pending interaction (idle without a live turn), a SET_LIVE_MESSAGE
      // from a reconnected ACP connection carries the completed response
      // that is already in localTurns/detail.turns.
      // Accepting it would cause duplicate assistant text in the timeline.
      // Also block during cold loading (detailLoading) — the reconnect
      // liveMessage arrives before DB data, causing overlap after fetch.
      const hasExistingTurns =
        (session.detail?.turns.length ?? 0) > 0 || session.localTurns.length > 0
      const queuedIds = new Set(session.queuedOptimisticTurnIds ?? [])
      const hasInFlightOptimistic = session.optimisticTurns.some(
        (turn) => !queuedIds.has(turn.id)
      )
      if (
        !action.isLive &&
        action.liveMessage !== null &&
        session.liveMessage === null &&
        session.syncState !== "awaiting_persist" &&
        !hasInFlightOptimistic &&
        (hasExistingTurns || session.detailLoading)
      ) {
        return state
      }

      // Materialize live native activities with session agentType so Agent/Task
      // disambiguates during streaming; original tool blocks stay on liveMessage.
      let delegationActivities = session.delegationActivities
      if (action.liveMessage) {
        const next = buildStreamingTurnsForSession(
          session,
          action.liveMessage
        ).delegationActivities
        delegationActivities =
          next.length > 0 ? next : EMPTY_DELEGATION_ACTIVITIES
      } else if (!action.liveMessage && session.liveMessage) {
        // Live cleared without COMPLETE_TURN: keep last materialization.
        delegationActivities = session.delegationActivities
      }

      return updateSessionInState(state, action.conversationId, () => ({
        ...session,
        liveMessage: action.liveMessage,
        delegationActivities,
      }))
    }

    case "SET_EXTERNAL_ID": {
      const current =
        state.byConversationId.get(action.conversationId) ??
        createEmptySession(action.conversationId)
      // Rebind (external session identity change) clears cancel suppress.
      const rebind =
        current.externalId != null && current.externalId !== action.externalId
      const nextSession: ConversationRuntimeSession = {
        ...current,
        externalId: action.externalId,
        backgroundTurns: rebind ? [] : current.backgroundTurns,
        pendingCancel: rebind ? null : current.pendingCancel,
        softFence: rebind ? false : current.softFence,
        ownerPreserve: rebind ? false : current.ownerPreserve,
      }
      const nextByConversationId = new Map(state.byConversationId)
      nextByConversationId.set(action.conversationId, nextSession)
      const nextExternalIndex = rebuildExternalIdIndex(
        nextByConversationId,
        state.conversationIdByExternalId
      )
      return {
        byConversationId: nextByConversationId,
        conversationIdByExternalId: nextExternalIndex,
      }
    }

    case "SET_DB_CONVERSATION_ID": {
      const current = state.byConversationId.get(action.conversationId)
      if (current && current.dbConversationId === action.dbConversationId) {
        return state
      }
      // Materialize like SET_EXTERNAL_ID: the binding can arrive before any
      // other action touches this session (creation resolves asynchronously).
      const base = current ?? createEmptySession(action.conversationId)
      // Replacing an existing DB binding is a backend-identity change.
      const identityReset =
        base.dbConversationId != null &&
        base.dbConversationId !== action.dbConversationId
      const nextByConversationId = new Map(state.byConversationId)
      nextByConversationId.set(action.conversationId, {
        ...base,
        dbConversationId: action.dbConversationId,
        pendingCancel: identityReset ? null : base.pendingCancel,
        softFence: identityReset ? false : base.softFence,
        ownerPreserve: identityReset ? false : base.ownerPreserve,
      })
      return {
        ...state,
        byConversationId: nextByConversationId,
        conversationIdByExternalId: rebuildExternalIdIndex(
          nextByConversationId,
          state.conversationIdByExternalId
        ),
      }
    }

    case "SET_SYNC_STATE":
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        syncState: action.syncState,
      }))

    case "MIGRATE_CONVERSATION": {
      if (action.fromConversationId === action.toConversationId) return state
      const from = state.byConversationId.get(action.fromConversationId)
      if (!from) return state
      const to =
        state.byConversationId.get(action.toConversationId) ??
        createEmptySession(action.toConversationId)

      const mergedLiveMessage = to.liveMessage ?? from.liveMessage

      const merged: ConversationRuntimeSession = {
        ...to,
        ...from,
        conversationId: action.toConversationId,
        detail: to.detail ?? from.detail,
        detailLoading: to.detailLoading || from.detailLoading,
        detailError: to.detailError ?? from.detailError,
        detailHistoryLoadingOlder: false,
        localTurns: [...from.localTurns, ...to.localTurns],
        optimisticTurns: [...from.optimisticTurns, ...to.optimisticTurns],
        queuedOptimisticTurnIds: [
          ...(from.queuedOptimisticTurnIds ?? []),
          ...(to.queuedOptimisticTurnIds ?? []),
        ],
        liveMessage: mergedLiveMessage,
        syncState: to.syncState !== "idle" ? to.syncState : from.syncState,
        activeTurnToken: to.activeTurnToken ?? from.activeTurnToken,
        // `from` (the draft) leads `localTurns`; treat the merged buffer as
        // owner-driven if EITHER side drove its turn, so an owner's unflushed
        // reply stays protected from viewer-sync after a draft→real migration.
        lastTurnOwned: from.lastTurnOwned || to.lastTurnOwned,
        liveOwnsActiveTurn: to.liveOwnsActiveTurn || from.liveOwnsActiveTurn,
        delegationKickoffText:
          to.delegationKickoffText ?? from.delegationKickoffText,
        // `from` (the draft) leads `localTurns`, so keep its send-time
        // baseline; fall back to the target's if the draft never captured one.
        historyAssistantBaseline:
          from.historyAssistantBaseline ?? to.historyAssistantBaseline,
        // Runtime-key migration (same logical session): migrate suppress +
        // pending coordinator key (rewrite runtime conversation id). Do not
        // clear — identity replacement / rebind is the clear path.
        pendingCancel: (() => {
          const pending = from.pendingCancel ?? to.pendingCancel
          if (!pending) return null
          return {
            ...pending,
            conversationId: action.toConversationId,
          }
        })(),
        softFence: from.softFence || to.softFence,
        ownerPreserve: from.ownerPreserve || to.ownerPreserve,
        batchBoundaryIndex: from.batchBoundaryIndex ?? to.batchBoundaryIndex,
        batchBoundaryPrefixHash:
          from.batchBoundaryPrefixHash ?? to.batchBoundaryPrefixHash,
        // OR, like the other "something is still outstanding" flags above: the
        // draft key is the one the panel arms, but neither side's unrendered
        // content stops being unrendered because the row got a real id, and
        // the plain spread would silently drop the target's.
        pendingOutOfTurnContent:
          from.pendingOutOfTurnContent || to.pendingOutOfTurnContent,
        pendingCancelledTurnReports:
          from.pendingCancelledTurnReports ?? to.pendingCancelledTurnReports,
      }

      const nextByConversationId = new Map(state.byConversationId)
      nextByConversationId.delete(action.fromConversationId)
      nextByConversationId.set(action.toConversationId, merged)

      const nextExternalIndex = rebuildExternalIdIndex(
        nextByConversationId,
        state.conversationIdByExternalId
      )

      // Drop both ids so the next select recomputes under the new conversation
      // id (keys rewrite with the new id). Never copy cache entries across.
      historicalTimelineCache.delete(action.fromConversationId)
      historicalTimelineCache.delete(action.toConversationId)

      return {
        byConversationId: nextByConversationId,
        conversationIdByExternalId: nextExternalIndex,
      }
    }

    case "PATCH_TURN_METADATA": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current || current.localTurns.length === 0) return state

      const patchedTurns = [...current.localTurns]
      let changed = false
      for (const patch of action.turnPatches) {
        const turn = patchedTurns[patch.index]
        if (!turn) continue
        const newUsage =
          patch.usage === undefined ? turn.usage : (turn.usage ?? patch.usage)
        const newDuration =
          patch.duration_ms === undefined
            ? turn.duration_ms
            : (turn.duration_ms ?? patch.duration_ms)
        const newModel =
          patch.model === undefined ? turn.model : (turn.model ?? patch.model)
        const newReasoningEffort =
          patch.reasoning_effort === undefined
            ? turn.reasoning_effort
            : (turn.reasoning_effort ?? patch.reasoning_effort)
        const newCompletedAt =
          patch.completed_at === undefined
            ? turn.completed_at
            : (turn.completed_at ?? patch.completed_at)
        const newSourceTurnId =
          patch.source_turn_id === undefined
            ? turn.source_turn_id
            : (turn.source_turn_id ?? patch.source_turn_id)
        const newAgentMessageId =
          patch.agent_message_id === undefined
            ? turn.agent_message_id
            : (turn.agent_message_id ?? patch.agent_message_id)
        const toolMetaById =
          patch.tool_meta && patch.tool_meta.length > 0
            ? new Map(
                patch.tool_meta.map((item) => [item.tool_use_id, item.meta])
              )
            : null
        let nextBlocks = turn.blocks
        if (toolMetaById) {
          let blocksChanged = false
          nextBlocks = turn.blocks.map((block) => {
            if (
              block.type === "tool_use" &&
              block.tool_use_id &&
              toolMetaById.has(block.tool_use_id)
            ) {
              const nextMeta = toolMetaById.get(block.tool_use_id) ?? null
              if (!sameJsonValue(block.meta ?? null, nextMeta)) {
                blocksChanged = true
                return { ...block, meta: nextMeta }
              }
            }
            return block
          })
          if (!blocksChanged) nextBlocks = turn.blocks
        }
        if (
          newUsage !== turn.usage ||
          newDuration !== turn.duration_ms ||
          newModel !== turn.model ||
          newReasoningEffort !== turn.reasoning_effort ||
          newCompletedAt !== turn.completed_at ||
          nextBlocks !== turn.blocks ||
          newSourceTurnId !== turn.source_turn_id ||
          newAgentMessageId !== turn.agent_message_id
        ) {
          patchedTurns[patch.index] = {
            ...turn,
            blocks: nextBlocks,
            usage: newUsage,
            duration_ms: newDuration,
            model: newModel,
            reasoning_effort: newReasoningEffort,
            completed_at: newCompletedAt,
            source_turn_id: newSourceTurnId,
            agent_message_id: newAgentMessageId,
          }
          changed = true
        }
      }

      if (!changed && !action.sessionStats) return state

      const patchedDetail =
        current.detail && action.sessionStats
          ? { ...current.detail, session_stats: action.sessionStats }
          : current.detail

      return updateSessionInState(state, action.conversationId, () => ({
        ...current,
        localTurns: changed ? patchedTurns : current.localTurns,
        detail: patchedDetail,
        sessionStats: action.sessionStats ?? current.sessionStats,
      }))
    }

    case "SET_PENDING_CLEANUP":
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        pendingCleanup: action.pendingCleanup,
      }))

    case "SET_LIVE_OWNS_ACTIVE_TURN": {
      const current = state.byConversationId.get(action.conversationId)
      // No-op (don't materialize a session) when clearing an absent one with
      // no kickoff text to record.
      if (!current && !action.value && action.kickoffText == null) return state
      // `undefined` kickoffText leaves the stored value untouched.
      const nextKickoff =
        action.kickoffText !== undefined
          ? action.kickoffText
          : (current?.delegationKickoffText ?? null)
      if (
        current &&
        current.liveOwnsActiveTurn === action.value &&
        current.delegationKickoffText === nextKickoff
      ) {
        return state
      }
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        liveOwnsActiveTurn: action.value,
        delegationKickoffText: nextKickoff,
      }))
    }

    case "SET_ACP_LOAD_ERROR":
      return updateSessionInState(state, action.conversationId, (current) => ({
        ...current,
        acpLoadError: action.error,
      }))

    case "RECORD_TURN_OUTCOME": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      // Idempotency by (connectionId, completionSeq) is enforced in the action
      // layer via `recordedTurnOutcomeKeys` before dispatch.
      const turns = current.localTurns
      const last = turns[turns.length - 1]
      let nextLocal: MessageTurn[]
      if (last?.role === "assistant") {
        // Attach to current-turn trailing assistant (may be empty shell).
        nextLocal = [
          ...turns.slice(0, -1),
          { ...last, outcome: action.outcome },
        ]
      } else {
        // Trailing user (or empty) → outcome-only assistant; never stamp a
        // prior non-trailing assistant (design FE case 13).
        const outcomeOnly: MessageTurn = {
          id: `cancel-outcome:${action.connectionId}:${action.completionSeq}`,
          role: "assistant",
          blocks: [],
          timestamp: new Date().toISOString(),
          outcome: action.outcome,
        }
        nextLocal = [...turns, outcomeOnly]
      }
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        localTurns: nextLocal,
      }))
    }

    case "START_CANCEL_RECONCILE": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      const existing = current.pendingCancel
      if (
        existing &&
        existing.connectionId === action.key.connectionId &&
        existing.completionSeq === action.key.completionSeq &&
        existing.providerTurnId === action.key.providerTurnId
      ) {
        return state
      }
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        pendingCancel: action.key,
        softFence: false,
      }))
    }

    case "RECONCILE_CANCELLED_TURN": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      const pending = current.pendingCancel
      if (
        !pending ||
        pending.connectionId !== action.key.connectionId ||
        pending.completionSeq !== action.key.completionSeq ||
        pending.cancelGeneration !== action.key.cancelGeneration ||
        pending.providerTurnId !== action.key.providerTurnId
      ) {
        return state
      }

      // Branch A/B merge (design Round 4e): empty = no non-empty text/thinking/tool.
      const detailSliceEmpty = !cancelledTurnDetailSliceHasContent(
        action.detail,
        action.key.providerTurnId
      )
      const localSliceEmpty = !cancelledTurnLocalSliceHasContent(current)
      // Branch B: fence matched + detail empty + local non-empty → retain overlays.
      const takeBranchB = detailSliceEmpty && !localSliceEmpty

      if (takeBranchB) {
        // Skip detail install; keep existing detail + overlays; clear pending;
        // enter/keep ownerPreserve so auto-destructive cannot wipe retained local.
        const nextSession: ConversationRuntimeSession = {
          ...current,
          detailLoading: false,
          detailError: null,
          pendingCancel: null,
          softFence: false,
          ownerPreserve: true,
        }
        const nextByConversationId = new Map(state.byConversationId)
        nextByConversationId.set(action.conversationId, nextSession)
        historicalTimelineCache.delete(action.conversationId)
        return {
          byConversationId: nextByConversationId,
          conversationIdByExternalId: state.conversationIdByExternalId,
        }
      }

      // Branch A — Authoritative replace when detail non-empty OR both empty.
      const stampedIncoming = stampUserStopSourceOnFence(
        action.detail,
        action.key.providerTurnId
      )
      const stamped = preserveLoadedHistoryOnRefetch(
        current.detail,
        stampedIncoming
      )
      const detailWatermark = stamped.transcript_watermark ?? null
      const retainedBackground =
        detailWatermark === null
          ? current.backgroundTurns
          : current.backgroundTurns.filter((e) => e.watermark > detailWatermark)
      const agentType = stamped.summary.agent_type
      const delegationActivities = deriveActivitiesFromAssistantTurns(
        stamped.turns,
        agentType
      )
      const nextExternalId = stamped.summary.external_id ?? current.externalId
      const queuedIds = new Set(current.queuedOptimisticTurnIds ?? [])
      const queuedOptimistic = current.optimisticTurns.filter((turn) =>
        queuedIds.has(turn.id)
      )
      const nextSession: ConversationRuntimeSession = {
        ...current,
        detail: stamped,
        detailLoading: false,
        detailError: null,
        delegateSyncError: null,
        externalId: nextExternalId,
        sessionStats: stamped.session_stats ?? current.sessionStats,
        localTurns: [],
        optimisticTurns: queuedOptimistic,
        queuedOptimisticTurnIds: queuedOptimistic.map((turn) => turn.id),
        liveMessage: null,
        backgroundTurns: retainedBackground,
        pendingBackgroundSettlements: current.pendingBackgroundSettlements,
        pendingCleanup: current.pendingCleanup,
        acpLoadError: current.acpLoadError,
        pendingCancel: null,
        softFence: false,
        ownerPreserve: false,
        delegationActivities,
      }
      const nextByConversationId = new Map(state.byConversationId)
      nextByConversationId.set(action.conversationId, nextSession)
      const nextExternalIndex = rebuildExternalIdIndex(
        nextByConversationId,
        state.conversationIdByExternalId
      )
      historicalTimelineCache.delete(action.conversationId)
      return {
        byConversationId: nextByConversationId,
        conversationIdByExternalId: nextExternalIndex,
      }
    }

    case "CLEAR_CANCEL_RECONCILE":
      return updateSessionInState(state, action.conversationId, (current) => {
        if (current.pendingCancel == null) return current
        return { ...current, pendingCancel: null }
      })

    case "ARM_SOFT_FENCE":
      return updateSessionInState(state, action.conversationId, (current) => {
        if (current.softFence) return current
        return { ...current, softFence: true }
      })

    case "SOFT_FENCE_AGE_OUT":
      return updateSessionInState(state, action.conversationId, (current) => {
        // Only transition if soft fence is still active (not already pending /
        // explicitly cleared). Age-out never re-enables auto-destructive.
        if (!current.softFence) return current
        return {
          ...current,
          softFence: false,
          ownerPreserve: true,
        }
      })

    case "ENTER_OWNER_PRESERVE":
      return updateSessionInState(state, action.conversationId, (current) => {
        if (
          current.ownerPreserve &&
          !current.softFence &&
          current.pendingCancel == null
        ) {
          return current
        }
        return {
          ...current,
          softFence: false,
          ownerPreserve: true,
        }
      })

    case "CLEAR_CANCEL_SUPPRESS_FLAGS":
      return updateSessionInState(state, action.conversationId, (current) => {
        if (!current.softFence && !current.ownerPreserve) return current
        return {
          ...current,
          softFence: false,
          ownerPreserve: false,
        }
      })

    case "REMOVE_CONVERSATION": {
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      const nextByConversationId = new Map(state.byConversationId)
      nextByConversationId.delete(action.conversationId)
      const nextExternalIndex = rebuildExternalIdIndex(
        nextByConversationId,
        state.conversationIdByExternalId
      )
      // Drop the historical cache entry so session transcript isn't retained
      // after the conversation is removed from the store map.
      historicalTimelineCache.delete(action.conversationId)
      return {
        byConversationId: nextByConversationId,
        conversationIdByExternalId: nextExternalIndex,
      }
    }

    case "RESET":
      historicalTimelineCache.clear()
      return initialState

    case "TRUNCATE_AT_TURN": {
      // The agent's session was cut back to before the edited message and the
      // edited prompt admitted in the same step: drop the message and
      // everything after it from the view, keeping the new prompt (and any
      // reply already streamed to it), and anchor the new batch on what is
      // left. `truncateAtTurn` only dispatches when the target is found.
      const current = state.byConversationId.get(action.conversationId)
      if (!current) return state
      const target = locateCutTarget(current, action)
      if (!target) return state
      const keepFrom = current.localTurns.findIndex(
        (t) => t.id === action.keepFromTurnId
      )
      const sentTurns =
        keepFrom === -1 ? [] : current.localTurns.slice(keepFrom)
      // An overlay turn (out-of-turn background work) stays only when it
      // provably predates the cut message.
      const cutAt = Date.parse(target.timestamp)
      const keepOverlay = (entry: BackgroundOverlayEntry) => {
        const at = Date.parse(entry.turn.timestamp)
        return Number.isFinite(at) && Number.isFinite(cutAt) && at < cutAt
      }
      if (target.where === "local") {
        // Everything before it in `localTurns`, and the whole `detail`, stays;
        // so does the batch anchor the kept turns were sent under.
        return updateSessionInState(state, action.conversationId, (s) => ({
          ...s,
          localTurns: [...s.localTurns.slice(0, target.index), ...sentTurns],
          backgroundTurns: s.backgroundTurns.filter(keepOverlay),
          detailLoading: false,
        }))
      }
      const detail = current.detail
      if (!detail) return state
      // A reload that landed after the admission may already hold the new
      // prompt, stamped as the in-flight one: it stays, as history the batch
      // opens after (the same reading `batchStartCapture` gives it).
      // Only when it IS that prompt — the backend stamps the in-flight turn
      // with the client message id it was sent with. A stamp a reload left on
      // an earlier turn that has since finished names a turn the cut drops.
      const stampedId = detail.in_flight_user_turn_id ?? null
      const stamped =
        stampedId === null || stampedId !== action.keepFromTurnId
          ? -1
          : detail.turns.findIndex(
              (t, i) =>
                i > target.index && t.role === "user" && t.id === stampedId
            )
      const kept = [
        ...detail.turns.slice(0, target.index),
        ...(stamped === -1 ? [] : detail.turns.slice(stamped)),
      ]
      const cutDetail: DbConversationDetail = {
        ...detail,
        turns: kept,
        in_flight_user_turn_id: stamped === -1 ? null : stampedId,
        ...(isWindowedDetail(detail)
          ? { turns_total: detail.turns_offset + kept.length }
          : {}),
      }
      const anchor = captureAt(
        cutDetail,
        stamped === -1 ? target.index : target.index + 1
      )
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        detail: cutDetail,
        // `truncateAtTurn` invalidated any fetch still out; its answer will be
        // dropped, so nothing else would clear the flag.
        detailLoading: false,
        // Every live turn and background overlay before the new prompt came
        // after the cut message.
        localTurns: sentTurns,
        backgroundTurns: s.backgroundTurns.filter(keepOverlay),
        historyAssistantBaseline: anchor.baseline,
        batchBoundaryIndex: anchor.boundaryIndex,
        batchBoundaryPrefixHash: anchor.boundaryHash,
      }))
    }

    case "MARK_OPTIMISTIC_UNSENT":
      return updateSessionInState(state, action.conversationId, (s) =>
        s.optimisticTurns.some((t) => t.id === action.id)
          ? {
              ...s,
              unsentOptimisticIds: [
                ...(s.unsentOptimisticIds ?? []),
                action.id,
              ],
            }
          : s
      )

    case "REQUEST_BATCH_REBASE":
      return updateSessionInState(state, action.conversationId, (s) => ({
        ...s,
        rebaseBatchOnNextLoad: true,
        pendingDropLiveTurnIds: [
          ...(s.pendingDropLiveTurnIds ?? []),
          ...action.dropLiveTurnIds,
        ],
      }))
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Store wiring
// ─────────────────────────────────────────────────────────────────────────

export interface RuntimeActions {
  fetchDetail: (conversationId: number) => void
  refetchDetail: (
    conversationId: number,
    options?: {
      preserveLive?: boolean
      dropLiveTurnIds?: string[]
      supersedeAuthoritative?: boolean
    }
  ) => void
  /**
   * Manual Reload: clear any pending cancel fence, then perform an
   * authoritative detail load (may resolve negative runtime ids via
   * `dbConversationId`).
   */
  reloadDetail: (
    conversationId: number,
    options: { reason: "manual_reload" }
  ) => void
  /**
   * Fetch the previous user-turn page and prepend it to `detail.turns`.
   * No-op when `history_window.has_more_before` is false or a page is already
   * loading.
   */
  loadOlderHistory: (conversationId: number) => void
  /**
   * Attach interrupted `TurnOutcome` to the current-turn assistant or an
   * outcome-only turn. Idempotent by `(connectionId, completionSeq)`.
   * Returns whether this call newly recorded the outcome (`recorded`) or the
   * same completion was already accepted (`duplicate` / missing session).
   */
  recordTurnOutcome: (params: {
    conversationId: number
    connectionId: string
    completionSeq: number
    outcome: TurnOutcome
  }) => "recorded" | "duplicate" | "skipped"
  /**
   * Start the abort-fenced cancel reconciliation coordinator (raw detail
   * reads only; applies solely via `RECONCILE_CANCELLED_TURN`).
   */
  startCancelReconcile: (params: {
    conversationId: number
    connectionId: string
    completionSeq: number
    providerTurnId: string
    activeTurnToken?: string | null
    sessionId?: string | null
    followerConversationIds?: readonly number[]
  }) => void
  /** Clear pending cancel key + stop coordinator timers (lifecycle table). */
  clearCancelReconcile: (conversationId: number) => void
  /**
   * Load one page of older history above the current window and prepend it
   * (reverse infinite scroll). No-op unless the loaded detail is windowed
   * with `turns_offset > 0`; single-flight per session.
   */
  loadOlderTurns: (conversationId: number) => void
  /**
   * Page older history in until global turn `throughIndex` is loaded (the
   * message navigator's jump to a message above the window). Resolves whether
   * it got there; see the implementation for when it gives up.
   */
  loadOlderTurnsThrough: (
    conversationId: number,
    throughIndex: number
  ) => Promise<boolean>
  /**
   * Record that turn content reached the wire while this session was not
   * prompting and was dropped unrendered (see `pendingOutOfTurnContent`).
   * Idempotent and O(1) once set — it is called per streamed token.
   */
  markOutOfTurnContent: (conversationId: number) => void
  /**
   * Poll a passively-viewed conversation's persisted detail into sync after its
   * turn completed on another client. No-op unless the session is open and this
   * client is a pure viewer of it (never touches an owner's in-memory reply).
   */
  syncViewerDetail: (conversationId: number) => void
  /**
   * After ACP `end_turn`, recover missing final text from a settled transcript
   * whose last reply is strictly richer than the promoted live fragments.
   * Empty / still-stub reads are not committed over `localTurns`.
   */
  hydrateSettledTurnFromTranscript: (conversationId: number) => void
  /**
   * Bounded poll that converges a delegated child's terminal transcript into
   * persisted detail without dropping live/local content mid-window.
   */
  syncDelegateTerminalDetail: (conversationId: number) => void
  syncTurnMetadata: (
    dbConversationId: number,
    runtimeConversationId?: number
  ) => () => void
  completeTurn: (
    conversationId: number,
    liveMessage?: LiveMessage | null
  ) => void
  /**
   * Record that the turn running in the conversations bound to agent session
   * `externalId` ended while this client was not receiving its events (a
   * reconnect's snapshot, or the connection gone). Their next `completeTurn`
   * then reads the reply from the transcript instead of settling on the part
   * that arrived before the gap. See `unseenTurnEnds`.
   */
  markTurnEndUnseen: (externalId: string) => void
  appendOptimisticTurn: (
    conversationId: number,
    turn: MessageTurn,
    turnToken: string,
    options?: { queuePending?: boolean }
  ) => void
  /** `opts.alsoPromoted`: see `REMOVE_OPTIMISTIC_TURN`. */
  removeOptimisticTurn: (
    conversationId: number,
    id: string,
    opts?: { alsoPromoted?: boolean }
  ) => void
  /** Note that an optimistic turn's send never went out (see
   *  `unsentOptimisticIds`). */
  markOptimisticUnsent: (conversationId: number, id: string) => void
  /** Drop the edited message and every turn after it from the view
   *  (`TRUNCATE_AT_TURN`): what its rewind cut from the agent's session.
   *  Returns whether the message was found to cut at. */
  truncateAtTurn: (
    conversationId: number,
    cut: {
      turnId: string
      agentMessageId: string
      keepFromTurnId: string
      /** The live turns that predate the cut, dropped by the next load when
       *  the message is not found to cut at. */
      staleLiveTurnIds: string[]
    }
  ) => boolean
  /** A `user_message` / `prompt_rewritten` echo of a prompt; `marks` are
   *  its extension traces (see `ViewerUserTurnMarks`). The fork cancel path
   *  still passes `{ preserveCancelOwnership }` as the same argument. */
  appendViewerUserTurn: (
    conversationId: number,
    turn: MessageTurn,
    marksOrOptions?: ViewerUserTurnMarks | { preserveCancelOwnership?: boolean }
  ) => void
  /**
   * Ask the backend for the original of rewritten prompt `sendId` ("view
   * original"; on a reload, also what tells which extensions rewrote it).
   * Once per send id; a failure leaves it unknown, to ask again later.
   */
  loadPromptOriginal: (conversationId: number, sendId: string) => Promise<void>
  /** A mid-turn note an extension rewrote (`feedback_submitted` with a
   *  `rewrite`), steered into the running turn: marks the user turn it shows
   *  as, with the original the note carries (it has no stored one). */
  noteSteerRewrite: (
    conversationId: number,
    noteId: string,
    rewrite: FeedbackRewrite
  ) => void
  applyBackgroundActivity: (
    conversationId: number,
    turns: MessageTurn[],
    watermark: number,
    transcriptReset?: boolean
  ) => boolean
  resolveBackgroundTask: (
    conversationId: number,
    settlement: PendingBackgroundSettlement
  ) => void
  applyBackgroundTaskProgress: (
    conversationId: number,
    toolUseId: string,
    meta: Record<string, unknown>
  ) => void
  /** Settle a stopped turn's cards from the reports the agent sent after the
   *  turn ended (see `APPLY_CANCELLED_TURN_REPORTS`). */
  applyCancelledTurnReports: (
    conversationId: number,
    reports: CancelledTurnReports
  ) => void
  setLiveMessage: (
    conversationId: number,
    liveMessage: LiveMessage | null,
    isLive?: boolean,
    /** Optional ACP delivery IDs for streaming-perf attribution (P0). */
    deliveryIds?: readonly number[]
  ) => void
  setExternalId: (conversationId: number, externalId: string | null) => void
  setDbConversationId: (
    conversationId: number,
    dbConversationId: number | null
  ) => void
  setSyncState: (
    conversationId: number,
    syncState: ConversationSyncState
  ) => void
  migrateConversation: (
    fromConversationId: number,
    toConversationId: number
  ) => void
  setPendingCleanup: (conversationId: number, pendingCleanup: boolean) => void
  setAcpLoadError: (conversationId: number, error: string | null) => void
  setLiveOwnsActiveTurn: (
    conversationId: number,
    value: boolean,
    kickoffText?: string | null
  ) => void
  removeConversation: (conversationId: number) => void
  reset: () => void
}

interface ConversationRuntimeStore extends ConversationRuntimeState {
  actions: RuntimeActions
}

/** Shape returned by the `useConversationRuntime()` compatibility shim. */
export interface ConversationRuntimeContextValue extends RuntimeActions {
  getSession: (conversationId: number) => ConversationRuntimeSession | null
  getConversationIdByExternalId: (externalId: string) => number | null
  getTimelineTurns: (conversationId: number) => ConversationTimelineTurn[]
}

// Per-conversation fetch-generation counter. Each fetchDetail / refetchDetail /
// removeConversation bumps the counter for that conversationId; an outstanding
// fetch captures the value it was issued with and refuses to dispatch its
// success/error if the counter has moved on. Closes the stale-response-overwrite
// and resurrection-after-remove races. Cells are kept indefinitely (small int
// per conversation); a cleanup sweep isn't needed for the expected cardinality.
const fetchGeneration = new Map<number, number>()
const historyPageGeneration = new Map<number, number>()
const authoritativeFetchGeneration = new Map<number, number>()

// Monotonic across resets. Clearing the map must not let a fetch that started
// before the reset reuse the next test's (or the next session's) generation 1
// and commit a stale detail over it.
let fetchGenerationEpoch = 0

function bumpFetchGeneration(conversationId: number): number {
  fetchGenerationEpoch += 1
  fetchGeneration.set(conversationId, fetchGenerationEpoch)
  return fetchGenerationEpoch
}

function isLatestGeneration(
  conversationId: number,
  generation: number
): boolean {
  return fetchGeneration.get(conversationId) === generation
}

let historyPageGenerationEpoch = 0

function bumpHistoryPageGeneration(conversationId: number): number {
  historyPageGenerationEpoch += 1
  historyPageGeneration.set(conversationId, historyPageGenerationEpoch)
  return historyPageGenerationEpoch
}

function isLatestHistoryPageGeneration(
  conversationId: number,
  generation: number
): boolean {
  return historyPageGeneration.get(conversationId) === generation
}

function invalidateOutstandingDetailRequests(): void {
  for (const conversationId of fetchGeneration.keys()) {
    bumpFetchGeneration(conversationId)
  }
  for (const conversationId of historyPageGeneration.keys()) {
    bumpHistoryPageGeneration(conversationId)
  }
}

// Dedicated generation (not fetchGeneration): bumps on new prompt, remove,
// rebind, backend identity reset, Manual Reload start, coordinator success,
// and coordinator terminal failure (retry exhaustion).
const cancelGenerationById = new Map<number, number>()
// Active coordinator cancel fns (stop timers + in-flight attempt).
const cancelReconcileCancels = new Map<number, () => void>()
/**
 * Live cancel-reconcile coordinator runtime (attempt budget + delay deadline).
 * Rekeyed on runtime-key migration so the attempt index is preserved.
 */
interface CancelReconcileRuntime {
  conversationId: number
  key: CancelCompletionKey
  /** Next attempt index to run (0..CANCEL_RECONCILE_DELAYS_MS.length-1). */
  nextAttemptIndex: number
  timer: ReturnType<typeof setTimeout> | null
  /** Absolute ms deadline for the pending delay timer (null if none). */
  timerDueAt: number | null
  cancelled: boolean
}
const cancelReconcileRuntimes = new Map<number, CancelReconcileRuntime>()
// Soft-fence age-out timers (Stop → 30s → ownerPreserve when no envelope).
const softFenceTimers = new Map<number, ReturnType<typeof setTimeout>>()
/** Absolute ms deadline for soft-fence age-out (preserved across migrate). */
const softFenceDeadlineById = new Map<number, number>()
// Idempotency for RECORD_TURN_OUTCOME: conversationId → `connectionId\0seq`.
const recordedTurnOutcomeKeys = new Map<number, string>()
/**
 * Completions accepted as outcome-only / ownerPreserve (missing provider or
 * unbound detail id). Terminal for coordinator start — redelivery after
 * migrate/bind must not start cancel reconcile.
 * Keyed by `connectionId\0completionSeq` (not runtime conversation id).
 */
const userStopNoCoordinatorCompletions = new Set<string>()

interface UserStopCompletionFollowerFence {
  runtimeConversationId: number
  externalId: string | null
  activeTurnToken: string | null
  cancelGeneration: number
}

interface UserStopCompletionRegistry {
  ownerRuntimeConversationId: number
  connectionId: string
  completionSeq: number
  providerTurnId: string
  sessionId: string | null
  followers: Map<number, UserStopCompletionFollowerFence>
}

const userStopCompletionRegistries = new Map<
  string,
  UserStopCompletionRegistry
>()

function detachRuntimeFromUserStopCompletionRegistries(
  runtimeConversationId: number,
  transferOwner = true
): void {
  const transfers: Array<{
    owner: UserStopCompletionFollowerFence
    registry: UserStopCompletionRegistry
    followers: number[]
  }> = []
  for (const [completionKey, registry] of userStopCompletionRegistries) {
    if (registry.ownerRuntimeConversationId === runtimeConversationId) {
      userStopCompletionRegistries.delete(completionKey)
      if (!transferOwner) continue
      const candidates = [...registry.followers.values()].filter((fence) => {
        const session = useConversationRuntimeStore
          .getState()
          .byConversationId.get(fence.runtimeConversationId)
        if (!session || session.externalId !== fence.externalId) return false
        if (
          registry.sessionId != null &&
          session.externalId != null &&
          session.externalId !== registry.sessionId
        ) {
          return false
        }
        if (
          recordedTurnOutcomeKeys.get(fence.runtimeConversationId) !==
            completionKey ||
          getCancelGeneration(fence.runtimeConversationId) !==
            fence.cancelGeneration
        ) {
          return false
        }
        if (
          fence.activeTurnToken != null &&
          session.activeTurnToken != null &&
          session.activeTurnToken !== fence.activeTurnToken
        ) {
          return false
        }
        return (
          resolvePersistedConversationId(session, fence.runtimeConversationId) >
          0
        )
      })
      candidates.sort((a, b) => {
        const rank = (fence: UserStopCompletionFollowerFence) => {
          const session = useConversationRuntimeStore
            .getState()
            .byConversationId.get(fence.runtimeConversationId)
          const persistedId = resolvePersistedConversationId(
            session,
            fence.runtimeConversationId
          )
          return fence.runtimeConversationId > 0 &&
            fence.runtimeConversationId === persistedId
            ? 0
            : fence.runtimeConversationId > 0
              ? 1
              : 2
        }
        return (
          rank(a) - rank(b) || a.runtimeConversationId - b.runtimeConversationId
        )
      })
      const owner = candidates[0]
      if (owner) {
        transfers.push({
          owner,
          registry,
          followers: candidates
            .slice(1)
            .map((fence) => fence.runtimeConversationId),
        })
      }
    } else {
      registry.followers.delete(runtimeConversationId)
    }
  }
  for (const { owner, registry, followers } of transfers) {
    useConversationRuntimeStore.getState().actions.startCancelReconcile({
      conversationId: owner.runtimeConversationId,
      connectionId: registry.connectionId,
      completionSeq: registry.completionSeq,
      providerTurnId: registry.providerTurnId,
      activeTurnToken: owner.activeTurnToken,
      sessionId: registry.sessionId,
      followerConversationIds: followers,
    })
  }
}

function migrateUserStopCompletionRegistries(
  fromConversationId: number,
  toConversationId: number
): void {
  for (const registry of userStopCompletionRegistries.values()) {
    if (registry.ownerRuntimeConversationId === fromConversationId) {
      registry.ownerRuntimeConversationId = toConversationId
    }
    const follower = registry.followers.get(fromConversationId)
    registry.followers.delete(fromConversationId)
    if (registry.ownerRuntimeConversationId === toConversationId) {
      registry.followers.delete(toConversationId)
      continue
    }
    if (!follower) continue
    registry.followers.set(toConversationId, {
      ...follower,
      runtimeConversationId: toConversationId,
      cancelGeneration: getCancelGeneration(toConversationId),
    })
  }
}

function userStopCompletionIdentityKey(
  connectionId: string,
  completionSeq: number
): string {
  return `${connectionId}\0${completionSeq}`
}

/** Mark a user_stop completion as terminal no-coordinator (unbound / no provider). */
export function markUserStopNoCoordinatorCompletion(
  connectionId: string,
  completionSeq: number
): void {
  userStopNoCoordinatorCompletions.add(
    userStopCompletionIdentityKey(connectionId, completionSeq)
  )
}

/** Whether this completion was already accepted without starting a coordinator. */
export function isUserStopNoCoordinatorCompletion(
  connectionId: string,
  completionSeq: number
): boolean {
  return userStopNoCoordinatorCompletions.has(
    userStopCompletionIdentityKey(connectionId, completionSeq)
  )
}
/**
 * Ownership fence for dual-path cancel envelopes, snapshotted when the user
 * invokes Cancel (before `turn_complete` may arrive late).
 *
 * Uses **monotonic `cancelGeneration`** (not only nullable `activeTurnToken`):
 * a next prompt bumps generation, so a late envelope after that prompt — even
 * after the next turn has completed and cleared `activeTurnToken` — is still
 * rejected and cannot stamp or reconcile under the newer transcript.
 */
interface UserStopOwnership {
  activeTurnToken: string | null
  cancelGeneration: number
}

const userStopOwnershipById = new Map<number, UserStopOwnership>()

function getCancelGeneration(conversationId: number): number {
  return cancelGenerationById.get(conversationId) ?? 0
}

function bumpCancelGeneration(conversationId: number): number {
  const next = getCancelGeneration(conversationId) + 1
  cancelGenerationById.set(conversationId, next)
  return next
}

/**
 * Unified exclusive-path predicate for automatic destructive detail commits:
 * soft fence OR pending cancel coordinator OR durable owner_preserve.
 */
export function cancelDestructiveSuppress(
  session: ConversationRuntimeSession | undefined | null
): boolean {
  if (!session) return false
  return (
    session.softFence === true ||
    session.pendingCancel != null ||
    session.ownerPreserve === true
  )
}

/**
 * Whether Stop targets an in-flight prompt (idle Cancel must not arm soft fence).
 *
 * Uses real current-prompt signals only. Do **not** treat `liveOwnsActiveTurn`
 * alone as active: that flag is a read-only delegation-child timeline/dedup
 * marker retained through `COMPLETE_TURN` and can remain true after the turn
 * is already idle/promoted.
 */
function sessionHasActivePrompt(session: ConversationRuntimeSession): boolean {
  return (
    session.activeTurnToken != null ||
    session.liveMessage != null ||
    session.syncState === "awaiting_persist" ||
    session.optimisticTurns.length > 0
  )
}

function stopSoftFenceTimer(conversationId: number): void {
  const timer = softFenceTimers.get(conversationId)
  if (timer != null) {
    clearTimeout(timer)
    softFenceTimers.delete(conversationId)
  }
  softFenceDeadlineById.delete(conversationId)
}

function clearSoftFenceTimersAll(): void {
  for (const timer of softFenceTimers.values()) {
    clearTimeout(timer)
  }
  softFenceTimers.clear()
  softFenceDeadlineById.clear()
}

/**
 * Arm soft-fence age-out. Pass `deadlineAt` (epoch ms) to preserve remaining
 * time across runtime-key migration; otherwise schedules a fresh 30s window.
 */
function scheduleSoftFenceAgeOut(runtimeId: number, deadlineAt?: number): void {
  // Clear timer only (keep deadline if we are about to rewrite it).
  const existingTimer = softFenceTimers.get(runtimeId)
  if (existingTimer != null) {
    clearTimeout(existingTimer)
    softFenceTimers.delete(runtimeId)
  }
  const due = deadlineAt ?? Date.now() + SOFT_FENCE_AGE_OUT_MS
  softFenceDeadlineById.set(runtimeId, due)
  const delay = Math.max(0, due - Date.now())
  const timer = setTimeout(() => {
    if (softFenceTimers.get(runtimeId) !== timer) return
    softFenceTimers.delete(runtimeId)
    softFenceDeadlineById.delete(runtimeId)
    const cur = useConversationRuntimeStore
      .getState()
      .byConversationId.get(runtimeId)
    if (!cur?.softFence) return
    useConversationRuntimeStore.setState((state) =>
      reducer(state, { type: "SOFT_FENCE_AGE_OUT", conversationId: runtimeId })
    )
  }, delay)
  softFenceTimers.set(runtimeId, timer)
}

/**
 * Resolve the runtime session map key for cancel ownership.
 * Draft-originated sessions stay under a negative `effectiveConversationId`
 * even after a positive `dbConversationId` is bound; prefer an existing map
 * entry, then a session whose `dbConversationId` matches a positive id.
 */
export function resolveRuntimeConversationIdForOwnership(
  conversationId: number
): number | null {
  const state = useConversationRuntimeStore.getState()
  if (state.byConversationId.has(conversationId)) return conversationId
  for (const [id, session] of state.byConversationId) {
    if (session.dbConversationId === conversationId) return id
  }
  return null
}

/**
 * Snapshot cancel-time ownership (token + cancelGeneration) for the runtime
 * session. Accepts either the runtime map key or a positive DB id that is only
 * bound as `dbConversationId` on a virtual/negative session.
 * Called from the ACP cancel path before the backend emits `turn_complete`.
 *
 * When Cancel targets an **active prompt**, also arms the soft cancel fence
 * (pre-envelope suppress). Idle Cancel only snapshots ownership and does **not**
 * arm soft fence.
 */
export function noteUserStopTurnOwnership(conversationId: number): void {
  const runtimeId = resolveRuntimeConversationIdForOwnership(conversationId)
  if (runtimeId == null) return
  const store = useConversationRuntimeStore.getState()
  const session = store.byConversationId.get(runtimeId)
  if (!session) return
  userStopOwnershipById.set(runtimeId, {
    activeTurnToken: session.activeTurnToken,
    cancelGeneration: getCancelGeneration(runtimeId),
  })

  if (!sessionHasActivePrompt(session)) return

  // Soft fence: suppress automatic destructive commits before envelope.
  // Cancel competing automatic detail owners (same as coordinator start).
  cancelViewerDetailSync(runtimeId)
  delegateTerminalSyncCancels.get(runtimeId)?.()

  useConversationRuntimeStore.setState((state) =>
    reducer(state, { type: "ARM_SOFT_FENCE", conversationId: runtimeId })
  )
  scheduleSoftFenceAgeOut(runtimeId)
}

/**
 * Enter durable `ownerPreserve` (and clear soft fence). Used when accepted
 * `user_stop` cannot start a coordinator (missing provider id / unbound detail
 * id) and by coordinator retry exhaustion. Does not clear `pendingCancel` —
 * callers that need that must clear the key first.
 */
export function enterOwnerPreserve(conversationId: number): void {
  const runtimeId =
    resolveRuntimeConversationIdForOwnership(conversationId) ?? conversationId
  stopSoftFenceTimer(runtimeId)
  if (!useConversationRuntimeStore.getState().byConversationId.has(runtimeId)) {
    return
  }
  useConversationRuntimeStore.setState((state) =>
    reducer(state, {
      type: "ENTER_OWNER_PRESERVE",
      conversationId: runtimeId,
    })
  )
}

/** @internal Test helper — ownership record for a conversation (runtime key). */
export function __getUserStopOwnershipForTests(
  conversationId: number
): UserStopOwnership | undefined {
  if (process.env.NODE_ENV !== "test") return undefined
  const runtimeId =
    resolveRuntimeConversationIdForOwnership(conversationId) ?? conversationId
  return userStopOwnershipById.get(runtimeId)
}

/** @internal Test helper — current cancelGeneration for a conversation. */
export function __getCancelGenerationForTests(conversationId: number): number {
  if (process.env.NODE_ENV !== "test") return 0
  const runtimeId =
    resolveRuntimeConversationIdForOwnership(conversationId) ?? conversationId
  return getCancelGeneration(runtimeId)
}

/**
 * Whether a late user_stop envelope is stale: cancelGeneration has advanced
 * past the value snapshotted at Stop (next prompt / lifecycle invalidation).
 */
export function isStaleUserStopEnvelope(conversationId: number): boolean {
  const runtimeId =
    resolveRuntimeConversationIdForOwnership(conversationId) ?? conversationId
  const owned = userStopOwnershipById.get(runtimeId)
  if (!owned) return false
  if (!useConversationRuntimeStore.getState().byConversationId.has(runtimeId)) {
    return true
  }
  return getCancelGeneration(runtimeId) !== owned.cancelGeneration
}

/** Whether this runtime still owns the exact turn snapshotted at Cancel. */
export function hasCurrentUserStopTurnOwnership(
  conversationId: number,
  activeTurnToken: string | null
): boolean {
  const runtimeId =
    resolveRuntimeConversationIdForOwnership(conversationId) ?? conversationId
  const owned = userStopOwnershipById.get(runtimeId)
  return (
    owned != null &&
    activeTurnToken != null &&
    owned.activeTurnToken === activeTurnToken &&
    useConversationRuntimeStore.getState().byConversationId.has(runtimeId) &&
    getCancelGeneration(runtimeId) === owned.cancelGeneration
  )
}

/** Token to fence cancel reconcile / outcome for the cancelled completion. */
export function getUserStopFenceToken(
  conversationId: number
): string | null | undefined {
  const runtimeId =
    resolveRuntimeConversationIdForOwnership(conversationId) ?? conversationId
  const owned = userStopOwnershipById.get(runtimeId)
  if (owned) return owned.activeTurnToken
  const session = useConversationRuntimeStore
    .getState()
    .byConversationId.get(runtimeId)
  return session?.activeTurnToken
}

function stopCancelReconcileTimers(conversationId: number): void {
  const cancel = cancelReconcileCancels.get(conversationId)
  if (cancel) cancel()
}

/**
 * Rekey an active cancel-reconcile runtime to a new conversation id without
 * resetting the attempt budget or discarding the remaining delay.
 * Returns true if a runtime was moved.
 */
function rekeyCancelReconcileRuntime(
  fromConversationId: number,
  toConversationId: number
): boolean {
  if (fromConversationId === toConversationId) return false
  const runtime = cancelReconcileRuntimes.get(fromConversationId)
  if (!runtime || runtime.cancelled) return false

  // Drop any destination coordinator (should be idle on draft→real migrate).
  stopCancelReconcileTimers(toConversationId)

  cancelReconcileRuntimes.delete(fromConversationId)
  cancelReconcileCancels.delete(fromConversationId)

  runtime.conversationId = toConversationId
  runtime.key = {
    ...runtime.key,
    conversationId: toConversationId,
  }
  cancelReconcileRuntimes.set(toConversationId, runtime)

  const cancel = (): void => {
    runtime.cancelled = true
    if (runtime.timer) {
      clearTimeout(runtime.timer)
      runtime.timer = null
      runtime.timerDueAt = null
    }
    if (cancelReconcileCancels.get(toConversationId) === cancel) {
      cancelReconcileCancels.delete(toConversationId)
    }
    if (cancelReconcileRuntimes.get(toConversationId) === runtime) {
      cancelReconcileRuntimes.delete(toConversationId)
    }
  }
  cancelReconcileCancels.set(toConversationId, cancel)

  // Reschedule pending delay with remaining time (same nextAttemptIndex).
  if (runtime.timer != null && runtime.timerDueAt != null) {
    clearTimeout(runtime.timer)
    runtime.timer = null
    const remaining = Math.max(0, runtime.timerDueAt - Date.now())
    const attemptIndex = runtime.nextAttemptIndex
    runtime.timerDueAt = Date.now() + remaining
    runtime.timer = setTimeout(() => {
      runtime.timer = null
      runtime.timerDueAt = null
      if (runtime.cancelled) return
      // Resume the attempt that was waiting (do not advance index).
      runCancelReconcileAttempt(runtime, attemptIndex)
    }, remaining)
  }
  return true
}

/**
 * Execute one coordinator attempt (raw detail read). Uses `runtime` as the
 * mutable identity so mid-flight rekey still applies under the post-migration
 * conversation id. `attemptIndex` is the delay slot being spent.
 */
function reconcileCancelledTurnWithFollowers(
  runtime: CancelReconcileRuntime,
  detail: DbConversationDetail
): number[] {
  const completionKey = userStopCompletionIdentityKey(
    runtime.key.connectionId,
    runtime.key.completionSeq
  )
  const registry = userStopCompletionRegistries.get(completionKey)
  const appliedFollowers: number[] = []

  useConversationRuntimeStore.setState((state) => {
    let next = reducer(state, {
      type: "RECONCILE_CANCELLED_TURN",
      conversationId: runtime.conversationId,
      detail,
      key: runtime.key,
    })
    if (
      !registry ||
      registry.ownerRuntimeConversationId !== runtime.conversationId
    ) {
      return next
    }

    for (const fence of registry.followers.values()) {
      const current = next.byConversationId.get(fence.runtimeConversationId)
      if (!current) continue
      if (current.externalId !== fence.externalId) continue
      if (
        registry.sessionId != null &&
        current.externalId != null &&
        current.externalId !== registry.sessionId
      ) {
        continue
      }
      if (
        recordedTurnOutcomeKeys.get(fence.runtimeConversationId) !==
        completionKey
      ) {
        continue
      }
      if (
        getCancelGeneration(fence.runtimeConversationId) !==
        fence.cancelGeneration
      ) {
        continue
      }
      if (
        fence.activeTurnToken != null &&
        current.activeTurnToken != null &&
        current.activeTurnToken !== fence.activeTurnToken
      ) {
        continue
      }

      const followerKey: CancelCompletionKey = {
        ...runtime.key,
        conversationId: fence.runtimeConversationId,
        activeTurnToken: fence.activeTurnToken,
        cancelGeneration: fence.cancelGeneration,
      }
      next = reducer(next, {
        type: "START_CANCEL_RECONCILE",
        conversationId: fence.runtimeConversationId,
        key: followerKey,
      })
      next = reducer(next, {
        type: "RECONCILE_CANCELLED_TURN",
        conversationId: fence.runtimeConversationId,
        detail,
        key: followerKey,
      })
      appliedFollowers.push(fence.runtimeConversationId)
    }
    return next
  })

  if (registry?.ownerRuntimeConversationId === runtime.conversationId) {
    userStopCompletionRegistries.delete(completionKey)
  }
  return appliedFollowers
}

function runCancelReconcileAttempt(
  runtime: CancelReconcileRuntime,
  attemptIndex: number
): void {
  if (runtime.cancelled) return
  if (!cancelReconcileGatesStillHold(runtime)) return

  const conversationId = runtime.conversationId
  const key = runtime.key
  const session = useConversationRuntimeStore
    .getState()
    .byConversationId.get(conversationId)
  // Resolve persisted fetch id at attempt start (survives runtime-key migrate).
  const fetchId = resolvePersistedConversationId(session, conversationId)
  const pageGeneration = historyPageGeneration.get(conversationId) ?? 0

  // The fence is on the just-aborted tail, but Branch A installs this detail
  // authoritatively. Preserve any older pages the user already loaded.
  getFolderConversation(fetchId, runtimeRefetchHistoryFetchOptions(session))
    .then((detail) => {
      if (runtime.cancelled) return
      if (!cancelReconcileGatesStillHold(runtime)) return
      if (
        runtime.conversationId !== conversationId ||
        (historyPageGeneration.get(conversationId) ?? 0) !== pageGeneration
      ) {
        // Pagination changed the retained prefix while this read was in
        // flight. Retry with the current expanded window before reconciling.
        runCancelReconcileAttempt(runtime, attemptIndex)
        return
      }
      if (!detailHasMatchingCancelFence(detail, key.providerTurnId)) {
        const next = attemptIndex + 1
        if (next < CANCEL_RECONCILE_DELAYS_MS.length) {
          runtime.nextAttemptIndex = next
          scheduleCancelReconcileAttempt(runtime, next)
        } else {
          finishCancelReconcileExhausted(runtime)
        }
        return
      }
      // Fence matched — apply once to the owner and every unchanged follower.
      const appliedFollowers = reconcileCancelledTurnWithFollowers(
        runtime,
        detail
      )
      stopCancelReconcileTimers(runtime.conversationId)
      bumpCancelGeneration(runtime.conversationId)
      for (const followerConversationId of appliedFollowers) {
        bumpCancelGeneration(followerConversationId)
      }
    })
    .catch(() => {
      if (runtime.cancelled) return
      if (!cancelReconcileGatesStillHold(runtime)) return
      const next = attemptIndex + 1
      if (next < CANCEL_RECONCILE_DELAYS_MS.length) {
        runtime.nextAttemptIndex = next
        scheduleCancelReconcileAttempt(runtime, next)
      } else {
        finishCancelReconcileExhausted(runtime)
      }
    })
}

function cancelReconcileGatesStillHold(
  runtime: CancelReconcileRuntime
): boolean {
  if (runtime.cancelled) return false
  const conversationId = runtime.conversationId
  const key = runtime.key
  const cur = useConversationRuntimeStore
    .getState()
    .byConversationId.get(conversationId)
  if (!cur?.pendingCancel) return false
  const p = cur.pendingCancel
  if (
    p.connectionId !== key.connectionId ||
    p.completionSeq !== key.completionSeq ||
    p.cancelGeneration !== key.cancelGeneration ||
    p.providerTurnId !== key.providerTurnId ||
    p.conversationId !== conversationId
  ) {
    return false
  }
  if (getCancelGeneration(conversationId) !== key.cancelGeneration) {
    return false
  }
  if (
    key.activeTurnToken != null &&
    cur.activeTurnToken != null &&
    cur.activeTurnToken !== key.activeTurnToken
  ) {
    return false
  }
  return true
}

function scheduleCancelReconcileAttempt(
  runtime: CancelReconcileRuntime,
  attemptIndex: number
): void {
  if (runtime.cancelled) return
  if (runtime.timer) {
    clearTimeout(runtime.timer)
    runtime.timer = null
  }
  const delay = CANCEL_RECONCILE_DELAYS_MS[attemptIndex]
  runtime.nextAttemptIndex = attemptIndex
  runtime.timerDueAt = Date.now() + delay
  runtime.timer = setTimeout(() => {
    runtime.timer = null
    runtime.timerDueAt = null
    if (runtime.cancelled) return
    runCancelReconcileAttempt(runtime, attemptIndex)
  }, delay)
}

function finishCancelReconcileExhausted(runtime: CancelReconcileRuntime): void {
  if (runtime.cancelled) return
  const conversationId = runtime.conversationId
  userStopCompletionRegistries.delete(
    userStopCompletionIdentityKey(
      runtime.key.connectionId,
      runtime.key.completionSeq
    )
  )
  stopCancelReconcileTimers(conversationId)
  stopSoftFenceTimer(conversationId)
  bumpCancelGeneration(conversationId)
  useConversationRuntimeStore.setState((state) => {
    let next = reducer(state, {
      type: "CLEAR_CANCEL_RECONCILE",
      conversationId,
    })
    next = reducer(next, {
      type: "ENTER_OWNER_PRESERVE",
      conversationId,
    })
    return next
  })
}

function detailHasMatchingCancelFence(
  detail: DbConversationDetail,
  providerTurnId: string
): boolean {
  return detail.turns.some(
    (t) =>
      t.outcome?.status === "interrupted" &&
      t.outcome.stop_reason === "cancelled" &&
      t.outcome.provider_turn_id != null &&
      t.outcome.provider_turn_id === providerTurnId
  )
}

/**
 * Empty-content definition for Branch A/B (design Round 4e):
 * a content block is non-empty iff it has non-empty text/thinking/tool content.
 * Outcome-only metadata does **not** count. Whitespace-only text/thinking is empty.
 */
function contentBlockHasNonEmptyContent(block: ContentBlock): boolean {
  switch (block.type) {
    case "text":
    case "thinking":
      return block.text.trim().length > 0
    case "tool_use":
    case "tool_result":
      return true
    default:
      // image / image_generation / plan are outside the design's empty contract.
      return false
  }
}

function turnsHaveNonEmptyContent(turns: readonly MessageTurn[]): boolean {
  return turns.some((t) => t.blocks.some(contentBlockHasNonEmptyContent))
}

/**
 * Cancelled-turn **detail** slice: turns from after the last user before the
 * matching fence through the **next user boundary** (exclusive), so
 * parser-associated post-abort assistant/tool turns after an outcome-only
 * fence are included. Empty iff no non-empty text/thinking/tool blocks.
 */
function cancelledTurnDetailSliceHasContent(
  detail: DbConversationDetail,
  providerTurnId: string
): boolean {
  let fenceIdx = -1
  for (let i = 0; i < detail.turns.length; i++) {
    const o = detail.turns[i].outcome
    if (
      o?.status === "interrupted" &&
      o.stop_reason === "cancelled" &&
      o.provider_turn_id === providerTurnId
    ) {
      fenceIdx = i
      break
    }
  }
  if (fenceIdx < 0) return false
  let start = 0
  for (let i = fenceIdx; i >= 0; i--) {
    if (detail.turns[i].role === "user") {
      start = i + 1
      break
    }
  }
  // Include content after the fence until the next user (or end of transcript).
  let end = detail.turns.length
  for (let i = fenceIdx + 1; i < detail.turns.length; i++) {
    if (detail.turns[i].role === "user") {
      end = i
      break
    }
  }
  return turnsHaveNonEmptyContent(detail.turns.slice(start, end))
}

/**
 * Cancelled-turn **local** slice: concatenate localTurns + optimisticTurns in
 * promotion order, apply **one** last current-user boundary, then include
 * liveMessage. Empty iff no non-empty text/thinking/tool content
 * (outcome-only ≠ content). Do **not** evaluate local and optimistic trailing
 * slices independently — an old assistant + newer optimistic user is empty.
 */
function cancelledTurnLocalSliceHasContent(
  session: ConversationRuntimeSession
): boolean {
  const combined = [...session.localTurns, ...session.optimisticTurns]
  let lastUser = -1
  for (let i = 0; i < combined.length; i++) {
    if (combined[i].role === "user") lastUser = i
  }
  const afterCurrentUser = combined.slice(lastUser + 1)
  if (turnsHaveNonEmptyContent(afterCurrentUser)) return true
  return liveMessageHasNonEmptyContent(session.liveMessage)
}

function liveMessageHasNonEmptyContent(
  live: LiveMessage | null | undefined
): boolean {
  if (!live) return false
  return live.content.some((block) => {
    if (block.type === "text" || block.type === "thinking") {
      return block.text.trim().length > 0
    }
    if (block.type === "tool_call") return true
    return false
  })
}

/** Carry live `source = "user_stop"` onto the matched interrupted outcome. */
function stampUserStopSourceOnFence(
  detail: DbConversationDetail,
  providerTurnId: string
): DbConversationDetail {
  let changed = false
  const turns = detail.turns.map((t) => {
    if (
      t.outcome?.status === "interrupted" &&
      t.outcome.provider_turn_id === providerTurnId
    ) {
      if (t.outcome.source === "user_stop") return t
      changed = true
      return {
        ...t,
        outcome: {
          ...t.outcome,
          source: "user_stop" as const,
        },
      }
    }
    return t
  })
  return changed ? { ...detail, turns } : detail
}

function resolvePersistedConversationId(
  session: ConversationRuntimeSession | undefined,
  runtimeConversationId: number
): number {
  return session?.dbConversationId ?? runtimeConversationId
}

/** @deprecated Prefer `cancelDestructiveSuppress` — pending alone is incomplete. */
function sessionHasPendingCancel(
  session: ConversationRuntimeSession | undefined | null
): boolean {
  return cancelDestructiveSuppress(session)
}

/**
 * Exact-id sender-echo for APPEND_VIEWER_USER_TURN: the sender's optimistic
 * turn, a promoted local user turn, or a detail turn stamped with the same
 * broadcast id. These are re-deliveries of an already-known prompt — not a
 * new co-controller message — and must keep cancel timers/ownership.
 */
function isExactIdViewerUserEcho(
  session: ConversationRuntimeSession | undefined,
  turnId: string
): boolean {
  if (!session) return false
  return (
    session.optimisticTurns.some((t) => t.id === turnId && t.role === "user") ||
    session.localTurns.some((t) => t.id === turnId && t.role === "user") ||
    (session.detail?.turns.some((t) => t.id === turnId && t.role === "user") ??
      false)
  )
}
// The older-history page in flight per conversation (at most one: paging is
// single-flight), resolving to whether it was prepended. Lets a jump that has
// to page through several windows wait out a page the near-top trigger issued
// instead of giving up on it.
const olderPageRequests = new Map<number, Promise<boolean>>()

// ─── Cross-client viewer detail sync ─────────────────────────────────────
// A conversation whose turn completes on ANOTHER client (this client is only
// VIEWING it) has no live promotion path here: the panel's promotion is edge-
// triggered on the connection's `prompting → connected` transition, which a
// viewer that missed the (short) live stream never observes, and the global
// `conversation://changed` side-channel only patches the sidebar list — not the
// open conversation's detail. So the viewer keeps rendering its stale detail
// (the prompt, no reply). The fix polls the persisted transcript on that nudge.
//
// The catch (verified against the backend): every turn-end signal
// (`conversation://changed` Status, `turn_complete`) fires off the ACP wire
// stop-reason, which RACES the agent CLI flushing its transcript JSONL. Detail
// is a live parse of whatever bytes are on disk, so a single refetch can still
// return the pre-reply transcript. We therefore poll a bounded number of times,
// backing off, and stop as soon as the transcript's last turn is no longer a
// trailing USER turn (Claude/Codex append the assistant reply to the JSONL only
// on completion, so a trailing user turn means the reply is still mid-flush).
const VIEWER_DETAIL_SYNC_DELAYS_MS = [0, 300, 700, 1500, 2500] as const
// Owner hydrate after end_turn when the adapter may omit final text. Delayed so
// completeTurn's in-memory promote is the first paint (no empty-history
// wipe), and so SessionStarted/ConversationLinked bind can land.
const SETTLED_TURN_HYDRATE_DELAYS_MS = [80, 300, 700, 1500, 2500] as const

// A poll that finds a detail load the view started still in flight waits for
// it in steps of this length, up to the cap, before it reads (see
// `syncViewerDetail`).
const VIEWER_DETAIL_SYNC_LOAD_WAIT_STEP_MS = 300
const VIEWER_DETAIL_SYNC_LOAD_WAIT_CAP_MS = 30_000

// ─── Post-turn metadata reparse ──────────────────────────────────────────
// Backoff for `syncTurnMetadata`, which re-reads the agent's transcript after
// a reply settles. It races the same flush the viewer sync above does — the
// ACP turn-end arrives off the wire's stop-reason, while the agent's CLI
// writes its own log afterwards, in batches (deepseek compresses one zstd
// frame per batch, so a reply's `turn/end` — the record carrying its usage AND
// its completion clock — can stay unreadable for several seconds; a longer
// session makes the wait longer still). This used to be two attempts, 1.5s
// then 3s: past 4.5s the reply's footer simply stayed empty (no model, no
// tokens, no time) and every earlier reply of the session stayed unnameable —
// `source_turn_id` is only placeable while the parse is 1:1 with what this
// client streamed, so a parse that is still behind greys out their "fork from
// here" as "not ready yet" for good. Both only recovered by reopening the
// conversation, which re-renders straight from a fresh parse. So the poll now
// backs off across ~30s and stops as soon as the transcript has caught up.
const TURN_METADATA_SYNC_DELAYS_MS = [1500, 3000, 5000, 8000, 13000] as const

// Active viewer-sync polls, keyed by conversationId, so a fresh nudge supersedes
// an in-flight poll (never stacks) and `removeConversation` / store reset can
// cancel a poll whose tab has closed.
const viewerDetailSyncCancels = new Map<number, () => void>()
const settledTurnHydrateCancels = new Map<number, () => void>()

// Separate cancel map so viewer and delegate terminal policies cannot cancel
// each other's ownership accidentally.
const delegateTerminalSyncCancels = new Map<number, () => void>()

// Terminal triggers can fire before the first detail fetch lands (prompting→
// connected edge, access leave task_running, reconnect). While detail is null,
// mark the conversation so any in-flight / seed FETCH_DETAIL_SUCCESS preserves
// live buffers and re-enters terminal convergence after seed.
const pendingDelegateTerminalSync = new Set<number>()

// Assigned once the runtime actions close over `syncDelegateTerminalDetail`.
// Used by detail-fetch success paths that resolve before that function's
// declaration (and by the seed path re-entry).
let resumeDelegateTerminalSync: ((conversationId: number) => void) | null = null

/** Terminal child task statuses that own transcript convergence. */
const TERMINAL_DELEGATE_TASK_STATES = new Set([
  "completed",
  "failed",
  "canceled",
])

function isTerminalDelegateTaskStatus(
  status: string | null | undefined
): boolean {
  return status != null && TERMINAL_DELEGATE_TASK_STATES.has(status)
}

function cancelViewerDetailSync(conversationId: number): void {
  const cancel = viewerDetailSyncCancels.get(conversationId)
  if (cancel) cancel()
}

function cancelSettledTurnHydrate(conversationId: number): void {
  const cancel = settledTurnHydrateCancels.get(conversationId)
  if (cancel) cancel()
}

function cancelAllDetailSyncs(): void {
  for (const cancel of viewerDetailSyncCancels.values()) cancel()
  viewerDetailSyncCancels.clear()
  for (const cancel of settledTurnHydrateCancels.values()) cancel()
  settledTurnHydrateCancels.clear()
  for (const cancel of delegateTerminalSyncCancels.values()) cancel()
  delegateTerminalSyncCancels.clear()
  pendingDelegateTerminalSync.clear()
  for (const cancel of cancelReconcileCancels.values()) cancel()
  cancelReconcileCancels.clear()
}

function schedulePendingDelegateTerminalSync(conversationId: number): void {
  if (!pendingDelegateTerminalSync.has(conversationId)) return
  queueMicrotask(() => {
    if (!pendingDelegateTerminalSync.has(conversationId)) return
    resumeDelegateTerminalSync?.(conversationId)
  })
}

/**
 * After a successful plain detail fetch: resume a pending terminal sync, or
 * auto-start one when the loaded detail is already a terminal delegate.
 *
 * Workspace upserts can call `syncDelegateTerminalDetail` before any runtime
 * session exists — that signal is dropped. Opening the child later must still
 * converge, so first detail success for kind=delegate + terminal task status
 * starts the poll when nothing is already in flight.
 */
function installWorkflowGraphFromDetail(
  conversationId: number,
  detail: DbConversationDetail
): void {
  const session = useConversationRuntimeStore
    .getState()
    .byConversationId.get(conversationId)
  const durableConversationId = resolvePersistedConversationId(
    session,
    conversationId
  )
  // Soft-attach: null/undefined clears only when revision gate allows.
  useWorkflowGraphStore
    .getState()
    .applyFromDetail(durableConversationId, detail.workflow_graph)
}

function afterDetailFetchSuccess(
  conversationId: number,
  detail: DbConversationDetail
): void {
  installWorkflowGraphFromDetail(conversationId, detail)
  if (pendingDelegateTerminalSync.has(conversationId)) {
    schedulePendingDelegateTerminalSync(conversationId)
    return
  }
  if (
    detail.summary.kind !== "delegate" ||
    !isTerminalDelegateTaskStatus(detail.summary.delegation_task_status)
  ) {
    return
  }
  // Do not restart an active terminal poll (reconnect / explicit trigger).
  if (delegateTerminalSyncCancels.has(conversationId)) return
  queueMicrotask(() => {
    if (delegateTerminalSyncCancels.has(conversationId)) return
    resumeDelegateTerminalSync?.(conversationId)
  })
}

const DELEGATE_TERMINAL_SYNC_FAILED =
  "Delegated transcript did not converge before the retry window ended"

// ─── A turn that ended while this client was away ────────────────────────
// `completeTurn` promotes the live copy of a reply and never reads the
// transcript (see the note there): a client that applied every delta of the
// turn already holds the whole reply. One that was not listening when the turn
// ended does not — a phone that put the page in the background mid-reply, a
// laptop that slept (#386). Its re-attach learns that the turn is over from a
// SNAPSHOT (a gap too long to replay), and a finished turn's snapshot carries no
// live message, because the backend drops it at TurnComplete; or the connection
// is gone altogether, idle-swept while nobody watched. The prompting → idle edge
// fires all the same, and what it promotes is only the part of the reply that
// arrived before the socket dropped, settled as if it were the whole reply. No
// later read ever brought in the rest: only reloading the page did.
//
// The connections layer is what can tell such an ending from a watched one, so
// it marks the session (`markTurnEndUnseen`). Its next `completeTurn` still
// promotes what it has, so the head of the reply stays on screen, and then
// reads the reply from the transcript, polled: a reconnect can land just as the
// turn ends, before the agent has written it.
//
// Keyed by runtime conversation id, consumed by `completeTurn`.
const unseenTurnEnds = new Set<number>()
const UNSEEN_TURN_RESYNC_DELAYS_MS = [0, 500, 1500, 3000, 6000, 10000] as const
const unseenTurnResyncCancels = new Map<number, () => void>()

function cancelUnseenTurnResync(conversationId: number): void {
  unseenTurnResyncCancels.get(conversationId)?.()
}

/**
 * Whether a fresh read of the transcript holds everything `promoted` (what the
 * promotion left in `localTurns`, all of which the read replaces) stood for,
 * down to the reply of the turn that ended while this client was away.
 *
 * That reply is the last turn before any prompt the backend reports as still
 * running — a queued follow-up can start one the moment the turn is promoted —
 * and a user turn there means the agent has not written it yet. A reply there
 * is not enough on its own: a transcript that has not recorded the ended round
 * at all ends on an EARLIER round's reply, and loading it would take this
 * round's prompt and partial reply off the screen. So every prompt the batch
 * holds must be on disk too: counted from the batch's start where this window
 * contains it; otherwise (start unknown, or the window was reset past it) the
 * last prompt on disk must be the ended round's own. A batch holding no prompt
 * is a reply whose prompt was already history — a viewer that attached
 * mid-turn — and the reply follows it.
 */
function holdsUnseenTurnReply(
  detail: DbConversationDetail,
  batchBoundaryIndex: number | null,
  promoted: MessageTurn[]
): boolean {
  const turns = detail.turns
  const inFlightId = detail.in_flight_user_turn_id ?? null
  const end =
    inFlightId === null
      ? turns.length
      : turns.findIndex((t) => t.role === "user" && t.id === inFlightId)
  if (end <= 0 || turns[end - 1].role === "user") return false
  const prompts = promoted.filter((t) => t.role === "user")
  const endedPrompt = prompts[prompts.length - 1]
  if (!endedPrompt) return true
  const start =
    batchBoundaryIndex === null
      ? -1
      : batchBoundaryIndex - turnsOffsetOf(detail)
  if (start >= 0) {
    let onDisk = 0
    for (let i = start; i < end; i++) {
      if (turns[i].role === "user") onDisk++
    }
    return onDisk >= prompts.length
  }
  for (let i = end - 1; i >= 0; i--) {
    if (turns[i].role !== "user") continue
    return userTurnContentKey(turns[i]) === userTurnContentKey(endedPrompt)
  }
  return false
}

function holdsExactlyTurns(
  turns: MessageTurn[],
  ids: ReadonlySet<string>
): boolean {
  return turns.length === ids.size && turns.every((t) => ids.has(t.id))
}

// Resolve the RUNTIME-session key for a `conversation://changed` nudge, which
// carries the positive DB id. A tab opened from a draft keeps its virtual
// (negative) runtime key for its whole life while storing the positive id in
// `dbConversationId` (see `conversation-detail-panel.tsx`), so a direct lookup
// by the nudged id misses it — fall back to a scan over the (few) open sessions.
// A positive-keyed session is preferred when both exist. Returns null when no
// open session matches, so a nudge for an unopened conversation cheaply no-ops.
function resolveViewerRuntimeId(
  byConversationId: Map<number, ConversationRuntimeSession>,
  conversationId: number
): number | null {
  if (byConversationId.has(conversationId)) return conversationId
  for (const [key, session] of byConversationId) {
    if (session.dbConversationId === conversationId) return key
  }
  return null
}

// A "pure viewer" holds none of the in-memory copies of a reply that a transcript
// refetch could race and clobber: no in-flight prompt (`awaiting_persist`), no
// live stream (`liveMessage`), and no just-PROMOTED reply that persistence may
// still lag. Only such a session may be refetched from the transcript.
//
// `localTurns` alone is NOT disqualifying: a viewer that streamed an EARLIER turn
// promotes it into `localTurns` too, and that reply is already persisted (it
// completed on the owner before this client observed the edge), so folding it
// from disk is safe. Excluding every `localTurns` would permanently strand such
// a viewer after its first captured turn — reproducing the very bug this sync
// fixes. Only a PROMOTED reply that may still be mid-flush (`completeTurn`'s ~8ms
// write race) must be protected, i.e. `localTurns.length > 0` AND either:
//   - `lastTurnOwned` — this client DROVE the promoted turn (an owner send); its
//     reply lives only in `localTurns` until the transcript catches up; or
//   - `liveOwnsActiveTurn` — a delegation child conversation tab adopted its
//     reply from the wire ahead of persistence (and deliberately does NOT
//     refetch) and owns its promotion/dedup path.
// Both are gated on `localTurns.length > 0`: the pre-promotion streaming phase is
// already covered by `liveMessage`, and a MARKER-ONLY delegation child (the no-
// child-connection fallback that never streams or promotes) has nothing to guard,
// so it must stay eligible to sync on a later completion nudge. The synthesized
// viewer user turn lives in `optimisticTurns` WITHOUT `awaiting_persist`, so it
// never blocks a detail load from replacing it.
//
// Known limitation: a client that DROVE a turn and then passively MISSES every
// later turn (no live stream at all — a co-controlling client drove them) keeps
// `lastTurnOwned` set and stays excluded until a settled fetch (tab switch /
// reopen) clears its `localTurns`. This is deliberate: the alternative — admitting
// a session whose `localTurns` may hold an unflushed reply — reintroduces the
// hardware-evidenced content-drop `completeTurn` documents. The failure is safe
// (stale, never wrong) and self-heals on any refetch or the next observed turn
// (whose promotion re-stamps `lastTurnOwned` false). The common viewer — one that
// never drove a turn — is unaffected.
function isPureViewerSession(session: ConversationRuntimeSession): boolean {
  return (
    session.syncState !== "awaiting_persist" &&
    session.liveMessage === null &&
    !(
      session.localTurns.length > 0 &&
      (session.lastTurnOwned || session.liveOwnsActiveTurn)
    )
  )
}

interface DelegateTerminalSyncAnchor {
  userId: string
  persistedUserId: string | null
  contentKey: string
  minPersistedIndex: number
  alignmentPersistedIndex: number | null
}

function captureDelegateTerminalSyncAnchor(
  state: ConversationRuntimeState,
  conversationId: number
): DelegateTerminalSyncAnchor | null {
  const session = state.byConversationId.get(conversationId)
  if (!session) return null
  const timeline = computeTimeline(state, conversationId)
  let visibleUser: MessageTurn | null = null
  for (let index = timeline.length - 1; index >= 0; index -= 1) {
    if (timeline[index].turn.role === "user") {
      visibleUser = timeline[index].turn
      break
    }
  }
  if (!visibleUser) return null

  const persisted = session.detail?.turns ?? []
  const contentKey = userTurnContentKey(visibleUser)
  let persistedIndex = persisted.findIndex(
    (turn) => turn.role === "user" && turn.id === visibleUser.id
  )
  if (persistedIndex < 0 && session.detail?.in_flight_user_turn_id != null) {
    const inFlightIndex = persisted.findIndex(
      (turn) =>
        turn.role === "user" &&
        turn.id === session.detail?.in_flight_user_turn_id
    )
    if (
      inFlightIndex >= 0 &&
      userTurnContentKey(persisted[inFlightIndex]) === contentKey
    ) {
      persistedIndex = inFlightIndex
    }
  }
  const alignmentPersistedIndex = persistedIndex >= 0 ? persistedIndex : null
  if (persistedIndex < 0) {
    let trailingUserIndex = -1
    for (let index = persisted.length - 1; index >= 0; index -= 1) {
      if (persisted[index].role === "user") {
        trailingUserIndex = index
        break
      }
    }
    const hasAssistantAfter = persisted
      .slice(trailingUserIndex + 1)
      .some((turn) => turn.role === "assistant")
    if (
      trailingUserIndex >= 0 &&
      !hasAssistantAfter &&
      userTurnContentKey(persisted[trailingUserIndex]) === contentKey
    ) {
      persistedIndex = trailingUserIndex
    }
  }
  return {
    userId: visibleUser.id,
    persistedUserId: persistedIndex >= 0 ? persisted[persistedIndex].id : null,
    contentKey,
    minPersistedIndex: persistedIndex >= 0 ? persistedIndex : persisted.length,
    alignmentPersistedIndex,
  }
}

function delegateTerminalDetailConverged(
  detail: DbConversationDetail,
  anchor: DelegateTerminalSyncAnchor | null
): boolean {
  if (!anchor || detail.in_flight_user_turn_id != null) return false
  const start = Math.min(anchor.minPersistedIndex, detail.turns.length)
  let userIndex = detail.turns.findIndex(
    (turn, index) =>
      index >= start &&
      turn.role === "user" &&
      (turn.id === anchor.userId || turn.id === anchor.persistedUserId)
  )
  if (userIndex < 0) {
    userIndex = detail.turns.findIndex(
      (turn, index) =>
        index >= start &&
        turn.role === "user" &&
        userTurnContentKey(turn) === anchor.contentKey
    )
  }
  return (
    userIndex >= 0 &&
    detail.turns.slice(userIndex + 1).some((turn) => turn.role === "assistant")
  )
}

/**
 * Stable two-list merge by turn timestamp (both inputs are already in
 * chronological order within themselves). Ties keep the LEFT list's entry
 * first. Timestamps are parsed (not string-compared) because the parser's
 * RFC3339 output carries variable sub-second precision.
 */
function mergeTimelineByTimestamp(
  a: ConversationTimelineTurn[],
  b: ConversationTimelineTurn[]
): ConversationTimelineTurn[] {
  if (a.length === 0) return b
  if (b.length === 0) return a
  const at = a.map((e) => Date.parse(e.turn.timestamp) || 0)
  const bt = b.map((e) => Date.parse(e.turn.timestamp) || 0)
  const merged: ConversationTimelineTurn[] = []
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (at[i] <= bt[j]) {
      merged.push(a[i])
      i += 1
    } else {
      merged.push(b[j])
      j += 1
    }
  }
  while (i < a.length) {
    merged.push(a[i])
    i += 1
  }
  while (j < b.length) {
    merged.push(b[j])
    j += 1
  }
  return merged
}

// Runs for every timeline entry on every streaming token, so avoid
// `JSON.stringify`. `role` is a fixed enum with no spaces, so the first space
// unambiguously splits role from id — a collision-free, far cheaper key.
const retainKey = (turn: MessageTurn) => `${turn.role} ${turn.id}`

/**
 * Invariant: the timeline never contains two turns with the same id. A
 * premature/duplicate COMPLETE_TURN (e.g. the background `turn_complete`
 * listener in ConversationDetailPanel racing the panel's own promotion)
 * can leave the in-flight turn in BOTH `localTurns` (a promoted snapshot)
 * and the still-streaming `liveMessage`, or — after a final re-promotion
 * once the same liveMessage was re-bridged — twice in `localTurns`. All
 * copies are built by `buildStreamingTurnsFromLiveMessage` from that one
 * liveMessage, so they share `live-<cid>-<liveMessageId>[-i]` ids.
 * Rendering both duplicates the whole assistant turn (visible doubling +
 * React duplicate-key warnings once `mergeConsecutiveAssistantTurns`
 * flat-maps their parts).
 *
 * Retain rule is role-aware (all entries sharing an id are the same
 * underlying turn, so the role is unambiguous):
 *   - ASSISTANT (and any non-user): keep the LAST occurrence. The live
 *     streaming copy (appended last) wins over an earlier promoted
 *     snapshot, and a re-promoted local turn wins over its stale copy.
 *   - USER: keep the FIRST occurrence. When the detail endpoint stamps the
 *     persisted in-flight user turn with the broadcast id, that persisted
 *     copy is emitted first, in its correct position before any partial
 *     assistant reply; a same-id optimistic/synthesized copy is appended
 *     later (and, for the sender, survives a mid-turn `awaiting_persist`
 *     refetch). Keeping the persisted copy preserves ordering — otherwise
 *     the prompt would render after its own streaming reply.
 * Real turns always have distinct ids (liveMessage.id is minted fresh per
 * prompt cycle, DB turn ids are unique), so a normal multi-turn timeline
 * has no collisions and is returned untouched.
 *
 * The key includes the role, not just the id, so the merge only ever
 * collapses entries that are genuinely the same turn (same id AND role).
 * Should two DIFFERENT-role turns ever share an id — only reachable via a
 * client id that collided into another namespace — they are kept separately
 * (a recoverable visible duplicate) instead of one silently overwriting the
 * other, which could hide a user prompt.
 */
function dedupeTimeline(
  entries: ConversationTimelineTurn[]
): ConversationTimelineTurn[] {
  const retainIndexByKey = new Map<string, number>()
  entries.forEach((entry, i) => {
    const key = retainKey(entry.turn)
    const existing = retainIndexByKey.get(key)
    // First sighting always records; later sightings overwrite only for
    // non-user turns (keep-last). User turns keep their first index.
    if (existing === undefined || entry.turn.role !== "user") {
      retainIndexByKey.set(key, i)
    }
  })
  return retainIndexByKey.size === entries.length
    ? entries
    : entries.filter(
        (entry, i) => retainIndexByKey.get(retainKey(entry.turn)) === i
      )
}

/**
 * Per-turn-index sets of tool_call ids that are STILL RUNNING inside a
 * persisted transcript: every `tool_use` that follows the backend's in-flight
 * prompt and whose `tool_result` hasn't been written yet.
 *
 * Matching is deliberately WITHIN a turn — the exact rule `adaptMessageTurn`
 * uses (`buildToolResultMap(turn.blocks)`) — so the ids collected here are
 * precisely the ones the adapter would otherwise paint as settled. Blocks
 * without a `tool_use_id` are skipped: the adapter can't key them either.
 *
 * `promptIdx` is the in-flight prompt's index in `turns`, or -1 when the backend
 * reports no in-flight turn or named a prompt outside this window (older
 * history page); the map is then empty and the caller behaves exactly as before.
 */
function collectInFlightPersistedToolCalls(
  turns: MessageTurn[],
  promptIdx: number
): Map<number, Set<string>> {
  const out = new Map<number, Set<string>>()
  if (promptIdx < 0) return out
  for (let i = promptIdx + 1; i < turns.length; i++) {
    const turn = turns[i]
    if (turn.role !== "assistant") continue
    const settled = new Set<string>()
    for (const block of turn.blocks) {
      if (block.type === "tool_result" && block.tool_use_id) {
        settled.add(block.tool_use_id)
      }
    }
    const pending = new Set<string>()
    for (const block of turn.blocks) {
      if (
        block.type === "tool_use" &&
        block.tool_use_id &&
        !settled.has(block.tool_use_id)
      ) {
        pending.add(block.tool_use_id)
      }
    }
    if (pending.size > 0) out.set(i, pending)
  }
  return out
}

/**
 * Historical (non-streaming) timeline: phases 1–3 only. Cached per conversation
 * with a key that excludes ordinary live token text so streaming appends keep
 * the same historical array and entry references. `liveShowsReply` and the
 * steering-content signature are part of the key because this scan reads them.
 */
function computeHistoricalTimeline(
  state: ConversationRuntimeState,
  conversationId: number,
  liveShowsReply: boolean
): ConversationTimelineTurn[] {
  const session = state.byConversationId.get(conversationId)
  if (!session) return EMPTY_TIMELINE

  const key = buildHistoricalKey(session, liveShowsReply)
  const cached = historicalTimelineCache.get(conversationId)
  if (cached && sameHistoricalKey(cached.key, key)) {
    return cached.value
  }

  // Phase 1: DB historical turns.
  // When liveOwnsActiveTurn is set (read-only viewer), the live/local reply is
  // authoritative for the ACTIVE reply — the persisted copy of that one reply
  // must not render beside it. This eliminates the partial-plus-live duplicate
  // for all timing scenarios, including a connection-id-null open where we
  // can't read the live store during fetch.
  //
  // Delegation children are SINGLE-REPLY (one-shot): stripping from the
  // first assistant turn onward removes exactly the persisted copy of that
  // one reply. (A hypothetical multi-turn child would have earlier replies
  // hidden during the live/grace window — not a case the viewer supports.)
  //
  // Ordinary token text stays out of the key, so a text delta does not
  // recompute this path. `liveShowsReply` and the steering signature do,
  // because the suppressions below read those rather than the message object.
  const liveStartedAt = key.liveStartedAt
  const rawPersistedTurns = session.detail?.turns ?? []
  const alignment = session.liveOwnsActiveTurn
    ? null
    : alignTurnGroups(
        session.localTurns,
        session.detail,
        session.batchBoundaryIndex,
        session.batchBoundaryPrefixHash
      )
  const localGroupByPersistedStart = new Map<
    number,
    { localGroup: number; persistedEnd: number; replacement?: MessageTurn[] }
  >()
  const consumedLocalGroups = new Set<number>()
  alignment?.persistedRangeByLocalGroup.forEach(
    (persistedRange, localGroup) => {
      const group = alignment.localGroups[localGroup]!
      if (
        session.localTurns[group.start]!.role === "user" &&
        group.end === group.start + 1
      ) {
        consumedLocalGroups.add(localGroup)
        return
      }
      const merged =
        session.detail == null
          ? null
          : mergeRicherPersistedReply(
              session.localTurns,
              group,
              rawPersistedTurns,
              persistedRange,
              session.detail,
              alignment
            )
      if (merged?.coversLocal) {
        consumedLocalGroups.add(localGroup)
        return
      }
      localGroupByPersistedStart.set(persistedRange.start, {
        localGroup,
        persistedEnd: persistedRange.end,
        replacement: merged?.turns,
      })
    }
  )
  const replacementLocalKeys = new Set<string>()
  const persistedWithLocalReplacement: MessageTurn[] = []
  if (alignment) {
    let nextLocalGroup = 0
    for (let persistedIndex = 0; persistedIndex < rawPersistedTurns.length; ) {
      const matched = localGroupByPersistedStart.get(persistedIndex)
      if (!matched) {
        persistedWithLocalReplacement.push(rawPersistedTurns[persistedIndex]!)
        persistedIndex += 1
        continue
      }
      for (; nextLocalGroup <= matched.localGroup; nextLocalGroup += 1) {
        if (consumedLocalGroups.has(nextLocalGroup)) continue
        const localGroup = alignment.localGroups[nextLocalGroup]!
        const replacement =
          (nextLocalGroup === matched.localGroup && matched.replacement) ||
          session.localTurns.slice(localGroup.start, localGroup.end)
        persistedWithLocalReplacement.push(...replacement)
        replacement.forEach((turn) =>
          replacementLocalKeys.add(`${turn.role}\0${turn.id}`)
        )
        consumedLocalGroups.add(nextLocalGroup)
      }
      persistedIndex = matched.persistedEnd
    }
  } else {
    persistedWithLocalReplacement.push(...rawPersistedTurns)
  }
  const remainingLocalTurns = alignment
    ? alignment.localGroups.flatMap((group, groupIndex) =>
        consumedLocalGroups.has(groupIndex)
          ? []
          : session.localTurns.slice(group.start, group.end)
      )
    : session.localTurns
  // A persisted copy of a message the user sent mid-turn is not a round
  // boundary. Skip it only when this round has proved the copy is steering
  // (content + time, and the live message holds the round from before the
  // interruption). Do not skip every user turn with the same text.
  const steeredCopyIds = collectSteeredPersistedCopyIds(session)
  const liveStreamedRoundStart = steeredCopyIds
    ? liveMessageOpensBeforeFirstSteer(session.liveMessage)
    : false
  const roundAnchorSkipIds =
    liveStreamedRoundStart && steeredCopyIds ? steeredCopyIds : null
  const isRoundBoundaryUserTurn = (turn: MessageTurn): boolean =>
    turn.role === "user" && !roundAnchorSkipIds?.has(turn.id)
  const hasLiveOrLocalReply =
    session.liveOwnsActiveTurn &&
    (liveShowsReply ||
      session.localTurns.some((turn) => turn.role === "assistant"))
  // A truncated attach snapshot still carries tool_call refs the projection
  // dropped. The saved transcript is what fills those cards, so a child
  // viewer must not strip that persisted reply while the gap is open.
  const liveOmitsReferencedTools =
    (session.liveMessage?.snapshotOmittedLiveToolRefs ?? 0) > 0
  // Scoped to the active round: strip only what follows the last real round
  // boundary. For a one-shot delegation child that is the first-assistant
  // rule. Earlier rounds stay.
  let stripFrom = -1
  if (hasLiveOrLocalReply && !liveOmitsReferencedTools) {
    let lastUserIdx = -1
    for (let i = persistedWithLocalReplacement.length - 1; i >= 0; i--) {
      if (isRoundBoundaryUserTurn(persistedWithLocalReplacement[i]!)) {
        lastUserIdx = i
        break
      }
    }
    stripFrom =
      lastUserIdx === -1
        ? persistedWithLocalReplacement.findIndex((t) => t.role === "assistant")
        : lastUserIdx + 1
  }
  // System turns survive the strip. What the strip removes is the persisted
  // copy of the reply being streamed — content the live stream re-shows. A
  // `system` turn is not part of any reply and has no live counterpart: Claude
  // writes the post-compaction continuation summary as one, and an AUTOMATIC
  // compaction lands it mid-turn, so stripping it hid the summary for the whole
  // rest of the turn and then made it appear out of nowhere on reopen.
  const persistedTurns =
    stripFrom !== -1
      ? persistedWithLocalReplacement.filter(
          (t, i) => i < stripFrom || t.role === "system"
        )
      : persistedWithLocalReplacement

  // Suppress the persisted PARTIAL in-flight reply for a non-delegation
  // cross-client viewer. While a reply is streaming, some agents (OpenCode,
  // Gemini) persist a partial assistant turn for it under a parser id; loaded
  // into `detail` it sits beside the live reply (a separate assistant turn
  // under a `live-…` id), and `mergeConsecutiveAssistantTurns` concatenates
  // the two — so the already-persisted head (e.g. the first reasoning block)
  // renders twice. Hide that persisted partial, but ONLY while the live
  // message is actually SHOWING a reply (`liveShowsReply`) and every tool
  // ref resolved. A truncated attach snapshot is not the full reply:
  // `snapshotOmittedLiveToolRefs > 0` means cards the live message still
  // names are missing, and the saved turn is what fills them. The moment the
  // turn ends, `liveMessage` clears and the persisted copy (now complete)
  // renders normally; the brief promote→refetch grace window can show a
  // transient visible duplicate, never a hidden turn.
  //
  // The in-flight prompt is identified authoritatively by the backend, which
  // reports the id of the persisted user turn it stamped as the in-flight one
  // (`detail.in_flight_user_turn_id`). This is robust where a frontend anchor
  // is not: the viewer's synthesized prompt may be suppressed (the persisted
  // copy already carries the broadcast id), and `liveMessage.startedAt` is the
  // client clock on the streaming path — neither can locate the prompt across
  // machines. When the new prompt isn't persisted yet the backend reports no
  // id, so an earlier completed round's reply is never mistaken for a partial.
  const stampedPromptId = session.detail?.in_flight_user_turn_id ?? null
  // Detail can retain the previous round's marker across completion and the
  // next send. A promoted prompt or a different active prompt proves it stale;
  // queued prompts do not supersede the reply that is still streaming.
  const staleInFlightPrompt =
    stampedPromptId !== null &&
    (session.localTurns.some(
      (turn) => turn.role === "user" && turn.id === stampedPromptId
    ) ||
      session.optimisticTurns.some(
        (turn) =>
          turn.id !== stampedPromptId &&
          !(session.queuedOptimisticTurnIds ?? []).includes(turn.id)
      ))
  const inFlightPromptId = staleInFlightPrompt ? null : stampedPromptId
  const canSuppressInFlightPartial =
    !hasLiveOrLocalReply && liveShowsReply && !liveOmitsReferencedTools
  let inFlightPromptIdx = -1
  if (canSuppressInFlightPartial && inFlightPromptId !== null) {
    inFlightPromptIdx = persistedTurns.findIndex(
      (t) => t.role === "user" && t.id === inFlightPromptId
    )
  } else if (canSuppressInFlightPartial && roundAnchorSkipIds) {
    for (let i = persistedTurns.length - 1; i >= 0; i--) {
      if (isRoundBoundaryUserTurn(persistedTurns[i]!)) {
        inFlightPromptIdx = i
        break
      }
    }
  }
  const visiblePersistedTurns =
    inFlightPromptIdx === -1
      ? persistedTurns
      : persistedTurns.filter(
          (t, i) => i <= inFlightPromptIdx || t.role !== "assistant"
        )

  // Tool calls of the round that is STILL RUNNING, per persisted turn index.
  // A persisted turn is adapted with `isStreaming=false`, and the adapter's
  // rule for a `tool_use` with no `tool_result` is "the conversation already
  // ended, so it completed" — false for a conversation running RIGHT NOW that
  // this client isn't streaming (a work-task viewer whose attach missed, a
  // cross-client reader). A `get_delegation_status` poll blocking on its
  // sub-agent then renders as a green ✓ for the whole wait.
  //
  // `in_flight_user_turn_id` is the backend's AFFIRMATIVE statement that a turn
  // is running on this conversation's connection (stamped from the pending user
  // message, cleared at TurnComplete) — never an inference from missing output,
  // which is not evidence: an empty result still writes a `tool_result`, and a
  // codex code-mode script that never `text()`s its call settles with none.
  // Scoping to turns AFTER that prompt is what keeps an orphan left by an
  // earlier interrupted round from re-acquiring a spinner it will never lose.
  // Where the still-running round starts inside the persisted projection. -1
  // when the backend reports no in-flight prompt, or names one this window
  // doesn't contain — the whole projection then reads as settled history.
  const inFlightRoundStart =
    inFlightPromptId === null
      ? -1
      : visiblePersistedTurns.findIndex(
          (t) => t.role === "user" && t.id === inFlightPromptId
        )

  const inFlightToolCallIdsByIndex = collectInFlightPersistedToolCalls(
    visiblePersistedTurns,
    inFlightRoundStart
  )

  // Keys carry NO positional index: prepending older history (reverse
  // infinite scroll) must not shift the identity of already-present turns.
  // Post-dedup the (role, id) pair is unique per phase, so `phase + id` is
  // collision-free here.
  const persisted: ConversationTimelineTurn[] = visiblePersistedTurns.map(
    (turn, i) => ({
      key: replacementLocalKeys.has(`${turn.role}\0${turn.id}`)
        ? `local-${conversationId}-${turn.id}`
        : `persisted-${conversationId}-${turn.id}`,
      turn,
      phase: "persisted" as const,
      inProgressToolCallIds: inFlightToolCallIdsByIndex.get(i),
      isInFlightRound: inFlightRoundStart >= 0 && i > inFlightRoundStart,
    })
  )

  // Synthetic delegation kickoff. The child agent CLI writes its JSONL
  // transcript asynchronously, so the persisted detail can lag the live
  // stream by up to seconds — during which `persistedTurns` carries no user
  // turn and the dialog would show the streaming reply with no kickoff above
  // it. When this is a delegation-child viewer (`liveOwnsActiveTurn`) and no
  // persisted user turn has surfaced yet, synthesize the kickoff from the
  // known parent task text so it shows immediately. The moment the real
  // persisted user turn lands, this condition turns off and the authentic
  // turn is used instead — no duplicate, no cleanup needed.
  if (
    session.liveOwnsActiveTurn &&
    session.delegationKickoffText &&
    !persistedTurns.some((t) => t.role === "user")
  ) {
    persisted.unshift({
      key: `kickoff-${conversationId}`,
      turn: {
        id: `kickoff-${conversationId}`,
        role: "user",
        blocks: [{ type: "text", text: session.delegationKickoffText }],
        // Best-effort timestamp: the persisted summary (once loaded) or the
        // live reply's start; falls back to "" only in the brief window
        // before either exists. Consumers in the render path tolerate "";
        // the fallbacks keep date formatters off an empty string in the
        // common case.
        timestamp:
          session.detail?.summary.created_at ??
          (liveStartedAt !== null ? new Date(liveStartedAt).toISOString() : ""),
      },
      phase: "persisted",
    })
  }

  // Phase 2: Locally completed turns (promoted optimistic + completed streaming)
  const local: ConversationTimelineTurn[] = remainingLocalTurns.map((turn) => ({
    key: `local-${conversationId}-${turn.id}`,
    turn,
    phase: "persisted",
  }))

  // Phase 2.5: background overlay turns — out-of-turn activity (async task
  // completions, the agent's continued work after them, cron//loop turns)
  // parsed from the agent's own transcript by the backend watcher. They are
  // already-persisted facts shown ahead of the next detail refetch, which
  // retires them via the watermark rule (see FETCH_DETAIL_SUCCESS). Until
  // `detail.transcript_watermark >= entry.watermark`, a same-id overlay and
  // persisted copy are deduped to one row (keep-last assistant), so the
  // newer overlay — and its autonomous origin — wins. Interleaved with
  // localTurns by timestamp so a foreground exchange completed BETWEEN
  // background turns keeps wall-clock order.
  const background: ConversationTimelineTurn[] = session.backgroundTurns.map(
    (entry) => ({
      key: `background-${conversationId}-${entry.turn.id}`,
      turn: entry.turn,
      phase: "persisted" as const,
    })
  )
  const localAndBackground =
    background.length === 0
      ? local
      : mergeTimelineByTimestamp(local, background)

  // Phase 3: Optimistic turns (pending user messages)
  const optimistic: ConversationTimelineTurn[] = session.optimisticTurns.map(
    (turn) => ({
      key: `optimistic-${conversationId}-${turn.id}`,
      turn,
      phase: "optimistic",
    })
  )

  // Invariant: the historical timeline never contains two turns with the same
  // id+role. Streaming-phase dedup against historical runs in
  // `appendCanonicalStreamingTurns` so this cache stays free of live content.
  const result = [...persisted, ...localAndBackground, ...optimistic]
  const deduped = dedupeTimeline(result)

  historicalTimelineCache.set(conversationId, { key, value: deduped })
  return deduped
}

/**
 * Append canonical live streaming turns onto a historical timeline without
 * mutating the cached historical array. Dedup is role-aware so a promoted
 * local snapshot yields to the still-streaming copy of the same live id.
 */
function appendCanonicalStreamingTurns(
  historical: ConversationTimelineTurn[],
  conversationId: number,
  liveMessage: LiveMessage,
  agentType?: AgentType | null,
  built?: BuiltStreamingTurns
): ConversationTimelineTurn[] {
  const streaming =
    built ??
    buildStreamingTurnsFromLiveMessage(conversationId, liveMessage, {
      agentType: agentType ?? null,
    })
  const result = historical.slice()
  for (const [index, turn] of streaming.turns.entries()) {
    result.push({
      key: `streaming-${conversationId}-${liveMessage.id}-${index}`,
      turn,
      phase: "streaming",
      inProgressToolCallIds: streaming.inProgressToolCallIds,
    })
  }
  return dedupeTimeline(result)
}

/**
 * Ids of the DETAIL's own copies of the messages the user sent mid-turn, i.e.
 * the persisted user turns that the live stream is already showing as steered
 * messages. `null` when this turn steered nothing (the overwhelmingly common
 * case), so every caller below is free in an ordinary turn.
 *
 * The agent writes a steered message into its own transcript, so a detail
 * fetch that lands DURING the turn brings it back as an ordinary user turn —
 * under a parser id, which no id-keyed dedup can match to the live copy. Three
 * separate rules need to know which persisted turns those are:
 * `suppressPersistedSteeredPrompts` hides them, and the two round anchors in
 * `computeHistoricalTimeline` must not mistake one for the start of a new round.
 *
 * Matched on CONTENT, the same way `APPEND_VIEWER_USER_TURN` reconciles the two
 * id namespaces of one prompt — but content ALONE cannot say which message it
 * matched. Steered text is short and repeatable ("continue", "stop", "not
 * done"), so a bare content match reaches back and finds the identical prompt
 * the user sent three rounds ago. Suppressing a user turn is the one failure
 * that hides a message rather than duplicating it, so the match is bounded by
 * WHEN:
 *
 *   - each `steering` block carries the note's `created_at`, taken on the
 *     agent's machine BEFORE the backend handed it the text (an invariant of
 *     `submit_feedback_native`);
 *   - the agent's copy is therefore written after it, so a persisted turn
 *     older than that instant is by construction a different message —
 *     including this round's own prompt, which the agent wrote before the user
 *     steered.
 *
 * Candidates are limited to turns the DETAIL projected, so every timestamp
 * compared comes from the agent's own clock; a promoted `localTurns` copy
 * (client clock, and kept across a mid-turn refetch by `preserveLive`) is never
 * a candidate. Anything unreadable — no parseable instant on either side —
 * matches nothing, leaving the two copies to coexist: a visible duplicate,
 * never a hidden message.
 */
function collectSteeredPersistedCopyIds(
  session: ConversationRuntimeSession
): Set<string> | null {
  // Content key → the earliest instant a copy of it could have been written.
  // Read from the blocks rather than from the built turns: a block with no
  // readable stamp shows under the turn's start time, and treating THAT as the
  // bound would put this round's own prompt in range.
  let steeredAt: Map<string, number> | null = null
  let earliestSteerAt = Number.POSITIVE_INFINITY
  for (const block of session.liveMessage?.content ?? []) {
    if (block.type !== "steering") continue
    const at = Date.parse(block.createdAt)
    if (!Number.isFinite(at)) continue
    const key = steeredContentKey(block.text, block.blocks)
    steeredAt ??= new Map<string, number>()
    const known = steeredAt.get(key)
    if (known === undefined || at < known) steeredAt.set(key, at)
    if (at < earliestSteerAt) earliestSteerAt = at
  }
  if (!steeredAt) return null
  const detailTurns = session.detail?.turns
  if (!detailTurns) return null
  let ids: Set<string> | null = null
  for (const turn of detailTurns) {
    if (turn.role !== "user") continue
    // Cheap gate first: everything written before the earliest steer is out,
    // so history never reaches the content key (which serializes full text and
    // full image data, and this runs whenever the prefix is rebuilt).
    const at = Date.parse(turn.timestamp)
    if (!Number.isFinite(at) || at < earliestSteerAt) continue
    const steered = steeredAt.get(userTurnContentKey(turn))
    if (steered === undefined || at < steered) continue
    ids ??= new Set<string>()
    ids.add(turn.id)
  }
  return ids
}

/**
 * Whether this session's live message opens on the reply rather than on the
 * interruption: it holds at least one block from BEFORE the first mid-turn
 * message, so it is showing the round from its start and can stand in for
 * every persisted turn of it.
 *
 * The gate on moving a round anchor past a steered copy, because doing that
 * hides the persisted turns between the copy and the real prompt. A live
 * message that begins at the interruption is not evidence for them: a session
 * that adopts a snapshot mid-turn starts from the backend's live message, which
 * carries no `steering` block at all (see `snapshot-denormalize`), so a steer
 * arriving afterwards can be the first thing this client ever saw of the turn.
 * Hiding the reply's persisted first half there would put it nowhere.
 */
function liveMessageOpensBeforeFirstSteer(
  liveMessage: LiveMessage | null
): boolean {
  for (const block of liveMessage?.content ?? []) {
    if (block.type === "steering") return false
    // Parented subagent output never reaches the main thread (see
    // `buildStreamingTurnsFromLiveMessage`), so it is not evidence that this
    // client holds the reply either.
    if (
      (block.type === "text" || block.type === "thinking") &&
      block.parentToolUseId
    ) {
      continue
    }
    return true
  }
  return false
}

/**
 * Hide the persisted copies of the messages the user sent mid-turn, since the
 * live stream is already showing them.
 *
 * The live copy is the one to keep: it sits between the two halves of the
 * reply, where the message was actually sent, while the persisted copy is
 * appended after the in-flight prompt with the reply's first half suppressed
 * around it (see `visiblePersistedTurns`), which would put the interruption
 * before the text it interrupted.
 *
 * Ids are unique across the timeline's phases (a same-id copy in another phase
 * is the same turn — see `dedupeTimeline`), so id membership alone tells a
 * detail-projected turn from a locally promoted one.
 */
function suppressPersistedSteeredPrompts(
  prefix: ConversationTimelineTurn[],
  steeredCopyIds: ReadonlySet<string> | null
): ConversationTimelineTurn[] {
  if (!steeredCopyIds) return prefix
  const filtered = prefix.filter(
    (item) =>
      item.phase !== "persisted" ||
      item.turn.role !== "user" ||
      !steeredCopyIds.has(item.turn.id)
  )
  return filtered.length === prefix.length ? prefix : filtered
}

/**
 * Full render timeline: stable historical rows + (when live) canonical
 * streaming turns. Streaming appends produce a new array each call; historical
 * entries remain reference-stable across content-only live updates.
 */
function concatPersistedProse(
  turns: MessageTurn[],
  kind: "text" | "thinking"
): string {
  let out = ""
  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.type === kind) out += block.text
    }
  }
  return out
}

function concatLiveProse(
  content: LiveContentBlock[],
  kind: "text" | "thinking"
): string {
  let out = ""
  for (const block of content) {
    if (block.type !== kind || block.parentToolUseId) continue
    out += block.text
  }
  return out
}

/**
 * `""` drops the live prose (the saved turn already has it). A non-empty
 * string is the live tail past that saved prefix. `null` means the two
 * copies don't share a prefix, so the live prose stays.
 */
function proseBeyondPersisted(live: string, persisted: string): string | null {
  if (persisted.length === 0) return null
  if (live === persisted || persisted.startsWith(live)) return ""
  if (live.startsWith(persisted)) return live.slice(persisted.length)
  return null
}

/**
 * When the attach snapshot omitted live tool refs, the saved turn is shown
 * beside the live message. Drop tool cards the saved turn already has, and
 * drop prose that is a prefix of that turn, so the two copies don't paint
 * the same delegation card twice.
 */
function reconcileLiveMessageWithPersistedTools(
  live: LiveMessage,
  historical: ConversationTimelineTurn[]
): LiveMessage {
  const liveToolIds = new Set<string>()
  for (const block of live.content) {
    if (block.type === "tool_call") liveToolIds.add(block.info.tool_call_id)
  }
  if (liveToolIds.size === 0) return live

  const overlapping: MessageTurn[] = []
  const persistedIds = new Set<string>()
  for (const item of historical) {
    if (item.turn.role !== "assistant") continue
    let overlaps = false
    for (const block of item.turn.blocks) {
      if (
        block.type === "tool_use" &&
        block.tool_use_id &&
        liveToolIds.has(block.tool_use_id)
      ) {
        overlaps = true
        persistedIds.add(block.tool_use_id)
      }
    }
    if (overlaps) overlapping.push(item.turn)
  }
  if (persistedIds.size === 0) return live

  const textBeyond = proseBeyondPersisted(
    concatLiveProse(live.content, "text"),
    concatPersistedProse(overlapping, "text")
  )
  const thinkingBeyond = proseBeyondPersisted(
    concatLiveProse(live.content, "thinking"),
    concatPersistedProse(overlapping, "thinking")
  )
  const content: LiveContentBlock[] = []
  for (const block of live.content) {
    if (block.type === "tool_call") {
      if (!persistedIds.has(block.info.tool_call_id)) content.push(block)
      continue
    }
    if (block.type === "text" && !block.parentToolUseId) {
      if (textBeyond === null) content.push(block)
      continue
    }
    if (block.type === "thinking" && !block.parentToolUseId) {
      if (thinkingBeyond === null) content.push(block)
      continue
    }
    content.push(block)
  }
  if (textBeyond) content.push({ type: "text", text: textBeyond })
  if (thinkingBeyond) content.push({ type: "thinking", text: thinkingBeyond })
  if (
    content.length === live.content.length &&
    content.every((block, index) => block === live.content[index])
  ) {
    return live
  }
  return { ...live, content }
}

function computeTimeline(
  state: ConversationRuntimeState,
  conversationId: number
): ConversationTimelineTurn[] {
  const session = state.byConversationId.get(conversationId)
  if (!session) return EMPTY_TIMELINE

  const agentType = resolveSessionAgentType(session)
  const rawLiveMessage = session.liveMessage
  const built = rawLiveMessage
    ? buildStreamingTurnsFromLiveMessage(conversationId, rawLiveMessage, {
        agentType: agentType ?? null,
      })
    : undefined
  // A user turn here is a mid-turn steer, not a reply. Do not guess from
  // `content.length > 0`: an empty live message, or one whose blocks this
  // build drops, shows no assistant and must suppress nothing.
  const liveShowsReply =
    built?.turns.some((turn) => turn.role === "assistant") ?? false

  const historical = computeHistoricalTimeline(
    state,
    conversationId,
    liveShowsReply
  )
  const head = suppressPersistedSteeredPrompts(
    historical,
    collectSteeredPersistedCopyIds(session)
  )
  if (!rawLiveMessage || !built) return head
  const liveMessage =
    (rawLiveMessage.snapshotOmittedLiveToolRefs ?? 0) > 0
      ? reconcileLiveMessageWithPersistedTools(rawLiveMessage, head)
      : rawLiveMessage
  if (liveMessage.content.length === 0) return head
  return appendCanonicalStreamingTurns(
    head,
    conversationId,
    liveMessage,
    agentType,
    liveMessage === rawLiveMessage ? built : undefined
  )
}

export const useConversationRuntimeStore = create<ConversationRuntimeStore>()((
  set,
  get
) => {
  const dispatch = (action: Action): void => {
    set((state) => {
      const next = reducer(state, action)
      // The entry-count LRU alone can retain eight complete replies after
      // their sessions close or replace their live data. Keep reuse scoped to
      // the current live message; promoted turns remain owned by localTurns.
      if (action.type === "RESET") {
        lastStreamingBuilds.clear()
      } else if (action.type === "MIGRATE_CONVERSATION") {
        if (action.fromConversationId !== action.toConversationId) {
          releaseInactiveStreamingBuilds(action.fromConversationId, null)
        }
        releaseInactiveStreamingBuilds(
          action.toConversationId,
          next.byConversationId.get(action.toConversationId)?.liveMessage?.id ??
            null
        )
      } else {
        releaseInactiveStreamingBuilds(
          action.conversationId,
          next.byConversationId.get(action.conversationId)?.liveMessage?.id ??
            null
        )
      }
      return next
    })
  }

  /**
   * Fetch the detail as a WINDOW scoped to what this session has loaded:
   * - no windowed detail yet → the default tail window;
   * - a windowed detail → `{ fromIndex: turns_offset }`, i.e. refresh the
   *   whole loaded region (older, unloaded prefix untouched). Anchoring at
   *   the window start — not the active round — is deliberate: turns INSIDE
   *   the loaded region can be rewritten later (a background task completing
   *   rewrites its multi-rounds-old ack preview; delegation meta advances),
   *   and today's full refetch repainted them. The unloaded prefix picks up
   *   such rewrites whenever the user pages it in.
   *
   * The response is verified against the current window fingerprint: a
   * mismatch (or a total that collapsed below the window start) means the
   * prefix was rewritten — compaction — so the loaded window's coordinates
   * are garbage; retry once as a fresh tail window (dropping paged-in
   * history) instead of stitching incompatible parses together. A legacy
   * full response (old server: no window fields) passes through untouched.
   */
  const fetchDetailWindowed = async (
    fetchId: number,
    currentDetail: DbConversationDetail | null
  ): Promise<DbConversationDetail> => {
    if (!isWindowedDetail(currentDetail)) {
      return getFolderConversation(fetchId, { tailTurns: TAIL_TURNS_DEFAULT })
    }
    const offset = currentDetail.turns_offset
    const detail = await getFolderConversation(fetchId, { fromIndex: offset })
    if (!isWindowedDetail(detail)) return detail
    const consistent =
      detail.turns_offset === offset &&
      detail.prefix_hash === currentDetail.prefix_hash &&
      detail.turns_total >= offset
    if (consistent) return detail
    return getFolderConversation(fetchId, { tailTurns: TAIL_TURNS_DEFAULT })
  }

  /** `${row id}:${send id}` of each original being asked for. */
  const promptOriginalRequests = new Set<string>()
  const loadPromptOriginal = async (
    conversationId: number,
    sendId: string
  ): Promise<void> => {
    const session = get().byConversationId.get(conversationId)
    if (!session) return
    if (session.promptRewrites?.get(sendId)?.original !== undefined) return
    // The row the original is kept under: a draft's session is keyed by its
    // virtual id until the row exists.
    const rowId =
      session.dbConversationId ?? (conversationId > 0 ? conversationId : null)
    if (rowId == null) return
    const key = `${rowId}:${sendId}`
    if (promptOriginalRequests.has(key)) return
    promptOriginalRequests.add(key)
    try {
      const original = await acpGetPromptOriginal(rowId, sendId)
      dispatch({
        type: "SET_PROMPT_ORIGINAL",
        conversationId,
        sendId,
        original: original ?? null,
      })
    } catch (error) {
      console.error(
        "[ConversationRuntime] load prompt original:",
        toErrorMessage(error)
      )
    } finally {
      promptOriginalRequests.delete(key)
    }
  }

  const fetchDetail = (conversationId: number): void => {
    if (authoritativeFetchGeneration.has(conversationId)) return
    const session = get().byConversationId.get(conversationId)
    if (session?.detail || session?.detailLoading) return
    if (sessionHasPendingCancel(session)) return

    // Skip fetch if session has active data (ongoing conversation). See
    // `sessionHoldsActiveTurns` for the truncated-snapshot exception.
    if (session && sessionHoldsActiveTurns(session)) return
    // A truncated snapshot fetch keeps live buffers: disk fills the gaps.
    const snapshotToolGap =
      (session?.liveMessage?.snapshotOmittedToolCalls ?? 0) > 0 ||
      (session?.liveMessage?.snapshotOmittedLiveToolRefs ?? 0) > 0

    const generation = bumpFetchGeneration(conversationId)
    dispatch({ type: "FETCH_DETAIL_START", conversationId })
    getFolderConversation(conversationId, { tailTurns: TAIL_TURNS_DEFAULT })
      .then((detail) => {
        if (!isLatestGeneration(conversationId, generation)) return
        // Exclusive path: a cancel fence may start while this cold fetch is
        // in flight — never commit unfenced detail over pending cancel.
        if (
          sessionHasPendingCancel(get().byConversationId.get(conversationId))
        ) {
          endDetailLoadingWithoutCommit(conversationId)
          return
        }
        // Terminal sync may have been requested while detail was still empty:
        // force preserveLive so the first commit cannot wipe live buffers.
        // A truncated snapshot fetch is the same shape: disk fills the gaps,
        // and wiping the live message would drop the streaming tail.
        const preserveLive =
          pendingDelegateTerminalSync.has(conversationId) || snapshotToolGap
        dispatch({
          type: "FETCH_DETAIL_SUCCESS",
          conversationId,
          detail,
          preserveLive,
          readSnapshot: session ?? null,
        })
        afterDetailFetchSuccess(conversationId, detail)
      })
      .catch((error: unknown) => {
        if (!isLatestGeneration(conversationId, generation)) return
        if (
          sessionHasPendingCancel(get().byConversationId.get(conversationId))
        ) {
          endDetailLoadingWithoutCommit(conversationId)
          return
        }
        const message = toErrorMessage(error)
        // Pending terminal sync was waiting on this seed commit — clear the
        // stranded flag, surface a visible failure, and leave recovery free
        // to re-queue (explicit trigger / reopen / later detail load).
        if (pendingDelegateTerminalSync.has(conversationId)) {
          pendingDelegateTerminalSync.delete(conversationId)
          dispatch({
            type: "SET_DELEGATE_SYNC_ERROR",
            conversationId,
            error: message,
          })
        }
        dispatch({
          type: "FETCH_DETAIL_ERROR",
          conversationId,
          error: message,
        })
      })
  }

  const refetchDetail = (
    conversationId: number,
    options?: {
      preserveLive?: boolean
      dropLiveTurnIds?: string[]
      supersedeAuthoritative?: boolean
    }
  ): Promise<void> => {
    if (authoritativeFetchGeneration.has(conversationId)) {
      if (!options?.supersedeAuthoritative) return Promise.resolve()
      authoritativeFetchGeneration.delete(conversationId)
    }
    // The session key is not always a fetchable DB id: a conversation started
    // as a new-chat draft keeps its virtual (negative) key for the tab's whole
    // life. Fetch with the bound DB row id (see `dbConversationId`) and store
    // the result back under the runtime key. Without this, a settle-driven
    // refetch (background_activity → refetchDetail(runtimeKey)) asks the
    // backend for a nonexistent conversation, errors silently, and the stale
    // live buffers — e.g. an async sub-agent card frozen on its launch ack —
    // never flip to their persisted terminal state.
    const session = get().byConversationId.get(conversationId)
    // Exclusive destructive path: while a cancel fence is pending, automatic
    // refetch must not commit (Manual Reload uses `reloadDetail` which clears
    // the key first). preserveLive-only callers still must not install
    // unfenced detail over a pending cancel.
    if (sessionHasPendingCancel(session)) {
      return Promise.resolve()
    }
    const fetchId = session?.dbConversationId ?? conversationId
    const generation = bumpFetchGeneration(conversationId)
    dispatch({ type: "FETCH_DETAIL_START", conversationId })
    const current = session?.detail ?? null
    // Windowed (turns_offset / prefix_hash) details refresh in place.
    // Fork history_window paging and unwindowed details keep the user-turn
    // refetch so a pending older page is not collapsed to a 120-turn tail,
    // and so tests that flush two microtasks still see the commit.
    const request = isWindowedDetail(current)
      ? fetchDetailWindowed(fetchId, current)
      : getFolderConversation(
          fetchId,
          runtimeRefetchHistoryFetchOptions(session)
        )
    return request
      .then((detail) => {
        if (!isLatestGeneration(conversationId, generation)) return
        // Re-check fence: a cancel may have started while the fetch was in flight.
        if (
          sessionHasPendingCancel(get().byConversationId.get(conversationId))
        ) {
          endDetailLoadingWithoutCommit(conversationId)
          return
        }
        const preserveLive =
          options?.preserveLive === true ||
          pendingDelegateTerminalSync.has(conversationId)
        dispatch({
          type: "FETCH_DETAIL_SUCCESS",
          conversationId,
          detail,
          preserveLive,
          dropLiveTurnIds: options?.dropLiveTurnIds,
          readSnapshot: session ?? null,
        })
        afterDetailFetchSuccess(conversationId, detail)
      })
      .catch((error: unknown) => {
        if (!isLatestGeneration(conversationId, generation)) return
        if (
          sessionHasPendingCancel(get().byConversationId.get(conversationId))
        ) {
          endDetailLoadingWithoutCommit(conversationId)
          return
        }
        const message = toErrorMessage(error)
        if (pendingDelegateTerminalSync.has(conversationId)) {
          pendingDelegateTerminalSync.delete(conversationId)
          dispatch({
            type: "SET_DELEGATE_SYNC_ERROR",
            conversationId,
            error: message,
          })
        }
        dispatch({
          type: "FETCH_DETAIL_ERROR",
          conversationId,
          error: message,
        })
      })
  }

  /** Drop the loading bit without installing detail (pending cancel fence). */
  const endDetailLoadingWithoutCommit = (conversationId: number): void => {
    set((state) => {
      const current = state.byConversationId.get(conversationId)
      if (!current || !current.detailLoading) return state
      return updateSessionInState(state, conversationId, (s) => ({
        ...s,
        detailLoading: false,
      }))
    })
  }

  const clearCancelReconcile = (conversationId: number): void => {
    stopCancelReconcileTimers(conversationId)
    stopSoftFenceTimer(conversationId)
    bumpCancelGeneration(conversationId)
    detachRuntimeFromUserStopCompletionRegistries(conversationId, false)
    dispatch({ type: "CLEAR_CANCEL_RECONCILE", conversationId })
    dispatch({ type: "CLEAR_CANCEL_SUPPRESS_FLAGS", conversationId })
  }

  const recordTurnOutcome = (params: {
    conversationId: number
    connectionId: string
    completionSeq: number
    outcome: TurnOutcome
  }): "recorded" | "duplicate" | "skipped" => {
    const { conversationId, connectionId, completionSeq, outcome } = params
    if (!get().byConversationId.has(conversationId)) return "skipped"
    const outcomeKey = `${connectionId}\0${completionSeq}`
    // Idempotent per runtime. Observer aliases each own a visible outcome.
    if (recordedTurnOutcomeKeys.get(conversationId) === outcomeKey) {
      return "duplicate"
    }
    recordedTurnOutcomeKeys.set(conversationId, outcomeKey)
    dispatch({
      type: "RECORD_TURN_OUTCOME",
      conversationId,
      connectionId,
      completionSeq,
      outcome,
    })
    return "recorded"
  }

  const startCancelReconcile = (params: {
    conversationId: number
    connectionId: string
    completionSeq: number
    providerTurnId: string
    activeTurnToken?: string | null
    sessionId?: string | null
    followerConversationIds?: readonly number[]
  }): void => {
    const {
      conversationId,
      connectionId,
      completionSeq,
      providerTurnId,
      activeTurnToken: activeTurnTokenOpt,
      sessionId,
      followerConversationIds = [],
    } = params
    const session = get().byConversationId.get(conversationId)
    if (!session) return
    // Terminal no-coordinator decision for this completion identity.
    if (isUserStopNoCoordinatorCompletion(connectionId, completionSeq)) {
      return
    }
    // Start gates: non-empty provider id + positive persisted conversation id.
    if (!providerTurnId) return
    const persistedId = resolvePersistedConversationId(session, conversationId)
    if (!(persistedId > 0)) return

    const completionKey = userStopCompletionIdentityKey(
      connectionId,
      completionSeq
    )
    const followers = new Map<number, UserStopCompletionFollowerFence>()
    for (const followerConversationId of followerConversationIds) {
      if (followerConversationId === conversationId) continue
      const follower = get().byConversationId.get(followerConversationId)
      if (!follower) continue
      followers.set(followerConversationId, {
        runtimeConversationId: followerConversationId,
        externalId: follower.externalId,
        activeTurnToken:
          userStopOwnershipById.get(followerConversationId)?.activeTurnToken ??
          follower.activeTurnToken,
        cancelGeneration: getCancelGeneration(followerConversationId),
      })
    }
    userStopCompletionRegistries.set(completionKey, {
      ownerRuntimeConversationId: conversationId,
      connectionId,
      completionSeq,
      providerTurnId,
      sessionId: sessionId ?? session.externalId,
      followers,
    })

    // Idempotent when the same completion is already coordinating.
    const existing = session.pendingCancel
    if (
      existing &&
      existing.connectionId === connectionId &&
      existing.completionSeq === completionSeq &&
      existing.providerTurnId === providerTurnId
    ) {
      return
    }

    // Replace any prior in-flight coordinator for a different completion.
    stopCancelReconcileTimers(conversationId)
    // soft_fence → pending_cancel: stop age-out timer (reducer clears softFence).
    stopSoftFenceTimer(conversationId)
    // Cancel competing automatic detail owners so their in-flight responses
    // cannot commit after the fence is installed (commit-time rechecks remain).
    cancelViewerDetailSync(conversationId)
    delegateTerminalSyncCancels.get(conversationId)?.()

    const key: CancelCompletionKey = {
      conversationId,
      connectionId,
      completionSeq,
      activeTurnToken:
        activeTurnTokenOpt !== undefined
          ? activeTurnTokenOpt
          : session.activeTurnToken,
      providerTurnId,
      cancelGeneration: getCancelGeneration(conversationId),
    }
    dispatch({ type: "START_CANCEL_RECONCILE", conversationId, key })

    const runtime: CancelReconcileRuntime = {
      conversationId,
      key,
      nextAttemptIndex: 0,
      timer: null,
      timerDueAt: null,
      cancelled: false,
    }
    cancelReconcileRuntimes.set(conversationId, runtime)

    const cancel = (): void => {
      runtime.cancelled = true
      if (runtime.timer) {
        clearTimeout(runtime.timer)
        runtime.timer = null
        runtime.timerDueAt = null
      }
      if (cancelReconcileCancels.get(conversationId) === cancel) {
        cancelReconcileCancels.delete(conversationId)
      }
      if (cancelReconcileRuntimes.get(conversationId) === runtime) {
        cancelReconcileRuntimes.delete(conversationId)
      }
    }
    cancelReconcileCancels.set(conversationId, cancel)

    // Fresh start: attempt budget from index 0 (migrate rekeys without this path).
    scheduleCancelReconcileAttempt(runtime, 0)
  }

  const reloadDetail = (
    conversationId: number,
    options: { reason: "manual_reload" }
  ): void => {
    if (options.reason !== "manual_reload") return
    // Manual Reload override: clear fence before authoritative load.
    clearCancelReconcile(conversationId)
    const session = get().byConversationId.get(conversationId)
    if (!session) return
    cancelViewerDetailSync(conversationId)
    delegateTerminalSyncCancels.get(conversationId)?.()
    pendingDelegateTerminalSync.delete(conversationId)
    bumpHistoryPageGeneration(conversationId)
    const fetchId = resolvePersistedConversationId(session, conversationId)
    const generation = bumpFetchGeneration(conversationId)
    authoritativeFetchGeneration.set(conversationId, generation)
    dispatch({
      type: "FETCH_DETAIL_START",
      conversationId,
      authoritative: true,
    })
    // Direct `.then`, not the async window helper: Manual Reload tests (and
    // the panel) flush two microtasks and must already see the commit.
    // History-window sessions keep the user-turn refetch so a stale loaded
    // prefix is replaced instead of collapsed to a tail window.
    void getFolderConversation(
      fetchId,
      runtimeRefetchHistoryFetchOptions(session)
    )
      .then((detail) => {
        if (!isLatestGeneration(conversationId, generation)) return
        dispatch({
          type: "FETCH_DETAIL_SUCCESS",
          conversationId,
          detail,
          preserveLive: false,
          authoritative: true,
          readSnapshot: session,
        })
        if (authoritativeFetchGeneration.get(conversationId) === generation) {
          authoritativeFetchGeneration.delete(conversationId)
        }
        installWorkflowGraphFromDetail(conversationId, detail)
      })
      .catch((error: unknown) => {
        if (!isLatestGeneration(conversationId, generation)) return
        if (authoritativeFetchGeneration.get(conversationId) === generation) {
          authoritativeFetchGeneration.delete(conversationId)
        }
        dispatch({
          type: "FETCH_DETAIL_ERROR",
          conversationId,
          error: toErrorMessage(error),
        })
      })
  }

  const loadOlderHistory = (conversationId: number): void => {
    if (authoritativeFetchGeneration.has(conversationId)) return
    const session = get().byConversationId.get(conversationId)
    if (!session?.detail?.turns.length) return
    if (session.detailHistoryLoadingOlder || session.detailLoading) return
    if (!session.detail.history_window?.has_more_before) return
    const oldestId = session.detail.turns[0]?.id
    if (!oldestId) return
    const fetchId = resolvePersistedConversationId(session, conversationId)
    // A page fetch must supersede any earlier passive/destructive detail read;
    // otherwise that stale tail can land later and erase the prepended page.
    bumpFetchGeneration(conversationId)
    const pageGeneration = bumpHistoryPageGeneration(conversationId)
    dispatch({ type: "LOAD_OLDER_HISTORY_START", conversationId })
    getFolderConversation(fetchId, loadOlderHistoryFetchOptions(oldestId))
      .then((page) => {
        if (!isLatestHistoryPageGeneration(conversationId, pageGeneration)) {
          return
        }
        const cur = get().byConversationId.get(conversationId)
        // Drop the page if the session was reloaded or removed mid-flight.
        if (!cur) return
        if (!cur.detail || cur.detail.turns[0]?.id !== oldestId) {
          dispatch({ type: "LOAD_OLDER_HISTORY_ERROR", conversationId })
          return
        }
        dispatch({
          type: "LOAD_OLDER_HISTORY_SUCCESS",
          conversationId,
          page,
        })
      })
      .catch(() => {
        if (
          !isLatestHistoryPageGeneration(conversationId, pageGeneration) ||
          !get().byConversationId.has(conversationId)
        ) {
          return
        }
        dispatch({ type: "LOAD_OLDER_HISTORY_ERROR", conversationId })
      })
  }

  /**
   * Load one page of older history above the current window and prepend it.
   * No-op unless the detail is windowed with `turns_offset > 0`, and single-
   * flight per session. Participates in the SAME fetch-generation total order
   * as every other detail fetch: issuing a page invalidates an in-flight
   * viewer-sync read (whose response predates the page and would clobber it),
   * and any fetch issued after the page invalidates the page.
   *
   * Never issued while a detail load is in flight (`detailLoading`: a reload,
   * an overlay fold). Only that load's own result clears the flag, so a page
   * invalidating it left the session loading for good: auto-connect held shut,
   * overlay folds stopped. The load lands its window instead; the near-top
   * trigger fires again the next time the list is scrolled up into the top,
   * and the loader row pages on click.
   *
   * Returns the request (resolving to whether its page was prepended), or
   * null when none was issued.
   */
  const requestOlderPage = (
    conversationId: number,
    limit: number
  ): Promise<boolean> | null => {
    if (authoritativeFetchGeneration.has(conversationId)) return null
    const session = get().byConversationId.get(conversationId)
    const detail = session?.detail ?? null
    if (!session || !detail || !isWindowedDetail(detail)) return null
    const beforeIndex = detail.turns_offset
    if (beforeIndex <= 0 || session.loadingOlderTurns) return null
    if (session.detailLoading) return null
    const expectedSeamHash = detail.prefix_hash
    const fetchId = session.dbConversationId ?? conversationId
    const generation = bumpFetchGeneration(conversationId)
    const pageGeneration = bumpHistoryPageGeneration(conversationId)
    dispatch({ type: "LOAD_OLDER_TURNS_START", conversationId })
    const request = getFolderConversationTurns(fetchId, beforeIndex, limit)
      .then((page) => {
        if (!isLatestGeneration(conversationId, generation)) {
          if (isLatestHistoryPageGeneration(conversationId, pageGeneration)) {
            dispatch({ type: "LOAD_OLDER_TURNS_DONE", conversationId })
          }
          return false
        }
        // Seam broken by a prefix rewrite between requests: the loaded
        // window's coordinates are garbage now. Reset to a fresh tail
        // (dropping paged-in history) via the standard refetch path — its
        // own verification lands the tail reset.
        if (page.prefix_hash_before_index !== expectedSeamHash) {
          dispatch({ type: "LOAD_OLDER_TURNS_DONE", conversationId })
          refetchDetail(conversationId, { preserveLive: true })
          return false
        }
        const epoch =
          get().byConversationId.get(conversationId)?.olderTurnsPrependEpoch
        dispatch({
          type: "PREPEND_OLDER_TURNS",
          conversationId,
          page,
          expectedSeamHash,
        })
        // The reducer re-verifies the seam against the window it finds and
        // drops the page on a mismatch; only a merge advances the epoch.
        return (
          get().byConversationId.get(conversationId)?.olderTurnsPrependEpoch !==
          epoch
        )
      })
      .catch(() => {
        // Transient (old server: the endpoint 501s — unreachable in practice
        // because a legacy detail never reports turns_offset > 0). Clear the
        // flag; the top sentinel retriggers on the next scroll.
        if (!isLatestHistoryPageGeneration(conversationId, pageGeneration)) {
          return false
        }
        dispatch({ type: "LOAD_OLDER_TURNS_DONE", conversationId })
        return false
      })
      .finally(() => {
        if (olderPageRequests.get(conversationId) === request) {
          olderPageRequests.delete(conversationId)
        }
      })
    olderPageRequests.set(conversationId, request)
    return request
  }

  const loadOlderTurns = (conversationId: number): void => {
    void requestOlderPage(conversationId, OLDER_TURNS_PAGE_SIZE)
  }

  /**
   * Page history in until global turn `throughIndex` is loaded — what the
   * message navigator does before it can scroll to a message above the
   * window. Each page asks for everything down to the target (at least a
   * normal page, so there is context above it); the server clamps a page to
   * 500 turns and aligns its start to a user turn, so a target further up
   * takes several, each seam-verified like any other. A page already in
   * flight is waited out rather than raced.
   *
   * Resolves true once the window starts at or before `throughIndex`, false
   * as soon as it can't get there: no windowed detail, a detail load in
   * flight, or a page that failed, lost the fetch-generation race or broke
   * the seam (which resets the window to a fresh tail).
   */
  const loadOlderTurnsThrough = async (
    conversationId: number,
    throughIndex: number
  ): Promise<boolean> => {
    for (;;) {
      const detail = get().byConversationId.get(conversationId)?.detail ?? null
      if (!isWindowedDetail(detail)) return false
      const offset = detail.turns_offset
      if (offset <= throughIndex) return true
      const inFlight = olderPageRequests.get(conversationId)
      if (inFlight) {
        await inFlight
        continue
      }
      const request = requestOlderPage(
        conversationId,
        Math.max(offset - throughIndex, OLDER_TURNS_PAGE_SIZE)
      )
      if (!request || !(await request)) return false
      // A merged page always starts above the old window; anything else would
      // ask for the same page forever.
      const after = get().byConversationId.get(conversationId)?.detail ?? null
      if (!isWindowedDetail(after) || after.turns_offset >= offset) return false
    }
  }
  // Bring a passively-VIEWED conversation's detail up to date after its turn
  // completed on another client. See `viewerDetailSyncCancels` above for why the
  // panel's live promotion never fires for such a viewer and why this must poll
  // rather than refetch once. No-op (returns immediately) unless the session is
  // open AND a pure viewer, so the owner's in-flight/just-completed reply is
  // never touched. Never sets `detailLoading` — a passive background sync must
  // not flash a spinner over the content the viewer is already reading — and
  // never supersedes a load that did set it: it waits for that load instead.
  const syncViewerDetail = (nudgedConversationId: number): void => {
    // The nudge carries a positive DB id; map it to the runtime session key,
    // which may be a virtual negative id for a draft-originated tab (issue: the
    // `dbConversationId` fetch fallback below is unreachable without this).
    const conversationId = resolveViewerRuntimeId(
      get().byConversationId,
      nudgedConversationId
    )
    if (conversationId == null) return
    if (authoritativeFetchGeneration.has(conversationId)) return
    const session = get().byConversationId.get(conversationId)
    if (!session || !isPureViewerSession(session)) return
    // Exclusive path: pending cancel fence blocks unfenced viewer destructive sync.
    if (sessionHasPendingCancel(session)) return

    // Restart, don't stack: a fresh nudge supersedes any in-flight poll.
    cancelViewerDetailSync(conversationId)

    let cancelled = false
    let loadWaitedMs = 0
    let timer: ReturnType<typeof setTimeout> | null = null
    const cancel = (): void => {
      cancelled = true
      if (timer) clearTimeout(timer)
      if (viewerDetailSyncCancels.get(conversationId) === cancel) {
        viewerDetailSyncCancels.delete(conversationId)
      }
    }
    viewerDetailSyncCancels.set(conversationId, cancel)

    const attempt = (n: number): void => {
      if (cancelled) return
      const cur = get().byConversationId.get(conversationId)
      // The session vanished (tab closed) or started driving its own turn
      // (a local send / live stream) between ticks — stop; it is no longer a
      // pure viewer this poll may refetch under.
      if (!cur || !isPureViewerSession(cur)) {
        cancel()
        return
      }
      // A detail load the view started (its first fetch, a reload) is in
      // flight. Reading now would bump the fetch generation and drop that
      // load's result as stale, and only that result clears `detailLoading`:
      // a poll that then failed or stopped left the view loading for good. The
      // load is a fresh read in its own right, so wait for it to land and poll
      // on from there, without spending an attempt. Past the cap, give up
      // rather than tick forever behind a load that never settles.
      if (cur.detailLoading) {
        if (loadWaitedMs >= VIEWER_DETAIL_SYNC_LOAD_WAIT_CAP_MS) {
          cancel()
          return
        }
        loadWaitedMs += VIEWER_DETAIL_SYNC_LOAD_WAIT_STEP_MS
        timer = setTimeout(
          () => attempt(n),
          VIEWER_DETAIL_SYNC_LOAD_WAIT_STEP_MS
        )
        return
      }
      // Read the DB fetch id fresh each tick: a just-bound draft resolves its
      // `dbConversationId` asynchronously, and the runtime key alone is not
      // always fetchable (a virtual negative id). Falls back to the key.
      const fetchId = cur.dbConversationId ?? conversationId
      // `getFolderConversation` here can itself emit a `conversation://changed`
      // upsert (auto-title backfill), which re-enters this poll (cancel +
      // restart). That converges — the title only changes a bounded number of
      // times and the attempt cap bounds each run — but it's why this is the one
      // detail fetcher that both triggers and can re-trigger itself.
      const generation = bumpFetchGeneration(conversationId)
      getFolderConversation(fetchId, runtimeRefetchHistoryFetchOptions(cur))
        .then((detail) => {
          if (cancelled) return
          const cur2 = get().byConversationId.get(conversationId)
          if (!cur2 || !isPureViewerSession(cur2)) {
            cancel()
            return
          }
          // The generation gate governs only the COMMIT: a concurrent panel
          // fetch/refetch (or a superseding nudge) that bumped the counter owns
          // the detail now, so we must not clobber it with this (possibly older)
          // read — but we still evaluate convergence below and keep polling,
          // since that superseding read may have landed a pre-reply transcript.
          const isLatest = isLatestGeneration(conversationId, generation)
          // Convergence: keep polling while the reply isn't fully persisted:
          //  - `in_flight_user_turn_id` is the backend's authoritative "a turn
          //    is still running on this connection" flag (set from the pending
          //    user message, cleared at TurnComplete) — it also covers agents
          //    that persist a PARTIAL assistant turn mid-stream (OpenCode,
          //    Gemini), where a role check alone would stop early; and
          //  - a trailing USER turn means the turn ended (per the wire) but its
          //    assistant record hasn't flushed to the JSONL yet (Claude/Codex).
          // Any other settled tail (assistant reply, or no turns) means there is
          // nothing more to wait for.
          const lastTurn = detail.turns[detail.turns.length - 1]
          const replyPending =
            detail.in_flight_user_turn_id != null || lastTurn?.role === "user"
          // Skip a no-op dispatch (identical transcript) so a multi-tick poll
          // doesn't re-render the message list on every attempt. Compare the
          // cheap byte watermark + FULL-transcript turn count rather than
          // deep-diffing turns — with windowed responses the loaded length
          // depends on the window, so the global total is the stable signal.
          // A FETCH_DETAIL_SUCCESS carrying the backend's in-flight stamp keeps
          // the synthesized viewer prompt (`keepAllLiveBuffers`); a settled load
          // replaces it — so "hi" only transiently disappears in the narrow case
          // where a non-in-flight read that lacks the just-sent prompt commits
          // between turns, and the next nudge re-surfaces it.
          const prev = cur2.detail
          const changed =
            !prev ||
            (prev.transcript_watermark ?? null) !==
              (detail.transcript_watermark ?? null) ||
            turnsTotalOf(prev) !== turnsTotalOf(detail)
          // Commit when the transcript advanced (`changed`) OR when the reply
          // just settled (`!replyPending`). The settle case lands the FINAL
          // content for a no-watermark agent that grows its partial assistant
          // turn IN PLACE (OpenCode/Gemini): its final read shares the partial's
          // null watermark and turn count, so `changed` alone would suppress it
          // and the poll would then stop, freezing the viewer on the partial.
          if (isLatest && (changed || !replyPending)) {
            // Re-check exclusive cancel fence before destructive commit.
            if (
              sessionHasPendingCancel(
                get().byConversationId.get(conversationId)
              )
            ) {
              cancel()
              return
            }
            dispatch({
              type: "FETCH_DETAIL_SUCCESS",
              conversationId,
              detail,
              preserveLive: false,
              readSnapshot: cur,
            })
            installWorkflowGraphFromDetail(conversationId, detail)
          }
          if (replyPending && n + 1 < VIEWER_DETAIL_SYNC_DELAYS_MS.length) {
            timer = setTimeout(
              () => attempt(n + 1),
              VIEWER_DETAIL_SYNC_DELAYS_MS[n + 1]
            )
            return
          }
          cancel()
        })
        .catch(() => {
          // A failed read is transient (the transcript may be mid-write); retry
          // on the same schedule, then give up. Never surfaces a detailError —
          // the viewer keeps its current content.
          if (cancelled) return
          if (n + 1 < VIEWER_DETAIL_SYNC_DELAYS_MS.length) {
            timer = setTimeout(
              () => attempt(n + 1),
              VIEWER_DETAIL_SYNC_DELAYS_MS[n + 1]
            )
            return
          }
          cancel()
        })
    }

    attempt(0)
  }

  // Replace what `completeTurn` just promoted for a turn that ended while this
  // client was away (see `unseenTurnEnds`) with the reply read from the
  // transcript. Commits only a read that holds every round the promotion left,
  // down to that reply (`holdsUnseenTurnReply`); gives up, keeping the head as
  // before, when the transcript never gets there. Never sets `detailLoading`:
  // the head of the reply stays on screen while this reads.
  const resyncUnseenTurnEnd = (conversationId: number): void => {
    cancelUnseenTurnResync(conversationId)
    const session = get().byConversationId.get(conversationId)
    if (!session) return

    // Everything the promotion left in `localTurns` — this reply's head and the
    // earlier rounds of the batch — is on disk once the read holds them all, and
    // the read replaces all of it, so all of it goes. A turn of a NEW prompt (a
    // queued follow-up sent the moment this one settled) is in
    // `optimisticTurns` / `liveMessage`, and the commit keeps those.
    const promoted = session.localTurns
    const staleIds = new Set(promoted.map((t) => t.id))
    const batchBoundaryIndex = session.batchBoundaryIndex

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cancel = (): void => {
      cancelled = true
      if (timer) clearTimeout(timer)
      if (unseenTurnResyncCancels.get(conversationId) === cancel) {
        unseenTurnResyncCancels.delete(conversationId)
      }
    }
    unseenTurnResyncCancels.set(conversationId, cancel)

    const retry = (n: number): void => {
      if (n + 1 >= UNSEEN_TURN_RESYNC_DELAYS_MS.length) {
        cancel()
        return
      }
      timer = setTimeout(
        () => attempt(n + 1),
        UNSEEN_TURN_RESYNC_DELAYS_MS[n + 1]
      )
    }

    let loadWaitedMs = 0
    const attempt = (n: number): void => {
      if (cancelled) return
      const cur = get().byConversationId.get(conversationId)
      // Gone (tab closed), or `localTurns` no longer what the promotion left: a
      // load already replaced it (a reload), or a later turn was promoted on top
      // of it, which a read taken now would show twice.
      if (!cur || !holdsExactlyTurns(cur.localTurns, staleIds)) {
        cancel()
        return
      }
      // A load the view started is in flight; only its own result clears
      // `detailLoading`, and reading now would void it. Wait for it, as
      // `syncViewerDetail` does.
      if (cur.detailLoading) {
        if (loadWaitedMs >= VIEWER_DETAIL_SYNC_LOAD_WAIT_CAP_MS) {
          cancel()
          return
        }
        loadWaitedMs += VIEWER_DETAIL_SYNC_LOAD_WAIT_STEP_MS
        timer = setTimeout(
          () => attempt(n),
          VIEWER_DETAIL_SYNC_LOAD_WAIT_STEP_MS
        )
        return
      }
      const fetchId = cur.dbConversationId ?? conversationId
      if (fetchId <= 0) {
        cancel()
        return
      }
      const generation = bumpFetchGeneration(conversationId)
      fetchDetailWindowed(fetchId, cur.detail)
        .then((detail) => {
          if (cancelled) return
          const now = get().byConversationId.get(conversationId)
          if (!now || !holdsExactlyTurns(now.localTurns, staleIds)) {
            cancel()
            return
          }
          // A later read owns the detail; this one may predate it.
          if (
            !isLatestGeneration(conversationId, generation) ||
            !holdsUnseenTurnReply(detail, batchBoundaryIndex, promoted)
          ) {
            retry(n)
            return
          }
          dispatch({
            type: "FETCH_DETAIL_SUCCESS",
            conversationId,
            detail,
            preserveLive: true,
            dropLiveTurnIds: [...staleIds],
          })
          cancel()
        })
        .catch(() => {
          if (!cancelled) retry(n)
        })
    }

    attempt(0)
  }

  const hydrateSettledTurnFromTranscript = (conversationId: number): void => {
    if (authoritativeFetchGeneration.has(conversationId)) return
    const session = get().byConversationId.get(conversationId)
    if (!session) return
    if (sessionHasPendingCancel(session)) return
    // Codex continuations have no optimistic user turn, so completion clears
    // lastTurnOwned. Their promoted fragments still need the same coverage-
    // checked hydration; ownership is only a guard for the viewer sync path.
    if (
      isPureViewerSession(session) &&
      (session.detail?.summary.agent_type !== "codex" ||
        session.localTurns.length === 0)
    )
      return

    cancelSettledTurnHydrate(conversationId)
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cancel = (): void => {
      cancelled = true
      if (timer) clearTimeout(timer)
      if (settledTurnHydrateCancels.get(conversationId) === cancel) {
        settledTurnHydrateCancels.delete(conversationId)
      }
    }
    settledTurnHydrateCancels.set(conversationId, cancel)

    const attempt = (n: number): void => {
      if (cancelled) return
      const cur = get().byConversationId.get(conversationId)
      if (!cur || cur.syncState === "awaiting_persist") {
        cancel()
        return
      }
      if (
        (isPureViewerSession(cur) &&
          (cur.detail?.summary.agent_type !== "codex" ||
            cur.localTurns.length === 0)) ||
        sessionHasPendingCancel(cur)
      ) {
        cancel()
        return
      }
      const fetchId = cur.dbConversationId ?? conversationId
      const generation = bumpFetchGeneration(conversationId)
      getFolderConversation(fetchId, runtimeRefetchHistoryFetchOptions(cur))
        .then((detail) => {
          if (cancelled) return
          const cur2 = get().byConversationId.get(conversationId)
          if (!cur2 || cur2.syncState === "awaiting_persist") {
            cancel()
            return
          }
          if (!isLatestGeneration(conversationId, generation)) {
            if (n + 1 < SETTLED_TURN_HYDRATE_DELAYS_MS.length) {
              timer = setTimeout(
                () => attempt(n + 1),
                SETTLED_TURN_HYDRATE_DELAYS_MS[n + 1]
              )
              return
            }
            cancel()
            return
          }
          const hasTurns = detail.turns.length > 0
          const lastLocalAssistant = [...cur2.localTurns]
            .reverse()
            .find((turn) => turn.role === "assistant")
          const lastLocalGroup = lastReplyGroup(cur2.localTurns)
          const lastPersistedGroup = lastReplyGroup(detail.turns)
          const alignment = alignTurnGroups(
            cur2.localTurns,
            detail,
            cur2.batchBoundaryIndex,
            cur2.batchBoundaryPrefixHash
          )
          const richer =
            lastLocalGroup != null &&
            lastPersistedGroup != null &&
            mergeRicherPersistedReply(
              cur2.localTurns,
              lastLocalGroup,
              detail.turns,
              lastPersistedGroup,
              detail,
              alignment
            )
          if (
            detail.in_flight_user_turn_id == null &&
            hasTurns &&
            (richer || lastLocalAssistant == null)
          ) {
            if (
              sessionHasPendingCancel(
                get().byConversationId.get(conversationId)
              )
            ) {
              cancel()
              return
            }
            dispatch({
              type: "FETCH_DETAIL_SUCCESS",
              conversationId,
              detail,
              preserveLive: true,
              readSnapshot: cur,
            })
            installWorkflowGraphFromDetail(conversationId, detail)
            if (richer || lastLocalAssistant == null) {
              cancel()
              return
            }
          }
          if (n + 1 < SETTLED_TURN_HYDRATE_DELAYS_MS.length) {
            timer = setTimeout(
              () => attempt(n + 1),
              SETTLED_TURN_HYDRATE_DELAYS_MS[n + 1]
            )
            return
          }
          cancel()
        })
        .catch(() => {
          if (cancelled) return
          if (n + 1 < SETTLED_TURN_HYDRATE_DELAYS_MS.length) {
            timer = setTimeout(
              () => attempt(n + 1),
              SETTLED_TURN_HYDRATE_DELAYS_MS[n + 1]
            )
            return
          }
          cancel()
        })
    }

    timer = setTimeout(() => attempt(0), SETTLED_TURN_HYDRATE_DELAYS_MS[0])
  }

  const syncDelegateTerminalDetail = (nudgedConversationId: number): void => {
    const conversationId = resolveViewerRuntimeId(
      get().byConversationId,
      nudgedConversationId
    )
    if (conversationId == null) return
    if (authoritativeFetchGeneration.has(conversationId)) return
    const initial = get().byConversationId.get(conversationId)
    if (!initial) return
    // Exclusive path: do not unfenced-replace while cancel fence is pending.
    if (sessionHasPendingCancel(initial)) return

    // Loaded non-delegate: never terminal-converge.
    if (initial.detail != null && initial.detail.summary.kind !== "delegate") {
      pendingDelegateTerminalSync.delete(conversationId)
      return
    }

    // Detail not seeded yet: queue terminal sync and ensure a preserveLive
    // seed fetch. In-flight plain fetchDetail commits also honor the pending
    // flag (see fetchDetail/refetchDetail). Without this, a terminal trigger
    // before first detail returns early and a later non-preserve commit can
    // permanently clear live/local buffers.
    if (initial.detail == null) {
      pendingDelegateTerminalSync.add(conversationId)
      if (initial.detailLoading) {
        // Wait for the in-flight fetch; success path re-enters this sync.
        return
      }
      // Start a seed even when live buffers would make fetchDetail no-op.
      cancelViewerDetailSync(conversationId)
      delegateTerminalSyncCancels.get(conversationId)?.()
      let cancelled = false
      const cancel = (): void => {
        cancelled = true
        if (delegateTerminalSyncCancels.get(conversationId) === cancel) {
          delegateTerminalSyncCancels.delete(conversationId)
        }
      }
      delegateTerminalSyncCancels.set(conversationId, cancel)
      const fetchId = initial.dbConversationId ?? conversationId
      const generation = bumpFetchGeneration(conversationId)
      getFolderConversation(fetchId, coldHistoryFetchOptions())
        .then((detail) => {
          if (cancelled) return
          if (
            sessionHasPendingCancel(get().byConversationId.get(conversationId))
          ) {
            cancel()
            return
          }
          if (isLatestGeneration(conversationId, generation)) {
            dispatch({
              type: "FETCH_DETAIL_SUCCESS",
              conversationId,
              detail,
              preserveLive: true,
              readSnapshot: initial,
            })
            installWorkflowGraphFromDetail(conversationId, detail)
          }
          if (pendingDelegateTerminalSync.has(conversationId)) {
            schedulePendingDelegateTerminalSync(conversationId)
          }
        })
        .catch((error: unknown) => {
          if (cancelled) return
          if (
            sessionHasPendingCancel(get().byConversationId.get(conversationId))
          ) {
            cancel()
            return
          }
          // Surface as terminal-sync failure; keep live content. Drop the
          // pending flag so a later explicit trigger can re-queue cleanly.
          pendingDelegateTerminalSync.delete(conversationId)
          dispatch({
            type: "SET_DELEGATE_SYNC_ERROR",
            conversationId,
            error: toErrorMessage(error),
          })
          cancel()
        })
      return
    }

    // Detail is a delegate — leave the pending queue and run convergence.
    pendingDelegateTerminalSync.delete(conversationId)

    cancelViewerDetailSync(conversationId)
    delegateTerminalSyncCancels.get(conversationId)?.()
    dispatch({
      type: "SET_DELEGATE_SYNC_ERROR",
      conversationId,
      error: null,
    })

    const anchor = captureDelegateTerminalSyncAnchor(get(), conversationId)
    const localAlignmentBoundaryIndex =
      anchor?.alignmentPersistedIndex != null
        ? turnsOffsetOf(initial.detail) + anchor.alignmentPersistedIndex
        : undefined
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cancel = (): void => {
      cancelled = true
      if (timer) clearTimeout(timer)
      if (delegateTerminalSyncCancels.get(conversationId) === cancel) {
        delegateTerminalSyncCancels.delete(conversationId)
      }
    }
    delegateTerminalSyncCancels.set(conversationId, cancel)

    const committedDetailHasConverged = (): boolean => {
      const committed = get().byConversationId.get(conversationId)?.detail
      return (
        committed != null && delegateTerminalDetailConverged(committed, anchor)
      )
    }

    const fail = (message = DELEGATE_TERMINAL_SYNC_FAILED): void => {
      if (cancelled) return
      dispatch({
        type: "SET_DELEGATE_SYNC_ERROR",
        conversationId,
        error: message,
      })
      cancel()
    }

    const attempt = (index: number): void => {
      if (cancelled) return
      const current = get().byConversationId.get(conversationId)
      if (!current || current.detail?.summary.kind !== "delegate") {
        cancel()
        return
      }
      // Exclusive path: stop while a cancel fence is pending.
      if (sessionHasPendingCancel(current)) {
        cancel()
        return
      }
      const fetchId = current.dbConversationId ?? conversationId
      const generation = bumpFetchGeneration(conversationId)
      getFolderConversation(fetchId, runtimeRefetchHistoryFetchOptions(current))
        .then((detail) => {
          if (cancelled) return
          const currentAfterRead = get().byConversationId.get(conversationId)
          if (!currentAfterRead) {
            cancel()
            return
          }
          // Recheck fence at commit time (fence may start mid-flight).
          if (sessionHasPendingCancel(currentAfterRead)) {
            cancel()
            return
          }
          const latest = isLatestGeneration(conversationId, generation)
          const converged = delegateTerminalDetailConverged(detail, anchor)
          if (latest) {
            dispatch({
              type: "FETCH_DETAIL_SUCCESS",
              conversationId,
              detail,
              preserveLive: !converged,
              localAlignmentBoundaryIndex,
              readSnapshot: current,
            })
            installWorkflowGraphFromDetail(conversationId, detail)
          }
          if ((latest && converged) || committedDetailHasConverged()) {
            cancel()
            return
          }
          if (index + 1 >= VIEWER_DETAIL_SYNC_DELAYS_MS.length) {
            fail()
            return
          }
          timer = setTimeout(
            () => attempt(index + 1),
            VIEWER_DETAIL_SYNC_DELAYS_MS[index + 1]
          )
        })
        .catch((error: unknown) => {
          if (cancelled) return
          if (
            sessionHasPendingCancel(get().byConversationId.get(conversationId))
          ) {
            cancel()
            return
          }
          if (committedDetailHasConverged()) {
            cancel()
            return
          }
          if (index + 1 >= VIEWER_DETAIL_SYNC_DELAYS_MS.length) {
            fail(toErrorMessage(error))
            return
          }
          timer = setTimeout(
            () => attempt(index + 1),
            VIEWER_DETAIL_SYNC_DELAYS_MS[index + 1]
          )
        })
    }

    attempt(0)
  }
  resumeDelegateTerminalSync = syncDelegateTerminalDetail

  const syncTurnMetadata = (
    dbConversationId: number,
    runtimeConversationId?: number
  ): (() => void) => {
    const runtimeId = runtimeConversationId ?? dbConversationId
    let cancelled = false
    let timerId: ReturnType<typeof setTimeout> | null = null
    // Highest attempt whose timer has been armed. Keeps the schedule a single
    // chain: only the newest timer is held in `timerId`, so a second call for
    // the same attempt (a throwing `then` handler reaching the `catch` after
    // it already scheduled) would strand an uncancellable one.
    let armed = -1
    // Rounds spent waiting on a reply whose record IS on disk but whose usage
    // is not (see the retry decision below). Counted separately from `armed`
    // so the allowance is the same wherever in the schedule that state first
    // shows up.
    let usageOnlyRounds = 0

    // Advance the backoff, unless this sync was cancelled, already moved on,
    // or has run out of attempts. Hoisted so the attempt below can call it;
    // `trySync` is initialized before the first timer is ever armed.
    function scheduleNext(attempt: number): void {
      if (cancelled) return
      const next = attempt + 1
      if (next >= TURN_METADATA_SYNC_DELAYS_MS.length) return
      if (next <= armed) return
      trySync(next)
    }

    const trySync = (attempt: number) => {
      armed = attempt
      timerId = setTimeout(() => {
        if (cancelled) return
        const session = get().byConversationId.get(runtimeId)
        if (!session || session.localTurns.length === 0) return
        // A prompt is in flight again — the user typed ahead inside our
        // backoff, or the queue auto-flushed the moment the reply settled.
        // Patching is unsafe mid-turn, but ABANDONING the schedule is worse:
        // the reply that just finished may still be unflushed, and this poll
        // is the only thing that would ever fill in its stats. Skip the
        // roundtrip, keep the schedule. (A completion cancels this sync and
        // starts a fresh one, so nothing double-runs.)
        if (session.syncState === "awaiting_persist") {
          scheduleNext(attempt)
          return
        }

        // Windowed fetch anchored at the batch boundary: the response then
        // holds exactly this batch's turns (plus anything appended after),
        // never the history the baseline counted.
        const boundaryIndex = session.batchBoundaryIndex
        getFolderConversation(
          dbConversationId,
          boundaryIndex != null ? { fromIndex: boundaryIndex } : undefined
        )
          .then((parsed) => {
            if (cancelled) return
            const cur = get().byConversationId.get(runtimeId)
            if (!cur || cur.localTurns.length === 0) return
            if (cur.syncState === "awaiting_persist") {
              scheduleNext(attempt)
              return
            }

            const localAssistantIndices: number[] = []
            for (let i = 0; i < cur.localTurns.length; i++) {
              if (cur.localTurns[i].role === "assistant") {
                localAssistantIndices.push(i)
              }
            }

            // Persisted history precedes this batch in the parse; the count
            // of leading parsed assistant turns that are history tells the
            // alignment where the batch starts so it never folds a historical
            // turn's stats into the first reply.
            //
            // WINDOWED response: the fingerprint gate decides. The window was
            // requested at the batch boundary, so on a verified prefix the
            // count is simply 0 (the whole window is this session's — the
            // same semantics as the adopt path). A mismatch — boundary hash
            // absent (captured under a legacy detail), offset not honored,
            // or the prefix rewritten by compaction between capture and sync
            // — means count-based alignment could pin WRONG metadata onto
            // local turns, and first-write-wins would make that permanent.
            // Metadata absence is recoverable; a mis-patch is not. So skip
            // the turn patches entirely (session stats are still safe: they
            // describe the full transcript regardless of the window).
            //
            // LEGACY response (old server, or no boundary was captured): the
            // full parse, cut below.
            const responseWindowed = isWindowedDetail(parsed)
            const boundaryHash = cur.batchBoundaryPrefixHash
            const windowVerified =
              responseWindowed &&
              boundaryHash != null &&
              parsed.turns_offset === boundaryIndex &&
              parsed.prefix_hash === boundaryHash
            // A legacy response is the whole transcript. Cut it at the batch
            // boundary too, so it opens where `localTurns` do, exactly like
            // the window would: counting history replies alone leaves the
            // prompt of a viewer batch whose echo deduped against `detail`
            // at the front, one round more than the tab holds, and a parse a
            // round behind then hands the first reply's stats to the newest.
            // The cut is trusted only while the history before it still holds
            // the `historyAssistantBaseline` replies it held at capture;
            // otherwise the baseline alone (the old math) decides, aligning
            // from the end.
            const legacyCut =
              !responseWindowed &&
              boundaryIndex != null &&
              boundaryIndex <= parsed.turns.length &&
              parsed.turns
                .slice(0, boundaryIndex)
                .filter((t) => t.role === "assistant").length ===
                (cur.historyAssistantBaseline ?? 0)
            const parsedTurns =
              legacyCut && boundaryIndex != null
                ? parsed.turns.slice(boundaryIndex)
                : parsed.turns
            const persistedAssistantCount =
              responseWindowed || legacyCut
                ? 0
                : (cur.historyAssistantBaseline ?? 0)
            const patches =
              responseWindowed && !windowVerified
                ? []
                : computeTurnMetadataPatches({
                    localTurns: cur.localTurns,
                    parsedTurns,
                    persistedAssistantCount,
                    parseOpensAtBatch: windowVerified || legacyCut,
                    parseEndsWithAssistant: parseHoldsTheLatestRound(
                      parsed.turns,
                      cur.localTurns
                    ),
                  })
            // An unverified window is worth another look ONLY when the
            // transcript is behind: `fromIndex` clamps to the total, so an
            // offset SHORT of the boundary means the batch has not reached
            // disk yet and a later round can verify. Every other mismatch is
            // permanent for this batch — the boundary hash is absent (captured
            // under a legacy detail) or the prefix was rewritten at the same
            // offset (compaction) — and patches stay `[]` however long we
            // poll, so five reparses would buy nothing.
            const windowUnverifiableForGood =
              responseWindowed &&
              !windowVerified &&
              !(boundaryIndex != null && parsed.turns_offset < boundaryIndex)

            // Preserve broker-stamped tool metadata (including delegation
            // task previews/runtime projection) using the same history-aware
            // alignment as the scalar metadata helper above.
            // An unverified window must not pin tool meta either: the same
            // mis-alignment the scalar patches refuse applies to tool rows.
            if (!(responseWindowed && !windowVerified)) {
              const parsedAssistantTurns = parsedTurns.filter(
                (turn) => turn.role === "assistant"
              )
              const historyBoundary = Math.min(
                Math.max(persistedAssistantCount, 0),
                parsedAssistantTurns.length
              )
              const sessionParsedTurns =
                parsedAssistantTurns.slice(historyBoundary)
              const offset =
                sessionParsedTurns.length - localAssistantIndices.length
              for (let i = 0; i < localAssistantIndices.length; i++) {
                const parsedIdx = Math.max(offset, 0) + i
                const matchedTurns =
                  parsedIdx >= 0 && parsedIdx < sessionParsedTurns.length
                    ? [sessionParsedTurns[parsedIdx]]
                    : []
                const toolMetaTurns =
                  i === 0 && offset > 0
                    ? [...sessionParsedTurns.slice(0, offset), ...matchedTurns]
                    : matchedTurns
                const index = localAssistantIndices[i]
                const toolMeta = collectToolMetaPatches(
                  cur.localTurns[index],
                  toolMetaTurns
                )
                if (toolMeta.length === 0) continue
                const existing = patches.find((patch) => patch.index === index)
                if (existing) existing.tool_meta = toolMeta
                else patches.push({ index, tool_meta: toolMeta })
              }
            }

            if (patches.length > 0 || parsed.session_stats) {
              dispatch({
                type: "PATCH_TURN_METADATA",
                conversationId: runtimeId,
                turnPatches: patches,
                sessionStats: parsed.session_stats,
              })
            }

            // How far behind the transcript still is, judged on the NEWEST
            // local reply — read from the STORE, not from this round's
            // patches, so a value an earlier round already pinned counts as
            // covered (first-write-wins).
            //
            // NOTHING at all (no usage, no completion time): the parse either
            // does not hold that reply yet, or holds it UNFINALIZED — deepseek
            // attaches both from the single `turn/end` record, which can land
            // several frames after the reply's text. A transcript that has
            // not reached the newest round may not hold its prompt either,
            // and that prompt is what closes the round before it for naming
            // (`computeTurnMetadataPatches`) — so it gets the whole schedule.
            //
            // Usage ALONE missing is a much shorter wait: the reply's own
            // record is on disk (it carried the completion time) and only a
            // trailing metering record is outstanding — codex writes
            // `token_count` as the line after the agent message. One extra
            // look covers that, and capping it there keeps an agent that never
            // reports usage at all (Cursor) from polling out the full schedule
            // on every single turn.
            //
            // The completion clock is judged on its own, not as a rider on
            // usage: a reply whose tokens landed but whose end-marker did not
            // would otherwise end the schedule on the spot and leave the
            // footer's time empty for good (first-write-wins never reopens it).
            //
            // A SURPLUS — the parser split the reply, or an out-of-turn record
            // landed — is deliberately not a retry signal: it patches the
            // newest reply, so it stops here.
            const after = get().byConversationId.get(runtimeId)
            const lastLocalAssistantIndex =
              localAssistantIndices[localAssistantIndices.length - 1]
            const newest =
              lastLocalAssistantIndex === undefined
                ? undefined
                : after?.localTurns[lastLocalAssistantIndex]
            if (
              newest != null &&
              (newest.usage == null || newest.completed_at == null)
            ) {
              if (newest.completed_at == null) {
                if (!windowUnverifiableForGood) scheduleNext(attempt)
              } else if (newest.usage == null && usageOnlyRounds < 1) {
                usageOnlyRounds += 1
                scheduleNext(attempt)
              }
            }
          })
          .catch(() => {
            // A failed read is transient (the transcript may be mid-write, or
            // the window fetch raced a compaction): stay on the schedule
            // rather than dropping the reply's metadata for good. Never
            // surfaces an error — localTurns content remains visible.
            scheduleNext(attempt)
          })
      }, TURN_METADATA_SYNC_DELAYS_MS[attempt])
    }

    trySync(0)

    return () => {
      cancelled = true
      if (timerId) clearTimeout(timerId)
    }
  }

  const markOutOfTurnContent = (conversationId: number): void => {
    dispatch({ type: "MARK_OUT_OF_TURN_CONTENT", conversationId })
  }

  const actions: RuntimeActions = {
    fetchDetail,
    refetchDetail,
    reloadDetail,
    loadOlderHistory,
    recordTurnOutcome,
    startCancelReconcile,
    clearCancelReconcile,
    loadOlderTurns,
    loadOlderTurnsThrough,
    markOutOfTurnContent,
    syncViewerDetail,
    hydrateSettledTurnFromTranscript,
    syncDelegateTerminalDetail,
    syncTurnMetadata,
    completeTurn: (conversationId, liveMessage) => {
      // Immediate refetchDetail stays forbidden (tried and reverted): a
      // same-tick read races the transcript flush and `preserveLive: false`
      // discarded an already-correct promote. The dispatch below promotes
      // live buffers synchronously.
      // Grok tool turns and Codex turns still hydrate later: final text can
      // land only on disk when the adapter misses streaming deltas.
      // `hydrateSettledTurnFromTranscript` commits only a strictly richer persist.
      // A turn that ended while this client was away promotes only the head of
      // the reply; `resyncUnseenTurnEnd` polls until the transcript holds it.
      const unseen = unseenTurnEnds.delete(conversationId)
      const sessionBefore = get().byConversationId.get(conversationId)
      const sourceLiveMessage =
        liveMessage !== undefined ? liveMessage : sessionBefore?.liveMessage
      const hadToolActivity =
        sourceLiveMessage?.content.some(
          (block) => block.type === "tool_call"
        ) ?? false
      dispatch({ type: "COMPLETE_TURN", conversationId, liveMessage })
      persistTurnGenerationFromSession(conversationId, sessionBefore)
      if (
        hadToolActivity ||
        (sessionBefore?.detail?.summary.agent_type === "codex" &&
          sourceLiveMessage?.content.some(
            (block) => block.type === "text" || block.type === "thinking"
          ))
      ) {
        hydrateSettledTurnFromTranscript(conversationId)
      }
      if (unseen) resyncUnseenTurnEnd(conversationId)
    },
    markTurnEndUnseen: (externalId) => {
      for (const [conversationId, session] of get().byConversationId) {
        if (session.externalId !== externalId) continue
        // Only a session the coming promotion drains; one with no turn in its
        // live buffers did not stream this one.
        if (
          session.liveMessage === null &&
          session.optimisticTurns.length === 0
        )
          continue
        unseenTurnEnds.add(conversationId)
      }
    },
    appendOptimisticTurn: (conversationId, turn, turnToken, options) => {
      // New prompt: cancel coordinator timers + soft fence + bump generation.
      // Parking a queued/bounced turn is not a new prompt — keep cancel state.
      if (!options?.queuePending) {
        stopCancelReconcileTimers(conversationId)
        stopSoftFenceTimer(conversationId)
        bumpCancelGeneration(conversationId)
        detachRuntimeFromUserStopCompletionRegistries(conversationId)
      }
      dispatch({
        type: "APPEND_OPTIMISTIC_TURN",
        conversationId,
        turn,
        turnToken,
        queuePending: options?.queuePending,
      })
    },
    removeOptimisticTurn: (conversationId, id, opts) =>
      dispatch(
        opts?.alsoPromoted
          ? {
              type: "REMOVE_OPTIMISTIC_TURN",
              conversationId,
              id,
              alsoPromoted: true,
            }
          : { type: "REMOVE_OPTIMISTIC_TURN", conversationId, id }
      ),
    markOptimisticUnsent: (conversationId, id) =>
      dispatch({ type: "MARK_OPTIMISTIC_UNSENT", conversationId, id }),
    truncateAtTurn: (conversationId, cut) => {
      const session = get().byConversationId.get(conversationId)
      if (!session) return false
      if (!locateCutTarget(session, cut)) {
        // The caller reloads instead; that load (or any that beats it) drops
        // the stale turns and re-anchors the batch.
        dispatch({
          type: "REQUEST_BATCH_REBASE",
          conversationId,
          dropLiveTurnIds: cut.staleLiveTurnIds,
        })
        return false
      }
      // A fetch issued before the cut read the history before it; landing
      // now it would put the cut turns back over the edited message.
      bumpFetchGeneration(conversationId)
      dispatch({
        type: "TRUNCATE_AT_TURN",
        conversationId,
        turnId: cut.turnId,
        agentMessageId: cut.agentMessageId,
        keepFromTurnId: cut.keepFromTurnId,
      })
      return true
    },
    appendViewerUserTurn: (conversationId, turn, marksOrOptions) => {
      const sessionBefore = get().byConversationId.get(conversationId)
      // Exact-id sender-echo must keep cancel timers + ownership. Every other
      // path is a real co-controller/viewer prompt (visible append or
      // same-text content-dedup under a new id) and must invalidate even when
      // pendingCancel is still null (Stop before typed user_stop envelope).
      // The provider's already-admitted coalesced user_stop projection is the
      // exception: invalidating here would make that same terminal stale.
      const exactIdEcho = isExactIdViewerUserEcho(sessionBefore, turn.id)
      const preserveCancelOwnership =
        marksOrOptions != null &&
        "preserveCancelOwnership" in marksOrOptions &&
        marksOrOptions.preserveCancelOwnership === true
      const marks =
        marksOrOptions != null && !("preserveCancelOwnership" in marksOrOptions)
          ? (marksOrOptions as ViewerUserTurnMarks)
          : undefined
      dispatch(
        marks
          ? { type: "APPEND_VIEWER_USER_TURN", conversationId, turn, marks }
          : { type: "APPEND_VIEWER_USER_TURN", conversationId, turn }
      )
      if (!exactIdEcho && !preserveCancelOwnership) {
        stopCancelReconcileTimers(conversationId)
        stopSoftFenceTimer(conversationId)
        bumpCancelGeneration(conversationId)
        detachRuntimeFromUserStopCompletionRegistries(conversationId)
      }
    },
    loadPromptOriginal,
    noteSteerRewrite: (conversationId, noteId, rewrite) =>
      dispatch({
        type: "SET_STEER_REWRITE",
        conversationId,
        noteId,
        rewrite,
      }),
    applyBackgroundActivity: (
      conversationId,
      turns,
      watermark,
      transcriptReset = false
    ) => {
      const currentEntries = transcriptReset
        ? []
        : (get().byConversationId.get(conversationId)?.backgroundTurns ?? [])
      const ids = new Set(currentEntries.map((entry) => entry.turn.id))
      for (const turn of turns) ids.add(turn.id)
      const evicted = ids.size > BACKGROUND_OVERLAY_HARD_CAP
      dispatch({
        type: "APPLY_BACKGROUND_ACTIVITY",
        conversationId,
        turns,
        watermark,
        transcriptReset,
      })
      return evicted
    },
    resolveBackgroundTask: (conversationId, settlement) =>
      dispatch({
        type: "RESOLVE_BACKGROUND_TASK",
        conversationId,
        settlement,
      }),
    applyBackgroundTaskProgress: (conversationId, toolUseId, meta) =>
      dispatch({
        type: "APPLY_BACKGROUND_TASK_PROGRESS",
        conversationId,
        toolUseId,
        meta,
      }),
    applyCancelledTurnReports: (conversationId, reports) =>
      dispatch({
        type: "APPLY_CANCELLED_TURN_REPORTS",
        conversationId,
        reports,
      }),
    setLiveMessage: (conversationId, liveMessage, isLive, deliveryIds) => {
      dispatch({
        type: "SET_LIVE_MESSAGE",
        conversationId,
        liveMessage,
        isLive,
      })
      // Queue after the Zustand update; the desktop listener flushes after
      // markTransactionComplete so stage order stays receipt→tx→live→paint.
      // Prefer explicit IDs, else the process-local in-flight delivery binding.
      // Skip entirely when inactive so the hot path stays a single boolean check.
      if (!streamingPerfRecorder.isActive()) return
      const ids =
        deliveryIds && deliveryIds.length > 0
          ? deliveryIds
          : streamingPerfRecorder.getCurrentDeliveryIds()
      if (ids && ids.length > 0) {
        streamingPerfRecorder.queueLivePublication(ids)
      }
    },
    setExternalId: (conversationId, externalId) => {
      const prev = get().byConversationId.get(conversationId)?.externalId
      if (prev != null && prev !== externalId) {
        stopCancelReconcileTimers(conversationId)
        stopSoftFenceTimer(conversationId)
        bumpCancelGeneration(conversationId)
        detachRuntimeFromUserStopCompletionRegistries(conversationId)
      }
      dispatch({ type: "SET_EXTERNAL_ID", conversationId, externalId })
    },
    setDbConversationId: (conversationId, dbConversationId) => {
      const prev = get().byConversationId.get(conversationId)?.dbConversationId
      if (prev != null && prev !== dbConversationId) {
        stopCancelReconcileTimers(conversationId)
        stopSoftFenceTimer(conversationId)
        bumpCancelGeneration(conversationId)
        detachRuntimeFromUserStopCompletionRegistries(conversationId)
      }
      if (dbConversationId != null && conversationId !== dbConversationId) {
        aliasRequestUsageIds(conversationId, dbConversationId)
      }
      dispatch({
        type: "SET_DB_CONVERSATION_ID",
        conversationId,
        dbConversationId,
      })
    },
    setSyncState: (conversationId, syncState) =>
      dispatch({ type: "SET_SYNC_STATE", conversationId, syncState }),
    migrateConversation: (fromConversationId, toConversationId) => {
      if (fromConversationId === toConversationId) return

      // The mark follows the session it was made for (see `unseenTurnEnds`).
      if (unseenTurnEnds.delete(fromConversationId)) {
        unseenTurnEnds.add(toConversationId)
      }
      cancelUnseenTurnResync(fromConversationId)
      cancelUnseenTurnResync(toConversationId)

      bumpHistoryPageGeneration(fromConversationId)
      bumpHistoryPageGeneration(toConversationId)

      const fromSession = get().byConversationId.get(fromConversationId)
      const toSession = get().byConversationId.get(toConversationId)
      // Snapshot cancel-path state before merging sessions.
      const softFenceBefore =
        fromSession?.softFence === true || toSession?.softFence === true
      // Prefer source deadline; fall back to destination (destination-only soft fence).
      const softFenceDeadline =
        softFenceDeadlineById.get(fromConversationId) ??
        softFenceDeadlineById.get(toConversationId)
      const fromOutcomeKey = recordedTurnOutcomeKeys.get(fromConversationId)
      const fromOwnership = userStopOwnershipById.get(fromConversationId)
      // Runtime-key migration moves the generation counter value — no bump
      // when the source is the cancel owner. Destination-only coordinator
      // keeps its existing gen so gates still match pendingCancel.
      const fromGen = getCancelGeneration(fromConversationId)

      const fromHasRuntime = cancelReconcileRuntimes.has(fromConversationId)
      const toHasRuntime = cancelReconcileRuntimes.has(toConversationId)

      // Coordinator ownership across migrate:
      // - Source runtime present → rekey to destination (replaces any dest worker).
      // - Source absent, destination present → keep destination worker as surviving
      //   owner (do NOT cancel it — that orphans pendingCancel from the reducer).
      // - Neither → no runtime work.
      if (fromHasRuntime) {
        rekeyCancelReconcileRuntime(fromConversationId, toConversationId)
        // Source is cancel owner: move its generation counter (no bump).
        cancelGenerationById.set(toConversationId, fromGen)
      } else if (toHasRuntime) {
        // Destination-only coordinator: leave runtime + gen on `to` untouched.
      } else {
        // No live coordinator; still move gen for ownership no-bump semantics.
        cancelGenerationById.set(toConversationId, fromGen)
      }

      // Soft-fence timers: capture deadlines above, then stop both ids and re-arm.
      stopSoftFenceTimer(fromConversationId)
      stopSoftFenceTimer(toConversationId)
      cancelViewerDetailSync(fromConversationId)
      cancelViewerDetailSync(toConversationId)
      delegateTerminalSyncCancels.get(fromConversationId)?.()
      delegateTerminalSyncCancels.get(toConversationId)?.()

      // Carry user_stop ownership with the session. Keep the from-id entry as
      // a tombstone so late envelopes still keyed on the old id see a record
      // (session-map absence makes isStale true for FROM).
      if (fromOwnership) {
        userStopOwnershipById.set(toConversationId, fromOwnership)
      }
      migrateUserStopCompletionRegistries(fromConversationId, toConversationId)

      // Migrate recorded outcome idempotency keys to both ids (duplicate
      // envelope after migrate must not second footer on either key).
      if (fromOutcomeKey) {
        recordedTurnOutcomeKeys.set(toConversationId, fromOutcomeKey)
      } else {
        const toKey = recordedTurnOutcomeKeys.get(toConversationId)
        if (toKey) {
          recordedTurnOutcomeKeys.set(fromConversationId, toKey)
        }
      }

      dispatch({
        type: "MIGRATE_CONVERSATION",
        fromConversationId,
        toConversationId,
      })
      liveTranscriptStore.migrate(fromConversationId, toConversationId)

      const merged = get().byConversationId.get(toConversationId)

      // Consistency: never leave pendingCancel without a live worker.
      // (Destination-only path keeps runtime; source rekey keeps runtime; if
      // pending somehow exists without a runtime, clear the orphan key.)
      if (
        merged?.pendingCancel != null &&
        !cancelReconcileRuntimes.has(toConversationId)
      ) {
        dispatch({
          type: "CLEAR_CANCEL_RECONCILE",
          conversationId: toConversationId,
        })
      }

      // Re-arm soft-fence age-out under the new runtime id, preserving deadline.
      if (merged?.softFence || softFenceBefore) {
        if (merged && !merged.softFence && softFenceBefore) {
          dispatch({
            type: "ARM_SOFT_FENCE",
            conversationId: toConversationId,
          })
        }
        const after = get().byConversationId.get(toConversationId)
        if (after?.softFence) {
          scheduleSoftFenceAgeOut(
            toConversationId,
            softFenceDeadline ?? Date.now() + SOFT_FENCE_AGE_OUT_MS
          )
        }
      }
    },
    setPendingCleanup: (conversationId, pendingCleanup) =>
      dispatch({ type: "SET_PENDING_CLEANUP", conversationId, pendingCleanup }),
    setAcpLoadError: (conversationId, error) =>
      dispatch({ type: "SET_ACP_LOAD_ERROR", conversationId, error }),
    setLiveOwnsActiveTurn: (conversationId, value, kickoffText) =>
      dispatch({
        type: "SET_LIVE_OWNS_ACTIVE_TURN",
        conversationId,
        value,
        kickoffText,
      }),
    removeConversation: (conversationId) => {
      // Invalidate any outstanding fetch for this conversation so a
      // late-arriving response can't resurrect the session with stale
      // detail. See `fetchGeneration` above.
      bumpFetchGeneration(conversationId)
      bumpHistoryPageGeneration(conversationId)
      authoritativeFetchGeneration.delete(conversationId)
      stopCancelReconcileTimers(conversationId)
      stopSoftFenceTimer(conversationId)
      bumpCancelGeneration(conversationId)
      recordedTurnOutcomeKeys.delete(conversationId)
      userStopOwnershipById.delete(conversationId)
      detachRuntimeFromUserStopCompletionRegistries(conversationId)
      // Stop a viewer-sync poll whose tab just closed (its own tick guard would
      // also stop it on the next fire, but cancelling now drops the pending
      // timer immediately).
      cancelViewerDetailSync(conversationId)
      cancelSettledTurnHydrate(conversationId)
      delegateTerminalSyncCancels.get(conversationId)?.()
      pendingDelegateTerminalSync.delete(conversationId)
      unseenTurnEnds.delete(conversationId)
      cancelUnseenTurnResync(conversationId)
      dispatch({ type: "REMOVE_CONVERSATION", conversationId })
      liveTranscriptStore.remove(conversationId)
    },
    reset: () => {
      cancelAllDetailSyncs()
      invalidateOutstandingDetailRequests()
      cancelGenerationById.clear()
      recordedTurnOutcomeKeys.clear()
      userStopNoCoordinatorCompletions.clear()
      userStopCompletionRegistries.clear()
      cancelReconcileRuntimes.clear()
      authoritativeFetchGeneration.clear()
      unseenTurnEnds.clear()
      for (const cancel of [...unseenTurnResyncCancels.values()]) cancel()
      unseenTurnResyncCancels.clear()
      dispatch({ type: "RESET" })
      liveTranscriptStore.reset()
    },
  }

  return {
    byConversationId: new Map<number, ConversationRuntimeSession>(),
    conversationIdByExternalId: new Map<string, number>(),
    actions,
  }
})

// ─── Read helpers ────────────────────────────────────────────────────────
// Callbacks/effects read fresh state through `getState()` (no subscription);
// components subscribe via `useConversationRuntimeStore(selector)` instead.

/** Current runtime session for a conversation, or null. */
export function getRuntimeSession(
  conversationId: number
): ConversationRuntimeSession | null {
  return (
    useConversationRuntimeStore
      .getState()
      .byConversationId.get(conversationId) ?? null
  )
}

// Sessions a view released on unmount, each waiting one task for its removal.
const pendingSessionReleases = new Map<number, ReturnType<typeof setTimeout>>()

/**
 * Remove a runtime session once the current task is over, unless a view claims
 * it first (`claimRuntimeSession`).
 *
 * This is how a conversation view gives up its session on unmount, because an
 * unmount cannot tell that a view is about to mount straight back onto the
 * same session: React StrictMode replays the effects of every fresh mount in
 * development, and the desktop/mobile layout swap remounts every view in one
 * commit. Neither moves the tab, so neither is a reparent, and removing the
 * session on the spot emptied the transcript under the view that came back —
 * its live-message sink recreates the session with live data and no detail,
 * and `fetchDetail` skips a session that already has live data.
 */
export function releaseRuntimeSession(conversationId: number): void {
  const pending = pendingSessionReleases.get(conversationId)
  if (pending != null) clearTimeout(pending)
  pendingSessionReleases.set(
    conversationId,
    setTimeout(() => {
      pendingSessionReleases.delete(conversationId)
      useConversationRuntimeStore
        .getState()
        .actions.removeConversation(conversationId)
    }, 0)
  )
}

/** Keep a session a view is mounting on: cancels its pending release. */
export function claimRuntimeSession(conversationId: number): void {
  const pending = pendingSessionReleases.get(conversationId)
  if (pending == null) return
  clearTimeout(pending)
  pendingSessionReleases.delete(conversationId)
}

/** Resolve a runtime conversation id from an agent's external session id. */
export function getConversationIdByExternalIdFromStore(
  externalId: string
): number | null {
  return (
    useConversationRuntimeStore
      .getState()
      .conversationIdByExternalId.get(externalId) ?? null
  )
}

/** Derived render timeline for a conversation (reads current state). */
export function getTimelineTurns(
  conversationId: number
): ConversationTimelineTurn[] {
  return computeTimeline(useConversationRuntimeStore.getState(), conversationId)
}

/**
 * Historical timeline only (no streaming phase). Cached with a key that
 * excludes ordinary live token text so content-only live appends return the
 * exact same array and entry references. A change in `liveShowsReply` or the
 * steering-content signature still misses.
 */
export function selectHistoricalTimelineTurns(
  state: ConversationRuntimeState,
  conversationId: number,
  liveShowsReply?: boolean
): ConversationTimelineTurn[] {
  if (liveShowsReply !== undefined) {
    return computeHistoricalTimeline(state, conversationId, liveShowsReply)
  }
  const session = state.byConversationId.get(conversationId)
  // No live message renders no assistant. Do not use this false when a live
  // message exists and the caller did not pass the boolean — that would hide
  // a persisted reply the full timeline still shows, or the reverse.
  if (!session?.liveMessage) {
    return computeHistoricalTimeline(state, conversationId, false)
  }
  const showsReply = buildStreamingTurnsFromLiveMessage(
    conversationId,
    session.liveMessage,
    { agentType: resolveSessionAgentType(session) }
  ).turns.some((turn) => turn.role === "assistant")
  return computeHistoricalTimeline(state, conversationId, showsReply)
}

/**
 * Whether a session already holds turns of an ongoing conversation (an
 * optimistic prompt, a live stream, or promoted local turns). `fetchDetail`
 * skips such a session, and `useConversationDetail` asks the same question to
 * tell whether its auto-fetch is about to run — one predicate, so the hook can
 * never report a fetch as pending that `fetchDetail` would then decline.
 *
 * A live message from a truncated attach snapshot is not that complete turn:
 * omitted tool calls, and especially omitted live refs, have to come from the
 * saved transcript, so such a session does not count (MyCodeBuddy).
 */
export function sessionHoldsActiveTurns(
  session: ConversationRuntimeSession
): boolean {
  const snapshotToolGap =
    (session.liveMessage?.snapshotOmittedToolCalls ?? 0) > 0 ||
    (session.liveMessage?.snapshotOmittedLiveToolRefs ?? 0) > 0
  if (snapshotToolGap) return false
  return (
    session.optimisticTurns.length > 0 ||
    session.liveMessage !== null ||
    session.localTurns.length > 0
  )
}

/**
 * State-taking timeline selector for `useConversationRuntimeStore(...)`.
 * Compatibility path: stable historical rows plus canonical live streaming
 * turns for consumers not yet migrated to the historical/live split.
 * Historical entries stay reference-stable across content-only live updates;
 * the returned outer array changes when streaming content is present.
 */
export function selectTimelineTurns(
  state: ConversationRuntimeState,
  conversationId: number
): ConversationTimelineTurn[] {
  return computeTimeline(state, conversationId)
}

/**
 * Public selector for store-backed read-only delegation activities.
 * Updated on SET_LIVE_MESSAGE, COMPLETE_TURN, and settled FETCH_DETAIL_SUCCESS.
 * Always returns a stable empty reference when absent (avoids getSnapshot loops).
 */
export function selectDelegationActivities(
  state: { byConversationId: Map<number, ConversationRuntimeSession> },
  conversationId: number
): DelegationActivityView[] {
  const activities =
    state.byConversationId.get(conversationId)?.delegationActivities
  if (!activities || activities.length === 0) {
    return EMPTY_DELEGATION_ACTIVITIES
  }
  return activities
}

/** Stable action bundle — reference never changes (reducer merges only the
 *  state slices, never `actions`), so consumers re-render zero times. */
export function useConversationRuntimeActions(): RuntimeActions {
  return useConversationRuntimeStore((s) => s.actions)
}

/**
 * One call-stack live→local handoff: mark live completing → promote the
 * canonical turn via `completeTurn` → drop the matching live projection.
 * React external-store notifications issued in this stack produce one
 * committed tree (no blank/duplicate assistant frame). Existing COMPLETE_TURN
 * idempotency guards are preserved.
 */
export function completeLiveTranscriptTurn(
  conversationId: number,
  liveMessage?: LiveMessage | null
): void {
  const runtimeBefore = useConversationRuntimeStore
    .getState()
    .byConversationId.get(conversationId)
  const sourceLiveMessage =
    liveMessage !== undefined ? liveMessage : runtimeBefore?.liveMessage
  const live = liveTranscriptStore.getConversation(conversationId)
  const expectedOwnerTurnIds =
    runtimeBefore?.syncState === "awaiting_persist" && sourceLiveMessage
      ? buildStreamingTurnsForSession(
          runtimeBefore,
          sourceLiveMessage,
          undefined,
          false
        ).turns.map((turn) => turn.id)
      : null
  if (runtimeBefore && live == null) {
    const queuedIds = new Set(runtimeBefore.queuedOptimisticTurnIds ?? [])
    const hasInFlightOptimistic = runtimeBefore.optimisticTurns.some(
      (turn) => !queuedIds.has(turn.id)
    )
    if (
      runtimeBefore.liveMessage === null &&
      runtimeBefore.syncState === "idle" &&
      !hasInFlightOptimistic
    ) {
      return
    }
  }
  if (live) {
    liveTranscriptStore.markCompleting(conversationId, live.messageId)
    // Complete each text partition and cache by exact canonical text for
    // one-shot historical TextPart handoff before the live projection is dropped.
    for (const id of live.segmentIds) {
      const segment = live.segments.get(id)
      if (segment?.type !== "text") continue
      const completed = completeStreamingMarkdown(segment.document)
      if (!completed.valid) continue
      const joined = joinStreamingMarkdown(completed)
      if (joined !== segment.text) continue
      cacheCompletedStreamingPartition(segment.text, completed)
    }
  }
  useConversationRuntimeStore
    .getState()
    .actions.completeTurn(conversationId, liveMessage)
  const runtimeAfter = useConversationRuntimeStore
    .getState()
    .byConversationId.get(conversationId)
  const promoted =
    sourceLiveMessage != null &&
    sourceLiveMessage.id === live?.messageId &&
    runtimeAfter !== runtimeBefore &&
    runtimeAfter?.liveMessage === null &&
    (expectedOwnerTurnIds === null ||
      (expectedOwnerTurnIds.length > 0
        ? expectedOwnerTurnIds.every((id) =>
            runtimeAfter.localTurns.some((turn) => turn.id === id)
          )
        : live.segmentIds.length === 0))
  if (live && promoted) {
    liveTranscriptStore.removeIfMessage(conversationId, live.messageId)
  }
}

/**
 * Reset store state + module-level caches to a clean slate. Used by tests, and
 * by the backend-scoped reset registry if a realm's backend identity ever
 * changes (an invariant-violating transition that does not occur today — see
 * `RemoteConnectionGate`). In normal operation the store lives for the window's
 * lifetime and is never reset.
 */
export function resetConversationRuntimeStore(): void {
  // NOTE: clearing (vs. epoch-bumping) means a pre-reset in-flight fetch could
  // re-match a post-reset generation and commit stale detail. Harmless today —
  // the only production caller (the backend-identity guard) never fires and tests
  // have no concurrent fetches — but a real in-place backend switch would need a
  // backend epoch here. See `RemoteConnectionGate`.
  invalidateOutstandingDetailRequests()
  fetchGeneration.clear()
  olderPageRequests.clear()
  authoritativeFetchGeneration.clear()
  cancelGenerationById.clear()
  recordedTurnOutcomeKeys.clear()
  userStopOwnershipById.clear()
  userStopNoCoordinatorCompletions.clear()
  userStopCompletionRegistries.clear()
  clearSoftFenceTimersAll()
  cancelAllDetailSyncs()
  // cancelAllDetailSyncs cancels runtimes; ensure map is empty after.
  cancelReconcileRuntimes.clear()
  historicalTimelineCache.clear()
  clearCompletedStreamingPartitions()
  for (const cancel of viewerDetailSyncCancels.values()) cancel()
  viewerDetailSyncCancels.clear()
  unseenTurnEnds.clear()
  for (const cancel of [...unseenTurnResyncCancels.values()]) cancel()
  unseenTurnResyncCancels.clear()
  for (const pending of pendingSessionReleases.values()) clearTimeout(pending)
  pendingSessionReleases.clear()
  lastStreamingBuilds.clear()
  useConversationRuntimeStore.setState({
    byConversationId: new Map(),
    conversationIdByExternalId: new Map(),
  })
}

// Reset this backend-scoped store on any (currently-unreachable) in-realm
// backend switch. See `backend-scoped-store-reset.ts`.
registerBackendScopedStoreReset(resetConversationRuntimeStore)
