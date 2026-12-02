use std::collections::BTreeMap;

use serde::Serialize;

use crate::acp::delegation::continuation::types::ContinuationState;
use crate::acp::delegation::route::RouteDegradedReason;
use crate::acp::delegation::workflow::{
    CompletionProtocolConfigurationRemoved, WorkflowStoreError,
};
use crate::acp::shared_session::SharedSessionError;
use crate::app_error::{AppCommandError, AppErrorCode};
use crate::terminal::shell::ShellResolveError;

#[derive(Debug, thiserror::Error)]
pub enum AcpError {
    #[error("agent process failed to spawn: {0}")]
    SpawnFailed(String),
    #[error("connection not found: {0}")]
    ConnectionNotFound(String),
    #[error("ACP protocol error: {0}")]
    Protocol(String),
    #[error("selected fork point is unavailable: {detail}")]
    ForkPointUnavailable { detail: String },
    #[error("selected terminal shell is unavailable: {display_name} ({executable})")]
    TerminalShellUnavailable {
        display_name: String,
        executable: String,
    },
    #[error("selected terminal shell is unsupported: {display_name} ({executable})")]
    TerminalShellUnsupported {
        display_name: String,
        executable: String,
    },
    /// Managed Codeg route could not be established (child never falls back).
    #[error("delegation route unavailable: {reason:?}")]
    RouteUnavailable { reason: RouteDegradedReason },
    /// Session-id reuse found an existing connection with an incompatible route.
    #[error("session route conflict with connection {existing_connection_id}")]
    SessionRouteConflict { existing_connection_id: String },
    #[error("agent process exited unexpectedly")]
    ProcessExited,
    /// A prompt arrived while this connection already had a turn in flight.
    /// The connection loop processes one turn at a time; a second concurrent
    /// prompt (e.g. two co-controlling clients sending near-simultaneously)
    /// is rejected here rather than silently dropped after a false success.
    /// The frontend recognizes this (via the stable Display text, carried as
    /// the error message on both transports) and re-queues the draft in the
    /// message queue above the input box instead of surfacing an error.
    #[error("turn already in progress for this connection")]
    TurnInProgress,
    #[error("conversation {conversation_id} is waiting for subagents ({})", state.as_str())]
    ContinuationInProgress {
        conversation_id: i32,
        state: ContinuationState,
    },
    /// Live feedback was submitted while no turn was in flight. Feedback only
    /// makes sense while the agent is working, whether pushed through native
    /// steering or pulled through `check_user_feedback`; with no active turn
    /// there is nothing to steer. The frontend recognizes this (stable Display
    /// text) and falls back to sending the text as an ordinary prompt instead.
    #[error("no active turn to send feedback to")]
    NoActiveTurn,
    /// Live feedback was submitted while the feature is disabled. The settings
    /// toggle gates both MCP tool injection and the UI affordance; this is the
    /// backend's defense-in-depth for a direct/stale call.
    #[error("live feedback is disabled")]
    FeedbackDisabled,
    /// The submitted feedback note is empty or exceeds the per-note size bound.
    /// The full text rides in the broadcast event + snapshot + MCP response, so
    /// a sanity bound keeps a single pathological note from bloating them.
    #[error("invalid feedback: {0}")]
    InvalidFeedback(String),
    /// pi was asked to start in a folder that pi's own trust store already marks
    /// trusted, without anyone in codeg having confirmed that grant. Trusting a
    /// folder lets the repository execute its `.pi/extensions` at pi startup, and
    /// older codeg builds wrote those grants automatically for every folder they
    /// opened — so the launch fails closed until the user answers for it. Carries
    /// the explanation shown to the user; the project-trust notice resolves it.
    #[error("{0}")]
    PiProjectTrustRequired(String),
    #[error("binary download failed: {0}")]
    DownloadFailed(String),
    #[error("platform not supported: {0}")]
    PlatformNotSupported(String),
    #[error("{0}")]
    SdkNotInstalled(String),
    #[error("Agent did not respond to Initialize within 60 seconds. The cached binary may be outdated or incompatible. Try upgrading it from Agent Settings.")]
    InitializeTimeout,
    #[error("Agent did not publish its configurable options within 60 seconds. The probe was aborted; the agent may be slow, idle, or not ACP-compliant — try again or check the agent binary.")]
    ProbeTimedOut,
    /// A user-entry mutation targeted a delegated child that is currently
    /// viewer-only (task running, parent turn active, or fail-closed unknown).
    #[error("delegated conversation is viewer-only: {reason:?}")]
    DelegateViewerOnly {
        reason: crate::models::DelegateAccessReason,
    },
    #[error("legacy completion protocol is read-only")]
    LegacyCompletionProtocolReadOnly,
    #[error(
        "This workflow is archived and read-only. Create a new conversation and use a new Design."
    )]
    WorkflowV2Retired {
        source_conversation_id: Option<i32>,
        successor_conversation_id: Option<i32>,
        can_create_simple_successor: bool,
    },
    #[error("conversation {source_conversation_id} has conflicting workflow identities")]
    WorkflowIdentityCorrupt { source_conversation_id: i32 },
    #[error("unsupported completion protocol: {0}")]
    UnsupportedCompletionProtocol(String),
    #[error("completion instruction binding failed: {0}")]
    CompletionInstructionBindingFailed(String),
    #[error("completion protocol configuration was removed: {variable}")]
    CompletionProtocolConfigurationRemoved { variable: &'static str },
    /// `session/new` failed on a **custom** agent that codeg had just handed
    /// MCP servers on the wire. That is the exact failure
    /// `CustomAgentDef::supports_mcp` exists to let the user avoid: an
    /// arbitrary third-party ACP binary may reject a non-empty `mcpServers`
    /// outright and never open a session.
    ///
    /// codeg cannot distinguish this from an unrelated `session/new` failure,
    /// so it is a *hint*, not a diagnosis — the payload stays the agent's own
    /// message and the frontend renders the suggestion alongside it.
    #[error("{0}")]
    McpRejectedByAgent(String),
    /// Process-wide ACP admission is closed because the server is shutting down.
    #[error("server is shutting down")]
    ServerShuttingDown,
    #[error(transparent)]
    Shared(#[from] SharedSessionError),
    /// The agent refused to OPEN a session with ACP's `authRequired` (-32000):
    /// it launched fine and simply has no credential it can use. Distinct from
    /// the same rejection on `session/prompt`, which is turn-scoped and leaves
    /// the connection alive (`turn_failed_auth_required`).
    ///
    /// It earns a code of its own because the agent's own wording is the part
    /// the user cannot act on. cursor-agent, for one, answers `Please run
    /// 'agent login' first` — and `agent` is not a command that exists: the
    /// binary is `cursor-agent`, and codeg's managed copy is not on `$PATH`
    /// either. The frontend renders codeg's instruction from the code instead
    /// and points at the agent's own settings panel, which knows the path.
    #[error("{0}")]
    AgentAuthRequired(String),
    /// The agent launched, but its own runtime is too old for the ACP adapter
    /// codeg pins, so no session can open. pi is the case today: pi-acp asks pi
    /// for the current model's thinking levels while opening every session, and
    /// a pi that predates that RPC answers `Unknown command`. Recognised from that
    /// answer rather than predicted from a version string (see
    /// `acp::connection::pi_runtime_is_outdated`). Carries codeg's upgrade
    /// instructions — which version is needed and how to get it — shown as the
    /// notification's detail under the localized headline.
    #[error("{0}")]
    AgentRuntimeOutdated(String),
    /// A prompt for a conversation the user moved to another folder arrived on
    /// a connection that was started in the folder it left. Sending it would
    /// run the turn in the old directory, so it is refused before any side
    /// effect; the client re-points its tab at `folder_id` and the next
    /// connection starts there. The frontend recognizes the stable Display
    /// text (both transports carry it as the message).
    #[error("conversation moved to another folder (folder {folder_id})")]
    ConversationMoved {
        conversation_id: i32,
        folder_id: i32,
    },
    /// An edited message's rewind (`crate::acp::rewind`) was declined: the
    /// agent's session is exactly as it was and the prompt was not sent.
    /// Carries the agent's `reason` (`busy`, `beforeCompaction`, …, or codeg's
    /// `unavailable`); the frontend recognizes the stable Display text and
    /// keeps the editor open.
    #[error("edited message refused: {0}")]
    RewindRefused(String),
}

impl AcpError {
    pub fn protocol(raw: impl Into<String>) -> Self {
        let raw = raw.into();
        let sanitized = sanitize_protocol_message(&raw);

        if is_executable_format_error(&sanitized) {
            return Self::Protocol(
                "Agent executable appears incompatible or corrupted. Please retry to re-download it."
                    .into(),
            );
        }

        Self::Protocol(sanitized)
    }

    /// [`Self::McpRejectedByAgent`] with the same sanitization
    /// [`Self::protocol`] applies — the agent's message is still shown, so it
    /// drops the spawn metadata too.
    pub fn mcp_rejected(raw: impl Into<String>) -> Self {
        Self::McpRejectedByAgent(sanitize_protocol_message(&raw.into()))
    }

    /// [`Self::AgentAuthRequired`] with the same sanitization. The payload is
    /// only a fallback (logs, and any surface that has no code mapping); the
    /// user-facing wording comes from the code.
    pub fn agent_auth_required(raw: impl Into<String>) -> Self {
        Self::AgentAuthRequired(sanitize_protocol_message(&raw.into()))
    }

    /// Stable machine-readable identifier for this error kind.
    ///
    /// Returned to the frontend alongside the human-readable message so
    /// the UI can render a localized message based on the code instead
    /// of parsing English text. `None` means "no stable code — show the
    /// raw message as a fallback".
    pub fn code(&self) -> Option<&'static str> {
        match self {
            Self::SdkNotInstalled(_) => Some("sdk_not_installed"),
            Self::PiProjectTrustRequired(_) => Some("pi_project_trust_required"),
            Self::PlatformNotSupported(_) => Some("platform_not_supported"),
            Self::InitializeTimeout => Some("initialize_timeout"),
            Self::ProbeTimedOut => Some("probe_timed_out"),
            Self::ProcessExited => Some("process_exited"),
            Self::TurnInProgress => Some("turn_in_progress"),
            Self::ForkPointUnavailable { .. } => Some("fork_point_unavailable"),
            Self::ContinuationInProgress { .. } => Some("conversation_waiting_for_subagents"),
            Self::NoActiveTurn => Some("no_active_turn"),
            Self::FeedbackDisabled => Some("feedback_disabled"),
            Self::InvalidFeedback(_) => Some("invalid_feedback"),
            Self::SpawnFailed(_) => Some("spawn_failed"),
            Self::DownloadFailed(_) => Some("download_failed"),
            Self::ConnectionNotFound(_) => Some("connection_not_found"),
            Self::TerminalShellUnavailable { .. } => Some("terminal_shell_unavailable"),
            Self::TerminalShellUnsupported { .. } => Some("terminal_shell_unsupported"),
            Self::RouteUnavailable { .. } => Some("route_unavailable"),
            Self::SessionRouteConflict { .. } => Some("session_route_conflict"),
            Self::DelegateViewerOnly { .. } => Some("delegate_viewer_only"),
            Self::LegacyCompletionProtocolReadOnly => Some("legacy_completion_protocol_read_only"),
            Self::WorkflowV2Retired { .. } => Some("workflow_v2_retired"),
            Self::WorkflowIdentityCorrupt { .. } => Some("workflow_identity_corrupt"),
            Self::UnsupportedCompletionProtocol(_) => Some("unsupported_completion_protocol"),
            Self::CompletionInstructionBindingFailed(_) => {
                Some("completion_instruction_binding_failed")
            }
            Self::CompletionProtocolConfigurationRemoved { .. } => {
                Some("completion_protocol_configuration_removed")
            }
            Self::McpRejectedByAgent(_) => Some("mcp_rejected_by_agent"),
            Self::ServerShuttingDown => Some("server_shutting_down"),
            Self::Shared(error) => Some(error.code()),
            Self::AgentAuthRequired(_) => Some("agent_auth_required"),
            Self::AgentRuntimeOutdated(_) => Some("agent_runtime_outdated"),
            Self::ConversationMoved { .. } => Some("conversation_moved"),
            Self::RewindRefused(_) => Some("rewind_refused"),
            Self::Protocol(_) => None,
        }
    }

    /// Structured wire payload for command boundary failures.
    ///
    /// Other variants return `None` so Tauri serialization stays a bare
    /// legacy string (preserving SdkNotInstalled substring matching, etc.).
    pub(crate) fn app_command_error(&self) -> Option<AppCommandError> {
        match self {
            AcpError::TurnInProgress => Some(AppCommandError::new(
                AppErrorCode::TurnInProgress,
                "turn already in progress for this connection",
            )),
            AcpError::ForkPointUnavailable { detail } => Some(
                AppCommandError::new(
                    AppErrorCode::ForkPointUnavailable,
                    "Selected fork point is unavailable",
                )
                .with_detail(detail.clone()),
            ),
            AcpError::TerminalShellUnavailable {
                display_name,
                executable,
            } => Some(
                AppCommandError::new(
                    AppErrorCode::TerminalShellUnavailable,
                    "Selected terminal shell is unavailable",
                )
                .with_detail(executable.clone())
                .with_i18n(
                    "backendErrors.terminalShellUnavailable",
                    BTreeMap::from([("shell".into(), display_name.clone())]),
                ),
            ),
            AcpError::TerminalShellUnsupported {
                display_name,
                executable,
            } => Some(
                AppCommandError::new(
                    AppErrorCode::TerminalShellUnsupported,
                    "Selected terminal shell is unsupported",
                )
                .with_detail(executable.clone())
                .with_i18n(
                    "backendErrors.terminalShellUnsupported",
                    BTreeMap::from([("shell".into(), display_name.clone())]),
                ),
            ),
            AcpError::RouteUnavailable { reason } => Some(
                AppCommandError::new(
                    AppErrorCode::RouteUnavailable,
                    "Delegation route unavailable",
                )
                .with_detail(format!("{reason:?}")),
            ),
            AcpError::SessionRouteConflict {
                existing_connection_id,
            } => Some(
                AppCommandError::new(
                    AppErrorCode::SessionRouteConflict,
                    "Session route conflict with an existing connection",
                )
                .with_detail(existing_connection_id.clone()),
            ),
            AcpError::ContinuationInProgress {
                conversation_id,
                state,
            } => Some(
                AppCommandError::new(
                    AppErrorCode::ConversationWaitingForSubagents,
                    "Conversation is waiting for subagents",
                )
                .with_i18n(
                    "backendErrors.conversationWaitingForSubagents",
                    BTreeMap::from([
                        ("conversationId".into(), conversation_id.to_string()),
                        ("state".into(), state.as_str().to_string()),
                    ]),
                ),
            ),
            AcpError::DelegateViewerOnly { reason } => Some(
                AppCommandError::new(
                    AppErrorCode::DelegateViewerOnly,
                    "Delegated conversation is read-only",
                )
                .with_detail(reason.as_str())
                .with_i18n(
                    "backendErrors.delegateViewerOnly",
                    BTreeMap::from([("reason".into(), reason.as_str().into())]),
                ),
            ),
            AcpError::LegacyCompletionProtocolReadOnly => Some(AppCommandError::new(
                AppErrorCode::LegacyCompletionProtocolReadOnly,
                "Legacy completion protocol is read-only",
            )),
            AcpError::WorkflowV2Retired {
                source_conversation_id,
                successor_conversation_id,
                can_create_simple_successor,
            } => {
                let mut navigation = BTreeMap::from([(
                    "can_create_simple_successor".into(),
                    can_create_simple_successor.to_string(),
                )]);
                if let Some(source_conversation_id) = source_conversation_id {
                    navigation.insert(
                        "source_conversation_id".into(),
                        source_conversation_id.to_string(),
                    );
                }
                if let Some(successor_conversation_id) = successor_conversation_id {
                    navigation.insert(
                        "successor_conversation_id".into(),
                        successor_conversation_id.to_string(),
                    );
                }
                let mut error = AppCommandError::new(
                    AppErrorCode::WorkflowV2Retired,
                    crate::acp::delegation::workflow::WORKFLOW_V2_RETIRED_MESSAGE,
                );
                error.i18n_params = Some(navigation);
                Some(error)
            }
            AcpError::WorkflowIdentityCorrupt {
                source_conversation_id,
            } => Some(
                AppCommandError::new(AppErrorCode::WorkflowIdentityCorrupt, self.to_string())
                    .with_i18n(
                        "backendErrors.workflowIdentityCorrupt",
                        BTreeMap::from([(
                            "source_conversation_id".into(),
                            source_conversation_id.to_string(),
                        )]),
                    ),
            ),
            AcpError::UnsupportedCompletionProtocol(detail) => Some(
                AppCommandError::new(
                    AppErrorCode::UnsupportedCompletionProtocol,
                    "Unsupported completion protocol",
                )
                .with_detail(detail.clone()),
            ),
            AcpError::CompletionInstructionBindingFailed(detail) => Some(
                AppCommandError::new(
                    AppErrorCode::CompletionInstructionBindingFailed,
                    "Completion instruction binding failed",
                )
                .with_detail(detail.clone()),
            ),
            AcpError::CompletionProtocolConfigurationRemoved { variable } => Some(
                AppCommandError::new(
                    AppErrorCode::CompletionProtocolConfigurationRemoved,
                    "Completion protocol configuration was removed",
                )
                .with_detail(*variable),
            ),
            AcpError::ServerShuttingDown => Some(AppCommandError::new(
                AppErrorCode::ServerShuttingDown,
                "server is shutting down",
            )),
            AcpError::Shared(error) => Some(AppCommandError::new(
                app_error_code_for_shared_session(error),
                error.to_string(),
            )),
            _ => None,
        }
    }
}

