use std::path::PathBuf;
use std::sync::Arc;

use crate::acp::delegation::broker::DelegationBroker;
use crate::acp::delegation::continuation::coordinator::DelegationContinuationCoordinator;
use crate::acp::delegation::continuation::store::{ContinuationStore, DbContinuationStore};
use crate::acp::delegation::event_emitter::CompletionOutboxDispatcher;
use crate::acp::delegation::lease::CompanionLeaseRegistry;
use crate::acp::delegation::listener::TokenRegistry;
use crate::acp::delegation::metrics::DelegationMetrics;
use crate::acp::manager::ConnectionManager;
use crate::acp::InternalEventBus;
use crate::auto_title::{AutoTitleCoordinator, InternalAgentSessionRegistry};
use crate::chat_channel::manager::ChatChannelManager;
use crate::commands::conversation_experience::ConversationExperienceMutationGate;
use crate::commands::delegation::DelegationRuntimeSettings;
use crate::db::AppDatabase;
use crate::document_translate::DocumentTranslationService;
use crate::pet_state_mapper::PetStateHandle;
use crate::reference_search::ReferenceSearchRegistry;
use crate::terminal::manager::TerminalManager;
use crate::web::event_bridge::{EventEmitter, WebEventBroadcaster};
use crate::web::WebServerState;
use crate::workspace_transfer::WorkspaceTransferManager;

