//! `ConnectionSpawner` trait — the subset of `ConnectionManager` capabilities
//! that the delegation broker needs. Defined as a trait so:
//!
//! 1. The broker can be unit-tested with a `MockSpawner` (no real ACP
//!    processes, no DB writes).
//! 2. Future cross-host / remote-agent work (v3+) can plug in a different
//!    backend without touching the broker.
//!
//! The concrete impl on `Arc<ConnectionManager>` lives in
//! `acp::manager` next to the existing `ConnectionManager` methods to keep
//! the manager's surface area contiguous.

use std::collections::BTreeMap;

use async_trait::async_trait;
use chrono::{DateTime, Utc};

use crate::acp::delegation::workflow::WorkflowChildMcpBinding;
use crate::models::agent::AgentType;

/// Result of a successful linked prompt enqueue for a delegation child.
///
/// `prompt_accepted_at` is sampled on the accept path immediately after the
/// prompt is successfully placed on the child command path. It is **not**
/// read from the conversation row's `delegation_started_at` (which may be
/// stale from a prior generation). Promote + live runtime rebase use this
/// same timestamp as the generation's authoritative start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AcceptedDelegationPrompt {
    pub child_conversation_id: i32,
    pub prompt_accepted_at: DateTime<Utc>,
}

/// Test/fixture helper for an accepted prompt with an explicit accept timestamp.
#[cfg(any(test, feature = "test-utils"))]
pub fn accepted(
    child_conversation_id: i32,
    prompt_accepted_at: DateTime<Utc>,
) -> AcceptedDelegationPrompt {
    AcceptedDelegationPrompt {
        child_conversation_id,
        prompt_accepted_at,
    }
}

/// Identifies a delegation call across the broker, the ACP layer, and the DB.
///
/// `parent_conversation_id` is the **DB** id (i32) of the parent's conversation
/// row, not the ACP-side external session id. The child's new conversation
/// row will carry this as `parent_id` plus `parent_tool_use_id` (the MCP
/// tool_use_id from the parent's LLM-issued ToolUse) and `delegation_call_id`
/// (broker-internal UUID).
#[derive(Debug, Clone)]
pub struct DelegationLink {
    pub parent_conversation_id: i32,
    pub parent_tool_use_id: String,
    pub delegation_call_id: String,
    /// Set when the delegation runs as an assistant: written onto the child row
    /// (`assistant_id` + `assistant_snapshot`) with the link itself.
    pub assistant: Option<AssistantLink>,
}

/// The assistant a delegated child runs as, and what the child row keeps of it.
#[derive(Debug, Clone)]
pub struct AssistantLink {
    /// The collaboration settings' assistant it ran as — only a child from
    /// before the owner's assistants; one of theirs is named by `bot_uid`.
    pub id: Option<i32>,
    /// The owner's assistant it runs as.
    pub bot_uid: Option<String>,
    pub snapshot: crate::models::AssistantRunSnapshot,
}

#[derive(Debug, thiserror::Error)]
pub enum SpawnerError {
    #[error("spawn failed: {0}")]
    Spawn(String),
    /// Prompt enqueue failed. When the linked child row was already created,
    /// `child_conversation_id` carries its id so the broker can settle that
    /// row `failed/spawn_failed` before reporting.
    #[error("send failed: {message}")]
    Send {
        message: String,
        child_conversation_id: Option<i32>,
    },
    #[error("disconnect failed: {0}")]
    Disconnect(String),
    #[error("cancel failed: {0}")]
    Cancel(String),
}

impl SpawnerError {
    /// Convenience constructor for a send failure with no child row yet.
    pub fn send(message: impl Into<String>) -> Self {
        Self::Send {
            message: message.into(),
            child_conversation_id: None,
        }
    }

    pub fn send_with_child(message: impl Into<String>, child_conversation_id: i32) -> Self {
        Self::Send {
            message: message.into(),
            child_conversation_id: Some(child_conversation_id),
        }
    }
}

