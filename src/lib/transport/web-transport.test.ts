import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest"
import {
  MAX_WS_FRAME_CHARS,
  isWsControlFrame,
  peekWsSubscriptionId,
  shouldSkipOversizedWsFrame,
  WebTransport,
} from "./web-transport"

describe("shouldSkipOversizedWsFrame", () => {
  it("skips strings above the parse budget", () => {
    expect(shouldSkipOversizedWsFrame("ok")).toBe(false)
    expect(shouldSkipOversizedWsFrame("x".repeat(MAX_WS_FRAME_CHARS + 1))).toBe(
      true
    )
  })

  it("aligns the client parse backstop with the 4 MiB server ceiling", () => {
    const ceiling = 4 * 1024 * 1024
    expect(shouldSkipOversizedWsFrame("x".repeat(ceiling))).toBe(false)
    expect(shouldSkipOversizedWsFrame("x".repeat(ceiling + 1))).toBe(true)
  })

  it("never classifies a ready/pong control frame as oversize-skippable", () => {
    expect(isWsControlFrame(JSON.stringify({ channel: "__ready__" }))).toBe(
      true
    )
    expect(isWsControlFrame('{"type":"pong"}')).toBe(true)
    expect(isWsControlFrame("x".repeat(MAX_WS_FRAME_CHARS + 1))).toBe(false)
  })

  it("peeks subscription_id without a full parse", () => {
    expect(
      peekWsSubscriptionId(
        '{"type":"snapshot","subscription_id":"sub-1","event_seq":1}'
      )
    ).toBe("sub-1")
  })
})

// Minimal controllable WebSocket stand-in: records instances and lets the test
// drive the lifecycle (open / __ready__ frame / drop) deterministically. The
// real browser WS is event-driven and opaque; this exposes the transitions the
// state machine reacts to.
class MockWebSocket {
  static OPEN = 1
  static CONNECTING = 0
  static CLOSING = 2
  static CLOSED = 3
  static instances: MockWebSocket[] = []
  readyState = MockWebSocket.CONNECTING
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  sent: string[] = []
  constructor(
    public url: string,
    public protocols?: string | string[]
  ) {
    MockWebSocket.instances.push(this)
  }
  send(data: string) {
    this.sent.push(data)
  }
  close() {
    this.readyState = MockWebSocket.CLOSED
  }
  // ── test drivers ──
  open() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }
  ready() {
    this.onmessage?.({
      data: JSON.stringify({ channel: "__ready__", payload: null }),
    })
  }
  drop() {
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.()
  }
}

function lastWs(): MockWebSocket {
  return MockWebSocket.instances[MockWebSocket.instances.length - 1]
}

let fetchMock: Mock
const transports: WebTransport[] = []

function createTransport() {
  const transport = new WebTransport("http://localhost")
  transports.push(transport)
  return transport
}

beforeEach(() => {
  vi.useFakeTimers()
  MockWebSocket.instances = []
  vi.stubGlobal("WebSocket", MockWebSocket)
  localStorage.setItem("codeg_token", "tok")
  fetchMock = vi.fn()
  vi.stubGlobal("fetch", fetchMock)
})

afterEach(() => {
  for (const transport of transports.splice(0)) transport.destroy()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.clear()
})

// Bring a fresh transport to the application-ready "connected" state.
// `eventStream()` synchronously triggers the WS connect (no await, unlike
// `subscribe()`), which keeps the timer/promise interleaving simple.
function connectReady() {
  const t = createTransport()
  t.eventStream()
  const ws = lastWs()
  ws.open()
  ws.ready()
  return { t, ws }
}

const ok200 = () => ({ status: 200, ok: true, json: async () => ({}) })
// Codeg's own 401 carries its bearer challenge (`web/auth.rs`); a 401 from an
// identity-aware proxy in front of it carries the proxy's challenge instead.
const resp401 = () => ({
  status: 401,
  ok: false,
  headers: new Headers({ "WWW-Authenticate": 'Bearer realm="codeg"' }),
  json: async () => ({}),
})
const proxy401 = () => ({
  status: 401,
  ok: false,
  headers: new Headers({
    "WWW-Authenticate":
      'Cloudflare-Access resource_metadata="https://example.test/.well-known/x"',
  }),
  json: async () => ({}),
})