fn app_error_code_for_shared_session(error: &SharedSessionError) -> AppErrorCode {
    match error {
        SharedSessionError::ConfigConflict { .. } => AppErrorCode::SharedSessionConfigConflict,
        SharedSessionError::ProtocolRequired => AppErrorCode::SharedSessionProtocolRequired,
        SharedSessionError::GenerationStale => AppErrorCode::SharedSessionGenerationStale,
        SharedSessionError::Closing => AppErrorCode::SharedSessionClosing,
        SharedSessionError::CleanupInProgress => AppErrorCode::SharedSessionCleanupInProgress,
        SharedSessionError::LeaseMissing => AppErrorCode::ClientLeaseMissing,
        SharedSessionError::LeaseExpired => AppErrorCode::ClientLeaseExpired,
        SharedSessionError::ClientLeaseCapacityExceeded => {
            AppErrorCode::ClientLeaseCapacityExceeded
        }
        SharedSessionError::ConnectLedgerCapacityExceeded => {
            AppErrorCode::ConnectIdempotencyCapacityExceeded
        }
        SharedSessionError::PromptLedgerCapacityExceeded => {
            AppErrorCode::PromptIdempotencyCapacityExceeded
        }
        SharedSessionError::PromptQueueFull => AppErrorCode::PromptQueueFull,
        SharedSessionError::IdempotencyKeyConflict => AppErrorCode::IdempotencyKeyConflict,
        SharedSessionError::QueueItemNotFound => AppErrorCode::QueueItemNotFound,
        SharedSessionError::QueueItemAlreadyDispatching => {
            AppErrorCode::QueueItemAlreadyDispatching
        }
        SharedSessionError::InteractionAlreadyResolved => AppErrorCode::InteractionAlreadyResolved,
        SharedSessionError::StaleTurn => AppErrorCode::StaleTurn,
        SharedSessionError::SessionUnavailable => AppErrorCode::SessionUnavailable,
        SharedSessionError::CompanionInitializationFailed => {
            AppErrorCode::CompanionInitializationFailed
        }
        SharedSessionError::ConversationKeyConflict => {
            AppErrorCode::SharedSessionConversationKeyConflict
        }
        SharedSessionError::InvalidField { .. } => AppErrorCode::InvalidSharedSessionField,
    }
}