/// Result of [`ConnectionSpawner::spawn_for_resume`]: the connection now
/// hosting the resumed agent session, plus whether it was DEDUP-REUSED from an
/// already-live connection rather than freshly spawned (the manager reuses a
/// live connection for the same (agent, working_dir, session_id) — e.g. the
/// user has the canceled child session open in a tab). The broker's failure
/// teardown keys on `reused`: a fresh connection is always safe to disconnect
/// — even after a failed send has bound it to the conversation — while a
/// reused one belongs to whoever was already driving it and must be left
/// alone. Deciding this at spawn time is what a post-hoc "is anything live for
/// this conversation?" probe cannot do: after a partially-failed send, the
/// broker's OWN fresh connection may be the live one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResumedSpawn {
    pub connection_id: String,
    pub reused: bool,
}

impl ResumedSpawn {
    pub fn fresh(connection_id: impl Into<String>) -> Self {
        Self {
            connection_id: connection_id.into(),
            reused: false,
        }
    }

    pub fn reused(connection_id: impl Into<String>) -> Self {
        Self {
            connection_id: connection_id.into(),
            reused: true,
        }
    }
}

/// Capabilities the delegation broker needs from whatever owns the ACP
/// connections. v1 production impl is `Arc<ConnectionManager>` (see
/// `acp/manager.rs`); tests use `mock::MockSpawner`.
///
/// All methods are `async` because the production impl drives a Tokio runtime
/// and DB; the mock returns immediately.
#[async_trait]
#[allow(clippy::too_many_arguments)]
pub trait ConnectionSpawner: Send + Sync {
    /// Spawn a fresh child ACP connection of `agent_type` in `working_dir`.
    /// Delegation children are always brand-new sessions (no resume), but the
    /// broker may inject per-agent defaults configured in
    /// `DelegationConfig::agent_defaults`:
    ///   * `preferred_mode_id` — applied via `session/set_mode`
    ///   * `preferred_config_values` — applied via `session/set_config_option`
    ///
    /// Both are passed through to `ConnectionManager::spawn_agent` verbatim
    /// and are applied right after `SessionStarted`, before the child's first
    /// prompt is sent.
    ///
    /// `parent_connection_id` identifies the parent ACP connection so the
    /// production impl can inherit the parent's `EventEmitter` and
    /// `owner_window_label` (both required by `ConnectionManager::spawn_agent`)
    /// without leaking those types into the broker. If `working_dir` is
    /// `None`, the impl may fall back to the parent connection's `working_dir`.
    ///
    /// Returns the new connection id (codeg-internal UUID, not the ACP
    /// session id assigned by the agent).
    async fn spawn(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        can_spawn_child: bool,
    ) -> Result<String, SpawnerError>;

    /// Task-6 forced-child launch carrying a binding read from committed
    /// workflow admission. Non-production test spawners may ignore it.
    async fn spawn_with_workflow_binding(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        can_spawn_child: bool,
        _workflow_binding: Option<WorkflowChildMcpBinding>,
    ) -> Result<String, SpawnerError> {
        self.spawn(
            parent_connection_id,
            agent_type,
            working_dir,
            preferred_mode_id,
            preferred_config_values,
            can_spawn_child,
        )
        .await
    }

    /// Resume an existing external session for `continue_delegation`
    /// (`ResumeExistingOnly`). Never falls through to `session/new`.
    ///
    /// `preallocated_connection_id` is the incarnation from
    /// [`super::broker::DelegationBroker::begin_run_admission`].
    #[allow(clippy::too_many_arguments)]
    async fn spawn_resume_existing(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        external_session_id: String,
        preallocated_connection_id: Option<String>,
        can_spawn_child: bool,
    ) -> Result<String, SpawnerError>;