pub struct AppState {
    pub db: AppDatabase,
    pub connection_manager: ConnectionManager,
    pub terminal_manager: TerminalManager,
    pub event_broadcaster: Arc<WebEventBroadcaster>,
    /// Process-wide bus for typed `Arc<EventEnvelope>` delivery to
    /// in-process consumers (lifecycle, pet state mapper, chat-channel
    /// subscribers). Distinct from `event_broadcaster`, which carries
    /// JSON-shaped `WebEvent`s for transport-bound delivery.
    pub acp_event_bus: Arc<InternalEventBus>,
    pub emitter: EventEmitter,
    pub data_dir: PathBuf,
    /// Shared registry of internal-only agent sessions (auto-title runs, etc.).
    /// One instance is cloned into Tauri managed state and embedded Axum state.
    pub internal_sessions: Arc<InternalAgentSessionRegistry>,
    /// Durable automatic-title worker. Shared by lifecycle, Tauri commands, and Axum.
    pub auto_title_coordinator: Arc<AutoTitleCoordinator>,
    /// Process-wide on-demand document translation (capacity 1). Shared by
    /// Tauri commands and Axum so both transports share the same admission.
    pub document_translation: Arc<DocumentTranslationService>,
    /// Process-local mutation gate for conversation-experience settings.
    pub conversation_experience_gate: Arc<ConversationExperienceMutationGate>,
    /// Process-wide guarded pull-job registry for incremental reference search.
    /// Desktop/server construct one factory+registry; embedded Axum clones the
    /// same managed instance so both transports share limit epochs.
    pub reference_search_registry: Arc<ReferenceSearchRegistry>,
    pub web_server_state: WebServerState,
    pub chat_channel_manager: ChatChannelManager,
    pub workspace_transfer: Arc<WorkspaceTransferManager>,
    /// Latest ambient `PetState` written by `pet_state_subscriber_task`.
    /// Read by `pet_get_current_state` so a freshly-opened pet window can
    /// pick up the current state without waiting for the next transition.
    pub pet_state: PetStateHandle,
    /// Multi-agent delegation broker. Spawned in both desktop and server
    /// mode at startup; the UDS listener task forwards incoming companion
    /// requests here. v1 uses the default `DelegationConfig`; settings UI
    /// hot-swaps via `delegation_broker.set_config`.
    pub delegation_broker: Arc<DelegationBroker>,
    pub continuation_coordinator: Arc<DelegationContinuationCoordinator>,
    /// Process-local delegation reliability metrics (route/accepted/terminal/
    /// wait/cancel). Shared with broker, supervisor, listener, and route launch.
    pub delegation_metrics: Arc<DelegationMetrics>,
    /// Durable completion events are dispatched after commit and replayed on
    /// startup/periodic scans. Shared by Tauri and Axum mutation surfaces.
    pub completion_outbox_dispatcher: Arc<CompletionOutboxDispatcher>,
    /// Live route_policy / stalled_after_seconds / enabled snapshot shared by
    /// route resolution and the soft-watchdog supervisor. Updated only after
    /// a successful settings transaction (or one clamped load at startup).
    pub delegation_runtime_settings: DelegationRuntimeSettings,
    /// Per-launch ephemeral tokens identifying parent ACP connections.
    /// Registered when `load_mcp_servers_for_agent` injects the
    /// `codeg-mcp` MCP entry, revoked on parent teardown.
    pub delegation_tokens: Arc<TokenRegistry>,
    /// Authenticated companion ready-lease registry. Shared with the
    /// listener and MCP injection so Codeg routes wait for ready before
    /// emitting Connected.
    pub delegation_leases: Arc<CompanionLeaseRegistry>,
    /// Absolute path of the UDS / named pipe the companion connects to.
    /// PID-scoped so multiple codeg processes on the same host don't fight.
    pub delegation_socket_path: PathBuf,
    /// Hot-swappable live-feedback (`check_user_feedback`) enable flag. Shared
    /// with the `DelegationInjection` so MCP injection reads it, and updated by
    /// the feedback settings command on save. Populated at startup by
    /// `apply_persisted_feedback_config`.
    pub feedback_config: crate::acp::feedback::FeedbackRuntimeConfig,
    /// Hot-swappable ask-user-question (`ask_user_question`) enable flag. Shared
    /// with the `DelegationInjection` so MCP injection reads it, and updated by
    /// the question settings command on save. Populated at startup by
    /// `apply_persisted_question_config`.
    pub question_config: crate::acp::question::QuestionRuntimeConfig,
    /// Hot-swappable get-session-info (`get_session_info`) enable flag. Shared
    /// with the `DelegationInjection` so MCP injection reads it, and updated by
    /// the session-info settings command on save. Populated at startup by
    /// `apply_persisted_session_info_config`.
    pub session_info_config: crate::acp::session_info::SessionInfoRuntimeConfig,
    /// Hot-swappable chat-authoring flags (`create_automation` /
    /// `create_work_task`). Shared with the `DelegationInjection` so MCP
    /// injection reads it, re-read by the authoring write path at call time, and
    /// updated by the chat-authoring settings command on save. Populated at
    /// startup by `apply_persisted_chat_authoring_config`.
    pub chat_authoring_config: crate::acp::chat_authoring::ChatAuthoringRuntimeConfig,
    /// Hot-swappable browser-tools (`browser_list_tabs` / `browser_snapshot`)
    /// enable flag. Shared with the `DelegationInjection` so MCP injection
    /// reads it, and re-read at call time by the access impl so switching it
    /// off reaches sessions that are already running. Populated at startup by
    /// `apply_persisted_browser_tools_config`. Carried in both runtimes even
    /// though only the desktop one has a browser: the status popover lists
    /// every group, and a flag that existed in one build only would be a
    /// second shape of `AppState` to keep in step.
    pub browser_tools_config: crate::acp::browser_tools::BrowserToolsRuntimeConfig,
    /// Hot-swappable computer-use settings (the group switch, the grant
    /// timeout, the blocklist). Shared with the `DelegationInjection` so MCP
    /// injection reads it, re-read at call time by the desktop access impl,
    /// and watched by the desktop's computer service, which ends every grant
    /// when the group is switched off. Carried in both runtimes for the same
    /// reason as `browser_tools_config`: one setting, one popover.
    pub computer_tools_config: crate::acp::computer_tools::ComputerToolsRuntimeConfig,
    /// codeg-server's computer service, where the person who runs it has let
    /// it share the screen it runs on (`CODEG_COMPUTER_USE`) — set once,
    /// after the persisted settings are applied. Never set in the desktop
    /// app's web service: its screen is shared from the desktop window.
    pub computer_service: std::sync::OnceLock<Arc<crate::commands::computer::ComputerService>>,
    /// Serializes mutually-exclusive system operations — in-place
    /// self-update, restart, rollback — so a second click can't race a
    /// download/swap already in flight. Handlers `try_lock` and reject when
    /// held (an upgrade is already running).
    pub system_op_lock: Arc<tokio::sync::Mutex<()>>,
    /// Source of truth for an in-flight / completed app self-update, shared by
    /// the desktop (tauri-plugin-updater) and server (in-place swap) paths.
    /// The upgrade UI subscribes to it and re-syncs from a snapshot on mount,
    /// so download progress survives settings-page navigation and reloads.
    pub update_state: crate::update::AppUpdateStateHandle,
    /// One roundtable coordinator slot. Desktop and the embedded web server
    /// clone this handle; neither constructs a second service.
    pub roundtable: Arc<crate::roundtable::RoundtableSlot>,
    /// Headless `codeg-cli` runs. Built in both runtimes at startup; its
    /// routes are served under `/api` and on the loopback listener.
    pub cli_runs: Arc<crate::cli_run::CliRunService>,
    /// The loopback listener and discovery file the CLIs of this machine
    /// come in by, and the setting that turns them on and off.
    pub cli_access: Arc<crate::cli_run::CliAccess>,
}

