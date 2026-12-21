import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { DelegatedSubThread } from "./delegated-sub-thread"
import enMessages from "@/i18n/messages/en.json"
import arMessages from "@/i18n/messages/ar.json"
import type { DelegationBinding } from "@/contexts/delegation-context"
import { delegationRunSnapshotCache } from "@/lib/delegation-run-snapshot"
import { getActiveBackendCacheKey } from "@/lib/transport"
import type { DelegationRunSnapshot } from "@/lib/types"

type OpenDelegatedChildSession =
  typeof import("@/lib/open-delegated-child-session").openDelegatedChildSession

vi.mock("@/hooks/use-delegated-sub-session", () => ({
  useDelegatedSubSession: vi.fn(),
}))

// The slim card is a status + navigation affordance: it reads `binding` from
// the delegation hook and the child's live `pendingPermission` from the
// connections store (to badge "awaiting approval"). It renders no body and
// answers no permission inline — so those are the only contexts to stub.
let mockChildConnection: unknown = undefined

vi.mock("@/contexts/acp-connections-context", async () => {
  const actual = await vi.importActual<
    typeof import("@/contexts/acp-connections-context")
  >("@/contexts/acp-connections-context")
  return {
    ...actual,
    useConnectionStore: () => ({
      subscribeKey: () => () => {},
      getConnection: () => mockChildConnection,
      getConnectPending: () => undefined,
      getActiveKey: () => null,
      subscribeActiveKey: () => () => {},
    }),
  }
})

// Open path goes through openDelegatedChildSession (main tab). Stub the helper
// so card tests stay unit-scoped.
const { openDelegatedChildSession } = vi.hoisted(() => ({
  openDelegatedChildSession: vi.fn<OpenDelegatedChildSession>(async () => true),
}))
vi.mock("@/lib/open-delegated-child-session", () => ({
  openDelegatedChildSession,
}))

const { useDelegatedSubSession } =
  await import("@/hooks/use-delegated-sub-session")
const mockedHook = vi.mocked(useDelegatedSubSession)

function renderWithIntl(ui: React.ReactElement) {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      {ui}
    </NextIntlClientProvider>
  )
}

function bindingOf(overrides: Partial<DelegationBinding>): DelegationBinding {
  return {
    parentConnectionId: "p1",
    parentToolUseId: "pt-1",
    childConnectionId: "c1",
    childConversationId: 99,
    agentType: "codex",
    status: "running",
    task: null,
    taskId: "task-1",
    assistantId: null,
    assistantName: null,
    botUid: null,
    startedAt: "2026-07-19T00:00:00.000Z",
    runtimeStats: {
      started_at: "2026-07-19T00:00:00.000Z",
      tool_call_count: 0,
      edit_tool_call_count: 0,
      touched_files: [],
      touched_files_truncated: false,
      line_counts_complete: false,
    },
    ...overrides,
  }
}

function snapshotWithAnchor(anchor: string): DelegationRunSnapshot {
  return {
    task_id: "run-1",
    root_task_id: "run-1",
    previous_task_id: null,
    generation: 1,
    parent_tool_use_id: "pt-1",
    child_conversation_id: 99,
    agent_type: "codex",
    profile_id: null,
    task_preview: "Focus the selected run",
    status: "completed",
    error_code: null,
    started_at: "2026-07-21T10:00:00.000Z",
    finished_at: "2026-07-21T10:01:00.000Z",
    runtime_stats: null,
    card_summary: null,
    child_turn_anchor: anchor,
    replaced_task_id: null,
    replacement_reason: null,
  }
}

/** A child ConnectionState carrying an optional pending permission. */
function childConnWith(pendingPermission: unknown) {
  return {
    connectionId: "c1",
    contextKey: "c1",
    agentType: "codex",
    workingDir: null,
    status: "connected",
    promptCapabilities: { image: false, audio: false, embedded_context: false },
    supportsFork: false,
    selectorsReady: true,
    sessionId: null,
    modes: null,
    configOptions: null,
    availableCommands: null,
    usage: null,
    liveMessage: null,
    pendingPermission,
    pendingQuestion: null,
    pendingAskQuestion: null,
    pendingPlanApproval: null,
    claudeApiRetry: null,
    error: null,
    loadError: null,
    loadErrorCode: null,
    lastAppliedSeq: 0,
    isDelegationChild: true,
    parentToolUseId: "pt-1",
    parentConnectionId: "p1",
  }
}