impl From<WorkflowStoreError> for AcpError {
    fn from(error: WorkflowStoreError) -> Self {
        let message = error.to_string();
        match error {
            WorkflowStoreError::WorkflowV2Retired {
                source_conversation_id,
                successor_conversation_id,
                can_create_simple_successor,
            } => Self::WorkflowV2Retired {
                source_conversation_id,
                successor_conversation_id,
                can_create_simple_successor,
            },
            WorkflowStoreError::WorkflowIdentityCorrupt {
                source_conversation_id,
            } => Self::WorkflowIdentityCorrupt {
                source_conversation_id,
            },
            WorkflowStoreError::LegacyCompletionProtocolReadOnly => {
                Self::LegacyCompletionProtocolReadOnly
            }
            WorkflowStoreError::UnsupportedCompletionProtocol { .. }
            | WorkflowStoreError::UnsupportedCompletionProtocolHeader(_) => {
                Self::UnsupportedCompletionProtocol(message)
            }
            _ => Self::Protocol(message),
        }
    }
}

impl From<CompletionProtocolConfigurationRemoved> for AcpError {
    fn from(error: CompletionProtocolConfigurationRemoved) -> Self {
        Self::CompletionProtocolConfigurationRemoved {
            variable: error.variable,
        }
    }
}

