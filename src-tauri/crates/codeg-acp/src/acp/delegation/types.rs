//! Fork delegation types.
//!
//! Wire types shared with `codeg-mcp` stay in `codeg-protocol`. This module
//! re-exports those and adds the fork-only reports, admission tickets, and
//! join/recovery shapes the pre-split broker used. `DelegationTaskReport` is
//! defined here so the extra watchdog and recovery fields do not leak into
//! the protocol crate.

use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::models::AgentType;

/// MCP tool name for a fresh delegation. Fingerprints and companion schemas
/// share this literal.
pub const DELEGATE_TO_AGENT_TOOL: &str = "delegate_to_agent";

use crate::acp::delegation::attention::AttentionResolutionCode;
use crate::acp::delegation::recovery_policy::{
    RecoveryDecision, RecoveryDisposition, ReplacementReason,
};

pub use codeg_protocol::acp::delegation::types::{
    delegation_target_from_args, AgentDelegationDefaults, AssistantRef, BlockedKind, BlockedOn,
    DelegationAssistant, DelegationError, DelegationOutcome, DelegationProgress, DelegationRequest,
    DelegationSuccess, DelegationTarget, DelegationTargetError, ResumeDelegationRequest, StepMark,
    TaskStatus, TokenUsage, LAST_STEP_CAP, MAX_STEP_MARKS,
};

pub(crate) fn is_canonical_uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok_and(|parsed| parsed.to_string() == value)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrchestrationBindingV1 {
    pub schema_version: u32,
    pub namespace: String,
    pub generation: u32,
    pub route_fingerprint: String,
}

/// Pre-split continuation body. The live broker resumes through
/// [`ResumeDelegationRequest`]; this shape is what the session-reuse and
/// completion-protocol integration tests still build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContinueDelegationRequest {
    pub parent_connection_id: String,
    pub parent_conversation_id: i32,
    pub parent_tool_use_id: String,
    pub target_task_id: String,
    pub task: String,
    pub work_unit_key: Option<String>,
    pub external_handle: Option<String>,
    pub correlation_id: Option<String>,
    pub dispatch_intent_id: Option<String>,
    pub admission_ticket: Option<String>,
    pub recovery_authorization_id: Option<String>,
    pub orchestration_binding: Option<OrchestrationBindingV1>,
}

impl OrchestrationBindingV1 {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.schema_version != 1 {
            return Err("schema_version must be 1");
        }
        let namespace = self.namespace.as_bytes();
        if namespace.is_empty()
            || namespace.len() > 64
            || !namespace[0].is_ascii_lowercase()
            || !namespace[1..]
                .iter()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
        {
            return Err("namespace is invalid");
        }
        if self.generation == 0 {
            return Err("generation must be positive");
        }
        let fingerprint = self.route_fingerprint.as_bytes();
        if fingerprint.len() != 71
            || !fingerprint.starts_with(b"sha256:")
            || !fingerprint[7..]
                .iter()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
        {
            return Err("route_fingerprint is invalid");
        }
        Ok(())
    }
}

/// Strict cross-runtime input for the ticket-v1 request fingerprint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TicketV1PendingCall {
    pub schema_version: u32,
    pub tool_name: String,
    pub task: String,
    pub working_dir: Option<String>,
    pub work_unit_key: Option<String>,
    pub replaces_task_id: Option<String>,
    pub replacement_reason: Option<String>,
    pub target_task_id: Option<String>,
    pub agent_type: String,
    pub profile_id: Option<String>,
    pub orchestration_binding: Option<OrchestrationBindingV1>,
    pub dispatch_intent_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct AdmissionTicketV1Request {
    pub dispatch_intent_id: String,
    pub admission_ticket: String,
}

#[allow(dead_code)]
pub(crate) fn parse_admission_ticket_v1_request(
    input: &serde_json::Value,
) -> Result<Option<AdmissionTicketV1Request>, &'static str> {
    match (
        input.get("dispatch_intent_id"),
        input.get("admission_ticket"),
    ) {
        (None, None) => Ok(None),
        (Some(serde_json::Value::String(intent)), Some(serde_json::Value::String(ticket)))
            if is_canonical_uuid(intent) && is_canonical_uuid(ticket) =>
        {
            Ok(Some(AdmissionTicketV1Request {
                dispatch_intent_id: intent.clone(),
                admission_ticket: ticket.clone(),
            }))
        }
        _ => Err(
            "dispatch_intent_id and admission_ticket must be canonical lowercase UUIDs supplied together",
        ),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) struct TicketV1AdmissionCandidate {
    pub dispatch_intent_id: String,
    pub admission_ticket: String,
    pub request_fingerprint: String,
}