describe("private roundtable subscriptions", () => {
  it("forwards successful attach and detach only to the requesting socket", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ accepted: true }),
    })
    const request = {
      room_id: "room",
      subscription_id: "private",
      protocol_version: 1,
    }
    await t.call("roundtable_attach", { request })
    expect(ws.sent).toContain(
      JSON.stringify({ action: "roundtable_attach", request })
    )
    await t.call("roundtable_detach", { request })
    expect(ws.sent).toContain(
      JSON.stringify({
        action: "roundtable_detach",
        subscription_id: "private",
      })
    )
  })

  it("does not forward a rejected room attach", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue({
      status: 403,
      ok: false,
      json: async () => ({ code: "forbidden" }),
    })
    await expect(
      t.call("roundtable_attach", { request: { subscription_id: "private" } })
    ).rejects.toEqual({ code: "forbidden" })
    expect(ws.sent.some((frame) => frame.includes("roundtable_attach"))).toBe(
      false
    )
  })
})

describe("WebTransport silent disconnect recovery", () => {
  function attachShared(t: WebTransport) {
    return t.eventStream().attach(
      "running-agent",
      { shared: { generation: 2, leaseId: "lease" }, sinceSeq: 17 },
      {
        onSnapshot: vi.fn(),
        onReplay: vi.fn(),
        onEvent: vi.fn(),
        onDetached: vi.fn(),
        onAttachError: vi.fn(),
      }
    )
  }

  it("recovers a socket that stops answering heartbeats without closing", async () => {
    const { t, ws } = connectReady()
    const sub = attachShared(t)
    ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })
    fetchMock.mockResolvedValue(ok200())
    await vi.advanceTimersByTimeAsync(30_000)
    expect(ws.sent).toContain(JSON.stringify({ action: "ping" }))

    await vi.advanceTimersByTimeAsync(15_000)
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    expect(ws.readyState).toBe(MockWebSocket.CLOSED)
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = lastWs()
    replacement.open()
    replacement.ready()
    expect(replacement.sent.map((frame) => JSON.parse(frame))).toContainEqual({
      action: "attach",
      subscription_id: sub.subscriptionId,
      connection_id: "running-agent",
      generation: 2,
      lease_id: "lease",
      since_seq: 17,
    })
    expect(localStorage.getItem("codeg_token")).toBe("tok")
  })

  it("keeps an idle healthy agent attached when the server answers ping", async () => {
    const { t, ws } = connectReady()
    attachShared(t)
    ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(30_000)
      ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })
    }
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("probes the existing socket immediately when the page wakes", async () => {
    const { t, ws } = connectReady()
    attachShared(t)
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
    document.dispatchEvent(new Event("visibilitychange"))
    expect(ws.sent.at(-1)).toBe(JSON.stringify({ action: "ping" }))
    ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })
    await vi.advanceTimersByTimeAsync(15_000)
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("gives a hidden page a fresh heartbeat deadline on wake", async () => {
    const { t, ws } = connectReady()
    attachShared(t)
    const visibility = vi
      .spyOn(document, "visibilityState", "get")
      .mockReturnValue("hidden")
    await vi.advanceTimersByTimeAsync(45_000)
    expect(t.getConnectionSnapshot()).toBe("connected")
    visibility.mockReturnValue("visible")
    document.dispatchEvent(new Event("visibilitychange"))
    expect(ws.sent.at(-1)).toBe(JSON.stringify({ action: "ping" }))
    ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })
    await vi.advanceTimersByTimeAsync(14_000)
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  it.each([false, true])(
    "retries a stalled handshake (socket opened: %s)",
    async (opened) => {
      const t = createTransport()
      t.eventStream()
      const ws = lastWs()
      if (opened) ws.open()
      fetchMock.mockResolvedValue(ok200())
      await vi.advanceTimersByTimeAsync(15_000)
      expect(t.getConnectionSnapshot()).toBe("reconnecting")
      expect(ws.readyState).toBe(MockWebSocket.CLOSED)
      await vi.advanceTimersByTimeAsync(1000)
      expect(lastWs()).not.toBe(ws)
    }
  )

  it("removes heartbeat timers and wake listeners on destroy", async () => {
    const { t, ws } = connectReady()
    attachShared(t)
    ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })
    await vi.advanceTimersByTimeAsync(30_000)
    t.destroy()
    const sentCount = ws.sent.length
    window.dispatchEvent(new Event("online"))
    document.dispatchEvent(new Event("visibilitychange"))
    await vi.advanceTimersByTimeAsync(60_000)
    expect(ws.sent).toHaveLength(sentCount)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("ignores old socket callbacks after recovering a failed send", async () => {
    const { t, ws } = connectReady()
    attachShared(t)
    ws.onmessage?.({ data: JSON.stringify({ type: "pong" }) })
    const lateMessage = ws.onmessage
    const lateClose = ws.onclose
    vi.spyOn(ws, "send").mockImplementation(() => {
      throw new Error("socket closed while sending")
    })
    fetchMock.mockResolvedValue(ok200())
    await vi.advanceTimersByTimeAsync(30_000)
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    await vi.advanceTimersByTimeAsync(1000)
    const replacement = lastWs()
    replacement.open()
    lateMessage?.({ data: JSON.stringify({ channel: "__ready__" }) })
    lateClose?.()
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    replacement.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  it("waits for the replacement ready frame after explicit reconnect", async () => {
    const { t } = connectReady()
    fetchMock.mockResolvedValue(ok200())
    t.reconnectNow()
    const ready = vi.fn()
    void t.waitForReady().then(ready)
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).not.toHaveBeenCalled()
    lastWs().open()
    lastWs().ready()
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).toHaveBeenCalledOnce()
  })

  it("keeps pending ready waiters across handshake retries and settles on destroy", async () => {
    const t = createTransport()
    t.eventStream()
    const ready = vi.fn()
    void t.waitForReady().then(ready)
    fetchMock.mockResolvedValue(ok200())
    lastWs().drop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(ready).not.toHaveBeenCalled()
    t.destroy()
    await vi.advanceTimersByTimeAsync(0)
    expect(ready).toHaveBeenCalledOnce()
  })
})