    #[allow(clippy::too_many_arguments)]
    async fn spawn_resume_existing_with_workflow_binding(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        external_session_id: String,
        preallocated_connection_id: Option<String>,
        can_spawn_child: bool,
        _workflow_binding: Option<WorkflowChildMcpBinding>,
    ) -> Result<String, SpawnerError> {
        self.spawn_resume_existing(
            parent_connection_id,
            agent_type,
            working_dir,
            preferred_mode_id,
            preferred_config_values,
            external_session_id,
            preallocated_connection_id,
            can_spawn_child,
        )
        .await
    }

    /// Send the delegation task as the child's first prompt. The
    /// `DelegationLink` is persisted onto the new conversation row so the
    /// lifecycle subscriber can later notify the broker on `TurnComplete`.
    ///
    /// When `prebound_child` is `Some((conversation_id, folder_id))`, the
    /// child row was already created for the durable gen-1 reserving fence
    /// and must be **adopted** (no second create, no re-link). When `None`,
    /// create the linked child row as part of send (legacy path / no
    /// `RunStore`).
    ///
    /// `brief` is the rendered assistant brief frame, appended after the task
    /// at the final agent boundary only (see `ConnectionCommand::Prompt`'s
    /// `internal_suffix`) — never stored, broadcast or used for the title.
    ///
    /// Returns the accepted child conversation id plus a fresh
    /// `prompt_accepted_at` sampled after successful enqueue (no post-send
    /// conversation-row timestamp lookup).
    async fn send_prompt_linked_for_delegation(
        &self,
        conn_id: &str,
        task: String,
        can_spawn_child: bool,
        link: DelegationLink,
        prebound_child: Option<(i32, i32)>,
        brief: Option<String>,
    ) -> Result<AcceptedDelegationPrompt, SpawnerError>;

    /// Re-spawn a connection for an INTERRUPTED delegation child, resuming the
    /// agent session identified by `external_session_id` (the child row's
    /// `external_id`). Counterpart to [`Self::spawn`] for `resume_delegation`:
    /// same parent-inherited emitter / window / runtime env, but the session is
    /// loaded rather than created, so the child keeps its full prior context.
    /// The returned [`ResumedSpawn::reused`] records whether the manager
    /// dedup-reused an already-live connection instead of spawning — the
    /// broker's failure teardown must not disconnect a reused one.
    async fn spawn_for_resume(
        &self,
        parent_connection_id: &str,
        agent_type: AgentType,
        working_dir: Option<String>,
        external_session_id: &str,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
    ) -> Result<ResumedSpawn, SpawnerError>;

    /// Send the resume continuation prompt into the child's EXISTING
    /// conversation row (`child_conversation_id`, in `folder_id`). Unlike
    /// [`Self::send_prompt_linked_for_delegation`] this adopts the row instead
    /// of creating one and passes NO delegation link — the row already carries
    /// `parent_id` / `parent_tool_use_id` / `delegation_call_id` from the
    /// original delegation, which is exactly what re-arms the lifecycle's
    /// TurnComplete → `complete_call` routing for the resumed run.
    ///
    /// `brief` rides the continuation prompt exactly as it rides the first one.
    async fn send_resume_prompt(
        &self,
        conn_id: &str,
        prompt: String,
        folder_id: i32,
        child_conversation_id: i32,
        brief: Option<String>,
    ) -> Result<(), SpawnerError>;

    /// Whether any live connection is currently bound to `conversation_id`.
    /// Used by `resume_delegation` to tell a stale `in_progress` row (crash
    /// leftover — resumable) from a child session that is genuinely active
    /// outside the broker (user drives it in a tab — not resumable).
    async fn has_live_connection_for_conversation(&self, conversation_id: i32) -> bool;

    /// Cancel any in-flight prompt on the child connection. Idempotent:
    /// calling on a connection with nothing in flight is a no-op success.
    async fn cancel(&self, conn_id: &str) -> Result<(), SpawnerError>;

