import { describe, expect, it } from "vitest"

import { parseStatusReports } from "@/lib/delegation-status"
import { denormalizeSnapshot } from "@/lib/snapshot-denormalize"
import type { LiveSessionSnapshot, ToolCallState } from "@/lib/types"

function baseSnapshot(
  overrides: Partial<LiveSessionSnapshot> = {}
): LiveSessionSnapshot {
  return {
    connection_id: "conn-1",
    conversation_id: null,
    folder_id: null,
    status: "connected",
    external_id: null,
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
    selectors_ready: false,
    event_seq: 0,
    ...overrides,
  }
}

describe("denormalizeSnapshot — active_delegations", () => {
  it("carries active_delegations through to the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        active_delegations: [
          {
            parent_tool_use_id: "pt-1",
            child_connection_id: "c1",
            child_conversation_id: 9,
            agent_type: "codex",
            task_id: "task-1",
            started_at: "2026-07-19T00:00:00.000Z",
            runtime_stats: {
              started_at: "2026-07-19T00:00:00.000Z",
              tool_call_count: 0,
              edit_tool_call_count: 0,
              touched_files: [],
              touched_files_truncated: false,
              line_counts_complete: false,
            },
          },
        ],
      })
    )
    expect(patch.activeDelegations).toHaveLength(1)
    expect(patch.activeDelegations[0].parent_tool_use_id).toBe("pt-1")
    expect(patch.activeDelegations[0].child_conversation_id).toBe(9)
  })

  it("defaults activeDelegations to [] when the field is absent (older server payload)", () => {
    const snap = baseSnapshot()
    // Older server payloads omit the field entirely.
    delete (snap as { active_delegations?: unknown }).active_delegations
    const patch = denormalizeSnapshot(snap)
    expect(patch.activeDelegations).toEqual([])
  })

  // Every running delegation, card or not: the parent's busy signal.
  it("carries delegated_children, defaulting to [] when absent", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ delegated_children: ["c1", "c2"] }))
        .delegatedChildren
    ).toEqual(["c1", "c2"])
    expect(denormalizeSnapshot(baseSnapshot()).delegatedChildren).toEqual([])
  })
})

describe("denormalizeSnapshot — usage report", () => {
  it("carries the report the session's own login draws on", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ usage_report_id: "claude:work" }))
        .usageReportId
    ).toBe("claude:work")
  })

  it("is null when the server omitted it (no binding, or an older server)", () => {
    expect(denormalizeSnapshot(baseSnapshot()).usageReportId).toBeNull()
  })
})

describe("denormalizeSnapshot — hasPrompted", () => {
  it("is false for a connection no prompt has linked yet", () => {
    // A new conversation's draft, or a reopened one before its first prompt:
    // the backend binds `conversation_id` at the first prompt, not at connect.
    expect(denormalizeSnapshot(baseSnapshot()).hasPrompted).toBe(false)
  })

  it("is true once a prompt has linked the connection to its row", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ conversation_id: 42 })).hasPrompted
    ).toBe(true)
  })

  it("is true mid-turn, linked or not", () => {
    expect(
      denormalizeSnapshot(baseSnapshot({ status: "prompting" })).hasPrompted
    ).toBe(true)
  })
})

describe("denormalizeSnapshot — shared session", () => {
  it("denormalizes a complete shared-session projection", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        shared_session: {
          generation: 3,
          phase: { phase: "ready" },
          queue: [
            {
              queue_item_id: "q2",
              enqueue_seq: 2,
              client_message_id: "m2",
              visible_text: "later",
              visible_text_truncated: false,
              attachment_count: 0,
              submitted_at: "2026-08-16T00:00:00Z",
              state: "queued",
            },
          ],
          active_turn: {
            turn_id: "turn-1",
            queue_item_id: "q1",
            enqueue_seq: 1,
            client_message_id: "m1",
            stop_requested: false,
          },
          lease_expires_at: "2026-08-16T00:01:30Z",
        },
      })
    )
    expect(patch.sharedSession?.generation).toBe(3)
    expect(patch.sharedSession?.queue.map((item) => item.enqueueSeq)).toEqual([
      2,
    ])
    expect(patch.sharedSession?.activeTurn?.turnId).toBe("turn-1")
  })
})

