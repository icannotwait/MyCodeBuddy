impl ConnectionManager {
    // Extracted shared-session manager methods from the pre-merge manager.
    pub fn new_with_shared_spawn_driver(driver: Arc<dyn SharedSpawnDriver>) -> Self {
        let mut manager = Self::new();
        manager.shared_spawn_override = Some(driver);
        manager
    }

    #[cfg(any(test, feature = "test-utils"))]
    pub fn new_with_shared_spawn_driver_and_prompt_ledger_limit_for_test(
        driver: Arc<dyn SharedSpawnDriver>,
        max_prompt_ledger_entries: usize,
    ) -> Self {
        let mut manager = Self::new_with_shared_spawn_driver(driver);
        manager.shared_session_broker =
            SharedSessionBroker::with_prompt_ledger_limit_for_test(max_prompt_ledger_entries);
        manager
    }

    #[cfg(test)]
    pub(crate) fn new_with_shared_control_adapter(adapter: Arc<dyn SharedControlAdapter>) -> Self {
        let mut manager = Self::new();
        manager.shared_control_adapter = adapter;
        manager
    }

    pub fn shared_session_broker(&self) -> SharedSessionBroker {
        self.shared_session_broker.clone()
    }

    pub async fn shared_session_diagnostics(&self) -> Vec<SharedSessionDiagnostic> {
        self.shared_session_broker.diagnostics().await
    }

    pub async fn is_broker_managed_connection(&self, connection_id: &str) -> bool {
        self.shared_session_broker
            .is_managed_connection(connection_id)
            .await
    }

    pub async fn stop_shared_turn(
        &self,
        db: &DatabaseConnection,
        request: SharedStopRequest,
    ) -> Result<(), AcpError> {
        loop {
            match self
                .shared_session_broker
                .claim_stop_request(&request)
                .await?
            {
                SharedStopClaimDecision::Requested => return Ok(()),
                SharedStopClaimDecision::Resolving(mut resolution) => loop {
                    let current = *resolution.borrow();
                    match current {
                        Some(StopAdmissionResolution::Requested) => return Ok(()),
                        Some(StopAdmissionResolution::DefinitelyNotAdmitted) => break,
                        None => {
                            resolution.changed().await.map_err(|_| {
                                AcpError::from(SharedSessionError::SessionUnavailable)
                            })?;
                        }
                    }
                },
                SharedStopClaimDecision::Claimed(claim) => {
                    let manager = self.clone_ref();
                    let db = db.clone();
                    let connection_id = request.guard.connection_id.clone();
                    let recovery_claim = claim.clone();
                    let admission_task =
                        tokio::spawn(async move {
                            let admission = manager
                                .shared_control_adapter
                                .cancel(&manager, &db, &connection_id, &claim)
                                .await;
                            match admission {
                            Ok(()) => {
                                manager
                                    .shared_session_broker
                                    .complete_stop_request(&claim)
                                    .await?;
                                Ok(())
                            }
                            Err(SharedControlAdmissionError::DefinitelyNotAdmitted(error)) => {
                                manager
                                    .shared_session_broker
                                    .release_stop_request(&claim)
                                    .await?;
                                Err(error)
                            }
                            Err(SharedControlAdmissionError::MayHaveBeenAdmitted(error)) => {
                                manager
                                    .shared_session_broker
                                    .complete_stop_request(&claim)
                                    .await?;
                                Err(error)
                            }
                            Err(error @ SharedControlAdmissionError::InteractionAlreadyResolved {
                                ..
                            }) => {
                                manager
                                    .shared_session_broker
                                    .release_stop_request(&claim)
                                    .await?;
                                Err(error.into_error())
                            }
                        }
                        });
                    return match admission_task.await {
                        Ok(result) => result,
                        Err(error) => {
                            self.shared_session_broker
                                .complete_stop_request(&recovery_claim)
                                .await?;
                            Err(AcpError::protocol(error.to_string()))
                        }
                    };
                }
            }
        }
    }

    pub async fn respond_shared_permission(
        &self,
        request: SharedInteractionRequest<String>,
    ) -> Result<(), AcpError> {
        let claim = self
            .shared_session_broker
            .claim_interaction(
                &request.guard,
                SharedInteractionKind::Permission,
                &request.interaction_id,
            )
            .await?;
        let manager = self.clone_ref();
        let recovery_claim = claim.clone();
        let admission_task = tokio::spawn(async move {
            let admission = manager
                .shared_control_adapter
                .respond_permission(
                    &manager,
                    &request.guard.connection_id,
                    &request.interaction_id,
                    &request.answer,
                )
                .await;
            manager
                .finish_shared_interaction_admission(&claim, admission)
                .await
        });
        self.finish_shared_interaction_task(recovery_claim, admission_task)
            .await
    }

    pub async fn answer_shared_question(
        &self,
        request: SharedInteractionRequest<QuestionAnswer>,
    ) -> Result<(), AcpError> {
        let claim = self
            .shared_session_broker
            .claim_interaction(
                &request.guard,
                SharedInteractionKind::Question,
                &request.interaction_id,
            )
            .await?;
        let manager = self.clone_ref();
        let recovery_claim = claim.clone();
        let admission_task = tokio::spawn(async move {
            let admission = manager
                .shared_control_adapter
                .answer_question(
                    &manager,
                    &request.guard.connection_id,
                    &request.interaction_id,
                    request.answer,
                )
                .await;
            manager
                .finish_shared_interaction_admission(&claim, admission)
                .await
        });
        self.finish_shared_interaction_task(recovery_claim, admission_task)
            .await
    }

    pub async fn answer_shared_plan_approval(
        &self,
        request: SharedInteractionRequest<PlanApprovalAnswer>,
    ) -> Result<(), AcpError> {
        let claim = self
            .shared_session_broker
            .claim_interaction(
                &request.guard,
                SharedInteractionKind::PlanApproval,
                &request.interaction_id,
            )
            .await?;
        let manager = self.clone_ref();
        let recovery_claim = claim.clone();
        let admission_task = tokio::spawn(async move {
            let admission = manager
                .shared_control_adapter
                .answer_plan_approval(
                    &manager,
                    &request.guard.connection_id,
                    &request.interaction_id,
                    request.answer,
                )
                .await;
            manager
                .finish_shared_interaction_admission(&claim, admission)
                .await
        });
        self.finish_shared_interaction_task(recovery_claim, admission_task)
            .await
    }

    async fn finish_shared_interaction_task(
        &self,
        recovery_claim: crate::acp::shared_session::SharedInteractionClaim,
        task: tokio::task::JoinHandle<Result<(), AcpError>>,
    ) -> Result<(), AcpError> {
        match task.await {
            Ok(result) => result,
            Err(error) => {
                self.shared_session_broker
                    .complete_interaction(&recovery_claim)
                    .await?;
                Err(AcpError::protocol(error.to_string()))
            }
        }
    }

    async fn finish_shared_interaction_admission(
        &self,
        claim: &crate::acp::shared_session::SharedInteractionClaim,
        admission: Result<(), SharedControlAdmissionError>,
    ) -> Result<(), AcpError> {
        match admission {
            Ok(()) => {
                self.shared_session_broker
                    .complete_interaction(claim)
                    .await?;
                Ok(())
            }
            Err(SharedControlAdmissionError::DefinitelyNotAdmitted(error)) => {
                self.shared_session_broker
                    .release_interaction_claim(claim)
                    .await?;
                Err(error)
            }
            Err(SharedControlAdmissionError::MayHaveBeenAdmitted(error)) => {
                self.shared_session_broker
                    .complete_interaction(claim)
                    .await?;
                Err(error)
            }
            Err(SharedControlAdmissionError::InteractionAlreadyResolved { .. }) => {
                self.shared_session_broker
                    .complete_interaction_as_stale(claim)
                    .await?;
                Err(SharedSessionError::InteractionAlreadyResolved.into())
            }
        }
    }

    pub async fn enqueue_shared_prompt(
        &self,
        request: SharedPromptRequest,
    ) -> Result<PromptEnqueueResult, AcpError> {
        let connection_id = request.guard.connection_id.clone();
        let generation = request.guard.generation;
        let admission = self.shared_session_broker.enqueue_prompt(request).await?;
        let queue_item_id = admission.queue_item_id.clone();
        self.publish_shared_prompt_admission(&connection_id, generation, admission)
            .await?;
        #[cfg(test)]
        let finalize_hook = self
            .shared_enqueue_finalize_hook
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .clone();
        #[cfg(test)]
        if let Some(hook) = finalize_hook {
            hook.reached.wait().await;
            hook.resume.wait().await;
        }
        self.shared_session_broker
            .finalize_enqueue_response(&connection_id, generation, &queue_item_id)
            .await
            .map_err(Into::into)
    }

    async fn publish_shared_prompt_admission(
        &self,
        connection_id: &str,
        generation: u64,
        admission: SharedPromptAdmission,
    ) -> Result<(), AcpError> {
        let manager = self.clone_ref();
        let connection_id = connection_id.to_string();
        let queue_item_id = admission.queue_item_id;
        let events = admission.events;
        let publication = admission.publication;
        let publication_invalidated = admission.publication_invalidated;
        let notify = admission.notify;
        let publication_task = tokio::spawn(async move {
            publication
                .get_or_try_init(|| async move {
                    #[cfg(test)]
                    let publication_hook = manager
                        .shared_enqueue_publication_hook
                        .lock()
                        .unwrap_or_else(|error| error.into_inner())
                        .clone();
                    #[cfg(test)]
                    if let Some(hook) = publication_hook {
                        hook.reached.wait().await;
                        hook.resume.wait().await;
                    }
                    if !manager
                        .publish_shared_prompt_admission_events(
                            &connection_id,
                            events,
                            publication_invalidated,
                        )
                        .await?
                    {
                        return Ok::<(), AcpError>(());
                    }
                    let published = manager
                        .shared_session_broker
                        .mark_prompt_admission_published(&connection_id, generation, &queue_item_id)
                        .await?;
                    if published {
                        notify.notify_one();
                    }
                    Ok::<(), AcpError>(())
                })
                .await
                .map(|_| ())
        });
        publication_task
            .await
            .map_err(|_| AcpError::from(SharedSessionError::SessionUnavailable))?
    }

    pub async fn cancel_shared_queued_prompt(
        &self,
        guard: SharedMutationGuard,
        queue_item_id: &str,
    ) -> Result<(), AcpError> {
        let connection_id = guard.connection_id.clone();
        let cancelled = self
            .shared_session_broker
            .cancel_queued_prompt(&guard, queue_item_id)
            .await?;
        self.publish_shared_events(&connection_id, cancelled.events)
            .await?;
        cancelled.notify.notify_one();
        Ok(())
    }

    async fn publish_shared_events(
        &self,
        connection_id: &str,
        events: Vec<AcpEvent>,
    ) -> Result<(), AcpError> {
        for event in events {
            self.publish_shared_event(connection_id, event).await?;
        }
        Ok(())
    }

    async fn publish_shared_prompt_admission_events(
        &self,
        connection_id: &str,
        events: Vec<AcpEvent>,
        publication_invalidated: Arc<std::sync::atomic::AtomicBool>,
    ) -> Result<bool, AcpError> {
        if publication_invalidated.load(std::sync::atomic::Ordering::Acquire) {
            return Ok(false);
        }
        let handles = self
            .shared_session_broker()
            .public_state_and_emitter(connection_id)
            .await;
        let (state, emitter) = match handles {
            Some(handles) => handles,
            None => self
                .get_state_and_emitter(connection_id)
                .await
                .ok_or_else(|| AcpError::ConnectionNotFound(connection_id.into()))?,
        };
        for event in events {
            let publication_invalidated = publication_invalidated.clone();
            let applied = emit_with_state_gated(&state, &emitter, event, move |_| {
                !publication_invalidated.load(std::sync::atomic::Ordering::Acquire)
            })
            .await;
            if !applied {
                return Ok(false);
            }
        }
        Ok(true)
    }

    async fn bind_shared_conversation_if_present(
        &self,
        connection_id: &str,
        conversation_id: i32,
    ) -> Result<(), AcpError> {
        if let Some(generation) = self
            .shared_session_broker
            .generation_for_connection(connection_id)
            .await
        {
            self.shared_session_broker
                .bind_conversation_key(connection_id, generation, conversation_id)
                .await?;
        }
        Ok(())
    }

    async fn shared_runtime_work_snapshot(
        &self,
        db: &AppDatabase,
        connection_id: &str,
    ) -> Option<SharedRuntimeWorkSnapshot> {
        let state = self.get_state(connection_id).await?;
        // Sample `turn_in_flight` after the workflow lookup. That lookup
        // awaits, and a prompt enqueued during the wait was claimed against a
        // stale `false` captured on the way in. Windows' current-thread
        // runtime hits that window even when the dispatcher re-samples just
        // before claim.
        let conversation_id = state.read().await.conversation_id;
        let conversation_write_error = if let Some(conversation_id) = conversation_id {
            require_writable_conversation_workflow(&db.conn, conversation_id)
                .await
                .err()
                .map(|error| stable_conversation_write_error(&error))
        } else {
            None
        };
        let mut snapshot = state.read().await.shared_runtime_work_snapshot(None);
        snapshot.conversation_write_error = conversation_write_error;
        Some(snapshot)
    }

    fn spawn_shared_dispatcher(
        &self,
        connection_id: String,
        generation: u64,
        db: Arc<AppDatabase>,
    ) {
        let manager = self.clone_ref();
        tokio::spawn(async move {
            let Ok(mut subscription) = manager
                .shared_session_broker
                .runtime_subscription(&connection_id, generation)
                .await
            else {
                return;
            };

            loop {
                tokio::select! {
                    _ = subscription.notify.notified() => {}
                    changed = subscription.lifecycle.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                    changed = subscription.registration.changed() => {
                        if changed.is_err() {
                            return;
                        }
                    }
                }
                if *subscription.lifecycle.borrow() != SharedLifecycleState::Active {
                    return;
                }

                let Some(snapshot) = manager
                    .shared_runtime_work_snapshot(&db, &connection_id)
                    .await
                else {
                    // A same-generation fallback temporarily removes the old
                    // driver from the manager map before publishing the new
                    // registration. Keep the creator-owned dispatcher alive;
                    // the registration watch wakes it after replacement.
                    continue;
                };
                let driver_incarnation = match manager
                    .shared_session_broker
                    .driver_incarnation_for_generation(&connection_id, generation)
                    .await
                {
                    Ok(Some(driver_incarnation)) => driver_incarnation,
                    _ => continue,
                };
                let reconcile_events = match manager
                    .shared_session_broker
                    .reconcile_runtime_snapshot(
                        &connection_id,
                        generation,
                        &driver_incarnation,
                        &snapshot,
                    )
                    .await
                {
                    Ok(events) => events,
                    Err(_) => continue,
                };
                if manager
                    .publish_shared_events(&connection_id, reconcile_events)
                    .await
                    .is_err()
                {
                    return;
                }
                if *subscription.lifecycle.borrow() != SharedLifecycleState::Active {
                    return;
                }

                // Re-sample immediately before claim. The snapshot used for
                // reconcile can go stale while that await runs; a queued
                // prompt plus an old turn_in_flight=false would dispatch
                // over an in-flight turn.
                let Some(snapshot) = manager
                    .shared_runtime_work_snapshot(&db, &connection_id)
                    .await
                else {
                    continue;
                };
                let turn_id = uuid::Uuid::new_v4().to_string();
                let decision = match manager
                    .shared_session_broker
                    .claim_dispatchable_head(&connection_id, generation, &turn_id, &snapshot)
                    .await
                {
                    Ok(decision) => decision,
                    Err(_) => return,
                };
                match decision {
                    DispatchHeadDecision::Blocked => {}
                    DispatchHeadDecision::Failed(failed) => {
                        if manager
                            .publish_shared_events(&connection_id, failed.events)
                            .await
                            .is_err()
                        {
                            return;
                        }
                        failed.notify.notify_one();
                    }
                    DispatchHeadDecision::Claimed(claimed) => {
                        if manager
                            .publish_shared_events(&connection_id, claimed.events)
                            .await
                            .is_err()
                        {
                            return;
                        }
                        let result = manager
                            .send_prompt_linked_with_capture(
                                &db,
                                &connection_id,
                                claimed.blocks,
                                claimed.folder_id,
                                claimed.conversation_id,
                                None,
                                Some(claimed.client_message_id),
                                crate::acp::prompt_admission::PromptSource::user(),
                                claimed.capture,
                            )
                            .await;
                        if let Err(error) = result {
                            let failed = match manager
                                .shared_session_broker
                                .fail_claimed_item(
                                    &connection_id,
                                    generation,
                                    &turn_id,
                                    stable_dispatch_error(&error),
                                )
                                .await
                            {
                                Ok(failed) => failed,
                                Err(_) => return,
                            };
                            if manager
                                .publish_shared_events(&connection_id, failed.events)
                                .await
                                .is_err()
                            {
                                return;
                            }
                            let connected = manager
                                .shared_runtime_work_snapshot(&db, &connection_id)
                                .await
                                .is_some_and(|snapshot| {
                                    snapshot.status == ConnectionStatus::Connected
                                });
                            if connected {
                                failed.notify.notify_one();
                            } else if let Ok(events) = manager
                                .shared_session_broker
                                .fail_live_session(
                                    &connection_id,
                                    generation,
                                    &driver_incarnation,
                                    "session_unavailable",
                                )
                                .await
                            {
                                let _ = manager.publish_shared_events(&connection_id, events).await;
                            }
                        }
                    }
                }
            }
        });
    }

    #[cfg(any(test, feature = "test-utils"))]
    pub fn shared_spawn_count_for_test(&self) -> usize {
        self.shared_spawn_count
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg(any(test, feature = "test-utils"))]
    pub fn shared_registered_root_count_for_test(&self) -> usize {
        self.shared_registered_root_count
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg(any(test, feature = "test-utils"))]
    pub fn shared_teardown_count_for_test(&self) -> usize {
        self.shared_teardown_count
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    #[cfg(any(test, feature = "test-utils"))]
    pub async fn has_connection_map_entry_for_test(&self, connection_id: &str) -> bool {
        self.connections.lock().await.contains_key(connection_id)
    }

    pub async fn connect_or_attach_shared(
        &self,
        launch: SharedConnectLaunch,
    ) -> Result<SharedSessionAttachment, AcpError> {
        let _permit = self.admission.admit()?;
        #[cfg(test)]
        self.hold_after_admission_for_test().await;
        self.admission.ensure_accepting()?;
        assert_eq!(
            launch.launch_context.purpose, launch.launch_identity.purpose,
            "shared launch purpose must match its reserved identity"
        );
        assert_eq!(
            launch.session_attach_mode, launch.launch_identity.attach_mode,
            "shared attach mode must match its reserved identity"
        );

        let connection_id = uuid::Uuid::new_v4().to_string();
        let reserve = self
            .shared_session_broker
            .reserve_or_attach(SharedReserveRequest {
                key: launch.key.clone(),
                connection_id,
                launch_identity: launch.launch_identity.clone(),
                client_instance_id: launch.client_instance_id.clone(),
                device_id: launch.device_id.clone(),
                request_id: launch.request_id.clone(),
                retry_failed_generation: launch.retry_failed_generation,
                now: tokio::time::Instant::now(),
                now_utc: chrono::Utc::now(),
            })
            .await?;

        if reserve.created {
            let database = launch.database.clone();
            let dispatcher_database = Arc::new(crate::db::AppDatabase { conn: database });
            self.spawn_shared_registration(reserve.attachment.clone(), launch);
            self.spawn_shared_dispatcher(
                reserve.attachment.connection_id.clone(),
                reserve.attachment.generation,
                dispatcher_database,
            );
        }

        let registration = self
            .shared_session_broker
            .wait_until_registered(
                &reserve.attachment.connection_id,
                reserve.attachment.generation,
            )
            .await?;
        let mut attachment = reserve.attachment;
        attachment.phase = registration.phase;
        Ok(attachment)
    }

    fn spawn_shared_registration(
        &self,
        attachment: SharedSessionAttachment,
        launch: SharedConnectLaunch,
    ) {
        let manager = self.clone_ref();
        let connection_id = attachment.connection_id.clone();
        let generation = attachment.generation;
        let supervisor_launch = launch.clone();
        let task = tokio::spawn(async move {
            manager.run_shared_registration(attachment, launch).await;
        });

        let supervisor = self.clone_ref();
        tokio::spawn(async move {
            if task.await.is_err() {
                let expected_driver_incarnation = supervisor
                    .shared_session_broker
                    .driver_incarnation_for_generation(&connection_id, generation)
                    .await
                    .ok()
                    .flatten();
                supervisor
                    .fail_shared_generation(
                        connection_id,
                        generation,
                        expected_driver_incarnation,
                        SharedSessionError::SessionUnavailable,
                        supervisor_launch,
                    )
                    .await;
            }
        });
    }

    async fn run_shared_registration(
        &self,
        attachment: SharedSessionAttachment,
        launch: SharedConnectLaunch,
    ) {
        let connection_id = attachment.connection_id.clone();
        let generation = attachment.generation;
        self.shared_launches
            .lock()
            .await
            .insert((connection_id.clone(), generation), launch.clone());

        match self
            .start_shared_attempt(connection_id.clone(), launch.clone(), None)
            .await
        {
            Ok(registered) => {
                {
                    let mut state = registered.state.write().await;
                    state.conversation_id = launch.conversation_id;
                    state.folder_id = launch.folder_id;
                    state.status = ConnectionStatus::Connecting;
                    state.shared_session = Some(shared_projection(
                        generation,
                        SharedSessionPhase::Bootstrapping,
                        None,
                    ));
                }
                let driver_incarnation = registered.connection_incarnation.clone();
                let events = match self
                    .shared_session_broker
                    .install_registered(
                        &connection_id,
                        generation,
                        driver_incarnation.clone(),
                        registered.state.clone(),
                        registered.emitter.clone(),
                        registered.child_pid.clone(),
                    )
                    .await
                {
                    Ok(events) => events,
                    Err(_) => {
                        let _ = self.teardown_unexposed_attempt(&connection_id).await;
                        return;
                    }
                };
                for event in events {
                    if self
                        .publish_shared_event(&connection_id, event)
                        .await
                        .is_err()
                    {
                        let _ = self.teardown_unexposed_attempt(&connection_id).await;
                        return;
                    }
                }
                let event_rx = {
                    let state = registered.state.read().await;
                    state.event_stream().subscribe()
                };
                self.spawn_shared_runtime_monitor(
                    connection_id.clone(),
                    generation,
                    driver_incarnation.clone(),
                    registered.state.clone(),
                    event_rx,
                )
                .await;
                self.spawn_shared_bootstrap_settler(
                    connection_id,
                    generation,
                    driver_incarnation,
                    registered,
                );
            }
            Err(error) => {
                self.fail_shared_generation(
                    connection_id,
                    generation,
                    None,
                    shared_registration_error(error),
                    launch,
                )
                .await;
            }
        }
    }

    fn spawn_shared_bootstrap_settler(
        &self,
        connection_id: String,
        generation: u64,
        driver_incarnation: String,
        mut registered: RegisteredSpawnAttempt,
    ) {
        let driver_start_tx = registered.driver_start_tx.take();
        let manager = self.clone_ref();
        let task_connection_id = connection_id.clone();
        let task_driver_incarnation = driver_incarnation.clone();
        let task = tokio::spawn(async move {
            let outcome = registered
                .handshake
                .route_bootstrap_rx
                .await
                .unwrap_or(RouteBootstrapOutcome::Fatal(AcpError::ProcessExited));
            manager
                .settle_shared_bootstrap(
                    task_connection_id,
                    generation,
                    task_driver_incarnation,
                    registered.route_plan,
                    outcome,
                )
                .await;
        });

        let supervisor = self.clone_ref();
        tokio::spawn(async move {
            if task.await.is_err() {
                let launch = supervisor
                    .shared_launches
                    .lock()
                    .await
                    .get(&(connection_id.clone(), generation))
                    .cloned();
                if let Some(launch) = launch {
                    supervisor
                        .fail_shared_generation(
                            connection_id,
                            generation,
                            Some(driver_incarnation),
                            SharedSessionError::SessionUnavailable,
                            launch,
                        )
                        .await;
                }
                #[cfg(test)]
                supervisor.shared_settler_supervisor_completed.notify_one();
            }
        });
        if let Some(driver_start_tx) = driver_start_tx {
            let _ = driver_start_tx.send(());
        }
    }

    async fn spawn_shared_runtime_monitor(
        &self,
        connection_id: String,
        generation: u64,
        driver_incarnation: String,
        state: Arc<RwLock<SessionState>>,
        mut event_rx: tokio::sync::broadcast::Receiver<Arc<crate::acp::types::EventEnvelope>>,
    ) {
        let manager = self.clone_ref();
        let Ok(mut subscription) = manager
            .shared_session_broker
            .runtime_subscription(&connection_id, generation)
            .await
        else {
            return;
        };

        let initial = state.read().await.shared_runtime_work_snapshot(None);
        let initial_events = match manager
            .shared_session_broker
            .reconcile_runtime_snapshot(&connection_id, generation, &driver_incarnation, &initial)
            .await
        {
            Ok(events) => events,
            Err(_) => return,
        };
        if manager
            .publish_shared_events(&connection_id, initial_events)
            .await
            .is_err()
        {
            return;
        }
        subscription.notify.notify_one();

        tokio::spawn(async move {
            loop {
                let envelope = tokio::select! {
                    changed = subscription.lifecycle.changed() => {
                        if changed.is_err()
                            || *subscription.lifecycle.borrow() != SharedLifecycleState::Active
                        {
                            return;
                        }
                        continue;
                    }
                    changed = subscription.registration.changed() => {
                        if changed.is_err()
                            || subscription.registration.borrow().driver_incarnation.as_deref()
                                != Some(driver_incarnation.as_str())
                        {
                            return;
                        }
                        continue;
                    }
                    received = event_rx.recv() => {
                        match received {
                            Ok(envelope) => envelope,
                            Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                                manager
                                    .handle_unexpected_shared_driver_exit(
                                        &connection_id,
                                        generation,
                                        &driver_incarnation,
                                    )
                                    .await;
                                return;
                            }
                            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                                let snapshot = state
                                    .read()
                                    .await
                                    .shared_runtime_work_snapshot(None);
                                let reconcile_events = match manager
                                    .shared_session_broker
                                    .reconcile_runtime_snapshot(
                                        &connection_id,
                                        generation,
                                        &driver_incarnation,
                                        &snapshot,
                                    )
                                    .await
                                {
                                    Ok(events) => events,
                                    Err(_) => return,
                                };
                                if manager
                                    .publish_shared_events(&connection_id, reconcile_events)
                                    .await
                                    .is_err()
                                {
                                    return;
                                }
                                subscription.notify.notify_one();
                                continue;
                            }
                        }
                    }
                };

                if matches!(
                    envelope.payload,
                    AcpEvent::StatusChanged {
                        status: ConnectionStatus::Disconnected | ConnectionStatus::Error,
                    }
                ) {
                    manager
                        .handle_unexpected_shared_driver_exit(
                            &connection_id,
                            generation,
                            &driver_incarnation,
                        )
                        .await;
                    return;
                }

                let broker_events = match &envelope.payload {
                    AcpEvent::TurnComplete { stop_reason, .. } => {
                        manager
                            .shared_session_broker
                            .settle_active_turn_at_seq(
                                &connection_id,
                                generation,
                                &driver_incarnation,
                                stop_reason,
                                envelope.seq,
                            )
                            .await
                    }
                    AcpEvent::PermissionRequest { request_id, .. } => {
                        manager
                            .shared_session_broker
                            .observe_interaction_at_seq(
                                &connection_id,
                                generation,
                                &driver_incarnation,
                                SharedInteractionKind::Permission,
                                request_id,
                                envelope.seq,
                            )
                            .await
                    }
                    AcpEvent::PermissionResolved {
                        request_id,
                        option_id: _,
                        origin: _,
                    } => {
                        manager
                            .shared_session_broker
                            .observe_interaction_resolved_at_seq(
                                &connection_id,
                                generation,
                                &driver_incarnation,
                                SharedInteractionKind::Permission,
                                request_id,
                                envelope.seq,
                            )
                            .await
                    }
                    AcpEvent::QuestionRequest { question_id, .. } => {
                        manager
                            .shared_session_broker
                            .observe_interaction_at_seq(
                                &connection_id,
                                generation,
                                &driver_incarnation,
                                SharedInteractionKind::Question,
                                question_id,
                                envelope.seq,
                            )
                            .await
                    }
                    AcpEvent::QuestionResolved { question_id, .. } => {
                        manager
                            .shared_session_broker
                            .observe_interaction_resolved_at_seq(
                                &connection_id,
                                generation,
                                &driver_incarnation,
                                SharedInteractionKind::Question,
                                question_id,
                                envelope.seq,
                            )
                            .await
                    }
                    AcpEvent::PlanApprovalRequest { approval_id, .. } => {
                        manager
                            .shared_session_broker
                            .observe_interaction_at_seq(
                                &connection_id,
                                generation,
                                &driver_incarnation,
                                SharedInteractionKind::PlanApproval,
                                approval_id,
                                envelope.seq,
                            )
                            .await
                    }
                    AcpEvent::PlanApprovalResolved { approval_id, .. } => {
                        manager
                            .shared_session_broker
                            .observe_interaction_resolved_at_seq(
                                &connection_id,
                                generation,
                                &driver_incarnation,
                                SharedInteractionKind::PlanApproval,
                                approval_id,
                                envelope.seq,
                            )
                            .await
                    }
                    _ => Ok(Vec::new()),
                };
                let broker_events = match broker_events {
                    Ok(events) => events,
                    Err(SharedSessionError::GenerationStale) => return,
                    Err(_) => continue,
                };
                if manager
                    .publish_shared_events(&connection_id, broker_events)
                    .await
                    .is_err()
                {
                    return;
                }

                if matches!(
                    &envelope.payload,
                    AcpEvent::DelegationStarted { .. }
                        | AcpEvent::DelegationCompleted { .. }
                        | AcpEvent::BackgroundActivity { .. }
                        | AcpEvent::PermissionResolved { .. }
                        | AcpEvent::QuestionResolved { .. }
                        | AcpEvent::PlanApprovalResolved { .. }
                        | AcpEvent::StatusChanged { .. }
                        | AcpEvent::TurnComplete { .. }
                ) {
                    let snapshot = state.read().await.shared_runtime_work_snapshot(None);
                    let reconcile_events = match manager
                        .shared_session_broker
                        .reconcile_runtime_snapshot(
                            &connection_id,
                            generation,
                            &driver_incarnation,
                            &snapshot,
                        )
                        .await
                    {
                        Ok(events) => events,
                        Err(_) => return,
                    };
                    if manager
                        .publish_shared_events(&connection_id, reconcile_events)
                        .await
                        .is_err()
                    {
                        return;
                    }
                    subscription.notify.notify_one();
                }
            }
        });
    }

    async fn handle_unexpected_shared_driver_exit(
        &self,
        connection_id: &str,
        generation: u64,
        driver_incarnation: &str,
    ) {
        let events = match self
            .shared_session_broker
            .fail_live_session(
                connection_id,
                generation,
                driver_incarnation,
                "session_unavailable",
            )
            .await
        {
            Ok(events) if !events.is_empty() => events,
            Ok(_) | Err(SharedSessionError::GenerationStale) => return,
            Err(error) => {
                tracing::warn!(
                    target: "codeg_lib::acp::manager",
                    connection_id,
                    generation,
                    error_code = error.code(),
                    "[ACP] shared driver exit settlement failed"
                );
                return;
            }
        };
        let _ = self.publish_shared_events(connection_id, events).await;

        let started = tokio::time::Instant::now();
        let cleanup_complete = self
            .teardown_shared_driver(connection_id, true, AcpDisconnectOrigin::AbandonedConnect)
            .await;
        self.shared_session_broker
            .record_cleanup_duration(started.elapsed());
        if cleanup_complete {
            if let Ok((Some((state, emitter)), events)) = self
                .shared_session_broker
                .mark_cleanup_complete(connection_id, generation)
                .await
            {
                for event in events {
                    emit_with_state(&state, &emitter, event).await;
                }
            }
        } else {
            self.shared_session_broker.record_cleanup_incomplete();
        }
        self.shared_launches
            .lock()
            .await
            .remove(&(connection_id.to_string(), generation));
    }

    async fn start_shared_attempt(
        &self,
        connection_id: String,
        launch: SharedConnectLaunch,
        existing_public_state: Option<Arc<RwLock<SessionState>>>,
    ) -> Result<RegisteredSpawnAttempt, AcpError> {
        let _permit = self.admission.admit()?;
        #[cfg(any(test, feature = "test-utils"))]
        self.shared_spawn_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);

        self.start_registered_shared_root(
            connection_id,
            launch.agent_type,
            launch.working_dir,
            launch.external_session_id,
            launch.launch_inputs,
            launch.emitter,
            launch.preferred_mode_id,
            launch.preferred_config_values,
            launch.launch_context,
            launch.session_attach_mode,
            existing_public_state,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_registered_shared_root(
        &self,
        connection_id: String,
        agent_type: AgentType,
        working_dir: Option<String>,
        session_id: Option<String>,
        launch_inputs: AcpLaunchInputs,
        emitter: EventEmitter,
        preferred_mode_id: Option<String>,
        preferred_config_values: BTreeMap<String, String>,
        launch_context: ConnectionLaunchContext,
        session_attach_mode: crate::acp::session_attach::SessionAttachMode,
        existing_public_state: Option<Arc<RwLock<SessionState>>>,
    ) -> Result<RegisteredSpawnAttempt, AcpError> {
        #[cfg(any(test, feature = "test-utils"))]
        self.shared_registered_root_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let is_registered_replacement = existing_public_state.is_some();
        let expected = self
            .shared_session_broker
            .launch_identity_for_connection(&connection_id)
            .await?;
        let AcpLaunchConfig {
            runtime_env,
            terminal_shell,
            route_plan,
            origin,
            route_preference,
            route_capability,
        } = finalize_acp_launch_config(launch_inputs, agent_type)?;

        let conflict = if agent_type != expected.agent_type {
            Some(SharedConfigConflictKind::AgentType)
        } else if crate::parsers::normalize_path_for_matching(
            working_dir.as_deref().unwrap_or_default(),
        ) != expected.working_dir_fingerprint
        {
            Some(SharedConfigConflictKind::WorkingDirectory)
        } else if session_id != expected.external_session_id {
            Some(SharedConfigConflictKind::ExternalSession)
        } else if session_attach_mode != expected.attach_mode {
            Some(SharedConfigConflictKind::AttachMode)
        } else if route_plan.fingerprint != expected.route_fingerprint
            && !(is_registered_replacement
                && route_plan.source == DelegationRouteSource::SafeFallback)
        {
            Some(SharedConfigConflictKind::DelegationRoute)
        } else if terminal_shell.selection_key != expected.terminal_shell_fingerprint {
            Some(SharedConfigConflictKind::TerminalShell)
        } else if launch_context.purpose != expected.purpose {
            Some(SharedConfigConflictKind::Purpose)
        } else {
            None
        };
        if let Some(conflict_kind) = conflict {
            return Err(SharedSessionError::ConfigConflict {
                connection_id,
                conflict_kind,
            }
            .into());
        }
        route_plan
            .assert_exclusive()
            .map_err(|error| AcpError::protocol(error.to_string()))?;

        #[cfg(any(test, feature = "test-utils"))]
        if let Some(driver) = self.shared_spawn_override.as_ref() {
            let launch = {
                let launches = self.shared_launches.lock().await;
                launches
                    .iter()
                    .find_map(|((registered_connection_id, _), launch)| {
                        (registered_connection_id == &connection_id).then(|| launch.clone())
                    })
                    .ok_or(SharedSessionError::SessionUnavailable)?
            };
            return driver
                .start(connection_id, launch, existing_public_state)
                .await;
        }

        let skip_delegation_injection = launch_context.purpose.is_hidden_generation();
        let injection = if skip_delegation_injection {
            None
        } else {
            self.delegation_snapshot()
        };
        let _ = (
            runtime_env,
            terminal_shell,
            route_plan,
            origin,
            route_preference,
            route_capability,
            emitter,
            preferred_mode_id,
            preferred_config_values,
            injection,
            launch_context,
            session_attach_mode,
            existing_public_state,
            working_dir,
            session_id,
            agent_type,
        );
        Err(AcpError::protocol(
            "shared session spawn requires a registered driver".to_string(),
        ))
    }

    async fn settle_shared_bootstrap(
        &self,
        connection_id: String,
        generation: u64,
        driver_incarnation: String,
        route_plan: DelegationRoutePlan,
        outcome: RouteBootstrapOutcome,
    ) {
        if !self
            .shared_session_broker
            .is_current_bootstrapping_driver(&connection_id, generation, &driver_incarnation)
            .await
        {
            return;
        }
        let route_specific_reason = match &outcome {
            RouteBootstrapOutcome::RouteSpecific(reason) => Some(*reason),
            RouteBootstrapOutcome::Ready | RouteBootstrapOutcome::Fatal(_) => None,
        };
        let action = shared_bootstrap_action(&route_plan, outcome);
        let shared_agent_type = self
            .shared_launches
            .lock()
            .await
            .get(&(connection_id.clone(), generation))
            .map(|launch| launch.agent_type);
        let _ = (route_specific_reason, shared_agent_type, &action);

        match action {
            SharedBootstrapAction::Ready => {
                match self
                    .shared_session_broker
                    .mark_ready(&connection_id, generation, &driver_incarnation)
                    .await
                {
                    Ok(events) => {
                        // Phase waiters consume the authoritative broker watch;
                        // event publication follows as a separate unlocked step.
                        tokio::task::yield_now().await;
                        for event in events {
                            if self
                                .publish_shared_event(&connection_id, event)
                                .await
                                .is_err()
                            {
                                return;
                            }
                        }
                        let _ = self
                            .shared_session_broker
                            .notify_dispatcher(&connection_id, generation)
                            .await;
                        self.shared_launches
                            .lock()
                            .await
                            .remove(&(connection_id, generation));
                    }
                    Err(SharedSessionError::SessionUnavailable) => {
                        let launch = self
                            .shared_launches
                            .lock()
                            .await
                            .get(&(connection_id.clone(), generation))
                            .cloned();
                        if let Some(launch) = launch {
                            self.fail_shared_generation(
                                connection_id,
                                generation,
                                Some(driver_incarnation),
                                SharedSessionError::SessionUnavailable,
                                launch,
                            )
                            .await;
                        }
                    }
                    Err(_) => {}
                }
            }
            SharedBootstrapAction::Fail(error) => {
                let launch = self
                    .shared_launches
                    .lock()
                    .await
                    .get(&(connection_id.clone(), generation))
                    .cloned();
                if let Some(launch) = launch {
                    self.fail_shared_generation(
                        connection_id,
                        generation,
                        Some(driver_incarnation),
                        error,
                        launch,
                    )
                    .await;
                }
            }
            SharedBootstrapAction::AllowedFallback(reason) => {
                if self
                    .teardown_unexposed_attempt(&connection_id)
                    .await
                    .is_err()
                {
                    let launch = self
                        .shared_launches
                        .lock()
                        .await
                        .get(&(connection_id.clone(), generation))
                        .cloned();
                    if let Some(launch) = launch {
                        self.fail_shared_generation(
                            connection_id,
                            generation,
                            Some(driver_incarnation),
                            SharedSessionError::SessionUnavailable,
                            launch,
                        )
                        .await;
                    }
                    return;
                }
                debug_assert!(!self.connections.lock().await.contains_key(&connection_id));
                #[cfg(any(test, feature = "test-utils"))]
                self.shared_fallback_trace
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push("old_driver_absent");

                let launch = self
                    .shared_launches
                    .lock()
                    .await
                    .get(&(connection_id.clone(), generation))
                    .cloned();
                let Some(mut launch) = launch else {
                    return;
                };
                launch.launch_inputs.route_plan = safe_native_fallback(&route_plan, reason);
                let Some((public_state, _)) = self
                    .shared_session_broker
                    .public_state_and_emitter(&connection_id)
                    .await
                else {
                    return;
                };
                let permit = match self
                    .shared_session_broker
                    .begin_registered_replacement(&connection_id, generation, &driver_incarnation)
                    .await
                {
                    Ok(permit) => permit,
                    Err(_) => return,
                };
                self.shared_launches
                    .lock()
                    .await
                    .insert((connection_id.clone(), generation), launch.clone());
                #[cfg(any(test, feature = "test-utils"))]
                self.shared_fallback_trace
                    .lock()
                    .unwrap_or_else(|error| error.into_inner())
                    .push("replacement_start");
                match self
                    .start_shared_attempt(
                        connection_id.clone(),
                        launch.clone(),
                        Some(public_state.clone()),
                    )
                    .await
                {
                    Ok(replacement) => {
                        debug_assert!(Arc::ptr_eq(&public_state, &replacement.state));
                        let next_incarnation = replacement.connection_incarnation.clone();
                        if self
                            .shared_session_broker
                            .commit_registered_replacement(
                                &permit,
                                next_incarnation.clone(),
                                replacement.state.clone(),
                                replacement.emitter.clone(),
                                replacement.child_pid.clone(),
                            )
                            .await
                            .is_ok()
                        {
                            let event_rx = {
                                let state = replacement.state.read().await;
                                state.event_stream().subscribe()
                            };
                            self.spawn_shared_runtime_monitor(
                                connection_id.clone(),
                                generation,
                                next_incarnation.clone(),
                                replacement.state.clone(),
                                event_rx,
                            )
                            .await;
                            self.shared_launches
                                .lock()
                                .await
                                .insert((connection_id.clone(), generation), launch);
                            self.spawn_shared_bootstrap_settler(
                                connection_id,
                                generation,
                                next_incarnation,
                                replacement,
                            );
                            #[cfg(test)]
                            if self
                                .shared_settler_panic_after_replacement
                                .swap(false, std::sync::atomic::Ordering::SeqCst)
                            {
                                panic!("intentional old settler panic after replacement");
                            }
                        } else {
                            self.fail_shared_replacement(
                                connection_id,
                                generation,
                                permit,
                                SharedSessionError::SessionUnavailable,
                                launch,
                            )
                            .await;
                        }
                    }
                    Err(_) => {
                        self.fail_shared_replacement(
                            connection_id,
                            generation,
                            permit,
                            SharedSessionError::SessionUnavailable,
                            launch,
                        )
                        .await;
                    }
                }
            }
        }
    }

    async fn fail_shared_replacement(
        &self,
        connection_id: String,
        generation: u64,
        permit: RegisteredReplacementPermit,
        error: SharedSessionError,
        launch: SharedConnectLaunch,
    ) {
        let (state, emitter) = match self
            .shared_session_broker
            .public_state_and_emitter(&connection_id)
            .await
        {
            Some(public) => public,
            None => (
                Arc::new(RwLock::new(self.minimal_failed_shared_state(
                    &connection_id,
                    generation,
                    &launch,
                    &error,
                    false,
                    None,
                ))),
                launch.emitter.clone(),
            ),
        };
        let events = match self
            .shared_session_broker
            .fail_registered_replacement(&permit, error, false, state, emitter)
            .await
        {
            Ok((_, _, events)) => events,
            Err(_) => return,
        };
        for event in events {
            if self
                .publish_shared_event(&connection_id, event)
                .await
                .is_err()
            {
                return;
            }
        }

        let cleanup_complete = self
            .teardown_unexposed_attempt(&connection_id)
            .await
            .is_ok()
            && !self.connections.lock().await.contains_key(&connection_id);
        if cleanup_complete {
            if let Ok((Some((state, emitter)), events)) = self
                .shared_session_broker
                .mark_cleanup_complete(&connection_id, generation)
                .await
            {
                for event in events {
                    emit_with_state(&state, &emitter, event).await;
                }
            }
        }
        self.shared_launches
            .lock()
            .await
            .remove(&(connection_id, generation));
    }

    async fn fail_shared_generation(
        &self,
        connection_id: String,
        generation: u64,
        expected_driver_incarnation: Option<String>,
        error: SharedSessionError,
        launch: SharedConnectLaunch,
    ) {
        let (state, emitter) = match self
            .shared_session_broker
            .public_state_and_emitter(&connection_id)
            .await
        {
            Some(public) => public,
            None => (
                Arc::new(RwLock::new(self.minimal_failed_shared_state(
                    &connection_id,
                    generation,
                    &launch,
                    &error,
                    false,
                    expected_driver_incarnation.as_deref(),
                ))),
                launch.emitter.clone(),
            ),
        };
        let events = match self
            .shared_session_broker
            .fail_registered(
                &connection_id,
                generation,
                expected_driver_incarnation.as_deref(),
                error,
                false,
                state.clone(),
                emitter,
            )
            .await
        {
            Ok((_, _, events)) => events,
            Err(_) => return,
        };
        for event in events {
            if self
                .publish_shared_event(&connection_id, event)
                .await
                .is_err()
            {
                return;
            }
        }

        let cleanup_complete = self
            .teardown_unexposed_attempt(&connection_id)
            .await
            .is_ok()
            && !self.connections.lock().await.contains_key(&connection_id);
        if cleanup_complete {
            if let Ok((Some((state, emitter)), events)) = self
                .shared_session_broker
                .mark_cleanup_complete(&connection_id, generation)
                .await
            {
                for event in events {
                    emit_with_state(&state, &emitter, event).await;
                }
            }
        }
        self.shared_launches
            .lock()
            .await
            .remove(&(connection_id, generation));
    }

    fn minimal_failed_shared_state(
        &self,
        connection_id: &str,
        generation: u64,
        launch: &SharedConnectLaunch,
        error: &SharedSessionError,
        cleanup_complete: bool,
        driver_incarnation: Option<&str>,
    ) -> SessionState {
        let mut state = SessionState::new(
            connection_id.into(),
            launch.agent_type,
            launch.working_dir.clone().map(PathBuf::from),
            "shared-server".into(),
            launch.folder_id,
        );
        state.connection_incarnation = driver_incarnation
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        state.conversation_id = launch.conversation_id;
        state.external_id = launch.external_session_id.clone();
        state.purpose = launch.launch_context.purpose;
        state.status = ConnectionStatus::Error;
        state.shared_session = Some(shared_projection(
            generation,
            SharedSessionPhase::Failed {
                error_code: error.code().into(),
                cleanup_complete,
            },
            None,
        ));
        state
    }

    pub async fn wait_for_shared_phase(
        &self,
        connection_id: &str,
        generation: u64,
        phase: SharedSessionPhase,
    ) -> Result<(), AcpError> {
        self.shared_session_broker
            .wait_for_phase(connection_id, generation, phase)
            .await
            .map_err(Into::into)
    }

    async fn teardown_unexposed_attempt(&self, connection_id: &str) -> Result<(), AcpError> {
        self.teardown_unexposed_attempt_with_waits(
            connection_id,
            TEARDOWN_MAP_WAIT_PRIMARY,
            TEARDOWN_MAP_WAIT_EXTENDED,
        )
        .await
    }

    async fn teardown_unexposed_attempt_with_waits(
        &self,
        connection_id: &str,
        primary: Duration,
        extended: Duration,
    ) -> Result<(), AcpError> {
        let _ = (primary, extended);
        if self.connections.lock().await.contains_key(connection_id) {
            self.disconnect(connection_id).await?;
        }
        Ok(())
    }

    /// Test/harness surface for [`Self::teardown_unexposed_attempt`].
    #[cfg(any(test, feature = "test-utils"))]
    pub async fn teardown_unexposed_for_test(&self, connection_id: &str) -> Result<(), AcpError> {
        self.teardown_unexposed_attempt(connection_id).await
    }

    /// Like [`Self::teardown_unexposed_for_test`] with explicit wait bounds
    /// (deterministic stuck-cleanup tests; no global timeout override).
    #[cfg(any(test, feature = "test-utils"))]
    pub async fn teardown_unexposed_for_test_with_waits(
        &self,
        connection_id: &str,
        primary: Duration,
        extended: Duration,
    ) -> Result<(), AcpError> {
        self.teardown_unexposed_attempt_with_waits(connection_id, primary, extended)
            .await
    }

    pub fn configure_shared_client_lease_ttl(&self, lease_ttl: Duration) {
        self.shared_session_broker
            .configure_client_lease_ttl(lease_ttl);
    }

    pub async fn sweep_shared_sessions(
        &self,
        idle_timeout: Option<Duration>,
        client_lease_ttl: Duration,
    ) -> SharedSweepReport {
        let candidates = self
            .shared_session_broker
            .evaluate_idle(idle_timeout, client_lease_ttl)
            .await;
        let mut report = SharedSweepReport::default();
        for candidate in candidates {
            match candidate.kind {
                SharedSweepCandidateKind::Failed => {
                    if self
                        .shared_session_broker
                        .remove_sweep_candidate(&candidate)
                        .await
                    {
                        report.removed = true;
                        report.removed_count += 1;
                    }
                }
                SharedSweepCandidateKind::Ready => {
                    let Some(idle_timeout) = idle_timeout else {
                        continue;
                    };
                    let Some(transition) = self
                        .shared_session_broker
                        .begin_idle_reclaim(candidate, idle_timeout)
                        .await
                    else {
                        continue;
                    };
                    let connection_id = transition.candidate.connection_id.clone();
                    let generation = transition.candidate.generation;
                    let _ = self
                        .publish_shared_events(&connection_id, transition.events)
                        .await;
                    let started = tokio::time::Instant::now();
                    let cleanup_complete = self
                        .teardown_shared_driver(
                            &connection_id,
                            transition.force_abort,
                            AcpDisconnectOrigin::IdleTimeout,
                        )
                        .await;
                    self.shared_session_broker
                        .record_cleanup_duration(started.elapsed());
                    if cleanup_complete {
                        if self
                            .shared_session_broker
                            .remove_sweep_candidate(&transition.candidate)
                            .await
                        {
                            self.shared_launches
                                .lock()
                                .await
                                .remove(&(connection_id, generation));
                            report.removed = true;
                            report.removed_count += 1;
                        }
                    } else {
                        self.shared_session_broker.record_cleanup_incomplete();
                        report.cleanup_incomplete += 1;
                    }
                }
                SharedSweepCandidateKind::AbandonedEphemeral => {
                    let Some(transition) = self
                        .shared_session_broker
                        .begin_abandoned_ephemeral_reclaim(candidate, client_lease_ttl)
                        .await
                    else {
                        continue;
                    };
                    let connection_id = transition.candidate.connection_id.clone();
                    let generation = transition.candidate.generation;
                    let _ = self
                        .publish_shared_events(&connection_id, transition.events)
                        .await;
                    let started = tokio::time::Instant::now();
                    let cleanup_complete = self
                        .teardown_shared_driver(
                            &connection_id,
                            transition.force_abort,
                            AcpDisconnectOrigin::IdleTimeout,
                        )
                        .await;
                    self.shared_session_broker
                        .record_cleanup_duration(started.elapsed());
                    if cleanup_complete {
                        if self
                            .shared_session_broker
                            .remove_sweep_candidate(&transition.candidate)
                            .await
                        {
                            self.shared_launches
                                .lock()
                                .await
                                .remove(&(connection_id, generation));
                            report.removed = true;
                            report.removed_count += 1;
                        }
                    } else {
                        self.shared_session_broker.record_cleanup_incomplete();
                        report.cleanup_incomplete += 1;
                    }
                }
            }
        }
        report
    }

    pub async fn terminate_shared_session(
        &self,
        connection_id: &str,
        generation: u64,
    ) -> Result<(), AcpError> {
        let transition = self
            .shared_session_broker
            .begin_termination(connection_id, generation)
            .await?;
        if let Err(error) = self
            .publish_shared_events(connection_id, transition.events)
            .await
        {
            tracing::warn!(
                target: "codeg_lib::acp::manager",
                "[ACP] shared termination event publication failed connection={} generation={} code={:?}",
                connection_id,
                generation,
                error.code()
            );
        }
        let started = tokio::time::Instant::now();
        let cleanup_complete = self
            .teardown_shared_driver(
                connection_id,
                transition.force_abort,
                AcpDisconnectOrigin::ExplicitUser,
            )
            .await;
        self.shared_session_broker
            .record_cleanup_duration(started.elapsed());
        if !cleanup_complete {
            self.shared_session_broker.record_cleanup_incomplete();
            return Err(AcpError::ProcessExited);
        }
        if !self
            .shared_session_broker
            .remove_sweep_candidate(&transition.candidate)
            .await
        {
            return Err(SharedSessionError::GenerationStale.into());
        }
        self.shared_launches
            .lock()
            .await
            .remove(&(connection_id.to_string(), generation));
        Ok(())
    }

    async fn teardown_shared_driver(
        &self,
        connection_id: &str,
        force_abort: bool,
        origin: AcpDisconnectOrigin,
    ) -> bool {
        #[cfg(any(test, feature = "test-utils"))]
        self.shared_teardown_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if force_abort {
            return self.teardown_unexposed_attempt(connection_id).await.is_ok()
                && !self.connections.lock().await.contains_key(connection_id);
        }

        let child_pid = self
            .shared_session_broker
            .driver_child_pid_for_connection(connection_id)
            .await;
        if self.connections.lock().await.contains_key(connection_id)
            && self
                .disconnect_with_origin(connection_id, origin)
                .await
                .is_err()
        {
            return false;
        }
        let deadline =
            tokio::time::Instant::now() + TEARDOWN_MAP_WAIT_PRIMARY + TEARDOWN_MAP_WAIT_EXTENDED;
        loop {
            let absent = !self.connections.lock().await.contains_key(connection_id);
            let process_absent = child_pid
                .as_ref()
                .is_none_or(|pid| pid.load(std::sync::atomic::Ordering::SeqCst) == 0);
            if absent && process_absent {
                return true;
            }
            if tokio::time::Instant::now() >= deadline {
                tracing::error!(
                    target: "codeg_lib::acp::manager",
                    "[ACP] shared teardown incomplete connection={} map_absent={} process_absent={}",
                    connection_id,
                    absent,
                    process_absent
                );
                return false;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    pub async fn publish_shared_event(
        &self,
        connection_id: &str,
        event: AcpEvent,
    ) -> Result<(), AcpError> {
        let handles = self
            .shared_session_broker()
            .public_state_and_emitter(connection_id)
            .await;
        let (state, emitter) = match handles {
            Some(handles) => handles,
            None => self
                .get_state_and_emitter(connection_id)
                .await
                .ok_or_else(|| AcpError::ConnectionNotFound(connection_id.into()))?,
        };
        emit_with_state(&state, &emitter, event).await;
        Ok(())
    }

    pub fn begin_shutdown(&self) {
        self.admission.close();
    }

    /// Wait until every issued admission permit has been released.
    pub async fn wait_for_admissions(&self) {
        self.admission.close_and_wait().await;
    }

    pub async fn drain_for_shutdown(
        &self,
        origin: crate::acp::termination::AcpDisconnectOrigin,
    ) -> usize {
        self.admission.close();
        let shutdown_diagnostics =
            if origin == crate::acp::termination::AcpDisconnectOrigin::ApplicationShutdown {
                self.shared_session_broker.begin_shutdown().await;
                self.shared_session_diagnostics().await
            } else {
                Vec::new()
            };
        let mut disconnected = 0usize;
        loop {
            let empty = self.connections.lock().await.is_empty();
            let (accepting, in_flight) = self.admission.snapshot();
            if !accepting && in_flight == 0 && empty {
                break;
            }
            if empty {
                self.admission.wait_until_idle().await;
                continue;
            }
            let removed = self.disconnect_all().await;
            disconnected += removed;
            if removed == 0 {
                break;
            }
        }
        if origin == crate::acp::termination::AcpDisconnectOrigin::ApplicationShutdown {
            for diagnostic in shutdown_diagnostics {
                let absent = !self
                    .connections
                    .lock()
                    .await
                    .contains_key(&diagnostic.connection_id);
                if absent
                    && self
                        .shared_session_broker
                        .remove_shutdown_session(&diagnostic.connection_id, diagnostic.generation)
                        .await
                {
                    self.shared_launches
                        .lock()
                        .await
                        .remove(&(diagnostic.connection_id, diagnostic.generation));
                }
            }
        }
        disconnected
    }

    async fn cancel_with_admission(
        &self,
        db: &DatabaseConnection,
        conn_id: &str,
        shared_claim: Option<&crate::acp::shared_session::SharedStopClaim>,
    ) -> Result<(), SharedControlAdmissionError> {
        if let Some(claim) = shared_claim {
            self.shared_session_broker
                .validate_stop_claim(claim)
                .await
                .map_err(|error| {
                    SharedControlAdmissionError::DefinitelyNotAdmitted(error.into())
                })?;
        }
        #[cfg(any(test, feature = "test-utils"))]
        if let Some(control_tx) = self
            .shared_test_control_lanes
            .lock()
            .await
            .get(conn_id)
            .cloned()
        {
            control_tx
                .send(crate::acp::connection::ConnectionControl::Cancel)
                .await
                .map_err(|_| {
                    SharedControlAdmissionError::DefinitelyNotAdmitted(AcpError::ProcessExited)
                })?;
            return Ok(());
        }
        match self.cancel(db, conn_id).await {
            Ok(()) => Ok(()),
            Err(error @ (AcpError::ConnectionNotFound(_) | AcpError::ProcessExited)) => {
                Err(SharedControlAdmissionError::DefinitelyNotAdmitted(error))
            }
            Err(error) => Err(SharedControlAdmissionError::MayHaveBeenAdmitted(error)),
        }
    }

    async fn respond_permission_with_admission(
        &self,
        connection_id: &str,
        request_id: &str,
        option_id: &str,
        origin: PermissionAnswerOrigin,
    ) -> Result<(), SharedControlAdmissionError> {
        let pending = self
            .submit_permission_answer(connection_id, request_id, option_id, origin)
            .await
            .map_err(SharedControlAdmissionError::DefinitelyNotAdmitted)?;
        match pending.settled().await {
            Ok(crate::acp::ext_permission::PermissionSettlement::Settled) => Ok(()),
            Ok(crate::acp::ext_permission::PermissionSettlement::NotFound) => {
                Err(SharedControlAdmissionError::InteractionAlreadyResolved { local_error: None })
            }
            Ok(crate::acp::ext_permission::PermissionSettlement::InvalidState { reason }) => Err(
                SharedControlAdmissionError::DefinitelyNotAdmitted(AcpError::protocol(reason)),
            ),
            Err(error) => Err(SharedControlAdmissionError::MayHaveBeenAdmitted(error)),
        }
    }

    async fn answer_question_with_admission(
        &self,
        connection_id: &str,
        question_id: &str,
        answer: QuestionAnswer,
    ) -> Result<(), SharedControlAdmissionError> {
        match self
            .answer_question_from(
                connection_id,
                question_id,
                answer,
                crate::acp::types::AnswerOrigin::User,
            )
            .await
        {
            crate::acp::types::AnswerOutcome::Answered(_) => Ok(()),
            crate::acp::types::AnswerOutcome::AlreadyAnswered(_)
            | crate::acp::types::AnswerOutcome::Withdrawn => {
                Err(SharedControlAdmissionError::InteractionAlreadyResolved { local_error: None })
            }
        }
    }

    async fn answer_plan_approval_with_admission(
        &self,
        connection_id: &str,
        approval_id: &str,
        answer: PlanApprovalAnswer,
        origin: crate::acp::types::AnswerOrigin,
    ) -> Result<(), SharedControlAdmissionError> {
        match self
            .answer_plan_approval_from(connection_id, approval_id, answer, origin)
            .await
        {
            crate::acp::types::AnswerOutcome::Answered(_) => Ok(()),
            crate::acp::types::AnswerOutcome::AlreadyAnswered(_)
            | crate::acp::types::AnswerOutcome::Withdrawn => {
                Err(SharedControlAdmissionError::InteractionAlreadyResolved { local_error: None })
            }
        }
    }

    #[cfg(test)]
    async fn hold_after_admission_for_test(&self) {}

    #[cfg(any(test, feature = "test-utils"))]
    pub async fn emit_test_shared_driver_event(&self, id: &str, event: AcpEvent) -> bool {
        let Some((state, emitter)) = self
            .shared_session_broker
            .public_state_and_emitter(id)
            .await
        else {
            return false;
        };
        emit_with_state(&state, &emitter, event).await;
        true
    }

    #[cfg(any(test, feature = "test-utils"))]
    pub async fn has_pending_test_shared_interaction(
        &self,
        id: &str,
        interaction_id: &str,
    ) -> bool {
        self.shared_session_broker
            .has_pending_interaction_for_test(id, interaction_id)
            .await
    }
}