pub const ORCHESTRATION_BINDING_DEFAULT_LIMIT: u16 = 100;
pub const ORCHESTRATION_BINDING_MAX_LIMIT: u16 = 200;

fn default_orchestration_binding_limit() -> u16 {
    ORCHESTRATION_BINDING_DEFAULT_LIMIT
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OrchestrationBindingDelivery {
    Page,
    Artifact,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdmissionIntentKind {
    First,
    Continue,
    Replacement,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AdmissionIntentV1 {
    pub schema_version: u32,
    pub dispatch_intent_id: String,
    pub request_fingerprint: String,
    pub kind: AdmissionIntentKind,
    pub work_unit_key: String,
    pub agent_type: String,
    pub profile_id: Option<String>,
    pub target_task_id: Option<String>,
    pub replacement_reason: Option<String>,
    pub orchestration_binding: Option<OrchestrationBindingV1>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AdmissionIntentV1Wire {
    schema_version: u32,
    dispatch_intent_id: String,
    request_fingerprint: String,
    kind: AdmissionIntentKind,
    work_unit_key: String,
    agent_type: String,
    profile_id: serde_json::Value,
    target_task_id: serde_json::Value,
    replacement_reason: serde_json::Value,
    orchestration_binding: serde_json::Value,
}

impl<'de> Deserialize<'de> for AdmissionIntentV1 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = AdmissionIntentV1Wire::deserialize(deserializer)?;
        let profile_id: Option<String> =
            serde_json::from_value(wire.profile_id).map_err(serde::de::Error::custom)?;
        let target_task_id: Option<String> =
            serde_json::from_value(wire.target_task_id).map_err(serde::de::Error::custom)?;
        let replacement_reason: Option<String> =
            serde_json::from_value(wire.replacement_reason).map_err(serde::de::Error::custom)?;
        let orchestration_binding: Option<OrchestrationBindingV1> =
            serde_json::from_value(wire.orchestration_binding).map_err(serde::de::Error::custom)?;
        let intent = Self {
            schema_version: wire.schema_version,
            dispatch_intent_id: wire.dispatch_intent_id,
            request_fingerprint: wire.request_fingerprint,
            kind: wire.kind,
            work_unit_key: wire.work_unit_key,
            agent_type: wire.agent_type,
            profile_id,
            target_task_id,
            replacement_reason,
            orchestration_binding,
        };
        intent.validate().map_err(serde::de::Error::custom)?;
        Ok(intent)
    }
}

impl AdmissionIntentV1 {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.schema_version != 1 {
            return Err("schema_version must be 1");
        }
        if !is_canonical_uuid(&self.dispatch_intent_id) {
            return Err("dispatch_intent_id must be a canonical lowercase UUID");
        }
        let fingerprint = self.request_fingerprint.as_bytes();
        if fingerprint.len() != 64
            || !fingerprint
                .iter()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(byte))
        {
            return Err("request_fingerprint must be lowercase SHA-256 hex");
        }
        if self.work_unit_key.is_empty()
            || self.work_unit_key.trim() != self.work_unit_key
            || self.work_unit_key.chars().count() > 200
        {
            return Err("work_unit_key is invalid");
        }
        let agent_type =
            AgentType::from_untrusted_wire(&self.agent_type).ok_or("agent_type is invalid")?;
        if agent_type.as_wire() != self.agent_type {
            return Err("agent_type is invalid");
        }
        if self
            .profile_id
            .as_ref()
            .is_some_and(|profile_id| profile_id.is_empty() || profile_id.trim() != profile_id)
        {
            return Err("profile_id is invalid");
        }
        if let Some(binding) = self.orchestration_binding.as_ref() {
            binding.validate()?;
        }
        match self.kind {
            AdmissionIntentKind::First
                if self.target_task_id.is_none() && self.replacement_reason.is_none() => {}
            AdmissionIntentKind::Continue
                if self
                    .target_task_id
                    .as_deref()
                    .is_some_and(is_canonical_uuid)
                    && self.replacement_reason.is_none() => {}
            AdmissionIntentKind::Replacement
                if self
                    .target_task_id
                    .as_deref()
                    .is_some_and(is_canonical_uuid)
                    && self
                        .replacement_reason
                        .as_deref()
                        .and_then(ReplacementReason::parse)
                        .is_some() => {}
            _ => return Err("admission operation fields are invalid"),
        }
        Ok(())
    }

    pub fn canonical_digest(&self) -> String {
        let bytes =
            serde_json::to_vec(self).expect("admission intent contains serializable fields");
        let digest = Sha256::digest(bytes);
        digest.iter().map(|byte| format!("{byte:02x}")).collect()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum AdmissionPreparation {
    Prepared {
        protocol: String,
        dispatch_intent_id: String,
        ticket: String,
        expires_at: DateTime<Utc>,
    },
    AlreadyAdmitted {
        protocol: String,
        dispatch_intent_id: String,
        task_id: String,
    },
}

impl AdmissionPreparation {
    pub(crate) fn prepared(
        dispatch_intent_id: String,
        ticket: String,
        expires_at: DateTime<Utc>,
    ) -> Self {
        Self::Prepared {
            protocol: "ticket_v1".into(),
            dispatch_intent_id,
            ticket,
            expires_at,
        }
    }

    pub(crate) fn already_admitted(dispatch_intent_id: String, task_id: String) -> Self {
        Self::AlreadyAdmitted {
            protocol: "ticket_v1".into(),
            dispatch_intent_id,
            task_id,
        }
    }
}

/// Strict companion-facing input; the broker continues to receive page DTOs.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrchestrationBindingToolRequest {
    pub namespace: String,
    pub delivery: Option<OrchestrationBindingDelivery>,
    pub limit: Option<u16>,
    pub snapshot_id: Option<String>,
    pub cursor: Option<String>,
    pub admission_intent: Option<AdmissionIntentV1>,
}

/// Strict MCP input for a first page or continuation of one binding snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OrchestrationBindingQueryRequest {
    pub namespace: String,
    #[serde(default = "default_orchestration_binding_limit")]
    pub limit: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

impl OrchestrationBindingQueryRequest {
    pub fn validate(&self) -> Result<(), OrchestrationBindingQueryError> {
        let namespace = self.namespace.as_bytes();
        if namespace.is_empty()
            || namespace.len() > 64
            || !namespace[0].is_ascii_lowercase()
            || !namespace[1..]
                .iter()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
        {
            return Err(OrchestrationBindingQueryError::Invalid);
        }
        if !(1..=ORCHESTRATION_BINDING_MAX_LIMIT).contains(&self.limit) {
            return Err(OrchestrationBindingQueryError::Invalid);
        }
        match (&self.snapshot_id, &self.cursor) {
            (None, None) => {}
            (Some(snapshot_id), Some(cursor)) => {
                let parsed = uuid::Uuid::parse_str(snapshot_id)
                    .map_err(|_| OrchestrationBindingQueryError::Invalid)?;
                if parsed.to_string() != *snapshot_id
                    || cursor.is_empty()
                    || cursor.len() > 128
                    || !cursor
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
                {
                    return Err(OrchestrationBindingQueryError::Invalid);
                }
            }
            _ => return Err(OrchestrationBindingQueryError::Invalid),
        }
        Ok(())
    }
}

/// Approved durable identity for one selected delegation run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegationOrchestrationBindingRun {
    pub task_id: String,
    pub root_task_id: String,
    pub previous_task_id: Option<String>,
    pub lineage_root_task_id: String,
    pub replaced_task_id: Option<String>,
    pub replacement_reason: Option<String>,
    pub generic_generation: u64,
    pub work_unit_key: Option<String>,
    pub child_conversation_id: i32,
    pub agent_type: String,
    pub profile_id: Option<String>,
    pub status: String,
    pub orchestration_binding: Option<OrchestrationBindingV1>,
}

