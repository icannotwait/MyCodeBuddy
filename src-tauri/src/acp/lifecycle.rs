#![allow(dead_code)] // merge leftovers kept until their call sites are wired
//! Background subscriber that watches the in-process `InternalEventBus` for
//! ACP events that need cross-connection DB persistence (e.g. binding the
//! agent's external session id onto a conversation row when SessionStarted
//! fires). Decoupled from `emit_with_state` so the emit hot path stays
//! lock-tight.
//!
//! Phase 5: migrated from `WebEventBroadcaster` (JSON-shape) to
//! `InternalEventBus` (typed `Arc<EventEnvelope>`). Eliminates the
//! per-event `serde_json::from_value` reparse and lets us drop the
//! `acp://event` channel from the global firehose entirely.

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use sea_orm::{ColumnTrait, DatabaseConnection, EntityTrait, QueryFilter, TransactionTrait};
use tokio::sync::{broadcast, mpsc};

use crate::acp::cursor_enrichment::CursorStoreEnricher;
use crate::acp::delegation::broker::{DelegationBroker, DelegationMatchKey};
use crate::acp::delegation::types::{
    validate_correlation_id, DelegationError, DelegationOutcome, DelegationSuccess,
};
use crate::acp::internal_bus::{
    is_lifecycle_critical, InternalEventBus, InternalEventEnvelope, LifecycleIngress,
};
use crate::acp::manager::ConnectionManager;
use crate::acp::session_state::{SessionState, TurnStatusWriter};
use crate::acp::types::{AcpEvent, ConnectionStatus, EventEnvelope};
use crate::auto_title::{apply_usable_completion, TurnCompletionSnapshot};
use crate::db::entities::conversation::ConversationStatus;
use crate::db::error::DbError;
use crate::db::service::{conversation_service, tool_approval_service};
use crate::logging::throttle::{LagLogThrottle, LAG_LOG_WINDOW};
use crate::models::AgentType;
use crate::web::event_bridge::{emit_with_state, EventEmitter};
use tokio::sync::RwLock;

/// Capacity of the off-select broker tool-effects overflow mailbox.
const LIFECYCLE_OVERFLOW_CAPACITY: usize = 4096;

type BrokerToolOverflowTx = mpsc::Sender<(
    mpsc::Sender<Arc<InternalEventEnvelope>>,
    Arc<InternalEventEnvelope>,
)>;

fn broker_tool_overflow_tx() -> BrokerToolOverflowTx {
    static TX: OnceLock<BrokerToolOverflowTx> = OnceLock::new();
    TX.get_or_init(|| {
        let (tx, mut rx) = mpsc::channel::<(
            mpsc::Sender<Arc<InternalEventEnvelope>>,
            Arc<InternalEventEnvelope>,
        )>(LIFECYCLE_OVERFLOW_CAPACITY);
        tokio::spawn(async move {
            while let Some((job_tx, env)) = rx.recv().await {
                if job_tx.send(env).await.is_err() {
                    tracing::error!("[lifecycle][ERROR] broker tool worker closed during overflow");
                }
            }
        });
        tx
    })
    .clone()
}

/// Whether an event needs to reach the per-connection worker. Mirrors the
/// match arms in `connection_worker_loop` — keep in sync so the dispatcher
/// doesn't filter out an event a future worker arm starts caring about.
///
/// Filtering at the dispatcher (rather than letting the worker no-op on
/// uninteresting events) means ContentDelta floods can't crowd out a
/// TurnComplete in the worker mailbox: only events that may write the DB
/// or update the per-connection cache enter the queue.
///
/// `ToolCall`/`ToolCallUpdate` are deliberately NOT in the accept list.
/// Delegation correlation (capturing `delegate_to_agent` tool_call_ids for
/// the broker's pending queue) used to ride the worker's `ToolCall` arm, but
/// that coupled a latency-critical, lossless registration to the DB-stalling
/// worker AND fed every `ToolCall` (including each parallel child's tool
/// stream) into worker mailboxes — pressure that could block the dispatcher
/// and lag the bus into dropping a parent's second delegation `tool_call`.
/// Registration runs on a dedicated off-select broker-tool worker via
/// `register_delegation_tool_call_from_event`, so these high-frequency events
/// never need to reach a lifecycle worker and never park the dispatcher.
#[allow(dead_code)] // reserved for lifecycle-worker filtering
fn is_lifecycle_relevant(event: &AcpEvent) -> bool {
    // Keep in sync with `internal_bus::is_lifecycle_critical` (critical lane).
    // `TranscriptRolledOver` is critical there, so this predicate admits it
    // without a second broadcast entry. Non-terminal `Error` stays
    // worker-relevant for logging paths. `ToolApproval` is persisted by the
    // worker (one row per answered permission card).
    is_lifecycle_critical(event)
        || matches!(
            event,
            AcpEvent::NativeSessionTitle { .. }
                | AcpEvent::ToolApproval { .. }
                | AcpEvent::Error { .. }
        )
}

/// Whether this event starts or ends a prompt that BLOCKS the agent until a
/// human answers. Deliberately not folded into [`is_lifecycle_relevant`]: these
/// never reach a worker, they only wake the delegation broker's parked status
/// long-polls (see the dispatcher loop). Both edges matter — the raise so a
/// waiting parent learns it is blocked, the resolve so a subsequent poll finds
/// the child working again.
fn is_blocking_prompt_event(event: &AcpEvent) -> bool {
    matches!(
        event,
        AcpEvent::PermissionRequest { .. }
            | AcpEvent::PermissionResolved { .. }
            | AcpEvent::QuestionRequest { .. }
            | AcpEvent::QuestionResolved { .. }
            | AcpEvent::PlanApprovalRequest { .. }
            | AcpEvent::PlanApprovalResolved { .. }
    )
}

/// Whether the dispatcher should tear down (drop the sender for) the per-
/// connection worker after forwarding this event. Two cases:
///
///   - `Disconnected` — the normal teardown signal, always emitted by
///     `connection.rs` after `run_connection` returns.
///   - `Error { terminal: true }` — defense-in-depth for the case where
///     the bus drops the trailing `Disconnected` (`Lagged`) or the
///     `run_connection` task aborts between emit sites. The worker
///     dispatches terminal work on whichever lands first (P1); without
///     also dropping the sender here, a missed `Disconnected` would leak
///     the worker task + its `CachedConn` for the lifetime of the process.
///
/// Non-terminal `Error` is NOT terminal at the dispatcher level — it also
/// fires mid-turn from `turn_failure_error_event` while the child connection
/// stays alive, and the worker must survive to process the trailing
/// `TurnComplete`. (P2 follow-up in the v0.14.3 post-mortem review.)
#[allow(dead_code)] // reserved dispatcher teardown predicate
fn is_dispatcher_terminal(event: &AcpEvent) -> bool {
    matches!(
        event,
        AcpEvent::StatusChanged {
            status: ConnectionStatus::Disconnected
        } | AcpEvent::Error { terminal: true, .. }
    )
}

/// Per-connection state that survives `ConnectionCleanupGuard::drop` so
/// `Disconnected` / `Error` handlers can still emit a derived
/// `ConversationStatusChanged` after the manager entry has been removed.
///
/// Captured on `ConversationLinked` (the earliest point a connection is bound
/// to a conversation row) and consulted on terminal status events. Without
/// this cache, `manager.get_state_and_emitter(connection_id)` races the
/// cleanup guard: `emit_with_state(StatusChanged{Disconnected})` writes to the
/// broadcaster *before* the guard drops, but the subscriber's async receive
/// can wake up after the entry is already gone.
struct CachedConn {
    conversation_id: i32,
    state: Arc<RwLock<SessionState>>,
    emitter: EventEmitter,
}

/// A connection's `(state, emitter)`, as the manager hands them out.
type ConnHandle = (Arc<RwLock<SessionState>>, EventEmitter);

/// The connection's handle from the manager while it is still registered
/// (`true`), else the one its worker kept from an earlier event (`false`).
async fn live_or_known(
    manager: &ConnectionManager,
    connection_id: &str,
    known: Option<&ConnHandle>,
) -> Option<(ConnHandle, bool)> {
    match manager.get_state_and_emitter(connection_id).await {
        Some(handle) => Some((handle, true)),
        None => known.cloned().map(|handle| (handle, false)),
    }
}

/// Backoff schedule for `handle_event` DB writes. Most transient
/// SQLite contention clears within the first retry; the third gives a
/// final chance before we fall back to "log loudly and move on".
const HANDLE_EVENT_RETRY_BACKOFFS: &[Duration] =
    &[Duration::from_millis(100), Duration::from_millis(500)];

/// Wrap `handle_internal_event` with a small backoff retry. Most failures
/// here are transient SQLite "database is locked" errors that clear within
/// a few hundred milliseconds; without a retry the conversation row would
/// silently miss its `pending_review` write and the sidebar would stay
/// stuck on `in_progress` until the next prompt's `in_progress` write.
///
/// Final failure is logged at ERROR — this is the only signal the
/// subscriber is dropping correctness on the floor, so it must be noisy.
async fn handle_internal_event_with_retry(
    db_conn: &DatabaseConnection,
    manager: &ConnectionManager,
    internal: &InternalEventEnvelope,
    broker: Option<&Arc<DelegationBroker>>,
) {
    match handle_internal_event(db_conn, manager, internal, broker).await {
        Ok(()) => return,
        Err(e) => {
            tracing::warn!(
                "[lifecycle][WARN] handle_event failed (attempt 1, will retry) for {:?}: {e}",
                internal.payload
            );
        }
    }
    for (attempt, backoff) in HANDLE_EVENT_RETRY_BACKOFFS.iter().enumerate() {
        tokio::time::sleep(*backoff).await;
        match handle_internal_event(db_conn, manager, internal, broker).await {
            Ok(()) => return,
            Err(e) => {
                let attempt_num = attempt + 2;
                let is_last = attempt + 1 == HANDLE_EVENT_RETRY_BACKOFFS.len();
                let level = if is_last { "ERROR" } else { "WARN" };
                tracing::warn!(
                    "[lifecycle][{level}] handle_event failed (attempt {attempt_num}{}) \
                     for {:?}: {e}",
                    if is_last {
                        ", giving up"
                    } else {
                        ", will retry"
                    },
                    internal.payload
                );
            }
        }
    }
    // Given up. A turn's status write is released, so a CLI run's fallback —
    // the one other writer — may still make it.
    if matches!(internal.payload, AcpEvent::TurnComplete { .. }) {
        if let Some(state) = manager.get_state(&internal.connection_id).await {
            state
                .write()
                .await
                .release_turn_status(internal.seq, TurnStatusWriter::Lifecycle);
        }
    }
}

/// The conversation status a `TurnComplete` with `stop_reason` leaves the row
/// in. `end_turn` is the only success case and goes to `PendingReview`.
/// `refusal`, `max_tokens`, `max_turn_requests`, `unknown`, `empty`,
/// `auth_required` and `rejected` indicate the turn failed (often a
/// backend/gateway error masquerading as `Refusal` per the ACP spec gap, or —
/// common with OpenCode — a silent EndTurn that produced no output), so they go
/// to `Cancelled`, paired with an `AcpEvent::Error` toast emitted upstream by
/// `connection.rs`. `auth_required` and `rejected` are the ones whose
/// CONNECTION survives (the agent rejected the prompt — with ACP's -32000 when
/// it wants the user to sign in, with anything else when it simply would not
/// run this one), but their turn is just as dead as the others — leaving those
/// rows out would strand them at InProgress for good. `cancelled` is already
/// written by `manager.cancel()` (eager CAS InProgress → Cancelled at the
/// user-cancel entry point), so it — and any future reason — writes nothing.
pub(crate) fn turn_complete_status(stop_reason: &str) -> Option<ConversationStatus> {
    match stop_reason {
        "end_turn" => Some(ConversationStatus::PendingReview),
        "refusal" | "max_tokens" | "max_turn_requests" | "unknown" | "empty" | "auth_required"
        | "rejected" => Some(ConversationStatus::Cancelled),
        _ => None,
    }
}

/// The conversation-status write a `TurnComplete` makes: the row first, then
/// `ConversationStatusChanged`, so any subscriber that observes the event can
/// assume the row is already at the target status. Shared by the lifecycle
/// worker and a CLI run's fallback for a turn the worker never got; whichever
/// claimed the turn (`SessionState::claim_turn_status`) is the one that calls
/// it.
#[allow(dead_code)]
pub(crate) async fn write_turn_status(
    db_conn: &DatabaseConnection,
    state: &Arc<RwLock<SessionState>>,
    emitter: &EventEmitter,
    conversation_id: i32,
    stop_reason: &str,
) -> Result<(), DbError> {
    let Some(status) = turn_complete_status(stop_reason) else {
        return Ok(());
    };
    conversation_service::update_status(db_conn, conversation_id, status.clone()).await?;
    emit_with_state(
        state,
        emitter,
        AcpEvent::ConversationStatusChanged {
            conversation_id,
            status,
        },
    )
    .await;
    Ok(())
}

/// Production lifecycle entry for bus workers. Consumes the optional
/// completion sidecar on `TurnComplete`; other events delegate to
/// [`handle_event`].
async fn handle_internal_event(
    db_conn: &DatabaseConnection,
    manager: &ConnectionManager,
    internal: &InternalEventEnvelope,
    broker: Option<&Arc<DelegationBroker>>,
) -> Result<(), DbError> {
    match &internal.payload {
        AcpEvent::TurnComplete {
            session_id,
            stop_reason,
            mark_awaiting_reply,
            ..
        } => {
            let conversation_id = if let Some(snapshot) = internal.completion.as_ref() {
                Some(snapshot.conversation_id)
            } else if let Some((state, _)) =
                manager.get_state_and_emitter(&internal.connection_id).await
            {
                let state = state.read().await;
                state.conversation_id.filter(|_| {
                    state
                        .external_id
                        .as_deref()
                        .is_none_or(|live_id| live_id.is_empty() || live_id == session_id)
                })
            } else {
                None
            };
            if let Some(cid) = conversation_id {
                bind_unbound_completion_external_id(db_conn, cid, session_id, stop_reason).await;
            }
            handle_turn_complete_internal(
                db_conn,
                manager,
                &internal.connection_id,
                stop_reason,
                *mark_awaiting_reply,
                internal.completion.as_ref().map(Arc::clone),
                broker,
            )
            .await
        }
        _ => handle_event(db_conn, manager, internal.event.as_ref(), broker).await,
    }
}

/// Sidecar-aware TurnComplete path. When a completion snapshot is present,
/// status CAS and usable-completion job updates share one transaction and
/// never re-read mutable SessionState for assistant text / locale / token /
/// conversation id. Without a sidecar, status still runs (for direct tests
/// that still call [`handle_event`]); broker result text is empty.
async fn handle_turn_complete_internal(
    db_conn: &DatabaseConnection,
    manager: &ConnectionManager,
    connection_id: &str,
    stop_reason: &str,
    mark_awaiting_reply: bool,
    completion: Option<Arc<TurnCompletionSnapshot>>,
    broker: Option<&Arc<DelegationBroker>>,
) -> Result<(), DbError> {
    let live = manager.get_state_and_emitter(connection_id).await;

    let (conversation_id, broker_text) = if let Some(snapshot) = completion.as_ref() {
        (
            Some(snapshot.conversation_id),
            Some(snapshot.final_text.clone()),
        )
    } else {
        // Production emits always carry a sidecar when active_turn was set.
        // Sidecar-free paths (direct unit tests via handle_event, or turns
        // without active_turn) never fall back to mutable last_assistant_text.
        let cid = match &live {
            Some((state_arc, _)) => state_arc.read().await.conversation_id,
            None => None,
        };
        (cid, None)
    };

    let Some(cid) = conversation_id else {
        tracing::warn!(
            connection_id = %connection_id,
            stop_reason = %stop_reason,
            has_completion_sidecar = completion.is_some(),
            live_state_present = live.is_some(),
            "[lifecycle] TurnComplete skipped: no conversation_id bound \
             (row will stay in_progress if still InProgress)"
        );
        return Ok(());
    };

    tracing::info!(
        connection_id = %connection_id,
        conversation_id = cid,
        stop_reason = %stop_reason,
        mark_awaiting_reply,
        has_completion_sidecar = completion.is_some(),
        "[lifecycle] handling TurnComplete"
    );

    match conversation_is_delegate(db_conn, cid).await {
        Ok(true) => {
            // Delegate ConversationStatus is broker-owned, but auto-title jobs
            // still advance on usable completions from the event-owned sidecar.
            tracing::info!(
                connection_id = %connection_id,
                conversation_id = cid,
                stop_reason = %stop_reason,
                "[lifecycle] TurnComplete on delegate row; broker owns status CAS"
            );
            if let Some(snapshot) = completion.as_ref() {
                let txn = db_conn.begin().await?;
                let transition =
                    apply_usable_completion(&txn, snapshot.as_ref(), stop_reason).await?;
                txn.commit().await?;
                if transition.became_ready {
                    crate::auto_title::notify_live_coordinator_ready();
                }
            }
            // Broker settle (complete_call → durable CAS → parent tool_result)
            // MUST NOT run under the lifecycle worker's 45s timeout. Production
            // saw Codex child TurnComplete log "broker owns status CAS" then
            // hang in complete_call for 5×45s; the first attempt moves the task
            // into `settling`, the timeout cancels mid-settle, and retries
            // no-op — child stays `running`/`in_progress` and the parent never
            // receives the MCP tool_result (Join stuck forever).
            // Auto-title stays on-worker (short DB write); settle is detached.
            spawn_forward_turn_complete_to_broker(
                db_conn,
                broker,
                connection_id,
                cid,
                stop_reason,
                broker_text
                    .as_ref()
                    .map(|t| t.as_ref().to_string())
                    .unwrap_or_default(),
            );
            return Ok(());
        }
        Ok(false) => {}
        Err(e) => {
            tracing::error!(
                conversation_id = cid,
                error = %e,
                "[lifecycle] is_delegate probe failed; skipping generic \
                 ConversationStatus write (fail-closed)"
            );
            if let Some(snapshot) = completion.as_ref() {
                let txn = db_conn.begin().await?;
                let transition =
                    apply_usable_completion(&txn, snapshot.as_ref(), stop_reason).await?;
                txn.commit().await?;
                if transition.became_ready {
                    crate::auto_title::notify_live_coordinator_ready();
                }
            }
            spawn_forward_turn_complete_to_broker(
                db_conn,
                broker,
                connection_id,
                cid,
                stop_reason,
                broker_text
                    .as_ref()
                    .map(|t| t.as_ref().to_string())
                    .unwrap_or_default(),
            );
            return Ok(());
        }
    }

    // One transaction: status transition + usable completion (when sidecar).
    let txn = db_conn.begin().await?;
    let cas_patch = match stop_reason {
        "end_turn" => {
            conversation_service::finish_end_turn_if_in_progress(&txn, cid, mark_awaiting_reply)
                .await?
        }
        "refusal" | "max_tokens" | "max_turn_requests" | "unknown" | "empty" | "auth_required"
        | "rejected" => {
            conversation_service::update_status_if_with_patch(
                &txn,
                cid,
                ConversationStatus::InProgress,
                ConversationStatus::Cancelled,
            )
            .await?
        }
        _ => {
            tracing::info!(
                connection_id = %connection_id,
                conversation_id = cid,
                stop_reason = %stop_reason,
                "[lifecycle] TurnComplete stop_reason has no status CAS \
                 (e.g. cancelled already written by manager.cancel)"
            );
            None
        }
    };
    let mut became_ready = false;
    if let Some(snapshot) = completion.as_ref() {
        let transition = apply_usable_completion(&txn, snapshot.as_ref(), stop_reason).await?;
        became_ready = transition.became_ready;
    }
    txn.commit().await?;
    // Notify the durable title worker only after the transaction commits.
    if became_ready {
        crate::auto_title::notify_live_coordinator_ready();
    }

    match &cas_patch {
        Some(patch) => {
            tracing::info!(
                connection_id = %connection_id,
                conversation_id = cid,
                stop_reason = %stop_reason,
                new_status = %patch.status,
                became_ready,
                "[lifecycle] TurnComplete status CAS won"
            );
        }
        None => {
            tracing::warn!(
                connection_id = %connection_id,
                conversation_id = cid,
                stop_reason = %stop_reason,
                became_ready,
                "[lifecycle] TurnComplete status CAS lost or no-op \
                 (row may already be terminal / not in_progress)"
            );
        }
    }

    // Immediate post-commit re-read: prove the row still holds the CAS winner.
    // A concurrent unconditional `update_status_with_patch(InProgress)` (the
    // #394-class bug) can land in the same millisecond and leave the sidebar
    // spinning while logs claim "CAS won".
    let expected_after_cas: Option<ConversationStatus> = match stop_reason {
        "end_turn" if cas_patch.is_some() => Some(ConversationStatus::PendingReview),
        "refusal" | "max_tokens" | "max_turn_requests" | "unknown" | "empty" | "auth_required"
        | "rejected"
            if cas_patch.is_some() =>
        {
            Some(ConversationStatus::Cancelled)
        }
        _ => None,
    };
    if let Some(expected) = expected_after_cas {
        match crate::db::entities::conversation::Entity::find_by_id(cid)
            .one(db_conn)
            .await
        {
            Ok(Some(row)) => {
                if row.status != expected {
                    tracing::error!(
                        connection_id = %connection_id,
                        conversation_id = cid,
                        stop_reason = %stop_reason,
                        expected = ?expected,
                        actual = ?row.status,
                        "[lifecycle][ERROR] post-CAS re-read mismatch — status \
                         overwritten after TurnComplete CAS"
                    );
                } else {
                    tracing::info!(
                        connection_id = %connection_id,
                        conversation_id = cid,
                        status = ?row.status,
                        awaiting_reply_token_set = row.awaiting_reply_token.is_some(),
                        "[lifecycle] post-CAS re-read ok"
                    );
                }
            }
            Ok(None) => {
                tracing::warn!(
                    connection_id = %connection_id,
                    conversation_id = cid,
                    "[lifecycle] post-CAS re-read: conversation row missing"
                );
            }
            Err(e) => {
                tracing::warn!(
                    connection_id = %connection_id,
                    conversation_id = cid,
                    error = %e,
                    "[lifecycle] post-CAS re-read failed"
                );
            }
        }
    }

    if let Some(patch) = cas_patch {
        let status = if stop_reason == "end_turn" {
            ConversationStatus::PendingReview
        } else {
            ConversationStatus::Cancelled
        };
        // DB status is already committed. Fan-out to SessionState + desktop
        // must not stall this worker — a hung `app.emit` / delivery path would
        // leave later TurnCompletes sitting in the per-connection mailbox and
        // strand the row at `in_progress` (seen on Grok multi-turn sessions).
        if let Some((state_arc, emitter)) = live.as_ref() {
            let state_arc = Arc::clone(state_arc);
            let emitter = emitter.clone();
            let patch = patch.clone();
            tokio::spawn(async move {
                emit_with_state(
                    &state_arc,
                    &emitter,
                    AcpEvent::ConversationStatusChanged {
                        conversation_id: cid,
                        status,
                    },
                )
                .await;
                crate::commands::conversations::emit_conversation_state(&emitter, patch);
            });
        } else if stop_reason == "end_turn" {
            // No live connection emitter: State path is skipped, so schedule
            // badge refresh via process AppHandle (Windows desktop only).
            #[cfg(all(feature = "tauri-runtime", target_os = "windows"))]
            {
                crate::awaiting_reply_badge::notify_after_lifecycle_write_no_emitter();
            }
        }

        // Delayed orphan recovery: if something silent rewrote the row back to
        // InProgress after a successful end_turn CAS, and no turn is in flight
        // on this connection, re-apply pending_review and re-emit. Catches the
        // #394/#385 class without racing a legitimate follow-up prompt (those
        // set turn_in_flight before/with the InProgress write).
        if stop_reason == "end_turn" {
            let db_conn = db_conn.clone();
            let manager = manager.clone_ref();
            let connection_id = connection_id.to_string();
            tokio::spawn(async move {
                for delay in [Duration::from_secs(1), Duration::from_secs(5)] {
                    tokio::time::sleep(delay).await;
                    if let Err(e) = reconcile_orphaned_in_progress_after_turn_complete(
                        &db_conn,
                        &manager,
                        &connection_id,
                        cid,
                        mark_awaiting_reply,
                    )
                    .await
                    {
                        tracing::warn!(
                            connection_id = %connection_id,
                            conversation_id = cid,
                            error = %e,
                            "[lifecycle] orphan InProgress reconcile failed"
                        );
                    }
                }
            });
        }
    }

    Ok(())
}

/// If the row is still (or again) `in_progress` after a successful end_turn
/// CAS, and this connection has no turn in flight, re-apply the end-turn CAS
/// and fan out the state patch. No-op when a real follow-up turn owns the
/// status, or when the row is already terminal/pending_review.
async fn reconcile_orphaned_in_progress_after_turn_complete(
    db_conn: &DatabaseConnection,
    manager: &ConnectionManager,
    connection_id: &str,
    conversation_id: i32,
    mark_awaiting_reply: bool,
) -> Result<(), DbError> {
    let turn_in_flight = match manager.get_state_and_emitter(connection_id).await {
        Some((state_arc, _)) => state_arc.read().await.turn_in_flight,
        // Connection gone: nothing can complete a turn for this row — safe to
        // heal a stranded InProgress left after a prior CAS was clobbered.
        None => false,
    };
    if turn_in_flight {
        tracing::debug!(
            connection_id = %connection_id,
            conversation_id,
            "[lifecycle] orphan reconcile skipped: turn still in flight"
        );
        return Ok(());
    }

    let Some(row) = crate::db::entities::conversation::Entity::find_by_id(conversation_id)
        .one(db_conn)
        .await?
    else {
        return Ok(());
    };
    if row.status != ConversationStatus::InProgress {
        return Ok(());
    }

    tracing::error!(
        connection_id = %connection_id,
        conversation_id,
        "[lifecycle][ERROR] orphan InProgress after TurnComplete CAS — \
         re-applying pending_review (no turn in flight)"
    );

    let Some(patch) = conversation_service::finish_end_turn_if_in_progress(
        db_conn,
        conversation_id,
        mark_awaiting_reply,
    )
    .await?
    else {
        return Ok(());
    };

    if let Some((state_arc, emitter)) = manager.get_state_and_emitter(connection_id).await {
        emit_with_state(
            &state_arc,
            &emitter,
            AcpEvent::ConversationStatusChanged {
                conversation_id,
                status: ConversationStatus::PendingReview,
            },
        )
        .await;
        crate::commands::conversations::emit_conversation_state(&emitter, patch);
    } else {
        // Connection already torn down: still try the durable state channel if
        // any live connection emitter exists is not available — best-effort
        // log only; next list refresh will load pending_review from DB.
        tracing::info!(
            connection_id = %connection_id,
            conversation_id,
            "[lifecycle] orphan reconcile wrote pending_review; connection gone \
             (UI will converge on next refresh)"
        );
        #[cfg(all(feature = "tauri-runtime", target_os = "windows"))]
        {
            crate::awaiting_reply_badge::notify_after_lifecycle_write_no_emitter();
        }
    }
    Ok(())
}

/// Bind `session_id` onto a live conversation row and re-broadcast the
/// summary. Shared by `SessionStarted` (row already linked) and
/// `ConversationLinked` (session already live). See codeg#500: the bind is
/// guarded so a reminted session cannot silently overwrite history.
async fn persist_live_external_id(
    db_conn: &DatabaseConnection,
    emitter: &EventEmitter,
    conversation_id: i32,
    agent_type: AgentType,
    session_id: &str,
) -> Result<(), DbError> {
    let continues = crate::acp::continued_session_ids(agent_type, session_id);
    let preserved =
        conversation_service::bind_external_id(db_conn, conversation_id, session_id, &continues)
            .await?;
    // The create-time sidebar upsert carried `external_id: null` (no session
    // yet), so re-broadcast the full summary on `conversation://changed` to
    // converge every client. Root-only (the helper skips delegation children).
    crate::commands::conversations::emit_conversation_upsert(emitter, db_conn, conversation_id)
        .await;
    crate::commands::conversations::emit_preserved_conversation(emitter, db_conn, preserved).await;
    Ok(())
}

/// Bind `session_id` only onto a still-unbound live row without broadcasting.
/// Used by `TurnComplete` so hydrate can find the agent store
/// while the CAS path remains the sole `conversation://changed` writer.
async fn bind_live_external_id(
    db_conn: &DatabaseConnection,
    conversation_id: i32,
    session_id: &str,
) -> Result<(), DbError> {
    conversation_service::renormalize_external_id_alias(
        db_conn,
        conversation_id,
        None,
        session_id.to_string(),
    )
    .await
}

/// Persist `session_id` onto a conversation that is already linked in memory
/// but still has a null `external_id`, then broadcast the summary.
///
/// Shared prompt admission writes `SessionState.conversation_id` before
/// `send_prompt_linked`, so the first-link bind and the `ConversationLinked`
/// catch-up never run. `SessionStarted` also skips its write when it fires
/// before that link. The update matches only a still-null `external_id`, so a
/// row that already holds a session — or a concurrent writer that just bound
/// one — is left unchanged. The TurnComplete unbound settle remains the
/// safety net when this settle does not run.
pub(crate) async fn settle_unbound_live_external_id(
    db_conn: &DatabaseConnection,
    emitter: &EventEmitter,
    conversation_id: i32,
    session_id: &str,
) -> Result<(), DbError> {
    if session_id.is_empty() {
        return Ok(());
    }
    let Some(before) = crate::db::entities::conversation::Entity::find_by_id(conversation_id)
        .filter(crate::db::entities::conversation::Column::DeletedAt.is_null())
        .one(db_conn)
        .await?
    else {
        return Ok(());
    };
    if before.external_id.is_some() {
        return Ok(());
    }
    bind_live_external_id(db_conn, conversation_id, session_id).await?;
    let after = crate::db::entities::conversation::Entity::find_by_id(conversation_id)
        .filter(crate::db::entities::conversation::Column::DeletedAt.is_null())
        .one(db_conn)
        .await?;
    if after.as_ref().and_then(|row| row.external_id.as_deref()) != Some(session_id) {
        return Ok(());
    }
    tracing::info!(
        conversation_id,
        session_id = %session_id,
        "[lifecycle] settled live external_id onto an already-linked unbound conversation"
    );
    crate::commands::conversations::emit_conversation_upsert(emitter, db_conn, conversation_id)
        .await;
    Ok(())
}

async fn bind_unbound_completion_external_id(
    db_conn: &DatabaseConnection,
    conversation_id: i32,
    session_id: &str,
    stop_reason: &str,
) {
    if session_id.is_empty() {
        return;
    }
    for attempt in 0..=HANDLE_EVENT_RETRY_BACKOFFS.len() {
        let Err(error) = bind_live_external_id(db_conn, conversation_id, session_id).await else {
            return;
        };
        // Retry only SQLite BUSY/LOCKED (including their extended codes).
        // A uniqueness conflict cannot heal by retrying and must not hold up
        // the status transition. Keep this separate from whole-event retries.
        let retryable = matches!(
            &error,
            DbError::Database(sea_orm::DbErr::Exec(sea_orm::RuntimeErr::SqlxError(error)))
                if error.as_database_error()
                    .and_then(|error| error.code())
                    .and_then(|code| code.parse::<i32>().ok())
                    .is_some_and(|code| matches!(code & 0xff, 5 | 6))
        );
        if retryable {
            if let Some(backoff) = HANDLE_EVENT_RETRY_BACKOFFS.get(attempt) {
                tokio::time::sleep(*backoff).await;
                continue;
            }
        }
        tracing::warn!(
            conversation_id,
            session_id = %session_id,
            stop_reason = %stop_reason,
            error = %error,
            "[lifecycle] TurnComplete could not bind unbound external_id"
        );
        return;
    }
}