impl From<ShellResolveError> for AcpError {
    fn from(err: ShellResolveError) -> Self {
        match err {
            ShellResolveError::Unavailable {
                display_name,
                executable,
            } => Self::TerminalShellUnavailable {
                display_name,
                executable,
            },
            ShellResolveError::Unsupported {
                display_name,
                executable,
            } => Self::TerminalShellUnsupported {
                display_name,
                executable,
            },
        }
    }
}

impl Serialize for AcpError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        if let Some(error) = self.app_command_error() {
            return error.serialize(serializer);
        }
        serializer.serialize_str(&self.to_string())
    }
}

/// Drops the spawn metadata (`"spawned_at": "…"`) an error's JSON can carry,
/// which tells the user nothing.
///
/// Local paths are kept. codeg is run by the person whose machine it runs on,
/// and the path is often the part of the message they act on: Claude Code's
/// `config_file_invalid` names the settings file to fix, and codeg's own
/// messages name the file they could not lock or write. These paths used to be
/// replaced with `<local-path>`, which hid exactly that, swallowed the
/// punctuation after each path, and only ever caught `/Users/` and `/home/`
/// (a Windows path showed in full).
fn sanitize_protocol_message(raw: &str) -> String {
    let without_spawned_at = regex::Regex::new(r#"\s*,?\s*"spawned_at"\s*:\s*"[^"]*"\s*,?"#)
        .ok()
        .map(|re| re.replace_all(raw, "").into_owned())
        .unwrap_or_else(|| raw.to_string());

    regex::Regex::new(r#",\s*([}\]])"#)
        .ok()
        .map(|re| re.replace_all(&without_spawned_at, "$1").into_owned())
        .unwrap_or(without_spawned_at)
}

fn is_executable_format_error(message: &str) -> bool {
    let lowered = message.to_lowercase();
    lowered.contains("malformed mach-o file")
        || lowered.contains("exec format error")
        || lowered.contains("bad cpu type in executable")
        || lowered.contains("not a valid win32 application")
        || lowered.contains("is not a valid application for this os platform")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn acp_error_serialization_structures_shell_failure() {
        let err = AcpError::TerminalShellUnavailable {
            display_name: "PowerShell 7".into(),
            executable: r"C:\missing\pwsh.exe".into(),
        };
        let value = serde_json::to_value(&err).expect("serialize");
        assert_eq!(
            value,
            json!({
                "code": "terminal_shell_unavailable",
                "message": "Selected terminal shell is unavailable",
                "detail": r"C:\missing\pwsh.exe",
                "i18n_key": "backendErrors.terminalShellUnavailable",
                "i18n_params": { "shell": "PowerShell 7" },
            })
        );

        let unsupported = AcpError::TerminalShellUnsupported {
            display_name: "mystery.exe".into(),
            executable: r"C:\tools\mystery.exe".into(),
        };
        let value = serde_json::to_value(&unsupported).expect("serialize");
        assert_eq!(value["code"], "terminal_shell_unsupported");
        assert_eq!(value["i18n_key"], "backendErrors.terminalShellUnsupported");
    }

    #[test]
    fn acp_error_serialization_preserves_sdk_string() {
        let err = AcpError::SdkNotInstalled("agent is not installed".into());
        let value = serde_json::to_value(&err).expect("serialize");
        assert_eq!(value, json!("agent is not installed"));
    }

    #[test]
    fn continuation_gate_error_serializes_stable_waiting_fields() {
        let err = AcpError::ContinuationInProgress {
            conversation_id: 42,
            state: crate::acp::delegation::continuation::types::ContinuationState::Arming,
        };
        let value = serde_json::to_value(&err).expect("serialize");
        assert_eq!(
            value,
            json!({
                "code": "conversation_waiting_for_subagents",
                "message": "Conversation is waiting for subagents",
                "i18n_key": "backendErrors.conversationWaitingForSubagents",
                "i18n_params": { "conversationId": "42", "state": "arming" },
            })
        );
    }

    #[test]
    fn acp_error_serialization_preserves_turn_in_progress_http_contract() {
        let value = serde_json::to_value(&AcpError::TurnInProgress).expect("serialize");
        assert_eq!(
            value,
            json!({
                "code": "turn_in_progress",
                "message": "turn already in progress for this connection",
            })
        );
    }

    #[test]
    fn round1_explicit_fork_error_serializes_stable_desktop_code() {
        let error = AcpError::ForkPointUnavailable {
            detail: "the selected turn is missing or unsupported by codex".into(),
        };
        assert_eq!(error.code(), Some("fork_point_unavailable"));
        assert_eq!(
            serde_json::to_value(error).expect("serialize fork-point error"),
            json!({
                "code": "fork_point_unavailable",
                "message": "Selected fork point is unavailable",
                "detail": "the selected turn is missing or unsupported by codex",
            })
        );
    }

    #[test]
    fn workflow_v2_retired_serializes_structured_navigation() {
        let value = serde_json::to_value(&AcpError::WorkflowV2Retired {
            source_conversation_id: Some(41),
            successor_conversation_id: None,
            can_create_simple_successor: false,
        })
        .expect("serialize retired workflow error");
        assert_eq!(
            value,
            json!({
                "code": "workflow_v2_retired",
                "message": crate::acp::delegation::workflow::WORKFLOW_V2_RETIRED_MESSAGE,
                "i18n_params": {
                    "source_conversation_id": "41",
                    "can_create_simple_successor": "false",
                },
            })
        );
    }

    #[test]
    fn workflow_identity_corrupt_serializes_as_a_structured_app_error() {
        let value = serde_json::to_value(AcpError::from(
            WorkflowStoreError::WorkflowIdentityCorrupt {
                source_conversation_id: 41,
            },
        ))
        .expect("serialize corrupt workflow identity");
        assert_eq!(
            value,
            json!({
                "code": "workflow_identity_corrupt",
                "message": "conversation 41 has conflicting workflow identities",
                "i18n_key": "backendErrors.workflowIdentityCorrupt",
                "i18n_params": {
                    "source_conversation_id": "41",
                },
            })
        );
    }

    #[test]
    fn delegate_viewer_only_serializes_reason_and_stable_code() {
        let value = serde_json::to_value(&AcpError::DelegateViewerOnly {
            reason: crate::models::DelegateAccessReason::ParentTurnActive,
        })
        .unwrap();
        assert_eq!(
            value,
            json!({
                "code": "delegate_viewer_only",
                "message": "Delegated conversation is read-only",
                "detail": "parent_turn_active",
                "i18n_key": "backendErrors.delegateViewerOnly",
                "i18n_params": { "reason": "parent_turn_active" },
            })
        );
    }

    #[test]
    fn shared_session_error_serializes_as_structured_app_error() {
        let error = AcpError::from(
            crate::acp::shared_session::SharedSessionError::ClientLeaseCapacityExceeded,
        );
        assert_eq!(error.code(), Some("client_lease_capacity_exceeded"));
        assert_eq!(
            serde_json::to_value(error).unwrap(),
            json!({
                "code": "client_lease_capacity_exceeded",
                "message": "client lease capacity is exhausted",
            })
        );
    }

    /// Claude Code 2.1.318 refusing to start over a broken settings file
    /// (claude-agent-acp 0.101.0, `startupFailureReason: config_file_invalid`).
    const CONFIG_FILE_INVALID: &str = "Internal error: Configuration error in \
        /Users/me/.claude/.claude.json: JSON Parse error: Expected '}'\n\
        No backup of this file was found.\n\
        Fix the JSON in /Users/me/.claude/.claude.json, or move the file aside \
        to start with default settings.";

    fn payload(err: AcpError) -> String {
        match err {
            AcpError::Protocol(message)
            | AcpError::McpRejectedByAgent(message)
            | AcpError::AgentAuthRequired(message) => message,
            other => panic!("unexpected variant: {other:?}"),
        }
    }

    #[test]
    fn a_protocol_error_keeps_the_paths_it_names() {
        assert_eq!(
            payload(AcpError::protocol(CONFIG_FILE_INVALID)),
            CONFIG_FILE_INVALID
        );
        let raw = "ENOENT: no such file or directory, open '/home/me/.codex/config.toml'";
        assert_eq!(payload(AcpError::protocol(raw)), raw);
    }

    #[test]
    fn the_agent_worded_errors_keep_their_paths_too() {
        let raw = "Please run 'agent login' first (reading /Users/me/.cursor/cli-config.json)";
        assert_eq!(payload(AcpError::agent_auth_required(raw)), raw);
        let raw = "cannot start MCP server /home/me/bin/codeg-mcp: permission denied";
        assert_eq!(payload(AcpError::mcp_rejected(raw)), raw);
    }

    #[test]
    fn spawn_metadata_is_still_dropped() {
        assert_eq!(
            payload(AcpError::protocol(
                r#"{"error":"boom","spawned_at":"2026-11-06T01:02:03Z"}"#
            )),
            r#"{"error":"boom"}"#
        );
    }
}