/// One raw, replayable page from a process-local parent-scoped snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegationOrchestrationBindingPage {
    pub schema_version: u32,
    pub namespace: String,
    pub snapshot_id: String,
    pub snapshot_revision: String,
    pub snapshot_created_at: DateTime<Utc>,
    pub snapshot_expires_at: DateTime<Utc>,
    pub total_rows: u64,
    pub page_start: u64,
    pub request_cursor: Option<String>,
    pub runs: Vec<DelegationOrchestrationBindingRun>,
    pub next_cursor: Option<String>,
    pub complete: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrchestrationBindingFirstPageEnvelope {
    pub page: DelegationOrchestrationBindingPage,
    pub admission: AdmissionPreparation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BindingEvidenceV1 {
    pub schema_version: u32,
    pub pages: Vec<DelegationOrchestrationBindingPage>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrchestrationBindingArtifactDescriptor {
    pub schema_version: u32,
    pub delivery: String,
    pub namespace: String,
    pub snapshot_id: String,
    pub snapshot_revision: String,
    pub snapshot_created_at: DateTime<Utc>,
    pub snapshot_expires_at: DateTime<Utc>,
    pub total_rows: u64,
    pub artifact_path: String,
    pub artifact_format: String,
    pub artifact_bytes: u64,
    pub artifact_sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum OrchestrationBindingQueryError {
    #[error("invalid orchestration binding query")]
    Invalid,
    #[error("orchestration binding query exceeds the row limit")]
    TooLarge,
    #[error("orchestration binding query failed")]
    Failed,
    #[error("orchestration binding snapshot is stale")]
    SnapshotStale,
    #[error("orchestration binding artifact I/O failed")]
    ArtifactIoFailed,
    #[error("orchestration binding artifact exceeds the byte limit")]
    ArtifactTooLarge,
    #[error("orchestration binding artifact result exceeds the transport limit")]
    ArtifactResultTooLarge,
    #[error("invalid orchestration admission intent")]
    AdmissionIntentInvalid,
    #[error("delegation dispatch intent conflicts with an existing run")]
    DispatchIntentConflict,
}

impl OrchestrationBindingQueryError {
    pub fn code(self) -> &'static str {
        match self {
            Self::Invalid => "orchestration_binding_query_invalid",
            Self::TooLarge => "orchestration_binding_query_too_large",
            Self::Failed => "orchestration_binding_query_failed",
            Self::SnapshotStale => "orchestration_binding_snapshot_stale",
            Self::ArtifactIoFailed => "orchestration_binding_artifact_io_failed",
            Self::ArtifactTooLarge => "orchestration_binding_artifact_too_large",
            Self::ArtifactResultTooLarge => "orchestration_binding_artifact_result_too_large",
            Self::AdmissionIntentInvalid => "orchestration_admission_intent_invalid",
            Self::DispatchIntentConflict => "delegation_dispatch_intent_conflict",
        }
    }
}

/// Soft-watchdog health for a **running** Broker task only. Terminal tasks
/// have no observation. Observe-only — never a lifecycle / terminal state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskObservation {
    Active,
    Stalled,
    WaitingInput,
}

/// Snapshot published by the soft supervisor when observation or timestamps
/// change. `stalled_since` is `last_agent_activity_at + threshold` (not scan time).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObservationSnapshot {
    pub observation: TaskObservation,
    pub last_agent_activity_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stalled_since: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DelegationRecoveryProjection {
    pub disposition: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proposed_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement_reason: Option<ReplacementReason>,
    pub cause_code: String,
    pub risk_class: String,
    pub authorization_required: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowRetirementNavigation {
    pub source_conversation_id: Option<i32>,
    pub successor_conversation_id: Option<i32>,
    pub can_create_simple_successor: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DelegationTaskReportExtension {
    Recovery {
        recovery: DelegationRecoveryProjection,
    },
    WorkflowRetirement {
        workflow_retirement: WorkflowRetirementNavigation,
    },
    IdempotentReplay {
        idempotent_replay: bool,
    },
}

impl<'de> Deserialize<'de> for DelegationRecoveryProjection {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        struct WireProjection {
            disposition: String,
            proposed_action: Option<String>,
            replacement_reason: Option<String>,
            cause_code: String,
            risk_class: String,
            authorization_required: bool,
        }

        let wire = WireProjection::deserialize(deserializer)?;
        let replacement_reason = match wire.replacement_reason.as_deref() {
            Some(value) => Some(
                ReplacementReason::parse(value)
                    .ok_or_else(|| serde::de::Error::custom("invalid replacement_reason"))?,
            ),
            None => None,
        };
        Ok(Self {
            disposition: wire.disposition,
            proposed_action: wire.proposed_action,
            replacement_reason,
            cause_code: wire.cause_code,
            risk_class: wire.risk_class,
            authorization_required: wire.authorization_required,
        })
    }
}

impl From<&RecoveryDecision> for DelegationRecoveryProjection {
    fn from(decision: &RecoveryDecision) -> Self {
        fn stable_name<T: Serialize>(value: &T) -> String {
            serde_json::to_value(value)
                .ok()
                .and_then(|value| value.as_str().map(str::to_string))
                .unwrap_or_else(|| "unknown".to_string())
        }

        let authorization_required = decision.requires_authorization();
        let (disposition, proposed_action, replacement_reason) = match &decision.disposition {
            RecoveryDisposition::Continue { .. } => (
                if authorization_required {
                    "confirmation_required"
                } else {
                    "continue"
                },
                Some("continue".to_string()),
                None,
            ),
            RecoveryDisposition::FreshDispatch => (
                if authorization_required {
                    "confirmation_required"
                } else {
                    "fresh_dispatch"
                },
                Some("fresh_dispatch".to_string()),
                None,
            ),
            RecoveryDisposition::Replace { replacement_reason } => (
                if authorization_required {
                    "confirmation_required"
                } else {
                    "replace"
                },
                Some("replace".to_string()),
                Some(replacement_reason.clone()),
            ),
            RecoveryDisposition::Stop { code } => {
                return Self {
                    disposition: stable_name(code),
                    proposed_action: None,
                    replacement_reason: None,
                    cause_code: stable_name(&decision.cause_code),
                    risk_class: stable_name(&decision.risk_class),
                    authorization_required: false,
                };
            }
            RecoveryDisposition::InconsistentDurableState => {
                ("inconsistent_durable_state", None, None)
            }
        };
        Self {
            disposition: disposition.to_string(),
            proposed_action,
            replacement_reason,
            cause_code: stable_name(&decision.cause_code),
            risk_class: stable_name(&decision.risk_class),
            authorization_required,
        }
    }
}

/// Unified response the broker hands the listener for every delegation tool
/// (`delegate_to_agent` / `get_delegation_status` / `cancel_delegation`). The
/// listener serializes it into `BrokerResponse.outcome`; the companion renders
/// it into the MCP `CallToolResult` (with `structuredContent` carrying this
/// whole shape so the frontend can read `status` and distinguish a running ack
/// from a terminal outcome).
///
/// Fields are all optional except `status` so one type can describe a running
/// ack (ids + `Running`), a completed result (`text` + `duration_ms`), a
/// failure (`error_code` + `message`), and a setup failure (`task_id: None`).
///
/// Soft-watchdog fields (`observation`, `last_agent_activity_at`,
/// `stalled_since`) appear **only** on `Running` reports when the supervisor
/// has published a snapshot; terminal and unknown reports omit them on the wire.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DelegationTaskReport {
    /// Broker `call_id` (UUID) identifying the task. `None` only when setup
    /// failed before a task was registered (no id to track).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,
    /// Prior task id when this running acknowledgement reused an existing
    /// child session through `continue_delegation`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continued_from_task_id: Option<String>,
    /// Present and true only for a successful continuation after the external
    /// session id was verified unchanged by resume/load.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reused_session: Option<bool>,
    pub status: TaskStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_conversation_id: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<AgentType>,
    /// Completed result text (capped; open the child session for the full
    /// output). Only set for `Completed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// Wire-stable error code for `Failed` / `Canceled` (mirrors
    /// `DelegationOutcome::Err.code`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    /// Human-readable note: the failure message, or a hint like
    /// "running in background" / "result not cached; open child session N".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// Soft-watchdog health. Present only on `Running` when observed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub observation: Option<TaskObservation>,
    /// Last child agent activity timestamp from the observation cache.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_agent_activity_at: Option<DateTime<Utc>>,
    /// Stall start (`last_agent_activity_at + threshold`); only when stalled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stalled_since: Option<DateTime<Utc>>,
    #[serde(default, flatten, skip_serializing_if = "Option::is_none")]
    pub recovery: Option<DelegationTaskReportExtension>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked_on: Option<BlockedOn>,
    /// The assistant the task runs as, beside its `agent_type`; absent for a
    /// plain agent delegation. The name is the one the task started with — the
    /// card prefers the assistant's current name when it knows the row.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_id: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assistant_name: Option<String>,
    /// The owner's assistant it runs as (its uid); absent for a plain agent
    /// delegation, and for one from before them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bot: Option<String>,
    /// The child's tool-call progress: live on a `Running` report, as it
    /// stood at the end on a terminal one. Absent when the child called no
    /// tool, or the session it ran in is no longer in memory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<DelegationProgress>,
}

impl DelegationTaskReport {
    pub fn recovery_projection(&self) -> Option<&DelegationRecoveryProjection> {
        match self.recovery.as_ref() {
            Some(DelegationTaskReportExtension::Recovery { recovery }) => Some(recovery),
            _ => None,
        }
    }

    pub fn workflow_retirement(&self) -> Option<&WorkflowRetirementNavigation> {
        match self.recovery.as_ref() {
            Some(DelegationTaskReportExtension::WorkflowRetirement {
                workflow_retirement,
            }) => Some(workflow_retirement),
            _ => None,
        }
    }

    pub fn is_idempotent_replay(&self) -> bool {
        matches!(
            self.recovery.as_ref(),
            Some(DelegationTaskReportExtension::IdempotentReplay {
                idempotent_replay: true
            })
        )
    }

    /// Stamp the assistant identity onto a report built without it. An
    /// `Unknown` report is left alone: it answers a task the caller does not
    /// own (or that never existed), and must not name whoever it belongs to.
    pub fn with_assistant(mut self, assistant: Option<&AssistantRef>) -> Self {
        if let Some(a) = assistant {
            if self.status != TaskStatus::Unknown {
                // One of the owner's assistants is named by its uid; its row
                // id is no `assistant_id` a caller could pass back — that
                // names a collaboration settings' assistant (another one).
                self.assistant_id = match a.bot_uid {
                    Some(_) => None,
                    None => Some(a.id),
                };
                self.assistant_name = Some(a.name.clone());
                self.bot = a.bot_uid.clone();
            }
        }
        self
    }
}

impl Default for DelegationTaskReport {
    fn default() -> Self {
        Self {
            task_id: None,
            continued_from_task_id: None,
            reused_session: None,
            status: TaskStatus::Unknown,
            child_conversation_id: None,
            agent_type: None,
            text: None,
            error_code: None,
            message: None,
            duration_ms: None,
            observation: None,
            last_agent_activity_at: None,
            stalled_since: None,
            recovery: None,
            blocked_on: None,
            assistant_id: None,
            assistant_name: None,
            bot: None,
            progress: None,
        }
    }
}

/// Caller-facing warning when a prior prompt may already have executed
/// (`admission_unknown`). Shared by cold failed reports and successful
/// `replacement_reason = admission_unknown` acknowledgements.
pub const ADMISSION_UNKNOWN_DUPLICATE_EXECUTION_WARNING: &str =
    "the prior prompt may already have executed — do not auto-continue; use explicit replacement if needed";

/// Shared cold-report message selection (wire shape unchanged).
///
/// Used by store (`PersistedTask::to_report`) and broker (`db_report`) so
/// cold status reads surface real terminal codes instead of a generic
/// cache-miss string for failed/canceled tasks.
pub fn cold_task_report_message(
    status: TaskStatus,
    error_code: Option<&str>,
    child_conversation_id: i32,
) -> Option<String> {
    match status {
        TaskStatus::Running => Some("Running.".into()),
        TaskStatus::Completed => Some(format!(
            "Result no longer cached; open child session {} for the full output.",
            child_conversation_id
        )),
        TaskStatus::Failed => {
            let code = error_code.unwrap_or("unknown");
            let detail = match code {
                "unresumable" => "the existing agent session could not be resumed safely",
                "admission_unknown" => ADMISSION_UNKNOWN_DUPLICATE_EXECUTION_WARNING,
                _ => "see child session for details",
            };
            Some(format!(
                "Delegation failed ({code}): {detail}. Open child session {child_conversation_id} for details."
            ))
        }
        TaskStatus::Canceled => {
            let code = error_code.unwrap_or("canceled");
            Some(format!(
                "Delegation canceled ({code}). Open child session {child_conversation_id} for details."
            ))
        }
        TaskStatus::Unknown => Some(
            "Unknown task id — it never existed, isn't owned by this session, \
             or its result was evicted with no stored record."
                .into(),
        ),
    }
}

/// Opt-in Join wait mode for `get_delegation_status`. Absent `return_when` keeps
/// the legacy snapshot / supervised / any-terminal wait semantics.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationReturnWhen {
    AllTerminalOrAttention,
}