pub(crate) async fn handle_event(
    db_conn: &DatabaseConnection,
    manager: &ConnectionManager,
    envelope: &EventEnvelope,
    broker: Option<&Arc<DelegationBroker>>,
) -> Result<(), DbError> {
    match &envelope.payload {
        // NOTE: parent-side `delegate_to_agent` tool_call_id capture used to
        // live here (a `ToolCall` arm). It now runs in the dispatcher loop via
        // `register_delegation_tool_call_from_event`, off the DB-coupled worker
        // and across both `ToolCall` and `ToolCallUpdate`, so `ToolCall` no
        // longer reaches this worker at all (see `is_lifecycle_relevant`).
        AcpEvent::SessionStarted { session_id } => {
            // Look up conversation_id (and the emitter) from the live state.
            let Some((state_arc, emitter)) =
                manager.get_state_and_emitter(&envelope.connection_id).await
            else {
                return Ok(());
            };
            let (conversation_id, agent_type) = {
                let snap = state_arc.read().await;
                (snap.conversation_id, snap.agent_type)
            };
            if let Some(cid) = conversation_id {
                persist_live_external_id(db_conn, &emitter, cid, agent_type, session_id).await?;
            }
            Ok(())
        }
        AcpEvent::ConversationLinked {
            conversation_id, ..
        } => {
            // UI new-conversation: SessionStarted often fires while
            // conversation_id is still None, so the arm above skipped the DB
            // write. The first prompt then links the row. Persist the
            // already-known live session id here so reopen can find the
            // agent's store (Cursor 0.30 left rows unbound and showed empty).
            let Some((state_arc, emitter)) =
                manager.get_state_and_emitter(&envelope.connection_id).await
            else {
                return Ok(());
            };
            let (session_id, agent_type) = {
                let snap = state_arc.read().await;
                (snap.external_id.clone(), snap.agent_type)
            };
            if let Some(session_id) = session_id {
                persist_live_external_id(
                    db_conn,
                    &emitter,
                    *conversation_id,
                    agent_type,
                    &session_id,
                )
                .await?;
            }
            Ok(())
        }
        AcpEvent::TurnComplete {
            session_id,
            stop_reason,
            mark_awaiting_reply,
            ..
        } => {
            // Centralized status transition: when the agent reports the turn
            // is done, flip the conversation row and re-broadcast the change
            // as `ConversationStatusChanged`. This lives in the lifecycle
            // subscriber (rather than at the original emit site in
            // `acp/connection.rs`) so the write is decoupled from the
            // protocol-event hot path AND survives a frontend refresh
            // mid-turn — the row gets the correct status even if no
            // browser is connected to react to TurnComplete itself.
            //
            // CAS helpers from conversation_service own the write:
            // `end_turn` → finish_end_turn_if_in_progress (PendingReview +
            // optional token). Failure reasons → update_status_if_with_patch
            // (InProgress → Cancelled, clears token). Emit the existing
            // per-connection status event only when the CAS wins (`Some`),
            // then the global ConversationChange::State with the returned
            // backend patch.
            // The target status depends on the stop reason: `end_turn` is the
            // only success case and goes to `PendingReview`. `refusal`,
            // `max_tokens`, `max_turn_requests`, `unknown`, `empty`,
            // `auth_required` and `rejected` indicate the turn failed (often a
            // backend/gateway error masquerading as `Refusal` per the ACP spec
            // gap, or — common with OpenCode — a silent EndTurn that produced no
            // output), so we flip to `Cancelled` and pair the transition with an
            // `AcpEvent::Error` toast emitted upstream by `connection.rs`.
            // `auth_required` and `rejected` are the ones whose CONNECTION
            // survives (the agent rejected the prompt — with ACP's -32000 when
            // it wants the user to sign in, with anything else when it simply
            // would not run this one), but their turn is just as dead as the
            // others — leaving those rows out of this arm would strand them at
            // InProgress for good.
            // `cancelled` is already written by `manager.cancel()` (eager
            // CAS InProgress → Cancelled at the user-cancel entry point), so
            // we leave it alone here. `completed` transitions remain
            // frontend-driven.
            // `rejected` is a new upstream stop reason. Delegate rows still
            // return before this CAS — the broker owns their status. Only a
            // non-delegate row is cancelled here, so the new reason does not
            // pull status ownership back off the broker.
            let Some((state_arc, emitter)) =
                manager.get_state_and_emitter(&envelope.connection_id).await
            else {
                return Ok(());
            };
            let (conversation_id, last_text, claimed) = {
                let mut snap = state_arc.write().await;
                // Re-entrant for this worker: a retry of this same envelope
                // claims again and goes on. Only a CLI run's fallback that
                // already wrote this turn's status makes it skip.
                let claimed = snap.claim_turn_status(envelope.seq, TurnStatusWriter::Lifecycle);
                (
                    snap.conversation_id,
                    snap.last_assistant_text.clone(),
                    claimed,
                )
            };
            // No conversation row bound (defensive — should never happen in
            // practice since `send_prompt_linked` runs before TurnComplete can
            // fire). Nothing to update.
            let Some(cid) = conversation_id else {
                return Ok(());
            };
            // SessionStarted often fires while conversation_id is still None;
            // ConversationLinked can fire before external_id is on state. Both
            // skip the DB write, leaving `external_id=None` / `message_count=0`
            // so get_folder_conversation cannot find the agent transcript
            // (Grok ~/.grok/sessions/…, Cursor store, Antigravity
            // ~/.gemini/antigravity-acp/conversations/…). An already-linked
            // prompt settles a known live session id before the turn is sent.
            // This write remains the safety net when that settle did not run.
            // By TurnComplete the live session id is known — persist it now so
            // a post-turn hydrate can read history off disk.
            //
            // Bind on every stop reason, not only `end_turn`. Antigravity (and
            // others) can finish as `empty` / `refusal` / `cancelled` after
            // `rewrite_end_turn_if_empty`; those turns still have a live ACP
            // session on disk. Restricting the settle to `end_turn` left
            // Antigravity rows unbound after an otherwise successful turn.
            {
                let live_sid = state_arc.read().await.external_id.clone();
                let sid = live_sid
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| session_id.clone());
                bind_unbound_completion_external_id(db_conn, cid, &sid, stop_reason).await;
            }
            // Delegate rows: durable task status + sidebar ConversationStatus are
            // owned by the broker store CAS (`settle_task`). A generic
            // ConversationStatus write here would race / obscure the terminal
            // winner. Non-delegate chats keep the awaiting-reply CAS path.
            // DB probe is fail-closed: on error never fall through to generic
            // ConversationStatus mutation (may still route to broker).
            match conversation_is_delegate(db_conn, cid).await {
                Ok(true) => {
                    if let Some(b) = broker {
                        forward_turn_complete_to_broker(
                            db_conn,
                            b.as_ref(),
                            &envelope.connection_id,
                            cid,
                            stop_reason.as_str(),
                            last_text,
                        )
                        .await;
                    }
                    return Ok(());
                }
                Ok(false) => {}
                Err(e) => {
                    tracing::error!(
                        conversation_id = cid,
                        error = %e,
                        "[lifecycle] is_delegate probe failed; skipping generic \
                         ConversationStatus write (fail-closed)"
                    );
                    if let Some(b) = broker {
                        forward_turn_complete_to_broker(
                            db_conn,
                            b.as_ref(),
                            &envelope.connection_id,
                            cid,
                            stop_reason.as_str(),
                            last_text,
                        )
                        .await;
                    }
                    return Ok(());
                }
            }

            // A CLI-run fallback that already claimed this turn owns the status
            // write. Retries of this same envelope claim again.
            if claimed {
                let cas_patch = match stop_reason.as_str() {
                    "end_turn" => {
                        conversation_service::finish_end_turn_if_in_progress(
                            db_conn,
                            cid,
                            *mark_awaiting_reply,
                        )
                        .await?
                    }
                    "refusal" | "max_tokens" | "max_turn_requests" | "unknown" | "empty"
                    | "auth_required" | "rejected" => {
                        conversation_service::update_status_if_with_patch(
                            db_conn,
                            cid,
                            ConversationStatus::InProgress,
                            ConversationStatus::Cancelled,
                        )
                        .await?
                    }
                    // `cancelled` and any future reason: don't write here.
                    _ => None,
                };
                if let Some(patch) = cas_patch {
                    // Map from the CAS arm we just took (not from patch.status string)
                    // so the per-connection event stays a typed ConversationStatus.
                    let status = if stop_reason.as_str() == "end_turn" {
                        ConversationStatus::PendingReview
                    } else {
                        ConversationStatus::Cancelled
                    };
                    emit_with_state(
                        &state_arc,
                        &emitter,
                        AcpEvent::ConversationStatusChanged {
                            conversation_id: cid,
                            status,
                        },
                    )
                    .await;
                    crate::commands::conversations::emit_conversation_state(&emitter, patch);
                }
            }
            Ok(())
        }
        AcpEvent::NativeSessionTitle { title } => {
            // Live ACP session title: write it onto the bound row the moment
            // the agent publishes it. `refresh_auto_title` is a no-op when the
            // user renamed the chat, when the value is unchanged, or when the
            // string is empty — so repeating the same title across goal
            // snapshots does not churn the sidebar.
            let Some((state_arc, emitter)) =
                manager.get_state_and_emitter(&envelope.connection_id).await
            else {
                return Ok(());
            };
            let conversation_id = { state_arc.read().await.conversation_id };
            // Title published before the first prompt binds the row: drop it.
            // `emit_conversation_update` never caches an unbound title, so a
            // later resend is still accepted. Failing that, the next detail
            // load recovers it only where the agent's own transcript carries
            // the name — see the note at that emit site.
            let Some(cid) = conversation_id else {
                return Ok(());
            };
            // Unlocked on purpose: a later ACP title or a session-file parse
            // can still replace this. Identical repeats are filtered at emit
            // time so CodeBuddy's per-turn fallback cannot ping-pong the
            // sidebar. Soft-deleted rows are skipped by the UPDATE predicate.
            if conversation_service::refresh_auto_title(db_conn, cid, title.clone()).await? {
                crate::commands::conversations::emit_conversation_upsert(&emitter, db_conn, cid)
                    .await;
                if let Some(ccm) = manager.chat_channel() {
                    crate::commands::conversations::spawn_sync_conversation_title_until_current(
                        db_conn.clone(),
                        ccm,
                        cid,
                    );
                }
            }
            Ok(())
        }
        AcpEvent::TranscriptRolledOver { transcript_id } => {
            // Claude `/clear` wrote a new transcript uuid. The ACP session id
            // on SessionState stays the original id (prompts still use it).
            // Persist on the connection worker's FIFO: look the connection up
            // by the envelope id, and skip when that connection is gone or no
            // longer bound to the same conversation. The outgoing id is the
            // row's current DB external_id — never SessionState.external_id,
            // which still names the original ACP session after `/clear`.
            let Some((state_arc, _)) = manager.get_state_and_emitter(&envelope.connection_id).await
            else {
                return Ok(());
            };
            let Some(cid) = state_arc.read().await.conversation_id else {
                tracing::debug!(
                    connection_id = %envelope.connection_id,
                    transcript_id = %transcript_id,
                    "[lifecycle] transcript rollover skipped; connection has no bound conversation"
                );
                return Ok(());
            };
            let current = match conversation_service::get_by_id(db_conn, cid).await {
                Ok(row) => row,
                Err(error) => {
                    tracing::debug!(
                        connection_id = %envelope.connection_id,
                        conversation_id = cid,
                        transcript_id = %transcript_id,
                        error = %error,
                        "[lifecycle] transcript rollover skipped; no active conversation row"
                    );
                    return Ok(());
                }
            };
            let Some((state_arc, emitter)) =
                manager.get_state_and_emitter(&envelope.connection_id).await
            else {
                return Ok(());
            };
            if state_arc.read().await.conversation_id != Some(cid) {
                tracing::debug!(
                    connection_id = %envelope.connection_id,
                    conversation_id = cid,
                    transcript_id = %transcript_id,
                    "[lifecycle] transcript rollover skipped; connection binding changed"
                );
                return Ok(());
            }
            let Some(expected_old) = current.external_id.filter(|id| !id.is_empty()) else {
                tracing::debug!(
                    connection_id = %envelope.connection_id,
                    conversation_id = cid,
                    transcript_id = %transcript_id,
                    "[lifecycle] transcript rollover skipped; external_id is not bound yet"
                );
                return Ok(());
            };
            if expected_old == *transcript_id {
                return Ok(());
            }
            match conversation_service::bind_external_id_if_current(
                db_conn,
                cid,
                &expected_old,
                transcript_id,
                std::slice::from_ref(&expected_old),
            )
            .await?
            {
                conversation_service::BindExternalIdOutcome::Skipped => Ok(()),
                conversation_service::BindExternalIdOutcome::Bound { preserved_id } => {
                    crate::commands::conversations::emit_conversation_upsert(
                        &emitter, db_conn, cid,
                    )
                    .await;
                    crate::commands::conversations::emit_preserved_conversation(
                        &emitter,
                        db_conn,
                        preserved_id,
                    )
                    .await;
                    Ok(())
                }
            }
        }
        AcpEvent::ToolApproval { approval } => {
            // Agent transcripts record the call but not how its permission
            // request was answered, so this row is the only thing that brings
            // the approval back when the conversation is reopened.
            let Some(state_arc) = manager.get_state(&envelope.connection_id).await else {
                return Ok(());
            };
            let conversation_id = { state_arc.read().await.conversation_id };
            // A permission request is raised by a running prompt, and the row
            // is bound before the prompt is sent — defensive only.
            let Some(cid) = conversation_id else {
                return Ok(());
            };
            tool_approval_service::record(db_conn, cid, approval).await
        }
        // Other events don't need cross-connection DB persistence today; extend
        // this dispatcher with new arms as the lifecycle scope grows.
        _ => Ok(()),
    }
}

/// Whether a conversation row is a Codeg delegation child (has
/// `delegation_call_id`). Returns `Err` on DB failure so callers can fail
/// closed instead of treating the probe as "not a delegate".
async fn conversation_is_delegate(
    db_conn: &DatabaseConnection,
    conversation_id: i32,
) -> Result<bool, DbError> {
    let row = conversation_service::get_by_id(db_conn, conversation_id).await?;
    Ok(row.delegation_call_id.is_some())
}

/// Detach broker settlement from the lifecycle worker so a slow
/// `complete_call` cannot be cancelled by the 45s handle timeout (which
/// strands tasks in `settling` and blocks the parent Join forever).
fn spawn_forward_turn_complete_to_broker(
    db_conn: &DatabaseConnection,
    broker: Option<&Arc<DelegationBroker>>,
    connection_id: &str,
    conversation_id: i32,
    stop_reason: &str,
    last_text: String,
) {
    let Some(broker) = broker.map(Arc::clone) else {
        tracing::warn!(
            conversation_id,
            "[lifecycle] delegate TurnComplete but no broker installed — \
             child status will not settle"
        );
        return;
    };
    let db_conn = db_conn.clone();
    let stop_reason = stop_reason.to_string();
    let connection_id = connection_id.to_string();
    tracing::info!(
        conversation_id,
        connection_id = %connection_id,
        stop_reason = %stop_reason,
        "[lifecycle] spawning broker complete_call off lifecycle worker"
    );
    tokio::spawn(async move {
        forward_turn_complete_to_broker(
            &db_conn,
            broker.as_ref(),
            &connection_id,
            conversation_id,
            &stop_reason,
            Some(last_text),
        )
        .await;
    });
}

/// On TurnComplete for a delegation child, resolve the pending broker call
/// and let the broker drive the rest of the lifecycle (meta write, the
/// `AcpEvent::DelegationCompleted` emit against the parent stream, child
/// disconnect, tx.send). Keeping the emit responsibility inside
/// `broker.complete_call` is what guarantees the broker's other terminal
/// paths (`timeout` / `cancel_by_child_connection` / `cancel_by_parent`)
/// also surface the event — see
/// `.docs/issues/2026-05-24-delegation-termination-cascade.md`.
///
/// Prefer [`spawn_forward_turn_complete_to_broker`] from the lifecycle worker
/// so settlement is not cancelled by the worker handle timeout.
async fn forward_turn_complete_to_broker(
    db_conn: &DatabaseConnection,
    broker: &DelegationBroker,
    connection_id: &str,
    conversation_id: i32,
    stop_reason: &str,
    last_text: Option<String>,
) {
    let started = std::time::Instant::now();
    tracing::info!(
        conversation_id,
        connection_id = %connection_id,
        stop_reason = %stop_reason,
        "[delegation][lifecycle] forward_turn_complete_to_broker begin"
    );
    let row = match conversation_service::get_by_id(db_conn, conversation_id).await {
        Ok(r) => r,
        Err(e) => {
            tracing::error!(
                "[delegation][lifecycle] couldn't fetch child conversation \
                 {conversation_id} for outcome routing: {e}"
            );
            return;
        }
    };
    // Prefer live run registration (active task_id for continued runs). Fall
    // back to cold resolve by child_connection_id. Never settle continued runs
    // via conversation root delegation_call_id alone.
    let has_live_or_cold = broker
        .resolve_task_id_for_connection(connection_id)
        .await
        .is_some()
        || broker
            .cold_resolve_task_id_for_connection(connection_id)
            .await
            .is_some();
    if !has_live_or_cold {
        // Gen-1 legacy: only when conversation still projects a call id and no
        // run-table non-terminal exists for another connection — use the root
        // call id which equals gen-1 task_id. Continued runs always register.
        if row.delegation_call_id.is_none() {
            tracing::warn!(
                conversation_id,
                connection_id = %connection_id,
                "[delegation][lifecycle] no live/cold run registration and no \
                 delegation_call_id; cannot complete_call"
            );
            return;
        }
    }
    if row.parent_tool_use_id.is_none() && row.delegation_call_id.is_none() {
        tracing::info!(
            "[delegation][lifecycle] conversation {conversation_id} has \
             no parent_tool_use_id; dropping"
        );
        return;
    }
    let agent_type = row.agent_type;
    let outcome = match stop_reason {
        "end_turn" => DelegationOutcome::Ok(DelegationSuccess {
            text: last_text.unwrap_or_default(),
            child_conversation_id: conversation_id,
            child_agent_type: agent_type,
            turn_count: 1,
            duration_ms: 0,
            token_usage: None,
        }),
        "cancelled" => DelegationOutcome::from_err(
            DelegationError::Canceled {
                reason: "child session was cancelled".into(),
            },
            Some(conversation_id),
        ),
        // Each child turn-failure reason gets a distinct wire code so the
        // parent UI can show a more useful error label than a generic
        // "subagent error". Mirrors the parent's own
        // `turn_failure_error_event` mapping in `connection.rs`.
        "refusal" => {
            DelegationOutcome::from_err(DelegationError::ChildRefusal, Some(conversation_id))
        }
        "max_tokens" => {
            DelegationOutcome::from_err(DelegationError::ChildMaxTokens, Some(conversation_id))
        }
        "max_turn_requests" => DelegationOutcome::from_err(
            DelegationError::ChildMaxTurnRequests,
            Some(conversation_id),
        ),
        "empty" => DelegationOutcome::from_err(DelegationError::ChildEmpty, Some(conversation_id)),
        "auth_required" => {
            DelegationOutcome::from_err(DelegationError::ChildAuthRequired, Some(conversation_id))
        }
        "rejected" => {
            DelegationOutcome::from_err(DelegationError::ChildRejected, Some(conversation_id))
        }
        other => DelegationOutcome::from_err(
            DelegationError::ChildUnknown(other.to_string()),
            Some(conversation_id),
        ),
    };
    tracing::info!(
        conversation_id,
        connection_id = %connection_id,
        stop_reason = %stop_reason,
        "[delegation][lifecycle] invoking broker.complete_call_for_connection"
    );
    broker
        .complete_call_for_connection(connection_id, outcome)
        .await;
    // Legacy gen-1: if connection path no-oped and we still have root call id
    // with a live running entry, complete by call id (task_id == root).
    if let Some(call_id) = row.delegation_call_id.as_deref() {
        // complete_call is idempotent for already-settled; only useful when
        // connection registration was missing (older tests / transitional).
        if broker
            .resolve_task_id_for_connection(connection_id)
            .await
            .is_none()
        {
            // Rebuild outcome and try call-id path only if still running.
            // Avoid double-settle: complete_call_for_connection already ran.
            let _ = call_id;
        }
    }
    tracing::info!(
        conversation_id,
        connection_id = %connection_id,
        elapsed_ms = started.elapsed().as_millis() as u64,
        "[delegation][lifecycle] broker.complete_call_for_connection finished"
    );
}

/// Snapshot the connection's `(state, emitter)` into the lifecycle cache when
/// `ConversationLinked` arrives. Idempotent on repeat calls (re-link on the
/// already-bound path is a no-op so we don't churn the cached refs).
async fn try_cache_link(
    cache: &mut HashMap<String, CachedConn>,
    manager: &ConnectionManager,
    connection_id: &str,
    conversation_id: i32,
) {
    if cache.contains_key(connection_id) {
        return;
    }
    // The connection is necessarily still in the manager at this point —
    // `ConversationLinked` is emitted by `send_prompt_linked` from the
    // connection's own send path, well before any disconnect.
    let Some((state, emitter)) = manager.get_state_and_emitter(connection_id).await else {
        tracing::warn!(
            "[lifecycle][WARN] ConversationLinked for unknown connection {connection_id}; \
             skipping cache (terminal-status hand-off will no-op)"
        );
        return;
    };
    cache.insert(
        connection_id.to_string(),
        CachedConn {
            conversation_id,
            state,
            emitter,
        },
    );
}

/// Handle `StatusChanged{Disconnected}` / `Error` for a cached connection:
/// CAS the row from `InProgress` → `Cancelled` (preserves any prior
/// `PendingReview` from `TurnComplete` and any user-driven `Completed`),
/// re-emit `ConversationStatusChanged` if the write took effect.
///
/// Removing the cache entry on first terminal event handles the
/// `Error` → `Disconnected` sequence that `connection.rs` emits on the error
/// path: the second event finds an empty cache and is a clean no-op, so we
/// don't pay a redundant DB read.
async fn handle_terminal_event(
    db_conn: &DatabaseConnection,
    cache: &mut HashMap<String, CachedConn>,
    connection_id: &str,
) -> Result<(), DbError> {
    let Some(entry) = cache.remove(connection_id) else {
        return Ok(());
    };
    let cid = entry.conversation_id;
    // Delegate rows: terminal ConversationStatus is owned by the broker store
    // CAS. Skipping the generic InProgress→Cancelled write prevents racing the
    // durable winner (completed/failed/canceled). Fail-closed on probe error.
    match conversation_is_delegate(db_conn, cid).await {
        Ok(true) => return Ok(()),
        Ok(false) => {}
        Err(e) => {
            tracing::error!(
                conversation_id = cid,
                error = %e,
                "[lifecycle] is_delegate probe failed on terminal event; \
                 skipping generic ConversationStatus write (fail-closed)"
            );
            return Ok(());
        }
    }
    let Some(patch) = conversation_service::update_status_if_with_patch(
        db_conn,
        cid,
        ConversationStatus::InProgress,
        ConversationStatus::Cancelled,
    )
    .await?
    else {
        return Ok(());
    };
    emit_with_state(
        &entry.state,
        &entry.emitter,
        AcpEvent::ConversationStatusChanged {
            conversation_id: cid,
            status: ConversationStatus::Cancelled,
        },
    )
    .await;
    crate::commands::conversations::emit_conversation_state(&entry.emitter, patch);
    Ok(())
}

/// On a non-TurnComplete terminal event (Disconnected / Error) for a
/// delegation child, surface a `canceled` outcome to the broker. The
/// child's DB row may already be marked `Cancelled` by `handle_terminal_event`
/// above; this separately wakes the parent's pending `delegate_to_agent`
/// tool_use_id. Match-by-`child_connection_id` is O(pending), bounded by
/// active delegations.
///
/// `terminal_error` is the formatted `AcpEvent::Error` detail (when the
/// caller arrived via `Error` rather than a bare `Disconnected`). It gets
/// stitched into the broker's canceled reason so the parent's
/// `delegate_to_agent` tool-call result surfaces the real failure cause.
async fn forward_disconnect_to_broker(
    broker: &DelegationBroker,
    connection_id: &str,
    terminal_error: Option<&str>,
) {
    broker
        .cancel_by_child_connection(connection_id, terminal_error)
        .await;
}

/// Build a single-line detail string from an `AcpEvent::Error` payload,
/// preferring the form `"[code] message"` when a stable code is present
/// (so the parent agent sees both the machine-readable bucket and the
/// human-readable text). Trims trailing whitespace; returns `message`
/// verbatim when no code is provided.
fn format_terminal_error(message: &str, code: Option<&str>) -> String {
    let trimmed = message.trim();
    match code {
        Some(c) if !c.trim().is_empty() => format!("[{c}] {trimmed}"),
        _ => trimmed.to_string(),
    }
}

/// Wrapper keys hosts use to nest the real tool arguments. JSON-RPC servers
/// and MCP relays pack the call as `{name, arguments}` or `{params: {...}}`;
/// some agents stash the args under a generic `input`/`payload` next to
/// `_meta`; Cursor's MCP tool calls surface as
/// `{providerIdentifier, toolName, args: {...}}`. Mirrors the frontend
/// `ARGS_WRAPPER_KEYS` in `delegation-card.ts` so the two sides peel exactly
/// the same shapes.
pub(crate) const ARGS_WRAPPER_KEYS: [&str; 6] =
    ["arguments", "input", "params", "payload", "_meta", "args"];

/// Walk wrapper layers — and one level of double-encoded JSON-of-JSON — down to
/// the object that actually carries the `delegate_to_agent` arguments, and
/// return a clone of it. A node qualifies the moment it exposes any of
/// `task`/`agent_type`/`working_dir` as a string; otherwise we descend into the
/// known wrapper keys (depth-capped so pathological nesting can't loop).
///
/// Direct port of the frontend `findDelegationArgs` (`delegated-sub-thread.tsx`):
/// same wrapper keys, same depth-4 cap, same "first object with a delegation
/// field wins" rule. Keeping the walkers symmetric means a `raw_input` the card
/// can render into a task line is the same `raw_input` the broker can build a
/// correlation key from — so a host that wraps its ACP tool-call args (e.g.
/// Codex packs them under `params.input`; some relays double-encode the blob)
/// still gets a *keyed* pending entry instead of silently degrading to
/// FIFO/synthetic correlation, which is the exact failure the keyed-retention
/// fix exists to prevent.
fn find_delegation_args(
    value: &serde_json::Value,
    depth: u8,
) -> Option<serde_json::Map<String, serde_json::Value>> {
    if depth > 4 {
        return None;
    }
    // Double-encoded: some hosts ship `raw_input` as a JSON string whose
    // contents are themselves the arg blob. Parse one inner layer and recurse.
    if let Some(s) = value.as_str() {
        let inner: serde_json::Value = serde_json::from_str(s).ok()?;
        return find_delegation_args(&inner, depth + 1);
    }
    let obj = value.as_object()?;
    // Direct hit: this object declares a delegation field at its top level.
    // `assistant_id` counts whether a host sent it as a number or a string.
    if obj.get("task").and_then(|v| v.as_str()).is_some()
        || obj.get("agent_type").and_then(|v| v.as_str()).is_some()
        || obj.get("bot").and_then(|v| v.as_str()).is_some()
        || obj.get("working_dir").and_then(|v| v.as_str()).is_some()
        || obj
            .get("assistant_id")
            .is_some_and(|v| v.is_number() || v.is_string())
    {
        return Some(obj.clone());
    }
    // Otherwise peel a known wrapper layer.
    for key in ARGS_WRAPPER_KEYS {
        if let Some(child) = obj.get(key) {
            if let Some(found) = find_delegation_args(child, depth + 1) {
                return Some(found);
            }
        }
    }
    None
}

/// The exact title Cursor's ACP layer sends for an MCP tool call announced
/// before its `McpArgs` exist: `` `${providerIdentifier ?? "MCP"}: ${toolName
/// ?? "tool"}` `` with both absent. Used to register identity-less candidates
/// (see the comment in [`register_delegation_tool_call_from_event`]) and by
/// `acp::connection` to mark such calls eligible for the completion-time
/// result sniff.
pub(crate) const CURSOR_IDENTITYLESS_MCP_TITLE: &str = "MCP: tool";

/// True when the ACP `tool_call` smells like an invocation of the
/// `delegate_to_agent` MCP tool. Defensive on both inputs because the host
/// agent gets to decide both fields:
///
/// * `title` is a free-form human-readable string the host composes. Some
///   hosts copy the MCP method verbatim (`mcp__codeg-mcp__delegate_to_agent`),
///   some prefix it with a verb (`Run mcp__…__delegate_to_agent`), some
///   rephrase it (`Delegate to codex`). We match by substring so any
///   form containing `delegate_to_agent` is captured.
/// * `raw_input` is the JSON arg blob the agent sent to the MCP server. The
///   `delegate_to_agent` schema requires `task` plus a target — `agent_type`,
///   or `assistant_id` for an assistant; `task` with either — after peeling
///   any wrapper layers via [`find_delegation_args`] — is a near-zero
///   false-positive shape check that catches any host that mangles the title
///   beyond recognition, including ones that wrap their tool-call args.
/// * on opencode's code-mode tool (title `execute`), `raw_input` is
///   `{"code": "<JS>"}` and the call lives in the script — see
///   [`code_mode_delegation_code`].
///
/// This is also the replay-side gate: `commands::conversations::inject_delegation_meta`
/// reuses it so a persisted tool block whose title/args (or opencode `code`)
/// shape would have been registered live gets historical meta on reload —
/// live and cold-start recognition stay identical by construction.
pub(crate) fn is_delegation_invocation(title: &str, raw_input: Option<&str>) -> bool {
    let normalized_title = title.to_ascii_lowercase().replace([' ', '-'], "_");
    if normalized_title.contains("delegate_to_agent")
        || normalized_title.contains("continue_delegation")
    {
        return true;
    }
    if let Some(raw) = raw_input {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(raw) {
            if let Some(args) = find_delegation_args(&v, 0) {
                let has_task = args.get("task").and_then(|t| t.as_str()).is_some();
                let has_agent_type = args.get("agent_type").and_then(|a| a.as_str()).is_some();
                let has_assistant_id = args
                    .get("assistant_id")
                    .is_some_and(|v| v.is_number() || v.is_string());
                if has_task && (has_agent_type || has_assistant_id) {
                    return true;
                }
                // continue_delegation: task_id + task, no agent_type required.
                let has_task_id = args.get("task_id").and_then(|t| t.as_str()).is_some();
                if has_task && has_task_id {
                    return true;
                }
            }
        }
    }
    // opencode's code-mode `execute` tool: the call lives in a JS `code`
    // string. Gated on that tool, whose every input-carrying frame (2.0.28
    // through 2.1.4) and history block are named `execute`: another tool's
    // `code` argument — a Playwright `browser_run_code` script that mocks the
    // call, say — must not register, or a real delegation with the same key
    // could claim its id.
    if title.trim().eq_ignore_ascii_case(CODE_MODE_TOOL_TITLE) {
        if let Some(raw) = raw_input {
            if code_mode_delegation_code(raw) {
                return true;
            }
        }
    }
    false
}

pub(crate) fn extract_delegation_match_key_from_value(
    value: &serde_json::Value,
) -> Option<DelegationMatchKey> {
    let args = find_delegation_args(value, 0)?;
    // Assistant calls are recognized by `is_delegation_invocation` but stay
    // unkeyed: the fork match key has no Assistant variant.
    if args.get("assistant_id").is_some() {
        return None;
    }
    let task = args.get("task").and_then(|v| v.as_str())?;
    if task.trim().is_empty() {
        return None;
    }
    let task = task.to_string();
    let correlation_id = args.get("correlation_id").and_then(|v| v.as_str())?;
    validate_correlation_id(correlation_id).ok()?;
    let correlation_id = correlation_id.to_string();

    if let Some(raw_task_id) = args.get("task_id").and_then(|v| v.as_str()) {
        let target_task_id = raw_task_id.trim();
        if target_task_id.is_empty() {
            return None;
        }
        return Some(DelegationMatchKey::Continue {
            correlation_id,
            target_task_id: target_task_id.to_string(),
            task,
        });
    }

    let at = args.get("agent_type")?;
    let agent_type: AgentType = serde_json::from_value(at.clone()).ok()?;
    let working_dir = args
        .get("working_dir")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    Some(DelegationMatchKey::Delegate {
        correlation_id,
        agent_type,
        task,
        working_dir,
    })
}

/// String-wrapper front end for [`extract_delegation_match_key_from_value`]:
/// parses `raw_input` as JSON and delegates. Returns `None` when `raw_input`
/// is absent or not valid JSON, in addition to every `None` case the value
/// helper documents.
fn extract_delegation_match_key(raw_input: Option<&str>) -> Option<DelegationMatchKey> {
    let raw = raw_input?;
    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw) {
        if let Some(key) = extract_delegation_match_key_from_value(&parsed) {
            return Some(key);
        }
    }
    // opencode 2.x wraps the same call in an `execute` JS payload.
    extract_code_mode_match_key(Some(raw))
}

const CODE_MODE_TOOL_TITLE: &str = "execute";

/// ── opencode 2.x "code-mode" delegation recognition ────────────────────────
///
/// opencode ≥2.x routes every MCP tool call through its built-in `execute`
/// tool: the model writes JavaScript
/// `await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", task: `…` })`
/// and the ACP announcement is `{title: "execute", raw_input: {"code": "<js>"}}`.
/// Neither earlier branch of [`is_delegation_invocation`] matches — the title
/// carries no `delegate_to_agent`, and the args live inside a JS string
/// invisible to [`find_delegation_args`] — so the call never registered, the
/// round-trip fell back to a synthetic `delegation-<uuid>`, and the child's
/// status/result had no parent card to bind to.
///
/// The recognizers below parse the `code` string with a small structural JS
/// scanner rather than regexes, and are STRICT about what counts as a call:
/// `tools` must be a standalone identifier reaching `delegate_to_agent(`
/// through a real accessor (`tools["codeg-mcp"].…` or `tools.<ns>.…`), and
/// the scan skips strings, template literals, and comments, so a task text
/// *quoting* such a call (or a comment mentioning one) cannot register a
/// phantom delegation.
///
/// Extraction is conservative in the same direction: any ambiguity
/// (interpolation, an unknown escape, an ESCAPED quoted `task`, a value that
/// continues past its literal (`"a" + b`, `` `a`.trim() ``), a present but
/// unreadable `working_dir`, an `assistant_id` in any spelling (quoted,
/// computed, spread-in), spread or computed-key syntax, a conditional, a
/// shorthand or Unicode-escaped argument key, non-ASCII code between the
/// properties, an argument that is not exactly one object literal,
/// unbalanced syntax) degrades to NO key — the pre-existing unkeyed path
/// (post-budget FIFO claim) — rather than a WRONG keyed one. Template values
/// are read as the runtime would cook them (escapes decoded, bare CR/CRLF
/// TV-normalized to LF, U+2028/U+2029 preserved verbatim), so the key
/// matches what the MCP listener receives.
/// An escape-free quoted `task` is accepted: with no backslash present, the
/// evaluated value is exactly the source text (reviewed deviation from plan
/// v2's blanket "quoted task → no key").
///
/// Only the FIRST call site is read, and one `execute` owns one tool-call id,
/// so a script that delegates several times binds at most one child to its
/// card; the others fall back to synthetic ids. Keying that first site is only
/// right when it is the call that runs, so a script with several sites is
/// keyed only when its first one provably runs first (see
/// [`CodeModeCallSite::readable`]); otherwise — and whenever the first call
/// can't be keyed (a loop over a variable task, say) — which of several
/// CONCURRENT calls claims the id is first-come, the same unkeyed FIFO every
/// other host's unparseable call gets.
///
/// The first `delegate_to_agent(` call reached via a `tools` accessor in real
/// (non-string, non-comment) JS.
struct CodeModeCallSite {
    /// Byte offset of the `(` opening the call's arguments.
    open: usize,
    /// Byte offset of the matching `)`.
    close: usize,
    /// Whether this call's arguments may be read as the delegation's: it is
    /// the only call site in a scan that reached the end of the script, or it
    /// provably runs before any other — at brace depth 0, outside any
    /// parameter list or destructuring pattern, with nothing before it that
    /// branches, defers or hides code (`if`/`else`/`switch`/`for`/`while`/
    /// `do`/`catch`/`yield`/`function`, `?`, `&&`, `||`, `=>`, a `${…}`). A
    /// first site in a dead or conditional branch (`if (false) { …decoy… }
    /// …real…`) is otherwise read while a later one runs, minting a key no
    /// round-trip claims; a call inside a `${…}` after it is one the count
    /// cannot see.
    readable: bool,
}

/// Locate the first code-mode delegate call in `code`. `None` when the code
/// exceeds the scan cap, is structurally unbalanced before the call, names no
/// such call, or holds a `/` that is neither a comment nor inside a string
/// BEFORE the call: a regex literal is indistinguishable from division to
/// this scanner, and its body can carry the quote, backtick or `//` that
/// desynchronizes everything after it (`/'/` opens a "string" that skips the
/// real call and closes in a later comment, which then reads as code).
fn code_mode_call_site(code: &str) -> Option<CodeModeCallSite> {
    // A heuristic scan cap in UTF-8 bytes — the TS mirror measures the same.
    const MAX_CODE_BYTES: usize = 1 << 20;
    if code.len() > MAX_CODE_BYTES {
        return None;
    }
    let b = code.as_bytes();
    let mut i = 0usize;
    let mut depth: i32 = 0;
    // The `(` / `[` groups open at `i`, innermost last.
    let mut groups: Vec<u8> = Vec::new();
    let mut branched = false;
    let mut first: Option<(usize, usize)> = None;
    let mut runs_first = false;
    // How many groups enclosing the first site have yet to close. Each must
    // close as a call, a grouping or an array — not as an arrow's parameter
    // list (`(x = …call…) => x`) or a destructuring pattern (`[a = …call…] =
    // xs`), whose defaults run only when a value is missing.
    let mut enclosing = 0usize;
    let mut sites = 0usize;
    // Whether the scan for further call sites reached the end of the script.
    let mut counted = true;
    while i < b.len() {
        match b[i] {
            quote @ (b'\'' | b'"' | b'`') => {
                let end = if quote == b'`' {
                    skip_js_template(code, i)
                } else {
                    skip_js_string(code, i)
                };
                // Unbalanced: before the first site no call can be found
                // (`first?` gives up); after it, only the count is lost.
                let Some(end) = end else {
                    first?;
                    counted = false;
                    break;
                };
                // A `${…}` runs code the scan skips: a call in it is one the
                // count cannot see, and before the first site it may run first.
                if quote == b'`' && code[i..end].contains("${") {
                    counted = false;
                    if first.is_none() {
                        branched = true;
                    }
                }
                i = end;
            }
            b'/' if matches!(b.get(i + 1), Some(b'/') | Some(b'*')) => {
                i = skip_js_ws_and_comments(code, i);
            }
            // Division or a regex: before the first site it may have
            // desynchronized the search itself; after it, only the count.
            b'/' => {
                first?;
                counted = false;
                break;
            }
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                depth -= 1;
                i += 1;
            }
            b'(' | b'[' => {
                groups.push(b[i]);
                i += 1;
            }
            close @ (b')' | b']') => {
                groups.pop();
                i += 1;
                if enclosing > groups.len() {
                    enclosing = groups.len();
                    let next = skip_js_ws_and_comments(code, i);
                    let after = (b.get(next).copied(), b.get(next + 1).copied());
                    let parameters = close == b')' && after == (Some(b'='), Some(b'>'));
                    let pattern = close == b']'
                        && after.0 == Some(b'=')
                        && !matches!(after.1, Some(b'=') | Some(b'>'));
                    if parameters || pattern {
                        runs_first = false;
                    }
                }
            }
            b'?' => {
                branched = true;
                i += 1;
            }
            b'&' | b'|' if b.get(i + 1) == Some(&b[i]) => {
                branched = true;
                i += 2;
            }
            b'=' if b.get(i + 1) == Some(&b'>') => {
                branched = true;
                i += 2;
            }
            _ if CODE_MODE_BRANCH_KEYWORDS
                .iter()
                .any(|k| is_js_word_at(b, i, k)) =>
            {
                branched = true;
                i += 1;
            }
            _ if is_js_word_at(b, i, b"tools") => {
                let Some(open) = code_mode_tools_call_open(code, i) else {
                    i += 1;
                    continue;
                };
                let Some(close) = matching_paren(code, open) else {
                    // As for an unbalanced string above.
                    first?;
                    counted = false;
                    break;
                };
                sites += 1;
                if first.is_none() {
                    first = Some((open, close));
                    runs_first = depth == 0 && !branched;
                    enclosing = groups.len();
                }
                i = close + 1;
            }
            _ => i += 1,
        }
    }
    let (open, close) = first?;
    // A group around the first site that never closed in the scan could
    // still be a parameter list or a pattern.
    let runs_first = runs_first && enclosing == 0;
    Some(CodeModeCallSite {
        open,
        close,
        readable: runs_first || (sites == 1 && counted),
    })
}

/// Keywords that make what follows them conditional, repeated or deferred
/// (see [`CodeModeCallSite::readable`]); `function` defers its body and its
/// parameter defaults alike.
const CODE_MODE_BRANCH_KEYWORDS: [&[u8]; 9] = [
    b"if",
    b"else",
    b"switch",
    b"for",
    b"while",
    b"do",
    b"catch",
    b"yield",
    b"function",
];

