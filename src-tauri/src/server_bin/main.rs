use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use codeg_lib::app_state::AppState;
use codeg_lib::web::event_bridge::{EventEmitter, WebEventBroadcaster};
use codeg_lib::web::{
    addresses_for_bind, advertise_host, find_static_dir_standalone, resolve_persisted_server_token,
    WebServerState,
};

fn completion_protocol_configuration_failure(
    error: codeg_lib::acp::delegation::workflow::CompletionProtocolConfigurationRemoved,
) -> (u8, String) {
    (
        2,
        format!("[delegation][FATAL] {}: {}", error.code(), error),
    )
}

fn main() -> ExitCode {
    // Capture our own executable path before anything can rename it (an
    // in-place upgrade swaps the binary mid-run; `current_exe()` would then
    // resolve to a `" (deleted)"` path on Linux). Cheap, single-shot.
    codeg_lib::update::runtime::prime_self_exe();

    // Support --version flag
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return ExitCode::SUCCESS;
    }

    // `--supervise`: run as the process supervisor that owns the worker's
    // lifecycle (PID 1 in Docker). It spawns `codeg-server` without this
    // flag and relaunches it after an in-place upgrade. Never returns.
    if args.iter().any(|a| a == "--supervise") {
        // This mode never reaches init_server(); install a stderr-only
        // subscriber so the supervisor's diagnostics still reach Docker logs.
        let _log_guard = codeg_lib::logging::init::init_stderr_only();
        codeg_lib::supervise::run();
    }

    // When invoked as a git credential helper (by the script written via
    // `git_credential::create_credential_helper_script`), respond to git's
    // credential protocol on stdin and exit. Mirrors the desktop binary's
    // early-exit in `main.rs` so server deployments don't accidentally try
    // to start a second server instance per `git credential` invocation.
    if codeg_lib::roundtable::roundtable_qualify_requested(&args) {
        return codeg_lib::roundtable::run_roundtable_qualify();
    }

    if args.iter().any(|a| a == "--credential-helper") {
        // Subprocess mode, before init_server(): stderr-only subscriber so
        // helper diagnostics aren't dropped, while stdout stays the git
        // credential protocol channel.
        let _log_guard = codeg_lib::logging::init::init_stderr_only();
        codeg_lib::git_credential::run_credential_helper();
        return ExitCode::SUCCESS;
    }

    // PATH initialisation MUST happen before the tokio runtime is created.
    // std::env::set_var is not thread-safe (unsafe in Rust edition 2024);
    // #[tokio::main] would spawn worker threads before we reach this point.
    codeg_lib::process::ensure_node_in_path();
    codeg_lib::process::ensure_user_npm_prefix_in_path();

    // Resolve and pin `CODEG_DATA_DIR` before any threads exist.
    //
    // Two things matter here, both single-shot:
    //
    // 1. Absolutize: child processes (notably the credential helper
    //    subprocess invoked by git from inside the user's repo) inherit
    //    the env var and use it via `keyring_store::tokens_file_path` to
    //    find `tokens.json`. A relative `CODEG_DATA_DIR=data` would
    //    otherwise resolve against git's CWD, not the server's startup
    //    CWD, and the helper would silently miss the token file even
    //    though we found the database.
    //
    // 2. Fill in the default if unset, so every downstream resolver —
    //    `paths::codeg_uploads_root`, `paths::codeg_pets_root`,
    //    the credential subprocess — converges on the same root the
    //    server itself chose for the database. Without this, a default
    //    deployment (env var unset) puts the DB under
    //    `dirs::data_dir()/codeg` but uploads under `~/.codeg/uploads`,
    //    splitting the persistent surface across two filesystem roots
    //    and silently breaking single-volume backups, container mounts,
    //    and any `file://` URI in session history that points at an
    //    upload.
    //
    // `std::env::set_var` is not thread-safe (unsafe in Rust edition
    // 2024); doing this before the tokio runtime is built guarantees we
    // are still single-threaded.
    let resolved_data_dir = std::env::var("CODEG_DATA_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| default_data_dir());
    let resolved_data_dir = codeg_lib::git_credential::absolutize(&resolved_data_dir);
    std::env::set_var("CODEG_DATA_DIR", &resolved_data_dir);
    // This process's `codeg-cli` discovery file, for everything it starts: a
    // CLI run from one of its terminals or agents connects back to THIS
    // runtime, not to whichever else shares the data directory. Overrides a
    // value inherited from a runtime this one was started from.
    std::env::set_var(
        codeg_lib::cli_run::discovery::ENDPOINT_FILE_ENV,
        codeg_lib::cli_run::discovery::file_for(&resolved_data_dir, std::process::id()),
    );

    // The codeg-cli installed beside this server, for everything it starts
    // (`cli_run::shim`): the matching one, whatever else is on their PATH.
    if let Some(cli) = codeg_lib::update::runtime::self_exe()
        .parent()
        .map(|dir| {
            dir.join(if cfg!(windows) {
                "codeg-cli.exe"
            } else {
                "codeg-cli"
            })
        })
        .filter(|p| p.metadata().is_ok_and(|m| m.is_file() && m.len() > 0))
    {
        std::env::set_var(codeg_lib::cli_run::shim::CLI_ENV, cli);
    }

    // Install the logging subscriber now that CODEG_DATA_DIR is pinned (the logs
    // dir resolves from it). Doing it here — before the first server diagnostic
    // below — captures even the CODEG_HOME warning and the FATAL upload-quota
    // abort. Hold the guard for the whole process so buffered file lines flush
    // on a graceful exit.
    let _log_guard = codeg_lib::logging::init::init_server();

    if let Err(error) =
        codeg_lib::acp::delegation::workflow::reject_removed_completion_protocol_configuration()
    {
        let (exit_code, message) = completion_protocol_configuration_failure(error);
        tracing::error!("{message}");
        return ExitCode::from(exit_code);
    }

    // `CODEG_HOME` overrides `CODEG_DATA_DIR` for uploads/pets inside
    // `paths::codeg_*_root` (legacy `~/.codeg/` layout). If both are set
    // and resolve to different roots, the database and uploads land on
    // different filesystems — a silent split. Warn loudly so the
    // operator notices before relying on a backup or volume mount that
    // only covers one of them.
    if let Some(home) = std::env::var_os("CODEG_HOME").filter(|s| !s.is_empty()) {
        let home_path = codeg_lib::git_credential::absolutize(std::path::Path::new(&home));
        if home_path != resolved_data_dir {
            tracing::warn!(
                "[paths][WARN] CODEG_HOME ({}) and CODEG_DATA_DIR ({}) point at different roots. \
                 Uploads/pets follow CODEG_HOME; the database follows CODEG_DATA_DIR. \
                 Unset one or align them to avoid split state.",
                home_path.display(),
                resolved_data_dir.display()
            );
        }
    }

    // Strict-mode quota validation runs before any I/O. Failing fast
    // here means a misconfigured strict deployment never reaches the
    // tokio runtime, never binds a port, and never persists config —
    // the operator sees the FATAL line and a clean exit code 2.
    codeg_lib::web::handlers::files::log_upload_quota_config_at_startup();
    if let Err(err) = codeg_lib::web::handlers::files::validate_upload_quota_config() {
        tracing::error!("[uploads][FATAL] {err}; aborting startup.");
        // Return (don't process::exit) so `_log_guard` drops on the way out and
        // flushes the non-blocking file appender before the process ends.
        return ExitCode::from(2);
    }

    // The opt-in proxy-JWT authentication is all-or-nothing: a half-set or
    // misspelled configuration aborts here rather than serving with an
    // authentication the operator did not mean (see `web::proxy_auth`).
    let proxy_auth_config = match codeg_lib::web::proxy_auth::ProxyAuthConfig::from_env() {
        Ok(config) => config,
        Err(err) => {
            tracing::error!("[AUTH][FATAL] {err}; aborting startup.");
            return ExitCode::from(2);
        }
    };

    // Before anything opens the database (see `runtime_lock`): every server
    // shares the data directory, and waits while a `codeg-cli --standalone`
    // server has it — which itself takes it alone, or leaves untouched.
    let exclusive = std::env::var(codeg_lib::runtime_lock::EXCLUSIVE_ENV).is_ok_and(|v| v == "1");
    let _runtime_lock = match codeg_lib::runtime_lock::hold_for_server(&resolved_data_dir) {
        Ok(Some(lock)) => Some(lock),
        Ok(None) => {
            tracing::error!(
                "[SERVER] {} is in use by another codeg; a --standalone server needs it alone",
                resolved_data_dir.display()
            );
            return ExitCode::from(codeg_lib::runtime_lock::BUSY_EXIT_CODE);
        }
        Err(e) if exclusive => {
            tracing::error!(
                "[SERVER][FATAL] cannot take {} alone: {e}",
                resolved_data_dir.display()
            );
            return ExitCode::from(1);
        }
        Err(e) if codeg_lib::runtime_lock::locking_unsupported(&e) => {
            tracing::warn!(
                "[SERVER][WARN] {} cannot lock files ({e}); going on without, so a \
                 `codeg-cli --standalone` there would not see this server",
                resolved_data_dir.display()
            );
            None
        }
        Err(e) => {
            // Not run unlocked: a private server could be using the database.
            tracing::error!(
                "[SERVER][FATAL] cannot lock {} for this runtime: {e}",
                resolved_data_dir.display()
            );
            return ExitCode::from(1);
        }
    };

    // A `codeg-cli --standalone` server ends with the codeg-cli that started
    // it: its stdin closes when that process is gone, a crash included.
    if std::env::var(codeg_lib::runtime_lock::EXIT_ON_STDIN_EOF_ENV).is_ok_and(|v| v == "1") {
        let endpoint =
            codeg_lib::cli_run::discovery::file_for(&resolved_data_dir, std::process::id());
        std::thread::spawn(move || {
            use std::io::Read;
            let mut stdin = std::io::stdin();
            let mut sink = [0u8; 256];
            while matches!(stdin.read(&mut sink), Ok(n) if n > 0) {}
            // No CLI may find this process once it is gone, and its broker
            // socket goes with it: `exit` runs no destructor to remove either.
            let _ = std::fs::remove_file(&endpoint);
            #[cfg(unix)]
            let _ = std::fs::remove_file(
                codeg_lib::acp::delegation::listener::default_socket_path(&std::env::temp_dir()),
            );
            std::process::exit(0);
        });
    }

    // `main` returns the worker's exit code so `_log_guard` drops here — after
    // the runtime finishes — flushing any buffered file logs on a clean exit.
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("Failed to build tokio runtime")
        .block_on(async_main(proxy_auth_config))
}

