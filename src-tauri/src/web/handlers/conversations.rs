use std::sync::Arc;

use axum::{extract::Extension, Json};
use serde::Deserialize;

use crate::app_error::AppCommandError;
use crate::app_state::AppState;
use crate::commands::conversations as conv_commands;
use crate::models::*;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListAllConversationsParams {
    pub folder_ids: Option<Vec<i32>>,
    pub agent_type: Option<AgentType>,
    pub search: Option<String>,
    pub sort_by: Option<String>,
    pub status: Option<String>,
    pub include_children: Option<bool>,
}

pub async fn list_all_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListAllConversationsParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    Ok(Json(
        conv_commands::list_all_conversations_core(
            &state.db.conn,
            &state.emitter,
            &state.chat_channel_manager,
            conv_commands::ListAllConversationsOptions {
                folder_ids: params.folder_ids,
                agent_type: params.agent_type,
                search: params.search,
                sort_by: params.sort_by,
                status: params.status,
                include_children: params.include_children.unwrap_or(false),
            },
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListChildConversationsParams {
    pub parent_conversation_id: i32,
}

pub async fn list_child_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListChildConversationsParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    Ok(Json(
        conv_commands::list_child_conversations_core(&state.db.conn, params.parent_conversation_id)
            .await?,
    ))
}

pub async fn list_opened_tabs(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<OpenedTabsSnapshot>, AppCommandError> {
    Ok(Json(
        conv_commands::list_opened_tabs_core(&state.db.conn).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveOpenedTabsParams {
    pub items: Vec<OpenedTab>,
    pub expected_version: i64,
    pub origin: String,
}

pub async fn save_opened_tabs(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SaveOpenedTabsParams>,
) -> Result<Json<SaveTabsOutcome>, AppCommandError> {
    Ok(Json(
        conv_commands::save_opened_tabs_core(
            &state.db.conn,
            &state.emitter,
            params.items,
            params.expected_version,
            params.origin,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListConversationsParams {
    pub agent_type: Option<AgentType>,
    pub search: Option<String>,
    pub sort_by: Option<String>,
    pub folder_path: Option<String>,
}

pub async fn list_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListConversationsParams>,
) -> Result<Json<Vec<ConversationSummary>>, AppCommandError> {
    let result = conv_commands::list_conversations_core(
        state.internal_sessions.as_ref(),
        params.agent_type,
        params.search,
        params.sort_by,
        params.folder_path,
    )
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetConversationParams {
    pub agent_type: AgentType,
    pub conversation_id: String,
}

pub async fn get_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetConversationParams>,
) -> Result<Json<ConversationDetail>, AppCommandError> {
    let result = conv_commands::get_conversation_core(
        state.internal_sessions.as_ref(),
        params.agent_type,
        params.conversation_id,
    )
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetFolderConversationParams {
    pub conversation_id: i32,
    /// Last N turns, aligned to a user-round boundary.
    #[serde(default)]
    pub tail_turns: Option<usize>,
    /// Exact absolute turn offset for a refresh.
    #[serde(default)]
    pub from_index: Option<usize>,
    /// `None` / omitted → full history. `Some(0)` → full.
    /// `Some(n>0)` → last n user turns (+ intervening assistant turns).
    #[serde(default)]
    pub history_user_turn_limit: Option<u32>,
    /// Exclusive upper-bound turn id for "load older" pages.
    #[serde(default)]
    pub history_before_turn_id: Option<String>,
}

pub async fn get_folder_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetFolderConversationParams>,
) -> Result<Json<DbConversationDetail>, AppCommandError> {
    let db = &state.db;
    let window = conv_commands::resolve_conversation_window(
        params.tail_turns,
        params.from_index,
        params.history_user_turn_limit,
        params.history_before_turn_id,
    )?;
    let result = conv_commands::get_folder_conversation_with_live_core(
        &db.conn,
        &state.connection_manager,
        &state.chat_channel_manager,
        &state.emitter,
        state.internal_sessions.as_ref(),
        params.conversation_id,
        window,
    )
    .await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetFolderConversationTurnsParams {
    pub conversation_id: i32,
    pub before_index: usize,
    pub limit: usize,
}

pub async fn get_folder_conversation_turns(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetFolderConversationTurnsParams>,
) -> Result<Json<ConversationTurnsPage>, AppCommandError> {
    Ok(Json(
        conv_commands::get_folder_conversation_turns_core(
            &state.db.conn,
            state.internal_sessions.as_ref(),
            params.conversation_id,
            params.before_index,
            params.limit,
        )
        .await?,
    ))
}

pub async fn list_folders(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<Vec<FolderInfo>>, AppCommandError> {
    let result = conv_commands::list_folders_core(state.internal_sessions.as_ref()).await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GetFolderConversationOutlineParams {
    pub conversation_id: i32,
    pub before_index: usize,
}

pub async fn get_folder_conversation_outline(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<GetFolderConversationOutlineParams>,
) -> Result<Json<ConversationOutline>, AppCommandError> {
    let result = conv_commands::get_folder_conversation_outline_core(
        &state.db.conn,
        state.internal_sessions.as_ref(),
        params.conversation_id,
        params.before_index,
    )
    .await?;
    Ok(Json(result))
}

pub async fn get_stats(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<AgentStats>, AppCommandError> {
    let result = conv_commands::get_stats_core(state.internal_sessions.as_ref()).await?;
    Ok(Json(result))
}

pub async fn get_sidebar_data(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<SidebarData>, AppCommandError> {
    let result = conv_commands::get_sidebar_data_core(state.internal_sessions.as_ref()).await?;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportLocalConversationsParams {
    pub folder_id: i32,
}

pub async fn import_local_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ImportLocalConversationsParams>,
) -> Result<Json<ImportResult>, AppCommandError> {
    Ok(Json(
        conv_commands::import_local_conversations_core(
            &state.db.conn,
            &state.emitter,
            state.internal_sessions.as_ref(),
            &state.chat_channel_manager,
            params.folder_id,
        )
        .await?,
    ))
}

pub async fn scan_importable_sessions(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<ScanResult>, AppCommandError> {
    Ok(Json(
        conv_commands::scan_importable_sessions_core(
            &state.db.conn,
            &state.emitter,
            state.internal_sessions.as_ref(),
            &state.chat_channel_manager,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSelectedSessionsParams {
    pub selections: Vec<SelectedSessionKey>,
}

pub async fn import_selected_sessions(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ImportSelectedSessionsParams>,
) -> Result<Json<ImportSelectedResult>, AppCommandError> {
    Ok(Json(
        conv_commands::import_selected_sessions_core(
            &state.db.conn,
            &state.emitter,
            state.internal_sessions.as_ref(),
            params.selections,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateConversationParams {
    pub folder_id: i32,
    pub agent_type: AgentType,
    pub title: Option<String>,
    pub delegation_route_override: Option<crate::acp::delegation::route::DelegationRoutePolicy>,
}

pub async fn create_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateConversationParams>,
) -> Result<Json<i32>, AppCommandError> {
    let db = &state.db;
    let created = conv_commands::create_project_conversation_core(
        &db.conn,
        params.folder_id,
        params.agent_type,
        params.title,
        params.delegation_route_override,
    )
    .await?;
    conv_commands::emit_project_conversation_created(&state.emitter, &db.conn, &created).await;
    Ok(Json(created.conversation_id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateAskConversationParams {
    pub parent_conversation_id: i32,
    pub folder_id: i32,
    pub agent_type: AgentType,
    pub title: Option<String>,
}

pub async fn create_ask_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateAskConversationParams>,
) -> Result<Json<conv_commands::AskConversationCreated>, AppCommandError> {
    let created = conv_commands::create_ask_conversation_core(
        &state.emitter,
        &state.db.conn,
        params.parent_conversation_id,
        params.folder_id,
        params.agent_type,
        params.title,
    )
    .await?;
    Ok(Json(created))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListAskConversationsParams {
    pub parent_conversation_id: i32,
}

pub async fn list_ask_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListAskConversationsParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    let rows =
        conv_commands::list_ask_conversations_core(&state.db.conn, params.parent_conversation_id)
            .await?;
    Ok(Json(rows))
}

pub async fn list_check_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ListAskConversationsParams>,
) -> Result<Json<Vec<DbConversationSummary>>, AppCommandError> {
    let rows =
        conv_commands::list_check_conversations_core(&state.db.conn, params.parent_conversation_id)
            .await?;
    Ok(Json(rows))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetachAskConversationParams {
    pub conversation_id: i32,
}

pub async fn detach_ask_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<DetachAskConversationParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::detach_ask_conversation_core(
        &state.emitter,
        &state.db.conn,
        params.conversation_id,
    )
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateChatConversationParams {
    pub agent_type: AgentType,
    pub title: Option<String>,
    /// Reuse an eagerly-created scratch dir (from `create_chat_dir`) instead of
    /// minting a new one, so the ACP cwd stays put across the first send.
    pub existing_dir: Option<String>,
    pub delegation_route_override: Option<crate::acp::delegation::route::DelegationRoutePolicy>,
}

pub async fn create_chat_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<CreateChatConversationParams>,
) -> Result<Json<conv_commands::CreateChatConversationResult>, AppCommandError> {
    let result = conv_commands::create_chat_conversation_core(
        &state.db.conn,
        &state.data_dir,
        params.agent_type,
        params.title,
        params.existing_dir.as_deref(),
        params.delegation_route_override,
    )
    .await?;
    conv_commands::emit_conversation_upsert(&state.emitter, &state.db.conn, result.conversation_id)
        .await;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetConversationDelegationRouteParams {
    pub conversation_id: i32,
    pub route_override: Option<crate::acp::delegation::route::DelegationRoutePolicy>,
}

pub async fn set_conversation_delegation_route(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SetConversationDelegationRouteParams>,
) -> Result<Json<DbConversationSummary>, AppCommandError> {
    let summary = conv_commands::set_conversation_delegation_route_core(
        &state.db.conn,
        params.conversation_id,
        params.route_override,
    )
    .await?;
    let snap = state.delegation_runtime_settings.snapshot();
    {
        let mut map = state.connection_manager.connections.lock().await;
        for conn in map.values_mut() {
            let bound = conn.state.try_read().ok().and_then(|s| s.conversation_id)
                == Some(params.conversation_id);
            if bound {
                conn.route_preference = params.route_override;
            }
        }
    }
    state
        .connection_manager
        .refresh_delegation_route_staleness_for_conversation(
            params.conversation_id,
            snap.route_policy,
            snap.enabled,
        )
        .await;
    conv_commands::emit_conversation_upsert(&state.emitter, &state.db.conn, params.conversation_id)
        .await;
    Ok(Json(summary))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetDraftDelegationRoutePreferenceParams {
    pub connection_id: String,
    pub route_override: Option<crate::acp::delegation::route::DelegationRoutePolicy>,
}

pub async fn set_draft_delegation_route_preference(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SetDraftDelegationRoutePreferenceParams>,
) -> Result<Json<()>, AppCommandError> {
    let snap = state.delegation_runtime_settings.snapshot();
    state
        .connection_manager
        .set_draft_delegation_route_preference(
            &params.connection_id,
            params.route_override,
            snap.route_policy,
            snap.enabled,
        )
        .await
        .map_err(|e| {
            e.app_command_error()
                .unwrap_or_else(|| AppCommandError::task_execution_failed(e.to_string()))
        })?;
    Ok(Json(()))
}

/// Eagerly create a chat-mode scratch directory (no DB rows) and return its
/// path. Web twin of the `create_chat_dir` Tauri command — lets the browser
/// client connect ACP at a real cwd the instant "no-folder mode" is selected.
pub async fn create_chat_dir(
    Extension(state): Extension<Arc<AppState>>,
) -> Result<Json<conv_commands::CreateChatDirResult>, AppCommandError> {
    let path = conv_commands::create_chat_dir_core(&state.data_dir)?;
    Ok(Json(conv_commands::CreateChatDirResult { path }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationStatusParams {
    pub conversation_id: i32,
    pub status: String,
}

pub async fn update_conversation_status(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateConversationStatusParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::update_conversation_status_and_notify(
        &state.db.conn,
        &state.emitter,
        params.conversation_id,
        params.status,
    )
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationTitleParams {
    pub conversation_id: i32,
    pub title: String,
}

pub async fn update_conversation_title(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateConversationTitleParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::update_conversation_title_core(
        &state.db.conn,
        state.auto_title_coordinator.as_ref(),
        params.conversation_id,
        params.title,
    )
    .await?;
    conv_commands::emit_conversation_upsert(&state.emitter, &state.db.conn, params.conversation_id)
        .await;
    conv_commands::sync_conversation_title_to_channels_core(
        &state.db.conn,
        &state.chat_channel_manager,
        params.conversation_id,
    )
    .await;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateConversationPinnedParams {
    pub conversation_id: i32,
    pub pinned: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveTurnGenerationStatParams {
    pub conversation_id: i32,
    pub user_ordinal: i32,
    pub generation_ms: u64,
    pub generation_tokens: u64,
}

pub async fn save_turn_generation_stat(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<SaveTurnGenerationStatParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::save_turn_generation_stat_core(
        &state.db.conn,
        params.conversation_id,
        params.user_ordinal,
        params.generation_ms,
        params.generation_tokens,
    )
    .await?;
    Ok(Json(()))
}

pub async fn update_conversation_pinned(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<UpdateConversationPinnedParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::update_conversation_pinned_core(
        &state.db.conn,
        params.conversation_id,
        params.pinned,
    )
    .await?;
    conv_commands::emit_conversation_upsert(&state.emitter, &state.db.conn, params.conversation_id)
        .await;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClearAwaitingReplyParams {
    pub conversation_id: i32,
    pub expected_token: String,
}

pub async fn clear_awaiting_reply(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<ClearAwaitingReplyParams>,
) -> Result<Json<ConversationStatePatch>, AppCommandError> {
    Ok(Json(
        conv_commands::clear_awaiting_reply_core(
            &state.db.conn,
            &state.emitter,
            params.conversation_id,
            params.expected_token,
        )
        .await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteConversationParams {
    pub conversation_id: i32,
}

pub async fn delete_conversation(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<DeleteConversationParams>,
) -> Result<Json<()>, AppCommandError> {
    conv_commands::delete_conversation_with_cleanup_core(
        &state.emitter,
        &state.db.conn,
        state.auto_title_coordinator.as_ref(),
        &state.connection_manager,
        params.conversation_id,
    )
    .await?;
    Ok(Json(()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveConversationsParams {
    pub conversation_ids: Vec<i32>,
    pub target_folder_id: i32,
}

pub async fn move_conversations(
    Extension(state): Extension<Arc<AppState>>,
    Json(params): Json<MoveConversationsParams>,
) -> Result<Json<conv_commands::MoveConversationsResult>, AppCommandError> {
    let result = conv_commands::move_conversations_core(
        &state.emitter,
        &state.db.conn,
        &state.connection_manager,
        params.conversation_ids,
        params.target_folder_id,
    )
    .await?;
    Ok(Json(result))
}