describe("WebTransport connection state machine", () => {
  it("starts connected and the first __ready__ does not fire reconnect callbacks", () => {
    const t = createTransport()
    const onReconnect = vi.fn()
    const onReady = vi.fn()
    t.onReconnect(onReconnect)
    t.onReady(onReady)
    expect(t.getConnectionSnapshot()).toBe("connected")

    t.eventStream()
    const ws = lastWs()
    ws.open()
    ws.ready()

    expect(t.getConnectionSnapshot()).toBe("connected")
    // First ready = initial connect, not a reconnect.
    expect(onReconnect).not.toHaveBeenCalled()
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it("treats a dropped socket as reconnecting — never logs out or wipes the token", () => {
    const { t, ws } = connectReady()

    ws.drop()

    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    // The token survives a transient drop (this is the whole point of the fix).
    expect(localStorage.getItem("codeg_token")).toBe("tok")
    // Probe is scheduled on backoff, not fired synchronously.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("probes /api/health on backoff and reconnects on 200; the 2nd ready fires reconnect callbacks", async () => {
    const { t, ws } = connectReady()
    const onReconnect = vi.fn()
    const onReady = vi.fn()
    t.onReconnect(onReconnect)
    t.onReady(onReady)
    fetchMock.mockResolvedValue(ok200())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // first backoff tick → probe

    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost/api/health",
      expect.objectContaining({ method: "POST" })
    )
    const ws2 = lastWs()
    expect(ws2).not.toBe(ws) // a fresh socket was opened

    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
    // Reconnect (2nd ready) refreshes consumer state exactly once.
    expect(onReconnect).toHaveBeenCalledTimes(1)
    expect(onReady).toHaveBeenCalledTimes(1)
  })

  it("enters unauthorized on a 401 probe and stops retrying (token left intact)", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(resp401())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    expect(t.getConnectionSnapshot()).toBe("unauthorized")
    // markUnauthorized must NOT clear the token — only the user's "Go to
    // login" action does, so a spurious 401 can't silently wipe a session.
    expect(localStorage.getItem("codeg_token")).toBe("tok")

    const callsSoFar = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(callsSoFar) // no further probing
  })

  it("stays reconnecting on an unreachable probe and keeps backing off", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // first probe fails
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    const calls1 = fetchMock.mock.calls.length

    await vi.advanceTimersByTimeAsync(2000) // second backoff tick (2s)
    expect(fetchMock.mock.calls.length).toBeGreaterThan(calls1)
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
  })

  it("reconnectNow() probes immediately without waiting for backoff", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())

    ws.drop() // schedules a probe at 1s
    t.reconnectNow() // should fire one now and cancel the scheduled one
    await vi.advanceTimersByTimeAsync(0)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const ws2 = lastWs()
    ws2.open()
    ws2.ready()
    expect(t.getConnectionSnapshot()).toBe("connected")
  })

  it("de-dupes concurrent probes (a button mash fires a single fetch)", () => {
    const { t, ws } = connectReady()
    // A probe that never settles, so the in-flight guard stays set.
    fetchMock.mockReturnValue(new Promise(() => {}))

    ws.drop()
    t.reconnectNow()
    t.reconnectNow()

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it("aborts a hung probe at the timeout and resumes reconnecting", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockImplementation(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          )
        })
    )

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // probe starts, fetch hangs
    expect(t.getConnectionSnapshot()).toBe("reconnecting")

    await vi.advanceTimersByTimeAsync(8000) // HEALTH_PROBE_TIMEOUT_MS → abort
    expect(t.getConnectionSnapshot()).toBe("reconnecting") // recovered, not hung
  })

  it("ignores a late onclose after destroy() and schedules nothing", async () => {
    const { t, ws } = connectReady()
    const lateClose = ws.onclose // capture before destroy detaches it

    t.destroy()
    lateClose?.() // simulate the browser's async close landing post-destroy

    expect(t.getConnectionSnapshot()).toBe("connected") // guard short-circuits
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).not.toHaveBeenCalled() // no backoff was scheduled
  })

  it("notifies subscribers on state change and stops after unsubscribe", () => {
    const { t, ws } = connectReady()
    const listener = vi.fn()
    const unsub = t.subscribeConnection(listener)

    ws.drop()
    expect(listener).toHaveBeenCalledTimes(1) // connected → reconnecting

    unsub()
    t.reconnectNow() // would transition, but we're unsubscribed
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it("ignores a probe that resolves 200 after a definitive 401 (no resurrection)", async () => {
    const { t, ws } = connectReady()
    let resolveProbe: (v: unknown) => void = () => {}
    fetchMock.mockReturnValue(
      new Promise((resolve) => {
        resolveProbe = resolve
      })
    )

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000) // probe starts, stays pending
    expect(t.getConnectionSnapshot()).toBe("reconnecting")

    // A definitive 401 arrives via another path while the probe is in flight.
    t.markUnauthorized()
    expect(t.getConnectionSnapshot()).toBe("unauthorized")

    // The stale probe now resolves 200 — it must NOT reopen the socket.
    resolveProbe(ok200())
    await vi.advanceTimersByTimeAsync(0)
    expect(t.getConnectionSnapshot()).toBe("unauthorized")
    expect(MockWebSocket.instances).toHaveLength(1) // no second socket opened

    const calls = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(calls) // no further probing
  })

  it("treats a token cleared between probe and reconnect as unauthorized", async () => {
    const { t, ws } = connectReady()
    // The probe succeeds, but the token is gone by the time connectWs runs
    // (e.g. a logout in another tab landed mid-probe).
    fetchMock.mockImplementation(async () => {
      localStorage.removeItem("codeg_token")
      return ok200()
    })

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    // Must not dead-end in "reconnecting" with no socket and no timer.
    expect(t.getConnectionSnapshot()).toBe("unauthorized")
  })

  it("enters reconnecting when the very first connect fails (server unreachable at load)", () => {
    const t = createTransport()
    t.eventStream() // opens the socket
    const ws = lastWs()

    ws.drop() // closes before it ever opened or readied
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
    expect(localStorage.getItem("codeg_token")).toBe("tok") // token preserved
  })

  it("sends X-Requested-With on health probes so a proxy answers 401, not a redirect", async () => {
    const { ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).toMatchObject({
      Authorization: "Bearer tok",
      "X-Requested-With": "XMLHttpRequest",
    })
  })

  it("enters proxyUnauthorized on a 401 without Codeg's challenge, keeps the token, stops retrying", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(proxy401())

    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)

    expect(t.getConnectionSnapshot()).toBe("proxyUnauthorized")
    // The Codeg token is still valid; only the proxy's session expired.
    expect(localStorage.getItem("codeg_token")).toBe("tok")

    const callsSoFar = fetchMock.mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock.mock.calls.length).toBe(callsSoFar)
  })
})

