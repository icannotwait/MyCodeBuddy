//! ACP commands. Desktop `acp_connect` joins the conversation pop-out
//! registration and tombstone lifecycle; the rest lives in `codeg-acp`.

pub use codeg_acp::commands::acp::*;

#[cfg(feature = "tauri-runtime")]
use std::collections::BTreeMap;

#[cfg(feature = "tauri-runtime")]
use tauri::{Manager, State};

#[cfg(feature = "tauri-runtime")]
use crate::acp::error::AcpError;
#[cfg(feature = "tauri-runtime")]
use crate::acp::manager::ConnectionManager;
#[cfg(feature = "tauri-runtime")]
use crate::commands::conversation_popout::{
    close_fence_late_connect_reconcile, AbortOutcome, ConversationPopoutState,
};
#[cfg(feature = "tauri-runtime")]
use crate::db::AppDatabase;
#[cfg(feature = "tauri-runtime")]
use crate::models::agent::AgentType;
#[cfg(feature = "tauri-runtime")]
use crate::terminal::manager::TerminalManager;

#[cfg(feature = "tauri-runtime")]
struct PopoutRegistrationGuard<'a> {
    popout: &'a ConversationPopoutState,
    operation_id: Option<String>,
}

#[cfg(feature = "tauri-runtime")]
impl Drop for PopoutRegistrationGuard<'_> {
    fn drop(&mut self) {
        if let Some(op) = self.operation_id.take() {
            self.popout.end_registration(&op);
        }
    }
}

/// Desktop connect: optional pop-out incarnation stamp, then the close fence.
#[cfg(feature = "tauri-runtime")]
#[tauri::command]
#[allow(clippy::too_many_arguments)]
#[codeg_macros::boxed_async]
pub async fn acp_connect(
    agent_type: AgentType,
    working_dir: Option<String>,
    session_id: Option<String>,
    preferred_mode_id: Option<String>,
    preferred_config_values: Option<BTreeMap<String, String>>,
    conversation_id: Option<i32>,
    owner_operation_id: Option<String>,
    manager: State<'_, ConnectionManager>,
    db: State<'_, AppDatabase>,
    popout: State<'_, ConversationPopoutState>,
    app_handle: tauri::AppHandle,
    window: tauri::WebviewWindow,
) -> Result<String, AcpError> {
    let owner_window_label = window.label().to_string();
    let op = owner_operation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let mut _reg_guard = PopoutRegistrationGuard {
        popout: &popout,
        operation_id: None,
    };
    if let Some(ref operation_id) = op {
        popout
            .begin_registration(&owner_window_label, operation_id)
            .map_err(|e| AcpError::protocol(e.to_string()))?;
        _reg_guard.operation_id = Some(operation_id.clone());
    }

    let connection_id = acp_connect_inner(
        agent_type,
        working_dir,
        session_id,
        preferred_mode_id,
        preferred_config_values,
        conversation_id,
        manager.clone(),
        db.clone(),
        app_handle.clone(),
        window,
    )
    .await?;

    if let Some(ref operation_id) = op {
        let _ = manager
            .stamp_owner_operation(&connection_id, operation_id)
            .await;
        if popout.is_tombstoned(&owner_window_label, operation_id)
            || popout.is_operation_aborted(operation_id)
            || popout.is_close_cleanup_reserved(operation_id)
        {
            let tm = app_handle.try_state::<TerminalManager>();
            if let Some(gen) = close_fence_late_connect_reconcile(
                manager.inner(),
                tm.as_ref().map(|s| s.inner()),
                &owner_window_label,
                operation_id,
            )
            .await
            {
                let _ = popout
                    .commit_close_reverse(operation_id, AbortOutcome::Reversed { generation: gen });
            }
            return Err(AcpError::protocol(
                "conversation window incarnation is closed",
            ));
        }
    }

    Ok(connection_id)
}
