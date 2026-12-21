import { WS_READY_CHANNEL } from "./constants"
import type { AttachTransportHost } from "./web-event-stream"
import { WebEventStream } from "./web-event-stream"
import type {
  CallOptions,
  EventStream,
  Transport,
  UnsubscribeFn,
} from "./types"
import { buildCodegWebSocketProtocols } from "./ws-auth"
import { parseJsonOrThrow } from "../json-parse-error"
import {
  codegAuthHeaders,
  getCodegToken,
  hasCodegCredentials,
  probeProxyAuthentication,
  unauthorizedSource,
  type UnauthorizedSource,
} from "./web-auth"

// 60s covers the worst-case ACP probe path: some agents (Gemini in
// particular) burn 8–10s on the Initialize handshake before session/new
// can even start. The backend probe timeout in `ConnectionManager::
// probe_agent_options` is 60s, so the transport-level cap must be at
// least that high — otherwise the UI aborts with "Request timed out"
// while the backend is still holding a live probe process.
const WEB_CALL_TIMEOUT_MS = 60_000
// Upper bound on how long `subscribe()` will wait for the server `__ready__`
// frame. Generous enough to cover slow local servers and remote round-trips
// (typical: <100ms local, <1s WAN), but bounded so an older server (no
// `__ready__` support), a hung backend task, or a buffering proxy can't
// permanently lock the UI. On timeout we proceed without confirmation — the
// pre-fix race window reopens, but the UI stays responsive.
const READY_TIMEOUT_MS = 5_000
// Attach snapshots can carry multi-MB tool images. Parsing those on the UI
// thread stalls the tab; skip frames above this character budget.
export const MAX_WS_FRAME_CHARS = 4 * 1024 * 1024

export function wsFrameTextLength(data: unknown): number | null {
  if (typeof data === "string") return data.length
  if (typeof Blob !== "undefined" && data instanceof Blob) return data.size
  if (data instanceof ArrayBuffer) return data.byteLength
  if (ArrayBuffer.isView(data)) return data.byteLength
  return null
}

export function shouldSkipOversizedWsFrame(data: unknown): boolean {
  const length = wsFrameTextLength(data)
  return length !== null && length > MAX_WS_FRAME_CHARS
}

/** Control frames (`__ready__`, pong) are tiny; never treat them as oversize. */
export function isWsControlFrame(data: unknown): boolean {
  if (typeof data !== "string" || data.length > 4096) return false
  return (
    data.includes(`"${WS_READY_CHANNEL}"`) || data.includes('"type":"pong"')
  )
}

export function peekWsSubscriptionId(data: unknown): string | undefined {
  if (typeof data !== "string") return undefined
  const head = data.slice(0, 512)
  const match = head.match(/"subscription_id"\s*:\s*"([^"]+)"/)
  return match?.[1]
}
// Exponential backoff bounds, in milliseconds: 1s → 2s → 4s → … capped at
// 32s. Cap matches the Rust-side WS_BACKOFF_MAX_SECS. We never stop retrying:
// a dropped WS is treated as a transient connectivity problem (server
// restart, network blip, laptop sleep), surfaced via the reconnect dialog,
// not as a reason to discard the token and bounce to /login.
const WS_BACKOFF_INITIAL_MS = 1_000
const WS_BACKOFF_MAX_MS = 32_000
// Upper bound on the `/api/health` probe that classifies a dropped WS. The
// browser's native WebSocket can't read the HTTP status of a rejected
// handshake (onclose only reports code 1006), so we can't tell "token
// rejected" from "server unreachable" off the socket alone. An authenticated
// probe disambiguates: 200 = token valid + server up (reconnect),
// 401 = token rejected (session expired), network error / timeout = server
// unreachable (keep retrying). Bounded so a SYN black-hole (dead server still
// completing the TCP handshake) can't hang the "Reconnect now" button.
const HEALTH_PROBE_TIMEOUT_MS = 8_000
// Detect a stalled proxy before the default 90s ACP client lease expires.
const WS_RESPONSE_TIMEOUT_MS = 15_000

// Connection health of the web transport, surfaced to React via
// `subscribeConnection`/`getConnectionSnapshot` so a single global dialog can
// reflect it. Distinct from the per-ACP-agent `ConnectionStatus` — this is
// the browser↔server transport link, not an agent session.
// "proxyUnauthorized" is a 401 that did not come from Codeg: the session of a
// proxy in front of it expired while the Codeg token is still good.
export type WebConnState =
  | "connected"
  | "reconnecting"
  | "unauthorized"
  | "proxyUnauthorized"