describe("denormalizeSnapshot — session config filter", () => {
  it("strips host-hidden options such as Codex fast-mode", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        config_options: [
          {
            id: "model",
            name: "Model",
            kind: {
              type: "select",
              current_value: "m",
              options: [{ value: "m", name: "M" }],
              groups: [],
            },
          },
          {
            id: "fast-mode",
            name: "Fast mode",
            kind: {
              type: "select",
              current_value: "off",
              options: [
                { value: "off", name: "Off" },
                { value: "on", name: "On" },
              ],
              groups: [],
            },
          },
        ],
      })
    )
    expect(patch.configOptions?.map((o) => o.id)).toEqual(["model"])
  })
})

describe("denormalizeSnapshot — subagent attribution on live blocks", () => {
  it("forwards parent_tool_use_id onto text/thinking, absent field stays undefined", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: {
          id: "lm-1",
          role: "assistant",
          started_at: "2026-07-28T00:00:00Z",
          content: [
            { kind: "text", text: "main" },
            { kind: "text", text: "sub", parent_tool_use_id: "toolu_p" },
            {
              kind: "thinking",
              text: "sub think",
              parent_tool_use_id: "toolu_p",
            },
          ],
        },
      })
    )
    const content = patch.liveMessage?.content ?? []
    expect(content).toHaveLength(3)
    expect(content[0]).toMatchObject({ type: "text", text: "main" })
    expect(
      content[0]?.type === "text" ? content[0].parentToolUseId : "SET"
    ).toBeUndefined()
    expect(content[1]).toMatchObject({
      type: "text",
      text: "sub",
      parentToolUseId: "toolu_p",
    })
    expect(content[2]).toMatchObject({
      type: "thinking",
      text: "sub think",
      parentToolUseId: "toolu_p",
    })
  })
})

describe("denormalizeSnapshot — config staleness", () => {
  it("carries config_stale / config_stale_kind into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({ config_stale: true, config_stale_kind: "model_provider" })
    )
    expect(patch.configStale).toBe(true)
    expect(patch.configStaleKind).toBe("model_provider")
  })

  it("defaults to not-stale when the fields are absent (older server payload)", () => {
    const snap = baseSnapshot()
    delete (snap as { config_stale?: unknown }).config_stale
    delete (snap as { config_stale_kind?: unknown }).config_stale_kind
    const patch = denormalizeSnapshot(snap)
    expect(patch.configStale).toBe(false)
    expect(patch.configStaleKind).toBeNull()
  })
})

describe("denormalizeSnapshot — failed turn", () => {
  // A snapshot taken between the turn's terminal failure and `TurnComplete`
  // (an attach, a reconnect) closes the turn on the same failure line the
  // watching clients drew from the event.
  it("hydrates the failure line the backend kept, as the agent's words", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: {
          id: "lm-1",
          role: "assistant",
          started_at: "2026-11-24T00:00:00Z",
          content: [{ kind: "text", text: "Let me look." }],
          turn_error: "Not eligible.",
        },
      })
    )
    expect(patch.liveMessage?.content).toEqual([
      { type: "text", text: "Let me look.", parentToolUseId: undefined },
      { type: "turn_error", message: "Not eligible.", fromAgent: true },
    ])
  })
})

describe("denormalizeSnapshot — live message between turns", () => {
  const outOfTurn = {
    id: "lm-bg",
    role: "assistant" as const,
    started_at: "2026-12-08T00:18:36Z",
    content: [{ kind: "text" as const, text: "The tests passed." }],
  }

  // What Claude Code streams in a turn it opened on its own (a background
  // task's result) reaches the backend's live message while the connection
  // reads `connected`. Hydrated, a read-only viewer took it for the reply of
  // the round in progress and showed only those steps.
  it("drops what the agent streamed out of turn", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({ status: "connected", live_message: outOfTurn })
    )
    expect(patch.liveMessage).toBeNull()
  })

  it("keeps the reply of a turn in flight", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({ status: "prompting", live_message: outOfTurn })
    )
    expect(patch.liveMessage?.content).toEqual([
      { type: "text", text: "The tests passed.", parentToolUseId: undefined },
    ])
  })
})

