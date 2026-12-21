import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import type { UseConnectionReturn } from "@/hooks/use-connection"
import type { AsyncTaskRecord } from "@/lib/types"

type ConnectFn = UseConnectionReturn["connect"]

const h = vi.hoisted(() => ({
  sendPrompt: vi.fn(async () => undefined),
  setMode: vi.fn(async () => undefined),
  setConfigOption: vi.fn(async () => undefined),
  cancel: vi.fn(async () => undefined),
  // Zero-arg implementation is assignable to ConnectFn; Vitest still
  // records the real call arguments without unused-parameter warnings.
  connect: vi.fn<ConnectFn>(async () => undefined),
  disconnect: vi.fn(async () => undefined),
  touchActivity: vi.fn(),
  setActiveKey: vi.fn(),
  releaseActiveKey: vi.fn(),
  status: "prompting" as string | null,
  isViewer: false,
  backgroundOutstanding: 0,
  asyncTasks: [] as AsyncTaskRecord[],
  remoteControl: null as { session_url: string | null } | null,
  delegatedChildren: [] as string[],
  sharedSession: null as { generation: number } | null,
  locale: "zh_cn" as string,
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("@/contexts/acp-connections-context", () => ({
  useAcpActions: () => ({
    setActiveKey: h.setActiveKey,
    releaseActiveKey: h.releaseActiveKey,
    touchActivity: h.touchActivity,
  }),
}))

vi.mock("@/contexts/task-context", () => ({
  useTaskContext: () => ({
    addTask: vi.fn(),
    updateTask: vi.fn(),
    removeTask: vi.fn(),
  }),
}))

vi.mock("@/hooks/use-connection", () => ({
  useConnection: () => ({
    // Keep owner busy on unmount so cleanup skips disconnect (avoids ref churn).
    // Focus-retry tests override `h.status` to disconnected/error/null.
    status: h.status,
    isViewer: h.isViewer,
    sharedSession: h.sharedSession,
    backgroundOutstanding: h.backgroundOutstanding,
    asyncTasks: h.asyncTasks,
    remoteControl: h.remoteControl,
    delegatedChildren: h.delegatedChildren,
    selectorsReady: true,
    connect: h.connect,
    disconnect: h.disconnect,
    sendPrompt: h.sendPrompt,
    setMode: h.setMode,
    setConfigOption: h.setConfigOption,
    cancel: h.cancel,
    respondPermission: () => Promise.resolve(),
    modes: null,
    configOptions: null,
    hasCachedSelectors: true,
  }),
}))

vi.mock("@/lib/i18n", () => ({
  getCurrentEffectiveAppLocale: () => h.locale,
}))

import {
  shouldDisconnectOnUnmount,
  useConnectionLifecycle,
} from "@/hooks/use-connection-lifecycle"

// Unmount cleanup (tab closed) must not kill an owner whose agent still has
// work in flight: disconnecting kills the agent CLI, and any launched
// background tasks with it. Busy owners are reclaimed by the idle sweeps —
// which exempt them only while that work is live — so once the work settles
// the connection becomes sweep-eligible again through the SAME predicate
// flipping to true on the next idle pass.

/** An idle owner between turns: nothing in flight on any channel. */
const IDLE_OWNER = {
  status: "connected",
  isViewer: false,
  backgroundOutstanding: 0,
  asyncTasks: [] as AsyncTaskRecord[],
  remoteControl: null,
  delegatedChildren: [] as string[],
}

function asyncTask(state: string): AsyncTaskRecord {
  return {
    task_id: "call_bg_1",
    name: "npm run dev",
    task_type: "shell",
    description: "",
    show_in_transcript: false,
    can_stop: true,
    state,
  }
}

describe("shouldDisconnectOnUnmount", () => {
  it("keeps an owner alive while background work is outstanding", () => {
    expect(
      shouldDisconnectOnUnmount({ ...IDLE_OWNER, backgroundOutstanding: 2 })
    ).toBe(false)
  })

  it("keeps a prompting owner alive (existing behavior)", () => {
    expect(
      shouldDisconnectOnUnmount({ ...IDLE_OWNER, status: "prompting" })
    ).toBe(false)
  })

  // The AIR half of the rule: a codex background terminal or a Claude Monitor
  // task is announced on the async-task channel only, so the watcher's count
  // stays 0 while it runs.
  it("keeps an owner alive while an async task is running or paused", () => {
    for (const state of ["running", "paused"]) {
      expect(
        shouldDisconnectOnUnmount({
          ...IDLE_OWNER,
          asyncTasks: [asyncTask(state)],
        })
      ).toBe(false)
    }
  })

  it("disconnects an owner whose async tasks have all settled", () => {
    expect(
      shouldDisconnectOnUnmount({
        ...IDLE_OWNER,
        asyncTasks: ["completed", "failed", "stopped"].map(asyncTask),
      })
    ).toBe(true)
  })

  // Remote Control runs in the agent CLI; the user handed the session to
  // claude.ai/code or a phone, so closing the tab must not end it there.
  it("keeps an owner alive while Remote Control is on", () => {
    expect(
      shouldDisconnectOnUnmount({
        ...IDLE_OWNER,
        remoteControl: { session_url: null },
      })
    ).toBe(false)
  })

  // A codeg delegation outlives the turn that started it, and ending the
  // parent cancels every sub-agent it still has running.
  it("keeps an owner alive while a delegated sub-agent is running", () => {
    expect(
      shouldDisconnectOnUnmount({
        ...IDLE_OWNER,
        delegatedChildren: ["child-conn"],
      })
    ).toBe(false)
  })

  it("tears down a busy shared root because release does not kill its process", () => {
    expect(
      shouldDisconnectOnUnmount({
        ...IDLE_OWNER,
        status: "prompting",
        backgroundOutstanding: 2,
        isSharedSession: true,
      })
    ).toBe(true)
  })

  it("disconnects an idle owner once outstanding has settled to zero", () => {
    expect(shouldDisconnectOnUnmount(IDLE_OWNER)).toBe(true)
  })

  it("always tears down viewers — their disconnect only detaches", () => {
    expect(
      shouldDisconnectOnUnmount({
        ...IDLE_OWNER,
        status: "prompting",
        isViewer: true,
        backgroundOutstanding: 5,
        asyncTasks: [asyncTask("running")],
        remoteControl: { session_url: null },
        delegatedChildren: ["child-conn"],
      })
    ).toBe(true)
  })

  // A transient unmount (the tab was REPARENTED across split groups, not
  // closed) never disconnects: the remounted view re-attaches to the same
  // connection under the same contextKey.
  it("keeps an idle owner alive across a transient (reparent) unmount", () => {
    expect(
      shouldDisconnectOnUnmount({ ...IDLE_OWNER, transientUnmount: true })
    ).toBe(false)
  })

  it("keeps a viewer attached across a transient (reparent) unmount", () => {
    expect(
      shouldDisconnectOnUnmount({
        ...IDLE_OWNER,
        isViewer: true,
        transientUnmount: true,
      })
    ).toBe(false)
  })

  it("explicit transientUnmount=false preserves the close-path behavior", () => {
    expect(
      shouldDisconnectOnUnmount({ ...IDLE_OWNER, transientUnmount: false })
    ).toBe(true)
  })
})

describe("handleFocus_forwards_ownerOperationId", () => {
  beforeEach(() => {
    h.connect.mockClear()
    h.touchActivity.mockClear()
    h.setActiveKey.mockClear()
    h.status = "disconnected"
    h.locale = "zh_cn"
  })

  it("focus-retry connect includes ownerOperationId from the cold incarnation ref", async () => {
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "detached-tab",
        agentType: "claude_code",
        isActive: true,
        autoConnectAllowed: true,
        workingDir: "/tmp/project",
        sessionId: "sess-ext",
        conversationId: 42,
        ownerOperationId: "op-focus-retry",
      })
    )

    // Auto-connect also fires when active+workingDir; clear before focus.
    await waitFor(() => expect(h.connect).toHaveBeenCalled())
    h.connect.mockClear()

    act(() => {
      result.current.handleFocus()
    })

    await waitFor(() => expect(h.connect).toHaveBeenCalledTimes(1))
    expect(h.connect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/project",
      "sess-ext",
      42,
      undefined,
      "op-focus-retry",
      "own_or_observe",
      false
    )
  })

  it("focus-retry still works when status is error and operation is set", async () => {
    h.status = "error"
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "detached-tab-err",
        agentType: "codex",
        isActive: true,
        autoConnectAllowed: true,
        workingDir: "/tmp/p",
        ownerOperationId: "op-err",
      })
    )
    await waitFor(() => expect(h.connect).toHaveBeenCalled())
    h.connect.mockClear()

    act(() => {
      result.current.handleFocus()
    })

    await waitFor(() => expect(h.connect).toHaveBeenCalledTimes(1))
    const args = h.connect.mock.calls[0]
    expect(args[0]).toBe("codex")
    expect(args[5]).toBe("op-err")
  })
})