/// Why a Join wait returned. Present on every Join-shaped batch; omitted on
/// legacy `{ "tasks": [...] }` responses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegationWakeReason {
    AllTerminal,
    AttentionRequired,
    Unavailable,
}

/// Additive status batch for Join (and a legacy wrapper around task reports).
/// Legacy callers use [`Self::legacy`] so both Join-only fields stay `None` and
/// serialize as the exact historical `{ "tasks": [...] }` shape.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DelegationStatusBatch {
    pub tasks: Vec<DelegationTaskReport>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wake_reason: Option<DelegationWakeReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_requests: Option<Vec<crate::acp::delegation::attention::AttentionRequestSummary>>,
}

impl DelegationStatusBatch {
    pub fn legacy(tasks: Vec<DelegationTaskReport>) -> Self {
        Self {
            tasks,
            wake_reason: None,
            attention_requests: None,
        }
    }

    pub fn joined(
        tasks: Vec<DelegationTaskReport>,
        wake_reason: DelegationWakeReason,
        attention_requests: Vec<crate::acp::delegation::attention::AttentionRequestSummary>,
    ) -> Self {
        Self {
            tasks,
            wake_reason: Some(wake_reason),
            attention_requests: Some(attention_requests),
        }
    }
}

/// Why a parent turn or connection ended while Codeg children may still be live.
/// Wire-stable snake_case codes; do **not** fold these into generic
/// [`DelegationError::Canceled`] (`"canceled"`), which collapses all four cases.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParentTurnEndReason {
    ParentCanceled,
    ParentTurnFailed,
    JoinAbandoned,
    ParentDisconnected,
}

