//! Main-process side of the `codeg-mcp` round-trip: accept UDS / named-pipe
//! connections from companion processes, validate the per-launch token,
//! resolve the parent's current conversation, and hand off to the broker.
//!
//! The listener is intentionally tiny — most of the work (depth checking,
//! spawn lifecycle, timeout, cancellation) happens inside
//! [`DelegationBroker`]. The listener is the boundary between the wire and
//! the broker, plus the place where the per-launch token policy is enforced.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, Weak};

use async_trait::async_trait;
use sea_orm::{EntityTrait, QuerySelect};
use serde::Serialize;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
#[cfg(any(test, feature = "test-utils"))]
use tokio::sync::oneshot;
use tokio::sync::RwLock;
use tokio_util::sync::CancellationToken;

use crate::acp::browser_tools::{
    BrowserActOutcome, BrowserCaptureOutcome, BrowserConsoleOutcome, BrowserEvalOutcome,
    BrowserSnapshotOutcome, BrowserTabOutcome, BrowserTabsOutcome, BrowserToolAccess,
    ERROR_NO_SUCH_TAB,
};
use crate::acp::chat_authoring::{AuthoringContext, AuthoringOutcome, ChatAuthoringAccess};
use crate::acp::computer_tools::{
    ComputerActOutcome, ComputerAppsOutcome, ComputerCaptureOutcome, ComputerSnapshotOutcome,
    ComputerToolAccess, ComputerVerifyOutcome, ComputerWindowsOutcome, ERROR_NO_SUCH_TARGET,
};
use crate::acp::delegation::assistants::assistant_not_found_message;
use crate::acp::delegation::broker::{
    DelegationBroker, StatusWait, StatusWaitPreflight, StatusWaitPreflightKind,
};
use crate::acp::delegation::continuation::coordinator::{
    ContinuationError, DelegationContinuationCoordinator, JoinArmOutcome, JoinArmRequest,
};
use crate::acp::delegation::continuation::{
    foreground_mcp_release_fence, ForegroundMcpReleaseOwner,
};
use crate::acp::delegation::lease::CompanionLeaseRegistry;
use crate::acp::delegation::recovery_policy::{
    decide_delegation_recovery, RecoveryAction, RecoveryRailSnapshot, RequestedRecoveryOperation,
};
use crate::acp::delegation::run_store::{
    recovery_action_payload, recovery_source_from_continue_eligibility,
};
use crate::acp::delegation::transport::{
    read_frame, write_frame, BrokerAskRequest, BrokerBrowserActRequest,
    BrokerBrowserCaptureRequest, BrokerBrowserConsoleRequest, BrokerBrowserEvalRequest,
    BrokerBrowserSnapshotRequest, BrokerBrowserTabOpRequest, BrokerBrowserTabsRequest,
    BrokerCancelRequest, BrokerCancelTaskRequest, BrokerCommitFeedbackRequest,
    BrokerCompleteWorkRequest, BrokerComputerActRequest, BrokerComputerAppsRequest,
    BrokerComputerCaptureRequest, BrokerComputerClipboardRequest, BrokerComputerLaunchRequest,
    BrokerComputerSnapshotRequest, BrokerComputerVerifyRequest, BrokerComputerWindowsRequest,
    BrokerCreateAutomationRequest, BrokerCreateWorkTaskRequest, BrokerFeedbackRequest,
    BrokerGetWorkflowStateRequest, BrokerListAssistantsRequest, BrokerMessage,
    BrokerOrchestrationBindingsRequest, BrokerParentDecisionRequest, BrokerPublishWorkflowRequest,
    BrokerRecoverWorkflowRequest, BrokerRecoveryAuthorizationRequest,
    BrokerRegisterSimpleWorkflowRequest, BrokerReplyDelegationRequest, BrokerRequest,
    BrokerResponse, BrokerResultSchemaRequest, BrokerResumeTaskRequest, BrokerSessionRequest,
    BrokerSettleWorkflowRequest, BrokerStatusRequest, BrokerSubmitResultRequest,
    BrokerTaskCompleteRequest, BrokerTaskProgressRequest, CancelDelegationReason,
    CompanionReadyAck, CompanionRole,
};
use crate::acp::delegation::types::{
    correlation_error_message, delegation_target_from_args, parse_admission_ticket_v1_request,
    validate_correlation_id, AdmissionPreparation, CorrelationEntryPoint, CorrelationFailureKind,
    DelegationReplyResult, DelegationRequest, DelegationReturnWhen, DelegationStatusBatch,
    DelegationTarget, DelegationTargetError, DelegationTaskReport, DelegationWakeReason,
    OrchestrationBindingV1, ParentDecisionResult, ResumeDelegationRequest, TaskStatus,
};
#[cfg(test)]
use crate::acp::delegation::workflow::{
    accept_complete_work_txn, ManifestDocument, PublishWorkflowRequest,
};
use crate::acp::delegation::workflow::{
    decide_workflow_recovery, emit_workflow_compatibility_nudge, get_workflow_state_core,
    guard_current_final_delivery_core, guard_task_final_delivery_core,
    load_completion_protocol_header, recover_workflow_core, register_simple_workflow_with_design,
    require_v2_mutation, settle_workflow_gate_v2_core,
    workflow_v2_publication_retired_for_conversation, workflow_v2_retired_for_conversation,
    FinalDeliveryGuardResult, PlanReviewError, RecoverWorkflowRequest, SettleWorkflowV2Request,
    WorkflowError, WorkflowRecoveryDisposition, WorkflowStoreError,
};
#[cfg(any(test, feature = "test-utils"))]
use crate::acp::delegation::workflow::{
    historical_workflow_fixture_mutations_enabled, with_historical_workflow_fixture_mutations,
};
use crate::acp::feedback::{PendingFeedback, SessionFeedbackAccess};
use crate::acp::question::{
    QuestionOption, QuestionOutcome, QuestionSpec, RecoveryQuestionPresentation,
    SessionQuestionAccess,
};
use crate::acp::recovery_authorization::{
    derive_recovery_action_metadata, DelegationAuthorizationIdentity, PreparedAuthorization,
    RecoveryAllowedAction, RecoveryAuthorizationError, RecoveryAuthorizationResult,
    RecoveryAuthorizationService, RecoveryChallenge, RecoverySubjectKind, RECOVERY_APPROVE_LABEL,
    RECOVERY_DECLINE_LABEL,
};
use crate::acp::result_tool::ResultToolAccess;
#[cfg(unix)]
use crate::acp::scratch_dir::{is_inside_sweep_scope, SUN_PATH_CAP};
use crate::acp::session_info::{SessionInfo, SessionInfoAccess};
use crate::acp::work_task_tools::{TaskReportAck, WorkTaskToolAccess};
use crate::db::entities::delegation_workflow_gate_settlement::GateSettlementOutcome;
use crate::db::entities::{
    delegation_workflow, delegation_workflow_run_binding, recovery_authorization,
};
use crate::web::event_bridge::EventEmitter;
use serde_json::Value;

/// Hard ceiling on a *positive* `get_delegation_status` long-poll, so a single
/// MCP tool call can't block the companion's round-trip unbounded. The child
/// keeps running past this; the LLM simply re-issues the wait. An explicit
/// `wait_ms = 0` opts out of the ceiling and blocks until the task is terminal.
const STATUS_WAIT_MAX_MS: u64 = 60_000;

/// Parent session context for full [`WaitStamp`] registration on Join waits.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParentWaitContext {
    pub conversation_id: i32,
    pub connection_incarnation: String,
    pub turn_generation: u64,
    /// ACP tool_call_id of the parked wait tool when known.
    pub parent_tool_use_id: Option<String>,
}

/// The bound-but-not-yet-served socket handed from [`DelegationListener::bind`]
/// to [`DelegationListener::accept_loop`]. A UDS listener on unix; on Windows,
/// the first named-pipe server instance (the loop creates each subsequent one
/// itself).
#[cfg(unix)]
pub type BoundSocket = tokio::net::UnixListener;
#[cfg(windows)]
pub type BoundSocket = tokio::net::windows::named_pipe::NamedPipeServer;

/// Pluggable "what conversation is this parent currently in?" lookup. The
/// production impl wraps `ConnectionManager.get_state`; tests use an
/// in-memory map.
///
/// Kept as a trait so the listener can be unit-tested without spinning up a
/// real `ConnectionManager` or RwLock<SessionState>.
#[async_trait]
pub trait ParentSessionLookup: Send + Sync {
    async fn current_conversation_id(&self, parent_connection_id: &str) -> Option<i32>;

    /// Rich identity for full WaitStamp registration (incarnation+turn+parent).
    /// Default falls back to conversation id only (test stubs).
    async fn parent_wait_context(&self, parent_connection_id: &str) -> Option<ParentWaitContext> {
        let conversation_id = self.current_conversation_id(parent_connection_id).await?;
        Some(ParentWaitContext {
            conversation_id,
            connection_incarnation: String::new(),
            turn_generation: 0,
            parent_tool_use_id: None,
        })
    }

    /// Bind the parent foreground tool lease to
    /// [`CancellationCapability::DelegationWait`] for the exact wait stamp.
    /// Default is a no-op for test stubs (reports missing tool id).
    async fn bind_delegation_wait(
        &self,
        _parent_connection_id: &str,
        expected: &crate::acp::tool_watchdog::WaitStamp,
    ) -> crate::acp::tool_watchdog::BindDelegationWaitResult {
        use crate::acp::tool_watchdog::BindDelegationWaitResult;
        match expected
            .parent_tool_use_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            None => BindDelegationWaitResult::WaitToolIdMissing,
            Some(_) => BindDelegationWaitResult::WaitToolLeaseMismatch,
        }
    }
}

/// Per-launch token entry. Bound at MCP injection time and revoked on parent
/// connection teardown.
#[derive(Debug, Clone)]
pub struct TokenEntry {
    pub parent_connection_id: String,
    pub working_dir: PathBuf,
    /// Whether this launch advertised `coordination_v1` (Join semantics).
    pub coordination_v1: bool,
    /// Whether this immutable launch opted into durable Join continuation.
    pub delegation_continuation_v1: bool,
    /// Immutable companion role for this launch.
    pub role: CompanionRole,
    /// Whether this launch advertised `workflow_v2` (Root-only mutation tools).
    pub workflow_v2: bool,
    /// Child-only completion protocol capability for this immutable launch.
    pub completion_v2: bool,
    /// Durable task identity stamped by workflow admission, never by the model.
    pub bound_task_id: Option<String>,
    /// The caller runs with `CODEG_ACP_HOST_TOOLS=agent`: its own sandbox, not
    /// codeg, governs what it may read (see
    /// [`crate::acp::host_tools_policy::HostToolsPolicy::Agent`]). Anything that
    /// would have codeg touch a file on this caller's behalf must not.
    pub agent_hosts_tools: bool,
}

impl TokenEntry {
    /// Legacy entry without Join capability (tests / pre-coordination launches).
    pub fn legacy(parent_connection_id: &str, working_dir: PathBuf) -> Self {
        Self {
            parent_connection_id: parent_connection_id.to_string(),
            working_dir,
            coordination_v1: false,
            delegation_continuation_v1: false,
            role: CompanionRole::Root,
            workflow_v2: false,
            completion_v2: false,
            bound_task_id: None,
            agent_hosts_tools: false,
        }
    }
}

#[derive(Default)]
pub struct TokenRegistry {
    inner: RwLock<HashMap<String, TokenEntry>>,
    continuation_coordinator: OnceLock<Weak<DelegationContinuationCoordinator>>,
}

impl TokenRegistry {
    pub fn with_continuation_coordinator(
        coordinator: Arc<DelegationContinuationCoordinator>,
    ) -> Self {
        Self {
            inner: RwLock::new(HashMap::new()),
            continuation_coordinator: OnceLock::from(Arc::downgrade(&coordinator)),
        }
    }

    fn continuation_coordinator(&self) -> Option<Arc<DelegationContinuationCoordinator>> {
        self.continuation_coordinator.get()?.upgrade()
    }

    pub async fn register(&self, token: String, entry: TokenEntry) {
        self.inner.write().await.insert(token, entry);
    }

    pub async fn revoke(&self, token: &str) {
        self.inner.write().await.remove(token);
    }

    pub async fn lookup(&self, token: &str) -> Option<TokenEntry> {
        self.inner.read().await.get(token).cloned()
    }

    /// Drop every token whose `parent_connection_id` matches. Used on parent
    /// connection teardown so a leaked token can't be reused. Returns the
    /// revoked token strings so callers can also revoke ready leases.
    pub async fn revoke_by_parent(&self, parent_connection_id: &str) -> Vec<String> {
        let mut map = self.inner.write().await;
        let mut revoked = Vec::new();
        map.retain(|token, entry| {
            if entry.parent_connection_id == parent_connection_id {
                revoked.push(token.clone());
                false
            } else {
                true
            }
        });
        revoked
    }

    /// How many companions are currently reachable, and across how many
    /// distinct parent ACP connections. One token is minted per companion
    /// launch, so `companions` counts injected `codeg-mcp` processes; the two
    /// numbers differ when a connection was re-injected without its old token
    /// having been revoked yet. Read-only — used by the service-status
    /// indicator, never by the wire path.
    pub async fn stats(&self) -> TokenStats {
        let map = self.inner.read().await;
        let parents: std::collections::HashSet<&str> = map
            .values()
            .map(|entry| entry.parent_connection_id.as_str())
            .collect();
        TokenStats {
            companions: map.len(),
            parent_connections: parents.len(),
        }
    }
}

/// Snapshot of [`TokenRegistry`] occupancy. See [`TokenRegistry::stats`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TokenStats {
    pub companions: usize,
    pub parent_connections: usize,
}

enum ArmStatus {
    Immediate(DelegationStatusBatch),
    Suspended,
}

enum StatusReleaseDecision {
    WaitCancelled(crate::acp::tool_watchdog::CancelCause),
    Suspended,
}

#[cfg(any(test, feature = "test-utils"))]
#[allow(dead_code, reason = "constructed only by listener test builds")]
pub(crate) struct StatusReleaseDecisionGateHandle {
    pub before_select_entered: oneshot::Receiver<()>,
    pub arm_suspended_ready: oneshot::Receiver<()>,
    pub allow_select: oneshot::Sender<()>,
}

#[cfg(any(test, feature = "test-utils"))]
#[derive(Default)]
struct StatusReleaseDecisionGate {
    before_select: tokio::sync::Mutex<Option<oneshot::Sender<()>>>,
    arm_ready: std::sync::Mutex<Option<oneshot::Sender<()>>>,
    allow_select: tokio::sync::Mutex<Option<oneshot::Receiver<()>>>,
}

#[cfg(any(test, feature = "test-utils"))]
impl StatusReleaseDecisionGate {
    #[allow(dead_code, reason = "called only by listener test builds")]
    async fn install(&self) -> StatusReleaseDecisionGateHandle {
        let (before_tx, before_rx) = oneshot::channel();
        let (ready_tx, ready_rx) = oneshot::channel();
        let (allow_tx, allow_rx) = oneshot::channel();
        *self.before_select.lock().await = Some(before_tx);
        *self
            .arm_ready
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(ready_tx);
        *self.allow_select.lock().await = Some(allow_rx);
        StatusReleaseDecisionGateHandle {
            before_select_entered: before_rx,
            arm_suspended_ready: ready_rx,
            allow_select: allow_tx,
        }
    }

    async fn before_select(&self) {
        if let Some(entered) = self.before_select.lock().await.take() {
            let _ = entered.send(());
        }
        if let Some(allow) = self.allow_select.lock().await.take() {
            let _ = allow.await;
        }
    }

    fn arm_suspended_ready(&self) {
        if let Some(ready) = self
            .arm_ready
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .take()
        {
            let _ = ready.send(());
        }
    }
}

#[derive(Serialize)]
struct StatusErrorBody {
    code: &'static str,
    message: &'static str,
}

#[derive(Serialize)]
struct StatusErrorEnvelope {
    error: StatusErrorBody,
}

impl StatusErrorEnvelope {
    fn continuation_arm_failed() -> Self {
        Self {
            error: StatusErrorBody {
                code: "continuation_arm_failed",
                message: "Delegation continuation could not be armed",
            },
        }
    }
}

struct ProcessedStatus {
    batch: DelegationStatusBatch,
    release_owner: Option<ForegroundMcpReleaseOwner>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OrchestrationBindingQueryAuthError {
    InvalidToken,
    RootOnly,
    CoordinationUnavailable,
    NoActiveConversation,
}

impl OrchestrationBindingQueryAuthError {
    fn code(self) -> &'static str {
        match self {
            Self::InvalidToken => "invalid_token",
            Self::RootOnly => "root_only",
            Self::CoordinationUnavailable => "coordination_unavailable",
            Self::NoActiveConversation => "no_active_conversation",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::InvalidToken => "invalid companion token",
            Self::RootOnly => "orchestration binding queries are root-only",
            Self::CoordinationUnavailable => "coordination is unavailable",
            Self::NoActiveConversation => "no active parent conversation",
        }
    }

    fn to_value(self) -> Value {
        serde_json::json!({
            "error": {
                "code": self.code(),
                "message": self.message(),
            }
        })
    }
}

impl ProcessedStatus {
    fn plain(batch: DelegationStatusBatch) -> Self {
        Self {
            batch,
            release_owner: None,
        }
    }
}

struct CancelWaiterOnDrop(CancellationToken);

impl Drop for CancelWaiterOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

pub struct DelegationListener {
    pub broker: Arc<DelegationBroker>,
    pub tokens: Arc<TokenRegistry>,
    pub leases: Arc<CompanionLeaseRegistry>,
    pub parent_lookup: Arc<dyn ParentSessionLookup>,
    /// Pulls pending live-feedback notes for the `check_user_feedback` tool.
    /// Shares the same `tokens` registry and parent-connection scoping as the
    /// delegation arms — one companion, one socket, two features.
    pub feedback: Arc<dyn SessionFeedbackAccess>,
    /// Registers / cancels the blocking `ask_user_question` tool's pending
    /// questions. Same `tokens` registry and parent-connection scoping.
    pub questions: Arc<dyn SessionQuestionAccess>,
    /// Resolves a referenced session for the `get_session_info` tool. Unlike the
    /// other arms this is NOT parent-scoped — it looks any non-deleted session up
    /// by its codeg conversation id (still token-gated against an invalid caller).
    pub session_info: Arc<dyn SessionInfoAccess>,
    /// Process-local reliability metrics (wait peer-close, cancel classes).
    pub metrics: Arc<crate::acp::delegation::metrics::DelegationMetrics>,
    /// Host-only request-scoped wait cancel registry (never cancels children).
    pub wait_cancel: Arc<crate::acp::delegation::wait_cancel::WaitCancelRegistry>,
    /// Shared `EventEmitter` for workflow graph live events (publish/settle).
    pub workflow_emitter: EventEmitter,
    recovery_authorizations: Option<Arc<RecoveryAuthorizationService>>,
    #[cfg(any(test, feature = "test-utils"))]
    status_release_decision_gate: Arc<StatusReleaseDecisionGate>,
    /// Records work-task reports (`task_progress` / `task_complete`) against the
    /// task the parent connection is executing. Same token → parent-connection
    /// scoping as the delegation arms.
    pub tasks: Arc<dyn WorkTaskToolAccess>,
    /// Creates automations / board tasks on behalf of the chat that asked
    /// (`create_automation` / `create_work_task`). The impl re-checks the
    /// feature flags at call time, so flipping the setting off stops writes
    /// from sessions that were launched while it was on.
    pub authoring: Arc<dyn ChatAuthoringAccess>,
    /// Lists the built-in browser's tabs, reads a shared page and acts on one
    /// (`browser_list_tabs` / `browser_snapshot` / the action tools). Like the
    /// authoring impl it
    /// re-checks its feature flag at call time; unlike every other arm here it
    /// exists only in the desktop build, because a browser tab is a native
    /// webview — server mode gets `NoBrowserTabs`.
    pub browser: Arc<dyn BrowserToolAccess>,
    /// Lists the desktop's applications and windows and reads a shared window
    /// (`computer_*`). Desktop-only like the browser — server mode gets
    /// `NoComputerDesktop` — and like it, re-checks its switch at call time.
    pub computer: Arc<dyn ComputerToolAccess>,
    /// The schema `submit_result` takes, and the results handed in with it,
    /// on the root connection of a `codeg-cli` run given `--output-schema`.
    /// Same token → parent-connection scoping as the delegation arms.
    pub results: Arc<dyn ResultToolAccess>,
}

impl DelegationListener {
    fn spawn_connection<C>(self: Arc<Self>, mut conn: C)
    where
        C: AsyncReadExt + AsyncWriteExt + Unpin + Send + 'static,
    {
        #[cfg(any(test, feature = "test-utils"))]
        let inherit_historical_fixture = historical_workflow_fixture_mutations_enabled();

        tokio::spawn(async move {
            #[cfg(any(test, feature = "test-utils"))]
            let result = if inherit_historical_fixture {
                with_historical_workflow_fixture_mutations(self.serve_one(&mut conn)).await
            } else {
                self.serve_one(&mut conn).await
            };
            #[cfg(not(any(test, feature = "test-utils")))]
            let result = self.serve_one(&mut conn).await;

            if let Err(error) = result {
                tracing::error!("[delegation] connection failed: {error}");
            }
        });
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new(
        broker: Arc<DelegationBroker>,
        tokens: Arc<TokenRegistry>,
        leases: Arc<CompanionLeaseRegistry>,
        parent_lookup: Arc<dyn ParentSessionLookup>,
        feedback: Arc<dyn SessionFeedbackAccess>,
        questions: Arc<dyn SessionQuestionAccess>,
        session_info: Arc<dyn SessionInfoAccess>,
        tasks: Arc<dyn WorkTaskToolAccess>,
        authoring: Arc<dyn ChatAuthoringAccess>,
        browser: Arc<dyn BrowserToolAccess>,
        computer: Arc<dyn ComputerToolAccess>,
        results: Arc<dyn ResultToolAccess>,
    ) -> Arc<Self> {
        Self::new_with_wait_cancel(
            broker,
            tokens,
            leases,
            parent_lookup,
            feedback,
            questions,
            session_info,
            crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared(),
            tasks,
            authoring,
            browser,
            computer,
            results,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_with_wait_cancel(
        broker: Arc<DelegationBroker>,
        tokens: Arc<TokenRegistry>,
        leases: Arc<CompanionLeaseRegistry>,
        parent_lookup: Arc<dyn ParentSessionLookup>,
        feedback: Arc<dyn SessionFeedbackAccess>,
        questions: Arc<dyn SessionQuestionAccess>,
        session_info: Arc<dyn SessionInfoAccess>,
        wait_cancel: Arc<crate::acp::delegation::wait_cancel::WaitCancelRegistry>,
        tasks: Arc<dyn WorkTaskToolAccess>,
        authoring: Arc<dyn ChatAuthoringAccess>,
        browser: Arc<dyn BrowserToolAccess>,
        computer: Arc<dyn ComputerToolAccess>,
        results: Arc<dyn ResultToolAccess>,
    ) -> Arc<Self> {
        Self::new_with_workflow_emitter(
            broker,
            tokens,
            leases,
            parent_lookup,
            feedback,
            questions,
            session_info,
            wait_cancel,
            EventEmitter::Noop,
            tasks,
            authoring,
            browser,
            computer,
            results,
        )
    }

    /// Production constructor with a live [`EventEmitter`] for workflow graph
    /// events. Tests may keep [`Self::new_with_wait_cancel`] (Noop emitter).
    #[allow(clippy::too_many_arguments)]
    pub fn new_with_workflow_emitter(
        broker: Arc<DelegationBroker>,
        tokens: Arc<TokenRegistry>,
        leases: Arc<CompanionLeaseRegistry>,
        parent_lookup: Arc<dyn ParentSessionLookup>,
        feedback: Arc<dyn SessionFeedbackAccess>,
        questions: Arc<dyn SessionQuestionAccess>,
        session_info: Arc<dyn SessionInfoAccess>,
        wait_cancel: Arc<crate::acp::delegation::wait_cancel::WaitCancelRegistry>,
        workflow_emitter: EventEmitter,
        tasks: Arc<dyn WorkTaskToolAccess>,
        authoring: Arc<dyn ChatAuthoringAccess>,
        browser: Arc<dyn BrowserToolAccess>,
        computer: Arc<dyn ComputerToolAccess>,
        results: Arc<dyn ResultToolAccess>,
    ) -> Arc<Self> {
        let metrics = broker.metrics();
        let recovery_authorizations = broker
            .run_store()
            .map(|runs| Arc::new(RecoveryAuthorizationService::new(runs.db().conn.clone())));
        Arc::new(Self {
            broker,
            tokens,
            leases,
            parent_lookup,
            feedback,
            questions,
            session_info,
            wait_cancel,
            metrics,
            workflow_emitter,
            recovery_authorizations,
            #[cfg(any(test, feature = "test-utils"))]
            status_release_decision_gate: Arc::new(StatusReleaseDecisionGate::default()),
            tasks,
            authoring,
            browser,
            computer,
            results,
        })
    }

    #[cfg(any(test, feature = "test-utils"))]
    #[allow(dead_code, reason = "called only by listener test builds")]
    pub(crate) async fn install_status_release_decision_gate(
        &self,
    ) -> StatusReleaseDecisionGateHandle {
        self.status_release_decision_gate.install().await
    }

    /// Bind the socket, then serve it forever. Kept as the one-call entry
    /// point for callers that don't need to observe the bind separately;
    /// [`DelegationService`](super::service::DelegationService) uses the two
    /// halves so it can report a bind failure to the caller instead of losing
    /// it inside a detached task.
    pub async fn run(self: Arc<Self>, socket_path: PathBuf) -> std::io::Result<()> {
        let bound = Self::bind(&socket_path).await?;
        self.accept_loop(bound, socket_path).await
    }

    /// Take ownership of the socket. Split out from [`Self::accept_loop`] so
    /// the failure every caller actually cares about — the address is taken,
    /// the directory is gone, permissions are wrong — surfaces synchronously.
    ///
    /// Binds a short-lived sibling and `rename`s it onto `socket_path` rather
    /// than unlinking that path and binding it directly. `rename(2)` replaces
    /// the destination atomically, so the path never stops naming a bound
    /// socket, and **a bind that fails leaves whatever was already serving
    /// there reachable and untouched**.
    ///
    /// That invariant is the point. This function is on the recovery path — a
    /// user pressing "start service" on an indicator that may simply have
    /// mis-probed — and unlink-then-bind cannot promise it: with the unlink
    /// done and the bind then failing (fd exhaustion, ENOSPC), a perfectly
    /// healthy socket would have been destroyed to no purpose, by the very
    /// action meant to repair it.
    ///
    /// No fallback to unlink-then-bind on failure, deliberately: BOTH paths are
    /// checked against [`SUN_PATH_CAP`] below (so a length limit cannot reject
    /// one and admit the other) and every remaining failure reason — EMFILE,
    /// ENOSPC, a read-only directory — applies to both, so a fallback would
    /// only reintroduce the destructive window in exactly the conditions that
    /// triggered it.
    ///
    /// # Why the lengths are checked here, before anything else
    ///
    /// `bind(2)` enforces [`SUN_PATH_CAP`] but `rename(2)` does not — it is a
    /// plain directory operation with only `PATH_MAX` to answer to. So an
    /// over-long `socket_path` used to sail through this function: the staged
    /// name bound fine, the rename published it at a path no `connect(2)` on
    /// the system could ever name, and this returned `Ok`. The caller then
    /// reported a healthy service — `task_alive`, no `last_error`, a status
    /// indicator lit green — while every companion process was unable to reach
    /// it. A silent total failure, produced by the safety mechanism.
    ///
    /// Refusing up front converts that into a loud error, and doing it BEFORE
    /// the first filesystem call is what keeps the paragraph above true: there
    /// is no staged entry, no `create_dir_all`, and above all no chance of
    /// disturbing an incumbent socket that is still serving this path.
    ///
    /// The staged path is measured too rather than assumed shorter. It usually
    /// is — `.stg-<pid>-<8 hex>` is 8 bytes under `codeg-delegation-<pid>.sock`
    /// — but that holds only for names at least as long as the staged one, and
    /// a caller passing a SHORT name in a deep directory would otherwise clear
    /// this check and then fail the real `bind` on the staged path instead.
    #[cfg(unix)]
    pub async fn bind(socket_path: &Path) -> std::io::Result<BoundSocket> {
        let staging = Self::staging_socket_path(socket_path);
        // Pure: `staging_socket_path` only reshapes the name, so both operands
        // exist before this function has touched the filesystem at all.
        for path in [socket_path, staging.as_path()] {
            if !fits_sun_path(path) {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!(
                        "socket path is {} bytes; AF_UNIX addresses cap at {} here. \
                         A `rename` onto this path would succeed and publish a socket \
                         nothing could connect to, so it is refused instead. Point \
                         TMPDIR at a shorter directory: {}",
                        path.as_os_str().len(),
                        SUN_PATH_CAP - 1,
                        path.display(),
                    ),
                ));
            }
        }
        if let Some(parent) = socket_path.parent() {
            // Compared as WRITTEN, not resolved: `default_socket_path` builds
            // the fallback by joining onto `short_socket_dir()`, so the two
            // spellings are byte-identical. Anything that canonicalized the
            // path upstream would take the other branch — on macOS `/tmp` is a
            // symlink to `/private/tmp` — and silently lose the guard below, so
            // keep this function's input un-normalized.
            if parent == short_socket_dir() {
                crate::acp::scratch_dir::create_root(parent).map_err(|e| {
                    std::io::Error::new(
                        e.kind(),
                        format!(
                            "cannot use {} for the delegation socket: {e}",
                            parent.display()
                        ),
                    )
                })?;
            } else {
                let _ = tokio::fs::create_dir_all(parent).await;
            }
        }
        // Clear a leftover from a bind that died between these two steps.
        let _ = tokio::fs::remove_file(&staging).await;
        let listener = tokio::net::UnixListener::bind(&staging)?;
        if let Err(e) = tokio::fs::rename(&staging, socket_path).await {
            let _ = tokio::fs::remove_file(&staging).await;
            return Err(e);
        }
        tracing::info!("[delegation] listening on UDS {}", socket_path.display());
        Ok(listener)
    }

    /// Sibling path for [`Self::bind`]'s staged socket.
    ///
    /// PID-scoped like the socket itself, then salted. The PID is what makes it
    /// safe: the staging directory is `$TMPDIR`, shared with every other codeg
    /// process, and two binds that picked the same staged name could interleave
    /// into real corruption — one process's `remove_file` clearing the other's
    /// staged entry, then its own bind recreating it under that name, so the
    /// first process's `rename` publishes the *second* process's socket at its
    /// path. No two live processes share a PID, so that can't happen across
    /// processes; the salt covers the only within-process caller that isn't
    /// already serialized by `DelegationService`'s state lock.
    ///
    /// The whole name is deliberately SHORTER than a real socket name
    /// (`codeg-delegation-<pid>.sock`): `sun_path` caps a unix socket address
    /// at 104 bytes on macOS, and a staged path longer than the real one could
    /// fail to bind where the real path would have succeeded — turning a safety
    /// measure into a startup failure. Replacing the file name rather than
    /// appending to it keeps the staged path the cheaper of the two.
    #[cfg(unix)]
    fn staging_socket_path(socket_path: &Path) -> PathBuf {
        let salt = uuid::Uuid::new_v4().simple().to_string();
        socket_path.with_file_name(format!(".stg-{}-{}", std::process::id(), &salt[..8]))
    }

    #[cfg(windows)]
    pub async fn bind(socket_path: &Path) -> std::io::Result<BoundSocket> {
        use tokio::net::windows::named_pipe::ServerOptions;
        let path_str = socket_path.to_string_lossy().to_string();
        let server = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&path_str)?;
        tracing::info!("[delegation] listening on named pipe {path_str}");
        Ok(server)
    }

    /// Run the accept loop until the socket is unbound. Errors on accept are
    /// logged and the loop continues — a single bad connection can't bring
    /// down the listener.
    #[cfg(unix)]
    pub async fn accept_loop(
        self: Arc<Self>,
        listener: BoundSocket,
        _socket_path: PathBuf,
    ) -> std::io::Result<()> {
        loop {
            match listener.accept().await {
                Ok((conn, _)) => {
                    let me = Arc::clone(&self);
                    me.spawn_connection(conn);
                }
                Err(e) => {
                    tracing::error!("[delegation] accept failed: {e}");
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                }
            }
        }
    }

    /// Windows variant: follow Tokio's recommended accept pattern — wait for a
    /// connect, immediately create the *next* server instance, then hand the
    /// connected instance off to a worker. This keeps a pipe instance
    /// available at all times, so clients calling `ClientOptions::open()`
    /// between connections don't see `NotFound`.
    #[cfg(windows)]
    pub async fn accept_loop(
        self: Arc<Self>,
        bound: BoundSocket,
        socket_path: PathBuf,
    ) -> std::io::Result<()> {
        use tokio::net::windows::named_pipe::ServerOptions;
        let path_str = socket_path.to_string_lossy().to_string();
        let mut server = bound;
        loop {
            if let Err(e) = server.connect().await {
                tracing::error!("[delegation] connect failed: {e}");
                // Re-create the instance so the next iteration has a fresh
                // listener; a failed connect leaves the current one unusable.
                server = ServerOptions::new().create(&path_str)?;
                continue;
            }
            let connected = server;
            // Re-bind BEFORE serving the current client, so a client that
            // opens during this turn finds a server instance to connect to.
            server = ServerOptions::new().create(&path_str)?;
            let me = Arc::clone(&self);
            me.spawn_connection(connected);
        }
    }

    /// Stream-generic per-connection handler. Exposed so unit tests can drive
    /// it over `tokio::io::duplex` instead of a real socket.
    pub async fn serve_one<C>(&self, conn: &mut C) -> std::io::Result<()>
    where
        C: AsyncReadExt + AsyncWriteExt + Unpin,
    {
        let msg: BrokerMessage = read_frame(conn).await?;
        // Ready lease is a long-lived hold: authenticate → mark ready → ack →
        // select peer-EOF vs revoke, then mark closed exactly once.
        if let BrokerMessage::Ready(req) = msg {
            return self.serve_ready_lease(conn, req.token).await;
        }
        let mut foreground_release_owner = None;
        let resp = match msg {
            BrokerMessage::Ping => BrokerResponse {
                // `assistants: true` is the capability the companion checks
                // before it forwards an `assistant_id` call — see
                // `BrokerMessage::Ping`.
                outcome: serde_json::json!({ "ok": true, "assistants": true, "bots": true }),
            },
            BrokerMessage::ListAssistants(req) => BrokerResponse {
                outcome: self.process_list_assistants(req).await,
            },
            BrokerMessage::Ready(_) => unreachable!("handled above"),
            BrokerMessage::Call(req) => self.report_response(self.process(req).await).await?,
            BrokerMessage::Status(req) => {
                // A status long-poll — especially `wait_ms = 0` (block until
                // terminal) — can park for the whole lifetime of the child.
                // Race it against peer-close on this one-shot connection so a
                // companion that cancels and drops the request socket doesn't
                // leave this task parked until the task happens to finish. A
                // status query has no side effects (unlike a delegation), so
                // abandoning the wait is safe and there's nothing to cancel
                // broker-side. The companion never writes a second frame on
                // this socket, so the probe read only resolves on EOF/error.
                use crate::acp::delegation::metrics::{
                    DelegationAuditRecord, WaitModeLabel, WaitReturnReason,
                };
                let wait_mode = match req.wait_ms {
                    None => WaitModeLabel::Snapshot,
                    Some(0) => WaitModeLabel::Terminal,
                    Some(_) => WaitModeLabel::Supervised,
                };
                let requested_wait_ms = req.wait_ms.map(|ms| ms.min(STATUS_WAIT_MAX_MS));
                let wait_started = std::time::Instant::now();
                let status_fut = self.process_status(req);
                tokio::pin!(status_fut);
                let mut probe = [0u8; 1];
                let reports = tokio::select! {
                    biased;
                    reports = &mut status_fut => reports,
                    _ = conn.read(&mut probe) => {
                        // Peer closed before broker returned: record once,
                        // no task mutation, abandon wait.
                        let wall = wait_started.elapsed();
                        self.metrics.record_wait(
                            wait_mode,
                            wall,
                            WaitReturnReason::PeerClosed,
                        );
                        DelegationAuditRecord::wait(
                            wait_mode,
                            requested_wait_ms,
                            wall,
                            WaitReturnReason::PeerClosed,
                        )
                        .emit_wait();
                        return Ok(());
                    },
                };
                match reports {
                    Ok(processed) => {
                        let response = self.status_response(processed.batch).await?;
                        foreground_release_owner = processed.release_owner;
                        response
                    }
                    Err(_) => value_response(&StatusErrorEnvelope::continuation_arm_failed())?,
                }
            }
            BrokerMessage::OrchestrationBindings(req) => {
                value_response(&self.process_orchestration_bindings(req).await)?
            }
            BrokerMessage::CancelTask(req) => {
                self.report_response(self.process_cancel_task(req).await)
                    .await?
            }
            BrokerMessage::ResumeTask(req) => {
                self.report_response(self.process_resume_task(req).await)
                    .await?
            }
            BrokerMessage::Feedback(req) => {
                // at-least-once delivery: READ pending notes (no mutation),
                // WRITE the response, and COMMIT them delivered ONLY on a
                // successful write. A dropped/failed write skips the commit, so
                // the notes stay pending for the agent's next check.
                match self.feedback_target(&req).await {
                    None => {
                        // Invalid token: return an empty envelope (no leak of
                        // whether any feedback exists), nothing to commit.
                        write_frame(conn, &feedback_response(&[])?).await?;
                    }
                    Some(parent_conn_id) => {
                        let pending = self.feedback.read_pending_feedback(&parent_conn_id).await;
                        // Read-only: the response carries the note ids
                        // (`_commit_ids`); delivery is committed LATER, by the
                        // companion's `CommitFeedback` once it actually returns
                        // the result to the agent. So a cancel that suppresses
                        // the agent-facing response leaves the notes pending.
                        write_frame(conn, &feedback_response(&pending)?).await?;
                    }
                }
                return Ok(());
            }
            BrokerMessage::CommitFeedback(req) => {
                self.process_commit_feedback(req).await;
                // Empty ack so the companion can confirm the listener saw it.
                BrokerResponse {
                    outcome: Value::Null,
                }
            }
            BrokerMessage::Ask(req) => {
                // Register the question (broadcasting the card) and park until
                // the user answers — racing peer-close exactly like `Status`.
                // The companion holds this connection open for the whole wait
                // and never writes a second frame, so the probe read only
                // resolves on EOF/error; a canceled tool call drops the
                // companion's future, closing this socket, which we observe and
                // tear the pending question down. An invalid token, a gone
                // connection, or a connection that already has a pending ask
                // (one-at-a-time) yields a `declined` outcome (the LLM proceeds
                // with its own judgment) rather than hanging.
                let Some(parent_conn_id) = self.ask_target(&req).await else {
                    write_frame(conn, &ask_declined_response()?).await?;
                    return Ok(());
                };
                // Before the card exists: an assistant's engine files the
                // question under the input it names when it records it.
                crate::personal_agent::note_ask_for(&parent_conn_id, req.for_input.clone()).await;
                let Some(reg) = self
                    .questions
                    .register_question(&parent_conn_id, req.questions)
                    .await
                else {
                    write_frame(conn, &ask_declined_response()?).await?;
                    return Ok(());
                };
                let question_id = reg.question_id;
                let mut answer_rx = reg.answer_rx;
                // Close the teardown race: `ask_target` validated the token, but the
                // parent connection may have been revoked + swept
                // (`cancel_questions_by_parent`) in the window before the insert
                // above — the sweep would have missed this just-registered entry,
                // leaving it parked until peer-close. The token is revoked before
                // the sweep, so a re-check that now finds it gone means teardown is
                // underway: cancel immediately so the ask can't linger.
                if self.tokens.lookup(&req.token).await.is_none() {
                    self.questions
                        .cancel_question(&parent_conn_id, &question_id)
                        .await;
                    write_frame(conn, &ask_declined_response()?).await?;
                    return Ok(());
                }
                let mut probe = [0u8; 1];
                let outcome = tokio::select! {
                    biased;
                    ans = &mut answer_rx => ans.ok(),
                    _ = conn.read(&mut probe) => {
                        self.questions
                            .cancel_question(&parent_conn_id, &question_id)
                            .await;
                        return Ok(());
                    }
                };
                let resp = match outcome {
                    Some(o) => ask_response(&o)?,
                    // Sender dropped without sending (connection teardown drain):
                    // surface a declined outcome so the tool returns cleanly.
                    None => ask_declined_response()?,
                };
                write_frame(conn, &resp).await?;
                return Ok(());
            }
            BrokerMessage::SessionInfo(req) => {
                // Read-only resolution (DB + a bounded transcript parse). No
                // peer-close race needed: unlike Status/Ask this never blocks on
                // a long-poll or a human — the bounded parse always completes —
                // and there is nothing to tear down on cancel.
                session_response(self.process_session_info(req).await)?
            }
            BrokerMessage::ParentDecision(req) => {
                // Blocking parent decision: race Broker wait against peer-close
                // on this one-shot socket. Peer close drops ONLY this waiter —
                // the durable attention row stays open for replay; no task or
                // attention mutation on abandon.
                let decision_fut = self.process_parent_decision(req);
                tokio::pin!(decision_fut);
                let mut probe = [0_u8; 1];
                let outcome = tokio::select! {
                    biased;
                    outcome = &mut decision_fut => outcome,
                    _ = conn.read(&mut probe) => return Ok(()),
                };
                write_frame(conn, &value_response(&outcome)?).await?;
                return Ok(());
            }
            BrokerMessage::ReplyDelegation(req) => {
                // Immediate: serialize through the normal final write_frame path.
                value_response(&self.process_reply_delegation(req).await)?
            }
            BrokerMessage::RegisterSimpleWorkflow(req) => {
                value_response(&self.process_register_simple_workflow(req).await)?
            }
            BrokerMessage::PublishWorkflow(req) => {
                value_response(&self.process_publish_workflow(req).await)?
            }
            BrokerMessage::SettleWorkflow(req) => {
                value_response(&self.process_settle_workflow(req).await)?
            }
            BrokerMessage::CompleteWork(req) => {
                value_response(&self.process_complete_work(req).await)?
            }
            BrokerMessage::GetWorkflowState(req) => {
                value_response(&self.process_get_workflow_state(req).await)?
            }
            BrokerMessage::RequestRecoveryAuthorization(req) => {
                let cancelled = CancellationToken::new();
                let request_fut = self.process_recovery_authorization(req, cancelled.clone());
                tokio::pin!(request_fut);
                let mut probe = [0_u8; 1];
                let outcome = tokio::select! {
                    biased;
                    outcome = &mut request_fut => outcome,
                    _ = conn.read(&mut probe) => {
                        cancelled.cancel();
                        let _ = request_fut.await;
                        return Ok(());
                    }
                };
                value_response(&outcome)?
            }
            BrokerMessage::RecoverWorkflow(req) => {
                value_response(&self.process_recover_workflow(req).await)?
            }
            BrokerMessage::TaskProgress(req) => {
                task_ack_response(self.process_task_progress(req).await)?
            }
            BrokerMessage::TaskComplete(req) => {
                task_ack_response(self.process_task_complete(req).await)?
            }
            // Both bounded and quick — a lookup, and a check against a
            // compiled schema — so no peer-close race either.
            BrokerMessage::ResultSchema(req) => BrokerResponse {
                outcome: serde_json::json!({ "schema": self.process_result_schema(req).await }),
            },
            BrokerMessage::SubmitResult(req) => {
                let outcome = self.process_submit_result(req).await;
                BrokerResponse {
                    outcome: serde_json::to_value(&outcome).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
                    })?,
                }
            }
            BrokerMessage::CreateAutomation(req) => {
                // A bounded DB write. Like SessionInfo it never long-polls, so
                // there is no peer-close race to run — and unlike Ask there is
                // nothing to tear down if the caller cancels: either the row
                // landed or it didn't, and the response is simply dropped.
                authoring_response(self.process_create_automation(req).await)?
            }
            BrokerMessage::CreateWorkTask(req) => {
                authoring_response(self.process_create_work_task(req).await)?
            }
            BrokerMessage::PersonalAgent(req) if req.tool == "dispatch_wait" => {
                // The one personal-agent tool that waits (for news of the
                // assistant's work, a bounded while). It changes nothing —
                // what it hands the turn is noted, never settled, until the
                // turn's reply says it reported it — so a companion that
                // cancels and drops the socket just ends the wait, raced
                // against peer-close as `Status` is.
                let wait_fut = self.process_personal_agent(req);
                tokio::pin!(wait_fut);
                let mut probe = [0u8; 1];
                let outcome = tokio::select! {
                    biased;
                    outcome = &mut wait_fut => outcome,
                    _ = conn.read(&mut probe) => return Ok(()),
                };
                BrokerResponse {
                    outcome: serde_json::to_value(&outcome).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
                    })?,
                }
            }
            BrokerMessage::PersonalAgent(req) => {
                // Bounded DB work that never waits on a turn or a person —
                // every other personal-agent tool returns at once — so, like
                // CreateWorkTask, no peer-close race.
                let outcome = self.process_personal_agent(req).await;
                BrokerResponse {
                    outcome: serde_json::to_value(&outcome).map_err(|e| {
                        std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
                    })?,
                }
            }
            BrokerMessage::BrowserTabs(req) => {
                // A registry read. No peer-close race for the same reason as
                // SessionInfo: it cannot block on anything.
                browser_tabs_response(self.process_browser_tabs(req).await)?
            }
            BrokerMessage::BrowserSnapshot(req) => {
                // This one CAN take a moment — it evaluates in the page's
                // isolated world and waits for the answer — but it is bounded
                // by the read's own 15 s engine timeout rather than by a human
                // or a long-poll, and abandoning it early would leave the
                // activity line unwritten while the page had already been
                // read. So no peer-close race here either: the read runs to its
                // own end, and a caller that walked away simply gets no answer.
                browser_snapshot_response(self.process_browser_snapshot(req).await)?
            }
            BrokerMessage::BrowserAct(req) => {
                // Same shape as the read: bounded by the engine's own
                // timeouts, and an action that has happened has to leave its
                // line on the strip whether or not the caller is still there.
                browser_act_response(self.process_browser_act(req).await)?
            }
            BrokerMessage::BrowserConsole(req) => {
                // A registry read, like the listing; nothing to block on.
                browser_console_response(self.process_browser_console(req).await)?
            }
            BrokerMessage::BrowserCapture(req) => {
                // Bounded by the capture's own engine timeout, as the read
                // is; the line it leaves on the strip is written on the
                // codeg side whether or not the caller waits.
                browser_capture_response(self.process_browser_capture(req).await)?
            }
            BrokerMessage::BrowserEval(req) => {
                // The one browser message that waits on a human, so it can sit
                // here for a couple of minutes. Still no peer-close race: the
                // question is in front of a person, and whipping it away
                // because the agent's socket went quiet would train them to
                // dismiss dialogs that vanish. It is bounded by the
                // confirmation's own timeout either way.
                browser_eval_response(self.process_browser_eval(req).await)?
            }
            BrokerMessage::BrowserTabOp(req) => {
                // Bounded by the settle timeout on the codeg side. No
                // peer-close race for the same reason the snapshot arm has
                // none: dropping the future mid-flight would leave a tab open
                // (or a page navigated) with nothing on the strip to say so.
                browser_tab_op_response(self.process_browser_tab_op(req).await)?
            }
            BrokerMessage::ComputerApps(req) => {
                // One driver listing behind the helper, bounded by the
                // helper's own timeout. No peer-close race, as for the
                // browser listing: nothing here waits on a person.
                computer_response(&self.process_computer_apps(req).await)?
            }
            BrokerMessage::ComputerWindows(req) => {
                computer_response(&self.process_computer_windows(req).await)?
            }
            BrokerMessage::ComputerCapture(req) => {
                // Like the browser capture: the read runs to its own end, so
                // the activity line it writes on the codeg side is never
                // skipped because the caller walked away.
                computer_capture_response(self.process_computer_capture(req).await)?
            }
            BrokerMessage::ComputerSnapshot(req) => {
                computer_response(&self.process_computer_snapshot(req).await)?
            }
            BrokerMessage::ComputerVerify(req) => {
                computer_response(&self.process_computer_verify(req).await)?
            }
            BrokerMessage::ComputerAct(req) => {
                // Runs to its end like a read: an action cannot be recalled
                // halfway, and the line it leaves on the panel's activity
                // list must not depend on whether the caller is still there.
                computer_response(&self.process_computer_act(req).await)?
            }
            BrokerMessage::ComputerLaunch(req) => {
                // To its end, as an action: a started application cannot be
                // recalled either.
                computer_response(&self.process_computer_launch(req).await)?
            }
            BrokerMessage::ComputerClipboard(req) => {
                // To its end: a write cannot be recalled.
                computer_response(&self.process_computer_clipboard(req).await)?
            }
            BrokerMessage::Cancel(cancel) => {
                self.process_cancel(cancel).await;
                // Empty ack — the companion only uses this to detect the
                // listener has at least seen the cancel before dropping.
                BrokerResponse {
                    outcome: Value::Null,
                }
            }
        };
        write_frame(conn, &resp).await?;
        if let Some(owner) = foreground_release_owner.take() {
            owner.frame_flushed();
        }
        Ok(())
    }

    /// Authenticated two-frame ready lease.
    ///
    /// Order: validate/reserve token → write `{"ready":true}` ack → publish
    /// host readiness via [`CompanionLeaseRegistry::mark_ready`]. Readiness is
    /// never published until the ack write succeeds, so a dead companion cannot
    /// make the host `wait_ready` / Connected / `RouteBootstrapOutcome::Ready`.
    ///
    /// On ack write failure the lease is revoked so the waiter fails closed
    /// immediately (not merely availability=false after a false ready). If
    /// revoke races between ack and mark_ready, mark_ready fails and the hold
    /// is not entered.
    async fn serve_ready_lease<C>(&self, conn: &mut C, token: String) -> std::io::Result<()>
    where
        C: AsyncReadExt + AsyncWriteExt + Unpin,
    {
        // 1) Authenticate first — never publish ready for an unknown/revoked token.
        if self.tokens.lookup(&token).await.is_none() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "invalid ready-lease token",
            ));
        }
        // 2) Reserve: host must have registered the lease before companion Ready.
        let mut availability = self
            .leases
            .subscribe_availability(&token)
            .await
            .ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::NotFound, "ready lease not registered")
            })?;

        // 3) Write ack only after authentication/reserve. Host readiness is
        //    published only after this write succeeds.
        if let Err(e) = write_frame(conn, &CompanionReadyAck { ready: true }).await {
            // Fail closed: never mark_ready; drop the lease so wait_ready sees
            // Closed immediately (ready_tx dropped) and cannot return Ready.
            self.leases.revoke(&token).await;
            return Err(e);
        }

        // 4) Publish host ready only after durable ack. Revoke race → fail closed.
        //
        // `AlreadyReady` is a successful secondary attach (e.g. CLI exec turns
        // re-spawn the same codeg-mcp after a session-open prewarm already holds
        // the exclusive ready lease). Ack was already written; do **not**
        // mark_closed — that would tear down the primary holder's availability.
        // Secondary instances return immediately without exclusive hold so they
        // can serve MCP stdio tools for the agent turn.
        match self.leases.mark_ready(&token).await {
            Ok(()) => {}
            Err(crate::acp::delegation::lease::ReadyLeaseError::AlreadyReady) => {
                return Ok(());
            }
            Err(e) => {
                self.leases.mark_closed(&token).await;
                return Err(std::io::Error::other(format!("mark_ready: {e}")));
            }
        }

        // Hold open: peer EOF or external revoke (availability → false).
        let mut probe = [0u8; 1];
        tokio::select! {
            biased;
            _ = conn.read(&mut probe) => {}
            _ = async {
                loop {
                    if !*availability.borrow() {
                        break;
                    }
                    if availability.changed().await.is_err() {
                        break;
                    }
                }
            } => {}
        }
        self.leases.mark_closed(&token).await;
        Ok(())
    }

    /// Validate the token, resolve the caller's parent connection/conversation,
    /// and query the status of every requested task id. Legacy requests (no
    /// `return_when`) keep snapshot / supervised / any-terminal waits. Join
    /// requests require `return_when=all_terminal_or_attention` with explicit
    /// `wait_ms=0` and a token that advertised `coordination_v1`. Invalid-token
    /// or capability-denied Join still returns Join-shaped additive fields
    /// without revealing ownership and without parking.
    async fn process_status(
        &self,
        req: BrokerStatusRequest,
    ) -> Result<ProcessedStatus, ContinuationError> {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            let unknown_reports: Vec<_> =
                req.task_ids.iter().map(|id| unknown_report(id)).collect();
            return Ok(ProcessedStatus::plain(match req.return_when {
                None => DelegationStatusBatch::legacy(unknown_reports),
                Some(_) => DelegationStatusBatch::joined(
                    unknown_reports,
                    DelegationWakeReason::Unavailable,
                    Vec::new(),
                ),
            }));
        };
        // Connection-bound capability: a legacy token must not enter Join or
        // consult Broker ownership even if raw socket JSON sends return_when.
        if req.return_when.is_some() && !entry.coordination_v1 {
            return Ok(ProcessedStatus::plain(DelegationStatusBatch::joined(
                req.task_ids.iter().map(|id| unknown_report(id)).collect(),
                DelegationWakeReason::Unavailable,
                Vec::new(),
            )));
        }
        // Identity-less hosts (Cursor) announce this MCP call as a generic
        // "MCP: tool" and never upgrade it on the wire — the companion
        // round-trip landing here is the FIRST moment anything knows the call
        // is `get_delegation_status`. Restore the live card's identity before
        // running the (possibly long-poll-blocked) status query; on ordinary
        // hosts the broker's sticky gate makes this a no-op.
        let mut rename_input = serde_json::Map::new();
        rename_input.insert(
            "task_ids".into(),
            serde_json::Value::Array(
                req.task_ids
                    .iter()
                    .map(|id| serde_json::Value::String(id.clone()))
                    .collect(),
            ),
        );
        if let Some(ms) = req.wait_ms {
            rename_input.insert("wait_ms".into(), serde_json::Value::Number(ms.into()));
        }
        let rewritten_status_tool_id = self
            .broker
            .rewrite_identityless_tool_call(
                &entry.parent_connection_id,
                crate::acp::delegation::STATUS_TOOL_REWRITE_TITLE,
                serde_json::Value::Object(rename_input),
            )
            .await;
        let parent_conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        match req.return_when {
            // Snapshot or positive supervised waits: no indefinite arm registration.
            None if req.wait_ms != Some(0) => {
                Ok(ProcessedStatus::plain(DelegationStatusBatch::legacy(
                    self.broker
                        .get_tasks_status(
                            &entry.parent_connection_id,
                            parent_conversation_id,
                            &req.task_ids,
                            legacy_wait_from(req.wait_ms),
                        )
                        .await,
                )))
            }
            // Indefinite legacy terminal wait (`wait_ms: 0`, no return_when).
            None => {
                self.arm_indefinite_status_wait(
                    &entry,
                    &req,
                    parent_conversation_id,
                    rewritten_status_tool_id,
                    IndefiniteWaitKind::LegacyTerminal,
                )
                .await
            }
            Some(DelegationReturnWhen::AllTerminalOrAttention) if req.wait_ms == Some(0) => {
                if !entry.delegation_continuation_v1 {
                    return self
                        .arm_indefinite_status_wait(
                            &entry,
                            &req,
                            parent_conversation_id,
                            rewritten_status_tool_id,
                            IndefiniteWaitKind::CompatJoin,
                        )
                        .await;
                }
                if req.task_ids.is_empty() {
                    return Ok(ProcessedStatus::plain(
                        self.broker
                            .join_tasks_status(
                                &entry.parent_connection_id,
                                parent_conversation_id,
                                &req.task_ids,
                            )
                            .await,
                    ));
                }
                let Some(parent_conversation_id) = parent_conversation_id else {
                    return Ok(ProcessedStatus::plain(DelegationStatusBatch::joined(
                        req.task_ids.iter().map(|id| unknown_report(id)).collect(),
                        DelegationWakeReason::Unavailable,
                        Vec::new(),
                    )));
                };
                self.arm_indefinite_status_wait(
                    &entry,
                    &req,
                    Some(parent_conversation_id),
                    rewritten_status_tool_id,
                    IndefiniteWaitKind::ContinuationJoin,
                )
                .await
            }
            Some(_) => Ok(ProcessedStatus::plain(DelegationStatusBatch::joined(
                req.task_ids.iter().map(|id| unknown_report(id)).collect(),
                DelegationWakeReason::Unavailable,
                Vec::new(),
            ))),
        }
    }

    /// Canonical arm path for all indefinite status waits (legacy terminal,
    /// compatibility Join, continuation Join). Registers real canonical
    /// `task_ids`, binds exact `DelegationWait` when possible, parks with
    /// cancel-aware `select!`, and transfers ownership on continuation arm.
    async fn arm_indefinite_status_wait(
        &self,
        entry: &TokenEntry,
        req: &BrokerStatusRequest,
        parent_conversation_id: Option<i32>,
        rewritten_status_tool_id: Option<String>,
        kind: IndefiniteWaitKind,
    ) -> Result<ProcessedStatus, ContinuationError> {
        use crate::acp::tool_watchdog::{
            BindDelegationWaitResult, WaitCancelHandle, WaitOwner, WaitStamp,
        };

        let preflight_kind = match kind {
            IndefiniteWaitKind::LegacyTerminal => StatusWaitPreflightKind::LegacyTerminal,
            IndefiniteWaitKind::CompatJoin | IndefiniteWaitKind::ContinuationJoin => {
                StatusWaitPreflightKind::Join
            }
        };
        let preflight = self
            .broker
            .preflight_status_wait(
                &entry.parent_connection_id,
                parent_conversation_id,
                &req.task_ids,
                preflight_kind,
            )
            .await;
        let canonical_task_ids = match preflight {
            StatusWaitPreflight::Ready(batch) => return Ok(ProcessedStatus::plain(batch)),
            StatusWaitPreflight::NeedPark { canonical_task_ids } => canonical_task_ids,
        };

        // Request-associated wait tool id only — never heuristic scan.
        let parent_tool_use_id = resolve_wait_tool_id(req, rewritten_status_tool_id.as_deref());

        let wait_ctx = self
            .parent_lookup
            .parent_wait_context(&entry.parent_connection_id)
            .await;
        let parent_conversation_id =
            match parent_conversation_id.or_else(|| wait_ctx.as_ref().map(|c| c.conversation_id)) {
                Some(id) => id,
                None if matches!(kind, IndefiniteWaitKind::LegacyTerminal) => {
                    // Legacy terminal can park without a conversation id (in-memory).
                    // Use 0 only as stamp placeholder; reports still assemble correctly.
                    0
                }
                None => {
                    return Ok(ProcessedStatus::plain(DelegationStatusBatch::joined(
                        req.task_ids.iter().map(|id| unknown_report(id)).collect(),
                        DelegationWakeReason::Unavailable,
                        Vec::new(),
                    )));
                }
            };

        let wait_id = uuid::Uuid::new_v4().to_string();
        let (cancel_tx, mut cancel_rx) =
            crate::acp::delegation::wait_cancel::new_wait_cancel_channel();
        let wait_stamp = WaitStamp {
            wait_id: wait_id.clone(),
            connection_id: entry.parent_connection_id.clone(),
            connection_incarnation: wait_ctx
                .as_ref()
                .map(|c| c.connection_incarnation.clone())
                .unwrap_or_default(),
            turn_generation: wait_ctx.as_ref().map(|c| c.turn_generation).unwrap_or(0),
            parent_conversation_id,
            parent_tool_use_id,
        };

        if self
            .wait_cancel
            .register(WaitCancelHandle {
                stamp: wait_stamp.clone(),
                owner: WaitOwner::Listener,
                cancel: cancel_tx,
                task_ids: canonical_task_ids.clone(),
            })
            .await
            .is_err()
        {
            // Fail closed: do not park without a live cancel handle.
            emit_wait_arm_reason("wait_register_failed");
            return Ok(ProcessedStatus::plain(match kind {
                IndefiniteWaitKind::LegacyTerminal => DelegationStatusBatch::legacy(
                    canonical_task_ids
                        .iter()
                        .map(|id| unknown_report(id))
                        .collect(),
                ),
                IndefiniteWaitKind::CompatJoin | IndefiniteWaitKind::ContinuationJoin => {
                    DelegationStatusBatch::joined(
                        canonical_task_ids
                            .iter()
                            .map(|id| unknown_report(id))
                            .collect(),
                        DelegationWakeReason::Unavailable,
                        Vec::new(),
                    )
                }
            }));
        }

        // Install immediately after successful register so peer-close that
        // abandons process_status during bind_delegation_wait still Drop-cleans
        // the registry entry (no ownerless wait stamp leak).
        let mut wait_guard = crate::acp::delegation::wait_cancel::WaitCancelGuard::new(
            self.wait_cancel.clone(),
            wait_stamp.clone(),
        );

        // Singleton and multi-task both bind when concrete tool id + lease exist.
        match self
            .parent_lookup
            .bind_delegation_wait(&entry.parent_connection_id, &wait_stamp)
            .await
        {
            BindDelegationWaitResult::Bound => {}
            BindDelegationWaitResult::WaitToolIdMissing => {
                emit_wait_arm_reason("wait_tool_id_missing");
            }
            BindDelegationWaitResult::WaitToolLeaseMismatch
            | BindDelegationWaitResult::WaitStampStale => {
                // Design closed set: WaitStampStale maps to wait_tool_lease_mismatch.
                emit_wait_arm_reason("wait_tool_lease_mismatch");
            }
            BindDelegationWaitResult::BindFailed => {
                emit_wait_arm_reason("wait_bind_failed");
            }
        }

        match kind {
            IndefiniteWaitKind::LegacyTerminal => {
                let park = self.broker.get_tasks_status(
                    &entry.parent_connection_id,
                    if parent_conversation_id == 0 {
                        None
                    } else {
                        Some(parent_conversation_id)
                    },
                    &canonical_task_ids,
                    StatusWait::Terminal,
                );
                tokio::pin!(park);
                tokio::select! {
                    biased;
                    reports = &mut park => {
                        let _ = self.wait_cancel.deregister(&wait_stamp).await;
                        wait_guard.disarm();
                        Ok(ProcessedStatus::plain(DelegationStatusBatch::legacy(reports)))
                    }
                    _ = cancel_rx.changed() => {
                        if crate::acp::delegation::wait_cancel::cancel_flag_set(&cancel_rx) {
                            let cause = crate::acp::delegation::wait_cancel::cancel_cause_of(
                                &cancel_rx,
                            )
                            .unwrap_or(crate::acp::tool_watchdog::CancelCause::AutoTimeout);
                            let _ = self.wait_cancel.deregister(&wait_stamp).await;
                            wait_guard.disarm();
                            Ok(ProcessedStatus::plain(DelegationStatusBatch::legacy(
                                canonical_task_ids
                                    .iter()
                                    .map(|id| wait_cancel_report(id, cause))
                                    .collect(),
                            )))
                        } else {
                            let reports = park.await;
                            let _ = self.wait_cancel.deregister(&wait_stamp).await;
                            wait_guard.disarm();
                            Ok(ProcessedStatus::plain(DelegationStatusBatch::legacy(reports)))
                        }
                    }
                }
            }
            IndefiniteWaitKind::CompatJoin => {
                let park = self.broker.join_tasks_status(
                    &entry.parent_connection_id,
                    Some(parent_conversation_id),
                    &canonical_task_ids,
                );
                tokio::pin!(park);
                tokio::select! {
                    biased;
                    batch = &mut park => {
                        let _ = self.wait_cancel.deregister(&wait_stamp).await;
                        wait_guard.disarm();
                        Ok(ProcessedStatus::plain(batch))
                    }
                    _ = cancel_rx.changed() => {
                        if crate::acp::delegation::wait_cancel::cancel_flag_set(&cancel_rx) {
                            let cause = crate::acp::delegation::wait_cancel::cancel_cause_of(
                                &cancel_rx,
                            )
                            .unwrap_or(crate::acp::tool_watchdog::CancelCause::AutoTimeout);
                            let _ = self.wait_cancel.deregister(&wait_stamp).await;
                            wait_guard.disarm();
                            Ok(ProcessedStatus::plain(DelegationStatusBatch::joined(
                                canonical_task_ids
                                    .iter()
                                    .map(|id| wait_cancel_report(id, cause))
                                    .collect(),
                                DelegationWakeReason::Unavailable,
                                Vec::new(),
                            )))
                        } else {
                            let batch = park.await;
                            let _ = self.wait_cancel.deregister(&wait_stamp).await;
                            wait_guard.disarm();
                            Ok(ProcessedStatus::plain(batch))
                        }
                    }
                }
            }
            IndefiniteWaitKind::ContinuationJoin => {
                let coordinator = self
                    .tokens
                    .continuation_coordinator()
                    .ok_or(ContinuationError::ArmWorkerDropped)?;
                let waiter_closed = CancellationToken::new();
                // Keep a clone for the cancel path: JoinArmRequest takes ownership,
                // and CancelWaiterOnDrop only fires when this future drops.
                let waiter_closed_for_cancel = waiter_closed.clone();
                let _cancel_waiter_on_drop = CancelWaiterOnDrop(waiter_closed.clone());
                let (transfer_tx, transfer_rx) = tokio::sync::oneshot::channel();
                let (release_owner, foreground_release) = foreground_mcp_release_fence();
                let request = JoinArmRequest {
                    parent_connection_id: entry.parent_connection_id.clone(),
                    parent_conversation_id,
                    task_ids: canonical_task_ids.clone(),
                    waiter_closed,
                    transferred_wait_rx: Some(transfer_rx),
                    foreground_release,
                };
                let wait_cancel_reg = self.wait_cancel.clone();
                let wait_stamp_for_arm = wait_stamp.clone();
                let transfer_task_ids = canonical_task_ids.clone();
                let cancel_rx_for_transfer = cancel_rx.clone();
                // Peer-close Drop cancels this token; TransferredWait watches it
                // to deregister without aborting the durable continuation.
                let waiter_closed_for_transfer = waiter_closed_for_cancel.clone();
                // After successful transfer_tx.send, clear this so peer-close
                // Drop cannot deregister the coordinator-owned wait via guard.
                // TransferredWait owns post-transfer registration cleanup.
                let transfer_disarm = wait_guard.drop_armed_flag();
                #[cfg(any(test, feature = "test-utils"))]
                let status_release_decision_gate = Arc::clone(&self.status_release_decision_gate);
                // JoinHandle must stay addressable in select: dropping without
                // abort() detaches the task in Tokio and can still transfer/suspend.
                let mut arm_task = tokio::spawn(async move {
                    match coordinator.begin_arm_from_join(request).await? {
                        JoinArmOutcome::Immediate(batch) => {
                            // Worker does not need wait ownership on Immediate.
                            drop(transfer_tx);
                            Ok::<ArmStatus, ContinuationError>(ArmStatus::Immediate(batch))
                        }
                        JoinArmOutcome::Arming { completion, .. } => {
                            match wait_cancel_reg
                                .transfer_owner(
                                    &wait_stamp_for_arm.wait_id,
                                    &wait_stamp_for_arm,
                                    WaitOwner::ContinuationCoordinator,
                                )
                                .await
                            {
                                Ok(()) => {
                                    // Linearizable handoff: transfer_owner already
                                    // flipped owner to ContinuationCoordinator.
                                    // WaitCancelGuard Drop is owner-aware and will
                                    // not remove coordinator rows. Optional test
                                    // gate parks here so peer-close can race the
                                    // residual window before transfer_tx.send.
                                    #[cfg(any(test, feature = "test-utils"))]
                                    wait_cancel_reg.observe_transfer_handoff_gate().await;

                                    // Abort if the registration vanished before send
                                    // (lost the race / concurrent explicit cleanup).
                                    if wait_cancel_reg
                                        .owner(&wait_stamp_for_arm.wait_id)
                                        .await
                                        != Some(
                                            crate::acp::tool_watchdog::WaitOwner::ContinuationCoordinator,
                                        )
                                    {
                                        emit_wait_arm_reason("wait_transfer_failed");
                                        drop(transfer_tx);
                                        let _ = wait_cancel_reg
                                            .deregister(&wait_stamp_for_arm)
                                            .await;
                                        return Err(ContinuationError::ArmWorkerDropped);
                                    }

                                    let transferred =
                                        crate::acp::delegation::wait_cancel::TransferredWait::new(
                                            wait_stamp_for_arm.clone(),
                                            transfer_task_ids,
                                            cancel_rx_for_transfer,
                                            wait_cancel_reg.clone(),
                                            waiter_closed_for_transfer,
                                        );
                                    if transfer_tx.send(transferred).is_err() {
                                        // Worker gone before handoff — deregister.
                                        let _ =
                                            wait_cancel_reg.deregister(&wait_stamp_for_arm).await;
                                        return Err(ContinuationError::ArmWorkerDropped);
                                    }
                                    // Coordinator owns cleanup: disarm listener
                                    // guard immediately (not only after Suspended)
                                    // so peer-close cannot Drop-deregister.
                                    transfer_disarm
                                        .store(false, std::sync::atomic::Ordering::SeqCst);
                                    completion
                                        .await
                                        .map_err(|_| ContinuationError::ArmWorkerDropped)??;
                                    #[cfg(any(test, feature = "test-utils"))]
                                    status_release_decision_gate.arm_suspended_ready();
                                    Ok::<ArmStatus, ContinuationError>(ArmStatus::Suspended)
                                }
                                Err(_) => {
                                    // Failed transfer is terminal for arming:
                                    // drop tx without send so worker aborts.
                                    emit_wait_arm_reason("wait_transfer_failed");
                                    drop(transfer_tx);
                                    let _ = wait_cancel_reg.deregister(&wait_stamp_for_arm).await;
                                    Err(ContinuationError::ArmWorkerDropped)
                                }
                            }
                        }
                    }
                });
                #[cfg(any(test, feature = "test-utils"))]
                self.status_release_decision_gate.before_select().await;
                let decision = tokio::select! {
                    biased;
                    joined = &mut arm_task => match joined
                        .map_err(|_| ContinuationError::ArmWorkerDropped)??
                    {
                        ArmStatus::Suspended => StatusReleaseDecision::Suspended,
                        ArmStatus::Immediate(batch) => {
                            let _ = self.wait_cancel.deregister(&wait_stamp).await;
                            wait_guard.disarm();
                            return Ok(ProcessedStatus::plain(batch));
                        }
                    },
                    changed = cancel_rx.changed() => {
                        if changed.is_err()
                            || !crate::acp::delegation::wait_cancel::cancel_flag_set(&cancel_rx)
                        {
                            return Err(ContinuationError::ArmWorkerDropped);
                        }
                        StatusReleaseDecision::WaitCancelled(
                            crate::acp::delegation::wait_cancel::cancel_cause_of(&cancel_rx)
                                .unwrap_or(crate::acp::tool_watchdog::CancelCause::AutoTimeout),
                        )
                    }
                };
                match decision {
                    StatusReleaseDecision::WaitCancelled(cause) => {
                        // Signal pre-insert races; abort+join so transfer cannot
                        // complete after cancel (JoinHandle drop would detach).
                        waiter_closed_for_cancel.cancel();
                        arm_task.abort();
                        let _ = arm_task.await;
                        let _ = self.wait_cancel.deregister(&wait_stamp).await;
                        wait_guard.disarm();
                        Ok(ProcessedStatus::plain(DelegationStatusBatch::joined(
                            canonical_task_ids
                                .iter()
                                .map(|task_id| wait_cancel_report(task_id, cause))
                                .collect(),
                            DelegationWakeReason::Unavailable,
                            Vec::new(),
                        )))
                    }
                    StatusReleaseDecision::Suspended => {
                        wait_guard.disarm();
                        Ok(ProcessedStatus {
                            batch: self
                                .continuation_release_batch(
                                    &entry.parent_connection_id,
                                    parent_conversation_id,
                                    &canonical_task_ids,
                                )
                                .await,
                            release_owner: Some(release_owner),
                        })
                    }
                }
            }
        }
    }

    async fn continuation_release_batch(
        &self,
        parent_connection_id: &str,
        parent_conversation_id: i32,
        canonical_task_ids: &[String],
    ) -> DelegationStatusBatch {
        let tasks = self
            .broker
            .get_tasks_status_snapshot(
                parent_connection_id,
                Some(parent_conversation_id),
                canonical_task_ids,
            )
            .await;
        DelegationStatusBatch::joined(tasks, DelegationWakeReason::Unavailable, Vec::new())
    }

    /// Stable non-secret rejection for unauthorized or capability-denied
    /// parent-decision attempts.
    fn decision_unavailable(code: &str, message: &str) -> ParentDecisionResult {
        ParentDecisionResult::Rejected {
            code: code.to_string(),
            message: message.to_string(),
        }
    }

    /// Backs `request_parent_decision`. Token must advertise `coordination_v1`
    /// and role `DelegationChild`. Connection id bound to the token is the
    /// child's ACP connection (see injection).
    async fn process_parent_decision(
        &self,
        request: BrokerParentDecisionRequest,
    ) -> ParentDecisionResult {
        let Some(entry) = self.tokens.lookup(&request.token).await else {
            return Self::decision_unavailable(
                "unauthorized",
                "decision request is not authorized on this connection",
            );
        };
        if !entry.coordination_v1 {
            return Self::decision_unavailable(
                "coordination_unavailable",
                "delegation coordination is unavailable on this connection",
            );
        }
        if entry.role != CompanionRole::DelegationChild {
            return Self::decision_unavailable(
                "not_delegation_child",
                "only a live Codeg delegation child can request a parent decision",
            );
        }
        self.broker
            .request_parent_decision(
                &entry.parent_connection_id,
                &request.child_tool_call_id,
                &request.message,
            )
            .await
    }

    /// Backs `reply_to_delegation`. Any coordination-aware token may attempt
    /// a reply; Broker enforces direct-parent ownership.
    async fn process_reply_delegation(
        &self,
        request: BrokerReplyDelegationRequest,
    ) -> DelegationReplyResult {
        let Some(entry) = self.tokens.lookup(&request.token).await else {
            return DelegationReplyResult::Unauthorized;
        };
        if !entry.coordination_v1 {
            return DelegationReplyResult::Rejected {
                code: "coordination_unavailable".into(),
                message: "delegation coordination is unavailable on this connection".into(),
            };
        }
        let conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        self.broker
            .reply_to_delegation(
                &entry.parent_connection_id,
                conversation_id,
                &request.request_id,
                &request.reply,
            )
            .await
    }

    /// Backs the `cancel_delegation` tool. A `timeout` reason is explicitly
    /// non-canceling; every other reason validates the token, resolves the
    /// caller's parent, and cancels the task.
    async fn process_cancel_task(&self, req: BrokerCancelTaskRequest) -> DelegationTaskReport {
        if req.reason == CancelDelegationReason::Timeout {
            return timeout_cancel_guidance_report(&req.task_id);
        }
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return unknown_report(&req.task_id);
        };
        // Explicit task cancel (distinct from MCP request cancel).
        self.metrics.record_explicit_cancel(req.reason);
        crate::acp::delegation::metrics::DelegationAuditRecord::cancel(
            &entry.parent_connection_id,
            &req.task_id,
            req.reason,
        )
        .emit_cancel();
        // Same identity restoration as `process_status` — see the comment
        // there. `cancel_delegation` results are free-form text, so the
        // completion-time sniff can't cover this tool; the call-time rename
        // is its only identity source on identity-less hosts.
        let mut rename_input = serde_json::Map::new();
        rename_input.insert(
            "task_id".into(),
            serde_json::Value::String(req.task_id.clone()),
        );
        self.broker
            .rewrite_identityless_tool_call(
                &entry.parent_connection_id,
                crate::acp::delegation::CANCEL_TOOL_REWRITE_TITLE,
                serde_json::Value::Object(rename_input),
            )
            .await;
        let parent_conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        self.broker
            .cancel_task_by_id(
                &entry.parent_connection_id,
                parent_conversation_id,
                &req.task_id,
                req.reason.as_str(),
            )
            .await
    }

    /// Validate the token, resolve the caller's parent, and resume the task.
    /// Backs the `resume_delegation` tool. Unlike `delegate_to_agent`, the
    /// parent conversation is REQUIRED here even though the broker could
    /// technically look the child up without it: ownership of a resumable task
    /// is proven by the child row's `parent_id` matching the caller's current
    /// conversation, so a caller with no conversation has no claim to resume
    /// anything.
    async fn process_resume_task(&self, req: BrokerResumeTaskRequest) -> DelegationTaskReport {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return unknown_report(&req.task_id);
        };
        // Same call-time identity restoration as `process_status` /
        // `process_cancel_task`: like cancel, the resume result is free-form
        // report text with no stable prefix for the completion-time sniff, so
        // this rename is the only identity source on identity-less hosts.
        let mut rename_input = serde_json::Map::new();
        rename_input.insert(
            "task_id".into(),
            serde_json::Value::String(req.task_id.clone()),
        );
        if let Some(reason) = req.reason.as_deref() {
            rename_input.insert(
                "reason".into(),
                serde_json::Value::String(reason.to_string()),
            );
        }
        self.broker
            .rewrite_identityless_tool_call(
                &entry.parent_connection_id,
                crate::acp::delegation::RESUME_TOOL_REWRITE_TITLE,
                serde_json::Value::Object(rename_input),
            )
            .await;
        let Some(parent_conversation_id) = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await
        else {
            return cancel("parent has no active conversation");
        };
        self.broker
            .resume_delegation(ResumeDelegationRequest {
                parent_connection_id: entry.parent_connection_id,
                parent_conversation_id,
                task_id: req.task_id,
                reason: req.reason,
                external_handle: req.external_handle,
            })
            .await
    }

    /// Validate the token and resolve the `check_user_feedback` target: the
    /// caller's parent connection id. `None` on an invalid token — the LLM can't
    /// usefully distinguish "no notes" from "bad token", and we don't leak which.
    async fn feedback_target(&self, req: &BrokerFeedbackRequest) -> Option<String> {
        let entry = self.tokens.lookup(&req.token).await?;
        Some(entry.parent_connection_id)
    }

    /// Validate the token and resolve the `ask_user_question` target: the
    /// caller's parent connection id. `None` on an invalid token — the LLM gets
    /// a `declined` outcome (proceed with judgment), and we don't leak which.
    async fn ask_target(&self, req: &BrokerAskRequest) -> Option<String> {
        let entry = self.tokens.lookup(&req.token).await?;
        Some(entry.parent_connection_id)
    }

    /// Mark the named feedback notes delivered, after the companion confirms it
    /// returned them to the agent. Token-scoped to the parent connection. Unknown
    /// tokens are dropped (no LLM on the receiving end to react).
    async fn process_commit_feedback(&self, req: BrokerCommitFeedbackRequest) {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return;
        };
        self.feedback
            .commit_feedback_delivered(&entry.parent_connection_id, req.ids)
            .await;
    }

    /// Validate token + dispatch cancel to the broker. Unknown tokens and
    /// parent-mismatched cancels are silently dropped — there's no LLM on
    /// the receiving end of this method to react to errors.
    async fn process_cancel(&self, cancel: BrokerCancelRequest) {
        let Some(_entry) = self.tokens.lookup(&cancel.token).await else {
            return;
        };
        // MCP tools/call cancellation — not an explicit cancel_delegation.
        self.metrics.record_mcp_request_cancel();
        let reason = cancel
            .reason
            .unwrap_or_else(|| "mcp client canceled".into());
        self.broker
            .cancel_by_external_handle(&cancel.external_handle, reason)
            .await;
    }

    /// Validate the token and resolve the `get_session_info` target. An invalid
    /// token yields a `found:false` outcome (the LLM can't usefully distinguish it
    /// from a deleted session, and we don't leak which).
    ///
    /// SCOPE (deliberate, user-confirmed): the lookup is by codeg conversation id
    /// and is intentionally NOT scoped to the caller's parent connection or to the
    /// session ids actually referenced in the prompt — any non-deleted session
    /// resolves. This is sound in codeg's single-tenant trust model: there is no
    /// per-user isolation anywhere (desktop is one local user; server mode shares
    /// one `CODEG_TOKEN` + one data dir across an operator's devices), the user can
    /// already open every session in the UI, and the agent already has full
    /// filesystem access to every agent's raw session files via its own tools — so
    /// reading session metadata by id is strictly less capability than the agent
    /// already holds, not an escalation. The token gate above still prevents an
    /// unrelated process from reaching the broker at all.
    async fn process_session_info(&self, req: BrokerSessionRequest) -> SessionInfo {
        if self.tokens.lookup(&req.token).await.is_none() {
            return SessionInfo::not_found(req.session_id);
        }
        self.session_info
            .resolve(req.session_id, req.max_messages.unwrap_or(0))
            .await
    }

    async fn orchestration_binding_query_auth_context(
        &self,
        token: &str,
    ) -> Result<ParentWaitContext, OrchestrationBindingQueryAuthError> {
        let entry = self
            .tokens
            .lookup(token)
            .await
            .ok_or(OrchestrationBindingQueryAuthError::InvalidToken)?;
        if entry.role != CompanionRole::Root {
            return Err(OrchestrationBindingQueryAuthError::RootOnly);
        }
        if !entry.coordination_v1 {
            return Err(OrchestrationBindingQueryAuthError::CoordinationUnavailable);
        }
        self.parent_lookup
            .parent_wait_context(&entry.parent_connection_id)
            .await
            .ok_or(OrchestrationBindingQueryAuthError::NoActiveConversation)
    }

    async fn process_browser_tabs(&self, req: BrokerBrowserTabsRequest) -> BrowserTabsOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserTabsOutcome::default();
        }
        self.browser.list_tabs().await
    }

    /// Validate the token and read one shared page.
    ///
    /// An invalid token is told the tab does not exist — the same answer a
    /// wrong id gets, so a caller off the street cannot use the refusal codes
    /// to probe which tabs are open or which of them are shared.
    async fn process_browser_snapshot(
        &self,
        req: BrokerBrowserSnapshotRequest,
    ) -> BrowserSnapshotOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserSnapshotOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.snapshot(&req.tab_id, req.max_chars).await
    }

    /// Validate the token and act on one shared page. An invalid token gets
    /// the same "no such tab" a wrong id gets, for the reason given on
    /// [`Self::process_browser_snapshot`].
    async fn process_browser_act(&self, req: BrokerBrowserActRequest) -> BrowserActOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserActOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.act(&req.tab_id, req.request).await
    }

    /// Validate the token and read one shared page's console; an invalid
    /// token gets "no such tab", as everywhere here.
    async fn process_browser_console(
        &self,
        req: BrokerBrowserConsoleRequest,
    ) -> BrowserConsoleOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserConsoleOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.console(&req.tab_id, req.query).await
    }

    /// Validate the token and capture one shared page; an invalid token gets
    /// "no such tab", as everywhere here.
    async fn process_browser_capture(
        &self,
        req: BrokerBrowserCaptureRequest,
    ) -> BrowserCaptureOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserCaptureOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.capture(&req.tab_id, req.request).await
    }

    /// Validate the token and run one snippet on one shared page; an invalid
    /// token gets "no such tab", as everywhere here.
    ///
    /// Checking the token BEFORE the access impl matters more here than
    /// anywhere else on this surface: the impl is what raises the dialog, and
    /// a caller with no standing must not be able to put a question in front
    /// of the user at all.
    async fn process_browser_eval(&self, req: BrokerBrowserEvalRequest) -> BrowserEvalOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return BrowserEvalOutcome::refused(
                &req.tab_id,
                ERROR_NO_SUCH_TAB,
                format!("No browser tab {} is open.", req.tab_id),
            );
        }
        self.browser.eval(&req.tab_id, req.request).await
    }

    /// Validate the token and open / navigate / close one tab.
    ///
    /// The token is checked before the access impl, as everywhere here: an
    /// invalid one must not be able to open a tab on the user's screen, and
    /// hears the same "no such tab" every other unauthenticated round trip
    /// gets. An `Open` has no tab to name, so it hears the note instead —
    /// which reveals nothing either, being what a session with the browser
    /// switched off also hears.
    async fn process_browser_tab_op(&self, req: BrokerBrowserTabOpRequest) -> BrowserTabOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            let tab_id = req.op.tab_id();
            return BrowserTabOutcome::refused(
                tab_id,
                ERROR_NO_SUCH_TAB,
                match tab_id {
                    Some(tab_id) => format!("No browser tab {tab_id} is open."),
                    None => crate::acp::browser_tools::NO_BROWSER_NOTE.to_string(),
                },
            );
        }
        self.browser.tab_op(req.op).await
    }

    /// Validate the token and list the running applications. An invalid token
    /// hears what a runtime with no desktop hears: nothing is listed, so a
    /// caller that cannot prove it is a companion learns nothing about what
    /// is running.
    async fn process_computer_apps(&self, req: BrokerComputerAppsRequest) -> ComputerAppsOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return ComputerAppsOutcome::default();
        }
        self.computer.list_apps().await
    }

    /// Validate the token and list the windows. Same unauthenticated answer as
    /// the application listing.
    async fn process_computer_windows(
        &self,
        req: BrokerComputerWindowsRequest,
    ) -> ComputerWindowsOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return ComputerWindowsOutcome::default();
        }
        self.computer.list_windows(req.pid).await
    }

    /// An invalid token is told the window does not exist — the answer a
    /// wrong id gets — so the refusal codes cannot be used from outside to
    /// probe which windows exist or which are shared.
    async fn process_computer_capture(
        &self,
        req: BrokerComputerCaptureRequest,
    ) -> ComputerCaptureOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return ComputerCaptureOutcome::refused(
                &req.target_id,
                ERROR_NO_SUCH_TARGET,
                crate::acp::computer_tools::no_such_target_note(&req.target_id),
            );
        }
        self.computer
            .capture(&req.target_id, req.max_dimension)
            .await
    }

    async fn process_computer_snapshot(
        &self,
        req: BrokerComputerSnapshotRequest,
    ) -> ComputerSnapshotOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return ComputerSnapshotOutcome::refused(
                &req.target_id,
                ERROR_NO_SUCH_TARGET,
                crate::acp::computer_tools::no_such_target_note(&req.target_id),
            );
        }
        self.computer.snapshot(&req.target_id, req.request).await
    }

    async fn process_computer_verify(
        &self,
        req: BrokerComputerVerifyRequest,
    ) -> ComputerVerifyOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return ComputerVerifyOutcome::refused(
                &req.target_id,
                ERROR_NO_SUCH_TARGET,
                crate::acp::computer_tools::no_such_target_note(&req.target_id),
            );
        }
        self.computer.verify(&req.target_id, req.request).await
    }

    /// Same unauthenticated answer as a read: an invalid token is told the
    /// window does not exist, and nothing is done.
    async fn process_computer_act(&self, req: BrokerComputerActRequest) -> ComputerActOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return ComputerActOutcome::refused(
                &req.target_id,
                ERROR_NO_SUCH_TARGET,
                crate::acp::computer_tools::no_such_target_note(&req.target_id),
            );
        }
        self.computer
            .act(&req.target_id, req.request, req.delivery)
            .await
    }

    /// Validate the token and start the application. An invalid token hears
    /// what a runtime with no desktop hears, and nothing is started.
    async fn process_computer_launch(
        &self,
        req: BrokerComputerLaunchRequest,
    ) -> crate::acp::computer_tools::ComputerLaunchOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return crate::acp::computer_tools::ComputerLaunchOutcome::refused(
                crate::acp::computer_tools::ERROR_UNAVAILABLE,
                crate::acp::computer_tools::NO_DESKTOP_NOTE,
            );
        }
        self.computer.launch_app(req.name, req.key).await
    }

    /// Validate the token and read or write the clipboard. An invalid token
    /// hears what a runtime with no desktop hears, and nothing is done.
    async fn process_computer_clipboard(
        &self,
        req: BrokerComputerClipboardRequest,
    ) -> crate::acp::computer_tools::ComputerClipboardOutcome {
        if self.tokens.lookup(&req.token).await.is_none() {
            return crate::acp::computer_tools::ComputerClipboardOutcome::refused(
                crate::acp::computer_tools::ERROR_UNAVAILABLE,
                crate::acp::computer_tools::NO_DESKTOP_NOTE,
            );
        }
        self.computer.clipboard(req.op).await
    }

    /// Validate the token and hand the progress report to the task engine,
    /// which resolves the parent connection to its owning task + generation.
    async fn process_task_progress(&self, req: BrokerTaskProgressRequest) -> TaskReportAck {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return TaskReportAck::rejected("invalid token");
        };
        self.tasks
            .report_progress(&entry.parent_connection_id, &req.message)
            .await
    }

    /// Validate the token and hand the final verdict to the task engine.
    async fn process_task_complete(&self, req: BrokerTaskCompleteRequest) -> TaskReportAck {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return TaskReportAck::rejected("invalid token");
        };
        self.tasks
            .complete(
                &entry.parent_connection_id,
                &req.verdict,
                req.summary.as_deref(),
                &req.thread_replies,
            )
            .await
    }

    /// Validate the token and look up the schema `submit_result` takes on the
    /// caller's connection. An invalid token hears what a connection asked
    /// for no result hears.
    async fn process_result_schema(&self, req: BrokerResultSchemaRequest) -> Option<Value> {
        let entry = self.tokens.lookup(&req.token).await?;
        self.results.schema(&entry.parent_connection_id).await
    }

    /// Validate the token and check the result against the caller's schema.
    async fn process_submit_result(
        &self,
        req: BrokerSubmitResultRequest,
    ) -> crate::cli_run::output_schema::SubmitOutcome {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return crate::cli_run::output_schema::SubmitOutcome::not_asked();
        };
        self.results
            .submit(&entry.parent_connection_id, req.result)
            .await
    }

    /// Resolve the caller's [`AuthoringContext`] from its per-launch token: the
    /// conversation it is currently in (for defaulting the target project) plus
    /// the working directory recorded at injection. `None` when the token is
    /// invalid — the caller gets a soft refusal, not a leak of whether the token
    /// merely expired.
    async fn authoring_context(&self, token: &str) -> Option<AuthoringContext> {
        let entry = self.tokens.lookup(token).await?;
        let conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        Some(AuthoringContext {
            conversation_id,
            working_dir: entry.working_dir,
            host_reads_files: !entry.agent_hosts_tools,
        })
    }

    /// Validate the token and hand the automation spec to the authoring impl,
    /// which re-checks the feature flag before writing.
    async fn process_create_automation(
        &self,
        req: BrokerCreateAutomationRequest,
    ) -> AuthoringOutcome {
        let Some(ctx) = self.authoring_context(&req.token).await else {
            return AuthoringOutcome::rejected("automation", "invalid token");
        };
        self.authoring.create_automation(ctx, req.spec).await
    }

    /// Validate the token and hand the task spec to the authoring impl.
    async fn process_create_work_task(&self, req: BrokerCreateWorkTaskRequest) -> AuthoringOutcome {
        let Some(ctx) = self.authoring_context(&req.token).await else {
            return AuthoringOutcome::rejected("work_task", "invalid token");
        };
        self.authoring.create_work_task(ctx, req.spec).await
    }

    async fn process_orchestration_bindings(
        &self,
        req: BrokerOrchestrationBindingsRequest,
    ) -> Value {
        let parent = match self
            .orchestration_binding_query_auth_context(&req.token)
            .await
        {
            Ok(parent) => parent,
            Err(error) => return error.to_value(),
        };
        let Some(runs) = self.broker.run_store() else {
            return orchestration_binding_query_error_value(
                crate::acp::delegation::types::OrchestrationBindingQueryError::Failed,
            );
        };
        let page_limit = req.page_limit;
        if let Some(intent) = req.admission_intent.clone() {
            if parent.connection_incarnation.is_empty() {
                return orchestration_binding_query_error_value(
                    crate::acp::delegation::types::OrchestrationBindingQueryError::Failed,
                );
            }
            return match runs
                .prepare_orchestration_binding_admission(
                    parent.conversation_id,
                    &parent.connection_incarnation,
                    req.query(),
                    page_limit,
                    intent,
                )
                .await
            {
                Ok(envelope) => {
                    match &envelope.admission {
                        AdmissionPreparation::Prepared { .. } => self
                            .metrics
                            .record_ticket_outcome(
                            crate::acp::delegation::metrics::AdmissionTicketMetricOutcome::Issued,
                        ),
                        AdmissionPreparation::AlreadyAdmitted { .. } => {
                            self.metrics.record_ticket_outcome(
                                crate::acp::delegation::metrics::AdmissionTicketMetricOutcome::AlreadyAdmitted,
                            );
                            self.metrics.record_dispatch_intent_outcome(
                                crate::acp::delegation::metrics::DispatchIntentMetricOutcome::ExactReplay,
                            );
                        }
                    }
                    serde_json::to_value(envelope).unwrap_or_else(|_| {
                        orchestration_binding_query_error_value(
                            crate::acp::delegation::types::OrchestrationBindingQueryError::Failed,
                        )
                    })
                }
                Err(error) => {
                    if error
                        == crate::acp::delegation::types::OrchestrationBindingQueryError::DispatchIntentConflict
                    {
                        self.metrics.record_dispatch_intent_outcome(
                            crate::acp::delegation::metrics::DispatchIntentMetricOutcome::Conflict,
                        );
                    }
                    orchestration_binding_query_error_value(error)
                }
            };
        }
        match runs
            .get_orchestration_binding_page_with_limit(
                parent.conversation_id,
                req.query(),
                page_limit,
            )
            .await
        {
            Ok(page) => serde_json::to_value(page).unwrap_or_else(|_| {
                orchestration_binding_query_error_value(
                    crate::acp::delegation::types::OrchestrationBindingQueryError::Failed,
                )
            }),
            Err(error) => orchestration_binding_query_error_value(error),
        }
    }

    /// Validate the token and hand the call to the personal agent's engine,
    /// which answers only its own current connection. The socket is gated by
    /// the token alone and `--features` is a string in the agent's MCP config,
    /// so hiding the tools from every other companion is not enough: the
    /// engine re-checks that the caller is the personal agent.
    async fn process_personal_agent(
        &self,
        req: crate::acp::delegation::transport::BrokerPersonalAgentRequest,
    ) -> crate::personal_agent::tools::ToolOutcome {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return crate::personal_agent::tools::ToolOutcome::refused("invalid token");
        };
        crate::personal_agent::tools::call(&entry.parent_connection_id, &req.tool, req.arguments)
            .await
    }

    /// Auth + Root/`workflow_v2` gate for workflow mutation/recovery tools.
    async fn workflow_auth_context(
        &self,
        token: &str,
    ) -> Result<(TokenEntry, i32), WorkflowWireError> {
        let entry = self
            .tokens
            .lookup(token)
            .await
            .ok_or(WorkflowWireError::InvalidToken)?;
        if !entry.workflow_v2 {
            return Err(WorkflowWireError::FeatureDisabled);
        }
        if entry.role != CompanionRole::Root {
            return Err(WorkflowWireError::RootOnly);
        }
        let parent_conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await
            .ok_or(WorkflowWireError::NoActiveConversation)?;
        Ok((entry, parent_conversation_id))
    }

    async fn process_publish_workflow(&self, req: BrokerPublishWorkflowRequest) -> Value {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return WorkflowWireError::InvalidToken.to_value();
        };
        let parent_conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        let error = match (self.broker.run_store(), parent_conversation_id) {
            (Some(runs), Some(parent_conversation_id)) => {
                match workflow_v2_publication_retired_for_conversation(
                    &runs.db().conn,
                    parent_conversation_id,
                )
                .await
                {
                    Ok(error) => error,
                    Err(error @ WorkflowStoreError::WorkflowIdentityCorrupt { .. }) => error,
                    Err(_) => WorkflowStoreError::workflow_v2_retired_with_navigation(
                        parent_conversation_id,
                    ),
                }
            }
            (None, Some(parent_conversation_id)) => {
                WorkflowStoreError::workflow_v2_retired_with_navigation(parent_conversation_id)
            }
            _ => WorkflowStoreError::workflow_v2_retired(),
        };
        workflow_store_error_value(error)
    }

    async fn retired_workflow_error_for_entry(&self, entry: &TokenEntry) -> WorkflowStoreError {
        let conversation_id = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await;
        match (self.broker.run_store(), conversation_id) {
            (Some(runs), Some(conversation_id)) => {
                match workflow_v2_retired_for_conversation(&runs.db().conn, conversation_id).await {
                    Ok(error) => error,
                    Err(error @ WorkflowStoreError::WorkflowIdentityCorrupt { .. }) => error,
                    Err(_) => {
                        WorkflowStoreError::workflow_v2_retired_with_navigation(conversation_id)
                    }
                }
            }
            (None, Some(conversation_id)) => {
                WorkflowStoreError::workflow_v2_retired_with_navigation(conversation_id)
            }
            _ => WorkflowStoreError::workflow_v2_retired(),
        }
    }

    async fn process_register_simple_workflow(
        &self,
        req: BrokerRegisterSimpleWorkflowRequest,
    ) -> Value {
        let entry = match self.tokens.lookup(&req.token).await {
            Some(entry) => entry,
            None => return WorkflowWireError::InvalidToken.to_value(),
        };
        if entry.role != CompanionRole::Root {
            return WorkflowWireError::RootOnly.to_value();
        }
        let parent_conversation_id = match self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await
        {
            Some(id) => id,
            None => return WorkflowWireError::NoActiveConversation.to_value(),
        };
        let Some(runs) = self.broker.run_store() else {
            return WorkflowWireError::StoreUnavailable.to_value();
        };
        match register_simple_workflow_with_design(
            &runs.db().conn,
            parent_conversation_id,
            &req.plan_rel_path,
            req.progress_rel_path.as_deref(),
            req.design_rel_path.as_ref().map(|path| path.as_deref()),
        )
        .await
        {
            Ok(registration) => {
                if registration.created || registration.updated {
                    emit_workflow_compatibility_nudge(
                        &self.workflow_emitter,
                        parent_conversation_id,
                    );
                }
                let registration_mode = if registration.created {
                    "created"
                } else if registration.updated {
                    "updated"
                } else {
                    "unchanged"
                };
                serde_json::json!({
                    "plan_rel_path": registration.descriptor.plan_rel_path,
                    "progress_rel_path": registration.descriptor.progress_rel_path,
                    "design_rel_path": registration.descriptor.design_rel_path,
                    "registration_mode": registration_mode,
                    "idempotent_replay": !registration.created && !registration.updated,
                })
            }
            Err(error) => serde_json::json!({
                "error": {
                    "code": error.code(),
                    "message": error.to_string(),
                }
            }),
        }
    }

    async fn process_settle_workflow(&self, req: BrokerSettleWorkflowRequest) -> Value {
        let parent_conversation_id = match self.workflow_auth_context(&req.token).await {
            Ok((_, id)) => id,
            Err(e) => return e.to_value(),
        };
        let Some(runs) = self.broker.run_store() else {
            return WorkflowWireError::StoreUnavailable.to_value();
        };
        let expected_review_round = match (req.expected_review_round, req.expected_gate_cycle) {
            (Some(round), Some(cycle)) if round != cycle => {
                return WorkflowWireError::InvalidArguments(
                    "expected_review_round and expected_gate_cycle disagree".into(),
                )
                .to_value()
            }
            (round, cycle) => round.or(cycle),
        };
        let expected_outcome = match req.expected_outcome.as_deref() {
            Some(value) => match parse_gate_settlement_outcome(value) {
                Ok(outcome) => Some(outcome),
                Err(message) => return WorkflowWireError::InvalidArguments(message).to_value(),
            },
            None => None,
        };
        let result = settle_workflow_gate_v2_core(
            runs.db(),
            &self.workflow_emitter,
            parent_conversation_id,
            SettleWorkflowV2Request {
                workflow_id: req.workflow_id,
                gate_id: req.gate_id,
                expected_graph_revision: req.expected_graph_revision,
                expected_review_round,
                expected_outcome,
                summary: req.summary,
                recovery_authorization_id: req.recovery_authorization_id,
            },
        )
        .await;
        match result {
            Ok(r) => {
                if let Some(action) = r.plan_next_action {
                    self.metrics.record_completion_plan_reducer(
                        action,
                        r.stagnation_count,
                        r.rewrite_used,
                    );
                    self.metrics.record_completion_continuation(
                        crate::acp::delegation::metrics::CompletionContinuationReason::PlanReview,
                    );
                }
                if let Some(observation) = r.plan_metric_observation {
                    self.metrics.record_completion_plan_classification(
                        observation.change,
                        observation.localized_intersection,
                        observation.lineage_reset,
                    );
                    self.metrics
                        .record_completion_sibling_reruns(observation.sibling_reruns);
                }
                serde_json::to_value(r).unwrap_or_else(|e| {
                    WorkflowWireError::Internal(format!("serialize settle result: {e}")).to_value()
                })
            }
            Err(e) => workflow_store_error_value(e),
        }
    }

    async fn process_complete_work(&self, req: BrokerCompleteWorkRequest) -> Value {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return completion_work_error_value(
                "completion_tool_unauthorized",
                "completion tool is not authorized for this live child",
            );
        };
        workflow_store_error_value(self.retired_workflow_error_for_entry(&entry).await)
    }

    #[cfg(test)]
    async fn process_complete_work_fixture(&self, req: BrokerCompleteWorkRequest) -> Value {
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return completion_work_error_value(
                "completion_tool_unauthorized",
                "completion tool is not authorized for this live child",
            );
        };
        if !entry.completion_v2 || entry.role != CompanionRole::DelegationChild {
            return completion_work_error_value(
                "completion_tool_unauthorized",
                "completion tool is not authorized for this live child",
            );
        }
        let Some(task_id) = entry.bound_task_id.as_deref() else {
            return completion_work_error_value(
                "completion_tool_unauthorized",
                "completion tool is not authorized for this live child",
            );
        };
        let Some(runs) = self.broker.run_store() else {
            return completion_work_error_value(
                "completion_tool_unauthorized",
                "completion tool is not authorized for this live child",
            );
        };
        let result = crate::acp::delegation::workflow::with_historical_workflow_fixture_mutations(
            accept_complete_work_txn(
                runs.db(),
                task_id,
                &entry.parent_connection_id,
                &req.child_tool_call_id,
                &req.request,
            ),
        )
        .await;
        match result {
            Ok(intent) => {
                if let Ok(Some(context)) = runs.terminal_completion_resolver_context(task_id).await
                {
                    self.metrics.record_completion_tool_accepted(context.role);
                }
                serde_json::to_value(intent).unwrap_or_else(|error| {
                    completion_work_error_value("persistence", &error.to_string())
                })
            }
            Err(error) => completion_work_error_value(error.code(), &error.to_string()),
        }
    }

    async fn process_get_workflow_state(&self, req: BrokerGetWorkflowStateRequest) -> Value {
        let parent_conversation_id = match self.workflow_auth_context(&req.token).await {
            Ok((_, id)) => id,
            Err(e) => return e.to_value(),
        };
        let Some(runs) = self.broker.run_store() else {
            return WorkflowWireError::StoreUnavailable.to_value();
        };
        let state = match get_workflow_state_core(
            runs.db(),
            parent_conversation_id,
            req.workflow_id.as_deref(),
        )
        .await
        {
            Ok(state) => state,
            Err(error) => return workflow_store_error_value(error),
        };
        match require_v2_mutation(
            state.completion_protocol.version,
            &state.completion_protocol.mode,
        ) {
            Ok(()) => {}
            Err(
                WorkflowStoreError::LegacyCompletionProtocolReadOnly
                | WorkflowStoreError::WorkflowV2Retired { .. },
            ) => {
                return serde_json::to_value(state).unwrap_or_else(|error| {
                    WorkflowWireError::Internal(format!(
                        "serialize historical workflow state: {error}"
                    ))
                    .to_value()
                });
            }
            Err(error) => return workflow_store_error_value(error),
        }
        match guard_current_final_delivery_core(
            runs.db(),
            &self.workflow_emitter,
            parent_conversation_id,
            req.workflow_id.as_deref(),
        )
        .await
        {
            Ok(Some(FinalDeliveryGuardResult::Ready(_))) | Ok(None) => {}
            Ok(Some(FinalDeliveryGuardResult::Rejected(diagnostic)))
            | Ok(Some(FinalDeliveryGuardResult::Reopened { diagnostic, .. })) => {
                return serde_json::json!({
                    "error": {
                        "code": diagnostic.code(),
                        "message": diagnostic.to_string(),
                    }
                });
            }
            Err(error) => return workflow_store_error_value(error),
        }
        match get_workflow_state_core(
            runs.db(),
            parent_conversation_id,
            req.workflow_id.as_deref(),
        )
        .await
        {
            Ok(r) => serde_json::to_value(r).unwrap_or_else(|e| {
                WorkflowWireError::Internal(format!("serialize workflow state: {e}")).to_value()
            }),
            Err(e) => workflow_store_error_value(e),
        }
    }

    async fn process_recovery_authorization(
        &self,
        req: BrokerRecoveryAuthorizationRequest,
        cancelled: CancellationToken,
    ) -> Value {
        if let Err(message) = validate_correlation_id(&req.correlation_id) {
            return recovery_wire_error("invalid_correlation_id", &message);
        }
        let Some(entry) = self.tokens.lookup(&req.token).await else {
            return recovery_wire_error("invalid_token", "invalid token");
        };
        let Some(parent_conversation_id) = self
            .parent_lookup
            .current_conversation_id(&entry.parent_connection_id)
            .await
        else {
            return recovery_wire_error(
                "no_active_conversation",
                "parent has no active conversation",
            );
        };
        let Some(service) = self.recovery_authorizations.as_ref() else {
            return recovery_wire_error(
                "store_unavailable",
                "recovery authorization store is unavailable",
            );
        };

        let challenge = match req.subject_kind {
            RecoverySubjectKind::DelegationTask => {
                if !entry.coordination_v1 {
                    return recovery_wire_error(
                        "feature_disabled",
                        "delegation recovery is not enabled",
                    );
                }
                if req.proposed_user_reason.is_some() {
                    return recovery_wire_error(
                        "invalid_arguments",
                        "proposed_user_reason is not accepted for delegation recovery",
                    );
                }
                match self
                    .delegation_recovery_challenge(parent_conversation_id, &req.subject_id)
                    .await
                {
                    Ok(challenge) => challenge,
                    Err(error) => return error,
                }
            }
            RecoverySubjectKind::Workflow => {
                if !entry.workflow_v2 {
                    return recovery_wire_error(
                        "feature_disabled",
                        "workflow_v2 is not enabled for this companion",
                    );
                }
                if entry.role != CompanionRole::Root {
                    return recovery_wire_error(
                        "root_only",
                        "workflow recovery authorization is Root-only",
                    );
                }
                match self
                    .workflow_recovery_challenge(
                        parent_conversation_id,
                        &req.subject_id,
                        req.proposed_user_reason.as_deref(),
                    )
                    .await
                {
                    Ok(challenge) => challenge,
                    Err(error) => return error,
                }
            }
        };

        let prepared = match service.prepare(challenge.clone()).await {
            Ok(prepared) => prepared,
            Err(error) => return recovery_authorization_error_value(error),
        };
        match prepared {
            PreparedAuthorization::ExistingApproved(result) => {
                recovery_authorization_result_value(&result, true)
            }
            PreparedAuthorization::Pending {
                row,
                newly_created: false,
            } => match service
                .wait_for_resolution(&row.authorization_id, cancelled)
                .await
            {
                Ok(result) => recovery_authorization_result_value(&result, true),
                Err(error) => recovery_authorization_error_value(error),
            },
            PreparedAuthorization::Pending {
                row,
                newly_created: true,
            } => {
                self.drive_new_recovery_question(
                    service,
                    &entry.parent_connection_id,
                    &challenge,
                    row.authorization_id,
                    cancelled,
                )
                .await
            }
            PreparedAuthorization::NotRequired { .. } => recovery_wire_error(
                "recovery_authorization_not_required",
                "central recovery policy does not require authorization",
            ),
            PreparedAuthorization::HardStop { code } => recovery_wire_error(
                "recovery_authorization_blocked",
                &format!("central recovery policy blocked authorization: {code}"),
            ),
        }
    }

    async fn delegation_recovery_challenge(
        &self,
        parent_conversation_id: i32,
        task_id: &str,
    ) -> Result<RecoveryChallenge, Value> {
        let Some(runs) = self.broker.run_store() else {
            return Err(recovery_wire_error(
                "store_unavailable",
                "delegation run store is unavailable",
            ));
        };
        let target = runs
            .load_by_task_id(task_id)
            .await
            .map_err(|_| {
                recovery_wire_error("recovery_subject_load_failed", "failed to load task")
            })?
            .ok_or_else(|| {
                recovery_wire_error("recovery_subject_not_found", "task was not found")
            })?;
        if target.parent_conversation_id != parent_conversation_id {
            return Err(recovery_wire_error(
                "recovery_subject_not_owned",
                "task is not directly owned by this caller",
            ));
        }
        if let Some(binding) = delegation_workflow_run_binding::Entity::find_by_id(task_id)
            .one(&runs.db().conn)
            .await
            .map_err(|error| {
                workflow_store_error_value(WorkflowStoreError::Persistence(error.to_string()))
            })?
        {
            let (version, mode) =
                load_completion_protocol_header(&runs.db().conn, &binding.workflow_id)
                    .await
                    .map_err(workflow_store_error_value)?
                    .ok_or_else(|| {
                        workflow_store_error_value(WorkflowStoreError::NotFound(
                            binding.workflow_id.clone(),
                        ))
                    })?;
            require_v2_mutation(version, &mode).map_err(workflow_store_error_value)?;
        }
        let eligibility = runs
            .build_continue_eligibility(&target)
            .await
            .map_err(|_| {
                recovery_wire_error(
                    "recovery_subject_load_failed",
                    "failed to derive task recovery state",
                )
            })?;
        let decision = decide_delegation_recovery(
            &recovery_source_from_continue_eligibility(&eligibility),
            &RecoveryRailSnapshot {
                agent_supports_reuse: eligibility.agent_supports_reuse,
                unexpected_continue_budget_available: eligibility
                    .unexpected_continue_budget_available,
                replacement_budget_available: eligibility.replacement_budget_available,
            },
            RequestedRecoveryOperation::Inspect,
        );
        if !decision.requires_authorization() {
            return Err(recovery_wire_error(
                "recovery_authorization_not_required",
                "central recovery policy does not project a confirmable action",
            ));
        }
        let (allowed_action, operation) = match decision.proposed_action() {
            Some(RecoveryAction::Continue { .. }) => (
                RecoveryAllowedAction::Continue,
                RequestedRecoveryOperation::Continue,
            ),
            Some(RecoveryAction::FreshDispatch) => (
                RecoveryAllowedAction::FreshDispatch,
                RequestedRecoveryOperation::FreshDispatch,
            ),
            Some(RecoveryAction::Replace { replacement_reason }) => (
                RecoveryAllowedAction::Replace,
                RequestedRecoveryOperation::Replace { replacement_reason },
            ),
            None => {
                return Err(recovery_wire_error(
                    "recovery_authorization_not_required",
                    "central recovery policy does not project an action",
                ))
            }
        };
        Ok(RecoveryChallenge {
            parent_conversation_id,
            subject_kind: RecoverySubjectKind::DelegationTask,
            subject_id: target.task_id.clone(),
            delegation_identity: Some(DelegationAuthorizationIdentity {
                source_task_id: target.task_id,
                child_conversation_id: Some(target.child_conversation_id),
                lineage_root_task_id: target.lineage_root_task_id,
                work_unit_key: target.work_unit_key,
            }),
            source_state_fingerprint: decision.source_state_fingerprint.clone(),
            allowed_action,
            action_payload: recovery_action_payload(&operation),
            cause_code: serialized_recovery_code(&decision.cause_code),
            risk_class: serialized_recovery_code(&decision.risk_class),
            display_reason: None,
        })
    }

    async fn workflow_recovery_challenge(
        &self,
        parent_conversation_id: i32,
        workflow_id: &str,
        proposed_user_reason: Option<&str>,
    ) -> Result<RecoveryChallenge, Value> {
        let Some(runs) = self.broker.run_store() else {
            return Err(recovery_wire_error(
                "store_unavailable",
                "workflow store is unavailable",
            ));
        };
        if let Some(reason) = proposed_user_reason {
            if reason.trim().is_empty() || reason.len() > 4096 {
                return Err(recovery_wire_error(
                    "invalid_arguments",
                    "proposed_user_reason must be nonblank and at most 4096 UTF-8 bytes",
                ));
            }
        }
        let owner = delegation_workflow::Entity::find_by_id(workflow_id.to_string())
            .select_only()
            .column(delegation_workflow::Column::ParentConversationId)
            .into_tuple::<i32>()
            .one(&runs.db().conn)
            .await
            .map_err(|error| {
                workflow_store_error_value(WorkflowStoreError::Persistence(error.to_string()))
            })?
            .ok_or_else(|| {
                recovery_wire_error("recovery_subject_not_found", "workflow was not found")
            })?;
        if owner != parent_conversation_id {
            return Err(recovery_wire_error(
                "recovery_subject_not_owned",
                "workflow is not owned by this caller",
            ));
        }
        let (version, mode) = load_completion_protocol_header(&runs.db().conn, workflow_id)
            .await
            .map_err(workflow_store_error_value)?
            .ok_or_else(|| {
                recovery_wire_error("recovery_subject_not_found", "workflow was not found")
            })?;
        require_v2_mutation(version, &mode).map_err(workflow_store_error_value)?;
        let header = delegation_workflow::Entity::find_by_id(workflow_id.to_string())
            .one(&runs.db().conn)
            .await
            .map_err(|error| {
                workflow_store_error_value(WorkflowStoreError::Persistence(error.to_string()))
            })?
            .ok_or_else(|| {
                recovery_wire_error("recovery_subject_not_found", "workflow was not found")
            })?;
        let snapshot =
            crate::acp::delegation::workflow::store::load_workflow_recovery_snapshot_conn(
                &runs.db().conn,
                &header,
                proposed_user_reason,
            )
            .await
            .map_err(workflow_store_error_value)?;
        let decision = decide_workflow_recovery(&snapshot);
        if !decision.requires_authorization() {
            return Err(recovery_wire_error(
                "recovery_authorization_not_required",
                "central workflow policy does not project a confirmable action",
            ));
        }
        let (allowed_action, display_reason) = match &decision.disposition {
            WorkflowRecoveryDisposition::Recover { .. } => {
                if proposed_user_reason.is_some() {
                    return Err(recovery_wire_error(
                        "invalid_arguments",
                        "proposed_user_reason is not accepted for generic workflow recovery",
                    ));
                }
                (RecoveryAllowedAction::RecoverWorkflow, None)
            }
            WorkflowRecoveryDisposition::ResetPlanLineage => (
                RecoveryAllowedAction::ResetPlanLineage,
                proposed_user_reason.map(str::to_string),
            ),
            _ => {
                return Err(recovery_wire_error(
                    "recovery_authorization_not_required",
                    "central workflow policy does not project an action",
                ))
            }
        };
        Ok(RecoveryChallenge {
            parent_conversation_id,
            subject_kind: RecoverySubjectKind::Workflow,
            subject_id: workflow_id.to_string(),
            delegation_identity: None,
            source_state_fingerprint: decision.source_state_fingerprint.clone(),
            allowed_action,
            action_payload: decision
                .action_payload()
                .expect("authorized workflow decision has action payload"),
            cause_code: decision.cause_code.as_str().to_string(),
            risk_class: decision.risk_class.as_str().to_string(),
            display_reason,
        })
    }

    async fn drive_new_recovery_question(
        &self,
        service: &RecoveryAuthorizationService,
        parent_connection_id: &str,
        challenge: &RecoveryChallenge,
        authorization_id: String,
        cancelled: CancellationToken,
    ) -> Value {
        let Some(metadata) =
            derive_recovery_action_metadata(challenge.allowed_action, &challenge.action_payload)
        else {
            return recovery_wire_error(
                "recovery_authorization_contract_invalid",
                "derived recovery action payload is invalid",
            );
        };
        let questions = vec![QuestionSpec {
            id: uuid::Uuid::new_v4().to_string(),
            question: "recovery_authorization".to_string(),
            header: "Recovery".to_string(),
            multi_select: false,
            options: vec![
                QuestionOption {
                    label: RECOVERY_APPROVE_LABEL.to_string(),
                    description: String::new(),
                },
                QuestionOption {
                    label: RECOVERY_DECLINE_LABEL.to_string(),
                    description: String::new(),
                },
            ],
            is_secret: false,
            recovery: Some(RecoveryQuestionPresentation {
                subject: challenge.subject_kind.as_str().to_string(),
                action: challenge.allowed_action.as_str().to_string(),
                target: metadata.target_code.to_string(),
                cause: challenge.cause_code.clone(),
                risk: challenge.risk_class.clone(),
                display_reason: challenge.display_reason.clone(),
            }),
            allow_other: false,
        }];
        let Some(registration) = self
            .questions
            .register_question(parent_connection_id, questions)
            .await
        else {
            let _ = service
                .abandon_until_terminal(&authorization_id, None)
                .await;
            return recovery_wire_error(
                "recovery_authorization_blocked",
                "recovery question could not be registered",
            );
        };
        if let Err(error) = service
            .bind_question(&authorization_id, &registration.question_id)
            .await
        {
            self.questions
                .cancel_question(parent_connection_id, &registration.question_id)
                .await;
            let _ = service
                .abandon_until_terminal(&authorization_id, None)
                .await;
            return recovery_authorization_error_value(error);
        }

        let question_id = registration.question_id;
        let outcome = tokio::select! {
            biased;
            _ = cancelled.cancelled() => None,
            outcome = registration.answer_rx => outcome.ok(),
        };
        match outcome {
            Some(outcome) => match service.resolve_question(&authorization_id, outcome).await {
                Ok(result) => recovery_authorization_result_value(&result, false),
                Err(error) => recovery_authorization_error_value(error),
            },
            None => {
                self.questions
                    .cancel_question(parent_connection_id, &question_id)
                    .await;
                match service
                    .abandon_question(&authorization_id, &question_id)
                    .await
                {
                    Ok(()) => match service.get(&authorization_id).await {
                        Ok(row) => recovery_authorization_row_value(&row, false),
                        Err(error) => recovery_authorization_error_value(error),
                    },
                    Err(error) => recovery_authorization_error_value(error),
                }
            }
        }
    }

    async fn process_recover_workflow(&self, req: BrokerRecoverWorkflowRequest) -> Value {
        if let Err(message) = validate_correlation_id(&req.correlation_id) {
            return recovery_wire_error("invalid_correlation_id", &message);
        }
        let parent_conversation_id = match self.workflow_auth_context(&req.token).await {
            Ok((_, id)) => id,
            Err(error) => return error.to_value(),
        };
        let Some(runs) = self.broker.run_store() else {
            return WorkflowWireError::StoreUnavailable.to_value();
        };
        match recover_workflow_core(
            runs.db(),
            &self.workflow_emitter,
            parent_conversation_id,
            RecoverWorkflowRequest {
                workflow_id: req.workflow_id,
                recovery_authorization_id: req.recovery_authorization_id,
                expected_manifest_revision: req.expected_manifest_revision,
                correlation_id: req.correlation_id,
            },
        )
        .await
        {
            Ok(result) => serde_json::to_value(result).unwrap_or_else(|error| {
                WorkflowWireError::Internal(format!("serialize recover workflow result: {error}"))
                    .to_value()
            }),
            Err(error) => workflow_store_error_value(error),
        }
    }

    /// The roster for the companion's schema. A bad token gets an error
    /// payload rather than a dropped connection: the companion must always get
    /// an answer from a listener that understands the message.
    async fn process_list_assistants(&self, req: BrokerListAssistantsRequest) -> serde_json::Value {
        if self.tokens.lookup(&req.token).await.is_none() {
            return serde_json::json!({ "assistants": [], "error": "invalid token" });
        }
        serde_json::json!({ "assistants": self.broker.assistant_roster().await })
    }

    async fn process(&self, req: BrokerRequest) -> DelegationTaskReport {
        // continue_delegation: tagged by companion or shape (task_id + task,
        // no agent_type). Must run before agent_type is required.
        let is_continue = req.input.get("_codeg_tool").and_then(|v| v.as_str())
            == Some("continue_delegation")
            || (req.input.get("task_id").is_some()
                && req.input.get("agent_type").is_none()
                && req.input.get("task").is_some());

        let admission = match parse_admission_ticket_v1_request(&req.input) {
            Ok(pair) => pair,
            Err(message) => {
                return report_failed("orchestration_admission_ticket_missing", message)
            }
        };

        // Correlation resolution order (design): non-empty host `_meta.tool_use_id`
        // is authoritative and does not require argument-based correlation.
        // Only when the host id is empty do we validate/require correlation_id
        // grammar (malformed / explicit null → fail closed here).
        // Whitespace-only ids are absent, but every nonblank host id is an
        // opaque identity and must retain its original bytes.
        let parent_tool_use_id = if req.parent_tool_use_id.trim().is_empty() {
            String::new()
        } else {
            req.parent_tool_use_id
        };
        let host_tool_id_present = !parent_tool_use_id.is_empty();
        let correlation_id = if host_tool_id_present {
            // Best-effort forward of a valid correlation_id; ignore malformed.
            parse_correlation_id(&req.input).ok().flatten()
        } else {
            match parse_correlation_id(&req.input) {
                Ok(id) => id,
                Err(_) => {
                    let entry = if is_continue {
                        CorrelationEntryPoint::ContinueDelegation
                    } else {
                        CorrelationEntryPoint::DelegateToAgent
                    };
                    let message = correlation_error_message(CorrelationFailureKind::Missing, entry);
                    return report_failed(CorrelationFailureKind::Missing.wire_code(), &message);
                }
            }
        };

        // Token + parent_connection_id consistency check. Treat both as
        // "canceled" since the LLM can't usefully react to either.
        let entry = match self.tokens.lookup(&req.token).await {
            Some(e) => e,
            None => return cancel("invalid token"),
        };
        if entry.parent_connection_id != req.parent_connection_id {
            return cancel("token does not match parent connection");
        }

        // Resolve the parent's current conversation. Without one the broker
        // cannot link the child row to the parent.
        let parent_context = match self
            .parent_lookup
            .parent_wait_context(&req.parent_connection_id)
            .await
        {
            Some(context) => context,
            None => return cancel("parent has no active conversation"),
        };
        let parent_conversation_id = parent_context.conversation_id;
        let connection_incarnation = parent_context.connection_incarnation;

        let orchestration_binding = match parse_orchestration_binding(&req.input) {
            Ok(binding) => binding,
            Err(message) => return report_failed("orchestration_binding_invalid", &message),
        };

        let work_unit_key = match parse_work_unit_key(&req.input) {
            Ok(key) => key,
            Err(message) => return report_failed("invalid_work_unit_key", &message),
        };

        let recovery_authorization_id = match parse_recovery_authorization_id(&req.input) {
            Ok(id) => id,
            Err(message) => return report_failed("invalid_recovery_authorization_id", &message),
        };

        if is_continue {
            let target_task_id = match req.input.get("task_id").and_then(|v| v.as_str()) {
                Some(s) if !s.trim().is_empty() => s.trim().to_string(),
                _ => {
                    return report_failed("not_found", "missing or empty task_id");
                }
            };
            let continue_task = match req.input.get("task").and_then(|v| v.as_str()) {
                Some(s) if !s.trim().is_empty() => s.to_string(),
                _ => {
                    return report_failed("invalid_working_dir", "missing or empty task");
                }
            };
            let continue_req = crate::acp::delegation::types::ContinueDelegationRequest {
                parent_connection_id: req.parent_connection_id,
                parent_conversation_id,
                parent_tool_use_id,
                target_task_id,
                task: continue_task,
                work_unit_key,
                external_handle: req.external_handle,
                correlation_id,
                dispatch_intent_id: admission
                    .as_ref()
                    .map(|pair| pair.dispatch_intent_id.clone()),
                admission_ticket: admission.map(|pair| pair.admission_ticket),
                recovery_authorization_id,
                orchestration_binding,
            };
            return self
                .broker
                .continue_delegation_for_incarnation(continue_req, &connection_incarnation)
                .await;
        }

        // 3. Parse the delegate_to_agent arguments. Schema validation lives
        //    on the LLM side; we only enforce what the broker can't. An
        //    `assistant_id` wins over `agent_type` and is resolved NOW, from
        //    the database: the assistant supplies the agent, its options and
        //    its brief, frozen for this run.
        let (agent_type, assistant) = match delegation_target_from_args(&req.input) {
            Ok(DelegationTarget::Agent(agent_type)) => (agent_type, None),
            Ok(DelegationTarget::Bot(uid)) => match self.broker.resolve_bot(&uid).await {
                Some((agent_type, assistant)) => (agent_type, Some(assistant)),
                None => return self.assistant_not_found(&uid).await,
            },
            Ok(DelegationTarget::Assistant(id)) => match self.broker.resolve_assistant(id).await {
                Some((agent_type, assistant)) => (agent_type, Some(assistant)),
                None => return self.assistant_not_found(&id.to_string()).await,
            },
            Err(DelegationTargetError::InvalidBot(raw))
            | Err(DelegationTargetError::InvalidAssistantId(raw)) => {
                return self.assistant_not_found(&raw).await;
            }
            Err(DelegationTargetError::InvalidAgentType(raw)) => return invalid_agent_type(&raw),
            Err(DelegationTargetError::Missing) => {
                return report_failed(
                    "invalid_agent_type",
                    "missing agent_type (or assistant_id, to delegate to an assistant)",
                );
            }
        };
        let task = match req.input.get("task").and_then(|v| v.as_str()) {
            Some(s) if !s.trim().is_empty() => s.to_string(),
            _ => {
                return report_failed("invalid_working_dir", "missing or empty task");
            }
        };
        let profile_id = match req.input.get("profile_id") {
            None => None,
            Some(value) => match value.as_str().map(str::trim) {
                Some(id) if uuid::Uuid::parse_str(id).is_ok() => Some(id.to_string()),
                _ => {
                    return report_failed(
                        "invalid_delegation_profile",
                        "profile_id must be a valid UUID",
                    );
                }
            },
        };
        if req
            .input
            .get("profile_label")
            .is_some_and(|value| !value.is_string())
        {
            return report_failed(
                "invalid_delegation_profile",
                "profile_label must be a string",
            );
        }
        // The `working_dir` the LLM explicitly passed (before defaulting),
        // used by the broker's correlation key. `None` when omitted —
        // symmetric with the ACP `raw_input`, which also omits it then.
        let requested_working_dir = match req.input.get("working_dir") {
            None => None,
            Some(Value::String(value)) => Some(value.clone()),
            Some(_) => {
                return report_failed("invalid_working_dir", "working_dir must be a string");
            }
        };
        let working_dir = requested_working_dir
            .clone()
            .or_else(|| Some(entry.working_dir.to_string_lossy().to_string()));

        let (replaces_task_id, replacement_reason) = match parse_replacement_inputs(&req.input) {
            Ok(pair) => pair,
            Err(message) => return report_failed("invalid_replacement", &message),
        };

        let assistant_ref = assistant
            .as_ref()
            .map(crate::acp::delegation::types::DelegationAssistant::identity);
        let delegation_req = DelegationRequest {
            parent_connection_id: req.parent_connection_id,
            parent_conversation_id,
            parent_tool_use_id,
            agent_type,
            profile_id,
            task,
            working_dir,
            requested_working_dir,
            external_handle: req.external_handle,
            work_unit_key,
            replaces_task_id,
            replacement_reason,
            correlation_id,
            dispatch_intent_id: admission
                .as_ref()
                .map(|pair| pair.dispatch_intent_id.clone()),
            admission_ticket: admission.map(|pair| pair.admission_ticket),
            recovery_authorization_id,
            orchestration_binding,
            assistant,
            asked: None,
        };
        self.broker
            .start_delegation_for_incarnation(delegation_req, &connection_incarnation)
            .await
            .with_assistant(assistant_ref.as_ref())
    }
}

/// Parse the optional durable orchestration identity from raw tool input.
/// Absence is backward-compatible; every present invalid value fails closed.
pub(crate) fn parse_orchestration_binding(
    input: &Value,
) -> Result<Option<OrchestrationBindingV1>, String> {
    let Some(value) = input.get("orchestration_binding") else {
        return Ok(None);
    };
    let binding: OrchestrationBindingV1 = serde_json::from_value(value.clone())
        .map_err(|_| "orchestration_binding must be a complete v1 object".to_string())?;
    binding
        .validate()
        .map_err(|message| format!("invalid orchestration_binding: {message}"))?;
    Ok(Some(binding))
}

/// Parse optional `correlation_id` from tool input.
///
/// - absent → `Ok(None)` (caller may still bind via non-empty host tool id)
/// - present string that validates → `Ok(Some)`
/// - present null / empty / malformed / over-length / non-string → `Err`
///   (maps to wire `delegation_correlation_missing` when host id is empty)
pub(crate) fn parse_correlation_id(input: &Value) -> Result<Option<String>, String> {
    match input.get("correlation_id") {
        None => Ok(None),
        Some(Value::Null) => Err("correlation_id must not be null".into()),
        Some(Value::String(raw)) => match validate_correlation_id(raw) {
            Ok(()) => Ok(Some(raw.clone())),
            Err(message) => Err(message),
        },
        Some(_) => Err("correlation_id must be a string".into()),
    }
}

/// Parse the optional recovery receipt used by an exact continue or
/// replacement replay. The receipt is opaque and must remain nonblank; the
/// admission layer validates its subject, action, and one-time consumption.
pub(crate) fn parse_recovery_authorization_id(input: &Value) -> Result<Option<String>, String> {
    match input.get("recovery_authorization_id") {
        None => Ok(None),
        Some(Value::String(raw)) if !raw.trim().is_empty() => Ok(Some(raw.clone())),
        Some(Value::String(_)) => Err("recovery_authorization_id must not be blank".into()),
        Some(Value::Null) => Err("recovery_authorization_id must not be null".into()),
        Some(_) => Err("recovery_authorization_id must be a string".into()),
    }
}

/// Max Unicode scalars for optional `work_unit_key` (design / Skill contract).
const WORK_UNIT_KEY_MAX_CHARS: usize = 200;

/// Parse optional `work_unit_key` from `delegate_to_agent` tool input.
///
/// - absent / blank → `None` (ad-hoc one-shot)
/// - null / non-string → error
/// - non-string → error
/// - trimmed length > 200 Unicode scalars → error
/// - otherwise → `Some(trimmed)`
pub(crate) fn parse_work_unit_key(input: &Value) -> Result<Option<String>, String> {
    match input.get("work_unit_key") {
        None => Ok(None),
        Some(Value::String(raw)) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return Ok(None);
            }
            if trimmed.chars().count() > WORK_UNIT_KEY_MAX_CHARS {
                return Err(format!(
                    "work_unit_key must be at most {WORK_UNIT_KEY_MAX_CHARS} characters"
                ));
            }
            Ok(Some(trimmed.to_string()))
        }
        Some(_) => Err("work_unit_key must be a string".into()),
    }
}

/// Parse optional replacement linkage. Both present → Ok(Some, Some);
/// both absent → Ok(None, None); one present without the other → Err.
pub(crate) fn parse_replacement_inputs(
    input: &Value,
) -> Result<(Option<String>, Option<String>), String> {
    let replaces = match input.get("replaces_task_id") {
        None => None,
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                Some(t.to_string())
            }
        }
        Some(_) => return Err("replaces_task_id must be a string".into()),
    };
    let reason = match input.get("replacement_reason") {
        None => None,
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() {
                None
            } else {
                match t {
                    "unresumable"
                    | "budget_exhausted_continue"
                    | "not_supported"
                    | "admission_failed"
                    | "admission_unknown" => Some(t.to_string()),
                    other => {
                        return Err(format!("invalid replacement_reason: {other}"));
                    }
                }
            }
        }
        Some(_) => return Err("replacement_reason must be a string".into()),
    };
    match (replaces, reason) {
        (None, None) => Ok((None, None)),
        (Some(r), Some(reason)) => Ok((Some(r), Some(reason))),
        (Some(_), None) => Err("replacement_reason required with replaces_task_id".into()),
        (None, Some(_)) => Err("replaces_task_id required with replacement_reason".into()),
    }
}

/// Serialize a [`DelegationTaskReport`] into a [`BrokerResponse`] for the wire.
/// Used by the `Call` / `CancelTask` arms, which each resolve to one report.
/// Listener-side auth / wiring errors for workflow MCP tools.
enum WorkflowWireError {
    InvalidToken,
    FeatureDisabled,
    RootOnly,
    NoActiveConversation,
    StoreUnavailable,
    InvalidArguments(String),
    Internal(String),
}

impl WorkflowWireError {
    fn to_value(&self) -> Value {
        let (code, message) = match self {
            Self::InvalidToken => ("invalid_token", "invalid token".to_string()),
            Self::FeatureDisabled => (
                "feature_disabled",
                "workflow_v2 is not enabled for this companion".to_string(),
            ),
            Self::RootOnly => (
                "root_only",
                "workflow tools are Root-only; children cannot mutate or load workflow state"
                    .to_string(),
            ),
            Self::NoActiveConversation => (
                "no_active_conversation",
                "parent has no active conversation".to_string(),
            ),
            Self::StoreUnavailable => (
                "store_unavailable",
                "workflow store is not available on this process".to_string(),
            ),
            Self::InvalidArguments(msg) => ("invalid_arguments", msg.clone()),
            Self::Internal(msg) => ("internal", msg.clone()),
        };
        serde_json::json!({
            "error": {
                "code": code,
                "message": message,
            }
        })
    }
}

fn serialized_recovery_code<T: Serialize>(value: &T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|value| value.as_str().map(str::to_string))
        .unwrap_or_else(|| "unknown".to_string())
}

fn recovery_wire_error(code: &str, message: &str) -> Value {
    serde_json::json!({
        "error": {
            "code": code,
            "message": message,
        }
    })
}

fn recovery_authorization_error_value(error: RecoveryAuthorizationError) -> Value {
    recovery_wire_error(error.code(), &error.to_string())
}

fn recovery_authorization_result_value(
    result: &RecoveryAuthorizationResult,
    reused: bool,
) -> Value {
    let Some(action) = RecoveryAllowedAction::parse(&result.allowed_action) else {
        return recovery_wire_error(
            "recovery_authorization_contract_invalid",
            "persisted recovery action is invalid",
        );
    };
    let Some(metadata) = derive_recovery_action_metadata(action, &result.action_payload) else {
        return recovery_wire_error(
            "recovery_authorization_contract_invalid",
            "persisted recovery action payload is invalid",
        );
    };
    let mut value = serde_json::json!({
        "status": serialized_recovery_code(&result.status),
        "recovery_authorization_id": result.authorization_id,
        "reused": reused,
        "subject_kind": result.subject_kind,
        "subject_id": result.subject_id,
        "allowed_action": result.allowed_action,
        "cause_code": result.cause_code,
        "expires_at": result.expires_at,
    });
    let object = value
        .as_object_mut()
        .expect("recovery authorization result is an object");
    match action {
        RecoveryAllowedAction::Continue
        | RecoveryAllowedAction::FreshDispatch
        | RecoveryAllowedAction::Replace => {
            object.insert(
                "replacement_reason".into(),
                metadata
                    .replacement_reason
                    .map_or(Value::Null, |reason| Value::String(reason.into())),
            );
        }
        RecoveryAllowedAction::RecoverWorkflow => {
            object.insert(
                "target_state".into(),
                Value::String(
                    metadata
                        .target_state
                        .expect("workflow recovery metadata has target state")
                        .into(),
                ),
            );
        }
        RecoveryAllowedAction::ResetPlanLineage => {
            let Some(reason) = result.display_reason.as_ref() else {
                return recovery_wire_error(
                    "recovery_authorization_contract_invalid",
                    "Plan lineage reset authorization has no display reason",
                );
            };
            object.insert("display_reason".into(), Value::String(reason.clone()));
        }
    }
    value
}

fn recovery_authorization_row_value(row: &recovery_authorization::Model, reused: bool) -> Value {
    let result = RecoveryAuthorizationResult::from(row);
    recovery_authorization_result_value(&result, reused)
}

fn parse_gate_settlement_outcome(raw: &str) -> Result<GateSettlementOutcome, String> {
    match raw {
        "approved" => Ok(GateSettlementOutcome::Approved),
        "changes_requested" => Ok(GateSettlementOutcome::ChangesRequested),
        "blocked" => Ok(GateSettlementOutcome::Blocked),
        other => Err(format!(
            "outcome must be approved|changes_requested|blocked, got {other}"
        )),
    }
}

fn orchestration_binding_query_error_value(
    error: crate::acp::delegation::types::OrchestrationBindingQueryError,
) -> Value {
    serde_json::json!({
        "error": {
            "code": error.code(),
            "message": error.to_string(),
        }
    })
}

fn workflow_store_error_value(err: WorkflowStoreError) -> Value {
    let code = match &err {
        WorkflowStoreError::WorkflowV2Retired { .. } => "workflow_v2_retired",
        WorkflowStoreError::WorkflowIdentityCorrupt { .. } => "workflow_identity_corrupt",
        WorkflowStoreError::Validation(WorkflowError::RiskAssessmentInvalid(_)) => {
            "risk_assessment_invalid"
        }
        WorkflowStoreError::Validation(WorkflowError::TaskRouteMismatch(_)) => {
            "task_route_mismatch"
        }
        WorkflowStoreError::Validation(_) => "validation",
        WorkflowStoreError::PlanReview(PlanReviewError::RequiredReviewerSetMismatch { .. }) => {
            "reviewer_set_mismatch"
        }
        WorkflowStoreError::PlanReview(_) => "plan_review",
        WorkflowStoreError::NotFound(_) => "not_found",
        WorkflowStoreError::CrossParent { .. } => "cross_parent",
        WorkflowStoreError::StaleManifestRevision { .. } => "stale_manifest_revision",
        WorkflowStoreError::StaleGraphRevision { .. } => "stale_graph_revision",
        WorkflowStoreError::PublicationTokenMismatch { .. } => "publication_token_mismatch",
        WorkflowStoreError::PublicationTokenConflict { .. } => "publication_token_conflict",
        WorkflowStoreError::AdmittedNodeIdentityMutation { .. } => {
            "admitted_node_identity_mutation"
        }
        WorkflowStoreError::CohortFrozen { .. } => "cohort_frozen",
        WorkflowStoreError::ReviewedTaskStale(_) => "reviewed_task_stale",
        WorkflowStoreError::ArtifactDigestMismatch(_) => "artifact_digest_mismatch",
        WorkflowStoreError::GateNotReady(_) => "gate_not_ready",
        WorkflowStoreError::V2CallerEvidenceRejected => "invalid_arguments",
        WorkflowStoreError::CompletionDecisionRequired => "completion_decision_required",
        WorkflowStoreError::CompletionDecisionSuperseded => "completion_decision_superseded",
        WorkflowStoreError::CompletionArtifactUnavailable => "completion_artifact_unavailable",
        WorkflowStoreError::GateCycleConflict(_) => "gate_cycle_conflict",
        WorkflowStoreError::ExecutionGateSettleRejected(_) => "execution_gate_settle_rejected",
        WorkflowStoreError::ApprovalWithOpenFindings { .. } => "approval_with_open_findings",
        WorkflowStoreError::ApprovalRejectedFailedReviewer { .. } => {
            "approval_rejected_failed_reviewer"
        }
        WorkflowStoreError::SummaryTooLarge => "summary_too_large",
        WorkflowStoreError::NegativeFindingCounts { .. } => "negative_finding_counts",
        WorkflowStoreError::ParentNotFound(_) => "parent_not_found",
        WorkflowStoreError::LegacyCompletionProtocolReadOnly => {
            "legacy_completion_protocol_read_only"
        }
        WorkflowStoreError::UnsupportedCompletionProtocol { .. } => {
            "unsupported_completion_protocol"
        }
        WorkflowStoreError::UnsupportedCompletionProtocolHeader(_) => {
            "unsupported_completion_protocol"
        }
        WorkflowStoreError::Busy(_) => "busy",
        WorkflowStoreError::WorkflowRecoveryNotAvailable => "workflow_recovery_not_available",
        WorkflowStoreError::WorkflowRecoveryConflict => "workflow_recovery_conflict",
        WorkflowStoreError::RecoveryAuthorizationRequired { .. } => {
            "recovery_authorization_required"
        }
        WorkflowStoreError::RecoveryAuthorizationStale => "recovery_authorization_stale",
        WorkflowStoreError::RecoveryAuthorizationRejected { code } => code,
        WorkflowStoreError::Persistence(_) => "persistence",
    };
    let mut value = serde_json::json!({
        "error": {
            "code": code,
            "message": err.to_string(),
        }
    });
    if let WorkflowStoreError::WorkflowV2Retired {
        source_conversation_id,
        successor_conversation_id,
        can_create_simple_successor,
    } = err
    {
        let object = value["error"]
            .as_object_mut()
            .expect("workflow error is an object");
        object.insert(
            "source_conversation_id".into(),
            serde_json::to_value(source_conversation_id).expect("serialize source id"),
        );
        object.insert(
            "successor_conversation_id".into(),
            serde_json::to_value(successor_conversation_id).expect("serialize successor id"),
        );
        object.insert(
            "can_create_simple_successor".into(),
            Value::Bool(can_create_simple_successor),
        );
    }
    value
}

fn completion_work_error_value(code: &str, message: &str) -> Value {
    serde_json::json!({
        "error": {
            "code": code,
            "message": message,
        }
    })
}

#[cfg(test)]
pub(crate) fn workflow_store_error_code_for_test(err: WorkflowStoreError) -> String {
    workflow_store_error_value(err)["error"]["code"]
        .as_str()
        .expect("workflow errors have string codes")
        .to_string()
}

impl DelegationListener {
    async fn assistant_not_found(&self, asked: &str) -> DelegationTaskReport {
        let roster = self.broker.assistant_roster().await;
        report_failed(
            "assistant_not_found",
            &assistant_not_found_message(asked, &roster),
        )
    }

    async fn report_response(
        &self,
        report: DelegationTaskReport,
    ) -> std::io::Result<BrokerResponse> {
        let mut outcome = serde_json::to_value(&report).map_err(invalid_json)?;
        self.enrich_completion(&mut outcome, report.task_id.as_deref())
            .await;
        Ok(BrokerResponse { outcome })
    }

    async fn status_response(
        &self,
        batch: DelegationStatusBatch,
    ) -> std::io::Result<BrokerResponse> {
        let task_ids = batch
            .tasks
            .iter()
            .map(|report| report.task_id.clone())
            .collect::<Vec<_>>();
        let mut outcome = serde_json::to_value(batch).map_err(invalid_json)?;
        if let Some(tasks) = outcome.get_mut("tasks").and_then(Value::as_array_mut) {
            for (task, task_id) in tasks.iter_mut().zip(task_ids.iter()) {
                self.enrich_completion(task, task_id.as_deref()).await;
            }
        }
        Ok(BrokerResponse { outcome })
    }

    async fn enrich_completion(&self, value: &mut Value, task_id: Option<&str>) {
        let (Some(task_id), Some(runs)) = (task_id, self.broker.run_store()) else {
            return;
        };
        let final_guard =
            guard_task_final_delivery_core(runs.db(), &self.workflow_emitter, task_id).await;
        match final_guard {
            Ok(Some(FinalDeliveryGuardResult::Reopened { diagnostic, .. }))
            | Ok(Some(FinalDeliveryGuardResult::Rejected(diagnostic))) => {
                if let Some(object) = value.as_object_mut() {
                    object.insert("status".into(), Value::String("failed".into()));
                    object.insert("error_code".into(), Value::String(diagnostic.code().into()));
                    object.insert("message".into(), Value::String(diagnostic.to_string()));
                    object.remove("text");
                    object.remove("completion");
                }
                return;
            }
            Ok(Some(FinalDeliveryGuardResult::Ready(_))) | Ok(None) | Err(_) => {}
        }
        match crate::acp::delegation::workflow::load_completion_projection(&runs.db().conn, task_id)
            .await
        {
            Ok(Some(completion)) => {
                if let Some(object) = value.as_object_mut() {
                    object.insert(
                        "completion".into(),
                        serde_json::to_value(completion).expect("completion projection serializes"),
                    );
                }
            }
            Ok(None) => {}
            Err(error) => {
                if let Some(object) = value.as_object_mut() {
                    object.insert("status".into(), Value::String("failed".into()));
                    object.insert("error_code".into(), Value::String(error.code().to_string()));
                    object.insert("message".into(), Value::String(error.to_string()));
                    object.remove("text");
                    object.remove("completion");
                }
            }
        }
    }
}

fn invalid_json(error: serde_json::Error) -> std::io::Error {
    std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!("encode broker response: {error}"),
    )
}

/// Serialize an arbitrary serde value as the broker outcome envelope.
fn value_response<T: serde::Serialize>(outcome: &T) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

fn legacy_wait_from(wait_ms: Option<u64>) -> StatusWait {
    match wait_ms {
        None => StatusWait::Snapshot,
        Some(0) => StatusWait::Terminal,
        Some(ms) => {
            StatusWait::Supervised(std::time::Duration::from_millis(ms.min(STATUS_WAIT_MAX_MS)))
        }
    }
}

/// Which indefinite status path is arming.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IndefiniteWaitKind {
    LegacyTerminal,
    CompatJoin,
    ContinuationJoin,
}

/// Authoritative wait tool id: request-carried `_meta` first, else identity-less
/// rewrite id. Never invents or scans `active_tool_calls`.
///
/// Nonblank ids keep original host/rewrite bytes (opaque identity for bind and
/// lease-key renewal). Trim is used only to reject blank / whitespace-only.
fn resolve_wait_tool_id(
    req: &BrokerStatusRequest,
    rewritten_status_tool_id: Option<&str>,
) -> Option<String> {
    if !req.parent_tool_use_id.trim().is_empty() {
        return Some(req.parent_tool_use_id.clone());
    }
    rewritten_status_tool_id
        .filter(|s| !s.trim().is_empty())
        .map(|s| s.to_string())
}

/// Structured debug reason for wait arm / bind failures (closed label set).
fn emit_wait_arm_reason(reason: &'static str) {
    tracing::debug!(reason, "[delegation] wait arm correlation note");
}

/// Serialize a [`DelegationStatusBatch`] for the `Status` arm. Legacy batches
/// omit Join fields; Join batches include `wake_reason` and
/// `attention_requests`.
/// Serialize the pending feedback notes into a
/// `{ "count": N, "feedback": [..], "_commit_ids": [..] }` envelope for the
/// `Feedback` arm. Only the lean `text` + `created_at` reach the agent; the
/// `_commit_ids` are internal — the companion echoes them back in a
/// `CommitFeedback` once it delivers the result, and `render_feedback_result`
/// strips them from the agent-facing output. `count == 0` is "no new feedback".
fn feedback_response(items: &[PendingFeedback]) -> std::io::Result<BrokerResponse> {
    let notes: Vec<Value> = items
        .iter()
        .map(|p| serde_json::json!({ "text": p.text, "created_at": p.created_at }))
        .collect();
    let ids: Vec<&str> = items.iter().map(|p| p.id.as_str()).collect();
    Ok(BrokerResponse {
        outcome: serde_json::json!({
            "count": notes.len(),
            "feedback": notes,
            "_commit_ids": ids,
        }),
    })
}

/// Serialize a resolved [`QuestionOutcome`] into a [`BrokerResponse`] for the
/// `Ask` arm — the `{ answers, declined }` envelope the companion renders.
fn ask_response(outcome: &QuestionOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a resolved [`SessionInfo`] into a [`BrokerResponse`] for the
/// `SessionInfo` arm — the companion renders it into the `get_session_info`
/// tool result.
fn session_response(info: SessionInfo) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&info).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserTabsOutcome`] into a [`BrokerResponse`] for the
/// `BrowserTabs` arm — the companion renders it into the `browser_list_tabs`
/// tool result.
fn browser_tabs_response(outcome: BrowserTabsOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserSnapshotOutcome`] into a [`BrokerResponse`] for the
/// `BrowserSnapshot` arm — the companion renders it into the `browser_snapshot`
/// tool result.
fn browser_snapshot_response(outcome: BrowserSnapshotOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserActOutcome`] into a [`BrokerResponse`] for the
/// `BrowserAct` arm — the companion renders it into the action tool's result.
fn browser_act_response(outcome: BrowserActOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserConsoleOutcome`] for the `BrowserConsole` arm.
fn browser_console_response(outcome: BrowserConsoleOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserEvalOutcome`] for the `BrowserEval` arm. No size guard
/// like the capture's: what a snippet can send back is already bounded twice,
/// in the page's renderer and again in `EvalOutcome::from_answer`.
fn browser_eval_response(outcome: BrowserEvalOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserTabOutcome`] for the `BrowserTabOp` arm. Nothing to
/// guard for size: the answer is a tab summary at most.
fn browser_tab_op_response(outcome: BrowserTabOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`BrowserCaptureOutcome`] for the `BrowserCapture` arm. The
/// image rides inside as base64. The capture pipeline keeps it far under the
/// frame cap, but this is the last place before the frame is written, so it
/// is measured here too: a capture the companion would refuse to read is
/// answered with a refusal it can, rather than with a broken round trip.
fn browser_capture_response(outcome: BrowserCaptureOutcome) -> std::io::Result<BrokerResponse> {
    let encode = |outcome: &BrowserCaptureOutcome| {
        serde_json::to_vec(outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })
    };
    let mut bytes = encode(&outcome)?;
    if bytes.len() > CAPTURE_RESPONSE_MAX_BYTES {
        let refused = BrowserCaptureOutcome::refused(
            &outcome.tab_id,
            crate::acp::browser_tools::ERROR_READ_FAILED,
            format!(
                "The screenshot came out too large to deliver ({} bytes). Ask for a smaller \
                 `maxWidth`, or `format: \"jpeg\"`.",
                bytes.len()
            ),
        );
        bytes = encode(&refused)?;
    }
    Ok(BrokerResponse {
        outcome: serde_json::from_slice(&bytes).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// What a serialized capture outcome may weigh: the frame cap less room for
/// the envelope around it.
const CAPTURE_RESPONSE_MAX_BYTES: usize = super::transport::MAX_FRAME_BYTES - 64 * 1024;

/// Serialize any computer-use outcome for its arm. Nothing but the capture
/// can come near the frame cap: a snapshot's tree is cut to `maxChars` on the
/// codeg side, and the listings and verdicts are small.
fn computer_response(outcome: &impl serde::Serialize) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`ComputerCaptureOutcome`], measured against the frame cap for
/// the same reason as the browser's: a capture the companion could not read
/// is answered with a refusal it can.
fn computer_capture_response(outcome: ComputerCaptureOutcome) -> std::io::Result<BrokerResponse> {
    let encode = |outcome: &ComputerCaptureOutcome| {
        serde_json::to_vec(outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })
    };
    let mut bytes = encode(&outcome)?;
    if bytes.len() > CAPTURE_RESPONSE_MAX_BYTES {
        let refused = ComputerCaptureOutcome::refused(
            &outcome.target_id,
            crate::acp::computer_tools::ERROR_READ_FAILED,
            format!(
                "The screenshot came out too large to deliver ({} bytes). Ask for a smaller \
                 `maxDimension`.",
                bytes.len()
            ),
        );
        bytes = encode(&refused)?;
    }
    Ok(BrokerResponse {
        outcome: serde_json::from_slice(&bytes).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize a [`TaskReportAck`] into a [`BrokerResponse`] for the
/// `TaskProgress` / `TaskComplete` arms — the companion renders it into the
/// tool result.
fn task_ack_response(ack: TaskReportAck) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&ack).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// Serialize an [`AuthoringOutcome`] into a [`BrokerResponse`] for the
/// `CreateAutomation` / `CreateWorkTask` arms — the companion renders it into
/// the tool result.
fn authoring_response(outcome: AuthoringOutcome) -> std::io::Result<BrokerResponse> {
    Ok(BrokerResponse {
        outcome: serde_json::to_value(&outcome).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, format!("encode: {e}"))
        })?,
    })
}

/// The `declined` outcome — used when the token is invalid, the connection is
/// gone, or the answer one-shot was dropped without a response. The LLM reads it
/// as "the user didn't answer; proceed with your own judgment".
fn ask_declined_response() -> std::io::Result<BrokerResponse> {
    ask_response(&QuestionOutcome {
        answers: Vec::new(),
        declined: true,
    })
}

/// A `Canceled` report for a setup-side rejection the LLM can't react to (bad
/// token, parent gone). Mirrors the old `cancel(..)` DelegationOutcome.
fn report_canceled(message: &str) -> DelegationTaskReport {
    DelegationTaskReport {
        task_id: None,
        continued_from_task_id: None,
        reused_session: None,
        status: TaskStatus::Canceled,
        child_conversation_id: None,
        agent_type: None,
        text: None,
        error_code: Some("canceled".into()),
        message: Some(message.into()),
        duration_ms: None,
        observation: None,
        last_agent_activity_at: None,
        stalled_since: None,
        recovery: None,
        blocked_on: None,
        assistant_id: None,
        assistant_name: None,
        progress: None,
        bot: None,
    }
}

/// A `Failed` report carrying a wire-stable `error_code` for a bad argument.
fn report_failed(error_code: &str, message: &str) -> DelegationTaskReport {
    DelegationTaskReport {
        task_id: None,
        continued_from_task_id: None,
        reused_session: None,
        status: TaskStatus::Failed,
        child_conversation_id: None,
        agent_type: None,
        text: None,
        error_code: Some(error_code.into()),
        message: Some(message.into()),
        duration_ms: None,
        observation: None,
        last_agent_activity_at: None,
        stalled_since: None,
        recovery: None,
        blocked_on: None,
        assistant_id: None,
        assistant_name: None,
        progress: None,
        bot: None,
    }
}

/// An `Unknown` report — used when a status/cancel request fails the token
/// check (we don't leak whether the task exists).
fn unknown_report(task_id: &str) -> DelegationTaskReport {
    DelegationTaskReport {
        task_id: Some(task_id.to_string()),
        continued_from_task_id: None,
        reused_session: None,
        status: TaskStatus::Unknown,
        child_conversation_id: None,
        agent_type: None,
        text: None,
        error_code: None,
        message: Some("unknown task id".into()),
        duration_ms: None,
        observation: None,
        last_agent_activity_at: None,
        stalled_since: None,
        recovery: None,
        blocked_on: None,
        assistant_id: None,
        assistant_name: None,
        progress: None,
        bot: None,
    }
}

/// Host wait-cancel settlement for a multi-task Join. Does **not** cancel
/// child tasks; only the wait request is terminated. Error code follows
/// [`CancelCause`] so UserStop emits `user_cancelled`.
fn wait_cancel_report(
    task_id: &str,
    cause: crate::acp::tool_watchdog::CancelCause,
) -> DelegationTaskReport {
    let error_code = crate::acp::tool_watchdog::error_code_for_cause(cause);
    DelegationTaskReport {
        task_id: Some(task_id.to_string()),
        continued_from_task_id: None,
        reused_session: None,
        status: TaskStatus::Canceled,
        child_conversation_id: None,
        agent_type: None,
        text: None,
        error_code: Some(error_code.to_string()),
        message: Some("wait cancelled by host tool watchdog".into()),
        duration_ms: None,
        observation: None,
        last_agent_activity_at: None,
        stalled_since: None,
        recovery: None,
        blocked_on: None,
        assistant_id: None,
        assistant_name: None,
        progress: None,
        bot: None,
    }
}

fn timeout_cancel_guidance_report(task_id: &str) -> DelegationTaskReport {
    DelegationTaskReport {
        task_id: Some(task_id.to_string()),
        continued_from_task_id: None,
        reused_session: None,
        status: TaskStatus::Running,
        child_conversation_id: None,
        agent_type: None,
        text: None,
        error_code: None,
        message: Some(crate::acp::delegation::types::TIMEOUT_CANCEL_GUIDANCE.into()),
        duration_ms: None,
        observation: None,
        last_agent_activity_at: None,
        stalled_since: None,
        recovery: None,
        blocked_on: None,
        assistant_id: None,
        assistant_name: None,
        progress: None,
        bot: None,
    }
}

fn cancel(message: &str) -> DelegationTaskReport {
    report_canceled(message)
}

fn invalid_agent_type(raw: &str) -> DelegationTaskReport {
    if raw.is_empty() {
        report_failed("invalid_agent_type", "missing agent_type")
    } else {
        report_failed("invalid_agent_type", &format!("invalid agent_type: {raw}"))
    }
}

/// Whether `path` fits in `sockaddr_un::sun_path`.
///
/// STRICTLY less than the cap: the array has to hold the terminating NUL too,
/// so its last byte is never available to the path. Same rule, and the same
/// constant, as [`crate::acp::scratch_dir`] applies to the temp directory it
/// hands a child — this is codeg's own end of the identical budget.
#[cfg(unix)]
fn fits_sun_path(path: &Path) -> bool {
    path.as_os_str().len() < SUN_PATH_CAP
}

/// Short fallback directory for the broker socket, used when the ambient temp
/// directory is too long to hold one.
///
/// `/tmp` because it is the shortest directory POSIX guarantees exists, and
/// euid-scoped for the reason [`crate::acp::scratch_dir`] gives for its own
/// twin: `/tmp` is shared with every other account on the machine, so an
/// unscoped name would be owned by whichever user ran codeg first and
/// uncreatable by all the rest. [`DelegationListener::bind`] creates it `0700`,
/// keeping the socket as private as it was in the per-user `$TMPDIR` this
/// stands in for.
#[cfg(unix)]
fn short_socket_dir() -> PathBuf {
    PathBuf::from(format!(
        "/tmp/codeg-{}",
        // Always succeeds; `geteuid` has no failure mode.
        unsafe { libc::geteuid() }
    ))
}

/// Default socket path for the running process, scoped to PID so multiple
/// codeg instances on the same machine don't collide.
///
/// Unix: a `.sock` file inside `temp_dir`, or — when that would not fit in
/// `sun_path`, or would put the socket inside a scratch root a startup sweep
/// deletes wholesale ([`is_inside_sweep_scope`]) — inside [`short_socket_dir`].
/// Neither fallback is hypothetical housekeeping:
///
/// * The length budget: a container's or a hand-set `TMPDIR` can clear the
///   `sun_path` cap outright, and a codeg session's own `TMPDIR` used to come
///   close — ~72 bytes under `/var/folders/…/T/` until #754 moved it to the
///   short scratch root, so a codeg started inside one sat a few bytes under
///   the macOS cap. Without the fallback that produced a socket nobody could
///   dial and no error anywhere — see [`DelegationListener::bind`].
/// * The sweep scope: an app launched from inside a codeg-managed session
///   inherits that session's scratch `TMPDIR`, whose directory is named like a
///   `<pid>-<8 hex>` launch dir and is deleted wholesale — by the codeg that
///   owns it when that launch ends, or by any codeg's startup sweep once the
///   pid in the name is dead. The socket FILE never matches that pattern —
///   the danger is its PARENT being deleted with it, after which the listener
///   keeps serving an unlinked vnode and every `delegate_to_agent` fails
///   `ENOENT` (2026-10-15, twice in a row on this machine).
///
/// Windows: a named pipe address `\\.\pipe\codeg-delegation-<pid>`. Windows
/// named pipes live in their own kernel namespace and ignore `temp_dir`; the
/// argument is kept for signature parity across platforms.
#[cfg(unix)]
pub fn default_socket_path(temp_dir: &Path) -> PathBuf {
    let name = format!("codeg-delegation-{}.sock", std::process::id());
    let preferred = temp_dir.join(&name);
    // The guard gets the full `preferred` path rather than `temp_dir`: that is
    // strictly stronger — it also refuses the corner where `temp_dir` IS a
    // sweep root, whose socket inside would be just as deletable.
    let in_sweep_scope = is_inside_sweep_scope(&preferred);
    if fits_sun_path(&preferred) && !in_sweep_scope {
        return preferred;
    }
    // No third candidate, because there is no third case to handle: this is
    // `/tmp/codeg-` + at most 10 digits of euid + `/codeg-delegation-` + at
    // most 10 digits of pid + `.sock` — 54 bytes at its absolute widest, or
    // half the smallest `sun_path` any of these platforms has. It is also
    // outside every sweep root by construction, which is the other half of
    // what the guard above has to be able to promise about its result.
    let short = short_socket_dir().join(&name);
    if !fits_sun_path(&preferred) {
        tracing::info!(
            "[delegation] {} is {} bytes, past the {}-byte AF_UNIX limit; \
             binding {} instead",
            preferred.display(),
            preferred.as_os_str().len(),
            SUN_PATH_CAP - 1,
            short.display(),
        );
    }
    if in_sweep_scope {
        tracing::warn!(
            "[delegation] TMPDIR {} sits inside codeg's per-launch scratch \
             namespace (`<pid>-<8 hex>` directories codeg deletes wholesale when \
             their launch ends or their owner dies), so the broker socket is bound \
             at {} instead — bound there it would silently disappear with that \
             directory. This usually happens when the app is launched from inside \
             a codeg-managed session environment and inherits its scratch TMPDIR; \
             if that was not intentional, restart it from a clean environment.",
            temp_dir.display(),
            short.display(),
        );
    }
    short
}

#[cfg(windows)]
pub fn default_socket_path(_temp_dir: &Path) -> PathBuf {
    PathBuf::from(format!(r"\\.\pipe\codeg-delegation-{}", std::process::id()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::browser_tools::{NoBrowserTabs, ERROR_GRANT_REQUIRED, ERROR_NO_SUCH_TAB};
    use crate::acp::computer_tools::NoComputerDesktop;
    use crate::acp::connection::SuspensionAck;
    use crate::acp::delegation::attention::{
        mock::MemoryDelegationAttentionStore, AttentionOpenResult, AttentionRecord,
        AttentionRequestSummary, AttentionResolutionCode, AttentionResolveResult,
        AttentionStoreError, DelegationAttentionStore, NewAttentionRequest,
    };
    use crate::acp::delegation::broker::{
        ConversationDepthLookup, DelegationConfig, DelegationMatchKey,
    };
    use crate::acp::delegation::continuation::coordinator::{
        ContinuationError, ContinuationPromptRequest, DelegationContinuationCoordinator,
        ParentContinuationPort, ParentTurnSnapshot, PromptAdmissionResult, SuspendRequest,
        SystemContinuationClock,
    };
    use crate::acp::delegation::continuation::store::{
        ContStoreError, ContinuationPatch, ContinuationRecord, ContinuationStore,
        InMemoryContinuationStore, NewContinuation,
    };
    use crate::acp::delegation::continuation::types::{
        ContinuationFailureCode, ContinuationState, ContinuationWaitingProjection,
        ContinuationWakeReason,
    };
    use crate::acp::delegation::spawner::{
        accepted, mock::MockSpawner, ConnectionSpawner, ResumedSpawn, SpawnerError,
    };
    use crate::acp::delegation::types::{DelegationError, DelegationOutcome, DelegationSuccess};
    use crate::acp::delegation::workflow::publish_workflow_manifest_fixture;
    #[cfg(unix)]
    use crate::acp::scratch_dir::short_root;
    use crate::acp::tool_watchdog::{CancelCause, WaitCancelResult, WaitStamp};
    use crate::models::AgentType;
    use chrono::Utc;
    use serde_json::json;
    use std::future::Future;
    use std::pin::Pin;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::task::{Context, Poll};
    use std::time::Duration;
    use tokio::io::{duplex, AsyncRead, AsyncWrite, ReadBuf};

    /// Real directory that exists on every CI OS. Tests used to hardcode `/tmp`,
    /// which fails `resolve_workspace_path` canonicalize on Windows.
    fn test_working_dir() -> PathBuf {
        std::env::temp_dir()
    }

    struct AlwaysRootLookup;
    #[async_trait]
    impl ConversationDepthLookup for AlwaysRootLookup {
        async fn parent_of(&self, _id: i32) -> Result<Option<i32>, DelegationError> {
            Ok(None)
        }
    }

    struct StaticParentLookup(Option<i32>);
    #[async_trait]
    impl ParentSessionLookup for StaticParentLookup {
        async fn current_conversation_id(&self, _parent_connection_id: &str) -> Option<i32> {
            self.0
        }

        async fn parent_wait_context(
            &self,
            _parent_connection_id: &str,
        ) -> Option<ParentWaitContext> {
            Some(ParentWaitContext {
                conversation_id: self.0?,
                connection_incarnation: "test-connection-incarnation".into(),
                turn_generation: 0,
                parent_tool_use_id: None,
            })
        }
    }

    /// Gates `bind_delegation_wait` so tests can peer-close after register but
    /// before bind returns (WaitCancelGuard must already be armed).
    struct BindGatedParentLookup {
        conversation_id: Option<i32>,
        entered: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
        release: tokio::sync::Mutex<Option<tokio::sync::oneshot::Receiver<()>>>,
    }

    impl BindGatedParentLookup {
        fn new(
            conversation_id: Option<i32>,
        ) -> (
            Arc<Self>,
            tokio::sync::oneshot::Receiver<()>,
            tokio::sync::oneshot::Sender<()>,
        ) {
            let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
            let (release_tx, release_rx) = tokio::sync::oneshot::channel();
            (
                Arc::new(Self {
                    conversation_id,
                    entered: std::sync::Mutex::new(Some(entered_tx)),
                    release: tokio::sync::Mutex::new(Some(release_rx)),
                }),
                entered_rx,
                release_tx,
            )
        }
    }

    #[async_trait]
    impl ParentSessionLookup for BindGatedParentLookup {
        async fn current_conversation_id(&self, _parent_connection_id: &str) -> Option<i32> {
            self.conversation_id
        }

        async fn bind_delegation_wait(
            &self,
            _parent_connection_id: &str,
            expected: &crate::acp::tool_watchdog::WaitStamp,
        ) -> crate::acp::tool_watchdog::BindDelegationWaitResult {
            use crate::acp::tool_watchdog::BindDelegationWaitResult;
            if let Some(tx) = self
                .entered
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take()
            {
                let _ = tx.send(());
            }
            if let Some(release) = self.release.lock().await.take() {
                let _ = release.await;
            }
            match expected
                .parent_tool_use_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                None => BindDelegationWaitResult::WaitToolIdMissing,
                Some(_) => BindDelegationWaitResult::Bound,
            }
        }
    }

    /// In-memory feedback stub. `read_pending_feedback` returns the seeded notes
    /// WITHOUT draining (read-only, matching production), recording the conn id;
    /// `commit_feedback_delivered` records the (conn_id, ids) it was committed
    /// with so tests can assert delivery happens only after a successful write.
    /// Default is empty (the delegation tests don't exercise feedback).
    #[derive(Default)]
    struct StubFeedback {
        items: tokio::sync::Mutex<Vec<PendingFeedback>>,
        read_conn: tokio::sync::Mutex<Option<String>>,
        committed: tokio::sync::Mutex<Vec<(String, Vec<String>)>>,
    }
    #[async_trait]
    impl SessionFeedbackAccess for StubFeedback {
        async fn read_pending_feedback(&self, parent_connection_id: &str) -> Vec<PendingFeedback> {
            *self.read_conn.lock().await = Some(parent_connection_id.to_string());
            self.items.lock().await.clone()
        }
        async fn commit_feedback_delivered(&self, parent_connection_id: &str, ids: Vec<String>) {
            self.committed
                .lock()
                .await
                .push((parent_connection_id.to_string(), ids));
        }
    }

    /// In-memory question stub. `register_question` mints a sequential id,
    /// stashes the answer sender (so a test can resolve it via `answer`), and
    /// records the (parent_conn, questions); `cancel_question` removes the
    /// sender and records the canceled id. Lets the listener's `Ask` arm be
    /// driven without a real `ConnectionManager`.
    #[derive(Default)]
    struct StubQuestion {
        pending: tokio::sync::Mutex<HashMap<String, oneshot::Sender<QuestionOutcome>>>,
        registered: tokio::sync::Mutex<Vec<(String, Vec<crate::acp::question::QuestionSpec>)>>,
        canceled: tokio::sync::Mutex<Vec<String>>,
    }
    #[async_trait]
    impl SessionQuestionAccess for StubQuestion {
        async fn register_question(
            &self,
            parent_connection_id: &str,
            questions: Vec<crate::acp::question::QuestionSpec>,
        ) -> Option<crate::acp::question::RegisteredQuestion> {
            let question_id = format!("q-{}", self.registered.lock().await.len() + 1);
            let (tx, rx) = oneshot::channel();
            self.pending.lock().await.insert(question_id.clone(), tx);
            self.registered
                .lock()
                .await
                .push((parent_connection_id.to_string(), questions));
            Some(crate::acp::question::RegisteredQuestion {
                question_id,
                answer_rx: rx,
            })
        }
        async fn cancel_question(&self, _parent_connection_id: &str, question_id: &str) {
            self.pending.lock().await.remove(question_id);
            self.canceled.lock().await.push(question_id.to_string());
        }
        async fn cancel_questions_by_parent(&self, _parent_connection_id: &str) {
            // Not exercised by the listener unit tests (the teardown sweep lives
            // in connection.rs); drop all parked senders to satisfy the trait.
            self.pending.lock().await.clear();
        }
    }
    impl StubQuestion {
        async fn answer(&self, question_id: &str, outcome: QuestionOutcome) {
            if let Some(tx) = self.pending.lock().await.remove(question_id) {
                let _ = tx.send(outcome);
            }
        }
    }

    /// In-memory session-info stub. Records every `(session_id, max_messages)` it
    /// was asked to resolve and returns a seeded outcome — `found` sessions echo
    /// their id, unknown ids return `not_found`. Default knows about no sessions.
    #[derive(Default)]
    struct StubSessionInfo {
        known: std::collections::HashSet<i32>,
        calls: tokio::sync::Mutex<Vec<(i32, u32)>>,
    }
    #[async_trait]
    impl SessionInfoAccess for StubSessionInfo {
        async fn resolve(&self, session_id: i32, max_messages: u32) -> SessionInfo {
            self.calls.lock().await.push((session_id, max_messages));
            if self.known.contains(&session_id) {
                SessionInfo {
                    found: true,
                    session_id,
                    title: Some(format!("session {session_id}")),
                    ..Default::default()
                }
            } else {
                SessionInfo::not_found(session_id)
            }
        }
    }

    use tokio::sync::oneshot;

    #[derive(Default)]
    struct StubBrowser {
        calls: tokio::sync::Mutex<Vec<String>>,
    }
    #[async_trait]
    impl BrowserToolAccess for StubBrowser {
        async fn list_tabs(&self) -> BrowserTabsOutcome {
            self.calls.lock().await.push("list".into());
            BrowserTabsOutcome {
                tabs: vec![crate::browser::agent::AgentTabSummary {
                    tab_id: "t1".into(),
                    origin: Some("https://example.com".into()),
                    level: crate::browser::agent::GrantLevel::Read,
                    title: Some("Example".into()),
                }],
                note: None,
            }
        }
        async fn snapshot(&self, tab_id: &str, max_chars: Option<usize>) -> BrowserSnapshotOutcome {
            self.calls
                .lock()
                .await
                .push(format!("snapshot {tab_id} {max_chars:?}"));
            BrowserSnapshotOutcome::grant_required(tab_id)
        }
        async fn eval(
            &self,
            tab_id: &str,
            request: crate::browser::eval::EvalRequest,
        ) -> BrowserEvalOutcome {
            self.calls
                .lock()
                .await
                .push(format!("eval {tab_id} {}", request.code));
            BrowserEvalOutcome::grant_required(tab_id)
        }
        async fn console(
            &self,
            tab_id: &str,
            query: crate::browser::console::ConsoleQuery,
        ) -> BrowserConsoleOutcome {
            self.calls.lock().await.push(format!(
                "console {tab_id} since={} min={:?} limit={:?}",
                query.since, query.min_level, query.limit
            ));
            BrowserConsoleOutcome::grant_required(tab_id)
        }
        async fn capture(
            &self,
            tab_id: &str,
            request: crate::browser::capture::CaptureRequest,
        ) -> BrowserCaptureOutcome {
            self.calls.lock().await.push(format!(
                "capture {tab_id} {:?} {:?} {:?}",
                request.clip_target(),
                request.max_width,
                request.format
            ));
            BrowserCaptureOutcome::grant_required(tab_id)
        }
        async fn act(
            &self,
            tab_id: &str,
            request: crate::browser::agent::ActionRequest,
        ) -> BrowserActOutcome {
            self.calls.lock().await.push(format!(
                "act {tab_id} {} {:?}",
                request.generation,
                serde_json::to_value(&request.action).unwrap()
            ));
            BrowserActOutcome::control_required(tab_id)
        }
        async fn tab_op(&self, op: crate::acp::browser_tools::BrowserTabOp) -> BrowserTabOutcome {
            self.calls
                .lock()
                .await
                .push(format!("tab_op {}", serde_json::to_value(&op).unwrap()));
            match op.tab_id() {
                Some(tab_id) => BrowserTabOutcome::control_required(tab_id),
                None => BrowserTabOutcome::tab(
                    crate::browser::agent::AgentTabSummary {
                        tab_id: "t9".into(),
                        origin: Some("http://localhost:3000".into()),
                        level: crate::browser::agent::GrantLevel::Control,
                        title: Some("dev".into()),
                    },
                    None,
                ),
            }
        }
    }

    /// No-engine stub: every report is rejected, mirroring a process without a
    /// running task engine.
    struct StubTaskTools;
    #[async_trait]
    impl WorkTaskToolAccess for StubTaskTools {
        async fn report_progress(&self, _parent: &str, _message: &str) -> TaskReportAck {
            TaskReportAck::rejected("no task engine in this process")
        }
        async fn complete(
            &self,
            _parent: &str,
            _verdict: &str,
            _summary: Option<&str>,
            _thread_replies: &[crate::acp::delegation::transport::ThreadReply],
        ) -> TaskReportAck {
            TaskReportAck::rejected("no task engine in this process")
        }
    }

    use crate::acp::chat_authoring::{NewAutomationSpec, NewWorkTaskSpec};

    /// Records what the listener handed down and returns a canned outcome, so
    /// authoring tests can assert the token → context resolution without a DB.
    #[derive(Default)]
    struct StubAuthoring {
        automations: tokio::sync::Mutex<Vec<(AuthoringContext, NewAutomationSpec)>>,
        work_tasks: tokio::sync::Mutex<Vec<(AuthoringContext, NewWorkTaskSpec)>>,
    }
    #[async_trait]
    impl ChatAuthoringAccess for StubAuthoring {
        async fn create_automation(
            &self,
            ctx: AuthoringContext,
            spec: NewAutomationSpec,
        ) -> AuthoringOutcome {
            self.automations.lock().await.push((ctx, spec));
            AuthoringOutcome {
                created: true,
                kind: "automation".into(),
                id: Some(7),
                ..Default::default()
            }
        }
        async fn create_work_task(
            &self,
            ctx: AuthoringContext,
            spec: NewWorkTaskSpec,
        ) -> AuthoringOutcome {
            self.work_tasks.lock().await.push((ctx, spec));
            AuthoringOutcome {
                created: true,
                kind: "work_task".into(),
                id: Some(9),
                ..Default::default()
            }
        }
    }

    async fn make_broker(mock: Arc<MockSpawner>) -> Arc<DelegationBroker> {
        let broker = Arc::new(DelegationBroker::new(
            mock as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        // Production default is `enabled: false`; listener tests that don't
        // explicitly set their own config need the switch flipped on so
        // `handle_request` parks pending entries instead of returning
        // `Canceled { reason: "delegation disabled" }` straight away.
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        broker
    }

    async fn make_broker_with_attention(
        mock: Arc<MockSpawner>,
        attention: Arc<dyn DelegationAttentionStore>,
    ) -> Arc<DelegationBroker> {
        let broker = Arc::new(
            DelegationBroker::new(
                mock as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_attention_store(attention),
        );
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        broker
    }

    struct JoinEntryAttentionStore {
        inner: MemoryDelegationAttentionStore,
        list_calls: tokio::sync::mpsc::UnboundedSender<()>,
    }

    impl JoinEntryAttentionStore {
        fn new() -> (Arc<Self>, tokio::sync::mpsc::UnboundedReceiver<()>) {
            let (list_calls, receiver) = tokio::sync::mpsc::unbounded_channel();
            (
                Arc::new(Self {
                    inner: MemoryDelegationAttentionStore::new(),
                    list_calls,
                }),
                receiver,
            )
        }
    }

    #[async_trait]
    impl DelegationAttentionStore for JoinEntryAttentionStore {
        async fn open_or_recover(
            &self,
            request: NewAttentionRequest,
        ) -> Result<AttentionOpenResult, AttentionStoreError> {
            self.inner.open_or_recover(request).await
        }

        async fn list_open_for_tasks(
            &self,
            parent_conversation_id: i32,
            task_ids: &[String],
        ) -> Result<Vec<AttentionRequestSummary>, AttentionStoreError> {
            let _ = self.list_calls.send(());
            self.inner
                .list_open_for_tasks(parent_conversation_id, task_ids)
                .await
        }

        async fn wait_snapshot(
            &self,
            request_id: &str,
        ) -> Result<AttentionRecord, AttentionStoreError> {
            self.inner.wait_snapshot(request_id).await
        }

        async fn reply(
            &self,
            parent_conversation_id: i32,
            request_id: &str,
            reply: &str,
            at: chrono::DateTime<Utc>,
        ) -> Result<AttentionResolveResult, AttentionStoreError> {
            self.inner
                .reply(parent_conversation_id, request_id, reply, at)
                .await
        }

        async fn resolve_task(
            &self,
            task_id: &str,
            code: AttentionResolutionCode,
            at: chrono::DateTime<Utc>,
        ) -> Result<Option<AttentionRecord>, AttentionStoreError> {
            self.inner.resolve_task(task_id, code, at).await
        }

        async fn reconcile_open(
            &self,
            at: chrono::DateTime<Utc>,
        ) -> Result<Vec<AttentionRecord>, AttentionStoreError> {
            self.inner.reconcile_open(at).await
        }
    }

    struct ContinuationTestPort {
        snapshot_calls: AtomicUsize,
        snapshot_entered: std::sync::Mutex<Option<oneshot::Sender<()>>>,
        snapshot_release: tokio::sync::Mutex<Option<oneshot::Receiver<()>>>,
        suspend_entered: std::sync::Mutex<Option<oneshot::Sender<SuspendRequest>>>,
        suspend_release: tokio::sync::Mutex<Option<oneshot::Receiver<()>>>,
        admissions: std::sync::Mutex<Vec<(u64, ContinuationWakeReason)>>,
        fail_snapshot: bool,
    }

    impl ContinuationTestPort {
        fn ready() -> Arc<Self> {
            Arc::new(Self {
                snapshot_calls: AtomicUsize::new(0),
                snapshot_entered: std::sync::Mutex::new(None),
                snapshot_release: tokio::sync::Mutex::new(None),
                suspend_entered: std::sync::Mutex::new(None),
                suspend_release: tokio::sync::Mutex::new(None),
                admissions: std::sync::Mutex::new(Vec::new()),
                fail_snapshot: false,
            })
        }

        fn failing() -> Arc<Self> {
            Arc::new(Self {
                fail_snapshot: true,
                ..Self::ready_value()
            })
        }

        fn snapshot_gated() -> (Arc<Self>, oneshot::Receiver<()>, oneshot::Sender<()>) {
            let (entered_tx, entered_rx) = oneshot::channel();
            let (release_tx, release_rx) = oneshot::channel();
            (
                Arc::new(Self {
                    snapshot_entered: std::sync::Mutex::new(Some(entered_tx)),
                    snapshot_release: tokio::sync::Mutex::new(Some(release_rx)),
                    ..Self::ready_value()
                }),
                entered_rx,
                release_tx,
            )
        }

        fn suspend_gated() -> (
            Arc<Self>,
            oneshot::Receiver<SuspendRequest>,
            oneshot::Sender<()>,
        ) {
            let (entered_tx, entered_rx) = oneshot::channel();
            let (release_tx, release_rx) = oneshot::channel();
            (
                Arc::new(Self {
                    suspend_entered: std::sync::Mutex::new(Some(entered_tx)),
                    suspend_release: tokio::sync::Mutex::new(Some(release_rx)),
                    ..Self::ready_value()
                }),
                entered_rx,
                release_tx,
            )
        }

        fn ready_value() -> Self {
            Self {
                snapshot_calls: AtomicUsize::new(0),
                snapshot_entered: std::sync::Mutex::new(None),
                snapshot_release: tokio::sync::Mutex::new(None),
                suspend_entered: std::sync::Mutex::new(None),
                suspend_release: tokio::sync::Mutex::new(None),
                admissions: std::sync::Mutex::new(Vec::new()),
                fail_snapshot: false,
            }
        }
    }

    #[async_trait]
    impl ParentContinuationPort for ContinuationTestPort {
        async fn snapshot_parent(
            &self,
            connection_id: &str,
        ) -> Result<ParentTurnSnapshot, ContinuationError> {
            self.snapshot_calls.fetch_add(1, Ordering::SeqCst);
            if let Some(entered) = self
                .snapshot_entered
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take()
            {
                let _ = entered.send(());
            }
            if let Some(release) = self.snapshot_release.lock().await.take() {
                let _ = release.await;
            }
            if self.fail_snapshot {
                return Err(ContinuationError::ParentUnavailable);
            }
            Ok(ParentTurnSnapshot {
                connection_id: connection_id.to_string(),
                conversation_id: 1,
                session_id: "session-1".into(),
                turn_generation: 1,
                turn_in_flight: true,
            })
        }

        async fn suspend_parent(
            &self,
            request: SuspendRequest,
        ) -> Result<SuspensionAck, ContinuationError> {
            if let Some(entered) = self
                .suspend_entered
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .take()
            {
                let _ = entered.send(SuspendRequest {
                    continuation_id: request.continuation_id.clone(),
                    parent_connection_id: request.parent_connection_id.clone(),
                    parent_conversation_id: request.parent_conversation_id,
                    parent_session_id: request.parent_session_id.clone(),
                    parent_turn_generation: request.parent_turn_generation,
                });
            }
            if let Some(release) = self.suspend_release.lock().await.take() {
                let _ = release.await;
            }
            Ok(SuspensionAck {
                continuation_id: request.continuation_id,
                parent_turn_generation: request.parent_turn_generation,
            })
        }

        async fn admit_continuation(
            &self,
            request: ContinuationPromptRequest,
        ) -> Result<PromptAdmissionResult, ContinuationError> {
            self.admissions
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push((
                    request.continuation_generation,
                    request.origin.wake_reason(),
                ));
            Ok(PromptAdmissionResult::Admitted)
        }

        async fn publish_waiting(
            &self,
            _connection_id: &str,
            _waiting: Option<ContinuationWaitingProjection>,
        ) -> Result<(), ContinuationError> {
            Ok(())
        }

        async fn publish_failure(
            &self,
            _connection_id: &str,
            _code: ContinuationFailureCode,
        ) -> Result<(), ContinuationError> {
            Ok(())
        }
    }

    struct ReleaseObservedStore {
        inner: InMemoryContinuationStore,
        ownership_wins: AtomicUsize,
    }

    impl ReleaseObservedStore {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                inner: InMemoryContinuationStore::default(),
                ownership_wins: AtomicUsize::new(0),
            })
        }

        fn ownership_wins(&self) -> usize {
            self.ownership_wins.load(Ordering::SeqCst)
        }

        fn record_selected_transition(
            &self,
            expected: ContinuationState,
            target: ContinuationState,
            won: bool,
        ) {
            if won
                && expected != target
                && matches!(
                    target,
                    ContinuationState::WakePending
                        | ContinuationState::Cancelled
                        | ContinuationState::Failed
                )
            {
                self.ownership_wins.fetch_add(1, Ordering::SeqCst);
            }
        }
    }

    #[async_trait]
    impl ContinuationStore for ReleaseObservedStore {
        async fn insert_arming(
            &self,
            new: NewContinuation,
        ) -> Result<ContinuationRecord, ContStoreError> {
            self.inner.insert_arming(new).await
        }

        async fn load(
            &self,
            continuation_id: &str,
        ) -> Result<Option<ContinuationRecord>, ContStoreError> {
            self.inner.load(continuation_id).await
        }

        async fn load_active_for_conversation(
            &self,
            conversation_id: i32,
        ) -> Result<Option<ContinuationRecord>, ContStoreError> {
            self.inner
                .load_active_for_conversation(conversation_id)
                .await
        }

        async fn list_non_terminal(&self) -> Result<Vec<ContinuationRecord>, ContStoreError> {
            self.inner.list_non_terminal().await
        }

        async fn cas_transition(
            &self,
            continuation_id: &str,
            generation: u64,
            expected_version: u64,
            expected_state: ContinuationState,
            patch: ContinuationPatch,
        ) -> Result<Option<ContinuationRecord>, ContStoreError> {
            let target = patch.state;
            let result = self
                .inner
                .cas_transition(
                    continuation_id,
                    generation,
                    expected_version,
                    expected_state,
                    patch,
                )
                .await?;
            self.record_selected_transition(expected_state, target, result.is_some());
            Ok(result)
        }

        async fn cas_fail_and_cancel_parent(
            &self,
            continuation_id: &str,
            generation: u64,
            expected_version: u64,
            expected_state: ContinuationState,
            failure_code: ContinuationFailureCode,
            finished_at: chrono::DateTime<Utc>,
        ) -> Result<Option<ContinuationRecord>, ContStoreError> {
            let result = self
                .inner
                .cas_fail_and_cancel_parent(
                    continuation_id,
                    generation,
                    expected_version,
                    expected_state,
                    failure_code,
                    finished_at,
                )
                .await?;
            self.record_selected_transition(
                expected_state,
                ContinuationState::Failed,
                result.is_some(),
            );
            Ok(result)
        }

        async fn cas_claim_cleanup(
            &self,
            continuation_id: &str,
            generation: u64,
            expected_version: u64,
            expected_state: ContinuationState,
        ) -> Result<Option<ContinuationRecord>, ContStoreError> {
            self.inner
                .cas_claim_cleanup(
                    continuation_id,
                    generation,
                    expected_version,
                    expected_state,
                )
                .await
        }

        async fn matches_admitted_marker(
            &self,
            conversation_id: i32,
            marker: &str,
        ) -> Result<bool, ContStoreError> {
            self.inner
                .matches_admitted_marker(conversation_id, marker)
                .await
        }

        async fn load_latest_failure_for_conversation(
            &self,
            conversation_id: i32,
        ) -> Result<Option<ContinuationRecord>, ContStoreError> {
            self.inner
                .load_latest_failure_for_conversation(conversation_id)
                .await
        }
    }

    fn continuation_registry_with_store(
        broker: Arc<DelegationBroker>,
        store: Arc<dyn ContinuationStore>,
        port: Arc<ContinuationTestPort>,
    ) -> (Arc<TokenRegistry>, Arc<DelegationContinuationCoordinator>) {
        let coordinator = Arc::new(DelegationContinuationCoordinator::new(
            store,
            broker,
            Arc::new(crate::acp::delegation::metrics::DelegationMetrics::default()),
            port,
            Arc::new(SystemContinuationClock::new()),
        ));
        let tokens = Arc::new(TokenRegistry::with_continuation_coordinator(
            coordinator.clone(),
        ));
        (tokens, coordinator)
    }

    fn continuation_registry(
        broker: Arc<DelegationBroker>,
        store: Arc<InMemoryContinuationStore>,
        port: Arc<ContinuationTestPort>,
    ) -> (Arc<TokenRegistry>, Arc<DelegationContinuationCoordinator>) {
        continuation_registry_with_store(broker, store as Arc<dyn ContinuationStore>, port)
    }

    fn continuation_token_entry(enabled: bool) -> TokenEntry {
        TokenEntry {
            parent_connection_id: "parent-conn".into(),
            working_dir: test_working_dir(),
            coordination_v1: true,
            delegation_continuation_v1: enabled,
            role: CompanionRole::Root,
            workflow_v2: false,
            completion_v2: false,
            bound_task_id: None,

            agent_hosts_tools: false,
        }
    }

    struct ContinuationReleaseHarness {
        broker: Arc<DelegationBroker>,
        spawner: Arc<MockSpawner>,
        store: Arc<ReleaseObservedStore>,
        coordinator: Arc<DelegationContinuationCoordinator>,
        wait_cancel: Arc<crate::acp::delegation::wait_cancel::WaitCancelRegistry>,
        task_id: String,
        stamp: WaitStamp,
        status_task:
            Option<tokio::task::JoinHandle<Result<DelegationStatusBatch, ContinuationError>>>,
        response_count: Arc<AtomicUsize>,
        suspend_release: Option<oneshot::Sender<()>>,
        arm_suspended_ready: Option<oneshot::Receiver<()>>,
        allow_decision: Option<oneshot::Sender<()>>,
        snapshot_before: Option<oneshot::Receiver<()>>,
        snapshot_allow_read: Option<oneshot::Sender<()>>,
        snapshot_after: Option<oneshot::Receiver<()>>,
        snapshot_allow_assemble: Option<oneshot::Sender<()>>,
    }

    impl ContinuationReleaseHarness {
        async fn new(label: &str, gate_snapshot: bool) -> Self {
            let spawner = Arc::new(MockSpawner::new());
            let broker = make_broker(spawner.clone()).await;
            let task_id = broker.seed_live_task_for_test("parent-conn", label).await;
            let store = ReleaseObservedStore::new();
            let (port, suspend_entered, suspend_release) = ContinuationTestPort::suspend_gated();
            let (tokens, coordinator) = continuation_registry_with_store(
                broker.clone(),
                store.clone() as Arc<dyn ContinuationStore>,
                port,
            );
            tokens
                .register("tok".into(), continuation_token_entry(true))
                .await;
            let wait_cancel = crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared();
            let listener = make_listener_with_wait_cancel(
                broker.clone(),
                tokens,
                Some(1),
                wait_cancel.clone(),
            );
            let decision = listener.install_status_release_decision_gate().await;
            let snapshot = if gate_snapshot {
                Some(broker.install_status_snapshot_gate().await)
            } else {
                None
            };
            let response_count = Arc::new(AtomicUsize::new(0));
            let parent_tool_use_id = format!("wait-{label}");
            let status_task = tokio::spawn({
                let listener = listener.clone();
                let task_id = task_id.clone();
                let response_count = response_count.clone();
                async move {
                    let result = listener
                        .process_status(BrokerStatusRequest {
                            token: "tok".into(),
                            task_ids: vec![task_id],
                            wait_ms: Some(0),
                            return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                            parent_tool_use_id,
                        })
                        .await
                        .map(|processed| processed.batch);
                    if result.is_ok() {
                        response_count.fetch_add(1, Ordering::SeqCst);
                    }
                    result
                }
            });
            decision
                .before_select_entered
                .await
                .expect("status reaches the gated release decision");
            suspend_entered
                .await
                .expect("durable arm reaches the suspension port");
            let stamp = tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Some(stamp) = wait_cancel.live_wait_stamps().await.into_iter().next() {
                        break stamp;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("exact wait stamp is registered");
            let (snapshot_before, snapshot_allow_read, snapshot_after, snapshot_allow_assemble) =
                match snapshot {
                    Some(gate) => (
                        Some(gate.before_read_entered),
                        Some(gate.allow_read),
                        Some(gate.after_classification_entered),
                        Some(gate.allow_assemble),
                    ),
                    None => (None, None, None, None),
                };
            Self {
                broker,
                spawner,
                store,
                coordinator,
                wait_cancel,
                task_id,
                stamp,
                status_task: Some(status_task),
                response_count,
                suspend_release: Some(suspend_release),
                arm_suspended_ready: Some(decision.arm_suspended_ready),
                allow_decision: Some(decision.allow_select),
                snapshot_before,
                snapshot_allow_read,
                snapshot_after,
                snapshot_allow_assemble,
            }
        }

        fn release_suspension(&mut self) {
            self.suspend_release.take().unwrap().send(()).unwrap();
        }

        async fn await_arm_suspended(&mut self) {
            self.arm_suspended_ready
                .take()
                .unwrap()
                .await
                .expect("ArmStatus::Suspended is ready");
        }

        fn release_decision(&mut self) {
            self.allow_decision.take().unwrap().send(()).unwrap();
        }

        async fn cancel_exact(&self) {
            assert_eq!(
                self.wait_cancel
                    .cancel(&self.stamp, CancelCause::AutoTimeout)
                    .await,
                WaitCancelResult::Cancelled
            );
        }

        async fn await_snapshot_before(&mut self) {
            self.snapshot_before.take().unwrap().await.unwrap();
        }

        fn allow_snapshot_read(&mut self) {
            self.snapshot_allow_read.take().unwrap().send(()).unwrap();
        }

        async fn await_snapshot_after(&mut self) {
            self.snapshot_after.take().unwrap().await.unwrap();
        }

        fn allow_snapshot_assemble(&mut self) {
            self.snapshot_allow_assemble
                .take()
                .unwrap()
                .send(())
                .unwrap();
        }

        async fn finish_status(&mut self) -> DelegationStatusBatch {
            tokio::time::timeout(Duration::from_secs(2), self.status_task.take().unwrap())
                .await
                .expect("one foreground response")
                .expect("status task joins")
                .expect("status result")
        }

        async fn await_waiting(&self) -> ContinuationRecord {
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Some(row) = self.store.load_active_for_conversation(1).await.unwrap() {
                        if row.state == ContinuationState::Waiting {
                            break row;
                        }
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("released suspension commits the durable Waiting owner")
        }

        async fn assert_common(&self, expected_child_cancels: usize) {
            tokio::time::timeout(Duration::from_secs(2), async {
                while self.wait_cancel.contains(&self.stamp.wait_id).await
                    || self.store.ownership_wins() != 1
                    || self.spawner.cancels.lock().await.len() != expected_child_cancels
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("release invariants settle deterministically");
            assert_eq!(self.response_count.load(Ordering::SeqCst), 1);
            assert_eq!(self.store.ownership_wins(), 1);
            assert_eq!(
                self.spawner.cancels.lock().await.len(),
                expected_child_cancels
            );
            assert_eq!(
                self.spawner.disconnects.lock().await.len(),
                1,
                "only the explicit terminal/Stop lifecycle tears down the child"
            );
            assert_eq!(
                self.wait_cancel
                    .cancel(&self.stamp, CancelCause::AutoTimeout)
                    .await,
                WaitCancelResult::NotFound,
                "the exact WaitStamp is cleaned, not merely a same-id replacement"
            );
        }
    }

    #[derive(Clone, Copy)]
    enum TestFlushMode {
        Pass,
        GateOk,
        GateErr,
    }

    struct FlushGateStream<S> {
        inner: S,
        mode: TestFlushMode,
        entered: Option<oneshot::Sender<()>>,
        release: Option<oneshot::Receiver<()>>,
        successful_flushes: Arc<AtomicUsize>,
        counted: bool,
    }

    impl<S: AsyncRead + Unpin> AsyncRead for FlushGateStream<S> {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_read(cx, buf)
        }
    }

    impl<S: AsyncWrite + Unpin> AsyncWrite for FlushGateStream<S> {
        fn poll_write(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &[u8],
        ) -> Poll<std::io::Result<usize>> {
            Pin::new(&mut self.inner).poll_write(cx, buf)
        }

        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
            if !matches!(self.mode, TestFlushMode::Pass) {
                if let Some(entered) = self.entered.take() {
                    let _ = entered.send(());
                }
                if let Some(release) = self.release.as_mut() {
                    match Pin::new(release).poll(cx) {
                        Poll::Pending => return Poll::Pending,
                        Poll::Ready(_) => self.release = None,
                    }
                }
                if matches!(self.mode, TestFlushMode::GateErr) {
                    return Poll::Ready(Err(std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        "injected status response flush failure",
                    )));
                }
            }
            match Pin::new(&mut self.inner).poll_flush(cx) {
                Poll::Ready(Ok(())) => {
                    if !self.counted {
                        self.successful_flushes.fetch_add(1, Ordering::SeqCst);
                        self.counted = true;
                    }
                    Poll::Ready(Ok(()))
                }
                other => other,
            }
        }

        fn poll_shutdown(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_shutdown(cx)
        }
    }

    struct ServeOneContinuationHarness {
        broker: Arc<DelegationBroker>,
        spawner: Arc<MockSpawner>,
        store: Arc<ReleaseObservedStore>,
        port: Arc<ContinuationTestPort>,
        coordinator: Arc<DelegationContinuationCoordinator>,
        wait_cancel: Arc<crate::acp::delegation::wait_cancel::WaitCancelRegistry>,
        task_id: String,
        client: Option<tokio::io::DuplexStream>,
        server_task: Option<tokio::task::JoinHandle<std::io::Result<()>>>,
        suspend_entered: Option<oneshot::Receiver<SuspendRequest>>,
        suspend_release: Option<oneshot::Sender<()>>,
        flush_entered: Option<oneshot::Receiver<()>>,
        flush_release: Option<oneshot::Sender<()>>,
        successful_flushes: Arc<AtomicUsize>,
        stamp: Option<WaitStamp>,
        continuation_id: Option<String>,
        generation: Option<u64>,
    }

    impl ServeOneContinuationHarness {
        async fn new(
            label: &str,
            mode: TestFlushMode,
            attention: Option<Arc<dyn DelegationAttentionStore>>,
        ) -> Self {
            let spawner = Arc::new(MockSpawner::new());
            let broker = match attention {
                Some(store) => make_broker_with_attention(spawner.clone(), store).await,
                None => make_broker(spawner.clone()).await,
            };
            let task_id = broker.seed_live_task_for_test("parent-conn", label).await;
            let store = ReleaseObservedStore::new();
            let (port, suspend_entered, suspend_release) = ContinuationTestPort::suspend_gated();
            let (tokens, coordinator) = continuation_registry_with_store(
                broker.clone(),
                store.clone() as Arc<dyn ContinuationStore>,
                port.clone(),
            );
            tokens
                .register("tok".into(), continuation_token_entry(true))
                .await;
            let wait_cancel = crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared();
            let listener = make_listener_with_wait_cancel(
                broker.clone(),
                tokens,
                Some(1),
                wait_cancel.clone(),
            );
            let (client, server) = tokio::io::duplex(8 * 1024);
            let successful_flushes = Arc::new(AtomicUsize::new(0));
            let (entered_tx, entered_rx) = oneshot::channel();
            let (release_tx, release_rx) = oneshot::channel();
            let mut server = FlushGateStream {
                inner: server,
                mode,
                entered: (!matches!(mode, TestFlushMode::Pass)).then_some(entered_tx),
                release: (!matches!(mode, TestFlushMode::Pass)).then_some(release_rx),
                successful_flushes: successful_flushes.clone(),
                counted: false,
            };
            let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });
            Self {
                broker,
                spawner,
                store,
                port,
                coordinator,
                wait_cancel,
                task_id,
                client: Some(client),
                server_task: Some(server_task),
                suspend_entered: Some(suspend_entered),
                suspend_release: Some(suspend_release),
                flush_entered: (!matches!(mode, TestFlushMode::Pass)).then_some(entered_rx),
                flush_release: (!matches!(mode, TestFlushMode::Pass)).then_some(release_tx),
                successful_flushes,
                stamp: None,
                continuation_id: None,
                generation: None,
            }
        }

        async fn send_join_status(&mut self) {
            write_frame(
                self.client.as_mut().unwrap(),
                &BrokerMessage::Status(BrokerStatusRequest {
                    token: "tok".into(),
                    task_ids: vec![self.task_id.clone()],
                    wait_ms: Some(0),
                    return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                    parent_tool_use_id: "foreground-release-test".into(),
                }),
            )
            .await
            .unwrap();
            self.suspend_entered
                .take()
                .unwrap()
                .await
                .expect("suspension reached");
            self.stamp = Some(
                tokio::time::timeout(Duration::from_secs(2), async {
                    loop {
                        if let Some(stamp) =
                            self.wait_cancel.live_wait_stamps().await.into_iter().next()
                        {
                            break stamp;
                        }
                        tokio::task::yield_now().await;
                    }
                })
                .await
                .expect("exact wait stamp"),
            );
            let row = self
                .store
                .load_active_for_conversation(1)
                .await
                .unwrap()
                .unwrap();
            self.continuation_id = Some(row.continuation_id);
            self.generation = Some(row.generation);
        }

        fn release_suspension(&mut self) {
            self.suspend_release.take().unwrap().send(()).unwrap();
        }

        async fn await_flush(&mut self) {
            self.flush_entered.take().unwrap().await.unwrap();
        }

        fn release_flush(&mut self) {
            self.flush_release.take().unwrap().send(()).unwrap();
        }

        async fn read_one_response(&mut self) -> BrokerResponse {
            read_frame(self.client.as_mut().unwrap()).await.unwrap()
        }

        async fn join_server(&mut self) -> std::io::Result<()> {
            self.server_task.take().unwrap().await.unwrap()
        }

        async fn await_one_admission(&self) -> (u64, ContinuationWakeReason) {
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if let Some(record) = self
                        .port
                        .admissions
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .first()
                        .copied()
                    {
                        break record;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("one same-generation admission")
        }

        async fn await_wake_pending(&self) -> ContinuationRecord {
            let continuation_id = self.continuation_id.as_deref().unwrap();
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    let row = self.store.load(continuation_id).await.unwrap().unwrap();
                    if row.state == ContinuationState::WakePending {
                        break row;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("one wake CAS wins while the frame is gated")
        }

        async fn assert_common(
            &self,
            expected_flushes: usize,
            expected_cancels: usize,
            expected_disconnects: usize,
        ) {
            let stamp = self.stamp.as_ref().unwrap();
            tokio::time::timeout(Duration::from_secs(2), async {
                while self.wait_cancel.contains(&stamp.wait_id).await
                    || self.store.ownership_wins() != 1
                    || self.spawner.cancels.lock().await.len() != expected_cancels
                    || self.spawner.disconnects.lock().await.len() != expected_disconnects
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("serve_one lifecycle settles");
            assert_eq!(
                self.successful_flushes.load(Ordering::SeqCst),
                expected_flushes
            );
            assert_eq!(self.store.ownership_wins(), 1);
            assert_eq!(self.spawner.cancels.lock().await.len(), expected_cancels);
            assert_eq!(
                self.spawner.disconnects.lock().await.len(),
                expected_disconnects
            );
            assert_eq!(
                self.wait_cancel
                    .cancel(stamp, CancelCause::AutoTimeout)
                    .await,
                WaitCancelResult::NotFound
            );
        }
    }

    #[tokio::test(start_paused = true)]
    async fn foreground_release_blocks_terminal_admission_until_frame_flush() {
        let mut fx =
            ServeOneContinuationHarness::new("frame-terminal", TestFlushMode::GateOk, None).await;
        fx.send_join_status().await;
        fx.release_suspension();
        fx.await_flush().await;
        complete_running_task(&fx.broker, &fx.task_id).await;
        let row = fx.await_wake_pending().await;
        assert_eq!(row.state, ContinuationState::WakePending);
        assert!(fx.port.admissions.lock().unwrap().is_empty());
        assert_eq!(fx.spawner.disconnects.lock().await.len(), 1);
        fx.release_flush();
        let _response = fx.read_one_response().await;
        fx.join_server().await.expect("one response frame flushed");
        let (generation, reason) = fx.await_one_admission().await;
        assert_eq!(generation, fx.generation.unwrap());
        assert_eq!(reason, ContinuationWakeReason::AllTerminal);
        fx.assert_common(1, 0, 1).await;
    }

    #[tokio::test(start_paused = true)]
    async fn foreground_release_blocks_attention_admission_until_frame_flush() {
        let attention = Arc::new(MemoryDelegationAttentionStore::new());
        let mut fx = ServeOneContinuationHarness::new(
            "frame-attention",
            TestFlushMode::GateOk,
            Some(attention.clone() as Arc<dyn DelegationAttentionStore>),
        )
        .await;
        fx.send_join_status().await;
        fx.release_suspension();
        fx.await_flush().await;
        attention
            .open_or_recover(NewAttentionRequest {
                task_id: fx.task_id.clone(),
                parent_conversation_id: 1,
                child_conversation_id: 99,
                child_tool_call_id: "child-tool".into(),
                message: "Need a decision".into(),
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        fx.broker.notify_attention_changed_for_test();
        let row = fx.await_wake_pending().await;
        assert_eq!(
            row.wake_reason,
            Some(ContinuationWakeReason::AttentionRequired)
        );
        assert!(fx.port.admissions.lock().unwrap().is_empty());
        fx.release_flush();
        let _response = fx.read_one_response().await;
        fx.join_server().await.expect("one response frame flushed");
        let (generation, reason) = fx.await_one_admission().await;
        assert_eq!(generation, fx.generation.unwrap());
        assert_eq!(reason, ContinuationWakeReason::AttentionRequired);
        fx.assert_common(1, 0, 0).await;
        complete_running_task(&fx.broker, &fx.task_id).await;
    }

    #[tokio::test]
    async fn foreground_release_peer_eof_read_branch_opens_same_generation() {
        let mut fx = ServeOneContinuationHarness::new("peer-eof", TestFlushMode::Pass, None).await;
        fx.send_join_status().await;
        drop(fx.client.take());
        fx.join_server()
            .await
            .expect("EOF/read branch returns Ok(())");
        fx.release_suspension();
        assert_eq!(fx.spawner.disconnects.lock().await.len(), 0);
        complete_running_task(&fx.broker, &fx.task_id).await;
        let (generation, reason) = fx.await_one_admission().await;
        assert_eq!(generation, fx.generation.unwrap());
        assert_eq!(reason, ContinuationWakeReason::AllTerminal);
        fx.assert_common(0, 0, 1).await;
    }

    #[tokio::test]
    async fn foreground_release_response_write_failure_opens_same_generation() {
        let mut fx =
            ServeOneContinuationHarness::new("peer-write-fail", TestFlushMode::GateErr, None).await;
        fx.send_join_status().await;
        fx.release_suspension();
        fx.await_flush().await;
        complete_running_task(&fx.broker, &fx.task_id).await;
        fx.await_wake_pending().await;
        assert!(fx.port.admissions.lock().unwrap().is_empty());
        assert_eq!(fx.spawner.disconnects.lock().await.len(), 1);
        fx.release_flush();
        let error = fx.join_server().await.expect_err("injected flush fails");
        assert_eq!(error.kind(), std::io::ErrorKind::BrokenPipe);
        let (generation, reason) = fx.await_one_admission().await;
        assert_eq!(generation, fx.generation.unwrap());
        assert_eq!(reason, ContinuationWakeReason::AllTerminal);
        fx.assert_common(0, 0, 1).await;
    }

    #[tokio::test]
    async fn foreground_release_wait_remains_user_stop_cancelable() {
        let mut fx =
            ServeOneContinuationHarness::new("stop-while-fenced", TestFlushMode::GateOk, None)
                .await;
        fx.send_join_status().await;
        fx.release_suspension();
        fx.await_flush().await;
        assert_eq!(
            fx.coordinator
                .handle_parent_stop("parent-conn", 1)
                .await
                .unwrap(),
            1
        );
        fx.release_flush();
        let _response = fx.read_one_response().await;
        fx.join_server().await.expect("one response frame flushed");
        assert!(fx.port.admissions.lock().unwrap().is_empty());
        let row = fx
            .store
            .load(fx.continuation_id.as_deref().unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.state, ContinuationState::Cancelled);
        fx.assert_common(1, 1, 1).await;
    }

    #[tokio::test]
    async fn continuation_registry_weak_owner_drops_and_is_instance_scoped() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let (tokens, coordinator) =
            continuation_registry(broker.clone(), store, ContinuationTestPort::ready());
        let weak = Arc::downgrade(&coordinator);
        assert!(Arc::ptr_eq(
            &tokens
                .continuation_coordinator()
                .expect("registry resolves its live AppState coordinator"),
            &coordinator,
        ));

        drop(coordinator);

        assert!(
            weak.upgrade().is_none(),
            "the registry must not keep the AppState coordinator alive"
        );
        assert!(tokens.continuation_coordinator().is_none());

        let second_store = Arc::new(InMemoryContinuationStore::default());
        let (second_tokens, second_coordinator) =
            continuation_registry(broker, second_store, ContinuationTestPort::ready());
        assert!(tokens.continuation_coordinator().is_none());
        assert!(Arc::ptr_eq(
            &second_tokens
                .continuation_coordinator()
                .expect("a separate registry resolves only its own coordinator"),
            &second_coordinator,
        ));
    }

    fn make_listener(
        broker: Arc<DelegationBroker>,
        tokens: Arc<TokenRegistry>,
        parent_conversation: Option<i32>,
    ) -> Arc<DelegationListener> {
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(parent_conversation)),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    #[tokio::test]
    async fn orchestration_binding_query_auth_is_root_coordination_and_token_scoped() {
        let tokens = Arc::new(TokenRegistry::default());
        let entry = |role, coordination_v1| TokenEntry {
            parent_connection_id: "parent-conn".into(),
            working_dir: test_working_dir(),
            coordination_v1,
            delegation_continuation_v1: true,
            role,
            workflow_v2: false,
            completion_v2: false,
            bound_task_id: None,

            agent_hosts_tools: false,
        };
        tokens
            .register("root".into(), entry(CompanionRole::Root, true))
            .await;
        tokens
            .register("child".into(), entry(CompanionRole::DelegationChild, true))
            .await;
        tokens
            .register("no-coordination".into(), entry(CompanionRole::Root, false))
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens.clone(),
            Some(77),
        );

        assert_eq!(
            listener
                .orchestration_binding_query_auth_context("root")
                .await
                .expect("root auth context")
                .conversation_id,
            77,
            "workflow_v2=false must not block the read-only query"
        );
        for (token, expected) in [
            ("invalid", OrchestrationBindingQueryAuthError::InvalidToken),
            ("child", OrchestrationBindingQueryAuthError::RootOnly),
            (
                "no-coordination",
                OrchestrationBindingQueryAuthError::CoordinationUnavailable,
            ),
        ] {
            assert_eq!(
                listener
                    .orchestration_binding_query_auth_context(token)
                    .await,
                Err(expected)
            );
            let outcome = listener
                .process_orchestration_bindings(BrokerOrchestrationBindingsRequest {
                    token: token.into(),
                    namespace: "brainstorm-to-delivery".into(),
                    limit: 100,
                    page_limit: None,
                    snapshot_id: None,
                    cursor: None,
                    admission_intent: None,
                })
                .await;
            assert_eq!(outcome["error"]["code"], expected.code());
            assert!(outcome.get("runs").is_none());
        }

        let no_parent = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            None,
        );
        assert_eq!(
            no_parent
                .orchestration_binding_query_auth_context("root")
                .await,
            Err(OrchestrationBindingQueryAuthError::NoActiveConversation)
        );
    }

    #[tokio::test]
    async fn orchestration_admission_ticket_issue_returns_private_preparation_envelope() {
        use crate::acp::delegation::run_store::RunStore;
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};

        let db = Arc::new(fresh_in_memory_db().await);
        let folder = seed_folder(&db, "/tmp/admission-ticket-issue").await;
        let parent_id = seed_conversation(&db, folder, AgentType::Codex).await;
        let runs = Arc::new(RunStore::new(db));
        let broker = Arc::new(
            DelegationBroker::new(
                Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_run_store(runs),
        );
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "root".into(),
                TokenEntry {
                    parent_connection_id: "parent-conn".into(),
                    working_dir: test_working_dir(),
                    coordination_v1: true,
                    delegation_continuation_v1: true,
                    role: CompanionRole::Root,
                    workflow_v2: false,
                    completion_v2: false,
                    bound_task_id: None,

                    agent_hosts_tools: false,
                },
            )
            .await;
        let listener = make_listener(broker, tokens, Some(parent_id));
        let message: BrokerMessage = serde_json::from_value(json!({
            "kind": "orchestration_bindings",
            "token": "root",
            "namespace": "brainstorm-to-delivery",
            "limit": 200,
            "admission_intent": {
                "schema_version": 1,
                "dispatch_intent_id": "8f95dd45-9eca-42a8-9909-0ac00be8ad52",
                "request_fingerprint": "2a44be9d1662a314cbbd2c8111bcf83159be7bdc93abadff977d01447f986648",
                "kind": "first",
                "work_unit_key": "task|7|implementer|codex|none",
                "agent_type": "codex",
                "profile_id": null,
                "target_task_id": null,
                "replacement_reason": null,
                "orchestration_binding": null
            }
        }))
        .expect("private broker transport accepts admission intent");
        let BrokerMessage::OrchestrationBindings(request) = message else {
            panic!("expected orchestration binding request");
        };

        let outcome = listener.process_orchestration_bindings(request).await;
        assert_eq!(outcome["page"]["page_start"], 0);
        assert_eq!(outcome["admission"]["protocol"], "ticket_v1");
        assert_eq!(outcome["admission"]["outcome"], "prepared");
        assert_eq!(
            outcome["admission"]["dispatch_intent_id"],
            "8f95dd45-9eca-42a8-9909-0ac00be8ad52"
        );
        assert!(outcome["admission"]["ticket"]
            .as_str()
            .is_some_and(crate::acp::delegation::types::is_canonical_uuid));
        assert!(outcome["admission"]["expires_at"].is_string());
    }

    #[tokio::test]
    async fn orchestration_admission_ticket_issue_replays_exact_intent_and_rejects_conflict() {
        use crate::acp::delegation::run_store::RunStore;
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
        use sea_orm::ConnectionTrait;

        const TASK_ID: &str = "6b228a7d-4ac9-4bc7-a16e-f4ecf6f0fd45";
        const INTENT_ID: &str = "8f95dd45-9eca-42a8-9909-0ac00be8ad52";
        const FINGERPRINT: &str =
            "2a44be9d1662a314cbbd2c8111bcf83159be7bdc93abadff977d01447f986648";

        let db = Arc::new(fresh_in_memory_db().await);
        let folder = seed_folder(&db, "/tmp/admission-intent-replay").await;
        let parent_id = seed_conversation(&db, folder, AgentType::Codex).await;
        let child_id = seed_conversation(&db, folder, AgentType::Codex).await;
        db.conn
            .execute_unprepared(&format!(
                "INSERT INTO delegation_task_runs (task_id, root_task_id, generation, \
                 parent_conversation_id, child_conversation_id, agent_type, admission_class, \
                 lineage_root_task_id, work_unit_key, request_fingerprint, dispatch_intent_id, \
                 history_only, status, created_at, updated_at) VALUES \
                 ('{TASK_ID}', '{TASK_ID}', 1, {parent_id}, {child_id}, 'codex', \
                  'normal_revision', '{TASK_ID}', 'task|7|implementer|codex|none', \
                  '{FINGERPRINT}', '{INTENT_ID}', 0, 'completed', \
                  '2026-08-17T08:00:00Z', '2026-08-17T08:00:00Z')"
            ))
            .await
            .unwrap();

        let runs = Arc::new(RunStore::new(db));
        let broker = Arc::new(
            DelegationBroker::new(
                Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_run_store(runs),
        );
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "root".into(),
                TokenEntry {
                    parent_connection_id: "parent-conn".into(),
                    working_dir: test_working_dir(),
                    coordination_v1: true,
                    delegation_continuation_v1: true,
                    role: CompanionRole::Root,
                    workflow_v2: false,
                    completion_v2: false,
                    bound_task_id: None,

                    agent_hosts_tools: false,
                },
            )
            .await;
        let listener = make_listener(broker, tokens, Some(parent_id));
        let base_intent = json!({
            "schema_version": 1,
            "dispatch_intent_id": INTENT_ID,
            "request_fingerprint": FINGERPRINT,
            "kind": "first",
            "work_unit_key": "task|7|implementer|codex|none",
            "agent_type": "codex",
            "profile_id": null,
            "target_task_id": null,
            "replacement_reason": null,
            "orchestration_binding": null
        });
        let request = |intent: Value| {
            let message: BrokerMessage = serde_json::from_value(json!({
                "kind": "orchestration_bindings",
                "token": "root",
                "namespace": "brainstorm-to-delivery",
                "limit": 200,
                "admission_intent": intent
            }))
            .expect("private broker transport accepts admission intent");
            let BrokerMessage::OrchestrationBindings(request) = message else {
                panic!("expected orchestration binding request");
            };
            request
        };

        let exact = listener
            .process_orchestration_bindings(request(base_intent.clone()))
            .await;
        assert_eq!(exact["page"]["runs"][0]["task_id"], TASK_ID);
        assert_eq!(exact["admission"]["outcome"], "already_admitted");
        assert_eq!(exact["admission"]["task_id"], TASK_ID);
        assert!(exact["admission"].get("ticket").is_none());

        let mut mismatches = Vec::new();
        let mut intent = base_intent.clone();
        intent["request_fingerprint"] = json!("b".repeat(64));
        mismatches.push(intent);
        let mut intent = base_intent.clone();
        intent["work_unit_key"] = json!("task|8|implementer|codex|none");
        mismatches.push(intent);
        let mut intent = base_intent.clone();
        intent["agent_type"] = json!("claude_code");
        mismatches.push(intent);
        let mut intent = base_intent.clone();
        intent["profile_id"] = json!("profile-b");
        mismatches.push(intent);
        let mut intent = base_intent.clone();
        intent["orchestration_binding"] = json!({
            "schema_version": 1,
            "namespace": "brainstorm-to-delivery",
            "generation": 1,
            "route_fingerprint": format!("sha256:{}", "a".repeat(64))
        });
        mismatches.push(intent);
        let mut intent = base_intent.clone();
        intent["kind"] = json!("continue");
        intent["target_task_id"] = json!(TASK_ID);
        mismatches.push(intent);
        let mut intent = base_intent.clone();
        intent["kind"] = json!("continue");
        intent["target_task_id"] = json!("11111111-1111-4111-8111-111111111111");
        mismatches.push(intent);
        let mut intent = base_intent.clone();
        intent["kind"] = json!("continue");
        intent["target_task_id"] = json!(TASK_ID);
        intent["work_unit_key"] = json!("task|8|implementer|codex|none");
        mismatches.push(intent);
        let mut intent = base_intent;
        intent["kind"] = json!("replacement");
        intent["target_task_id"] = json!(TASK_ID);
        intent["replacement_reason"] = json!("unresumable");
        mismatches.push(intent);

        for intent in mismatches {
            let conflict = listener
                .process_orchestration_bindings(request(intent))
                .await;
            assert_eq!(
                conflict["error"]["code"],
                "delegation_dispatch_intent_conflict"
            );
            assert!(conflict.get("page").is_none());
            assert!(conflict.get("admission").is_none());
        }
        let snapshot = listener.metrics.snapshot();
        assert_eq!(snapshot.admission_ticket_outcomes["issued"], 0);
        assert_eq!(snapshot.admission_ticket_outcomes["already_admitted"], 1);
        assert_eq!(snapshot.dispatch_intent_outcomes["exact_replay"], 1);
        assert_eq!(snapshot.dispatch_intent_outcomes["conflict"], 9);
    }

    #[tokio::test]
    async fn orchestration_binding_private_page_limit_preserves_opaque_continuation_rows() {
        use crate::acp::delegation::run_store::RunStore;
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
        use sea_orm::ConnectionTrait;

        let db = Arc::new(fresh_in_memory_db().await);
        let folder = seed_folder(&db, "/tmp/binding-private-page-limit").await;
        let parent_id = seed_conversation(&db, folder, AgentType::Codex).await;
        let child_id = seed_conversation(&db, folder, AgentType::Codex).await;
        db.conn
            .execute_unprepared(&format!(
                "INSERT INTO delegation_task_runs (task_id, root_task_id, generation, \
                 parent_conversation_id, child_conversation_id, agent_type, admission_class, \
                 lineage_root_task_id, work_unit_key, history_only, status, created_at, updated_at) \
                 VALUES \
                 ('page-a', 'page-a', 1, {parent_id}, {child_id}, 'codex', 'normal_revision', \
                  'page-a', 'unit-a', 0, 'completed', '2026-08-17T08:00:00Z', '2026-08-17T08:00:00Z'), \
                 ('page-b', 'page-b', 2, {parent_id}, {child_id}, 'codex', 'normal_revision', \
                  'page-b', 'unit-b', 0, 'completed', '2026-08-17T08:00:01Z', '2026-08-17T08:00:01Z'), \
                 ('page-c', 'page-c', 3, {parent_id}, {child_id}, 'codex', 'normal_revision', \
                  'page-c', 'unit-c', 0, 'completed', '2026-08-17T08:00:02Z', '2026-08-17T08:00:02Z')"
            ))
            .await
            .unwrap();

        let runs = Arc::new(RunStore::new(Arc::clone(&db)));
        let broker = Arc::new(
            DelegationBroker::new(
                Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_run_store(runs),
        );
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "root".into(),
                TokenEntry {
                    parent_connection_id: "parent-conn".into(),
                    working_dir: test_working_dir(),
                    coordination_v1: true,
                    delegation_continuation_v1: true,
                    role: CompanionRole::Root,
                    workflow_v2: false,
                    completion_v2: false,
                    bound_task_id: None,

                    agent_hosts_tools: false,
                },
            )
            .await;
        let listener = make_listener(broker, tokens, Some(parent_id));

        let first = listener
            .process_orchestration_bindings(BrokerOrchestrationBindingsRequest {
                token: "root".into(),
                namespace: "brainstorm-to-delivery".into(),
                limit: 3,
                page_limit: Some(1),
                snapshot_id: None,
                cursor: None,
                admission_intent: None,
            })
            .await;
        assert_eq!(first["page_start"], 0);
        assert_eq!(first["runs"].as_array().unwrap().len(), 1);
        assert_eq!(first["runs"][0]["task_id"], "page-a");
        assert_eq!(first["complete"], false);
        let snapshot_id = first["snapshot_id"].as_str().unwrap().to_string();
        let cursor = first["next_cursor"]
            .as_str()
            .expect("private page boundary must receive an opaque cursor")
            .to_string();
        assert!((1..=128).contains(&cursor.len()));

        let continuation = BrokerOrchestrationBindingsRequest {
            token: "root".into(),
            namespace: "brainstorm-to-delivery".into(),
            limit: 3,
            page_limit: Some(2),
            snapshot_id: Some(snapshot_id),
            cursor: Some(cursor.clone()),
            admission_intent: None,
        };
        let second = listener
            .process_orchestration_bindings(continuation.clone())
            .await;
        assert_eq!(second["page_start"], 1);
        assert_eq!(second["request_cursor"], cursor);
        assert_eq!(second["next_cursor"], Value::Null);
        assert_eq!(second["complete"], true);
        assert_eq!(
            second["runs"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["task_id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["page-b", "page-c"]
        );
        assert_eq!(
            listener.process_orchestration_bindings(continuation).await,
            second,
            "the same private page request must replay exactly"
        );
    }

    fn make_listener_with_wait_cancel(
        broker: Arc<DelegationBroker>,
        tokens: Arc<TokenRegistry>,
        parent_conversation: Option<i32>,
        wait_cancel: Arc<crate::acp::delegation::wait_cancel::WaitCancelRegistry>,
    ) -> Arc<DelegationListener> {
        DelegationListener::new_with_wait_cancel(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(parent_conversation)),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            wait_cancel,
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    fn make_listener_with_lookup_and_wait_cancel(
        broker: Arc<DelegationBroker>,
        tokens: Arc<TokenRegistry>,
        parent_lookup: Arc<dyn ParentSessionLookup>,
        wait_cancel: Arc<crate::acp::delegation::wait_cancel::WaitCancelRegistry>,
    ) -> Arc<DelegationListener> {
        DelegationListener::new_with_wait_cancel(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            parent_lookup,
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            wait_cancel,
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose feedback access is the given stub, so feedback
    /// tests can seed notes and assert the drain. Delegation pieces are minimal.
    fn make_feedback_listener(
        tokens: Arc<TokenRegistry>,
        feedback: Arc<StubFeedback>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(Some(1))),
            feedback,
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose question access is the given stub, so ask tests
    /// can register/answer questions and assert the round-trip. Delegation and
    /// feedback pieces are minimal.
    fn make_question_listener(
        tokens: Arc<TokenRegistry>,
        questions: Arc<StubQuestion>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            questions,
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose session-info access is the given stub, so
    /// `get_session_info` tests can seed known sessions and assert the round-trip.
    fn make_session_listener(
        tokens: Arc<TokenRegistry>,
        session_info: Arc<StubSessionInfo>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            session_info,
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose authoring access is the given stub, so
    /// `create_automation` / `create_work_task` tests can assert what the
    /// listener resolved and passed down.
    fn make_authoring_listener(
        tokens: Arc<TokenRegistry>,
        authoring: Arc<StubAuthoring>,
        parent_conversation: Option<i32>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(parent_conversation)),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            authoring,
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Build a listener whose browser access is the given stub, so
    /// `browser_list_tabs` / `browser_snapshot` tests can assert what the token
    /// gate let through.
    fn make_browser_listener(
        tokens: Arc<TokenRegistry>,
        browser: Arc<dyn BrowserToolAccess>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            browser,
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    async fn make_request(input: serde_json::Value) -> BrokerRequest {
        make_request_with_host_id(input, "pt-1").await
    }

    async fn make_request_with_host_id(
        input: serde_json::Value,
        parent_tool_use_id: &str,
    ) -> BrokerRequest {
        BrokerRequest {
            token: "tok".into(),
            parent_connection_id: "parent-conn".into(),
            parent_tool_use_id: parent_tool_use_id.into(),
            external_handle: None,
            input,
        }
    }

    #[tokio::test]
    async fn ticket_v1_request_contract_pair_grammar_precedes_correlation_without_child_effects() {
        let mock = Arc::new(MockSpawner::new());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(make_broker(mock.clone()).await, tokens, Some(1));
        let delegate = json!({
            "agent_type": "codex",
            "task": "implement",
            "correlation_id": ".bad"
        });
        for input in [
            {
                let mut input = delegate.clone();
                input["dispatch_intent_id"] = json!("8f95dd45-9eca-42a8-9909-0ac00be8ad52");
                input
            },
            {
                let mut input = delegate.clone();
                input["dispatch_intent_id"] = Value::Null;
                input["admission_ticket"] = json!("4a67bba4-e1f5-46d1-a9b1-aa796598ffce");
                input
            },
            {
                let mut input = delegate.clone();
                input["dispatch_intent_id"] = json!(7);
                input["admission_ticket"] = json!("4a67bba4-e1f5-46d1-a9b1-aa796598ffce");
                input
            },
            {
                let mut input = delegate;
                input["dispatch_intent_id"] = json!("8F95DD45-9ECA-42A8-9909-0AC00BE8AD52");
                input["admission_ticket"] = json!("4a67bba4-e1f5-46d1-a9b1-aa796598ffce");
                input
            },
        ] {
            let report = listener
                .process(make_request_with_host_id(input, "").await)
                .await;
            assert_eq!(
                report.error_code.as_deref(),
                Some("orchestration_admission_ticket_missing")
            );
            let message = report.message.unwrap_or_default();
            for forbidden in ["stale", "mismatch", "consumed"] {
                assert!(!message.contains(forbidden));
            }
            assert!(mock.spawn_args.lock().await.is_empty());
            assert!(mock.resume_args.lock().await.is_empty());
        }

        let report = listener
            .process(
                make_request_with_host_id(
                    json!({
                        "agent_type": "invalid",
                        "task": "implement",
                        "correlation_id": ".bad",
                        "dispatch_intent_id": "8f95dd45-9eca-42a8-9909-0ac00be8ad52",
                        "admission_ticket": "4a67bba4-e1f5-46d1-a9b1-aa796598ffce"
                    }),
                    "host-tool-id",
                )
                .await,
            )
            .await;
        assert_eq!(report.error_code.as_deref(), Some("invalid_agent_type"));
        assert!(mock.spawn_args.lock().await.is_empty());
        assert!(mock.resume_args.lock().await.is_empty());
    }

    #[tokio::test]
    async fn ticket_v1_request_contract_listener_preserves_raw_delegate_cwd_bytes() {
        let mock = Arc::new(MockSpawner::new());
        let broker = make_broker(mock.clone()).await;
        let raw_cwd = r"  D:\repo/mixed/path  ";
        broker
            .register_pending_tool_call_with_key(
                "parent-conn",
                "ticket-v1-raw-cwd-card".into(),
                Some(DelegationMatchKey::Delegate {
                    correlation_id: "ticket-v1-raw-cwd".into(),
                    agent_type: AgentType::Codex,
                    task: "implement with raw cwd".into(),
                    working_dir: Some(raw_cwd.into()),
                }),
            )
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let report = listener
            .process(
                make_request_with_host_id(
                    json!({
                        "agent_type": "codex",
                        "task": "implement with raw cwd",
                        "working_dir": raw_cwd,
                        "correlation_id": "ticket-v1-raw-cwd",
                        "dispatch_intent_id": "8f95dd45-9eca-42a8-9909-0ac00be8ad52",
                        "admission_ticket": "4a67bba4-e1f5-46d1-a9b1-aa796598ffce"
                    }),
                    "",
                )
                .await,
            )
            .await;

        assert_ne!(
            report.error_code.as_deref(),
            Some("delegation_correlation_missing")
        );
        assert!(broker.take_pending_tool_call("parent-conn").await.is_none());
        assert!(mock.spawn_args.lock().await.is_empty());
        assert!(mock.resume_args.lock().await.is_empty());
        assert_eq!(
            report.error_code.as_deref(),
            Some("orchestration_admission_ticket_stale")
        );
    }

    #[tokio::test]
    async fn invalid_token_rejected() {
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            Arc::new(TokenRegistry::default()),
            Some(1),
        );
        let report = listener
            .process(make_request(json!({"agent_type": "codex", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Canceled);
        assert_eq!(report.error_code.as_deref(), Some("canceled"));
        assert!(report.message.unwrap().contains("invalid token"));
    }

    #[tokio::test]
    async fn token_parent_mismatch_rejected() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("other-parent", test_working_dir()),
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        let report = listener
            .process(make_request(json!({"agent_type": "codex", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Canceled);
        assert!(report.message.unwrap().contains("does not match"));
    }

    #[tokio::test]
    async fn missing_parent_conversation_rejected() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        // parent_conversation = None: parent has no live conversation.
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            None,
        );
        let report = listener
            .process(make_request(json!({"agent_type": "codex", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Canceled);
        assert!(report.message.unwrap().contains("no active conversation"));
    }

    #[tokio::test]
    async fn invalid_agent_type_rejected() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        let report = listener
            .process(make_request(json!({"agent_type": "garbage", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(report.error_code.as_deref(), Some("invalid_agent_type"));
    }

    #[tokio::test]
    async fn delegation_catalog_compaction_removed_leaf_runtime_parity() {
        let corpus: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/fixtures/orchestration_binding_v1.json"
        )))
        .expect("valid orchestration binding corpus");
        let high_fractional: Value =
            serde_json::from_str("9007199254740992.5").expect("valid JSON number");
        let u64_overflow: Value =
            serde_json::from_str("18446744073709551616").expect("valid JSON number");
        let binding_with = |key: &str, value: Value| {
            let mut binding = corpus["cases"][0]["value"].clone();
            binding
                .as_object_mut()
                .unwrap()
                .insert(key.to_string(), value);
            binding
        };
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let mock = Arc::new(MockSpawner::new());
        let listener = make_listener(make_broker(Arc::clone(&mock)).await, tokens, Some(1));

        let delegate = |key: &str, value: Value| {
            let mut input = json!({
                "agent_type": "grok",
                "task": "catalog parity delegate",
                "correlation_id": "catalog-parity-delegate"
            });
            input
                .as_object_mut()
                .unwrap()
                .insert(key.to_string(), value);
            input
        };
        let continuation = |key: &str, value: Value| {
            let mut input = json!({
                "_codeg_tool": "continue_delegation",
                "task_id": "source-task",
                "task": "catalog parity continuation",
                "correlation_id": "catalog-parity-continuation"
            });
            input
                .as_object_mut()
                .unwrap()
                .insert(key.to_string(), value);
            input
        };
        let cases = vec![
            (
                "delegate agent type",
                delegate("agent_type", json!(7)),
                "pt-1",
                "invalid_agent_type",
            ),
            (
                "delegate agent enum",
                delegate("agent_type", json!("other")),
                "pt-1",
                "invalid_agent_type",
            ),
            (
                "delegate profile id type",
                delegate("profile_id", json!(7)),
                "pt-1",
                "invalid_delegation_profile",
            ),
            (
                "delegate profile id malformed",
                delegate("profile_id", json!("not-a-uuid")),
                "pt-1",
                "invalid_delegation_profile",
            ),
            (
                "delegate profile label type",
                delegate("profile_label", json!(7)),
                "pt-1",
                "invalid_delegation_profile",
            ),
            (
                "delegate profile label null",
                delegate("profile_label", Value::Null),
                "pt-1",
                "invalid_delegation_profile",
            ),
            (
                "delegate task type",
                delegate("task", json!(7)),
                "pt-1",
                "invalid_working_dir",
            ),
            (
                "delegate task empty",
                delegate("task", json!("")),
                "pt-1",
                "invalid_working_dir",
            ),
            (
                "delegate correlation type",
                delegate("correlation_id", json!(7)),
                "",
                "delegation_correlation_missing",
            ),
            (
                "delegate correlation empty",
                delegate("correlation_id", json!("")),
                "",
                "delegation_correlation_missing",
            ),
            (
                "delegate correlation malformed",
                delegate("correlation_id", json!(".bad")),
                "",
                "delegation_correlation_missing",
            ),
            (
                "delegate correlation overlength",
                delegate("correlation_id", json!("a".repeat(129))),
                "",
                "delegation_correlation_missing",
            ),
            (
                "delegate working dir type",
                delegate("working_dir", json!(7)),
                "pt-1",
                "invalid_working_dir",
            ),
            (
                "delegate working dir null",
                delegate("working_dir", Value::Null),
                "pt-1",
                "invalid_working_dir",
            ),
            (
                "delegate work unit type",
                delegate("work_unit_key", json!(7)),
                "pt-1",
                "invalid_work_unit_key",
            ),
            (
                "delegate work unit null",
                delegate("work_unit_key", Value::Null),
                "pt-1",
                "invalid_work_unit_key",
            ),
            (
                "delegate work unit overlength",
                delegate("work_unit_key", json!("x".repeat(201))),
                "pt-1",
                "invalid_work_unit_key",
            ),
            (
                "delegate recovery type",
                delegate("recovery_authorization_id", json!(7)),
                "pt-1",
                "invalid_recovery_authorization_id",
            ),
            (
                "delegate recovery empty",
                delegate("recovery_authorization_id", json!("")),
                "pt-1",
                "invalid_recovery_authorization_id",
            ),
            (
                "delegate replaces type",
                delegate("replaces_task_id", json!(7)),
                "pt-1",
                "invalid_replacement",
            ),
            (
                "delegate replaces null",
                delegate("replaces_task_id", Value::Null),
                "pt-1",
                "invalid_replacement",
            ),
            (
                "delegate replacement type",
                delegate("replacement_reason", json!(7)),
                "pt-1",
                "invalid_replacement",
            ),
            (
                "delegate replacement null",
                delegate("replacement_reason", Value::Null),
                "pt-1",
                "invalid_replacement",
            ),
            (
                "delegate replacement enum",
                delegate("replacement_reason", json!("other")),
                "pt-1",
                "invalid_replacement",
            ),
            (
                "delegate binding schema high fractional",
                delegate(
                    "orchestration_binding",
                    binding_with("schema_version", high_fractional.clone()),
                ),
                "pt-1",
                "orchestration_binding_invalid",
            ),
            (
                "delegate binding schema u64 overflow",
                delegate(
                    "orchestration_binding",
                    binding_with("schema_version", u64_overflow.clone()),
                ),
                "pt-1",
                "orchestration_binding_invalid",
            ),
            (
                "delegate binding generation high fractional",
                delegate(
                    "orchestration_binding",
                    binding_with("generation", high_fractional.clone()),
                ),
                "pt-1",
                "orchestration_binding_invalid",
            ),
            (
                "delegate binding generation u64 overflow",
                delegate(
                    "orchestration_binding",
                    binding_with("generation", u64_overflow.clone()),
                ),
                "pt-1",
                "orchestration_binding_invalid",
            ),
            (
                "continue task id type",
                continuation("task_id", json!(7)),
                "pt-1",
                "not_found",
            ),
            (
                "continue task id empty",
                continuation("task_id", json!("")),
                "pt-1",
                "not_found",
            ),
            (
                "continue task type",
                continuation("task", json!(7)),
                "pt-1",
                "invalid_working_dir",
            ),
            (
                "continue task empty",
                continuation("task", json!("")),
                "pt-1",
                "invalid_working_dir",
            ),
            (
                "continue correlation type",
                continuation("correlation_id", json!(7)),
                "",
                "delegation_correlation_missing",
            ),
            (
                "continue correlation empty",
                continuation("correlation_id", json!("")),
                "",
                "delegation_correlation_missing",
            ),
            (
                "continue correlation malformed",
                continuation("correlation_id", json!(".bad")),
                "",
                "delegation_correlation_missing",
            ),
            (
                "continue correlation overlength",
                continuation("correlation_id", json!("a".repeat(129))),
                "",
                "delegation_correlation_missing",
            ),
            (
                "continue work unit type",
                continuation("work_unit_key", json!(7)),
                "pt-1",
                "invalid_work_unit_key",
            ),
            (
                "continue work unit null",
                continuation("work_unit_key", Value::Null),
                "pt-1",
                "invalid_work_unit_key",
            ),
            (
                "continue work unit overlength",
                continuation("work_unit_key", json!("x".repeat(201))),
                "pt-1",
                "invalid_work_unit_key",
            ),
            (
                "continue recovery type",
                continuation("recovery_authorization_id", json!(7)),
                "pt-1",
                "invalid_recovery_authorization_id",
            ),
            (
                "continue recovery empty",
                continuation("recovery_authorization_id", json!("")),
                "pt-1",
                "invalid_recovery_authorization_id",
            ),
            (
                "continue binding schema high fractional",
                continuation(
                    "orchestration_binding",
                    binding_with("schema_version", high_fractional.clone()),
                ),
                "pt-1",
                "orchestration_binding_invalid",
            ),
            (
                "continue binding schema u64 overflow",
                continuation(
                    "orchestration_binding",
                    binding_with("schema_version", u64_overflow.clone()),
                ),
                "pt-1",
                "orchestration_binding_invalid",
            ),
            (
                "continue binding generation high fractional",
                continuation(
                    "orchestration_binding",
                    binding_with("generation", high_fractional),
                ),
                "pt-1",
                "orchestration_binding_invalid",
            ),
            (
                "continue binding generation u64 overflow",
                continuation(
                    "orchestration_binding",
                    binding_with("generation", u64_overflow),
                ),
                "pt-1",
                "orchestration_binding_invalid",
            ),
        ];

        for (label, input, host_id, expected_code) in cases {
            let spawn_before = mock.spawn_args.lock().await.len();
            let resume_before = mock.resume_args.lock().await.len();
            let report = listener
                .process(make_request_with_host_id(input, host_id).await)
                .await;
            assert_eq!(report.status, TaskStatus::Failed, "{label}");
            assert_eq!(report.error_code.as_deref(), Some(expected_code), "{label}");
            assert_eq!(mock.spawn_args.lock().await.len(), spawn_before, "{label}");
            assert_eq!(
                mock.resume_args.lock().await.len(),
                resume_before,
                "{label}"
            );
        }

        for case in corpus["cases"].as_array().unwrap() {
            let expected = case["valid"].as_bool().unwrap();
            let parsed = parse_orchestration_binding(&json!({
                "orchestration_binding": case["value"].clone()
            }));
            assert_eq!(
                parsed.is_ok(),
                expected,
                "listener parser disagrees for {}",
                case["name"]
            );
            assert_eq!(
                serde_json::from_value::<crate::acp::delegation::types::OrchestrationBindingV1>(
                    case["value"].clone()
                )
                .is_ok_and(|binding| binding.validate().is_ok()),
                expected,
                "semantic validation disagrees for {}",
                case["name"]
            );

            for tool_name in ["delegate_to_agent", "continue_delegation"] {
                let mut input = if tool_name == "delegate_to_agent" {
                    json!({
                        "agent_type": "grok",
                        "task": "bound first dispatch",
                        "correlation_id": "binding-listener-red"
                    })
                } else {
                    json!({
                        "_codeg_tool": "continue_delegation",
                        "task_id": "source-task",
                        "task": "bound continuation",
                        "correlation_id": "binding-listener-red"
                    })
                };
                input
                    .as_object_mut()
                    .unwrap()
                    .insert("orchestration_binding".into(), case["value"].clone());
                let spawn_before = mock.spawn_args.lock().await.len();
                let resume_before = mock.resume_args.lock().await.len();
                let report = listener.process(make_request(input).await).await;
                if expected {
                    assert_ne!(
                        report.error_code.as_deref(),
                        Some("orchestration_binding_invalid"),
                        "valid {} rejected by {tool_name}",
                        case["name"]
                    );
                } else {
                    assert_eq!(
                        report.error_code.as_deref(),
                        Some("orchestration_binding_invalid"),
                        "invalid {} accepted by {tool_name}",
                        case["name"]
                    );
                    assert_eq!(mock.spawn_args.lock().await.len(), spawn_before);
                    assert_eq!(mock.resume_args.lock().await.len(), resume_before);
                }
            }
        }

        for input in [
            json!({
                "agent_type": "grok",
                "task": "unbound first dispatch",
                "correlation_id": "binding-listener-omitted"
            }),
            json!({
                "_codeg_tool": "continue_delegation",
                "task_id": "source-task",
                "task": "unbound continuation",
                "correlation_id": "binding-listener-omitted"
            }),
        ] {
            assert_eq!(parse_orchestration_binding(&input).unwrap(), None);
            let report = listener.process(make_request(input).await).await;
            assert_ne!(
                report.error_code.as_deref(),
                Some("orchestration_binding_invalid"),
                "omitted binding must remain backward compatible"
            );
        }
    }

    #[test]
    fn cohort_frozen_workflow_error_uses_exact_wire_code() {
        let outcome = workflow_store_error_value(WorkflowStoreError::CohortFrozen {
            node_id: "Task 1".into(),
        });

        assert_eq!(outcome["error"]["code"], "cohort_frozen");
    }

    // -- Task 1: correlation_id parse/forward ------------------------------

    #[test]
    fn parse_correlation_id_absent_is_none() {
        assert_eq!(parse_correlation_id(&json!({})).unwrap(), None);
    }

    #[test]
    fn parse_correlation_id_accepts_valid() {
        assert_eq!(
            parse_correlation_id(&json!({"correlation_id": "abc-123"})).unwrap(),
            Some("abc-123".into())
        );
    }

    #[test]
    fn parse_correlation_id_rejects_invalid_formats() {
        assert!(parse_correlation_id(&json!({"correlation_id": ""})).is_err());
        assert!(parse_correlation_id(&json!({"correlation_id": "has space"})).is_err());
        assert!(parse_correlation_id(&json!({"correlation_id": ".dot"})).is_err());
        assert!(parse_correlation_id(&json!({"correlation_id": "x".repeat(129)})).is_err());
        assert!(parse_correlation_id(&json!({"correlation_id": 1})).is_err());
    }

    #[tokio::test]
    async fn process_rejects_malformed_correlation_id_on_delegate() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        // Empty host tool id: argument correlation is the only key path.
        let report = listener
            .process(
                make_request_with_host_id(
                    json!({
                        "agent_type": "codex",
                        "task": "x",
                        "correlation_id": ".bad"
                    }),
                    "",
                )
                .await,
            )
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(
            report.error_code.as_deref(),
            Some("delegation_correlation_missing")
        );
        let msg = report.message.as_deref().unwrap_or("").to_ascii_lowercase();
        assert!(
            msg.contains("delegate_to_agent"),
            "delegate entry message: {msg}"
        );
        assert!(!msg.contains("continue_delegation"), "{msg}");
    }

    #[tokio::test]
    async fn process_rejects_malformed_correlation_id_on_continue() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        // Empty host tool id: argument correlation is the only key path.
        let report = listener
            .process(
                make_request_with_host_id(
                    json!({
                        "_codeg_tool": "continue_delegation",
                        "task_id": "task-1",
                        "task": "revise",
                        "correlation_id": "bad id"
                    }),
                    "",
                )
                .await,
            )
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(
            report.error_code.as_deref(),
            Some("delegation_correlation_missing")
        );
        let msg = report.message.as_deref().unwrap_or("").to_ascii_lowercase();
        assert!(
            msg.contains("continue_delegation"),
            "continue entry message: {msg}"
        );
        assert!(
            msg.contains("get_delegation_status") || msg.contains("latest terminal"),
            "continue retry guidance: {msg}"
        );
    }

    #[tokio::test]
    async fn process_host_id_precedes_malformed_correlation_id() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        // Non-empty host tool id is authoritative: bad correlation_id must not
        // fail correlation validation. Use an invalid agent_type so the call
        // fails later for a different, deterministic reason.
        let report = listener
            .process(
                make_request(json!({
                    "agent_type": "garbage",
                    "task": "x",
                    "correlation_id": ".bad"
                }))
                .await,
            )
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(report.error_code.as_deref(), Some("invalid_agent_type"));
        assert_ne!(
            report.error_code.as_deref(),
            Some("delegation_correlation_missing")
        );
    }

    /// Nonblank host ids are opaque: surrounding whitespace is part of the
    /// identity and must survive listener-to-broker forwarding unchanged.
    #[tokio::test]
    async fn process_preserves_nonblank_host_tool_id_whitespace() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-padded-host-id".into())).await;
        mock.queue_send(Ok(accepted(100, Utc::now()))).await;
        let broker = make_broker(mock).await;
        let host_tool_id = "  explicit-card-with-padding  ";
        broker
            .register_pending_tool_call("parent-conn", host_tool_id.into())
            .await;

        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let report = listener
            .process(
                make_request_with_host_id(
                    json!({
                        "agent_type": "codex",
                        "task": "do x",
                        "correlation_id": ".bad"
                    }),
                    host_tool_id,
                )
                .await,
            )
            .await;

        assert_eq!(report.status, TaskStatus::Running);
        assert_ne!(
            report.error_code.as_deref(),
            Some("delegation_correlation_missing")
        );
        assert!(
            broker.take_pending_tool_call("parent-conn").await.is_none(),
            "the exact padded host id must be consumed, not trimmed"
        );
    }

    #[tokio::test]
    async fn process_rejects_null_correlation_id_without_host_id() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        let report = listener
            .process(
                make_request_with_host_id(
                    json!({
                        "agent_type": "codex",
                        "task": "x",
                        "correlation_id": null
                    }),
                    "",
                )
                .await,
            )
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(
            report.error_code.as_deref(),
            Some("delegation_correlation_missing")
        );
    }

    /// P1 regression: whitespace-only `_meta.tool_use_id` must be treated as
    /// absent (same as empty). Previously the listener gated on trim but
    /// forwarded raw whitespace into the broker, which took the explicit-id
    /// path and never claimed by `correlation_id`.
    #[tokio::test]
    async fn process_whitespace_only_host_tool_id_uses_correlation_path() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-ws-host".into())).await;
        mock.queue_send(Ok(accepted(99, Utc::now()))).await;
        let broker = make_broker(mock).await;
        let match_key = DelegationMatchKey::Delegate {
            correlation_id: "corr-ws-host".into(),
            agent_type: AgentType::Codex,
            task: "do x".into(),
            working_dir: None,
        };
        broker
            .register_pending_tool_call_with_key(
                "parent-conn",
                "delegate-card-ws-host".into(),
                Some(match_key),
            )
            .await;

        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(broker, tokens, Some(1));
        let report = listener
            .process(
                make_request_with_host_id(
                    json!({
                        "agent_type": "codex",
                        "task": "do x",
                        "correlation_id": "corr-ws-host"
                    }),
                    "   ",
                )
                .await,
            )
            .await;

        assert!(
            report.error_code.is_none(),
            "whitespace host + valid corr must claim ACP card: err={:?} msg={:?}",
            report.error_code,
            report.message
        );
        assert_eq!(report.status, TaskStatus::Running);
        assert_eq!(report.child_conversation_id, Some(99));
        assert_ne!(
            report.error_code.as_deref(),
            Some("delegation_correlation_missing")
        );
        assert_ne!(
            report.error_code.as_deref(),
            Some("delegation_correlation_timeout")
        );
        assert_ne!(
            report.error_code.as_deref(),
            Some("missing_parent_tool_use_id")
        );
    }

    /// Whitespace-only host id is absent: malformed correlation must fail closed
    /// at the listener (not skip validation as if a real host id were present).
    #[tokio::test]
    async fn process_whitespace_only_host_tool_id_rejects_malformed_correlation() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        let report = listener
            .process(
                make_request_with_host_id(
                    json!({
                        "agent_type": "codex",
                        "task": "x",
                        "correlation_id": ".bad"
                    }),
                    " \t ",
                )
                .await,
            )
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(
            report.error_code.as_deref(),
            Some("delegation_correlation_missing")
        );
    }

    // -- Task 4 Codex I2: work_unit_key parse/forward -----------------------

    #[test]
    fn parse_work_unit_key_absent_or_blank_is_none() {
        assert_eq!(parse_work_unit_key(&json!({})).unwrap(), None);
        assert!(parse_work_unit_key(&json!({"work_unit_key": null})).is_err());
        assert_eq!(
            parse_work_unit_key(&json!({"work_unit_key": "  "})).unwrap(),
            None
        );
    }

    #[test]
    fn parse_work_unit_key_trims_and_accepts() {
        assert_eq!(
            parse_work_unit_key(&json!({"work_unit_key": "  unit-a  "})).unwrap(),
            Some("unit-a".into())
        );
    }

    #[test]
    fn parse_work_unit_key_rejects_non_string_and_overlong() {
        assert!(parse_work_unit_key(&json!({"work_unit_key": 1})).is_err());
        let long: String = "x".repeat(201);
        let err = parse_work_unit_key(&json!({"work_unit_key": long})).unwrap_err();
        assert!(err.contains("200"), "{err}");
    }

    #[test]
    fn parse_recovery_authorization_id_accepts_opaque_receipt_and_rejects_invalid_values() {
        assert_eq!(
            parse_recovery_authorization_id(&json!({
                "recovery_authorization_id": "receipt-opaque"
            }))
            .unwrap(),
            Some("receipt-opaque".into())
        );
        assert_eq!(parse_recovery_authorization_id(&json!({})).unwrap(), None);
        for value in [
            json!({"recovery_authorization_id": "  "}),
            json!({"recovery_authorization_id": null}),
            json!({"recovery_authorization_id": 7}),
        ] {
            assert!(parse_recovery_authorization_id(&value).is_err());
        }
    }

    #[tokio::test]
    async fn process_rejects_overlong_work_unit_key() {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            tokens,
            Some(1),
        );
        let long: String = "k".repeat(201);
        let report = listener
            .process(
                make_request(json!({
                    "agent_type": "codex",
                    "task": "x",
                    "work_unit_key": long
                }))
                .await,
            )
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(report.error_code.as_deref(), Some("invalid_work_unit_key"));
    }

    /// Full async round-trip through the listener: `delegate_to_agent` returns a
    /// Running ack, the lifecycle resolves the child via `complete_call`, and a
    /// follow-up `get_delegation_status` collects the Completed result.
    #[tokio::test]
    async fn happy_path_ack_then_status_collects_result() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(accepted(42, Utc::now()))).await;
        let broker = make_broker(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;

        // 1. delegate_to_agent → Running ack carrying the child conversation id.
        let listener = make_listener(broker.clone(), tokens.clone(), Some(1));
        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::Call(BrokerRequest {
            token: "tok".into(),
            parent_connection_id: "parent-conn".into(),
            parent_tool_use_id: "pt-1".into(),
            external_handle: None,
            input: json!({"agent_type": "codex", "task": "do x"}),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let ack: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(ack.outcome["status"], "running");
        assert_eq!(ack.outcome["child_conversation_id"], 42);
        let task_id = ack.outcome["task_id"].as_str().unwrap().to_string();

        // 2. The lifecycle resolves the child on TurnComplete.
        broker
            .complete_call(
                &task_id,
                DelegationOutcome::Ok(DelegationSuccess {
                    text: "result-text".into(),
                    child_conversation_id: 42,
                    child_agent_type: AgentType::Codex,
                    turn_count: 1,
                    duration_ms: 5,
                    token_usage: None,
                }),
            )
            .await;

        // 3. get_delegation_status → Completed with the result text.
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![task_id.clone()],
            wait_ms: Some(1_000),
            return_when: None,
            parent_tool_use_id: String::new(),
        });
        write_frame(&mut client, &status).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        // The Status arm returns a `{ tasks: [..] }` envelope; a single id is
        // the first (only) entry.
        assert_eq!(resp.outcome["tasks"][0]["status"], "completed");
        assert_eq!(resp.outcome["tasks"][0]["text"], "result-text");
        assert_eq!(resp.outcome["tasks"][0]["child_conversation_id"], 42);
    }

    /// Start a running task directly and return `(broker, tokens, task_id)`.
    /// Shared setup for the `wait_ms` mapping tests below.
    async fn running_task_fixture() -> (Arc<DelegationBroker>, Arc<TokenRegistry>, String) {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(accepted(7, Utc::now()))).await;
        let broker = make_broker(mock).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let ack = broker
            .start_delegation(DelegationRequest {
                parent_connection_id: "parent-conn".into(),
                parent_conversation_id: 1,
                parent_tool_use_id: "pt-1".into(),
                agent_type: AgentType::Codex,
                profile_id: None,
                task: "do x".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: None,
                work_unit_key: None,
                replaces_task_id: None,
                replacement_reason: None,
                correlation_id: None,
                dispatch_intent_id: None,
                admission_ticket: None,
                recovery_authorization_id: None,
                orchestration_binding: None,
                assistant: None,
                asked: None,
            })
            .await;
        let task_id = ack.task_id.clone().expect("running task carries an id");
        (broker, tokens, task_id)
    }

    async fn complete_running_task(broker: &DelegationBroker, task_id: &str) {
        broker
            .complete_call(
                task_id,
                DelegationOutcome::Ok(DelegationSuccess {
                    text: "done".into(),
                    child_conversation_id: 7,
                    child_agent_type: AgentType::Codex,
                    turn_count: 1,
                    duration_ms: 5,
                    token_usage: None,
                }),
            )
            .await;
    }

    #[tokio::test]
    async fn continuation_causeless_release_returns_running_snapshot() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let listener = make_listener_with_wait_cancel(
            broker,
            tokens,
            Some(1),
            crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared(),
        );

        let batch = listener
            .continuation_release_batch("parent-conn", 1, std::slice::from_ref(&task_id))
            .await;

        assert_eq!(batch.tasks[0].status, TaskStatus::Running);
        assert_eq!(batch.tasks[0].error_code, None);
        assert_eq!(batch.wake_reason, Some(DelegationWakeReason::Unavailable));
    }

    #[tokio::test]
    async fn continuation_causeless_release_returns_completed_snapshot() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        complete_running_task(&broker, &task_id).await;
        let listener = make_listener_with_wait_cancel(
            broker,
            tokens,
            Some(1),
            crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared(),
        );

        let batch = listener
            .continuation_release_batch("parent-conn", 1, std::slice::from_ref(&task_id))
            .await;

        assert_eq!(batch.tasks[0].status, TaskStatus::Completed);
        assert_ne!(
            batch.tasks[0].error_code.as_deref(),
            Some("tool_stalled_timeout")
        );
    }

    #[tokio::test]
    async fn continuation_release_wait_cancel_before_decision_wins_once() {
        let mut fx = ContinuationReleaseHarness::new("cancel-first", false).await;
        fx.cancel_exact().await;
        fx.release_decision();
        let batch = fx.finish_status().await;
        assert_eq!(batch.tasks.len(), 1);
        assert_eq!(batch.tasks[0].status, TaskStatus::Canceled);
        fx.release_suspension();
        let waiting = fx.await_waiting().await;
        assert_eq!(waiting.state, ContinuationState::Waiting);
        assert_eq!(fx.store.ownership_wins(), 0);
        assert_eq!(fx.broker.pending_count().await, 1);
        complete_running_task(&fx.broker, &fx.task_id).await;
        fx.assert_common(0).await;
        assert_eq!(fx.broker.pending_count().await, 0);
    }

    #[tokio::test]
    async fn continuation_release_suspended_wins_simultaneous_wait_cancel() {
        let mut fx = ContinuationReleaseHarness::new("simultaneous", false).await;
        fx.release_suspension();
        fx.await_arm_suspended().await;
        fx.cancel_exact().await;
        fx.release_decision();
        let batch = fx.finish_status().await;
        assert_eq!(batch.tasks[0].status, TaskStatus::Running);
        assert_eq!(batch.wake_reason, Some(DelegationWakeReason::Unavailable));
        complete_running_task(&fx.broker, &fx.task_id).await;
        fx.assert_common(0).await;
    }

    #[tokio::test]
    async fn continuation_release_post_ack_cancel_is_cleanup_only() {
        let mut fx = ContinuationReleaseHarness::new("post-ack", true).await;
        fx.release_suspension();
        fx.await_arm_suspended().await;
        fx.release_decision();
        fx.await_snapshot_before().await;
        fx.cancel_exact().await;
        fx.allow_snapshot_read();
        fx.await_snapshot_after().await;
        fx.allow_snapshot_assemble();
        let batch = fx.finish_status().await;
        assert_eq!(batch.tasks[0].status, TaskStatus::Running);
        let row = fx
            .store
            .load_active_for_conversation(1)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.state, ContinuationState::Waiting);
        complete_running_task(&fx.broker, &fx.task_id).await;
        fx.assert_common(0).await;
    }

    #[tokio::test]
    async fn continuation_release_user_stop_keeps_one_observational_response() {
        let mut fx = ContinuationReleaseHarness::new("user-stop", true).await;
        fx.release_suspension();
        fx.await_arm_suspended().await;
        fx.release_decision();
        fx.await_snapshot_before().await;
        fx.allow_snapshot_read();
        fx.await_snapshot_after().await;
        assert_eq!(
            fx.coordinator
                .handle_parent_stop("parent-conn", 1)
                .await
                .unwrap(),
            1
        );
        fx.allow_snapshot_assemble();
        let batch = fx.finish_status().await;
        assert_eq!(batch.tasks.len(), 1);
        assert_eq!(batch.tasks[0].status, TaskStatus::Running);
        fx.assert_common(1).await;
        assert_eq!(fx.broker.pending_count().await, 0);
    }

    #[tokio::test]
    async fn continuation_release_terminal_before_snapshot_is_terminal() {
        let mut fx = ContinuationReleaseHarness::new("terminal-before", true).await;
        fx.release_suspension();
        fx.await_arm_suspended().await;
        fx.release_decision();
        fx.await_snapshot_before().await;
        complete_running_task(&fx.broker, &fx.task_id).await;
        fx.allow_snapshot_read();
        fx.await_snapshot_after().await;
        fx.allow_snapshot_assemble();
        let batch = fx.finish_status().await;
        assert_eq!(batch.tasks[0].status, TaskStatus::Completed);
        fx.assert_common(0).await;
    }

    #[tokio::test]
    async fn continuation_release_terminal_after_snapshot_keeps_running_observation() {
        let mut fx = ContinuationReleaseHarness::new("terminal-after", true).await;
        fx.release_suspension();
        fx.await_arm_suspended().await;
        fx.release_decision();
        fx.await_snapshot_before().await;
        fx.allow_snapshot_read();
        fx.await_snapshot_after().await;
        complete_running_task(&fx.broker, &fx.task_id).await;
        fx.allow_snapshot_assemble();
        let batch = fx.finish_status().await;
        assert_eq!(batch.tasks[0].status, TaskStatus::Running);
        fx.assert_common(0).await;
    }

    #[tokio::test]
    async fn continuation_capability_off_keeps_existing_parked_join() {
        let (attention, mut join_evaluations) = JoinEntryAttentionStore::new();
        let broker = make_broker_with_attention(
            Arc::new(MockSpawner::new()),
            attention as Arc<dyn DelegationAttentionStore>,
        )
        .await;
        let task_id = broker
            .seed_live_task_for_test("parent-conn", "continuation-off-running")
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register("tok".into(), continuation_token_entry(false))
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let request_task_id = task_id.clone();

        let join = tokio::spawn(async move {
            listener
                .process_status(BrokerStatusRequest {
                    token: "tok".into(),
                    task_ids: vec![request_task_id],
                    wait_ms: Some(0),
                    return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                    parent_tool_use_id: String::new(),
                })
                .await
        });
        tokio::time::timeout(Duration::from_secs(1), join_evaluations.recv())
            .await
            .expect("the old Join must enter its first real Broker evaluation")
            .expect("the evaluation observer must remain installed");
        broker.notify_result_for_test(&task_id);
        tokio::time::timeout(Duration::from_secs(1), join_evaluations.recv())
            .await
            .expect("an unrelated wake must drive a second parked Join evaluation")
            .expect("the evaluation observer must remain installed");
        assert!(
            !join.is_finished(),
            "capability-off Join must retain the existing parked listener behavior"
        );

        complete_running_task(&broker, "continuation-off-running").await;
        let batch = join.await.unwrap().unwrap().batch;
        assert_eq!(batch.wake_reason, Some(DelegationWakeReason::AllTerminal));
        assert_eq!(batch.tasks[0].status, TaskStatus::Completed);
    }

    /// Task 10 matrix sequence 1: capability-off canonical Join retains the
    /// existing parked call at the real listener/broker boundary (no arm row).
    #[tokio::test]
    async fn delegation_continuation_e2e_capability_off_retains_parked_join() {
        let (attention, mut join_evaluations) = JoinEntryAttentionStore::new();
        let broker = make_broker_with_attention(
            Arc::new(MockSpawner::new()),
            attention as Arc<dyn DelegationAttentionStore>,
        )
        .await;
        let task_id = broker
            .seed_live_task_for_test("parent-conn", "e2e-cap-off")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let port = ContinuationTestPort::ready();
        let (tokens, coordinator) =
            continuation_registry(broker.clone(), store.clone(), port.clone());
        tokens
            .register("tok".into(), continuation_token_entry(false))
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let request_task_id = task_id.clone();
        let join = tokio::spawn(async move {
            listener
                .process_status(BrokerStatusRequest {
                    token: "tok".into(),
                    task_ids: vec![request_task_id],
                    wait_ms: Some(0),
                    return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                    parent_tool_use_id: String::new(),
                })
                .await
        });
        tokio::time::timeout(Duration::from_secs(1), join_evaluations.recv())
            .await
            .expect("capability-off Join must enter the parked Broker evaluation")
            .expect("evaluation observer installed");
        assert!(
            !join.is_finished(),
            "capability-off Join remains parked while children run"
        );
        assert!(
            store.list_non_terminal().await.unwrap().is_empty(),
            "capability-off must not insert a continuation row"
        );
        assert_eq!(port.snapshot_calls.load(Ordering::SeqCst), 0);
        assert_eq!(coordinator.worker_count(), 0);

        broker.notify_result_for_test(&task_id);
        tokio::time::timeout(Duration::from_secs(1), join_evaluations.recv())
            .await
            .expect("parked Join re-evaluates on wake without arming")
            .expect("evaluation observer installed");
        assert!(!join.is_finished());

        complete_running_task(&broker, "e2e-cap-off").await;
        let batch = join.await.unwrap().unwrap().batch;
        assert_eq!(batch.wake_reason, Some(DelegationWakeReason::AllTerminal));
        assert_eq!(batch.tasks[0].status, TaskStatus::Completed);
        assert!(store.list_non_terminal().await.unwrap().is_empty());
        assert_eq!(coordinator.worker_count(), 0);
    }

    /// Task 10 matrix sequence 3 (listener transport): peer-close during arm
    /// drops only the waiter; the owned worker and children continue.
    #[tokio::test]
    async fn delegation_continuation_e2e_peer_close_listener_keeps_children_running() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        broker
            .seed_live_task_for_test("parent-conn", "e2e-peer-listener")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let (port, suspend_entered, suspend_release) = ContinuationTestPort::suspend_gated();
        let (tokens, _coordinator) = continuation_registry(broker.clone(), store.clone(), port);
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        write_frame(
            &mut client,
            &BrokerMessage::Status(BrokerStatusRequest {
                token: "tok".into(),
                task_ids: vec!["e2e-peer-listener".into()],
                wait_ms: Some(0),
                return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                parent_tool_use_id: String::new(),
            }),
        )
        .await
        .unwrap();
        let suspend = suspend_entered
            .await
            .expect("suspend proves row ownership before peer-close");
        assert_eq!(suspend.parent_connection_id, "parent-conn");
        assert_eq!(store.list_non_terminal().await.unwrap().len(), 1);

        drop(client);
        tokio::time::timeout(Duration::from_secs(1), server_task)
            .await
            .expect("peer EOF must release serve_one")
            .unwrap()
            .unwrap();
        assert_eq!(
            store.list_non_terminal().await.unwrap().len(),
            1,
            "peer-close must not abort the armed continuation"
        );
        assert_eq!(broker.pending_count().await, 1, "children remain Running");

        suspend_release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let rows = store.list_non_terminal().await.unwrap();
                if rows
                    .first()
                    .is_some_and(|row| row.state == ContinuationState::Waiting)
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("owned worker reaches Waiting after peer-close");

        complete_running_task(&broker, "e2e-peer-listener").await;
        tokio::time::timeout(Duration::from_secs(1), async {
            while !store.list_non_terminal().await.unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("owned worker finishes after child terminal");
    }

    #[tokio::test]
    async fn continuation_capability_empty_join_returns_unavailable_without_row() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let port = ContinuationTestPort::ready();
        let (tokens, _coordinator) =
            continuation_registry(broker.clone(), store.clone(), port.clone());
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let listener = make_listener(broker, tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        write_frame(
            &mut client,
            &BrokerMessage::Status(BrokerStatusRequest {
                token: "tok".into(),
                task_ids: Vec::new(),
                wait_ms: Some(0),
                return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                parent_tool_use_id: String::new(),
            }),
        )
        .await
        .unwrap();
        let response: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap().unwrap();

        assert_eq!(response.outcome["wake_reason"], "unavailable");
        assert_eq!(response.outcome["tasks"], json!([]));
        assert!(store.list_non_terminal().await.unwrap().is_empty());
        assert_eq!(
            port.snapshot_calls.load(Ordering::SeqCst),
            0,
            "empty Join must not construct or dispatch a JoinArmRequest"
        );
    }

    #[tokio::test]
    async fn continuation_capability_unbound_parent_returns_unavailable_without_row() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        broker
            .seed_live_task_for_test("parent-conn", "unbound-running")
            .await;
        broker
            .seed_live_task_for_test("other-parent", "foreign-running")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let port = ContinuationTestPort::ready();
        let (tokens, _coordinator) =
            continuation_registry(broker.clone(), store.clone(), port.clone());
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let listener = make_listener(broker.clone(), tokens.clone(), None);

        let batch = listener
            .process_status(BrokerStatusRequest {
                token: "tok".into(),
                task_ids: vec!["unbound-running".into()],
                wait_ms: Some(0),
                return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                parent_tool_use_id: String::new(),
            })
            .await
            .unwrap()
            .batch;

        assert_eq!(batch.wake_reason, Some(DelegationWakeReason::Unavailable));
        assert_eq!(batch.tasks[0].status, TaskStatus::Unknown);

        let bound_listener = make_listener(broker, tokens, Some(1));
        let invalid_batch = bound_listener
            .process_status(BrokerStatusRequest {
                token: "tok".into(),
                task_ids: vec!["missing".into(), "foreign-running".into()],
                wait_ms: Some(0),
                return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                parent_tool_use_id: String::new(),
            })
            .await
            .unwrap()
            .batch;
        assert_eq!(
            invalid_batch.wake_reason,
            Some(DelegationWakeReason::Unavailable)
        );
        assert!(invalid_batch
            .tasks
            .iter()
            .all(|task| task.status == TaskStatus::Unknown));
        assert!(store.list_non_terminal().await.unwrap().is_empty());
        assert_eq!(
            port.snapshot_calls.load(Ordering::SeqCst),
            0,
            "an unbound parent must not construct or dispatch a JoinArmRequest"
        );
    }

    #[tokio::test]
    async fn continuation_peer_close_before_insert_creates_no_row() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        broker
            .seed_live_task_for_test("parent-conn", "pre-insert-running")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let (port, snapshot_entered, snapshot_release) = ContinuationTestPort::snapshot_gated();
        let (tokens, coordinator) = continuation_registry(broker.clone(), store.clone(), port);
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let listener = make_listener(broker, tokens, Some(1));
        let baseline_coordinator_owners = Arc::strong_count(&coordinator);
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        write_frame(
            &mut client,
            &BrokerMessage::Status(BrokerStatusRequest {
                token: "tok".into(),
                task_ids: vec!["pre-insert-running".into()],
                wait_ms: Some(0),
                return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                parent_tool_use_id: String::new(),
            }),
        )
        .await
        .unwrap();
        snapshot_entered
            .await
            .expect("snapshot gate establishes the pre-insert boundary");
        assert!(Arc::strong_count(&coordinator) > baseline_coordinator_owners);

        drop(client);
        tokio::time::timeout(Duration::from_secs(1), server_task)
            .await
            .expect("peer EOF must drop the status waiter")
            .unwrap()
            .unwrap();
        snapshot_release.send(()).unwrap();

        tokio::time::timeout(Duration::from_secs(1), async {
            while Arc::strong_count(&coordinator) != baseline_coordinator_owners {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("detached pre-insert arm task must observe waiter cancellation and exit");
        assert!(store.list_non_terminal().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn continuation_peer_close_during_suspend_does_not_abort_arm_worker() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        broker
            .seed_live_task_for_test("parent-conn", "post-insert-running")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let (port, suspend_entered, suspend_release) = ContinuationTestPort::suspend_gated();
        let (tokens, _coordinator) = continuation_registry(broker.clone(), store.clone(), port);
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        write_frame(
            &mut client,
            &BrokerMessage::Status(BrokerStatusRequest {
                token: "tok".into(),
                task_ids: vec!["post-insert-running".into()],
                wait_ms: Some(0),
                return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                parent_tool_use_id: String::new(),
            }),
        )
        .await
        .unwrap();
        let suspend = suspend_entered
            .await
            .expect("suspend entry proves the row and worker own the arm");
        assert_eq!(suspend.parent_connection_id, "parent-conn");
        assert_eq!(store.list_non_terminal().await.unwrap().len(), 1);

        drop(client);
        tokio::time::timeout(Duration::from_secs(1), server_task)
            .await
            .expect("peer EOF must release serve_one")
            .unwrap()
            .unwrap();
        assert_eq!(store.list_non_terminal().await.unwrap().len(), 1);

        suspend_release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let rows = store.list_non_terminal().await.unwrap();
                if rows
                    .first()
                    .is_some_and(|row| row.state == ContinuationState::Waiting)
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("detached arm task must allow the owned worker to publish Waiting");

        complete_running_task(&broker, "post-insert-running").await;
        tokio::time::timeout(Duration::from_secs(1), async {
            while !store.list_non_terminal().await.unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("owned worker must finish after the child becomes terminal");
        assert!(store.list_non_terminal().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn continuation_arm_failure_returns_explicit_tool_error() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        broker
            .seed_live_task_for_test("parent-conn", "arm-failure-running")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let (tokens, _coordinator) = continuation_registry(
            broker.clone(),
            store.clone(),
            ContinuationTestPort::failing(),
        );
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let listener = make_listener(broker, tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        write_frame(
            &mut client,
            &BrokerMessage::Status(BrokerStatusRequest {
                token: "tok".into(),
                task_ids: vec!["arm-failure-running".into()],
                wait_ms: Some(0),
                return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                parent_tool_use_id: String::new(),
            }),
        )
        .await
        .unwrap();
        let response: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap().unwrap();

        assert_eq!(
            response.outcome,
            json!({
                "error": {
                    "code": "continuation_arm_failed",
                    "message": "Delegation continuation could not be armed"
                }
            })
        );
        let rendered = crate::acp::delegation::companion::render_status_result(&response.outcome);
        assert_eq!(rendered["isError"], true);
        assert_eq!(
            rendered["content"][0]["text"],
            "Delegation continuation could not be armed"
        );
        assert_eq!(rendered["structuredContent"], response.outcome);
        assert!(store.list_non_terminal().await.unwrap().is_empty());
    }

    /// A legacy token (`coordination_v1=false`) must not enter Join or reveal
    /// whether a requested running task exists, even if raw socket JSON sends
    /// `return_when=all_terminal_or_attention`.
    #[tokio::test]
    async fn legacy_token_cannot_enter_join_or_reveal_a_running_task() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let listener = make_listener(broker, tokens, Some(1));
        let batch = tokio::time::timeout(
            Duration::from_secs(1),
            listener.process_status(BrokerStatusRequest {
                token: "tok".into(),
                task_ids: vec![task_id],
                wait_ms: Some(0),
                return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                parent_tool_use_id: String::new(),
            }),
        )
        .await
        .expect("legacy-token Join rejection must not park")
        .unwrap()
        .batch;
        assert_eq!(batch.wake_reason, Some(DelegationWakeReason::Unavailable));
        assert_eq!(batch.tasks[0].status, TaskStatus::Unknown);
        assert!(batch.attention_requests.unwrap().is_empty());
    }

    /// Omitted `wait_ms` (the safe default) maps to an immediate snapshot: the
    /// status of a still-running task returns `running` right away rather than
    /// blocking.
    #[tokio::test]
    async fn status_omitted_wait_returns_immediately() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let listener = make_listener(broker, tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![task_id],
            wait_ms: None,
            return_when: None,
            parent_tool_use_id: String::new(),
        });
        write_frame(&mut client, &status).await.unwrap();
        // No completion ever happens — an immediate poll must still return.
        let resp: BrokerResponse = tokio::time::timeout(Duration::from_secs(2), async {
            read_frame::<_, BrokerResponse>(&mut client).await.unwrap()
        })
        .await
        .expect("omitted wait_ms must return immediately");
        server_task.await.unwrap().unwrap();
        assert_eq!(resp.outcome["tasks"][0]["status"], "running");
    }

    /// An explicit `wait_ms = 0` maps to an unbounded wait: the call blocks
    /// while the task is running and only resolves once it reaches a terminal
    /// state, returning the completed report through the wire.
    #[tokio::test]
    async fn status_explicit_zero_blocks_until_terminal() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![task_id.clone()],
            wait_ms: Some(0),
            return_when: None,
            parent_tool_use_id: String::new(),
        });
        write_frame(&mut client, &status).await.unwrap();

        // While the task runs, the wait must NOT resolve.
        let early = tokio::time::timeout(Duration::from_millis(50), async {
            read_frame::<_, BrokerResponse>(&mut client).await
        })
        .await;
        assert!(
            early.is_err(),
            "wait_ms=0 must block while the task is still running"
        );

        // Resolving the task wakes the parked wait, which returns completed.
        broker
            .complete_call(
                &task_id,
                DelegationOutcome::Ok(DelegationSuccess {
                    text: "done".into(),
                    child_conversation_id: 7,
                    child_agent_type: AgentType::Codex,
                    turn_count: 1,
                    duration_ms: 5,
                    token_usage: None,
                }),
            )
            .await;
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap().unwrap();
        assert_eq!(resp.outcome["tasks"][0]["status"], "completed");
        assert_eq!(resp.outcome["tasks"][0]["text"], "done");
    }

    /// A `wait_ms = 0` status call that the companion cancels (dropping the
    /// request socket) must not leave `serve_one` parked until the task is
    /// terminal. The peer-close race abandons the wait while leaving the task
    /// itself untouched — there's no broker-side side effect from a status
    /// query.
    async fn assert_status_peer_close_leaves_children_running() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![task_id],
            wait_ms: Some(0),
            return_when: None,
            parent_tool_use_id: String::new(),
        });
        write_frame(&mut client, &status).await.unwrap();
        // Companion cancels: drop the request socket without completing the task.
        drop(client);

        // serve_one must observe the peer-close and return promptly instead of
        // hanging until the (never-completing) task is terminal.
        let result = tokio::time::timeout(Duration::from_secs(5), server_task)
            .await
            .expect("serve_one must return after the peer closes");
        result.unwrap().unwrap();

        // The task itself was not touched by the abandoned status query.
        assert_eq!(broker.pending_count().await, 1);
        assert_eq!(
            broker
                .metrics()
                .snapshot()
                .wait_return_reasons
                .get("peer_closed"),
            Some(&1),
            "metrics prove serve_one observed peer EOF while the status wait was active"
        );
    }

    #[tokio::test]
    async fn infinite_status_wait_abandoned_when_peer_closes() {
        assert_status_peer_close_leaves_children_running().await;
    }

    /// Legacy indefinite wait registers canonical task_ids before park, and
    /// request-carried tool id is stamped on the wait.
    #[tokio::test]
    async fn legacy_indefinite_registers_canonical_task_ids_and_tool_id() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let wait_cancel = crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared();
        let listener =
            make_listener_with_wait_cancel(broker.clone(), tokens, Some(1), wait_cancel.clone());

        let status_fut = {
            let listener = listener.clone();
            let task_id = task_id.clone();
            async move {
                listener
                    .process_status(BrokerStatusRequest {
                        token: "tok".into(),
                        task_ids: vec![task_id],
                        wait_ms: Some(0),
                        return_when: None,
                        parent_tool_use_id: "wait-tool-B".into(),
                    })
                    .await
            }
        };
        let status_task = tokio::spawn(status_fut);

        // Wait until registration is live with real task ids.
        let stamp = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let stamps = wait_cancel.live_wait_stamps().await;
                if let Some(s) = stamps.into_iter().next() {
                    break s;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("wait must register before park");

        assert_eq!(
            stamp.parent_tool_use_id.as_deref(),
            Some("wait-tool-B"),
            "request-carried wait tool id must be registered"
        );
        assert!(wait_cancel.contains(&stamp.wait_id).await);
        assert_eq!(
            wait_cancel.live_task_ids(&stamp.wait_id).await.as_deref(),
            Some(std::slice::from_ref(&task_id)),
            "canonical task_ids must be stored (not empty)"
        );

        // Wait-only cancel: child stays Running; zero Broker cancel.
        let pending_before = broker.pending_count().await;
        assert_eq!(
            wait_cancel
                .cancel(&stamp, crate::acp::tool_watchdog::CancelCause::AutoTimeout)
                .await,
            crate::acp::tool_watchdog::WaitCancelResult::Cancelled
        );
        let batch = tokio::time::timeout(Duration::from_secs(2), status_task)
            .await
            .expect("cancel must complete wait")
            .expect("join")
            .expect("status ok")
            .batch;
        assert_eq!(batch.tasks.len(), 1);
        assert_eq!(
            batch.tasks[0].error_code.as_deref(),
            Some("tool_stalled_timeout")
        );
        assert_eq!(
            broker.pending_count().await,
            pending_before,
            "wait cancel must not Broker-cancel children"
        );
    }

    /// Incident 1570 production field path (listener layer):
    /// `BrokerStatusRequest.parent_tool_use_id` (as filled by companion `_meta`)
    /// is stamped on the parked wait, surfaces via exact-match progress targets
    /// for activity attribution, and wait-only timeout leaves the child Running
    /// so it can still complete afterward.
    ///
    /// Companion layer: `companion::tests::incident_1570_*`.
    /// Controlled-clock renew/timeout: attribution `conversation_1570_*`.
    #[tokio::test]
    async fn incident_1570_status_parent_tool_use_id_exact_match_and_child_survives_wait_timeout() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let wait_cancel = crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared();
        let listener =
            make_listener_with_wait_cancel(broker.clone(), tokens, Some(1), wait_cancel.clone());

        // Production field value after companion plumbing (Task 2).
        let wait_tool_b = "wait-B";
        let status_task = tokio::spawn({
            let listener = listener.clone();
            let task_id = task_id.clone();
            async move {
                listener
                    .process_status(BrokerStatusRequest {
                        token: "tok".into(),
                        task_ids: vec![task_id],
                        wait_ms: Some(0),
                        return_when: None,
                        parent_tool_use_id: wait_tool_b.into(),
                    })
                    .await
            }
        });

        let stamp = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(s) = wait_cancel.live_wait_stamps().await.into_iter().next() {
                    break s;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("wait must register before park");

        assert_eq!(
            stamp.parent_tool_use_id.as_deref(),
            Some(wait_tool_b),
            "listener must stamp request-carried wait tool B (production field)"
        );
        assert_eq!(
            wait_cancel.live_task_ids(&stamp.wait_id).await.as_deref(),
            Some(std::slice::from_ref(&task_id)),
            "canonical task membership for activity exact-match"
        );

        // Activity path: exact-match targets use the production wait tool id B.
        // StaticParentLookup defaults incarnation="" / turn_generation=0.
        let targets = wait_cancel
            .exact_match_progress_targets(
                &task_id,
                &stamp.connection_id,
                &stamp.connection_incarnation,
                stamp.turn_generation,
            )
            .await;
        assert_eq!(
            targets.len(),
            1,
            "live wait must be an exact-match progress target: {targets:?}"
        );
        assert_eq!(targets[0].wait_id, stamp.wait_id);
        assert_eq!(
            targets[0].wait_tool_call_id, wait_tool_b,
            "progress target tool id must be B from the status request field"
        );

        // Wait-only timeout: no Broker child cancel; pending count unchanged.
        let pending_before = broker.pending_count().await;
        assert_eq!(
            wait_cancel
                .cancel(&stamp, crate::acp::tool_watchdog::CancelCause::AutoTimeout)
                .await,
            crate::acp::tool_watchdog::WaitCancelResult::Cancelled
        );
        let batch = tokio::time::timeout(Duration::from_secs(2), status_task)
            .await
            .expect("wait cancel must complete process_status")
            .expect("join")
            .expect("status ok")
            .batch;
        assert_eq!(batch.tasks.len(), 1);
        assert_eq!(
            batch.tasks[0].error_code.as_deref(),
            Some("tool_stalled_timeout")
        );
        assert_eq!(
            broker.pending_count().await,
            pending_before,
            "wait-only timeout must not Broker-cancel the child"
        );
        assert!(
            wait_cancel
                .exact_match_progress_targets(
                    &task_id,
                    &stamp.connection_id,
                    &stamp.connection_incarnation,
                    stamp.turn_generation,
                )
                .await
                .is_empty(),
            "settled wait must drop from exact-match targets"
        );

        // Child can still complete afterward (design 1570 shape).
        complete_running_task(&broker, &task_id).await;
        assert_eq!(
            broker.pending_count().await,
            0,
            "child must be able to complete after wait-only timeout"
        );
    }

    /// Peer-close (drop process_status) during bind must not leak the wait
    /// registration. WaitCancelGuard is installed immediately after register,
    /// so abandoning the future mid-bind Drop-deregisters.
    #[tokio::test]
    async fn peer_close_during_bind_deregisters_wait_registration() {
        let (broker, tokens, task_id) = running_task_fixture().await;
        let wait_cancel = crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared();
        let (lookup, bind_entered, bind_release) = BindGatedParentLookup::new(Some(1));
        let listener = make_listener_with_lookup_and_wait_cancel(
            broker.clone(),
            tokens,
            lookup,
            wait_cancel.clone(),
        );

        let status_task = tokio::spawn({
            let listener = listener.clone();
            let task_id = task_id.clone();
            async move {
                listener
                    .process_status(BrokerStatusRequest {
                        token: "tok".into(),
                        task_ids: vec![task_id],
                        wait_ms: Some(0),
                        return_when: None,
                        parent_tool_use_id: "wait-tool-bind-gate".into(),
                    })
                    .await
            }
        });

        let stamp = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(s) = wait_cancel.live_wait_stamps().await.into_iter().next() {
                    break s;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("wait must register before bind gate");

        tokio::time::timeout(Duration::from_secs(2), bind_entered)
            .await
            .expect("process_status must reach bind_delegation_wait")
            .expect("bind entered");

        assert!(
            wait_cancel.contains(&stamp.wait_id).await,
            "registration must still be live while bind is gated"
        );

        // Peer-close abandons process_status while bind is in flight.
        status_task.abort();
        let _ = status_task.await;
        // Guard Drop spawns async deregister; do not release bind (future is gone).
        drop(bind_release);

        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if !wait_cancel.contains(&stamp.wait_id).await {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("WaitCancelGuard must deregister after peer-close during bind");

        assert_eq!(
            wait_cancel
                .cancel(&stamp, crate::acp::tool_watchdog::CancelCause::AutoTimeout)
                .await,
            crate::acp::tool_watchdog::WaitCancelResult::NotFound,
            "abandoned bind must leave no ownerless wait registration"
        );
        assert_eq!(
            broker.pending_count().await,
            1,
            "peer-close during bind must not Broker-cancel children"
        );
    }

    /// Wait cancel after transfer while suspend is already in flight must end
    /// the MCP wait, clean the registry, leave children running, and still
    /// commit durable Waiting (control already sent — not pre-suspension Failed).
    #[tokio::test]
    async fn continuation_wait_cancel_after_suspend_control_preserves_waiting() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        let task_id = broker
            .seed_live_task_for_test("parent-conn", "cancel-vs-transfer-running")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        // Gate suspend so cancel races after Arming+transfer with control sent
        // but ACK still Pending.
        let (port, suspend_entered, suspend_release) = ContinuationTestPort::suspend_gated();
        let (tokens, coordinator) = continuation_registry(broker.clone(), store.clone(), port);
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let wait_cancel = crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared();
        let listener =
            make_listener_with_wait_cancel(broker.clone(), tokens, Some(1), wait_cancel.clone());

        let status_task = tokio::spawn({
            let listener = listener.clone();
            let task_id = task_id.clone();
            async move {
                listener
                    .process_status(BrokerStatusRequest {
                        token: "tok".into(),
                        task_ids: vec![task_id],
                        wait_ms: Some(0),
                        return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                        parent_tool_use_id: "wait-tool-cancel-xfer".into(),
                    })
                    .await
            }
        });

        let stamp = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(s) = wait_cancel.live_wait_stamps().await.into_iter().next() {
                    break s;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("continuation join must register wait before arm handoff");

        let suspend = tokio::time::timeout(Duration::from_secs(2), suspend_entered)
            .await
            .expect("worker must reach suspend after Arming+transfer")
            .expect("suspend gate");
        assert_eq!(suspend.parent_connection_id, "parent-conn");
        assert_eq!(
            store.list_non_terminal().await.unwrap().len(),
            1,
            "Arming row must exist when cancel races the arm_task"
        );

        let pending_before = broker.pending_count().await;
        assert_eq!(
            wait_cancel
                .cancel(&stamp, crate::acp::tool_watchdog::CancelCause::AutoTimeout)
                .await,
            crate::acp::tool_watchdog::WaitCancelResult::Cancelled
        );

        let batch = tokio::time::timeout(Duration::from_secs(2), status_task)
            .await
            .expect("cancel after Arming must complete the wait without hanging")
            .expect("join status task")
            .expect("status ok")
            .batch;
        assert_eq!(
            batch.tasks[0].error_code.as_deref(),
            Some("tool_stalled_timeout")
        );

        // Release suspend: worker must commit Waiting (not pre-suspension Failed).
        let _ = suspend_release.send(());
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let rows = store.list_non_terminal().await.unwrap();
                if rows.iter().any(|row| {
                    row.state == ContinuationState::Waiting && row.suspended_at.is_some()
                }) {
                    break;
                }
                if rows
                    .iter()
                    .any(|row| row.state == ContinuationState::Failed)
                {
                    panic!("cancel after suspend control must not Failed-terminalize: {rows:?}");
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("post-control-sent cancel must reach durable Waiting");

        let non_terminal = store.list_non_terminal().await.unwrap();
        assert!(
            non_terminal.iter().any(|row| {
                row.state == ContinuationState::Waiting && row.suspended_at.is_some()
            }),
            "cancel after suspend control must leave resumable Waiting: {non_terminal:?}"
        );
        assert!(
            !wait_cancel.contains(&stamp.wait_id).await,
            "registry must be clean after cancel (MCP wait ends)"
        );
        assert_eq!(
            broker.pending_count().await,
            pending_before,
            "wait cancel must not Broker-cancel children"
        );
        assert!(
            store
                .load_active_for_conversation(1)
                .await
                .unwrap()
                .is_some(),
            "active Waiting continuation must remain for parent resume"
        );
        assert_eq!(
            coordinator.worker_count(),
            1,
            "Waiting worker must stay owned after post-control-sent wait-cancel"
        );
        assert_eq!(coordinator.cancel_workers_for_parent("parent-conn"), 1);
        tokio::time::timeout(Duration::from_secs(2), async {
            while coordinator.worker_count() > 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("worker must drain after parent cancel");
    }

    /// Peer-close in the residual window after `transfer_owner` and before
    /// `transfer_tx.send`: durable continuation must still suspend, and once
    /// `TransferredWait` is delivered it must deregister the wait registration
    /// (via waiter_closed) without Failed-orphaning the worker.
    #[tokio::test]
    async fn peer_close_between_transfer_owner_and_send_deregisters_keeps_continuation() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        let task_id = broker
            .seed_live_task_for_test("parent-conn", "peer-close-pre-send")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let (port, suspend_entered, suspend_release) = ContinuationTestPort::suspend_gated();
        let (tokens, coordinator) = continuation_registry(broker.clone(), store.clone(), port);
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let wait_cancel = crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared();
        let (handoff_entered, handoff_release) = wait_cancel.install_transfer_handoff_gate().await;
        let listener =
            make_listener_with_wait_cancel(broker.clone(), tokens, Some(1), wait_cancel.clone());

        let status_task = tokio::spawn({
            let listener = listener.clone();
            let task_id = task_id.clone();
            async move {
                listener
                    .process_status(BrokerStatusRequest {
                        token: "tok".into(),
                        task_ids: vec![task_id],
                        wait_ms: Some(0),
                        return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                        parent_tool_use_id: "wait-tool-peer-pre-send".into(),
                    })
                    .await
            }
        });

        let stamp = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(s) = wait_cancel.live_wait_stamps().await.into_iter().next() {
                    break s;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("wait must register");

        tokio::time::timeout(Duration::from_secs(2), handoff_entered)
            .await
            .expect("arm must reach transfer_owner→send handoff gate")
            .expect("handoff entered");
        assert_eq!(
            wait_cancel.owner(&stamp.wait_id).await,
            Some(crate::acp::tool_watchdog::WaitOwner::ContinuationCoordinator),
            "transfer_owner must complete before handoff gate"
        );

        // Peer-close while still inside the residual transfer→send window
        // (drop_armed may still be true; send not yet completed).
        status_task.abort();
        let _ = status_task.await;
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        tokio::time::sleep(Duration::from_millis(30)).await;

        // Release handoff so transfer_tx.send can proceed and TransferredWait
        // can observe already-cancelled waiter_closed.
        let _ = handoff_release.send(());

        let suspend = tokio::time::timeout(Duration::from_secs(2), suspend_entered)
            .await
            .expect("worker must still suspend after pre-send peer-close")
            .expect("suspend gate");
        assert_eq!(suspend.parent_connection_id, "parent-conn");

        tokio::time::timeout(Duration::from_secs(2), async {
            while wait_cancel.contains(&stamp.wait_id).await {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("TransferredWait must deregister after peer-close + handoff send");

        let _ = suspend_release.send(());
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let rows = store.list_non_terminal().await.unwrap();
                if rows.iter().any(|row| {
                    row.state == ContinuationState::Waiting && row.suspended_at.is_some()
                }) {
                    break;
                }
                if rows
                    .iter()
                    .any(|row| row.state == ContinuationState::Failed)
                {
                    panic!(
                        "pre-send peer-close must not Failed-orphan after transfer_owner: {rows:?}"
                    );
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("detached worker must publish Waiting after pre-send peer-close");

        assert_eq!(broker.pending_count().await, 1);
        assert_eq!(coordinator.cancel_workers_for_parent("parent-conn"), 1);
        tokio::time::timeout(Duration::from_secs(2), async {
            while coordinator.worker_count() > 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("worker must drain after parent cancel");
    }

    /// Peer-close after successful transfer (before ACK) must deregister the
    /// wait registration via TransferredWait/waiter_closed while the durable
    /// continuation continues to Waiting.
    #[tokio::test]
    async fn peer_close_after_transfer_before_ack_deregisters_keeps_continuation() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        let task_id = broker
            .seed_live_task_for_test("parent-conn", "peer-close-after-xfer")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let (port, suspend_entered, suspend_release) = ContinuationTestPort::suspend_gated();
        let (tokens, coordinator) = continuation_registry(broker.clone(), store.clone(), port);
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let wait_cancel = crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared();
        let listener =
            make_listener_with_wait_cancel(broker.clone(), tokens, Some(1), wait_cancel.clone());

        let status_task = tokio::spawn({
            let listener = listener.clone();
            let task_id = task_id.clone();
            async move {
                listener
                    .process_status(BrokerStatusRequest {
                        token: "tok".into(),
                        task_ids: vec![task_id],
                        wait_ms: Some(0),
                        return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                        parent_tool_use_id: "wait-tool-peer-xfer".into(),
                    })
                    .await
            }
        });

        let stamp = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(s) = wait_cancel.live_wait_stamps().await.into_iter().next() {
                    break s;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("wait must register");

        let suspend = tokio::time::timeout(Duration::from_secs(2), suspend_entered)
            .await
            .expect("suspend after transfer")
            .expect("suspend gate");
        assert_eq!(suspend.parent_connection_id, "parent-conn");
        assert_eq!(
            wait_cancel.owner(&stamp.wait_id).await,
            Some(crate::acp::tool_watchdog::WaitOwner::ContinuationCoordinator),
            "transfer must complete before suspend entry"
        );

        // Peer-close abandons process_status after transfer / before ACK.
        status_task.abort();
        let _ = status_task.await;

        tokio::time::timeout(Duration::from_secs(2), async {
            while wait_cancel.contains(&stamp.wait_id).await {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("peer-close after transfer must deregister wait registration");

        let _ = suspend_release.send(());
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                let rows = store.list_non_terminal().await.unwrap();
                if rows.iter().any(|row| {
                    row.state == ContinuationState::Waiting && row.suspended_at.is_some()
                }) {
                    break;
                }
                if rows
                    .iter()
                    .any(|row| row.state == ContinuationState::Failed)
                {
                    panic!("peer-close after transfer must not Failed-orphan: {rows:?}");
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("detached worker must publish Waiting after peer-close");

        assert_eq!(
            broker.pending_count().await,
            1,
            "peer-close must not Broker-cancel children"
        );
        assert_eq!(coordinator.cancel_workers_for_parent("parent-conn"), 1);
        tokio::time::timeout(Duration::from_secs(2), async {
            while coordinator.worker_count() > 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("worker must drain");
    }

    /// Compatibility Join also registers before park and cancel completes wait only.
    #[tokio::test]
    async fn compat_join_registers_and_cancel_leaves_children() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        let task_id = broker
            .seed_live_task_for_test("parent-conn", "compat-join-running")
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register("tok".into(), continuation_token_entry(false))
            .await;
        let wait_cancel = crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared();
        let listener =
            make_listener_with_wait_cancel(broker.clone(), tokens, Some(1), wait_cancel.clone());

        let status_task = tokio::spawn({
            let listener = listener.clone();
            let task_id = task_id.clone();
            async move {
                listener
                    .process_status(BrokerStatusRequest {
                        token: "tok".into(),
                        task_ids: vec![task_id],
                        wait_ms: Some(0),
                        return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                        parent_tool_use_id: "wait-tool-compat".into(),
                    })
                    .await
            }
        });

        let stamp = tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if let Some(s) = wait_cancel.live_wait_stamps().await.into_iter().next() {
                    break s;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("compat join must register before park");
        assert!(wait_cancel.contains(&stamp.wait_id).await);
        assert_eq!(
            wait_cancel.live_task_ids(&stamp.wait_id).await,
            Some(vec![task_id.clone()])
        );

        let pending_before = broker.pending_count().await;
        assert_eq!(
            wait_cancel
                .cancel(&stamp, crate::acp::tool_watchdog::CancelCause::AutoTimeout)
                .await,
            crate::acp::tool_watchdog::WaitCancelResult::Cancelled
        );
        let batch = tokio::time::timeout(Duration::from_secs(2), status_task)
            .await
            .expect("cancel completes")
            .unwrap()
            .unwrap()
            .batch;
        assert_eq!(
            batch.tasks[0].error_code.as_deref(),
            Some("tool_stalled_timeout")
        );
        assert_eq!(broker.pending_count().await, pending_before);
    }

    /// resolve_wait_tool_id prefers request id over rewrite; blank keeps rewrite.
    /// Rewrite/fallback ids preserve original bytes (trim only rejects blank).
    #[test]
    fn resolve_wait_tool_id_request_over_rewrite() {
        let req = BrokerStatusRequest {
            token: "t".into(),
            task_ids: vec![],
            wait_ms: Some(0),
            return_when: None,
            parent_tool_use_id: "host-wait".into(),
        };
        assert_eq!(
            resolve_wait_tool_id(&req, Some("rewrite-id")).as_deref(),
            Some("host-wait")
        );
        let blank = BrokerStatusRequest {
            parent_tool_use_id: String::new(),
            ..req.clone()
        };
        assert_eq!(
            resolve_wait_tool_id(&blank, Some("rewrite-id")).as_deref(),
            Some("rewrite-id")
        );
        assert_eq!(resolve_wait_tool_id(&blank, None), None);

        // Padded rewrite/fallback: keep original bytes for lease-key alignment.
        let padded_rewrite = "  rewrite-status-padded  ";
        assert_eq!(
            resolve_wait_tool_id(&blank, Some(padded_rewrite)).as_deref(),
            Some(padded_rewrite),
            "rewrite id must not be trimmed; bind/renew use raw lease keys"
        );
        assert_ne!(
            resolve_wait_tool_id(&blank, Some(padded_rewrite))
                .as_deref()
                .unwrap(),
            padded_rewrite.trim(),
        );
        // Whitespace-only rewrite is blank → reject.
        assert_eq!(resolve_wait_tool_id(&blank, Some("   ")), None);
        // Whitespace-only request falls through; padded rewrite still preserved.
        let ws_only_req = BrokerStatusRequest {
            parent_tool_use_id: "   ".into(),
            ..req.clone()
        };
        assert_eq!(
            resolve_wait_tool_id(&ws_only_req, Some(padded_rewrite)).as_deref(),
            Some(padded_rewrite)
        );
        // Nonblank padded request still preferred over rewrite.
        let padded_host = BrokerStatusRequest {
            parent_tool_use_id: "  host-wait  ".into(),
            ..req
        };
        assert_eq!(
            resolve_wait_tool_id(&padded_host, Some(padded_rewrite)).as_deref(),
            Some("  host-wait  ")
        );
    }

    #[tokio::test]
    async fn continuation_status_peer_close_leaves_children_running() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        let task_id = broker
            .seed_live_task_for_test("parent-conn", "status-peer-close-running")
            .await;
        let store = Arc::new(InMemoryContinuationStore::default());
        let (port, suspend_entered, suspend_release) = ContinuationTestPort::suspend_gated();
        let (tokens, _coordinator) = continuation_registry(broker.clone(), store.clone(), port);
        tokens
            .register("tok".into(), continuation_token_entry(true))
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        write_frame(
            &mut client,
            &BrokerMessage::Status(BrokerStatusRequest {
                token: "tok".into(),
                task_ids: vec![task_id.clone()],
                wait_ms: Some(0),
                return_when: Some(DelegationReturnWhen::AllTerminalOrAttention),
                parent_tool_use_id: String::new(),
            }),
        )
        .await
        .unwrap();
        suspend_entered
            .await
            .expect("canonical Join must cross the durable row/worker boundary");

        drop(client);
        tokio::time::timeout(Duration::from_secs(1), server_task)
            .await
            .expect("peer EOF must release the canonical status request")
            .unwrap()
            .unwrap();
        assert_eq!(broker.pending_count().await, 1);
        assert_eq!(store.list_non_terminal().await.unwrap().len(), 1);
        assert_eq!(
            broker
                .metrics()
                .snapshot()
                .wait_return_reasons
                .get("peer_closed"),
            Some(&1),
        );

        suspend_release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                let rows = store.list_non_terminal().await.unwrap();
                if rows
                    .first()
                    .is_some_and(|row| row.state == ContinuationState::Waiting)
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the independently owned worker must survive peer close");
        assert_eq!(broker.pending_count().await, 1);

        complete_running_task(&broker, &task_id).await;
        tokio::time::timeout(Duration::from_secs(1), async {
            while !store.list_non_terminal().await.unwrap().is_empty() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the independent child terminal action must finish continuation");
        assert_eq!(broker.pending_count().await, 0);
    }

    /// Batch status over the listener: two tasks, one completed and one still
    /// running, return as a `{ tasks: [..] }` envelope with both reports in
    /// request order.
    #[tokio::test]
    async fn batch_status_over_listener_multi_id() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-1".into())).await;
        mock.queue_send(Ok(accepted(1, Utc::now()))).await;
        mock.queue_spawn(Ok("child-2".into())).await;
        mock.queue_send(Ok(accepted(2, Utc::now()))).await;
        let broker = make_broker(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let start = |tool_use: &'static str| {
            let broker = broker.clone();
            async move {
                broker
                    .start_delegation(DelegationRequest {
                        parent_connection_id: "parent-conn".into(),
                        parent_conversation_id: 1,
                        parent_tool_use_id: tool_use.into(),
                        agent_type: AgentType::Codex,
                        profile_id: None,
                        task: "do x".into(),
                        working_dir: None,
                        requested_working_dir: None,
                        external_handle: None,
                        work_unit_key: None,
                        replaces_task_id: None,
                        replacement_reason: None,
                        correlation_id: None,
                        dispatch_intent_id: None,
                        admission_ticket: None,
                        recovery_authorization_id: None,
                        orchestration_binding: None,
                        assistant: None,
                        asked: None,
                    })
                    .await
                    .task_id
                    .unwrap()
            }
        };
        let t1 = start("pt-1").await;
        let t2 = start("pt-2").await;
        broker
            .complete_call(
                &t1,
                DelegationOutcome::Ok(DelegationSuccess {
                    text: "first".into(),
                    child_conversation_id: 1,
                    child_agent_type: AgentType::Codex,
                    turn_count: 1,
                    duration_ms: 3,
                    token_usage: None,
                }),
            )
            .await;

        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "tok".into(),
            task_ids: vec![t1.clone(), t2.clone()],
            wait_ms: None,
            return_when: None,
            parent_tool_use_id: String::new(),
        });
        write_frame(&mut client, &status).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        let tasks = resp.outcome["tasks"].as_array().expect("tasks array");
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0]["status"], "completed");
        assert_eq!(tasks[0]["task_id"], t1.as_str());
        assert_eq!(tasks[1]["status"], "running");
        assert_eq!(tasks[1]["task_id"], t2.as_str());
    }

    /// An invalid token over a batch status reports `Unknown` for EACH requested
    /// id (preserving order) rather than collapsing to a single report — so the
    /// companion can still render one row per task.
    #[tokio::test]
    async fn batch_status_invalid_token_returns_unknown_per_id() {
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            Arc::new(TokenRegistry::default()),
            Some(1),
        );
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let status = BrokerMessage::Status(BrokerStatusRequest {
            token: "bad-token".into(),
            task_ids: vec!["a".into(), "b".into()],
            wait_ms: None,
            return_when: None,
            parent_tool_use_id: String::new(),
        });
        write_frame(&mut client, &status).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        let tasks = resp.outcome["tasks"].as_array().expect("tasks array");
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[0]["status"], "unknown");
        assert_eq!(tasks[0]["task_id"], "a");
        assert_eq!(tasks[1]["status"], "unknown");
        assert_eq!(tasks[1]["task_id"], "b");
    }

    /// `cancel_delegation` over the listener: a running task is canceled by id
    /// and reports `canceled`.
    #[tokio::test]
    async fn cancel_task_by_id_over_listener() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(accepted(7, Utc::now()))).await;
        let broker = make_broker(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        // Start a task directly so we hold its id.
        let ack = broker
            .start_delegation(DelegationRequest {
                parent_connection_id: "parent-conn".into(),
                parent_conversation_id: 1,
                parent_tool_use_id: "pt-1".into(),
                agent_type: AgentType::Codex,
                profile_id: None,
                task: "do x".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: None,
                work_unit_key: None,
                replaces_task_id: None,
                replacement_reason: None,
                correlation_id: None,
                dispatch_intent_id: None,
                admission_ticket: None,
                recovery_authorization_id: None,
                orchestration_binding: None,
                assistant: None,
                asked: None,
            })
            .await;
        let task_id = ack.task_id.clone().unwrap();

        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let cancel = BrokerMessage::CancelTask(BrokerCancelTaskRequest {
            token: "tok".into(),
            task_id: task_id.clone(),
            reason: CancelDelegationReason::UserCancel,
        });
        write_frame(&mut client, &cancel).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(resp.outcome["status"], "canceled");
        assert_eq!(broker.pending_count().await, 0);
    }

    #[tokio::test]
    async fn cancel_task_timeout_reason_returns_guidance_without_canceling() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(accepted(7, Utc::now()))).await;
        let broker = make_broker(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let ack = broker
            .start_delegation(DelegationRequest {
                parent_connection_id: "parent-conn".into(),
                parent_conversation_id: 1,
                parent_tool_use_id: "pt-1".into(),
                agent_type: AgentType::Codex,
                profile_id: None,
                task: "do x".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: None,
                work_unit_key: None,
                replaces_task_id: None,
                replacement_reason: None,
                correlation_id: None,
                dispatch_intent_id: None,
                admission_ticket: None,
                recovery_authorization_id: None,
                orchestration_binding: None,
                assistant: None,
                asked: None,
            })
            .await;
        let task_id = ack.task_id.clone().unwrap();

        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let cancel = BrokerMessage::CancelTask(BrokerCancelTaskRequest {
            token: "tok".into(),
            task_id,
            reason: CancelDelegationReason::Timeout,
        });
        write_frame(&mut client, &cancel).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(resp.outcome["status"], "running");
        assert_eq!(
            resp.outcome["message"],
            crate::acp::delegation::types::TIMEOUT_CANCEL_GUIDANCE
        );
        assert_eq!(broker.pending_count().await, 1);
    }

    /// Explicit cancel counters are **authenticated request-attempt** metrics
    /// (after token validation, Timeout excluded), not "successful running→
    /// settling transition only". Successful terminal cancels are already
    /// counted separately via `record_terminal(Canceled)`. MCP tools/call
    /// cancel is a distinct counter at the same attempt boundary. An asymmetric
    /// "success-only explicit vs attempt MCP" contract would contradict the
    /// brief's separation of the two cancel surfaces and the terminal counter.
    #[tokio::test]
    async fn explicit_cancel_metrics_are_authenticated_request_attempts() {
        let metrics = Arc::new(crate::acp::delegation::metrics::DelegationMetrics::default());
        let mock = Arc::new(MockSpawner::new());
        let broker = Arc::new(
            DelegationBroker::new(
                mock as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_metrics(metrics.clone()),
        );
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;

        // 1) Unknown task + valid token still counts as explicit cancel request.
        let listener = make_listener(broker.clone(), tokens.clone(), Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(
            &mut client,
            &BrokerMessage::CancelTask(BrokerCancelTaskRequest {
                token: "tok".into(),
                task_id: "never-existed".into(),
                reason: CancelDelegationReason::UserCancel,
            }),
        )
        .await
        .unwrap();
        let _: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(
            metrics.snapshot().explicit_user_cancel_count,
            1,
            "authenticated cancel_delegation attempt counts even when task is unknown"
        );

        // 2) Timeout is non-canceling and must not increment.
        let listener = make_listener(broker.clone(), tokens.clone(), Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(
            &mut client,
            &BrokerMessage::CancelTask(BrokerCancelTaskRequest {
                token: "tok".into(),
                task_id: "never-existed".into(),
                reason: CancelDelegationReason::Timeout,
            }),
        )
        .await
        .unwrap();
        let _: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(
            metrics.snapshot().explicit_user_cancel_count,
            1,
            "Timeout must remain non-canceling for metrics"
        );

        // 3) Invalid token does not count.
        let listener = make_listener(broker.clone(), tokens.clone(), Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(
            &mut client,
            &BrokerMessage::CancelTask(BrokerCancelTaskRequest {
                token: "bad".into(),
                task_id: "x".into(),
                reason: CancelDelegationReason::UserCancel,
            }),
        )
        .await
        .unwrap();
        let _: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(
            metrics.snapshot().explicit_user_cancel_count,
            1,
            "invalid token must not count as explicit cancel"
        );

        // 4) MCP request cancel is a separate authenticated-attempt counter.
        let listener = make_listener(broker.clone(), tokens, Some(1));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(
            &mut client,
            &BrokerMessage::Cancel(BrokerCancelRequest {
                token: "tok".into(),
                external_handle: "no-such-handle".into(),
                reason: None,
            }),
        )
        .await
        .unwrap();
        let _: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(metrics.snapshot().mcp_request_cancel_count, 1);
        assert_eq!(
            metrics.snapshot().explicit_user_cancel_count,
            1,
            "MCP cancel must not bleed into explicit cancel counters"
        );
    }

    #[tokio::test]
    async fn cancel_message_routed_to_broker() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("c-cancel".into())).await;
        mock.queue_send(Ok(accepted(99, Utc::now()))).await;
        let broker = make_broker(mock.clone()).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));

        // Park a delegation call with a known external_handle.
        let driver = {
            let broker = broker.clone();
            tokio::spawn(async move {
                let req = DelegationRequest {
                    parent_connection_id: "parent-conn".into(),
                    parent_conversation_id: 1,
                    parent_tool_use_id: "pt-cancel".into(),
                    agent_type: AgentType::Codex,
                    profile_id: None,
                    task: "do x".into(),
                    working_dir: None,
                    requested_working_dir: None,
                    external_handle: Some("h-1".into()),
                    work_unit_key: None,
                    replaces_task_id: None,
                    replacement_reason: None,
                    correlation_id: None,
                    dispatch_intent_id: None,
                    admission_ticket: None,
                    recovery_authorization_id: None,
                    orchestration_binding: None,
                    assistant: None,
                    asked: None,
                };
                broker.handle_request(req).await
            })
        };
        while broker.pending_count().await == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // Drive a cancel through the listener — listener should ack with
        // an empty BrokerResponse and the broker should drain the pending.
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });

        let cancel_msg = BrokerMessage::Cancel(BrokerCancelRequest {
            token: "tok".into(),
            external_handle: "h-1".into(),
            reason: Some("from test".into()),
        });
        write_frame(&mut client, &cancel_msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        assert!(resp.outcome.is_null(), "cancel ack must be null");
        server_task.await.unwrap();

        let outcome = driver.await.unwrap();
        match outcome {
            DelegationOutcome::Err { code, .. } => assert_eq!(code, "canceled"),
            other => panic!("expected canceled, got {other:?}"),
        }
    }

    /// Full `resume_delegation` round-trip over the wire: the listener
    /// validates the token, resolves the caller's conversation, and hands the
    /// broker a `ResumeDelegationRequest` — which resumes the interrupted child
    /// and acks Running under the unchanged task id.
    #[tokio::test]
    async fn resume_task_round_trip_resumes_interrupted_child() {
        use crate::acp::delegation::broker::{ChildResumeContext, ChildStatusLookup};
        use crate::acp::delegation::types::TaskStatus as Ts;

        /// Minimal resume-context stub: every call_id resolves to one canceled
        /// child owned by conversation 1.
        struct StubResumeLookup;
        #[async_trait]
        impl ChildStatusLookup for StubResumeLookup {
            async fn find_by_call_id(
                &self,
                _call_id: &str,
            ) -> Option<crate::acp::delegation::broker::ChildStatusRecord> {
                None
            }
            async fn find_resume_context_by_call_id(
                &self,
                _call_id: &str,
            ) -> Option<ChildResumeContext> {
                Some(ChildResumeContext {
                    child_conversation_id: 42,
                    status: Ts::Canceled,
                    agent_type: AgentType::Codex,
                    parent_id: Some(1),
                    parent_tool_use_id: Some("pt-orig".into()),
                    external_id: Some("ext-1".into()),
                    folder_id: 7,
                    working_dir: Some("/work".into()),
                    title: Some("do x".into()),
                    assistant: crate::acp::delegation::broker::ResumeAssistant::None,
                })
            }
        }

        let mock = Arc::new(MockSpawner::new());
        mock.queue_resume_spawn(Ok(ResumedSpawn::fresh("child-conn-2")))
            .await;
        mock.queue_resume_send(Ok(())).await;
        let broker = Arc::new(
            DelegationBroker::new(
                mock.clone() as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_status_lookup(Arc::new(StubResumeLookup)),
        );
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", PathBuf::from("/tmp")),
            )
            .await;
        let listener = make_listener(broker.clone(), tokens, Some(1));

        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::ResumeTask(BrokerResumeTaskRequest {
            token: "tok".into(),
            task_id: "task-1".into(),
            reason: Some("session crashed".into()),
            external_handle: Some("h-resume".into()),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let ack: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(ack.outcome["status"], "running");
        assert_eq!(ack.outcome["task_id"], "task-1");
        assert_eq!(ack.outcome["child_conversation_id"], 42);
        // The child was re-spawned by loading its recorded session, and the
        // caller's reason reached the continuation prompt.
        let spawns = mock.resume_spawn_args.lock().await;
        assert_eq!(spawns.len(), 1);
        assert_eq!(spawns[0].external_session_id, "ext-1");
        drop(spawns);
        let sends = mock.resume_send_args.lock().await;
        assert_eq!(sends[0].child_conversation_id, 42);
        assert!(sends[0].prompt.contains("session crashed"));
    }

    /// An invalid token on the resume arm stays opaque — `unknown`, exactly
    /// like the status/cancel arms (no leak of whether the task exists).
    #[tokio::test]
    async fn resume_task_invalid_token_reports_unknown() {
        let listener = make_listener(
            make_broker(Arc::new(MockSpawner::new())).await,
            Arc::new(TokenRegistry::default()),
            Some(1),
        );
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::ResumeTask(BrokerResumeTaskRequest {
            token: "bad".into(),
            task_id: "task-1".into(),
            reason: None,
            external_handle: None,
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(resp.outcome["status"], "unknown");
    }

    #[tokio::test]
    async fn token_registry_revoke_and_revoke_by_parent() {
        let registry = TokenRegistry::default();
        registry
            .register("t1".into(), TokenEntry::legacy("p1", test_working_dir()))
            .await;
        registry
            .register("t2".into(), TokenEntry::legacy("p1", test_working_dir()))
            .await;
        registry
            .register("t3".into(), TokenEntry::legacy("p2", test_working_dir()))
            .await;

        registry.revoke("t1").await;
        assert!(registry.lookup("t1").await.is_none());
        assert!(registry.lookup("t2").await.is_some());

        registry.revoke_by_parent("p1").await;
        assert!(registry.lookup("t2").await.is_none());
        assert!(registry.lookup("t3").await.is_some());
    }

    // Sanity: spawn failure surfaces as spawn_failed when the listener path
    // is exercised. Exercises the full process() → broker.handle_request chain.
    #[tokio::test]
    async fn spawn_failure_surfaces_through_listener() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Err(SpawnerError::Spawn("agent missing".into())))
            .await;
        // `make_broker` already enables delegation; this call narrows the
        // depth limit (8 instead of the helper's default) without changing
        // the enable bit.
        let broker = make_broker(mock).await;
        broker
            .set_config(DelegationConfig {
                enabled: true,
                depth_limit: 8,
                ..DelegationConfig::default()
            })
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_listener(broker, tokens, Some(1));

        let report = listener
            .process(make_request(json!({"agent_type": "codex", "task": "x"})).await)
            .await;
        assert_eq!(report.status, TaskStatus::Failed);
        assert_eq!(report.error_code.as_deref(), Some("spawn_failed"));
    }

    // --- check_user_feedback over the listener -----------------------------

    use crate::acp::feedback::PendingFeedback;

    fn pending(id: &str, text: &str) -> PendingFeedback {
        PendingFeedback {
            id: id.into(),
            text: text.into(),
            created_at: chrono::Utc::now(),
        }
    }

    /// The manager chunks each response via `bounded_feedback_batch`. The
    /// serialized `feedback_response` of any such chunk must stay under the
    /// transport cap (`MAX_FRAME_BYTES` = 16 MiB) so the companion's `read_frame`
    /// never rejects it after the listener committed delivery — for BOTH
    /// worst-case-escaping notes AND a flood of tiny notes (whose per-note JSON
    /// overhead, not text length, is what a naive text-only bound would miss).
    #[test]
    fn bounded_feedback_response_always_fits_a_transport_frame() {
        use crate::acp::delegation::transport::MAX_FRAME_BYTES;
        use crate::acp::feedback::{bounded_feedback_batch, MAX_FEEDBACK_RESPONSE_BYTES};

        // Worst-case escaping: many MAX_FEEDBACK_CHARS-sized control-char notes.
        let worst = "\u{0001}".repeat(4096);
        let big: Vec<PendingFeedback> = (0..5_000)
            .map(|i| pending(&format!("b{i}"), &worst))
            .collect();
        // A flood of tiny notes: little text, lots of per-note JSON overhead.
        let tiny: Vec<PendingFeedback> = (0..200_000)
            .map(|i| pending(&format!("t{i}"), "x"))
            .collect();

        for (label, set) in [("worst-case", big), ("tiny-flood", tiny)] {
            let total = set.len();
            let batch = bounded_feedback_batch(set, MAX_FEEDBACK_RESPONSE_BYTES);
            assert!(batch.len() < total, "{label}: batch must be chunked");
            let encoded = serde_json::to_vec(&feedback_response(&batch).unwrap()).unwrap();
            assert!(
                encoded.len() < MAX_FRAME_BYTES,
                "{label}: bounded response must fit a transport frame: {} >= {}",
                encoded.len(),
                MAX_FRAME_BYTES
            );
        }
    }

    /// A valid `check_user_feedback` returns the parent's notes in a
    /// `{ count, feedback: [..] }` envelope (lean text, no ids) scoped to the
    /// token's parent connection, and — crucially — commits them delivered ONLY
    /// after the response is written, with the exact note ids.
    #[tokio::test]
    async fn feedback_returns_notes_then_commits_after_write() {
        let feedback = Arc::new(StubFeedback::default());
        *feedback.items.lock().await = vec![
            pending("f1", "use the existing UserService"),
            pending("f2", "skip the migration"),
        ];
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_feedback_listener(tokens, feedback.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::Feedback(BrokerFeedbackRequest {
            token: "tok".into(),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["count"], 2);
        let notes = resp.outcome["feedback"].as_array().unwrap();
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[0]["text"], "use the existing UserService");
        // The lean note shape carries no internal id...
        assert!(notes[0].get("id").is_none());
        // ...but the envelope carries `_commit_ids` for the companion to echo
        // back in a CommitFeedback after it delivers the result.
        let commit_ids = resp.outcome["_commit_ids"].as_array().unwrap();
        assert_eq!(commit_ids, &vec!["f1", "f2"]);
        // Read was scoped to the token's parent connection id.
        assert_eq!(
            feedback.read_conn.lock().await.as_deref(),
            Some("parent-conn")
        );
        // The Feedback arm is READ-ONLY — it does NOT commit (delivery is
        // committed later, by the companion's CommitFeedback).
        assert!(feedback.committed.lock().await.is_empty());
    }

    /// A valid `get_session_info` resolves the session by id and returns its
    /// metadata; the resolver is called with the requested id + max_messages.
    #[tokio::test]
    async fn session_info_valid_token_resolves_by_id() {
        let session_info = Arc::new(StubSessionInfo {
            known: std::collections::HashSet::from([42]),
            ..Default::default()
        });
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_session_listener(tokens, session_info.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::SessionInfo(BrokerSessionRequest {
            token: "tok".into(),
            session_id: 42,
            max_messages: Some(15),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["found"], true);
        assert_eq!(resp.outcome["session_id"], 42);
        assert_eq!(resp.outcome["title"], "session 42");
        // The resolver saw the id + the requested message budget.
        assert_eq!(session_info.calls.lock().await.as_slice(), &[(42, 15)]);
    }

    /// Accepted-policy coverage (deliberate single-tenant scope): a single valid
    /// token resolves ANY non-deleted session id — not only ids "referenced" in the
    /// prompt. Three unrelated ids all resolve through one token.
    #[tokio::test]
    async fn session_info_resolves_any_session_id_not_just_referenced() {
        let session_info = Arc::new(StubSessionInfo {
            known: std::collections::HashSet::from([7, 42, 1000]),
            ..Default::default()
        });
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_session_listener(tokens, session_info.clone());

        for id in [7, 42, 1000] {
            let (mut client, mut server) = duplex(8 * 1024);
            let l = listener.clone();
            let server_task = tokio::spawn(async move {
                l.serve_one(&mut server).await.unwrap();
            });
            let msg = BrokerMessage::SessionInfo(BrokerSessionRequest {
                token: "tok".into(),
                session_id: id,
                max_messages: Some(0),
            });
            write_frame(&mut client, &msg).await.unwrap();
            let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
            server_task.await.unwrap();
            assert_eq!(resp.outcome["found"], true, "id {id} should resolve");
            assert_eq!(resp.outcome["session_id"], id);
        }
    }

    /// An invalid token yields a `found:false` outcome WITHOUT touching the
    /// resolver (no leak of whether the session exists).
    #[tokio::test]
    async fn session_info_invalid_token_is_not_found_without_resolving() {
        let session_info = Arc::new(StubSessionInfo {
            known: std::collections::HashSet::from([42]),
            ..Default::default()
        });
        // No token registered.
        let tokens = Arc::new(TokenRegistry::default());
        let listener = make_session_listener(tokens, session_info.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::SessionInfo(BrokerSessionRequest {
            token: "bogus".into(),
            session_id: 42,
            max_messages: None,
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["found"], false);
        assert_eq!(resp.outcome["session_id"], 42);
        // The resolver was never consulted for an unauthenticated caller.
        assert!(session_info.calls.lock().await.is_empty());
    }

    /// A valid token resolves the caller's conversation + working dir and hands
    /// both down as the [`AuthoringContext`], so the impl can default the target
    /// project to the project this chat is in.
    #[tokio::test]
    async fn create_automation_resolves_caller_context() {
        let authoring = Arc::new(StubAuthoring::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/repo/app"),
                    bound_task_id: None,
                    completion_v2: false,
                    coordination_v1: false,
                    delegation_continuation_v1: false,
                    role: CompanionRole::Root,
                    workflow_v2: false,
                },
            )
            .await;
        let listener = make_authoring_listener(tokens, authoring.clone(), Some(42));

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CreateAutomation(BrokerCreateAutomationRequest {
            token: "tok".into(),
            spec: NewAutomationSpec {
                name: "Nightly audit".into(),
                prompt: "audit deps".into(),
                cron: Some("0 3 * * *".into()),
                timezone: None,
                action: Default::default(),
                agent_type: None,
                folder_path: None,
                enabled: true,
            },
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["created"], true);
        assert_eq!(resp.outcome["id"], 7);
        let calls = authoring.automations.lock().await;
        let (ctx, spec) = calls.first().expect("impl was called");
        assert_eq!(ctx.conversation_id, Some(42));
        assert_eq!(ctx.working_dir, PathBuf::from("/repo/app"));
        assert_eq!(spec.name, "Nightly audit");
    }

    /// A caller with no conversation yet still reaches the impl — the working
    /// directory alone can resolve a project — so the arm must not gate on it.
    #[tokio::test]
    async fn create_work_task_passes_through_without_a_conversation() {
        let authoring = Arc::new(StubAuthoring::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/repo/app"),
                    bound_task_id: None,
                    completion_v2: false,
                    coordination_v1: false,
                    delegation_continuation_v1: false,
                    role: CompanionRole::Root,
                    workflow_v2: false,
                },
            )
            .await;
        let listener = make_authoring_listener(tokens, authoring.clone(), None);

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CreateWorkTask(BrokerCreateWorkTaskRequest {
            token: "tok".into(),
            spec: NewWorkTaskSpec {
                title: "Fix the flake".into(),
                prompt: "the retry test is flaky".into(),
                agent_type: None,
                folder_path: None,
                attachments: Vec::new(),
            },
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["created"], true);
        assert_eq!(resp.outcome["id"], 9);
        let calls = authoring.work_tasks.lock().await;
        let (ctx, spec) = calls.first().expect("impl was called");
        assert_eq!(ctx.conversation_id, None);
        assert!(
            ctx.host_reads_files,
            "a codeg-hosted caller may attach by value"
        );
        assert_eq!(spec.title, "Fix the flake");
    }

    /// A caller launched with `CODEG_ACP_HOST_TOOLS=agent` reaches the impl
    /// with host reads switched off, so its attachments are never read by
    /// codeg's own (unsandboxed) process.
    #[tokio::test]
    async fn create_work_task_from_a_self_sandboxed_agent_forbids_host_reads() {
        let authoring = Arc::new(StubAuthoring::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/repo/app"),
                    agent_hosts_tools: true,
                    bound_task_id: None,
                    completion_v2: false,
                    coordination_v1: false,
                    delegation_continuation_v1: false,
                    role: CompanionRole::Root,
                    workflow_v2: false,
                },
            )
            .await;
        let listener = make_authoring_listener(tokens, authoring.clone(), None);

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CreateWorkTask(BrokerCreateWorkTaskRequest {
            token: "tok".into(),
            spec: NewWorkTaskSpec {
                title: "t".into(),
                prompt: "p".into(),
                agent_type: None,
                folder_path: None,
                attachments: vec!["/secret.png".into()],
            },
        });
        write_frame(&mut client, &msg).await.unwrap();
        let _: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        let calls = authoring.work_tasks.lock().await;
        let (ctx, _) = calls.first().expect("impl was called");
        assert!(!ctx.host_reads_files);
    }

    /// An invalid token is a soft refusal that NEVER reaches the impl — nothing
    /// gets written on behalf of an unauthenticated caller.
    #[tokio::test]
    async fn create_automation_invalid_token_never_reaches_impl() {
        let authoring = Arc::new(StubAuthoring::default());
        // No token registered.
        let tokens = Arc::new(TokenRegistry::default());
        let listener = make_authoring_listener(tokens, authoring.clone(), Some(1));

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CreateAutomation(BrokerCreateAutomationRequest {
            token: "bogus".into(),
            spec: NewAutomationSpec {
                name: "n".into(),
                prompt: "p".into(),
                cron: None,
                timezone: None,
                action: Default::default(),
                agent_type: None,
                folder_path: None,
                enabled: true,
            },
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["created"], false);
        assert_eq!(resp.outcome["kind"], "automation");
        assert!(authoring.automations.lock().await.is_empty());
    }

    /// `CommitFeedback` marks the named ids delivered, scoped (via the token) to
    /// the parent connection — the companion sends this only after it delivers.
    #[tokio::test]
    async fn commit_feedback_marks_delivered_scoped_to_parent() {
        let feedback = Arc::new(StubFeedback::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_feedback_listener(tokens, feedback.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::CommitFeedback(BrokerCommitFeedbackRequest {
            token: "tok".into(),
            ids: vec!["f1".into(), "f2".into()],
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert!(resp.outcome.is_null(), "commit ack is empty");

        let committed = feedback.committed.lock().await;
        assert_eq!(committed.len(), 1);
        assert_eq!(committed[0].0, "parent-conn");
        assert_eq!(committed[0].1, vec!["f1".to_string(), "f2".to_string()]);
    }

    /// An invalid token on `CommitFeedback` is a silent no-op (no commit).
    #[tokio::test]
    async fn commit_feedback_invalid_token_is_noop() {
        let feedback = Arc::new(StubFeedback::default());
        let listener = make_feedback_listener(Arc::new(TokenRegistry::default()), feedback.clone());
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(
            &mut client,
            &BrokerMessage::CommitFeedback(BrokerCommitFeedbackRequest {
                token: "bad".into(),
                ids: vec!["f1".into()],
            }),
        )
        .await
        .unwrap();
        let _: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert!(feedback.committed.lock().await.is_empty());
    }

    /// An invalid token returns an empty `{ count: 0 }` envelope (no leak of
    /// whether any feedback exists), never reads the store, and commits nothing.
    #[tokio::test]
    async fn feedback_invalid_token_returns_empty() {
        let feedback = Arc::new(StubFeedback::default());
        *feedback.items.lock().await = vec![pending("f1", "should never be returned")];
        let tokens = Arc::new(TokenRegistry::default());
        let listener = make_feedback_listener(tokens, feedback.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        let msg = BrokerMessage::Feedback(BrokerFeedbackRequest {
            token: "bad-token".into(),
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();

        assert_eq!(resp.outcome["count"], 0);
        assert!(resp.outcome["feedback"].as_array().unwrap().is_empty());
        // The store was never read or committed for an unknown token.
        assert!(feedback.read_conn.lock().await.is_none());
        assert!(feedback.committed.lock().await.is_empty());
    }

    // --- ask_user_question over the listener -------------------------------

    fn ask_msg(token: &str) -> BrokerMessage {
        BrokerMessage::Ask(BrokerAskRequest {
            token: token.into(),
            questions: vec![crate::acp::question::QuestionSpec {
                id: "qq-1".into(),
                question: "Which approach?".into(),
                header: "Approach".into(),
                multi_select: false,
                options: vec![
                    crate::acp::question::QuestionOption {
                        label: "Incremental".into(),
                        description: String::new(),
                    },
                    crate::acp::question::QuestionOption {
                        label: "Rewrite".into(),
                        description: String::new(),
                    },
                ],
                is_secret: false,
                recovery: None,
                allow_other: true,
            }],
            for_input: None,
        })
    }

    use crate::acp::question::QuestionAnsweredItem;

    /// An `Ask` registers the question, parks, and — once the user answers —
    /// writes the `{ answers, declined }` envelope back over the same socket.
    #[tokio::test]
    async fn ask_registers_then_answer_resolves_response() {
        let questions = Arc::new(StubQuestion::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_question_listener(tokens, questions.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut client, &ask_msg("tok")).await.unwrap();

        // The server must be parked until an answer arrives — no response yet.
        let early = tokio::time::timeout(Duration::from_millis(40), async {
            read_frame::<_, BrokerResponse>(&mut client).await
        })
        .await;
        assert!(early.is_err(), "ask must block until the user answers");

        // Wait for the stub to record the registration, then answer it.
        while questions.registered.lock().await.is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(questions.registered.lock().await[0].0, "parent-conn");
        questions
            .answer(
                "q-1",
                QuestionOutcome {
                    answers: vec![QuestionAnsweredItem {
                        question: "Which approach?".into(),
                        header: "Approach".into(),
                        multi_select: false,
                        selected: vec!["Incremental".into()],
                    }],
                    declined: false,
                },
            )
            .await;

        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(resp.outcome["declined"], false);
        assert_eq!(resp.outcome["answers"][0]["selected"][0], "Incremental");
        assert_eq!(resp.outcome["answers"][0]["header"], "Approach");
    }

    /// A canceled tool call drops the request socket; the listener observes the
    /// peer-close, cancels the pending question, and returns without writing.
    #[tokio::test]
    async fn ask_peer_close_cancels_question() {
        let questions = Arc::new(StubQuestion::default());
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("parent-conn", test_working_dir()),
            )
            .await;
        let listener = make_question_listener(tokens, questions.clone());

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });
        write_frame(&mut client, &ask_msg("tok")).await.unwrap();

        // Let the server park inside the wait.
        while questions.registered.lock().await.is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        // Companion cancels: drop the request socket.
        drop(client);

        let result = tokio::time::timeout(Duration::from_secs(5), server_task)
            .await
            .expect("serve_one must return after peer close");
        result.unwrap().unwrap();
        assert_eq!(
            questions.canceled.lock().await.as_slice(),
            &["q-1".to_string()]
        );
    }

    /// An invalid token never registers a question and returns a `declined`
    /// outcome (the LLM proceeds with its own judgment).
    #[tokio::test]
    async fn ask_invalid_token_declined() {
        let questions = Arc::new(StubQuestion::default());
        let listener =
            make_question_listener(Arc::new(TokenRegistry::default()), questions.clone());
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut client, &ask_msg("bad-token"))
            .await
            .unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        assert_eq!(resp.outcome["declined"], true);
        assert!(questions.registered.lock().await.is_empty());
    }

    // ─── Task 7: ready-lease wire protocol (duplex / serve_one) ───────────

    fn make_ready_lease_listener(
        tokens: Arc<TokenRegistry>,
        leases: Arc<CompanionLeaseRegistry>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            leases,
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// Valid token: Ready → ack → hold → peer EOF → closed exactly once.
    #[tokio::test]
    async fn ready_lease_wire_valid_token_acks_hold_then_closed_once_on_eof() {
        use crate::acp::delegation::transport::{
            read_frame, write_frame, BrokerMessage, CompanionReadyAck, CompanionReadyRequest,
        };
        use std::time::Duration;

        let tokens = Arc::new(TokenRegistry::default());
        let leases = Arc::new(CompanionLeaseRegistry::default());
        tokens
            .register(
                "ready-tok".into(),
                TokenEntry::legacy("parent", test_working_dir()),
            )
            .await;
        let mut waiter = leases.register("ready-tok").await;
        let listener = make_ready_lease_listener(tokens, Arc::clone(&leases));

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });

        write_frame(
            &mut client,
            &BrokerMessage::Ready(CompanionReadyRequest {
                token: "ready-tok".into(),
            }),
        )
        .await
        .unwrap();
        let ack: CompanionReadyAck = read_frame(&mut client).await.unwrap();
        assert!(ack.ready);
        waiter
            .wait_ready(Duration::from_millis(200))
            .await
            .expect("host must observe ready after authenticated ack");
        assert!(*waiter.availability().borrow());

        // Peer EOF ends the hold; closed exactly once.
        drop(client);
        server_task.await.unwrap();
        // Availability may already be false (mark_closed ran); if still true, wait once.
        if *waiter.availability().borrow() {
            waiter.availability().changed().await.unwrap();
        }
        assert!(!*waiter.availability().borrow());
        // Second close is a no-op (idempotent).
        leases.mark_closed("ready-tok").await;
        assert!(!*waiter.availability().borrow());
    }

    /// Second Ready on an already-ready token acks without closing the primary
    /// hold (CLI exec re-spawn after session-open prewarm).
    #[tokio::test]
    async fn ready_lease_wire_secondary_already_ready_does_not_close_primary() {
        use crate::acp::delegation::transport::{
            read_frame, write_frame, BrokerMessage, CompanionReadyAck, CompanionReadyRequest,
        };
        use std::time::Duration;

        let tokens = Arc::new(TokenRegistry::default());
        let leases = Arc::new(CompanionLeaseRegistry::default());
        tokens
            .register(
                "dup-tok".into(),
                TokenEntry::legacy("parent", test_working_dir()),
            )
            .await;
        let mut waiter = leases.register("dup-tok").await;
        let listener_primary = make_ready_lease_listener(tokens.clone(), Arc::clone(&leases));
        let listener_secondary = make_ready_lease_listener(tokens, Arc::clone(&leases));

        let (mut primary_client, mut primary_server) = duplex(8 * 1024);
        let primary_task = tokio::spawn(async move {
            listener_primary
                .serve_one(&mut primary_server)
                .await
                .unwrap();
        });

        write_frame(
            &mut primary_client,
            &BrokerMessage::Ready(CompanionReadyRequest {
                token: "dup-tok".into(),
            }),
        )
        .await
        .unwrap();
        let ack: CompanionReadyAck = read_frame(&mut primary_client).await.unwrap();
        assert!(ack.ready);
        waiter
            .wait_ready(Duration::from_millis(200))
            .await
            .expect("primary ready");
        assert!(*waiter.availability().borrow());

        let (mut secondary_client, mut secondary_server) = duplex(8 * 1024);
        let secondary_task = tokio::spawn(async move {
            listener_secondary
                .serve_one(&mut secondary_server)
                .await
                .unwrap();
        });

        write_frame(
            &mut secondary_client,
            &BrokerMessage::Ready(CompanionReadyRequest {
                token: "dup-tok".into(),
            }),
        )
        .await
        .unwrap();
        let secondary_ack: CompanionReadyAck = read_frame(&mut secondary_client).await.unwrap();
        assert!(secondary_ack.ready);
        // Secondary ends without exclusive hold; connection may close after ack.
        let _ = secondary_task.await;
        drop(secondary_client);

        // Primary hold still live — availability must stay true.
        assert!(
            *waiter.availability().borrow(),
            "secondary AlreadyReady must not mark_closed the primary lease"
        );

        drop(primary_client);
        primary_task.await.unwrap();
        if *waiter.availability().borrow() {
            waiter.availability().changed().await.unwrap();
        }
        assert!(!*waiter.availability().borrow());
    }

    /// Valid token held, then revoke → closed once; host never sees re-ready.
    #[tokio::test]
    async fn ready_lease_wire_revoke_while_held_closes_once() {
        use crate::acp::delegation::transport::{
            read_frame, write_frame, BrokerMessage, CompanionReadyAck, CompanionReadyRequest,
        };
        use std::time::Duration;

        let tokens = Arc::new(TokenRegistry::default());
        let leases = Arc::new(CompanionLeaseRegistry::default());
        tokens
            .register(
                "revoke-tok".into(),
                TokenEntry::legacy("parent", test_working_dir()),
            )
            .await;
        let mut waiter = leases.register("revoke-tok").await;
        let listener = make_ready_lease_listener(tokens, Arc::clone(&leases));

        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });

        write_frame(
            &mut client,
            &BrokerMessage::Ready(CompanionReadyRequest {
                token: "revoke-tok".into(),
            }),
        )
        .await
        .unwrap();
        let ack: CompanionReadyAck = read_frame(&mut client).await.unwrap();
        assert!(ack.ready);
        waiter.wait_ready(Duration::from_millis(200)).await.unwrap();

        leases.revoke("revoke-tok").await;
        server_task.await.unwrap();
        assert!(!*waiter.availability().borrow());
        // Keep client open until server exits so revoke path is exercised.
        drop(client);
    }

    /// Invalid token never becomes ready on the registry watch.
    #[tokio::test]
    async fn ready_lease_wire_invalid_token_never_ready() {
        use crate::acp::delegation::transport::{
            write_frame, BrokerMessage, CompanionReadyRequest,
        };
        use std::time::Duration;

        let tokens = Arc::new(TokenRegistry::default());
        let leases = Arc::new(CompanionLeaseRegistry::default());
        // Register a different token so the lease slot exists for a good token only.
        let mut good_waiter = leases.register("good-tok").await;
        let mut bad_slot = leases.register("bad-tok").await;
        // Only "good-tok" is in the token registry.
        tokens
            .register(
                "good-tok".into(),
                TokenEntry::legacy("parent", test_working_dir()),
            )
            .await;

        let listener = make_ready_lease_listener(tokens, Arc::clone(&leases));
        let (mut client, mut server) = duplex(8 * 1024);
        let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });

        write_frame(
            &mut client,
            &BrokerMessage::Ready(CompanionReadyRequest {
                token: "bad-tok".into(),
            }),
        )
        .await
        .unwrap();
        let serve_result = server_task.await.unwrap();
        assert!(serve_result.is_err(), "invalid token must fail serve_one");
        // Neither slot becomes ready.
        assert!(good_waiter
            .wait_ready(Duration::from_millis(30))
            .await
            .is_err());
        assert!(bad_slot
            .wait_ready(Duration::from_millis(30))
            .await
            .is_err());
        assert!(!*good_waiter.availability().borrow());
        assert!(!*bad_slot.availability().borrow());
        drop(client);
    }

    /// Scripted ack write failure must leave the host waiter unable to become
    /// Ready (not only availability=false). Valid path covered separately.
    #[tokio::test]
    async fn ready_lease_ack_write_failure_never_ready() {
        use crate::acp::delegation::transport::{
            write_frame, BrokerMessage, CompanionReadyRequest,
        };
        use std::io::Cursor;
        use std::pin::Pin;
        use std::task::{Context, Poll};
        use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

        /// Readable Ready frame, then fail the first write (ack).
        struct ReadyThenFailAckWrite {
            read_buf: Cursor<Vec<u8>>,
            wrote: bool,
        }

        impl AsyncRead for ReadyThenFailAckWrite {
            fn poll_read(
                mut self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
                buf: &mut ReadBuf<'_>,
            ) -> Poll<std::io::Result<()>> {
                let mut tmp = vec![0u8; buf.remaining()];
                match std::io::Read::read(&mut self.read_buf, &mut tmp) {
                    Ok(0) => Poll::Ready(Ok(())),
                    Ok(n) => {
                        buf.put_slice(&tmp[..n]);
                        Poll::Ready(Ok(()))
                    }
                    Err(e) => Poll::Ready(Err(e)),
                }
            }
        }

        impl AsyncWrite for ReadyThenFailAckWrite {
            fn poll_write(
                mut self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
                _buf: &[u8],
            ) -> Poll<std::io::Result<usize>> {
                if !self.wrote {
                    self.wrote = true;
                    return Poll::Ready(Err(std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        "injected ack write failure",
                    )));
                }
                Poll::Ready(Err(std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe,
                    "already failed",
                )))
            }

            fn poll_flush(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Poll::Ready(Ok(()))
            }

            fn poll_shutdown(
                self: Pin<&mut Self>,
                _cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Poll::Ready(Ok(()))
            }
        }

        // Encode a real Ready frame into the scripted stream's read buffer.
        let mut encode = Vec::new();
        {
            use tokio::io::AsyncWriteExt;
            let (mut w, mut r) = duplex(4 * 1024);
            write_frame(
                &mut w,
                &BrokerMessage::Ready(CompanionReadyRequest {
                    token: "fail-ack".into(),
                }),
            )
            .await
            .unwrap();
            w.shutdown().await.unwrap();
            tokio::io::AsyncReadExt::read_to_end(&mut r, &mut encode)
                .await
                .unwrap();
        }

        let tokens = Arc::new(TokenRegistry::default());
        let leases = Arc::new(CompanionLeaseRegistry::default());
        tokens
            .register(
                "fail-ack".into(),
                TokenEntry::legacy("parent", test_working_dir()),
            )
            .await;
        let mut waiter = leases.register("fail-ack").await;
        let listener = make_ready_lease_listener(tokens, Arc::clone(&leases));

        let mut conn = ReadyThenFailAckWrite {
            read_buf: Cursor::new(encode),
            wrote: false,
        };
        let result = listener.serve_one(&mut conn).await;
        assert!(
            result.is_err(),
            "ack write failure must surface via serve_one"
        );

        // Host bootstrap must not observe Ready (Connected / RouteBootstrap Ready
        // depend on wait_ready succeeding). Fail closed — not merely availability.
        let wait = waiter
            .wait_ready(std::time::Duration::from_millis(80))
            .await;
        assert!(
            wait.is_err(),
            "ack write failure must not make wait_ready Ready; got {wait:?}"
        );
        assert!(
            !*waiter.availability().borrow(),
            "ack write failure must leave availability false"
        );
        // A later mark_ready must not resurrect a failed handshake slot if revoked.
        assert!(
            leases.mark_ready("fail-ack").await.is_err(),
            "failed ack path should revoke/forget lease so host cannot mark ready later"
        );
    }

    // -- Role-aware parent decision tools (Task 6) -------------------------

    use crate::acp::delegation::store::mock::MockTaskStore;
    use crate::acp::delegation::store::DelegationTaskStore;
    use crate::acp::delegation::transport::{
        BrokerParentDecisionRequest, BrokerReplyDelegationRequest,
    };
    use crate::acp::delegation::types::{DelegationReplyResult, ParentDecisionResult};
    use std::collections::HashMap as StdHashMap;

    struct MapParentLookup(StdHashMap<String, i32>);
    #[async_trait]
    impl ParentSessionLookup for MapParentLookup {
        async fn current_conversation_id(&self, parent_connection_id: &str) -> Option<i32> {
            self.0.get(parent_connection_id).copied()
        }
    }

    fn child_token_entry(conn: &str) -> TokenEntry {
        TokenEntry {
            parent_connection_id: conn.to_string(),
            working_dir: test_working_dir(),
            coordination_v1: true,
            delegation_continuation_v1: false,
            role: CompanionRole::DelegationChild,
            workflow_v2: false,
            completion_v2: false,
            bound_task_id: None,

            agent_hosts_tools: false,
        }
    }

    fn root_token_entry(conn: &str) -> TokenEntry {
        TokenEntry {
            parent_connection_id: conn.to_string(),
            working_dir: test_working_dir(),
            coordination_v1: true,
            delegation_continuation_v1: false,
            role: CompanionRole::Root,
            workflow_v2: false,
            completion_v2: false,
            bound_task_id: None,

            agent_hosts_tools: false,
        }
    }

    fn child_workflow_token_entry(conn: &str) -> TokenEntry {
        TokenEntry {
            parent_connection_id: conn.to_string(),
            working_dir: test_working_dir(),
            coordination_v1: false,
            delegation_continuation_v1: false,
            role: CompanionRole::DelegationChild,
            // Feature bit set but role is child — must still hard-deny.
            workflow_v2: true,
            completion_v2: false,
            bound_task_id: None,

            agent_hosts_tools: false,
        }
    }

    mod complete_work_contract {
        use super::*;
        use crate::acp::delegation::run_store::{ReservingRunInsert, RunStore};
        use crate::acp::delegation::store::TaskStoreError;
        use crate::acp::delegation::transport::BrokerCompleteWorkRequest;
        use crate::acp::delegation::workflow::{
            load_completion_projection, load_workflow_child_mcp_binding, AcceptedToolIntent,
            CompleteWorkError, CompleteWorkRequest, CompleteWorkTestControl, CompletionOutcome,
        };
        use crate::db::entities::delegation_task_run::{
            self, AdmissionClass, CompletionState, DelegationRunStatus,
        };
        use crate::db::entities::delegation_workflow::{
            self, CompletionProtocolMode, WorkflowState,
        };
        use crate::db::entities::delegation_workflow_node_binding;
        use crate::db::entities::delegation_workflow_run_binding;
        use crate::db::entities::{
            delegation_attention_request, delegation_completion_tool_intent,
            delegation_workflow_manifest_revision, delegation_workflow_outbox_event,
        };
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
        use sea_orm::{
            ActiveModelTrait, ConnectionTrait, EntityTrait, PaginatorTrait, QueryOrder, Set,
        };

        const TASK_ID: &str = "completion-tool-task";
        const WORKFLOW_ID: &str = "completion-tool-workflow";
        const NODE_ID: &str = "completion-tool-reviewer";
        const CHILD_CONNECTION_ID: &str = "completion-tool-child-connection";

        async fn accept_complete_work_txn_with_test_control(
            db: &crate::db::AppDatabase,
            task_id: &str,
            child_connection_id: &str,
            child_tool_call_id: &str,
            request: &CompleteWorkRequest,
            control: Arc<CompleteWorkTestControl>,
        ) -> Result<AcceptedToolIntent, CompleteWorkError> {
            crate::acp::delegation::workflow::with_historical_workflow_fixture_mutations(
                crate::acp::delegation::workflow::accept_complete_work_txn_with_test_control(
                    db,
                    task_id,
                    child_connection_id,
                    child_tool_call_id,
                    request,
                    control,
                ),
            )
            .await
        }

        struct CompletionToolFixture {
            db: Arc<crate::db::AppDatabase>,
            listener: Arc<DelegationListener>,
            parent_id: i32,
        }

        impl CompletionToolFixture {
            fn root_token(&self) -> &'static str {
                "completion-root"
            }

            fn v1_child_token(&self) -> &'static str {
                "completion-v1-child"
            }

            fn unbound_child_token(&self) -> &'static str {
                "completion-unbound-child"
            }

            fn v2_child_token(&self) -> &'static str {
                "completion-v2-child"
            }

            async fn complete(
                &self,
                token: &str,
                child_tool_call_id: &str,
                request: CompleteWorkRequest,
            ) -> Value {
                self.listener
                    .process_complete_work_fixture(BrokerCompleteWorkRequest {
                        token: token.to_string(),
                        child_tool_call_id: child_tool_call_id.to_string(),
                        request,
                    })
                    .await
            }

            async fn complete_production(
                &self,
                token: &str,
                child_tool_call_id: &str,
                request: CompleteWorkRequest,
            ) -> Value {
                self.listener
                    .process_complete_work(BrokerCompleteWorkRequest {
                        token: token.to_string(),
                        child_tool_call_id: child_tool_call_id.to_string(),
                        request,
                    })
                    .await
            }

            async fn run(&self) -> crate::db::entities::delegation_task_run::Model {
                crate::db::entities::delegation_task_run::Entity::find_by_id(TASK_ID)
                    .one(&self.db.conn)
                    .await
                    .unwrap()
                    .unwrap()
            }

            async fn latest_tool_intent(&self) -> delegation_completion_tool_intent::Model {
                delegation_completion_tool_intent::Entity::find()
                    .order_by_desc(delegation_completion_tool_intent::Column::AcceptedOrdinal)
                    .one(&self.db.conn)
                    .await
                    .unwrap()
                    .unwrap()
            }
        }

        fn approve() -> CompleteWorkRequest {
            CompleteWorkRequest {
                outcome: CompletionOutcome::Approve,
                summary: Some("ready".into()),
                report_file: Some("reports/review.md".into()),
            }
        }

        fn request_changes() -> CompleteWorkRequest {
            CompleteWorkRequest {
                outcome: CompletionOutcome::RequestChanges,
                summary: Some("one blocking issue".into()),
                report_file: None,
            }
        }

        fn response_code(response: &Value) -> Option<&str> {
            response.pointer("/error/code").and_then(Value::as_str)
        }

        fn accepted(response: Value) -> AcceptedToolIntent {
            serde_json::from_value(response).expect("accepted completion intent")
        }

        async fn completion_tool_fixture_with_db(
            db: Arc<crate::db::AppDatabase>,
        ) -> CompletionToolFixture {
            let folder = seed_folder(&db, "/tmp/completion-tool-contract").await;
            let parent = seed_conversation(&db, folder, AgentType::Codex).await;
            let child = seed_conversation(&db, folder, AgentType::Codex).await;
            let runs = Arc::new(RunStore::new(Arc::clone(&db)));
            runs.insert_reserving(ReservingRunInsert {
                dispatch_intent_id: None,
                orchestration_binding: None,
                task_id: TASK_ID.into(),
                root_task_id: TASK_ID.into(),
                previous_task_id: None,
                generation: 1,
                parent_conversation_id: parent,
                parent_tool_use_id: Some("parent-tool".into()),
                child_conversation_id: child,
                agent_type: "codex".into(),
                profile_id: None,
                workspace_path: Some("/tmp/completion-tool-contract".into()),
                route_fingerprint: Some("aabbccdd".into()),
                launch_snapshot_version: Some("v1".into()),
                mode_id: None,
                config_values_json: Some("{}".into()),
                task_preview: Some("review the task".into()),
                request_fingerprint: Some("a".repeat(64)),
                admission_class: AdmissionClass::NormalRevision,
                lineage_root_task_id: TASK_ID.into(),
                work_unit_key: None,
                history_only: false,
                replaced_task_id: None,
                replacement_reason: None,
                started_at: Some(Utc::now()),
            })
            .await
            .unwrap();
            runs.bind_child_connection_while_reserving(TASK_ID, CHILD_CONNECTION_ID)
                .await
                .unwrap();
            runs.promote_running(TASK_ID, CHILD_CONNECTION_ID, Utc::now())
                .await
                .unwrap();

            let now = Utc::now();
            delegation_workflow::ActiveModel {
                workflow_id: Set(WORKFLOW_ID.into()),
                parent_conversation_id: Set(parent),
                workflow_kind: Set("brainstorm_to_delivery".into()),
                schema_version: Set(2),
                active_manifest_revision: Set(1),
                graph_revision: Set(1),
                workflow_state: Set(WorkflowState::Estimated),
                capability_version: Set("workflow_manifest_v2".into()),
                publication_token: Set("completion-tool-publication".into()),
                supersedes_approved_revision: Set(None),
                structural_revision: Set(1),
                design_fingerprint: Set("design".into()),
                plan_fingerprint: Set("plan".into()),
                block_cause_code: Set(None),
                block_source_manifest_revision: Set(None),
                completion_protocol_version: Set(2),
                completion_protocol_mode: Set(CompletionProtocolMode::V2Enforce),
                legacy_source_workflow_id: Set(None),
                created_at: Set(now),
                updated_at: Set(now),
            }
            .insert(&db.conn)
            .await
            .unwrap();
            delegation_workflow_node_binding::ActiveModel {
                workflow_id: Set(WORKFLOW_ID.into()),
                node_id: Set(NODE_ID.into()),
                work_unit_key: Set("task|6|reviewer|codex|none".into()),
                role: Set("reviewer".into()),
                agent_type: Set("codex".into()),
                profile_id: Set(None),
                phase_id: Set("tasks".into()),
                task_index: Set(Some(6)),
                introduced_revision: Set(1),
                retired_revision: Set(None),
                is_observed: Set(false),
                retained_observed: Set(false),
                cohort_frozen: Set(false),
                node_outcome: Set(None),
                created_at: Set(now),
                updated_at: Set(now),
            }
            .insert(&db.conn)
            .await
            .unwrap();
            delegation_workflow_run_binding::ActiveModel {
                task_id: Set(TASK_ID.into()),
                workflow_id: Set(WORKFLOW_ID.into()),
                node_id: Set(NODE_ID.into()),
                gate_id: Set(None),
                gate_cycle: Set(None),
                manifest_revision: Set(1),
                content_fingerprint: Set(None),
                evidence_scope_digest: Set(None),
                gate_lineage: Set(None),
                review_round: Set(None),
                instruction_block_digest: Set(None),
                material_selector_digest: Set(None),
                subject_material_digest: Set(None),
                requirements_identity: Set(None),
                task_specification_identity: Set(None),
                final_findings_identity: Set(None),
                producer_baseline_head: Set(None),
                artifact_digest: Set(None),
                reviewed_task_id: Set(None),
                reviewed_implementer_generation: Set(None),
                lineage_ordinal: Set(1),
                summary_validated: Set(false),
                created_at: Set(now),
                updated_at: Set(now),
            }
            .insert(&db.conn)
            .await
            .unwrap();

            let broker = Arc::new(
                DelegationBroker::new(
                    Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
                    Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
                )
                .with_run_store(Arc::clone(&runs)),
            );
            let tokens = Arc::new(TokenRegistry::default());
            for (token, role, completion_v2, bound_task_id, connection_id) in [
                (
                    "completion-root",
                    CompanionRole::Root,
                    true,
                    Some(TASK_ID),
                    CHILD_CONNECTION_ID,
                ),
                (
                    "completion-v1-child",
                    CompanionRole::DelegationChild,
                    false,
                    Some(TASK_ID),
                    CHILD_CONNECTION_ID,
                ),
                (
                    "completion-unbound-child",
                    CompanionRole::DelegationChild,
                    true,
                    None,
                    CHILD_CONNECTION_ID,
                ),
                (
                    "completion-v2-child",
                    CompanionRole::DelegationChild,
                    true,
                    Some(TASK_ID),
                    CHILD_CONNECTION_ID,
                ),
            ] {
                tokens
                    .register(
                        token.into(),
                        TokenEntry {
                            parent_connection_id: connection_id.into(),
                            working_dir: test_working_dir(),
                            coordination_v1: true,
                            delegation_continuation_v1: false,
                            role,
                            workflow_v2: false,
                            completion_v2,
                            bound_task_id: bound_task_id.map(str::to_string),

                            agent_hosts_tools: false,
                        },
                    )
                    .await;
            }
            let listener = make_listener(broker, tokens, Some(parent));
            CompletionToolFixture {
                db,
                listener,
                parent_id: parent,
            }
        }

        async fn completion_tool_fixture() -> CompletionToolFixture {
            completion_tool_fixture_with_db(Arc::new(fresh_in_memory_db().await)).await
        }

        async fn completion_tool_fixture_before_v2_only() -> CompletionToolFixture {
            let db =
                crate::db::test_helpers::historical_completion_protocol_db_before_v2_only().await;
            crate::db::migration::install_for_historical_completion_fixture(&db)
                .await
                .expect("install orchestration binding migration for historical fixture");
            completion_tool_fixture_with_db(Arc::new(db)).await
        }

        #[tokio::test]
        async fn broker_accepts_only_live_bound_v2_child_and_orders_distinct_calls() {
            let fixture = completion_tool_fixture().await;
            for caller in [
                fixture.root_token(),
                fixture.v1_child_token(),
                fixture.unbound_child_token(),
            ] {
                let response = fixture.complete(caller, "call-1", approve()).await;
                assert_eq!(
                    response_code(&response),
                    Some("completion_tool_unauthorized")
                );
            }

            let first = accepted(
                fixture
                    .complete(fixture.v2_child_token(), "call-1", approve())
                    .await,
            );
            let replay = accepted(
                fixture
                    .complete(fixture.v2_child_token(), "call-1", approve())
                    .await,
            );
            assert_eq!(first.intent_id, replay.intent_id);
            assert_eq!(first.accepted_ordinal, 1);

            let conflict = fixture
                .complete(fixture.v2_child_token(), "call-1", request_changes())
                .await;
            assert_eq!(
                response_code(&conflict),
                Some("completion_tool_call_conflict")
            );
            let second = accepted(
                fixture
                    .complete(fixture.v2_child_token(), "call-2", request_changes())
                    .await,
            );
            assert_eq!(second.accepted_ordinal, 2);
            assert_eq!(
                fixture.latest_tool_intent().await.outcome,
                CompletionOutcome::RequestChanges.as_str()
            );
        }

        #[tokio::test]
        async fn complete_work_records_intent_without_terminating_the_run() {
            let fixture = completion_tool_fixture().await;
            accepted(
                fixture
                    .complete(fixture.v2_child_token(), "call-1", approve())
                    .await,
            );
            let run = fixture.run().await;
            assert_eq!(run.status, DelegationRunStatus::Running);
            assert_eq!(run.completion_evidence_json, None);
        }

        #[tokio::test]
        async fn workflow_v2_retired_historical_protocol_mutation_matrix_complete_work() {
            use CompletionProtocolMode::{V2Enforce, V2Shadow, V1};

            for (index, version, mode, expected_code) in [
                (0, 1, V1, "legacy_completion_protocol_read_only"),
                (1, 1, V2Shadow, "legacy_completion_protocol_read_only"),
                (2, 1, V2Enforce, "legacy_completion_protocol_read_only"),
                (3, 2, V1, "unsupported_completion_protocol"),
                (4, 2, V2Shadow, "unsupported_completion_protocol"),
                (5, 2, V2Enforce, "workflow_v2_retired"),
            ] {
                let fixture = completion_tool_fixture_before_v2_only().await;
                let workflow = delegation_workflow::Entity::find_by_id(WORKFLOW_ID)
                    .one(&fixture.db.conn)
                    .await
                    .unwrap()
                    .unwrap();
                let mut workflow: delegation_workflow::ActiveModel = workflow.into();
                workflow.completion_protocol_version = Set(version);
                workflow.completion_protocol_mode = Set(mode);
                workflow.update(&fixture.db.conn).await.unwrap();
                crate::db::test_helpers::complete_historical_completion_protocol_migrations(
                    &fixture.db,
                )
                .await;
                let before_intents = delegation_completion_tool_intent::Entity::find()
                    .count(&fixture.db.conn)
                    .await
                    .unwrap();
                let before_attentions = delegation_attention_request::Entity::find()
                    .count(&fixture.db.conn)
                    .await
                    .unwrap();
                let before_outbox = delegation_workflow_outbox_event::Entity::find()
                    .count(&fixture.db.conn)
                    .await
                    .unwrap();
                let before_manifest_revisions =
                    delegation_workflow_manifest_revision::Entity::find()
                        .count(&fixture.db.conn)
                        .await
                        .unwrap();
                let before_graph_revision = delegation_workflow::Entity::find_by_id(WORKFLOW_ID)
                    .one(&fixture.db.conn)
                    .await
                    .unwrap()
                    .unwrap()
                    .graph_revision;
                let before_run = fixture.run().await;
                let response = fixture
                    .complete_production(
                        fixture.v2_child_token(),
                        &format!("task-4-rejected-call-{index}"),
                        approve(),
                    )
                    .await;

                assert_eq!(response_code(&response), Some(expected_code));
                if expected_code == "workflow_v2_retired" {
                    assert_eq!(
                        response["error"]["message"],
                        crate::acp::delegation::workflow::WORKFLOW_V2_RETIRED_MESSAGE
                    );
                    assert_eq!(
                        response["error"]["source_conversation_id"],
                        fixture.parent_id
                    );
                    assert_eq!(response["error"]["successor_conversation_id"], Value::Null);
                    assert_eq!(response["error"]["can_create_simple_successor"], false);
                }
                assert_eq!(
                    delegation_completion_tool_intent::Entity::find()
                        .count(&fixture.db.conn)
                        .await
                        .unwrap(),
                    before_intents
                );
                assert_eq!(
                    delegation_attention_request::Entity::find()
                        .count(&fixture.db.conn)
                        .await
                        .unwrap(),
                    before_attentions
                );
                assert_eq!(
                    delegation_workflow_outbox_event::Entity::find()
                        .count(&fixture.db.conn)
                        .await
                        .unwrap(),
                    before_outbox
                );
                assert_eq!(
                    delegation_workflow_manifest_revision::Entity::find()
                        .count(&fixture.db.conn)
                        .await
                        .unwrap(),
                    before_manifest_revisions
                );
                assert_eq!(
                    delegation_workflow::Entity::find_by_id(WORKFLOW_ID)
                        .one(&fixture.db.conn)
                        .await
                        .unwrap()
                        .unwrap()
                        .graph_revision,
                    before_graph_revision
                );
                assert_eq!(fixture.run().await, before_run);
            }
        }

        #[tokio::test]
        async fn listener_report_status_and_mcp_render_share_the_durable_completion_projection() {
            let fixture = completion_tool_fixture().await;
            let run = fixture.run().await;
            let parent_conversation_id = run.parent_conversation_id;
            let mut run: delegation_task_run::ActiveModel = run.into();
            run.status = Set(DelegationRunStatus::Completed);
            run.finished_at = Set(Some(Utc::now()));
            run.completion_state = Set(Some(CompletionState::NeedsDecision));
            run.update(&fixture.db.conn).await.unwrap();
            let binding = delegation_workflow_run_binding::Entity::find_by_id(TASK_ID)
                .one(&fixture.db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut binding: delegation_workflow_run_binding::ActiveModel = binding.into();
            binding.evidence_scope_digest = Set(Some(format!("sha256:{}", "e".repeat(64))));
            binding.update(&fixture.db.conn).await.unwrap();
            delegation_attention_request::ActiveModel {
                request_id: Set("listener-projection-attention".into()),
                task_id: Set(TASK_ID.into()),
                parent_conversation_id: Set(parent_conversation_id),
                child_conversation_id: Set(None),
                child_tool_call_id: Set(None),
                status: Set("open".into()),
                message: Set("Choose the reviewer outcome.".into()),
                reply: Set(None),
                resolution_code: Set(None),
                created_at: Set(Utc::now()),
                resolved_at: Set(None),
                kind: Set(delegation_attention_request::AttentionKind::CompletionDecision),
                latest_run_id: Set(Some(TASK_ID.into())),
                node_id: Set(Some(NODE_ID.into())),
                payload_json: Set(Some(
                    serde_json::json!({
                        "version": 1,
                        "reason_code": "completion_intent_missing",
                        "role": "reviewer",
                        "legal_outcomes": [
                            "approve",
                            "approve_with_minors",
                            "request_changes",
                            "block"
                        ],
                        "bounded_candidates": [],
                        "diagnostics": []
                    })
                    .to_string(),
                )),
                resolution_json: Set(None),
                captured_scope_digest: Set(Some(format!("sha256:{}", "e".repeat(64)))),
            }
            .insert(&fixture.db.conn)
            .await
            .unwrap();

            let expected = serde_json::to_value(
                load_completion_projection(&fixture.db.conn, TASK_ID)
                    .await
                    .unwrap()
                    .unwrap(),
            )
            .unwrap();
            let report = DelegationTaskReport {
                task_id: Some(TASK_ID.into()),
                continued_from_task_id: None,
                reused_session: None,
                status: TaskStatus::Completed,
                child_conversation_id: None,
                agent_type: None,
                text: Some("done".into()),
                error_code: None,
                message: None,
                duration_ms: Some(1),
                observation: None,
                last_agent_activity_at: None,
                stalled_since: None,
                recovery: None,
                blocked_on: None,
                assistant_id: None,
                assistant_name: None,
                progress: None,
                bot: None,
            };

            let report_response = fixture
                .listener
                .report_response(report.clone())
                .await
                .unwrap();
            assert_eq!(report_response.outcome["completion"], expected);

            let status_response = fixture
                .listener
                .status_response(DelegationStatusBatch::legacy(vec![report]))
                .await
                .unwrap();
            assert_eq!(status_response.outcome["tasks"][0]["completion"], expected);

            let rendered =
                crate::acp::delegation::companion::render_status_result(&status_response.outcome);
            assert_eq!(
                rendered["structuredContent"]["tasks"][0]["completion"],
                expected
            );
        }

        #[tokio::test]
        async fn listener_report_status_and_mcp_share_completion_projection_corruption() {
            let fixture = completion_tool_fixture().await;
            let run = fixture.run().await;
            let mut run: delegation_task_run::ActiveModel = run.into();
            run.status = Set(DelegationRunStatus::Completed);
            run.finished_at = Set(Some(Utc::now()));
            run.completion_state = Set(Some(CompletionState::NeedsDecision));
            run.update(&fixture.db.conn).await.unwrap();

            let binding = delegation_workflow_run_binding::Entity::find_by_id(TASK_ID)
                .one(&fixture.db.conn)
                .await
                .unwrap()
                .unwrap();
            let mut binding: delegation_workflow_run_binding::ActiveModel = binding.into();
            binding.evidence_scope_digest = Set(Some(format!("sha256:{}", "e".repeat(64))));
            binding.update(&fixture.db.conn).await.unwrap();

            delegation_attention_request::ActiveModel {
                request_id: Set("listener-corrupt-projection".into()),
                task_id: Set(TASK_ID.into()),
                parent_conversation_id: Set(fixture.run().await.parent_conversation_id),
                child_conversation_id: Set(None),
                child_tool_call_id: Set(None),
                status: Set("open".into()),
                message: Set("Choose the reviewer outcome.".into()),
                reply: Set(None),
                resolution_code: Set(None),
                created_at: Set(Utc::now()),
                resolved_at: Set(None),
                kind: Set(delegation_attention_request::AttentionKind::CompletionDecision),
                latest_run_id: Set(Some(TASK_ID.into())),
                node_id: Set(Some(NODE_ID.into())),
                payload_json: Set(Some("{not-json".into())),
                resolution_json: Set(None),
                captured_scope_digest: Set(Some(format!("sha256:{}", "e".repeat(64)))),
            }
            .insert(&fixture.db.conn)
            .await
            .unwrap();

            let report = DelegationTaskReport {
                task_id: Some(TASK_ID.into()),
                continued_from_task_id: None,
                reused_session: None,
                status: TaskStatus::Completed,
                child_conversation_id: None,
                agent_type: None,
                text: Some("done".into()),
                error_code: None,
                message: None,
                duration_ms: Some(1),
                observation: None,
                last_agent_activity_at: None,
                stalled_since: None,
                recovery: None,
                blocked_on: None,
                assistant_id: None,
                assistant_name: None,
                progress: None,
                bot: None,
            };

            let report_response = fixture
                .listener
                .report_response(report.clone())
                .await
                .unwrap();
            let status_response = fixture
                .listener
                .status_response(DelegationStatusBatch::legacy(vec![report]))
                .await
                .unwrap();
            let report_rendered =
                crate::acp::delegation::companion::render_task_report(&report_response.outcome);
            let rendered =
                crate::acp::delegation::companion::render_status_result(&status_response.outcome);

            for projected in [
                &report_response.outcome,
                &status_response.outcome["tasks"][0],
                &report_rendered["structuredContent"],
                &rendered["structuredContent"]["tasks"][0],
            ] {
                assert_eq!(projected["status"], "failed");
                assert_eq!(projected["error_code"], "completion_terminal_state_invalid");
                assert!(projected["message"]
                    .as_str()
                    .unwrap()
                    .contains("typed completion attention is corrupt"));
                assert!(projected.get("completion").is_none());
            }
            assert_eq!(report_rendered["isError"], true);
            assert_eq!(rendered["isError"], true);
        }

        #[tokio::test]
        async fn complete_work_rejects_over_byte_payload_without_superseding() {
            let fixture = completion_tool_fixture().await;
            let first = accepted(
                fixture
                    .complete(fixture.v2_child_token(), "call-1", approve())
                    .await,
            );

            let invalid = fixture
                .complete(
                    fixture.v2_child_token(),
                    "call-2",
                    CompleteWorkRequest {
                        outcome: CompletionOutcome::RequestChanges,
                        summary: Some("界".repeat(1366)),
                        report_file: None,
                    },
                )
                .await;
            assert_eq!(response_code(&invalid), Some("invalid_arguments"));

            let latest = fixture.latest_tool_intent().await;
            assert_eq!(latest.intent_id, first.intent_id);
            assert_eq!(latest.accepted_ordinal, 1);
            assert_eq!(latest.outcome, CompletionOutcome::Approve.as_str());
        }

        #[tokio::test]
        async fn complete_work_concurrent_redelivery_is_idempotent() {
            let dir = tempfile::tempdir().unwrap();
            let fixture = completion_tool_fixture_with_db(Arc::new(
                crate::db::init_database(dir.path(), "completion-concurrency-test")
                    .await
                    .unwrap(),
            ))
            .await;
            let control = Arc::new(CompleteWorkTestControl::snapshot_race(5));
            let request = approve();
            let responses = futures_util::future::join_all((0..5).map(|_| {
                accept_complete_work_txn_with_test_control(
                    fixture.db.as_ref(),
                    TASK_ID,
                    CHILD_CONNECTION_ID,
                    "same-call",
                    &request,
                    Arc::clone(&control),
                )
            }))
            .await;

            let accepted: Vec<AcceptedToolIntent> =
                responses.into_iter().map(Result::unwrap).collect();
            assert!(accepted
                .iter()
                .all(|intent| intent.intent_id == accepted[0].intent_id));
            assert!(accepted.iter().all(|intent| intent.accepted_ordinal == 1));
            assert!(
                control.retries() > 0,
                "the synchronized stale-snapshot race must exercise retry"
            );
        }

        #[tokio::test]
        async fn complete_work_concurrent_distinct_calls_receive_contiguous_ordinals() {
            let dir = tempfile::tempdir().unwrap();
            let fixture = completion_tool_fixture_with_db(Arc::new(
                crate::db::init_database(dir.path(), "completion-concurrency-test")
                    .await
                    .unwrap(),
            ))
            .await;
            let call_ids: Vec<String> = (0..5).map(|index| format!("call-{index}")).collect();
            let control = Arc::new(CompleteWorkTestControl::snapshot_race(5));
            let request = approve();
            let responses = futures_util::future::join_all(call_ids.iter().map(|call_id| {
                accept_complete_work_txn_with_test_control(
                    fixture.db.as_ref(),
                    TASK_ID,
                    CHILD_CONNECTION_ID,
                    call_id,
                    &request,
                    Arc::clone(&control),
                )
            }))
            .await;

            let mut ordinals: Vec<i64> = responses
                .into_iter()
                .map(Result::unwrap)
                .map(|intent| intent.accepted_ordinal)
                .collect();
            ordinals.sort_unstable();
            assert_eq!(ordinals, (1..=5).collect::<Vec<_>>());
            assert!(
                control.retries() > 0,
                "the synchronized ordinal race must exercise retry"
            );
        }

        #[tokio::test]
        async fn complete_work_rolls_back_each_retry_and_exhausts_at_the_bound() {
            let fixture = completion_tool_fixture().await;
            let control = Arc::new(CompleteWorkTestControl::transient_body_failures(usize::MAX));

            let error = accept_complete_work_txn_with_test_control(
                fixture.db.as_ref(),
                TASK_ID,
                CHILD_CONNECTION_ID,
                "retry-exhaustion",
                &approve(),
                Arc::clone(&control),
            )
            .await
            .unwrap_err();

            assert!(matches!(error, CompleteWorkError::Persistence(_)));
            assert_eq!(control.attempts(), 10);
            assert_eq!(control.rollbacks(), 10);
            assert_eq!(control.retries(), 9);
            assert!(delegation_completion_tool_intent::Entity::find()
                .one(&fixture.db.conn)
                .await
                .unwrap()
                .is_none());
        }

        #[tokio::test]
        async fn complete_work_commit_failure_rolls_back_without_retry() {
            let fixture = completion_tool_fixture().await;
            let control = Arc::new(CompleteWorkTestControl::commit_failures(1));

            let error = accept_complete_work_txn_with_test_control(
                fixture.db.as_ref(),
                TASK_ID,
                CHILD_CONNECTION_ID,
                "commit-failure",
                &approve(),
                Arc::clone(&control),
            )
            .await
            .unwrap_err();

            assert!(matches!(error, CompleteWorkError::Persistence(_)));
            assert_eq!(control.attempts(), 1);
            assert_eq!(control.rollbacks(), 1);
            assert_eq!(control.retries(), 0);
            assert!(delegation_completion_tool_intent::Entity::find()
                .one(&fixture.db.conn)
                .await
                .unwrap()
                .is_none());
        }

        #[tokio::test]
        async fn complete_work_dangling_committed_binding_fails_closed() {
            let fixture = completion_tool_fixture().await;
            fixture
                .db
                .conn
                .execute_unprepared("PRAGMA foreign_keys=OFF")
                .await
                .unwrap();
            delegation_workflow::Entity::delete_by_id(WORKFLOW_ID)
                .exec(&fixture.db.conn)
                .await
                .unwrap();

            let error = load_workflow_child_mcp_binding(&fixture.db, TASK_ID)
                .await
                .unwrap_err();
            assert!(matches!(
                error,
                TaskStoreError::WorkflowAdmission { ref code, .. }
                    if code == "unsupported_completion_protocol"
            ));
            fixture
                .db
                .conn
                .execute_unprepared("PRAGMA foreign_keys=ON")
                .await
                .unwrap();
        }
    }

    #[tokio::test]
    async fn child_publish_workflow_returns_retired_after_token_authentication() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register("child-wf".into(), child_workflow_token_entry("child-conn"))
            .await;
        let listener = make_listener(broker, tokens, Some(42));
        let outcome = listener
            .process_publish_workflow(BrokerPublishWorkflowRequest {
                token: "child-wf".into(),
                document: serde_json::json!({
                    "schema_version": 1,
                    "workflow_kind": "brainstorm_to_delivery",
                    "publication_token": "tok",
                    "workflow_state": "skeleton",
                    "phases": [],
                    "nodes": [],
                    "edges": [],
                    "gates": [],
                }),
            })
            .await;
        assert_eq!(
            outcome["error"]["code"], "workflow_v2_retired",
            "authenticated stale child publication must retire before role gating: {outcome}"
        );
    }

    #[tokio::test]
    async fn register_simple_workflow_is_token_bound_idempotent_and_refreshes_after_commit() {
        use crate::acp::delegation::run_store::RunStore;
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
        use crate::web::event_bridge::WebEventBroadcaster;

        let db = Arc::new(fresh_in_memory_db().await);
        let folder = seed_folder(&db, "/tmp/simple-registration-listener").await;
        let parent = seed_conversation(&db, folder, AgentType::Codex).await;
        let runs = Arc::new(RunStore::new(Arc::clone(&db)));
        let broker = Arc::new(
            DelegationBroker::new(
                Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_run_store(runs),
        );
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register("simple-root".into(), root_token_entry("simple-conn"))
            .await;
        tokens
            .register("simple-child".into(), child_token_entry("simple-conn"))
            .await;
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut events = broadcaster.subscribe();
        let listener = DelegationListener::new_with_workflow_emitter(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(Some(parent))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared(),
            EventEmitter::test_web_only(broadcaster),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        );

        let created = listener
            .process_register_simple_workflow(BrokerRegisterSimpleWorkflowRequest {
                token: "simple-root".into(),
                plan_rel_path: "./docs//plan.md".into(),
                design_rel_path: Some(Some("./docs//design.md".into())),
                progress_rel_path: None,
            })
            .await;
        assert_eq!(created["registration_mode"], "created");
        assert_eq!(created["plan_rel_path"], "docs/plan.md");
        assert_eq!(created["design_rel_path"], "docs/design.md");
        assert_eq!(
            created["progress_rel_path"],
            format!(".superpowers/sdd/{parent}/progress.md")
        );
        assert_eq!(created["idempotent_replay"], false);
        let event = events.try_recv().expect("refresh after committed create");
        assert_eq!(event.channel, "workflow_graph://compatibility_nudge");
        assert_eq!(event.payload["parent_conversation_id"], parent);

        let replay = listener
            .process_register_simple_workflow(BrokerRegisterSimpleWorkflowRequest {
                token: "simple-root".into(),
                plan_rel_path: "docs/plan.md".into(),
                design_rel_path: None,
                progress_rel_path: None,
            })
            .await;
        assert_eq!(replay["registration_mode"], "unchanged");
        assert_eq!(replay["idempotent_replay"], true);
        assert_eq!(replay["design_rel_path"], "docs/design.md");
        assert!(events.try_recv().is_err(), "replay must not emit a refresh");

        let updated = listener
            .process_register_simple_workflow(BrokerRegisterSimpleWorkflowRequest {
                token: "simple-root".into(),
                plan_rel_path: "docs/plan.md".into(),
                design_rel_path: Some(None),
                progress_rel_path: Some("state/progress.md".into()),
            })
            .await;
        assert_eq!(updated["registration_mode"], "updated");
        assert_eq!(updated["progress_rel_path"], "state/progress.md");
        assert!(updated["design_rel_path"].is_null());
        events.try_recv().expect("refresh after committed update");

        for (token, code) in [("missing", "invalid_token"), ("simple-child", "root_only")] {
            let denied = listener
                .process_register_simple_workflow(BrokerRegisterSimpleWorkflowRequest {
                    token: token.into(),
                    plan_rel_path: "docs/other.md".into(),
                    design_rel_path: None,
                    progress_rel_path: None,
                })
                .await;
            assert_eq!(denied["error"]["code"], code);
        }
        let invalid = listener
            .process_register_simple_workflow(BrokerRegisterSimpleWorkflowRequest {
                token: "simple-root".into(),
                plan_rel_path: "../outside.md".into(),
                design_rel_path: None,
                progress_rel_path: None,
            })
            .await;
        assert_eq!(invalid["error"]["code"], "workflow_invalid_path");
        assert!(
            events.try_recv().is_err(),
            "failed writes must not emit refresh"
        );
    }

    #[tokio::test]
    async fn manifest_publication_is_retired_before_payload_parsing_with_header() {
        use crate::acp::delegation::run_store::RunStore;
        use crate::db::entities::{delegation_workflow_manifest_revision, simple_workflow};
        use crate::db::test_helpers::{
            complete_historical_completion_protocol_migrations,
            historical_completion_protocol_db_before_v2_only, seed_conversation, seed_folder,
        };
        use sea_orm::{ActiveModelTrait, PaginatorTrait, Set};

        let db = Arc::new(historical_completion_protocol_db_before_v2_only().await);
        let folder = seed_folder(&db, "/tmp/workflow-v2-listener-selection-guard").await;
        let parent = seed_conversation(&db, folder, AgentType::Codex).await;
        let document: ManifestDocument = serde_json::from_value(json!({
            "schema_version": 2,
            "workflow_kind": "brainstorm_to_delivery",
            "publication_token": "listener-selection-guard",
            "workflow_state": "skeleton",
            "plan_target_rel_path": "docs/superpowers/plans/selection-guard.md",
            "risk_policy_version": "b2d_task_risk_v1",
            "phases": [
                {"id": "design", "kind": "design"},
                {"id": "plan", "kind": "plan"}
            ],
            "nodes": [{
                "id": "plan-author",
                "kind": "work_unit",
                "phase_id": "plan",
                "role": "author",
                "agent_type": "codex",
                "profile_id": "selection-canary",
                "work_unit_key": "plan|docs/superpowers/plans/selection-guard.md|author|codex|selection-canary",
                "deps": [],
                "required": true
            }],
            "edges": [],
            "gates": [],
            "task_policies": []
        }))
        .unwrap();
        let published = publish_workflow_manifest_fixture(
            &db,
            &EventEmitter::Noop,
            parent,
            PublishWorkflowRequest {
                document: document.clone(),
            },
        )
        .await
        .unwrap();
        let source = delegation_workflow::Entity::find_by_id(&published.workflow_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        let mut source: delegation_workflow::ActiveModel = source.into();
        source.completion_protocol_version = Set(1);
        source.completion_protocol_mode = Set(delegation_workflow::CompletionProtocolMode::V1);
        source.update(&db.conn).await.unwrap();
        complete_historical_completion_protocol_migrations(&db).await;

        let runs = Arc::new(RunStore::new(Arc::clone(&db)));
        let broker = Arc::new(
            DelegationBroker::new(
                Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_run_store(runs),
        );
        let tokens = Arc::new(TokenRegistry::default());
        for (token, workflow_v2) in [
            ("workflow-selection-stale", false),
            ("workflow-selection-current", true),
        ] {
            tokens
                .register(
                    token.into(),
                    TokenEntry {
                        parent_connection_id: "parent-selection-guard".into(),
                        working_dir: PathBuf::from("/tmp"),
                        coordination_v1: false,
                        delegation_continuation_v1: false,
                        role: CompanionRole::Root,
                        workflow_v2,
                        completion_v2: false,
                        bound_task_id: None,

                        agent_hosts_tools: false,
                    },
                )
                .await;
        }
        let listener = DelegationListener::new_with_workflow_emitter(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(Some(parent))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared(),
            EventEmitter::Noop,
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        );

        let header_count = delegation_workflow::Entity::find()
            .count(&db.conn)
            .await
            .unwrap();
        let revision_count = delegation_workflow_manifest_revision::Entity::find()
            .count(&db.conn)
            .await
            .unwrap();
        for token in ["workflow-selection-stale", "workflow-selection-current"] {
            let outcome = listener
                .process_publish_workflow(BrokerPublishWorkflowRequest {
                    token: token.into(),
                    document: json!({"malformed": ["must", "not", "parse"]}),
                })
                .await;

            assert_eq!(
                outcome["error"]["code"], "workflow_v2_retired",
                "publication retirement must precede persisted protocol selection: {outcome}"
            );
            assert_eq!(
                outcome["error"]["message"],
                "This workflow is archived and read-only. Create a new conversation and use a new Design."
            );
            assert_eq!(outcome["error"]["source_conversation_id"], parent);
            assert_eq!(outcome["error"]["successor_conversation_id"], Value::Null);
            assert_eq!(outcome["error"]["can_create_simple_successor"], false);
            assert_eq!(
                delegation_workflow::Entity::find()
                    .count(&db.conn)
                    .await
                    .unwrap(),
                header_count
            );
            assert_eq!(
                delegation_workflow_manifest_revision::Entity::find()
                    .count(&db.conn)
                    .await
                    .unwrap(),
                revision_count
            );
        }
        let workflows = delegation_workflow::Entity::find()
            .all(&db.conn)
            .await
            .unwrap();
        assert_eq!(workflows.len(), 1);
        assert_eq!(workflows[0].workflow_id, published.workflow_id);
        assert_eq!(workflows[0].completion_protocol_version, 1);
        assert_eq!(workflows[0].active_manifest_revision, 1);
        assert!(workflows[0].legacy_source_workflow_id.is_none());

        let recovery = listener
            .process_recover_workflow(BrokerRecoverWorkflowRequest {
                token: "workflow-selection-current".into(),
                workflow_id: published.workflow_id.clone(),
                recovery_authorization_id: "must-not-be-consumed".into(),
                expected_manifest_revision: 1,
                correlation_id: "listener-recover-guard".into(),
            })
            .await;
        assert_eq!(
            recovery["error"]["code"], "legacy_completion_protocol_read_only",
            "MCP recovery must reach the fixed-v2 store guard directly: {recovery}"
        );
        assert_eq!(
            delegation_workflow::Entity::find()
                .all(&db.conn)
                .await
                .unwrap()
                .len(),
            1,
            "MCP recovery must not create a successor workflow"
        );

        let state = listener
            .process_get_workflow_state(BrokerGetWorkflowStateRequest {
                token: "workflow-selection-current".into(),
                workflow_id: Some(published.workflow_id.clone()),
            })
            .await;
        assert!(
            state.get("error").is_none(),
            "historical read failed: {state}"
        );
        assert_eq!(state["completion_protocol"]["version"], 1);
        assert_eq!(state["completion_protocol"]["mode"], "v1");

        let now = Utc::now();
        simple_workflow::ActiveModel {
            parent_conversation_id: Set(parent),
            plan_rel_path: Set("docs/conflicting-simple-plan.md".into()),
            design_rel_path: Set(None),
            progress_rel_path: Set(".superpowers/sdd/conflict/progress.md".into()),
            created_at: Set(now),
            updated_at: Set(now),
        }
        .insert(&db.conn)
        .await
        .unwrap();
        let simple_count = simple_workflow::Entity::find()
            .count(&db.conn)
            .await
            .unwrap();
        for token in ["workflow-selection-stale", "workflow-selection-current"] {
            let corrupt = listener
                .process_publish_workflow(BrokerPublishWorkflowRequest {
                    token: token.into(),
                    document: json!({"malformed": ["must", "not", "parse"]}),
                })
                .await;
            assert_eq!(corrupt["error"]["code"], "workflow_identity_corrupt");
            assert_eq!(
                delegation_workflow::Entity::find()
                    .count(&db.conn)
                    .await
                    .unwrap(),
                header_count
            );
            assert_eq!(
                delegation_workflow_manifest_revision::Entity::find()
                    .count(&db.conn)
                    .await
                    .unwrap(),
                revision_count
            );
            assert_eq!(
                simple_workflow::Entity::find()
                    .count(&db.conn)
                    .await
                    .unwrap(),
                simple_count
            );
        }
    }

    #[tokio::test]
    async fn manifest_publication_is_retired_for_stale_features_without_writes() {
        use crate::acp::delegation::run_store::RunStore;
        use crate::db::entities::{delegation_workflow, delegation_workflow_manifest_revision};
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
        use sea_orm::PaginatorTrait;

        let db = Arc::new(fresh_in_memory_db().await);
        let folder = seed_folder(&db, "/tmp/retired-publication-order").await;
        let parent = seed_conversation(&db, folder, AgentType::Codex).await;
        let runs = Arc::new(RunStore::new(Arc::clone(&db)));
        let broker = Arc::new(
            DelegationBroker::new(
                Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_run_store(runs),
        );
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register("stale-no-feature".into(), root_token_entry("parent"))
            .await;
        tokens
            .register(
                "current-feature".into(),
                TokenEntry {
                    workflow_v2: true,
                    ..root_token_entry("parent")
                },
            )
            .await;
        let listener = DelegationListener::new_with_workflow_emitter(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(Some(parent))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            crate::acp::delegation::wait_cancel::WaitCancelRegistry::new_shared(),
            EventEmitter::Noop,
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        );

        for token in ["stale-no-feature", "current-feature"] {
            let outcome = listener
                .process_publish_workflow(BrokerPublishWorkflowRequest {
                    token: token.into(),
                    document: json!({"malformed": ["not", "a", "manifest"]}),
                })
                .await;
            assert_eq!(outcome["error"]["code"], "workflow_v2_retired");
            assert_eq!(
                outcome["error"]["message"],
                "This workflow is archived and read-only. Create a new conversation and use a new Design."
            );
            assert_eq!(outcome["error"]["source_conversation_id"], parent);
            assert_eq!(
                delegation_workflow::Entity::find()
                    .count(&db.conn)
                    .await
                    .unwrap(),
                0
            );
            assert_eq!(
                delegation_workflow_manifest_revision::Entity::find()
                    .count(&db.conn)
                    .await
                    .unwrap(),
                0
            );
        }
    }

    #[tokio::test]
    async fn workflow_feature_disabled_token_is_rejected() {
        let broker = make_broker(Arc::new(MockSpawner::new())).await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register("root-no-wf".into(), root_token_entry("parent"))
            .await;
        let listener = make_listener(broker, tokens, Some(42));
        let outcome = listener
            .process_get_workflow_state(BrokerGetWorkflowStateRequest {
                token: "root-no-wf".into(),
                workflow_id: None,
            })
            .await;
        assert_eq!(outcome["error"]["code"], "feature_disabled");
    }

    #[tokio::test]
    async fn workflow_manifest_v2_framed_direct_call_retires_publication_and_preserves_reads() {
        use crate::acp::delegation::companion::{
            dispatch_line, CompanionContext, CompanionFeatures, InflightCalls, LineAction,
        };
        use crate::acp::delegation::run_store::RunStore;
        use crate::db::entities::delegation_workflow_manifest_revision;
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
        use sea_orm::PaginatorTrait;

        let db = Arc::new(fresh_in_memory_db().await);
        let folder = seed_folder(&db, "/tmp/workflow-v2-listener").await;
        let parent = seed_conversation(&db, folder, AgentType::Codex).await;
        let runs = Arc::new(RunStore::new(Arc::clone(&db)));
        let broker = Arc::new(
            DelegationBroker::new(
                Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_run_store(runs),
        );
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "workflow-v2-token".into(),
                TokenEntry {
                    parent_connection_id: "parent-v2".into(),
                    working_dir: test_working_dir(),
                    coordination_v1: false,
                    delegation_continuation_v1: false,
                    role: CompanionRole::Root,
                    workflow_v2: true,
                    completion_v2: false,
                    bound_task_id: None,

                    agent_hosts_tools: false,
                },
            )
            .await;
        let listener = make_listener(broker, tokens, Some(parent));
        #[cfg(windows)]
        let socket_path = PathBuf::from(format!(
            r"\\.\pipe\codeg-workflow-v2-test-{}",
            uuid::Uuid::new_v4()
        ));
        // AF_UNIX sun_path is typically 104–108 bytes. macOS TMPDIR is often
        // long enough that `temp_dir()/codeg-workflow-v2-test-{uuid}.sock`
        // exceeds SUN_LEN and bind fails with InvalidInput, leaving the
        // readiness loop spinning forever. Keep a short absolute path under
        // /tmp (same approach as completion_protocol_v2 fixtures).
        #[cfg(unix)]
        let socket_path = PathBuf::from(format!(
            "/tmp/cg-wv2-{}.sock",
            &uuid::Uuid::new_v4().simple().to_string()[..16]
        ));
        let listener_task = tokio::spawn(Arc::clone(&listener).run(socket_path.clone()));
        #[cfg(unix)]
        {
            let ready = tokio::time::timeout(std::time::Duration::from_secs(5), async {
                while !socket_path.try_exists().expect("check listener socket") {
                    tokio::task::yield_now().await;
                }
            })
            .await;
            assert!(
                ready.is_ok(),
                "listener socket never appeared at {} (likely AF_UNIX path bind failure)",
                socket_path.display()
            );
        }

        let companion = CompanionContext {
            parent_connection_id: "parent-v2".into(),
            socket_path: socket_path.to_string_lossy().into_owned(),
            token: "workflow-v2-token".into(),
            features: CompanionFeatures {
                delegation: false,
                coordination_v1: false,
                feedback: false,
                ask: false,
                sessions: false,
                compact_catalog: false,
                workflow_v2: true,
                completion_v2: false,
                tasks: false,
                automations: false,
                taskboard: false,
                browser: false,
                browser_eval: false,
                computer: false,
                computer_launch: false,
                computer_clipboard: false,
                result: false,
                personal_agent: false,
            },
            role: CompanionRole::Root,
            can_spawn_child: true,
            connection_incarnation_id: "test-incarnation".into(),
            disabled_agents: Vec::new(),
            assistant_support: Default::default(),
            custom_agents: Vec::new(),
            result_schema: Default::default(),
        };
        let inflight = Arc::new(InflightCalls::new());

        async fn call_companion_workflow(
            context: &CompanionContext,
            inflight: Arc<InflightCalls>,
            id: u64,
            name: &str,
            arguments: Value,
        ) -> Value {
            let line = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": { "name": name, "arguments": arguments }
            })
            .to_string();
            let LineAction::Spawn(call) = dispatch_line(context, inflight, &line).await else {
                panic!("workflow call must cross the companion transport")
            };
            call.future
                .await
                .response
                .expect("workflow response")
                .result
                .expect("workflow result")
        }

        let manifest = json!({
            "schema_version": 2,
            "workflow_kind": "brainstorm_to_delivery",
            "publication_token": "listener-v2-plan",
            "workflow_state": "estimated",
            "plan_target_rel_path": "docs/superpowers/plans/p.md",
            "risk_policy_version": "b2d_task_risk_v1",
            "plan": {
                "rel_path": "docs/superpowers/plans/p.md",
                "digest": "sha256:plan"
            },
            "phases": [{"id": "plan"}, {"id": "tasks"}],
            "nodes": [
                {
                    "id": "plan-author",
                    "kind": "work_unit",
                    "phase_id": "plan",
                    "role": "author",
                    "agent_type": "codex",
                    "work_unit_key": "plan|docs/superpowers/plans/p.md|author|codex|none",
                    "deps": []
                },
                {
                    "id": "plan-reviewer-codex",
                    "kind": "work_unit",
                    "phase_id": "plan",
                    "role": "reviewer",
                    "agent_type": "codex",
                    "work_unit_key": "plan|docs/superpowers/plans/p.md|reviewer|codex|none",
                    "deps": ["plan-author"]
                },
                {
                    "id": "plan-reviewer-grok",
                    "kind": "work_unit",
                    "phase_id": "plan",
                    "role": "reviewer",
                    "agent_type": "grok",
                    "work_unit_key": "plan|docs/superpowers/plans/p.md|reviewer|grok|none",
                    "deps": ["plan-author"]
                },
                {
                    "id": "task-1-implementer",
                    "kind": "work_unit",
                    "phase_id": "tasks",
                    "role": "implementer",
                    "agent_type": "codex",
                    "task_index": 1,
                    "work_unit_key": "task|1|implementer|codex|none",
                    "deps": []
                },
                {
                    "id": "task-1-reviewer-codex",
                    "kind": "work_unit",
                    "phase_id": "tasks",
                    "role": "reviewer",
                    "agent_type": "codex",
                    "task_index": 1,
                    "work_unit_key": "task|1|reviewer|codex|none",
                    "deps": ["task-1-implementer"]
                },
                {
                    "id": "task-1-reviewer-grok",
                    "kind": "work_unit",
                    "phase_id": "tasks",
                    "role": "reviewer",
                    "agent_type": "grok",
                    "task_index": 1,
                    "work_unit_key": "task|1|reviewer|grok|none",
                    "deps": ["task-1-implementer"]
                }
            ],
            "edges": [],
            "gates": [{
                "id": "plan-gate",
                "gate_kind": "plan",
                "reviewer_cohort_node_ids": [
                    "plan-reviewer-codex",
                    "plan-reviewer-grok"
                ],
                "required_reviewer_node_ids": ["plan-reviewer-codex"],
                "resolution_mode": "parent_adjudication"
            }],
            "task_policies": [{
                "task_index": 1,
                "risk": {
                    "level": "high",
                    "hard_triggers": [{
                        "kind": "public_compatibility",
                        "evidence": ["serialized workflow protocol"]
                    }],
                    "soft_signals": [],
                    "score": 0,
                    "reason": "public compatibility freezes high risk"
                },
                "route": {
                    "implementer_node_id": "task-1-implementer",
                    "reviewer_node_ids": [
                        "task-1-reviewer-codex",
                        "task-1-reviewer-grok"
                    ]
                }
            }]
        });

        let historical_document: ManifestDocument =
            serde_json::from_value(manifest.clone()).unwrap();
        let published = publish_workflow_manifest_fixture(
            &db,
            &EventEmitter::Noop,
            parent,
            PublishWorkflowRequest {
                document: historical_document,
            },
        )
        .await
        .unwrap();
        let revision_count = delegation_workflow_manifest_revision::Entity::find()
            .count(&db.conn)
            .await
            .unwrap();
        let publish_result = call_companion_workflow(
            &companion,
            Arc::clone(&inflight),
            1,
            "publish_workflow_manifest",
            manifest.clone(),
        )
        .await;
        assert_eq!(publish_result["isError"], true);
        assert_eq!(
            publish_result["structuredContent"]["error"]["code"],
            "workflow_v2_retired"
        );
        assert_eq!(
            delegation_workflow_manifest_revision::Entity::find()
                .count(&db.conn)
                .await
                .unwrap(),
            revision_count
        );
        let workflow_id = published.workflow_id;
        let header = delegation_workflow::Entity::find_by_id(&workflow_id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(header.completion_protocol_version, 2);
        assert_eq!(
            header.completion_protocol_mode,
            delegation_workflow::CompletionProtocolMode::V2Enforce
        );

        let outcome = listener
            .process_get_workflow_state(BrokerGetWorkflowStateRequest {
                token: "workflow-v2-token".into(),
                workflow_id: Some(workflow_id.clone()),
            })
            .await;
        assert_eq!(outcome["detail"], "index");
        assert!(outcome.get("_codeg_omission_state").is_some());
        assert!(outcome
            .pointer("/latest_plan_review/findings/0/summary")
            .is_none());

        let not_found = listener
            .process_get_workflow_state(BrokerGetWorkflowStateRequest {
                token: "workflow-v2-token".into(),
                workflow_id: Some("missing-workflow".into()),
            })
            .await;
        assert_eq!(not_found["error"]["code"], "not_found");

        let foreign_folder = seed_folder(&db, "/tmp/workflow-v2-listener-foreign").await;
        let foreign_parent = seed_conversation(&db, foreign_folder, AgentType::Codex).await;
        let mut foreign_document: ManifestDocument =
            serde_json::from_value(manifest.clone()).unwrap();
        foreign_document.publication_token = "listener-v2-foreign".into();
        let foreign = publish_workflow_manifest_fixture(
            &db,
            &EventEmitter::Noop,
            foreign_parent,
            PublishWorkflowRequest {
                document: foreign_document,
            },
        )
        .await
        .unwrap();
        let revision_count = delegation_workflow_manifest_revision::Entity::find()
            .count(&db.conn)
            .await
            .unwrap();
        let cross_parent = listener
            .process_get_workflow_state(BrokerGetWorkflowStateRequest {
                token: "workflow-v2-token".into(),
                workflow_id: Some(foreign.workflow_id),
            })
            .await;
        assert_eq!(cross_parent["error"]["code"], "cross_parent");

        let mut v1 = manifest;
        v1["schema_version"] = json!(1);
        v1["publication_token"] = json!("listener-v1-rejected");
        let v1_line = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "name": "publish_workflow_manifest",
                "arguments": v1
            }
        })
        .to_string();
        let LineAction::Respond(v1_result) =
            dispatch_line(&companion, Arc::clone(&inflight), &v1_line).await
        else {
            panic!("v1 schema_version must fail before transport")
        };
        let v1_error = v1_result.error.expect("v1 schema error");
        assert_eq!(v1_error.code, -32602);
        assert!(v1_error.message.contains("schema_version"));

        let reduced = call_companion_workflow(
            &companion,
            Arc::clone(&inflight),
            3,
            "settle_workflow_gate",
            json!({
                "workflow_id": workflow_id,
                "gate_id": "plan-gate",
                "expected_graph_revision": 1,
                "expected_review_round": 1,
                "expected_outcome": "changes_requested",
                "summary": "derive evidence from platform state"
            }),
        )
        .await;
        assert_eq!(
            reduced["structuredContent"]["error"]["code"],
            "workflow_v2_retired"
        );
        assert_eq!(
            delegation_workflow_manifest_revision::Entity::find()
                .count(&db.conn)
                .await
                .unwrap(),
            revision_count
        );

        let legacy_line = json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "settle_workflow_gate",
                "arguments": {
                    "workflow_id": workflow_id,
                    "manifest_revision": 1,
                    "gate_id": "plan-gate",
                    "expected_graph_revision": 1,
                    "summary": "framed contradictory Plan evidence"
                }
            }
        })
        .to_string();
        let LineAction::Respond(legacy_result) =
            dispatch_line(&companion, inflight, &legacy_line).await
        else {
            panic!("legacy settlement fields must fail before transport")
        };
        let legacy_error = legacy_result.error.expect("legacy settlement error");
        assert_eq!(legacy_error.code, -32602);
        assert!(legacy_error.message.contains("manifest_revision"));
        listener_task.abort();
        let _ = listener_task.await;
        #[cfg(unix)]
        let _ = tokio::fs::remove_file(socket_path).await;
    }

    async fn decision_fixture() -> (
        Arc<DelegationListener>,
        Arc<DelegationBroker>,
        Arc<MemoryDelegationAttentionStore>,
        String,
    ) {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(accepted(22, Utc::now()))).await;
        let task_store = Arc::new(MockTaskStore::accept_any_running(22));
        let attention = Arc::new(MemoryDelegationAttentionStore::new());
        let broker = Arc::new(
            DelegationBroker::new(
                mock as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_task_store(task_store.clone() as Arc<dyn DelegationTaskStore>)
            .with_attention_store(attention.clone() as Arc<dyn DelegationAttentionStore>),
        );
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        let ack = broker
            .start_delegation(crate::acp::delegation::types::DelegationRequest {
                parent_connection_id: "parent".into(),
                parent_conversation_id: 11,
                parent_tool_use_id: "pt-decision".into(),
                agent_type: AgentType::Codex,
                profile_id: None,
                task: "decide".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: None,
                work_unit_key: None,
                replaces_task_id: None,
                replacement_reason: None,
                correlation_id: None,
                dispatch_intent_id: None,
                admission_ticket: None,
                recovery_authorization_id: None,
                orchestration_binding: None,
                assistant: None,
                asked: None,
            })
            .await;
        let task_id = ack.task_id.expect("running");
        task_store.seed_edge(&task_id, 11, 22).await;
        attention.seed_edge(&task_id, 11, 22).await;

        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register("child-tok".into(), child_token_entry("child-conn"))
            .await;
        tokens
            .register("parent-tok".into(), root_token_entry("parent"))
            .await;
        tokens
            .register("foreign-tok".into(), root_token_entry("foreign"))
            .await;
        tokens
            .register(
                "legacy-tok".into(),
                TokenEntry::legacy("parent", test_working_dir()),
            )
            .await;

        let mut convs = StdHashMap::new();
        convs.insert("parent".into(), 11);
        convs.insert("child-conn".into(), 22);
        convs.insert("foreign".into(), 99);

        let listener = DelegationListener::new(
            broker.clone(),
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(MapParentLookup(convs)),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        );
        (listener, broker, attention, task_id)
    }

    async fn wait_open_request(
        attention: &MemoryDelegationAttentionStore,
        task_id: &str,
    ) -> String {
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        loop {
            if let Ok(open) = attention
                .list_open_for_tasks(11, &[task_id.to_string()])
                .await
            {
                if let Some(summary) = open.into_iter().next() {
                    return summary.request_id;
                }
            }
            if std::time::Instant::now() >= deadline {
                panic!("open attention request did not appear for {task_id}");
            }
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn root_token_request_parent_decision_is_rejected() {
        let (listener, _broker, _attention, _task_id) = decision_fixture().await;
        let outcome = listener
            .process_parent_decision(BrokerParentDecisionRequest {
                token: "parent-tok".into(),
                child_tool_call_id: "tc-1".into(),
                message: "choose".into(),
            })
            .await;
        assert!(matches!(
            outcome,
            ParentDecisionResult::Rejected {
                code,
                ..
            } if code == "not_delegation_child"
        ));
    }

    #[tokio::test]
    async fn parent_decision_round_trip_blocks_until_direct_parent_replies() {
        let (listener, _broker, attention, task_id) = decision_fixture().await;

        // Child connection: ParentDecision blocks until reply.
        let (mut child_client, mut child_server) = duplex(16 * 1024);
        let child_listener = listener.clone();
        let child_task = tokio::spawn(async move {
            child_listener.serve_one(&mut child_server).await.unwrap();
        });
        write_frame(
            &mut child_client,
            &BrokerMessage::ParentDecision(BrokerParentDecisionRequest {
                token: "child-tok".into(),
                child_tool_call_id: "child-tool-1".into(),
                message: "Use A or B?".into(),
            }),
        )
        .await
        .unwrap();

        let request_id = wait_open_request(&attention, &task_id).await;

        // Still pending: negative 25 ms timeout must not observe a response.
        let early = tokio::time::timeout(Duration::from_millis(25), async {
            read_frame::<_, BrokerResponse>(&mut child_client).await
        })
        .await;
        assert!(
            early.is_err(),
            "ParentDecision must remain pending until reply"
        );

        // Parent replies on a second connection.
        let (mut parent_client, mut parent_server) = duplex(8 * 1024);
        let parent_listener = listener.clone();
        let parent_task = tokio::spawn(async move {
            parent_listener.serve_one(&mut parent_server).await.unwrap();
        });
        write_frame(
            &mut parent_client,
            &BrokerMessage::ReplyDelegation(BrokerReplyDelegationRequest {
                token: "parent-tok".into(),
                request_id: request_id.clone(),
                reply: "Use A".into(),
            }),
        )
        .await
        .unwrap();
        let parent_resp: BrokerResponse = tokio::time::timeout(Duration::from_secs(1), async {
            read_frame(&mut parent_client).await.unwrap()
        })
        .await
        .expect("reply should complete");
        parent_task.await.unwrap();
        assert_eq!(parent_resp.outcome["status"], "replied");

        let child_resp: BrokerResponse = tokio::time::timeout(Duration::from_secs(1), async {
            read_frame(&mut child_client).await.unwrap()
        })
        .await
        .expect("decision should unblock");
        child_task.await.unwrap();
        assert_eq!(child_resp.outcome["status"], "replied");
        assert_eq!(child_resp.outcome["reply"], "Use A");
        assert_eq!(child_resp.outcome["request_id"], request_id);
    }

    #[tokio::test]
    async fn decision_socket_peer_close_keeps_row_open_and_replay_recovers_request_id() {
        let (listener, _broker, attention, task_id) = decision_fixture().await;

        let (mut child_client, mut child_server) = duplex(16 * 1024);
        let child_listener = listener.clone();
        let child_task = tokio::spawn(async move {
            child_listener.serve_one(&mut child_server).await.unwrap();
        });
        write_frame(
            &mut child_client,
            &BrokerMessage::ParentDecision(BrokerParentDecisionRequest {
                token: "child-tok".into(),
                child_tool_call_id: "replay-tool".into(),
                message: "Need choice".into(),
            }),
        )
        .await
        .unwrap();
        let request_id = wait_open_request(&attention, &task_id).await;

        // Peer close after persistence: abandon waiter only.
        drop(child_client);
        tokio::time::timeout(Duration::from_secs(1), child_task)
            .await
            .expect("serve_one must exit on peer close")
            .unwrap();

        let still_open = attention
            .list_open_for_tasks(11, std::slice::from_ref(&task_id))
            .await
            .unwrap();
        assert_eq!(still_open.len(), 1);
        assert_eq!(still_open[0].request_id, request_id);

        // Replay with same internal call id recovers the same request_id.
        let (mut child_client2, mut child_server2) = duplex(16 * 1024);
        let child_listener2 = listener.clone();
        let child_task2 = tokio::spawn(async move {
            child_listener2.serve_one(&mut child_server2).await.unwrap();
        });
        write_frame(
            &mut child_client2,
            &BrokerMessage::ParentDecision(BrokerParentDecisionRequest {
                token: "child-tok".into(),
                child_tool_call_id: "replay-tool".into(),
                message: "Need choice".into(),
            }),
        )
        .await
        .unwrap();
        // Let recover settle; row still open with same id.
        tokio::time::sleep(Duration::from_millis(20)).await;
        let open_again = attention
            .list_open_for_tasks(11, std::slice::from_ref(&task_id))
            .await
            .unwrap();
        assert_eq!(open_again.len(), 1);
        assert_eq!(open_again[0].request_id, request_id);

        // Clean up by replying so the server task finishes.
        let (mut parent_client, mut parent_server) = duplex(8 * 1024);
        let parent_listener = listener.clone();
        let parent_task = tokio::spawn(async move {
            parent_listener.serve_one(&mut parent_server).await.unwrap();
        });
        write_frame(
            &mut parent_client,
            &BrokerMessage::ReplyDelegation(BrokerReplyDelegationRequest {
                token: "parent-tok".into(),
                request_id: request_id.clone(),
                reply: "ok".into(),
            }),
        )
        .await
        .unwrap();
        let _ = tokio::time::timeout(Duration::from_secs(1), async {
            read_frame::<_, BrokerResponse>(&mut parent_client)
                .await
                .unwrap()
        })
        .await;
        parent_task.await.unwrap();
        let child_resp: BrokerResponse = tokio::time::timeout(Duration::from_secs(1), async {
            read_frame(&mut child_client2).await.unwrap()
        })
        .await
        .expect("replay should unblock");
        child_task2.await.unwrap();
        assert_eq!(child_resp.outcome["request_id"], request_id);
        assert_eq!(child_resp.outcome["status"], "replied");
    }

    #[tokio::test]
    async fn foreign_parent_reply_is_unauthorized() {
        let (listener, _broker, attention, task_id) = decision_fixture().await;
        let decision = tokio::spawn({
            let listener = listener.clone();
            async move {
                listener
                    .process_parent_decision(BrokerParentDecisionRequest {
                        token: "child-tok".into(),
                        child_tool_call_id: "tc-foreign".into(),
                        message: "x".into(),
                    })
                    .await
            }
        });
        let request_id = wait_open_request(&attention, &task_id).await;
        let reply = listener
            .process_reply_delegation(BrokerReplyDelegationRequest {
                token: "foreign-tok".into(),
                request_id: request_id.clone(),
                reply: "nope".into(),
            })
            .await;
        assert_eq!(reply, DelegationReplyResult::Unauthorized);
        // Direct parent still succeeds.
        let ok = listener
            .process_reply_delegation(BrokerReplyDelegationRequest {
                token: "parent-tok".into(),
                request_id,
                reply: "yes".into(),
            })
            .await;
        assert!(matches!(ok, DelegationReplyResult::Replied { .. }));
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), decision)
                .await
                .expect("decision completes")
                .unwrap(),
            ParentDecisionResult::Replied { .. }
        ));
    }

    #[tokio::test]
    async fn same_direct_parent_reply_replay_is_idempotent_and_conflict_is_already_resolved() {
        let (listener, _broker, attention, task_id) = decision_fixture().await;
        let decision = tokio::spawn({
            let listener = listener.clone();
            async move {
                listener
                    .process_parent_decision(BrokerParentDecisionRequest {
                        token: "child-tok".into(),
                        child_tool_call_id: "tc-idem".into(),
                        message: "x".into(),
                    })
                    .await
            }
        });
        let request_id = wait_open_request(&attention, &task_id).await;
        assert!(matches!(
            listener
                .process_reply_delegation(BrokerReplyDelegationRequest {
                    token: "parent-tok".into(),
                    request_id: request_id.clone(),
                    reply: "A".into(),
                })
                .await,
            DelegationReplyResult::Replied { .. }
        ));
        assert!(matches!(
            listener
                .process_reply_delegation(BrokerReplyDelegationRequest {
                    token: "parent-tok".into(),
                    request_id: request_id.clone(),
                    reply: "A".into(),
                })
                .await,
            DelegationReplyResult::Idempotent { .. }
        ));
        assert!(matches!(
            listener
                .process_reply_delegation(BrokerReplyDelegationRequest {
                    token: "parent-tok".into(),
                    request_id,
                    reply: "B".into(),
                })
                .await,
            DelegationReplyResult::AlreadyResolved { .. }
        ));
        let _ = tokio::time::timeout(Duration::from_secs(1), decision).await;
    }

    #[tokio::test]
    async fn task_terminal_while_decision_blocked_closes_with_task_terminal() {
        let (listener, broker, attention, task_id) = decision_fixture().await;
        let decision = tokio::spawn({
            let listener = listener.clone();
            async move {
                listener
                    .process_parent_decision(BrokerParentDecisionRequest {
                        token: "child-tok".into(),
                        child_tool_call_id: "tc-term".into(),
                        message: "continue?".into(),
                    })
                    .await
            }
        });
        wait_open_request(&attention, &task_id).await;
        broker
            .complete_call(
                &task_id,
                DelegationOutcome::Ok(DelegationSuccess {
                    text: "done".into(),
                    child_conversation_id: 22,
                    child_agent_type: AgentType::Codex,
                    turn_count: 1,
                    duration_ms: 1,
                    token_usage: None,
                }),
            )
            .await;
        let outcome = tokio::time::timeout(Duration::from_secs(1), decision)
            .await
            .expect("decision closed")
            .unwrap();
        assert!(matches!(
            outcome,
            ParentDecisionResult::Closed {
                resolution_code: AttentionResolutionCode::TaskTerminal,
                ..
            }
        ));
    }

    #[tokio::test]
    async fn nested_child_can_request_from_parent_and_reply_to_grandchild() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-conn".into())).await;
        mock.queue_send(Ok(accepted(2, Utc::now()))).await;
        mock.queue_spawn(Ok("grand-conn".into())).await;
        mock.queue_send(Ok(accepted(3, Utc::now()))).await;
        let task_store = Arc::new(MockTaskStore::accept_any_running(2));
        let attention = Arc::new(MemoryDelegationAttentionStore::new());
        let broker = Arc::new(
            DelegationBroker::new(
                mock as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_task_store(task_store.clone() as Arc<dyn DelegationTaskStore>)
            .with_attention_store(attention.clone() as Arc<dyn DelegationAttentionStore>),
        );
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;

        let root_child = broker
            .start_delegation(crate::acp::delegation::types::DelegationRequest {
                parent_connection_id: "root-conn".into(),
                parent_conversation_id: 1,
                parent_tool_use_id: "pt-root".into(),
                agent_type: AgentType::Codex,
                profile_id: None,
                task: "mid".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: None,
                work_unit_key: None,
                replaces_task_id: None,
                replacement_reason: None,
                correlation_id: None,
                dispatch_intent_id: None,
                admission_ticket: None,
                recovery_authorization_id: None,
                orchestration_binding: None,
                assistant: None,
                asked: None,
            })
            .await
            .task_id
            .unwrap();
        let grandchild = broker
            .start_delegation(crate::acp::delegation::types::DelegationRequest {
                parent_connection_id: "child-conn".into(),
                parent_conversation_id: 2,
                parent_tool_use_id: "pt-mid".into(),
                agent_type: AgentType::Codex,
                profile_id: None,
                task: "leaf".into(),
                working_dir: None,
                requested_working_dir: None,
                external_handle: None,
                work_unit_key: None,
                replaces_task_id: None,
                replacement_reason: None,
                correlation_id: None,
                dispatch_intent_id: None,
                admission_ticket: None,
                recovery_authorization_id: None,
                orchestration_binding: None,
                assistant: None,
                asked: None,
            })
            .await
            .task_id
            .unwrap();
        task_store.seed_edge(&root_child, 1, 2).await;
        task_store.seed_edge(&grandchild, 2, 3).await;
        attention.seed_edge(&root_child, 1, 2).await;
        attention.seed_edge(&grandchild, 2, 3).await;

        let tokens = Arc::new(TokenRegistry::default());
        // Middle connection is a coordination child (can request + reply).
        tokens
            .register("mid-tok".into(), child_token_entry("child-conn"))
            .await;
        tokens
            .register("grand-tok".into(), child_token_entry("grand-conn"))
            .await;
        tokens
            .register("root-tok".into(), root_token_entry("root-conn"))
            .await;

        let mut convs = StdHashMap::new();
        convs.insert("root-conn".into(), 1);
        convs.insert("child-conn".into(), 2);
        convs.insert("grand-conn".into(), 3);

        let listener = DelegationListener::new(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(MapParentLookup(convs)),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            Arc::new(crate::acp::result_tool::NoResultTool),
        );

        // Grandchild requests from middle child.
        let grand_wait = tokio::spawn({
            let listener = listener.clone();
            async move {
                listener
                    .process_parent_decision(BrokerParentDecisionRequest {
                        token: "grand-tok".into(),
                        child_tool_call_id: "tc-grand".into(),
                        message: "Which API?".into(),
                    })
                    .await
            }
        });
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        let grand_request_id = loop {
            if let Ok(open) = attention
                .list_open_for_tasks(2, std::slice::from_ref(&grandchild))
                .await
            {
                if let Some(s) = open.into_iter().next() {
                    break s.request_id;
                }
            }
            if std::time::Instant::now() >= deadline {
                panic!("grandchild attention missing");
            }
            tokio::task::yield_now().await;
        };
        // Middle child replies to its child.
        assert!(matches!(
            listener
                .process_reply_delegation(BrokerReplyDelegationRequest {
                    token: "mid-tok".into(),
                    request_id: grand_request_id,
                    reply: "v2".into(),
                })
                .await,
            DelegationReplyResult::Replied { .. }
        ));
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), grand_wait)
                .await
                .unwrap()
                .unwrap(),
            ParentDecisionResult::Replied { .. }
        ));

        // Middle child can also request from root.
        let mid_wait = tokio::spawn({
            let listener = listener.clone();
            async move {
                listener
                    .process_parent_decision(BrokerParentDecisionRequest {
                        token: "mid-tok".into(),
                        child_tool_call_id: "tc-mid".into(),
                        message: "Ship?".into(),
                    })
                    .await
            }
        });
        let mid_request_id = loop {
            if let Ok(open) = attention
                .list_open_for_tasks(1, std::slice::from_ref(&root_child))
                .await
            {
                if let Some(s) = open.into_iter().next() {
                    break s.request_id;
                }
            }
            if std::time::Instant::now() >= deadline {
                panic!("mid attention missing");
            }
            tokio::task::yield_now().await;
        };
        assert!(matches!(
            listener
                .process_reply_delegation(BrokerReplyDelegationRequest {
                    token: "root-tok".into(),
                    request_id: mid_request_id,
                    reply: "ship".into(),
                })
                .await,
            DelegationReplyResult::Replied { .. }
        ));
        assert!(matches!(
            tokio::time::timeout(Duration::from_secs(1), mid_wait)
                .await
                .unwrap()
                .unwrap(),
            ParentDecisionResult::Replied { .. }
        ));
    }

    #[tokio::test]
    async fn legacy_token_cannot_use_decision_tools() {
        let (listener, _broker, _attention, _task_id) = decision_fixture().await;
        assert!(matches!(
            listener
                .process_parent_decision(BrokerParentDecisionRequest {
                    token: "legacy-tok".into(),
                    child_tool_call_id: "tc".into(),
                    message: "x".into(),
                })
                .await,
            ParentDecisionResult::Rejected {
                code,
                ..
            } if code == "coordination_unavailable"
        ));
        assert!(matches!(
            listener
                .process_reply_delegation(BrokerReplyDelegationRequest {
                    token: "legacy-tok".into(),
                    request_id: "missing".into(),
                    reply: "x".into(),
                })
                .await,
            DelegationReplyResult::Rejected {
                code,
                ..
            } if code == "coordination_unavailable"
        ));
    }

    mod recovery_tool_contract {
        use super::*;
        use crate::acp::delegation::run_store::{ReservingRunInsert, RunStore};
        use crate::acp::delegation::spawner::DelegationLink;
        use crate::acp::delegation::store::TerminalTaskWrite;
        use crate::acp::question::QuestionAnsweredItem;
        use crate::acp::termination::DelegationTerminationAuditV1;
        use crate::db::entities::delegation_task_run::{
            self as delegation_task_run, AdmissionClass, DelegationRunStatus,
        };
        use crate::db::entities::recovery_authorization::RecoveryAuthorizationStatus;
        use crate::db::entities::{
            conversation, delegation_workflow, delegation_workflow_node_binding,
            delegation_workflow_run_binding, recovery_authorization,
        };
        use crate::db::service::conversation_service;
        use crate::db::test_helpers::{fresh_in_memory_db, seed_conversation, seed_folder};
        use sea_orm::{
            ActiveModelTrait, ColumnTrait, IntoActiveModel, PaginatorTrait, QueryFilter, Set,
        };
        use tokio::io::DuplexStream;

        struct RecoveryFixture {
            db: Arc<crate::db::AppDatabase>,
            folder_id: i32,
            parent_id: i32,
            runs: Arc<RunStore>,
            spawner: Arc<MockSpawner>,
            tokens: Arc<TokenRegistry>,
            listener: Arc<DelegationListener>,
            questions: Arc<StubQuestion>,
        }

        async fn recovery_fixture_with_db(db: Arc<crate::db::AppDatabase>) -> RecoveryFixture {
            let folder_id = seed_folder(&db, "/tmp/recovery-listener-contract").await;
            let parent_id = seed_conversation(&db, folder_id, AgentType::ClaudeCode).await;
            let runs = Arc::new(RunStore::new(Arc::clone(&db)));
            let spawner = Arc::new(MockSpawner::new());
            let broker = Arc::new(
                DelegationBroker::new(
                    Arc::clone(&spawner) as Arc<dyn ConnectionSpawner>,
                    Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
                )
                .with_run_store(Arc::clone(&runs)),
            );
            broker
                .set_config(DelegationConfig {
                    enabled: true,
                    ..DelegationConfig::default()
                })
                .await;
            let tokens = Arc::new(TokenRegistry::default());
            tokens
                .register(
                    "recovery-child-token".into(),
                    TokenEntry {
                        parent_connection_id: "recovery-parent-conn".into(),
                        working_dir: test_working_dir(),
                        coordination_v1: true,
                        delegation_continuation_v1: false,
                        role: CompanionRole::DelegationChild,
                        workflow_v2: true,
                        completion_v2: false,
                        bound_task_id: None,

                        agent_hosts_tools: false,
                    },
                )
                .await;
            tokens
                .register(
                    "recovery-root-token".into(),
                    TokenEntry {
                        parent_connection_id: "recovery-parent-conn".into(),
                        working_dir: PathBuf::from("/tmp"),
                        coordination_v1: true,
                        delegation_continuation_v1: false,
                        role: CompanionRole::Root,
                        workflow_v2: true,
                        completion_v2: false,
                        bound_task_id: None,

                        agent_hosts_tools: false,
                    },
                )
                .await;
            let questions = Arc::new(StubQuestion::default());
            let listener = DelegationListener::new(
                broker,
                Arc::clone(&tokens),
                Arc::new(CompanionLeaseRegistry::default()),
                Arc::new(StaticParentLookup(Some(parent_id))),
                Arc::new(StubFeedback::default()),
                Arc::clone(&questions) as Arc<dyn SessionQuestionAccess>,
                Arc::new(StubSessionInfo::default()),
                Arc::new(StubTaskTools),
                Arc::new(StubAuthoring::default()),
                Arc::new(NoBrowserTabs),
                Arc::new(NoComputerDesktop),
                Arc::new(crate::acp::result_tool::NoResultTool),
            );
            RecoveryFixture {
                db,
                folder_id,
                parent_id,
                runs,
                spawner,
                tokens,
                listener,
                questions,
            }
        }

        async fn recovery_fixture() -> RecoveryFixture {
            recovery_fixture_with_db(Arc::new(fresh_in_memory_db().await)).await
        }

        async fn recovery_fixture_before_v2_only() -> RecoveryFixture {
            let db =
                crate::db::test_helpers::historical_completion_protocol_db_before_v2_only().await;
            crate::db::migration::install_for_historical_completion_fixture(&db)
                .await
                .expect("install orchestration binding migration for historical fixture");
            recovery_fixture_with_db(Arc::new(db)).await
        }

        async fn seed_confirmable_task(
            fixture: &RecoveryFixture,
            parent_id: i32,
            label: &str,
        ) -> String {
            let task_id = format!("{label}-{}", uuid::Uuid::new_v4());
            let child = conversation_service::create_with_delegation(
                &fixture.db.conn,
                fixture.folder_id,
                AgentType::Codex,
                Some(format!("child {label}")),
                None,
                Some(DelegationLink {
                    parent_conversation_id: parent_id,
                    parent_tool_use_id: format!("tool-{label}"),
                    delegation_call_id: format!("call-{label}"),
                    assistant: None,
                }),
            )
            .await
            .expect("seed delegated child");
            let mut active: conversation::ActiveModel = child.clone().into();
            active.external_id = Set(Some(format!("session-{label}")));
            active
                .update(&fixture.db.conn)
                .await
                .expect("seed reusable session identity");

            fixture
                .runs
                .insert_reserving(ReservingRunInsert {
                    dispatch_intent_id: None,
                    orchestration_binding: None,
                    task_id: task_id.clone(),
                    root_task_id: task_id.clone(),
                    previous_task_id: None,
                    generation: 1,
                    parent_conversation_id: parent_id,
                    parent_tool_use_id: Some(format!("tool-{label}")),
                    child_conversation_id: child.id,
                    agent_type: "codex".into(),
                    profile_id: None,
                    workspace_path: Some("/tmp/recovery-listener-contract".into()),
                    route_fingerprint: Some("aabbccdd".into()),
                    launch_snapshot_version: Some("v1".into()),
                    mode_id: Some("default".into()),
                    config_values_json: Some("{}".into()),
                    task_preview: Some("recovery contract task".into()),
                    request_fingerprint: Some("a".repeat(64)),
                    admission_class: AdmissionClass::NormalRevision,
                    lineage_root_task_id: task_id.clone(),
                    work_unit_key: Some(format!("task|{label}|implementer|codex|none")),
                    history_only: false,
                    replaced_task_id: None,
                    replacement_reason: None,
                    started_at: Some(Utc::now()),
                })
                .await
                .expect("insert recovery source");
            let child_connection_id = format!("child-connection-{label}");
            fixture
                .runs
                .bind_child_connection_while_reserving(&task_id, &child_connection_id)
                .await
                .expect("bind recovery child");
            fixture
                .runs
                .promote_running(&task_id, &child_connection_id, Utc::now())
                .await
                .expect("promote recovery child");
            let finished_at = Utc::now();
            fixture
                .runs
                .settle_terminal(
                    &task_id,
                    TerminalTaskWrite::canceled(
                        "parent_turn_failed",
                        finished_at,
                        DelegationTerminationAuditV1::for_terminal_code(
                            "parent_turn_failed",
                            DelegationRunStatus::Running,
                            true,
                            finished_at,
                        ),
                    ),
                )
                .await
                .expect("settle recovery source");
            task_id
        }

        fn authorization_request(token: &str, task_id: &str, suffix: &str) -> BrokerMessage {
            BrokerMessage::RequestRecoveryAuthorization(BrokerRecoveryAuthorizationRequest {
                token: token.into(),
                subject_kind: RecoverySubjectKind::DelegationTask,
                subject_id: task_id.into(),
                correlation_id: format!("recovery-{suffix}"),
                proposed_user_reason: None,
            })
        }

        async fn start_call(
            listener: Arc<DelegationListener>,
            message: BrokerMessage,
        ) -> (DuplexStream, tokio::task::JoinHandle<std::io::Result<()>>) {
            let (mut client, mut server) = duplex(64 * 1024);
            let server_task = tokio::spawn(async move { listener.serve_one(&mut server).await });
            write_frame(&mut client, &message)
                .await
                .expect("write recovery request");
            (client, server_task)
        }

        async fn finish_call(
            mut client: DuplexStream,
            server_task: tokio::task::JoinHandle<std::io::Result<()>>,
        ) -> Value {
            let response: BrokerResponse = read_frame(&mut client)
                .await
                .expect("read recovery response");
            server_task
                .await
                .expect("listener task")
                .expect("listener response");
            response.outcome
        }

        async fn immediate_call(
            listener: Arc<DelegationListener>,
            message: BrokerMessage,
        ) -> Value {
            let (client, task) = start_call(listener, message).await;
            finish_call(client, task).await
        }

        async fn wait_for_questions(questions: &StubQuestion, expected: usize) {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if questions.registered.lock().await.len() >= expected {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("recovery question registration");
        }

        fn question_outcome(label: Option<&str>, declined: bool) -> QuestionOutcome {
            QuestionOutcome {
                answers: label
                    .map(|label| {
                        vec![QuestionAnsweredItem {
                            question: "recovery_authorization".into(),
                            header: "Recovery".into(),
                            multi_select: false,
                            selected: vec![label.into()],
                        }]
                    })
                    .unwrap_or_default(),
                declined,
            }
        }

        async fn authorization_count(fixture: &RecoveryFixture) -> u64 {
            recovery_authorization::Entity::find()
                .count(&fixture.db.conn)
                .await
                .expect("count recovery authorization rows")
        }

        async fn bind_task_to_protocol(
            fixture: &RecoveryFixture,
            task_id: &str,
            suffix: &str,
            version: i64,
            mode: delegation_workflow::CompletionProtocolMode,
        ) -> String {
            let workflow_id = format!("task-4-recovery-workflow-{suffix}");
            let node_id = format!("task-4-recovery-node-{suffix}");
            let now = Utc::now();
            delegation_workflow::ActiveModel {
                workflow_id: Set(workflow_id.clone()),
                parent_conversation_id: Set(fixture.parent_id),
                workflow_kind: Set("brainstorm_to_delivery".into()),
                schema_version: Set(2),
                active_manifest_revision: Set(1),
                graph_revision: Set(1),
                workflow_state: Set(delegation_workflow::WorkflowState::Blocked),
                capability_version: Set("workflow_manifest_v2".into()),
                publication_token: Set(format!("task-4-recovery-token-{suffix}")),
                supersedes_approved_revision: Set(None),
                structural_revision: Set(1),
                design_fingerprint: Set("design".into()),
                plan_fingerprint: Set("plan".into()),
                block_cause_code: Set(Some("active_run_terminal_failure".into())),
                block_source_manifest_revision: Set(Some(1)),
                completion_protocol_version: Set(version),
                completion_protocol_mode: Set(mode),
                legacy_source_workflow_id: Set(None),
                created_at: Set(now),
                updated_at: Set(now),
            }
            .insert(&fixture.db.conn)
            .await
            .unwrap();
            delegation_workflow_node_binding::ActiveModel {
                workflow_id: Set(workflow_id.clone()),
                node_id: Set(node_id.clone()),
                work_unit_key: Set(format!("task|{suffix}|implementer|codex|none")),
                role: Set("implementer".into()),
                agent_type: Set("codex".into()),
                profile_id: Set(None),
                phase_id: Set("tasks".into()),
                task_index: Set(Some(4)),
                introduced_revision: Set(1),
                retired_revision: Set(None),
                is_observed: Set(true),
                retained_observed: Set(false),
                cohort_frozen: Set(false),
                node_outcome: Set(None),
                created_at: Set(now),
                updated_at: Set(now),
            }
            .insert(&fixture.db.conn)
            .await
            .unwrap();
            delegation_workflow_run_binding::ActiveModel {
                task_id: Set(task_id.to_string()),
                workflow_id: Set(workflow_id.clone()),
                node_id: Set(node_id),
                gate_id: Set(None),
                gate_cycle: Set(None),
                manifest_revision: Set(1),
                content_fingerprint: Set(None),
                evidence_scope_digest: Set(None),
                gate_lineage: Set(None),
                review_round: Set(None),
                instruction_block_digest: Set(None),
                material_selector_digest: Set(None),
                subject_material_digest: Set(None),
                requirements_identity: Set(None),
                task_specification_identity: Set(None),
                final_findings_identity: Set(None),
                producer_baseline_head: Set(None),
                artifact_digest: Set(None),
                reviewed_task_id: Set(None),
                reviewed_implementer_generation: Set(None),
                lineage_ordinal: Set(1),
                summary_validated: Set(false),
                created_at: Set(now),
                updated_at: Set(now),
            }
            .insert(&fixture.db.conn)
            .await
            .unwrap();
            workflow_id
        }

        async fn finish_authorization_call(
            fixture: &RecoveryFixture,
            request: BrokerRecoveryAuthorizationRequest,
        ) -> Value {
            let listener = Arc::clone(&fixture.listener);
            let call = tokio::spawn(async move {
                listener
                    .process_recovery_authorization(request, CancellationToken::new())
                    .await
            });
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    if call.is_finished() || !fixture.questions.registered.lock().await.is_empty() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            })
            .await
            .expect("authorization call or question");
            if !call.is_finished() {
                fixture
                    .questions
                    .answer("q-1", question_outcome(Some(RECOVERY_DECLINE_LABEL), false))
                    .await;
            }
            call.await.expect("authorization call")
        }

        #[tokio::test]
        async fn recovery_authorization_protocol_fence() {
            use delegation_workflow::CompletionProtocolMode::{V2Enforce, V2Shadow, V1};

            for (index, version, mode, expected_code) in [
                (0, 1, V1, "legacy_completion_protocol_read_only"),
                (1, 1, V2Shadow, "legacy_completion_protocol_read_only"),
                (2, 1, V2Enforce, "legacy_completion_protocol_read_only"),
                (3, 2, V1, "unsupported_completion_protocol"),
                (4, 2, V2Shadow, "unsupported_completion_protocol"),
            ] {
                let fixture = recovery_fixture_before_v2_only().await;
                let task_id =
                    seed_confirmable_task(&fixture, fixture.parent_id, &format!("fence-{index}"))
                        .await;
                let workflow_id =
                    bind_task_to_protocol(&fixture, &task_id, &index.to_string(), version, mode)
                        .await;
                crate::db::test_helpers::complete_historical_completion_protocol_migrations(
                    &fixture.db,
                )
                .await;

                let task_outcome = finish_authorization_call(
                    &fixture,
                    BrokerRecoveryAuthorizationRequest {
                        token: "recovery-child-token".into(),
                        subject_kind: RecoverySubjectKind::DelegationTask,
                        subject_id: task_id,
                        correlation_id: format!("task-4-task-fence-{index}"),
                        proposed_user_reason: None,
                    },
                )
                .await;
                assert_eq!(task_outcome["error"]["code"], expected_code);
                assert_eq!(authorization_count(&fixture).await, 0);
                assert!(fixture.questions.registered.lock().await.is_empty());

                let workflow_outcome = finish_authorization_call(
                    &fixture,
                    BrokerRecoveryAuthorizationRequest {
                        token: "recovery-root-token".into(),
                        subject_kind: RecoverySubjectKind::Workflow,
                        subject_id: workflow_id,
                        correlation_id: format!("task-4-workflow-fence-{index}"),
                        proposed_user_reason: None,
                    },
                )
                .await;
                assert_eq!(workflow_outcome["error"]["code"], expected_code);
                assert_eq!(authorization_count(&fixture).await, 0);
                assert!(fixture.questions.registered.lock().await.is_empty());
            }

            let standalone = recovery_fixture().await;
            let task_id =
                seed_confirmable_task(&standalone, standalone.parent_id, "standalone").await;
            let outcome = finish_authorization_call(
                &standalone,
                BrokerRecoveryAuthorizationRequest {
                    token: "recovery-child-token".into(),
                    subject_kind: RecoverySubjectKind::DelegationTask,
                    subject_id: task_id,
                    correlation_id: "task-4-standalone".into(),
                    proposed_user_reason: None,
                },
            )
            .await;
            assert_eq!(outcome["status"], "declined");
            assert_eq!(authorization_count(&standalone).await, 1);
            assert_eq!(standalone.questions.registered.lock().await.len(), 1);
        }

        #[test]
        fn authorization_result_projects_workflow_target_and_reset_metadata() {
            let base = RecoveryAuthorizationResult {
                authorization_id: "workflow-authorization".into(),
                status: RecoveryAuthorizationStatus::Approved,
                subject_kind: "workflow".into(),
                subject_id: "workflow-a".into(),
                allowed_action: "recover_workflow".into(),
                action_payload: json!({ "target_state": "approved" }),
                cause_code: "legacy_block_with_current_plan_approval".into(),
                display_reason: None,
                approved_at: Some(Utc::now()),
                expires_at: Some(Utc::now()),
            };
            let recovered = recovery_authorization_result_value(&base, false);
            assert_eq!(recovered["subject_kind"], "workflow");
            assert_eq!(recovered["subject_id"], "workflow-a");
            assert_eq!(recovered["allowed_action"], "recover_workflow");
            assert_eq!(recovered["target_state"], "approved");
            assert_eq!(
                recovered["cause_code"],
                "legacy_block_with_current_plan_approval"
            );
            assert!(recovered["expires_at"].as_str().is_some());
            assert!(recovered.get("replacement_reason").is_none());

            let reason = "Reset the exact approved Plan review lineage.";
            let reset = RecoveryAuthorizationResult {
                allowed_action: "reset_plan_lineage".into(),
                action_payload: json!({ "displayed_reason_sha256": "abc123" }),
                cause_code: "plan_user_decision_required".into(),
                display_reason: Some(reason.into()),
                ..base
            };
            let reset_value = recovery_authorization_result_value(&reset, true);
            assert_eq!(reset_value["allowed_action"], "reset_plan_lineage");
            assert_eq!(reset_value["display_reason"], reason);
            assert_eq!(reset_value["reused"], true);
            assert!(reset_value.get("target_state").is_none());

            let invalid = RecoveryAuthorizationResult {
                action_payload: json!({ "target_state": "unknown" }),
                ..reset
            };
            assert_eq!(
                recovery_authorization_result_value(&invalid, false)["error"]["code"],
                "recovery_authorization_contract_invalid"
            );
        }

        #[tokio::test]
        async fn listener_forwards_recovery_receipt_into_continue_admission() {
            let fixture = recovery_fixture().await;
            let source_task_id =
                seed_confirmable_task(&fixture, fixture.parent_id, "listener-continue").await;
            let source = fixture
                .runs
                .load_by_task_id(&source_task_id)
                .await
                .expect("load continue source")
                .expect("continue source row");

            let (client, server) = start_call(
                Arc::clone(&fixture.listener),
                authorization_request(
                    "recovery-child-token",
                    &source_task_id,
                    "listener-continue-authorize",
                ),
            )
            .await;
            wait_for_questions(&fixture.questions, 1).await;
            fixture
                .questions
                .answer("q-1", question_outcome(Some(RECOVERY_APPROVE_LABEL), false))
                .await;
            let authorization = finish_call(client, server).await;
            assert_eq!(authorization["status"], "approved");
            assert_eq!(authorization["subject_kind"], "delegation_task");
            assert_eq!(authorization["subject_id"], source_task_id);
            assert_eq!(authorization["allowed_action"], "continue");
            assert_eq!(authorization["cause_code"], "parent_turn_failed");
            assert_eq!(authorization["replacement_reason"], Value::Null);
            assert!(authorization["expires_at"].as_str().is_some());
            let authorization_id = authorization["recovery_authorization_id"]
                .as_str()
                .expect("approved recovery receipt")
                .to_string();

            fixture
                .spawner
                .queue_spawn(Ok("child-connection-listener-continue".into()))
                .await;
            fixture
                .spawner
                .queue_send(Ok(accepted(source.child_conversation_id, Utc::now())))
                .await;
            let replay = immediate_call(
                Arc::clone(&fixture.listener),
                BrokerMessage::Call(BrokerRequest {
                    token: "recovery-child-token".into(),
                    parent_connection_id: "recovery-parent-conn".into(),
                    parent_tool_use_id: "listener-continue-replay".into(),
                    external_handle: None,
                    input: json!({
                        "_codeg_tool": "continue_delegation",
                        "task_id": source_task_id,
                        "task": "recovery contract task",
                        "work_unit_key": "task|listener-continue|implementer|codex|none",
                        "correlation_id": "listener-continue-replay",
                        "recovery_authorization_id": authorization_id,
                    }),
                }),
            )
            .await;

            assert_eq!(
                replay["status"], "running",
                "authorized continue must admit"
            );
            assert_eq!(replay["continued_from_task_id"], source_task_id);
            assert_eq!(replay["reused_session"], true);
            assert_eq!(
                replay["child_conversation_id"],
                source.child_conversation_id
            );

            let row = recovery_authorization::Entity::find_by_id(&authorization_id)
                .one(&fixture.db.conn)
                .await
                .expect("load consumed recovery authorization")
                .expect("consumed recovery authorization row");
            assert_eq!(row.status, RecoveryAuthorizationStatus::Consumed);
            assert_eq!(row.authorization_id, authorization_id);
        }

        #[tokio::test]
        async fn listener_forwards_recovery_receipt_into_replacement_admission() {
            let fixture = recovery_fixture().await;
            let source_task_id =
                seed_confirmable_task(&fixture, fixture.parent_id, "listener-replace").await;
            let source = fixture
                .runs
                .load_by_task_id(&source_task_id)
                .await
                .expect("load replacement source")
                .expect("replacement source row");
            let workspace = std::env::current_dir()
                .expect("test workspace")
                .to_string_lossy()
                .into_owned();
            let mut source_row = delegation_task_run::Entity::find_by_id(&source_task_id)
                .one(&fixture.db.conn)
                .await
                .expect("load replacement source for workspace")
                .expect("replacement source model")
                .into_active_model();
            source_row.status = Set(DelegationRunStatus::Failed);
            source_row.error_code = Set(Some("admission_unknown".into()));
            source_row.reached_running_at = Set(None);
            source_row.termination_audit_json = Set(None);
            source_row.workspace_path = Set(Some(workspace.clone()));
            source_row
                .update(&fixture.db.conn)
                .await
                .expect("set replacement source workspace");
            let child = conversation::Entity::find_by_id(source.child_conversation_id)
                .one(&fixture.db.conn)
                .await
                .expect("load replacement child")
                .expect("replacement child row");
            let mut child = child.into_active_model();
            child.external_id = Set(None);
            child
                .update(&fixture.db.conn)
                .await
                .expect("remove resume identity");

            let (client, server) = start_call(
                Arc::clone(&fixture.listener),
                authorization_request(
                    "recovery-child-token",
                    &source_task_id,
                    "listener-replace-authorize",
                ),
            )
            .await;
            wait_for_questions(&fixture.questions, 1).await;
            fixture
                .questions
                .answer("q-1", question_outcome(Some(RECOVERY_APPROVE_LABEL), false))
                .await;
            let authorization = finish_call(client, server).await;
            assert_eq!(authorization["status"], "approved");
            assert_eq!(authorization["subject_kind"], "delegation_task");
            assert_eq!(authorization["subject_id"], source_task_id);
            assert_eq!(authorization["allowed_action"], "replace");
            assert_eq!(authorization["cause_code"], "admission_unknown");
            assert_eq!(authorization["replacement_reason"], "admission_unknown");
            assert!(authorization["expires_at"].as_str().is_some());
            let authorization_id = authorization["recovery_authorization_id"]
                .as_str()
                .expect("approved replacement receipt")
                .to_string();

            fixture
                .spawner
                .queue_spawn(Ok("child-connection-listener-replace".into()))
                .await;
            fixture
                .spawner
                .queue_send(Ok(accepted(0, Utc::now())))
                .await;
            let replay = immediate_call(
                Arc::clone(&fixture.listener),
                BrokerMessage::Call(BrokerRequest {
                    token: "recovery-child-token".into(),
                    parent_connection_id: "recovery-parent-conn".into(),
                    parent_tool_use_id: "listener-replace-replay".into(),
                    external_handle: None,
                    input: json!({
                        "agent_type": "codex",
                        "task": "replacement contract task",
                        "working_dir": workspace,
                        "work_unit_key": "task|listener-replace|implementer|codex|none",
                        "replaces_task_id": source_task_id,
                        "replacement_reason": "admission_unknown",
                        "correlation_id": "listener-replace-replay",
                        "recovery_authorization_id": authorization_id,
                    }),
                }),
            )
            .await;

            assert_eq!(
                replay["status"], "running",
                "authorized replacement must admit: {replay:?}"
            );
            let row = recovery_authorization::Entity::find_by_id(&authorization_id)
                .one(&fixture.db.conn)
                .await
                .expect("load consumed replacement authorization")
                .expect("consumed replacement authorization row");
            assert_eq!(row.status, RecoveryAuthorizationStatus::Consumed);
        }

        #[tokio::test]
        async fn delegation_child_cannot_call_recover_workflow_or_authorize_foreign_subject() {
            let fixture = recovery_fixture().await;
            let owned = seed_confirmable_task(&fixture, fixture.parent_id, "owned").await;
            let other_parent =
                seed_conversation(&fixture.db, fixture.folder_id, AgentType::ClaudeCode).await;
            let sibling = seed_confirmable_task(&fixture, other_parent, "sibling").await;
            let ancestor = seed_confirmable_task(&fixture, other_parent, "ancestor").await;
            let unrelated = seed_confirmable_task(&fixture, other_parent, "unrelated").await;

            for (index, foreign) in [&sibling, &ancestor, &unrelated].into_iter().enumerate() {
                let outcome = immediate_call(
                    Arc::clone(&fixture.listener),
                    authorization_request(
                        "recovery-child-token",
                        foreign,
                        &format!("foreign-{index}"),
                    ),
                )
                .await;
                assert_eq!(outcome["error"]["code"], "recovery_subject_not_owned");
                assert_eq!(authorization_count(&fixture).await, 0);
            }

            let workflow = immediate_call(
                Arc::clone(&fixture.listener),
                BrokerMessage::RequestRecoveryAuthorization(BrokerRecoveryAuthorizationRequest {
                    token: "recovery-child-token".into(),
                    subject_kind: RecoverySubjectKind::Workflow,
                    subject_id: "foreign-workflow".into(),
                    correlation_id: "recovery-foreign-workflow".into(),
                    proposed_user_reason: None,
                }),
            )
            .await;
            assert_eq!(workflow["error"]["code"], "root_only");
            assert_eq!(authorization_count(&fixture).await, 0);

            let (client, server) = start_call(
                Arc::clone(&fixture.listener),
                authorization_request("recovery-child-token", &owned, "owned"),
            )
            .await;
            wait_for_questions(&fixture.questions, 1).await;
            let registered = fixture.questions.registered.lock().await;
            assert_eq!(registered[0].0, "recovery-parent-conn");
            assert_eq!(registered[0].1.len(), 1);
            assert_eq!(registered[0].1[0].question, "recovery_authorization");
            let presentation = registered[0].1[0]
                .recovery
                .as_ref()
                .expect("fixed recovery presentation");
            assert_eq!(presentation.subject, "delegation_task");
            assert_eq!(presentation.target, "existing_session");
            assert_eq!(presentation.display_reason, None);
            drop(registered);
            fixture
                .questions
                .answer("q-1", question_outcome(Some(RECOVERY_DECLINE_LABEL), false))
                .await;
            let outcome = finish_call(client, server).await;
            assert_eq!(outcome["status"], "declined");
            assert_eq!(authorization_count(&fixture).await, 1);

            let recover = immediate_call(
                Arc::clone(&fixture.listener),
                BrokerMessage::RecoverWorkflow(BrokerRecoverWorkflowRequest {
                    token: "recovery-child-token".into(),
                    workflow_id: "foreign-workflow".into(),
                    recovery_authorization_id: "authorization-token".into(),
                    expected_manifest_revision: 1,
                    correlation_id: "recovery-child-workflow".into(),
                }),
            )
            .await;
            assert_eq!(recover["error"]["code"], "root_only");
            assert_eq!(authorization_count(&fixture).await, 1);
        }

        #[tokio::test]
        async fn authorization_question_decline_dismiss_disconnect_and_reconnect_map_to_stable_statuses(
        ) {
            let fixture = recovery_fixture().await;
            let approved = seed_confirmable_task(&fixture, fixture.parent_id, "approve").await;
            let declined = seed_confirmable_task(&fixture, fixture.parent_id, "decline").await;
            let dismissed = seed_confirmable_task(&fixture, fixture.parent_id, "dismiss").await;
            let abandoned = seed_confirmable_task(&fixture, fixture.parent_id, "abandon").await;
            let duplicate = seed_confirmable_task(&fixture, fixture.parent_id, "duplicate").await;

            let (client, server) = start_call(
                Arc::clone(&fixture.listener),
                authorization_request("recovery-child-token", &approved, "approve"),
            )
            .await;
            wait_for_questions(&fixture.questions, 1).await;
            fixture
                .questions
                .answer("q-1", question_outcome(Some(RECOVERY_APPROVE_LABEL), false))
                .await;
            let approved_outcome = finish_call(client, server).await;
            assert_eq!(approved_outcome["status"], "approved");
            assert_eq!(approved_outcome["subject_kind"], "delegation_task");
            assert_eq!(approved_outcome["subject_id"], approved);
            assert_eq!(approved_outcome["allowed_action"], "continue");
            assert_eq!(approved_outcome["cause_code"], "parent_turn_failed");
            assert_eq!(approved_outcome["replacement_reason"], Value::Null);
            assert!(approved_outcome["expires_at"].as_str().is_some());
            let approved_id = approved_outcome["recovery_authorization_id"]
                .as_str()
                .expect("approved authorization id")
                .to_string();

            fixture
                .tokens
                .register(
                    "recovery-reconnect-token".into(),
                    TokenEntry {
                        parent_connection_id: "recovery-reconnected-parent".into(),
                        working_dir: test_working_dir(),
                        coordination_v1: true,
                        delegation_continuation_v1: true,
                        role: CompanionRole::DelegationChild,
                        workflow_v2: false,
                        completion_v2: false,
                        bound_task_id: None,

                        agent_hosts_tools: false,
                    },
                )
                .await;
            let reconnected = immediate_call(
                Arc::clone(&fixture.listener),
                authorization_request("recovery-reconnect-token", &approved, "reconnect"),
            )
            .await;
            assert_eq!(reconnected["status"], "approved");
            assert_eq!(reconnected["reused"], true);
            assert_eq!(reconnected["recovery_authorization_id"], approved_id);
            assert_eq!(reconnected["subject_kind"], "delegation_task");
            assert_eq!(reconnected["subject_id"], approved);
            assert_eq!(reconnected["allowed_action"], "continue");
            assert_eq!(reconnected["cause_code"], "parent_turn_failed");
            assert_eq!(reconnected["replacement_reason"], Value::Null);
            assert_eq!(reconnected["expires_at"], approved_outcome["expires_at"]);
            assert_eq!(fixture.questions.registered.lock().await.len(), 1);

            let (client, server) = start_call(
                Arc::clone(&fixture.listener),
                authorization_request("recovery-child-token", &declined, "decline"),
            )
            .await;
            wait_for_questions(&fixture.questions, 2).await;
            fixture
                .questions
                .answer("q-2", question_outcome(Some(RECOVERY_DECLINE_LABEL), false))
                .await;
            let declined_outcome = finish_call(client, server).await;
            assert_eq!(declined_outcome["status"], "declined");
            assert_eq!(declined_outcome["subject_kind"], "delegation_task");
            assert_eq!(declined_outcome["subject_id"], declined);
            assert_eq!(declined_outcome["allowed_action"], "continue");
            assert_eq!(declined_outcome["cause_code"], "parent_turn_failed");
            assert_eq!(declined_outcome["replacement_reason"], Value::Null);
            assert_eq!(declined_outcome["expires_at"], Value::Null);

            let (client, server) = start_call(
                Arc::clone(&fixture.listener),
                authorization_request("recovery-child-token", &dismissed, "dismiss"),
            )
            .await;
            wait_for_questions(&fixture.questions, 3).await;
            fixture
                .questions
                .answer("q-3", question_outcome(None, true))
                .await;
            assert_eq!(finish_call(client, server).await["status"], "declined");

            let (abandoned_client, abandoned_server) = start_call(
                Arc::clone(&fixture.listener),
                authorization_request("recovery-child-token", &abandoned, "abandon"),
            )
            .await;
            wait_for_questions(&fixture.questions, 4).await;
            drop(abandoned_client);
            tokio::time::timeout(Duration::from_secs(5), abandoned_server)
                .await
                .expect("disconnect cleanup")
                .expect("disconnect listener task")
                .expect("disconnect listener result");
            let abandoned_row = recovery_authorization::Entity::find()
                .filter(recovery_authorization::Column::SubjectId.eq(&abandoned))
                .one(&fixture.db.conn)
                .await
                .expect("load abandoned authorization")
                .expect("abandoned authorization row");
            assert_eq!(abandoned_row.status, RecoveryAuthorizationStatus::Abandoned);

            let (first_client, first_server) = start_call(
                Arc::clone(&fixture.listener),
                authorization_request("recovery-child-token", &duplicate, "duplicate-a"),
            )
            .await;
            wait_for_questions(&fixture.questions, 5).await;
            let (second_client, second_server) = start_call(
                Arc::clone(&fixture.listener),
                authorization_request("recovery-child-token", &duplicate, "duplicate-b"),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(25)).await;
            assert_eq!(
                fixture.questions.registered.lock().await.len(),
                5,
                "duplicate pending callers must share one question"
            );
            fixture
                .questions
                .answer("q-5", question_outcome(Some(RECOVERY_APPROVE_LABEL), false))
                .await;
            let first = finish_call(first_client, first_server).await;
            let second = finish_call(second_client, second_server).await;
            assert_eq!(first["status"], "approved");
            assert_eq!(second["status"], "approved");
            assert_eq!(
                first["recovery_authorization_id"],
                second["recovery_authorization_id"]
            );
            assert!(first["reused"] == true || second["reused"] == true);
        }
    }

    // -- socket path --------------------------------------------------------

    /// The fallback fires only when it has to. A temp directory short enough
    /// to hold a socket keeps the socket where the user's `TMPDIR` points,
    /// which is every ordinary desktop launch.
    #[cfg(unix)]
    #[test]
    fn a_short_temp_dir_is_used_directly() {
        let path = default_socket_path(Path::new("/tmp"));
        assert_eq!(path.parent(), Some(Path::new("/tmp")));
    }

    /// ...and an over-long one moves to the short directory rather than
    /// composing a path no `connect(2)` could name.
    #[cfg(unix)]
    #[test]
    fn an_over_long_temp_dir_falls_back_to_the_short_socket_dir() {
        let name = format!("codeg-delegation-{}.sock", std::process::id());
        let prefix = "/var/folders/hl/";
        let suffix = "/T/codeg-acp/12345-deadbeef";
        let pad = SUN_PATH_CAP - 1 - name.len() - prefix.len() - suffix.len();
        let ambient = PathBuf::from(format!("{prefix}{}{suffix}", "z".repeat(pad)));
        assert_eq!(ambient.as_os_str().len() + 1 + name.len(), SUN_PATH_CAP);
        assert!(!fits_sun_path(&ambient.join(&name)));

        let path = default_socket_path(&ambient);
        assert_eq!(path.parent(), Some(short_socket_dir().as_path()));
        assert_eq!(path.file_name(), Some(std::ffi::OsStr::new(&name)));
        assert!(
            fits_sun_path(&path),
            "the fallback must fit: {} is {} bytes",
            path.display(),
            path.as_os_str().len()
        );
    }

    /// The STAGED path is measured too, not assumed shorter than the real one.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_staged_path_too_long_for_sun_path_is_refused_too() {
        let holder = tempfile::tempdir_in("/tmp").unwrap();
        let pad = SUN_PATH_CAP - 8 - holder.path().as_os_str().len() - 1;
        let dir = holder.path().join("x".repeat(pad));
        let socket = dir.join("a.sock");
        assert!(
            fits_sun_path(&socket),
            "the real path must fit, or this tests the wrong check"
        );
        assert!(!fits_sun_path(&DelegationListener::staging_socket_path(
            &socket
        )));

        let err = DelegationListener::bind(&socket).await.unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
        assert!(
            err.to_string().contains("AF_UNIX"),
            "refused by us, not by the kernel after the fact: {err}"
        );
        assert!(
            !dir.exists(),
            "bind touched the filesystem before refusing: {} was created",
            dir.display()
        );
        assert!(!socket.exists());
    }

    /// Drive choose → bind → connect so the chosen path is actually dialable.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_chosen_socket_path_can_actually_be_bound_and_dialed() {
        let ambient = PathBuf::from(format!(
            "/var/folders/hl/{}/T/codeg-acp/12345-deadbeef",
            "z".repeat(60)
        ));
        let path = default_socket_path(&ambient);

        let bound = DelegationListener::bind(&path).await.expect("bind");
        let dialed = tokio::net::UnixStream::connect(&path).await;
        drop(bound);
        let _ = std::fs::remove_file(&path);

        assert!(
            dialed.is_ok(),
            "nothing could dial {} ({} bytes): {:?}",
            path.display(),
            path.as_os_str().len(),
            dialed.err()
        );
    }

    // -- browser tools ------------------------------------------------------

    async fn browser_tokens() -> Arc<TokenRegistry> {
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry::legacy("conn-1", PathBuf::from("/tmp")),
            )
            .await;
        tokens
    }

    async fn browser_round_trip(
        listener: Arc<DelegationListener>,
        msg: BrokerMessage,
    ) -> BrokerResponse {
        let (mut client, mut server) = duplex(64 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        resp
    }

    #[tokio::test]
    async fn browser_tabs_and_snapshot_reach_the_browser_with_their_arguments() {
        let browser = Arc::new(StubBrowser::default());
        let listener = make_browser_listener(browser_tokens().await, browser.clone());

        let listed = browser_round_trip(
            listener.clone(),
            BrokerMessage::BrowserTabs(BrokerBrowserTabsRequest {
                token: "tok".into(),
            }),
        )
        .await;
        assert_eq!(listed.outcome["tabs"][0]["tabId"], "t1");
        assert_eq!(listed.outcome["tabs"][0]["level"], "read");

        let read = browser_round_trip(
            listener,
            BrokerMessage::BrowserSnapshot(BrokerBrowserSnapshotRequest {
                token: "tok".into(),
                tab_id: "t9".into(),
                max_chars: Some(1234),
            }),
        )
        .await;
        // A refusal travels as a value, not as a transport error: the agent
        // has something to do about it.
        assert_eq!(read.outcome["error"], ERROR_GRANT_REQUIRED);
        assert_eq!(read.outcome["tabId"], "t9");
        assert!(read.outcome["note"].as_str().unwrap().contains("t9"));

        assert_eq!(
            browser.calls.lock().await.as_slice(),
            &["list".to_string(), "snapshot t9 Some(1234)".to_string()]
        );
    }

    /// An action reaches the browser with the whole request — token checked,
    /// nothing reinterpreted on the way — and its refusal comes back as a
    /// value the companion can render.
    #[tokio::test]
    async fn an_action_reaches_the_browser_with_its_request() {
        use crate::browser::agent::{ActionKind, ActionRequest};
        let browser = Arc::new(StubBrowser::default());
        let listener = make_browser_listener(browser_tokens().await, browser.clone());

        let acted = browser_round_trip(
            listener,
            BrokerMessage::BrowserAct(BrokerBrowserActRequest {
                token: "tok".into(),
                tab_id: "t1".into(),
                request: ActionRequest {
                    generation: "g.4.2".into(),
                    target: Some("e5".into()),
                    action: ActionKind::Type {
                        text: "Ada".into(),
                        submit: true,
                    },
                },
            }),
        )
        .await;
        assert_eq!(
            acted.outcome["error"],
            crate::acp::browser_tools::ERROR_CONTROL_REQUIRED
        );
        assert_eq!(acted.outcome["tabId"], "t1");
        assert_eq!(
            browser.calls.lock().await.as_slice(),
            &[r#"act t1 g.4.2 Object {"kind": String("type"), "text": String("Ada"), "submit": Bool(true)}"#
                .to_string()]
        );
    }

    /// The console and screenshot arms carry their whole request through and
    /// bring a refusal back as a value; an invalid token is turned away before
    /// the browser hears of it, like every other browser arm.
    #[tokio::test]
    async fn console_and_capture_reach_the_browser_and_refuse_a_bad_token() {
        use crate::browser::capture::{CaptureFormat, CaptureRequest};
        use crate::browser::console::{ConsoleLevel, ConsoleQuery};
        let browser = Arc::new(StubBrowser::default());
        let listener = make_browser_listener(browser_tokens().await, browser.clone());

        let console = browser_round_trip(
            listener.clone(),
            BrokerMessage::BrowserConsole(BrokerBrowserConsoleRequest {
                token: "tok".into(),
                tab_id: "t2".into(),
                query: ConsoleQuery {
                    since: 7,
                    min_level: Some(ConsoleLevel::Warn),
                    limit: Some(20),
                },
            }),
        )
        .await;
        assert_eq!(console.outcome["error"], ERROR_GRANT_REQUIRED);
        assert_eq!(console.outcome["tabId"], "t2");

        let capture = browser_round_trip(
            listener.clone(),
            BrokerMessage::BrowserCapture(BrokerBrowserCaptureRequest {
                token: "tok".into(),
                tab_id: "t2".into(),
                request: CaptureRequest {
                    generation: Some("g.1.1".into()),
                    target: Some("e4".into()),
                    max_width: Some(800),
                    format: CaptureFormat::Jpeg,
                },
            }),
        )
        .await;
        assert_eq!(capture.outcome["error"], ERROR_GRANT_REQUIRED);
        assert_eq!(
            browser.calls.lock().await.as_slice(),
            &[
                "console t2 since=7 min=Some(Warn) limit=Some(20)".to_string(),
                "capture t2 Some((\"g.1.1\", \"e4\")) Some(800) Jpeg".to_string(),
            ]
        );

        browser.calls.lock().await.clear();
        for message in [
            BrokerMessage::BrowserConsole(BrokerBrowserConsoleRequest {
                token: "not-a-token".into(),
                tab_id: "t1".into(),
                query: ConsoleQuery::default(),
            }),
            BrokerMessage::BrowserCapture(BrokerBrowserCaptureRequest {
                token: "not-a-token".into(),
                tab_id: "t1".into(),
                request: CaptureRequest::default(),
            }),
        ] {
            let out = browser_round_trip(listener.clone(), message).await;
            assert_eq!(out.outcome["error"], ERROR_NO_SUCH_TAB);
        }
        assert!(browser.calls.lock().await.is_empty());
    }

    /// A capture the companion could not read back — over the frame cap —
    /// is turned into a refusal it can, at the last step before the frame.
    #[test]
    fn a_capture_over_the_frame_cap_becomes_a_refusal() {
        use crate::browser::capture::{CaptureOutcome, CaptureRegion};
        let huge = BrowserCaptureOutcome::image(
            "t1",
            CaptureOutcome {
                mime: "image/png".into(),
                data: "A".repeat(CAPTURE_RESPONSE_MAX_BYTES + 1),
                width: 1,
                height: 1,
                url: "http://x/".into(),
                region: CaptureRegion {
                    x: 0.0,
                    y: 0.0,
                    width: 1.0,
                    height: 1.0,
                },
                clipped: false,
            },
        );
        let response = browser_capture_response(huge).unwrap();
        assert_eq!(
            response.outcome["error"],
            crate::acp::browser_tools::ERROR_READ_FAILED
        );
        assert_eq!(response.outcome["tabId"], "t1");
        assert!(response.outcome.get("capture").is_none());
        assert!(serde_json::to_vec(&response.outcome).unwrap().len() < 4096);

        let small = BrowserCaptureOutcome::image(
            "t1",
            CaptureOutcome {
                mime: "image/png".into(),
                data: "AAAA".into(),
                width: 1,
                height: 1,
                url: "http://x/".into(),
                region: CaptureRegion {
                    x: 0.0,
                    y: 0.0,
                    width: 1.0,
                    height: 1.0,
                },
                clipped: false,
            },
        );
        assert_eq!(
            browser_capture_response(small).unwrap().outcome["capture"]["data"],
            "AAAA"
        );
    }

    /// A caller who cannot prove it is a companion is told the same thing a
    /// user with no tabs open would be told, and the browser is never asked.
    /// Anything else would make the refusal codes a way to enumerate someone's
    /// open pages from outside the process.
    #[tokio::test]
    async fn an_invalid_token_learns_nothing_about_the_tabs() {
        let browser = Arc::new(StubBrowser::default());
        let listener = make_browser_listener(browser_tokens().await, browser.clone());

        let listed = browser_round_trip(
            listener.clone(),
            BrokerMessage::BrowserTabs(BrokerBrowserTabsRequest {
                token: "not-a-token".into(),
            }),
        )
        .await;
        assert_eq!(listed.outcome["tabs"].as_array().unwrap().len(), 0);
        assert!(listed.outcome.get("note").is_none());

        let read = browser_round_trip(
            listener,
            BrokerMessage::BrowserSnapshot(BrokerBrowserSnapshotRequest {
                token: "not-a-token".into(),
                tab_id: "t1".into(),
                max_chars: None,
            }),
        )
        .await;
        // `t1` really is open and really is shared — and the answer is the one
        // a nonexistent tab gets.
        assert_eq!(read.outcome["error"], ERROR_NO_SUCH_TAB);
        assert!(browser.calls.lock().await.is_empty());

        let acted = browser_round_trip(
            make_browser_listener(browser_tokens().await, browser.clone()),
            BrokerMessage::BrowserAct(BrokerBrowserActRequest {
                token: "not-a-token".into(),
                tab_id: "t1".into(),
                request: crate::browser::agent::ActionRequest {
                    generation: "g".into(),
                    target: Some("e1".into()),
                    action: crate::browser::agent::ActionKind::Hover,
                },
            }),
        )
        .await;
        assert_eq!(acted.outcome["error"], ERROR_NO_SUCH_TAB);
        assert!(browser.calls.lock().await.is_empty());
    }

    /// The second refusal reason, and the one that actually bit (2026-10-15):
    /// a `temp_dir` inside codeg's own scratch namespace. Such a path is
    /// perfectly bindable on length, so only the sweep guard can be what
    /// refuses it — and it must, because a startup sweep deletes the whole
    /// `<pid>-<8 hex>` directory it sits in once the owner is dead, leaving
    /// the listener serving an unlinked vnode while every dial gets `ENOENT`.
    #[cfg(unix)]
    #[test]
    fn a_temp_dir_inside_the_sweep_scope_falls_back_to_the_short_socket_dir() {
        let ambient = short_root().join(format!("{}-deadbeef", std::process::id()));
        assert!(is_inside_sweep_scope(&ambient));
        let composed = ambient.join(format!("codeg-delegation-{}.sock", std::process::id()));
        assert!(
            fits_sun_path(&composed),
            "the length budget must NOT be what refuses this: {}",
            composed.display()
        );

        let path = default_socket_path(&ambient);
        assert_eq!(path.parent(), Some(short_socket_dir().as_path()));
        assert!(
            !is_inside_sweep_scope(&path),
            "the fallback itself must stay out of scope: {}",
            path.display()
        );
    }

    /// ...and so must a launch dir under a root that is NOT among this
    /// process's own sweep roots. Its owner deletes it when that launch ends,
    /// and any codeg whose root it is sweeps it at startup — neither needs to
    /// be this process. Linux's default `/tmp/codeg-acp` is the common shape:
    /// a `TMPDIR` under it pushes this process to the short root instead.
    #[cfg(unix)]
    #[test]
    fn a_launch_dir_under_another_codegs_root_falls_back_too() {
        let resolved_short_root = Path::new("/private").join(
            short_root()
                .strip_prefix("/")
                .expect("the short root is absolute"),
        );
        for ambient in [
            PathBuf::from("/tmp/codeg-acp/4242-deadbeef"),
            PathBuf::from("/srv/elsewhere/codeg-acp/4242-deadbeef"),
            resolved_short_root.join("4242-deadbeef"),
        ] {
            let path = default_socket_path(&ambient);
            assert_eq!(
                path.parent(),
                Some(short_socket_dir().as_path()),
                "{} must not host the socket",
                ambient.display()
            );
        }
    }

    /// ...and a launch dir reached through an alias that hides every root
    /// component — here a symlink; a relative `TMPDIR=.` taken from inside a
    /// launch dir is the same case. The directory behind it is deleted all the
    /// same.
    #[cfg(unix)]
    #[test]
    fn an_alias_into_a_launch_dir_falls_back_too() {
        let holder = tempfile::tempdir_in("/tmp").expect("tempdir");
        let leaf = holder.path().join("codeg-acp").join("4242-deadbeef");
        std::fs::create_dir_all(&leaf).expect("create leaf");
        let alias = holder.path().join("session-tmp");
        std::os::unix::fs::symlink(&leaf, &alias).expect("symlink");

        let path = default_socket_path(&alias);
        assert_eq!(path.parent(), Some(short_socket_dir().as_path()));
    }

    /// Property rather than example: for ANY temp directory, the socket this
    /// picks must sit outside every sweep root — a parent inside one can be
    /// deleted wholesale by a startup sweep while the listener is live, which
    /// is the failure the guard exists to prevent. Every operand is read
    /// through the same helpers production uses, so it holds whether or not
    /// these tests themselves run inside a codeg-managed session.
    #[cfg(unix)]
    #[test]
    fn no_chosen_socket_path_is_ever_inside_the_sweep_scope() {
        for temp_dir in [
            // The ordinary short case, an over-long macOS one, a scratch
            // directory of our own, the ambient scratch root, one under
            // another codeg's root, and TMPDIR.
            PathBuf::from("/tmp"),
            PathBuf::from(format!("/var/folders/hl/{}/T", "z".repeat(30))),
            short_root().join(format!("{}-deadbeef", std::process::id())),
            std::env::temp_dir().join("codeg-acp").join("4242-deadbeef"),
            PathBuf::from("/tmp/codeg-acp/4242-deadbeef"),
            std::env::temp_dir(),
        ] {
            let path = default_socket_path(&temp_dir);
            let parent = path
                .parent()
                .expect("a socket path always names a directory");
            assert!(
                !is_inside_sweep_scope(parent),
                "{} would put the socket inside a sweep root: {}",
                temp_dir.display(),
                path.display()
            );
        }
    }

    // ── computer use ───────────────────────────────────────────────────────

    #[derive(Default)]
    struct StubComputer {
        calls: tokio::sync::Mutex<Vec<String>>,
    }

    #[async_trait]
    impl ComputerToolAccess for StubComputer {
        async fn list_apps(&self) -> ComputerAppsOutcome {
            self.calls.lock().await.push("apps".into());
            ComputerAppsOutcome::default()
        }
        async fn list_windows(&self, pid: Option<u32>) -> ComputerWindowsOutcome {
            self.calls.lock().await.push(format!("windows {pid:?}"));
            ComputerWindowsOutcome::default()
        }
        async fn capture(&self, target_id: &str, max: Option<u32>) -> ComputerCaptureOutcome {
            self.calls
                .lock()
                .await
                .push(format!("capture {target_id} {max:?}"));
            ComputerCaptureOutcome::refused(
                target_id,
                crate::acp::computer_tools::ERROR_GRANT_REQUIRED,
                crate::acp::computer_tools::grant_required_note(target_id),
            )
        }
        async fn snapshot(
            &self,
            target_id: &str,
            request: crate::acp::computer_tools::SnapshotRequest,
        ) -> ComputerSnapshotOutcome {
            self.calls
                .lock()
                .await
                .push(format!("snapshot {target_id} {:?}", request.max_chars));
            ComputerSnapshotOutcome::refused(
                target_id,
                crate::acp::computer_tools::ERROR_GRANT_REQUIRED,
                "stub",
            )
        }
        async fn verify(
            &self,
            target_id: &str,
            request: crate::computer::types::VerifyRequest,
        ) -> ComputerVerifyOutcome {
            self.calls
                .lock()
                .await
                .push(format!("verify {target_id} {}", request.expect.len()));
            ComputerVerifyOutcome::refused(
                target_id,
                crate::acp::computer_tools::ERROR_GRANT_REQUIRED,
                "stub",
            )
        }
        async fn act(
            &self,
            target_id: &str,
            request: crate::computer::types::ComputerActRequest,
            delivery: Option<crate::computer::types::ActDelivery>,
        ) -> ComputerActOutcome {
            let kind = serde_json::to_value(&request).unwrap()["kind"].clone();
            self.calls.lock().await.push(format!(
                "act {target_id} {} {delivery:?}",
                kind.as_str().unwrap_or("?")
            ));
            ComputerActOutcome::refused(
                target_id,
                crate::acp::computer_tools::ERROR_CONTROL_REQUIRED,
                "stub",
            )
        }

        async fn launch_app(
            &self,
            name: Option<String>,
            key: Option<String>,
        ) -> crate::acp::computer_tools::ComputerLaunchOutcome {
            self.calls
                .lock()
                .await
                .push(format!("launch {name:?} {key:?}"));
            crate::acp::computer_tools::ComputerLaunchOutcome::refused(
                crate::acp::computer_tools::ERROR_UNAVAILABLE,
                "stub",
            )
        }

        async fn clipboard(
            &self,
            op: crate::acp::computer_tools::ClipboardOp,
        ) -> crate::acp::computer_tools::ComputerClipboardOutcome {
            self.calls.lock().await.push(format!("clipboard {op:?}"));
            crate::acp::computer_tools::ComputerClipboardOutcome::refused(
                crate::acp::computer_tools::ERROR_UNAVAILABLE,
                "stub",
            )
        }
    }

    fn make_computer_listener(
        tokens: Arc<TokenRegistry>,
        computer: Arc<dyn ComputerToolAccess>,
    ) -> Arc<DelegationListener> {
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        DelegationListener::new(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            computer,
            Arc::new(crate::acp::result_tool::NoResultTool),
        )
    }

    /// With a valid token every computer message reaches the access impl with
    /// its arguments intact, and a refusal comes back as a value.
    #[tokio::test]
    async fn computer_messages_reach_the_desktop_with_their_arguments() {
        let computer = Arc::new(StubComputer::default());
        let listener = make_computer_listener(browser_tokens().await, computer.clone());
        let token = || "tok".to_string();

        browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerApps(BrokerComputerAppsRequest { token: token() }),
        )
        .await;
        browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerWindows(BrokerComputerWindowsRequest {
                token: token(),
                pid: Some(42),
            }),
        )
        .await;
        let captured = browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerCapture(BrokerComputerCaptureRequest {
                token: token(),
                target_id: "w7".into(),
                max_dimension: Some(800),
            }),
        )
        .await;
        assert_eq!(captured.outcome["error"], "computer_grant_required");
        assert_eq!(captured.outcome["targetId"], "w7");
        browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerSnapshot(BrokerComputerSnapshotRequest {
                token: token(),
                target_id: "w7".into(),
                request: crate::acp::computer_tools::SnapshotRequest {
                    max_chars: Some(0),
                    ..Default::default()
                },
            }),
        )
        .await;
        browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerVerify(BrokerComputerVerifyRequest {
                token: token(),
                target_id: "w7".into(),
                request: crate::computer::types::VerifyRequest {
                    expect: vec![Default::default()],
                    ..Default::default()
                },
            }),
        )
        .await;
        let acted = browser_round_trip(
            listener,
            BrokerMessage::ComputerAct(BrokerComputerActRequest {
                token: token(),
                target_id: "w7".into(),
                request: crate::computer::types::ComputerActRequest::SetValue {
                    target: crate::computer::types::ElementTarget {
                        generation: "1.2".into(),
                        index: 4,
                    },
                    value: "x".into(),
                },
                // Passed on as asked; whether it may be is the service's call.
                delivery: Some(crate::computer::types::ActDelivery::Foreground),
            }),
        )
        .await;
        assert_eq!(acted.outcome["error"], "computer_control_required");
        assert_eq!(
            computer.calls.lock().await.as_slice(),
            &[
                "apps".to_string(),
                "windows Some(42)".to_string(),
                "capture w7 Some(800)".to_string(),
                "snapshot w7 Some(0)".to_string(),
                "verify w7 1".to_string(),
                "act w7 setValue Some(Foreground)".to_string(),
            ]
        );
    }

    /// A caller without a valid token learns nothing: the listings are empty,
    /// every window is "no such window", and the desktop is never asked.
    #[tokio::test]
    async fn an_invalid_token_learns_nothing_about_the_desktop() {
        let computer = Arc::new(StubComputer::default());
        let listener = make_computer_listener(browser_tokens().await, computer.clone());

        let apps = browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerApps(BrokerComputerAppsRequest {
                token: "forged".into(),
            }),
        )
        .await;
        assert_eq!(apps.outcome["apps"], serde_json::json!([]));
        assert!(apps.outcome.get("error").is_none());

        let read = browser_round_trip(
            listener.clone(),
            BrokerMessage::ComputerCapture(BrokerComputerCaptureRequest {
                token: "forged".into(),
                target_id: "w1".into(),
                max_dimension: None,
            }),
        )
        .await;
        assert_eq!(read.outcome["error"], "computer_no_such_target");
        let act = browser_round_trip(
            listener,
            BrokerMessage::ComputerAct(BrokerComputerActRequest {
                token: "forged".into(),
                target_id: "w1".into(),
                request: crate::computer::types::ComputerActRequest::Key {
                    target: None,
                    chord: crate::computer::keys::Chord {
                        key: crate::computer::keys::Key::Return,
                        modifiers: Default::default(),
                    },
                    repeat: 1,
                },
                delivery: None,
            }),
        )
        .await;
        assert_eq!(act.outcome["error"], "computer_no_such_target");
        assert!(computer.calls.lock().await.is_empty());
    }
    // ── Assistants ──────────────────────────────────────────────────────────

    /// In-memory assistants: only those listed are usable, the way the
    /// database lookup leaves deleted / hidden ones out.
    struct StubAssistants(Vec<crate::acp::delegation::assistants::DelegatableAssistant>);

    #[async_trait]
    impl crate::acp::delegation::assistants::AssistantLookup for StubAssistants {
        async fn by_uid(
            &self,
            uid: &str,
        ) -> Option<crate::acp::delegation::assistants::DelegatableAssistant> {
            self.0.iter().find(|a| a.uid == uid).cloned()
        }
        async fn by_legacy_id(
            &self,
            legacy_id: i32,
        ) -> Option<crate::acp::delegation::assistants::DelegatableAssistant> {
            self.0
                .iter()
                .find(|a| a.legacy_id == Some(legacy_id))
                .cloned()
        }
        async fn roster(&self) -> Vec<crate::acp::delegation::assistants::DelegatableAssistant> {
            self.0.clone()
        }
    }

    /// Assistant row `id` (uid `u-<id>`), converted from the collaboration
    /// settings' assistant `legacy_id` when given.
    fn assistant_info(
        id: i32,
        name: &str,
        legacy_id: Option<i32>,
    ) -> crate::acp::delegation::assistants::DelegatableAssistant {
        crate::acp::delegation::assistants::DelegatableAssistant {
            id,
            uid: format!("u-{id}"),
            name: name.into(),
            persona: format!("{name} description"),
            agent_type: AgentType::Codex,
            agent_options: crate::acp::delegation::types::AgentDelegationDefaults {
                mode_id: None,
                config_values: [("model".to_string(), "gpt-5.5".to_string())].into(),
            },
            instructions: "Cite line numbers.".into(),
            avatar: crate::models::personal_agent_bots::BotAvatar::default_for("u"),
            legacy_id,
        }
    }

    async fn assistant_listener(
        mock: Arc<MockSpawner>,
    ) -> (Arc<DelegationListener>, Arc<TokenRegistry>) {
        let broker = Arc::new(
            DelegationBroker::new(
                mock as Arc<dyn ConnectionSpawner>,
                Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_assistants(Arc::new(StubAssistants(vec![
                assistant_info(7, "Reviewer", Some(3)),
                assistant_info(8, "Writer", None),
            ]))),
        );
        broker
            .set_config(DelegationConfig {
                enabled: true,
                ..DelegationConfig::default()
            })
            .await;
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    // `/tmp` does not canonicalize on Windows, so the spawn
                    // returns failed instead of running.
                    working_dir: test_working_dir(),
                    bound_task_id: None,
                    completion_v2: false,
                    coordination_v1: false,
                    delegation_continuation_v1: false,
                    role: CompanionRole::Root,
                    workflow_v2: false,
                },
            )
            .await;
        (make_listener(broker, tokens.clone(), Some(1)), tokens)
    }

    async fn serve(listener: Arc<DelegationListener>, msg: BrokerMessage) -> Value {
        let (mut client, mut server) = duplex(16 * 1024);
        let server_task = tokio::spawn(async move {
            listener.serve_one(&mut server).await.unwrap();
        });
        write_frame(&mut client, &msg).await.unwrap();
        let resp: BrokerResponse = read_frame(&mut client).await.unwrap();
        server_task.await.unwrap();
        resp.outcome
    }

    fn call(input: Value) -> BrokerMessage {
        BrokerMessage::Call(BrokerRequest {
            token: "tok".into(),
            parent_connection_id: "parent-conn".into(),
            parent_tool_use_id: "pt-1".into(),
            external_handle: None,
            input,
        })
    }

    #[tokio::test]
    async fn an_assistant_call_runs_on_the_assistants_agent_and_options() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-1".into())).await;
        mock.queue_send(Ok(crate::acp::delegation::spawner::accepted(
            42,
            chrono::Utc::now(),
        )))
        .await;
        let (listener, _tokens) = assistant_listener(mock.clone()).await;
        // `agent_type` is ignored once an old link's `assistant_id` is given
        // — even a bogus one, and even with the id as a string: it is the
        // assistant converted from it, named by its uid (never its row id,
        // which a caller could not pass back).
        let ack = serve(
            listener,
            call(json!({"assistant_id": "3", "agent_type": "not-an-agent", "task": "review"})),
        )
        .await;
        assert_eq!(ack["status"], "running");
        assert_eq!(ack["agent_type"], "codex");
        assert_eq!(ack["bot"], "u-7");
        assert!(ack.get("assistant_id").is_none(), "{ack}");
        assert_eq!(ack["assistant_name"], "Reviewer");
        let spawn = mock.spawn_args.lock().await[0].clone();
        assert_eq!(spawn.agent_type, AgentType::Codex);
        assert_eq!(
            spawn
                .preferred_config_values
                .get("model")
                .map(String::as_str),
            Some("gpt-5.5")
        );
        let send = mock.send_args.lock().await[0].clone();
        assert!(send.brief.unwrap().contains("Cite line numbers."));
    }

    #[tokio::test]
    async fn a_call_by_uid_runs_as_that_assistant_whatever_else_it_names() {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok("child-1".into())).await;
        mock.queue_send(Ok(crate::acp::delegation::spawner::accepted(
            42,
            Utc::now(),
        )))
        .await;
        let (listener, _tokens) = assistant_listener(mock.clone()).await;
        let ack = serve(
            listener,
            call(json!({"bot": "u-8", "assistant_id": 3, "agent_type": "claude_code", "task": "write"})),
        )
        .await;
        assert_eq!(ack["status"], "running", "{ack}");
        assert_eq!(ack["bot"], "u-8");
        assert_eq!(ack["assistant_name"], "Writer");
        assert_eq!(mock.spawn_args.lock().await[0].agent_type, AgentType::Codex);
    }

    #[tokio::test]
    async fn an_unusable_assistant_is_refused_with_the_usable_roster() {
        let mock = Arc::new(MockSpawner::new());
        let (listener, _tokens) = assistant_listener(mock.clone()).await;
        let refusal = serve(
            listener.clone(),
            call(json!({"assistant_id": 9, "task": "x"})),
        )
        .await;
        assert_eq!(refusal["status"], "failed");
        assert_eq!(refusal["error_code"], "assistant_not_found");
        let message = refusal["message"].as_str().unwrap();
        assert!(message.contains("No usable assistant 9"));
        assert!(message.contains("u-7: Reviewer [Codex CLI]"));
        assert!(message.contains("Do not delegate this to another agent instead"));

        // A uid that is none — or not one at all — likewise, never run on the
        // `agent_type` beside it.
        for bot in [json!("u-99"), json!("Not A Uid"), json!(5)] {
            let refusal = serve(
                listener.clone(),
                call(json!({"bot": bot, "agent_type": "codex", "task": "x"})),
            )
            .await;
            assert_eq!(refusal["error_code"], "assistant_not_found", "{bot}");
        }

        // An id that is not one at all is refused the same way — never run on
        // the `agent_type` the call also carried.
        let refusal = serve(
            listener.clone(),
            call(json!({"assistant_id": "three", "agent_type": "codex", "task": "x"})),
        )
        .await;
        assert_eq!(refusal["error_code"], "assistant_not_found");
        assert!(
            mock.spawn_args.lock().await.is_empty(),
            "nothing was spawned"
        );

        let missing = serve(listener, call(json!({"task": "x"}))).await;
        assert_eq!(missing["error_code"], "invalid_agent_type");
        assert!(missing["message"]
            .as_str()
            .unwrap()
            .contains("assistant_id"));
    }

    #[tokio::test]
    async fn ping_announces_assistant_support() {
        let (listener, _tokens) = assistant_listener(Arc::new(MockSpawner::new())).await;
        let pong = serve(listener, BrokerMessage::Ping).await;
        assert_eq!(pong, json!({"ok": true, "assistants": true, "bots": true}));
    }

    #[tokio::test]
    async fn the_roster_is_served_to_a_known_companion_only() {
        let (listener, _tokens) = assistant_listener(Arc::new(MockSpawner::new())).await;
        let roster = serve(
            listener.clone(),
            BrokerMessage::ListAssistants(BrokerListAssistantsRequest {
                token: "tok".into(),
                bots: true,
            }),
        )
        .await;
        assert_eq!(
            roster,
            json!({"assistants": [{
                "id": 3,
                "uid": "u-7",
                "name": "Reviewer",
                "description": "Reviewer description",
                "agent_type": "codex"
            }, {
                "id": 0,
                "uid": "u-8",
                "name": "Writer",
                "description": "Writer description",
                "agent_type": "codex"
            }]})
        );
        // A companion from before uids is sent only those it can name, by
        // the id it knows them by.
        let old = serve(
            listener.clone(),
            BrokerMessage::ListAssistants(BrokerListAssistantsRequest {
                token: "tok".into(),
                bots: false,
            }),
        )
        .await;
        assert_eq!(old["assistants"].as_array().unwrap().len(), 1);
        assert_eq!(old["assistants"][0]["id"], 3);
        // A bad token still gets an answer — never a dropped connection, which
        // a companion could mistake for a listener that predates the message.
        let refused = serve(
            listener,
            BrokerMessage::ListAssistants(BrokerListAssistantsRequest {
                token: "nope".into(),
                bots: true,
            }),
        )
        .await;
        assert_eq!(refused["assistants"], json!([]));
        assert_eq!(refused["error"], "invalid token");
    }

    /// Records what reaches the result-tool access, and answers as a run's
    /// schema would.
    struct StubResults {
        schema: Value,
        seen: std::sync::Mutex<Vec<(String, Value)>>,
    }

    #[async_trait]
    impl crate::acp::result_tool::ResultToolAccess for StubResults {
        async fn schema(&self, parent_connection_id: &str) -> Option<Value> {
            (parent_connection_id == "parent-conn").then(|| self.schema.clone())
        }

        async fn submit(
            &self,
            parent_connection_id: &str,
            result: Value,
        ) -> crate::cli_run::output_schema::SubmitOutcome {
            self.seen
                .lock()
                .unwrap()
                .push((parent_connection_id.to_string(), result.clone()));
            crate::cli_run::OutputSchema::compile(self.schema.clone())
                .unwrap()
                .submit(result)
        }
    }

    /// The schema and each result are the caller's own connection's, by its
    /// token; a token that is not one is told nothing and changes nothing.
    #[tokio::test]
    async fn result_messages_reach_the_callers_connection_by_its_token() {
        let schema = serde_json::json!({"type": "object", "required": ["verdict"]});
        let results = Arc::new(StubResults {
            schema: schema.clone(),
            seen: Default::default(),
        });
        let broker = Arc::new(DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(AlwaysRootLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        let tokens = Arc::new(TokenRegistry::default());
        tokens
            .register(
                "tok".into(),
                TokenEntry {
                    agent_hosts_tools: false,
                    parent_connection_id: "parent-conn".into(),
                    working_dir: PathBuf::from("/tmp"),
                    bound_task_id: None,
                    completion_v2: false,
                    coordination_v1: false,
                    delegation_continuation_v1: false,
                    role: CompanionRole::Root,
                    workflow_v2: false,
                },
            )
            .await;
        let listener = DelegationListener::new(
            broker,
            tokens,
            Arc::new(CompanionLeaseRegistry::default()),
            Arc::new(StaticParentLookup(Some(1))),
            Arc::new(StubFeedback::default()),
            Arc::new(StubQuestion::default()),
            Arc::new(StubSessionInfo::default()),
            Arc::new(StubTaskTools),
            Arc::new(StubAuthoring::default()),
            Arc::new(NoBrowserTabs),
            Arc::new(NoComputerDesktop),
            results.clone(),
        );
        let ask = |token: &str| {
            BrokerMessage::ResultSchema(BrokerResultSchemaRequest {
                token: token.into(),
            })
        };
        let hand_in = |token: &str, result: Value| {
            BrokerMessage::SubmitResult(BrokerSubmitResultRequest {
                token: token.into(),
                result,
            })
        };
        assert_eq!(serve(listener.clone(), ask("tok")).await["schema"], schema);
        assert!(serve(listener.clone(), ask("nope")).await["schema"].is_null());

        let refused = serve(listener.clone(), hand_in("tok", serde_json::json!({}))).await;
        assert_eq!(refused["accepted"], false);
        assert!(refused["errors"][0].as_str().unwrap().contains("verdict"));
        let accepted = serve(
            listener.clone(),
            hand_in("tok", serde_json::json!({"verdict": "pass"})),
        )
        .await;
        assert_eq!(accepted["accepted"], true);
        let stranger = serve(
            listener.clone(),
            hand_in("nope", serde_json::json!({"verdict": "pass"})),
        )
        .await;
        assert_eq!(stranger["accepted"], false);
        assert_eq!(
            results.seen.lock().unwrap().len(),
            2,
            "an unknown token reaches nothing"
        );
        assert!(results
            .seen
            .lock()
            .unwrap()
            .iter()
            .all(|(conn, _)| conn == "parent-conn"));
    }
}