    /// Tear down the child connection. Always called after the broker has
    /// resolved (or failed) the pending call, to enforce v1's one-shot
    /// semantics.
    async fn disconnect(&self, conn_id: &str) -> Result<(), SpawnerError>;
}

#[cfg(any(test, feature = "test-utils"))]
pub mod mock {
    use super::*;
    use std::collections::VecDeque;
    use tokio::sync::Mutex;

    /// In-memory spawner that returns pre-queued results and records every
    /// `cancel` / `disconnect` it sees. Use `queue_spawn` / `queue_send` to
    /// stage the next return value; calls without queued results fail loudly.
    ///
    /// `spawn_args` records every `spawn` invocation so broker tests can
    /// assert that the right per-agent defaults were forwarded. Entry order
    /// matches call order.
    #[derive(Default)]
    pub struct MockSpawner {
        pub spawn_results: Mutex<VecDeque<Result<String, SpawnerError>>>,
        /// Optional explicit results for `spawn_resume_existing`. When empty,
        /// successful resumes return their preallocated connection id just as
        /// the production handoff requires. Tests can queue another id to
        /// exercise the broker's incarnation-mismatch safety path.
        pub resume_results: Mutex<VecDeque<Result<String, SpawnerError>>>,
        pub send_results: Mutex<VecDeque<Result<AcceptedDelegationPrompt, SpawnerError>>>,
        pub cancels: Mutex<Vec<String>>,
        pub disconnects: Mutex<Vec<String>>,
        pub spawn_args: Mutex<Vec<SpawnCallArgs>>,
        /// Every `spawn_resume_existing` invocation (continue / ResumeExistingOnly).
        /// Distinct from `spawn_args`, which records both fresh spawn and the
        /// inner spawn call resume reuses for queue bookkeeping.
        pub resume_args: Mutex<Vec<ResumeCallArgs>>,
        /// Every `send_prompt_linked_for_delegation`, in call order.
        pub send_args: Mutex<Vec<SendCallArgs>>,
        /// Queued results for `spawn_for_resume`; recorded calls land in
        /// `resume_spawn_args`. Separate queues from the fresh-spawn pair so a
        /// test staging both paths can't cross-consume. Stage entries with
        /// `ResumedSpawn::fresh(..)` / `ResumedSpawn::reused(..)`.
        pub resume_spawn_results: Mutex<VecDeque<Result<ResumedSpawn, SpawnerError>>>,
        pub resume_send_results: Mutex<VecDeque<Result<(), SpawnerError>>>,
        pub resume_spawn_args: Mutex<Vec<ResumeSpawnCallArgs>>,
        pub resume_send_args: Mutex<Vec<ResumeSendCallArgs>>,
        /// Conversation ids `has_live_connection_for_conversation` answers
        /// `true` for. Empty (default) = no live child connections.
        pub live_conversations: Mutex<Vec<i32>>,
        /// When set, `send_prompt_linked_for_delegation` awaits this receiver
        /// before returning — lets a test hold `handle_request` in the window
        /// AFTER it has reserved the child (post-spawn) but BEFORE it parks the
        /// pending entry, so a racing terminal event can be exercised
        /// deterministically. `None` (default) = no gate, return immediately.
        pub send_gate: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
        /// When set, `spawn` awaits this receiver before returning the child id
        /// (but AFTER recording `spawn_args`) — lets a test pin `handle_request`
        /// INSIDE `spawn`, before it reserves the child or sends a prompt, to
        /// exercise a parent cancel landing in the spawn window. `None`
        /// (default) = no gate, return immediately.
        pub spawn_gate: Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct SpawnCallArgs {
        pub parent_connection_id: String,
        pub agent_type: AgentType,
        pub working_dir: Option<String>,
        pub preferred_mode_id: Option<String>,
        pub preferred_config_values: BTreeMap<String, String>,
        pub can_spawn_child: bool,
        pub workflow_binding: Option<WorkflowChildMcpBinding>,
    }