pub fn default_system_op_lock() -> Arc<tokio::sync::Mutex<()>> {
    Arc::new(tokio::sync::Mutex::new(()))
}

pub fn default_update_state() -> crate::update::AppUpdateStateHandle {
    crate::update::new_update_state_handle()
}

pub fn default_connection_manager() -> ConnectionManager {
    ConnectionManager::new()
}

pub fn default_terminal_manager() -> TerminalManager {
    TerminalManager::new()
}

pub fn default_chat_channel_manager() -> ChatChannelManager {
    ChatChannelManager::new()
}

/// Named result of [`build_delegation_stack`]. Keeps the shared desktop/
/// server/test bootstrap surface readable without a 9-element tuple.
pub struct DelegationStack {
    pub broker: Arc<DelegationBroker>,
    pub tokens: Arc<TokenRegistry>,
    pub leases: Arc<CompanionLeaseRegistry>,
    pub socket_path: PathBuf,
    pub feedback: crate::acp::feedback::FeedbackRuntimeConfig,
    pub ask: crate::acp::question::QuestionRuntimeConfig,
    pub sessions: crate::acp::session_info::SessionInfoRuntimeConfig,
    pub authoring: crate::acp::chat_authoring::ChatAuthoringRuntimeConfig,
    pub runtime_settings: DelegationRuntimeSettings,
    pub metrics: Arc<DelegationMetrics>,
    pub continuation_store: Arc<dyn ContinuationStore>,
    pub continuation_coordinator: Arc<DelegationContinuationCoordinator>,
    pub browser: crate::acp::browser_tools::BrowserToolsRuntimeConfig,
    pub computer: crate::acp::computer_tools::ComputerToolsRuntimeConfig,
}