async fn async_main(
    proxy_auth_config: Option<codeg_lib::web::proxy_auth::ProxyAuthConfig>,
) -> ExitCode {
    let port: u16 = std::env::var("CODEG_PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3080);
    let host = std::env::var("CODEG_HOST").unwrap_or_else(|_| "0.0.0.0".to_string());

    // Reserve the port before any startup reconciliation or background work.
    // A duplicate launch must not mutate the live server's database and only
    // then discover the port conflict. Keep this listener until axum serves it.
    let addr = format!("{}:{}", host, port);
    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(listener) => listener,
        Err(e) => {
            tracing::error!("[SERVER] Failed to bind {}: {}", addr, e);
            return ExitCode::FAILURE;
        }
    };
    if let Err(e) = codeg_lib::web::socket_inherit::mark_listener_non_inheritable(&listener) {
        tracing::warn!(
            "[SERVER][WARN] failed to mark listener non-inheritable: {}",
            e
        );
    }

    // Sweep stale ACP binary cache trash (rename-aside fallback artifacts).
    // Detached OS thread: cannot block startup, panics are caught and dropped,
    // errors are silenced, no subprocesses spawned.
    std::thread::spawn(|| {
        let _ = std::panic::catch_unwind(|| {
            codeg_lib::acp::binary_cache::migrate_legacy_root();
            codeg_lib::sweep_acp_binary_trash();
            codeg_lib::sweep_acp_scratch_dirs();
        });
    });

    // CODEG_DATA_DIR was already resolved and absolutized in `main()` so
    // all path resolvers across the process see the same root. Read it
    // back rather than re-deriving the default.
    let data_dir =
        PathBuf::from(std::env::var("CODEG_DATA_DIR").expect("CODEG_DATA_DIR set by main()"));
    let static_dir_env = std::env::var("CODEG_STATIC_DIR").ok();

    let static_dir = find_static_dir_standalone(static_dir_env.as_deref());
    let app_version = env!("CARGO_PKG_VERSION");

    // Staged-upgrade marker lifecycle. The marker is a proof token: it stays on
    // disk for the whole trial window so a second self-update is refused while
    // this freshly-swapped version is still unproven (re-swapping would clobber
    // the only good `.bak` and make a trial-failure rollback restore the
    // unproven version).
    if codeg_lib::update::runtime::is_supervised() {
        // Supervised trial: if this launch is the trial of a freshly-swapped
        // version (marker present), keep the marker until we have stayed up
        // past the trial window — at which point the upgrade is proven and the
        // marker is cleared so future updates are allowed again. The supervisor
        // only peeks at the marker to set probation; clearing is the worker's
        // job. If this version can't survive the window the supervisor rolls it
        // back first (which clears the marker), so this task never fires.
        if codeg_lib::update::install::upgrade_staged() {
            let trial = codeg_lib::update::runtime::upgrade_trial_secs();
            tokio::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(trial)).await;
                let _ = codeg_lib::update::install::take_upgrade_staged();
            });
        }
    } else {
        // Standalone (non-supervised) self-update re-execs this binary in place,
        // with no supervisor and thus no trial/rollback. Clear the marker on
        // startup so a re-exec'd upgrade doesn't leave it behind and block every
        // future update with "already staged".
        let _ = codeg_lib::update::install::take_upgrade_staged();
    }

    tracing::info!("[SERVER] codeg-server v{}", app_version);
    tracing::info!("[SERVER] Data directory: {}", data_dir.display());
    tracing::info!("[SERVER] Static directory: {}", static_dir.display());

    // Initialize database
    let db = codeg_lib::db::init_database(&data_dir, app_version)
        .await
        .expect("Failed to initialize database");

    // Logging phase 2: override the default level from the persisted
    // `logging.level` now that the DB is open. Phase 3 (wiring the emitter)
    // happens once AppState exists, below.
    codeg_lib::logging::init::apply_persisted_level(&db.conn).await;

    // Resolve the access token *after* the DB is up so a generated token can be
    // persisted and reused across restarts (a self-update restart must not
    // rotate it). An empty/whitespace CODEG_TOKEN is treated as unset.
    let mut token_generated = false;
    let token = resolve_persisted_server_token(
        &db.conn,
        std::env::var("CODEG_TOKEN").ok(),
        &mut token_generated,
    )
    .await;
    if token_generated {
        // Operator-facing startup notice on stderr ONLY: the access token is a
        // bearer credential and must never enter the durable log files or the
        // in-app log viewer. `eprintln!` bypasses the tracing sinks (file +
        // ring buffer); only the local terminal / Docker stderr sees it.
        eprintln!("[SERVER] No CODEG_TOKEN set; generated an access token (persisted): {token}");
        eprintln!("[SERVER] Pin your own by setting the CODEG_TOKEN environment variable.");
    }

    // Restore and apply saved system proxy settings before any network operation.
    // reqwest clients (including the LazyLock in check_app_update) cache the proxy
    // config at build time, so this must run before the first one is constructed.
    codeg_lib::init_proxy_from_db(&db.conn).await;

    // Reclaim orphaned chat scratch dirs (pre-send drafts that never bound to a
    // conversation, plus dirs left behind by deleted chat conversations).
    // Background, non-blocking; failures are logged but non-fatal.
    {
        let gc_conn = db.conn.clone();
        let gc_data_dir = data_dir.clone();
        tokio::spawn(async move {
            match codeg_lib::commands::conversations::gc_orphan_chat_dirs_core(
                &gc_conn,
                &gc_data_dir,
            )
            .await
            {
                Ok(n) if n > 0 => {
                    tracing::info!("[SERVER] chat-dir GC: reclaimed {n} orphan scratch dir(s)")
                }
                Ok(_) => {}
                Err(err) => tracing::error!("[SERVER] chat-dir GC failed: {err}"),
            }
        });
    }

    // Empty-open reconcile: **readiness barrier** (awaited), NOT fire-and-forget
    // like chat-dir GC above. Must complete before AppState/router bind so the
    // first client `list_open_folder_details` has no junk empty regular opens.
    // Failure degrades (log only; do not crash).
    match codeg_lib::commands::folders::reconcile_empty_open_folders_core(&db).await {
        Ok(ids) if !ids.is_empty() => {
            tracing::info!("[folders] empty-open reconcile: closed {}", ids.len())
        }
        Ok(_) => {}
        Err(err) => tracing::error!("[folders] empty-open reconcile failed: {err}"),
    }

    // Create shared broadcaster + internal ACP event bus.
    let broadcaster = Arc::new(WebEventBroadcaster::new());
    let event_bus_metrics = Arc::new(codeg_lib::acp::EventBusMetrics::default());
    let acp_event_bus = Arc::new(codeg_lib::acp::InternalEventBus::new(
        event_bus_metrics.clone(),
    ));
    let emitter = EventEmitter::web_only(broadcaster.clone(), acp_event_bus.clone());

    // Build AppState
    let pet_state_handle = codeg_lib::pet_state_mapper::new_pet_state_handle();
    let connection_manager = codeg_lib::app_state::default_connection_manager();
    let chat_channel_manager = codeg_lib::app_state::default_chat_channel_manager();
    let cli_runs = codeg_lib::cli_run::CliRunService::new(
        &db,
        &connection_manager,
        emitter.clone(),
        acp_event_bus.clone(),
        data_dir.clone(),
        codeg_lib::cli_run::wire::RuntimeKind::Server,
    );
    let cli_access = codeg_lib::cli_run::CliAccess::new(cli_runs.clone(), data_dir.clone());
    codeg_lib::personal_agent::host::pin_data_dir(data_dir.clone());
    let stack = codeg_lib::app_state::build_delegation_stack(
        &connection_manager,
        db.conn.clone(),
        data_dir.clone(),
    );
    let chat_authoring_config = stack.authoring.clone();
    let internal_sessions =
        match codeg_lib::auto_title::InternalAgentSessionRegistry::load(db.conn.clone(), &data_dir)
            .await
        {
            Ok(reg) => reg,
            Err(e) => {
                tracing::error!("[SERVER] failed to load internal session registry: {e}");
                return ExitCode::FAILURE;
            }
        };
    let _roundtable_registry =
        match codeg_lib::roundtable::RoundtableSessionRegistry::install_process_discovery(
            &internal_sessions,
        )
        .await
        {
            Ok(registry) => registry,
            Err(error) => {
                tracing::error!("[SERVER] roundtable registry recovery failed: {error}");
                return ExitCode::FAILURE;
            }
        };
    let title_db = Arc::new(codeg_lib::db::AppDatabase {
        conn: db.conn.clone(),
    });
    // Shared gate for settings mutations and claim config snapshots.
    // Proxy was initialized above; lazy title HTTP still builds client on first use.
    let conversation_experience_gate = Arc::new(
        codeg_lib::commands::conversation_experience::ConversationExperienceMutationGate::default(),
    );
    let auto_title_coordinator = codeg_lib::auto_title::build_production_coordinator(
        title_db,
        connection_manager.clone_ref(),
        chat_channel_manager.clone_ref(),
        emitter.clone(),
        Arc::clone(&conversation_experience_gate),
    );
    if let Err(e) = auto_title_coordinator.recover_and_start().await {
        tracing::error!("[SERVER] auto-title recovery failed: {e}");
        return ExitCode::FAILURE;
    }
    let document_translation = {
        let translate_db = Arc::new(codeg_lib::db::AppDatabase {
            conn: db.conn.clone(),
        });
        codeg_lib::document_translate::build_production_document_translation_service(
            translate_db,
            connection_manager.clone_ref(),
            Arc::clone(&internal_sessions),
            data_dir.clone(),
        )
    };
    // Load the persisted reference-search limit before constructing the
    // production registry so the first start observes the operator's cap.
    let reference_search_limit =
        codeg_lib::commands::conversation_experience::load_settings_from(&db.conn)
            .await
            .map(|settings| settings.reference_search_limit)
            .unwrap_or(
                codeg_lib::commands::conversation_experience::DEFAULT_REFERENCE_SEARCH_LIMIT,
            );
    let reference_search_registry = codeg_lib::reference_search::ReferenceSearchRegistry::new(
        reference_search_limit,
        Arc::new(
            codeg_lib::reference_search::ProductionReferenceSourceFactory {
                db: db.conn.clone(),
            },
        ),
    );
    {
        let registry = Arc::clone(&reference_search_registry);
        tokio::spawn(codeg_lib::reference_search::run_reference_search_sweeper(
            registry,
        ));
    }
    let completion_outbox_dispatcher = Arc::new(
        codeg_lib::acp::delegation::event_emitter::CompletionOutboxDispatcher::new(
            Arc::new(codeg_lib::db::AppDatabase {
                conn: db.conn.clone(),
            }),
            emitter.clone(),
        )
        .with_metrics(stack.metrics.clone()),
    );
    let state = Arc::new(AppState {
        db,
        connection_manager,
        terminal_manager: codeg_lib::app_state::default_terminal_manager(),
        event_broadcaster: broadcaster,
        acp_event_bus: acp_event_bus.clone(),
        emitter,
        data_dir,
        internal_sessions: internal_sessions.clone(),
        auto_title_coordinator: auto_title_coordinator.clone(),
        document_translation,
        conversation_experience_gate,
        reference_search_registry,
        web_server_state: WebServerState::new(),
        chat_channel_manager,
        workspace_transfer: Arc::new(
            codeg_lib::workspace_transfer::WorkspaceTransferManager::new_from_env(),
        ),
        pet_state: pet_state_handle.clone(),
        delegation_broker: stack.broker.clone(),
        continuation_coordinator: stack.continuation_coordinator.clone(),
        delegation_metrics: stack.metrics.clone(),
        completion_outbox_dispatcher: completion_outbox_dispatcher.clone(),
        delegation_runtime_settings: stack.runtime_settings.clone(),
        delegation_tokens: stack.tokens.clone(),
        delegation_leases: stack.leases.clone(),
        delegation_socket_path: stack.socket_path.clone(),
        feedback_config: stack.feedback.clone(),
        question_config: stack.ask.clone(),
        session_info_config: stack.sessions.clone(),
        chat_authoring_config: chat_authoring_config.clone(),
        browser_tools_config: stack.browser.clone(),
        computer_tools_config: stack.computer.clone(),
        computer_service: std::sync::OnceLock::new(),
        system_op_lock: codeg_lib::app_state::default_system_op_lock(),
        update_state: codeg_lib::app_state::default_update_state(),
        roundtable: std::sync::Arc::new(codeg_lib::roundtable::RoundtableSlot::new()),
        cli_runs,
        cli_access,
    });
    match codeg_lib::roundtable::build_production_service(
        state.db.conn.clone(),
        state.data_dir.clone(),
        Arc::new(state.connection_manager.clone_ref()),
    )
    .await
    {
        Ok(service) => {
            state.roundtable.install(service);
        }
        Err(error) => {
            tracing::error!("[SERVER] roundtable startup failed: {error}");
            return ExitCode::FAILURE;
        }
    }
    codeg_lib::app_state::spawn_completion_outbox_dispatcher(completion_outbox_dispatcher);
    state
        .connection_manager
        .install_chat_channel(state.chat_channel_manager.clone_ref());

    // Logging phase 3: wire the emitter so the Logs viewer's live tail
    // (`logs://appended`) reaches WS clients.
    if let Some(hub) = codeg_lib::logging::hub::log_hub() {
        hub.set_emitter(state.emitter.clone());
    }

    // Apply persisted delegation settings (depth, enabled, route, watchdog)
    // before the listener starts accepting so even the first companion request
    // sees the operator's configured behavior. Broker config and the runtime
    // watch snapshot come from one clamped load. Cancellation is handled
    // out-of-band via MCP `notifications/cancelled` — no broker-side
    // timeout to apply here.
    codeg_lib::commands::delegation::apply_persisted_config(
        &state.db.conn,
        &stack.broker,
        &stack.runtime_settings,
    )
    .await;
    // Same for the live-feedback enable flag, so the first companion launch
    // sees the operator's configured behavior.
    codeg_lib::commands::feedback::apply_persisted_feedback_config(&state.db.conn, &stack.feedback)
        .await;
    // Same for the ask-user-question enable flag.
    codeg_lib::commands::question::apply_persisted_question_config(&state.db.conn, &stack.ask)
        .await;
    // Same for the get-session-info enable flag.
    codeg_lib::commands::session_info::apply_persisted_session_info_config(
        &state.db.conn,
        &stack.sessions,
    )
    .await;

    // After migrations + settings, before the listener accepts: reconcile
    // Broker children first, then continuation parents. Fail-closed: do not
    // start the listener (or continue accepting work) when either step fails.
    if let Err(e) = codeg_lib::acp::delegation::broker::DelegationBroker::require_reconcile_ok(
        stack.broker.reconcile_running_on_startup().await,
    ) {
        tracing::error!("[delegation][FATAL] {e}; aborting startup.");
        return ExitCode::from(2);
    }
    match stack.continuation_coordinator.reconcile_on_startup().await {
        Ok(reconciled) => tracing::info!(
            reconciled,
            "[delegation] continuation startup reconciliation complete"
        ),
        Err(error) => {
            tracing::error!(
                "[delegation][FATAL] continuation startup reconciliation failed: {error}; aborting startup."
            );
            return ExitCode::from(2);
        }
    }

    // Soft supervisor: after reconcile (fail-closed preserved), before/with
    // the listener. Observe-only — no cancel/settle/route capability.
    codeg_lib::app_state::spawn_delegation_supervisor(
        stack.broker.clone(),
        state.connection_manager.clone_ref(),
        &stack.runtime_settings,
    );

    // Tool-execution cancel supervisor: load clamped settings into the live
    // registry first (empty in-memory leases; boot reconciliation covers old
    // in_progress rows), then start the single coalescing+periodic scan loop.
    codeg_lib::commands::tool_watchdog::apply_persisted_tool_watchdog_settings(
        &state.db.conn,
        &state.connection_manager,
    )
    .await;
    codeg_lib::app_state::spawn_tool_watchdog_supervisor(state.connection_manager.clone_ref());
    // Same for the chat-authoring flags, so the first companion launch knows
    // whether to advertise `create_automation` / `create_work_task`.
    codeg_lib::commands::chat_authoring::apply_persisted_chat_authoring_config(
        &state.db.conn,
        &chat_authoring_config,
    )
    .await;
    // And the browser-tools switch, so the popover reports it truthfully.
    // Server mode never advertises the group (there are no native tabs here),
    // but the flag is one setting shared by both runtimes.
    codeg_lib::commands::browser_tools::apply_persisted_browser_tools_config(
        &state.db.conn,
        &state.browser_tools_config,
    )
    .await;
    // And the computer-use switches: the popover reports them, and — where
    // the person running this server lets it share the screen it runs on —
    // the computer service below starts from them.
    codeg_lib::commands::computer_tools::apply_persisted_computer_tools_config(
        &state.db.conn,
        &state.computer_tools_config,
    )
    .await;
    // The generative-UI skill's central copy, and the move from 0.35.0's
    // `json-render`: before the server takes a request, so the move can never
    // undo a change made on the settings page.
    codeg_lib::commands::generative_ui::install_generative_ui_skill(&state.db.conn).await;
    // Computer use: only where whoever runs this server says so, by
    // CODEG_COMPUTER_USE — the server's web clients then share this
    // machine's windows with agents, and Stop them, from the panel. Nothing
    // else here can: a web client holds the token, not the machine.
    if computer_use_requested() {
        let service = codeg_lib::commands::computer::ComputerService::start(
            codeg_lib::commands::computer::ComputerHost::Server {
                broadcaster: state.event_broadcaster.clone(),
                emitter: state.emitter.clone(),
            },
            state.computer_tools_config.clone(),
        );
        let _ = state.computer_service.set(service);
        eprintln!(
            "[SERVER] Computer use is offered (CODEG_COMPUTER_USE): this server's web clients \
             may share this machine's windows with agents."
        );
        if !has_desktop_session() {
            tracing::warn!(
                "[SERVER] CODEG_COMPUTER_USE is set, but this process does not look like it \
                 runs in a desktop session; computer use will report what stops it"
            );
        }
    }
    // A server an earlier install.ps1 put in %LOCALAPPDATA%\codeg shares that
    // folder with the desktop app once it is installed there too: each
    // install replaces the other's codeg-mcp.exe, codeg-computer-helper.exe
    // and web\. install.ps1 moves the server out.
    #[cfg(windows)]
    if std::env::current_exe().is_ok_and(|exe| beside_the_desktop_app(&exe)) {
        eprintln!(
            "[SERVER] This codeg-server is in the codeg desktop app's folder, where each \
             replaces the other's codeg-mcp.exe, codeg-computer-helper.exe and web\\. Re-run \
             install.ps1 to move it to %LOCALAPPDATA%\\codeg-server."
        );
    }
    // Before accepting connections: keep ACP model terminal fallbacks aligned
    // with the same default-shell preference the built-in terminal uses, and
    // seed the command-color opt-in that every launch env is built from.
    let terminal_shell_config = state.connection_manager.terminal_shell_config();
    codeg_lib::commands::system_settings::apply_persisted_terminal_settings(
        &state.db.conn,
        &terminal_shell_config,
    )
    .await;

    // Spawn the delegation listener so companion processes can round-trip
    // through the broker. Path is PID-scoped, so the listener owns it for
    // the lifetime of the process.
    {
        if let Some(runs) = stack.broker.run_store() {
            runs.set_workflow_emitter(state.emitter.clone());
        }
        let listener =
            codeg_lib::acp::delegation::listener::DelegationListener::new_with_workflow_emitter(
                stack.broker,
                stack.tokens,
                stack.leases,
                Arc::new(codeg_lib::acp::manager::ConnectionManagerParentLookup {
                    manager: Arc::new(state.connection_manager.clone_ref()),
                }),
                Arc::new(codeg_lib::acp::manager::ConnectionManagerFeedbackLookup {
                    manager: Arc::new(state.connection_manager.clone_ref()),
                }),
                Arc::new(codeg_lib::acp::manager::ConnectionManagerQuestionLookup {
                    manager: Arc::new(state.connection_manager.clone_ref()),
                }),
                Arc::new(codeg_lib::commands::session_info::DbSessionInfoLookup::new(
                    Arc::new(codeg_lib::db::AppDatabase {
                        conn: state.db.conn.clone(),
                    }),
                    state.internal_sessions.clone(),
                )),
                state.connection_manager.wait_cancel_registry(),
                state.emitter.clone(),
                Arc::new(codeg_lib::work_task::EngineWorkTaskTools),
                Arc::new(codeg_lib::commands::chat_authoring::DbChatAuthoring::new(
                    Arc::new(codeg_lib::db::AppDatabase {
                        conn: state.db.conn.clone(),
                    }),
                    state.emitter.clone(),
                    chat_authoring_config.clone(),
                )),
                // No native webviews in this process: what a web user sees in a
                // "browser tab" is an iframe their own browser renders, which
                // nothing here can reach.
                Arc::new(codeg_lib::acp::browser_tools::NoBrowserTabs),
                // The screen this server runs on, where it is let share it
                // (`CODEG_COMPUTER_USE`); none otherwise.
                match state.computer_service.get() {
                    Some(service) => Arc::new(codeg_lib::commands::computer::McpComputerTools::new(
                        service.clone(),
                    ))
                        as Arc<dyn codeg_lib::acp::computer_tools::ComputerToolAccess>,
                    None => Arc::new(codeg_lib::acp::computer_tools::NoComputerDesktop),
                },
                Arc::new(codeg_lib::acp::result_tool::ConnectionManagerResultLookup {
                    manager: Arc::new(state.connection_manager.clone_ref()),
                }),
            );
        // Bind through the service handle rather than a bare `listener.run`
        // spawn: it keeps the bind error and the accept-loop handle around, so
        // the workspace status indicator can report why the broker socket is
        // down and rebind it without restarting the server.
        let service = codeg_lib::acp::delegation::service::DelegationService::new(
            listener,
            stack.socket_path.clone(),
        );
        codeg_lib::acp::delegation::service::install(service.clone());
        tokio::spawn(async move {
            if let Err(e) = service.start().await {
                tracing::error!("[delegation] listener failed to start: {e}");
            }
        });
    }

    // The skills engine's startup work in the central store
    // (`~/.codeg/skills/`): finish what a crash left half-moved, move older
    // backups aside, extract the bundled Experts and Science skills, reconcile
    // the link record — each step under the skills lock, shared with a desktop
    // app of the same user. Runs in the background; failures are logged but
    // non-fatal.
    tokio::spawn(codeg_lib::skills::startup::run(state.emitter.clone()));

    // Start chat channel background tasks (event subscriber, command dispatcher, scheduler, auto-connect)
    state
        .chat_channel_manager
        .start_background(
            state.event_broadcaster.clone(),
            state.acp_event_bus.clone(),
            state.db.conn.clone(),
            state.data_dir.clone(),
            state.connection_manager.clone_ref(),
            state.emitter.clone(),
            codeg_lib::chat_channel::command_dispatcher::ChatCommandRuntimeContext {
                runtime: state.delegation_runtime_settings.clone(),
            },
        )
        .await;

    // Spawn the LifecycleSubscriber for cross-connection DB writes. The
    // broker is supplied so TurnComplete on a delegation child resolves the
    // parent's pending `delegate_to_agent` tool_use_id and emits
    // `DelegationCompleted`.
    tokio::spawn(codeg_lib::lifecycle_subscriber_task(
        state.db.conn.clone(),
        state.connection_manager.clone_ref(),
        state.acp_event_bus.clone(),
        Some(state.delegation_broker.clone()),
    ));

    // Spawn the desktop pet state mapper so server-mode browsers viewing
    // /pet receive `pet://state` and `pet://oneshot` over the WebSocket
    // bridge, just like the Tauri webview does in desktop mode. ACP events
    // come through the typed bus; folder/app side-channels stay on the
    // JSON broadcaster.
    tokio::spawn(codeg_lib::pet_state_mapper::pet_state_subscriber_task(
        state.acp_event_bus.clone(),
        state.event_broadcaster.clone(),
        state.emitter.clone(),
        pet_state_handle,
    ));

    // Spawn the idle sweep so connections abandoned without an explicit
    // disconnect (e.g. browser tab closed, panic survivors) are reaped.
    // Override the 15-minute default via `CODEG_ACP_IDLE_TIMEOUT_SECS`.
    // Zero disables Ready/legacy idle reclaim while lease and failed-record
    // maintenance continue.
    tokio::spawn(codeg_lib::idle_sweep_task(
        state.connection_manager.clone_ref(),
        codeg_lib::idle_timeout_from_env(),
        std::time::Duration::from_secs(codeg_lib::SWEEP_INTERVAL_SECS),
    ));

    // Reclaim scratch directories lost track of mid-session. Deliberately NOT
    // gated on `idle_timeout_from_env` like the sweep above: setting
    // `CODEG_ACP_IDLE_TIMEOUT_SECS=0` disables idle disconnects, not disk
    // reclamation.
    tokio::spawn(codeg_lib::scratch_sweep_task());

    // Office watch preview servers: reap dead children + ref0 stragglers.
    if let Some(idle_timeout) = codeg_lib::office_watch::idle_timeout_from_env() {
        tokio::spawn(codeg_lib::office_watch::office_watch_idle_sweep_task(
            idle_timeout,
            std::time::Duration::from_secs(codeg_lib::office_watch::SWEEP_INTERVAL_SECS),
        ));
    }

    // Automation engine (mirrors lib.rs setup): manual + scheduled fires,
    // event-bus completion, reconcile, boot recovery. One per process.
    if let Some(engine) = codeg_lib::automation::build_engine(
        codeg_lib::db::AppDatabase {
            conn: state.db.conn.clone(),
        },
        state.connection_manager.clone_ref(),
        state.emitter.clone(),
        state.acp_event_bus.clone(),
        state.data_dir.clone(),
        state.delegation_runtime_settings.clone(),
    ) {
        tokio::spawn(codeg_lib::automation::run_automation_engine(engine));
    }

    // Headless `codeg-cli` runs (mirrors lib.rs setup): the policy backstop
    // here; the loopback listener and its discovery file once the server has
    // its own socket (below), so a server that fails to start publishes none.
    state.cli_runs.spawn_background();

    // Work-task engine (mirrors lib.rs setup): manual pipeline, event-bus
    // settlement, merging git-truth recovery. One per process.
    if let Some(engine) = codeg_lib::work_task::build_task_engine(
        codeg_lib::db::AppDatabase {
            conn: state.db.conn.clone(),
        },
        state.connection_manager.clone_ref(),
        state.emitter.clone(),
        state.acp_event_bus.clone(),
        state.internal_sessions.clone(),
        state.data_dir.clone(),
    ) {
        tokio::spawn(codeg_lib::work_task::run_task_engine(engine));
        // The personal agent (mirrors lib.rs setup): next to the task engine
        // whose tasks it dispatches.
        if let Some(host) = codeg_lib::personal_agent::host::build(
            codeg_lib::db::AppDatabase {
                conn: state.db.conn.clone(),
            },
            state.connection_manager.clone_ref(),
            state.emitter.clone(),
            state.acp_event_bus.clone(),
            state.data_dir.clone(),
        ) {
            tokio::spawn(codeg_lib::personal_agent::host::run(host));
        }
        // Repository-panel auto-processing (mirrors lib.rs setup): only where
        // the task engine runs, since it mints tasks unattended.
        if let Some(processor) = codeg_lib::forge::auto::build(
            codeg_lib::db::AppDatabase {
                conn: state.db.conn.clone(),
            },
            state.emitter.clone(),
        ) {
            tokio::spawn(codeg_lib::forge::auto::run(processor));
        }
    }

    // Config-sync uploader (mirrors lib.rs setup): sleeps a minute, then
    // compares the configuration's hash every interval and uploads only when
    // it changed. Does nothing at all until a WebDAV endpoint is configured.
    {
        let db_for_sync = state.db.conn.clone();
        let emitter = std::sync::Arc::new(state.emitter.clone());
        tokio::spawn(async move {
            codeg_lib::commands::config_sync::auto_sync::run_auto_sync_loop(
                db_for_sync,
                emitter,
                codeg_lib::commands::config_sync::APP_VERSION.to_string(),
            )
            .await;
        });
    }

    // The Codex model list refresher (mirrors lib.rs setup).
    if let Some(scheduler) = codeg_lib::acp::codex_catalog_refresh::build(state.emitter.clone()) {
        tokio::spawn(codeg_lib::acp::codex_catalog_refresh::run(scheduler));
    }

    // The Harness update check (mirrors lib.rs setup): daily, in the
    // background, only tells (but switches off a plugin's autorun parts SRN
    // no longer vouches for); not started under CODEG_HARNESS=off.
    if let Some(checker) =
        codeg_lib::harness::updates::build(&state.data_dir, state.emitter.clone(), &state.db)
    {
        tokio::spawn(codeg_lib::harness::updates::run(checker));
    }

    // Label worktree folders registered before aliases were seeded at creation
    // with the branch they have checked out (mirrors lib.rs setup). Background;
    // changed folders are broadcast, so a browser that already fetched its
    // folder list still picks them up.
    {
        let db = codeg_lib::db::AppDatabase {
            conn: state.db.conn.clone(),
        };
        let emitter = state.emitter.clone();
        tokio::spawn(async move {
            let n =
                codeg_lib::commands::folders::backfill_worktree_folder_aliases(&emitter, &db).await;
            if n > 0 {
                tracing::info!("[folders] labeled {n} worktree folder(s) by branch");
            }
        });
    }

    // Sweep abandoned upload staging files from any prior run before
    // serving the first request. The quota log/validate ran earlier in
    // `main` so strict-mode misconfigurations abort before we touch
    // disk; no second log line here.
    codeg_lib::web::handlers::files::purge_upload_staging().await;

    // Codeg Web's SRN sign-in: its settings (CODEG_PUBLIC_URL,
    // CODEG_SRN_CLIENT_ID, CODEG_SRN_CLIENT_SECRET_FILE) checked and logged
    // once, its key in the data directory, its hourly cleanup. Anything
    // missing or invalid only turns SRN sign-in off; instance access does
    // not depend on it.
    codeg_lib::srn::web::start_for_server(&state.db.conn, &state.data_dir);

    // Build router
    let proxy_auth = match proxy_auth_config {
        None => None,
        Some(config) => match codeg_lib::web::proxy_auth::ProxyJwtAuth::new(config) {
            Ok(auth) => {
                let config = auth.config();
                tracing::info!(
                    "[AUTH] proxy-jwt on: header {}, issuer {}, audience {}, keys from {}",
                    config.header,
                    config.issuer,
                    config.audience,
                    config.jwks_url
                );
                auth.prime().await;
                Some(Arc::new(auth))
            }
            Err(err) => {
                tracing::error!("[AUTH][FATAL] proxy-jwt key client: {err}; aborting startup.");
                return ExitCode::from(1);
            }
        },
    };

    let shutdown_signal = state.web_server_state.shutdown_signal();
    let router = codeg_lib::web::router::build_router_with_proxy_auth(
        state.clone(),
        token.clone(),
        proxy_auth,
        static_dir,
        shutdown_signal,
    );

    let local_addr = listener.local_addr().ok();
    let actual_port = local_addr.map(|a| a.port()).unwrap_or(port);
    // `CODEG_HOST` may be `localhost` or a bracketed IPv6 (`[::1]`); advertise
    // the concrete IP the socket bound to, not the raw config string.
    let advertised_host = advertise_host(local_addr, &host);

    // Publish runtime state so the settings page (served by us) shows
    // the truth — running on `actual_port` with this token — instead of
    // the placeholder "stopped" that triggers the stale-port banner.
    state.web_server_state.mark_externally_running(
        advertised_host.clone(),
        actual_port,
        token.clone(),
    );
    let addresses = addresses_for_bind(&advertised_host, actual_port);

    // Token on stderr ONLY (bearer credential — keep it out of the log files
    // and the in-app viewer); the bind addresses are safe to log normally.
    eprintln!("[SERVER] Token: {}", token);
    // Port bridge for dev servers on this host (web-mode built-in browser):
    // bound where our own socket is, on the ports after ours unless
    // CODEG_BRIDGE_PORTS says otherwise — or nothing of its own at all when
    // CODEG_BRIDGE_HOST_PATTERN names the targets by hostname on this port.
    let bridge =
        codeg_lib::web::browser_bridge::BridgeConfig::from_env(&advertised_host, actual_port);
    match &bridge {
        Some(config) => tracing::info!(
            "[SERVER] Port bridge for dev servers: {}",
            codeg_lib::web::describe_bridge(config)
        ),
        None => tracing::info!(
            "[SERVER] Port bridge for dev servers: {}",
            codeg_lib::web::BRIDGE_OFF
        ),
    }
    codeg_lib::web::browser_bridge::configure(bridge);

    tracing::info!("[SERVER] Listening on:");
    for addr in &addresses {
        tracing::info!("  {}", addr);
    }

    let connection_manager = state.connection_manager.clone_ref();
    let shutdown_for_serve = state.web_server_state.shutdown_signal();
    let shutdown_for_axum = shutdown_for_serve.clone();
    let server = tokio::spawn(async move {
        axum::serve(listener, router)
            .with_graceful_shutdown(async move {
                shutdown_for_axum.wait().await;
            })
            .await
    });

    wait_for_shutdown_signal().await;
    tracing::info!("[SERVER] shutdown signal received; stopping accept then draining ACP");
    connection_manager.begin_shutdown();
    shutdown_for_serve.trigger();
    connection_manager.wait_for_admissions().await;
    match server.await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => {
            tracing::error!("[SERVER] Server error: {}", e);
            state.cli_access.stop().await;
            return ExitCode::from(1);
        }
        Err(e) => {
            tracing::error!("[SERVER] Server join error: {}", e);
            state.cli_access.stop().await;
            return ExitCode::from(1);
        }
    }
    connection_manager
        .drain_for_shutdown(codeg_lib::acp::termination::AcpDisconnectOrigin::ApplicationShutdown)
        .await;
    if let Some(service) = state.roundtable.current() {
        if let Err(error) = service.shutdown().await {
            tracing::error!("[SERVER] roundtable shutdown failed: {error}");
        }
    }
    codeg_lib::acp::terminal_runtime::kill_all_registered_acp_terminals().await;
    // No CLI may find this process once it is gone.
    state.cli_access.stop().await;
    // Graceful shutdown: release any live office watch preview servers
    // (kill_on_drop is the backstop, but this frees their ports promptly).
    codeg_lib::office_watch::stop_all_office_watches();
    ExitCode::SUCCESS
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, SignalKind};
        let mut sigterm = match signal(SignalKind::terminate()) {
            Ok(s) => s,
            Err(e) => {
                tracing::warn!("[SERVER] could not install SIGTERM handler: {e}");
                let _ = tokio::signal::ctrl_c().await;
                return;
            }
        };
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = sigterm.recv() => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