    /// Recorded `spawn_resume_existing` call (ResumeExistingOnly; never session/new).
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ResumeCallArgs {
        pub parent_connection_id: String,
        pub agent_type: AgentType,
        pub working_dir: Option<String>,
        pub external_session_id: String,
        pub preallocated_connection_id: Option<String>,
        pub can_spawn_child: bool,
        pub workflow_binding: Option<WorkflowChildMcpBinding>,
    }

    #[derive(Debug, Clone)]
    pub struct SendCallArgs {
        pub conn_id: String,
        pub task: String,
        pub link: DelegationLink,
        pub brief: Option<String>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ResumeSpawnCallArgs {
        pub parent_connection_id: String,
        pub agent_type: AgentType,
        pub working_dir: Option<String>,
        pub external_session_id: String,
        pub preferred_mode_id: Option<String>,
        pub preferred_config_values: BTreeMap<String, String>,
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct ResumeSendCallArgs {
        pub conn_id: String,
        pub prompt: String,
        pub folder_id: i32,
        pub child_conversation_id: i32,
        pub brief: Option<String>,
    }

    impl MockSpawner {
        pub fn new() -> Self {
            Self::default()
        }

        pub async fn queue_spawn(&self, r: Result<String, SpawnerError>) {
            self.spawn_results.lock().await.push_back(r);
        }

        /// Queue an explicit result for the next `spawn_resume_existing`.
        /// The ordinary spawn queue is still consumed so existing call-order
        /// and spawn-argument assertions remain representative.
        pub async fn queue_resume(&self, r: Result<String, SpawnerError>) {
            self.resume_results.lock().await.push_back(r);
        }

        pub async fn queue_send(&self, r: Result<AcceptedDelegationPrompt, SpawnerError>) {
            self.send_results.lock().await.push_back(r);
        }

        /// Install a one-shot gate that holds the next
        /// `send_prompt_linked_for_delegation` until the returned sender fires.
        /// Used to deterministically pin `handle_request` in the
        /// reserve→park window. See [`MockSpawner::send_gate`].
        pub async fn install_send_gate(&self) -> tokio::sync::oneshot::Sender<()> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            *self.send_gate.lock().await = Some(rx);
            tx
        }

        pub async fn queue_resume_spawn(&self, r: Result<ResumedSpawn, SpawnerError>) {
            self.resume_spawn_results.lock().await.push_back(r);
        }

        pub async fn queue_resume_send(&self, r: Result<(), SpawnerError>) {
            self.resume_send_results.lock().await.push_back(r);
        }

        /// Mark `conversation_id` as having a live connection, so
        /// `has_live_connection_for_conversation` answers `true` for it.
        pub async fn mark_conversation_live(&self, conversation_id: i32) {
            self.live_conversations.lock().await.push(conversation_id);
        }

        /// Install a one-shot gate that holds the next `spawn` (after it records
        /// `spawn_args`, before it returns the child id) until the returned
        /// sender fires. Used to deterministically pin `handle_request` in the
        /// spawn window. See [`MockSpawner::spawn_gate`].
        pub async fn install_spawn_gate(&self) -> tokio::sync::oneshot::Sender<()> {
            let (tx, rx) = tokio::sync::oneshot::channel();
            *self.spawn_gate.lock().await = Some(rx);
            tx
        }
    }

    #[async_trait]
    impl ConnectionSpawner for MockSpawner {
        async fn spawn(
            &self,
            parent_connection_id: &str,
            agent_type: AgentType,
            working_dir: Option<String>,
            preferred_mode_id: Option<String>,
            preferred_config_values: BTreeMap<String, String>,
            can_spawn_child: bool,
        ) -> Result<String, SpawnerError> {
            self.spawn_args.lock().await.push(SpawnCallArgs {
                parent_connection_id: parent_connection_id.to_string(),
                agent_type,
                working_dir,
                preferred_mode_id,
                preferred_config_values,
                can_spawn_child,
                workflow_binding: None,
            });
            // Honor a test-installed gate: block here (after recording the call,
            // before returning the child id) so a test can pin `handle_request`
            // in the spawn window — before it reserves the child or sends.
            let gate = self.spawn_gate.lock().await.take();
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            self.spawn_results
                .lock()
                .await
                .pop_front()
                .unwrap_or_else(|| Err(SpawnerError::Spawn("no queued spawn result".into())))
        }