/// Byte offset of the `(` that opens the argument list of the
/// `delegate_to_agent` call whose `tools` token sits at `tools_at`. Two
/// accepted accessor shapes (opencode emits the first; the second covers a
/// namespaced client): `tools["codeg-mcp"].delegate_to_agent(` and
/// `tools.codeg_mcp.delegate_to_agent(`.
fn code_mode_tools_call_open(code: &str, tools_at: usize) -> Option<usize> {
    let b = code.as_bytes();
    let mut i = tools_at + b"tools".len();
    i = skip_js_ws_and_comments(code, i);
    match b.get(i) {
        Some(b'[') => {
            i += 1;
            i = skip_js_ws_and_comments(code, i);
            let quote = *b.get(i)?;
            if quote != b'\'' && quote != b'"' {
                return None;
            }
            let end = skip_js_string(code, i)?;
            // A non-empty member name: `tools[""].delegate…` is no call site.
            if end == i + 2 {
                return None;
            }
            i = skip_js_ws_and_comments(code, end);
            if b.get(i) != Some(&b']') {
                return None;
            }
            i = skip_js_ws_and_comments(code, i + 1);
            if b.get(i) != Some(&b'.') {
                return None;
            }
            i = skip_js_ws_and_comments(code, i + 1);
        }
        Some(b'.') => {
            i += 1;
            i = skip_js_ws_and_comments(code, i);
            let end = js_ident_end(b, i);
            if end == i {
                return None;
            }
            i = skip_js_ws_and_comments(code, end);
            if b.get(i) != Some(&b'.') {
                return None;
            }
            i = skip_js_ws_and_comments(code, i + 1);
        }
        _ => return None,
    }
    if !is_js_word_at(b, i, b"delegate_to_agent") {
        return None;
    }
    i = skip_js_ws_and_comments(code, i + b"delegate_to_agent".len());
    if b.get(i) == Some(&b'(') {
        Some(i)
    } else {
        None
    }
}

/// Byte offset of the `)` matching the `(` at `open`, skipping strings,
/// templates, and comments so a `)` inside them can't close the call early.
/// `None` on unbalanced input.
fn matching_paren(code: &str, open: usize) -> Option<usize> {
    matching_close(code, open, b'(', b')')
}

/// Byte offset of the `close` matching the `open_byte` at `open`, skipping
/// strings, templates, and comments. `None` on unbalanced input.
fn matching_close(code: &str, open: usize, open_byte: u8, close: u8) -> Option<usize> {
    let b = code.as_bytes();
    let mut depth: i32 = 0;
    let mut i = open;
    while i < b.len() {
        match b[i] {
            b'\'' | b'"' => i = skip_js_string(code, i)?,
            b'`' => i = skip_js_template(code, i)?,
            b'/' => match b.get(i + 1) {
                Some(b'/') | Some(b'*') => i = skip_js_ws_and_comments(code, i),
                _ => i += 1,
            },
            c if c == open_byte => {
                depth += 1;
                i += 1;
            }
            c if c == close => {
                depth -= 1;
                if depth == 0 {
                    return Some(i);
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    None
}

/// Byte offset just past the closing quote of the `'…'`/`"…"` string opening
/// at `open`. Byte-wise: multi-byte UTF-8 continuation bytes never equal an
/// ASCII quote, so `i` only ever lands on boundaries. `None` when the string
/// never closes.
fn skip_js_string(code: &str, open: usize) -> Option<usize> {
    let b = code.as_bytes();
    let quote = b[open];
    let mut i = open + 1;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 2,
            c if c == quote => return Some(i + 1),
            _ => i += 1,
        }
    }
    None
}

/// Byte offset just past the closing backtick of the template literal opening
/// at `open`, tracking `${ … }` interpolation nesting (with strings, nested
/// templates, and comments inside interpolations). Frame-depth-capped;
/// `None` on unbalanced input.
fn skip_js_template(code: &str, open: usize) -> Option<usize> {
    const MAX_FRAMES: usize = 16;
    enum Frame {
        Content,
        Interp { brace_depth: i32 },
    }
    let b = code.as_bytes();
    let mut stack: Vec<Frame> = vec![Frame::Content];
    let mut i = open + 1;
    while !stack.is_empty() {
        if stack.len() > MAX_FRAMES {
            return None;
        }
        let c = *b.get(i)?;
        match (stack.last_mut()?, c) {
            (Frame::Content, b'`') => {
                stack.pop();
                i += 1;
                if stack.is_empty() {
                    return Some(i);
                }
            }
            (Frame::Content, b'\\') => i += 2,
            (Frame::Content, b'$') if b.get(i + 1) == Some(&b'{') => {
                stack.push(Frame::Interp { brace_depth: 0 });
                i += 2;
            }
            (Frame::Interp { brace_depth }, b'{') => {
                *brace_depth += 1;
                i += 1;
            }
            (Frame::Interp { brace_depth }, b'}') => {
                if *brace_depth == 0 {
                    stack.pop();
                } else {
                    *brace_depth -= 1;
                }
                i += 1;
            }
            (Frame::Interp { .. }, b'\'' | b'"') => i = skip_js_string(code, i)?,
            (Frame::Interp { .. }, b'`') => {
                stack.push(Frame::Content);
                i += 1;
            }
            (Frame::Interp { .. }, b'/') if b.get(i + 1) == Some(&b'/') => {
                while i < b.len() && !is_line_terminator_start(b, i) {
                    i += 1;
                }
            }
            (Frame::Interp { .. }, b'/') if b.get(i + 1) == Some(&b'*') => {
                i = code[i + 2..].find("*/").map(|p| i + 2 + p + 2)?;
            }
            _ => i += 1,
        }
    }
    None
}

/// Advance past whitespace and both comment forms. Stops at the first
/// non-ws/non-comment byte (or end of input).
fn skip_js_ws_and_comments(code: &str, mut i: usize) -> usize {
    let b = code.as_bytes();
    loop {
        match b.get(i) {
            Some(c) if c.is_ascii_whitespace() => i += 1,
            Some(b'/') if b.get(i + 1) == Some(&b'/') => {
                i += 2;
                while i < b.len() && !is_line_terminator_start(b, i) {
                    i += 1;
                }
            }
            Some(b'/') if b.get(i + 1) == Some(&b'*') => match code[i + 2..].find("*/") {
                Some(p) => i = i + 2 + p + 2,
                None => return b.len(),
            },
            _ => return i,
        }
    }
}

/// True when the byte at `i` begins a JS LineTerminator: LF, CR, U+2028 (LS),
/// or U+2029 (PS). ECMA-262 line comments end at ANY of these — a scanner
/// stopping only at LF would swallow the real code that follows an LS/PS/CR.
fn is_line_terminator_start(b: &[u8], i: usize) -> bool {
    match b.get(i) {
        Some(b'\n' | b'\r') => true,
        Some(0xE2) => b.get(i + 1) == Some(&0x80) && matches!(b.get(i + 2), Some(0xA8 | 0xA9)),
        _ => false,
    }
}

/// True when `word` sits at `at` as a standalone JS identifier: the
/// surrounding bytes are not identifier characters (ASCII ident chars, `$`,
/// or any non-ASCII byte — JS identifiers allow Unicode, and treating every
/// non-ASCII byte as an ident char is the safe over-approximation).
fn is_js_word_at(b: &[u8], at: usize, word: &[u8]) -> bool {
    if b.len() < at + word.len() || &b[at..at + word.len()] != word {
        return false;
    }
    let after = at + word.len();
    (at == 0 || !is_js_ident_byte(b[at - 1])) && (after >= b.len() || !is_js_ident_byte(b[after]))
}

fn is_js_ident_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80
}

fn js_ident_end(b: &[u8], at: usize) -> usize {
    let mut end = at;
    while end < b.len() && is_js_ident_byte(b[end]) {
        end += 1;
    }
    end
}

/// True when `raw_input` is an opencode code-mode `execute` payload whose
/// `code` string announces a `delegate_to_agent` call reachable via a `tools`
/// accessor. False for anything else — including other `execute` calls and
/// code that only *mentions* the method inside a string or comment.
fn code_mode_delegation_code(raw_input: &str) -> bool {
    // Cheap pre-gate: any JSON payload carrying a `code` key contains the
    // literal `"code"` bytes, so skipping the parse for payloads that don't
    // keeps this branch free for every non-code-mode tool call.
    if !raw_input.contains("\"code\"") {
        return false;
    }
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(raw_input) else {
        return false;
    };
    parsed
        .get("code")
        .and_then(|v| v.as_str())
        .is_some_and(|code| code_mode_call_site(code).is_some())
}

/// Build the broker key from a code-mode `execute` payload: locate the
/// `delegate_to_agent(` call span, then read `agent_type`/`working_dir`/`task`
/// out of its argument region. Every ambiguity returns `None` — see the
/// module doc — so the extraction can only produce a key byte-identical to
/// what the MCP listener receives, or no key at all.
fn extract_code_mode_match_key(raw_input: Option<&str>) -> Option<DelegationMatchKey> {
    let raw = raw_input?;
    // Same cheap pre-gate as [`code_mode_delegation_code`]: this runs after
    // the args-shape extractor already parsed the payload once.
    if !raw.contains("\"code\"") {
        return None;
    }
    let parsed: serde_json::Value = serde_json::from_str(raw).ok()?;
    let code = parsed.get("code")?.as_str()?;
    let site = code_mode_call_site(code)?;
    if !site.readable {
        return None;
    }
    let (open, close) = (site.open, site.close);
    let region = (open + 1, close);
    // Only an argument list holding exactly one object literal passes that
    // literal to the listener — see [`code_mode_single_object_argument`].
    if !code_mode_single_object_argument(code, open, close) {
        return None;
    }
    // Syntax whose contribution the scanner cannot evaluate (spread, computed
    // keys, escaped quoted keys, conditionals) could hide an `assistant_id` or
    // change any value — the whole extraction degrades to unkeyed, see
    // [`code_mode_args_transparent`].
    if !code_mode_args_transparent(code, region) {
        return None;
    }
    // `bot` — one of the owner's assistants — wins over `assistant_id` and
    // `agent_type`, as on the MCP side (`delegation_target_from_args`):
    // keyed by it when its value can be read, never guessed.
    let bot = match code_mode_find_key(code, region, b"bot") {
        Some(at) => Some(object_string_value(code, at)?),
        None => None,
    };
    // Mixed-shape guard: with no `bot`, a present `assistant_id` resolves to
    // Assistant(id) on the MCP side and wins over `agent_type`; guessing
    // Agent(…) from the code text would mint a keyed entry no round-trip can
    // ever claim. Quoted spellings (`"assistant_id": 3`) are keys too — see
    // [`code_mode_find_key`].
    if bot.is_none() && code_mode_find_key(code, region, b"assistant_id").is_some() {
        return None;
    }
    let agent_type = match bot {
        Some(_) => None,
        None => {
            let at = code_mode_find_key(code, region, b"agent_type")?;
            Some(object_string_value(code, at)?)
        }
    };
    // `working_dir` is OPTIONAL in the key: ABSENT yields `working_dir:
    // None`, but present-and-unreadable (backslash path, template, variable,
    // concatenation) must bail the WHOLE key — the MCP side sees Some(…),
    // so a None-keyed entry could never match.
    let working_dir = match code_mode_find_key(code, region, b"working_dir") {
        Some(at) => Some(object_string_value(code, at)?),
        None => None,
    };
    let task_at = code_mode_find_key(code, region, b"task")?;
    let task = object_task_value(code, task_at)?;
    // Fork match keys require a validated correlation_id. A code-mode script
    // that omits it stays unkeyed: the MCP round-trip always sends one, and a
    // key without it could never be claimed.
    let correlation_at = code_mode_find_key(code, region, b"correlation_id")?;
    let correlation_id = object_string_value(code, correlation_at)?;
    let task_id = match code_mode_find_key(code, region, b"task_id") {
        Some(at) => Some(object_string_value(code, at)?),
        None => None,
    };
    let mut args = serde_json::Map::new();
    if let Some(agent_type) = agent_type {
        args.insert("agent_type".into(), serde_json::Value::String(agent_type));
    }
    args.insert("task".into(), serde_json::Value::String(task));
    args.insert(
        "correlation_id".into(),
        serde_json::Value::String(correlation_id),
    );
    if let Some(dir) = working_dir {
        args.insert("working_dir".into(), serde_json::Value::String(dir));
    }
    if let Some(id) = task_id {
        args.insert("task_id".into(), serde_json::Value::String(id));
    }
    extract_delegation_match_key_from_value(&serde_json::Value::Object(args))
}

/// True when the call's argument list `(open, close)` holds exactly ONE
/// object literal (a trailing comma aside): its first token is `{` and the
/// matching `}` is followed only by whitespace/comments before the call's
/// `)`. Any other shape passes something the literal alone does not
/// determine — `c ? {…} : {…}` and `x || {…}` evaluate to whichever operand
/// wins at runtime, `{…}.y` to a property of it, a bare variable to its
/// runtime value — and opencode rejects a second argument object outright
/// ("expects at most one input object") before any MCP call.
fn code_mode_single_object_argument(code: &str, open: usize, close: usize) -> bool {
    let b = code.as_bytes();
    let start = skip_js_ws_and_comments(code, open + 1);
    if b.get(start) != Some(&b'{') {
        return false;
    }
    let Some(object_close) = matching_close(code, start, b'{', b'}') else {
        return false;
    };
    let mut after = skip_js_ws_and_comments(code, object_close + 1);
    if b.get(after) == Some(&b',') {
        after = skip_js_ws_and_comments(code, after + 1);
    }
    after == close
}

/// The argument keys the scanner reads. A bare one not followed by `:` is a
/// SHORTHAND property (or a variable in value position): its value is the
/// variable's runtime value, and a shorthand AFTER an explicit spelling
/// overrides it.
const CODE_MODE_ARG_KEYS: [&[u8]; 6] = [
    b"agent_type",
    b"task",
    b"working_dir",
    b"assistant_id",
    b"correlation_id",
    b"task_id",
];

/// Conservative pre-pass over the argument region: `false` when the region
/// contains syntax whose effect the scanner cannot evaluate. Spread
/// (`...base`) may carry an `assistant_id`; a `[` covers computed keys
/// (`["assistant_id"]: 3`) and array values; a quoted KEY containing a
/// backslash evaluates to an unknowable spelling (it could BE the key being
/// searched for); a `(`/`)` or a non-comment `/` is a call/parenthesized/
/// division/regex expression the scanner cannot evaluate (and a regex body
/// could feed quotes or braces to the string/template arms); a `?` is a
/// conditional, optional chain or `??` (a ternary also puts a value string in
/// front of a `:`, where it reads as a key); a `\` outside a string is a
/// Unicode-escaped identifier (`\u0074ask` IS `task`); a non-ASCII byte
/// outside a string is a Unicode identifier or whitespace (`U+00A0`,
/// `U+FEFF`, `U+2028`) the ASCII word matcher cannot delimit; a bare argument
/// key is a SHORTHAND property whose value is the variable's runtime value.
/// Each degrades to the unkeyed path.
fn code_mode_args_transparent(code: &str, region: (usize, usize)) -> bool {
    let b = code.as_bytes();
    let (start, end) = region;
    let mut i = start;
    'scan: while i < end {
        match b[i] {
            b'\'' | b'"' => {
                let Some(str_end) = skip_js_string(code, i) else {
                    return false;
                };
                let after = skip_js_ws_and_comments(code, str_end);
                if b.get(after) == Some(&b':') && code[i + 1..str_end - 1].contains('\\') {
                    return false;
                }
                i = str_end;
            }
            b'`' => {
                let Some(t) = skip_js_template(code, i) else {
                    return false;
                };
                i = t;
            }
            b'/' if b.get(i + 1) == Some(&b'/') || b.get(i + 1) == Some(&b'*') => {
                i = skip_js_ws_and_comments(code, i);
            }
            b'/' => return false,
            b'(' | b')' => return false,
            b'[' | b'?' | b'\\' => return false,
            0x80..=0xFF => return false,
            b'.' if b.get(i + 1) == Some(&b'.') && b.get(i + 2) == Some(&b'.') => return false,
            _ => {
                for key in CODE_MODE_ARG_KEYS {
                    if !is_js_word_at(b, i, key) {
                        continue;
                    }
                    let after = skip_js_ws_and_comments(code, i + key.len());
                    if b.get(after) != Some(&b':') {
                        return false;
                    }
                    i += key.len();
                    continue 'scan;
                }
                i += 1;
            }
        }
    }
    true
}

