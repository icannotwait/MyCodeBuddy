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
use sea_orm::sqlx::pool::PoolConnection;
use sea_orm::sqlx::query_scalar;
use sea_orm::sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous};
use sea_orm::sqlx::Sqlite;
use sea_orm::{ConnectOptions, Database, DatabaseConnection};

use error::DbError;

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

/// Open a SQLite pool whose sqlx connect hook sets the profile on every
/// physical connection, including connections created after idle close.
///
/// `synchronous=NORMAL` is the process-crash bar. This does not select `FULL`.
pub async fn open_configured_sqlite(options: &DbOpenOptions) -> RtResult<DatabaseConnection> {
    connect_configured(options).await.map_err(db_error_to_rt)
}

/// Check out every slot in the pool at once and read each connection's pragmas.
///
/// A slot cannot be acquired twice, so `distinct_connections` is the number of
/// physical connections held together. The caller must not already be holding
/// the pool's connections.
pub async fn verify_connection_profile(
    conn: &DatabaseConnection,
) -> RtResult<ConnectionProfileReport> {
    read_connection_profile(conn).await.map_err(db_error_to_rt)
}

async fn connect_configured(options: &DbOpenOptions) -> Result<DatabaseConnection, DbError> {
    let mut opts = ConnectOptions::new(options.url.clone());
    opts.max_connections(options.max_connections)
        .min_connections(options.min_connections)
        .connect_timeout(options.connect_timeout)
        .sqlx_logging(false)
        .map_sqlx_sqlite_opts(install_sqlite_profile);
    if let Some(idle_timeout) = options.idle_timeout {
        opts.idle_timeout(idle_timeout);
    }
    Database::connect(opts).await.map_err(Into::into)
}

/// `journal_mode=WAL` also sticks in the database header. The other settings
/// are per connection and are applied again each time sqlx opens one.
fn install_sqlite_profile(options: SqliteConnectOptions) -> SqliteConnectOptions {
    options
        .busy_timeout(Duration::from_millis(5_000))
        .foreign_keys(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Normal)
        .pragma("cache_size", "-8000")
}

async fn read_connection_profile(
    conn: &DatabaseConnection,
) -> Result<ConnectionProfileReport, DbError> {
    let pool = conn.get_sqlite_connection_pool();
    let slots = pool.options().get_max_connections();
    let mut held = Vec::with_capacity(slots as usize);
    for _ in 0..slots {
        held.push(pool.acquire().await.map_err(sqlx_db_error)?);
    }
    let mut connections = Vec::with_capacity(held.len());
    for connection in &mut held {
        connections.push(read_one_profile(connection).await?);
    }
    let distinct_connections = connections.len();
    drop(held);
    Ok(ConnectionProfileReport {
        distinct_connections,
        connections,
    })
}

async fn read_one_profile(
    connection: &mut PoolConnection<Sqlite>,
) -> Result<ConnectionProfile, DbError> {
    let foreign_keys = pragma_i64(connection, "PRAGMA foreign_keys").await?;
    let busy_timeout_ms = pragma_i64(connection, "PRAGMA busy_timeout").await?;
    let journal_mode = pragma_text(connection, "PRAGMA journal_mode").await?;
    let synchronous_level = pragma_i64(connection, "PRAGMA synchronous").await?;
    let cache_size = pragma_i64(connection, "PRAGMA cache_size").await?;
    Ok(ConnectionProfile {
        foreign_keys: foreign_keys != 0,
        busy_timeout_ms,
        journal_mode: journal_mode.to_ascii_uppercase(),
        synchronous: synchronous_name(synchronous_level)?,
        cache_size,
    })
}

async fn pragma_i64(
    connection: &mut PoolConnection<Sqlite>,
    sql: &'static str,
) -> Result<i64, DbError> {
    let value: i64 = query_scalar::<Sqlite, i64>(sql)
        .fetch_one(&mut **connection)
        .await
        .map_err(sqlx_db_error)?;
    Ok(value)
}

async fn pragma_text(
    connection: &mut PoolConnection<Sqlite>,
    sql: &'static str,
) -> Result<String, DbError> {
    let value: String = query_scalar::<Sqlite, String>(sql)
        .fetch_one(&mut **connection)
        .await
        .map_err(sqlx_db_error)?;
    Ok(value)
}

fn synchronous_name(level: i64) -> Result<String, DbError> {
    let name = match level {
        0 => "OFF",
        1 => "NORMAL",
        2 => "FULL",
        3 => "EXTRA",
        _ => {
            return Err(DbError::Database(sea_orm::DbErr::Custom(format!(
                "unknown synchronous level {level}"
            ))))
        }
    };
    Ok(name.to_owned())
}

fn sqlx_db_error(error: impl std::fmt::Display) -> DbError {
    DbError::Database(sea_orm::DbErr::Custom(error.to_string()))
}

fn db_error_to_rt(error: DbError) -> RtError {
    RtError {
        code: ErrorCode::StorageUnavailable,
        message: "Storage is unavailable.".to_owned(),
        retryable: ErrorCode::StorageUnavailable.retryable(),
        current_revision: None,
        details: ErrorDetails {
            reason: Some(error.to_string()),
            field_errors: Vec::new(),
        },
    }
}