describe("DelegatedSubThread", () => {
  beforeEach(() => {
    mockChildConnection = undefined
    delegationRunSnapshotCache.reset()
    openDelegatedChildSession.mockClear()
    mockedHook.mockReturnValue({
      binding: undefined,
      detail: null,
      loading: false,
      error: null,
    })
  })

  it("renders nothing when there's no binding and no parseable input", () => {
    const { container } = renderWithIntl(
      <DelegatedSubThread parentToolUseId="pt-1" />
    )
    expect(container.firstChild).toBeNull()
  })

  it("renders agent label + running badge when delegation is in-flight", () => {
    mockedHook.mockReturnValue({
      binding: bindingOf({ status: "running" }),
      detail: null,
      loading: false,
      error: null,
    })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" />)
    expect(screen.getAllByText("Codex").length).toBeGreaterThan(0)
    expect(screen.getByText("running")).toBeInTheDocument()
  })

  it("renders a validated terminal review summary without duplicating child output", () => {
    const summary = {
      kind: "review" as const,
      verdict: "approve_with_minors" as const,
      critical: 0,
      important: 1,
      minor: 2,
      summary: "One important finding remains.",
    }
    const completed = bindingOf({ status: "ok" }) as DelegationBinding & {
      cardSummary?: unknown
    }
    completed.cardSummary = summary
    mockedHook.mockReturnValue({
      binding: completed,
      detail: null,
      loading: false,
      error: null,
    })

    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" />)

    const rendered = screen.getByTestId("delegation-run-summary")
    expect(rendered).toHaveTextContent("Critical")
    expect(rendered).toHaveTextContent("One important finding remains.")
    expect(rendered.querySelector(".sm\\:flex-row")).not.toBeNull()
  })

  it("keeps the summary layout usable in an RTL locale", () => {
    const completed = bindingOf({ status: "ok" }) as DelegationBinding & {
      cardSummary?: unknown
    }
    completed.cardSummary = {
      kind: "implementation",
      phase: "fix",
      status: "done_with_concerns",
      summary: "تم إصلاح المشكلة مع ملاحظة واحدة.",
      concerns: ["تحقق من النشر"],
    }
    mockedHook.mockReturnValue({
      binding: completed,
      detail: null,
      loading: false,
      error: null,
    })

    render(
      <NextIntlClientProvider locale="ar" messages={arMessages}>
        <div dir="rtl">
          <DelegatedSubThread parentToolUseId="pt-1" />
        </div>
      </NextIntlClientProvider>
    )

    const rendered = screen.getByTestId("delegation-run-summary")
    expect(rendered).toHaveAttribute("dir", "auto")
    expect(rendered).toHaveClass("min-w-0")
  })

  it.each([
    ["active", "Active"],
    ["waiting_input", "Waiting for input"],
    ["stalled", "No recent agent activity"],
  ] as const)(
    "renders live binding running/%s with the same distinct badge as status reports",
    (observation, label) => {
      mockedHook.mockReturnValue({
        binding: bindingOf({ status: "running", observation }),
        detail: null,
        loading: false,
        error: null,
      })
      renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" />)
      expect(screen.getByText(label)).toBeInTheDocument()
      // Lifecycle stays non-terminal: open-conversation remains available.
      expect(
        screen.getByRole("button", { name: "Open conversation" })
      ).toBeInTheDocument()
      if (observation === "stalled") {
        expect(screen.getByTestId("delegated-sub-thread")).not.toHaveClass(
          "bg-destructive/5"
        )
      }
    }
  )

  it("renders the task line directly from input even without a binding", () => {
    const input = JSON.stringify({
      agent_type: "codex",
      task: "summarize the failing tests",
    })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" input={input} />)
    expect(screen.getByText("summarize the failing tests")).toBeInTheDocument()
    expect(screen.getAllByText("Codex").length).toBeGreaterThan(0)
  })

  it("labels the card from the live binding when the input is empty (Cursor)", () => {
    // Cursor announces the MCP call with raw_input "{}" and never re-sends
    // the arguments — the binding's task/taskId (from delegation_started) are
    // the live card's only label source.
    mockedHook.mockReturnValue({
      binding: bindingOf({
        agentType: "claude_code",
        task: "执行 pnpm build",
        taskId: "task-uuid-42",
      }),
      detail: null,
      loading: false,
      error: null,
    })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" input="{}" />)
    expect(screen.getByText("执行 pnpm build")).toBeInTheDocument()
    expect(screen.getByText("#task-uui")).toBeInTheDocument()
  })

  it("renders from broker meta alone (persisted Cursor shape after refresh)", () => {
    // Persisted transcript: raw_input "{}", live binding gone. The
    // broker-stamped meta must be sufficient to render the delegate card with
    // its label and the open-conversation affordance.
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="pt-1"
        input="{}"
        meta={{
          "codeg.delegation": {
            status: "completed",
            child_conversation_id: 321,
            task_preview: "执行 pnpm build",
            task_id: "task-uuid-9",
          },
        }}
      />
    )
    expect(screen.getByText("执行 pnpm build")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Open conversation" }))
    expect(openDelegatedChildSession).toHaveBeenCalledWith(
      expect.objectContaining({
        childConversationId: 321,
      })
    )
    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()
  })

  it("shows the 'starting' badge (not 'running') and no button before the child binds", () => {
    const input = JSON.stringify({ agent_type: "codex", task: "set things up" })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" input={input} />)
    expect(screen.getByText("starting")).toBeInTheDocument()
    expect(screen.queryByText("running")).not.toBeInTheDocument()
    // No child conversation yet → no "Open conversation" button (and the card
    // has no expand toggle at all under the slim design).
    expect(screen.queryByRole("button")).not.toBeInTheDocument()
    expect(screen.getByText("set things up")).toBeInTheDocument()
  })

  it("opens the child conversation tab when open-conversation is clicked", async () => {
    openDelegatedChildSession.mockClear()
    mockedHook.mockReturnValue({
      binding: bindingOf({ status: "running" }),
      detail: null,
      loading: false,
      error: null,
    })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" />)
    fireEvent.click(screen.getByRole("button", { name: "Open conversation" }))
    expect(openDelegatedChildSession).toHaveBeenCalledWith(
      expect.objectContaining({
        childConversationId: 99,
        agentType: "codex",
      })
    )
    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()
  })

  it("opens the selected durable run in the child conversation tab", () => {
    const parentConversationId = 10
    delegationRunSnapshotCache.install(
      `${getActiveBackendCacheKey()}\0${parentConversationId}\0run-1`,
      snapshotWithAnchor("turn-42")
    )
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="pt-1"
        parentConversationId={parentConversationId}
        meta={{
          "codeg.delegation": {
            status: "completed",
            task_id: "run-1",
            child_conversation_id: 99,
          },
        }}
      />
    )

    fireEvent.click(screen.getByRole("button", { name: "Open conversation" }))
    expect(openDelegatedChildSession).toHaveBeenCalledWith(
      expect.objectContaining({
        childConversationId: 99,
        agentType: "codex",
        title: "Focus the selected run",
      })
    )
    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()
  })

  it("hides the open-conversation button when the child id is unknown", () => {
    const input = JSON.stringify({
      agent_type: "codex",
      task: "no child id available",
    })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" input={input} />)
    expect(
      screen.queryByRole("button", { name: "Open conversation" })
    ).not.toBeInTheDocument()
  })

  it("recovers the open-conversation link from the broker output (synthetic fallback)", () => {
    // Synthetic-fallback case: the broker minted a `delegation-*` tool_use_id,
    // so no binding/meta — but the tool output carries `child_conversation_id`.
    const input = JSON.stringify({ agent_type: "codex", task: "run the audit" })
    const output = JSON.stringify({
      kind: "ok",
      text: "Audit complete.",
      child_conversation_id: 1234,
    })
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="delegation-abc"
        input={input}
        output={output}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Open conversation" }))
    expect(openDelegatedChildSession).toHaveBeenCalledWith(
      expect.objectContaining({
        childConversationId: 1234,
        agentType: "codex",
      })
    )
    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()
  })

  it("recovers the open-conversation link from a wrapped MCP CallToolResult output", () => {
    const input = JSON.stringify({ agent_type: "codex", task: "ship it" })
    const structured = {
      kind: "ok",
      text: "Shipped.",
      child_conversation_id: 4321,
      turn_count: 1,
    }
    const output = JSON.stringify({
      content: [{ type: "text", text: structured.text }],
      isError: false,
      structuredContent: structured,
    })
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="delegation-xyz"
        input={input}
        output={output}
        state="output-available"
      />
    )
    fireEvent.click(screen.getByRole("button", { name: "Open conversation" }))
    expect(openDelegatedChildSession).toHaveBeenCalledWith(
      expect.objectContaining({
        childConversationId: 4321,
        agentType: "codex",
      })
    )
    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()
  })

  it("shows the error badge with the localized code", () => {
    mockedHook.mockReturnValue({
      binding: bindingOf({ status: "err", errorCode: "timeout" }),
      detail: null,
      loading: false,
      error: null,
    })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" />)
    expect(screen.getByText("timeout")).toBeInTheDocument()
  })

  it("renders correlation failure from tool input + error without a run snapshot", () => {
    const correlationId = "corr-never-show-on-card-9f3a"
    const input = JSON.stringify({
      agent_type: "codex",
      task: "continue the stalled work",
      correlation_id: correlationId,
    })
    const output = JSON.stringify({
      content: [
        {
          type: "text",
          text: "Parent tool call could not be correlated. The target child was not evaluated. This is not unresumable. Do not create a replacement.",
        },
      ],
      isError: true,
      structuredContent: {
        status: "failed",
        error_code: "delegation_correlation_missing",
        message:
          "Parent tool call could not be correlated. The target child was not evaluated. This is not unresumable. Do not create a replacement.",
      },
    })
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="pt-corr-fail"
        input={input}
        output={output}
        state="output-error"
      />
    )
    const card = screen.getByTestId("delegated-sub-thread")
    expect(card).toBeInTheDocument()
    expect(screen.getByText("continue the stalled work")).toBeInTheDocument()
    expect(screen.getByText("correlation missing")).toBeInTheDocument()
    // Localized correlation label — not spawn-failed or a generic unresumable badge.
    expect(screen.queryByText("spawn failed")).not.toBeInTheDocument()
    expect(screen.queryByText(/unresumable/i)).not.toBeInTheDocument()
    // Transport token must never appear in card text.
    expect(card.textContent).not.toContain(correlationId)
    expect(card.textContent).not.toContain("correlation_id")
    // No child binding / snapshot → no open affordance.
    expect(
      screen.queryByRole("button", { name: "Open conversation" })
    ).not.toBeInTheDocument()
  })

  it.each([
    ["delegation_correlation_timeout", "correlation timeout"],
    ["delegation_correlation_ambiguous", "correlation ambiguous"],
    ["delegation_correlation_conflict", "correlation conflict"],
    ["provisional_admission_rejected", "admission rejected"],
    ["provisional_terminalization_failed", "terminalization failed"],
    ["provisional_cleanup_failed", "cleanup failed"],
  ] as const)(
    "localizes error code %s on the failed card badge",
    (errorCode, label) => {
      mockedHook.mockReturnValue({
        binding: bindingOf({
          parentToolUseId: `pt-${errorCode}`,
          status: "err",
          errorCode,
        }),
        detail: null,
        loading: false,
        error: null,
      })
      renderWithIntl(
        <DelegatedSubThread
          parentToolUseId={`pt-${errorCode}`}
          input={JSON.stringify({
            agent_type: "codex",
            task: "task for " + errorCode,
            correlation_id: "corr-hidden",
          })}
        />
      )
      expect(screen.getByText(label)).toBeInTheDocument()
      expect(screen.queryByText("spawn failed")).not.toBeInTheDocument()
      expect(
        screen.getByTestId("delegated-sub-thread").textContent
      ).not.toContain("corr-hidden")
    }
  )

  it("keeps independent T1/T2 cards with separate status and generation display", () => {
    const parentConversationId = 42
    delegationRunSnapshotCache.install(
      `${getActiveBackendCacheKey()}\0${parentConversationId}\0run-t1`,
      {
        ...snapshotWithAnchor("turn-t1"),
        task_id: "run-t1",
        root_task_id: "run-t1",
        generation: 1,
        status: "completed",
        task_preview: "first run task",
        runtime_stats: {
          started_at: "2026-07-21T10:00:00.000Z",
          finished_at: "2026-07-21T10:01:00.000Z",
          tool_call_count: 2,
          edit_tool_call_count: 0,
          touched_files: [],
          touched_files_truncated: false,
          line_counts_complete: false,
        },
      }
    )
    delegationRunSnapshotCache.install(
      `${getActiveBackendCacheKey()}\0${parentConversationId}\0run-t2`,
      {
        ...snapshotWithAnchor("turn-t2"),
        task_id: "run-t2",
        root_task_id: "run-t1",
        previous_task_id: "run-t1",
        generation: 2,
        status: "failed",
        error_code: "send_failed",
        task_preview: "second run task",
        runtime_stats: {
          started_at: "2026-07-21T10:02:00.000Z",
          finished_at: "2026-07-21T10:03:00.000Z",
          tool_call_count: 5,
          edit_tool_call_count: 1,
          touched_files: [],
          touched_files_truncated: false,
          line_counts_complete: false,
        },
      }
    )

    const { unmount } = renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="pt-t1"
        parentConversationId={parentConversationId}
        meta={{
          "codeg.delegation": {
            status: "completed",
            task_id: "run-t1",
            child_conversation_id: 99,
            task_preview: "first run task",
          },
        }}
      />
    )
    expect(screen.getByText("first run task")).toBeInTheDocument()
    expect(screen.getByText("Round 1")).toBeInTheDocument()
    expect(screen.getByText("done")).toBeInTheDocument()
    unmount()

    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="pt-t2"
        parentConversationId={parentConversationId}
        meta={{
          "codeg.delegation": {
            status: "failed",
            task_id: "run-t2",
            child_conversation_id: 99,
            task_preview: "second run task",
            error_code: "send_failed",
          },
        }}
      />
    )
    expect(screen.getByText("second run task")).toBeInTheDocument()
    expect(screen.getByText("Round 2")).toBeInTheDocument()
    expect(screen.getByText("send failed")).toBeInTheDocument()
    // T2 must not show T1's completed badge.
    expect(screen.queryByText("done")).not.toBeInTheDocument()
  })

  it("never renders the child's result text inline — only the badge + open-conversation button", () => {
    // The card is navigation-only: even a terminal `ok` binding with result
    // text in the output must NOT surface that text on the card. The user
    // reads it via "Open conversation".
    mockedHook.mockReturnValue({
      binding: bindingOf({ status: "ok" }),
      detail: null,
      loading: false,
      error: null,
    })
    const output = JSON.stringify({
      kind: "ok",
      text: "All good, the build passed.",
      child_conversation_id: 99,
    })
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="pt-1"
        output={output}
        state="output-available"
      />
    )
    expect(screen.getByText("done")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Open conversation" }))
    expect(
      screen.queryByText(/All good, the build passed\./)
    ).not.toBeInTheDocument()
  })

  it("badges 'awaiting approval' when the child has a pending permission (answered in the dialog, not inline)", () => {
    mockedHook.mockReturnValue({
      binding: bindingOf({ status: "running" }),
      detail: null,
      loading: false,
      error: null,
    })
    mockChildConnection = childConnWith({
      request_id: "req-9",
      tool_call: { title: "Run bash", kind: "execute" },
      options: [{ id: "approve", label: "Approve", kind: "allow_once" }],
    })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" />)
    // The waiting cue overrides the running badge.
    expect(screen.getByText("awaiting approval")).toBeInTheDocument()
    expect(screen.queryByText("running")).not.toBeInTheDocument()
    // No inline permission UI on the card — it lives in the dialog.
    expect(screen.queryByTestId("permission-dialog")).not.toBeInTheDocument()
    // The open-conversation button is still the way in.
    expect(
      screen.getByRole("button", { name: "Open conversation" })
    ).toBeInTheDocument()
  })

  it.each<{ shape: string; input: string; expectedTask: string }>([
    {
      shape: "{name, arguments}",
      input: JSON.stringify({
        name: "delegate_to_agent",
        arguments: { agent_type: "codex", task: "wrapped via arguments" },
      }),
      expectedTask: "wrapped via arguments",
    },
    {
      shape: "{params: {input: {...}}}",
      input: JSON.stringify({
        params: {
          input: { agent_type: "codex", task: "wrapped via params.input" },
        },
      }),
      expectedTask: "wrapped via params.input",
    },
    {
      shape: "{_meta, agent_type, task}",
      input: JSON.stringify({
        _meta: { claudeCode: { toolName: "delegate_to_agent" } },
        agent_type: "codex",
        task: "direct fields next to _meta",
      }),
      expectedTask: "direct fields next to _meta",
    },
    {
      shape: "double-encoded JSON string",
      input: JSON.stringify(
        JSON.stringify({ agent_type: "codex", task: "double-encoded task" })
      ),
      expectedTask: "double-encoded task",
    },
  ])(
    "extracts the task line out of the $shape wrapper",
    ({ input, expectedTask }) => {
      renderWithIntl(
        <DelegatedSubThread parentToolUseId="pt-1" input={input} />
      )
      expect(screen.getByText(expectedTask)).toBeInTheDocument()
    }
  )

  it("shows runtime ops, attention, and expands files without opening the dialog", () => {
    mockedHook.mockReturnValue({
      binding: bindingOf({
        status: "running",
        attentionRequest: {
          request_id: "req-1",
          task_id: "task-1",
          message: "Choose A or B",
          created_at: "2026-07-19T00:01:00.000Z",
        },
        runtimeStats: {
          started_at: "2026-07-19T00:00:00.000Z",
          tool_call_count: 5,
          edit_tool_call_count: 1,
          touched_files: [
            {
              path: "src/card.ts",
              outside_workspace: false,
              additions: 2,
              deletions: 0,
            },
            {
              path: "/tmp/out.log",
              outside_workspace: true,
            },
          ],
          touched_files_truncated: true,
          line_counts_complete: true,
          additions: 2,
          deletions: 0,
        },
      }),
      detail: null,
      loading: false,
      error: null,
    })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" />)

    expect(screen.getByTestId("delegation-attention-badge")).toHaveTextContent(
      "Waiting for parent decision"
    )
    expect(screen.getByTestId("delegation-operational")).toHaveTextContent(
      "5 tool uses"
    )
    // Truncated path list uses the "N+ files" form (not exact "N files").
    expect(screen.getByTestId("delegation-operational")).toHaveTextContent(
      "2+ files"
    )

    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("delegation-files-toggle"))
    expect(screen.getByTestId("delegation-files-panel")).toHaveTextContent(
      "src/card.ts"
    )
    expect(
      screen.getByTestId("delegation-outside-workspace")
    ).toHaveTextContent("Outside workspace")
    // Expand must not open the child conversation tab.
    expect(openDelegatedChildSession).not.toHaveBeenCalled()
    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()
  })

  it("renders one sticky work-unit card with stats aggregated across runs", () => {
    const stats = (startedAt: string, toolCallCount: number) => ({
      started_at: startedAt,
      tool_call_count: toolCallCount,
      edit_tool_call_count: 0,
      touched_files: [],
      touched_files_truncated: false,
      line_counts_complete: false,
    })
    const firstStartedAt = "2026-07-27T00:00:00.000Z"
    const secondStartedAt = "2026-07-27T00:05:00.000Z"
    const workUnitSources = [
      {
        parentToolUseId: "pt-1",
        parentConversationId: 10,
        input: JSON.stringify({
          agent_type: "codex",
          task: "First run",
          work_unit_key: "unit-a",
        }),
        meta: {
          "codeg.delegation": {
            status: "completed",
            task_id: "run-1",
            child_conversation_id: 99,
            started_at: firstStartedAt,
            finished_at: secondStartedAt,
            runtime_stats: {
              ...stats(firstStartedAt, 5),
              finished_at: secondStartedAt,
            },
          },
        },
      },
      {
        parentToolUseId: "pt-2",
        parentConversationId: 10,
        input: JSON.stringify({
          agent_type: "codex",
          task: "Continued run",
          work_unit_key: "unit-a",
        }),
        meta: {
          "codeg.delegation": {
            status: "running",
            task_id: "run-2",
            child_conversation_id: 99,
            started_at: secondStartedAt,
            runtime_stats: stats(secondStartedAt, 2),
          },
        },
      },
    ]
    const latest = workUnitSources[1]

    renderWithIntl(
      <DelegatedSubThread
        {...latest}
        workUnitKey="unit-a"
        workUnitSources={workUnitSources}
      />
    )

    expect(screen.getAllByTestId("delegated-sub-thread")).toHaveLength(1)
    expect(screen.getByTestId("delegated-sub-thread")).toHaveAttribute(
      "data-work-unit-key",
      "unit-a"
    )
    expect(screen.getByTestId("delegation-operational")).toHaveTextContent(
      "Streaming |"
    )
    expect(screen.getByTestId("delegation-operational")).toHaveTextContent(
      "7 tool uses"
    )
  })

  it("does not show a files toggle when only edit-call counts exist (no paths)", () => {
    mockedHook.mockReturnValue({
      binding: bindingOf({
        status: "running",
        runtimeStats: {
          started_at: "2026-07-19T00:00:00.000Z",
          tool_call_count: 3,
          edit_tool_call_count: 2,
          touched_files: [],
          touched_files_truncated: false,
          line_counts_complete: false,
        },
      }),
      detail: null,
      loading: false,
      error: null,
    })
    renderWithIntl(<DelegatedSubThread parentToolUseId="pt-1" />)
    expect(screen.getByTestId("delegation-operational")).toHaveTextContent(
      "2 edit calls"
    )
    expect(
      screen.queryByTestId("delegation-files-toggle")
    ).not.toBeInTheDocument()
  })
})

