//! Title runner contract, title normalization/prompt helpers, and (test-only)
//! hidden ACP agent runner used by unit tests.
//!
//! Production uses [`crate::auto_title::http::DirectCompletionTitleRunner`].

use async_trait::async_trait;
use tokio_util::sync::CancellationToken;

use crate::auto_title::types::{AutoTitleAttempt, AutoTitleRunError};
use crate::models::system::AppLocale;

const MAX_TITLE_SCALARS: usize = 80;

/// Production-facing title runner contract (coordinator consumes this).
#[async_trait]
pub trait TitleAgentRunner: Send + Sync {
    async fn run(
        &self,
        attempt: AutoTitleAttempt,
        cancellation: CancellationToken,
    ) -> Result<String, AutoTitleRunError>;
}

// ── Hidden ACP runner (test / test-utils only) ──────────────────────────────

#[cfg(any(test, feature = "test-utils"))]
use std::path::{Path, PathBuf};
#[cfg(any(test, feature = "test-utils"))]
use std::sync::Arc;
#[cfg(any(test, feature = "test-utils"))]
use std::time::Duration;

#[cfg(any(test, feature = "test-utils"))]
use tokio::sync::broadcast;
#[cfg(any(test, feature = "test-utils"))]
use tokio::time::{timeout, timeout_at, Instant};

#[cfg(any(test, feature = "test-utils"))]
use crate::acp::error::AcpError;
#[cfg(any(test, feature = "test-utils"))]
use crate::acp::manager::ConnectionManager;
#[cfg(any(test, feature = "test-utils"))]
use crate::acp::terminal_context::{build_acp_launch_inputs, AcpLaunchInputs, AcpRouteRequest};
#[cfg(any(test, feature = "test-utils"))]
use crate::acp::types::{AcpEvent, EventEnvelope, PromptInputBlock};
#[cfg(any(test, feature = "test-utils"))]
use crate::auto_title::internal_sessions::{InternalAgentSessionRegistry, InternalSessionPurpose};
#[cfg(any(test, feature = "test-utils"))]
use crate::auto_title::types::{ConnectionLaunchContext, ConnectionPurpose};
#[cfg(any(test, feature = "test-utils"))]
use crate::commands::acp::acp_get_agent_status_core;
#[cfg(any(test, feature = "test-utils"))]
use crate::commands::delegation::DelegationRuntimeSnapshot;
#[cfg(any(test, feature = "test-utils"))]
use crate::db::AppDatabase;
#[cfg(any(test, feature = "test-utils"))]
use crate::models::agent::AgentType;
#[cfg(any(test, feature = "test-utils"))]
use crate::web::event_bridge::EventEmitter;

/// Fixed owner label for internal title connections (never a real window).
#[cfg(any(test, feature = "test-utils"))]
pub(crate) const INTERNAL_TITLE_OWNER: &str = "internal:auto-title";

#[cfg(any(test, feature = "test-utils"))]
const OVERALL_DEADLINE_SECS: u64 = 90;
#[cfg(any(test, feature = "test-utils"))]
const DISCOVERY_LEASE_SECS: u64 = 15;
#[cfg(any(test, feature = "test-utils"))]
const DISCONNECT_CLEANUP_SECS: u64 = 5;

/// Crate-private connection surface used by [`HiddenAgentRunner`].
/// Exact contract: spawn, identity_and_subscribe, send_internal, disconnect.
#[cfg(any(test, feature = "test-utils"))]
#[async_trait]
pub(crate) trait TitleConnectionDriver: Send + Sync {
    async fn spawn_internal_title(
        &self,
        agent: AgentType,
        working_dir: PathBuf,
        launch_inputs: AcpLaunchInputs,
        locale: AppLocale,
    ) -> Result<String, AcpError>;

    async fn identity_and_subscribe(
        &self,
        conn_id: &str,
    ) -> Result<(Option<String>, broadcast::Receiver<Arc<EventEnvelope>>), AcpError>;

    async fn send_internal(
        &self,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
    ) -> Result<(), AcpError>;

    async fn disconnect(&self, conn_id: &str) -> Result<(), AcpError>;
}

/// Launch-policy helper: internal title connections always use silent Noop
/// delivery (no ACP bus / transport target).
#[cfg(any(test, feature = "test-utils"))]
pub(crate) fn internal_title_event_emitter() -> EventEmitter {
    EventEmitter::Noop
}

/// Driver that shares existing [`ConnectionManager`] internals (test-only).
#[cfg(any(test, feature = "test-utils"))]
pub struct ManagerTitleConnectionDriver {
    manager: Arc<ConnectionManager>,
}

#[cfg(any(test, feature = "test-utils"))]
#[allow(dead_code)]
impl ManagerTitleConnectionDriver {
    pub(crate) fn new(manager: Arc<ConnectionManager>) -> Self {
        Self { manager }
    }
}

#[cfg(any(test, feature = "test-utils"))]
#[async_trait]
impl TitleConnectionDriver for ManagerTitleConnectionDriver {
    async fn spawn_internal_title(
        &self,
        agent: AgentType,
        working_dir: PathBuf,
        launch_inputs: AcpLaunchInputs,
        locale: AppLocale,
    ) -> Result<String, AcpError> {
        self.manager
            .spawn_agent(
                agent,
                Some(working_dir.to_string_lossy().into_owned()),
                None,
                launch_inputs,
                INTERNAL_TITLE_OWNER.to_string(),
                internal_title_event_emitter(),
                None,
                std::collections::BTreeMap::new(),
                ConnectionLaunchContext {
                    purpose: ConnectionPurpose::InternalTitle,
                    inherited_locale: Some(locale),
                    delegation_can_spawn_child: false,

                    personal_agent: false,
                },
                None,
                None,
            )
            .await
    }

    async fn identity_and_subscribe(
        &self,
        conn_id: &str,
    ) -> Result<(Option<String>, broadcast::Receiver<Arc<EventEnvelope>>), AcpError> {
        self.manager.identity_and_subscribe(conn_id).await
    }

    async fn send_internal(
        &self,
        conn_id: &str,
        blocks: Vec<PromptInputBlock>,
    ) -> Result<(), AcpError> {
        self.manager
            .send_prompt_unlinked_internal(conn_id, blocks)
            .await
    }

    async fn disconnect(&self, conn_id: &str) -> Result<(), AcpError> {
        self.manager
            .disconnect_with_origin(
                conn_id,
                crate::acp::termination::AcpDisconnectOrigin::InternalJobComplete,
            )
            .await
    }
}

/// Isolated ACP title runner retained for unit tests only. Production uses
/// [`crate::auto_title::http::DirectCompletionTitleRunner`].
#[cfg(any(test, feature = "test-utils"))]
pub struct HiddenAgentRunner {
    db: Arc<AppDatabase>,
    driver: Arc<dyn TitleConnectionDriver>,
    registry: Arc<InternalAgentSessionRegistry>,
    data_dir: PathBuf,
    /// Agent used for spawn/status (attempt no longer carries agent).
    agent: AgentType,
}

// Production wiring removed (Task 4). Kept for HiddenAgentRunner unit tests.
#[cfg(any(test, feature = "test-utils"))]
#[allow(dead_code)]
impl HiddenAgentRunner {
    pub(crate) fn new(
        db: Arc<AppDatabase>,
        driver: Arc<dyn TitleConnectionDriver>,
        registry: Arc<InternalAgentSessionRegistry>,
        data_dir: PathBuf,
    ) -> Self {
        Self {
            db,
            driver,
            registry,
            data_dir,
            agent: AgentType::Codex,
        }
    }
}

#[cfg(any(test, feature = "test-utils"))]
#[async_trait]
impl TitleAgentRunner for HiddenAgentRunner {
    async fn run(
        &self,
        attempt: AutoTitleAttempt,
        cancellation: CancellationToken,
    ) -> Result<String, AutoTitleRunError> {
        let overall_deadline = Instant::now() + Duration::from_secs(OVERALL_DEADLINE_SECS);
        let agent = self.agent;

        // --- status / availability ---
        let status = match phase(
            &cancellation,
            overall_deadline,
            acp_get_agent_status_core(agent, self.db.as_ref()),
        )
        .await
        {
            PhaseOutcome::Cancelled => return Err(AutoTitleRunError::Cancelled),
            PhaseOutcome::Timeout => return Err(AutoTitleRunError::Timeout),
            PhaseOutcome::Ready(Ok(s)) => s,
            PhaseOutcome::Ready(Err(_)) => {
                return Err(AutoTitleRunError::Unavailable);
            }
        };
        if !status.available || !status.enabled {
            return Err(AutoTitleRunError::Unavailable);
        }

        // --- launch inputs (config) ---
        let launch_inputs = match phase(
            &cancellation,
            overall_deadline,
            build_acp_launch_inputs(
                self.db.as_ref(),
                agent,
                None,
                &self.data_dir,
                AcpRouteRequest::root(None, None),
                &DelegationRuntimeSnapshot::default(),
            ),
        )
        .await
        {
            PhaseOutcome::Cancelled => return Err(AutoTitleRunError::Cancelled),
            PhaseOutcome::Timeout => return Err(AutoTitleRunError::Timeout),
            PhaseOutcome::Ready(Ok(inputs)) => inputs,
            PhaseOutcome::Ready(Err(e)) => {
                return Err(AutoTitleRunError::Spawn(e.to_string()));
            }
        };

        let run_dir = self
            .registry
            .reserved_root()
            .join(uuid::Uuid::new_v4().to_string());
        if let Err(e) = std::fs::create_dir_all(&run_dir) {
            return Err(AutoTitleRunError::Spawn(format!("create run dir: {e}")));
        }

        // Exclusive discovery lease immediately before spawn. Budget arms only
        // after successful acquisition (see acquire_discovery_lease).
        let (guard, lease_deadline) =
            match acquire_discovery_lease(self.registry.as_ref(), &cancellation, overall_deadline)
                .await
            {
                Ok(pair) => pair,
                Err(e) => {
                    let _ = best_effort_remove_dir(&run_dir);
                    return Err(e);
                }
            };
        let mut lease = Some(guard);

        // --- spawn ---
        let spawn_result = phase(
            &cancellation,
            overall_deadline,
            self.driver
                .spawn_internal_title(agent, run_dir.clone(), launch_inputs, attempt.locale),
        )
        .await;

        let conn_id = match spawn_result {
            PhaseOutcome::Cancelled => {
                drop(lease.take());
                let _ = best_effort_remove_dir(&run_dir);
                return Err(AutoTitleRunError::Cancelled);
            }
            PhaseOutcome::Timeout => {
                drop(lease.take());
                let _ = best_effort_remove_dir(&run_dir);
                return Err(AutoTitleRunError::Timeout);
            }
            PhaseOutcome::Ready(Err(e)) => {
                drop(lease.take());
                let _ = best_effort_remove_dir(&run_dir);
                return Err(AutoTitleRunError::Spawn(e.to_string()));
            }
            PhaseOutcome::Ready(Ok(id)) => id,
        };

        // Connection exists: every exit path disconnects exactly once.
        let outcome = self
            .run_after_spawn(
                &attempt,
                &cancellation,
                overall_deadline,
                lease_deadline,
                &mut lease,
                &conn_id,
            )
            .await;

        // Cleanup outside the already-expired overall deadline.
        cleanup_after_run(self.driver.as_ref(), &conn_id, &run_dir, lease.take()).await;

        outcome
    }
}

