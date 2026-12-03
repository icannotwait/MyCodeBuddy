import type { FlatFileEntry } from "@/hooks/use-file-tree"
import {
  type AcpAgentInfo,
  type DbConversationSummary,
  type DelegationProfile,
  type GitLogEntry,
  type ReferenceCandidate,
  type RosterEntry,
} from "@/lib/types"
import { getAgentLabel } from "@/lib/custom-agents"
import { buildFileUri } from "@/lib/reference-link"
import { formatConversationTitle } from "@/lib/conversation-title"

import type { SuggestionItem } from "./types"

function withControllerDefaults(
  item: Omit<
    SuggestionItem,
    "selectable" | "freshness" | "sourceOrdinal" | "regexRank"
  > &
    Partial<
      Pick<
        SuggestionItem,
        "selectable" | "freshness" | "sourceOrdinal" | "regexRank"
      >
    >
): SuggestionItem {
  return {
    ...item,
    selectable: item.selectable ?? true,
    freshness: item.freshness ?? "fresh",
    sourceOrdinal: item.sourceOrdinal ?? 0,
    regexRank: item.regexRank ?? null,
  }
}

export type CatalogSearchEntry =
  | { kind: "agent"; agent: AcpAgentInfo }
  | {
      kind: "profile"
      profile: DelegationProfile
      backingAgent: AcpAgentInfo
    }

/**
 * Declared primary/secondary fields for Agent/Profile catalog matching.
 * Primary is the display name; secondary is agent type, description, model
 * (empty model slot for base agents so field tiers stay comparable).
 */
export function catalogSearchFields(entry: CatalogSearchEntry): {
  primary: string[]
  secondary: string[]
} {
  if (entry.kind === "agent") {
    const { agent } = entry
    return {
      primary: [agent.name || getAgentLabel(agent.agent_type)],
      secondary: [agent.agent_type, agent.description, ""],
    }
  }
  const { profile, backingAgent } = entry
  return {
    primary: [`${getAgentLabel(profile.agent_type)}:${profile.name}`],
    secondary: [
      profile.agent_type,
      backingAgent.description,
      profile.config_values.model ?? "",
    ],
  }
}

export function profileToSuggestion(
  profile: DelegationProfile,
  sourceOrdinal = 0
): SuggestionItem {
  const agentLabel = getAgentLabel(profile.agent_type)
  return withControllerDefaults({
    reference: {
      refType: "delegation_profile",
      id: profile.id,
      label: `${agentLabel}:${profile.name}`,
      uri: `codeg://delegation-profile/${profile.agent_type}/${profile.id}`,
      meta: { agentType: profile.agent_type, profileId: profile.id },
    },
    detail: profile.config_values.model ?? null,
    keywords: `${profile.name} ${profile.agent_type} ${profile.config_values.model ?? ""}`,
    sourceOrdinal,
  })
}

/**
 * A whole folder (a workspace's project) → a folder reference by its absolute
 * path: sent as a `file://` link, as a directory picked from the file tree is.
 */
function joinPath(root: string, relative: string): string {
  const left = root.replace(/[/\\]+$/, "")
  const right = relative.replace(/^[/\\]+/, "")
  return left ? `${left}/${right}` : right
}

/** Workspace file → file reference (uri built from the workspace root). */
export function fileToSuggestion(
  entry: FlatFileEntry,
  workspaceRoot: string
): SuggestionItem {
  return withControllerDefaults({
    reference: {
      refType: "file",
      id: entry.relativePath,
      label: entry.name,
      uri: buildFileUri(joinPath(workspaceRoot, entry.relativePath)),
      meta: { fileKind: entry.kind },
    },
    detail: entry.relativePath,
    keywords: entry.relativePath,
  })
}

export function folderToSuggestion(folder: {
  name: string
  path: string
}): SuggestionItem {
  return withControllerDefaults({
    reference: {
      refType: "file",
      id: folder.path,
      label: folder.name,
      uri: buildFileUri(folder.path),
      meta: { fileKind: "dir" },
    },
    detail: folder.path,
    keywords: folder.path,
  })
}

/**
 * ACP agent → agent reference. Carries a `codeg://agent/<agent_type>` uri as a
 * routing anchor: it serializes inline as `[@label](codeg://agent/…)` and
 * renders as a badge in the transcript. The readable link IS the routing
 * anchor: the backend derives the delegation reminder from it at send time, so
 * nothing has to travel out-of-band alongside the prompt.
 */
export function agentToSuggestion(
  agent: AcpAgentInfo,
  sourceOrdinal = 0
): SuggestionItem {
  return withControllerDefaults({
    reference: {
      refType: "agent",
      id: agent.agent_type,
      label: agent.name || getAgentLabel(agent.agent_type),
      uri: `codeg://agent/${agent.agent_type}`,
      meta: { agentType: agent.agent_type, available: agent.available },
    },
    detail: agent.description || null,
    keywords: agent.agent_type,
    sourceOrdinal,
  })
}

