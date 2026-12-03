use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::agent::AgentType;
use super::message::{MessageTurn, TurnUsage};
use crate::acp::delegation::continuation::types::ContinuationFailureCode;
use crate::acp::delegation::route::DelegationRoutePolicy;
use crate::db::entities::conversation::{ConversationKind, DelegationTaskStatus};

/// A conversation's own selector state, stored as JSON on
/// `conversation.selector_state` and replayed alone when the conversation
/// reconnects (the client's new-conversation default is never mixed in).
///
/// `mode_id` is the mode the session actually RUNS with; `composer_mode_id`
/// is a mode the user picked in a tab's composer that the tab applies at its
/// next send (a legacy-modes pick is deferred to send time). They are kept
/// apart so an engine rerun never runs a tab's unsent intent as the applied
/// mode. `config_values` round-trips what the preference replay consumes
/// (a select's value id; `"true"`/`"false"` for a boolean).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSelection {
    #[serde(default)]
    pub mode_id: Option<String>,
    #[serde(default)]
    pub composer_mode_id: Option<String>,
    #[serde(default)]
    pub config_values: std::collections::BTreeMap<String, String>,
}

impl ConversationSelection {
    /// Parse the stored column. Malformed JSON is treated as absent (logged):
    /// the conversation then takes the legacy one-time fallback instead of
    /// failing to connect.
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        let raw = raw?;
        match serde_json::from_str::<Self>(raw) {
            Ok(sel) => Some(sel),
            Err(e) => {
                tracing::warn!("[conversation] unparsable selector_state ignored: {e}");
                None
            }
        }
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_else(|_| "{}".to_string())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationSummary {
    pub id: String,
    pub agent_type: AgentType,
    pub folder_path: Option<String>,
    pub folder_name: Option<String>,
    pub title: Option<String>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub message_count: u32,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_use_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_call_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DbConversationSummary {
    pub id: i32,
    pub folder_id: i32,
    pub title: Option<String>,
    /// Mirror of `conversation.title_locked`: the user renamed this row by hand,
    /// so the auto-title backfill must leave it alone.
    pub title_locked: bool,
    /// Mirror of `conversation.auto_title_finalized`: automatic title generation
    /// has finished for this conversation (success or permanent failure).
    pub auto_title_finalized: bool,
    pub agent_type: AgentType,
    pub status: String,
    pub awaiting_reply_token: Option<String>,
    /// Mirrors `conversation.kind` — drives sidebar visibility/grouping
    /// (serialized as "regular" | "chat" | "loop" | "delegate" | "ask").
    pub kind: ConversationKind,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    pub external_id: Option<String>,
    pub message_count: u32,
    /// Number of direct, non-deleted children (delegation sub-sessions and
    /// ask conversations). Drives the sidebar
    /// chevron: a row with `child_count > 0` is expandable into its sub-session
    /// subtree. Not stored on the row — computed by a single GROUP BY aggregate
    /// (`fill_child_counts`) over the returned set, so `child_count > 0` iff
    /// `list_children` would return rows. Always serialized (the frontend reads
    /// `child_count` to decide chevron visibility).
    pub child_count: u32,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// Mirror of `conversation.pinned_at`: when set, the sidebar shows this row in
    /// its "Pinned" section (sorted by this timestamp descending) instead of its
    /// folder group. Serialized as `null` when absent so the frontend's
    /// `pinned_at: string | null` always sees the field.
    pub pinned_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_use_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_call_id: Option<String>,
    /// Root-only managed-agent route override. Always serialized so cold-load
    /// clients see `null` rather than an absent field.
    pub delegation_route_override: Option<DelegationRoutePolicy>,
    /// Durable Broker task status for delegate rows. Independent of `status`.
    pub delegation_task_status: Option<DelegationTaskStatus>,
    pub delegation_error_code: Option<String>,
    pub delegation_started_at: Option<DateTime<Utc>>,
    pub delegation_finished_at: Option<DateTime<Utc>>,
    /// Typed projection of durable runtime rollup columns. Absent for
    /// historical/non-delegate rows and for rows that fail invariant decode.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_runtime_stats:
        Option<crate::acp::delegation::runtime_stats::DelegationRuntimeStats>,
    /// Open parent-decision attention for this delegate task, if any.
    /// Filled by a bulk query in conversation_service (never N+1).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delegation_attention_request:
        Option<crate::acp::delegation::attention::AttentionRequestSummary>,
    /// Mirror of `conversation.origin_cwd`: the working directory this
    /// conversation actually ran in when it differs from its current folder's
    /// path (set when a removed task worktree's conversations were re-parented,
    /// or the user moved the conversation to another project).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_cwd: Option<String>,
    /// Mirror of `conversation.assistant_id`: the assistant a delegation child
    /// ran as. Absent on every other row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant_id: Option<i32>,
    /// That assistant's name when the delegation started, out of the row's
    /// `assistant_snapshot`. The UI prefers the assistant's current name and
    /// falls back to this one when the assistant row is unknown to it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assistant_name: Option<String>,
    /// Mirror of `conversation.bot_uid`: the owner's assistant a delegation
    /// child or a piece of its work ran as. Absent on every other row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bot_uid: Option<String>,
    /// Mirror of `conversation.source`: `"cli"` for a conversation a
    /// `codeg-cli` run started. Absent on every other row.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Ids of the tags on this conversation, ascending. Not stored on the row —
    /// backfilled from `conversation_tag_link` by one query over the returned
    /// set (`fill_summary_extras`), the same way `child_count` is. Omitted from
    /// the wire when empty, so the frontend reads an absent field as "no tags".
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub tag_ids: Vec<i32>,
}

/// A conversation tag as the UI sees it. `folder_id` is the scope: `None` for
/// a global tag, otherwise the root folder whose conversations it is offered
/// on. `color` is always a normalized `#rrggbb`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConversationTagDetail {
    pub id: i32,
    pub folder_id: Option<i32>,
    pub name: String,
    pub color: String,
    pub sort_order: i32,
}

/// The branch tag: every conversation's git branch (the one it started on)
/// drawn as a chip beside its tags — whether at all, and in which colour. One
/// setting for the whole app; `color` is a normalized `#rrggbb`, like a tag's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConversationBranchTag {
    pub enabled: bool,
    pub color: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ConversationStatePatch {
    pub id: i32,
    pub status: String,
    pub awaiting_reply_token: Option<String>,
    pub updated_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionStats {
    pub total_usage: Option<TurnUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<u64>,
    pub total_duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window_used_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window_max_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window_usage_percent: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationDetail {
    pub summary: ConversationSummary,
    pub turns: Vec<MessageTurn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_stats: Option<SessionStats>,
    /// Byte length of the source transcript this parse consumed (exact — the
    /// parser measures the buffer it read, never a racy stat). Present only
    /// for parsers reading a single session file (Claude today; `None`
    /// elsewhere). The frontend retires background-overlay turns
    /// (`AcpEvent::BackgroundActivity`) whose `watermark <=` this value once
    /// a detail (re)fetch catches up — the race-free hand-off between the
    /// live overlay and persisted turns.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_watermark: Option<u64>,
}

/// Describes a user-turn window applied to [`DbConversationDetail::turns`].
/// Absent when the client requested unlimited history (or omitted windowing).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryWindowInfo {
    /// Older turns exist before `turns[0]` in the full transcript.
    pub has_more_before: bool,
    /// Total turns in the full (pre-window) transcript.
    pub total_turn_count: u32,
    /// Total user-role turns in the full transcript.
    pub total_user_turn_count: u32,
    /// Effective user-turn limit applied for this response (`0` = unlimited).
    pub user_turn_limit: u32,
    /// Number of user turns included in the returned window.
    pub returned_user_turn_count: u32,
}

#[derive(Debug, Clone, Serialize)]
pub struct DbConversationDetail {
    pub summary: DbConversationSummary,
    pub turns: Vec<MessageTurn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_stats: Option<SessionStats>,
    /// See [`ConversationDetail::transcript_watermark`] — threaded through from
    /// the parser detail on the DB-backed fetch path.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcript_watermark: Option<u64>,
    /// Id of the persisted user turn the live-correlation pass identified as the
    /// in-flight prompt (only present while a turn is running on this
    /// conversation's connection; `None` otherwise). The frontend uses it to
    /// locate — and, while the live reply is in hand, hide — the partial
    /// assistant turn some agents (OpenCode, Gemini) persist after the prompt
    /// mid-stream, which would otherwise double-render against the live reply.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub in_flight_user_turn_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_failure: Option<ContinuationFailureProjection>,
    /// Redacted workflow graph projection (Task 4). Absent when no manifest and
    /// no recognized A1 keys, or when projection fails (never fails detail load).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_graph: Option<crate::acp::delegation::workflow::WorkflowGraphSnapshot>,
    /// Present when this detail was clipped to a user-turn window. Clients use
    /// `has_more_before` to offer "load older" and keep scrollback expandable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_window: Option<HistoryWindowInfo>,
    /// Absolute-index window metadata. These fields are populated together
    /// only for `tailTurns` / `fromIndex` requests; their absence identifies a
    /// legacy full response or the separate user-turn window contract above.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turns_offset: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turns_total: Option<usize>,
    /// Assistant turns in `full[0..turns_offset)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_turns_before_offset: Option<usize>,
    /// User turns in `full[0..turns_offset)`. The message navigator counts
    /// and numbers every message of the conversation, including the ones
    /// above the loaded window; this is what it adds to the window's own.
    /// Absent from servers that predate it (and from legacy full responses),
    /// which also tells the client the outline endpoint isn't there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_turns_before_offset: Option<usize>,
    /// Structural fingerprint of `full[0..turns_offset)` (see
    /// `commands::turn_window::prefix_fingerprint`), as a fixed-width 16-hex
    /// string — a u64 JSON number would be rounded past 2^53-1 by JS.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix_hash: Option<String>,
    /// Maximum timestamp in the uncovered prefix, absent at offset zero.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uncovered_prefix_max_ts: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationTurnsPage {
    pub turns: Vec<MessageTurn>,
    pub turns_offset: usize,
    pub turns_total: usize,
    pub assistant_turns_before_offset: usize,
    /// User turns in `full[0..turns_offset)` — the window's new
    /// `user_turns_before_offset` after a successful prepend.
    pub user_turns_before_offset: usize,
    /// Fingerprint of `full[0..turns_offset)` — adopted by the client as its
    /// new window fingerprint after a successful prepend.
    pub prefix_hash: String,
    pub prefix_hash_before_index: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uncovered_prefix_max_ts: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContinuationFailureProjection {
    pub code: ContinuationFailureCode,
    pub finished_at: DateTime<Utc>,
}

/// The message navigator's view of the history ABOVE the loaded window:
/// `full[0..min(beforeIndex, total))`, one entry per turn (so `turns[i]` is
/// global turn `i`), each reduced to what the navigator reads — see
/// `commands::turn_window::nav_outline_turns` for exactly what survives.
/// Every turn keeps its id, role and timestamp, so the client can fingerprint
/// any prefix of it and check it against its window before using it.
#[derive(Debug, Clone, Serialize)]
pub struct ConversationOutline {
    pub turns: Vec<MessageTurn>,
    pub turns_total: usize,
    /// Fingerprint of `full[0..turns.len())` — equal to the client's window
    /// fingerprint when the outline was cut at the window start.
    pub prefix_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderInfo {
    pub path: String,
    pub name: String,
    pub agent_types: Vec<AgentType>,
    pub conversation_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentStats {
    pub total_conversations: u32,
    pub total_messages: u32,
    pub by_agent: Vec<AgentConversationCount>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentConversationCount {
    pub agent_type: AgentType,
    pub conversation_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SidebarData {
    pub folders: Vec<FolderInfo>,
    pub stats: AgentStats,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportResult {
    pub imported: u32,
    /// Already-imported conversations whose title was refreshed from the
    /// agent's session file (e.g. an AI-generated title that did not yet exist
    /// at first import). Manual renames are never touched.
    pub updated: u32,
    pub skipped: u32,
    /// Soft-deleted conversations brought back by this import. Only ever
    /// non-zero for a run whose caller opted into
    /// `DeletedPolicy::Restore` — i.e. the picker, where the user checked that
    /// specific deleted session. A whole-folder sweep never resurrects.
    #[serde(default)]
    pub restored: u32,
}

/// Reconciliation state of one locally-discovered session against the codeg DB,
/// keyed by `(external_id, agent_type)` — the same identity `import_one` uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScanSessionStatus {
    /// Not in the DB — importable.
    New,
    /// At least one live (non-deleted) row exists — already imported. Also a
    /// Claude Code session whose usage a live conversation of a custom agent
    /// on the official Claude adapter counts: the import skips it.
    Imported,
    /// Only soft-deleted rows exist. Deletion is a soft delete, so the row (and
    /// its whole history) is still there: the picker offers such a session for
    /// RESTORE, and importing it un-deletes the existing row in place rather
    /// than inserting a second one. Never restored implicitly — only when the
    /// user checks that row (see `DeletedPolicy`).
    Deleted,
}

/// One locally-discovered agent session in the import-picker scan.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanSession {
    /// The agent's own session id (`ConversationSummary::id`).
    pub external_id: String,
    pub agent_type: AgentType,
    pub title: Option<String>,
    pub started_at: DateTime<Utc>,
    pub ended_at: Option<DateTime<Utc>>,
    pub message_count: u32,
    pub model: Option<String>,
    pub git_branch: Option<String>,
    pub status: ScanSessionStatus,
}

/// One folder group in the import-picker scan: all sessions sharing a
/// normalize-matched cwd, plus how that path reconciles against the `folder`
/// table.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanFolder {
    /// Display/import path. When a folder row normalize-matches the sessions'
    /// cwd this is the ROW's stored string (the unique key `add_folder` upserts
    /// on), so importing can never mint a near-duplicate row from a trailing-
    /// slash or separator variant.
    pub path: String,
    pub name: String,
    /// A live (non-deleted) folder row exists for this path. `false` with a
    /// `folder_id` means the row is soft-deleted and import will reopen it.
    pub exists_in_codeg: bool,
    pub folder_id: Option<i32>,
    pub agent_types: Vec<AgentType>,
    pub sessions: Vec<ScanSession>,
}

/// Result of scanning every local agent's sessions for the import picker.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScanResult {
    pub folders: Vec<ScanFolder>,
    /// Sessions whose transcript carries no cwd — not importable (an import
    /// target folder cannot be derived), surfaced only as a count.
    pub no_folder_count: u32,
    pub total_sessions: u32,
    pub importable_count: u32,
}

/// Selection key sent back by the import picker: identifies one scanned
/// session by the same `(agent_type, external_id)` identity the DB dedups on.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedSessionKey {
    pub agent_type: AgentType,
    pub external_id: String,
}

/// Per-folder tally of one batch import.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportFolderOutcome {
    pub path: String,
    pub folder_id: i32,
    /// No live folder row existed before this import (freshly created, or a
    /// soft-deleted row was reopened).
    pub created: bool,
    pub imported: u32,
    pub updated: u32,
    pub skipped: u32,
    /// Soft-deleted conversations restored in place under this folder.
    #[serde(default)]
    pub restored: u32,
}

/// Aggregate result of `import_selected_sessions`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportSelectedResult {
    pub imported: u32,
    pub updated: u32,
    pub skipped: u32,
    /// Soft-deleted conversations the user re-selected and this run brought
    /// back (see [`ImportResult::restored`]).
    #[serde(default)]
    pub restored: u32,
    /// Selection keys that no longer resolved to a scanned session (deleted on
    /// disk between scan and import, or bogus input).
    pub not_found: u32,
    /// Sessions that failed because their folder group errored.
    pub failed: u32,
    pub created_folders: u32,
    pub folders: Vec<ImportFolderOutcome>,
    /// Human-readable per-folder failure messages, capped by the command.
    pub errors: Vec<String>,
}
