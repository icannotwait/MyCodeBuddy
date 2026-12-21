//! Debug endpoint exposing `EventBusMetrics` for the operator-facing
//! `/api/debug/event_metrics` route.
//!
//! Behind the same auth layer as every other handler — operators tail it
//! with `curl -H "Authorization: Bearer $TOKEN" http://host:port/api/debug/event_metrics`.
//! Returns the current snapshot as JSON; pollers can compute deltas
//! between calls (no server-side rate computation, no histograms — keep
//! it dependency-free).

use std::sync::Arc;

use axum::{extract::Extension, Json};

use crate::acp::internal_bus::EventBusMetricsSnapshot;
use crate::acp::shared_session::SharedSessionMetricsSnapshot;
use crate::app_error::AppCommandError;
use crate::app_state::AppState;

#[derive(serde::Serialize)]
pub struct AcpEventMetricsSnapshot {
    #[serde(flatten)]
    pub event_bus: EventBusMetricsSnapshot,
    pub shared_session_broker: SharedSessionMetricsSnapshot,
}

/// Snapshot the current ACP event bus metrics.
pub async fn get_event_metrics(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<AcpEventMetricsSnapshot>, AppCommandError> {
    Ok(Json(AcpEventMetricsSnapshot {
        event_bus: state.acp_event_bus.metrics().snapshot(),
        shared_session_broker: state
            .connection_manager
            .shared_session_broker()
            .metrics()
            .snapshot(),
    }))
}
