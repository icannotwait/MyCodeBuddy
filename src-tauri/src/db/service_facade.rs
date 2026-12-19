//! Root view of `codeg_core::db::service`.
//!
//! Conversation inserts enroll an automatic-title job when the title API is
//! on. That enrollment reads the title-key store, which lives in this crate,
//! so every create that tests and commands reach through `crate::db` installs
//! the hook before the row is written.

pub use codeg_core::db::service::*;

pub mod conversation_service {
    use std::future::Future;
    use std::pin::Pin;

    use chrono::{DateTime, Utc};
    use sea_orm::DatabaseConnection;

    pub use codeg_core::db::service::conversation_service::*;

    use crate::db::error::DbError;

    pub fn install_conversation_enroll_hook() {
        let _ = codeg_core::db::service::conversation_service::set_conversation_created_hook(
            codeg_core::db::service::conversation_service::ConversationCreatedHook(enroll_created),
        );
    }

    fn enroll_created<'a>(
        conn: &'a DatabaseConnection,
        conversation_id: i32,
        now: DateTime<Utc>,
    ) -> Pin<Box<dyn Future<Output = Result<(), DbError>> + Send + 'a>> {
        Box::pin(async move {
            crate::auto_title::service::enroll_new_conversation(conn, conversation_id, now)
                .await
                .map(|_| ())
        })
    }

    pub async fn create(
        conn: &DatabaseConnection,
        folder_id: i32,
        agent_type: crate::models::AgentType,
        title: Option<String>,
        git_branch: Option<String>,
    ) -> Result<crate::db::entities::conversation::Model, DbError> {
        install_conversation_enroll_hook();
        codeg_core::db::service::conversation_service::create(
            conn, folder_id, agent_type, title, git_branch,
        )
        .await
    }

    pub async fn create_chat(
        conn: &DatabaseConnection,
        folder_id: i32,
        agent_type: crate::models::AgentType,
        title: Option<String>,
        git_branch: Option<String>,
    ) -> Result<crate::db::entities::conversation::Model, DbError> {
        install_conversation_enroll_hook();
        codeg_core::db::service::conversation_service::create_chat(
            conn, folder_id, agent_type, title, git_branch,
        )
        .await
    }

    pub async fn create_with_delegation(
        conn: &DatabaseConnection,
        folder_id: i32,
        agent_type: crate::models::AgentType,
        title: Option<String>,
        git_branch: Option<String>,
        delegation: Option<crate::acp::delegation::link::DelegationLink>,
    ) -> Result<crate::db::entities::conversation::Model, DbError> {
        install_conversation_enroll_hook();
        codeg_core::db::service::conversation_service::create_with_delegation(
            conn, folder_id, agent_type, title, git_branch, delegation,
        )
        .await
    }

    pub async fn create_check(
        conn: &DatabaseConnection,
        checked_conversation_id: i32,
        folder_id: i32,
        agent_type: crate::models::AgentType,
        title: Option<String>,
        git_branch: Option<String>,
    ) -> Result<crate::db::entities::conversation::Model, DbError> {
        install_conversation_enroll_hook();
        codeg_core::db::service::conversation_service::create_check(
            conn,
            checked_conversation_id,
            folder_id,
            agent_type,
            title,
            git_branch,
        )
        .await
    }

    pub async fn create_personal(
        conn: &DatabaseConnection,
        folder_id: i32,
        agent_type: crate::models::AgentType,
        title: Option<String>,
    ) -> Result<crate::db::entities::conversation::Model, DbError> {
        install_conversation_enroll_hook();
        codeg_core::db::service::conversation_service::create_personal(
            conn, folder_id, agent_type, title,
        )
        .await
    }

    pub async fn create_ask(
        conn: &DatabaseConnection,
        parent_conversation_id: i32,
        folder_id: i32,
        agent_type: crate::models::AgentType,
        title: Option<String>,
        git_branch: Option<String>,
    ) -> Result<crate::db::entities::conversation::Model, DbError> {
        install_conversation_enroll_hook();
        codeg_core::db::service::conversation_service::create_ask(
            conn,
            parent_conversation_id,
            folder_id,
            agent_type,
            title,
            git_branch,
        )
        .await
    }
}