// Async delegation: the parent `delegate_to_agent` output is a *running ack*
// (the result arrives later). The badge must read "running", never a premature
// "done", and the child id must still drive "Open conversation".
describe("DelegatedSubThread (async ack semantics)", () => {
  beforeEach(() => {
    mockChildConnection = undefined
    openDelegatedChildSession.mockClear()
    mockedHook.mockReturnValue({
      binding: undefined,
      detail: null,
      loading: false,
      error: null,
    })
  })

  const ackOutput = JSON.stringify({
    content: [{ type: "text", text: "Delegated; running in background" }],
    isError: false,
    structuredContent: {
      task_id: "t1",
      status: "running",
      child_conversation_id: 99,
    },
  })

  it("a running ack with no binding/meta shows 'running', never a premature 'done'", () => {
    const input = JSON.stringify({ agent_type: "codex", task: "do x" })
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="pt-1"
        input={input}
        output={ackOutput}
        state="output-available"
      />
    )
    expect(screen.getByText("running")).toBeInTheDocument()
    expect(screen.queryByText("done")).not.toBeInTheDocument()
  })

  it("recognizes a running ack inlined in content[0].text with no structuredContent", () => {
    const report = JSON.stringify({
      task_id: "t1",
      status: "running",
      child_conversation_id: 4242,
    })
    const output = JSON.stringify({
      content: [{ type: "text", text: report }],
      isError: false,
    })
    const input = JSON.stringify({ agent_type: "codex", task: "do x" })
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="delegation-inline"
        input={input}
        output={output}
        state="output-available"
      />
    )
    expect(screen.getByText("running")).toBeInTheDocument()
    expect(screen.queryByText("done")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Open conversation" }))
    expect(openDelegatedChildSession).toHaveBeenCalledWith(
      expect.objectContaining({
        childConversationId: 4242,
        agentType: "codex",
      })
    )
    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()
  })

  it("surfaces the broker task_id (short form) after the agent name from the structured ack", () => {
    const input = JSON.stringify({ agent_type: "codex", task: "do x" })
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="pt-1"
        input={input}
        output={ackOutput}
        state="output-available"
      />
    )
    // structuredContent.task_id = "t1" → "#t1" (slice(0,8) of a short id).
    expect(screen.getByText("#t1")).toBeInTheDocument()
  })

  it("recovers the task_id from the live ack message text (task_id=<id>)", () => {
    const input = JSON.stringify({ agent_type: "codex", task: "do x" })
    // Live wire: only the CallToolResult content text is forwarded.
    const output =
      "Delegated; the sub-agent is running in the background. " +
      "task_id=abcdef12-3456-7890. Call get_delegation_status with this id in " +
      "the task_ids array."
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="pt-1"
        input={input}
        output={output}
        state="output-available"
      />
    )
    expect(screen.getByText("#abcdef12")).toBeInTheDocument()
  })

  it("recognizes a Codex-wrapped running ack in content[0].text (Wall time prefix, no structuredContent)", () => {
    const report = JSON.stringify({
      status: "running",
      child_conversation_id: 909,
    })
    const wrapped = `Wall time: 1 seconds\nOutput:\n${report}_`
    const output = JSON.stringify({
      content: [{ type: "text", text: wrapped }],
      isError: false,
    })
    const input = JSON.stringify({ agent_type: "codex", task: "do x" })
    renderWithIntl(
      <DelegatedSubThread
        parentToolUseId="delegation-codex"
        input={input}
        output={output}
        state="output-available"
      />
    )
    expect(screen.getByText("running")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Open conversation" }))
    expect(openDelegatedChildSession).toHaveBeenCalledWith(
      expect.objectContaining({
        childConversationId: 909,
        agentType: "codex",
      })
    )
    expect(
      screen.queryByTestId("sub-agent-session-dialog")
    ).not.toBeInTheDocument()
  })
})
