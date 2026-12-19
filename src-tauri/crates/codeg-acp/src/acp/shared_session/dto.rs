use std::{fmt, time::Duration};

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

pub use crate::acp::shared_session_wire::{
    SharedActiveTurnProjection, SharedQueuedPromptState, SharedQueuedPromptSummary,
    SharedSessionPhase, SharedSessionProjection, SharedTurnOutcome, MAX_QUEUE_VISIBLE_TEXT_CHARS,
};

use crate::{
    acp::connection_purpose::{ConnectionPurpose, PromptCaptureContext},
    acp::{
        delegation::route::{DelegationRoutePlan, DelegationRoutePolicy, DelegationRouteSource},
        session_attach::SessionAttachMode,
        types::{ConnectionStatus, PromptInputBlock},
    },
    models::agent::AgentType,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharedRouteCapability {
    Standard,
    RequiredCompanion,
    Fallback,
}

impl SharedRouteCapability {
    pub fn from_route_plan(plan: &DelegationRoutePlan) -> Self {
        if plan.managed
            && plan.effective == DelegationRoutePolicy::Codeg
            && plan.source == DelegationRouteSource::GlobalDefault
        {
            Self::Fallback
        } else if plan.requested == DelegationRoutePolicy::Codeg
            && plan.source == DelegationRouteSource::SessionOverride
        {
            Self::RequiredCompanion
        } else {
            Self::Standard
        }
    }

    pub(super) const fn metric_label(self) -> &'static str {
        match self {
            Self::Standard => "standard",
            Self::RequiredCompanion => "required_companion",
            Self::Fallback => "fallback",
        }
    }
}

pub const MAX_WAITING_PROMPTS: usize = 64;
pub const MAX_WAITING_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_ACTIVE_LEASES: usize = 256;
pub const MAX_CONNECT_LEDGER_ENTRIES: usize = 4_096;
pub const MAX_PROMPT_LEDGER_ENTRIES: usize = 65_536;
pub const MAX_EXPIRED_LEASE_TOMBSTONES: usize = 1_024;
pub const MAX_REPLACED_CONNECTION_TOMBSTONES: usize = 4_096;
pub const MAX_CLIENT_LABEL_LEN: usize = 128;
pub const DEFAULT_CLIENT_LEASE_TTL: Duration = Duration::from_secs(90);

#[derive(Clone, PartialEq, Eq, Hash)]
pub enum SharedSessionKey {
    Conversation(i32),
    ExternalSession {
        agent_type: AgentType,
        normalized_working_dir: String,
        external_session_id: String,
    },
    Ephemeral(String),
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SharedConfigConflictKind {
    AgentType,
    WorkingDirectory,
    ExternalSession,
    AttachMode,
    DelegationRoute,
    TerminalShell,
    Purpose,
}

#[derive(Clone, PartialEq, Eq)]
pub struct SharedLaunchIdentity {
    pub agent_type: AgentType,
    pub working_dir_fingerprint: String,
    pub external_session_id: Option<String>,
    pub attach_mode: SessionAttachMode,
    pub route_fingerprint: String,
    pub route_capability: SharedRouteCapability,
    pub terminal_shell_fingerprint: String,
    pub purpose: ConnectionPurpose,
}

impl SharedLaunchIdentity {
    #[cfg(test)]
    pub(super) fn fixture() -> Self {
        Self {
            agent_type: AgentType::Codex,
            working_dir_fingerprint: "cwd-fixture".into(),
            external_session_id: None,
            attach_mode: SessionAttachMode::Default,
            route_fingerprint: "route-fixture".into(),
            route_capability: SharedRouteCapability::Standard,
            terminal_shell_fingerprint: "shell-fixture".into(),
            purpose: ConnectionPurpose::User,
        }
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SharedMutationGuard {
    pub connection_id: String,
    pub generation: u64,
    pub lease_id: String,
}

#[derive(Clone)]
pub struct SharedPromptRequest {
    pub guard: SharedMutationGuard,
    pub client_instance_id: String,
    pub client_request_id: String,
    pub blocks: Vec<PromptInputBlock>,
    pub folder_id: Option<i32>,
    pub conversation_id: Option<i32>,
    pub client_message_id: String,
    pub capture: Option<PromptCaptureContext>,
    pub submitted_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptEnqueueResult {
    pub queue_item_id: String,
    pub enqueue_seq: u64,
    pub state: SharedQueuedPromptState,
}

#[derive(Clone)]
pub struct SharedRuntimeWorkSnapshot {
    pub event_seq: u64,
    pub status: ConnectionStatus,
    pub turn_in_flight: bool,
    pub pending_permission_id: Option<String>,
    pub pending_question_id: Option<String>,
    pub pending_plan_approval_id: Option<String>,
    pub continuation_wait: bool,
    pub active_delegations: usize,
    pub background_outstanding: u32,
    pub conversation_write_error: Option<&'static str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SharedInteractionKind {
    Permission,
    Question,
    PlanApproval,
}

impl SharedMutationGuard {
    pub fn lease_socket_binding(&self, lease_expires_at: DateTime<Utc>) -> LeaseSocketBinding {
        LeaseSocketBinding {
            connection_id: self.connection_id.clone(),
            generation: self.generation,
            lease_id: self.lease_id.clone(),
            lease_expires_at,
        }
    }
}

impl fmt::Debug for SharedMutationGuard {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SharedMutationGuard")
            .field("connection_id", &self.connection_id)
            .field("generation", &self.generation)
            .field("lease_id", &"***")
            .finish()
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SharedDisposition {
    Created,
    Attached,
}

#[derive(Clone)]
pub struct SharedSessionAttachment {
    pub connection_id: String,
    pub generation: u64,
    pub lease_id: String,
    pub lease_expires_at: DateTime<Utc>,
    pub disposition: SharedDisposition,
    pub phase: SharedSessionPhase,
}

impl fmt::Debug for SharedSessionAttachment {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("SharedSessionAttachment")
            .field("connection_id", &self.connection_id)
            .field("generation", &self.generation)
            .field("lease_id", &"***")
            .field("lease_expires_at", &self.lease_expires_at)
            .field("disposition", &self.disposition)
            .field("phase", &self.phase)
            .finish()
    }
}

#[derive(Clone)]
pub struct SharedReserveOutcome {
    pub attachment: SharedSessionAttachment,
    pub created: bool,
}

#[derive(Clone, PartialEq, Eq)]
pub struct LeaseSocketBinding {
    pub connection_id: String,
    pub generation: u64,
    pub lease_id: String,
    pub lease_expires_at: DateTime<Utc>,
}

impl fmt::Debug for LeaseSocketBinding {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("LeaseSocketBinding")
            .field("connection_id", &self.connection_id)
            .field("generation", &self.generation)
            .field("lease_id", &"***")
            .field("lease_expires_at", &self.lease_expires_at)
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DetachReason {
    ConnectionGone,
    GenerationStale,
    LeaseMissing,
    LeaseExpired,
    SessionReplaced,
    Lagged,
    ServerShutdown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LeaseRenewalOutcome {
    Renewed(LeaseSocketBinding),
    Detached(DetachReason),
}

#[derive(Clone)]
pub struct SharedReserveRequest {
    pub key: SharedSessionKey,
    pub connection_id: String,
    pub launch_identity: SharedLaunchIdentity,
    pub client_instance_id: String,
    pub device_id: String,
    pub request_id: String,
    pub retry_failed_generation: Option<u64>,
    pub now: tokio::time::Instant,
    pub now_utc: DateTime<Utc>,
}