impl ParentTurnEndReason {
    pub fn error_code(self) -> &'static str {
        match self {
            Self::ParentCanceled => "parent_canceled",
            Self::ParentTurnFailed => "parent_turn_failed",
            Self::JoinAbandoned => "join_abandoned",
            Self::ParentDisconnected => "parent_disconnected",
        }
    }

    pub fn attention_code(self) -> AttentionResolutionCode {
        match self {
            Self::ParentCanceled => AttentionResolutionCode::ParentCanceled,
            Self::ParentTurnFailed => AttentionResolutionCode::ParentTurnFailed,
            Self::JoinAbandoned => AttentionResolutionCode::JoinAbandoned,
            Self::ParentDisconnected => AttentionResolutionCode::ParentDisconnected,
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::ParentCanceled => "parent turn was canceled",
            Self::ParentTurnFailed => "parent turn failed",
            Self::JoinAbandoned => "parent ended before joining live children",
            Self::ParentDisconnected => "parent connection disconnected",
        }
    }
}

/// Result of a child `request_parent_decision` wait (MCP surface later in Task 6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ParentDecisionResult {
    Replied {
        request_id: String,
        reply: String,
    },
    Closed {
        request_id: String,
        resolution_code: AttentionResolutionCode,
    },
    Rejected {
        code: String,
        message: String,
    },
}