#[cfg(any(test, feature = "test-utils"))]
impl HiddenAgentRunner {
    async fn run_after_spawn(
        &self,
        attempt: &AutoTitleAttempt,
        cancellation: &CancellationToken,
        overall_deadline: Instant,
        lease_deadline: Instant,
        lease: &mut Option<tokio::sync::OwnedRwLockWriteGuard<()>>,
        conn_id: &str,
    ) -> Result<String, AutoTitleRunError> {
        let agent = self.agent;
        // --- identity snapshot + subscribe ---
        let (initial_id, mut rx) = match phase(
            cancellation,
            overall_deadline,
            self.driver.identity_and_subscribe(conn_id),
        )
        .await
        {
            PhaseOutcome::Cancelled => return Err(AutoTitleRunError::Cancelled),
            PhaseOutcome::Timeout => return Err(AutoTitleRunError::Timeout),
            PhaseOutcome::Ready(Err(e)) => {
                return Err(AutoTitleRunError::Identity(e.to_string()));
            }
            PhaseOutcome::Ready(Ok(pair)) => pair,
        };

        let external_id = if let Some(id) = initial_id {
            id
        } else {
            // One atomic snapshot+subscription: await SessionStarted on that
            // private receiver only (no peek/poll API).
            match wait_for_session_identity(
                cancellation,
                overall_deadline,
                lease_deadline,
                lease,
                &mut rx,
            )
            .await
            {
                Ok(id) => id,
                Err(e) => return Err(e),
            }
        };

        // --- durable registration before prompt ---
        // Single overall deadline covers identity registration (brief). Race
        // cancel/timeout through phase() so a blocked register cannot hang the
        // attempt or reach prompt after cancel/timeout.
        let reg_outcome = phase(cancellation, overall_deadline, async {
            if let Some(ref mut guard) = lease {
                self.registry
                    .register_with_lease(guard, agent, &external_id, InternalSessionPurpose::Title)
                    .await
            } else {
                self.registry
                    .register(agent, &external_id, InternalSessionPurpose::Title)
                    .await
            }
        })
        .await;
        // Drop long lease on every path (cancel/timeout/ready) before mapping.
        drop(lease.take());

        match reg_outcome {
            PhaseOutcome::Cancelled => return Err(AutoTitleRunError::Cancelled),
            PhaseOutcome::Timeout => return Err(AutoTitleRunError::Timeout),
            PhaseOutcome::Ready(Err(e)) => {
                return Err(AutoTitleRunError::Registry(e.to_string()));
            }
            PhaseOutcome::Ready(Ok(())) => {}
        }

        // --- prompt ---
        let prompt = build_title_prompt(
            attempt.locale,
            &attempt.first_user_text,
            &attempt.first_assistant_text,
        );
        let blocks = vec![PromptInputBlock::Text { text: prompt }];
        match phase(
            cancellation,
            overall_deadline,
            self.driver.send_internal(conn_id, blocks),
        )
        .await
        {
            PhaseOutcome::Cancelled => return Err(AutoTitleRunError::Cancelled),
            PhaseOutcome::Timeout => return Err(AutoTitleRunError::Timeout),
            PhaseOutcome::Ready(Err(e)) => {
                return Err(AutoTitleRunError::Spawn(e.to_string()));
            }
            PhaseOutcome::Ready(Ok(())) => {}
        }

        // --- completion / collect ---
        let raw = match collect_title_output(cancellation, overall_deadline, &mut rx).await {
            Ok(text) => text,
            Err(e) => return Err(e),
        };

        match normalize_generated_title(&raw) {
            Some(title) => Ok(title),
            None => Err(AutoTitleRunError::EmptyOutput),
        }
    }
}

#[cfg(any(test, feature = "test-utils"))]
enum PhaseOutcome<T> {
    Cancelled,
    Timeout,
    Ready(T),
}

/// Select between cancellation, overall deadline, and a phase future.
#[cfg(any(test, feature = "test-utils"))]
async fn phase<F, T>(
    cancellation: &CancellationToken,
    overall_deadline: Instant,
    fut: F,
) -> PhaseOutcome<T>
where
    F: std::future::Future<Output = T>,
{
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => PhaseOutcome::Cancelled,
        result = timeout_at(overall_deadline, fut) => {
            match result {
                Ok(v) => PhaseOutcome::Ready(v),
                Err(_) => PhaseOutcome::Timeout,
            }
        }
    }
}

/// Acquire the exclusive discovery lease under the shared phase helper.
///
/// The 15s hold budget is armed only after `PhaseOutcome::Ready`, so time spent
/// blocked waiting for the exclusive lock does not shrink the post-acquire window.
#[cfg(any(test, feature = "test-utils"))]
async fn acquire_discovery_lease(
    registry: &InternalAgentSessionRegistry,
    cancellation: &CancellationToken,
    overall_deadline: Instant,
) -> Result<(tokio::sync::OwnedRwLockWriteGuard<()>, Instant), AutoTitleRunError> {
    match phase(
        cancellation,
        overall_deadline,
        registry.exclusive_discovery_lease(),
    )
    .await
    {
        PhaseOutcome::Cancelled => Err(AutoTitleRunError::Cancelled),
        PhaseOutcome::Timeout => Err(AutoTitleRunError::Timeout),
        PhaseOutcome::Ready(guard) => {
            let lease_deadline = Instant::now() + Duration::from_secs(DISCOVERY_LEASE_SECS);
            Ok((guard, lease_deadline))
        }
    }
}

