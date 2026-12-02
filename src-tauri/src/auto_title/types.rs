use std::sync::Arc;

use sea_orm::DatabaseConnection;

use crate::models::system::AppLocale;

/// Immutable, event-owned snapshot of a completed turn for lifecycle title work.
/// Built under the SessionState lock at TurnComplete and never re-reads live state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnCompletionSnapshot {
    pub conversation_id: i32,
    pub turn_token: String,
    pub locale: AppLocale,
    pub final_text: Arc<str>,
}

/// Result of applying a usable completion to an auto-title job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CompletionTransition {
    pub usable_turn_seq: i32,
    pub became_ready: bool,
}

/// Snapshot of title API credentials bound to a claim/attempt.
///
/// Never `Serialize` this type. `Debug` redacts the API key.
#[derive(Clone, PartialEq, Eq)]
pub struct AutoTitleApiConfig {
    pub api_url: String,
    pub api_key: String,
    pub model: String,
}

impl AutoTitleApiConfig {
    /// True when url, key, and model are all non-empty after trim.
    pub fn is_enabled(&self) -> bool {
        !self.api_url.trim().is_empty()
            && !self.api_key.trim().is_empty()
            && !self.model.trim().is_empty()
    }

    /// Placeholder config for failure/recovery paths that ignore credentials.
    pub fn empty() -> Self {
        Self {
            api_url: String::new(),
            api_key: String::new(),
            model: String::new(),
        }
    }
}

impl std::fmt::Debug for AutoTitleApiConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AutoTitleApiConfig")
            .field("api_url", &self.api_url)
            .field("api_key", &"***")
            .field("model", &self.model)
            .finish()
    }
}

/// Claim for a single automatic-title generation attempt. Carries a config
/// snapshot loaded under the mutation gate + claim transaction so the runner
/// never re-reads live settings mid-flight.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoTitleClaim {
    pub conversation_id: i32,
    pub attempt: i32,
    pub first_user_text: String,
    pub first_assistant_text: String,
    pub locale: AppLocale,
    pub attempt_turn_seq: i32,
    pub config: AutoTitleApiConfig,
    pub config_gen: i64,
}

/// Runner input for one direct-completion title attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoTitleAttempt {
    pub conversation_id: i32,
    pub attempt: i32,
    pub locale: AppLocale,
    pub first_user_text: String,
    pub first_assistant_text: String,
    pub config: AutoTitleApiConfig,
    pub config_gen: i64,
}

impl AutoTitleAttempt {
    /// Build a runner attempt from a durable claim snapshot.
    pub fn from_claim(claim: &AutoTitleClaim) -> Self {
        Self {
            conversation_id: claim.conversation_id,
            attempt: claim.attempt,
            locale: claim.locale,
            first_user_text: claim.first_user_text.clone(),
            first_assistant_text: claim.first_assistant_text.clone(),
            config: claim.config.clone(),
            config_gen: claim.config_gen,
        }
    }
}

/// Failure modes for an isolated title run. Cancellation and timeout are
/// distinct so the coordinator can decide retry policy without re-parsing
/// strings.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AutoTitleRunError {
    #[error("title run cancelled")]
    Cancelled,
    #[error("title agent unavailable or disabled")]
    Unavailable,
    #[error("title agent spawn failed: {0}")]
    Spawn(String),
    #[error("title agent identity wait failed: {0}")]
    Identity(String),
    #[error("internal session registry failed: {0}")]
    Registry(String),
    #[error("interactive permission or question on title run")]
    Interactive,
    #[error("title run timed out")]
    Timeout,
    #[error("title run stopped abnormally: {0}")]
    AbnormalStop(String),
    #[error("title run produced empty output")]
    EmptyOutput,
}

/// Outcome of an atomic generated-title commit. Only [`Committed`] may trigger
/// the post-commit conversation upsert once the coordinator lands in Task 8.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FinalizeTitleOutcome {
    Committed,
    Cancelled,
}

/// Durable transition after a failed title attempt. `Ready` means attempt two
/// can start immediately (a newer usable turn already exists).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureTransition {
    Ready,
    RetryWait,
    Exhausted,
    Cancelled,
}

/// Why a connection was launched. Title capture bypasses internal purposes.
///
/// `Roundtable` is service-owned and is not hidden generation. Hidden
/// generation also strips companion tools and multi-turn behavior the room
/// still needs; roundtable admission uses its own deny-by-default policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConnectionPurpose {
    User,
    Delegation,
    InternalProbe,
    InternalTitle,
    /// Hidden document-translation run (reserved cwd, no UI / MCP injection).
    InternalTranslate,
    /// A roundtable member owned by the service, not by an observer window.
    Roundtable,
}

impl ConnectionPurpose {
    /// Title and translate generation share hidden-lifecycle policy (no MCP
    /// injection, no title capture, suppressed terminal prefix / bg watch,
    /// auto-decline permissions). Probe is **not** hidden generation — it
    /// keeps probe-only admission paths.
    ///
    /// `Roundtable` is excluded on purpose. It must not capture an ordinary
    /// conversation, but it is not a hidden-generation session.
    pub fn is_hidden_generation(self) -> bool {
        matches!(self, Self::InternalTitle | Self::InternalTranslate)
    }
}