/// Result of a parent `reply_to_delegation` attempt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DelegationReplyResult {
    Replied {
        request_id: String,
    },
    Idempotent {
        request_id: String,
    },
    AlreadyResolved {
        request_id: String,
        resolution_code: AttentionResolutionCode,
    },
    Missing,
    Unauthorized,
    Rejected {
        code: String,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegationProfile {
    pub id: String,
    pub agent_type: AgentType,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode_id: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub config_values: BTreeMap<String, String>,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegationProfileDocument {
    #[serde(default)]
    pub profiles: Vec<DelegationProfile>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegationProfileCatalog {
    #[serde(default)]
    pub profiles: Vec<DelegationProfile>,
    pub delegation_enabled: bool,
    pub revision: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegationMutation<T> {
    pub value: T,
    pub catalog: DelegationProfileCatalog,
}

/// Authenticated caller of a workflow completion mutation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletionMutationContext {
    parent_conversation_id: i32,
    actor_identity: String,
}

impl CompletionMutationContext {
    pub fn authenticated(parent_conversation_id: i32, actor_identity: String) -> Self {
        Self {
            parent_conversation_id,
            actor_identity,
        }
    }

    pub fn parent_conversation_id(&self) -> i32 {
        self.parent_conversation_id
    }

    pub fn actor_identity(&self) -> String {
        self.actor_identity.clone()
    }
}

pub use super::workflow::{
    CompletionMutationResult, ResolveCompletionDecisionRequest, ResolveDesignSelfReviewRequest,
    RetryCompletionArtifactRequest,
};