describe("WebTransport.call", () => {
  it("sends X-Requested-With alongside the bearer token", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => "{}",
    })

    await t.call("list_things")

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("http://localhost/api/list_things")
    expect(init.headers).toMatchObject({
      Authorization: "Bearer tok",
      "X-Requested-With": "XMLHttpRequest",
    })
  })

  it("classifies a 401 by its challenge: Codeg's → unauthorized, a proxy's → proxyUnauthorized", async () => {
    const codeg = new WebTransport("http://localhost")
    fetchMock.mockResolvedValueOnce(resp401())
    await expect(codeg.call("x")).rejects.toThrow("Unauthorized")
    expect(codeg.getConnectionSnapshot()).toBe("unauthorized")

    const proxied = new WebTransport("http://localhost")
    fetchMock.mockResolvedValueOnce(proxy401())
    await expect(proxied.call("x")).rejects.toThrow("Unauthorized")
    expect(proxied.getConnectionSnapshot()).toBe("proxyUnauthorized")
  })

  it("aborts the request when the caller cancels it, rejecting with the cancel, not a timeout", async () => {
    const t = new WebTransport("http://localhost")
    let requestSignal: AbortSignal | undefined
    fetchMock.mockImplementation(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          requestSignal = opts.signal
          opts.signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError"))
          )
        })
    )
    const controller = new AbortController()
    const pending = t.call("extensions_logs", {}, { signal: controller.signal })
    const outcome = pending.catch((error: unknown) => error)
    await vi.advanceTimersByTimeAsync(0)
    expect(requestSignal?.aborted).toBe(false)

    controller.abort()
    const error = await outcome
    expect(requestSignal?.aborted).toBe(true)
    // The cancel's own reason, not "Request timed out".
    expect(error).toMatchObject({ name: "AbortError" })

    // Cancelled before it was sent: nothing is sent.
    const early = new AbortController()
    early.abort()
    await expect(
      t.call("extensions_logs", {}, { signal: early.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("WebTransport signed in through a proxy (no token)", () => {
  beforeEach(() => {
    localStorage.removeItem("codeg_token")
    localStorage.setItem("codeg_proxy_auth", "1")
  })

  it("opens the event socket without a token protocol", () => {
    const t = new WebTransport("http://localhost")
    t.eventStream()
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(lastWs().protocols).toEqual(["codeg-events"])
  })

  it("calls the API without an Authorization header", async () => {
    const t = new WebTransport("http://localhost")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => "{}",
    })
    await t.call("list_things")
    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).not.toHaveProperty("Authorization")
  })

  it("probes health after a drop instead of declaring the session gone", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(ok200())
    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalled()
    expect(t.getConnectionSnapshot()).toBe("reconnecting")
  })

  it("treats any 401 as the proxy's: a reload is the only way back in", async () => {
    const { t, ws } = connectReady()
    fetchMock.mockResolvedValue(resp401())
    ws.drop()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.getConnectionSnapshot()).toBe("proxyUnauthorized")
  })
})