        async fn spawn_with_workflow_binding(
            &self,
            parent_connection_id: &str,
            agent_type: AgentType,
            working_dir: Option<String>,
            preferred_mode_id: Option<String>,
            preferred_config_values: BTreeMap<String, String>,
            can_spawn_child: bool,
            workflow_binding: Option<WorkflowChildMcpBinding>,
        ) -> Result<String, SpawnerError> {
            self.spawn_args.lock().await.push(SpawnCallArgs {
                parent_connection_id: parent_connection_id.to_string(),
                agent_type,
                working_dir,
                preferred_mode_id,
                preferred_config_values,
                can_spawn_child,
                workflow_binding,
            });
            let gate = self.spawn_gate.lock().await.take();
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            self.spawn_results
                .lock()
                .await
                .pop_front()
                .unwrap_or_else(|| Err(SpawnerError::Spawn("no queued spawn result".into())))
        }

        async fn spawn_resume_existing(
            &self,
            parent_connection_id: &str,
            agent_type: AgentType,
            working_dir: Option<String>,
            preferred_mode_id: Option<String>,
            preferred_config_values: BTreeMap<String, String>,
            external_session_id: String,
            preallocated_connection_id: Option<String>,
            can_spawn_child: bool,
        ) -> Result<String, SpawnerError> {
            self.resume_args.lock().await.push(ResumeCallArgs {
                parent_connection_id: parent_connection_id.to_string(),
                agent_type,
                working_dir: working_dir.clone(),
                external_session_id,
                preallocated_connection_id: preallocated_connection_id.clone(),
                can_spawn_child,
                workflow_binding: None,
            });
            // Reuse spawn queue; when preallocated, prefer returning that id
            // on success so handoff settlement keys match.
            let result = self
                .spawn(
                    parent_connection_id,
                    agent_type,
                    working_dir,
                    preferred_mode_id,
                    preferred_config_values,
                    can_spawn_child,
                )
                .await;
            match result {
                Err(error) => Err(error),
                Ok(spawned_id) => self
                    .resume_results
                    .lock()
                    .await
                    .pop_front()
                    .unwrap_or_else(|| Ok(preallocated_connection_id.unwrap_or(spawned_id))),
            }
        }

        async fn spawn_resume_existing_with_workflow_binding(
            &self,
            parent_connection_id: &str,
            agent_type: AgentType,
            working_dir: Option<String>,
            preferred_mode_id: Option<String>,
            preferred_config_values: BTreeMap<String, String>,
            external_session_id: String,
            preallocated_connection_id: Option<String>,
            can_spawn_child: bool,
            workflow_binding: Option<WorkflowChildMcpBinding>,
        ) -> Result<String, SpawnerError> {
            self.resume_args.lock().await.push(ResumeCallArgs {
                parent_connection_id: parent_connection_id.to_string(),
                agent_type,
                working_dir: working_dir.clone(),
                external_session_id,
                preallocated_connection_id: preallocated_connection_id.clone(),
                can_spawn_child,
                workflow_binding: workflow_binding.clone(),
            });
            let result = self
                .spawn_with_workflow_binding(
                    parent_connection_id,
                    agent_type,
                    working_dir,
                    preferred_mode_id,
                    preferred_config_values,
                    can_spawn_child,
                    workflow_binding,
                )
                .await;
            match result {
                Err(error) => Err(error),
                Ok(spawned_id) => self
                    .resume_results
                    .lock()
                    .await
                    .pop_front()
                    .unwrap_or_else(|| Ok(preallocated_connection_id.unwrap_or(spawned_id))),
            }
        }