describe("denormalizeSnapshot — tool call raw output", () => {
  function snapshotWithOutput(
    output: ToolCallState["output"]
  ): LiveSessionSnapshot {
    return baseSnapshot({
      status: "prompting",
      live_message: {
        id: "lm-1",
        role: "assistant",
        started_at: "2026-08-19T00:00:00Z",
        content: [{ kind: "tool_call_ref", tool_call_id: "tc-1" }],
      },
      active_tool_calls: [
        {
          id: "tc-1",
          kind: "other",
          label: "get_delegation_status",
          status: "completed",
          input: null,
          output,
          content: null,
          locations: null,
          meta: null,
        },
      ],
    })
  }

  function hydratedToolInfo(output: ToolCallState["output"]) {
    const block = denormalizeSnapshot(snapshotWithOutput(output)).liveMessage
      ?.content[0]
    if (block?.type !== "tool_call") throw new Error("expected a tool_call")
    return block.info
  }

  // The bug: `JSON.stringify(tc.output)` shipped the backend's tagged enum as
  // the "raw output", so a delegation poll hydrated from a snapshot painted
  // `{"kind":"json","value":{"tasks":[…]}}` into the card instead of its rows.
  it("hydrates a json output as the payload text, not the {kind,value} envelope", () => {
    const info = hydratedToolInfo({
      kind: "json",
      value: {
        tasks: [
          {
            task_id: "48464f33-2df2-4b9f-9eba-9134a9cafbd9",
            status: "running",
            agent_type: "codex",
            message: "Running.",
          },
        ],
      },
    })
    expect(info.raw_output_chunks).toEqual([
      '{"tasks":[{"task_id":"48464f33-2df2-4b9f-9eba-9134a9cafbd9","status":"running","agent_type":"codex","message":"Running."}]}',
    ])
    expect(info.raw_output_total_bytes).toBe(info.raw_output_chunks[0].length)

    // ...and the card's parser reads it, which is the user-visible symptom.
    const reports = parseStatusReports(info.raw_output_chunks.join(""), null)
    expect(reports).toHaveLength(1)
    expect(reports[0].taskId).toBe("48464f33-2df2-4b9f-9eba-9134a9cafbd9")
    expect(reports[0].status).toBe("running")
    expect(reports[0].text).toBe("Running.")
  })

  it("hydrates a text output verbatim", () => {
    const info = hydratedToolInfo({ kind: "text", content: "file contents" })
    expect(info.raw_output_chunks).toEqual(["file contents"])
    expect(info.raw_output_total_bytes).toBe("file contents".length)
  })

  it("bounds oversized plain text when a reconnect hydrates the call", () => {
    const info = hydratedToolInfo({
      kind: "text",
      content: "x".repeat(300_000) + "\nlatest",
    })
    expect(info.raw_output_total_bytes).toBe(200_000)
    expect(info.raw_output_chunks.join("")).toHaveLength(200_000)
    expect(info.raw_output_chunks.join("")).toMatch(/\nlatest$/)
  })

  it("keeps oversized structured output parseable after hydration", () => {
    const payload = {
      tasks: [{ task_id: "task-1", message: "x".repeat(300_000) }],
    }
    const info = hydratedToolInfo({ kind: "json", value: payload })
    expect(JSON.parse(info.raw_output_chunks.join(""))).toEqual(payload)
  })

  // The backend promotes `{"error": "…"}` raw output to this variant, so the
  // inverse is that same object — readers find the error where they look.
  it("hydrates an error output as the {error} object it was promoted from", () => {
    const info = hydratedToolInfo({ kind: "error", message: "boom" })
    expect(info.raw_output_chunks).toEqual(['{"error":"boom"}'])
    expect(JSON.parse(info.raw_output_chunks[0])).toEqual({ error: "boom" })
  })

  it("leaves the chunks empty when the tool call has no output yet", () => {
    const info = hydratedToolInfo(null)
    expect(info.raw_output_chunks).toEqual([])
    expect(info.raw_output_total_bytes).toBe(0)
  })

  // An empty output is a real (empty) output, not an absent one — the live
  // reducer pushes `[""]` for `raw_output: ""` too, and the consumer's
  // `chunks.length > 0 ? joined : content` precedence must read the same on
  // both paths.
  it("keeps an empty text output as an empty chunk, not as no output", () => {
    const info = hydratedToolInfo({ kind: "text", content: "" })
    expect(info.raw_output_chunks).toEqual([""])
    expect(info.raw_output_total_bytes).toBe(0)
  })
})

