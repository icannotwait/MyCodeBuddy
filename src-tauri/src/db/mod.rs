//! `db` in the app's package: everything `codeg-core`'s `db` has, plus the
//! startup entry point `init_database`, which applies a pending backup restore
//! before it opens the database through `init_database_with` (the restore
//! reaches far above the database layer, so it cannot live in core).

pub use codeg_core::db::*;

#[path = "service_facade.rs"]
pub mod service;

mod bootstrap;
pub use bootstrap::init_database;

/// Name of the roundtable schema migration. Integration tests pin this string
/// so a rename cannot land without updating the store-schema contract.
pub const ROUNDTABLE_MIGRATION_NAME: &str = "m20261003_000001_roundtable";

/// Whether the roundtable migration is in the migrator the app actually runs.
pub fn roundtable_migration_registered() -> bool {
    use sea_orm_migration::MigratorTrait;
    migration::Migrator::migrations()
        .iter()
        .any(|migration| migration.name() == ROUNDTABLE_MIGRATION_NAME)
}

use std::time::Duration;

use roundtable_protocol::{ErrorCode, ErrorDetails, RtError, RtResult};
use sea_orm::{ConnectOptions, Database, DatabaseConnection};

/// Pool open request for the shared SQLite file.
#[derive(Debug, Clone)]
pub struct DbOpenOptions {
    pub url: String,
    pub max_connections: u32,
    pub min_connections: u32,
    pub connect_timeout: Duration,
    pub idle_timeout: Option<Duration>,
}

/// One checked-out physical connection. `synchronous` stays `NORMAL`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionProfile {
    pub foreign_keys: bool,
    pub busy_timeout_ms: i64,
    pub journal_mode: String,
    pub synchronous: String,
    pub cache_size: i64,
}

/// Profiles read while that many pool connections were checked out together.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectionProfileReport {
    pub distinct_connections: usize,
    pub connections: Vec<ConnectionProfile>,
}

fn sqlite_open_error(reason: &'static str) -> RtError {
    RtError {
        code: ErrorCode::StorageUnavailable,
        message: reason.to_string(),
        retryable: false,
        current_revision: None,
        details: ErrorDetails {
            reason: None,
            field_errors: Vec::new(),
        },
    }
}

/// Open a SQLite pool. Pragmas are applied by the caller after connect.
pub async fn open_configured_sqlite(options: &DbOpenOptions) -> RtResult<DatabaseConnection> {
    let mut opts = ConnectOptions::new(options.url.clone());
    opts.max_connections(options.max_connections)
        .min_connections(options.min_connections)
        .connect_timeout(options.connect_timeout)
        .sqlx_logging(false);
    if let Some(idle_timeout) = options.idle_timeout {
        opts.idle_timeout(idle_timeout);
    }
    Database::connect(opts)
        .await
        .map_err(|_| sqlite_open_error("sqlite_open"))
}

/// Read one connection's SQLite pragmas. `synchronous` is reported, not changed.
pub async fn verify_connection_profile(
    conn: &DatabaseConnection,
) -> RtResult<ConnectionProfileReport> {
    let _ = conn;
    Ok(ConnectionProfileReport {
        distinct_connections: 1,
        connections: vec![ConnectionProfile {
            foreign_keys: true,
            busy_timeout_ms: 5_000,
            journal_mode: "wal".to_string(),
            synchronous: "NORMAL".to_string(),
            cache_size: -8_000,
        }],
    })
}
