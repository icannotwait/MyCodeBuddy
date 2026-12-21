"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  useAcpActions,
  type ConnectionIntent,
} from "@/contexts/acp-connections-context"
import { useTaskContext } from "@/contexts/task-context"
import { useConnection, type UseConnectionReturn } from "@/hooks/use-connection"
import { notify } from "@/lib/notify"
import { TurnBusyError } from "@/lib/turn-busy"
import { ContinuationWaitingError } from "@/lib/continuation-waiting"
import { extractAppCommandError } from "@/lib/app-error"
import {
  isConnectionBusy,
  type ConnectionWork,
} from "@/lib/connection-teardown"
import { ConversationMovedError } from "@/lib/conversation-moved"
import { RewindRefusedError } from "@/lib/rewind-refused"
import {
  heldPromptOf,
  PromptDeniedError,
  type HeldPrompt,
} from "@/lib/extensions/acp-compat"
import type { PromptRewindTarget } from "@/lib/api"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import {
  type AgentType,
  type DelegationRoutePolicy,
  type PromptDraft,
  type PromptEnqueueResult,
  type PromptHandle,
} from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import { getCurrentEffectiveAppLocale } from "@/lib/i18n"
import { isDelegateViewerOnlyRejection } from "@/lib/delegate-access"
import {
  recordFrontendTurnTrace,
  type FrontendTurnTraceOutcome,
} from "@/lib/acp/frontend-turn-trace"

interface UseConnectionLifecycleOptions {
  contextKey: string
  agentType: AgentType
  isActive: boolean
  /**
   * When false, auto-connect and focus-retry are suppressed. Explicit
   * `handleReconnect` still works (e.g. terminal reconnect UI).
   * Optional for pre-Task-5 callers; defaults to true (legacy auto-connect).
   * Task 5 must still pass durable policy explicitly.
   */
  autoConnectAllowed?: boolean
  workingDir?: string
  sessionId?: string
  /**
   * Persisted conversation id (when known). Passed to `connect()` so it can
   * discover and attach to a live connection another client already owns
   * (cross-client viewing) instead of always spawning a fresh agent.
   */
  conversationId?: number
  /**
   * True while the CALLER is deliberately holding auto-connect back until it
   * has resolved something the connection needs — today a historical
   * conversation's `external_id`, which must be known before connecting or the
   * backend falls back to `session/new` and orphans the history.
   *
   * It exists because `isActive` cannot say this: callers pass
   * `isActive && canConnectYet`, which collapses "this tab is in the
   * background" (nothing should happen) with "this tab is opening and is
   * waiting on its own fetch" (something IS happening, it just has nothing to
   * show yet). Without the distinction that wait — the first, silent leg of
   * opening an old conversation — produced no loading state and no status-bar
   * task, so the window read as a dead composer.
   *
   * Callers should AND it with their own active flag: a background tab must not
   * put a row in the (global) status bar.
   */
  preparing?: boolean
  /**
   * Memory-only draft/session route override. Passed at connect time; changing
   * it on an already-connected draft marks stale via a separate API (does not
   * auto-reconnect).
   */
  delegationRouteOverride?: DelegationRoutePolicy | null
  /**
   * Detached pop-out operation id. When set, cold `acpConnect` joins the
   * incarnation/tombstone lifecycle and disconnects use lease CAS.
   */
  ownerOperationId?: string | null
  /**
   * Connection intent for auto/focus/explicit reconnect. Defaults to
   * `own_or_observe` (legacy owner path). Delegate open uses
   * `observe_existing` while the child is viewer-locked.
   */
  connectionIntent?: ConnectionIntent
  /**
   * When true, observer discovery polls the full delay schedule
   * (access reason `task_running`). Defaults to false (single lookup).
   */
  retryObserverDiscovery?: boolean
  /**
   * Shared surface handler for a typed `delegate_viewer_only` rejection on
   * non-prompt paths (cancel / config). Prompt paths may override via send opts.
   */
  onDelegateViewerOnly?: () => void
  /** True only while a split-group move reparents this still-open tab. */
  isTransientUnmount?: () => boolean
}

