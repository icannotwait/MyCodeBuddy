//! Launch-arg companion context the roundtable parser still reads.
//!
//! The MCP companion process itself is the `codeg-mcp` package. This module
//! only carries the parent-launch record `roundtable::companion` builds.

use super::transport::CompanionRole;

#[derive(Debug, Clone, Default)]
pub struct CompanionFeatures {
    raw: Vec<String>,
}

impl CompanionFeatures {
    pub fn parse(raw: Option<&str>) -> Self {
        Self {
            raw: raw
                .unwrap_or("")
                .split(',')
                .map(str::trim)
                .filter(|part| !part.is_empty())
                .map(str::to_string)
                .collect(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct CompanionContext {
    pub parent_connection_id: String,
    pub socket_path: String,
    pub token: String,
    pub features: CompanionFeatures,
    pub role: CompanionRole,
    pub can_spawn_child: bool,
    pub connection_incarnation_id: String,
    pub custom_agents: Vec<String>,
    pub disabled_agents: Vec<String>,
    pub assistant_support: (),
    pub result_schema: (),
}

impl CompanionContext {
    pub fn allows_tool(&self, name: &str) -> bool {
        if self.features.raw.is_empty() {
            return true;
        }
        let enabled = |token: &str| self.features.raw.iter().any(|feature| feature == token);
        match name {
            "browser_list_tabs"
            | "browser_snapshot"
            | "browser_console_messages"
            | "browser_screenshot"
            | "browser_click"
            | "browser_hover"
            | "browser_type"
            | "browser_press_key"
            | "browser_select_option"
            | "browser_open_tab"
            | "browser_navigate"
            | "browser_close_tab" => enabled("browser"),
            "browser_eval" => enabled("browser") && enabled("browser_eval"),
            "computer_list_apps"
            | "computer_list_windows"
            | "computer_screenshot"
            | "computer_snapshot"
            | "computer_verify"
            | "computer_click"
            | "computer_drag"
            | "computer_scroll"
            | "computer_type"
            | "computer_press_key"
            | "computer_hold_key"
            | "computer_set_value"
            | "computer_restore"
            | "computer_invoke_menu" => enabled("computer"),
            "computer_launch_app" | "computer_set_window_frame" => {
                enabled("computer") && enabled("computer_launch")
            }
            "computer_clipboard_read" | "computer_clipboard_write" => {
                enabled("computer") && enabled("computer_clipboard")
            }
            "delegate_to_agent"
            | "continue_delegation"
            | "resume_delegation"
            | "get_delegation_status"
            | "cancel_delegation" => {
                enabled("delegation") && (self.role == CompanionRole::Root || self.can_spawn_child)
            }
            other => enabled(other),
        }
    }
}