        async fn send_prompt_linked_for_delegation(
            &self,
            conn_id: &str,
            task: String,
            _can_spawn_child: bool,
            link: DelegationLink,
            prebound_child: Option<(i32, i32)>,
            brief: Option<String>,
        ) -> Result<AcceptedDelegationPrompt, SpawnerError> {
            self.send_args.lock().await.push(SendCallArgs {
                conn_id: conn_id.to_string(),
                task,
                link,
                brief,
            });
            // Honor a test-installed gate: block here (after the broker has
            // reserved the child, before it parks the pending entry) until the
            // test releases it.
            let gate = self.send_gate.lock().await.take();
            if let Some(gate) = gate {
                let _ = gate.await;
            }
            let queued = self.send_results.lock().await.pop_front();
            match (queued, prebound_child) {
                (Some(Ok(mut accepted)), Some((cid, _))) => {
                    // Prefer the durable prebound child id from the fence.
                    accepted.child_conversation_id = cid;
                    Ok(accepted)
                }
                (Some(result), _) => result,
                (None, Some((cid, _))) => Ok(AcceptedDelegationPrompt {
                    child_conversation_id: cid,
                    prompt_accepted_at: Utc::now(),
                }),
                (None, None) => Err(SpawnerError::send("no queued send result")),
            }
        }

        async fn spawn_for_resume(
            &self,
            parent_connection_id: &str,
            agent_type: AgentType,
            working_dir: Option<String>,
            external_session_id: &str,
            preferred_mode_id: Option<String>,
            preferred_config_values: BTreeMap<String, String>,
        ) -> Result<ResumedSpawn, SpawnerError> {
            self.resume_spawn_args
                .lock()
                .await
                .push(ResumeSpawnCallArgs {
                    parent_connection_id: parent_connection_id.to_string(),
                    agent_type,
                    working_dir,
                    external_session_id: external_session_id.to_string(),
                    preferred_mode_id,
                    preferred_config_values,
                });
            self.resume_spawn_results
                .lock()
                .await
                .pop_front()
                .unwrap_or_else(|| Err(SpawnerError::Spawn("no queued resume spawn result".into())))
        }

        async fn send_resume_prompt(
            &self,
            conn_id: &str,
            prompt: String,
            folder_id: i32,
            child_conversation_id: i32,
            brief: Option<String>,
        ) -> Result<(), SpawnerError> {
            self.resume_send_args.lock().await.push(ResumeSendCallArgs {
                conn_id: conn_id.to_string(),
                prompt,
                folder_id,
                child_conversation_id,
                brief,
            });
            self.resume_send_results
                .lock()
                .await
                .pop_front()
                .unwrap_or_else(|| Err(SpawnerError::send("no queued resume send result")))
        }

        async fn has_live_connection_for_conversation(&self, conversation_id: i32) -> bool {
            self.live_conversations
                .lock()
                .await
                .contains(&conversation_id)
        }

        async fn cancel(&self, conn_id: &str) -> Result<(), SpawnerError> {
            self.cancels.lock().await.push(conn_id.to_string());
            Ok(())
        }

        async fn disconnect(&self, conn_id: &str) -> Result<(), SpawnerError> {
            self.disconnects.lock().await.push(conn_id.to_string());
            Ok(())
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[tokio::test]
        async fn mock_unqueued_spawn_fails_loudly() {
            let m = MockSpawner::new();
            let r = m
                .spawn(
                    "parent-1",
                    AgentType::ClaudeCode,
                    None,
                    None,
                    BTreeMap::new(),
                    false,
                )
                .await
                .unwrap_err();
            match r {
                SpawnerError::Spawn(msg) => assert!(msg.contains("no queued")),
                other => panic!("expected SpawnerError::Spawn, got {other:?}"),
            }
        }
    }
}
