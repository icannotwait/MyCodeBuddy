// Extracted shared-session manager types from the pre-merge manager.
const TEARDOWN_MAP_WAIT_PRIMARY: Duration = Duration::from_secs(2);
const TEARDOWN_MAP_WAIT_EXTENDED: Duration = Duration::from_secs(2);

#[derive(Clone)]
pub struct SharedConnectLaunch {
    pub database: sea_orm::DatabaseConnection,
    pub key: SharedSessionKey,
    pub conversation_id: Option<i32>,
    pub folder_id: Option<i32>,
    pub launch_identity: SharedLaunchIdentity,
    pub agent_type: AgentType,
    pub working_dir: Option<String>,
    pub external_session_id: Option<String>,
    pub launch_inputs: AcpLaunchInputs,
    pub emitter: EventEmitter,
    pub preferred_mode_id: Option<String>,
    pub preferred_config_values: BTreeMap<String, String>,
    pub launch_context: ConnectionLaunchContext,
    pub session_attach_mode: crate::acp::session_attach::SessionAttachMode,
    pub device_id: String,
    pub client_instance_id: String,
    pub request_id: String,
    pub retry_failed_generation: Option<u64>,
}

#[async_trait::async_trait]
pub trait SharedSpawnDriver: Send + Sync {
    async fn start(
        &self,
        connection_id: String,
        launch: SharedConnectLaunch,
        existing_public_state: Option<Arc<RwLock<SessionState>>>,
    ) -> Result<RegisteredSpawnAttempt, AcpError>;
}

#[derive(Debug, PartialEq, Eq)]
enum SharedBootstrapAction {
    Ready,
    AllowedFallback(RouteDegradedReason),
    Fail(SharedSessionError),
}

fn map_route_failure(reason: RouteDegradedReason) -> SharedSessionError {
    match reason {
        RouteDegradedReason::NativeSuppressionUnsupported
        | RouteDegradedReason::NativeSuppressionInvalid
        | RouteDegradedReason::CompanionBinaryUnavailable
        | RouteDegradedReason::AgentMcpUnsupported
        | RouteDegradedReason::CompanionInitializationFailed => {
            SharedSessionError::CompanionInitializationFailed
        }
    }
}

fn shared_bootstrap_action(
    plan: &DelegationRoutePlan,
    outcome: RouteBootstrapOutcome,
) -> SharedBootstrapAction {
    match outcome {
        RouteBootstrapOutcome::Ready => SharedBootstrapAction::Ready,
        RouteBootstrapOutcome::RouteSpecific(reason)
            if plan.requested == DelegationRoutePolicy::Codeg
                && plan.source == DelegationRouteSource::SessionOverride =>
        {
            SharedBootstrapAction::Fail(map_route_failure(reason))
        }
        RouteBootstrapOutcome::RouteSpecific(reason)
            if plan.managed
                && plan.effective == DelegationRoutePolicy::Codeg
                && plan.source == DelegationRouteSource::GlobalDefault =>
        {
            SharedBootstrapAction::AllowedFallback(reason)
        }
        RouteBootstrapOutcome::RouteSpecific(reason) => {
            SharedBootstrapAction::Fail(map_route_failure(reason))
        }
        RouteBootstrapOutcome::Fatal(_) => {
            SharedBootstrapAction::Fail(SharedSessionError::SessionUnavailable)
        }
    }
}

fn shared_projection(
    generation: u64,
    phase: SharedSessionPhase,
    lease_expires_at: Option<chrono::DateTime<chrono::Utc>>,
) -> SharedSessionProjection {
    SharedSessionProjection {
        generation,
        phase,
        queue: Vec::new(),
        active_turn: None,
        lease_expires_at,
        expired_lease_tombstone_count: 0,
    }
}

fn shared_registration_error(error: AcpError) -> SharedSessionError {
    match error {
        AcpError::Shared { code, .. } => shared_error_from_code(code),
        AcpError::RouteUnavailable => SharedSessionError::CompanionInitializationFailed,
        _ => SharedSessionError::SessionUnavailable,
    }
}