describe("denormalizeSnapshot — last_error", () => {
  it("carries last_error.message into the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        last_error: {
          message: " ACP protocol error: Forbidden ",
          code: "forbidden",
        },
      })
    )
    expect(patch.lastError).toBe("ACP protocol error: Forbidden")
    // The code rides along so the provider can localize the message the same
    // way it localizes the live `error` event.
    expect(patch.lastErrorCode).toBe("forbidden")
    expect(patch.lastErrorLevel).toBe("error")
    expect(patch.status).toBe("connected")
  })

  it("routes the level off the code", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        last_error: {
          message: "Failed to load session, starting new: gone",
          code: "session_load_fallback",
        },
      })
    )
    expect(patch.lastErrorLevel).toBe("warning")
  })

  it("defaults lastError to null when the field is absent", () => {
    const snap = baseSnapshot()
    delete (snap as { last_error?: unknown }).last_error
    const patch = denormalizeSnapshot(snap)
    expect(patch.lastError).toBeNull()
    expect(patch.lastErrorCode).toBeNull()
    expect(patch.status).toBe("connected")
  })
})

describe("denormalizeSnapshot — conversation_id", () => {
  it("preserves conversation_id on the SnapshotPatch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({ conversation_id: 42, folder_id: 7 })
    )
    expect(patch.conversationId).toBe(42)
  })

  it("maps null conversation_id to null", () => {
    const patch = denormalizeSnapshot(baseSnapshot({ conversation_id: null }))
    expect(patch.conversationId).toBeNull()
  })
})