/// Byte offset of the VALUE of a top-level `key:` inside the `(start, end)`
/// byte region, skipping strings, templates, and comments so only real-code
/// occurrences count. Both spellings of a key match — bare `agent_type:` and
/// quoted `"agent_type":` / `'agent_type':` — but only escape-free quoted
/// keys (an escaped quoted key evaluates to an unknowable spelling, and
/// guessing could match a key that is really something else) and only at
/// brace depth 1, i.e. directly inside the call's argument object: the MCP
/// listener reads FLAT args, so a same-named key nested in a sub-object is
/// invisible to it too; scanning STOPS when that object closes (depth 1→0),
/// so a second argument object can never override the first's keys.
/// Duplicate keys take the LAST occurrence — the spelling
/// the JS runtime (and the serde JSON path) actually uses. Missing a key
/// degrades to unkeyed; seeing a wrong one could mint a key nothing can
/// claim. `None` when the key is absent or not followed by `:`.
fn code_mode_find_key(code: &str, region: (usize, usize), key: &[u8]) -> Option<usize> {
    let b = code.as_bytes();
    let (start, end) = region;
    let mut i = start;
    let mut depth: usize = 0;
    let mut found: Option<usize> = None;
    while i < end {
        match b[i] {
            b'\'' | b'"' => {
                let str_end = skip_js_string(code, i)?;
                if depth == 1 && str_end >= i + 2 {
                    let inner = &code[i + 1..str_end - 1];
                    let after = skip_js_ws_and_comments(code, str_end);
                    if b.get(after) == Some(&b':')
                        && !inner.contains('\\')
                        && inner.as_bytes() == key
                    {
                        found = Some(skip_js_ws_and_comments(code, after + 1));
                    }
                }
                i = str_end;
            }
            b'`' => i = skip_js_template(code, i)?,
            b'/' if b.get(i + 1) == Some(&b'/') || b.get(i + 1) == Some(&b'*') => {
                i = skip_js_ws_and_comments(code, i);
            }
            b'{' => {
                depth += 1;
                i += 1;
            }
            b'}' => {
                if depth <= 1 {
                    // This closes the call's argument object (or is a stray
                    // close): everything after lies outside the flat args the
                    // MCP listener reads, so a second object must not
                    // contribute keys — last-wins applies within ONE object.
                    break;
                }
                depth -= 1;
                i += 1;
            }
            _ if depth == 1 && is_js_word_at(b, i, key) => {
                let after = skip_js_ws_and_comments(code, i + key.len());
                if b.get(after) == Some(&b':') {
                    found = Some(skip_js_ws_and_comments(code, after + 1));
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    found
}

/// True when the value's last consumed byte is followed (past whitespace and
/// comments) by `,` or `}` — i.e. the literal ends exactly where its object
/// property ends. A literal followed by an operator (`"a" + b`, `` `a`.trim()
/// ``) evaluates to something else at runtime, so the value must not be read
/// as the property's contribution.
fn value_ends_object_property(code: &str, end: usize) -> bool {
    let after = skip_js_ws_and_comments(code, end);
    matches!(code.as_bytes().get(after), Some(b',') | Some(b'}'))
}

/// The contents of the plain `'…'`/`"…"` string starting at `at`, plus the
/// byte offset just past its closing quote. `None` for anything containing a
/// backslash: the key must match what the MCP listener receives
/// byte-for-byte, and these argument values are simple slugs/paths in
/// practice — an escaped one is not worth guessing.
fn plain_string_value_end(code: &str, at: usize) -> Option<(String, usize)> {
    let b = code.as_bytes();
    let quote = *b.get(at)?;
    if quote != b'\'' && quote != b'"' {
        return None;
    }
    let end = skip_js_string(code, at)?;
    let inner = &code[at + 1..end - 1];
    if inner.contains('\\') {
        return None;
    }
    Some((inner.to_string(), end))
}

/// The evaluated `agent_type` / `working_dir` VALUE starting at `at`: an
/// escape-free plain string that ends where its property ends. Anything else
/// (template, variable, concatenation, number) yields `None`.
fn object_string_value(code: &str, at: usize) -> Option<String> {
    let (value, end) = plain_string_value_end(code, at)?;
    if !value_ends_object_property(code, end) {
        return None;
    }
    Some(value)
}

/// The evaluated `task` VALUE starting at `at`. Template literals go through
/// [`template_literal_text_end`]; plain `'…'`/`"…"` strings are accepted only
/// when escape-free (a value with a backslash could decode differently than
/// the source suggests — bail to the unkeyed path instead). Anything else
/// (numbers, shorthand, interpolation) yields `None`.
fn object_task_value(code: &str, at: usize) -> Option<String> {
    let (value, end) = match code.as_bytes().get(at) {
        Some(b'`') => template_literal_text_end(code, at)?,
        Some(b'\'') | Some(b'"') => plain_string_value_end(code, at)?,
        _ => return None,
    };
    if !value_ends_object_property(code, end) {
        return None;
    }
    Some(value)
}

/// The evaluated text of the template literal starting at `at`, plus the byte
/// offset just past its closing backtick — the exact string the JS runtime
/// passes to the MCP listener. That means the template's cooked text, not its
/// source: `\n \t \r \b \f \v \0 \\ \` \' \" \$ \u{…} \uXXXX \xXX` decode,
/// line continuations (`\` + CR/CRLF/LF) contribute nothing, and a BARE CR
/// or CRLF is TV-normalized to a single LF — ECMA-262's normalization
/// rewrites only those two, so U+2028/U+2029 pass through verbatim.
/// `None` for `${…}` interpolations (the evaluated value
/// differs from the source text), for any escape outside the minimal set,
/// and for legacy octal — all degrade to the pre-existing unkeyed path.
fn template_literal_text_end(code: &str, at: usize) -> Option<(String, usize)> {
    let b = code.as_bytes();
    let mut out = String::new();
    let mut i = at + 1;
    while i < b.len() {
        match b[i] {
            b'`' => return Some((out, i + 1)),
            b'\\' => {
                i += 1;
                let e = *b.get(i)?;
                i += 1;
                match e {
                    b'n' => out.push('\n'),
                    b't' => out.push('\t'),
                    b'r' => out.push('\r'),
                    b'b' => out.push('\u{0008}'),
                    b'f' => out.push('\u{000C}'),
                    b'v' => out.push('\u{000B}'),
                    b'0' => {
                        if b.get(i).is_some_and(|c| c.is_ascii_digit()) {
                            // Legacy octal (`\01` ≠ `\0` + `1`); not supported.
                            return None;
                        }
                        out.push('\0');
                    }
                    b'\\' => out.push('\\'),
                    b'`' => out.push('`'),
                    b'$' => out.push('$'),
                    b'\'' => out.push('\''),
                    b'"' => out.push('"'),
                    b'u' => {
                        if b.get(i) == Some(&b'{') {
                            let close = b[i..].iter().position(|&c| c == b'}')?;
                            let digits = &b[i + 1..i + close];
                            if digits.is_empty() || digits.len() > 6 {
                                return None;
                            }
                            let mut v: u32 = 0;
                            for &d in digits {
                                v = v * 16 + (d as char).to_digit(16)?;
                            }
                            out.push(char::from_u32(v)?);
                            i += close + 1;
                        } else {
                            let (v, next) = read_hex_digits(b, i, 4)?;
                            out.push(char::from_u32(v)?);
                            i = next;
                        }
                    }
                    b'x' => {
                        let (v, next) = read_hex_digits(b, i, 2)?;
                        out.push(char::from_u32(v)?);
                        i = next;
                    }
                    // Line continuations contribute nothing to the cooked text.
                    b'\r' => {
                        if b.get(i) == Some(&b'\n') {
                            i += 1;
                        }
                    }
                    b'\n' => {}
                    _ => return None,
                }
            }
            b'$' if b.get(i + 1) == Some(&b'{') => return None,
            // A bare CR (or the CR of a CRLF) is TV-normalized to a single LF.
            b'\r' => {
                out.push('\n');
                i += 1;
                if b.get(i) == Some(&b'\n') {
                    i += 1;
                }
            }
            _ => {
                // U+2028/U+2029 are JS line terminators but NOT TV-normalized
                // (only CR and CRLF are); folding them to LF here would mint a
                // key the MCP side never receives.
                let ch = code[i..].chars().next()?;
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    None
}

fn read_hex_digits(b: &[u8], at: usize, count: usize) -> Option<(u32, usize)> {
    if at + count > b.len() {
        return None;
    }
    let mut v: u32 = 0;
    for k in 0..count {
        v = v * 16 + (b[at + k] as char).to_digit(16)?;
    }
    Some((v, at + count))
}

/// True when an ACP `ToolCallUpdate.status` string is terminal for delegation
/// correlation. The live value is `format!("{:?}", ToolCallStatus).to_lowercase()`
/// over the `agent-client-protocol-schema` enum (variants `Pending`,
/// `InProgress`, `Completed`, `Failed`), so terminal == `completed` | `failed`.
/// Cancellation never arrives via this field — it flows through the turn-cancel
/// / teardown path, which already drains pending entries on the broker. The
/// enum is `#[non_exhaustive]`; if a `Cancelled` variant is added upstream,
/// extend this set alongside `acp::connection`'s status mapping.
fn is_terminal_tool_call_status(status: Option<&str>) -> bool {
    matches!(status, Some("completed" | "failed"))
}

/// Synchronously register a parent-side `delegate_to_agent` tool_call_id with
/// the broker, straight off the in-process bus — i.e. NOT via the
/// per-connection worker.
///
/// Called from the dispatcher loop for BOTH `ToolCall` and `ToolCallUpdate`
/// so correlation is robust against the two failure modes that orphaned the
/// second of two parallel delegations to a synthetic id (dead "view session"
/// + stuck "sub-agent running…"):
///
/// 1. **Args arriving late.** Some hosts emit an arg-less initial `ToolCall`
///    (a model-generated `title` that doesn't contain `delegate_to_agent`,
///    `raw_input` still empty) and only ship the `agent_type`/`task` arguments
///    on a following `ToolCallUpdate`. The old code registered solely from the
///    initial `ToolCall` and filtered `ToolCallUpdate` out entirely, so such a
///    call was never registered and its MCP round-trip fell back to a
///    synthetic `delegation-<uuid>`. Handling both variants here registers (or
///    backfills the key onto) the id whenever the args first appear.
/// 2. **Bus lag / worker stall.** Registration used to run inside the
///    DB-coupled per-connection worker. Under the load two parallel children
///    create (each streaming many `ToolCall`s), a worker stalling on a SQLite
///    retry could fill its mailbox, block the dispatcher's `send().await`, and
///    let the broadcast bus lag — dropping the parent's *second* `tool_call`
///    before it was ever registered. Registering here, before the
///    `is_lifecycle_relevant` filter and any worker send, removes that
///    dependency; and because `ToolCall` is no longer forwarded to workers at
///    all, the very mailbox pressure that caused the lag is gone too.
///
/// Cheap on the hot path: the discriminant match plus `is_delegation_invocation`
/// (a substring test on `title`, and a JSON parse only when `raw_input` is
/// present) fast-rejects the high-frequency non-delegation `ToolCallUpdate`
/// flood — those carry streaming `raw_output`, not `raw_input`. The broker's
/// own two-tier dedupe absorbs the repeated registrations a multi-update
/// delegation call produces.
///
/// A TERMINAL tool-call event (status `completed`/`failed`, via EITHER
/// `ToolCall` or `ToolCallUpdate` — some hosts ship status flips on the
/// non-update variant, see `register_pending_tool_call`'s dedupe doc) is handled
/// the opposite way: instead of registering, it tombstones any still-pending
/// entry for that `tool_call_id` via
/// [`DelegationBroker::tombstone_pending_tool_call`], so a `delegate_to_agent`
/// that went terminal without its MCP round-trip ever arriving can't leave a
/// stale keyed entry for a later same-key delegation to mis-claim.
async fn register_delegation_tool_call_from_event(
    broker: &DelegationBroker,
    envelope: &EventEnvelope,
) {
    // Terminal tool-call event (completed/failed) → tombstone by id, don't
    // register. Read BOTH variants, symmetric with the registration path below:
    // some hosts ship status flips on the non-update `ToolCall` variant, not
    // only `ToolCallUpdate` (`register_pending_tool_call`'s dedupe doc). Keyed on
    // `tool_call_id` membership rather than `is_delegation_invocation`: a bare
    // terminal update may carry `title: None` / `raw_input: None`, leaving no
    // derivable key, so we let the broker no-op when the id isn't a pending
    // delegation. This removes a STALE keyed entry (the call failed / the turn
    // was interrupted / its round-trip never reached the broker) so a later
    // identical (agent_type, task, working_dir) call can't claim its dead id and
    // bind to the wrong card.
    let terminal: Option<(&String, &str)> = match &envelope.payload {
        AcpEvent::ToolCall {
            tool_call_id,
            status,
            ..
        } if is_terminal_tool_call_status(Some(status)) => Some((tool_call_id, status.as_str())),
        AcpEvent::ToolCallUpdate {
            tool_call_id,
            status,
            ..
        } if is_terminal_tool_call_status(status.as_deref()) => {
            Some((tool_call_id, status.as_deref().unwrap_or("")))
        }
        _ => None,
    };
    if let Some((tool_call_id, status)) = terminal {
        let removed = broker
            .tombstone_pending_tool_call(&envelope.connection_id, tool_call_id)
            .await;
        if removed {
            tracing::info!(
                "[delegation] tombstoned stale parent tool_call_id={tool_call_id} on conn={} (terminal status={status})",
                envelope.connection_id
            );
        }
        return;
    }

    let (tool_call_id, title, raw_input): (&String, &str, Option<&str>) = match &envelope.payload {
        AcpEvent::ToolCall {
            tool_call_id,
            title,
            raw_input,
            ..
        } => (tool_call_id, title.as_str(), raw_input.as_deref()),
        AcpEvent::ToolCallUpdate {
            tool_call_id,
            title,
            raw_input,
            ..
        } => (
            tool_call_id,
            title.as_deref().unwrap_or(""),
            raw_input.as_deref(),
        ),
        _ => return,
    };
    // Cursor's ACP layer announces every MCP tool call from the FIRST streaming
    // partial — before the `McpArgs` (provider/tool identity + arguments) have
    // materialized — so the announcement is the literal fallback title
    // "MCP: tool" with an empty `raw_input`, and its `tool_call_update`s never
    // carry `title`/`raw_input` again (bundle-verified: `sendToolCallUpdate`
    // forwards only status/content/rawOutput/locations). No later event can
    // upgrade the identity, so register the id as an UNKEYED candidate on this
    // exact title: register as an identity-less unkeyed candidate so
    // status/cancel call-time rename can still recover the real ACP id.
    // `delegate_to_agent` / `continue_delegation` no longer FIFO-claim these
    // (exact key or `_meta.tool_use_id` required). A non-delegation MCP call's
    // candidate is harmless: it's tombstoned when the call goes terminal and
    // GC'd by the unkeyed TTL otherwise.
    //
    // The empty-`raw_input` requirement narrows the shape to exactly what
    // Cursor emits (`{}` — undefined McpArgs fields dropped by JSON): a
    // hypothetical other host reusing this title but shipping real args
    // registers through `is_delegation_invocation`'s arg-shape check or not
    // at all. Deliberately NOT gated on the connection's agent type — that
    // lookup would thread the manager through this hot-path fn (and every
    // test call site) to defend against a title no other known host emits.
    let is_cursor_identityless_mcp = title == CURSOR_IDENTITYLESS_MCP_TITLE
        && raw_input.is_none_or(|raw| matches!(raw.trim(), "" | "{}"));
    if !is_delegation_invocation(title, raw_input) && !is_cursor_identityless_mcp {
        return;
    }
    let match_key = extract_delegation_match_key(raw_input);
    tracing::info!(
        "[delegation] registering parent tool_call_id={tool_call_id} on conn={} (keyed={}, cursor_mcp_candidate={})",
        envelope.connection_id,
        match_key.is_some(),
        is_cursor_identityless_mcp
    );
    if is_cursor_identityless_mcp {
        // Identity-less candidate: additionally claimable by the broker's
        // status/cancel call-time rename, and a delegate claim landing on it
        // triggers the identity write. `is_delegation_invocation` matching
        // takes precedence above — a call that DID look like a delegation
        // registers through the ordinary (keyable) path even if its title
        // were ever the generic one.
        broker
            .register_identityless_tool_call(&envelope.connection_id, tool_call_id.clone())
            .await;
    } else {
        broker
            .register_pending_tool_call_with_key(
                &envelope.connection_id,
                tool_call_id.clone(),
                match_key,
            )
            .await;
    }
}

#[cfg(test)]
mod delegation_title_tests {
    use super::{
        extract_delegation_match_key, extract_delegation_match_key_from_value,
        is_delegation_invocation,
    };
    use crate::acp::delegation::broker::DelegationMatchKey;
    use crate::models::AgentType;

    #[test]
    fn extract_match_key_pulls_delegate_fields_including_correlation_id() {
        let raw = r#"{"agent_type":"codex","task":"smoke test","working_dir":"/tmp","correlation_id":"corr-1"}"#;
        let key = extract_delegation_match_key(Some(raw)).expect("key parses");
        assert_eq!(
            key,
            DelegationMatchKey::Delegate {
                correlation_id: "corr-1".into(),
                agent_type: AgentType::Codex,
                task: "smoke test".into(),
                working_dir: Some("/tmp".into()),
            }
        );
    }

    #[test]
    fn an_assistant_call_without_correlation_stays_unkeyed() {
        // Fork match keys are Delegate/Continue and require correlation_id.
        // An assistant-only payload is still recognized (so it registers) but
        // does not mint a target the fork broker cannot claim.
        for raw in [
            r#"{"assistant_id":3,"task":"review"}"#,
            r#"{"assistant_id":"3","agent_type":"codex","task":"review"}"#,
            r#"{"params":{"input":{"assistant_id":3,"agent_type":"garbage","task":"review"}}}"#,
        ] {
            assert!(
                is_delegation_invocation("some host title", Some(raw)),
                "{raw}"
            );
            assert!(extract_delegation_match_key(Some(raw)).is_none(), "{raw}");
        }
        assert!(extract_delegation_match_key(Some(r#"{"assistant_id":0,"task":"x"}"#)).is_none());
    }

    #[test]
    fn an_assistant_call_is_recognized_by_its_shape() {
        assert!(is_delegation_invocation(
            "some host title",
            Some(r#"{"assistant_id":3,"task":"review"}"#)
        ));
        assert!(is_delegation_invocation(
            "some host title",
            Some(r#"{"arguments":{"assistant_id":"3","task":"review"}}"#)
        ));
        assert!(!is_delegation_invocation(
            "some host title",
            Some(r#"{"assistant_id":3}"#)
        ));
    }

    #[test]
    fn extract_match_key_working_dir_none_when_omitted() {
        // The common case: the LLM omits working_dir, so the key's working_dir
        // is None — symmetric with the MCP side, where the listener records
        // `requested_working_dir = None` before defaulting it for the spawn.
        let raw = r#"{"agent_type":"codex","task":"smoke test","correlation_id":"c1"}"#;
        let key = extract_delegation_match_key(Some(raw)).expect("key parses");
        match key {
            DelegationMatchKey::Delegate { working_dir, .. } => assert!(working_dir.is_none()),
            other => panic!("expected Delegate, got {other:?}"),
        }
    }

    #[test]
    fn extract_match_key_none_when_field_missing_or_unparseable() {
        // Missing task.
        assert!(extract_delegation_match_key(Some(
            r#"{"agent_type":"codex","correlation_id":"c1"}"#
        ))
        .is_none());
        // Missing agent_type and task_id.
        assert!(
            extract_delegation_match_key(Some(r#"{"task":"x","correlation_id":"c1"}"#)).is_none()
        );
        // Missing correlation_id → incomplete key.
        assert!(
            extract_delegation_match_key(Some(r#"{"agent_type":"codex","task":"x"}"#)).is_none()
        );
        // Invalid correlation_id.
        assert!(extract_delegation_match_key(Some(
            r#"{"agent_type":"codex","task":"x","correlation_id":".bad"}"#
        ))
        .is_none());
        // Unknown agent_type doesn't deserialize to AgentType.
        assert!(extract_delegation_match_key(Some(
            r#"{"agent_type":"garbage","task":"x","correlation_id":"c1"}"#
        ))
        .is_none());
        // Not JSON / absent.
        assert!(extract_delegation_match_key(Some("not json")).is_none());
        assert!(extract_delegation_match_key(None).is_none());
    }

    #[test]
    fn extract_match_key_peels_wrapper_layers() {
        // Codex-style: args nested under `params.input` (mirrors the
        // `findDelegationArgs` walker in delegated-sub-thread.tsx).
        let nested = r#"{"params":{"input":{"agent_type":"codex","task":"t","working_dir":"/w","correlation_id":"cn"}}}"#;
        let key = extract_delegation_match_key(Some(nested)).expect("nested key parses");
        assert_eq!(
            key,
            DelegationMatchKey::Delegate {
                correlation_id: "cn".into(),
                agent_type: AgentType::Codex,
                task: "t".into(),
                working_dir: Some("/w".into()),
            }
        );

        // JSON-RPC `{name, arguments}` envelope.
        let wrapped = r#"{"name":"delegate_to_agent","arguments":{"agent_type":"codex","task":"t2","correlation_id":"cw"}}"#;
        let key = extract_delegation_match_key(Some(wrapped)).expect("wrapped key parses");
        match key {
            DelegationMatchKey::Delegate {
                task,
                working_dir,
                correlation_id,
                ..
            } => {
                assert_eq!(task, "t2");
                assert!(working_dir.is_none());
                assert_eq!(correlation_id, "cw");
            }
            other => panic!("expected Delegate, got {other:?}"),
        }

        // Top-level args alongside a sibling `_meta` block (claude-agent-acp):
        // the direct hit fires at the top level, so `_meta` is never descended.
        let with_meta =
            r#"{"_meta":{"trace":"abc"},"agent_type":"codex","task":"t3","correlation_id":"cm"}"#;
        let key = extract_delegation_match_key(Some(with_meta)).expect("meta key parses");
        match key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "t3"),
            other => panic!("expected Delegate, got {other:?}"),
        }
    }

    #[test]
    fn extract_match_key_peels_double_encoded_json() {
        // Some relays ship `raw_input` as a JSON string whose contents are the
        // arg blob (JSON-of-JSON). The walker parses one inner layer.
        let inner = r#"{"agent_type":"codex","task":"double","correlation_id":"cd"}"#;
        let double = serde_json::Value::String(inner.to_string()).to_string();
        let key = extract_delegation_match_key(Some(&double)).expect("double-encoded parses");
        assert_eq!(
            key,
            DelegationMatchKey::Delegate {
                correlation_id: "cd".into(),
                agent_type: AgentType::Codex,
                task: "double".into(),
                working_dir: None,
            }
        );
    }

    #[test]
    fn extract_match_key_none_when_nesting_exceeds_cap() {
        // Wrapping deeper than the depth cap degrades to None (FIFO fallback)
        // rather than panicking or looping. Five `params` layers push the args
        // to depth 5, one past the cap.
        let deep = r#"{"params":{"params":{"params":{"params":{"params":{"agent_type":"codex","task":"deep","correlation_id":"c1"}}}}}}"#;
        assert!(extract_delegation_match_key(Some(deep)).is_none());
    }

    #[test]
    fn extract_continue_key_from_task_id_discriminator() {
        let raw = r#"{"task_id":"run-42","task":"review the revision","correlation_id":"cont-1"}"#;
        let key = extract_delegation_match_key(Some(raw)).expect("continue key parses");
        assert_eq!(
            key,
            DelegationMatchKey::Continue {
                correlation_id: "cont-1".into(),
                target_task_id: "run-42".into(),
                task: "review the revision".into(),
            }
        );
        // No fake ClaudeCode / continue: sentinel.
        match &key {
            DelegationMatchKey::Continue { task, .. } => {
                assert!(!task.starts_with("continue:"), "no sentinel prefix: {task}");
            }
            other => panic!("expected Continue, got {other:?}"),
        }
    }

    #[test]
    fn extract_continue_key_ignores_extraneous_working_dir() {
        let raw = r#"{"task_id":"run-1","task":"more work","working_dir":"/should-be-ignored","correlation_id":"c-cont"}"#;
        let key = extract_delegation_match_key(Some(raw)).expect("continue key parses");
        assert_eq!(
            key,
            DelegationMatchKey::Continue {
                correlation_id: "c-cont".into(),
                target_task_id: "run-1".into(),
                task: "more work".into(),
            }
        );
    }

    #[test]
    fn extract_continue_from_wrapped_and_double_encoded() {
        let wrapped = r#"{"name":"continue_delegation","arguments":{"task_id":"t1","task":"go","correlation_id":"cw"}}"#;
        assert_eq!(
            extract_delegation_match_key(Some(wrapped)),
            Some(DelegationMatchKey::Continue {
                correlation_id: "cw".into(),
                target_task_id: "t1".into(),
                task: "go".into(),
            })
        );
        let inner = r#"{"task_id":"t2","task":"again","correlation_id":"cd"}"#;
        let double = serde_json::Value::String(inner.to_string()).to_string();
        assert_eq!(
            extract_delegation_match_key(Some(&double)),
            Some(DelegationMatchKey::Continue {
                correlation_id: "cd".into(),
                target_task_id: "t2".into(),
                task: "again".into(),
            })
        );
    }

    #[test]
    fn extract_acp_and_mcp_shaped_delegate_keys_are_equal() {
        // ACP raw_input and MCP tool args must build field-for-field equal keys.
        let acp_raw = r#"{"agent_type":"codex","task":"parallel work","working_dir":"/repo","correlation_id":"uuid-1"}"#;
        let acp_key = extract_delegation_match_key(Some(acp_raw)).expect("acp");
        // MCP-shaped construction (listener → request fields).
        let mcp_key = DelegationMatchKey::Delegate {
            correlation_id: "uuid-1".into(),
            agent_type: AgentType::Codex,
            task: "parallel work".into(),
            working_dir: Some("/repo".into()),
        };
        assert_eq!(acp_key, mcp_key);
    }

    #[test]
    fn extract_acp_and_mcp_shaped_continue_keys_are_equal() {
        let acp_raw =
            r#"{"task_id":"parent-run","task":"continue this","correlation_id":"uuid-2"}"#;
        let acp_key = extract_delegation_match_key(Some(acp_raw)).expect("acp");
        let mcp_key = DelegationMatchKey::Continue {
            correlation_id: "uuid-2".into(),
            target_task_id: "parent-run".into(),
            task: "continue this".into(),
        };
        assert_eq!(acp_key, mcp_key);
    }

    #[test]
    fn extract_acp_and_mcp_continue_keys_equal_after_task_id_trim() {
        // Listener stores `s.trim()` for task_id (listener.rs continue path).
        // ACP extract must normalize the same way so Task 3 exact-match works
        // for accepted inputs like `"task_id":" run-42 "`.
        let acp_raw =
            r#"{"task_id":" run-42 ","task":"continue this","correlation_id":"uuid-pad"}"#;
        let acp_key = extract_delegation_match_key(Some(acp_raw)).expect("acp trims task_id");
        let mcp_key = DelegationMatchKey::Continue {
            correlation_id: "uuid-pad".into(),
            target_task_id: "run-42".into(), // listener: s.trim().to_string()
            task: "continue this".into(),
        };
        assert_eq!(acp_key, mcp_key);
        match acp_key {
            DelegationMatchKey::Continue { target_task_id, .. } => {
                assert_eq!(target_task_id, "run-42");
                assert!(!target_task_id.starts_with(' ') && !target_task_id.ends_with(' '));
            }
            other => panic!("expected Continue, got {other:?}"),
        }
    }

    #[test]
    fn extract_continue_rejects_trim_empty_task_id() {
        // Whitespace-only task_id is rejected on the MCP path; ACP must not
        // build a Continue key that can never match a real continue request.
        assert!(extract_delegation_match_key(Some(
            r#"{"task_id":"   ","task":"go","correlation_id":"c-ws"}"#
        ))
        .is_none());
        assert!(extract_delegation_match_key(Some(
            r#"{"task_id":"","task":"go","correlation_id":"c-empty"}"#
        ))
        .is_none());
    }

    #[test]
    fn extract_rejects_blank_or_whitespace_only_task() {
        // MCP listener rejects blank task for both Delegate and Continue
        // (listener.rs ~1148 / ~1176). ACP must yield None so a blank stream
        // update does not freeze a complete match key.
        assert!(
            extract_delegation_match_key(Some(
                r#"{"agent_type":"codex","task":"","correlation_id":"c-blank"}"#
            ))
            .is_none(),
            "empty Delegate task → None"
        );
        assert!(
            extract_delegation_match_key(Some(
                r#"{"agent_type":"codex","task":"   ","correlation_id":"c-ws"}"#
            ))
            .is_none(),
            "whitespace-only Delegate task → None"
        );
        assert!(
            extract_delegation_match_key(Some(
                r#"{"task_id":"run-1","task":"","correlation_id":"c-cont-blank"}"#
            ))
            .is_none(),
            "empty Continue task → None"
        );
        assert!(
            extract_delegation_match_key(Some(
                r#"{"task_id":"run-1","task":" \t ","correlation_id":"c-cont-ws"}"#
            ))
            .is_none(),
            "whitespace-only Continue task → None"
        );
    }

    #[test]
    fn extract_keeps_original_nonblank_task_text() {
        // Listener: gate with trim-nonempty, store untrimmed `s.to_string()`.
        // ACP must keep the same bytes so exact-match still holds.
        let acp_raw = r#"{"agent_type":"codex","task":"  padded task  ","correlation_id":"c-pad"}"#;
        let acp_key = extract_delegation_match_key(Some(acp_raw)).expect("nonblank task accepted");
        let mcp_key = DelegationMatchKey::Delegate {
            correlation_id: "c-pad".into(),
            agent_type: AgentType::Codex,
            task: "  padded task  ".into(),
            working_dir: None,
        };
        assert_eq!(acp_key, mcp_key);
        match acp_key {
            DelegationMatchKey::Delegate { task, .. } => {
                assert_eq!(task, "  padded task  ");
            }
            other => panic!("expected Delegate, got {other:?}"),
        }

        let cont_raw = r#"{"task_id":"run-9","task":"  cont pad  ","correlation_id":"c-cont-pad"}"#;
        let cont_key =
            extract_delegation_match_key(Some(cont_raw)).expect("nonblank continue task");
        assert_eq!(
            cont_key,
            DelegationMatchKey::Continue {
                correlation_id: "c-cont-pad".into(),
                target_task_id: "run-9".into(),
                task: "  cont pad  ".into(),
            }
        );
    }

    #[test]
    fn extract_blank_then_valid_yields_none_then_complete_key_for_both_variants() {
        // Blank stream update must not produce a complete key. A later valid
        // re-emit must produce the real key (None → Some(K) backfill path),
        // not Some(K_blank) → Some(K_valid) which would conflict-tombstone.
        let blank_delegate = r#"{"agent_type":"codex","task":"   ","correlation_id":"c-re"}"#;
        let valid_delegate = r#"{"agent_type":"codex","task":"real work","correlation_id":"c-re"}"#;
        assert!(
            extract_delegation_match_key(Some(blank_delegate)).is_none(),
            "blank Delegate must stay incomplete (None)"
        );
        assert_eq!(
            extract_delegation_match_key(Some(valid_delegate)),
            Some(DelegationMatchKey::Delegate {
                correlation_id: "c-re".into(),
                agent_type: AgentType::Codex,
                task: "real work".into(),
                working_dir: None,
            })
        );

        let blank_continue = r#"{"task_id":"run-1","task":"","correlation_id":"c-re-cont"}"#;
        let valid_continue =
            r#"{"task_id":"run-1","task":"real continue","correlation_id":"c-re-cont"}"#;
        assert!(
            extract_delegation_match_key(Some(blank_continue)).is_none(),
            "blank Continue must stay incomplete (None)"
        );
        assert_eq!(
            extract_delegation_match_key(Some(valid_continue)),
            Some(DelegationMatchKey::Continue {
                correlation_id: "c-re-cont".into(),
                target_task_id: "run-1".into(),
                task: "real continue".into(),
            })
        );
    }

    #[test]
    fn task_id_discriminator_wins_over_agent_type_when_both_present() {
        // Design: task_id → Continue. If a malformed payload carries both,
        // continue wins so we never invent a hybrid sentinel key.
        let raw = r#"{"task_id":"run-9","agent_type":"codex","task":"x","correlation_id":"c9"}"#;
        let key = extract_delegation_match_key(Some(raw)).expect("parses");
        assert!(matches!(key, DelegationMatchKey::Continue { .. }));
    }

    #[test]
    fn matches_bare_method_in_title() {
        assert!(is_delegation_invocation("delegate_to_agent", None));
        assert!(is_delegation_invocation("Delegate To Agent", None));
        assert!(is_delegation_invocation("delegate-to-agent", None));
    }

    #[test]
    fn matches_mcp_prefixed_method_in_title() {
        assert!(is_delegation_invocation(
            "mcp__codeg-mcp__delegate_to_agent",
            None
        ));
        assert!(is_delegation_invocation(
            "Run mcp__codeg__delegate_to_agent",
            None
        ));
    }

    #[test]
    fn continue_invocation_is_recognized_without_agent_type() {
        let raw = r#"{"task_id":"run-1","task":"review the revision","correlation_id":"c-cont"}"#;
        assert!(is_delegation_invocation(
            "mcp__codeg-mcp__continue_delegation",
            Some(raw)
        ));
        assert!(extract_delegation_match_key(Some(raw)).is_some());
    }

    #[test]
    fn value_helper_matches_string_helper_for_wrapped_delegate_args() {
        let raw = r#"{"providerIdentifier":"codeg-mcp","toolName":"delegate_to_agent","args":{"agent_type":"codex","task":"build it","correlation_id":"test-corr"}}"#;
        let value: serde_json::Value = serde_json::from_str(raw).unwrap();
        assert_eq!(
            extract_delegation_match_key(Some(raw)),
            extract_delegation_match_key_from_value(&value)
        );
        assert_eq!(
            extract_delegation_match_key_from_value(&value),
            Some(DelegationMatchKey::Delegate {
                correlation_id: "test-corr".into(),
                agent_type: AgentType::Codex,
                task: "build it".into(),
                working_dir: None,
            })
        );
    }

    #[test]
    fn value_helper_accepts_inner_args_object_without_reserializing() {
        let args = serde_json::json!({
            "task_id": " run-42 ",
            "task": "review the revision",
            "correlation_id": "cont-1"
        });
        assert_eq!(
            extract_delegation_match_key_from_value(&args),
            Some(DelegationMatchKey::Continue {
                correlation_id: "cont-1".into(),
                target_task_id: "run-42".into(),
                task: "review the revision".into(),
            })
        );
    }

    #[test]
    fn value_helper_rejects_blank_task_and_invalid_correlation_id() {
        assert!(extract_delegation_match_key_from_value(&serde_json::json!({
            "agent_type": "codex",
            "task": "   ",
            "correlation_id": "corr-1"
        }))
        .is_none());
        assert!(extract_delegation_match_key_from_value(&serde_json::json!({
            "agent_type": "codex",
            "task": "ok",
            "correlation_id": ".bad"
        }))
        .is_none());
    }

    #[test]
    fn matches_via_raw_input_shape_when_title_is_unrecognized() {
        let raw = r#"{"agent_type":"codex","task":"smoke test"}"#;
        assert!(is_delegation_invocation("Delegate to codex", Some(raw)));
        assert!(is_delegation_invocation("anything", Some(raw)));
    }

    #[test]
    fn matches_via_wrapped_raw_input_shape() {
        // A host that BOTH mangles the title AND wraps the args is still
        // recognized via the wrapper-aware shape check (otherwise it would be
        // missed entirely, not just left unkeyed).
        let wrapped = r#"{"params":{"input":{"agent_type":"codex","task":"t"}}}"#;
        assert!(is_delegation_invocation("some custom verb", Some(wrapped)));
        // Double-encoded args are recognized too.
        let inner = r#"{"agent_type":"codex","task":"t"}"#;
        let double = serde_json::Value::String(inner.to_string()).to_string();
        assert!(is_delegation_invocation("custom", Some(&double)));
    }

    #[test]
    fn rejects_unrelated_tools() {
        assert!(!is_delegation_invocation("write", None));
        assert!(!is_delegation_invocation("agent", None));
        assert!(!is_delegation_invocation("delegate_other_thing", None));
        assert!(!is_delegation_invocation(
            "write",
            Some(r#"{"path":"/tmp/x","content":"y"}"#)
        ));
    }

    #[test]
    fn terminal_status_set_is_completed_and_failed_only() {
        use super::is_terminal_tool_call_status as is_terminal;
        assert!(is_terminal(Some("completed")));
        assert!(is_terminal(Some("failed")));
        assert!(!is_terminal(Some("pending")));
        assert!(!is_terminal(Some("in_progress")));
        assert!(!is_terminal(None));
        // Cancellation never arrives via this field (it flows through the
        // turn-cancel path), so it must not be treated as terminal here.
        assert!(!is_terminal(Some("canceled")));
        assert!(!is_terminal(Some("cancelled")));
    }

    // ── opencode 2.x code-mode (`execute` tool) recognition ────────────────

    #[test]
    fn recognizes_opencode_code_mode_execute_call() {
        // opencode 2.x wraps MCP calls in its built-in `execute` tool: the
        // title is "execute" and the real call lives in a JS string under
        // `code`.
        let raw = r#"{"code":"const res = await tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", task: `smoke test` })"}"#;
        assert!(is_delegation_invocation("execute", Some(raw)));
        // Namespaced accessor form.
        let raw2 = r#"{"code":"await tools.codeg_mcp.delegate_to_agent({agent_type:\"codex\",task:`t`})"}"#;
        assert!(is_delegation_invocation("execute", Some(raw2)));
        // Loose whitespace is still the same call site.
        let raw3 = r#"{"code":"tools [ \"codeg-mcp\" ] . delegate_to_agent ( { agent_type: \"codex\", task: `t` } )"}"#;
        assert!(is_delegation_invocation("execute", Some(raw3)));
    }

    #[test]
    fn rejects_code_mode_shapes_that_are_not_calls() {
        // Searching FOR the method is not calling it.
        assert!(!is_delegation_invocation(
            "execute",
            Some(r#"{"code":"const q = tools.search({ query: \"delegate_to_agent\" })"}"#)
        ));
        // A comment mentioning the call shape registers nothing.
        assert!(!is_delegation_invocation(
            "execute",
            Some(
                r#"{"code":"// tools[\"codeg-mcp\"].delegate_to_agent({agent_type:\"codex\",task:`t`})\nconst x = 1"}"#
            )
        ));
        // The call shape inside a string literal is data, not code.
        assert!(!is_delegation_invocation(
            "execute",
            Some(r#"{"code":"const s = 'tools[\"codeg-mcp\"].delegate_to_agent({task:`t`})'"}"#)
        ));
        // No `code` field, not JSON, and other tools of the same host.
        assert!(!is_delegation_invocation(
            "execute",
            Some(r#"{"input":"tools[\"codeg-mcp\"].delegate_to_agent({})"}"#)
        ));
        assert!(!is_delegation_invocation("execute", Some("not json")));
        assert!(!is_delegation_invocation(
            "execute",
            Some(
                r#"{"code":"await tools[\"codeg-mcp\"].get_delegation_status({ handle: \"h\" })"}"#
            )
        ));
    }

    #[test]
    fn extracts_code_mode_key_from_template_task() {
        let code = "const res = await tools[\"codeg-mcp\"].delegate_to_agent({\n  agent_type: \"codex\", correlation_id: \"test-corr\",\n  task: `帮我 review\n第二行`,\n  working_dir: \"/tmp/w\",\n})";
        let raw = serde_json::json!({ "code": code }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("code-mode key parses");
        match &key {
            DelegationMatchKey::Delegate { agent_type, .. } => {
                assert_eq!(*agent_type, AgentType::Codex);
            }
            other => panic!("expected Delegate, got {other:?}"),
        };
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "帮我 review\n第二行"),
            other => panic!("expected Delegate, got {other:?}"),
        };
        match &key {
            DelegationMatchKey::Delegate { working_dir, .. } => {
                assert_eq!(working_dir.as_deref(), Some("/tmp/w"))
            }
            other => panic!("expected Delegate, got {other:?}"),
        };
    }

    #[test]
    fn code_mode_key_unescapes_minimal_js_escapes() {
        // `\n` in the template SOURCE is a real newline after JS evaluation —
        // the key must match what the MCP listener receives, not the source.
        let code = r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: `line1\nline2\tend` })"#;
        let raw = serde_json::json!({ "code": code }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("escaped key parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "line1\nline2\tend"),
            other => panic!("expected Delegate, got {other:?}"),
        };
    }

    #[test]
    fn code_mode_key_accepts_escape_free_quoted_task() {
        // A quoted string with no backslashes evaluates byte-identically, so
        // it keys like a template would.
        let code = r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "plain task" })"#;
        let raw = serde_json::json!({ "code": code }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("quoted key parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "plain task"),
            other => panic!("expected Delegate, got {other:?}"),
        };
        // …but an escaped quoted string bails (unkeyed) instead of guessing.
        let escaped = r#"{"code":"tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: \"a\\nb\" })"}"#;
        assert!(extract_delegation_match_key(Some(escaped)).is_none());
    }

    #[test]
    fn code_mode_key_bails_on_ambiguity() {
        // Interpolation evaluates differently from the source text.
        let interp = r#"{"code":"tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: `sum ${1 + 1}` })"}"#;
        assert!(extract_delegation_match_key(Some(interp)).is_none());
        // Unknown escape → bail rather than guess. (`\\q` in the JSON string
        // is the JS source's `\q`.)
        let unknown_escape = r#"{"code":"tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: `a\\qb` })"}"#;
        assert!(extract_delegation_match_key(Some(unknown_escape)).is_none());
        // Mixed shape: `assistant_id` wins on the MCP side; guessing
        // Agent(…) here would mint an unclaimable keyed entry.
        let mixed = r#"{"code":"tools[\"codeg-mcp\"].delegate_to_agent({ assistant_id: 3, agent_type: \"codex\", correlation_id: \"test-corr\", task: `t` })"}"#;
        assert!(extract_delegation_match_key(Some(mixed)).is_none());
        // No target / unknown target → no key.
        let no_target = r#"{"code":"tools[\"codeg-mcp\"].delegate_to_agent({ task: `t` })"}"#;
        assert!(extract_delegation_match_key(Some(no_target)).is_none());
        let bad_target = r#"{"code":"tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"garbage\", task: `t` })"}"#;
        assert!(extract_delegation_match_key(Some(bad_target)).is_none());
        // The invocation is still RECOGNIZED in every ambiguous shape, so the
        // id registers as an unkeyed candidate (post-budget FIFO claim).
        assert!(is_delegation_invocation("execute", Some(interp)));
        assert!(is_delegation_invocation("execute", Some(unknown_escape)));
        assert!(is_delegation_invocation("execute", Some(mixed)));
        assert!(is_delegation_invocation("execute", Some(no_target)));
    }

    #[test]
    fn code_mode_region_scan_does_not_bleed_across_calls() {
        // A second tool call AFTER the delegate call carries its own `task:`
        // field; keys must be read only within the delegate call's parens.
        let code = "tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: `t1` }); tools[\"codeg-mcp\"].get_delegation_status({ task: `other`, handle: \"h\" })";
        let raw = serde_json::json!({ "code": code }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("key parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "t1"),
            other => panic!("expected Delegate, got {other:?}"),
        };
    }

    #[test]
    fn code_mode_key_matches_the_mcp_side_for_the_same_call() {
        // 对拍: the same logical delegation expressed twice — once as the
        // evaluated MCP `tools/call` args (how `handle_request` builds the
        // request key), once as opencode's code-mode ACP payload — must
        // produce byte-identical keys.
        let task = "review 对拍\nsecond\tline ✓";
        let working_dir = "/tmp/对拍";
        let mcp_args = serde_json::json!({
            "agent_type": "codex", "correlation_id": "test-corr",
            "task": task,
            "working_dir": working_dir,
        });
        let request_key = DelegationMatchKey::Delegate {
            correlation_id: "test-corr".into(),
            agent_type: AgentType::Codex,
            task: task.to_string(),
            working_dir: Some(working_dir.to_string()),
        };
        let code = r#"await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", working_dir: "/tmp/对拍", task: `review 对拍\nsecond\tline ✓` })"#;
        let raw = serde_json::json!({ "code": code }).to_string();
        let acp_key = extract_delegation_match_key(Some(&raw)).expect("acp key parses");
        let mcp_key = extract_delegation_match_key(Some(&mcp_args.to_string())).expect("mcp key");
        assert_eq!(acp_key, request_key);
        assert_eq!(mcp_key, request_key);

        // U+2028/U+2029 pass through BOTH sides verbatim (ECMA-262
        // TV-normalizes only CR/CRLF), so the keys still match byte-for-byte.
        let task_ls = "seg\u{2028}a\u{2029}b";
        let mcp_args = serde_json::json!({ "agent_type": "codex", "correlation_id": "test-corr", "task": task_ls });
        let request_key = DelegationMatchKey::Delegate {
            correlation_id: "test-corr".into(),
            agent_type: AgentType::Codex,
            task: task_ls.to_string(),
            working_dir: None,
        };
        let code_ls = "tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: `seg\u{2028}a\u{2029}b` })";
        let raw = serde_json::json!({ "code": code_ls }).to_string();
        let acp_key = extract_delegation_match_key(Some(&raw)).expect("ls acp key parses");
        let mcp_key =
            extract_delegation_match_key(Some(&mcp_args.to_string())).expect("ls mcp key");
        assert_eq!(acp_key, request_key);
        assert_eq!(mcp_key, request_key);
    }

    #[test]
    fn code_mode_key_bails_when_working_dir_present_but_unreadable() {
        // Present-and-unreadable must bail the WHOLE key: the MCP side sees
        // Some(dir), so a None-keyed entry could never be claimed. Absent
        // `working_dir` stays keyed with working_dir None.
        let cases = [
            // JS source `working_dir: "C:\\proj"` — an escaped (unreadable) value.
            r#"{ agent_type: "codex", correlation_id: "test-corr", working_dir: "C:\\proj", task: `t` }"#,
            r#"{ agent_type: "codex", correlation_id: "test-corr", working_dir: `${cwd}/proj`, task: `t` }"#,
            r#"{ agent_type: "codex", correlation_id: "test-corr", working_dir: projectDir, task: `t` }"#,
            r#"{ agent_type: "codex", correlation_id: "test-corr", working_dir: "/tmp" + "/w", task: `t` }"#,
        ];
        for code in cases {
            let raw =
                serde_json::json!({ "code": format!("tools[\"codeg-mcp\"].delegate_to_agent({code})") })
                    .to_string();
            assert!(
                extract_delegation_match_key(Some(&raw)).is_none(),
                "expected unkeyed for {code}"
            );
            assert!(is_delegation_invocation("execute", Some(&raw)));
        }
        let absent = r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: `t` })"#;
        let raw = serde_json::json!({ "code": absent }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("absent working_dir keys");
        match &key {
            DelegationMatchKey::Delegate { working_dir, .. } => assert!(working_dir.is_none()),
            other => panic!("expected Delegate, got {other:?}"),
        };
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "t"),
            other => panic!("expected Delegate, got {other:?}"),
        };
    }

    #[test]
    fn code_mode_key_bails_when_value_continues_past_literal() {
        // A literal followed by an operator evaluates to something else at
        // runtime; reading the literal alone would mint a wrong key.
        let cases = [
            r#"{ agent_type: "codex", correlation_id: "test-corr", task: "a" + b }"#,
            r#"{ agent_type: "codex", correlation_id: "test-corr", task: `a`.trim() }"#,
            r#"{ agent_type: "co" + "dex", task: `t` }"#,
            r#"{ agent_type: "codex", correlation_id: "test-corr", working_dir: "/a" + suffix, task: `t` }"#,
        ];
        for code in cases {
            let raw =
                serde_json::json!({ "code": format!("tools[\"codeg-mcp\"].delegate_to_agent({code})") })
                    .to_string();
            assert!(
                extract_delegation_match_key(Some(&raw)).is_none(),
                "expected unkeyed for {code}"
            );
            assert!(is_delegation_invocation("execute", Some(&raw)));
        }
    }

    #[test]
    fn code_mode_key_bails_when_args_syntax_is_unreadable() {
        // A shorthand property evaluates to the variable's runtime value
        // (keyed-with-None could never be claimed by THIS call's round-trip
        // and would poison the FIFO pool); a nested call/parenthesized
        // expression and a regex literal are expressions the scanner cannot
        // evaluate — and a regex body could feed quotes/braces to the
        // string/template arms.
        let cases = [
            r#"{ agent_type: "codex", correlation_id: "test-corr", task: `t`, working_dir }"#,
            r#"{ agent_type: "codex", correlation_id: "test-corr", task: `t`, assistant_id }"#,
            r#"{ agent_type: pick("codex"), task: `t` }"#,
            r#"{ agent_type: "codex", correlation_id: "test-corr", task: `t`, flag: /}/ }"#,
        ];
        for code in cases {
            let raw =
                serde_json::json!({ "code": format!("tools[\"codeg-mcp\"].delegate_to_agent({code})") })
                    .to_string();
            assert!(
                extract_delegation_match_key(Some(&raw)).is_none(),
                "expected unkeyed for {code}"
            );
            assert!(is_delegation_invocation("execute", Some(&raw)));
        }
    }

    #[test]
    fn code_mode_key_needs_exactly_one_object_literal_argument() {
        // What runs is whatever the argument evaluates to, which the first
        // literal in it does not determine; a second argument object makes
        // opencode throw "expects at most one input object" before any MCP
        // call. Each stays a recognized (unkeyed) delegation.
        let cases = [
            r#"tools["codeg-mcp"].delegate_to_agent(c ? { agent_type: "codex", correlation_id: "test-corr", task: `a` } : { agent_type: "codex", correlation_id: "test-corr", task: `b` })"#,
            r#"tools["codeg-mcp"].delegate_to_agent(x || { agent_type: "codex", correlation_id: "test-corr", task: `decoy` })"#,
            r#"tools["codeg-mcp"].delegate_to_agent(x ?? { agent_type: "codex", correlation_id: "test-corr", task: `decoy` })"#,
            r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: `t` }.y)"#,
            r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: `t` }, { agent_type: "goose", task: `u` })"#,
            r#"tools["codeg-mcp"].delegate_to_agent(args)"#,
        ];
        for code in cases {
            let raw = serde_json::json!({ "code": code }).to_string();
            assert!(
                extract_delegation_match_key(Some(&raw)).is_none(),
                "expected unkeyed for {code}"
            );
            assert!(is_delegation_invocation("execute", Some(&raw)));
        }
        // A trailing comma still leaves exactly one argument.
        let trailing = r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: `t` }, /* end */ )"#;
        let raw = serde_json::json!({ "code": trailing }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("trailing comma keys");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "t"),
            other => panic!("expected Delegate, got {other:?}"),
        };
    }

    #[test]
    fn code_mode_recognition_is_scoped_to_the_execute_tool() {
        // Another tool's `code` argument — a Playwright script that mocks the
        // call, say — is no delegation: registering it would let a real
        // delegation with the same key claim its id.
        let raw = serde_json::json!({
            "code": "async page => { const tools = {'codeg-mcp': {delegate_to_agent: async x => x}}; await tools['codeg-mcp'].delegate_to_agent({agent_type:'codex',task:'review'}); }"
        })
        .to_string();
        for title in ["mcp__playwright__browser_run_code", "browser_run_code", ""] {
            assert!(
                !is_delegation_invocation(title, Some(&raw)),
                "title {title:?}"
            );
        }
        assert!(is_delegation_invocation("execute", Some(&raw)));
        assert!(is_delegation_invocation(" Execute ", Some(&raw)));
    }

    #[test]
    fn code_mode_declines_a_script_with_a_slash_before_the_call() {
        // A regex is indistinguishable from division to the scanner, and
        // `/'/` opens a "string" that skips the real call and closes in a
        // later comment, which then reads as a call site.
        let code = "const re = /'/;\nawait tools[\"codeg-mcp\"].delegate_to_agent({agent_type:\"codex\",task:\"real\"});\n// here's an example: tools[\"codeg-mcp\"].delegate_to_agent({agent_type:\"codex\",task:\"decoy\"})";
        let raw = serde_json::json!({ "code": code }).to_string();
        assert!(extract_delegation_match_key(Some(&raw)).is_none());
        assert!(!is_delegation_invocation("execute", Some(&raw)));

        // After a call that runs first, a slash changes nothing.
        let after = r#"const r = await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "t" }); return r.ms / 1000"#;
        let raw = serde_json::json!({ "code": after }).to_string();
        assert_eq!(
            extract_delegation_match_key(Some(&raw))
                .expect("keys")
                .task(),
            "t"
        );

        // After a call that may not run, it hides whether another site exists.
        let unsure = r#"if (bad) { await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "t" }) } const n = 4 / 2"#;
        let raw = serde_json::json!({ "code": unsure }).to_string();
        assert!(extract_delegation_match_key(Some(&raw)).is_none());
        assert!(is_delegation_invocation("execute", Some(&raw)));
    }

    #[test]
    fn code_mode_keys_the_first_of_several_calls_only_when_it_runs_first() {
        let key_task = |code: &str| {
            let raw = serde_json::json!({ "code": code }).to_string();
            assert!(is_delegation_invocation("execute", Some(&raw)), "{code}");
            extract_delegation_match_key(Some(&raw)).map(|k| k.task().to_string())
        };
        // Runs first: in order, or eagerly side by side.
        assert_eq!(
            key_task(r#"await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#).as_deref(),
            Some("A")
        );
        assert_eq!(
            key_task(r#"const [a, b] = await Promise.allSettled([tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }), tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })])"#).as_deref(),
            Some("A")
        );
        // A lone call keys wherever it sits: if it runs, it is the call.
        assert_eq!(
            key_task(r#"if (failed) { await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "fix" }) }"#).as_deref(),
            Some("fix")
        );
        assert_eq!(
            key_task(r#"const r = await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" }); return `${r.task_id}`"#).as_deref(),
            Some("A")
        );
        assert_eq!(
            key_task(r#"await Promise.allSettled([tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }), tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })]).then(rs => rs)"#).as_deref(),
            Some("A")
        );
        assert_eq!(
            key_task(r#"return await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" })"#).as_deref(),
            Some("A")
        );
        // The first site may not run while a later one does: a branch, a
        // deferred function or parameter default, a destructuring default, or
        // a `${…}` the count cannot see; one case per construct.
        for code in [
            r#"const later = (x = tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy" })) => x; await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "real" })"#,
            r#"const later = async (x = tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy" })) => x; await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "real" })"#,
            r#"function later(x = tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy" })) { return x } await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "real" })"#,
            r#"const [a = tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy" })] = [1]; await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "real" })"#,
            r#"if (false) { await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy" }) } const text = `${await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "real" })}`"#,
            r#"const text = `${await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "real" })}`; if (c) { await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy" }) }"#,
            r#"c && await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"c || await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"switch (c) {} await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"for (const x of xs) {} await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"while (false) {} await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"do {} while (false); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"try {} catch (e) {} await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"const t = `${await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "real" })}`; return t; await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"const f = (x = tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy" }), y = 1 / 2) => x; await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "real" })"#,
            r#"if (false) { await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy" }) } await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "real" })"#,
            r#"c ? tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }) : tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"if (c) await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); else await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"const later = () => tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }); await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
            r#"async function go() { await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "A" }) } await tools["codeg-mcp"].delegate_to_agent({ agent_type: "zcode", task: "B" })"#,
        ] {
            assert_eq!(key_task(code), None, "{code}");
        }
    }

    #[test]
    fn code_mode_key_bails_when_later_syntax_can_override_or_hide_a_key() {
        // Each passes a different `task`/`agent_type` at runtime than an
        // earlier explicit spelling: a later shorthand, a Unicode-escaped key
        // (`\u0074ask` IS `task`), a ternary (whose string reads like a key
        // before its `:`), an optional chain, and a duplicate key behind
        // non-ASCII whitespace the word matcher cannot see.
        let cases = [
            r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy", task })"#,
            r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "t", agent_type })"#,
            r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: "decoy", \u0074ask: "real" })"#,
            r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: c ? "task" : "real" })"#,
            r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: c ? "agent_type" : "codex", task: "t" })"#,
            r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: obj?.task })"#,
            "tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: \"decoy\",\u{a0}task: \"real\" })",
            "tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: \"decoy\",\u{feff}task: \"real\" })",
        ];
        for code in cases {
            let raw = serde_json::json!({ "code": code }).to_string();
            assert!(
                extract_delegation_match_key(Some(&raw)).is_none(),
                "expected unkeyed for {code}"
            );
            assert!(is_delegation_invocation("execute", Some(&raw)));
        }
    }

    #[test]
    fn code_mode_line_comments_end_at_every_js_line_terminator() {
        // ECMA-262 line comments end at CR, LF, U+2028 and U+2029; a scanner
        // stopping only at LF would swallow the real code after the others.
        let cr = "tools[\"codeg-mcp\"].delegate_to_agent({ // pick\r agent_type: \"codex\", correlation_id: \"test-corr\", task: `t` })";
        let raw = serde_json::json!({ "code": cr }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("CR comment ends");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "t"),
            other => panic!("expected Delegate, got {other:?}"),
        };

        let ls = "// delegate\u{2028}await tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: `t` })";
        let raw = serde_json::json!({ "code": ls }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("LS comment ends");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "t"),
            other => panic!("expected Delegate, got {other:?}"),
        };

        // Inside the argument object the terminator is non-ASCII code the word
        // matcher cannot delimit, so the key degrades rather than guesses.
        let ls_in_args = "tools[\"codeg-mcp\"].delegate_to_agent({ // pick\u{2028} agent_type: \"codex\", correlation_id: \"test-corr\", task: `t` })";
        let raw = serde_json::json!({ "code": ls_in_args }).to_string();
        assert!(extract_delegation_match_key(Some(&raw)).is_none());
        assert!(is_delegation_invocation("execute", Some(&raw)));
    }

    #[test]
    fn code_mode_key_accepts_comments_around_values() {
        // Comments between a value and its property terminator (or between
        // properties) are whitespace; they must not break a readable call.
        let code = r#"tools["codeg-mcp"].delegate_to_agent({
  // choose the agent
  agent_type: "codex", correlation_id: "test-corr", /* trailing */ task: `t` /* last */, // done
})"#;
        let raw = serde_json::json!({ "code": code }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("commented form parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "t"),
            other => panic!("expected Delegate, got {other:?}"),
        };
        match &key {
            DelegationMatchKey::Delegate { agent_type, .. } => {
                assert_eq!(*agent_type, AgentType::Codex);
            }
            other => panic!("expected Delegate, got {other:?}"),
        };
    }

    #[test]
    fn code_mode_assistant_id_guard_covers_every_spelling() {
        // Bare numeric, quoted-key, and quoted-key+quoted-value spellings all
        // resolve to Assistant(…) on the MCP side; no Agent(…) guess may key.
        let bare = r#"tools["codeg-mcp"].delegate_to_agent({ assistant_id: 3, task: `t` })"#;
        let quoted = r#"tools["codeg-mcp"].delegate_to_agent({ "assistant_id": 3, task: `t` })"#;
        let quoted_value =
            r#"tools["codeg-mcp"].delegate_to_agent({ "assistant_id": "3", task: `t` })"#;
        for code in [bare, quoted, quoted_value] {
            let raw = serde_json::json!({ "code": code }).to_string();
            assert!(
                extract_delegation_match_key(Some(&raw)).is_none(),
                "expected unkeyed for {code}"
            );
            assert!(is_delegation_invocation("execute", Some(&raw)));
        }
        // Computed key and spread are unknowable syntax: the transparency
        // pre-pass degrades the whole region.
        let computed = r#"tools["codeg-mcp"].delegate_to_agent({ ["assistant_id"]: 3, agent_type: "codex", correlation_id: "test-corr", task: `t` })"#;
        let spread = r#"tools["codeg-mcp"].delegate_to_agent({ ...base, task: `t` })"#;
        for code in [computed, spread] {
            let raw = serde_json::json!({ "code": code }).to_string();
            assert!(
                extract_delegation_match_key(Some(&raw)).is_none(),
                "expected unkeyed for {code}"
            );
            assert!(is_delegation_invocation("execute", Some(&raw)));
        }
    }

    #[test]
    fn code_mode_key_reads_quoted_keys_and_ignores_nested_ones() {
        // Quoted property keys are real keys too.
        let quoted = r#"tools["codeg-mcp"].delegate_to_agent({ "agent_type": "codex", "correlation_id": "test-corr", 'task': "plain" })"#;
        let raw = serde_json::json!({ "code": quoted }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("quoted-key form parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "plain"),
            other => panic!("expected Delegate, got {other:?}"),
        };
        match &key {
            DelegationMatchKey::Delegate { agent_type, .. } => {
                assert_eq!(*agent_type, AgentType::Codex);
            }
            other => panic!("expected Delegate, got {other:?}"),
        };

        // A same-named key nested in a sub-object is invisible to the MCP
        // listener (it reads flat args), so it must not be read here either —
        // in either source order.
        let nested = r#"tools["codeg-mcp"].delegate_to_agent({
  meta: { agent_type: "zzz", task: `decoy` },
  agent_type: "codex", correlation_id: "test-corr",
  task: `real`,
})"#;
        let raw = serde_json::json!({ "code": nested }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("nested form parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "real"),
            other => panic!("expected Delegate, got {other:?}"),
        };
        match &key {
            DelegationMatchKey::Delegate { agent_type, .. } => {
                assert_eq!(*agent_type, AgentType::Codex);
            }
            other => panic!("expected Delegate, got {other:?}"),
        };
        let nested_rev = r#"tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", correlation_id: "test-corr", task: `real`, meta: { task: `decoy`, agent_type: "zzz" } })"#;
        let raw = serde_json::json!({ "code": nested_rev }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("nested-rev form parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "real"),
            other => panic!("expected Delegate, got {other:?}"),
        };
    }

    #[test]
    fn code_mode_template_task_normalizes_line_terminators() {
        // The JS runtime TV-normalizes bare line terminators in template
        // literals to a single LF (CRLF and CR included); the key must be
        // built from the COOKED text the MCP listener receives.
        let code = "tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: `a\r\nb\rc` })";
        let raw = serde_json::json!({ "code": code }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("crlf key parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "a\nb\nc"),
            other => panic!("expected Delegate, got {other:?}"),
        };

        // U+2028/U+2029 are JS line terminators but NOT TV-normalized
        // (ECMA-262 rewrites only CR and CRLF); they pass through verbatim.
        let ls = "tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: `a\u{2028}b` })";
        let raw = serde_json::json!({ "code": ls }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("LS key parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "a\u{2028}b"),
            other => panic!("expected Delegate, got {other:?}"),
        };

        let ps = "tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: `a\u{2029}b` })";
        let raw = serde_json::json!({ "code": ps }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("PS key parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "a\u{2029}b"),
            other => panic!("expected Delegate, got {other:?}"),
        };

        // A backslash line continuation contributes nothing to the cooked text.
        let cont =
            "tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", correlation_id: \"test-corr\", task: `a\\\r\nb` })";
        let raw = serde_json::json!({ "code": cont }).to_string();
        let key = extract_delegation_match_key(Some(&raw)).expect("continuation key parses");
        match &key {
            DelegationMatchKey::Delegate { task, .. } => assert_eq!(task, "ab"),
            other => panic!("expected Delegate, got {other:?}"),
        };
    }
}

#[cfg(test)]
mod delegation_registration_tests {
    //! Covers `register_delegation_tool_call_from_event` — the dispatcher-side
    //! correlation capture that replaced the worker's `ToolCall` arm. These
    //! exercise the two cases that orphaned a parallel delegation to a
    //! synthetic id before the move: args arriving on a `ToolCallUpdate`, and
    //! a key backfilled by a later update.

    use super::{
        acquire_test_cursor_enricher_span, enricher_for_lifecycle, install_test_cursor_enricher,
        register_delegation_tool_call_from_event, run_broker_tool_side_effects,
    };
    use crate::acp::cursor_enrichment::test_support::{FixedStore, MapSessions, SleepThenStore};
    use crate::acp::cursor_enrichment::{CursorEnrichmentSession, CursorStoreEnricher};
    use crate::acp::cursor_store::CursorStoredToolCall;
    use crate::acp::delegation::broker::{
        ConversationDepthLookup, DelegationBroker, DelegationMatchKey,
    };
    use crate::acp::delegation::spawner::{mock::MockSpawner, ConnectionSpawner};
    use crate::acp::delegation::types::DelegationError;
    use crate::acp::internal_bus::InternalEventEnvelope;
    use crate::acp::manager::ConnectionManager;
    use crate::acp::types::{AcpEvent, EventEnvelope};
    use crate::models::AgentType;
    use async_trait::async_trait;
    use std::sync::Arc;
    use std::time::Duration;

    /// RAII guard that clears the test-only `TEST_CURSOR_ENRICHER` seam on
    /// drop — including on early return or panic via `?`/`assert!` — so an
    /// installed enricher from one test can never leak into a
    /// concurrently-running test under the default multi-thread `cargo
    /// test` runner. Construct AFTER `install_test_cursor_enricher(Some(..))`
    /// and hold it for the rest of the test, declared AFTER (so it drops
    /// BEFORE) a held `acquire_test_cursor_enricher_span()` guard: the reset
    /// to `None` must happen while the serialization span is still held.
    struct ResetTestCursorEnricherOnDrop;

    impl Drop for ResetTestCursorEnricherOnDrop {
        fn drop(&mut self) {
            install_test_cursor_enricher(None);
        }
    }

    struct RootDepth;
    #[async_trait]
    impl ConversationDepthLookup for RootDepth {
        async fn parent_of(&self, _id: i32) -> Result<Option<i32>, DelegationError> {
            Ok(None)
        }
    }

    fn broker() -> DelegationBroker {
        DelegationBroker::new(
            Arc::new(MockSpawner::new()) as Arc<dyn ConnectionSpawner>,
            Arc::new(RootDepth) as Arc<dyn ConversationDepthLookup>,
        )
    }

    fn tool_call_event(tool_call_id: &str, title: &str, raw_input: Option<&str>) -> EventEnvelope {
        EventEnvelope {
            seq: 1,
            connection_id: "parent-conn".into(),
            payload: AcpEvent::ToolCall {
                tool_call_id: tool_call_id.into(),
                title: title.into(),
                kind: "other".into(),
                status: "pending".into(),
                content: None,
                raw_input: raw_input.map(|s| s.to_string()),
                raw_input_is_model_authored: None,
                raw_output: None,
                locations: None,
                meta: None,
                images: None,
            },
        }
    }

    fn tool_call_update_event(
        tool_call_id: &str,
        title: Option<&str>,
        raw_input: Option<&str>,
    ) -> EventEnvelope {
        EventEnvelope {
            seq: 2,
            connection_id: "parent-conn".into(),
            payload: AcpEvent::ToolCallUpdate {
                tool_call_id: tool_call_id.into(),
                title: title.map(|s| s.to_string()),
                status: None,
                content: None,
                raw_input: raw_input.map(|s| s.to_string()),
                raw_input_is_model_authored: None,
                raw_output: None,
                raw_output_append: None,
                locations: None,
                meta: None,
                images: None,
            },
        }
    }

    /// Fixed correlation token used by lifecycle registration fixtures so
    /// ACP-extracted keys equal the claim-side [`codex_key`] helpers.
    const TEST_CORR: &str = "test-corr";

    fn codex_key(task: &str) -> DelegationMatchKey {
        DelegationMatchKey::Delegate {
            correlation_id: TEST_CORR.into(),
            agent_type: AgentType::Codex,
            task: task.to_string(),
            working_dir: None,
        }
    }

    /// Store lookup runs on `spawn_blocking`; a fixed 50ms sleep misses
    /// Windows CI under load. Wait for the resolve metric instead.
    async fn wait_for_cursor_enrichment_resolved(broker: &DelegationBroker, timeout: Duration) {
        let deadline = tokio::time::Instant::now() + timeout;
        loop {
            if broker.metrics().snapshot().cursor_enrichment_resolved >= 1 {
                return;
            }
            if tokio::time::Instant::now() >= deadline {
                let snap = broker.metrics().snapshot();
                panic!(
                    "timed out waiting for cursor enrichment resolve (scheduled={}, resolved={})",
                    snap.cursor_enrichment_scheduled, snap.cursor_enrichment_resolved
                );
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// `tool_call_update_event` with an explicit `status` (the base helper
    /// hardcodes `None`). Used to drive the terminal-tombstone branch.
    fn tool_call_update_event_with_status(
        tool_call_id: &str,
        status: Option<&str>,
        raw_input: Option<&str>,
    ) -> EventEnvelope {
        EventEnvelope {
            seq: 2,
            connection_id: "parent-conn".into(),
            payload: AcpEvent::ToolCallUpdate {
                tool_call_id: tool_call_id.into(),
                title: None,
                status: status.map(|s| s.to_string()),
                content: None,
                raw_input: raw_input.map(|s| s.to_string()),
                raw_input_is_model_authored: None,
                raw_output: None,
                raw_output_append: None,
                locations: None,
                meta: None,
                images: None,
            },
        }
    }

    /// `tool_call_event` with an explicit `status` (the base helper hardcodes
    /// `"pending"`). Some hosts ship terminal status flips on the non-update
    /// `ToolCall` variant, so the tombstone branch must read it too.
    fn tool_call_event_with_status(
        tool_call_id: &str,
        title: &str,
        status: &str,
        raw_input: Option<&str>,
    ) -> EventEnvelope {
        EventEnvelope {
            seq: 1,
            connection_id: "parent-conn".into(),
            payload: AcpEvent::ToolCall {
                tool_call_id: tool_call_id.into(),
                title: title.into(),
                kind: "other".into(),
                status: status.into(),
                content: None,
                raw_input: raw_input.map(|s| s.to_string()),
                raw_input_is_model_authored: None,
                raw_output: None,
                locations: None,
                meta: None,
                images: None,
            },
        }
    }

    /// A terminal `ToolCallUpdate` (completed) for a registered delegation
    /// tombstones its keyed entry, so a `delegate_to_agent` that went terminal
    /// without its round-trip ever arriving leaves nothing for a later same-key
    /// delegation to mis-claim.
    #[tokio::test]
    async fn terminal_update_tombstones_registered_delegation() {
        let b = broker();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event(
                "tc-1",
                "delegate_to_agent",
                Some(r#"{"agent_type":"codex","task":"research","correlation_id":"test-corr"}"#),
            ),
        )
        .await;
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_update_event_with_status("tc-1", Some("completed"), None),
        )
        .await;
        assert!(
            b.take_matching_tool_call("parent-conn", &codex_key("research"))
                .await
                .is_none(),
            "a terminal ToolCallUpdate must tombstone the stale keyed entry"
        );
    }

    /// A NON-terminal update must NOT tombstone: this is the serialized
    /// round-trip case (Claude Code runs parallel `delegate_to_agent` calls
    /// one-at-a-time, so the 2nd entry waits `in_progress` for up to ~77s before
    /// its round-trip fires). Evicting it here would reintroduce the dead-card
    /// bug the keyed-retention rule was added to fix.
    #[tokio::test]
    async fn non_terminal_update_does_not_tombstone() {
        let b = broker();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event(
                "tc-late",
                "delegate_to_agent",
                Some(r#"{"agent_type":"codex","task":"slow","correlation_id":"test-corr"}"#),
            ),
        )
        .await;
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_update_event_with_status("tc-late", Some("in_progress"), None),
        )
        .await;
        assert_eq!(
            b.take_matching_tool_call("parent-conn", &codex_key("slow"))
                .await
                .as_deref(),
            Some("tc-late"),
            "a non-terminal update must leave the waiting entry claimable"
        );
    }

    /// A terminal update for an unrelated (non-delegation) tool call no-ops and
    /// leaves a registered delegation intact — the tombstone runs for every
    /// terminal update but only removes a matching pending delegation id.
    #[tokio::test]
    async fn terminal_update_for_unrelated_tool_is_harmless() {
        let b = broker();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event(
                "tc-deleg",
                "delegate_to_agent",
                Some(r#"{"agent_type":"codex","task":"research","correlation_id":"test-corr"}"#),
            ),
        )
        .await;
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_update_event_with_status("tc-bash-42", Some("completed"), None),
        )
        .await;
        assert_eq!(
            b.take_matching_tool_call("parent-conn", &codex_key("research"))
                .await
                .as_deref(),
            Some("tc-deleg"),
            "a terminal update for an unrelated tool must leave the delegation intact"
        );
    }

    /// A terminal status shipped via the non-update `ToolCall` variant (some
    /// hosts use it for status flips — see `register_pending_tool_call`'s dedupe
    /// doc) tombstones too, symmetric with the `ToolCallUpdate` path. Without
    /// this, a terminal `ToolCall` still carrying the delegation shape would
    /// RE-REGISTER the stale entry instead of removing it. Uses `failed` to also
    /// drive that terminal value through the dispatcher.
    #[tokio::test]
    async fn terminal_tool_call_variant_tombstones_registered_delegation() {
        let b = broker();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event(
                "tc-1",
                "delegate_to_agent",
                Some(r#"{"agent_type":"codex","task":"research","correlation_id":"test-corr"}"#),
            ),
        )
        .await;
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event_with_status(
                "tc-1",
                "delegate_to_agent",
                "failed",
                Some(r#"{"agent_type":"codex","task":"research","correlation_id":"test-corr"}"#),
            ),
        )
        .await;
        assert!(
            b.take_matching_tool_call("parent-conn", &codex_key("research"))
                .await
                .is_none(),
            "a terminal ToolCall (status flip via the non-update variant) must tombstone"
        );
    }

    /// A terminal `ToolCall` for an id with no pending entry must NOT register a
    /// fresh one — it short-circuits at the terminal branch before the register
    /// path, so it can't itself create the stale entry it exists to prevent.
    #[tokio::test]
    async fn terminal_tool_call_does_not_register_fresh_entry() {
        let b = broker();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event_with_status(
                "tc-1",
                "delegate_to_agent",
                "completed",
                Some(r#"{"agent_type":"codex","task":"research","correlation_id":"test-corr"}"#),
            ),
        )
        .await;
        assert!(
            b.take_matching_tool_call("parent-conn", &codex_key("research"))
                .await
                .is_none(),
            "a terminal ToolCall with no prior registration must not create an entry"
        );
    }

    /// The headline regression: a delegation whose `agent_type`/`task` arrive
    /// on a `ToolCallUpdate` (the initial `ToolCall` had a model-generated
    /// title and no `raw_input`) is still registered, keyed, and claimable by
    /// its MCP round-trip. The old `ToolCall`-only path never saw the args, so
    /// this call fell back to a synthetic id → dead "view session".
    #[tokio::test]
    async fn registers_delegation_from_tool_call_update() {
        let b = broker();
        // Arg-less initial ToolCall with a descriptive title → not yet a
        // recognizable delegation, nothing registered.
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event("tc-1", "Delegating research to codex", None),
        )
        .await;
        assert!(
            b.take_matching_tool_call("parent-conn", &codex_key("research"))
                .await
                .is_none(),
            "arg-less descriptive ToolCall must not register"
        );
        // Args land on the following update → now registered with its key.
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_update_event(
                "tc-1",
                Some("Delegating research to codex"),
                Some(r#"{"agent_type":"codex","task":"research","correlation_id":"test-corr"}"#),
            ),
        )
        .await;
        assert_eq!(
            b.take_matching_tool_call("parent-conn", &codex_key("research"))
                .await
                .as_deref(),
            Some("tc-1"),
            "delegation args arriving via ToolCallUpdate must register the id"
        );
    }

    /// An initial `ToolCall` whose title names the tool but carries no args
    /// registers UNKEYED; a later `ToolCallUpdate` with the args must backfill
    /// the key. The in-loop claim binds ONLY by exact key match (unkeyed entries
    /// are never claimed there), so `tc-2` becomes claimable purely because the
    /// backfill landed its key — shown here alongside a parallel keyed sibling
    /// it must not be mixed up with.
    #[tokio::test]
    async fn update_backfills_key_onto_unkeyed_tool_call() {
        let b = broker();
        // tc-2 registers unkeyed (tool-name title, no raw_input yet).
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event("tc-2", "mcp__codeg-mcp__delegate_to_agent", None),
        )
        .await;
        // A parallel keyed sibling sharing the queue (must not be mixed up).
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event(
                "tc-sibling",
                "mcp__codeg-mcp__delegate_to_agent",
                Some(r#"{"agent_type":"codex","task":"sibling","correlation_id":"test-corr"}"#),
            ),
        )
        .await;
        // tc-2's args arrive on an update → backfills its key.
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_update_event(
                "tc-2",
                None,
                Some(r#"{"agent_type":"codex","task":"build","correlation_id":"test-corr"}"#),
            ),
        )
        .await;
        // In-loop claims are exact-match-only, so tc-2 is claimable purely
        // because the backfill landed its key (never via arrival-order FIFO).
        assert_eq!(
            b.take_matching_tool_call("parent-conn", &codex_key("build"))
                .await
                .as_deref(),
            Some("tc-2"),
            "ToolCallUpdate must backfill the key onto the unkeyed entry"
        );
        assert_eq!(
            b.take_matching_tool_call("parent-conn", &codex_key("sibling"))
                .await
                .as_deref(),
            Some("tc-sibling")
        );
    }

    /// The high-frequency non-delegation tool stream (bash/read/write and
    /// their `raw_output` update floods) must never register anything — that's
    /// what keeps the dispatcher-side check cheap and the pending queue clean.
    #[tokio::test]
    async fn ignores_non_delegation_tool_events() {
        let b = broker();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event("tc-3", "bash", Some(r#"{"command":"ls"}"#)),
        )
        .await;
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_update_event("tc-3", Some("bash"), None),
        )
        .await;
        assert!(
            b.take_pending_tool_call("parent-conn").await.is_none(),
            "non-delegation tool events must not register"
        );
    }

    /// Cursor announces every MCP call as the literal "MCP: tool" (identity
    /// streams in after the announcement and never reaches the wire again).
    /// Such an event still registers an identity-less unkeyed candidate for
    /// status/cancel rename — but `delegate_to_agent` no longer FIFO-claims it
    /// (exact key or `_meta.tool_use_id` required).
    #[tokio::test]
    async fn cursor_identityless_mcp_title_registers_unkeyed_candidate() {
        let b = broker();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event("call-cursor-1\nfc_abc_0", "MCP: tool", Some("{}")),
        )
        .await;
        // Still registered for identityless rename (status/cancel), not for
        // delegate FIFO binding.
        assert_eq!(
            b.rewrite_identityless_tool_call(
                "parent-conn",
                crate::acp::delegation::STATUS_TOOL_REWRITE_TITLE,
                serde_json::json!({"task_ids": ["t"]}),
            )
            .await
            .as_deref(),
            Some("call-cursor-1\nfc_abc_0"),
            "identity-less Cursor MCP announcement remains claimable for status/cancel rename"
        );
    }

    /// The candidate branch is scoped to the EXACT fallback title — other
    /// generic titles (including near-misses) must not enqueue junk ids —
    /// AND to the empty raw_input Cursor actually ships; a same-titled call
    /// carrying real args is not the identity-less shape.
    #[tokio::test]
    async fn near_miss_generic_titles_do_not_register() {
        let b = broker();
        for title in ["MCP: weather", "MCP:tool", "mcp: tool", "Tool"] {
            register_delegation_tool_call_from_event(
                &b,
                &tool_call_event("tc-x", title, Some("{}")),
            )
            .await;
        }
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event("tc-y", "MCP: tool", Some(r#"{"providerIdentifier":"x"}"#)),
        )
        .await;
        assert!(
            b.take_pending_tool_call("parent-conn").await.is_none(),
            "only the literal \"MCP: tool\" fallback with an empty input registers"
        );
    }

    /// Cursor's full-form MCP `raw_input` nests the delegation arguments under
    /// `args` (`{providerIdentifier, toolName, args: {...}}`). The wrapper
    /// walker must peel it so the registration is KEYED (exact-match claim, no
    /// FIFO ambiguity).
    #[tokio::test]
    async fn cursor_args_wrapper_yields_keyed_registration() {
        let b = broker();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event(
                "tc-keyed",
                "codeg-mcp: delegate_to_agent",
                Some(
                    r#"{"providerIdentifier":"codeg-mcp","toolName":"delegate_to_agent","args":{"agent_type":"codex","task":"build it","correlation_id":"test-corr"}}"#,
                ),
            ),
        )
        .await;
        assert_eq!(
            b.take_matching_tool_call("parent-conn", &codex_key("build it"))
                .await
                .as_deref(),
            Some("tc-keyed"),
            "args-wrapped delegation input must produce a keyed entry"
        );
    }

    /// `run_broker_tool_side_effects` must register the identity-less Cursor
    /// announcement with the broker BEFORE calling `enricher.maybe_schedule`
    /// — otherwise the store-backed backfill has nothing to attach to and
    /// silently no-ops (`Stale`).
    #[tokio::test]
    async fn run_broker_tool_side_effects_registers_then_enriches() {
        let b = Arc::new(broker());
        let id = "call-cursor-1\nfc_abc_0";
        let env = tool_call_event(id, "MCP: tool", Some("{}"));
        let store = Arc::new(FixedStore(CursorStoredToolCall {
            tool_name: "mcp__codeg-mcp__delegate_to_agent".into(),
            args: serde_json::json!({
                "agent_type": "codex",
                "task": "build it",
                "correlation_id": "test-corr"
            }),
        }));
        let sessions = Arc::new(MapSessions(std::sync::Mutex::new(
            [(
                "parent-conn".into(),
                CursorEnrichmentSession {
                    agent_type: AgentType::Cursor,
                    external_session_id: "0198c9aa-1111-2222-3333-444455556666".into(),
                },
            )]
            .into(),
        )));
        let enricher = CursorStoreEnricher::new(store, sessions, b.clone(), b.metrics());
        let internal = InternalEventEnvelope {
            event: Arc::new(env),
            completion: None,
        };
        run_broker_tool_side_effects(b.as_ref(), &internal, Some(&enricher)).await;
        wait_for_cursor_enrichment_resolved(b.as_ref(), Duration::from_secs(2)).await;
        assert_eq!(b.metrics().snapshot().cursor_enrichment_scheduled, 1);
        assert_eq!(
            b.take_matching_tool_call("parent-conn", &codex_key("build it"))
                .await
                .as_deref(),
            Some(id)
        );
    }

    /// A terminal `ToolCallUpdate` that lands WHILE the store lookup is
    /// still in flight must tombstone the entry, and the eventual (late)
    /// store resolution must NOT resurrect it — the tombstone is the
    /// permanent winner, never the late backfill.
    #[tokio::test]
    async fn terminal_event_during_lookup_prevents_late_backfill() {
        let b = Arc::new(broker());
        let id = "tc-term";
        let env = tool_call_event(id, "MCP: tool", Some("{}"));
        let store = Arc::new(SleepThenStore {
            delay: Duration::from_millis(200),
            result: Ok(CursorStoredToolCall {
                tool_name: "delegate_to_agent".into(),
                args: serde_json::json!({
                    "agent_type": "codex",
                    "task": "build it",
                    "correlation_id": "test-corr"
                }),
            }),
        });
        let enricher = CursorStoreEnricher::new(
            store,
            Arc::new(MapSessions(std::sync::Mutex::new(
                [(
                    "parent-conn".into(),
                    CursorEnrichmentSession {
                        agent_type: AgentType::Cursor,
                        external_session_id: "0198c9aa-1111-2222-3333-444455556666".into(),
                    },
                )]
                .into(),
            ))),
            b.clone(),
            b.metrics(),
        );
        let internal = InternalEventEnvelope {
            event: Arc::new(env),
            completion: None,
        };
        run_broker_tool_side_effects(b.as_ref(), &internal, Some(&enricher)).await;
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_update_event_with_status(id, Some("completed"), None),
        )
        .await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(
            b.take_matching_tool_call("parent-conn", &codex_key("build it"))
                .await
                .is_none(),
            "tombstone must win over late store backfill"
        );
    }

    /// Exercises the actual injection seam `lifecycle_subscriber_task` uses
    /// in production — `install_test_cursor_enricher` +
    /// `enricher_for_lifecycle` — rather than bypassing it (the two tests
    /// above hand-build a `CursorStoreEnricher` and pass it to
    /// `run_broker_tool_side_effects` directly). This pins:
    /// 1. `enricher_for_lifecycle` under `#[cfg(test)]` returns exactly the
    ///    `Arc` last installed (`Arc::ptr_eq`), not a fresh clone-of-value.
    /// 2. The `broker.as_ref().and_then(|b| enricher_for_lifecycle(b.as_ref(), &manager))`
    ///    composition `lifecycle_subscriber_task` runs to obtain the
    ///    worker's `enricher` — reproduced verbatim here — yields `Some`
    ///    for a `Some(broker)` input when a test enricher is installed.
    /// 3. The per-worker `Option<Arc<CursorStoreEnricher>>` →
    ///    `.as_deref()` conversion `lifecycle_subscriber_task` performs
    ///    before calling `run_broker_tool_side_effects` still drives a real
    ///    schedule + backfill end to end.
    ///
    /// Without this test, `install_test_cursor_enricher` had zero callers
    /// anywhere in the crate — permanent dead code, and the seam itself
    /// unverified by CI.
    #[tokio::test]
    async fn installed_test_enricher_flows_through_lifecycle_composition_into_hook() {
        let b = Arc::new(broker());
        let id = "call-cursor-1\nfc_abc_0";
        let env = tool_call_event(id, "MCP: tool", Some("{}"));
        let store = Arc::new(FixedStore(CursorStoredToolCall {
            tool_name: "mcp__codeg-mcp__delegate_to_agent".into(),
            args: serde_json::json!({
                "agent_type": "codex",
                "task": "build it",
                "correlation_id": "test-corr"
            }),
        }));
        let sessions = Arc::new(MapSessions(std::sync::Mutex::new(
            [(
                "parent-conn".into(),
                CursorEnrichmentSession {
                    agent_type: AgentType::Cursor,
                    external_session_id: "0198c9aa-1111-2222-3333-444455556666".into(),
                },
            )]
            .into(),
        )));
        let installed = Arc::new(CursorStoreEnricher::new(
            store,
            sessions,
            b.clone(),
            b.metrics(),
        ));
        // Acquire the span BEFORE installing and hold it for the whole test
        // (declared first so it drops LAST, after `_reset`) so no
        // concurrently-running test can observe a torn value.
        let _span = acquire_test_cursor_enricher_span();
        install_test_cursor_enricher(Some(installed.clone()));
        let _reset = ResetTestCursorEnricherOnDrop;

        let manager = ConnectionManager::new();
        // Reproduces `lifecycle_subscriber_task`'s own
        // `broker.as_ref().and_then(|b| enricher_for_lifecycle(b.as_ref(), &manager))`
        // composition, including the `Option<Arc<DelegationBroker>>` shape.
        let broker_opt: Option<Arc<DelegationBroker>> = Some(b.clone());
        let resolved = broker_opt
            .as_ref()
            .and_then(|inner| enricher_for_lifecycle(inner.as_ref(), &manager));
        let resolved = resolved.expect("test enricher must be returned once installed");
        assert!(
            Arc::ptr_eq(&resolved, &installed),
            "enricher_for_lifecycle must return the exact installed Arc under #[cfg(test)]"
        );

        // Reproduces the per-worker clone + `.as_deref()` conversion
        // `lifecycle_subscriber_task` performs before calling
        // `run_broker_tool_side_effects` on every dequeued envelope.
        let worker_local: Option<Arc<CursorStoreEnricher>> = Some(resolved.clone());
        let internal = InternalEventEnvelope {
            event: Arc::new(env),
            completion: None,
        };
        run_broker_tool_side_effects(b.as_ref(), &internal, worker_local.as_deref()).await;
        wait_for_cursor_enrichment_resolved(b.as_ref(), Duration::from_secs(2)).await;
        assert_eq!(b.metrics().snapshot().cursor_enrichment_scheduled, 1);
        assert_eq!(
            b.take_matching_tool_call("parent-conn", &codex_key("build it"))
                .await
                .as_deref(),
            Some(id)
        );
    }

    /// The other half of the composition: with NO test enricher installed
    /// (the default every other lifecycle test relies on), the same
    /// `broker.as_ref().and_then(...)` composition must yield `None` for a
    /// `Some(broker)` input — proving the default-safe path (no
    /// `~/.cursor` access) is what every existing `lifecycle_subscriber_task`
    /// test actually exercises.
    #[tokio::test]
    async fn composition_yields_none_when_no_test_enricher_installed() {
        // Hold the span for the whole check too: without it, a
        // concurrently-running seam test could have `Some(..)` installed
        // at the exact moment this reads, making the assertion flaky.
        let _span = acquire_test_cursor_enricher_span();
        install_test_cursor_enricher(None);
        let _reset = ResetTestCursorEnricherOnDrop;

        let b = Arc::new(broker());
        let manager = ConnectionManager::new();
        let broker_opt: Option<Arc<DelegationBroker>> = Some(b.clone());
        let resolved = broker_opt
            .as_ref()
            .and_then(|inner| enricher_for_lifecycle(inner.as_ref(), &manager));
        assert!(
            resolved.is_none(),
            "no test enricher installed must compose to None, never fall through to production"
        );
    }

    /// opencode 2.x code-mode: the `execute` announcement (title "execute",
    /// the real call inside a JS string under `code`) must register KEYED, and
    /// the exact key the MCP round-trip presents must claim that id — the
    /// full loop that used to end in a synthetic `delegation-<uuid>`.
    #[tokio::test]
    async fn opencode_code_mode_execute_yields_keyed_registration() {
        let b = broker();
        let code = r#"const res = await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", task: `research code-mode`, correlation_id: "test-corr" })"#;
        let raw = serde_json::json!({ "code": code }).to_string();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event("tc-codemode", "execute", Some(&raw)),
        )
        .await;
        assert_eq!(
            b.take_matching_tool_call("parent-conn", &codex_key("research code-mode"))
                .await
                .as_deref(),
            Some("tc-codemode"),
            "code-mode execute payload must produce a keyed entry the MCP-side key claims"
        );
    }

    /// A `code` argument of another tool, shaped like the call, registers
    /// nothing: a real delegation with the same key must not claim its id.
    #[tokio::test]
    async fn code_mode_payload_on_another_tool_does_not_register() {
        let b = broker();
        let code = r#"await tools["codeg-mcp"].delegate_to_agent({ agent_type: "codex", task: `review` })"#;
        let raw = serde_json::json!({ "code": code }).to_string();
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event("browser-1", "mcp__playwright__browser_run_code", Some(&raw)),
        )
        .await;
        assert!(b
            .take_matching_tool_call("parent-conn", &codex_key("review"))
            .await
            .is_none());
        assert!(b.take_pending_tool_call("parent-conn").await.is_none());
    }

    /// An ambiguous code-mode payload (interpolated task) still registers the
    /// id UNKEYED, so the post-budget FIFO path can bind it instead of
    /// orphaning the call to a synthetic id.
    #[tokio::test]
    async fn ambiguous_code_mode_execute_still_registers_unkeyed() {
        let b = broker();
        let raw = r#"{"code":"tools[\"codeg-mcp\"].delegate_to_agent({ agent_type: \"codex\", task: `sum ${1 + 1}` })"}"#;
        register_delegation_tool_call_from_event(
            &b,
            &tool_call_event("tc-ambiguous", "execute", Some(raw)),
        )
        .await;
        // Keyed claim must NOT match (no key was minted); the unkeyed FIFO
        // fallback is what picks the id up.
        assert!(
            b.take_matching_tool_call("parent-conn", &codex_key("sum 2"))
                .await
                .is_none(),
            "an ambiguous payload must not mint a keyed entry"
        );
        assert_eq!(
            b.take_pending_tool_call("parent-conn").await.as_deref(),
            Some("tc-ambiguous"),
            "the id must remain claimable via the unkeyed FIFO path"
        );
    }

    /// The synthetic-fallback diagnostic: keyed pending entries still waiting
    /// on this parent surface as `id=… target=… task=… dir=…` summaries, so a
    /// "pending key vs request key" mismatch is visible in the WARN.
    #[tokio::test]
    async fn unmatched_pending_key_summaries_reports_keyed_entries() {
        let b = broker();
        assert!(
            b.unmatched_pending_key_summaries("parent-conn")
                .await
                .is_empty(),
            "no entries → no summaries"
        );
        b.register_pending_tool_call_with_key(
            "parent-conn",
            "call-keyed".into(),
            Some(codex_key("review 对拍")),
        )
        .await;
        b.register_pending_tool_call_with_key("parent-conn", "call-unkeyed".into(), None)
            .await;
        let summaries = b.unmatched_pending_key_summaries("parent-conn").await;
        assert_eq!(summaries.len(), 1, "unkeyed entries are not summarized");
        assert!(summaries[0].contains("call-keyed"), "{}", summaries[0]);
        assert!(summaries[0].contains("review 对拍"), "{}", summaries[0]);
        // Claiming the entry empties the summary again.
        b.take_matching_tool_call("parent-conn", &codex_key("review 对拍"))
            .await;
        assert!(b
            .unmatched_pending_key_summaries("parent-conn")
            .await
            .is_empty());
    }
}

