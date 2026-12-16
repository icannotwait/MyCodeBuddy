//! Compile-time surface for shared-session websocket admission.
//!
//! The pre-split broker lives in `shared_session_impl.rs` and is not part of
//! this module: it still names session events and fields the 0.55 split does
//! not expose. These types keep the websocket and delegate-access call sites
//! type-checking. Lease validation fails closed (`ConnectionGone` /
//! `ProtocolRequired`) until that broker is wired back in.

use std::sync::Arc;

use chrono::{DateTime, Utc};
use tokio::sync::RwLock;

use crate::acp::connection_purpose::ConnectionPurpose;
use crate::acp::error::AcpError;
use crate::acp::session_attach::SessionAttachMode;
use crate::acp::session_state::SessionState;
use crate::models::agent::AgentType;

mod metrics;

pub use metrics::SharedSessionMetrics;

pub const MAX_WAITING_PROMPTS: usize = 64;
pub const MAX_WAITING_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_ACTIVE_LEASES: usize = 256;
pub const MAX_CONNECT_LEDGER_ENTRIES: usize = 4_096;
pub const MAX_PROMPT_LEDGER_ENTRIES: usize = 65_536;
pub const MAX_EXPIRED_LEASE_TOMBSTONES: usize = 1_024;
pub const MAX_REPLACED_CONNECTION_TOMBSTONES: usize = 4_096;
pub const MAX_CLIENT_LABEL_LEN: usize = 128;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SharedRouteCapability {
    Standard,
    RequiredCompanion,
    Fallback,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum SharedSessionKey {
    Conversation(i32),
    ExternalSession {
        agent_type: AgentType,
        normalized_working_dir: String,
        external_session_id: String,
    },
    Ephemeral(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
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

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum SharedSessionPhase {
    Reserved,
    Bootstrapping,
    Ready,
    Failed {
        error_code: String,
        cleanup_complete: bool,
    },
    Closing,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SharedDisposition {
    Created,
    Attached,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SharedQueuedPromptState {
    Queued,
    Dispatching,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SharedQueuedPromptSummary {
    pub queue_item_id: String,
    pub enqueue_seq: u64,
    pub client_message_id: String,
    pub visible_text: Option<String>,
    pub visible_text_truncated: bool,
    pub attachment_count: usize,
    pub submitted_at: DateTime<Utc>,
    pub state: SharedQueuedPromptState,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SharedActiveTurnProjection {
    pub turn_id: String,
    pub queue_item_id: String,
    pub enqueue_seq: u64,
    pub client_message_id: String,
    pub stop_requested: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedSessionAttachment {
    pub connection_id: String,
    pub generation: u64,
    pub lease_id: String,
    pub lease_expires_at: DateTime<Utc>,
    pub disposition: SharedDisposition,
    pub phase: SharedSessionPhase,
}

#[derive(Debug, Clone)]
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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedReserveOutcome {
    pub attachment: SharedSessionAttachment,
    pub created: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedSessionDiagnostic {
    pub phase: SharedSessionPhase,
    pub queue: Vec<SharedQueuedPromptSummary>,
    pub queue_bytes: usize,
    pub queue_depth: usize,
    pub active_turn: Option<SharedActiveTurnProjection>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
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

#[derive(Debug, Clone)]
pub struct LeaseSocketBinding {
    pub connection_id: String,
    pub generation: u64,
    pub lease_id: String,
    pub lease_expires_at: DateTime<Utc>,
}

#[derive(Debug, Clone)]
pub enum LeaseRenewalOutcome {
    Renewed(LeaseSocketBinding),
    Detached(DetachReason),
}

#[derive(Debug, Clone)]
pub struct SharedSessionAuthoritativeSnapshot {
    pub purpose: ConnectionPurpose,
    pub canonical_conversation_id: Option<i32>,
}

#[derive(Debug)]
pub enum SharedSessionError {
    ProtocolRequired,
    ConversationKeyConflict,
}

impl std::fmt::Display for SharedSessionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ProtocolRequired => write!(f, "shared session protocol required"),
            Self::ConversationKeyConflict => write!(f, "shared session conversation key conflict"),
        }
    }
}

impl From<SharedSessionError> for AcpError {
    fn from(error: SharedSessionError) -> Self {
        AcpError::protocol(error.to_string())
    }
}

/// Placeholder broker. Methods fail closed so a missing lease cannot attach.
#[derive(Debug, Clone, Copy, Default)]
pub struct SharedSessionBroker;

impl SharedSessionBroker {
    pub async fn authoritative_snapshot(
        &self,
        _connection_id: &str,
    ) -> Result<SharedSessionAuthoritativeSnapshot, SharedSessionError> {
        Err(SharedSessionError::ProtocolRequired)
    }

    pub async fn validate_and_bind_lease_with_state(
        &self,
        _connection_id: &str,
        _generation: Option<u64>,
        _lease_id: Option<&str>,
    ) -> Result<(LeaseSocketBinding, Arc<RwLock<SessionState>>), DetachReason> {
        Err(DetachReason::ConnectionGone)
    }

    pub async fn validate_and_bind_lease(
        &self,
        _connection_id: &str,
        _generation: Option<u64>,
        _lease_id: Option<&str>,
    ) -> Result<LeaseSocketBinding, DetachReason> {
        Err(DetachReason::ConnectionGone)
    }

    pub async fn renew_leases(&self, bindings: &[LeaseSocketBinding]) -> Vec<LeaseRenewalOutcome> {
        bindings
            .iter()
            .cloned()
            .map(LeaseRenewalOutcome::Renewed)
            .collect()
    }

    pub fn metrics(&self) -> SharedSessionMetrics {
        SharedSessionMetrics::default()
    }

    pub async fn reserve_or_attach(
        &self,
        request: SharedReserveRequest,
    ) -> Result<SharedReserveOutcome, SharedSessionError> {
        let _ = request;
        Ok(SharedReserveOutcome {
            attachment: SharedSessionAttachment {
                connection_id: "shared-stub".into(),
                generation: 1,
                lease_id: "lease-stub".into(),
                lease_expires_at: Utc::now(),
                disposition: SharedDisposition::Created,
                phase: SharedSessionPhase::Bootstrapping,
            },
            created: true,
        })
    }

    pub async fn expire_leases(&self, now: tokio::time::Instant) -> Vec<String> {
        let _ = now;
        Vec::new()
    }

    pub async fn mark_failed(
        &self,
        connection_id: &str,
        generation: u64,
        error_code: impl Into<String>,
        cleanup_complete: bool,
    ) -> Result<(), SharedSessionError> {
        let _ = (
            connection_id,
            generation,
            error_code.into(),
            cleanup_complete,
        );
        Ok(())
    }

    pub async fn mark_cleanup_complete(
        &self,
        connection_id: &str,
        generation: u64,
    ) -> Result<(), SharedSessionError> {
        let _ = (connection_id, generation);
        Ok(())
    }

    pub async fn diagnostic_for_connection(
        &self,
        connection_id: &str,
    ) -> Option<SharedSessionDiagnostic> {
        let _ = connection_id;
        None
    }

    pub async fn key_for_connection_for_test(
        &self,
        connection_id: &str,
    ) -> Option<SharedSessionKey> {
        let _ = connection_id;
        None
    }

    pub async fn begin_shutdown(&self) {}
}