/// Await `SessionStarted` on the single receiver from `identity_and_subscribe`.
/// Races cancellation, the overall deadline, and the 15s discovery-lease deadline.
/// `Lagged` / `Closed` fail safely — no peek/poll recovery path.
#[cfg(any(test, feature = "test-utils"))]
async fn wait_for_session_identity(
    cancellation: &CancellationToken,
    overall_deadline: Instant,
    lease_deadline: Instant,
    lease: &mut Option<tokio::sync::OwnedRwLockWriteGuard<()>>,
    rx: &mut broadcast::Receiver<Arc<EventEnvelope>>,
) -> Result<String, AutoTitleRunError> {
    loop {
        tokio::select! {
            biased;
            _ = cancellation.cancelled() => {
                return Err(AutoTitleRunError::Cancelled);
            }
            _ = tokio::time::sleep_until(overall_deadline) => {
                return Err(AutoTitleRunError::Timeout);
            }
            _ = tokio::time::sleep_until(lease_deadline), if lease.is_some() => {
                // Release only the long-held exclusive discovery lease.
                drop(lease.take());
            }
            msg = rx.recv() => {
                match msg {
                    Ok(envelope) => {
                        if let Some(err) = classify_stream_event(&envelope.payload) {
                            return Err(err);
                        }
                        if let AcpEvent::SessionStarted { session_id } = &envelope.payload {
                            return Ok(session_id.clone());
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        return Err(AutoTitleRunError::Identity(
                            "private stream lagged before SessionStarted".into(),
                        ));
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        return Err(AutoTitleRunError::Identity(
                            "private stream closed before SessionStarted".into(),
                        ));
                    }
                }
            }
        }
    }
}

#[cfg(any(test, feature = "test-utils"))]
async fn collect_title_output(
    cancellation: &CancellationToken,
    overall_deadline: Instant,
    rx: &mut broadcast::Receiver<Arc<EventEnvelope>>,
) -> Result<String, AutoTitleRunError> {
    let mut buf = String::new();
    loop {
        tokio::select! {
            biased;
            _ = cancellation.cancelled() => {
                return Err(AutoTitleRunError::Cancelled);
            }
            _ = tokio::time::sleep_until(overall_deadline) => {
                return Err(AutoTitleRunError::Timeout);
            }
            msg = rx.recv() => {
                match msg {
                    Ok(envelope) => {
                        match &envelope.payload {
                            AcpEvent::ContentDelta { text, .. } => {
                                buf.push_str(text);
                            }
                            AcpEvent::TurnAttemptRollback { .. } => {
                                buf.clear();
                            }
                            AcpEvent::TurnComplete { stop_reason, .. } => {
                                if stop_reason == "end_turn" {
                                    return Ok(buf);
                                }
                                return Err(AutoTitleRunError::AbnormalStop(stop_reason.clone()));
                            }
                            other => {
                                if let Some(err) = classify_stream_event(other) {
                                    return Err(err);
                                }
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Lag is terminal: partial ContentDelta may already be lost.
                        return Err(AutoTitleRunError::AbnormalStop(
                            "private stream lagged".into(),
                        ));
                    }
                    Err(broadcast::error::RecvError::Closed) => {
                        return Err(AutoTitleRunError::AbnormalStop(
                            "private stream closed".into(),
                        ));
                    }
                }
            }
        }
    }
}

/// Map interactive / disconnect / protocol failures observed on the private stream.
#[cfg(any(test, feature = "test-utils"))]
fn classify_stream_event(payload: &AcpEvent) -> Option<AutoTitleRunError> {
    match payload {
        AcpEvent::PermissionRequest { .. } | AcpEvent::QuestionRequest { .. } => {
            Some(AutoTitleRunError::Interactive)
        }
        AcpEvent::Error { message, .. } => Some(AutoTitleRunError::AbnormalStop(message.clone())),
        AcpEvent::StatusChanged { status }
            if matches!(
                status,
                crate::acp::types::ConnectionStatus::Disconnected
                    | crate::acp::types::ConnectionStatus::Error
            ) =>
        {
            Some(AutoTitleRunError::AbnormalStop(format!("{status:?}")))
        }
        _ => None,
    }
}

#[cfg(any(test, feature = "test-utils"))]
async fn cleanup_after_run(
    driver: &dyn TitleConnectionDriver,
    conn_id: &str,
    run_dir: &Path,
    lease: Option<tokio::sync::OwnedRwLockWriteGuard<()>>,
) {
    drop(lease);
    match timeout(
        Duration::from_secs(DISCONNECT_CLEANUP_SECS),
        driver.disconnect(conn_id),
    )
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            tracing::warn!("[auto_title] disconnect during cleanup: {e}");
        }
        Err(_) => {
            tracing::warn!(
                "[auto_title] disconnect timed out after {DISCONNECT_CLEANUP_SECS}s for {conn_id}"
            );
        }
    }
    let _ = best_effort_remove_dir(run_dir);
}

#[cfg(any(test, feature = "test-utils"))]
fn best_effort_remove_dir(path: &Path) -> std::io::Result<()> {
    if path.exists() {
        std::fs::remove_dir_all(path)?;
    }
    Ok(())
}

/// Display language name for the title prompt (not the serde wire id).
pub(crate) fn locale_display_name(locale: AppLocale) -> &'static str {
    match locale {
        AppLocale::En => "English",
        AppLocale::ZhCn => "Simplified Chinese",
        AppLocale::ZhTw => "Traditional Chinese",
        AppLocale::Ja => "Japanese",
        AppLocale::Ko => "Korean",
        AppLocale::Es => "Spanish",
        AppLocale::De => "German",
        AppLocale::Fr => "French",
        AppLocale::Pt => "Portuguese",
        AppLocale::Ar => "Arabic",
    }
}

/// Normalize raw model output into a single clean title (≤80 Unicode scalars).
pub fn normalize_generated_title(raw: &str) -> Option<String> {
    let first_line = raw.lines().map(str::trim).find(|line| !line.is_empty())?;

    let mut s = first_line.to_string();

    // One heading / list prefix.
    s = strip_heading_or_list_prefix(&s);

    // One paired outer quote / backtick / emphasis layer.
    s = strip_one_outer_wrapper(&s);

    // Remove non-whitespace control characters.
    s = s
        .chars()
        .filter(|c| !c.is_control() || c.is_whitespace())
        .collect();

    // Collapse whitespace.
    let collapsed: String = s.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }

    // Collapse exact AA doubles from multi-chunk streams (e.g. model text then
    // the same title again after a failed tool call), before the scalar cap.
    let collapsed = collapse_exact_double_title(&collapsed);

    // Truncate to 80 Unicode scalars.
    let truncated: String = collapsed.chars().take(MAX_TITLE_SCALARS).collect();
    if truncated.is_empty() {
        None
    } else {
        Some(truncated)
    }
}

/// If `s` is an exact AA concatenation (even scalar length, first half equals
/// second half), return one half. Requires ≥4 scalars per half so short
/// intentional reduplication (e.g. 2–3 character pairs) is left alone.
fn collapse_exact_double_title(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    if n >= 8 && n.is_multiple_of(2) {
        let half = n / 2;
        if chars[..half] == chars[half..] {
            return chars[..half].iter().collect();
        }
    }
    s.to_string()
}

fn strip_heading_or_list_prefix(s: &str) -> String {
    let t = s.trim();
    // Markdown heading: one or more # followed by space.
    if let Some(rest) = t.strip_prefix('#') {
        let rest = rest.trim_start_matches('#').trim_start();
        if rest.len() < t.len() {
            return rest.to_string();
        }
    }
    // Unordered list: - or * followed by space.
    for prefix in ["- ", "* ", "• "] {
        if let Some(rest) = t.strip_prefix(prefix) {
            return rest.to_string();
        }
    }
    // Ordered list: digits + . + space
    let bytes = t.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i > 0 && i + 1 < bytes.len() && bytes[i] == b'.' && bytes[i + 1] == b' ' {
        return t[i + 2..].to_string();
    }
    t.to_string()
}

fn strip_one_outer_wrapper(s: &str) -> String {
    let t = s.trim();
    let pairs = [
        ('"', '"'),
        ('\'', '\''),
        ('`', '`'),
        ('*', '*'),
        ('_', '_'),
        ('“', '”'),
        ('‘', '’'),
    ];
    let mut chars = t.chars();
    let first = match chars.next() {
        Some(c) => c,
        None => return String::new(),
    };
    let last = match chars.next_back() {
        Some(c) => c,
        None => return t.to_string(),
    };
    for (open, close) in pairs {
        if first == open && last == close {
            let inner: String = t
                .chars()
                .skip(1)
                .take(t.chars().count().saturating_sub(2))
                .collect();
            return inner.trim().to_string();
        }
    }
    t.to_string()
}