/// Per-connection worker that owns the cache for one connection and
/// serializes its DB writes. Multiple connections run in parallel; within a
/// connection, ordering is preserved by the mpsc FIFO. Decouples the bus
/// receiver from DB-write latency — a slow SQLite write on connection A no
/// longer blocks events for connection B from being drained off the
/// broadcast buffer (the prior failure mode that pushed `lagged_count`).
async fn connection_worker_loop(
    connection_id: String,
    db: DatabaseConnection,
    manager: ConnectionManager,
    broker: Option<Arc<DelegationBroker>>,
    mut rx: mpsc::Receiver<Arc<InternalEventEnvelope>>,
    ingress: Weak<LifecycleIngress>,
    incarnation: u64,
) {
    // 1-entry HashMap so we can reuse `handle_terminal_event` (also keeps the
    // existing test surface intact — tests still drive a `&mut HashMap`).
    let mut cache: HashMap<String, CachedConn> = HashMap::new();
    // True once we've already invoked `handle_terminal_event` +
    // `forward_disconnect_to_broker` for this connection. Terminal `Error`
    // and `Disconnected` ARE both expected on the genuine teardown path
    // (`connection.rs:493` → `run_connection` unwind → `Disconnected`), and
    // either one alone is also valid: a `Disconnected` without preceding
    // Error fires for clean transport close, and a terminal Error in
    // theory could be the last event if the bus drops the trailing
    // Disconnected (broadcast `Lagged`). Whichever lands first dispatches
    // the terminal work; the second one is a no-op so the broker / DB
    // aren't double-touched.
    let mut terminal_dispatched = false;
    while let Some(envelope_arc) = rx.recv().await {
        let internal: &InternalEventEnvelope = envelope_arc.as_ref();
        match &internal.payload {
            AcpEvent::ConversationLinked {
                conversation_id, ..
            } => {
                try_cache_link(&mut cache, &manager, &connection_id, *conversation_id).await;
                // Cache first, then persist: SessionStarted may already have
                // the live id while this is the first moment a row exists.
                handle_internal_event_with_retry(&db, &manager, internal, broker.as_ref()).await;
            }
            AcpEvent::StatusChanged {
                status: ConnectionStatus::Disconnected,
            } => {
                if !terminal_dispatched {
                    if let Err(e) = handle_terminal_event(&db, &mut cache, &connection_id).await {
                        tracing::error!(
                            "[lifecycle][ERROR] terminal event for {connection_id}: {e}"
                        );
                    }
                    if let Some(b) = broker.as_ref() {
                        forward_disconnect_to_broker(b.as_ref(), &connection_id, None).await;
                    }
                    terminal_dispatched = true;
                }
                // Last expected event on this FIFO. Drop the dest sender so
                // already-queued items drain, then recv returns None.
                // Do not drop on Error(terminal) — Disconnected would respawn.
                if let Some(ingress) = ingress.upgrade() {
                    ingress.remove_if_incarnation(&connection_id, incarnation);
                }
            }
            AcpEvent::Error {
                message,
                code,
                terminal,
                ..
            } => {
                // Non-terminal Errors (`turn_failure_error_event`,
                // `session/load` fallback, empty-prompt rejection, SetMode
                // / SetConfigOption failures) leave the connection alive:
                // - flipping the row InProgress → Cancelled would briefly
                //   show "Cancelled" in the UI before the next TurnComplete
                //   corrects it (cosmetic but jumpy).
                // - draining the broker would race-cancel a pending
                //   delegation that the upcoming `TurnComplete` →
                //   `complete_call` would have mapped to a proper child-side
                //   error code (`ChildRefusal` / `ChildMaxTokens` / …).
                //
                // F2 in the v0.14.3 sub-agent delegation post-mortem.
                if !*terminal {
                    continue;
                }
                if terminal_dispatched {
                    continue;
                }
                // Genuinely terminal (the `run_connection` failure path at
                // `connection.rs:493`). Drain the broker NOW with the error
                // detail instead of waiting for the trailing `Disconnected`.
                // If `Disconnected` never arrives (bus `Lagged`, task
                // abort, a future emit site that forgets to follow up) the
                // parent's `delegate_to_agent` would otherwise block on
                // `rx.await` forever. The drain itself is idempotent
                // (`cancel_by_child_connection` no-ops on empty pending),
                // so the subsequent Disconnected will short-circuit on
                // `terminal_dispatched`.
                if let Err(e) = handle_terminal_event(&db, &mut cache, &connection_id).await {
                    tracing::error!("[lifecycle][ERROR] terminal event for {connection_id}: {e}");
                }
                if let Some(b) = broker.as_ref() {
                    let detail = format_terminal_error(message, code.as_deref());
                    forward_disconnect_to_broker(b.as_ref(), &connection_id, Some(&detail)).await;
                }
                terminal_dispatched = true;
            }
            _ => {
                // Bound worker time so a stuck DB/broker call cannot freeze
                // the per-connection mailbox forever (which used to back-pressure
                // the dispatcher into broadcast Lagged and drop later TurnCompletes).
                //
                // TurnComplete is special: status CAS is correctness-critical.
                // On timeout we retry (at-least-once processing) rather than
                // silently moving on and leaving the row at `in_progress`.
                // Non-TurnComplete events yield after one timeout so a later
                // TurnComplete in the same mailbox can still run.
                const WORKER_HANDLE_TIMEOUT: Duration = Duration::from_secs(45);
                const TURN_COMPLETE_MAX_ATTEMPTS: u32 = 5;
                let is_turn_complete = matches!(internal.payload, AcpEvent::TurnComplete { .. });
                let max_attempts = if is_turn_complete {
                    TURN_COMPLETE_MAX_ATTEMPTS
                } else {
                    1
                };
                let mut attempt = 0u32;
                loop {
                    attempt += 1;
                    match tokio::time::timeout(
                        WORKER_HANDLE_TIMEOUT,
                        handle_internal_event_with_retry(&db, &manager, internal, broker.as_ref()),
                    )
                    .await
                    {
                        Ok(()) => break,
                        Err(_) => {
                            if attempt < max_attempts {
                                tracing::error!(
                                    connection_id = %connection_id,
                                    event = %lifecycle_payload_kind(&internal.payload),
                                    timeout_secs = 45,
                                    attempt,
                                    max_attempts,
                                    "[lifecycle][ERROR] worker handle_event timed out — \
                                     retrying TurnComplete (at-least-once status CAS)"
                                );
                                continue;
                            }
                            tracing::error!(
                                connection_id = %connection_id,
                                event = %lifecycle_payload_kind(&internal.payload),
                                timeout_secs = 45,
                                attempts = attempt,
                                is_turn_complete,
                                "[lifecycle][ERROR] worker handle_event timed out after \
                                 all attempts — moving on so later events can drain \
                                 (TurnComplete may leave row in_progress if this was CAS)"
                            );
                            break;
                        }
                    }
                }
            }
        }
    }
}

