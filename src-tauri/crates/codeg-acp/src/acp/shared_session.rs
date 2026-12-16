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
use crate::acp::session_state::SessionState;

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
}