/// Whether whoever runs this server lets it share the screen it runs on with
/// agents: `CODEG_COMPUTER_USE` set to 1, true, yes or on.
fn computer_use_requested() -> bool {
    computer_use_requested_by(std::env::var("CODEG_COMPUTER_USE").ok().as_deref())
}

/// [`computer_use_requested`], for the variable's value.
fn computer_use_requested_by(value: Option<&str>) -> bool {
    value.is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

/// Whether this process looks like it runs where there is a screen: on
/// Linux, a display it can reach; elsewhere it is not told apart here (the
/// helper finds out, and says).
fn has_desktop_session() -> bool {
    if cfg!(target_os = "linux") {
        std::env::var_os("DISPLAY").is_some() || std::env::var_os("WAYLAND_DISPLAY").is_some()
    } else {
        true
    }
}

/// Whether `exe` sits beside the desktop app's `codeg.exe`.
#[cfg(any(windows, test))]
fn beside_the_desktop_app(exe: &std::path::Path) -> bool {
    exe.parent()
        .is_some_and(|dir| dir.join("codeg.exe").is_file())
}

fn default_data_dir() -> PathBuf {
    dirs::data_dir()
        .map(|d| d.join("codeg"))
        .unwrap_or_else(|| PathBuf::from(".codeg-data"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn occupied_port_exits_before_initializing_data_directory() {
        let occupied = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = occupied.local_addr().unwrap().port().to_string();
        let temp = tempfile::tempdir().unwrap();
        // Any attempt to open the database here fails: a duplicate server
        // must reject the occupied port before touching persistent state.
        let data_dir = temp.path().join("not-a-directory");
        std::fs::write(&data_dir, b"untouched").unwrap();
        temp_env::with_vars(
            [
                ("CODEG_HOST", Some("127.0.0.1")),
                ("CODEG_PORT", Some(port.as_str())),
                ("CODEG_DATA_DIR", data_dir.to_str()),
            ],
            || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                assert_eq!(runtime.block_on(async_main(None)), ExitCode::FAILURE);
            },
        );
        assert_eq!(std::fs::read(data_dir).unwrap(), b"untouched");
    }

    #[test]
    fn removed_completion_protocol_environment_exits_with_code_two() {
        for variable in [
            "CODEG_COMPLETION_PROTOCOL_MODE",
            "CODEG_COMPLETION_PROTOCOL_OVERRIDES",
        ] {
            for value in ["v1", "v2_shadow", "v2_enforce"] {
                let other = if variable == "CODEG_COMPLETION_PROTOCOL_MODE" {
                    "CODEG_COMPLETION_PROTOCOL_OVERRIDES"
                } else {
                    "CODEG_COMPLETION_PROTOCOL_MODE"
                };
                temp_env::with_vars([(variable, Some(value)), (other, None::<&str>)], || {
                    let error = codeg_lib::acp::delegation::workflow::reject_removed_completion_protocol_configuration()
                            .expect_err("removed configuration must fail server startup");
                    let (exit_code, message) = completion_protocol_configuration_failure(error);
                    assert_eq!(exit_code, 2);
                    assert!(message.contains("completion_protocol_configuration_removed"));
                    assert!(message.contains(variable));
                    assert!(message.contains("remove"));
                });
            }
        }
    }

    /// Only the desktop app's own executable beside the server counts.
    #[test]
    fn a_server_beside_the_desktop_app_is_told_apart() {
        let dir = tempfile::tempdir().unwrap();
        let exe = dir.path().join("codeg-server.exe");
        std::fs::write(&exe, b"").unwrap();
        assert!(!beside_the_desktop_app(&exe));
        std::fs::write(dir.path().join("codeg-mcp.exe"), b"").unwrap();
        std::fs::create_dir(dir.path().join("codeg")).unwrap();
        assert!(!beside_the_desktop_app(&exe));
        std::fs::write(dir.path().join("codeg.exe"), b"").unwrap();
        assert!(beside_the_desktop_app(&exe));
    }

    /// Computer use is offered only when the variable says so in words —
    /// anything else, unset included, is no.
    #[test]
    fn computer_use_is_offered_only_when_asked_for() {
        for yes in ["1", "true", "TRUE", " yes ", "on"] {
            assert!(computer_use_requested_by(Some(yes)), "{yes}");
        }
        for no in ["", "0", "false", "off", "no", "2", "enabled"] {
            assert!(!computer_use_requested_by(Some(no)), "{no}");
        }
        assert!(!computer_use_requested_by(None));
    }
}