describe("autoConnectAllowed_policy", () => {
  beforeEach(() => {
    h.connect.mockClear()
    h.touchActivity.mockClear()
    h.setActiveKey.mockClear()
    h.status = "disconnected"
    h.locale = "zh_cn"
  })

  it("omitted autoConnectAllowed retains legacy automatic connection", async () => {
    renderHook(() =>
      useConnectionLifecycle({
        contextKey: "legacy-tab",
        agentType: "codex",
        isActive: true,
        workingDir: "/tmp/project",
        sessionId: "s-legacy",
        conversationId: 7,
      })
    )
    await waitFor(() => expect(h.connect).toHaveBeenCalledTimes(1))
    expect(h.connect).toHaveBeenCalledWith(
      "codex",
      "/tmp/project",
      "s-legacy",
      7,
      undefined,
      undefined,
      "own_or_observe",
      false
    )
  })

  it("does not automatically connect or focus-retry when autoConnectAllowed is false", async () => {
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "terminal-tab",
        agentType: "codex",
        isActive: true,
        autoConnectAllowed: false,
        workingDir: "/tmp/project",
        sessionId: "s1",
        conversationId: 42,
      })
    )
    await act(async () => {})
    expect(h.connect).not.toHaveBeenCalled()
    // Mount/isActive effect may touch activity; clear before focus so we
    // assert exactly one post-focus activity update.
    h.touchActivity.mockClear()
    act(() => result.current.handleFocus())
    expect(h.connect).not.toHaveBeenCalled()
    expect(h.touchActivity).toHaveBeenCalledTimes(1)
    expect(h.touchActivity).toHaveBeenCalledWith("terminal-tab")
  })

  it("explicit reconnect preserves the stored session identity", async () => {
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "terminal-tab",
        agentType: "codex",
        isActive: true,
        autoConnectAllowed: false,
        workingDir: "/tmp/project",
        sessionId: "s1",
        conversationId: 42,
        ownerOperationId: "op-1",
      })
    )
    await result.current.handleReconnect()
    expect(h.connect).toHaveBeenCalledTimes(1)
    expect(h.connect).toHaveBeenCalledWith(
      "codex",
      "/tmp/project",
      "s1",
      42,
      undefined,
      "op-1",
      "own_or_observe",
      false
    )
  })

  it("consumes a rejected explicit reconnect without rethrowing or retrying", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    h.connect.mockRejectedValueOnce(new Error("reconnect boom"))
    try {
      const { result } = renderHook(() =>
        useConnectionLifecycle({
          contextKey: "terminal-tab",
          agentType: "codex",
          isActive: true,
          autoConnectAllowed: false,
          workingDir: "/tmp/project",
          sessionId: "s1",
          conversationId: 42,
        })
      )

      // Must resolve (not reject) so surface void handleReconnect() has no
      // unhandled rejection. No automatic retry after failure.
      await act(async () => {
        await expect(result.current.handleReconnect()).resolves.toBeUndefined()
      })
      expect(h.connect).toHaveBeenCalledTimes(1)
      await waitFor(() => {
        expect(result.current.autoConnectError).toBe("reconnect boom")
      })

      // Still only one connect attempt — no scheduled retry.
      await act(async () => {})
      expect(h.connect).toHaveBeenCalledTimes(1)
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("intent and retryObserverDiscovery changes re-trigger auto-connect", async () => {
    type IntentProps = {
      connectionIntent: "own_or_observe" | "observe_existing"
      retryObserverDiscovery: boolean
    }
    const initialProps: IntentProps = {
      connectionIntent: "observe_existing",
      retryObserverDiscovery: false,
    }
    const { rerender } = renderHook(
      (props: IntentProps) =>
        useConnectionLifecycle({
          contextKey: "intent-tab",
          agentType: "claude_code",
          isActive: true,
          autoConnectAllowed: true,
          workingDir: "/tmp/project",
          sessionId: "sid",
          conversationId: 42,
          connectionIntent: props.connectionIntent,
          retryObserverDiscovery: props.retryObserverDiscovery,
        }),
      { initialProps }
    )
    await waitFor(() => expect(h.connect).toHaveBeenCalledTimes(1))
    expect(h.connect).toHaveBeenLastCalledWith(
      "claude_code",
      "/tmp/project",
      "sid",
      42,
      undefined,
      undefined,
      "observe_existing",
      false
    )

    h.connect.mockClear()
    const nextProps: IntentProps = {
      connectionIntent: "own_or_observe",
      retryObserverDiscovery: true,
    }
    rerender(nextProps)
    await waitFor(() => expect(h.connect).toHaveBeenCalledTimes(1))
    expect(h.connect).toHaveBeenLastCalledWith(
      "claude_code",
      "/tmp/project",
      "sid",
      42,
      undefined,
      undefined,
      "own_or_observe",
      true
    )
  })

  it("handleReconnect preserves current connectionIntent", async () => {
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "reconnect-intent",
        agentType: "claude_code",
        isActive: true,
        autoConnectAllowed: false,
        workingDir: "/tmp/project",
        sessionId: "sid",
        conversationId: 9,
        connectionIntent: "observe_existing",
        retryObserverDiscovery: true,
      })
    )
    await result.current.handleReconnect()
    expect(h.connect).toHaveBeenCalledWith(
      "claude_code",
      "/tmp/project",
      "sid",
      9,
      undefined,
      undefined,
      "observe_existing",
      true
    )
  })

  it("unmount calls disconnect to cancel observer polling for idle viewers", async () => {
    h.status = "connected"
    h.isViewer = true
    h.backgroundOutstanding = 0
    h.disconnect.mockClear()
    const { unmount } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "viewer-unmount",
        agentType: "claude_code",
        isActive: true,
        autoConnectAllowed: false,
        workingDir: "/tmp/project",
        connectionIntent: "observe_existing",
      })
    )
    unmount()
    expect(h.disconnect).toHaveBeenCalled()
  })

  it("unmount releases a busy shared root", () => {
    h.status = "prompting"
    h.isViewer = false
    h.backgroundOutstanding = 2
    h.sharedSession = { generation: 1 }
    h.disconnect.mockClear()
    const { unmount } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "shared-unmount",
        agentType: "claude_code",
        isActive: true,
        autoConnectAllowed: false,
      })
    )

    unmount()

    expect(h.disconnect).toHaveBeenCalledWith("provider_unmount")
    h.sharedSession = null
    h.backgroundOutstanding = 0
  })
})