/// Build the delegation broker + token registry + per-process UDS socket
/// path. Shared between codeg-server bootstrap and the Tauri `setup` block
/// so both modes apply identical depth limit + timeout defaults.
///
/// The listener task is _not_ spawned here — callers spawn it after they
/// own an `Arc<AppState>` (or the relevant pieces) so the listener can
/// borrow the long-lived state without circular Arc shenanigans.
pub fn build_delegation_stack(
    connection_manager: &ConnectionManager,
    db_conn: sea_orm::DatabaseConnection,
    data_dir: PathBuf,
) -> DelegationStack {
    use crate::acp::connection::DelegationInjection;
    use crate::acp::delegation::attention::{DbDelegationAttentionStore, DelegationAttentionStore};
    use crate::acp::delegation::broker::{
        ChildStatusLookup, ConversationDepthLookup, DbChildStatusLookup, DbDepthLookup,
    };
    use crate::acp::delegation::event_emitter::{
        ConnectionManagerEventEmitter, DelegationEventEmitter,
    };
    use crate::acp::delegation::listener::default_socket_path;
    use crate::acp::delegation::live_reply::{
        ChildLiveReplyLookup, ConnectionManagerLiveReplyLookup,
    };
    use crate::acp::delegation::meta_writer::{ConnectionManagerMetaWriter, DelegationMetaWriter};
    use crate::acp::delegation::spawner::ConnectionSpawner;
    use crate::acp::delegation::store::{DbDelegationTaskStore, DelegationTaskStore};
    use crate::acp::manager::ConnectionManagerSpawner;

    let cm_arc = Arc::new(connection_manager.clone_ref());
    let recovery_authorizations = Arc::new(
        crate::acp::recovery_authorization::RecoveryAuthorizationService::new(db_conn.clone()),
    );
    connection_manager.install_recovery_authorization_service(recovery_authorizations.clone());
    recovery_authorizations.start_maintenance();
    let db_arc = Arc::new(AppDatabase {
        conn: db_conn.clone(),
    });
    let continuation_store =
        Arc::new(DbContinuationStore::new(db_conn.clone())) as Arc<dyn ContinuationStore>;
    connection_manager.install_continuation_store(continuation_store.clone());
    // Create the shared runtime handle before the spawner so child launches
    // always resolve against the live watch snapshot (never a second DB load).
    let runtime_settings = DelegationRuntimeSettings::default();
    let assistants_dir = data_dir.clone();
    let spawner = Arc::new(ConnectionManagerSpawner {
        manager: cm_arc.clone(),
        db: db_arc.clone(),
        data_dir: Arc::new(data_dir),
        runtime: runtime_settings.clone(),
    }) as Arc<dyn ConnectionSpawner>;
    let depth_lookup =
        Arc::new(DbDepthLookup { db: db_arc.clone() }) as Arc<dyn ConversationDepthLookup>;
    let run_store = Arc::new(crate::acp::delegation::run_store::RunStore::new(
        db_arc.clone(),
    ));
    // Share the same RunStore with the task store so settle CAS and parent-end
    // durable sweeps observe one process-local instance.
    let task_store = Arc::new(DbDelegationTaskStore::from_run_store(run_store.clone()))
        as Arc<dyn DelegationTaskStore>;
    let attention_store = Arc::new(DbDelegationAttentionStore::new(db_arc.clone()))
        as Arc<dyn DelegationAttentionStore>;
    let agent_availability =
        Arc::new(crate::acp::connection::DbAgentAvailabilityLookup { db: db_arc.clone() })
            as Arc<dyn crate::acp::connection::AgentAvailabilityLookup>;
    let assistants = Arc::new(crate::acp::delegation::assistants::DbAssistantLookup {
        db: db_arc.clone(),
        data_dir: assistants_dir,
    }) as Arc<dyn crate::acp::delegation::assistants::AssistantLookup>;
    let status_lookup = Arc::new(DbChildStatusLookup { db: db_arc }) as Arc<dyn ChildStatusLookup>;
    let meta_writer = Arc::new(ConnectionManagerMetaWriter {
        manager: cm_arc.clone(),
    }) as Arc<dyn DelegationMetaWriter>;
    let live_reply_lookup = Arc::new(ConnectionManagerLiveReplyLookup {
        manager: cm_arc.clone(),
    }) as Arc<dyn ChildLiveReplyLookup>;
    let event_emitter = Arc::new(ConnectionManagerEventEmitter {
        manager: cm_arc.clone(),
    }) as Arc<dyn DelegationEventEmitter>;
    let delegation_metrics = Arc::new(DelegationMetrics::default());
    let broker = Arc::new(
        DelegationBroker::with_writers(spawner, depth_lookup, meta_writer, event_emitter)
            .with_task_store(task_store)
            .with_run_store(run_store)
            .with_attention_store(attention_store)
            .with_status_lookup(status_lookup)
            .with_live_reply_lookup(live_reply_lookup)
            .with_metrics(delegation_metrics.clone())
            .with_assistants(assistants),
    );
    let continuation_port = Arc::new(
        crate::acp::delegation::continuation::coordinator::ManagerContinuationPort::new(cm_arc),
    );
    let continuation_coordinator = Arc::new(DelegationContinuationCoordinator::new(
        continuation_store.clone(),
        broker.clone(),
        delegation_metrics.clone(),
        continuation_port,
        Arc::new(crate::acp::delegation::continuation::coordinator::SystemContinuationClock::new()),
    ));
    let tokens = Arc::new(TokenRegistry::with_continuation_coordinator(
        continuation_coordinator.clone(),
    ));
    let leases = Arc::new(CompanionLeaseRegistry::default());
    let socket_path = default_socket_path(&std::env::temp_dir());
    let feedback = crate::acp::feedback::FeedbackRuntimeConfig::new();
    let ask = crate::acp::question::QuestionRuntimeConfig::new();
    let sessions = crate::acp::session_info::SessionInfoRuntimeConfig::new();
    let authoring = crate::acp::chat_authoring::ChatAuthoringRuntimeConfig::new();
    let browser = crate::acp::browser_tools::BrowserToolsRuntimeConfig::new();
    let computer = crate::acp::computer_tools::ComputerToolsRuntimeConfig::new();

    // Soft-supervisor wake channel: tx side is shared via SupervisorWake on
    // injection + broker; rx is taken once at desktop/server startup after
    // reconcile (see spawn_delegation_supervisor).
    let (wake_tx, wake_rx) = tokio::sync::mpsc::channel(64);
    let supervisor_wake = crate::acp::delegation::supervisor::SupervisorWake::new(wake_tx);
    broker.set_supervisor_wake(supervisor_wake.clone());

    // Install the injection on the manager so spawn_agent picks it up
    // without an extra parameter at every call site.
    connection_manager.install_delegation(DelegationInjection {
        broker: broker.clone(),
        continuation_coordinator: Arc::downgrade(&continuation_coordinator),
        parent_connection_exit_causes: Arc::new(
            crate::acp::connection::ParentConnectionExitCauses::default(),
        ),
        tokens: tokens.clone(),
        leases: leases.clone(),
        socket_path: socket_path.clone(),
        agent_availability,
        feedback: feedback.clone(),
        ask: ask.clone(),
        sessions: sessions.clone(),
        authoring: authoring.clone(),
        browser: browser.clone(),
        computer: computer.clone(),
        // Same backing manager as the listener's question lookup; used only by
        // the run_connection teardown guard to reclaim a parked ask.
        questions: Arc::new(crate::acp::manager::ConnectionManagerQuestionLookup {
            manager: Arc::new(connection_manager.clone_ref()),
        }) as Arc<dyn crate::acp::question::SessionQuestionAccess>,
        supervisor_wake,
        metrics: delegation_metrics.clone(),
        // Grok `exit_plan_mode` bridge — always wired (native plan mode, no
        // feature flag), same backing manager as the question lookup.
        plan_approvals: Arc::new(crate::acp::manager::ConnectionManagerPlanApprovalLookup {
            manager: Arc::new(connection_manager.clone_ref()),
        }) as Arc<dyn crate::acp::plan_approval::SessionPlanApprovalAccess>,
    });

    // Park the wake receiver on the broker until startup takes it.
    broker.park_supervisor_wake_rx(wake_rx);

    DelegationStack {
        broker,
        tokens,
        leases,
        socket_path,
        feedback,
        ask,
        sessions,
        authoring,
        runtime_settings,
        metrics: delegation_metrics,
        continuation_store,
        continuation_coordinator,
        browser,
        computer,
    }
}