// A browser that opens the workspace directly (a bookmark, a restored tab)
// holds neither a token nor the proxy mark, though a proxy in front of the
// server may already vouch for it: HTTP calls then succeed without either,
// so only asking the server can tell whether to open the event socket.
describe("WebTransport opened without any credential", () => {
  beforeEach(() => {
    localStorage.removeItem("codeg_token")
    localStorage.removeItem("codeg_proxy_auth")
  })

  it("asks the server, and opens the socket once a proxy admits the browser", async () => {
    fetchMock.mockResolvedValue(ok200())
    const t = new WebTransport("http://localhost")
    const handler = vi.fn()
    let resolved = false
    const subscribed = t.subscribe("folders", handler).then(() => {
      resolved = true
    })
    await vi.advanceTimersByTimeAsync(0)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe("/api/health")
    expect(init.headers).not.toHaveProperty("Authorization")
    expect(localStorage.getItem("codeg_proxy_auth")).toBe("1")
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(lastWs().protocols).toEqual(["codeg-events"])

    // subscribe() still resolves only once the server-side receiver is in.
    lastWs().open()
    await vi.advanceTimersByTimeAsync(0)
    expect(resolved).toBe(false)
    lastWs().ready()
    await subscribed
    expect(resolved).toBe(true)
    lastWs().onmessage?.({
      data: JSON.stringify({ channel: "folders", payload: 1 }),
    })
    expect(handler).toHaveBeenCalledWith(1)
  })

  it("changes nothing when the server wants a token, and asks only once", async () => {
    fetchMock.mockResolvedValue(resp401())
    const t = new WebTransport("http://localhost")
    t.eventStream()
    await vi.advanceTimersByTimeAsync(0)
    await t.subscribe("folders", () => {})
    await vi.advanceTimersByTimeAsync(60_000)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(MockWebSocket.instances).toHaveLength(0)
    // No dialog: on the login page there is nothing to sign back in to.
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(localStorage.getItem("codeg_proxy_auth")).toBeNull()
  })

  it("asks again, quietly, while the server cannot be reached", async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue(ok200())
    const t = new WebTransport("http://localhost")
    t.eventStream()
    await vi.advanceTimersByTimeAsync(0)
    expect(MockWebSocket.instances).toHaveLength(0)
    expect(t.getConnectionSnapshot()).toBe("connected")

    await vi.advanceTimersByTimeAsync(1000)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it("stops asking once destroyed", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"))
    const t = new WebTransport("http://localhost")
    t.eventStream()
    await vi.advanceTimersByTimeAsync(0)
    t.destroy()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})

describe("WebTransport oversized attach recovery", () => {
  function attachHandlers() {
    return {
      onSnapshot: vi.fn(),
      onReplay: vi.fn(),
      onEvent: vi.fn(),
      onDetached: vi.fn(),
      onAttachError: vi.fn(),
    }
  }

  it("does not JSON.parse an oversized unknown frame or detach as connection_gone", () => {
    const { t, ws } = connectReady()
    const handlers = attachHandlers()
    const stream = t.eventStream()
    const sub = stream.attach("conn", {}, handlers)
    const parseSpy = vi.spyOn(JSON, "parse")
    const frame =
      `{"type":"snapshot","subscription_id":"${sub.subscriptionId}","blob":"` +
      "x".repeat(4 * 1024 * 1024) +
      `"}`

    parseSpy.mockClear()
    ws.onmessage?.({ data: frame })

    expect(parseSpy).not.toHaveBeenCalled()
    expect(handlers.onDetached).not.toHaveBeenCalled()
    expect(handlers.onAttachError).toHaveBeenCalledWith("oversized_frame", true)
    parseSpy.mockRestore()
  })

  it("routes snapshot_budget_exceeded as attach error without detaching", () => {
    const { t, ws } = connectReady()
    const handlers = attachHandlers()
    const stream = t.eventStream()
    const sub = stream.attach("conn", {}, handlers)

    ws.onmessage?.({
      data: JSON.stringify({
        type: "attach_error",
        subscription_id: sub.subscriptionId,
        code: "snapshot_budget_exceeded",
      }),
    })

    expect(handlers.onDetached).not.toHaveBeenCalled()
    expect(handlers.onAttachError).toHaveBeenCalledWith(
      "snapshot_budget_exceeded",
      true
    )
  })
})

describe("WebTransport call abort + timeout", () => {
  it("throws AbortError for a pre-aborted caller signal without calling fetch", async () => {
    const t = createTransport()
    const controller = new AbortController()
    controller.abort()
    await expect(
      t.call("noop", {}, { signal: controller.signal })
    ).rejects.toMatchObject({ name: "AbortError" })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("throws AbortError when the caller aborts mid-fetch (not timeout)", async () => {
    const t = createTransport()
    const controller = new AbortController()
    fetchMock.mockImplementation(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"))
          })
        })
    )
    const pending = t.call("noop", {}, { signal: controller.signal })
    // Let the listener register, then abort the caller.
    await Promise.resolve()
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  })

  it("throws Error('Request timed out') when the internal timer fires", async () => {
    const t = createTransport()
    fetchMock.mockImplementation(
      (_url: string, opts: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          opts.signal.addEventListener("abort", () => {
            reject(new DOMException("The operation was aborted.", "AbortError"))
          })
        })
    )
    const pending = t.call("noop", {}, { timeoutMs: 100 })
    // Attach the rejection handler before advancing timers so the timeout
    // abort is not an unhandled rejection.
    const expectation = expect(pending).rejects.toThrow("Request timed out")
    await vi.advanceTimersByTimeAsync(100)
    await expectation
  })

  it("removes the caller abort listener after the call settles", async () => {
    const t = createTransport()
    const controller = new AbortController()
    const addSpy = vi.spyOn(controller.signal, "addEventListener")
    const removeSpy = vi.spyOn(controller.signal, "removeEventListener")
    fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      text: async () => JSON.stringify({ ok: true }),
      json: async () => ({ ok: true }),
    })
    await t.call("noop", {}, { signal: controller.signal })
    expect(addSpy).toHaveBeenCalledWith(
      "abort",
      expect.any(Function),
      expect.objectContaining({ once: true })
    )
    expect(removeSpy).toHaveBeenCalled()
  })
})