describe("handle_send_forwards_display_text_and_effective_locale", () => {
  beforeEach(() => {
    h.sendPrompt.mockClear()
    h.setMode.mockClear()
    h.connect.mockClear()
    h.touchActivity.mockClear()
    h.setActiveKey.mockClear()
    h.status = "prompting"
    h.locale = "zh_cn"
  })

  it("forwards displayText and effective locale as promptContext", async () => {
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "tab-1",
        agentType: "claude_code",
        isActive: true,
        autoConnectAllowed: true,
      })
    )

    act(() => {
      result.current.handleSend(
        {
          blocks: [{ type: "text", text: "wire" }],
          displayText: "README.md task",
        },
        null,
        {
          folderId: 1,
          conversationId: 2,
          clientMessageId: "m1",
        }
      )
    })

    await waitFor(() => {
      expect(h.sendPrompt).toHaveBeenCalledWith(
        [{ type: "text", text: "wire" }],
        {
          folderId: 1,
          conversationId: 2,
          clientMessageId: "m1",
          onDispatch: expect.any(Function),
          promptContext: {
            visibleText: "README.md task",
            locale: "zh_cn",
          },
        }
      )
    })
  })

  it("does not reach prompt dispatch when mode change fails", async () => {
    h.setMode.mockRejectedValueOnce(new Error("mode failed"))
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "tab-1",
        agentType: "claude_code",
        isActive: true,
        autoConnectAllowed: true,
      })
    )
    act(() => {
      result.current.handleSend(
        { blocks: [{ type: "text", text: "wire" }], displayText: "wire" },
        "plan"
      )
    })
    await waitFor(() => expect(h.setMode).toHaveBeenCalledWith("plan"))
    expect(h.sendPrompt).not.toHaveBeenCalled()
  })

  it("invokes onTurnInProgress for TurnBusyError so callers can requeue", async () => {
    const { TurnBusyError } = await import("@/lib/turn-busy")
    h.sendPrompt.mockRejectedValueOnce(new TurnBusyError())
    const onTurnInProgress = vi.fn()
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "tab-1",
        agentType: "claude_code",
        isActive: true,
        autoConnectAllowed: true,
      })
    )

    act(() => {
      result.current.handleSend(
        { blocks: [{ type: "text", text: "wire" }], displayText: "wire" },
        null,
        { onTurnInProgress }
      )
    })

    await waitFor(() => expect(onTurnInProgress).toHaveBeenCalledTimes(1))
    expect(h.sendPrompt).toHaveBeenCalledTimes(1)
  })

  it("invokes only onContinuationWaiting for a continuation waiting rejection", async () => {
    const { ContinuationWaitingError } =
      await import("@/lib/continuation-waiting")
    h.sendPrompt.mockRejectedValueOnce(
      new ContinuationWaitingError(42, "arming")
    )
    const onTurnInProgress = vi.fn()
    const onContinuationWaiting = vi.fn()
    const { result } = renderHook(() =>
      useConnectionLifecycle({
        contextKey: "tab-1",
        agentType: "claude_code",
        isActive: true,
        autoConnectAllowed: true,
      })
    )

    act(() => {
      result.current.handleSend(
        { blocks: [{ type: "text", text: "wire" }], displayText: "wire" },
        null,
        { onTurnInProgress, onContinuationWaiting }
      )
    })

    await waitFor(() => expect(onContinuationWaiting).toHaveBeenCalledTimes(1))
    expect(onTurnInProgress).not.toHaveBeenCalled()
  })

  it("invokes onDelegateViewerOnly for a typed prompt race and skips error log", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    h.sendPrompt.mockRejectedValueOnce({
      code: "delegate_viewer_only",
      message: "viewer only",
      detail: "parent_turn_active",
    })
    const onDelegateViewerOnly = vi.fn()
    try {
      const { result } = renderHook(() =>
        useConnectionLifecycle({
          contextKey: "tab-viewer",
          agentType: "claude_code",
          isActive: true,
          autoConnectAllowed: true,
        })
      )

      act(() => {
        result.current.handleSend(
          { blocks: [{ type: "text", text: "hi" }], displayText: "hi" },
          null,
          { onDelegateViewerOnly }
        )
      })

      await waitFor(() => expect(onDelegateViewerOnly).toHaveBeenCalledTimes(1))
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("invokes top-level onDelegateViewerOnly for a cancel race without disconnect toast log", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    h.cancel.mockRejectedValueOnce({
      code: "delegate_viewer_only",
      message: "viewer only",
      detail: "task_running",
    })
    const onDelegateViewerOnly = vi.fn()
    try {
      const { result } = renderHook(() =>
        useConnectionLifecycle({
          contextKey: "tab-cancel",
          agentType: "claude_code",
          isActive: true,
          autoConnectAllowed: true,
          onDelegateViewerOnly,
        })
      )

      act(() => {
        result.current.handleCancel()
      })

      await waitFor(() => expect(onDelegateViewerOnly).toHaveBeenCalledTimes(1))
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })
})