/// Production tool-execution watchdog supervisor loop.
///
/// Uses a coalescing wake ([`ConnectionManager::wake_tool_watchdog`]) plus a
/// bounded periodic scan. Deadlines are derived from recorded timestamps, not
/// scan count, so wake/scan jitter cannot accumulate. Settings must already be
/// loaded/clamped onto the shared registry before this is spawned.
pub fn spawn_tool_watchdog_supervisor(connection_manager: crate::acp::manager::ConnectionManager) {
    use crate::acp::tool_watchdog::{WatchdogInstant, CANCEL_CONVERGENCE_SECS};
    use std::time::Duration;

    /// Bounded periodic scan cadence. Wake may run earlier; timestamps decide
    /// deadlines either way.
    const SCAN_INTERVAL: Duration = Duration::from_secs(1);

    let wake = connection_manager.tool_watchdog_wake.clone();
    let run = async move {
        let convergence = Duration::from_secs(CANCEL_CONVERGENCE_SECS);
        let mut interval = tokio::time::interval(SCAN_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        // Skip the immediate first tick burst so startup work settles.
        interval.tick().await;
        loop {
            tokio::select! {
                _ = interval.tick() => {}
                // Coalescing: multiple notify_one between scans collapse to one.
                _ = wake.notified() => {}
            }
            let report = connection_manager
                .scan_and_execute_cancellations(WatchdogInstant::now(), convergence)
                .await;
            if report.escalations_spawned > 0 || !report.warnings.is_empty() {
                tracing::info!(
                    escalations = report.escalations_spawned,
                    warnings = report.warnings.len(),
                    "[tool_watchdog] scan advanced warnings / spawned cancellations"
                );
            }
        }
    };
    #[cfg(feature = "tauri-runtime")]
    tauri::async_runtime::spawn(run);
    #[cfg(not(feature = "tauri-runtime"))]
    tokio::spawn(run);
    tracing::info!("[tool_watchdog] production cancel supervisor started");
}

/// Spawn the soft supervisor after Task 8 reconcile and with/before the
/// delegation listener. Observe-only: no cancel/settle/route capability.
pub fn spawn_delegation_supervisor(
    broker: Arc<crate::acp::delegation::broker::DelegationBroker>,
    connection_manager: crate::acp::manager::ConnectionManager,
    runtime: &DelegationRuntimeSettings,
) {
    use crate::acp::delegation::broker::{BrokerObservationSink, BrokerObservationSource};
    use crate::acp::delegation::supervisor::{DelegationSupervisor, SystemClock};

    let Some(wake_rx) = broker.take_supervisor_wake_rx() else {
        tracing::warn!("[delegation] supervisor wake rx already taken; skipping soft supervisor");
        return;
    };

    let threshold_rx = {
        let (tx, rx) = tokio::sync::watch::channel(runtime.snapshot().stalled_after_seconds);
        let mut settings_rx = runtime.subscribe();
        let bridge = async move {
            loop {
                if settings_rx.changed().await.is_err() {
                    break;
                }
                let secs = settings_rx.borrow().stalled_after_seconds;
                if tx.send(secs).is_err() {
                    break;
                }
            }
        };
        #[cfg(feature = "tauri-runtime")]
        tauri::async_runtime::spawn(bridge);
        #[cfg(not(feature = "tauri-runtime"))]
        tokio::spawn(bridge);
        rx
    };

    let source = Arc::new(BrokerObservationSource {
        broker: broker.clone(),
        manager: Arc::new(connection_manager.clone_ref()),
    });
    let sink = Arc::new(BrokerObservationSink {
        broker: broker.clone(),
    });
    let supervisor = DelegationSupervisor::with_metrics(
        source,
        sink,
        Arc::new(SystemClock),
        threshold_rx,
        wake_rx,
        broker.metrics(),
    );
    let run = async move {
        supervisor.run().await;
        tracing::info!("[delegation] soft supervisor exited");
    };
    #[cfg(feature = "tauri-runtime")]
    tauri::async_runtime::spawn(run);
    #[cfg(not(feature = "tauri-runtime"))]
    tokio::spawn(run);
}

pub fn spawn_completion_outbox_dispatcher(dispatcher: Arc<CompletionOutboxDispatcher>) {
    let run = async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_secs(30));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            interval.tick().await;
            match dispatcher.dispatch_pending().await {
                Ok(delivered) if delivered > 0 => tracing::info!(
                    delivered,
                    "[delegation] completion outbox dispatch complete"
                ),
                Ok(_) => {}
                Err(error) => tracing::warn!(
                    error = %error,
                    "[delegation] completion outbox dispatch will retry"
                ),
            }
        }
    };
    #[cfg(feature = "tauri-runtime")]
    tauri::async_runtime::spawn(run);
    #[cfg(not(feature = "tauri-runtime"))]
    tokio::spawn(run);
}

