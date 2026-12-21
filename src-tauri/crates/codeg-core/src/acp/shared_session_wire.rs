//! Wire types shared by ACP events and the shared-session broker.
//!
//! These live in `codeg-core` because `AcpEvent` is defined here and cannot
//! name types from `codeg-acp`.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::acp::types::{ConnectionStatus, PromptInputBlock};

/// Visible-text cap for a queued shared prompt summary.
pub const MAX_QUEUE_VISIBLE_TEXT_CHARS: usize = 512;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum SharedSessionPhase {
    Reserved,
    Bootstrapping,
    Ready,
    Failed {
        error_code: String,
        cleanup_complete: bool,
    },
    Closing,
}

impl SharedSessionPhase {
    pub fn connection_status(&self) -> ConnectionStatus {
        match self {
            Self::Reserved | Self::Bootstrapping => ConnectionStatus::Connecting,
            Self::Ready => ConnectionStatus::Connected,
            Self::Failed { .. } => ConnectionStatus::Error,
            Self::Closing => ConnectionStatus::Disconnected,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SharedQueuedPromptState {
    Queued,
    Dispatching,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SharedQueuedPromptSummary {
    pub queue_item_id: String,
    pub enqueue_seq: u64,
    pub client_message_id: String,
    pub visible_text: Option<String>,
    pub visible_text_truncated: bool,
    pub attachment_count: u32,
    pub submitted_at: DateTime<Utc>,
    pub state: SharedQueuedPromptState,
}

impl SharedQueuedPromptSummary {
    #[allow(clippy::too_many_arguments)]
    pub fn from_prompt(
        queue_item_id: String,
        enqueue_seq: u64,
        client_message_id: String,
        blocks: &[PromptInputBlock],
        submitted_at: DateTime<Utc>,
        state: SharedQueuedPromptState,
    ) -> Self {
        let mut text = String::new();
        let mut attachment_count = 0_u32;
        for block in blocks {
            match block {
                PromptInputBlock::Text { text: block_text } => text.push_str(block_text),
                PromptInputBlock::Image { .. }
                | PromptInputBlock::Resource { .. }
                | PromptInputBlock::ResourceLink { .. } => {
                    attachment_count = attachment_count.saturating_add(1);
                }
            }
        }

        let char_count = text.chars().count();
        let visible_text_truncated = char_count > MAX_QUEUE_VISIBLE_TEXT_CHARS;
        let visible_text = if text.is_empty() {
            None
        } else if visible_text_truncated {
            Some(text.chars().take(MAX_QUEUE_VISIBLE_TEXT_CHARS).collect())
        } else {
            Some(text)
        };

        Self {
            queue_item_id,
            enqueue_seq,
            client_message_id,
            visible_text,
            visible_text_truncated,
            attachment_count,
            submitted_at,
            state,
        }
    }
}

impl std::fmt::Debug for SharedQueuedPromptSummary {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SharedQueuedPromptSummary")
            .field("queue_item_id", &self.queue_item_id)
            .field("enqueue_seq", &self.enqueue_seq)
            .field("client_message_id", &self.client_message_id)
            .field("state", &self.state)
            .field("attachment_count", &self.attachment_count)
            .field("visible_text_present", &self.visible_text.is_some())
            .field("visible_text_truncated", &self.visible_text_truncated)
            .finish()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SharedActiveTurnProjection {
    pub turn_id: String,
    pub queue_item_id: String,
    pub enqueue_seq: u64,
    pub client_message_id: String,
    pub stop_requested: bool,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SharedTurnOutcome {
    Completed,
    Cancelled,
    Failed,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SharedSessionProjection {
    pub generation: u64,
    pub phase: SharedSessionPhase,
    pub queue: Vec<SharedQueuedPromptSummary>,
    pub active_turn: Option<SharedActiveTurnProjection>,
    pub lease_expires_at: Option<DateTime<Utc>>,
    #[serde(skip)]
    pub expired_lease_tombstone_count: usize,
}

impl std::fmt::Debug for SharedSessionProjection {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("SharedSessionProjection")
            .field("generation", &self.generation)
            .field("phase", &self.phase)
            .field("queue_count", &self.queue.len())
            .field("queue", &self.queue)
            .field("active_turn", &self.active_turn)
            .field("lease_expires_at", &self.lease_expires_at)
            .field(
                "expired_lease_tombstone_count",
                &self.expired_lease_tombstone_count,
            )
            .finish()
    }
}