describe("WebTransport completion context capture/replay", () => {
  const COMPLETION_CONTEXT_HEADER = "x-codeg-completion-context"

  function mockJsonResponse(body: unknown, headers?: Record<string, string>) {
    const headerMap = new Map(
      Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])
    )
    const raw = JSON.stringify(body)
    return {
      status: 200,
      ok: true,
      headers: {
        get: (name: string) => headerMap.get(name.toLowerCase()) ?? null,
      },
      text: async () => raw,
      json: async () => body,
    }
  }

  function callHeaders(callIndex: number): HeadersInit | undefined {
    const init = fetchMock.mock.calls[callIndex]?.[1] as
      | { headers?: HeadersInit }
      | undefined
    return init?.headers
  }

  const unknownCommandResponse = () => ({
    status: 501,
    ok: false,
    json: async () => ({
      code: "not_implemented",
      message: "Unknown command",
    }),
  })

  it("captures snapshot capability and replays it on completion mutations", async () => {
    const t = createTransport()
    const attentionId = "attention-root-42"
    const token = "completion-token-root-42"

    fetchMock
      .mockResolvedValueOnce(
        mockJsonResponse(
          {
            schema_version: 1,
            workflow_kind: "brainstorm_to_delivery",
            nodes: [
              {
                node_id: "plan-author",
                kind: "work_unit",
                completion: {
                  protocol_version: 2,
                  graph_revision: 1,
                  card: {
                    state: "needs_decision",
                    evidence_validated: false,
                    attention: {
                      attention_id: attentionId,
                      task_id: "task-1",
                      kind: "completion_decision",
                      captured_scope_digest: "sha256:abc",
                      latest_run_id: "task-1",
                      node_id: "plan-author",
                    },
                  },
                },
              },
            ],
            edges: [],
            gates: [],
            phases: [],
            current_node_ids: [],
            overall_state: "in_progress",
            compatibility: "manifest",
          },
          { [COMPLETION_CONTEXT_HEADER]: token }
        )
      )
      .mockResolvedValueOnce(mockJsonResponse({ ok: true }))

    await t.call("get_workflow_graph_snapshot", { conversationId: 42 })

    await t.call("resolve_completion_decision", {
      cas: {
        attention_id: attentionId,
        task_id: "task-1",
        kind: "completion_decision",
        captured_scope_digest: "sha256:abc",
        latest_run_id: "task-1",
        node_id: "plan-author",
      },
      outcome: "done",
    })

    const decisionHeaders = callHeaders(1) as Record<string, string>
    expect(decisionHeaders[COMPLETION_CONTEXT_HEADER]).toBe(token)
  })

  it.each([
    [["restart_legacy_", "workflow"].join(""), { sourceConversationId: 42 }],
    [["get_completion_protocol_", "settings"].join(""), {}],
  ])(
    "treats removed %s as an unknown command without replaying a capability",
    async (command, args) => {
      const t = createTransport()
      fetchMock
        .mockResolvedValueOnce(
          mockJsonResponse(
            { nodes: [] },
            { [COMPLETION_CONTEXT_HEADER]: "token-root-42" }
          )
        )
        .mockResolvedValueOnce(unknownCommandResponse())

      await t.call("get_workflow_graph_snapshot", { conversationId: 42 })
      await expect(t.call(command, args)).rejects.toEqual({
        code: "not_implemented",
        message: "Unknown command",
      })

      const headers = callHeaders(1) as Record<string, string>
      expect(headers[COMPLETION_CONTEXT_HEADER]).toBeUndefined()
    }
  )

  it("scopes replayed capabilities to the snapshot root", async () => {
    const t = createTransport()

    fetchMock
      .mockResolvedValueOnce(
        mockJsonResponse(
          {
            schema_version: 1,
            workflow_kind: "brainstorm_to_delivery",
            nodes: [
              {
                node_id: "n1",
                kind: "work_unit",
                completion: {
                  protocol_version: 2,
                  graph_revision: 1,
                  card: {
                    state: "needs_decision",
                    evidence_validated: false,
                    attention: {
                      attention_id: "att-1",
                      task_id: "t1",
                      kind: "completion_decision",
                      captured_scope_digest: "sha256:1",
                      latest_run_id: "t1",
                      node_id: "n1",
                    },
                  },
                },
              },
            ],
            edges: [],
            gates: [],
            phases: [],
            current_node_ids: [],
            overall_state: "in_progress",
            compatibility: "manifest",
          },
          { [COMPLETION_CONTEXT_HEADER]: "token-root-1" }
        )
      )
      .mockResolvedValueOnce(
        mockJsonResponse(
          {
            schema_version: 1,
            workflow_kind: "brainstorm_to_delivery",
            nodes: [
              {
                node_id: "n2",
                kind: "work_unit",
                completion: {
                  protocol_version: 2,
                  graph_revision: 1,
                  card: {
                    state: "needs_decision",
                    evidence_validated: false,
                    attention: {
                      attention_id: "att-2",
                      task_id: "t2",
                      kind: "completion_decision",
                      captured_scope_digest: "sha256:2",
                      latest_run_id: "t2",
                      node_id: "n2",
                    },
                  },
                },
              },
            ],
            edges: [],
            gates: [],
            phases: [],
            current_node_ids: [],
            overall_state: "in_progress",
            compatibility: "manifest",
          },
          { [COMPLETION_CONTEXT_HEADER]: "token-root-2" }
        )
      )
      .mockResolvedValueOnce(mockJsonResponse({ ok: true }))
      .mockResolvedValueOnce(mockJsonResponse({ ok: true }))

    await t.call("get_workflow_graph_snapshot", { conversationId: 1 })
    await t.call("get_workflow_graph_snapshot", { conversationId: 2 })

    await t.call("retry_completion_artifact", {
      cas: {
        attention_id: "att-1",
        task_id: "t1",
        kind: "completion_artifact_recovery",
        captured_scope_digest: "sha256:1",
        latest_run_id: "t1",
        node_id: "n1",
      },
    })
    await t.call("resolve_design_self_review", {
      cas: {
        attention_id: "att-2",
        task_id: "t2",
        kind: "design_self_review_decision",
        captured_scope_digest: "sha256:2",
        latest_run_id: "t2",
        node_id: "n2",
      },
      outcome: "approve",
    })

    const retryHeaders = callHeaders(2) as Record<string, string>
    const selfReviewHeaders = callHeaders(3) as Record<string, string>
    expect(retryHeaders[COMPLETION_CONTEXT_HEADER]).toBe("token-root-1")
    expect(selfReviewHeaders[COMPLETION_CONTEXT_HEADER]).toBe("token-root-2")
  })

  it("does not send bearer-only completion mutations without a captured capability", async () => {
    const t = createTransport()
    fetchMock.mockResolvedValueOnce(mockJsonResponse({ ok: true }))

    await t.call("resolve_completion_decision", {
      cas: {
        attention_id: "unknown-attention",
        task_id: "t",
        kind: "completion_decision",
        captured_scope_digest: "sha256:x",
        latest_run_id: "t",
        node_id: "n",
      },
      outcome: "done",
    })

    const headers = callHeaders(0) as Record<string, string>
    expect(headers[COMPLETION_CONTEXT_HEADER]).toBeUndefined()
    expect(headers.Authorization).toBe("Bearer tok")
  })
})

describe("roundtable provider authentication", () => {
  it("retains a healthy application session on provider capability failure", async () => {
    const { t, ws } = connectReady()
    const error = {
      code: "capability_unqualified",
      message: "Provider credentials are missing",
      details: { reason: "provider_credential_missing" },
    }
    fetchMock.mockResolvedValue({
      status: 422,
      ok: false,
      json: async () => error,
    })
    await expect(t.call("roundtable_resume", { request: {} })).rejects.toEqual(
      error
    )
    expect(t.getConnectionSnapshot()).toBe("connected")
    expect(localStorage.getItem("codeg_token")).toBe("tok")
    expect(ws.readyState).toBe(MockWebSocket.OPEN)
  })
})