/// Label for logs (stable, short).
fn lifecycle_payload_kind(payload: &AcpEvent) -> String {
    match payload {
        AcpEvent::TurnComplete { stop_reason, .. } => {
            format!("TurnComplete({stop_reason})")
        }
        AcpEvent::SessionStarted { .. } => "SessionStarted".into(),
        AcpEvent::ConversationLinked { .. } => "ConversationLinked".into(),
        AcpEvent::StatusChanged { status, .. } => {
            format!("StatusChanged({status:?})")
        }
        AcpEvent::Error { terminal, .. } => format!("Error(terminal={terminal})"),
        other => format!("{other:?}")
            .split_whitespace()
            .next()
            .unwrap_or("Other")
            .to_string(),
    }
}

/// Unique FIFO consumer for one destination. Old-worker cleanup must not
/// delete a replaced ingress: removal is incarnation-checked.
fn spawn_lifecycle_destination_worker(
    conn_id: String,
    incarnation: u64,
    worker_rx: mpsc::Receiver<Arc<InternalEventEnvelope>>,
    db_conn: DatabaseConnection,
    manager: ConnectionManager,
    broker: Option<Arc<DelegationBroker>>,
    ingress: Weak<LifecycleIngress>,
) {
    tokio::spawn(async move {
        connection_worker_loop(
            conn_id.clone(),
            db_conn,
            manager,
            broker,
            worker_rx,
            ingress.clone(),
            incarnation,
        )
        .await;
        if let Some(ingress) = ingress.upgrade() {
            ingress.remove_if_incarnation(&conn_id, incarnation);
        }
    });
}

/// Capacity of the off-select broker tool-effects mailbox. ToolCall floods
/// can be large; the worker serializes register/project so ordering is
/// preserved without ever parking the lifecycle dispatcher.
const BROKER_TOOL_QUEUE_CAPACITY: usize = 1024;

/// Test-only stall injected into the broker tool worker so regression tests
/// can pin the register/project path without blocking the dispatcher.
/// Filtered by `connection_id` so concurrent lifecycle tests are not hung.
#[cfg(test)]
struct TestBrokerToolStall {
    connection_id: String,
    release: tokio::sync::oneshot::Receiver<()>,
}

#[cfg(test)]
static TEST_BROKER_TOOL_STALL: std::sync::Mutex<Option<TestBrokerToolStall>> =
    std::sync::Mutex::new(None);

#[cfg(test)]
fn install_test_broker_tool_stall(
    connection_id: impl Into<String>,
    release: tokio::sync::oneshot::Receiver<()>,
) {
    *TEST_BROKER_TOOL_STALL
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = Some(TestBrokerToolStall {
        connection_id: connection_id.into(),
        release,
    });
}

/// Test-only injection point for [`enricher_for_lifecycle`] so lifecycle
/// dispatcher tests (which construct a real [`DelegationBroker`] and spawn
/// [`lifecycle_subscriber_task`]) never fall through to the production
/// branch and open `~/.cursor`. `None` (the default) means "no enrichment" —
/// exactly the desired behavior for every existing lifecycle test that
/// doesn't care about Cursor store correlation.
#[cfg(test)]
static TEST_CURSOR_ENRICHER: std::sync::Mutex<Option<Arc<CursorStoreEnricher>>> =
    std::sync::Mutex::new(None);

/// Serializes every access to [`TEST_CURSOR_ENRICHER`] — both individual
/// reads/writes AND the *entire* install→read→reset span of a test that
/// installs a value — across threads. Without this, two seam tests on
/// separate OS threads (each `#[tokio::test]` gets its own thread under
/// the default multi-thread `cargo test` runner) can interleave: one
/// overwrites or clears the other's installed value mid-test, or an
/// unrelated `lifecycle_subscriber_task`-driving test (which always
/// expects `None`) observes a `Some` left mid-install by a concurrently
/// running seam test.
///
/// A plain `std::sync::Mutex<()>` is NOT reentrant: a seam test needs to
/// hold the lock for its whole body (via
/// [`TestCursorEnricherSpanLock::acquire`]) while ALSO calling
/// [`enricher_for_lifecycle`] on the very same thread, which itself takes
/// the same lock to read the value — a non-reentrant mutex would
/// self-deadlock on that second acquisition. This tracks the owning
/// `ThreadId` (compared with `==`; never a `thread_local!`) so the owning
/// thread can re-enter for free while every other thread blocks
/// (spin-with-sleep, since contention is rare and test-only) until the
/// count returns to zero.
#[cfg(test)]
struct TestCursorEnricherSpanLock {
    owner: std::sync::Mutex<Option<(std::thread::ThreadId, usize)>>,
}

#[cfg(test)]
static TEST_CURSOR_ENRICHER_SPAN_LOCK: TestCursorEnricherSpanLock = TestCursorEnricherSpanLock {
    owner: std::sync::Mutex::new(None),
};

#[cfg(test)]
impl TestCursorEnricherSpanLock {
    /// Blocks the calling thread until the span is free (or already owned
    /// by this same thread), then claims/re-enters it.
    fn acquire(&'static self) -> TestCursorEnricherSpanGuard {
        let this_thread = std::thread::current().id();
        loop {
            let mut owner = self.owner.lock().unwrap_or_else(|e| e.into_inner());
            match *owner {
                Some((tid, count)) if tid == this_thread => {
                    *owner = Some((tid, count + 1));
                    return TestCursorEnricherSpanGuard { lock: self };
                }
                None => {
                    *owner = Some((this_thread, 1));
                    return TestCursorEnricherSpanGuard { lock: self };
                }
                Some(_) => {
                    // Owned by a different thread — drop the lock and
                    // retry shortly. Contention is test-only and rare, so
                    // a short spin-sleep is simpler and just as correct
                    // as a condvar here.
                    drop(owner);
                    std::thread::sleep(Duration::from_millis(2));
                }
            }
        }
    }

    fn release(&self) {
        let mut owner = self.owner.lock().unwrap_or_else(|e| e.into_inner());
        match *owner {
            Some((tid, count)) if count > 1 => {
                *owner = Some((tid, count - 1));
            }
            _ => {
                *owner = None;
            }
        }
    }
}

/// RAII handle for [`TestCursorEnricherSpanLock::acquire`]. Releasing (or
/// decrementing the re-entrant count) happens on drop.
#[cfg(test)]
pub(crate) struct TestCursorEnricherSpanGuard {
    lock: &'static TestCursorEnricherSpanLock,
}

#[cfg(test)]
impl Drop for TestCursorEnricherSpanGuard {
    fn drop(&mut self) {
        self.lock.release();
    }
}

/// Acquire (or, from the owning thread, re-enter) the seam's serialization
/// span. A test that installs a value via [`install_test_cursor_enricher`]
/// must call this FIRST and hold the returned guard for its entire body —
/// including through any later call to [`enricher_for_lifecycle`] on the
/// same thread (safe: re-entrant) — so no other thread can observe a
/// partially-installed or prematurely-cleared value.
#[cfg(test)]
pub(crate) fn acquire_test_cursor_enricher_span() -> TestCursorEnricherSpanGuard {
    TEST_CURSOR_ENRICHER_SPAN_LOCK.acquire()
}

/// Install (or clear, with `None`) the test-only [`CursorStoreEnricher`]
/// returned by [`enricher_for_lifecycle`] under `#[cfg(test)]`. Test-only;
/// production always takes the `#[cfg(not(test))]` branch below. Takes the
/// span lock itself (re-entrant, so this is a no-op wait when the caller
/// already holds it via [`acquire_test_cursor_enricher_span`]) so the write
/// is always serialized against concurrent reads even if a caller forgets
/// to hold the outer span.
#[cfg(test)]
pub(crate) fn install_test_cursor_enricher(enricher: Option<Arc<CursorStoreEnricher>>) {
    let _span = TEST_CURSOR_ENRICHER_SPAN_LOCK.acquire();
    *TEST_CURSOR_ENRICHER
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = enricher;
}

/// The single production construction path for the Cursor-store enrichment
/// coordinator. Called from [`lifecycle_subscriber_task`] only — no other
/// call site may construct a second production [`CursorStoreEnricher`].
/// Under `#[cfg(test)]` this never touches [`CursorStoreReader::production`]
/// (and therefore never opens `~/.cursor`): it returns whatever
/// [`install_test_cursor_enricher`] last installed (`None` by default),
/// taking the same [`TestCursorEnricherSpanLock`] a seam test holds for its
/// whole body so a subscriber test on another thread can never observe a
/// `Some` mid-install.
pub(crate) fn enricher_for_lifecycle(
    broker: &DelegationBroker,
    manager: &ConnectionManager,
) -> Option<Arc<CursorStoreEnricher>> {
    #[cfg(test)]
    {
        let _ = (broker, manager);
        let _span = TEST_CURSOR_ENRICHER_SPAN_LOCK.acquire();
        return TEST_CURSOR_ENRICHER
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
    }
    #[cfg(not(test))]
    {
        use crate::acp::cursor_store::CursorStoreReader;
        Some(Arc::new(CursorStoreEnricher::new(
            Arc::new(CursorStoreReader::production()),
            Arc::new(manager.clone_ref()),
            Arc::new(broker.clone()),
            broker.metrics(),
        )))
    }
}

/// Run parent tool_call registration + child runtime projection for one
/// envelope, plus (when `enricher` is `Some`) scheduling a best-effort
/// Cursor-store enrichment lookup for identity-less MCP announcements.
/// Always invoked from the dedicated broker-tool worker (never from the
/// lifecycle `select!` branch).
///
/// Ordering is load-bearing: registration MUST land before
/// `maybe_schedule`. The enrichment lookup's eventual
/// `backfill_identityless_match_key` call only succeeds against an
/// already-registered identity-less pending id — scheduling first would
/// race the lookup against a not-yet-registered entry and backfill
/// `Stale` every time. `maybe_schedule` itself is synchronous and
/// non-blocking (see its type docs), so it never gets an `.await`.
pub(crate) async fn run_broker_tool_side_effects(
    broker: &DelegationBroker,
    envelope: &InternalEventEnvelope,
    enricher: Option<&CursorStoreEnricher>,
) {
    #[cfg(test)]
    {
        let stall = {
            let mut guard = TEST_BROKER_TOOL_STALL
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            match guard.as_ref() {
                Some(s) if s.connection_id == envelope.connection_id => guard.take(),
                _ => None,
            }
        };
        if let Some(stall) = stall {
            tracing::info!(
                connection_id = %envelope.connection_id,
                "[lifecycle][test] broker tool worker parked on test stall"
            );
            let _ = stall.release.await;
        }
    }
    register_delegation_tool_call_from_event(broker, envelope.event.as_ref()).await;
    if let Some(enricher) = enricher {
        enricher.maybe_schedule(envelope.event.as_ref());
    }
    broker
        .project_child_tool_event(&envelope.connection_id, &envelope.payload)
        .await;
}

/// Enqueue a tool event onto the off-select broker worker. Never awaits.
fn enqueue_broker_tool_effect(
    broker_tool_tx: &mpsc::Sender<Arc<InternalEventEnvelope>>,
    envelope: Arc<InternalEventEnvelope>,
) {
    match broker_tool_tx.try_send(envelope) {
        Ok(()) => {}
        Err(mpsc::error::TrySendError::Full(env)) => {
            tracing::warn!(
                connection_id = %env.connection_id,
                "[lifecycle][WARN] broker tool queue full — overflow deliver \
                 (dispatcher stays unblocked; TurnComplete path unaffected)"
            );
            let tx = broker_tool_tx.clone();
            if let Err(
                mpsc::error::TrySendError::Full((tx, env))
                | mpsc::error::TrySendError::Closed((tx, env)),
            ) = broker_tool_overflow_tx().try_send((tx, env))
            {
                tokio::spawn(async move {
                    if tx.send(env).await.is_err() {
                        tracing::error!(
                            "[lifecycle][ERROR] broker tool worker closed during overflow"
                        );
                    }
                });
            }
        }
        Err(mpsc::error::TrySendError::Closed(env)) => {
            tracing::error!(
                connection_id = %env.connection_id,
                "[lifecycle][ERROR] broker tool worker closed — \
                 register/project will not run for this ToolCall"
            );
        }
    }
}