/// Shared prompt for hidden-agent and direct-completion title runners.
pub(crate) fn build_title_prompt(
    locale: AppLocale,
    first_user: &str,
    first_assistant: &str,
) -> String {
    format!(
        "Return only one concise conversation title in {}.\n\
Do not use tools. Do not add Markdown, quotes, a prefix, or an explanation.\n\
\n\
Task:\n\
{}\n\
\n\
Final response:\n\
{}",
        locale_display_name(locale),
        first_user,
        first_assistant
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;

    use tokio::sync::Notify;

    use crate::web::event_bridge::emit_with_state;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Scenario {
        Happy,
        Permission,
        /// Private-stream QuestionRequest (no Codeg MCP question UI path).
        Question,
        Refusal,
        Disconnect,
        MalformedOutput,
        RegistryFailure,
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum BlockedPhase {
        StatusConfig,
        Spawn,
        Identity,
        PromptSend,
        Completion,
    }

    #[derive(Default)]
    struct Gate {
        release: Notify,
        entered: AtomicBool,
        waiters: AtomicUsize,
    }

    impl Gate {
        async fn wait_if_armed(&self, armed: bool) {
            if !armed {
                return;
            }
            self.entered.store(true, Ordering::SeqCst);
            self.waiters.fetch_add(1, Ordering::SeqCst);
            self.release.notified().await;
            self.waiters.fetch_sub(1, Ordering::SeqCst);
        }

        fn release(&self) {
            self.release.notify_waiters();
        }

        fn was_entered(&self) -> bool {
            self.entered.load(Ordering::SeqCst)
        }
    }

    struct FakeAgent {
        scenario: Scenario,
        conn_id: String,
        external_id: String,
        manager: ConnectionManager,
        /// Keep live cmd receiver so send_internal can reserve.
        _cmd_rx: StdMutex<
            Option<tokio::sync::mpsc::Receiver<crate::acp::connection::ConnectionCommand>>,
        >,
        prompt_count: AtomicUsize,
        disconnect_count: AtomicUsize,
        registered_before_prompt: AtomicBool,
        prompt_after_registration: AtomicBool,
        registry_at_prompt: StdMutex<Option<bool>>,
        order: StdMutex<Vec<&'static str>>,
        spawn_gate: Gate,
        identity_gate: Gate,
        prompt_gate: Gate,
        completion_gate: Gate,
        disconnect_gate: Gate,
        block_disconnect: AtomicBool,
        emit_started_before_subscribe: AtomicBool,
        hold_session_started: AtomicBool,
        session_started_release: Notify,
        finish_text: StdMutex<Option<String>>,
        spawn_cancelled_no_id: AtomicBool,
        force_spawn_fail: AtomicBool,
        /// Count of events observed on the private stream after Noop emit.
        private_stream_events: AtomicUsize,
        /// Set after fake `identity_and_subscribe` returns (test sync only).
        identity_ready: AtomicBool,
    }

    impl FakeAgent {
        fn new(manager: ConnectionManager, scenario: Scenario) -> Arc<Self> {
            Arc::new(Self {
                scenario,
                conn_id: "title-conn-1".into(),
                external_id: "internal-1".into(),
                manager,
                _cmd_rx: StdMutex::new(None),
                prompt_count: AtomicUsize::new(0),
                disconnect_count: AtomicUsize::new(0),
                registered_before_prompt: AtomicBool::new(false),
                prompt_after_registration: AtomicBool::new(false),
                registry_at_prompt: StdMutex::new(None),
                order: StdMutex::new(Vec::new()),
                spawn_gate: Gate::default(),
                identity_gate: Gate::default(),
                prompt_gate: Gate::default(),
                completion_gate: Gate::default(),
                disconnect_gate: Gate::default(),
                block_disconnect: AtomicBool::new(false),
                emit_started_before_subscribe: AtomicBool::new(false),
                hold_session_started: AtomicBool::new(false),
                session_started_release: Notify::new(),
                finish_text: StdMutex::new(None),
                spawn_cancelled_no_id: AtomicBool::new(false),
                force_spawn_fail: AtomicBool::new(false),
                private_stream_events: AtomicUsize::new(0),
                identity_ready: AtomicBool::new(false),
            })
        }

        fn record(&self, step: &'static str) {
            self.order.lock().unwrap().push(step);
        }

        async fn emit(&self, payload: AcpEvent) {
            let Some(state) = self.manager.get_state(&self.conn_id).await else {
                // Connection already cleaned up — ignore late scenario emits.
                return;
            };
            // Probe private stream before emit so Noop delivery is observed.
            let mut private_rx = {
                let guard = state.read().await;
                guard.event_stream().subscribe()
            };
            emit_with_state(&state, &EventEmitter::Noop, payload).await;
            if private_rx.try_recv().is_ok() {
                self.private_stream_events.fetch_add(1, Ordering::SeqCst);
            }
        }

        async fn emit_session_started(&self) {
            self.emit(AcpEvent::SessionStarted {
                session_id: self.external_id.clone(),
            })
            .await;
        }

        fn emit_session_started_before_subscription(&self, external_id: &str) {
            // Fixture external_id is fixed at "internal-1"; the argument
            // documents the intended session id for the brief's call site.
            assert_eq!(
                external_id, self.external_id,
                "fixture external_id is fixed; use agent.external_id"
            );
            self.emit_started_before_subscribe
                .store(true, Ordering::SeqCst);
        }

        fn finish_with(&self, text: &str) {
            *self.finish_text.lock().unwrap() = Some(text.to_string());
        }

        fn prompt_was_sent_after_registration(&self) -> bool {
            self.prompt_after_registration.load(Ordering::SeqCst)
        }

        fn was_disconnected(&self) -> bool {
            self.disconnect_count.load(Ordering::SeqCst) > 0
        }

        fn prompt_count(&self) -> usize {
            self.prompt_count.load(Ordering::SeqCst)
        }
    }

    struct FakeTitleConnectionDriver {
        agent: Arc<FakeAgent>,
        registry: Arc<InternalAgentSessionRegistry>,
        agent_type: AgentType,
        block_spawn: AtomicBool,
        block_identity: AtomicBool,
        block_prompt: AtomicBool,
        block_completion: AtomicBool,
        /// When set, spawn waits on gate and can be cancelled with no conn id.
        cancelable_spawn: AtomicBool,
        /// Exact `working_dir` last passed to `spawn_internal_title`.
        last_working_dir: StdMutex<Option<PathBuf>>,
    }

    impl FakeTitleConnectionDriver {
        fn new(agent: Arc<FakeAgent>, registry: Arc<InternalAgentSessionRegistry>) -> Arc<Self> {
            Arc::new(Self {
                agent,
                registry,
                agent_type: AgentType::Codex,
                block_spawn: AtomicBool::new(false),
                block_identity: AtomicBool::new(false),
                block_prompt: AtomicBool::new(false),
                block_completion: AtomicBool::new(false),
                cancelable_spawn: AtomicBool::new(false),
                last_working_dir: StdMutex::new(None),
            })
        }

        fn last_working_dir(&self) -> Option<PathBuf> {
            self.last_working_dir.lock().unwrap().clone()
        }
    }

    #[async_trait]
    impl TitleConnectionDriver for FakeTitleConnectionDriver {
        async fn spawn_internal_title(
            &self,
            agent: AgentType,
            working_dir: PathBuf,
            _launch_inputs: AcpLaunchInputs,
            _locale: AppLocale,
        ) -> Result<String, AcpError> {
            let _ = agent;
            self.agent.record("spawn_enter");
            *self.last_working_dir.lock().unwrap() = Some(working_dir.clone());

            if self.agent.force_spawn_fail.load(Ordering::SeqCst) {
                return Err(AcpError::protocol("forced spawn failure"));
            }

            if self.cancelable_spawn.load(Ordering::SeqCst)
                || self.block_spawn.load(Ordering::SeqCst)
            {
                // Model production boundary: no connection ID / map entry until
                // spawn returns. Cancellation here yields no manager entry.
                self.agent.spawn_gate.wait_if_armed(true).await;
                if self.agent.spawn_cancelled_no_id.load(Ordering::SeqCst) {
                    return Err(AcpError::protocol("spawn cancelled before insert"));
                }
            }

            let rx = self
                .agent
                .manager
                .insert_test_connection_live(
                    &self.agent.conn_id,
                    self.agent_type,
                    Some(working_dir),
                    // Mirror production spawn policy (Noop only).
                    internal_title_event_emitter(),
                )
                .await;
            {
                let state = self
                    .agent
                    .manager
                    .get_state(&self.agent.conn_id)
                    .await
                    .expect("state");
                let mut s = state.write().await;
                s.purpose = ConnectionPurpose::InternalTitle;
            }
            *self.agent._cmd_rx.lock().unwrap() = Some(rx);

            if self
                .agent
                .emit_started_before_subscribe
                .load(Ordering::SeqCst)
            {
                self.agent.emit_session_started().await;
            }

            self.agent.record("spawn_return");
            Ok(self.agent.conn_id.clone())
        }

        async fn identity_and_subscribe(
            &self,
            conn_id: &str,
        ) -> Result<(Option<String>, broadcast::Receiver<Arc<EventEnvelope>>), AcpError> {
            self.agent.record("identity_subscribe");
            if self.block_identity.load(Ordering::SeqCst) {
                self.agent.identity_gate.wait_if_armed(true).await;
            }
            let result = self.agent.manager.identity_and_subscribe(conn_id).await;
            // Signal only after subscribe returns so tests can await the real
            // transition into wait_for_session_identity (not a fixed yield count).
            self.agent.identity_ready.store(true, Ordering::SeqCst);
            result
        }

        async fn send_internal(
            &self,
            conn_id: &str,
            blocks: Vec<PromptInputBlock>,
        ) -> Result<(), AcpError> {
            if self.block_prompt.load(Ordering::SeqCst) {
                self.agent.prompt_gate.wait_if_armed(true).await;
            }
            let registered = {
                let (_, filter) = self.registry.shared_filter().await.expect("filter");
                filter.contains(self.agent_type, Some(&self.agent.external_id), None)
            };
            *self.agent.registry_at_prompt.lock().unwrap() = Some(registered);
            if registered {
                self.agent
                    .registered_before_prompt
                    .store(true, Ordering::SeqCst);
                self.agent
                    .prompt_after_registration
                    .store(true, Ordering::SeqCst);
            }
            self.agent.prompt_count.fetch_add(1, Ordering::SeqCst);
            self.agent.record("prompt");

            let result = self
                .agent
                .manager
                .send_prompt_unlinked_internal(conn_id, blocks)
                .await;

            // Drive completion scenarios after a successful enqueue.
            if result.is_ok() {
                let agent = Arc::clone(&self.agent);
                let scenario = self.agent.scenario;
                let block_completion = self.block_completion.load(Ordering::SeqCst);
                tokio::spawn(async move {
                    if block_completion {
                        agent.completion_gate.wait_if_armed(true).await;
                    }
                    // Optional hold for slow SessionStarted tests (identity path).
                    if agent.hold_session_started.load(Ordering::SeqCst) {
                        agent.session_started_release.notified().await;
                    }
                    match scenario {
                        Scenario::Happy => {
                            let text = agent
                                .finish_text
                                .lock()
                                .unwrap()
                                .clone()
                                .unwrap_or_else(|| "default title".into());
                            agent
                                .emit(AcpEvent::ContentDelta {
                                    text,
                                    parent_tool_use_id: None,
                                })
                                .await;
                            agent
                                .emit(AcpEvent::TurnComplete {
                                    origin: Default::default(),
                                    session_id: agent.external_id.clone(),
                                    stop_reason: "end_turn".into(),
                                    agent_type: "codex".into(),
                                    mark_awaiting_reply: false,
                                    termination_source: None,
                                    provider_turn_id: None,
                                })
                                .await;
                        }
                        Scenario::Permission => {
                            agent
                                .emit(AcpEvent::PermissionRequest {
                                    request_id: "p1".into(),
                                    tool_call: serde_json::json!({}),
                                    options: vec![],
                                    queued: 0,
                                })
                                .await;
                        }
                        Scenario::Question => {
                            // Codeg MCP question UI is not injected for InternalTitle;
                            // private-stream QuestionRequest is still an attempt failure.
                            agent
                                .emit(AcpEvent::QuestionRequest {
                                    question_id: "q1".into(),
                                    questions: vec![],
                                })
                                .await;
                        }
                        Scenario::Refusal => {
                            agent
                                .emit(AcpEvent::TurnComplete {
                                    origin: Default::default(),
                                    session_id: agent.external_id.clone(),
                                    stop_reason: "refusal".into(),
                                    agent_type: "codex".into(),
                                    mark_awaiting_reply: false,
                                    termination_source: None,
                                    provider_turn_id: None,
                                })
                                .await;
                        }
                        Scenario::Disconnect => {
                            agent
                                .emit(AcpEvent::StatusChanged {
                                    status: crate::acp::types::ConnectionStatus::Disconnected,
                                })
                                .await;
                        }
                        Scenario::MalformedOutput => {
                            agent
                                .emit(AcpEvent::ContentDelta {
                                    text: "   \n\t  ".into(),
                                    parent_tool_use_id: None,
                                })
                                .await;
                            agent
                                .emit(AcpEvent::TurnComplete {
                                    origin: Default::default(),
                                    session_id: agent.external_id.clone(),
                                    stop_reason: "end_turn".into(),
                                    agent_type: "codex".into(),
                                    mark_awaiting_reply: false,
                                    termination_source: None,
                                    provider_turn_id: None,
                                })
                                .await;
                        }
                        Scenario::RegistryFailure => {
                            // Should never prompt; if we get here the runner is wrong.
                        }
                    }
                });
            }
            result
        }

        async fn disconnect(&self, conn_id: &str) -> Result<(), AcpError> {
            self.agent.record("disconnect");
            self.agent.disconnect_count.fetch_add(1, Ordering::SeqCst);
            if self.agent.block_disconnect.load(Ordering::SeqCst) {
                self.agent.disconnect_gate.wait_if_armed(true).await;
                // Never completes if gate never released — models stuck disconnect.
                return Ok(());
            }
            self.agent.manager.disconnect(conn_id).await
        }
    }

    struct HiddenRunnerFixture {
        runner: HiddenAgentRunner,
        agent: Arc<FakeAgent>,
        driver: Arc<FakeTitleConnectionDriver>,
        registry: Arc<InternalAgentSessionRegistry>,
        data_dir: tempfile::TempDir,
        _db: Arc<AppDatabase>,
        // Hold cmd rx alive indirectly via agent
    }

    impl HiddenRunnerFixture {
        fn attempt(&self, locale: AppLocale) -> AutoTitleAttempt {
            AutoTitleAttempt {
                conversation_id: 42,
                attempt: 1,
                locale,
                first_user_text: "Fix the README search".into(),
                first_assistant_text: "Updated search section".into(),
                config: crate::auto_title::types::AutoTitleApiConfig {
                    api_url: "https://example.test/v1".into(),
                    api_key: "test-key".into(),
                    model: "test-model".into(),
                },
                config_gen: 0,
            }
        }

        fn was_disconnected(&self) -> bool {
            self.agent.was_disconnected()
        }

        fn prompt_count(&self) -> usize {
            self.agent.prompt_count()
        }
    }

    async fn hidden_runner_fixture() -> HiddenRunnerFixture {
        hidden_runner_fixture_for(Scenario::Happy).await
    }

    async fn hidden_runner_fixture_for(scenario: Scenario) -> HiddenRunnerFixture {
        let data_dir = tempfile::tempdir().expect("tempdir");
        let db = Arc::new(crate::db::test_helpers::fresh_in_memory_db().await);
        let registry = if matches!(scenario, Scenario::RegistryFailure) {
            let reg =
                InternalAgentSessionRegistry::new_empty_for_test(db.conn.clone(), data_dir.path())
                    .expect("registry");
            // Drop the persistence table so register fails while memory path still runs.
            use sea_orm::{ConnectionTrait, Statement};
            db.conn
                .execute(Statement::from_string(
                    db.conn.get_database_backend(),
                    "DROP TABLE IF EXISTS internal_agent_sessions".to_string(),
                ))
                .await
                .expect("drop table");
            reg
        } else {
            InternalAgentSessionRegistry::new_empty_for_test(db.conn.clone(), data_dir.path())
                .expect("registry")
        };

        crate::db::test_helpers::enable_agent_for_test(db.as_ref(), AgentType::Codex).await;
        let manager = ConnectionManager::new();
        let agent = FakeAgent::new(manager, scenario);
        let driver = FakeTitleConnectionDriver::new(Arc::clone(&agent), Arc::clone(&registry));
        let runner = HiddenAgentRunner::new(
            Arc::clone(&db),
            driver.clone() as Arc<dyn TitleConnectionDriver>,
            Arc::clone(&registry),
            data_dir.path().to_path_buf(),
        );
        HiddenRunnerFixture {
            runner,
            agent,
            driver,
            registry,
            data_dir,
            _db: db,
        }
    }

    #[tokio::test]
    async fn runner_registers_identity_before_sending_and_returns_clean_title() {
        let fixture = hidden_runner_fixture().await;
        fixture
            .agent
            .emit_session_started_before_subscription("internal-1");
        fixture
            .agent
            .finish_with("## \"  修复 README   搜索  \"\nexplanation");

        let title = fixture
            .runner
            .run(fixture.attempt(AppLocale::ZhCn), CancellationToken::new())
            .await
            .expect("title");

        assert_eq!(title, "修复 README 搜索");
        let (_, filter) = fixture.registry.shared_filter().await.expect("filter");
        assert!(filter.contains(AgentType::Codex, Some("internal-1"), None));
        assert!(fixture.agent.prompt_was_sent_after_registration());
        // Isolation: Noop has no ACP bus/transport target; private stream
        // is the only delivery surface used by the fake emit path.
        assert!(
            internal_title_event_emitter().acp_event_bus().is_none(),
            "EventEmitter::Noop must not expose an ACP internal bus"
        );
        assert!(
            fixture.agent.private_stream_events.load(Ordering::SeqCst) > 0,
            "private connection stream must receive Noop-emitted events"
        );
    }

    #[test]
    fn manager_title_spawn_policy_uses_noop_emitter_without_acp_bus() {
        let emitter = internal_title_event_emitter();
        assert!(
            matches!(emitter, EventEmitter::Noop),
            "production title spawn must use EventEmitter::Noop"
        );
        assert!(
            emitter.acp_event_bus().is_none(),
            "Noop must have no ACP internal bus / transport target"
        );
    }

    #[tokio::test]
    async fn permission_abnormal_stop_and_registry_failure_are_attempt_failures() {
        for scenario in [
            Scenario::Permission,
            Scenario::Question,
            Scenario::Refusal,
            Scenario::Disconnect,
            Scenario::MalformedOutput,
        ] {
            let fixture = hidden_runner_fixture_for(scenario).await;
            fixture
                .agent
                .emit_session_started_before_subscription("internal-1");
            let err = fixture
                .runner
                .run(fixture.attempt(AppLocale::En), CancellationToken::new())
                .await
                .expect_err("scenario must fail the attempt");
            match scenario {
                Scenario::Permission | Scenario::Question => {
                    assert!(
                        matches!(err, AutoTitleRunError::Interactive),
                        "{scenario:?} must classify as Interactive, got {err:?}"
                    );
                }
                Scenario::Refusal | Scenario::Disconnect => {
                    assert!(
                        matches!(err, AutoTitleRunError::AbnormalStop(_)),
                        "{scenario:?} must classify as AbnormalStop, got {err:?}"
                    );
                }
                Scenario::MalformedOutput => {
                    assert!(
                        matches!(err, AutoTitleRunError::EmptyOutput),
                        "{scenario:?} must classify as EmptyOutput, got {err:?}"
                    );
                }
                Scenario::Happy | Scenario::RegistryFailure => unreachable!(),
            }
            assert!(fixture.was_disconnected());
        }
        let registry_failure = hidden_runner_fixture_for(Scenario::RegistryFailure).await;
        registry_failure
            .agent
            .emit_session_started_before_subscription("internal-1");
        let reg_err = registry_failure
            .runner
            .run(
                registry_failure.attempt(AppLocale::En),
                CancellationToken::new(),
            )
            .await
            .expect_err("registry failure must fail");
        assert!(
            matches!(reg_err, AutoTitleRunError::Registry(_)),
            "registry failure must classify as Registry, got {reg_err:?}"
        );
        assert_eq!(
            registry_failure.prompt_count(),
            0,
            "registry failure must suppress the title prompt"
        );
        assert!(registry_failure.was_disconnected());
    }

    /// Yield until `pred` is true or wall-clock `budget` elapses.
    /// Does not advance Tokio virtual time — used when SQLite/registry work
    /// must finish outside a paused clock.
    async fn wait_condition_wall(budget: Duration, mut pred: impl FnMut() -> bool, failure: &str) {
        let started = std::time::Instant::now();
        while started.elapsed() < budget {
            if pred() {
                return;
            }
            tokio::task::yield_now().await;
        }
        assert!(pred(), "{failure}");
    }

    #[tokio::test]
    async fn overall_timeout_is_shared_across_spawn_handshake_and_completion() {
        let fixture = hidden_runner_fixture().await;
        // Configure phase blocks first; run status/config/lease/spawn under
        // real Tokio time so SQLite setup is not starved by a paused clock.
        fixture.driver.block_spawn.store(true, Ordering::SeqCst);
        fixture.driver.block_identity.store(true, Ordering::SeqCst);
        fixture
            .driver
            .block_completion
            .store(true, Ordering::SeqCst);

        let attempt = fixture.attempt(AppLocale::En);
        let agent = Arc::clone(&fixture.agent);
        let driver = Arc::clone(&fixture.driver);
        let runner = fixture.runner;

        let handle =
            tokio::spawn(async move { runner.run(attempt, CancellationToken::new()).await });

        // Real-time condition: spawn gate must be entered before virtual advances.
        timeout(Duration::from_secs(5), async {
            loop {
                if agent.spawn_gate.was_entered() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("spawn gate must be entered before the first timeout slice");

        // Freeze only for the strict 40+40+10 shared-deadline sequence.
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(40)).await;
        // Identity will block after spawn; release spawn so identity runs.
        agent.spawn_gate.release();

        // Pure async progress under pause; bound by wall clock, not yield count.
        wait_condition_wall(
            Duration::from_secs(5),
            || agent.identity_gate.was_entered(),
            "identity gate must be entered after spawn release",
        )
        .await;
        tokio::time::advance(Duration::from_secs(40)).await;
        agent.identity_gate.release();
        // identity_and_subscribe returns (None, rx); deliver SessionStarted
        // for registration then leave completion blocked.
        tokio::task::yield_now().await;
        agent.emit_session_started().await;

        // Durable registry registration is SQLite work outside virtual time.
        // Wait on the real prompt_count condition with a wall-clock budget and
        // only yields — do not advance the virtual clock past second 80.
        wait_condition_wall(
            Duration::from_secs(5),
            || agent.prompt_count.load(Ordering::SeqCst) > 0,
            "prompt must be sent before final timeout slice",
        )
        .await;
        // Shared deadline is exactly 90s: settle before awaiting the join.
        tokio::time::advance(Duration::from_secs(10)).await;
        wait_condition_wall(
            Duration::from_secs(5),
            || handle.is_finished(),
            "runner must settle at overall second 90 (shared deadline)",
        )
        .await;

        let result = handle.await.expect("join");
        assert!(
            matches!(result, Err(AutoTitleRunError::Timeout)),
            "expected Timeout, got {result:?}"
        );
        assert!(agent.was_disconnected());
        let _ = driver;
    }

    #[tokio::test]
    async fn slow_handshake_releases_discovery_lease_at_15_seconds_but_sends_only_after_registration(
    ) {
        let fixture = hidden_runner_fixture().await;
        // Do NOT emit SessionStarted before subscribe — hold it past 15s.
        // Keep real time until spawn returns a live connection and identity
        // subscribe completes. Fixed yield counts flake under full-suite load
        // (status/config/lease/spawn need real scheduler progress). Pause only
        // for the strict virtual-time 15s discovery-lease release sequence.
        // lease_deadline Instant is already set before identity wait; remaining
        // budget is still ~15s, so advancing 15 virtual seconds still fires it.
        fixture.agent.finish_with("Slow handshake title");

        let registry = Arc::clone(&fixture.registry);
        let agent = Arc::clone(&fixture.agent);
        let attempt = fixture.attempt(AppLocale::En);
        let runner = fixture.runner;

        let handle =
            tokio::spawn(async move { runner.run(attempt, CancellationToken::new()).await });

        // Bounded real-time wait for the actual spawn→identity transition.
        timeout(Duration::from_secs(5), async {
            loop {
                let live = agent.manager.get_state(&agent.conn_id).await.is_some();
                let identity = agent.identity_ready.load(Ordering::SeqCst);
                if live && identity {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("spawn must have returned a live connection before the 15s lease race");
        // Let the runner task enter wait_for_session_identity's select so the
        // lease timer is armed before we freeze the clock.
        tokio::task::yield_now().await;
        assert!(
            agent.manager.get_state(&agent.conn_id).await.is_some(),
            "spawn must have returned a live connection before the 15s lease race"
        );
        assert_eq!(
            agent.prompt_count(),
            0,
            "no SessionStarted yet: must not prompt before registration"
        );

        tokio::time::pause();

        // Advance past the 15s discovery-lease budget one second at a time so
        // the lease timer in wait_for_session_identity can fire.
        for _ in 0..15 {
            tokio::time::advance(Duration::from_secs(1)).await;
            tokio::task::yield_now().await;
        }
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }

        // Exclusive lease released: a shared discovery read must not block.
        let shared = timeout(Duration::from_millis(100), registry.shared_filter()).await;
        // timeout itself needs virtual time under pause — advance while racing.
        let shared = match shared {
            Ok(v) => v,
            Err(_) => {
                // Manually poll with advances.
                let fut = registry.shared_filter();
                tokio::pin!(fut);
                let mut resolved = None;
                for _ in 0..50 {
                    tokio::select! {
                        biased;
                        res = &mut fut => { resolved = Some(res); break; }
                        _ = async {
                            tokio::time::advance(Duration::from_millis(10)).await;
                        } => {}
                    }
                }
                resolved.expect("shared_filter must resolve after lease release")
            }
        };
        assert!(
            shared.is_ok(),
            "shared discovery lease must be acquirable after 15s"
        );
        // Drop the shared guard before the runner registers (needs exclusive).
        drop(shared);
        assert_eq!(
            agent.prompt_count(),
            0,
            "must not prompt before registration"
        );

        // Resume real Tokio time before SessionStarted so durable registry DB
        // work and end_turn completion are not raced by virtual auto-advance
        // or fixed yield budgets under full-suite load.
        tokio::time::resume();

        // Deliver identity before the overall 90s deadline.
        agent.emit_session_started().await;
        {
            let state = agent
                .manager
                .get_state(&agent.conn_id)
                .await
                .expect("state after SessionStarted emit");
            let external = state.read().await.external_id.clone();
            assert_eq!(
                external.as_deref(),
                Some(agent.external_id.as_str()),
                "SessionStarted must apply external_id on session state"
            );
        }
        let title = timeout(Duration::from_secs(5), handle)
            .await
            .expect("runner must settle after end_turn")
            .expect("task")
            .expect("title ok");
        assert_eq!(title, "Slow handshake title");
        assert_eq!(
            agent.prompt_count(),
            1,
            "exactly one prompt after durable registration"
        );
        assert!(agent.prompt_was_sent_after_registration());
    }

    #[tokio::test]
    async fn spawn_and_registry_failures_leave_reserved_root_sessions_filtered() {
        // Spawn failure: fake records the exact working_dir the runner passed.
        // After cleanup removes that directory, the path string remains under
        // reserved_root and is still matched by the lexical registry filter.
        let fixture = hidden_runner_fixture().await;
        fixture.agent.force_spawn_fail.store(true, Ordering::SeqCst);
        let reserved = fixture.registry.reserved_root().to_path_buf();

        let err = fixture
            .runner
            .run(fixture.attempt(AppLocale::En), CancellationToken::new())
            .await;
        assert!(
            matches!(err, Err(AutoTitleRunError::Spawn(_))),
            "forced spawn failure must surface Spawn, got {err:?}"
        );

        let run_dir = fixture
            .driver
            .last_working_dir()
            .expect("spawn must record the exact working_dir passed by the runner");
        assert!(
            crate::auto_title::internal_sessions::is_lexically_below(
                &run_dir.to_string_lossy(),
                &reserved,
            ),
            "runner spawn working_dir must be lexically under reserved_root: {run_dir:?}"
        );
        assert!(
            !run_dir.exists(),
            "per-run directory must be removed after spawn failure cleanup"
        );

        let (_, filter) = fixture.registry.shared_filter().await.expect("filter");
        assert!(
            filter.contains(AgentType::Codex, None, Some(&run_dir.to_string_lossy()),),
            "recorded run path must remain matched by reserved-root filter after removal"
        );

        // Outside reserved_root is not hidden by path fallback.
        let outside = fixture.data_dir.path().join("outside-reserved-run");
        assert!(
            !filter.contains(AgentType::Codex, None, Some(&outside.to_string_lossy())),
            "path outside reserved_root must not match the filter"
        );

        // Registry failure path: durable id and/or reserved-root path hide.
        let fixture2 = hidden_runner_fixture_for(Scenario::RegistryFailure).await;
        fixture2
            .agent
            .emit_session_started_before_subscription("internal-1");
        let err = fixture2
            .runner
            .run(fixture2.attempt(AppLocale::En), CancellationToken::new())
            .await;
        assert!(err.is_err(), "registry failure must fail the attempt");
        let recorded2 = fixture2
            .driver
            .last_working_dir()
            .expect("registry-failure path still spawns");
        let (_, filter2) = fixture2.registry.shared_filter().await.expect("filter");
        let path_hit = filter2.contains(AgentType::Codex, None, Some(&recorded2.to_string_lossy()));
        let id_hit = filter2.contains(AgentType::Codex, Some("internal-1"), None);
        assert!(
            path_hit || id_hit,
            "registry failure must still leave reserved-root sessions filtered (path={path_hit} id={id_hit})"
        );
    }

    #[tokio::test]
    async fn cancellation_interrupts_each_runner_phase_and_disconnects_after_spawn() {
        // Status/config are wrapped by the shared `phase()` helper in production.
        // There is no deterministic DB gate for status; StatusConfig cancels
        // immediately pre-run (limitation: does not prove mid-DB cancellation).
        // Spawn/identity/prompt/completion use explicit mid-phase gates.
        // Bound waits: an unbounded yield loop hangs the whole `cargo test`
        // process if spawn never starts (CI then dies at the 6h job cap).
        async fn wait_until(mut ready: impl FnMut() -> bool, what: &str) {
            let start = std::time::Instant::now();
            while !ready() {
                assert!(
                    start.elapsed() < Duration::from_secs(5),
                    "{what} not reached within 5s"
                );
                tokio::task::yield_now().await;
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
        for phase in [
            BlockedPhase::StatusConfig,
            BlockedPhase::Spawn,
            BlockedPhase::Identity,
            BlockedPhase::PromptSend,
            BlockedPhase::Completion,
        ] {
            let fixture = hidden_runner_fixture().await;
            let cancel = CancellationToken::new();
            match phase {
                BlockedPhase::StatusConfig => {
                    // Immediate pre-run cancel — status/config use phase() but
                    // have no injectable mid-call DB gate in this fixture.
                    cancel.cancel();
                }
                BlockedPhase::Spawn => {
                    fixture
                        .driver
                        .cancelable_spawn
                        .store(true, Ordering::SeqCst);
                    fixture.driver.block_spawn.store(true, Ordering::SeqCst);
                    fixture
                        .agent
                        .spawn_cancelled_no_id
                        .store(true, Ordering::SeqCst);
                }
                BlockedPhase::Identity => {
                    fixture
                        .agent
                        .emit_session_started_before_subscription("internal-1");
                    fixture.driver.block_identity.store(true, Ordering::SeqCst);
                }
                BlockedPhase::PromptSend => {
                    fixture
                        .agent
                        .emit_session_started_before_subscription("internal-1");
                    fixture.driver.block_prompt.store(true, Ordering::SeqCst);
                }
                BlockedPhase::Completion => {
                    fixture
                        .agent
                        .emit_session_started_before_subscription("internal-1");
                    fixture
                        .driver
                        .block_completion
                        .store(true, Ordering::SeqCst);
                    fixture.agent.finish_with("should not accept");
                }
            }

            let agent = Arc::clone(&fixture.agent);
            let registry = Arc::clone(&fixture.registry);
            let attempt = fixture.attempt(AppLocale::En);
            let cancel2 = cancel.clone();
            let runner = fixture.runner;

            let handle = tokio::spawn(async move { runner.run(attempt, cancel2).await });

            // Enter blocked phase then cancel (representative mid-phase gates).
            match phase {
                BlockedPhase::StatusConfig => {}
                BlockedPhase::Spawn => {
                    wait_until(|| agent.spawn_gate.was_entered(), "spawn gate").await;
                    cancel.cancel();
                    agent.spawn_gate.release();
                }
                BlockedPhase::Identity => {
                    wait_until(|| agent.identity_gate.was_entered(), "identity gate").await;
                    cancel.cancel();
                    agent.identity_gate.release();
                }
                BlockedPhase::PromptSend => {
                    wait_until(|| agent.prompt_gate.was_entered(), "prompt gate").await;
                    cancel.cancel();
                    agent.prompt_gate.release();
                }
                BlockedPhase::Completion => {
                    wait_until(|| agent.prompt_count() > 0, "prompt send").await;
                    cancel.cancel();
                    agent.completion_gate.release();
                }
            }

            let result = handle.await.expect("join");
            assert!(
                matches!(result, Err(AutoTitleRunError::Cancelled)),
                "phase {phase:?} expected Cancelled, got {result:?}"
            );

            match phase {
                BlockedPhase::StatusConfig | BlockedPhase::Spawn => {
                    assert_eq!(agent.disconnect_count.load(Ordering::SeqCst), 0);
                    assert_eq!(agent.prompt_count(), 0);
                    assert!(
                        agent.manager.get_state("title-conn-1").await.is_none(),
                        "no manager entry before spawn returns"
                    );
                }
                _ => {
                    assert_eq!(agent.disconnect_count.load(Ordering::SeqCst), 1);
                    // No later successful output acceptance: prompt may have
                    // started but completion must not commit a title.
                }
            }

            // Discovery lease released: shared_filter must acquire.
            let shared = timeout(Duration::from_millis(200), registry.shared_filter()).await;
            assert!(shared.is_ok(), "lease released after cancel at {phase:?}");
        }
    }

    #[tokio::test]
    async fn cancellation_interrupts_blocked_discovery_lease_acquisition() {
        let fixture = hidden_runner_fixture().await;
        let cancel = CancellationToken::new();
        let agent = Arc::clone(&fixture.agent);
        let registry = Arc::clone(&fixture.registry);
        let attempt = fixture.attempt(AppLocale::En);
        let cancel2 = cancel.clone();
        let runner = fixture.runner;

        // Hold exclusive discovery lease so runner blocks before spawn.
        let held_lease = registry.exclusive_discovery_lease().await;

        let mut handle = tokio::spawn(async move { runner.run(attempt, cancel2).await });

        // Yield enough for status/config to finish and reach lease acquisition.
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;

        // Prove fake spawn has not started while the external lease is held.
        assert!(
            !agent.order.lock().unwrap().contains(&"spawn_enter"),
            "spawn must not start while discovery lease is blocked"
        );
        assert_eq!(agent.prompt_count(), 0);
        assert_eq!(agent.disconnect_count.load(Ordering::SeqCst), 0);
        assert!(
            agent.manager.get_state("title-conn-1").await.is_none(),
            "no manager entry before spawn while discovery lease is blocked"
        );

        // Cancel while the external held lease is still held.
        cancel.cancel();

        // Bounded wait: OLD code hangs on uncancelable exclusive_discovery_lease
        // and fails this assertion rather than hanging the suite indefinitely.
        let settled = timeout(Duration::from_millis(500), &mut handle).await;
        assert!(
            settled.is_ok(),
            "runner must settle on cancellation while discovery lease is blocked"
        );
        let result = settled.unwrap().expect("join");
        assert!(
            matches!(result, Err(AutoTitleRunError::Cancelled)),
            "expected Cancelled, got {result:?}"
        );

        assert_eq!(agent.prompt_count(), 0);
        assert_eq!(agent.disconnect_count.load(Ordering::SeqCst), 0);
        assert!(
            !agent.order.lock().unwrap().contains(&"spawn_enter"),
            "spawn must not run after cancellation during lease wait"
        );
        assert!(
            agent.manager.get_state("title-conn-1").await.is_none(),
            "no manager entry after cancelled lease acquisition"
        );

        // Release the held lease only after cancellation result assertions.
        drop(held_lease);
    }

    /// Full 15s exclusive discovery budget must start after acquisition.
    /// Pre-arming Instant before the exclusive wait would leave only ~5s after
    /// a 10s blocked wait (assertion-level RED for the old one-line bug).
    #[tokio::test]
    async fn discovery_lease_budget_starts_after_acquisition() {
        use std::task::Poll;

        let fixture = hidden_runner_fixture().await;
        let registry = Arc::clone(&fixture.registry);
        let cancel = CancellationToken::new();

        let held_lease = registry.exclusive_discovery_lease().await;

        tokio::time::pause();
        let overall_deadline = Instant::now() + Duration::from_secs(OVERALL_DEADLINE_SECS);
        let acquire = acquire_discovery_lease(registry.as_ref(), &cancel, overall_deadline);
        tokio::pin!(acquire);

        // One explicit poll: helper has entered exclusive acquisition and is Pending.
        assert!(
            matches!(futures::poll!(&mut acquire), Poll::Pending),
            "must be blocked on exclusive discovery lease while external guard is held"
        );

        // Virtual wait while still blocked — pre-armed budget would burn here.
        tokio::time::advance(Duration::from_secs(10)).await;

        drop(held_lease);
        let (guard, lease_deadline) = acquire.await.expect("acquire after external release");

        // Post-acquire arm: full 15s remaining from current virtual Instant.
        // Pre-arm would have ~5s left after the 10s blocked advance above.
        assert_eq!(
            lease_deadline.saturating_duration_since(Instant::now()),
            Duration::from_secs(DISCOVERY_LEASE_SECS),
            "lease budget must be a full 15s after acquisition"
        );
        drop(guard);
    }

    /// Durable registration (short `register` after the long exclusive lease drops)
    /// must observe cancellation. Hold a shared discovery read so `register()`
    /// queues for the exclusive write; cancel while that queue is blocked.
    #[tokio::test]
    async fn cancellation_interrupts_blocked_durable_registration() {
        let fixture = hidden_runner_fixture().await;
        let registry = Arc::clone(&fixture.registry);
        let agent = Arc::clone(&fixture.agent);
        let attempt = fixture.attempt(AppLocale::En);
        let cancel = CancellationToken::new();
        let cancel2 = cancel.clone();
        let runner = fixture.runner;

        let mut handle = tokio::spawn(async move { runner.run(attempt, cancel2).await });

        // Real time until spawn + identity subscribe (no SessionStarted yet).
        timeout(Duration::from_secs(5), async {
            loop {
                let live = agent.manager.get_state(&agent.conn_id).await.is_some();
                let identity = agent.identity_ready.load(Ordering::SeqCst);
                if live && identity {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("spawn + identity subscribe before lease race");
        tokio::task::yield_now().await;
        assert_eq!(agent.prompt_count(), 0);

        // Virtual 15s drops the long exclusive discovery lease.
        tokio::time::pause();
        for _ in 0..15 {
            tokio::time::advance(Duration::from_secs(1)).await;
            tokio::task::yield_now().await;
        }
        for _ in 0..50 {
            tokio::task::yield_now().await;
        }

        // Acquire and HOLD a shared read guard so short register() cannot take write.
        let held_shared = {
            let fut = registry.shared_filter();
            tokio::pin!(fut);
            let mut resolved = None;
            for _ in 0..100 {
                tokio::select! {
                    biased;
                    res = &mut fut => {
                        resolved = Some(res.expect("shared_filter after lease drop"));
                        break;
                    }
                    _ = async {
                        tokio::time::advance(Duration::from_millis(10)).await;
                        tokio::task::yield_now().await;
                    } => {}
                }
            }
            let (guard, _) = resolved.expect("shared discovery must be acquirable after 15s");
            guard
        };

        // Resume real time for SessionStarted delivery + register lock queueing.
        tokio::time::resume();
        agent.emit_session_started().await;

        // Prove a writer is queued: Tokio RwLock fairness blocks new readers while
        // a write waiter exists behind our held shared guard.
        let probe_blocked = timeout(Duration::from_secs(2), async {
            loop {
                let probe = tokio::spawn({
                    let registry = Arc::clone(&registry);
                    async move { registry.shared_filter().await }
                });
                // Brief real-time window: if no write is queued, the probe finishes.
                let finished = timeout(Duration::from_millis(30), async {
                    loop {
                        if probe.is_finished() {
                            break;
                        }
                        tokio::task::yield_now().await;
                    }
                })
                .await;
                if finished.is_err() {
                    // Still running after 30ms ⇒ blocked behind write waiter.
                    probe.abort();
                    let _ = probe.await;
                    return;
                }
                let _ = probe.await;
                tokio::task::yield_now().await;
            }
        })
        .await;
        assert!(
            probe_blocked.is_ok(),
            "short register() must queue exclusive write (new shared_filter stays blocked)"
        );
        assert_eq!(
            agent.prompt_count(),
            0,
            "must not prompt before registration"
        );

        // Cancel while shared read is still held (register remains blocked).
        cancel.cancel();

        // OLD: register() ignores cancellation → hangs past this bound (assertion fail).
        // GREEN: phase()-wrapped register returns Cancelled promptly.
        let settled = timeout(Duration::from_millis(500), &mut handle).await;
        assert!(
            settled.is_ok(),
            "runner must settle on cancellation while durable registration is blocked"
        );
        let result = settled.unwrap().expect("join");
        assert!(
            matches!(result, Err(AutoTitleRunError::Cancelled)),
            "expected Cancelled, got {result:?}"
        );
        assert_eq!(
            agent.prompt_count(),
            0,
            "must not prompt after cancel at register"
        );
        assert_eq!(
            agent.disconnect_count.load(Ordering::SeqCst),
            1,
            "post-spawn cancel must disconnect exactly once"
        );
        assert!(
            agent.manager.get_state(&agent.conn_id).await.is_none(),
            "no manager entry after cancelled registration cleanup"
        );

        // Release held shared guard only after result assertions.
        drop(held_shared);
    }

    #[tokio::test]
    async fn blocked_disconnect_cleanup_is_bounded_and_releases_the_attempt() {
        let fixture = hidden_runner_fixture().await;
        fixture
            .agent
            .emit_session_started_before_subscription("internal-1");
        fixture
            .driver
            .block_completion
            .store(true, Ordering::SeqCst);
        fixture.agent.block_disconnect.store(true, Ordering::SeqCst);

        // Sibling sentinel under reserved_root must survive per-run cleanup.
        let reserved = fixture.registry.reserved_root().to_path_buf();
        let sentinel_dir = reserved.join("sentinel-sibling");
        std::fs::create_dir_all(&sentinel_dir).expect("sentinel dir");
        let sentinel_file = sentinel_dir.join("keep.txt");
        std::fs::write(&sentinel_file, b"keep").expect("sentinel file");

        let agent = Arc::clone(&fixture.agent);
        let driver = Arc::clone(&fixture.driver);
        let attempt = fixture.attempt(AppLocale::En);
        let runner = fixture.runner;

        let handle =
            tokio::spawn(async move { runner.run(attempt, CancellationToken::new()).await });

        // Reach completion wait then expire overall deadline.
        wait_condition_wall(
            Duration::from_secs(5),
            || agent.prompt_count() > 0 && agent.completion_gate.was_entered(),
            "runner must reach completion phase",
        )
        .await;
        tokio::time::pause();
        let run_dir = driver
            .last_working_dir()
            .expect("spawn records exact per-run working_dir");
        assert!(
            run_dir.exists(),
            "per-run directory must exist before cleanup"
        );
        assert_ne!(
            run_dir, sentinel_dir,
            "run dir must not be the sentinel sibling"
        );

        // Force timeout by advancing remaining overall budget.
        tokio::time::advance(Duration::from_secs(90)).await;

        // Disconnect is blocked; advance 5s cleanup budget.
        wait_condition_wall(
            Duration::from_secs(5),
            || agent.disconnect_count.load(Ordering::SeqCst) >= 1,
            "runner must enter cleanup before its cleanup budget is advanced",
        )
        .await;
        tokio::time::advance(Duration::from_secs(5)).await;
        // The cleanup deadline is due; resumed time lets the driver observe it.
        tokio::time::resume();
        let result = timeout(Duration::from_secs(2), handle).await;
        assert!(result.is_ok(), "runner must settle after cleanup budget");
        let outcome = result.unwrap().expect("join");
        // Original outcome preserved (Timeout).
        assert!(
            matches!(outcome, Err(AutoTitleRunError::Timeout)),
            "expected Timeout, got {outcome:?}"
        );
        assert!(
            agent.disconnect_count.load(Ordering::SeqCst) >= 1,
            "disconnect must be attempted"
        );
        assert!(
            !run_dir.exists(),
            "exact per-run directory must be removed after bounded cleanup: {run_dir:?}"
        );
        assert!(
            sentinel_dir.exists() && sentinel_file.exists(),
            "sibling sentinel under reserved_root must remain"
        );
    }

    /// Completion path must treat broadcast `RecvError::Lagged` as terminal
    /// (same strictness as Closed / identity lag), not silently continue into
    /// partial or empty title text.
    #[tokio::test]
    async fn collect_title_output_treats_lagged_as_abnormal_stop() {
        // Tiny capacity so a few sends without a recv produce Lagged first.
        let (tx, mut rx) = broadcast::channel::<Arc<EventEnvelope>>(1);
        let make = |seq: u64, payload: AcpEvent| {
            Arc::new(EventEnvelope {
                seq,
                connection_id: "title-lag".into(),
                payload,
            })
        };

        // Overflow retained buffer; first recv is Lagged. Keep an end_turn so
        // OLD (ignore Lagged) can still accept a partial/empty Ok completion.
        let _ = tx.send(make(
            1,
            AcpEvent::ContentDelta {
                text: "partial-title".into(),
                parent_tool_use_id: None,
            },
        ));
        let _ = tx.send(make(
            2,
            AcpEvent::ContentDelta {
                text: "more".into(),
                parent_tool_use_id: None,
            },
        ));
        let _ = tx.send(make(
            3,
            AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "internal-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "codex".into(),
                mark_awaiting_reply: false,
                termination_source: None,
                provider_turn_id: None,
            },
        ));

        let cancel = CancellationToken::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        let result = collect_title_output(&cancel, deadline, &mut rx).await;

        match result {
            Err(AutoTitleRunError::AbnormalStop(msg)) => {
                assert!(
                    msg.to_ascii_lowercase().contains("lagged"),
                    "AbnormalStop message must mention stream lag, got {msg:?}"
                );
            }
            other => panic!("expected AbnormalStop with lagged message, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn collect_title_output_discards_retried_attempt_text() {
        let (tx, mut rx) = broadcast::channel::<Arc<EventEnvelope>>(8);
        let event = |seq: u64, payload: AcpEvent| {
            Arc::new(EventEnvelope {
                seq,
                connection_id: "title-retry".into(),
                payload,
            })
        };

        tx.send(event(
            1,
            AcpEvent::ContentDelta {
                text: "old".into(),
                parent_tool_use_id: None,
            },
        ))
        .unwrap();
        tx.send(event(2, AcpEvent::TurnAttemptRollback { attempt: 1 }))
            .unwrap();
        tx.send(event(
            3,
            AcpEvent::ContentDelta {
                text: "accepted".into(),
                parent_tool_use_id: None,
            },
        ))
        .unwrap();
        tx.send(event(
            4,
            AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "internal-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "grok".into(),
                mark_awaiting_reply: false,
                termination_source: None,
                provider_turn_id: None,
            },
        ))
        .unwrap();

        let cancel = CancellationToken::new();
        let deadline = Instant::now() + Duration::from_secs(2);
        assert_eq!(
            collect_title_output(&cancel, deadline, &mut rx)
                .await
                .unwrap(),
            "accepted"
        );
    }

    #[test]
    fn locale_display_names_cover_all_ten_supported_locales() {
        let cases = [
            (AppLocale::En, "English"),
            (AppLocale::ZhCn, "Simplified Chinese"),
            (AppLocale::ZhTw, "Traditional Chinese"),
            (AppLocale::Ja, "Japanese"),
            (AppLocale::Ko, "Korean"),
            (AppLocale::Es, "Spanish"),
            (AppLocale::De, "German"),
            (AppLocale::Fr, "French"),
            (AppLocale::Pt, "Portuguese"),
            (AppLocale::Ar, "Arabic"),
        ];
        for (locale, expected) in cases {
            assert_eq!(locale_display_name(locale), expected);
            let prompt = build_title_prompt(locale, "t", "r");
            assert!(
                prompt.contains(expected),
                "prompt must embed {expected}, got {prompt}"
            );
            assert!(
                !prompt.contains("zh_cn") && !prompt.contains("zh_tw"),
                "prompt must not use serde wire ids"
            );
        }
    }

    #[test]
    fn normalize_generated_title_strips_markdown_and_caps_at_80_scalars() {
        assert_eq!(
            normalize_generated_title("## \"  修复 README   搜索  \"\nexplanation"),
            Some("修复 README 搜索".into())
        );
        assert_eq!(
            normalize_generated_title("* `hello world`"),
            Some("hello world".into())
        );
        // Monotonic codepoints so first half ≠ second half (no AA collapse).
        let long: String = (0..100)
            .map(|i| char::from_u32(0x4E00 + i as u32).unwrap_or('字'))
            .collect();
        let got = normalize_generated_title(&long).expect("title");
        assert_eq!(got.chars().count(), 80);
        assert_eq!(normalize_generated_title("   \n\t"), None);
    }

    #[test]
    fn normalize_generated_title_collapses_exact_double_stream_concat() {
        assert_eq!(
            normalize_generated_title("文档过大无法翻译的原因文档过大无法翻译的原因"),
            Some("文档过大无法翻译的原因".into())
        );
        // Short reduplication stays (half < 4 scalars).
        assert_eq!(
            normalize_generated_title("测试测试"),
            Some("测试测试".into())
        );
    }
}