fn shared_error_from_code(code: &str) -> SharedSessionError {
    match code {
        "shared_session_protocol_required" => SharedSessionError::ProtocolRequired,
        "shared_session_generation_stale" => SharedSessionError::GenerationStale,
        "shared_session_closing" => SharedSessionError::Closing,
        "shared_session_cleanup_in_progress" => SharedSessionError::CleanupInProgress,
        "client_lease_missing" => SharedSessionError::LeaseMissing,
        "client_lease_expired" => SharedSessionError::LeaseExpired,
        "client_lease_capacity_exceeded" => SharedSessionError::ClientLeaseCapacityExceeded,
        "connect_idempotency_capacity_exceeded" => {
            SharedSessionError::ConnectLedgerCapacityExceeded
        }
        "prompt_idempotency_capacity_exceeded" => SharedSessionError::PromptLedgerCapacityExceeded,
        "prompt_queue_full" => SharedSessionError::PromptQueueFull,
        "idempotency_key_conflict" => SharedSessionError::IdempotencyKeyConflict,
        "queue_item_not_found" => SharedSessionError::QueueItemNotFound,
        "queue_item_already_dispatching" => SharedSessionError::QueueItemAlreadyDispatching,
        "interaction_already_resolved" => SharedSessionError::InteractionAlreadyResolved,
        "stale_turn" => SharedSessionError::StaleTurn,
        "companion_initialization_failed" => SharedSessionError::CompanionInitializationFailed,
        "shared_session_conversation_key_conflict" => SharedSessionError::ConversationKeyConflict,
        "invalid_shared_session_field" => SharedSessionError::InvalidField {
            field: "shared_session",
        },
        "shared_session_config_conflict" => SharedSessionError::ConfigConflict {
            connection_id: String::new(),
            conflict_kind: SharedConfigConflictKind::AgentType,
        },
        _ => SharedSessionError::SessionUnavailable,
    }
}

fn stable_dispatch_error(error: &AcpError) -> &'static str {
    match error.code() {
        Some(
            code @ ("workflow_v2_retired"
            | "legacy_completion_protocol_read_only"
            | "unsupported_completion_protocol"
            | "workflow_identity_corrupt"
            | "delegate_viewer_only"),
        ) => code,
        _ => "session_unavailable",
    }
}

fn stable_conversation_write_error(error: &WorkflowStoreError) -> &'static str {
    match error.code() {
        code @ ("workflow_v2_retired"
        | "workflow_identity_corrupt"
        | "legacy_completion_protocol_read_only"
        | "unsupported_completion_protocol") => code,
        _ => "session_unavailable",
    }
}

#[cfg(test)]
#[derive(Clone)]
#[allow(dead_code)]
struct DisconnectFinalCasHook {
    reached: Arc<tokio::sync::Notify>,
    resume: Arc<tokio::sync::Notify>,
}

#[cfg(test)]
#[derive(Clone)]
#[allow(dead_code)]
struct AdmissionInsertHold {
    reached: Arc<tokio::sync::Notify>,
    resume: Arc<tokio::sync::Notify>,
}

#[cfg(test)]
#[derive(Clone)]
#[allow(dead_code)]
struct RebindAfterSnapshotHook {
    reached: Arc<tokio::sync::Notify>,
    resume: Arc<tokio::sync::Notify>,
}

#[cfg(test)]
#[derive(Clone)]
struct SharedEnqueueFinalizeHook {
    reached: Arc<tokio::sync::Barrier>,
    resume: Arc<tokio::sync::Barrier>,
}

#[cfg(test)]
#[derive(Clone)]
struct SharedEnqueuePublicationHook {
    reached: Arc<tokio::sync::Barrier>,
    resume: Arc<tokio::sync::Barrier>,
}

pub(crate) enum SharedControlAdmissionError {
    DefinitelyNotAdmitted(AcpError),
    MayHaveBeenAdmitted(AcpError),
    InteractionAlreadyResolved { local_error: Option<AcpError> },
}

impl SharedControlAdmissionError {
    fn into_error(self) -> AcpError {
        match self {
            Self::DefinitelyNotAdmitted(error) | Self::MayHaveBeenAdmitted(error) => error,
            Self::InteractionAlreadyResolved { local_error } => {
                local_error.unwrap_or_else(|| SharedSessionError::InteractionAlreadyResolved.into())
            }
        }
    }

    fn into_local_result(self) -> Result<(), AcpError> {
        match self {
            Self::DefinitelyNotAdmitted(error) | Self::MayHaveBeenAdmitted(error) => Err(error),
            Self::InteractionAlreadyResolved { local_error } => match local_error {
                Some(error) => Err(error),
                None => Ok(()),
            },
        }
    }
}

#[async_trait::async_trait]
pub(crate) trait SharedControlAdapter: Send + Sync {
    async fn cancel(
        &self,
        manager: &ConnectionManager,
        db: &DatabaseConnection,
        connection_id: &str,
        claim: &crate::acp::shared_session::SharedStopClaim,
    ) -> Result<(), SharedControlAdmissionError>;