impl AppState {
    /// Test-only constructor: build an `AppState` wired to an in-memory
    /// database and a `WebOnly` event emitter. Suitable for axum-test driven
    /// HTTP integration tests where no Tauri runtime is available.
    ///
    /// `data_dir` is a temp directory; handlers that touch it must use
    /// `tempfile::tempdir()` and pass the resulting path in.
    ///
    /// Uses an inert title runner that panics if invoked. Prefer
    /// [`Self::new_for_test_with_title_runner`] for deterministic Task 9
    /// integration coverage.
    #[cfg(any(test, feature = "test-utils"))]
    pub fn new_for_test(db: crate::db::AppDatabase, data_dir: PathBuf) -> Self {
        // Ordinary tests never construct a production manager driver.
        Self::new_for_test_with_title_runner(
            db,
            data_dir,
            Arc::new(crate::auto_title::coordinator::InertTitleAgentRunner),
        )
    }

    /// Test constructor that injects a deterministic [`crate::auto_title::TitleAgentRunner`].
    /// Shares the same process-local [`ConversationExperienceMutationGate`] wiring
    /// as desktop/server/embedded constructors (one gate per AppState).
    #[cfg(any(test, feature = "test-utils"))]
    pub fn new_for_test_with_title_runner(
        db: crate::db::AppDatabase,
        data_dir: PathBuf,
        runner: Arc<dyn crate::auto_title::TitleAgentRunner>,
    ) -> Self {
        use crate::acp::{EventBusMetrics, InternalEventBus};
        use crate::web::event_bridge::WebEventBroadcaster;

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let metrics = Arc::new(EventBusMetrics::default());
        let acp_event_bus = Arc::new(InternalEventBus::new(metrics));
        let emitter = EventEmitter::web_only(broadcaster.clone(), acp_event_bus.clone());
        let connection_manager = default_connection_manager();
        let stack = build_delegation_stack(&connection_manager, db.conn.clone(), data_dir.clone());
        let completion_outbox_dispatcher = Arc::new(
            CompletionOutboxDispatcher::new(
                Arc::new(AppDatabase {
                    conn: db.conn.clone(),
                }),
                emitter.clone(),
            )
            .with_metrics(stack.metrics.clone()),
        );
        // Freshly migrated fixture DB: empty registry is correct and keeps
        // this constructor synchronous for existing integration tests.
        let internal_sessions =
            InternalAgentSessionRegistry::new_empty_for_test(db.conn.clone(), &data_dir)
                .expect("empty internal session registry for tests");
        let title_db = Arc::new(crate::db::AppDatabase {
            conn: db.conn.clone(),
        });
        let conversation_experience_gate = Arc::new(ConversationExperienceMutationGate::default());
        // Never start the production notification worker from test constructors.
        // Share the same gate Arc that settings cores use.
        let auto_title_coordinator = AutoTitleCoordinator::new_with_gate(
            title_db,
            runner,
            Arc::clone(&conversation_experience_gate),
            EventEmitter::Noop,
        );
        let document_translation = {
            let translate_db = Arc::new(crate::db::AppDatabase {
                conn: db.conn.clone(),
            });
            crate::document_translate::DocumentTranslationService::new_inert(translate_db)
        };
        // Synchronous test constructor installs the production factory at the
        // default limit. Async fixtures that need another value call
        // `set_limit` before wrapping the state in Arc / sharing it.
        let reference_search_registry = crate::reference_search::ReferenceSearchRegistry::new(
            crate::commands::conversation_experience::DEFAULT_REFERENCE_SEARCH_LIMIT,
            Arc::new(crate::reference_search::ProductionReferenceSourceFactory {
                db: db.conn.clone(),
            }),
        );
        let cli_runs = crate::cli_run::CliRunService::new(
            &db,
            &connection_manager,
            emitter.clone(),
            acp_event_bus.clone(),
            data_dir.clone(),
            crate::cli_run::wire::RuntimeKind::Server,
        );
        let cli_access = crate::cli_run::CliAccess::new(cli_runs.clone(), data_dir.clone());
        Self {
            db,
            connection_manager,
            terminal_manager: default_terminal_manager(),
            event_broadcaster: broadcaster,
            acp_event_bus,
            emitter,
            data_dir,
            internal_sessions,
            auto_title_coordinator,
            document_translation,
            conversation_experience_gate,
            reference_search_registry,
            web_server_state: crate::web::WebServerState::new(),
            chat_channel_manager: default_chat_channel_manager(),
            workspace_transfer: Arc::new(
                crate::workspace_transfer::WorkspaceTransferManager::new_for_tests(
                    std::time::Duration::from_secs(60),
                ),
            ),
            pet_state: crate::pet_state_mapper::new_pet_state_handle(),
            delegation_broker: stack.broker,
            continuation_coordinator: stack.continuation_coordinator,
            delegation_metrics: stack.metrics,
            completion_outbox_dispatcher,
            delegation_runtime_settings: stack.runtime_settings,
            delegation_tokens: stack.tokens,
            delegation_leases: stack.leases,
            delegation_socket_path: stack.socket_path,
            feedback_config: stack.feedback,
            question_config: stack.ask,
            session_info_config: stack.sessions,
            chat_authoring_config: stack.authoring,
            browser_tools_config: stack.browser,
            computer_tools_config: stack.computer,
            computer_service: std::sync::OnceLock::new(),
            system_op_lock: default_system_op_lock(),
            update_state: default_update_state(),
            roundtable: Arc::new(crate::roundtable::RoundtableSlot::new()),
            cli_runs,
            cli_access,
        }
    }
}
