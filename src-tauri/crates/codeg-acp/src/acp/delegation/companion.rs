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
        self.features.raw.is_empty() || self.features.raw.iter().any(|feature| feature == name)
    }
}