    async fn respond_permission(
        &self,
        manager: &ConnectionManager,
        connection_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<(), SharedControlAdmissionError>;

    async fn answer_question(
        &self,
        manager: &ConnectionManager,
        connection_id: &str,
        question_id: &str,
        answer: QuestionAnswer,
    ) -> Result<(), SharedControlAdmissionError>;

    async fn answer_plan_approval(
        &self,
        manager: &ConnectionManager,
        connection_id: &str,
        approval_id: &str,
        answer: PlanApprovalAnswer,
    ) -> Result<(), SharedControlAdmissionError>;
}

struct ManagerSharedControlAdapter;

#[async_trait::async_trait]
impl SharedControlAdapter for ManagerSharedControlAdapter {
    async fn cancel(
        &self,
        manager: &ConnectionManager,
        db: &DatabaseConnection,
        connection_id: &str,
        claim: &crate::acp::shared_session::SharedStopClaim,
    ) -> Result<(), SharedControlAdmissionError> {
        manager
            .cancel_with_admission(db, connection_id, Some(claim))
            .await
    }

    async fn respond_permission(
        &self,
        manager: &ConnectionManager,
        connection_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<(), SharedControlAdmissionError> {
        manager
            .respond_permission_with_admission(
                connection_id,
                request_id,
                option_id,
                PermissionAnswerOrigin::User,
            )
            .await
    }

    async fn answer_question(
        &self,
        manager: &ConnectionManager,
        connection_id: &str,
        question_id: &str,
        answer: QuestionAnswer,
    ) -> Result<(), SharedControlAdmissionError> {
        manager
            .answer_question_with_admission(connection_id, question_id, answer)
            .await
    }

    async fn answer_plan_approval(
        &self,
        manager: &ConnectionManager,
        connection_id: &str,
        approval_id: &str,
        answer: PlanApprovalAnswer,
    ) -> Result<(), SharedControlAdmissionError> {
        manager
            .answer_plan_approval_with_admission(
                connection_id,
                approval_id,
                answer,
                crate::acp::types::AnswerOrigin::User,
            )
            .await
            .map(|_| ())
    }
}

struct AdmissionState {
    accepting: bool,
    in_flight: usize,
}

/// Process-wide ACP connection admission. Closed by
/// [`ConnectionManager::begin_shutdown`]; RAII permits keep in-flight
/// creates visible until they insert into the map or fail.
pub struct ConnectionAdmissionGate {
    state: std::sync::Mutex<AdmissionState>,
    drained: tokio::sync::Notify,
}

/// Held from the start of a create/spawn path until the connection is in
/// the manager map or the attempt fails.
pub struct ConnectionAdmissionPermit {
    gate: Arc<ConnectionAdmissionGate>,
}

impl ConnectionAdmissionGate {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: std::sync::Mutex::new(AdmissionState {
                accepting: true,
                in_flight: 0,
            }),
            drained: tokio::sync::Notify::new(),
        })
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, AdmissionState> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn admit(self: &Arc<Self>) -> Result<ConnectionAdmissionPermit, AcpError> {
        let mut state = self.lock_state();
        if !state.accepting {
            return Err(AcpError::ServerShuttingDown);
        }
        state.in_flight += 1;
        Ok(ConnectionAdmissionPermit {
            gate: Arc::clone(self),
        })
    }

    fn ensure_accepting(&self) -> Result<(), AcpError> {
        if self.lock_state().accepting {
            Ok(())
        } else {
            Err(AcpError::ServerShuttingDown)
        }
    }

    fn close(&self) {
        let mut state = self.lock_state();
        state.accepting = false;
        let idle = state.in_flight == 0;
        drop(state);
        if idle {
            self.drained.notify_waiters();
        }
    }

    async fn close_and_wait(&self) {
        self.close();
        self.wait_until_idle().await;
    }

    async fn wait_until_idle(&self) {
        loop {
            let notified = self.drained.notified();
            if self.lock_state().in_flight == 0 {
                return;
            }
            notified.await;
        }
    }

    fn snapshot(&self) -> (bool, usize) {
        let state = self.lock_state();
        (state.accepting, state.in_flight)
    }

    fn release(&self) {
        let mut state = self.lock_state();
        state.in_flight = state.in_flight.saturating_sub(1);
        let notify = !state.accepting;
        drop(state);
        if notify {
            self.drained.notify_waiters();
        }
    }
}

impl Drop for ConnectionAdmissionPermit {
    fn drop(&mut self) {
        self.gate.release();
    }
}