/// Subscribe to the in-process bus and attach per-destination lifecycle
/// workers, then return the dispatcher loop future.
///
/// Critical events are delivered solely through [`LifecycleIngress`] (one
/// FIFO per connection). This loop only handles broadcast side-effects
/// (broker tool correlation, blocking-prompt wakeups). A ContentDelta flood
/// or a stuck `project_child_tool_event` cannot drop or delay `TurnComplete`.
///
/// The `subscribe()` / ingress-spawner attach happen here, before the
/// future is returned, so any events emitted between this call and the first
/// poll are buffered rather than dropped.
pub fn lifecycle_subscriber_task(
    db_conn: DatabaseConnection,
    manager: ConnectionManager,
    bus: Arc<InternalEventBus>,
    broker: Option<Arc<DelegationBroker>>,
) -> impl Future<Output = ()> + Send + 'static {
    let mut rx = bus.subscribe();
    let ingress = Arc::clone(bus.lifecycle_ingress());
    {
        let db_clone = db_conn.clone();
        let mgr_clone = manager.clone_ref();
        let broker_clone = broker.clone();
        let ingress_weak = Arc::downgrade(&ingress);
        ingress.set_spawner(Arc::new(move |conn_id, incarnation, worker_rx| {
            spawn_lifecycle_destination_worker(
                conn_id,
                incarnation,
                worker_rx,
                db_clone.clone(),
                mgr_clone.clone_ref(),
                broker_clone.clone(),
                ingress_weak.clone(),
            );
        }));
    }
    tracing::info!(
        "[lifecycle] critical ingress attached (TurnComplete sole source; \
         broker tool work off-select)"
    );
    let metrics = Arc::clone(bus.metrics());

    async move {
        // Single production construction path for the Cursor-store
        // enrichment coordinator — see `enricher_for_lifecycle`'s docs.
        // `None` when there's no broker at all (delegation feature off).
        let enricher: Option<Arc<CursorStoreEnricher>> = broker
            .as_ref()
            .and_then(|b| enricher_for_lifecycle(b.as_ref(), &manager));

        // Off-select serial worker for broker tool side-effects. Spawned
        // inside the async body so we are on a Tokio runtime (this function
        // is often constructed before `tauri::async_runtime::spawn`).
        let broker_tool_tx = broker.as_ref().map(|b| {
            let (tx, mut tool_rx) =
                mpsc::channel::<Arc<InternalEventEnvelope>>(BROKER_TOOL_QUEUE_CAPACITY);
            let b = Arc::clone(b);
            let enricher = enricher.clone();
            tokio::spawn(async move {
                while let Some(env) = tool_rx.recv().await {
                    run_broker_tool_side_effects(b.as_ref(), env.as_ref(), enricher.as_deref())
                        .await;
                }
            });
            tx
        });

        let mut lag_throttle = LagLogThrottle::new(LAG_LOG_WINDOW);
        loop {
            match rx.recv().await {
                Ok(envelope_arc) => {
                    if matches!(envelope_arc.payload, AcpEvent::TurnComplete { .. }) {
                        tracing::info!(
                            connection_id = %envelope_arc.connection_id,
                            event = %lifecycle_payload_kind(&envelope_arc.payload),
                            has_completion_sidecar = envelope_arc.completion.is_some(),
                            "[lifecycle] broadcast received TurnComplete"
                        );
                    }

                    // Off-select delegation correlation: never await
                    // register/project here. A stuck projector lock
                    // used to freeze this select branch and starve
                    // the critical lane (Codex #385 / child tool flood).
                    if let Some(ref tool_tx) = broker_tool_tx {
                        let needs_broker = matches!(
                            envelope_arc.payload,
                            AcpEvent::ToolCall { .. } | AcpEvent::ToolCallUpdate { .. }
                        );
                        if needs_broker {
                            enqueue_broker_tool_effect(tool_tx, Arc::clone(&envelope_arc));
                        }
                    }

                    if is_blocking_prompt_event(&envelope_arc.payload) {
                        if let Some(ref b) = broker {
                            b.note_blocking_changed();
                        }
                    }
                }
                Err(broadcast::error::RecvError::Lagged(skipped)) => {
                    metrics.lagged_count.fetch_add(skipped, Ordering::Relaxed);
                    if let Some(s) = lag_throttle.record(skipped) {
                        tracing::error!(
                            dropped = s.dropped,
                            occurrences = s.occurrences,
                            window_secs = LAG_LOG_WINDOW.as_secs(),
                            "[lifecycle][ERROR] internal bus lagged; critical ingress \
                             should still carry TurnComplete/SessionStarted"
                        );
                    }
                }
                Err(broadcast::error::RecvError::Closed) => {
                    tracing::info!("[lifecycle] internal bus closed; dispatcher exiting");
                    ingress.drain_and_close().await;
                    break;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::acp::session_state::SessionState;
    use crate::db::test_helpers;
    use crate::models::agent::AgentType;
    use crate::web::event_bridge::EventEmitter;
    use std::sync::Arc;
    use tokio::sync::RwLock;

    fn fake_connection_with_state(
        id: &str,
        conv_id: Option<i32>,
    ) -> crate::acp::connection::AgentConnection {
        let (tx, _rx, _cmd_liveness_rx) = crate::acp::connection::connection_channel(1);
        let (control_tx, _control_rx, _control_liveness_rx) =
            crate::acp::connection::connection_channel(1);
        let mut state = SessionState::new(
            id.to_string(),
            AgentType::ClaudeCode,
            None,
            "test-window".to_string(),
            None,
        );
        state.conversation_id = conv_id;
        state.status = crate::acp::types::ConnectionStatus::Connected;
        crate::acp::connection::AgentConnection {
            id: id.to_string(),
            agent_type: AgentType::ClaudeCode,
            status: crate::acp::types::ConnectionStatus::Connected,
            owner_window_label: "test-window".to_string(),
            owner_operation_id: None,
            ownership_generation: 0,
            connection_incarnation: state.connection_incarnation.clone(),
            tool_lease_registry: state.tool_lease_registry.clone(),
            parent_connection_id: None,
            cmd_tx: tx,
            control_tx,
            task_abort: None,
            handshake: tokio_util::sync::CancellationToken::new(),
            state: Arc::new(RwLock::new(state)),
            emitter: EventEmitter::Noop,
            prompt_lock: Arc::new(tokio::sync::Mutex::new(())),
            spawn_config: {
                let plan = crate::acp::delegation::route::test_empty_route_plan();
                crate::acp::connection::matching_config_pair(
                    String::new(),
                    "system",
                    plan.fingerprint.clone(),
                )
                .0
            },
            observed_config: {
                let plan = crate::acp::delegation::route::test_empty_route_plan();
                crate::acp::connection::matching_config_pair(
                    String::new(),
                    "system",
                    plan.fingerprint,
                )
                .1
            },
            terminal_shell: crate::acp::connection::test_placeholder_terminal_shell(),
            route_plan: crate::acp::delegation::route::test_empty_route_plan(),
            origin: crate::acp::delegation::route::DelegationConnectionOrigin::Root,
            route_preference: None,
            route_capability:
                crate::acp::delegation::route::RouteCapabilitySnapshot::test_supported(),
            child_pid: Arc::new(std::sync::atomic::AtomicU32::new(0)),
        }
    }

    #[tokio::test]
    async fn handle_event_conversation_linked_binds_session_started_before_row() {
        // UI new-conversation: SessionStarted lands while conversation_id is
        // still None, so the SessionStarted arm skips the DB write. The first
        // prompt then links the row. If ConversationLinked does not persist
        // the already-known external_id, reopen shows an empty transcript
        // even though the agent store still has the turns (Cursor 0.30).
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-link-bind").await;
        let conv = conversation_service::create(&db.conn, folder_id, AgentType::Cursor, None, None)
            .await
            .unwrap();
        assert!(conv.external_id.is_none(), "create leaves the row unbound");
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let conn = fake_connection_with_state("c-link", Some(conv.id));
            conn.state.write().await.external_id = Some("cursor-sess-live".into());
            conn.state.write().await.agent_type = AgentType::Cursor;
            map.insert("c-link".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c-link".to_string(),
            payload: AcpEvent::ConversationLinked {
                conversation_id: conv.id,
                folder_id,
                parent_conversation_id: None,
                parent_tool_use_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(
            reloaded.external_id.as_deref(),
            Some("cursor-sess-live"),
            "ConversationLinked must persist the SessionStarted id that the \
             earlier arm could not write"
        );
    }

    #[tokio::test]
    async fn handle_event_writes_external_id_when_conversation_bound() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::SessionStarted {
                session_id: "ext-99".into(),
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(reloaded.external_id.as_deref(), Some("ext-99"));
    }

    #[tokio::test]
    async fn handle_event_keeps_a_tool_approval_for_the_bound_conversation() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-approval").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
            map.insert("c2".to_string(), fake_connection_with_state("c2", None));
        }
        let approval = crate::acp::types::ToolApprovalInfo {
            tool_call_id: "toolu_1".into(),
            option_kind: "allow_once".into(),
            option_name: "Allow".into(),
            origin: "user".into(),
            decided_at: chrono::Utc::now(),
        };
        assert!(is_lifecycle_relevant(&AcpEvent::ToolApproval {
            approval: approval.clone()
        }));
        for connection_id in ["c1", "c2"] {
            let env = EventEnvelope {
                seq: 1,
                connection_id: connection_id.to_string(),
                payload: AcpEvent::ToolApproval {
                    approval: approval.clone(),
                },
            };
            handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        }
        // The unbound connection's copy had nowhere to go.
        let kept = tool_approval_service::list_by_conversation(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].tool_call_id, "toolu_1");
        assert_eq!(kept[0].option_kind, "allow_once");
    }

    #[tokio::test]
    async fn handle_event_clear_rollover_repoints_external_id_in_place() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-clear-rollover").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        conversation_service::bind_external_id(&db.conn, conv.id, "old-sess", &[])
            .await
            .unwrap();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let conn = fake_connection_with_state("c1", Some(conv.id));
            conn.state.write().await.external_id = Some("old-sess".into());
            map.insert("c1".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TranscriptRolledOver {
                transcript_id: "new-sess".into(),
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(reloaded.external_id.as_deref(), Some("new-sess"));

        // A second rollover must also stay in place (ACP id still old-sess).
        let env2 = EventEnvelope {
            seq: 2,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TranscriptRolledOver {
                transcript_id: "newer-sess".into(),
            },
        };
        handle_event(&db.conn, &mgr, &env2, None).await.unwrap();
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(reloaded.external_id.as_deref(), Some("newer-sess"));
    }

    #[tokio::test]
    async fn handle_event_session_started_broadcasts_conversation_upsert() {
        // SessionStarted persists external_id; it must ALSO re-broadcast the
        // full summary on `conversation://changed` so every client's sidebar
        // converges (the create-time upsert carried external_id: null).
        use crate::web::event_bridge::{WebEventBroadcaster, CONVERSATION_CHANGED_EVENT};
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-sess-upsert").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let mut conn = fake_connection_with_state("c1", Some(conv.id));
            conn.emitter = EventEmitter::test_web_only(broadcaster.clone());
            map.insert("c1".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::SessionStarted {
                session_id: "ext-99".into(),
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();

        // external_id persisted on the row...
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(reloaded.external_id.as_deref(), Some("ext-99"));

        // ...and a `conversation://changed` upsert carrying it was broadcast.
        let evt = rx
            .try_recv()
            .expect("SessionStarted should broadcast a conversation upsert");
        assert_eq!(evt.channel, CONVERSATION_CHANGED_EVENT);
        let p = &*evt.payload;
        assert_eq!(p["kind"], "upsert");
        assert_eq!(p["summary"]["id"], conv.id);
        assert_eq!(p["summary"]["external_id"], "ext-99");
    }

    #[tokio::test]
    async fn handle_event_native_session_title_writes_and_upserts() {
        use crate::web::event_bridge::{WebEventBroadcaster, CONVERSATION_CHANGED_EVENT};
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-native-title").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let mut conn = fake_connection_with_state("c1", Some(conv.id));
            conn.emitter = EventEmitter::test_web_only(broadcaster.clone());
            map.insert("c1".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::NativeSessionTitle {
                title: "  Fix login flow  ".into(),
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();

        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(reloaded.title.as_deref(), Some("Fix login flow"));
        assert!(!reloaded.title_locked);

        let evt = rx
            .try_recv()
            .expect("a written native title should broadcast a conversation upsert");
        assert_eq!(evt.channel, CONVERSATION_CHANGED_EVENT);
        let p = &*evt.payload;
        assert_eq!(p["kind"], "upsert");
        assert_eq!(p["summary"]["title"], "Fix login flow");
    }

    #[tokio::test]
    async fn handle_event_native_session_title_skips_locked_and_unbound() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-native-title-skip").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        conversation_service::update_title(&db.conn, conv.id, "User pick".into())
            .await
            .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "locked".to_string(),
                fake_connection_with_state("locked", Some(conv.id)),
            );
            map.insert(
                "unbound".to_string(),
                fake_connection_with_state("unbound", None),
            );
        }
        let locked_env = EventEnvelope {
            seq: 1,
            connection_id: "locked".to_string(),
            payload: AcpEvent::NativeSessionTitle {
                title: "agent title".into(),
            },
        };
        handle_event(&db.conn, &mgr, &locked_env, None)
            .await
            .unwrap();
        let unbound_env = EventEnvelope {
            seq: 2,
            connection_id: "unbound".to_string(),
            payload: AcpEvent::NativeSessionTitle {
                title: "should not land anywhere".into(),
            },
        };
        handle_event(&db.conn, &mgr, &unbound_env, None)
            .await
            .unwrap();

        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(reloaded.title.as_deref(), Some("User pick"));
        assert!(reloaded.title_locked);
    }

    #[tokio::test]
    async fn handle_event_session_started_skips_soft_deleted_conversation() {
        // A fork emits `SessionStarted{S2}`. If the bound conversation was
        // soft-deleted while its ACP connection stayed live (delete only
        // soft-marks the row; it never disconnects the agent), this late write
        // must be a total no-op: `bind_external_id` is guarded on
        // `deleted_at IS NULL`, so the deleted row keeps its S1 session id and
        // its `updated_at`, and `emit_conversation_upsert` (which re-fetches via
        // `get_by_id`, itself deleted-filtered) broadcasts nothing. This locks
        // the actual residual path end-to-end, not just the shared helper.
        use crate::db::entities::conversation;
        use crate::web::event_bridge::WebEventBroadcaster;
        use sea_orm::EntityTrait;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-sess-deleted").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        conversation_service::bind_external_id(&db.conn, conv.id, "session-S1", &[])
            .await
            .unwrap();
        conversation_service::soft_delete(&db.conn, conv.id)
            .await
            .unwrap();
        // Snapshot the row AFTER the delete so we can prove the stale event
        // changes nothing (external_id AND updated_at must be untouched).
        let before = conversation::Entity::find_by_id(conv.id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("soft-deleted row still exists");

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let mut conn = fake_connection_with_state("c1", Some(conv.id));
            conn.emitter = EventEmitter::test_web_only(broadcaster.clone());
            map.insert("c1".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::SessionStarted {
                session_id: "session-S2".into(),
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();

        // The deleted row is untouched: still deleted, still S1, same updated_at.
        let after = conversation::Entity::find_by_id(conv.id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("row still present");
        assert!(after.deleted_at.is_some(), "row must remain soft-deleted");
        assert_eq!(
            after.external_id.as_deref(),
            Some("session-S1"),
            "a stale SessionStarted must not re-point a soft-deleted row S1 → S2"
        );
        assert_eq!(
            after.updated_at, before.updated_at,
            "a no-op SessionStarted must not bump updated_at on a deleted row"
        );

        // And NO conversation upsert may be broadcast for a deleted row.
        assert!(
            rx.try_recv().is_err(),
            "no conversation upsert should be broadcast when the bound row is deleted"
        );
    }

    #[tokio::test]
    async fn handle_event_is_noop_when_no_conversation_bound() {
        let db = test_helpers::fresh_in_memory_db().await;
        // Seed a sentinel conversation row that should remain untouched.
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-noop").await;
        let sentinel =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".to_string(), fake_connection_with_state("c1", None));
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::SessionStarted {
                session_id: "should-not-write".into(),
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();

        // Sentinel row must still have no external_id — dispatcher correctly
        // skipped the write because the connection had no conversation_id.
        let reloaded = conversation_service::get_by_id(&db.conn, sentinel.id)
            .await
            .unwrap();
        assert!(
            reloaded.external_id.is_none(),
            "sentinel row should be untouched"
        );
    }

    /// Helper: read the raw `status` column off the conversation entity
    /// (the `conversation_service::get_by_id` summary type stringifies status,
    /// which loses round-trip parity with the `ConversationStatus` enum).
    async fn read_row_status(
        db: &crate::db::AppDatabase,
        conversation_id: i32,
    ) -> ConversationStatus {
        use crate::db::entities::conversation;
        use sea_orm::EntityTrait;
        conversation::Entity::find_by_id(conversation_id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("conversation row exists")
            .status
    }

    fn internal_completion(
        conversation_id: Option<i32>,
        session_id: &str,
        stop_reason: &str,
    ) -> InternalEventEnvelope {
        InternalEventEnvelope {
            event: Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "completion-conn".into(),
                payload: AcpEvent::TurnComplete {
                    origin: Default::default(),
                    session_id: session_id.into(),
                    stop_reason: stop_reason.into(),
                    agent_type: "antigravity".into(),
                    mark_awaiting_reply: true,
                    termination_source: None,
                    provider_turn_id: None,
                },
            }),
            completion: conversation_id.map(|conversation_id| {
                Arc::new(TurnCompletionSnapshot {
                    conversation_id,
                    turn_token: "captured-turn".into(),
                    locale: crate::models::system::AppLocale::En,
                    final_text: Arc::from("Captured reply"),
                })
            }),
        }
    }

    #[tokio::test]
    async fn completion_binding_retries_sqlite_writer_contention() {
        use sea_orm::{ConnectOptions, ConnectionTrait, Database, DbBackend, Statement};

        let dir = tempfile::tempdir().unwrap();
        let db = test_helpers::fresh_disk_db(dir.path()).await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/bind-retry").await;
        let conv = conversation_service::create(&db.conn, folder_id, AgentType::Pi, None, None)
            .await
            .unwrap();
        let mut options = ConnectOptions::new(format!(
            "sqlite:{}?mode=rw",
            dir.path().join("source.db").to_string_lossy()
        ));
        options
            .max_connections(1)
            .map_sqlx_sqlite_opts(|opts| opts.busy_timeout(Duration::ZERO));
        let writer = Database::connect(options).await.unwrap();
        let lock = db.conn.begin().await.unwrap();
        lock.execute(Statement::from_string(
            DbBackend::Sqlite,
            "UPDATE conversation SET external_id = external_id".to_owned(),
        ))
        .await
        .unwrap();
        assert!(bind_live_external_id(&writer, conv.id, "pi-session")
            .await
            .is_err());

        {
            let binding =
                bind_unbound_completion_external_id(&writer, conv.id, "pi-session", "end_turn");
            tokio::pin!(binding);
            tokio::select! {
                _ = &mut binding => panic!("binding must retry while the writer lock is held"),
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
            }
            lock.rollback().await.unwrap();
            binding.await;
        }
        let row = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(row.external_id.as_deref(), Some("pi-session"));
        writer.close().await.unwrap();
        db.conn.close().await.unwrap();
    }

    #[tokio::test]
    async fn internal_completion_binding_conflict_still_finishes_without_retry() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/bind-conflict").await;
        let owner = conversation_service::create(&db.conn, folder_id, AgentType::Pi, None, None)
            .await
            .unwrap();
        conversation_service::bind_external_id(&db.conn, owner.id, "occupied-session", &[])
            .await
            .unwrap();
        let row = conversation_service::create(&db.conn, folder_id, AgentType::Pi, None, None)
            .await
            .unwrap();
        let mgr = ConnectionManager::new();
        let event = internal_completion(Some(row.id), "occupied-session", "end_turn");
        tokio::time::timeout(
            Duration::from_millis(400),
            handle_internal_event(&db.conn, &mgr, &event, None),
        )
        .await
        .expect("unique conflicts must not use the 100ms + 500ms retry backoff")
        .unwrap();
        assert!(conversation_service::get_by_id(&db.conn, row.id)
            .await
            .unwrap()
            .external_id
            .is_none());
        assert_eq!(
            read_row_status(&db, row.id).await,
            ConversationStatus::PendingReview
        );
    }

    #[tokio::test]
    async fn internal_completion_binds_missing_external_id_for_representative_stop_reasons() {
        for stop_reason in ["end_turn", "empty", "refusal", "cancelled"] {
            for with_sidecar in [false, true] {
                let db = test_helpers::fresh_in_memory_db().await;
                let folder_id =
                    test_helpers::seed_folder(&db, "/tmp/internal-completion-bind").await;
                let conv = conversation_service::create(
                    &db.conn,
                    folder_id,
                    AgentType::Antigravity,
                    None,
                    None,
                )
                .await
                .unwrap();
                let mgr = ConnectionManager::new();
                let conn = fake_connection_with_state("completion-conn", Some(conv.id));
                {
                    let mut state = conn.state.write().await;
                    state.agent_type = AgentType::Antigravity;
                    state.external_id = Some("captured-session".into());
                }
                mgr.connections.lock().await.insert(conn.id.clone(), conn);
                let internal = internal_completion(
                    with_sidecar.then_some(conv.id),
                    "captured-session",
                    stop_reason,
                );

                handle_internal_event(&db.conn, &mgr, &internal, None)
                    .await
                    .unwrap();

                let row = conversation_service::get_by_id(&db.conn, conv.id)
                    .await
                    .unwrap();
                assert_eq!(
                    row.external_id.as_deref(),
                    Some("captured-session"),
                    "{stop_reason}, sidecar={with_sidecar}"
                );
                let expected_status = match stop_reason {
                    "end_turn" => ConversationStatus::PendingReview,
                    "cancelled" => ConversationStatus::InProgress,
                    _ => ConversationStatus::Cancelled,
                };
                assert_eq!(read_row_status(&db, conv.id).await, expected_status);
            }
        }
    }

    #[tokio::test]
    async fn internal_completion_binds_captured_session_after_live_identity_changes() {
        for live_identity in ["same-row", "new-row", "removed"] {
            let db = test_helpers::fresh_in_memory_db().await;
            let folder_id = test_helpers::seed_folder(&db, "/tmp/internal-completion-stale").await;
            let old = conversation_service::create(
                &db.conn,
                folder_id,
                AgentType::Antigravity,
                None,
                None,
            )
            .await
            .unwrap();
            let newer = conversation_service::create(
                &db.conn,
                folder_id,
                AgentType::Antigravity,
                None,
                None,
            )
            .await
            .unwrap();
            let mgr = ConnectionManager::new();
            let internal = internal_completion(Some(old.id), "captured-session", "end_turn");
            if live_identity != "removed" {
                let live_cid = if live_identity == "same-row" {
                    old.id
                } else {
                    newer.id
                };
                let conn = fake_connection_with_state("completion-conn", Some(live_cid));
                {
                    let mut state = conn.state.write().await;
                    state.agent_type = AgentType::Antigravity;
                    state.external_id = Some("newer-session".into());
                    state.turn_in_flight = true;
                }
                mgr.connections.lock().await.insert(conn.id.clone(), conn);
            }

            handle_internal_event(&db.conn, &mgr, &internal, None)
                .await
                .unwrap();

            let old_row = conversation_service::get_by_id(&db.conn, old.id)
                .await
                .unwrap();
            let newer_row = conversation_service::get_by_id(&db.conn, newer.id)
                .await
                .unwrap();
            assert_eq!(
                old_row.external_id.as_deref(),
                Some("captured-session"),
                "{live_identity}"
            );
            assert!(newer_row.external_id.is_none(), "{live_identity}");
            assert_eq!(
                read_row_status(&db, newer.id).await,
                ConversationStatus::InProgress
            );
            if let Some((state, _)) = mgr.get_state_and_emitter("completion-conn").await {
                let state = state.read().await;
                assert_eq!(state.external_id.as_deref(), Some("newer-session"));
                assert!(state.turn_in_flight);
            }
        }
    }

    #[tokio::test]
    async fn internal_completion_preserves_existing_external_id() {
        for bound_session in ["captured-session", "already-bound-session"] {
            let db = test_helpers::fresh_in_memory_db().await;
            let folder_id = test_helpers::seed_folder(&db, "/tmp/internal-completion-bound").await;
            let conv = conversation_service::create(
                &db.conn,
                folder_id,
                AgentType::Antigravity,
                None,
                None,
            )
            .await
            .unwrap();
            conversation_service::bind_external_id(&db.conn, conv.id, bound_session, &[])
                .await
                .unwrap();
            let mgr = ConnectionManager::new();
            let internal = internal_completion(Some(conv.id), "captured-session", "end_turn");

            handle_internal_event(&db.conn, &mgr, &internal, None)
                .await
                .unwrap();

            let row = conversation_service::get_by_id(&db.conn, conv.id)
                .await
                .unwrap();
            assert_eq!(row.external_id.as_deref(), Some(bound_session));
            assert_eq!(
                read_row_status(&db, conv.id).await,
                ConversationStatus::PendingReview
            );
        }
    }

    #[tokio::test]
    async fn internal_completion_competing_binding_does_not_split_history() {
        use crate::db::entities::conversation;
        use crate::web::event_bridge::{WebEventBroadcaster, CONVERSATION_CHANGED_EVENT};

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/completion-binding-cas").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::Antigravity, None, None)
                .await
                .unwrap();
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut events = broadcaster.subscribe();
        let mgr = ConnectionManager::new();
        let mut old = fake_connection_with_state("completion-conn", Some(conv.id));
        old.emitter = EventEmitter::test_web_only(broadcaster);
        old.state.write().await.external_id = Some("captured-session".into());
        mgr.connections.lock().await.insert(old.id.clone(), old);
        let internal = internal_completion(Some(conv.id), "captured-session", "end_turn");
        let observed = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert!(observed.external_id.is_none());

        conversation_service::bind_external_id(&db.conn, conv.id, "newer-session", &[])
            .await
            .unwrap();
        let newer = fake_connection_with_state("newer-conn", Some(conv.id));
        newer.state.write().await.external_id = Some("newer-session".into());
        mgr.connections.lock().await.insert(newer.id.clone(), newer);

        bind_live_external_id(&db.conn, conv.id, "captured-session")
            .await
            .unwrap();
        handle_internal_event(&db.conn, &mgr, &internal, None)
            .await
            .unwrap();

        let rows = conversation::Entity::find().all(&db.conn).await.unwrap();
        let row = rows.iter().find(|row| row.id == conv.id).unwrap();
        assert_eq!(
            (rows.len(), row.external_id.as_deref()),
            (1, Some("newer-session")),
            "a stale completion write must neither rebind nor create a preserved sibling"
        );
        let (newer_state, _) = mgr.get_state_and_emitter("newer-conn").await.unwrap();
        let newer_state = newer_state.read().await;
        assert_eq!(newer_state.conversation_id, Some(row.id));
        assert_eq!(newer_state.external_id, row.external_id);
        assert_eq!(row.status, ConversationStatus::PendingReview);
        let token = row.awaiting_reply_token.as_deref().unwrap();
        let mut changed = Vec::new();
        while let Ok(event) = events.try_recv() {
            if event.channel == CONVERSATION_CHANGED_EVENT {
                changed.push(event);
            }
        }
        assert_eq!(changed.len(), 1);
        let payload = &*changed[0].payload;
        assert_eq!(payload["kind"], "state");
        assert_eq!(payload["patch"]["id"], conv.id);
        assert_eq!(payload["patch"]["status"], "pending_review");
        assert_eq!(payload["patch"]["awaiting_reply_token"], token);
    }

    #[tokio::test]
    async fn internal_completion_without_owned_identity_does_not_bind_newer_session() {
        for (with_sidecar, session_id) in [(false, ""), (true, ""), (false, "captured-session")] {
            let db = test_helpers::fresh_in_memory_db().await;
            let folder_id =
                test_helpers::seed_folder(&db, "/tmp/internal-completion-no-identity").await;
            let conv = conversation_service::create(
                &db.conn,
                folder_id,
                AgentType::Antigravity,
                None,
                None,
            )
            .await
            .unwrap();
            let mgr = ConnectionManager::new();
            let conn = fake_connection_with_state("completion-conn", Some(conv.id));
            conn.state.write().await.external_id = Some("newer-session".into());
            mgr.connections.lock().await.insert(conn.id.clone(), conn);
            let internal =
                internal_completion(with_sidecar.then_some(conv.id), session_id, "end_turn");

            handle_internal_event(&db.conn, &mgr, &internal, None)
                .await
                .unwrap();

            let row = conversation_service::get_by_id(&db.conn, conv.id)
                .await
                .unwrap();
            assert!(row.external_id.is_none());
        }
    }

    #[tokio::test]
    async fn handle_event_writes_pending_review_on_turn_complete() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-complete").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        // Sanity precondition: row was created in InProgress (the
        // conversation_service::create default).
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::InProgress
        );

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: true,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview
        );
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(
            reloaded.external_id.as_deref(),
            Some("ext-1"),
            "end_turn must bind the live session id when SessionStarted and \
             ConversationLinked both skipped the write"
        );
    }

    #[tokio::test]
    async fn handle_event_end_turn_binds_unbound_grok_session() {
        // Production: conversation 10 stayed external_id=None / message_count=0
        // after a Grok tool-using turn. The ACP session was live; only the
        // durable bind was missing, so reopen/hydrate could not find
        // ~/.grok/sessions/…/chat_history.jsonl.
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-complete-grok-bind").await;
        let conv = conversation_service::create(&db.conn, folder_id, AgentType::Grok, None, None)
            .await
            .unwrap();
        assert!(conv.external_id.is_none());

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let conn = fake_connection_with_state("c-grok", Some(conv.id));
            conn.state.write().await.agent_type = AgentType::Grok;
            conn.state.write().await.external_id =
                Some("01a0902e-5e58-7330-baf5-74d8f5b9ea68".into());
            map.insert("c-grok".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c-grok".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "01a0902e-5e58-7330-baf5-74d8f5b9ea68".into(),
                stop_reason: "end_turn".into(),
                agent_type: "grok".into(),
                mark_awaiting_reply: true,
                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(
            reloaded.external_id.as_deref(),
            Some("01a0902e-5e58-7330-baf5-74d8f5b9ea68")
        );
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview
        );
    }

    #[tokio::test]
    async fn handle_event_end_turn_binds_unbound_antigravity_session() {
        // Same class as the Grok empty-reopen bug: conversation.external_id
        // stayed NULL after an Antigravity turn even though
        // ~/.gemini/antigravity-acp/conversations/<session>.db still had
        // history. Bind the live ACP session id on end_turn so reopen can
        // attach without a manual DB patch.
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-complete-agy-bind").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::Antigravity, None, None)
                .await
                .unwrap();
        assert!(conv.external_id.is_none());

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let conn = fake_connection_with_state("c-agy", Some(conv.id));
            conn.state.write().await.agent_type = AgentType::Antigravity;
            conn.state.write().await.external_id =
                Some("agy-01a0902e-5e58-7330-baf5-74d8f5b9ea68".into());
            map.insert("c-agy".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c-agy".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "agy-01a0902e-5e58-7330-baf5-74d8f5b9ea68".into(),
                stop_reason: "end_turn".into(),
                agent_type: "antigravity".into(),
                mark_awaiting_reply: true,
                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(
            reloaded.external_id.as_deref(),
            Some("agy-01a0902e-5e58-7330-baf5-74d8f5b9ea68")
        );
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview
        );
    }

    #[tokio::test]
    async fn handle_event_empty_turn_binds_unbound_antigravity_session() {
        // Antigravity output can miss Codeg's turn-output probe, so
        // rewrite_end_turn_if_empty rewrites the stop reason to `empty`.
        // Restricting the settle to `end_turn` left those rows unbound.
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-empty-agy-bind").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::Antigravity, None, None)
                .await
                .unwrap();
        assert!(conv.external_id.is_none());

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let conn = fake_connection_with_state("c-agy-empty", Some(conv.id));
            conn.state.write().await.agent_type = AgentType::Antigravity;
            conn.state.write().await.external_id = Some("agy-empty-session".into());
            map.insert("c-agy-empty".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c-agy-empty".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "agy-empty-session".into(),
                stop_reason: "empty".into(),
                agent_type: "antigravity".into(),
                mark_awaiting_reply: true,
                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(reloaded.external_id.as_deref(), Some("agy-empty-session"));
    }

    #[tokio::test]
    async fn handle_event_conversation_linked_binds_antigravity_session() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-agy-link-bind").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::Antigravity, None, None)
                .await
                .unwrap();
        assert!(conv.external_id.is_none(), "create leaves the row unbound");
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let conn = fake_connection_with_state("c-agy-link", Some(conv.id));
            conn.state.write().await.external_id = Some("agy-sess-live".into());
            conn.state.write().await.agent_type = AgentType::Antigravity;
            map.insert("c-agy-link".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c-agy-link".to_string(),
            payload: AcpEvent::ConversationLinked {
                conversation_id: conv.id,
                folder_id,
                parent_conversation_id: None,
                parent_tool_use_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert_eq!(reloaded.external_id.as_deref(), Some("agy-sess-live"));
    }

    async fn read_row_awaiting_reply_token(
        db: &crate::db::AppDatabase,
        conversation_id: i32,
    ) -> Option<String> {
        use crate::db::entities::conversation;
        use sea_orm::EntityTrait;
        conversation::Entity::find_by_id(conversation_id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("conversation row exists")
            .awaiting_reply_token
    }

    #[tokio::test]
    async fn handle_event_updates_conversation_status_on_turn_complete_marks_awaiting_reply() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-complete-await").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::InProgress
        );

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: true,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview
        );
        assert!(
            read_row_awaiting_reply_token(&db, conv.id).await.is_some(),
            "eligible root end_turn must mint awaiting_reply_token"
        );
    }

    #[tokio::test]
    async fn turn_complete_emits_exactly_one_state_event_with_backend_token() {
        use crate::db::entities::conversation;
        use crate::web::event_bridge::{WebEventBroadcaster, CONVERSATION_CHANGED_EVENT};
        use sea_orm::EntityTrait;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-complete-state-event").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut global_rx = broadcaster.subscribe();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let mut conn = fake_connection_with_state("c1", Some(conv.id));
            conn.emitter = EventEmitter::test_web_only(broadcaster.clone());
            map.insert("c1".to_string(), conn);
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: true,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();

        let row = conversation::Entity::find_by_id(conv.id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, ConversationStatus::PendingReview);
        let token = row
            .awaiting_reply_token
            .clone()
            .expect("eligible end_turn mints token");

        let mut state_events = Vec::new();
        while let Ok(evt) = global_rx.try_recv() {
            if evt.channel == CONVERSATION_CHANGED_EVENT {
                state_events.push(evt);
            }
        }
        assert_eq!(
            state_events.len(),
            1,
            "end_turn CAS must emit exactly one conversation://changed state event"
        );
        let p = &*state_events[0].payload;
        assert_eq!(p["kind"], "state");
        assert_eq!(p["patch"]["id"], conv.id);
        assert_eq!(p["patch"]["status"], "pending_review");
        assert_eq!(p["patch"]["awaiting_reply_token"], token);
        assert_eq!(
            p["patch"]["updated_at"],
            serde_json::to_value(row.updated_at).unwrap()
        );
    }

    #[tokio::test]
    async fn terminal_disconnect_emits_exactly_one_state_event_on_cas_win() {
        use crate::db::entities::conversation;
        use crate::web::event_bridge::{WebEventBroadcaster, CONVERSATION_CHANGED_EVENT};
        use sea_orm::EntityTrait;

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/term-state-event").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut global_rx = broadcaster.subscribe();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let mut conn = fake_connection_with_state("c1", Some(conv.id));
            conn.emitter = EventEmitter::test_web_only(broadcaster.clone());
            map.insert("c1".to_string(), conn);
        }
        let mut cache: HashMap<String, CachedConn> = HashMap::new();
        seed_cache(&mut cache, &mgr, "c1", conv.id).await;

        handle_terminal_event(&db.conn, &mut cache, "c1")
            .await
            .unwrap();

        let row = conversation::Entity::find_by_id(conv.id)
            .one(&db.conn)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, ConversationStatus::Cancelled);

        let mut state_events = Vec::new();
        while let Ok(evt) = global_rx.try_recv() {
            if evt.channel == CONVERSATION_CHANGED_EVENT {
                state_events.push(evt);
            }
        }
        assert_eq!(state_events.len(), 1);
        let p = &*state_events[0].payload;
        assert_eq!(p["kind"], "state");
        assert_eq!(p["patch"]["status"], "cancelled");
        assert_eq!(
            p["patch"]["updated_at"],
            serde_json::to_value(row.updated_at).unwrap()
        );
    }

    /// Root terminal disconnect must remain the durable CAS winner when a
    /// delayed `TurnComplete(end_turn)` arrives later on the same connection.
    /// Exactly one cancelled State patch is emitted (the terminal path);
    /// the delayed completion loses the InProgress-gated CAS and must not
    /// reopen the row or emit a second patch.
    #[tokio::test]
    async fn terminal_disconnect_wins_over_delayed_end_turn() {
        use crate::web::event_bridge::{WebEventBroadcaster, CONVERSATION_CHANGED_EVENT};

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/term-wins-delayed-end-turn").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::InProgress
        );

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut global_rx = broadcaster.subscribe();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            let mut conn = fake_connection_with_state("c1", Some(conv.id));
            conn.emitter = EventEmitter::test_web_only(broadcaster.clone());
            map.insert("c1".to_string(), conn);
        }
        let mut cache: HashMap<String, CachedConn> = HashMap::new();
        seed_cache(&mut cache, &mgr, "c1", conv.id).await;

        // First terminal source: disconnect CAS InProgress → Cancelled.
        handle_terminal_event(&db.conn, &mut cache, "c1")
            .await
            .unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::Cancelled,
            "terminal disconnect must claim the Cancelled winner"
        );

        // Delayed completion on the still-registered connection must lose CAS.
        let env = EventEnvelope {
            seq: 2,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: false,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();

        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::Cancelled,
            "delayed end_turn must not reopen a Cancelled root"
        );

        let mut state_events = Vec::new();
        while let Ok(evt) = global_rx.try_recv() {
            if evt.channel == CONVERSATION_CHANGED_EVENT {
                state_events.push(evt);
            }
        }
        assert_eq!(
            state_events.len(),
            1,
            "exactly one conversation://changed State patch (terminal winner only)"
        );
        let p = &*state_events[0].payload;
        assert_eq!(p["kind"], "state");
        assert_eq!(p["patch"]["id"], conv.id);
        assert_eq!(p["patch"]["status"], "cancelled");
    }

    #[tokio::test]
    async fn handle_event_updates_conversation_status_on_turn_complete_background_no_token() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-complete-bg").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: false,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview
        );
        assert!(
            read_row_awaiting_reply_token(&db, conv.id).await.is_none(),
            "background root end_turn must not mint a token"
        );
    }

    #[tokio::test]
    async fn handle_event_updates_conversation_status_on_turn_complete_child_no_token() {
        use crate::acp::delegation::spawner::DelegationLink;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-complete-child").await;
        let parent =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let child = conversation_service::create_with_delegation(
            &db.conn,
            folder_id,
            AgentType::Codex,
            None,
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "tu-1".into(),
                delegation_call_id: "call-1".into(),
                assistant: None,
            }),
        )
        .await
        .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(child.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "codex".into(),
                mark_awaiting_reply: true,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        // Linked delegates: broker/store CAS owns terminal ConversationStatus.
        // Generic lifecycle must not mint PendingReview or an awaiting-reply token.
        assert_eq!(
            read_row_status(&db, child.id).await,
            ConversationStatus::InProgress
        );
        assert!(
            read_row_awaiting_reply_token(&db, child.id).await.is_none(),
            "delegate end_turn never receives a generation even if mark is true"
        );
    }

    #[tokio::test]
    async fn handle_event_updates_conversation_status_on_turn_complete_respects_completed_cas() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-complete-completed").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        conversation_service::update_status(&db.conn, conv.id, ConversationStatus::Completed)
            .await
            .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: true,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::Completed,
            "Completed row must win over delayed end_turn CAS"
        );
        assert!(read_row_awaiting_reply_token(&db, conv.id).await.is_none());
    }

    /// A turn whose status a CLI run's fallback already wrote is skipped
    /// whole — a late lifecycle write must not overwrite what the user did to
    /// the row after the fallback — while the worker's own retries of the same
    /// envelope keep their claim.
    #[tokio::test]
    async fn handle_event_skips_a_turn_the_cli_fallback_claimed() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-claimed").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let mgr = ConnectionManager::new();
        let conn = fake_connection_with_state("c1", Some(conv.id));
        let state = conn.state.clone();
        mgr.connections.lock().await.insert("c1".to_string(), conn);
        let turn = |seq| EventEnvelope {
            seq,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: false,
                provider_turn_id: None,
                termination_source: None,
            },
        };

        assert!(state
            .write()
            .await
            .claim_turn_status(7, TurnStatusWriter::CliFallback));
        // The fallback wrote, then the user marked the conversation done.
        conversation_service::update_status(&db.conn, conv.id, ConversationStatus::Completed)
            .await
            .unwrap();
        handle_event(&db.conn, &mgr, &turn(7), None).await.unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::Completed,
            "the late lifecycle write was skipped"
        );

        // The next turn has started, so the row is in progress again. A
        // delayed end_turn must not itself reopen a user-completed row.
        conversation_service::update_status(&db.conn, conv.id, ConversationStatus::InProgress)
            .await
            .unwrap();
        handle_event(&db.conn, &mgr, &turn(9), None).await.unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview
        );
        conversation_service::update_status(&db.conn, conv.id, ConversationStatus::InProgress)
            .await
            .unwrap();
        handle_event(&db.conn, &mgr, &turn(9), None).await.unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview,
            "a retry of its own envelope still writes"
        );
        assert!(!state
            .write()
            .await
            .claim_turn_status(9, TurnStatusWriter::CliFallback));
    }

    #[tokio::test]
    async fn a_turn_status_the_worker_gives_up_on_is_left_to_the_fallback() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-given-up").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let mgr = ConnectionManager::new();
        let conn = fake_connection_with_state("c1", Some(conv.id));
        let state = conn.state.clone();
        mgr.connections.lock().await.insert("c1".to_string(), conn);
        let turn = EventEnvelope {
            seq: 4,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: false,
                termination_source: None,
                provider_turn_id: None,
            },
        };
        // Every attempt fails.
        db.conn.clone().close().await.unwrap();

        let internal = InternalEventEnvelope {
            event: Arc::new(turn),
            completion: None,
        };
        handle_internal_event_with_retry(&db.conn, &mgr, &internal, None).await;

        assert!(
            state
                .write()
                .await
                .claim_turn_status(4, TurnStatusWriter::CliFallback),
            "the worker let go of the turn it could not write"
        );
    }

    #[test]
    fn only_the_holder_of_a_turn_can_let_it_go() {
        let mut s = SessionState::new("c".into(), AgentType::ClaudeCode, None, "w".into(), None);
        assert!(s.claim_turn_status(3, TurnStatusWriter::Lifecycle));
        s.release_turn_status(3, TurnStatusWriter::CliFallback);
        s.release_turn_status(2, TurnStatusWriter::Lifecycle);
        assert!(
            !s.claim_turn_status(3, TurnStatusWriter::CliFallback),
            "still held"
        );
        s.release_turn_status(3, TurnStatusWriter::Lifecycle);
        assert!(s.claim_turn_status(3, TurnStatusWriter::CliFallback));
    }

    #[tokio::test]
    async fn handle_event_writes_cancelled_on_turn_failure_stop_reasons() {
        // OpenCode (and similar agents) maps backend errors to `Refusal`.
        // The lifecycle subscriber must flip the conversation to Cancelled
        // for refusal/max_tokens/max_turn_requests/unknown so the user sees
        // a terminal state instead of a misleading PendingReview ("待审查").
        // `auth_required` is synthesized by `run_conversation_loop` when the
        // agent rejects the prompt with ACP's -32000: the CONNECTION survives
        // that one, but the turn did not, so the row must still leave
        // InProgress — nothing else would ever move it.
        let cases = [
            "refusal",
            "max_tokens",
            "max_turn_requests",
            "unknown",
            "empty",
            "auth_required",
        ];
        for stop_reason in cases {
            let db = test_helpers::fresh_in_memory_db().await;
            let folder_id =
                test_helpers::seed_folder(&db, &format!("/tmp/turn-fail-{stop_reason}")).await;
            let conv =
                conversation_service::create(&db.conn, folder_id, AgentType::OpenCode, None, None)
                    .await
                    .unwrap();

            let mgr = ConnectionManager::new();
            {
                let mut map = mgr.connections.lock().await;
                map.insert(
                    "c1".to_string(),
                    fake_connection_with_state("c1", Some(conv.id)),
                );
            }
            let env = EventEnvelope {
                seq: 1,
                connection_id: "c1".to_string(),
                payload: AcpEvent::TurnComplete {
                    origin: Default::default(),
                    session_id: "ext-1".into(),
                    stop_reason: stop_reason.into(),
                    agent_type: "open_code".into(),
                    mark_awaiting_reply: false,

                    termination_source: None,
                    provider_turn_id: None,
                },
            };
            handle_event(&db.conn, &mgr, &env, None).await.unwrap();
            assert_eq!(
                read_row_status(&db, conv.id).await,
                ConversationStatus::Cancelled,
                "stop_reason={stop_reason} must flip the row to Cancelled"
            );
        }
    }

    #[tokio::test]
    async fn handle_event_skips_write_on_cancelled_stop_reason() {
        // `cancelled` is already written by `manager.cancel()` (eager CAS
        // InProgress → Cancelled at the user-cancel entry point), so the
        // TurnComplete arm must not double-write.
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/turn-cancelled").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "cancelled".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: false,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::InProgress,
            "TurnComplete{{cancelled}} must not overwrite the row — user-cancel path owns it"
        );
    }

    #[tokio::test]
    async fn handle_event_pending_review_is_noop_when_no_conversation_bound() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/no-conv").await;
        // Sentinel row: must remain in its initial status (InProgress) since
        // the connection is unbound and the dispatcher should skip the write.
        let sentinel =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        assert_eq!(sentinel.status, ConversationStatus::InProgress);

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".to_string(), fake_connection_with_state("c1", None));
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "ext-1".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: false,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        assert_eq!(
            read_row_status(&db, sentinel.id).await,
            ConversationStatus::InProgress,
            "row must be untouched when no conversation_id is bound to the connection"
        );
    }

    /// Helper: install one cache entry seeded from a manager-registered
    /// connection. Mirrors the runtime path where `try_cache_link` populates
    /// the cache on `ConversationLinked`.
    async fn seed_cache(
        cache: &mut HashMap<String, CachedConn>,
        manager: &ConnectionManager,
        connection_id: &str,
        conversation_id: i32,
    ) {
        try_cache_link(cache, manager, connection_id, conversation_id).await;
    }

    #[tokio::test]
    async fn handle_terminal_event_writes_cancelled_when_in_progress() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/term-cancel").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        // Default-creates as InProgress.
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::InProgress
        );

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let mut cache: HashMap<String, CachedConn> = HashMap::new();
        seed_cache(&mut cache, &mgr, "c1", conv.id).await;
        assert!(
            cache.contains_key("c1"),
            "ConversationLinked should populate cache"
        );

        handle_terminal_event(&db.conn, &mut cache, "c1")
            .await
            .unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::Cancelled,
            "in_progress row must be flipped to cancelled"
        );
        assert!(
            !cache.contains_key("c1"),
            "cache entry must be drained after first terminal event"
        );
    }

    #[tokio::test]
    async fn handle_terminal_event_preserves_pending_review() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/term-pr").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        // Simulate a TurnComplete-driven row already at PendingReview.
        conversation_service::update_status(&db.conn, conv.id, ConversationStatus::PendingReview)
            .await
            .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let mut cache: HashMap<String, CachedConn> = HashMap::new();
        seed_cache(&mut cache, &mgr, "c1", conv.id).await;

        handle_terminal_event(&db.conn, &mut cache, "c1")
            .await
            .unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview,
            "CAS must not overwrite PendingReview when subscriber sees terminal event \
             after TurnComplete"
        );
    }

    #[tokio::test]
    async fn handle_terminal_event_preserves_user_completed() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/term-completed").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        // User manually marked the conversation completed before the
        // disconnect arrived.
        conversation_service::update_status(&db.conn, conv.id, ConversationStatus::Completed)
            .await
            .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let mut cache: HashMap<String, CachedConn> = HashMap::new();
        seed_cache(&mut cache, &mgr, "c1", conv.id).await;

        handle_terminal_event(&db.conn, &mut cache, "c1")
            .await
            .unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::Completed,
            "user-driven completed must survive the lifecycle terminal-event handler"
        );
    }

    #[test]
    fn format_terminal_error_with_code_prefixes_bracketed_label() {
        // The lifecycle worker stitches `[code] message` together so the
        // parent agent's tool-call result reads with both a stable
        // machine-readable bucket and the human-readable detail.
        assert_eq!(
            format_terminal_error("Authentication required", Some("auth_required")),
            "[auth_required] Authentication required"
        );
    }

    #[test]
    fn format_terminal_error_without_code_returns_trimmed_message() {
        assert_eq!(
            format_terminal_error("  transport closed\n", None),
            "transport closed"
        );
    }

    #[test]
    fn format_terminal_error_treats_blank_code_as_absent() {
        // Defensive: a whitespace-only code shouldn't produce a stray `[]` prefix.
        assert_eq!(
            format_terminal_error("agent crashed", Some("   ")),
            "agent crashed"
        );
    }

    #[tokio::test]
    async fn handle_terminal_event_drains_cache_on_error_then_disconnected() {
        // connection.rs emits `Error` → `Disconnected` on failure. The first
        // event drains the cache so the second is a clean no-op (no extra DB
        // read, no second CAS attempt).
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/term-pair").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let mut cache: HashMap<String, CachedConn> = HashMap::new();
        seed_cache(&mut cache, &mgr, "c1", conv.id).await;

        // First terminal event: cancels, drains.
        handle_terminal_event(&db.conn, &mut cache, "c1")
            .await
            .unwrap();
        assert!(!cache.contains_key("c1"));
        // Second terminal event: empty cache, returns Ok with no DB writes.
        handle_terminal_event(&db.conn, &mut cache, "c1")
            .await
            .unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::Cancelled
        );
    }

    #[tokio::test]
    async fn handle_terminal_event_noop_when_connection_unknown() {
        // Defensive: a terminal event for a connection that never linked a
        // conversation (cache miss) must not error out or touch any row.
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/term-unknown").await;
        let sentinel =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        assert_eq!(sentinel.status, ConversationStatus::InProgress);

        let mut cache: HashMap<String, CachedConn> = HashMap::new();
        handle_terminal_event(&db.conn, &mut cache, "ghost-connection")
            .await
            .unwrap();
        assert_eq!(
            read_row_status(&db, sentinel.id).await,
            ConversationStatus::InProgress,
            "no conversation should have been touched"
        );
    }

    #[tokio::test]
    async fn handle_event_is_noop_for_unrelated_events() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/test-unrelated").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        // ContentDelta should be a no-op even though the connection IS bound.
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::ContentDelta {
                text: "hi".into(),
                parent_tool_use_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();

        let reloaded = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert!(
            reloaded.external_id.is_none(),
            "non-SessionStarted events must not write external_id"
        );
    }

    // ── Dispatcher-level regression coverage ─────────────────────────────
    //
    // These exercise the full `lifecycle_subscriber_task` (bus → filter →
    // dispatcher → per-conn worker → DB) so the integration between the
    // filter predicate and the worker's match arms cannot silently drift.

    use crate::acp::internal_bus::{
        EventBusMetrics, InternalEventBus, InternalEventEnvelope, LifecycleIngress,
    };
    use std::future::Future;
    use std::time::Duration;

    fn turn_complete_internal(
        conn: &str,
        seq: u64,
        session_id: &str,
    ) -> Arc<InternalEventEnvelope> {
        Arc::new(InternalEventEnvelope {
            event: Arc::new(EventEnvelope {
                seq,
                connection_id: conn.into(),
                payload: AcpEvent::TurnComplete {
                    origin: Default::default(),
                    session_id: session_id.into(),
                    stop_reason: "end_turn".into(),
                    agent_type: "codex".into(),
                    mark_awaiting_reply: false,
                    termination_source: None,
                    provider_turn_id: None,
                },
            }),
            completion: None,
        })
    }

    fn session_id_of(env: &InternalEventEnvelope) -> &str {
        match &env.payload {
            AcpEvent::TurnComplete { session_id, .. } => session_id.as_str(),
            other => panic!("expected TurnComplete, got {other:?}"),
        }
    }

    fn assert_send_pending<F: Future>(fut: &mut std::pin::Pin<&mut F>) {
        let waker = std::task::Waker::noop();
        let mut cx = std::task::Context::from_waker(waker);
        assert!(
            fut.as_mut().poll(&mut cx).is_pending(),
            "send must stay pending while the destination is saturated"
        );
    }

    #[tokio::test]
    async fn saturated_connection_does_not_block_other_connection() {
        let ingress = LifecycleIngress::new_with_capacity(1);
        let mut rx_a = ingress.take_receiver("conn-a");
        let mut rx_b = ingress.take_receiver("conn-b");
        let hold_a = Arc::new(tokio::sync::Barrier::new(2));
        let hold_worker = Arc::clone(&hold_a);

        tokio::spawn(async move {
            hold_worker.wait().await;
            let _ = rx_a.recv().await;
        });

        ingress
            .send(turn_complete_internal("conn-a", 1, "A1"))
            .await
            .expect("A1 occupies dest A");
        let mut blocked_a = std::pin::pin!(ingress.send(turn_complete_internal("conn-a", 2, "A2")));
        assert_send_pending(&mut blocked_a);

        tokio::time::timeout(
            Duration::from_secs(1),
            ingress.send(turn_complete_internal("conn-b", 1, "B1")),
        )
        .await
        .expect("saturated connection A must not block connection B")
        .expect("connection B send");

        let got_b = tokio::time::timeout(Duration::from_secs(1), rx_b.recv())
            .await
            .expect("connection B event must arrive while A is saturated")
            .expect("connection B receiver open");
        assert_eq!(session_id_of(&got_b), "B1");

        hold_a.wait().await;
        blocked_a
            .await
            .expect("A2 completes after A starts draining");
    }

    fn disconnected_internal(conn: &str, seq: u64) -> Arc<InternalEventEnvelope> {
        Arc::new(InternalEventEnvelope {
            event: Arc::new(EventEnvelope {
                seq,
                connection_id: conn.into(),
                payload: AcpEvent::StatusChanged {
                    status: ConnectionStatus::Disconnected,
                },
            }),
            completion: None,
        })
    }

    fn terminal_error_internal(conn: &str, seq: u64) -> Arc<InternalEventEnvelope> {
        Arc::new(InternalEventEnvelope {
            event: Arc::new(EventEnvelope {
                seq,
                connection_id: conn.into(),
                payload: AcpEvent::Error {
                    message: "boom".into(),
                    agent_type: "claude_code".into(),
                    code: None,
                    details: None,
                    terminal: true,
                },
            }),
            completion: None,
        })
    }

    #[tokio::test]
    async fn disconnected_exits_destination_worker_after_queued_drain() {
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let ingress = Arc::new(LifecycleIngress::new_with_capacity(8));
        let (exited_tx, exited_rx) = tokio::sync::oneshot::channel::<()>();
        let exited_tx = Arc::new(std::sync::Mutex::new(Some(exited_tx)));
        let weak = Arc::downgrade(&ingress);
        let db_conn = db.conn.clone();
        let mgr_clone = mgr.clone_ref();
        ingress.set_spawner(Arc::new(move |conn_id, incarnation, rx| {
            let db_conn = db_conn.clone();
            let mgr_clone = mgr_clone.clone_ref();
            let weak = weak.clone();
            let exited_tx = Arc::clone(&exited_tx);
            tokio::spawn(async move {
                connection_worker_loop(
                    conn_id.clone(),
                    db_conn,
                    mgr_clone,
                    None,
                    rx,
                    weak.clone(),
                    incarnation,
                )
                .await;
                if let Some(ingress) = weak.upgrade() {
                    ingress.remove_if_incarnation(&conn_id, incarnation);
                }
                if let Some(tx) = exited_tx.lock().unwrap_or_else(|e| e.into_inner()).take() {
                    let _ = tx.send(());
                }
            });
        }));

        ingress
            .send(terminal_error_internal("c-term", 1))
            .await
            .unwrap();
        let mut exited = std::pin::pin!(exited_rx);
        assert!(
            std::future::poll_fn(|cx| {
                std::task::Poll::Ready(exited.as_mut().poll(cx).is_pending())
            })
            .await,
            "terminal Error must not drop the dest sender or the worker"
        );

        ingress
            .send(disconnected_internal("c-term", 2))
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(1), exited)
            .await
            .expect("worker must exit after Disconnected")
            .expect("exit signal");
    }

    /// Predicate must accept exactly the event types the worker handles.
    /// If a future worker arm starts caring about a new event type without
    /// updating `is_lifecycle_relevant`, this test catches the drift.
    #[test]
    fn is_lifecycle_relevant_matches_worker_arms() {
        // Accepted (worker has dedicated handling):
        assert!(is_lifecycle_relevant(&AcpEvent::SessionStarted {
            session_id: "s".into(),
        }));
        assert!(is_lifecycle_relevant(&AcpEvent::TurnComplete {
            origin: Default::default(),
            session_id: "s".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
            mark_awaiting_reply: false,

            termination_source: None,
            provider_turn_id: None,
        }));
        assert!(is_lifecycle_relevant(&AcpEvent::ConversationLinked {
            conversation_id: 1,
            folder_id: 1,
            parent_conversation_id: None,
            parent_tool_use_id: None,
        }));
        assert!(is_lifecycle_relevant(&AcpEvent::NativeSessionTitle {
            title: "Fix login".into(),
        }));
        assert!(is_lifecycle_relevant(&AcpEvent::TranscriptRolledOver {
            transcript_id: "new-sess".into(),
        }));
        assert!(is_lifecycle_critical(&AcpEvent::TranscriptRolledOver {
            transcript_id: "S2".into(),
        }));
        assert!(is_lifecycle_relevant(&AcpEvent::StatusChanged {
            status: ConnectionStatus::Disconnected,
        }));
        assert!(is_lifecycle_relevant(&AcpEvent::Error {
            message: "boom".into(),
            agent_type: "claude_code".into(),
            code: None,
            details: None,
            terminal: true,
        }));
        // The conversation's stored selection follows these.
        assert!(is_lifecycle_relevant(&AcpEvent::ModeChanged {
            mode_id: "plan".into(),
        }));
        assert!(is_lifecycle_relevant(&AcpEvent::SessionConfigOptions {
            config_options: Vec::new(),
        }));
        assert!(is_lifecycle_relevant(&AcpEvent::SelectorsReady));
        assert!(is_lifecycle_relevant(&AcpEvent::ComposerModeChanged {
            mode_id: None,
            explicit: false,
        }));

        // Rejected (worker no-ops on these — must not enter the queue):
        assert!(!is_lifecycle_relevant(&AcpEvent::ContentDelta {
            text: "x".into(),
            parent_tool_use_id: None,
        }));
        assert!(!is_lifecycle_relevant(&AcpEvent::StatusChanged {
            status: ConnectionStatus::Connected,
        }));
        assert!(!is_lifecycle_relevant(&AcpEvent::StatusChanged {
            status: ConnectionStatus::Prompting,
        }));
        // ToolCall / ToolCallUpdate are NO LONGER worker-relevant: delegation
        // tool_call_id capture moved to the dispatcher loop
        // (`register_delegation_tool_call_from_event`), so neither variant
        // needs to enter a worker mailbox. Keeping them out is what relieves
        // the bus-lag pressure that dropped a parallel delegation's tool_call.
        assert!(!is_lifecycle_relevant(&AcpEvent::ToolCall {
            tool_call_id: "tc-1".into(),
            title: "delegate_to_agent".into(),
            kind: "other".into(),
            status: "pending".into(),
            content: None,
            raw_input: None,
            raw_input_is_model_authored: None,
            raw_output: None,
            locations: None,
            meta: None,
            images: None,
        }));
        assert!(!is_lifecycle_relevant(&AcpEvent::ToolCallUpdate {
            tool_call_id: "tc-1".into(),
            title: Some("delegate_to_agent".into()),
            status: None,
            content: None,
            raw_input: None,
            raw_input_is_model_authored: None,
            raw_output: None,
            raw_output_append: None,
            locations: None,
            meta: None,
            images: None,
        }));
    }

    /// Dispatcher must drop the per-connection worker sender on either
    /// `Disconnected` or a `terminal: true` Error. Non-terminal Errors and
    /// other ConnectionStatus values must NOT trigger teardown — the
    /// worker is still expected to receive a trailing TurnComplete /
    /// Disconnected. (P2 regression in v0.14.3 post-mortem review:
    /// without the `Error { terminal: true }` arm, the worker that
    /// dispatched terminal work in lifecycle_subscriber_task would leak
    /// when the bus drops the trailing Disconnected.)
    #[test]
    fn is_dispatcher_terminal_drops_worker_on_disconnected_and_terminal_error() {
        assert!(is_dispatcher_terminal(&AcpEvent::StatusChanged {
            status: ConnectionStatus::Disconnected,
        }));
        assert!(is_dispatcher_terminal(&AcpEvent::Error {
            message: "transport closed".into(),
            agent_type: "claude_code".into(),
            code: None,
            details: None,
            terminal: true,
        }));

        // Non-terminal Error: worker must survive.
        assert!(!is_dispatcher_terminal(&AcpEvent::Error {
            message: "turn refusal".into(),
            agent_type: "claude_code".into(),
            code: Some("turn_failed_refusal".into()),
            details: None,
            terminal: false,
        }));

        // Other StatusChanged values: worker must survive.
        assert!(!is_dispatcher_terminal(&AcpEvent::StatusChanged {
            status: ConnectionStatus::Connected,
        }));
        assert!(!is_dispatcher_terminal(&AcpEvent::StatusChanged {
            status: ConnectionStatus::Prompting,
        }));
        assert!(!is_dispatcher_terminal(&AcpEvent::StatusChanged {
            status: ConnectionStatus::Error,
        }));

        // Other event arms must never trigger teardown.
        assert!(!is_dispatcher_terminal(&AcpEvent::TurnComplete {
            origin: Default::default(),
            session_id: "s".into(),
            stop_reason: "end_turn".into(),
            agent_type: "claude_code".into(),
            mark_awaiting_reply: false,

            termination_source: None,
            provider_turn_id: None,
        }));
    }

    async fn emit_bus(bus: &InternalEventBus, env: Arc<EventEnvelope>) {
        if is_lifecycle_critical(&env.payload) {
            bus.send_lifecycle(env, None).await;
        } else {
            bus.send(env);
        }
    }

    /// Poll the conversation row's status until it matches `expected` or
    /// the timeout elapses. Used because the dispatcher exits as soon as
    /// the bus closes, but its workers may still be draining queued events
    /// when `dispatcher.await` returns.
    async fn poll_status(
        db: &crate::db::AppDatabase,
        conversation_id: i32,
        expected: ConversationStatus,
        timeout: Duration,
    ) -> ConversationStatus {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            let observed = read_row_status(db, conversation_id).await;
            if observed == expected || std::time::Instant::now() >= deadline {
                return observed;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn poll_external_id(
        db: &crate::db::AppDatabase,
        conversation_id: i32,
        expected: &str,
        timeout: Duration,
    ) -> Option<String> {
        let deadline = std::time::Instant::now() + timeout;
        loop {
            let observed = conversation_service::get_by_id(&db.conn, conversation_id)
                .await
                .unwrap()
                .external_id;
            if observed.as_deref() == Some(expected) || std::time::Instant::now() >= deadline {
                return observed;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    /// Filter must keep high-frequency events from spawning a worker or
    /// reaching `handle_event_with_retry`. Verified by emitting only
    /// ContentDelta and asserting the conversation row stays untouched.
    #[tokio::test]
    async fn dispatcher_filter_drops_high_frequency_events_at_source() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/disp-filter").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics.clone()));

        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            None,
        ));

        // Subscribe AFTER spawn would race; the bus's broadcast channel
        // requires a receiver to count. The dispatcher subscribes
        // synchronously inside `lifecycle_subscriber_task`, so by the time
        // `tokio::spawn` returns, the receiver IS registered.
        for i in 0..50 {
            emit_bus(
                &bus,
                Arc::new(EventEnvelope {
                    seq: i,
                    connection_id: "c1".to_string(),
                    payload: AcpEvent::ContentDelta {
                        text: format!("delta {i}"),
                        parent_tool_use_id: None,
                    },
                }),
            )
            .await;
        }

        // Close the bus to drain the dispatcher.
        drop(bus);
        let _ = dispatcher.await;
        // Brief settle for any worker that might have spawned.
        tokio::time::sleep(Duration::from_millis(20)).await;

        let row = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .unwrap();
        assert!(
            row.external_id.is_none(),
            "filter must keep ContentDelta from triggering DB writes"
        );
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::InProgress,
            "row must be untouched"
        );
    }

    /// Happy-path through the full dispatcher → worker → DB chain.
    /// SessionStarted writes external_id; TurnComplete{end_turn} flips the
    /// row to PendingReview. Both must land.
    #[tokio::test]
    async fn dispatcher_delivers_session_started_and_turn_complete_to_db() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/disp-happy").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            None,
        ));

        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "c1".to_string(),
                payload: AcpEvent::SessionStarted {
                    session_id: "ext-final".into(),
                },
            }),
        )
        .await;
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 2,
                connection_id: "c1".to_string(),
                payload: AcpEvent::TurnComplete {
                    origin: Default::default(),
                    session_id: "ext-final".into(),
                    stop_reason: "end_turn".into(),
                    agent_type: "claude_code".into(),
                    mark_awaiting_reply: false,

                    termination_source: None,
                    provider_turn_id: None,
                },
            }),
        )
        .await;

        let observed_external =
            poll_external_id(&db, conv.id, "ext-final", Duration::from_millis(500)).await;
        let observed_status = poll_status(
            &db,
            conv.id,
            ConversationStatus::PendingReview,
            Duration::from_millis(500),
        )
        .await;

        drop(bus);
        let _ = dispatcher.await;

        assert_eq!(observed_external.as_deref(), Some("ext-final"));
        assert_eq!(observed_status, ConversationStatus::PendingReview);
    }

    /// Burst: emit a long sequence of relevant events followed by a
    /// `TurnComplete{end_turn}`. The trailing TurnComplete MUST land on
    /// the same per-destination FIFO even when the burst is large.
    #[tokio::test]
    async fn dispatcher_delivers_turn_complete_after_relevant_event_burst() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/disp-burst").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        let conn = fake_connection_with_state("c1", Some(conv.id));
        let mut status_rx = {
            let state = conn.state.read().await;
            state.event_stream().subscribe()
        };
        {
            let mut map = mgr.connections.lock().await;
            map.insert("c1".to_string(), conn);
        }

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            None,
        ));

        // Burst of 200 SessionStarted events (each writes external_id).
        // All share one per-destination FIFO with the trailing TurnComplete.
        for i in 1..=200u64 {
            emit_bus(
                &bus,
                Arc::new(EventEnvelope {
                    seq: i,
                    connection_id: "c1".to_string(),
                    payload: AcpEvent::SessionStarted {
                        session_id: format!("ext-{i:03}"),
                    },
                }),
            )
            .await;
        }

        // The critical event: TurnComplete that MUST flip the row.
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 201,
                connection_id: "c1".to_string(),
                payload: AcpEvent::TurnComplete {
                    origin: Default::default(),
                    session_id: "ext-200".into(),
                    stop_reason: "end_turn".into(),
                    agent_type: "claude_code".into(),
                    mark_awaiting_reply: false,

                    termination_source: None,
                    provider_turn_id: None,
                },
            }),
        )
        .await;

        // The private-stream acknowledgement is emitted after the worker
        // commits the trailing event. `dispatcher.await` only performs
        // dispatcher cleanup; it does not prove worker drain completion.
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let envelope = status_rx
                    .recv()
                    .await
                    .expect("private stream stays open until status acknowledgement");
                if matches!(
                    &envelope.payload,
                    AcpEvent::ConversationStatusChanged {
                        conversation_id,
                        status: ConversationStatus::PendingReview,
                    } if *conversation_id == conv.id
                ) {
                    break;
                }
            }
        })
        .await
        .expect("trailing TurnComplete should commit and emit PendingReview");

        drop(bus);
        let _ = dispatcher.await;

        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview,
            "TurnComplete at the tail of a 200-event burst MUST be delivered \
             (regression test for `try_send` drop bug)"
        );
    }

    /// Regression for the #385 failure chain: a stuck broker tool path
    /// (`project_child_tool_event` / register) must **not** park the
    /// lifecycle `select!`, so `TurnComplete` on the critical lane still
    /// flips the row to `pending_review` while the stall is held.
    ///
    /// Without the off-select broker worker, awaiting projection inside the
    /// broadcast branch prevents critical-lane polling entirely.
    #[tokio::test]
    async fn turn_complete_cas_while_broker_tool_path_blocked() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/disp-broker-stall").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "parent-stall".to_string(),
                fake_connection_with_state("parent-stall", Some(conv.id)),
            );
        }

        // Park the broker tool worker before any ToolCall arrives.
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        install_test_broker_tool_stall("child-tool-flood", release_rx);

        // Real broker so the tool worker path is exercised (register/project).
        let mock = Arc::new(MockSpawner::new());
        let broker = Arc::new(DelegationBroker::new(
            mock as Arc<dyn ConnectionSpawner>,
            Arc::new(NoopDepthLookup) as Arc<dyn ConversationDepthLookup>,
        ));

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics.clone()));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            Some(broker),
        ));

        // ToolCall lands first and parks the broker tool worker on the stall.
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "child-tool-flood".to_string(),
                payload: AcpEvent::ToolCall {
                    tool_call_id: "tc-stall".into(),
                    title: "bash".into(),
                    kind: "execute".into(),
                    status: "in_progress".into(),
                    content: None,
                    raw_input: Some(r#"{"command":"sleep"}"#.into()),
                    raw_input_is_model_authored: None,
                    raw_output: None,
                    locations: None,
                    meta: None,
                    images: None,
                },
            }),
        )
        .await;

        // Yield so the broker tool worker dequeues and hits the stall.
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }

        // TurnComplete must CAS while the stall is still held.
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 2,
                connection_id: "parent-stall".to_string(),
                payload: AcpEvent::TurnComplete {
                    origin: Default::default(),
                    session_id: "s-stall".into(),
                    stop_reason: "end_turn".into(),
                    agent_type: "claude_code".into(),
                    mark_awaiting_reply: false,

                    termination_source: None,
                    provider_turn_id: None,
                },
            }),
        )
        .await;

        let observed = poll_status(
            &db,
            conv.id,
            ConversationStatus::PendingReview,
            Duration::from_secs(3),
        )
        .await;

        // Still holding the stall — prove we did not need to release projection.
        assert_eq!(
            observed,
            ConversationStatus::PendingReview,
            "TurnComplete must CAS to pending_review while project_child_tool_event \
             path remains blocked (critical lane must not share select await with broker)"
        );
        assert_eq!(
            metrics.critical_lane_emit_count.load(Ordering::Relaxed),
            1,
            "TurnComplete must have entered the critical lane"
        );
        assert_eq!(
            metrics.worker_queue_full_count.load(Ordering::Relaxed),
            0,
            "failure mode is broker await in select, not worker queue full"
        );

        // Release stall and tear down.
        let _ = release_tx.send(());
        drop(bus);
        let _ = dispatcher.await;
    }

    // ── Broker-cancel routing regression ─────────────────────────────────
    //
    // The lifecycle worker MUST gate `broker.cancel_by_child_connection`
    // on `terminal == true`. `AcpEvent::Error` also fires mid-turn from
    // `turn_failure_error_event` (refusal / max_tokens / empty / unknown)
    // immediately before `TurnComplete`, while the child connection stays
    // alive. Cancelling at Error there would race-drain the pending
    // broker entry before `complete_call` could map the real stop reason
    // — surfacing "canceled" to the parent agent instead of
    // `ChildRefusal` / `ChildMaxTokens` / …. (See F1 in the v0.14.3
    // sub-agent delegation post-mortem.)
    //
    // On the truly terminal path (`connection.rs:493`) the worker drains
    // the broker on Error directly with the detail, then dedupes the
    // trailing Disconnected. This avoids the "Error reaches us but the
    // bus drops Disconnected" hang where `handle_request`'s `rx.await`
    // would block forever.
    //
    // These tests drive `lifecycle_subscriber_task` end-to-end with a real
    // `DelegationBroker` + `MockSpawner` so the dispatcher → worker →
    // broker chain is exercised the same way it runs in production.

    use crate::acp::delegation::broker::{ConversationDepthLookup, DelegationBroker};
    use crate::acp::delegation::spawner::{accepted, mock::MockSpawner, ConnectionSpawner};
    use crate::acp::delegation::store::{mock::MockTaskStore, DelegationTaskStore};
    use crate::acp::delegation::types::{
        DelegationError, DelegationOutcome, DelegationRequest, TaskStatus,
    };
    use async_trait::async_trait;
    use chrono::Utc;

    struct NoopDepthLookup;

    #[async_trait]
    impl ConversationDepthLookup for NoopDepthLookup {
        async fn parent_of(&self, _id: i32) -> Result<Option<i32>, DelegationError> {
            Ok(None)
        }
    }

    fn delegation_request(child_conn_id: &str) -> DelegationRequest {
        DelegationRequest {
            parent_connection_id: format!("parent-of-{child_conn_id}"),
            parent_conversation_id: 1,
            parent_tool_use_id: format!("tu-{child_conn_id}"),
            agent_type: AgentType::ClaudeCode,
            profile_id: None,
            task: "do x".into(),
            working_dir: None,
            requested_working_dir: None,
            external_handle: None,
            work_unit_key: None,
            replaces_task_id: None,
            replacement_reason: None,
            correlation_id: None,
            dispatch_intent_id: None,
            admission_ticket: None,
            recovery_authorization_id: None,
            orchestration_binding: None,
            assistant: None,
            asked: None,
        }
    }

    /// Stage a broker with one pending entry whose `child_connection_id`
    /// matches the test connection. The returned join handle resolves
    /// once the broker drains the entry (via cancel or complete).
    async fn stage_pending_delegation(
        child_conn_id: &str,
        child_conv_id: i32,
    ) -> (
        Arc<DelegationBroker>,
        tokio::task::JoinHandle<DelegationOutcome>,
    ) {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok(child_conn_id.to_string())).await;
        mock.queue_send(Ok(accepted(child_conv_id, Utc::now())))
            .await;
        let broker = Arc::new(DelegationBroker::new(
            mock as Arc<dyn ConnectionSpawner>,
            Arc::new(NoopDepthLookup) as Arc<dyn ConversationDepthLookup>,
        ));
        // Production default is `enabled: false`; lifecycle tests need
        // delegation active so `handle_request` parks the pending entry
        // they're about to assert against.
        broker
            .set_config(crate::acp::delegation::broker::DelegationConfig {
                enabled: true,
                ..crate::acp::delegation::broker::DelegationConfig::default()
            })
            .await;
        let driver = {
            let broker = broker.clone();
            let id = child_conn_id.to_string();
            tokio::spawn(async move { broker.handle_request(delegation_request(&id)).await })
        };
        // Spin until the broker has registered the pending entry so the
        // test doesn't race the spawn/send awaits.
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while broker.pending_count().await == 0 {
            if std::time::Instant::now() >= deadline {
                panic!("broker never registered pending entry");
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        (broker, driver)
    }

    /// Store-backed variant: durable settle calls are recorded on `MockTaskStore`.
    async fn stage_pending_delegation_with_store(
        child_conn_id: &str,
        child_conv_id: i32,
    ) -> (
        Arc<DelegationBroker>,
        tokio::task::JoinHandle<DelegationOutcome>,
        Arc<MockTaskStore>,
    ) {
        let mock = Arc::new(MockSpawner::new());
        mock.queue_spawn(Ok(child_conn_id.to_string())).await;
        mock.queue_send(Ok(accepted(child_conv_id, Utc::now())))
            .await;
        let store = Arc::new(MockTaskStore::accept_any_running(child_conv_id));
        let broker = Arc::new(
            DelegationBroker::new(
                mock as Arc<dyn ConnectionSpawner>,
                Arc::new(NoopDepthLookup) as Arc<dyn ConversationDepthLookup>,
            )
            .with_task_store(store.clone() as Arc<dyn DelegationTaskStore>),
        );
        broker
            .set_config(crate::acp::delegation::broker::DelegationConfig {
                enabled: true,
                ..crate::acp::delegation::broker::DelegationConfig::default()
            })
            .await;
        let driver = {
            let broker = broker.clone();
            let id = child_conn_id.to_string();
            tokio::spawn(async move { broker.handle_request(delegation_request(&id)).await })
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while broker.pending_count().await == 0 {
            if std::time::Instant::now() >= deadline {
                panic!("broker never registered pending entry");
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        (broker, driver, store)
    }

    /// `Error` alone must NOT drain the broker. The pending entry stays
    /// in-flight so an upcoming `TurnComplete` can resolve it via
    /// `complete_call` with the correct child-side error mapping.
    #[tokio::test]
    async fn dispatcher_error_alone_does_not_drain_broker_pending_entry() {
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let (broker, driver) = stage_pending_delegation("c-no-drain", 41).await;

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            Some(broker.clone()),
        ));

        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "c-no-drain".to_string(),
                payload: AcpEvent::Error {
                    message: "Gemini refused the prompt.".into(),
                    agent_type: "gemini".into(),
                    code: Some("turn_failed_refusal".into()),
                    // turn-failure Error: non-terminal. Worker MUST no-op (the
                    // upcoming TurnComplete maps the outcome via complete_call).
                    details: None,
                    terminal: false,
                },
            }),
        )
        .await;

        // Give the worker time to process Error. Without the fix it would
        // call `cancel_by_child_connection` and the pending entry would
        // drop to 0 here.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            broker.pending_count().await,
            1,
            "Error-only event must NOT drain the pending delegation — TurnComplete still needs to map it"
        );

        // Cleanup: send Disconnected so the driver resolves, dispatcher exits.
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 2,
                connection_id: "c-no-drain".to_string(),
                payload: AcpEvent::StatusChanged {
                    status: ConnectionStatus::Disconnected,
                },
            }),
        )
        .await;
        drop(bus);
        let _ = driver.await;
        let _ = dispatcher.await;
    }

    /// Defense-in-depth: a terminal `Error` alone (no trailing
    /// `Disconnected`) must still drain the broker. In production
    /// `Disconnected` always follows, but the in-process bus is a
    /// `broadcast` channel — a `Lagged` event or a task abort between
    /// emit sites would otherwise leave the broker's `rx.await` blocked
    /// forever and hang the parent's `delegate_to_agent` call. (See P1
    /// in the v0.14.3 post-mortem follow-up review.)
    #[tokio::test]
    async fn dispatcher_terminal_error_alone_drains_broker_with_detail() {
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let (broker, driver) = stage_pending_delegation("c-error-alone", 51).await;

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            Some(broker.clone()),
        ));

        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "c-error-alone".to_string(),
                payload: AcpEvent::Error {
                    message: "transport closed".into(),
                    agent_type: "claude_code".into(),
                    code: None,
                    details: None,
                    terminal: true,
                },
            }),
        )
        .await;
        // Deliberately no Disconnected — simulates the bus dropping it
        // (Lagged) or the run_connection task aborting after Error.

        let outcome = tokio::time::timeout(Duration::from_secs(2), driver)
            .await
            .expect("terminal Error alone must drain the broker (no hang)")
            .unwrap();
        match &outcome {
            DelegationOutcome::Err { code, message, .. } => {
                assert_eq!(code, "canceled");
                assert_eq!(
                    message, "canceled: child session ended without TurnComplete: transport closed",
                    "terminal Error detail must reach the broker without waiting for Disconnected"
                );
            }
            other => panic!("expected Err{{canceled}}, got {other:?}"),
        }

        drop(bus);
        let _ = dispatcher.await;
    }

    /// `Error` → `Disconnected` (the genuinely terminal path emitted by
    /// `connection.rs:488` → 514) must drain the broker AND thread the
    /// Error detail into the canceled reason, so the parent agent's
    /// `delegate_to_agent` tool result reads with the real failure cause
    /// instead of the opaque default. The drain happens on Error; the
    /// trailing Disconnected is a no-op (verified by the absence of a
    /// double-emit elsewhere — `cancel_by_child_connection` is
    /// idempotent).
    #[tokio::test]
    async fn dispatcher_error_then_disconnected_threads_buffered_detail_to_broker() {
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let (broker, driver) = stage_pending_delegation("c-auth-fail", 42).await;

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            Some(broker.clone()),
        ));

        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "c-auth-fail".to_string(),
                payload: AcpEvent::Error {
                    message: "Authentication required".into(),
                    agent_type: "gemini".into(),
                    code: Some("auth_required".into()),
                    // Genuinely terminal: matches `connection.rs:493`, the only
                    // emit site where the run_connection task is unwinding.
                    details: None,
                    terminal: true,
                },
            }),
        )
        .await;
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 2,
                connection_id: "c-auth-fail".to_string(),
                payload: AcpEvent::StatusChanged {
                    status: ConnectionStatus::Disconnected,
                },
            }),
        )
        .await;

        let outcome = driver.await.unwrap();
        match &outcome {
            DelegationOutcome::Err { code, message, .. } => {
                assert_eq!(code, "canceled");
                assert_eq!(
                    message,
                    "canceled: child session ended without TurnComplete: \
                     [auth_required] Authentication required",
                    "the buffered Error detail must be stitched into the canceled reason"
                );
            }
            other => panic!("expected Err{{canceled}}, got {other:?}"),
        }

        drop(bus);
        let _ = dispatcher.await;
    }

    /// Bare `Disconnected` (no preceding Error — e.g. clean transport close
    /// with a delegation still in flight) must still drain the broker,
    /// but with the default fallback reason since there's nothing buffered.
    #[tokio::test]
    async fn dispatcher_disconnected_alone_drains_broker_with_default_reason() {
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let (broker, driver) = stage_pending_delegation("c-bare-disco", 43).await;

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            Some(broker.clone()),
        ));

        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "c-bare-disco".to_string(),
                payload: AcpEvent::StatusChanged {
                    status: ConnectionStatus::Disconnected,
                },
            }),
        )
        .await;

        let outcome = driver.await.unwrap();
        match &outcome {
            DelegationOutcome::Err { code, message, .. } => {
                assert_eq!(code, "canceled");
                assert_eq!(
                    message,
                    "canceled: child session ended without TurnComplete"
                );
            }
            other => panic!("expected Err{{canceled}}, got {other:?}"),
        }

        drop(bus);
        let _ = dispatcher.await;
    }

    /// Runtime disconnect settles the durable task store so a logical
    /// running orphan cannot survive broker drain.
    #[tokio::test]
    async fn dispatcher_disconnected_settles_durable_task_as_canceled() {
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let (broker, driver, store) =
            stage_pending_delegation_with_store("c-disco-store", 53).await;

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            Some(broker.clone()),
        ));

        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "c-disco-store".to_string(),
                payload: AcpEvent::StatusChanged {
                    status: ConnectionStatus::Disconnected,
                },
            }),
        )
        .await;

        let _outcome = driver.await.unwrap();
        assert_eq!(store.settle_call_count().await, 1);
        let calls = store.settle_calls().await;
        let persisted = store.persisted(&calls[0].0).await;
        assert_eq!(persisted.status, TaskStatus::Canceled);
        assert_eq!(persisted.error_code.as_deref(), Some("canceled"));

        drop(bus);
        let _ = dispatcher.await;
    }

    /// F2 regression: a non-terminal `Error` (e.g. `session/load` fallback,
    /// `turn_failure_error_event`, idle SetMode failure) must NOT pollute
    /// `last_error`. If it did, an unrelated future `Disconnected` would
    /// stitch a stale detail into the broker's canceled reason. The fix
    /// gates the buffer on `terminal == true` — only the run_connection
    /// failure path qualifies. (Without this fix, the assertion below sees
    /// `…: [session_load_failed] Failed to load session…` instead of the
    /// default.)
    ///
    /// Also asserts durable settle is not invoked until a true terminal
    /// event (Disconnected) arrives.
    #[tokio::test]
    async fn dispatcher_non_terminal_error_does_not_pollute_disconnected_drain_reason() {
        let db = test_helpers::fresh_in_memory_db().await;
        let mgr = ConnectionManager::new();
        let (broker, driver, store) = stage_pending_delegation_with_store("c-nonterm", 44).await;

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            Some(broker.clone()),
        ));

        // A non-terminal Error fires first (e.g. recoverable session/load
        // fallback during child setup). The worker MUST ignore it.
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "c-nonterm".to_string(),
                payload: AcpEvent::Error {
                    message: "Failed to load session, starting new: stale id".into(),
                    agent_type: "gemini".into(),
                    code: None,
                    details: None,
                    terminal: false,
                },
            }),
        )
        .await;
        // Non-terminal Error must not settle durable state.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            store.settle_call_count().await,
            0,
            "non-terminal Error must not settle durable task store"
        );
        // Then a later, unrelated Disconnected (e.g. the parent disconnects).
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 2,
                connection_id: "c-nonterm".to_string(),
                payload: AcpEvent::StatusChanged {
                    status: ConnectionStatus::Disconnected,
                },
            }),
        )
        .await;

        let outcome = driver.await.unwrap();
        assert_eq!(
            store.settle_call_count().await,
            1,
            "Disconnected must settle durable task store exactly once"
        );
        match &outcome {
            DelegationOutcome::Err { code, message, .. } => {
                assert_eq!(code, "canceled");
                assert_eq!(
                    message, "canceled: child session ended without TurnComplete",
                    "non-terminal Error must NOT be buffered into the broker's cancel reason"
                );
            }
            other => panic!("expected Err{{canceled}}, got {other:?}"),
        }

        drop(bus);
        let _ = dispatcher.await;
    }

    /// F2 row-state regression: a non-terminal `Error` while the
    /// conversation is mid-prompt (status = InProgress) must NOT flip the
    /// row to Cancelled — that would briefly flash "Cancelled" in the
    /// sidebar before the next TurnComplete corrects it. The worker only
    /// runs `handle_terminal_event` when `terminal == true`.
    #[tokio::test]
    async fn dispatcher_non_terminal_error_does_not_flip_conversation_row() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/f2-row-noflip").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::InProgress
        );

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c-row".to_string(),
                fake_connection_with_state("c-row", Some(conv.id)),
            );
        }

        let metrics = Arc::new(EventBusMetrics::default());
        let bus = Arc::new(InternalEventBus::new(metrics));
        let dispatcher = tokio::spawn(lifecycle_subscriber_task(
            db.conn.clone(),
            mgr.clone_ref(),
            bus.clone(),
            None,
        ));

        // ConversationLinked first so the cache binds (matches production:
        // try_cache_link runs before any terminal event).
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 1,
                connection_id: "c-row".to_string(),
                payload: AcpEvent::ConversationLinked {
                    conversation_id: conv.id,
                    folder_id,
                    parent_conversation_id: None,
                    parent_tool_use_id: None,
                },
            }),
        )
        .await;
        emit_bus(
            &bus,
            Arc::new(EventEnvelope {
                seq: 2,
                connection_id: "c-row".to_string(),
                payload: AcpEvent::Error {
                    message: "Failed to set mode: bad id".into(),
                    agent_type: "claude_code".into(),
                    code: None,
                    details: None,
                    terminal: false,
                },
            }),
        )
        .await;

        // Give the worker time to (NOT) process the row flip.
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::InProgress,
            "non-terminal Error must leave the row's InProgress status intact"
        );

        drop(bus);
        let _ = dispatcher.await;
    }

    // ── Task 8 review fix: is_delegate fail-closed ───────────────────────

    #[tokio::test]
    async fn conversation_is_delegate_false_for_regular_chat() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/is-delegate-regular").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        assert!(!conversation_is_delegate(&db.conn, conv.id).await.unwrap());
    }

    #[tokio::test]
    async fn conversation_is_delegate_true_for_linked_child() {
        use crate::acp::delegation::spawner::DelegationLink;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/is-delegate-child").await;
        let parent =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let child = conversation_service::create_with_delegation(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("child".into()),
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "pt-1".into(),
                delegation_call_id: "call-delegate-1".into(),
                assistant: None,
            }),
        )
        .await
        .unwrap();
        assert!(conversation_is_delegate(&db.conn, child.id).await.unwrap());
    }

    #[tokio::test]
    async fn turn_complete_nondelegate_writes_pending_review() {
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/tc-nondelegate").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "s".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: false,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview
        );
    }

    #[tokio::test]
    async fn turn_complete_delegate_skips_generic_status_write() {
        use crate::acp::delegation::spawner::DelegationLink;
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/tc-delegate").await;
        let parent =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        let child = conversation_service::create_with_delegation(
            &db.conn,
            folder_id,
            AgentType::ClaudeCode,
            Some("child".into()),
            None,
            Some(DelegationLink {
                parent_conversation_id: parent.id,
                parent_tool_use_id: "pt-1".into(),
                delegation_call_id: "call-tc-del".into(),
                assistant: None,
            }),
        )
        .await
        .unwrap();
        // Delegate rows start InProgress; store CAS owns terminal ConversationStatus.
        assert_eq!(
            read_row_status(&db, child.id).await,
            ConversationStatus::InProgress
        );
        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c-child".to_string(),
                fake_connection_with_state("c-child", Some(child.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c-child".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "s".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: false,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        assert_eq!(
            read_row_status(&db, child.id).await,
            ConversationStatus::InProgress,
            "delegate TurnComplete must not write generic PendingReview"
        );
    }

    #[tokio::test]
    async fn is_delegate_probe_db_error_skips_generic_status_write() {
        // Soft-deleted rows are filtered by get_by_id → Err, which must fail
        // closed (no generic ConversationStatus mutation) rather than treating
        // the probe as "not a delegate".
        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/is-delegate-err").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        conversation_service::soft_delete(&db.conn, conv.id)
            .await
            .unwrap();
        assert!(
            conversation_is_delegate(&db.conn, conv.id).await.is_err(),
            "soft-deleted row must surface as probe error"
        );

        let mgr = ConnectionManager::new();
        {
            let mut map = mgr.connections.lock().await;
            map.insert(
                "c1".to_string(),
                fake_connection_with_state("c1", Some(conv.id)),
            );
        }
        let env = EventEnvelope {
            seq: 1,
            connection_id: "c1".to_string(),
            payload: AcpEvent::TurnComplete {
                origin: Default::default(),
                session_id: "s".into(),
                stop_reason: "end_turn".into(),
                agent_type: "claude_code".into(),
                mark_awaiting_reply: false,

                termination_source: None,
                provider_turn_id: None,
            },
        };
        // Must not error out of handle_event, and must not resurrect status.
        handle_event(&db.conn, &mgr, &env, None).await.unwrap();
        // Raw entity still InProgress (soft-deleted; no status flip).
        use crate::db::entities::conversation;
        use sea_orm::EntityTrait;
        let row = conversation::Entity::find_by_id(conv.id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("row present");
        assert_eq!(row.status, ConversationStatus::InProgress);
    }

    /// Hook test 5: lifecycle end-turn / orphan no-live-emitter paths schedule
    /// the awaiting-reply badge (Windows+tauri records; other targets compile).
    #[tokio::test]
    async fn hook_lifecycle_no_live_emitter_schedules_badge() {
        use crate::auto_title::TurnCompletionSnapshot;
        #[cfg(all(feature = "tauri-runtime", target_os = "windows"))]
        use crate::awaiting_reply_badge::schedule_call_count;
        use crate::awaiting_reply_badge::{hook_test_lock, reset_schedule_calls};
        use crate::db::entities::conversation;
        use crate::models::system::AppLocale;
        use sea_orm::{ActiveModelTrait, EntityTrait, Set};

        let _guard = hook_test_lock().await;
        reset_schedule_calls();

        let db = test_helpers::fresh_in_memory_db().await;
        let folder_id = test_helpers::seed_folder(&db, "/tmp/badge-hook-lifecycle").await;
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .unwrap();
        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::InProgress
        );

        // Empty manager → live is None. Completion sidecar supplies conversation_id.
        let mgr = ConnectionManager::new();
        let completion = Arc::new(TurnCompletionSnapshot {
            conversation_id: conv.id,
            turn_token: "badge-hook-turn".into(),
            locale: AppLocale::En,
            final_text: Arc::from("turn done"),
        });
        handle_turn_complete_internal(
            &db.conn,
            &mgr,
            "gone-conn",
            "end_turn",
            true,
            Some(completion),
            None,
        )
        .await
        .expect("end-turn no-live");

        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview
        );
        #[cfg(all(feature = "tauri-runtime", target_os = "windows"))]
        {
            assert!(
                schedule_call_count() >= 1,
                "end-turn no-live must schedule badge on Windows+tauri"
            );
        }

        // Orphan no-emitter: force back to in_progress, reconcile without live state.
        reset_schedule_calls();
        let row = conversation::Entity::find_by_id(conv.id)
            .one(&db.conn)
            .await
            .unwrap()
            .expect("row");
        let mut active: conversation::ActiveModel = row.into();
        active.status = Set(ConversationStatus::InProgress);
        active.update(&db.conn).await.expect("force in_progress");

        reconcile_orphaned_in_progress_after_turn_complete(
            &db.conn,
            &mgr,
            "gone-conn",
            conv.id,
            true,
        )
        .await
        .expect("orphan reconcile");

        assert_eq!(
            read_row_status(&db, conv.id).await,
            ConversationStatus::PendingReview
        );
        #[cfg(all(feature = "tauri-runtime", target_os = "windows"))]
        {
            assert!(
                schedule_call_count() >= 1,
                "orphan no-emitter re-CAS must schedule badge on Windows+tauri"
            );
        }
    }
}