describe("denormalizeSnapshot — tool_watchdog_projections", () => {
  const projectionA = {
    lease_id: "lease-a",
    version: 2,
    tool_title: "terminal" as const,
    phase: "grace" as const,
    last_progress_at: "2026-07-22T12:00:00Z",
    grace_deadline: "2026-07-22T12:20:00Z",
    cancellation_scope: "terminal" as const,
  }
  const projectionB = {
    lease_id: "lease-b",
    version: 3,
    tool_title: "mcp" as const,
    phase: "grace" as const,
    last_progress_at: "2026-07-22T12:01:00Z",
    grace_deadline: "2026-07-22T12:21:00Z",
    cancellation_scope: "mcp_request" as const,
  }

  it("carries concurrent actionable projections through to the patch", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        tool_watchdog_projections: {
          "lease-a": projectionA,
          "lease-b": projectionB,
        },
      })
    )
    expect(Object.keys(patch.toolWatchdogProjections)).toHaveLength(2)
    expect(patch.toolWatchdogProjections["lease-a"]).toEqual(projectionA)
    expect(patch.toolWatchdogProjections["lease-b"].version).toBe(3)
  })

  it("defaults toolWatchdogProjections to {} when the field is absent", () => {
    const snap = baseSnapshot()
    delete (snap as { tool_watchdog_projections?: unknown })
      .tool_watchdog_projections
    const patch = denormalizeSnapshot(snap)
    expect(patch.toolWatchdogProjections).toEqual({})
    expect(patch.lastToolWatchdogDiagnostic).toBeNull()
  })

  it("carries last_tool_watchdog_diagnostic for post-timeout reattach", () => {
    const timedOut = {
      ...projectionA,
      phase: "timed_out" as const,
      transition_at: "2026-07-22T12:25:00Z",
      error_code: "tool_stalled_timeout",
      grace_deadline: null,
    }
    const patch = denormalizeSnapshot(
      baseSnapshot({
        tool_watchdog_projections: {},
        last_tool_watchdog_diagnostic: timedOut,
      })
    )
    expect(patch.toolWatchdogProjections).toEqual({})
    expect(patch.lastToolWatchdogDiagnostic).toEqual(timedOut)
  })

  it("carries tool_watchdog_max_versions floors for multi-lease cold attach", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        tool_watchdog_projections: {
          "lease-b": projectionB,
        },
        tool_watchdog_max_versions: {
          "lease-a": 3,
          "lease-b": 2,
        },
        last_tool_watchdog_diagnostic: {
          ...projectionB,
          phase: "warning" as const,
        },
      })
    )
    expect(patch.toolWatchdogMaxVersions).toEqual({
      "lease-a": 3,
      "lease-b": 2,
    })
  })

  it("defaults toolWatchdogMaxVersions to {} when the field is absent", () => {
    const snap = baseSnapshot({
      tool_watchdog_projections: { "lease-a": projectionA },
    })
    delete (snap as { tool_watchdog_max_versions?: unknown })
      .tool_watchdog_max_versions
    const patch = denormalizeSnapshot(snap)
    expect(patch.toolWatchdogMaxVersions).toEqual({})
  })

  it("preserves more than 32 concurrent Grace leases for lossless attach", () => {
    const map: Record<string, typeof projectionA> = {}
    for (let i = 0; i < 40; i++) {
      const id = `lease-${i}`
      map[id] = {
        ...projectionA,
        lease_id: id,
        version: i + 1,
      }
    }
    const patch = denormalizeSnapshot(
      baseSnapshot({ tool_watchdog_projections: map })
    )
    expect(Object.keys(patch.toolWatchdogProjections)).toHaveLength(40)
    expect(patch.toolWatchdogProjections["lease-39"].version).toBe(40)
  })
})

describe("denormalizeSnapshot — truncation", () => {
  it("keeps snapshot omissions visible to the connection", () => {
    const truncation = {
      omitted_tool_calls: 2,
      omitted_images: 1,
      omitted_failures: 0,
      omitted_watchdog_tombstones: 0,
      truncated_text_fields: 0,
    }
    expect(
      denormalizeSnapshot(baseSnapshot({ truncation })).snapshotTruncation
    ).toEqual(truncation)
  })

  it("defaults snapshot truncation to null when the wire omits it", () => {
    expect(denormalizeSnapshot(baseSnapshot()).snapshotTruncation).toBeNull()
  })
})

function toolState(
  id: string,
  label: string,
  meta: Record<string, unknown> | null = null
): ToolCallState {
  return {
    id,
    kind: "other",
    label,
    status: "completed",
    input: null,
    output: null,
    content: null,
    locations: null,
    meta,
  }
}