const WAKE_PROBE_LOG = "[WebTransport][lease-heartbeat]"

function logWakeProbe(
  result: "sent" | "skipped",
  reason?:
    | "destroyed"
    | "hidden"
    | "not connected"
    | "ws closed"
    | "send failed",
  state?: WebConnState
): void {
  if (result === "sent") {
    console.debug(`${WAKE_PROBE_LOG} wake probe sent`)
    return
  }
  console.debug(`${WAKE_PROBE_LOG} wake probe skipped`, {
    reason,
    ...(state ? { state } : {}),
  })
}

interface WebEvent {
  channel: string
  payload: unknown
}

const getToken = getCodegToken

/** Opaque root capability issued by authenticated workflow snapshots. */
export const COMPLETION_CONTEXT_HEADER = "x-codeg-completion-context"

const COMPLETION_MUTATION_COMMANDS = new Set([
  "resolve_completion_decision",
  "retry_completion_artifact",
  "resolve_design_self_review",
])

const SNAPSHOT_COMMAND = "get_workflow_graph_snapshot"

export class WebTransport implements Transport {
  private ws: WebSocket | null = null
  private handlers = new Map<string, Set<(payload: unknown) => void>>()
  private baseUrl: string
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null
  private pongTimer: ReturnType<typeof setTimeout> | null = null
  private wsFailCount = 0
  private readyPromise!: Promise<void>
  private readyResolve!: () => void
  // Tracks whether `__ready__` has ever arrived on this transport instance.
  // The first arrival is the initial connect; subsequent arrivals are
  // reconnects (after `onclose` reset the promise). Reconnect callbacks
  // run only on subsequent arrivals so consumers can refresh state that
  // may have desynced during the disconnect window.
  private hasReadiedOnce = false
  private reconnectCallbacks = new Set<() => void>()
  private readyCallbacks = new Set<() => void>()
  // Latched in `destroy()`. The async `onclose` fired by `ws.close()` inside
  // `destroy()`/`teardownWs()` would otherwise flip the state machine to
  // "reconnecting" and schedule a fresh backoff on a transport the caller
  // already let go of. Guard `onclose` (and the probe/backoff helpers) to
  // short-circuit once destroyed.
  private destroyed = false
  // Attach-protocol plumbing. The EventStream is created lazily on first
  // call to `eventStream()`; it lives for the entire transport lifetime and
  // re-attaches its subscriptions on every WS-ready transition.
  private wsOpen = false
  private wsReadyCallbacks = new Set<() => void>()
  private eventStreamInstance: WebEventStream | null = null
  // Connection-health state machine. Starts "connected" so SSR/first paint
  // never flashes the dialog; the first real transition comes from `onclose`
  // (→ reconnecting) or a 401 (→ unauthorized). `connListeners` are React
  // `useSyncExternalStore` subscribers notified on every state change.
  private connState: WebConnState = "connected"
  private connListeners = new Set<() => void>()
  // De-dupes concurrent `/api/health` probes (auto-retry tick vs. a manual
  // "Reconnect now" click) so a button mash can't fan out a burst of fetches.
  private healthProbeInFlight = false
  // Invalidates an in-flight probe whose result must be ignored because the
  // machine moved on while it was awaiting (a definitive 401 → unauthorized,
  // or teardown). `probeEpoch` is captured when a probe starts and re-checked
  // after every await; `probeController` lets us abort the fetch outright so
  // a late 200 can't reopen the socket behind the session-expired dialog.
  private probeEpoch = 0
  private probeController: AbortController | null = null
  // Root-scoped completion capabilities issued by
  // `get_workflow_graph_snapshot`. Mutations must replay the matching root
  // token; bearer-only maps to GlobalOperator and is rejected server-side.
  private completionContextByAttention = new Map<string, string>()
  // Asking the server whether a proxy in front of it admits this browser
  // without a token (see `discoverProxyAuth`): the request in flight, the retry
  // while the server cannot be reached, how many tries that took, and whether
  // the server already said no.
  private proxyDiscovery: Promise<void> | null = null
  private proxyDiscoveryTimer: ReturnType<typeof setTimeout> | null = null
  private proxyDiscoveryAttempts = 0
  private proxyDiscoveryRefused = false

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl
    this.resetReady()
  }

  private resetReady() {
    this.readyPromise = new Promise<void>((resolve) => {
      this.readyResolve = resolve
    })
  }

  // Bounded wait on `readyPromise`. If `__ready__` does not arrive within
  // `READY_TIMEOUT_MS`, log a warning and fall through — degrades to the
  // pre-handshake behavior instead of hanging the UI forever.
  //
  // Public so callers (e.g. `acp_connect` in the ACP context) can gate
  // HTTP commands on WS readiness, not just the initial `subscribe()`.
  // The `subscribe()`-only gate covers the initial-connect race but
  // leaves a window where `acp_connect` fired during a mid-session
  // reconnect would still race the broadcaster's `receiver_count == 0`
  // guard. Awaiting this directly before such HTTP calls closes that gap.
  async waitForReady(): Promise<void> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<"timeout">((resolve) => {
      timeoutId = setTimeout(() => resolve("timeout"), READY_TIMEOUT_MS)
    })
    const result = await Promise.race([
      this.readyPromise.then(() => "ready" as const),
      timeoutPromise,
    ])
    if (timeoutId !== undefined) clearTimeout(timeoutId)
    if (result === "timeout") {
      console.warn(
        `[WebTransport] WS __ready__ frame did not arrive within ${READY_TIMEOUT_MS}ms; ` +
          "proceeding without server-side subscribe confirmation (initial-connect race may reopen)."
      )
    }
  }

  async call<T>(
    command: string,
    args?: Record<string, unknown>,
    options?: CallOptions
  ): Promise<T> {
    // Cancelled before it was sent: nothing is sent.
    const cancel = options?.signal
    if (cancel?.aborted) {
      throw cancel.reason ?? new DOMException("Aborted", "AbortError")
    }
    const token = getToken()
    // Normalize an already-aborted caller signal before any network work so
    // the controller treats it as silent cancellation, not a timeout.
    const callerSignal = options?.signal
    if (callerSignal?.aborted) {
      throw new DOMException("The operation was aborted.", "AbortError")
    }

    const controller = new AbortController()
    // Per-call override beats the transport-wide default. Used for
    // commands whose backend handler has its own long deadline that
    // would otherwise race with `WEB_CALL_TIMEOUT_MS` and surface
    // "Request timed out" before the backend can return a structured
    // error. See `describeAgentOptions` in `lib/api.ts`.
    const effectiveTimeoutMs = options?.timeoutMs ?? WEB_CALL_TIMEOUT_MS
    let timedOut = false
    const timeout = window.setTimeout(() => {
      timedOut = true
      controller.abort()
    }, effectiveTimeoutMs)

    const onCallerAbort = () => {
      controller.abort()
    }
    // Register before fetch and recheck immediately after to close the
    // check/listener race with a concurrent abort.
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true })
    if (callerSignal?.aborted) {
      window.clearTimeout(timeout)
      callerSignal.removeEventListener("abort", onCallerAbort)
      throw (
        callerSignal.reason ??
        new DOMException("The operation was aborted.", "AbortError")
      )
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...codegAuthHeaders(token),
    }
    const completionContext = this.completionContextForCall(command, args)
    if (completionContext) {
      headers[COMPLETION_CONTEXT_HEADER] = completionContext
    }

    let res: Response
    try {
      res = await fetch(`${this.baseUrl}/api/${command}`, {
        method: "POST",
        headers,
        body: JSON.stringify(args ?? {}),
        signal: controller.signal,
      })
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        if (timedOut) {
          throw new Error("Request timed out")
        }
        if (callerSignal?.aborted) {
          throw (
            callerSignal.reason ??
            new DOMException("The operation was aborted.", "AbortError")
          )
        }
        throw new DOMException("The operation was aborted.", "AbortError")
      }
      throw err
    } finally {
      window.clearTimeout(timeout)
      callerSignal?.removeEventListener("abort", onCallerAbort)
    }
    if (res.status === 401) {
      // Definitive auth failure. Surface the unified unauthorized dialog
      // rather than an abrupt redirect — a hard `location.href` here would
      // fight a reconnect dialog that may already be on screen. The user
      // re-authenticates from the dialog's "Go to login" action, or reloads
      // when the 401 came from a proxy in front of Codeg.
      this.markUnauthorized(
        unauthorizedSource(res.headers.get("www-authenticate"))
      )
      throw new Error("Unauthorized")
    }
    if (!res.ok) {
      const error = await res.json().catch(() => ({
        code: "network_error",
        message: `HTTP ${res.status}`,
      }))
      throw error
    }
    // Read the body as text and parse it here rather than calling
    // `res.json()`. Identical on the happy path, but a truncated or malformed
    // body otherwise throws a bare engine message — `Unterminated string in
    // JSON at position 80865` — that names neither the endpoint nor anything
    // else a user could report. Exactly that error was reported against the
    // Agents settings page (#736) and could not be traced to a source.
    const body = await res.text()
    const parsed = parseJsonOrThrow<T>(body, `API ${command}`)
    this.captureCompletionContext(command, res, parsed)
    const request = args?.request
    if (request && typeof request === "object") {
      // HTTP authorization precedes the per-socket private forwarder.
      if (command === "roundtable_attach") {
        this.sendWsFrame({ action: "roundtable_attach", request })
      } else if (command === "roundtable_detach") {
        this.sendWsFrame({
          action: "roundtable_detach",
          subscription_id: (request as { subscription_id?: unknown })
            .subscription_id,
        })
      }
    }
    return parsed
  }

  /**
   * Resolve the root-scoped capability for a completion mutation using the
   * attention_id indexed from the last snapshot for that root.
   */
  private completionContextForCall(
    command: string,
    args?: Record<string, unknown>
  ): string | undefined {
    if (!COMPLETION_MUTATION_COMMANDS.has(command)) {
      return undefined
    }
    const cas = args?.cas
    if (cas && typeof cas === "object") {
      const attentionId = (cas as { attention_id?: unknown }).attention_id
      if (typeof attentionId === "string" && attentionId.length > 0) {
        return this.completionContextByAttention.get(attentionId)
      }
    }
    return undefined
  }

  /**
   * Capture `x-codeg-completion-context` from snapshot responses and index
   * it by every attention_id projected in the body.
   */
  private captureCompletionContext(
    command: string,
    res: Response,
    body: unknown
  ): void {
    if (command !== SNAPSHOT_COMMAND) {
      return
    }
    const context = res.headers.get(COMPLETION_CONTEXT_HEADER)
    if (!context) {
      return
    }
    this.indexAttentionsFromSnapshot(body, context)
  }

  private indexAttentionsFromSnapshot(body: unknown, context: string): void {
    if (!body || typeof body !== "object") {
      return
    }
    const snapshot = body as {
      completion?: { card?: { attention?: { attention_id?: unknown } } }
      nodes?: Array<{
        completion?: { card?: { attention?: { attention_id?: unknown } } }
      }>
    }
    const rootAttention = snapshot.completion?.card?.attention?.attention_id
    if (typeof rootAttention === "string" && rootAttention.length > 0) {
      this.completionContextByAttention.set(rootAttention, context)
    }
    if (!Array.isArray(snapshot.nodes)) {
      return
    }
    for (const node of snapshot.nodes) {
      const attentionId = node?.completion?.card?.attention?.attention_id
      if (typeof attentionId === "string" && attentionId.length > 0) {
        this.completionContextByAttention.set(attentionId, context)
      }
    }
  }

  async subscribe<T>(
    event: string,
    handler: (payload: T) => void
  ): Promise<UnsubscribeFn> {
    if (!this.handlers.has(event)) {
      this.handlers.set(event, new Set())
    }
    const wrappedHandler = handler as (payload: unknown) => void
    this.handlers.get(event)!.add(wrappedHandler)

    // If WS is not connected but we now have credentials, connect. With none,
    // ask the server whether a proxy in front of it admits this browser.
    if (!this.ws) {
      if (hasCodegCredentials()) this.connectWs()
      else await this.discoverProxyAuth()
    }

    // Gate on the server-side broadcaster receiver actually being subscribed.
    // The backend WS handler sends a `__ready__` frame after subscribing, so
    // any event emitted past this await is guaranteed to reach a receiver.
    // Without this, events fired before the server-side subscribe (e.g. the
    // ACP `Connected` event after a fast Initialize) are silently dropped
    // because the broadcaster skips `send` when receiver_count == 0, leaving
    // the UI permanently stuck on "正在连接".
    if (hasCodegCredentials()) {
      await this.waitForReady()
    }

    return () => {
      this.handlers.get(event)?.delete(wrappedHandler)
    }
  }

  isDesktop(): boolean {
    return false
  }

  onReconnect(callback: () => void): UnsubscribeFn {
    this.reconnectCallbacks.add(callback)
    return () => {
      this.reconnectCallbacks.delete(callback)
    }
  }

  onReady(callback: () => void): UnsubscribeFn {
    this.readyCallbacks.add(callback)
    return () => {
      this.readyCallbacks.delete(callback)
    }
  }

  // ── Connection-health surface (consumed by the reconnect dialog) ─────────

  /** Current transport health. Drives the global reconnect dialog. */
  getConnectionSnapshot(): WebConnState {
    return this.connState
  }

  /** Subscribe to health changes (React `useSyncExternalStore`). */
  subscribeConnection(callback: () => void): UnsubscribeFn {
    this.connListeners.add(callback)
    return () => {
      this.connListeners.delete(callback)
    }
  }

  /**
   * Manual "Reconnect now": cancel any pending backoff, drop the stale
   * socket, reset the backoff counter so the next cadence starts short, and
   * fire an immediate health probe. Safe to call from any state.
   */
  reconnectNow(): void {
    if (this.destroyed) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.teardownWs()
    this.wsFailCount = 0
    this.setConnState("reconnecting")
    void this.probeHealth()
  }

  /**
   * Enter the unauthorized state: a definitive 401 was observed (token
   * rejected, or a proxy's session expired). Stop reconnecting and let the
   * dialog prompt re-login. Does NOT clear the token — that happens when the
   * user acts on "Go to login" — so a spuriously-cached 401 can't silently
   * wipe a still-valid session.
   */
  markUnauthorized(source: UnauthorizedSource = "codeg"): void {
    if (this.destroyed) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    // Invalidate any in-flight probe so its delayed completion can't reopen
    // the socket or re-arm the backoff behind the session-expired dialog.
    this.invalidateProbe()
    this.teardownWs()
    this.setConnState(source === "proxy" ? "proxyUnauthorized" : "unauthorized")
  }

  // Bump the epoch (so a pending probe's post-await guard bails) and abort its
  // fetch. Called whenever the machine transitions out from under a live probe.
  private invalidateProbe() {
    this.probeEpoch++
    this.probeController?.abort()
    this.probeController = null
  }

  private setConnState(next: WebConnState) {
    if (this.connState === next) return
    this.connState = next
    for (const cb of this.connListeners) {
      try {
        cb()
      } catch (err) {
        console.error("[WebTransport] connection listener threw:", err)
      }
    }
  }

  eventStream(): EventStream {
    if (!this.eventStreamInstance) {
      const host: AttachTransportHost = {
        isWsOpen: () => this.wsOpen,
        sendFrame: (frame) => this.sendWsFrame(frame),
        onWsReady: (callback) => {
          this.wsReadyCallbacks.add(callback)
          return () => {
            this.wsReadyCallbacks.delete(callback)
          }
        },
      }
      this.eventStreamInstance = new WebEventStream(host)
      // If credentials are present but the WS hasn't been opened yet (no legacy
      // subscribe has run), trigger the connect now so attach frames sent
      // by the consumer have a place to land. With none, ask the server
      // whether a proxy in front of it admits this browser.
      if (!this.ws) {
        if (hasCodegCredentials()) this.connectWs()
        else void this.discoverProxyAuth()
      }
    }
    return this.eventStreamInstance
  }

  // Signed in through a proxy, a browser that opens the workspace directly (a
  // bookmark, a restored tab, or the root page could not reach the server)
  // holds neither a token nor the proxy mark, and its HTTP calls succeed
  // without either, so nothing else would ever open the event socket. Only the
  // server can tell, so it is asked when a consumer needs the socket. A refusal
  // ends the matter without touching the connection state: the token flow
  // surfaces its own 401s, and on the login page there is nothing to reconnect.
  // An unreachable server is asked again on the reconnect backoff, quietly for
  // the same reason.
  private discoverProxyAuth(): Promise<void> {
    if (
      this.destroyed ||
      this.proxyDiscoveryRefused ||
      this.proxyDiscoveryTimer
    ) {
      return this.proxyDiscovery ?? Promise.resolve()
    }
    this.proxyDiscovery ??= probeProxyAuthentication().then((result) => {
      this.proxyDiscovery = null
      if (this.destroyed) return
      if (result === "proxy") {
        if (!this.ws) this.connectWs()
        return
      }
      if (result === "unauthorized") {
        this.proxyDiscoveryRefused = true
        return
      }
      const shift = Math.min(this.proxyDiscoveryAttempts++, 8)
      this.proxyDiscoveryTimer = setTimeout(
        () => {
          this.proxyDiscoveryTimer = null
          if (this.ws) return
          if (hasCodegCredentials()) this.connectWs()
          else void this.discoverProxyAuth()
        },
        Math.min(WS_BACKOFF_INITIAL_MS << shift, WS_BACKOFF_MAX_MS)
      )
    })
    return this.proxyDiscovery
  }

  private sendWsFrame(frame: object): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false
    try {
      this.ws.send(JSON.stringify(frame))
      if ("action" in frame && frame.action === "ping" && !this.pongTimer) {
        this.pongTimer = setTimeout(() => {
          this.pongTimer = null
          // Background timers may be suspended. Probe afresh on visibility
          // restore instead of treating a sleeping page as a failed server.
          if (document.visibilityState === "hidden") return
          this.recoverWs("heartbeat_timeout")
        }, WS_RESPONSE_TIMEOUT_MS)
      }
      return true
    } catch (err) {
      console.warn("[WebTransport] sendWsFrame failed:", err)
      this.recoverWs("send_failed")
      return false
    }
  }

  private clearPongTimer(): void {
    if (this.pongTimer !== null) clearTimeout(this.pongTimer)
    this.pongTimer = null
  }

  private readonly probeOnWake = (): void => {
    if (this.destroyed) {
      logWakeProbe("skipped", "destroyed")
      return
    }
    if (document.visibilityState === "hidden") {
      logWakeProbe("skipped", "hidden")
      return
    }
    if (this.connState !== "connected") {
      logWakeProbe("skipped", "not connected", this.connState)
      return
    }
    if (!this.wsOpen) {
      logWakeProbe("skipped", "ws closed")
      return
    }
    this.clearPongTimer()
    if (this.sendWsFrame({ action: "ping" })) {
      logWakeProbe("sent")
      return
    }
    logWakeProbe("skipped", "send failed")
  }

  private recoverWs(reason: string): void {
    if (this.destroyed || this.connState === "unauthorized") return
    console.warn("[WebTransport] recovering WebSocket:", reason)
    this.teardownWs()
    this.setConnState("reconnecting")
    this.scheduleReconnect()
  }

  // Returns false when there are no credentials to connect with (caller decides how to
  // surface that — probeHealth treats it as unauthorized rather than a silent
  // dead-end). Returns true once a socket has been created.
  private connectWs(): boolean {
    if (!hasCodegCredentials()) return false
    // Empty when a proxy signed this browser in: the socket then carries only
    // the event protocol, and the proxy's assertion rides on the upgrade.
    const token = getToken()

    // Drop any lingering socket before opening a new one. teardownWs detaches
    // handlers first, so the old socket's async onclose can't fire after we've
    // moved on and corrupt the state machine / schedule a duplicate backoff.
    this.teardownWs()

    const wsUrl = this.baseUrl.replace(/^http/, "ws") + "/ws/events"
    const ws = new WebSocket(wsUrl, buildCodegWebSocketProtocols(token))
    this.ws = ws
    this.handshakeTimer = setTimeout(
      () => this.recoverWs("handshake_timeout"),
      WS_RESPONSE_TIMEOUT_MS
    )
    window.addEventListener("online", this.probeOnWake)
    document.addEventListener("visibilitychange", this.probeOnWake)

    this.ws.onopen = () => {
      if (this.ws !== ws) return
      this.wsOpen = true
      // NB: connection health is NOT flipped to "connected" here. `onopen`
      // only means the socket is physically up; the application-level
      // "ready" signal is the server's `__ready__` frame (see onmessage),
      // which is also where `reconnectCallbacks` fire to re-sync state. We
      // reset `wsFailCount` and clear the dialog there so "reconnected" and
      // "data refreshed" land together — not in the sub-second gap between
      // socket-open and the ready frame.
      // Notify the EventStream so it can re-issue attach frames for any
      // active subscriptions. Fires on initial connect AND every reconnect;
      // the EventStream uses each sub's running `lastAppliedSeq` so the
      // server can pick replay vs. snapshot. Errors in callbacks must not
      // break sibling callbacks.
      for (const cb of this.wsReadyCallbacks) {
        try {
          cb()
        } catch (err) {
          console.error("[WebTransport] wsReady callback threw:", err)
        }
      }
    }

    this.ws.onmessage = (msg) => {
      if (this.ws !== ws) return
      try {
        if (shouldSkipOversizedWsFrame(msg.data)) {
          console.warn(
            "[WebTransport] oversized WS frame; failing attach instead of JSON.parse",
            wsFrameTextLength(msg.data)
          )
          this.eventStreamInstance?.notifyOversizedFrame(
            peekWsSubscriptionId(msg.data)
          )
          return
        }
        const parsed = JSON.parse(msg.data) as unknown
        // Attach-protocol frames carry a `type` discriminator; legacy
        // global-broadcast frames carry a `channel` discriminator. Routing
        // by which field is present lets the two coexist on the same WS.
        if (
          parsed &&
          typeof parsed === "object" &&
          "type" in (parsed as object)
        ) {
          if ((parsed as { type: unknown }).type === "pong") {
            this.clearPongTimer()
          }
          this.eventStreamInstance?.handleServerFrame(parsed)
          return
        }
        const event = parsed as WebEvent
        if (event.channel === WS_READY_CHANNEL) {
          if (this.handshakeTimer !== null) clearTimeout(this.handshakeTimer)
          this.handshakeTimer = null
          this.readyResolve()
          // Application-level ready: the link is fully usable again. Reset the
          // backoff counter and clear the reconnect dialog. Reset happens here
          // (not in onopen) so a socket that opens then drops before `__ready__`
          // keeps growing its backoff instead of restarting from 1s.
          this.wsFailCount = 0
          this.setConnState("connected")
          for (const cb of this.readyCallbacks) {
            try {
              cb()
            } catch (err) {
              console.error("[WebTransport] ready callback threw:", err)
            }
          }
          if (this.hasReadiedOnce) {
            // Reconnect path: server-side receiver_count was 0 during the
            // disconnect window, so any event fired in that gap was dropped.
            // Notify consumers to recover state (e.g. refetch snapshots).
            // Errors in user callbacks must not break sibling callbacks.
            for (const cb of this.reconnectCallbacks) {
              try {
                cb()
              } catch (err) {
                console.error("[WebTransport] reconnect callback threw:", err)
              }
            }
          } else {
            this.hasReadiedOnce = true
          }
          return
        }
        const handlers = this.handlers.get(event.channel)
        if (handlers) {
          for (const h of handlers) {
            h(event.payload)
          }
        }
      } catch {
        // ignore malformed messages
      }
    }

    this.ws.onclose = () => {
      if (this.ws !== ws) return
      this.teardownWs()
      // New subscribers (and any concurrent subscribe() calls in flight)
      // must wait for the next connection's `__ready__` before resolving.
      // A close fired by destroy()/teardownWs() detaches handlers first, so
      // this runs only for genuine drops. Surface "reconnecting" immediately
      // (honest, instant) and let the backoff loop + health probe drive
      // recovery. We never log out here — only a definitive 401 from the
      // health probe can do that (see probeHealth).
      if (this.destroyed) return
      this.setConnState("reconnecting")
      this.scheduleReconnect()
    }

    this.ws.onerror = () => {
      if (this.ws === ws) this.recoverWs("socket_error")
    }

    return true
  }

  // Schedule the next reconnect attempt with exponential backoff. Each failed
  // cycle (a drop, or a probe that found the server unreachable) grows the
  // delay 1s → 2s → 4s → … → 32s; we keep retrying forever. The timer fires a
  // health probe (not a bare connectWs) so every attempt re-classifies the
  // failure — crucially catching a token that expired while we were offline.
  private scheduleReconnect() {
    if (this.destroyed) return
    this.wsFailCount++
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    const shift = Math.min(this.wsFailCount - 1, 8)
    const delay = Math.min(WS_BACKOFF_INITIAL_MS << shift, WS_BACKOFF_MAX_MS)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.probeHealth()
    }, delay)
  }

  // Authenticated liveness probe that classifies a dropped link into one of
  // three outcomes (see HEALTH_PROBE_TIMEOUT_MS). De-duped via
  // `healthProbeInFlight`; self-bounded by an AbortController so a dead-but-
  // listening server can't hang it.
  private async probeHealth(): Promise<void> {
    if (this.destroyed || this.healthProbeInFlight) return
    const token = getToken()
    if (!hasCodegCredentials()) {
      // No credentials to validate — treat as unauthorized rather than spin.
      this.markUnauthorized()
      return
    }
    this.healthProbeInFlight = true
    const epoch = this.probeEpoch
    const controller = new AbortController()
    this.probeController = controller
    const timeout = setTimeout(
      () => controller.abort(),
      HEALTH_PROBE_TIMEOUT_MS
    )
    try {
      const res = await fetch(`${this.baseUrl}/api/health`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...codegAuthHeaders(token),
        },
        body: "{}",
        signal: controller.signal,
      })
      // Bail if the machine moved on while awaiting (unauthorized / teardown):
      // a stale completion must not reopen the socket or re-arm the backoff.
      if (this.destroyed || epoch !== this.probeEpoch) return
      if (res.status === 401) {
        // Server (or the proxy in front of it) rejected the request → the
        // session genuinely expired.
        this.markUnauthorized(
          unauthorizedSource(res.headers.get("www-authenticate"))
        )
        return
      }
      if (res.ok) {
        // Server up + token valid → rebuild the WS. onopen and the `__ready__`
        // frame will flip the dialog back to "connected". If the credentials vanished
        // between probe start and now (e.g. logout in another tab), connectWs
        // reports false → surface unauthorized rather than a stuck "reconnecting".
        if (!this.connectWs()) this.markUnauthorized()
        return
      }
      // Reachable but unhealthy (5xx, proxy error). Server's coming up or
      // degraded; keep retrying without logging the user out.
      this.scheduleReconnect()
    } catch {
      if (this.destroyed || epoch !== this.probeEpoch) return
      // Network error / probe timeout → unreachable. Stay "reconnecting" and
      // keep backing off. Never give up, never discard the token.
      this.scheduleReconnect()
    } finally {
      clearTimeout(timeout)
      if (this.probeController === controller) this.probeController = null
      this.healthProbeInFlight = false
    }
  }

  // Detach handlers BEFORE close() so the browser's async onclose can't see
  // this instance and drive a spurious state transition / backoff schedule.
  // Shared by connectWs (pre-rebuild), reconnectNow, markUnauthorized, and
  // destroy. Idempotent — a no-op when there's no live socket.
  private teardownWs() {
    // Keep pending ready waiters across failed handshakes. Only a socket
    // that actually readied has a settled promise that needs replacing.
    if (this.ws && this.handshakeTimer === null && !this.destroyed) {
      this.resetReady()
    }
    if (this.handshakeTimer !== null) clearTimeout(this.handshakeTimer)
    this.handshakeTimer = null
    this.clearPongTimer()
    window.removeEventListener("online", this.probeOnWake)
    document.removeEventListener("visibilitychange", this.probeOnWake)
    if (this.ws) {
      this.ws.onopen = null
      this.ws.onmessage = null
      this.ws.onclose = null
      this.ws.onerror = null
      try {
        this.ws.close()
      } catch {
        // close() can throw on a socket in CONNECTING; the handlers are
        // already detached so the failure is inert.
      }
      this.ws = null
    }
    this.wsOpen = false
  }

  destroy() {
    this.destroyed = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.proxyDiscoveryTimer) {
      clearTimeout(this.proxyDiscoveryTimer)
      this.proxyDiscoveryTimer = null
    }
    // Abort any in-flight health probe; the `destroyed` guard already blocks
    // its post-await branches, but this frees the request promptly.
    this.invalidateProbe()
    // Detach handlers + close via the shared teardown so the browser's async
    // onclose can't resurrect the state machine on an instance the caller
    // already discarded. The `destroyed` guard covers any handler already
    // dispatched before this detach.
    this.teardownWs()
    this.handlers.clear()
    this.reconnectCallbacks.clear()
    this.readyCallbacks.clear()
    this.wsReadyCallbacks.clear()
    this.connListeners.clear()
    this.completionContextByAttention.clear()
    this.eventStreamInstance?.destroy()
    this.eventStreamInstance = null
    // Settle any in-flight `subscribe()` awaiters so their promises don't
    // leak alongside the destroyed transport. Safe to call multiple times —
    // resolving an already-settled Promise is a no-op.
    this.readyResolve?.()
  }
}