/**
 * Personal assistant → assistant reference, routed like an agent: it
 * serializes inline as `[@name](codeg://bot/<uid>)`, from which the backend
 * derives the delegation reminder at send time. The second line is its
 * persona's head (`detail`, as the roster reads it), or the agent its work
 * runs on when it has none written; that agent's name and slug are
 * searchable too.
 */
export function assistantToSuggestion(
  entry: RosterEntry & { uid: string },
  detail?: string | null,
  /** What the primary is called while it has no name of its own (the
   *  localized "Personal assistant"). */
  primaryName = "Personal assistant"
): SuggestionItem {
  const agentType = entry.work_agent_type ?? null
  const agentLabel = agentType ? getAgentLabel(agentType) : ""
  return withControllerDefaults({
    reference: {
      refType: "assistant",
      id: entry.uid,
      // As its pill and its page name it: one with no name of its own by its
      // role (the primary) or its number — never a blank `[@](…)` link.
      label:
        entry.name.trim() ||
        (entry.kind === "primary" ? primaryName : `#${entry.id}`),
      uri: `codeg://bot/${entry.uid}`,
      meta: { botUid: entry.uid },
    },
    detail: detail || agentLabel || null,
    keywords: agentType ? `${agentLabel} ${agentType}` : "",
  })
}

/** Git commit → commit reference (`codeg://commit/<repoKey>@<fullHash>`). */
export function commitToSuggestion(
  entry: GitLogEntry,
  repoKey: string
): SuggestionItem {
  return withControllerDefaults({
    reference: {
      refType: "commit",
      id: entry.full_hash,
      label: entry.hash,
      uri: `codeg://commit/${encodeURIComponent(repoKey)}@${entry.full_hash}`,
      meta: {
        shortHash: entry.hash,
        message: entry.message,
        author: entry.author,
        pushed: entry.pushed,
      },
    },
    detail: entry.message,
    keywords: `${entry.hash} ${entry.message} ${entry.author}`,
  })
}

/**
 * Conversation → session reference. The serialization uri encodes codeg's
 * internal numeric conversation id as `codeg://session/<conversation_id>` — the
 * stable key the `get_session_info` MCP tool resolves directly (it then reads the
 * row's bound `external_id` + `agent_type` server-side). The `@`-panel option row
 * still shows the owning agent's icon via `meta.agentType`; the inline session
 * badge shows a neutral conversation glyph, not the agent icon.
 */
export function sessionToSuggestion(
  conversation: DbConversationSummary
): SuggestionItem {
  const label =
    formatConversationTitle(conversation.title).trim() || `#${conversation.id}`
  return withControllerDefaults({
    reference: {
      refType: "session",
      id: String(conversation.id),
      label,
      uri: `codeg://session/${conversation.id}`,
      meta: {
        agentType: conversation.agent_type,
        status: conversation.status,
        branch: conversation.git_branch,
      },
    },
    detail: conversation.git_branch || conversation.status,
    keywords: `${label} ${conversation.agent_type}`,
  })
}

/**
 * Map an authoritative backend candidate into a mention suggestion without
 * rebuilding URI/identity/rank values.
 */
export function candidateToSuggestion(
  candidate: ReferenceCandidate,
  freshness: SuggestionItem["freshness"],
  selectable = true
): SuggestionItem {
  const meta = candidate.metadata
  if (meta.kind === "file") {
    return {
      reference: {
        refType: "file",
        id: candidate.id,
        label: candidate.label,
        uri: candidate.uri,
        meta: {
          fileKind: meta.entryKind === "directory" ? "dir" : "file",
        },
      },
      detail: candidate.detail,
      keywords: candidate.keywords,
      selectable,
      freshness,
      sourceOrdinal: candidate.sourceOrdinal,
      regexRank: candidate.regexRank,
    }
  }
  if (meta.kind === "conversation") {
    return {
      reference: {
        refType: "session",
        id: candidate.id,
        label: candidate.label,
        uri: candidate.uri,
        meta: {
          agentType: meta.agentType,
          status: meta.status,
          branch: meta.branch,
        },
      },
      detail: candidate.detail,
      keywords: candidate.keywords,
      selectable,
      freshness,
      sourceOrdinal: candidate.sourceOrdinal,
      regexRank: candidate.regexRank,
    }
  }
  return {
    reference: {
      refType: "commit",
      id: candidate.id,
      label: candidate.label,
      uri: candidate.uri,
      meta: {
        shortHash: meta.shortHash,
        message: meta.subject,
        author: meta.author,
        pushed: null,
      },
    },
    detail: candidate.detail,
    keywords: candidate.keywords,
    selectable,
    freshness,
    sourceOrdinal: candidate.sourceOrdinal,
    regexRank: candidate.regexRank,
  }
}

export function catalogEntryToSuggestion(
  entry: CatalogSearchEntry,
  sourceOrdinal: number,
  freshness: SuggestionItem["freshness"] = "fresh",
  selectable = true
): SuggestionItem {
  if (entry.kind === "agent") {
    return {
      ...agentToSuggestion(entry.agent, sourceOrdinal),
      freshness,
      selectable,
    }
  }
  return {
    ...profileToSuggestion(entry.profile, sourceOrdinal),
    freshness,
    selectable,
  }
}