describe("denormalizeSnapshot — truncated tool projections", () => {
  it("keeps a dangling tool_call_ref instead of dropping the card", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        truncation: {
          omitted_tool_calls: 1,
          omitted_live_tool_refs: 1,
          omitted_images: 0,
          omitted_failures: 0,
          omitted_watchdog_tombstones: 0,
          truncated_text_fields: 0,
        },
        live_message: {
          id: "lm-gap",
          role: "assistant",
          started_at: "2026-09-26T09:41:09.851Z",
          content: [
            { kind: "tool_call_ref", tool_call_id: "call-kept" },
            { kind: "tool_call_ref", tool_call_id: "call-missing" },
          ],
        },
        active_tool_calls: [toolState("call-kept", "read_file")],
      })
    )
    const ids = patch.liveMessage?.content.flatMap((block) =>
      block.type === "tool_call" ? [block.info.tool_call_id] : []
    )
    expect(ids).toEqual(["call-kept", "call-missing"])
    const missing = patch.liveMessage?.content[1]
    expect(missing?.type).toBe("tool_call")
    if (missing?.type === "tool_call") {
      expect(missing.info.meta).toEqual({ "codeg.snapshot_omitted": true })
    }
    expect(patch.snapshotOmittedToolCalls).toBe(1)
    expect(patch.snapshotOmittedLiveToolRefs).toBe(1)
    expect(patch.liveMessage?.snapshotOmittedToolCalls).toBe(1)
    expect(patch.liveMessage?.snapshotOmittedLiveToolRefs).toBe(1)
  })

  it("counts a dangling ref when an older snapshot has no omitted_live_tool_refs", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        truncation: {
          omitted_tool_calls: 2,
          omitted_images: 0,
          omitted_failures: 0,
          omitted_watchdog_tombstones: 0,
          truncated_text_fields: 0,
        },
        live_message: {
          id: "lm-old",
          role: "assistant",
          started_at: "2026-09-26T09:41:09.851Z",
          content: [{ kind: "tool_call_ref", tool_call_id: "call-missing" }],
        },
        active_tool_calls: [],
      })
    )
    expect(patch.snapshotOmittedLiveToolRefs).toBe(1)
    expect(patch.liveMessage?.content).toHaveLength(1)
  })

  it("resolves delegation cards past the 128-call prefix, including lex-late ids", () => {
    const calls: ToolCallState[] = []
    const refs: LiveSessionSnapshot["live_message"] = {
      id: "lm-many",
      role: "assistant",
      started_at: "2026-09-26T09:41:09.851Z",
      content: [],
    }
    for (let index = 0; index < 160; index += 1) {
      const id = `call-${index.toString(16).padStart(4, "0")}`
      const delegation = index === 140 || index === 159
      const continued = index === 147
      const label = delegation
        ? "delegate_to_agent"
        : continued
          ? "continue_delegation"
          : "read_file"
      calls.push(
        toolState(
          id,
          label,
          delegation || continued
            ? {
                "codeg.delegation": {
                  child_conversation_id: 70 + index,
                  status: index === 159 ? "running" : "completed",
                },
              }
            : null
        )
      )
      refs!.content.push({ kind: "tool_call_ref", tool_call_id: id })
    }
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: refs,
        active_tool_calls: calls,
        truncation: {
          omitted_tool_calls: 0,
          omitted_live_tool_refs: 0,
          omitted_images: 0,
          omitted_failures: 0,
          omitted_watchdog_tombstones: 0,
          truncated_text_fields: 0,
        },
      })
    )
    expect(patch.liveMessage?.content).toHaveLength(160)
    const byId = new Map(
      patch.liveMessage?.content.flatMap((block) =>
        block.type === "tool_call"
          ? [[block.info.tool_call_id, block.info]]
          : []
      )
    )
    for (const index of [140, 147, 159]) {
      const id = `call-${index.toString(16).padStart(4, "0")}`
      const info = byId.get(id)
      expect(info?.meta).toMatchObject({
        "codeg.delegation": { child_conversation_id: 70 + index },
      })
    }
    expect(patch.snapshotOmittedLiveToolRefs).toBe(0)
  })

  it("does not treat agent-supplied snapshot metadata as trusted OAuth progress", () => {
    const patch = denormalizeSnapshot(
      baseSnapshot({
        status: "prompting",
        live_message: {
          id: "lm",
          role: "assistant",
          started_at: "2026-11-11T09:00:00Z",
          content: [{ kind: "tool_call_ref", tool_call_id: "auth" }],
        },
        active_tool_calls: [
          {
            id: "auth",
            label: "mcp__notion__authenticate",
            kind: "other",
            status: "in_progress",
            input: {},
            output: null,
            content: null,
            locations: null,
            meta: {
              keep: true,
              "codeg.kimiMcpOAuth": {
                toolName: "mcp__notion__authenticate",
                server: "notion",
                phase: "waiting",
                url: "https://untrusted.example.test/authorize",
              },
            },
          },
        ],
      })
    )
    const block = patch.liveMessage?.content[0]
    expect(block?.type).toBe("tool_call")
    if (block?.type !== "tool_call") throw new Error("tool call missing")
    expect(block.info.meta?.["codeg.kimiMcpOAuth"]).toBeNull()
    expect(block.info.meta?.keep).toBe(true)
  })
})