/// Launch-time purpose and optional inherited locale for a connection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionLaunchContext {
    pub purpose: ConnectionPurpose,
    pub inherited_locale: Option<AppLocale>,
    pub delegation_can_spawn_child: bool,
    /// The personal agent's own connection: companion tools are the
    /// personal-agent set, and the session is marked before the process starts.
    pub personal_agent: bool,
}

impl Default for ConnectionLaunchContext {
    /// Test-only English user default. Production UI/automation roots must use
    /// [`user_launch_context_from_db`]; chat roots/resume use
    /// `channel_launch_context_from_db`.
    fn default() -> Self {
        Self {
            purpose: ConnectionPurpose::User,
            inherited_locale: Some(AppLocale::En),
            delegation_can_spawn_child: false,
            personal_agent: false,
        }
    }
}

/// Optional explicit visible text and locale supplied by a prompt producer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromptCaptureContext {
    pub visible_text: Option<String>,
    pub locale: Option<AppLocale>,
}

impl PromptCaptureContext {
    pub fn new(visible_text: Option<String>, locale: Option<AppLocale>) -> Self {
        Self {
            visible_text,
            locale,
        }
    }
}

/// Normalized visible prompt text and resolved locale after capture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedPrompt {
    pub visible_text: String,
    pub locale: AppLocale,
}

/// Lossy parser for the ten supported snake-case wire locale identifiers.
/// Unknown, empty, and mixed-case values return `None` so callers can fall back.
pub fn parse_supported_app_locale(value: Option<&str>) -> Option<AppLocale> {
    match value? {
        "en" => Some(AppLocale::En),
        "zh_cn" => Some(AppLocale::ZhCn),
        "zh_tw" => Some(AppLocale::ZhTw),
        "ja" => Some(AppLocale::Ja),
        "ko" => Some(AppLocale::Ko),
        "es" => Some(AppLocale::Es),
        "de" => Some(AppLocale::De),
        "fr" => Some(AppLocale::Fr),
        "pt" => Some(AppLocale::Pt),
        "ar" => Some(AppLocale::Ar),
        _ => None,
    }
}

/// Persist locale as the same snake-case wire identifier accepted by
/// [`parse_supported_app_locale`].
pub fn app_locale_to_wire(locale: AppLocale) -> &'static str {
    match locale {
        AppLocale::En => "en",
        AppLocale::ZhCn => "zh_cn",
        AppLocale::ZhTw => "zh_tw",
        AppLocale::Ja => "ja",
        AppLocale::Ko => "ko",
        AppLocale::Es => "es",
        AppLocale::De => "de",
        AppLocale::Fr => "fr",
        AppLocale::Pt => "pt",
        AppLocale::Ar => "ar",
    }
}

/// Build optional capture context from wire `visibleText` / `locale` fields.
///
/// - Both absent → `None` (manager falls back to ACP blocks + connection locale).
/// - `Some(visible_text)` including empty is preserved as authoritative.
/// - Locale is lossy: unknown/mixed-case wire values become `None` so the
///   request is accepted and the connection effective locale is used.
pub fn prompt_capture_from_wire(
    visible_text: Option<String>,
    locale: Option<String>,
) -> Option<PromptCaptureContext> {
    if visible_text.is_none() && locale.is_none() {
        return None;
    }
    Some(PromptCaptureContext::new(
        visible_text,
        parse_supported_app_locale(locale.as_deref()),
    ))
}

/// User-purpose launch context from persisted `SystemLanguageSettings.language`.
/// Production UI and automation roots must use this rather than a context-free
/// English default. Load failures fall back to English.
pub async fn user_launch_context_from_db(conn: &DatabaseConnection) -> ConnectionLaunchContext {
    let language = crate::commands::system_settings::load_system_language_settings(conn)
        .await
        .map(|settings| settings.language)
        .unwrap_or_default();
    ConnectionLaunchContext {
        purpose: ConnectionPurpose::User,
        inherited_locale: Some(language),
        delegation_can_spawn_child: false,
        personal_agent: false,
    }
}

#[cfg(test)]
mod tests {
    use super::{AutoTitleApiConfig, ConnectionPurpose};

    #[test]
    fn auto_title_api_config_debug_redacts_key() {
        let cfg = AutoTitleApiConfig {
            api_url: "https://api.example.com/v1".into(),
            api_key: "sk-super-secret-value".into(),
            model: "gpt-4o-mini".into(),
        };
        let dbg = format!("{cfg:?}");
        assert!(dbg.contains("***"), "Debug must redact key: {dbg}");
        assert!(
            !dbg.contains("sk-super-secret-value"),
            "Debug must not leak key: {dbg}"
        );
        assert!(dbg.contains("https://api.example.com/v1"));
        assert!(dbg.contains("gpt-4o-mini"));
    }

    #[test]
    fn hidden_generation_matrix() {
        assert!(
            ConnectionPurpose::InternalTitle.is_hidden_generation(),
            "title is hidden generation"
        );
        assert!(
            ConnectionPurpose::InternalTranslate.is_hidden_generation(),
            "translate is hidden generation"
        );
        assert!(
            !ConnectionPurpose::User.is_hidden_generation(),
            "user is not hidden generation"
        );
        assert!(
            !ConnectionPurpose::Delegation.is_hidden_generation(),
            "delegation is not hidden generation"
        );
        assert!(
            !ConnectionPurpose::InternalProbe.is_hidden_generation(),
            "probe stays probe-only, not hidden generation"
        );
    }
}