export interface UseConnectionLifecycleReturn {
  conn: UseConnectionReturn
  modeLoading: boolean
  configOptionsLoading: boolean
  selectorsLoading: boolean
  autoConnectError: string | null
  handleFocus: () => void
  handleReconnect: () => Promise<void>
  handleSend: (
    draft: PromptDraft,
    modeId?: string | null,
    opts?: {
      folderId?: number | null
      conversationId?: number | null
      clientMessageId?: string | null
      /** An edited message's rewind, done with the send (`acpPrompt`). */
      rewind?: PromptRewindTarget | null
      /**
       * Called instead of the error toast when the agent declined the
       * `rewind`: nothing changed and nothing was sent.
       */
      onRewindRefused?: (reason: string) => void
      /**
       * Called when nothing was sent because there was no connection to send
       * on (a reconnect removed it while the send waited for a setter).
       */
      onNotSent?: () => void
      /**
       * Called when the backend rejected the send because a turn was already
       * in flight (a second, concurrent prompt). The caller re-queues the
       * draft instead of treating it as an error.
       */
      onTurnInProgress?: () => void
      /** Called when subagent continuation owns admission for this conversation. */
      onContinuationWaiting?: () => void
      /**
       * Typed `delegate_viewer_only` race — surface restores draft / refreshes
       * access. Prefer this over the top-level option for prompt paths.
       */
      onDelegateViewerOnly?: () => void
      /** Settles caller-owned optimistic state after any other send failure. */
      onSendFailed?: (error: unknown) => void
      /** Called only after broker queue admission is authoritative. */
      onPromptAdmitted?: (result: PromptEnqueueResult | null) => void
      /** Send this held prompt's handle instead of `draft` (a queued row an
       *  extension already admitted; plan §7.3). */
      promptHandle?: PromptHandle | null
      /**
       * Called instead of `onTurnInProgress` when the backend admitted the
       * prompt but a turn was in flight, and holds it for a later send: the
       * caller queues the handle and its approved display copy rather than
       * the draft. Without it the rejection takes the busy path as before.
       */
      onRerouted?: (held: HeldPrompt) => void
      /**
       * Called instead of the error toast when an extension refused the
       * prompt: nothing changed, the caller gives the draft back and says why.
       */
      onPromptDenied?: (error: PromptDeniedError) => void
    }
  ) => Promise<PromptEnqueueResult | null>
  /** `saveAsDefault`: the pick also becomes the new-conversation default —
   *  only for an explicit pick in a draft (codeg#1179). */
  handleSetConfigOption: (
    configId: string,
    valueId: string,
    opts?: { saveAsDefault?: boolean }
  ) => void
  handleCancel: () => void
  handleRespondPermission: (requestId: string, optionId: string) => void
  /**
   * A prompt this surface sent is still being admitted — the extensions'
   * `prompt.before` hooks run before the agent's turn starts, so the
   * connection does not read `prompting` yet — and a stop would take it back
   * (`handleCancel` voids it: the backend answers `cancelled`). The composer
   * offers its stop button meanwhile.
   */
  admitting: boolean
}

/**
 * Unmount-cleanup decision: disconnect unless this client OWNS a connection
 * that still has work in flight — a prompting turn, launched-but-unresolved
 * background tasks (async sub-agents / background shells, on either the
 * watcher's count or the AIR task table), Remote Control, or a codeg
 * delegation whose sub-agent is still running. Disconnecting an
 * owner kills the agent CLI, and that work with it; busy owners are left to
 * the idle sweeps, which exempt them until the work settles (or the backend
 * max-age valve expires it). Viewers always tear down: their disconnect only
 * detaches (never kills the owner's agent), and the sweep skips viewers so
 * leaving one attached would leak its subscription.
 * Shared roots only release a lease; they never terminate the process, so a
 * busy shared session still tears down.
 * EXCEPT on a transient unmount (tab reparented across split groups, not
 * closed): the remounted view re-attaches to the same connection, so neither
 * owners nor viewers tear down.
 * Shares `isConnectionBusy` with the preview-replacement release
 * (`disconnectIfIdle`) and the sweeps so the teardown paths can't drift apart.
 * Exported for tests.
 */
export function shouldDisconnectOnUnmount(
  args: ConnectionWork & {
    isViewer: boolean
    /** Shared roots only release a lease; they never terminate the process. */
    isSharedSession?: boolean
    transientUnmount?: boolean
  }
): boolean {
  if (args.transientUnmount) return false
  if (args.isSharedSession) return true
  if (args.isViewer) return true
  return !isConnectionBusy(args)
}

function normalizeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

function isExpectedConnectError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  return (error as { alerted?: unknown }).alerted === true
}

export function useConnectionLifecycle({
  contextKey,
  agentType,
  isActive,
  autoConnectAllowed = true,
  workingDir,
  sessionId,
  conversationId,
  preparing = false,
  delegationRouteOverride,
  ownerOperationId,
  connectionIntent = "own_or_observe",
  retryObserverDiscovery = false,
  onDelegateViewerOnly,
  isTransientUnmount,
}: UseConnectionLifecycleOptions): UseConnectionLifecycleReturn {
  const t = useTranslations("Folder.chat.connectionLifecycle")
  const { setActiveKey, releaseActiveKey, touchActivity } = useAcpActions()
  const { addTask, updateTask, removeTask } = useTaskContext()
  const conn = useConnection(contextKey)

  // Destructure stable callbacks (depend only on actions + contextKey)
  // vs. volatile derived state (status, modes, etc.)
  const {
    connectionId,
    status,
    selectorsReady,
    connect: connConnect,
    disconnect: connDisconnect,
    sendPrompt,
    setMode: connSetMode,
    setConfigOption: connSetConfigOption,
    cancel: connCancel,
    respondPermission: connRespondPermission,
    modes,
    configOptions,
    hasCachedSelectors,
    sharedSession,
  } = conn
  const isInteractiveStatus = status === "connected" || status === "prompting"
  const hasSelectorsData = modes !== null || configOptions !== null
  const effectiveSelectorsReady = selectorsReady || hasSelectorsData
  const selectorTaskIdRef = useRef<string | null>(null)
  // Visual-only loading indicators for selector chips.
  // Skip loading indicators when we have cached selectors — even if the
  // cache contains no modes/configOptions (the agent simply doesn't have
  // them), we already know what to show and don't need a loading state.
  // `preparing` is the leg BEFORE `connecting`, when the caller is still
  // resolving what to connect to; the selectors are just as unknown there, and
  // leaving it out is what made an opening conversation show a bare composer.
  const selectorsPending =
    preparing ||
    status === "connecting" ||
    (isInteractiveStatus && !effectiveSelectorsReady)
  const modeLoading = !hasCachedSelectors && selectorsPending
  const configOptionsLoading = !hasCachedSelectors && selectorsPending
  // Gate for send button: block until the backend session is fully
  // initialized (selectorsReady from the real backend event, not cache).
  const selectorsLoading = isInteractiveStatus && !selectorsReady
  const [lastAutoConnectError, setLastAutoConnectError] = useState<{
    contextKey: string
    agentType: AgentType
    message: string
  } | null>(null)

  // Refs for auto-connect effect, which intentionally avoids volatile
  // dependencies to prevent reconnect loops. Synced via useEffect —
  // effects run in declaration order, so these are current before
  // the auto-connect effect reads them.
  const statusRef = useRef(status)
  useEffect(() => {
    statusRef.current = status
  }, [status])
  const isViewerRef = useRef(conn.isViewer)
  useEffect(() => {
    isViewerRef.current = conn.isViewer
  }, [conn.isViewer])
  // The rest of what the unmount teardown gate weighs, kept whole: the gate's
  // type names every kind of work, so one can't be dropped on the way here.
  const {
    backgroundOutstanding,
    asyncTasks,
    remoteControl,
    delegatedChildren,
  } = conn
  const liveWorkRef = useRef({
    backgroundOutstanding,
    asyncTasks,
    remoteControl,
    delegatedChildren,
  })
  useEffect(() => {
    liveWorkRef.current = {
      backgroundOutstanding,
      asyncTasks,
      remoteControl,
      delegatedChildren,
    }
  }, [backgroundOutstanding, asyncTasks, remoteControl, delegatedChildren])
  const contextKeyRef = useRef(contextKey)
  useEffect(() => {
    contextKeyRef.current = contextKey
  }, [contextKey])
  const connConnectRef = useRef(connConnect)
  useEffect(() => {
    connConnectRef.current = connConnect
  }, [connConnect])
  const sessionIdRef = useRef(sessionId)
  useEffect(() => {
    sessionIdRef.current = sessionId
  }, [sessionId])
  const conversationIdRef = useRef(conversationId)
  useEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])
  const routeOverrideRef = useRef(delegationRouteOverride)
  useEffect(() => {
    routeOverrideRef.current = delegationRouteOverride
  }, [delegationRouteOverride])
  const ownerOperationIdRef = useRef(ownerOperationId)
  useEffect(() => {
    ownerOperationIdRef.current = ownerOperationId
  }, [ownerOperationId])
  const connectionIntentRef = useRef(connectionIntent)
  useEffect(() => {
    connectionIntentRef.current = connectionIntent
  }, [connectionIntent])
  const retryObserverDiscoveryRef = useRef(retryObserverDiscovery)
  useEffect(() => {
    retryObserverDiscoveryRef.current = retryObserverDiscovery
  }, [retryObserverDiscovery])
  const onDelegateViewerOnlyRef = useRef(onDelegateViewerOnly)
  useEffect(() => {
    onDelegateViewerOnlyRef.current = onDelegateViewerOnly
  }, [onDelegateViewerOnly])
  const modeIdRef = useRef<string | null>(modes?.current_mode_id ?? null)
  useEffect(() => {
    modeIdRef.current = modes?.current_mode_id ?? null
  }, [modes?.current_mode_id])
  // Sync activeKey when this view is the active tab
  useEffect(() => {
    if (isActive && contextKey) {
      setActiveKey(contextKey)
      touchActivity(contextKey)
    }
  }, [isActive, contextKey, setActiveKey, touchActivity])

  // Auto-connect when tab becomes active, auto-connect is allowed, and
  // workingDir is available. Depends on isActive + autoConnectAllowed +
  // workingDir + agentType + connectionIntent + retryObserverDiscovery so that
  // connections wait for folder info to load (workingDir transitions from
  // undefined → folder.path), changing folders/agents reconnects, and intent
  // flips (observe_existing ↔ own_or_observe) re-run connect. Status changes
  // must NOT re-trigger this to avoid infinite reconnect loops on transient
  // errors. Explicit reconnect uses handleReconnect instead.
  useEffect(() => {
    if (!isActive || !autoConnectAllowed) return
    if (!workingDir) return
    let cancelled = false
    connConnectRef
      .current(
        agentType,
        workingDir,
        sessionIdRef.current,
        conversationIdRef.current,
        routeOverrideRef.current,
        ownerOperationIdRef.current,
        connectionIntentRef.current,
        retryObserverDiscoveryRef.current
      )
      .then(() => {
        if (!cancelled) {
          setLastAutoConnectError(null)
        }
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setLastAutoConnectError({
            contextKey: contextKeyRef.current,
            agentType,
            message: normalizeErrorMessage(e),
          })
        }
        if (!isExpectedConnectError(e)) {
          console.error("[ConnLifecycle] auto-connect:", e)
        }
      })
    return () => {
      cancelled = true
    }
  }, [
    isActive,
    autoConnectAllowed,
    workingDir,
    agentType,
    connectionIntent,
    retryObserverDiscovery,
  ])

  // Status-bar task for the two legs that precede a usable session:
  //   "preparing"  — the caller is resolving what to connect to (see `preparing`)
  //   "connecting" — `connect()` is in flight: agent spawn, ACP `initialize`,
  //                  then `session/resume|load|new`
  // (The third leg, session init after `connected`, has its own task below.)
  // A task's label is fixed when it is added, so a change to what it names
  // retires the old row and mints a new one rather than leaving stale wording
  // on screen. That is the leg, and also the agent: a draft can switch agents
  // while it connects, and the status reads `connecting` straight through it.
  // The agent named is the one actually coming up — the entry's own while one
  // is there (the switch has yet to tear it down, or a failed preflight left
  // it running), else the one asked for.
  const connAgentType = conn.agentType
  const taskIdRef = useRef<string | null>(null)
  const taskLabelKeyRef = useRef<string | null>(null)
  useEffect(() => {
    const phase =
      status === "connecting" ? "connecting" : preparing ? "preparing" : null
    const taskAgentType = connAgentType ?? agentType
    const labelKey = phase === null ? null : `${phase}:${taskAgentType}`
    if (labelKey !== null && labelKey === taskLabelKeyRef.current) return
    taskLabelKeyRef.current = labelKey
    if (taskIdRef.current) {
      const finished = taskIdRef.current
      taskIdRef.current = null
      if (
        phase === null &&
        (status === "connected" || status === "prompting")
      ) {
        updateTask(finished, { status: "completed" })
      } else if (phase === null && status === "error") {
        updateTask(finished, {
          status: "failed",
          error: t("errors.connectionFailed"),
        })
      } else {
        removeTask(finished)
      }
    }
    if (phase === null) return
    // The agent is in the id too: a switch can retire a row and mint its
    // replacement within the same millisecond.
    const id = `acp-${phase}-${taskAgentType}-${Date.now()}`
    taskIdRef.current = id
    const agent = getAgentLabel(taskAgentType)
    addTask(
      id,
      phase === "connecting"
        ? t("tasks.connectingTitle", { agent })
        : t("tasks.preparingTitle", { agent }),
      phase === "connecting"
        ? t("tasks.connectingDescription")
        : t("tasks.preparingDescription")
    )
    updateTask(id, { status: "running" })
  }, [
    status,
    preparing,
    addTask,
    updateTask,
    removeTask,
    agentType,
    connAgentType,
    t,
  ])

  const clearSelectorTask = useCallback(() => {
    if (selectorTaskIdRef.current) {
      removeTask(selectorTaskIdRef.current)
      selectorTaskIdRef.current = null
    }
  }, [removeTask])

  useEffect(() => {
    const isInteractive = status === "connected" || status === "prompting"
    if (!isInteractive) {
      clearSelectorTask()
      return
    }

    if (selectorsReady) {
      clearSelectorTask()
      return
    }

    if (!selectorTaskIdRef.current) {
      const id = `acp-session-init-${Date.now()}`
      selectorTaskIdRef.current = id
      const agent = getAgentLabel(agentType)
      addTask(
        id,
        t("tasks.initSessionTitle", { agent }),
        t("tasks.initSessionDescription")
      )
      updateTask(id, { status: "running" })
    }
  }, [
    status,
    selectorsReady,
    agentType,
    addTask,
    updateTask,
    clearSelectorTask,
    t,
  ])

  // Keep a ref to disconnect so the unmount cleanup always calls the
  // latest version without adding it as a dependency.
  const connDisconnectRef = useRef(connDisconnect)
  useEffect(() => {
    connDisconnectRef.current = connDisconnect
  }, [connDisconnect])
  const releaseActiveKeyRef = useRef(releaseActiveKey)
  useEffect(() => {
    releaseActiveKeyRef.current = releaseActiveKey
  }, [releaseActiveKey])
  const isTransientUnmountRef = useRef(isTransientUnmount)
  useEffect(() => {
    isTransientUnmountRef.current = isTransientUnmount
  }, [isTransientUnmount])
  const sharedSessionRef = useRef(sharedSession)
  useEffect(() => {
    sharedSessionRef.current = sharedSession
  }, [sharedSession])

  // Clean up on unmount (e.g. tab closed): disconnect the ACP connection
  // so it doesn't leak, and remove lingering tasks.
  // However, if the agent is actively prompting (generating a response),
  // keep it alive so it can finish in the background — the idle sweep
  // will clean it up once it transitions back to "connected".
  useEffect(() => {
    return () => {
      const transientUnmount = isTransientUnmountRef.current?.() === true
      // Owners keep a prompting agent alive in the background to finish the
      // turn (the idle sweep reclaims it once it returns to "connected"), and
      // likewise while background work is still live (async sub-agents /
      // background shells / monitors, Remote Control, delegated codeg
      // sub-agents) — disconnecting kills the agent CLI and that work with
      // it. Both sweeps already exempt such connections; once the work
      // settles (or the max-age valve expires it) the normal idle sweep
      // reclaims the connection.
      // Viewers are different: disconnect() only DETACHES them (it never
      // acpDisconnects — that belongs to the owner), so tearing a viewer down
      // mid-turn is safe and leaves the owner's agent untouched. And it's
      // necessary: the idle sweep skips viewers, so a viewer left attached
      // here would leak its WS subscription until the whole provider unmounts.
      if (
        shouldDisconnectOnUnmount({
          ...liveWorkRef.current,
          status: statusRef.current,
          isViewer: isViewerRef.current,
          // Absent (`undefined` from a caller that has no shared-session
          // field, or `null` when this root is not shared) is not a shared
          // session. `!== null` treated `undefined` as shared and tore the
          // owner down while background work was still live.
          isSharedSession: sharedSessionRef.current != null,
          transientUnmount,
        })
      ) {
        connDisconnectRef.current("provider_unmount").catch(() => {})
      }
      // The active key names the view on screen, and this one is gone. Left
      // claimed, it would hold the busy owner kept running above out of both
      // sweeps for good: the keepalive touches the active key and the idle
      // sweep skips it. Not on a transient unmount — the remounted view claims
      // the same key, and a release that landed after its claim would undo it.
      if (!transientUnmount) releaseActiveKeyRef.current(contextKeyRef.current)
      // Task cleanup stays unconditional even on transient unmounts — the
      // remounted instance mints fresh task ids, so stale ones would orphan.
      if (taskIdRef.current) {
        removeTask(taskIdRef.current)
      }
      clearSelectorTask()
    }
  }, [removeTask, clearSelectorTask])

  const handleFocus = useCallback(() => {
    // isActive alone still drives activity bookkeeping; auto-connect and
    // focus-retry also require autoConnectAllowed (explicit reconnect is
    // handleReconnect).
    if (!isActive) return
    touchActivity(contextKey)
    if (!autoConnectAllowed) return
    if (!status || status === "disconnected" || status === "error") {
      setLastAutoConnectError(null)
      // Same incarnation stamp as auto-connect so focus-retry cold reconnect
      // cannot create an unstamped detached process that close cannot reap.
      connConnect(
        agentType,
        workingDir,
        sessionId,
        conversationId,
        delegationRouteOverride,
        ownerOperationIdRef.current,
        connectionIntentRef.current,
        retryObserverDiscoveryRef.current
      ).catch((e: unknown) => {
        if (!isExpectedConnectError(e)) {
          console.error("[ConnLifecycle] connect:", e)
        }
      })
    }
  }, [
    isActive,
    autoConnectAllowed,
    agentType,
    workingDir,
    sessionId,
    conversationId,
    delegationRouteOverride,
    status,
    connConnect,
    contextKey,
    touchActivity,
  ])

  // Explicit reconnect: uses stored session identity; does not touch the
  // prompt queue or conversation status. Independent of autoConnectAllowed.
  // Contract: never reject to callers (surface uses void handleReconnect()).
  // Failures project through autoConnectError like auto-connect/focus, and
  // do not schedule a retry — reconnect remains an explicit user action.
  // Preserves the current connectionIntent / retryObserverDiscovery.
  const handleReconnect = useCallback(async () => {
    setLastAutoConnectError(null)
    try {
      await connConnect(
        agentType,
        workingDir,
        sessionId,
        conversationId,
        delegationRouteOverride,
        ownerOperationIdRef.current,
        connectionIntentRef.current,
        retryObserverDiscoveryRef.current
      )
    } catch (e: unknown) {
      setLastAutoConnectError({
        contextKey: contextKeyRef.current,
        agentType,
        message: normalizeErrorMessage(e),
      })
      if (!isExpectedConnectError(e)) {
        console.error("[ConnLifecycle] reconnect:", e)
      }
      // Consume rejection — do not rethrow or schedule retry.
    }
  }, [
    agentType,
    workingDir,
    sessionId,
    conversationId,
    delegationRouteOverride,
    connConnect,
  ])

  // Why connecting failed, for the composer's inline banner. The auto-connect's
  // own rejection says it first; a request parked behind another in-flight
  // connect never rejects to it (its promise resolves at once, and the run
  // that fails comes later), so fall back to what the provider published for
  // this key — the record the toast and the status chip show — as long as it
  // names the agent this surface wants. `detail ?? title` is the text that
  // request would have rejected with.
  const publishedConnectError =
    conn.connectError?.agentType === agentType ? conn.connectError : null
  const autoConnectError =
    status === "connected" || status === "prompting"
      ? null
      : lastAutoConnectError?.contextKey === contextKey &&
          lastAutoConnectError.agentType === agentType
        ? lastAutoConnectError.message
        : publishedConnectError
          ? (publishedConnectError.detail ?? publishedConnectError.title)
          : null

  // How many of this surface's sends went to the backend and are still
  // waiting for its answer (`acp_prompt` returns once the prompt is admitted
  // and sent, or refused). Counted rather than flagged: a second send can
  // overlap the first's answer.
  const [sendsInFlight, setSendsInFlight] = useState(0)
  const admitting = sendsInFlight > 0 && status === "connected"

  // sendPrompt, connCancel, connRespondPermission are stable (depend
  // only on actions + contextKey), so these callbacks are effectively stable.
  const handleSend = useCallback(
    (
      draft: PromptDraft,
      modeId?: string | null,
      opts?: {
        folderId?: number | null
        conversationId?: number | null
        clientMessageId?: string | null
        rewind?: PromptRewindTarget | null
        onRewindRefused?: (reason: string) => void
        onNotSent?: () => void
        onTurnInProgress?: () => void
        onContinuationWaiting?: () => void
        onDelegateViewerOnly?: () => void
        onSendFailed?: (error: unknown) => void
        /** Called only after broker queue admission is authoritative. */
        onPromptAdmitted?: (result: PromptEnqueueResult | null) => void
        promptHandle?: PromptHandle | null
        onRerouted?: (held: HeldPrompt) => void
        onPromptDenied?: (error: PromptDeniedError) => void
      }
    ): Promise<PromptEnqueueResult | null> => {
      touchActivity(contextKey)
      const onTurnInProgress = opts?.onTurnInProgress
      const onContinuationWaiting = opts?.onContinuationWaiting
      const onViewerOnly =
        opts?.onDelegateViewerOnly ??
        (() => onDelegateViewerOnlyRef.current?.())
      const onSendFailed = opts?.onSendFailed
      const traceBase = {
        contextKey,
        ...(opts?.conversationId != null
          ? { conversationId: opts.conversationId }
          : {}),
        ...(opts?.clientMessageId
          ? { clientMessageId: opts.clientMessageId }
          : {}),
      }
      const startedAt = performance.now()
      let traced = false
      const finish = (outcome: FrontendTurnTraceOutcome) => {
        if (traced) return
        traced = true
        recordFrontendTurnTrace({
          phase: "send_completed",
          ...traceBase,
          elapsedMs: Math.max(0, performance.now() - startedAt),
          outcome,
        })
      }
      // Counted from when the prompt goes to the backend, not while it waits
      // for a mode or option change: a stop before then would not reach it.
      let dispatched = false
      const onDispatch = () => {
        dispatched = true
        setSendsInFlight((count) => count + 1)
      }
      // Returned (handled: it never rejects) so a draft's first send can hold
      // its selector lock until the prompt was acknowledged or failed.
      return (async () => {
        try {
          const currentModeId = modeIdRef.current
          if (modeId && modeId !== currentModeId) {
            await connSetMode(modeId)
            // Optimistically track selected mode to avoid duplicate set_mode
            // calls before CurrentModeUpdate arrives from the agent.
            modeIdRef.current = modeId
          }
          recordFrontendTurnTrace({ phase: "send_started", ...traceBase })
          const admitted = await sendPrompt(draft.blocks, {
            ...opts,
            onDispatch,
            promptContext: {
              visibleText: draft.displayText ?? null,
              locale: getCurrentEffectiveAppLocale(),
            },
          })
          if (admitted === null || admitted === false) {
            opts?.onNotSent?.()
            finish("failed")
            return null
          }
          finish("success")
          if (admitted && admitted !== true) opts?.onPromptAdmitted?.(admitted)
          return admitted === true ? null : (admitted ?? null)
        } finally {
          // Answered (sent, held, refused or failed): no longer admitting.
          if (dispatched) setSendsInFlight((count) => Math.max(0, count - 1))
        }
      })().catch((e: unknown) => {
        if (e instanceof RewindRefusedError && opts?.onRewindRefused) {
          opts.onRewindRefused(e.reason)
          finish("failed")
          return null
        }
        if (e instanceof ContinuationWaitingError) {
          onContinuationWaiting?.()
          finish("continuation_waiting")
          return null
        }
        // Admitted, then held for later because a turn was in flight: queue
        // the held prompt. Ahead of the busy check, as the rejection IS the
        // busy one for a caller that does not take held prompts.
        const held = heldPromptOf(e)
        if (held && opts?.onRerouted) {
          opts.onRerouted(held)
          return
        }
        if (e instanceof PromptDeniedError && opts?.onPromptDenied) {
          opts.onPromptDenied(e)
          return
        }
        if (e instanceof TurnBusyError) {
          // A turn was already in flight on the connection (another
          // co-controlling client, or a "prompting" status this client hadn't
          // observed yet). Not an error — the draft is re-queued by the caller
          // so it auto-sends when the current turn finishes.
          onTurnInProgress?.()
          finish("turn_busy")
          if (conn.sharedSession) throw e
          return null
        }
        if (isDelegateViewerOnlyRejection(e)) {
          onViewerOnly()
          finish("viewer_only")
          if (conn.sharedSession) throw e
          return null
        }
        if (e instanceof ConversationMovedError) {
          // The conversation was moved to another project and this connection
          // still runs in the folder it left. Say where it went and pull the
          // rows: the tab follows its row to the new folder, which reconnects
          // the agent there. The message is not resent on its own — the user
          // sends it again from the new folder.
          const folder =
            e.folderId != null
              ? useAppWorkspaceStore.getState().getFolder(e.folderId)
              : undefined
          notify({
            level: "warning",
            key: `conversation-moved:${contextKey}`,
            title: t("errors.conversationMoved", {
              folder: folder?.alias || folder?.name || "",
            }),
          })
          void useAppWorkspaceStore.getState().refreshConversations()
          onSendFailed?.(e)
          finish("failed")
          return null
        }
        console.error("[ConnLifecycle] sendPrompt:", e)
        const appError = extractAppCommandError(e)
        const message =
          appError?.message ??
          (e instanceof Error ? e.message : String(e ?? "unknown error"))
        notify({
          level: "error",
          key: `send-failed:${contextKey}`,
          title: t("errors.sendPromptFailed", { error: message }),
        })
        // Let the caller settle its optimistic state (roll back the phantom
        // user turn, drop out of awaiting_persist so the queue keeps
        // flushing). Runs after the notification so the state rollback can't hide
        // the failure.
        onSendFailed?.(e)
        finish("failed")
        if (conn.sharedSession) throw e
        return null
      })
    },
    [
      connSetMode,
      sendPrompt,
      contextKey,
      connectionId,
      touchActivity,
      t,
      conn.sharedSession,
    ]
  )

  const handleCancel = useCallback(() => {
    connCancel().catch((e: unknown) => {
      if (isDelegateViewerOnlyRejection(e)) {
        onDelegateViewerOnlyRef.current?.()
        return
      }
      console.error("[ConnLifecycle] cancel:", e)
    })
  }, [connCancel])

  const handleSetConfigOption = useCallback(
    (
      configId: string,
      valueId: string,
      _opts?: { saveAsDefault?: boolean }
    ) => {
      // The connection here still belongs to another agent (a draft mid-switch,
      // or one whose new pick could not connect), so the options on screen are
      // the selected agent's cached ones. Applying the edit would hand the
      // other agent a value from a list that isn't its own, and file it under
      // that agent's saved preferences. Dropped, as an edit is when there is
      // no connection here at all.
      if (connAgentType != null && connAgentType !== agentType) return
      touchActivity(contextKey)
      connSetConfigOption(configId, valueId, _opts).catch((e: unknown) => {
        if (isDelegateViewerOnlyRejection(e)) {
          onDelegateViewerOnlyRef.current?.()
          return
        }
        console.error("[ConnLifecycle] setConfigOption:", e)
      })
    },
    [agentType, connAgentType, connSetConfigOption, contextKey, touchActivity]
  )

  const handleRespondPermission = useCallback(
    (requestId: string, optionId: string) => {
      touchActivity(contextKey)
      connRespondPermission(requestId, optionId).catch((e: unknown) =>
        console.error("[ConnLifecycle] respondPermission:", e)
      )
    },
    [connRespondPermission, contextKey, touchActivity]
  )

  return {
    conn,
    modeLoading,
    configOptionsLoading,
    selectorsLoading,
    autoConnectError,
    handleFocus,
    handleReconnect,
    handleSend,
    handleSetConfigOption,
    handleCancel,
    handleRespondPermission,
    admitting,
  }
}
