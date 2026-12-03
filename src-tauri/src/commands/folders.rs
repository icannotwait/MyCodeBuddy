use std::cmp::Reverse;
use std::collections::{hash_map::DefaultHasher, BinaryHeap, HashMap, HashSet};
use std::fs::OpenOptions;
use std::hash::{Hash, Hasher};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::UNIX_EPOCH;

use base64::Engine as _;
use ignore::WalkBuilder;
use serde::Serialize;

use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

#[cfg(feature = "tauri-runtime")]
use tauri::Manager;

use crate::app_error::AppCommandError;
use crate::commands::confined_file::{
    read_confined_regular_file, run_file_io, ConfinedRead, FILE_BASE64_DEFAULT_MAX_BYTES,
    FILE_BASE64_MAX_BYTES,
};
use crate::db::error::DbError;
use crate::db::service::{folder_group_service, folder_service};
use crate::db::AppDatabase;
use crate::models::GitCredentials;
use crate::models::{FolderDetail, FolderGroupDetail, FolderHistoryEntry, SidebarLayoutEntry};
use crate::web::event_bridge::EventEmitter;

/// Configure a git command for remote operations:
/// - Always disable interactive prompts (prevent hanging in a GUI app)
/// - If explicit credentials are provided, use them directly
/// - Otherwise, try to inject stored account credentials
async fn prepare_remote_git_cmd(
    cmd: &mut tokio::process::Command,
    repo_path: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) {
    prepare_remote_git_cmd_with_remote(cmd, repo_path, None, credentials, db, data_dir).await;
}

/// Same as `prepare_remote_git_cmd` but allows specifying a remote name
/// to match credentials against the correct remote URL.
async fn prepare_remote_git_cmd_with_remote(
    cmd: &mut tokio::process::Command,
    repo_path: &str,
    remote_name: Option<&str>,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) {
    cmd.env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null());

    if let Some(creds) = credentials {
        // Explicit credentials provided (e.g. from credential dialog)
        if let Ok(askpass) = crate::git_credential::ensure_askpass_script(data_dir) {
            crate::git_credential::inject_credentials(
                cmd,
                &creds.username,
                &creds.password,
                &askpass,
            );
        }
    } else {
        // Fall back to stored accounts, matching against the specified remote
        crate::git_credential::try_inject_for_repo_remote(
            cmd,
            repo_path,
            remote_name,
            &db.conn,
            data_dir,
        )
        .await;
    }
}

/// Same as `prepare_remote_git_cmd` but for clone (URL only, no repo yet).
async fn prepare_remote_git_cmd_for_url(
    cmd: &mut tokio::process::Command,
    clone_url: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) {
    cmd.env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null());

    if let Some(creds) = credentials {
        if let Ok(askpass) = crate::git_credential::ensure_askpass_script(data_dir) {
            crate::git_credential::inject_credentials(
                cmd,
                &creds.username,
                &creds.password,
                &askpass,
            );
        }
    } else {
        crate::git_credential::try_inject_for_url(cmd, clone_url, &db.conn, data_dir).await;
    }
}

/// Classify a git remote command error, detecting authentication failures.
pub(crate) fn classify_remote_git_error(operation: &str, stderr: &[u8]) -> AppCommandError {
    let msg = String::from_utf8_lossy(stderr).trim().to_string();
    tracing::error!("[GIT_CMD] {} failed, stderr: {}", operation, msg);
    let lower = msg.to_lowercase();

    if lower.contains("authentication failed")
        || lower.contains("invalid credentials")
        || lower.contains("could not read username")
        || lower.contains("could not read password")
        || lower.contains("logon failed")
        || lower.contains("terminal prompts disabled")
        || lower.contains("the requested url returned error: 401")
        || lower.contains("the requested url returned error: 403")
        || lower.contains("http basic: access denied")
    {
        return AppCommandError::authentication_failed(format!(
            "git {operation}: authentication failed. Configure a GitHub account in Settings → Version Control."
        ))
        .with_detail(msg);
    }

    if lower.contains("could not resolve host")
        || lower.contains("unable to access")
        || lower.contains("connection refused")
        || lower.contains("network is unreachable")
    {
        return AppCommandError::network(format!("git {operation}: network error"))
            .with_detail(msg);
    }

    AppCommandError::external_command(format!("git {operation} failed"), msg)
}

#[derive(Debug, Serialize)]
pub struct GitStatusEntry {
    pub status: String,
    pub file: String,
}

#[derive(Debug, Serialize)]
pub struct GitBranchList {
    pub local: Vec<String>,
    pub remote: Vec<String>,
    /// Branches checked out in another worktree than the queried path.
    pub worktree_branches: Vec<String>,
    /// The main working tree's branch when querying from a linked worktree.
    pub main_worktree_branch: Option<String>,
}

/// Where a given branch is checked out, resolved against the registered folders.
/// `path` is the canonical filesystem path of the worktree (or main working
/// tree) hosting the branch — `None` when the branch is not checked out in any
/// worktree. `folder_id` is the registered folder whose canonicalized path
/// matches `path` — `None` for an external/unregistered worktree. Drives the
/// branch selector's "navigate vs checkout" decision.
#[derive(Debug, Serialize)]
pub struct WorktreeResolution {
    pub path: Option<String>,
    pub folder_id: Option<i32>,
}

/// Result of removing a linked worktree and, optionally, its branch/folder.
#[derive(Debug, Serialize)]
pub struct GitWorktreeRemoval {
    pub worktree_path: Option<String>,
    pub branch_deleted: bool,
    pub folder_id: Option<i32>,
    pub reparented: u32,
}

#[derive(Debug, Serialize)]
pub struct GitConflictInfo {
    pub has_conflicts: bool,
    pub conflicted_files: Vec<String>,
    pub operation: String,
    pub upstream_commit: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct GitPullResult {
    pub updated_files: usize,
    pub conflict: Option<GitConflictInfo>,
}

#[derive(Debug, Serialize)]
pub struct GitPushResult {
    pub pushed_commits: usize,
    pub upstream_set: bool,
}

#[derive(Debug, Serialize)]
pub struct GitPushInfo {
    pub branch: String,
    pub remotes: Vec<GitRemote>,
    pub tracking_remote: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct GitMergeResult {
    pub merged_commits: usize,
    pub conflict: Option<GitConflictInfo>,
}

#[derive(Debug, Serialize)]
pub struct GitRebaseResult {
    pub message: String,
    pub conflict: Option<GitConflictInfo>,
}

#[derive(Debug, Serialize)]
pub struct GitConflictFileVersions {
    pub base: String,
    pub ours: String,
    pub theirs: String,
    pub merged: String,
}

#[derive(Debug, Serialize)]
pub struct GitCommitResult {
    pub committed_files: usize,
}

#[derive(Debug, Serialize)]
pub struct GitStashEntry {
    pub index: usize,
    pub message: String,
    pub branch: String,
    pub date: String,
    pub ref_name: String,
}

#[derive(Debug, Serialize)]
pub struct GitRemote {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
struct GitCommitSucceededEvent {
    folder_id: i32,
    committed_files: usize,
}

#[derive(Debug, Clone, Serialize)]
struct GitPushSucceededEvent {
    folder_id: i32,
    pushed_commits: usize,
    upstream_set: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FileTreeNode {
    File {
        name: String,
        path: String,
    },
    Dir {
        name: String,
        path: String,
        children: Vec<FileTreeNode>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        symlink: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceEntryKind {
    File,
    Dir,
}

/// A flat workspace entry produced by `list_workspace_files`. Unlike the nested
/// `FileTreeNode`, this is a single flat record suited to fuzzy file search.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct WorkspaceFileEntry {
    pub name: String,
    /// Path relative to the workspace root, always forward-slashed.
    pub path: String,
    pub kind: WorkspaceEntryKind,
}

#[derive(Debug, Serialize)]
pub struct FilePreviewContent {
    pub path: String,
    pub content: String,
}

#[derive(Debug, Serialize)]
pub struct FileEditContent {
    pub path: String,
    pub content: String,
    pub etag: String,
    pub mtime_ms: Option<i64>,
    pub readonly: bool,
    pub line_ending: String,
}

#[derive(Debug, Serialize)]
pub struct FileSaveResult {
    pub path: String,
    pub etag: String,
    pub mtime_ms: Option<i64>,
    pub readonly: bool,
    pub line_ending: String,
}

#[derive(Debug, Serialize)]
pub struct GitLogEntry {
    pub hash: String,
    pub full_hash: String,
    pub author: String,
    pub date: String,
    pub message: String,
    pub files: Vec<GitLogFileChange>,
    pub pushed: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct GitLogFileChange {
    pub path: String,
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Serialize)]
pub struct GitLogResult {
    pub entries: Vec<GitLogEntry>,
    pub has_upstream: bool,
}

fn count_non_empty_lines(content: &str) -> usize {
    content
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .count()
}

fn parse_count_from_output(stdout: &[u8]) -> Option<usize> {
    String::from_utf8_lossy(stdout).trim().parse::<usize>().ok()
}

pub(crate) fn git_command_error(operation: &str, stderr: &[u8]) -> AppCommandError {
    let stderr = String::from_utf8_lossy(stderr).trim().to_string();
    AppCommandError::external_command(format!("git {operation} failed"), stderr)
}

use crate::git_repo::ensure_git_repo;

pub(crate) async fn detect_conflicts(path: &str) -> Result<Vec<String>, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args(["diff", "--name-only", "--diff-filter=U"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Ok(vec![]);
    }

    Ok(String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(unquote_git_path)
        .filter(|l| !l.is_empty())
        .collect())
}

async fn get_head_hash(path: &str) -> Result<Option<String>, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Ok(None);
    }

    let head = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if head.is_empty() {
        return Ok(None);
    }
    Ok(Some(head))
}

async fn count_files_in_commit(path: &str, commit: &str) -> Result<usize, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["show", "--name-only", "--pretty=format:", commit])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("show", &output.stderr));
    }

    Ok(count_non_empty_lines(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

async fn count_changed_files_between(
    path: &str,
    base: &str,
    head: &str,
) -> Result<usize, AppCommandError> {
    let range = format!("{}..{}", base, head);
    let output = crate::process::tokio_command("git")
        .args(["diff", "--name-only", &range])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("diff", &output.stderr));
    }

    Ok(count_non_empty_lines(&String::from_utf8_lossy(
        &output.stdout,
    )))
}

/// Reject a caller-supplied push target that isn't a plain branch name.
///
/// The value reaches `git` as its own argv element (no shell), so quoting isn't
/// the concern — it's that `git push <remote> <value>` reads the value as a
/// REFSPEC, and this path is reachable from the push window's `?branch=` query
/// and from the server-mode HTTP API. Left unchecked, `:main` deletes the remote
/// branch, `+main:main` force-pushes over it, and `--mirror` parses as a flag.
/// So: no leading `-`/`+`, no `:`, no whitespace or control characters. What
/// survives can only be a single ref name — `ensure_local_branch_exists` then
/// confirms it actually is one.
pub(crate) fn ensure_pushable_branch_name(branch: &str) -> Result<(), AppCommandError> {
    let rejected = branch.is_empty()
        || branch.starts_with('-')
        || branch.starts_with('+')
        || branch.contains(':')
        || branch.chars().any(|c| c.is_whitespace() || c.is_control());
    if rejected {
        return Err(AppCommandError::invalid_input("Invalid branch name")
            .with_detail(format!("branch={branch}")));
    }
    Ok(())
}

async fn ensure_local_branch_exists(path: &str, branch: &str) -> Result<(), AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args([
            "show-ref",
            "--verify",
            "--quiet",
            &format!("refs/heads/{branch}"),
        ])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    if !output.status.success() {
        return Err(
            AppCommandError::not_found("Branch not found").with_detail(format!("branch={branch}"))
        );
    }
    Ok(())
}

async fn estimate_push_commit_count(path: &str, branch: Option<&str>) -> usize {
    let rev = match branch {
        Some(name) => format!("refs/heads/{name}"),
        None => "HEAD".to_string(),
    };
    let push_range = match branch {
        Some(name) => format!("{name}@{{push}}..refs/heads/{name}"),
        None => "@{push}..HEAD".to_string(),
    };
    let upstream_ahead = crate::process::tokio_command("git")
        .args(["rev-list", "--count", &push_range])
        .current_dir(path)
        .output()
        .await;
    if let Ok(output) = upstream_ahead {
        if output.status.success() {
            if let Some(count) = parse_count_from_output(&output.stdout) {
                return count;
            }
        }
    }

    let branch = match branch {
        Some(name) => name.to_string(),
        None => {
            let branch_output = crate::process::tokio_command("git")
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .current_dir(path)
                .output()
                .await;
            let Ok(branch_output) = branch_output else {
                return 0;
            };
            if !branch_output.status.success() {
                return 0;
            }
            String::from_utf8_lossy(&branch_output.stdout)
                .trim()
                .to_string()
        }
    };
    if branch.is_empty() || branch == "HEAD" {
        return 0;
    }

    let remote_key = format!("branch.{}.remote", branch);
    let remote_output = crate::process::tokio_command("git")
        .args(["config", "--get", &remote_key])
        .current_dir(path)
        .output()
        .await;
    let remote = remote_output
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "origin".to_string());

    let remote_arg = format!("--remotes={}", remote);
    let output = crate::process::tokio_command("git")
        .args(["rev-list", "--count", &rev, "--not", &remote_arg])
        .current_dir(path)
        .output()
        .await;
    let Ok(output) = output else {
        return 0;
    };
    if !output.status.success() {
        return 0;
    }

    parse_count_from_output(&output.stdout).unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Shared core functions (used by both Tauri commands and web handlers)
// ---------------------------------------------------------------------------

pub async fn get_folder_core(db: &AppDatabase, folder_id: i32) -> Result<FolderDetail, DbError> {
    folder_service::get_folder_by_id(&db.conn, folder_id)
        .await?
        .ok_or_else(|| DbError::Migration(format!("Folder {} not found", folder_id)))
}

/// Emit a `folder://changed` Upsert so every client inserts-or-replaces the
/// folder in its workspace list in real time. Used by headless producers — the
/// automation engine minting a per-run worktree — whose folders no client would
/// otherwise learn about until the next full `fetchFolders` (leaving any
/// conversation produced inside them unplaceable in the sidebar). Best-effort:
/// the folder is already persisted, so a dropped event reconciles on the next
/// refresh / WS reconnect.
///
/// Unlike [`open_folder_in_workspace_core`], this ONLY syncs the folder list — it
/// never opens or focuses a tab — so a background emitter can't steal focus.
pub(crate) fn emit_folder_upsert(emitter: &EventEmitter, detail: FolderDetail) {
    crate::web::event_bridge::emit_event(
        emitter,
        crate::web::event_bridge::FOLDER_CHANGED_EVENT,
        crate::web::event_bridge::FolderChange::Upsert {
            folder: Box::new(detail),
        },
    );
}

pub(crate) fn emit_folder_deleted(emitter: &EventEmitter, folder_id: i32) {
    crate::web::event_bridge::emit_event(
        emitter,
        crate::web::event_bridge::FOLDER_CHANGED_EVENT,
        crate::web::event_bridge::FolderChange::Deleted { id: folder_id },
    );
}

/// Emit a `folder://changed` Close so every client drops open membership.
/// `UserRemove` is sticky (no draft re-open); `AutoEmpty` may re-open when a
/// local draft still targets the folder. Best-effort: dropped events reconcile
/// on the next fenced open-list refetch / reconnect.
pub(crate) fn emit_folder_close(
    emitter: &EventEmitter,
    folder_id: i32,
    cause: crate::web::event_bridge::FolderCloseCause,
) {
    crate::web::event_bridge::emit_event(
        emitter,
        crate::web::event_bridge::FOLDER_CHANGED_EVENT,
        crate::web::event_bridge::FolderChange::Close { folder_id, cause },
    );
}

/// Result of visibility-only conditional close (`close_folder_if_empty`).
#[derive(Debug, Clone, Serialize)]
pub struct CloseFolderIfEmptyResult {
    pub closed: bool,
}

/// Atomic visibility-only close: flip `is_open` false only when the folder is
/// open, regular, not deleted, and has zero live conversations. Emits
/// `Close{AutoEmpty}` **only** when the flip succeeds. Never cascades tabs,
/// office watches, or soft-deletes history (unlike user remove).
pub async fn close_folder_if_empty_core(
    db: &AppDatabase,
    emitter: &EventEmitter,
    folder_id: i32,
) -> Result<bool, AppCommandError> {
    let closed = folder_service::close_folder_if_no_live_conversations(&db.conn, folder_id)
        .await
        .map_err(AppCommandError::from)?;
    if closed {
        emit_folder_close(
            emitter,
            folder_id,
            crate::web::event_bridge::FolderCloseCause::AutoEmpty,
        );
    }
    Ok(closed)
}

/// Startup readiness barrier: close every open regular folder that currently
/// has zero live conversations.
///
/// Must be **awaited / `block_on`'d** to completion before the first
/// client-visible open-folder list (desktop webview workspace load; server
/// routes that return open folders). Do **not** fire-and-forget like chat-dir
/// GC. Failure is logged by the caller and must not crash the process.
///
/// Returns closed folder ids. Does not emit `Close` events — at true cold
/// start no clients are connected yet; mid-session auto-close paths use
/// [`close_folder_if_empty_core`] which emits `AutoEmpty`.
pub async fn reconcile_empty_open_folders_core(
    db: &AppDatabase,
) -> Result<Vec<i32>, AppCommandError> {
    folder_service::close_open_folders_with_no_live_conversations(&db.conn)
        .await
        .map_err(AppCommandError::from)
}

pub async fn load_folder_history_core(
    db: &AppDatabase,
) -> Result<Vec<FolderHistoryEntry>, AppCommandError> {
    folder_service::list_folders(&db.conn)
        .await
        .map_err(AppCommandError::from)
}

pub async fn add_folder_to_history_core(
    db: &AppDatabase,
    path: String,
) -> Result<FolderHistoryEntry, DbError> {
    folder_service::add_folder(&db.conn, &path).await
}

pub async fn remove_folder_from_history_core(
    db: &AppDatabase,
    path: String,
) -> Result<(), AppCommandError> {
    folder_service::remove_folder(&db.conn, &path)
        .await
        .map_err(AppCommandError::from)
}

pub async fn list_open_folders_core(
    db: &AppDatabase,
) -> Result<Vec<FolderHistoryEntry>, AppCommandError> {
    folder_service::list_open_folders(&db.conn)
        .await
        .map_err(AppCommandError::from)
}

pub async fn list_open_folder_details_core(
    db: &AppDatabase,
) -> Result<Vec<FolderDetail>, AppCommandError> {
    folder_service::list_open_folder_details(&db.conn)
        .await
        .map_err(AppCommandError::from)
}

pub async fn list_all_folder_details_core(
    db: &AppDatabase,
) -> Result<Vec<FolderDetail>, AppCommandError> {
    folder_service::list_all_folder_details(&db.conn)
        .await
        .map_err(AppCommandError::from)
}

pub async fn open_folder_core(
    db: &AppDatabase,
    path: String,
) -> Result<FolderDetail, AppCommandError> {
    let entry = folder_service::add_folder(&db.conn, &path)
        .await
        .map_err(AppCommandError::from)?;
    folder_service::get_folder_by_id(&db.conn, entry.id)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(|| AppCommandError::not_found("Folder not found after add"))
}

/// Open a freshly created git worktree directory as a folder, recording the
/// *root* folder it descends from. Parents are flattened: a worktree created
/// from another worktree still records the original root, so every worktree of a
/// repo groups under that one repo folder. An unknown / non-positive
/// `source_folder_id` degrades to a top-level folder (`parent_id = None`) rather
/// than erroring.
pub async fn open_worktree_folder_core(
    db: &AppDatabase,
    path: String,
    source_folder_id: i32,
) -> Result<FolderDetail, AppCommandError> {
    let parent_id = if source_folder_id > 0 {
        folder_service::get_folder_by_id(&db.conn, source_folder_id)
            .await
            .map_err(AppCommandError::from)?
            .map(|src| src.parent_id.unwrap_or(src.id))
    } else {
        None
    };
    let entry = folder_service::add_folder_with_parent(&db.conn, &path, parent_id)
        .await
        .map_err(AppCommandError::from)?;
    seed_worktree_alias(db, entry.id, &path).await;
    folder_service::get_folder_by_id(&db.conn, entry.id)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(|| AppCommandError::not_found("Folder not found after add"))
}

/// Default a worktree folder's alias to the branch checked out at `path`.
///
/// Best-effort in both directions, and deliberately silent:
/// - The branch is read from the directory itself rather than threaded from the
///   caller, so registrations that never knew a branch name (a pre-existing
///   checkout the branch switcher just adopted) get labeled too, and the label
///   can never disagree with what is actually checked out there.
/// - A detached HEAD, a path that is gone, or git missing entirely all resolve to
///   "no branch" and leave the folder unlabeled — the sidebar then falls back to
///   the directory name exactly as before.
/// - The write only lands when no alias is set yet (see
///   [`folder_service::seed_folder_alias`]), so re-registering a worktree — a
///   task retry, a re-created checkout — never overwrites a name the user chose.
pub(crate) async fn seed_worktree_alias(db: &AppDatabase, folder_id: i32, path: &str) {
    let Some(branch) = resolve_git_head(path).await.ok().and_then(|h| h.branch) else {
        return;
    };
    if let Err(e) = folder_service::seed_folder_alias(&db.conn, folder_id, &branch).await {
        tracing::warn!("[folders] could not seed folder {folder_id}'s alias from git: {e}");
    }
}

/// Label every already-registered worktree folder that has no alias with the
/// branch it currently has checked out — the one-shot startup counterpart of the
/// seeding [`open_worktree_folder_core`] now does at registration time.
///
/// Without it the feature would only ever reach worktrees created from here on,
/// leaving every worktree already in the sidebar showing its directory name.
/// Each row is seeded through the same never-clobber path, so a worktree the
/// user has already named is skipped, and one whose directory is gone (or is
/// detached) simply stays unlabeled and is retried next launch — a handful of
/// fast git failures, not a growing cost, since a successful seed removes the
/// row from the work list for good.
///
/// Folders that are in the workspace when they get labeled are broadcast, so a
/// client that fetched its folder list before this finished still updates in
/// place. A closed folder is labeled just the same but deliberately NOT
/// broadcast: `folder://changed` Upsert means "insert-or-replace in the open
/// folder list", so announcing one would put a folder the user closed back in
/// their sidebar. Whether it is open is read fresh at that moment rather than
/// taken from the work list — walking every folder takes long enough (a git call
/// each) for the user to close one in the middle — and reopening it later
/// re-reads the row anyway, so the label still lands. Returns how many were
/// labeled.
pub async fn backfill_worktree_folder_aliases(emitter: &EventEmitter, db: &AppDatabase) -> usize {
    let pending = match folder_service::list_worktree_folders_missing_alias(&db.conn).await {
        Ok(rows) => rows,
        Err(e) => {
            tracing::warn!("[folders] worktree alias backfill could not list folders: {e}");
            return 0;
        }
    };

    let mut labeled = 0;
    for (folder_id, path) in pending {
        let Some(branch) = resolve_git_head(&path).await.ok().and_then(|h| h.branch) else {
            continue;
        };
        match folder_service::seed_folder_alias(&db.conn, folder_id, &branch).await {
            Ok(true) => {
                labeled += 1;
                if let Ok(Some(detail)) =
                    folder_service::get_open_folder_by_id(&db.conn, folder_id).await
                {
                    emit_folder_upsert(emitter, detail);
                }
            }
            Ok(false) => {}
            Err(e) => {
                tracing::warn!("[folders] worktree alias backfill failed for {folder_id}: {e}");
            }
        }
    }
    labeled
}

/// Open a folder into the workspace and announce it so the workspace window
/// can surface it. Used by the project launcher, which lives in its own
/// window/tab and can't reach the workspace's React state directly. Emitting
/// through the shared `EventEmitter` routes the signal correctly in every
/// runtime — Tauri events (desktop), the WebSocket broadcaster (server), and
/// the remote server's broadcaster (remote desktop) — so only windows talking
/// to this same backend react.
pub async fn open_folder_in_workspace_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    path: String,
) -> Result<FolderDetail, AppCommandError> {
    let detail = open_folder_core(db, path).await?;
    // Membership must converge for all clients (upsert), while the focus handoff
    // for the workspace window stays on the dedicated open-in-workspace channel.
    emit_folder_upsert(emitter, detail.clone());
    crate::web::event_bridge::emit_event(emitter, "folder://open-in-workspace", &detail);
    Ok(detail)
}

pub async fn open_folder_by_id_core(
    db: &AppDatabase,
    folder_id: i32,
) -> Result<FolderDetail, AppCommandError> {
    folder_service::set_folder_open(&db.conn, folder_id, true)
        .await
        .map_err(AppCommandError::from)?;
    folder_service::get_folder_by_id(&db.conn, folder_id)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(|| AppCommandError::not_found(format!("Folder {folder_id} not found")))
}

pub async fn remove_folder_from_workspace_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    folder_id: i32,
) -> Result<(), AppCommandError> {
    use crate::db::service::tab_service;

    // Capture the folder path before flipping it closed, so we can stop any
    // office watch preview servers rooted under it — belt-and-suspenders over
    // the frontend's per-tab unmount teardown.
    let folder_path = folder_service::get_folder_by_id(&db.conn, folder_id)
        .await
        .ok()
        .flatten()
        .map(|f| f.path);

    folder_service::set_folder_open(&db.conn, folder_id, false)
        .await
        .map_err(AppCommandError::from)?;

    // Atomically drop this folder's open tabs + bump the version (always, as a
    // barrier so a concurrent stale save can't resurrect them) + snapshot, in one
    // transaction. Broadcast the new set only when a persisted tab actually
    // changed (sentinel origin "server" so every client applies it); a zero-row
    // removal just advances the barrier — an in-flight saver reconciles via its
    // rejected CAS.
    let inv = tab_service::delete_folder_tabs_and_bump(&db.conn, folder_id)
        .await
        .map_err(AppCommandError::from)?;
    if let Some(tabs) = inv.emit {
        crate::web::event_bridge::emit_event(
            emitter,
            crate::web::event_bridge::TABS_CHANGED_EVENT,
            crate::web::event_bridge::TabsChanged {
                version: inv.version,
                origin: "server".to_string(),
                tabs,
            },
        );
    }

    if let Some(path) = folder_path {
        crate::office_watch::stop_office_watches_under_root(&path);
    }

    // Broadcast sticky user-remove close so remote clients drop membership and
    // never re-open from a pre-existing draft (unlike AutoEmpty).
    emit_folder_close(
        emitter,
        folder_id,
        crate::web::event_bridge::FolderCloseCause::UserRemove,
    );
    Ok(())
}

/// Broadcast a folder-group change so every window / WebSocket client converges.
fn emit_folder_group_change(
    emitter: &EventEmitter,
    change: crate::web::event_bridge::FolderGroupChange,
) {
    crate::web::event_bridge::emit_event(
        emitter,
        crate::web::event_bridge::FOLDER_GROUP_CHANGED_EVENT,
        change,
    );
}

pub async fn list_folder_groups_core(
    db: &AppDatabase,
) -> Result<Vec<FolderGroupDetail>, AppCommandError> {
    folder_group_service::list_folder_groups(&db.conn)
        .await
        .map_err(AppCommandError::from)
}

/// Trim and length-cap a group name. An all-whitespace name would render as an
/// invisible band the user can't grab or tell apart, so it is rejected here
/// rather than stored.
fn normalize_group_name(name: &str) -> Result<String, AppCommandError> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err(AppCommandError::invalid_input("Group name cannot be empty"));
    }
    Ok(trimmed.chars().take(MAX_FOLDER_GROUP_NAME_CHARS).collect())
}

/// Longest group name kept. The sidebar truncates far sooner; this only stops a
/// pasted novel from becoming a permanent row.
const MAX_FOLDER_GROUP_NAME_CHARS: usize = 120;

pub async fn create_folder_group_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    name: String,
    color: Option<String>,
) -> Result<FolderGroupDetail, AppCommandError> {
    let name = normalize_group_name(&name)?;
    let group = folder_group_service::create_folder_group(&db.conn, name, color)
        .await
        .map_err(AppCommandError::from)?;
    emit_folder_group_change(
        emitter,
        crate::web::event_bridge::FolderGroupChange::Upsert {
            group: group.clone(),
        },
    );
    Ok(group)
}

pub async fn update_folder_group_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    group_id: i32,
    name: Option<String>,
    color: Option<String>,
) -> Result<FolderGroupDetail, AppCommandError> {
    let name = name.map(|n| normalize_group_name(&n)).transpose()?;
    let group = folder_group_service::update_folder_group(&db.conn, group_id, name, color)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(|| AppCommandError::not_found("Folder group not found"))?;
    emit_folder_group_change(
        emitter,
        crate::web::event_bridge::FolderGroupChange::Upsert {
            group: group.clone(),
        },
    );
    Ok(group)
}

pub async fn delete_folder_group_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    group_id: i32,
) -> Result<(), AppCommandError> {
    let removed = folder_group_service::delete_folder_group(&db.conn, group_id)
        .await
        .map_err(AppCommandError::from)?;
    if !removed {
        return Err(AppCommandError::not_found("Folder group not found"));
    }
    emit_folder_group_change(
        emitter,
        crate::web::event_bridge::FolderGroupChange::Deleted { id: group_id },
    );
    // Members moved back to the top level, so their rows changed too.
    emit_folder_group_change(emitter, crate::web::event_bridge::FolderGroupChange::Layout);
    Ok(())
}

/// Persist the sidebar's folder/group layout after a drag. See
/// [`folder_group_service::apply_sidebar_layout`] for the wire contract.
pub async fn apply_sidebar_layout_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    entries: Vec<SidebarLayoutEntry>,
) -> Result<(), AppCommandError> {
    folder_group_service::apply_sidebar_layout(&db.conn, entries)
        .await
        .map_err(AppCommandError::from)?;
    emit_folder_group_change(emitter, crate::web::event_bridge::FolderGroupChange::Layout);
    Ok(())
}

/// Move one folder into (or out of) a group — the context-menu path, which has
/// no drop position to derive an index from, so the folder is appended.
pub async fn set_folder_group_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    folder_id: i32,
    group_id: Option<i32>,
) -> Result<(), AppCommandError> {
    folder_group_service::set_folder_group(&db.conn, folder_id, group_id)
        .await
        .map_err(AppCommandError::from)?;
    emit_folder_group_change(emitter, crate::web::event_bridge::FolderGroupChange::Layout);
    Ok(())
}

pub async fn update_folder_color_core(
    db: &AppDatabase,
    folder_id: i32,
    color: String,
) -> Result<FolderDetail, AppCommandError> {
    folder_service::update_folder_color(&db.conn, folder_id, &color)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(|| AppCommandError::not_found("Folder not found"))
}

pub async fn update_folder_alias_core(
    db: &AppDatabase,
    folder_id: i32,
    alias: Option<String>,
) -> Result<FolderDetail, AppCommandError> {
    // Empty / whitespace-only input clears the alias (stored as NULL).
    let normalized = alias
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    folder_service::update_folder_alias(&db.conn, folder_id, normalized)
        .await
        .map_err(AppCommandError::from)?
        .ok_or_else(|| AppCommandError::not_found("Folder not found"))
}

pub async fn update_folder_default_agent_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    folder_id: i32,
    default_agent_type: Option<crate::models::agent::AgentType>,
) -> Result<FolderDetail, AppCommandError> {
    let detail =
        folder_service::update_folder_default_agent(&db.conn, folder_id, default_agent_type)
            .await
            .map_err(AppCommandError::from)?
            .ok_or_else(|| AppCommandError::not_found("Folder not found"))?;
    crate::web::event_bridge::emit_event(
        emitter,
        crate::web::event_bridge::WORK_TASK_CHANGED_EVENT,
        crate::web::event_bridge::WorkTaskChange::Settings { folder_id },
    );
    Ok(detail)
}

// ---------------------------------------------------------------------------
// Tauri command wrappers (thin shims over _core)
// ---------------------------------------------------------------------------

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_folder(
    db: tauri::State<'_, AppDatabase>,
    folder_id: i32,
) -> Result<FolderDetail, DbError> {
    get_folder_core(&db, folder_id).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn load_folder_history(
    db: tauri::State<'_, AppDatabase>,
) -> Result<Vec<FolderHistoryEntry>, AppCommandError> {
    load_folder_history_core(&db).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn add_folder_to_history(
    db: tauri::State<'_, AppDatabase>,
    path: String,
) -> Result<FolderHistoryEntry, DbError> {
    add_folder_to_history_core(&db, path).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn remove_folder_from_history(
    db: tauri::State<'_, AppDatabase>,
    path: String,
) -> Result<(), AppCommandError> {
    remove_folder_from_history_core(&db, path).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_open_folder_details(
    db: tauri::State<'_, AppDatabase>,
) -> Result<Vec<FolderDetail>, AppCommandError> {
    list_open_folder_details_core(&db).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_all_folder_details(
    db: tauri::State<'_, AppDatabase>,
) -> Result<Vec<FolderDetail>, AppCommandError> {
    list_all_folder_details_core(&db).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn open_folder(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    path: String,
) -> Result<FolderDetail, AppCommandError> {
    let detail = open_folder_core(&db, path).await?;
    emit_folder_upsert(&EventEmitter::from_app(&app), detail.clone());
    Ok(detail)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn open_worktree_folder(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    path: String,
    source_folder_id: i32,
) -> Result<FolderDetail, AppCommandError> {
    let detail = open_worktree_folder_core(&db, path, source_folder_id).await?;
    emit_folder_upsert(&EventEmitter::from_app(&app), detail.clone());
    Ok(detail)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn open_folder_in_workspace(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    path: String,
) -> Result<FolderDetail, AppCommandError> {
    let emitter = EventEmitter::from_app(&app);
    open_folder_in_workspace_core(&emitter, &db, path).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn open_folder_by_id(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    folder_id: i32,
) -> Result<FolderDetail, AppCommandError> {
    let detail = open_folder_by_id_core(&db, folder_id).await?;
    emit_folder_upsert(&EventEmitter::from_app(&app), detail.clone());
    Ok(detail)
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn remove_folder_from_workspace(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    folder_id: i32,
) -> Result<(), AppCommandError> {
    remove_folder_from_workspace_core(&EventEmitter::from_app(&app), &db, folder_id).await
}

/// Visibility-only conditional close for draft-leave / empty auto-close.
/// Returns `{ closed }` — never uses the user-remove cascade.
#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn close_folder_if_empty(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    folder_id: i32,
) -> Result<CloseFolderIfEmptyResult, AppCommandError> {
    let closed = close_folder_if_empty_core(&db, &EventEmitter::from_app(&app), folder_id).await?;
    Ok(CloseFolderIfEmptyResult { closed })
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_folder_groups(
    db: tauri::State<'_, AppDatabase>,
) -> Result<Vec<FolderGroupDetail>, AppCommandError> {
    list_folder_groups_core(&db).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn create_folder_group(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    name: String,
    color: Option<String>,
) -> Result<FolderGroupDetail, AppCommandError> {
    create_folder_group_core(&EventEmitter::from_app(&app), &db, name, color).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn update_folder_group(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    group_id: i32,
    name: Option<String>,
    color: Option<String>,
) -> Result<FolderGroupDetail, AppCommandError> {
    update_folder_group_core(&EventEmitter::from_app(&app), &db, group_id, name, color).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn delete_folder_group(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    group_id: i32,
) -> Result<(), AppCommandError> {
    delete_folder_group_core(&EventEmitter::from_app(&app), &db, group_id).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn apply_sidebar_layout(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    entries: Vec<SidebarLayoutEntry>,
) -> Result<(), AppCommandError> {
    apply_sidebar_layout_core(&EventEmitter::from_app(&app), &db, entries).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn set_folder_group(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    folder_id: i32,
    group_id: Option<i32>,
) -> Result<(), AppCommandError> {
    set_folder_group_core(&EventEmitter::from_app(&app), &db, folder_id, group_id).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn update_folder_color(
    db: tauri::State<'_, AppDatabase>,
    folder_id: i32,
    color: String,
) -> Result<FolderDetail, AppCommandError> {
    update_folder_color_core(&db, folder_id, color).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn update_folder_alias(
    db: tauri::State<'_, AppDatabase>,
    folder_id: i32,
    alias: Option<String>,
) -> Result<FolderDetail, AppCommandError> {
    update_folder_alias_core(&db, folder_id, alias).await
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn update_folder_default_agent(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    folder_id: i32,
    default_agent_type: Option<crate::models::agent::AgentType>,
) -> Result<FolderDetail, AppCommandError> {
    update_folder_default_agent_core(
        &EventEmitter::from_app(&app),
        &db,
        folder_id,
        default_agent_type,
    )
    .await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn create_folder_directory(path: String) -> Result<(), AppCommandError> {
    std::fs::create_dir_all(&path).map_err(AppCommandError::io)
}

pub(crate) async fn clone_repository_core(
    url: &str,
    target_dir: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<(), AppCommandError> {
    if url.trim().is_empty() || target_dir.trim().is_empty() {
        return Err(AppCommandError::invalid_input(
            "Repository URL and target directory are required",
        ));
    }

    let mut cmd = crate::process::tokio_command("git");
    cmd.args(["clone", url, target_dir]);
    prepare_remote_git_cmd_for_url(&mut cmd, url, credentials, db, data_dir).await;

    let output = cmd.output().await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            AppCommandError::dependency_missing("Git is not installed. Please install Git first.")
                .with_detail("https://git-scm.com")
        } else {
            AppCommandError::external_command("Failed to run git clone", e.to_string())
        }
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(classify_git_clone_error(stderr.trim()));
    }
    Ok(())
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn clone_repository(
    url: String,
    target_dir: String,
    credentials: Option<GitCredentials>,
    db: tauri::State<'_, AppDatabase>,
    app_handle: tauri::AppHandle,
) -> Result<(), AppCommandError> {
    let data_dir = app_handle.path().app_data_dir().map_err(|e| {
        AppCommandError::external_command("Failed to resolve app data dir", e.to_string())
    })?;
    // Resolve through the effective data dir so a custom
    // `CODEG_DATA_DIR` reaches the git credential helper invoked by
    // this subprocess.
    let data_dir = crate::paths::resolve_effective_data_dir(&data_dir);
    clone_repository_core(&url, &target_dir, credentials.as_ref(), &db, &data_dir).await
}

fn classify_git_clone_error(stderr: &str) -> AppCommandError {
    let normalized = stderr.to_lowercase();

    if normalized.contains("already exists and is not an empty directory") {
        return AppCommandError::already_exists("Target directory already exists and is not empty")
            .with_detail(stderr.to_string());
    }

    if normalized.contains("repository not found") {
        return AppCommandError::not_found(
            "Repository not found. Check URL and access permissions.",
        )
        .with_detail(stderr.to_string());
    }

    if normalized.contains("could not resolve host")
        || normalized.contains("network is unreachable")
        || normalized.contains("connection timed out")
        || normalized.contains("failed to connect")
    {
        return AppCommandError::network("Network is unavailable while cloning repository")
            .with_detail(stderr.to_string());
    }

    if normalized.contains("authentication failed")
        || normalized.contains("could not read username")
        || normalized.contains("could not read password")
        || normalized.contains("logon failed")
        || normalized.contains("terminal prompts disabled")
        || normalized.contains("the requested url returned error: 401")
        || normalized.contains("the requested url returned error: 403")
        || normalized.contains("http basic: access denied")
        || normalized.contains("permission denied (publickey)")
    {
        return AppCommandError::authentication_failed(
            "Authentication failed while cloning repository",
        )
        .with_detail(stderr.to_string());
    }

    if normalized.contains("permission denied") {
        return AppCommandError::permission_denied("Permission denied while cloning repository")
            .with_detail(stderr.to_string());
    }

    AppCommandError::external_command("Git clone failed", stderr.to_string())
}

/// The state of a working tree's `HEAD`. The legacy `get_git_branch` contract
/// collapsed every non-branch state into `None`, so a detached HEAD looked
/// identical to a non-git folder and the UI hid all git operations (issue
/// #279). This distinguishes the four states the UI actually needs.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct GitHeadInfo {
    /// Whether git recognizes this path as a work tree.
    pub is_repo: bool,
    /// Branch name when `HEAD` points at a branch — including an unborn branch
    /// right after `git init`. `None` when detached or not a repo.
    pub branch: Option<String>,
    /// Whether `HEAD` is detached (points directly at a commit, not a branch).
    pub detached: bool,
    /// Short commit hash; present when detached and at least one commit exists.
    pub short_sha: Option<String>,
    /// Stable wire form of the repository root (`git rev-parse --show-toplevel`,
    /// Windows verbatim prefixes stripped). Present for committed and unborn
    /// repositories; absent for non-repos.
    pub canonical_repo: Option<String>,
    /// Full object ID of `HEAD` when a commit exists; `None` for unborn/non-repo.
    pub head_sha: Option<String>,
    /// Opaque commit-source epoch (`v1:<sha256>`) for reference search; present
    /// for committed and unborn repositories.
    pub reference_source_epoch: Option<String>,
}

/// Identity of a git tip used as the commit reference-search source epoch.
///
/// `head` is the full object ID, or the reserved literal `"unborn"` for a
/// repository with no commits yet. Both Git-head reporting and commit search
/// consume this one type.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommitSourceEpoch {
    pub canonical_repo: String,
    pub branch: Option<String>,
    pub detached: bool,
    pub head: String,
}

impl CommitSourceEpoch {
    /// Reserved marker when the repository has no commits (`HEAD` is unborn).
    pub const UNBORN_HEAD: &'static str = "unborn";

    pub fn is_unborn(&self) -> bool {
        self.head == Self::UNBORN_HEAD
    }

    /// Collision-free opaque epoch token: `v1:<sha256>` over a versioned
    /// length-delimited encoding of the epoch fields.
    pub fn opaque(&self) -> String {
        use sha2::{Digest, Sha256};

        fn put_field(hasher: &mut Sha256, value: &[u8]) {
            hasher.update((value.len() as u64).to_be_bytes());
            hasher.update(value);
        }

        let mut hasher = Sha256::new();
        hasher.update(b"codeg-reference-commit-v1");
        put_field(&mut hasher, self.canonical_repo.as_bytes());
        match &self.branch {
            None => hasher.update([0]),
            Some(branch) => {
                hasher.update([1]);
                put_field(&mut hasher, branch.as_bytes());
            }
        }
        hasher.update([u8::from(self.detached)]);
        put_field(&mut hasher, self.head.as_bytes());
        format!("v1:{:x}", hasher.finalize())
    }
}

async fn git_output(path: &str, args: &[&str]) -> Result<std::process::Output, AppCommandError> {
    crate::process::tokio_command("git")
        .args(args)
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)
}

fn git_stdout_trim(output: &std::process::Output) -> String {
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// Canonicalize `git rev-parse --show-toplevel` output, require `workspace` to
/// sit under that root, and return the stable wire form (verbatim prefix
/// stripped).
async fn resolve_canonical_repo_wire(
    workspace_path: &str,
) -> Result<Option<String>, AppCommandError> {
    let toplevel = git_output(workspace_path, &["rev-parse", "--show-toplevel"]).await?;
    if !toplevel.status.success() {
        return Ok(None);
    }
    let raw = git_stdout_trim(&toplevel);
    if raw.is_empty() {
        return Ok(None);
    }
    let repo_path = PathBuf::from(&raw);
    let repo_canonical = std::fs::canonicalize(&repo_path).map_err(AppCommandError::io)?;
    let workspace = PathBuf::from(workspace_path);
    let workspace_canonical = std::fs::canonicalize(&workspace).map_err(AppCommandError::io)?;
    if !workspace_path_is_under_repo(&workspace_canonical, &repo_canonical) {
        return Err(AppCommandError::new(
            crate::app_error::AppErrorCode::InvalidRequest,
            "workspace path is outside the git repository root",
        ));
    }
    Ok(Some(
        crate::reference_search::matcher::normalize_path_for_uri(&repo_canonical),
    ))
}

fn workspace_path_is_under_repo(workspace: &Path, repo: &Path) -> bool {
    if workspace.starts_with(repo) {
        return true;
    }
    let workspace_key = crate::parsers::normalize_path_for_matching(&workspace.to_string_lossy());
    let repo_key = crate::parsers::normalize_path_for_matching(&repo.to_string_lossy());
    if workspace_key == repo_key {
        return true;
    }
    let repo_prefix = if repo_key.ends_with('/') {
        repo_key
    } else {
        format!("{repo_key}/")
    };
    workspace_key.starts_with(&repo_prefix)
}

fn git_head_info_with_epoch(
    is_repo: bool,
    branch: Option<String>,
    detached: bool,
    short_sha: Option<String>,
    canonical_repo: Option<String>,
    head_sha: Option<String>,
) -> GitHeadInfo {
    let reference_source_epoch = match (&canonical_repo, &head_sha, is_repo) {
        (Some(repo), Some(head), true) => Some(
            CommitSourceEpoch {
                canonical_repo: repo.clone(),
                branch: branch.clone(),
                detached,
                head: head.clone(),
            }
            .opaque(),
        ),
        (Some(repo), None, true) => Some(
            CommitSourceEpoch {
                canonical_repo: repo.clone(),
                branch: branch.clone(),
                detached: false,
                head: CommitSourceEpoch::UNBORN_HEAD.to_string(),
            }
            .opaque(),
        ),
        _ => None,
    };
    GitHeadInfo {
        is_repo,
        branch,
        detached,
        short_sha,
        canonical_repo,
        head_sha,
        reference_source_epoch,
    }
}

/// Resolve the current `HEAD` state. The common cases (on a branch / detached)
/// cost a single git invocation; the rarer unborn-branch and non-repository
/// cases fall through to `symbolic-ref` and `--is-inside-work-tree`.
///
/// Populates full `head_sha`, stable `canonical_repo`, and opaque
/// `reference_source_epoch` for committed and unborn repositories.
pub(crate) async fn resolve_git_head(path: &str) -> Result<GitHeadInfo, AppCommandError> {
    // `rev-parse --abbrev-ref HEAD` prints the branch name, the literal "HEAD"
    // when detached, and fails on an unborn branch or a non-repository.
    let head = git_output(path, &["rev-parse", "--abbrev-ref", "HEAD"]).await?;
    if head.status.success() {
        let name = git_stdout_trim(&head);
        let canonical_repo = resolve_canonical_repo_wire(path).await?;
        let head_sha = git_output(path, &["rev-parse", "HEAD"])
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| git_stdout_trim(&o))
            .filter(|s| !s.is_empty());
        if !name.is_empty() && name != "HEAD" {
            return Ok(git_head_info_with_epoch(
                true,
                Some(name),
                false,
                None,
                canonical_repo,
                head_sha,
            ));
        }
        // Detached HEAD — surface the short commit so the UI can label it.
        let short_sha = git_output(path, &["rev-parse", "--short", "HEAD"])
            .await
            .ok()
            .filter(|o| o.status.success())
            .map(|o| git_stdout_trim(&o))
            .filter(|s| !s.is_empty());
        return Ok(git_head_info_with_epoch(
            true,
            None,
            true,
            short_sha,
            canonical_repo,
            head_sha,
        ));
    }

    // Unborn branch (after `git init`, before the first commit): `symbolic-ref`
    // still resolves the branch name where `rev-parse` cannot.
    let sym = git_output(path, &["symbolic-ref", "--short", "HEAD"]).await?;
    if sym.status.success() {
        let name = git_stdout_trim(&sym);
        if !name.is_empty() {
            let canonical_repo = resolve_canonical_repo_wire(path).await?;
            return Ok(git_head_info_with_epoch(
                true,
                Some(name),
                false,
                None,
                canonical_repo,
                None,
            ));
        }
    }

    // Neither resolved a branch — authoritatively decide repo-ness. An unusual
    // work tree with no resolvable branch still counts as a repo so the UI
    // offers git operations rather than "initialize".
    let inside = git_output(path, &["rev-parse", "--is-inside-work-tree"]).await?;
    let is_repo = inside.status.success() && git_stdout_trim(&inside) == "true";
    if is_repo {
        let canonical_repo = resolve_canonical_repo_wire(path).await?;
        // Unborn-like / unusual: no resolvable branch or tip.
        return Ok(git_head_info_with_epoch(
            true,
            None,
            false,
            None,
            canonical_repo,
            None,
        ));
    }
    Ok(git_head_info_with_epoch(
        false, None, false, None, None, None,
    ))
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_git_head(path: String) -> Result<GitHeadInfo, AppCommandError> {
    resolve_git_head(&path).await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_git_branch(path: String) -> Result<Option<String>, AppCommandError> {
    Ok(resolve_git_head(&path).await?.branch)
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_init(path: String) -> Result<(), AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["init"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("init", &output.stderr));
    }
    Ok(())
}

pub(crate) async fn git_pull_core(
    path: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<GitPullResult, AppCommandError> {
    let head_before = get_head_hash(path).await?;

    // Step 1: fetch from remote
    let mut fetch_cmd = crate::process::tokio_command("git");
    fetch_cmd.args(["fetch"]).current_dir(path);
    prepare_remote_git_cmd(&mut fetch_cmd, path, credentials, db, data_dir).await;

    let fetch_output = fetch_cmd.output().await.map_err(AppCommandError::io)?;

    if !fetch_output.status.success() {
        return Err(classify_remote_git_error("fetch", &fetch_output.stderr));
    }

    // Step 2: check if upstream exists
    let upstream_check = crate::process::tokio_command("git")
        .args(["rev-parse", "@{u}"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !upstream_check.status.success() {
        return Ok(GitPullResult {
            updated_files: 0,
            conflict: None,
        });
    }
    let upstream_commit = String::from_utf8_lossy(&upstream_check.stdout)
        .trim()
        .to_string();

    // Step 3: check if we can fast-forward
    let merge_base = crate::process::tokio_command("git")
        .args(["merge-base", "HEAD", "@{u}"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    let head_hash = crate::process::tokio_command("git")
        .args(["rev-parse", "HEAD"])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let base_hash = String::from_utf8_lossy(&merge_base.stdout)
        .trim()
        .to_string();
    let current_head = String::from_utf8_lossy(&head_hash.stdout)
        .trim()
        .to_string();

    if base_hash == current_head {
        let ff_output = crate::process::tokio_command("git")
            .args(["merge", "--ff-only", "@{u}"])
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?;

        if !ff_output.status.success() {
            return Err(git_command_error("merge --ff-only", &ff_output.stderr));
        }
    } else {
        let merge_output = crate::process::tokio_command("git")
            .args(["merge", "--no-commit", "@{u}"])
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?;

        if !merge_output.status.success() {
            let conflicted_files = detect_conflicts(path).await?;
            if !conflicted_files.is_empty() {
                let _ = crate::process::tokio_command("git")
                    .args(["merge", "--abort"])
                    .current_dir(path)
                    .output()
                    .await;

                return Ok(GitPullResult {
                    updated_files: 0,
                    conflict: Some(GitConflictInfo {
                        has_conflicts: true,
                        conflicted_files,
                        operation: "pull".to_string(),
                        upstream_commit: Some(upstream_commit),
                    }),
                });
            }
            return Err(git_command_error("merge", &merge_output.stderr));
        }

        let commit_output = crate::process::tokio_command("git")
            .args(["commit", "--no-edit"])
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?;

        if !commit_output.status.success() {
            let stderr = String::from_utf8_lossy(&commit_output.stderr);
            let stdout = String::from_utf8_lossy(&commit_output.stdout);
            if !stderr.contains("nothing to commit") && !stdout.contains("nothing to commit") {
                return Err(git_command_error("commit", &commit_output.stderr));
            }
        }
    }

    let head_after = get_head_hash(path).await?;
    let updated_files = match (head_before.as_deref(), head_after.as_deref()) {
        (Some(before), Some(after)) if before != after => {
            count_changed_files_between(path, before, after).await?
        }
        (None, Some(after)) => count_files_in_commit(path, after).await?,
        _ => 0,
    };

    Ok(GitPullResult {
        updated_files,
        conflict: None,
    })
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_pull(
    path: String,
    credentials: Option<GitCredentials>,
    db: tauri::State<'_, AppDatabase>,
    app_handle: tauri::AppHandle,
) -> Result<GitPullResult, AppCommandError> {
    let data_dir = app_handle.path().app_data_dir().map_err(|e| {
        AppCommandError::external_command("Failed to resolve app data dir", e.to_string())
    })?;
    // Resolve through the effective data dir so a custom
    // `CODEG_DATA_DIR` reaches the git credential helper invoked by
    // this subprocess.
    let data_dir = crate::paths::resolve_effective_data_dir(&data_dir);
    git_pull_core(&path, credentials.as_ref(), &db, &data_dir).await
}

/// Start a merge with the upstream branch (used by merge workspace after pull conflict detection).
/// This recreates the conflict state so that :1:, :2:, :3: stage entries are available.
/// If `upstream_commit` is provided, merge against that specific commit instead of `@{u}`.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_start_pull_merge(
    path: String,
    upstream_commit: Option<String>,
) -> Result<(), AppCommandError> {
    let target = upstream_commit.as_deref().unwrap_or("@{u}");
    let output = crate::process::tokio_command("git")
        .args(["merge", "--no-commit", target])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    // It's expected to fail with conflicts — that's the point.
    // We just need the merge state to be active so stage entries exist.
    if !output.status.success() {
        let conflicted_files = detect_conflicts(&path).await?;
        if !conflicted_files.is_empty() {
            return Ok(()); // Conflict state is now active — merge workspace can proceed
        }
        return Err(git_command_error("merge", &output.stderr));
    }

    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_has_merge_head(path: String) -> Result<bool, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["rev-parse", "--verify", "MERGE_HEAD"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    Ok(output.status.success())
}

pub(crate) async fn git_fetch_core(
    path: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<String, AppCommandError> {
    let mut cmd = crate::process::tokio_command("git");
    cmd.args(["fetch", "--all"]).current_dir(path);
    prepare_remote_git_cmd(&mut cmd, path, credentials, db, data_dir).await;

    let output = cmd.output().await.map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(classify_remote_git_error("fetch --all", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stderr).trim().to_string())
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_fetch(
    path: String,
    credentials: Option<GitCredentials>,
    db: tauri::State<'_, AppDatabase>,
    app_handle: tauri::AppHandle,
) -> Result<String, AppCommandError> {
    let data_dir = app_handle.path().app_data_dir().map_err(|e| {
        AppCommandError::external_command("Failed to resolve app data dir", e.to_string())
    })?;
    // Resolve through the effective data dir so a custom
    // `CODEG_DATA_DIR` reaches the git credential helper invoked by
    // this subprocess.
    let data_dir = crate::paths::resolve_effective_data_dir(&data_dir);
    git_fetch_core(&path, credentials.as_ref(), &db, &data_dir).await
}

async fn git_config_value(path: &str, key: &str) -> Option<String> {
    let output = crate::process::tokio_command("git")
        .args(["config", "--get", key])
        .current_dir(path)
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!value.is_empty()).then_some(value)
}

async fn rev_parse_ref(path: &str, reference: &str) -> Option<String> {
    let output = crate::process::tokio_command("git")
        .args(["rev-parse", "--verify", "--quiet", reference])
        .current_dir(path)
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let hash = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!hash.is_empty()).then_some(hash)
}

async fn count_ref_advance(
    path: &str,
    before: Option<&str>,
    after: Option<&str>,
) -> Result<usize, AppCommandError> {
    match (before, after) {
        (Some(before), Some(after)) if before != after => {
            count_changed_files_between(path, before, after).await
        }
        (None, Some(after)) => count_files_in_commit(path, after).await,
        _ => Ok(0),
    }
}

/// Update a branch ref without checking out another working tree.
pub(crate) async fn git_update_branch_core(
    path: &str,
    branch: &str,
    is_remote: bool,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<GitPullResult, AppCommandError> {
    ensure_git_repo(path)?;

    if is_remote {
        let (remote, remote_branch) = branch
            .split_once('/')
            .filter(|(remote, remote_branch)| !remote.is_empty() && !remote_branch.is_empty())
            .ok_or_else(|| {
                AppCommandError::invalid_input(format!("Malformed remote branch ref: {branch}"))
            })?;
        let tracking_ref = format!("refs/remotes/{branch}");
        let before = rev_parse_ref(path, &tracking_ref).await;
        let refspec = format!("+refs/heads/{remote_branch}:{tracking_ref}");
        let mut command = crate::process::tokio_command("git");
        command.args(["fetch", remote, &refspec]).current_dir(path);
        prepare_remote_git_cmd_with_remote(
            &mut command,
            path,
            Some(remote),
            credentials,
            db,
            data_dir,
        )
        .await;
        let output = command.output().await.map_err(AppCommandError::io)?;
        if !output.status.success() {
            return Err(classify_remote_git_error("fetch", &output.stderr));
        }
        let after = rev_parse_ref(path, &tracking_ref).await;
        return Ok(GitPullResult {
            updated_files: count_ref_advance(path, before.as_deref(), after.as_deref()).await?,
            conflict: None,
        });
    }

    if resolve_git_head(path).await?.branch.as_deref() == Some(branch) {
        return git_pull_core(path, credentials, db, data_dir).await;
    }

    let remote = git_config_value(path, &format!("branch.{branch}.remote"))
        .await
        .ok_or_else(|| {
            AppCommandError::invalid_input(format!(
                "Branch '{branch}' has no upstream remote configured"
            ))
        })?;
    let upstream_ref = git_config_value(path, &format!("branch.{branch}.merge"))
        .await
        .ok_or_else(|| {
            AppCommandError::invalid_input(format!(
                "Branch '{branch}' has no upstream branch configured"
            ))
        })?;
    let local_ref = format!("refs/heads/{branch}");
    let before = rev_parse_ref(path, &local_ref).await;

    let mut refspecs = vec![format!("{upstream_ref}:{local_ref}")];
    if remote != "." {
        if let Some(upstream_branch) = upstream_ref.strip_prefix("refs/heads/") {
            refspecs.push(format!(
                "+{upstream_ref}:refs/remotes/{remote}/{upstream_branch}"
            ));
        }
    }

    let mut command = crate::process::tokio_command("git");
    command
        .arg("fetch")
        .arg(&remote)
        .args(&refspecs)
        .current_dir(path);
    prepare_remote_git_cmd_with_remote(
        &mut command,
        path,
        Some(&remote),
        credentials,
        db,
        data_dir,
    )
    .await;
    let output = command.output().await.map_err(AppCommandError::io)?;
    if !output.status.success() {
        return Err(classify_remote_git_error("fetch", &output.stderr));
    }

    let after = rev_parse_ref(path, &local_ref).await;
    Ok(GitPullResult {
        updated_files: count_ref_advance(path, before.as_deref(), after.as_deref()).await?,
        conflict: None,
    })
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_update_branch(
    path: String,
    branch: String,
    is_remote: bool,
    credentials: Option<GitCredentials>,
    db: tauri::State<'_, AppDatabase>,
    app_handle: tauri::AppHandle,
) -> Result<GitPullResult, AppCommandError> {
    let data_dir = app_handle.path().app_data_dir().map_err(|error| {
        AppCommandError::external_command("Failed to resolve app data dir", error.to_string())
    })?;
    let data_dir = crate::paths::resolve_effective_data_dir(&data_dir);
    git_update_branch_core(
        &path,
        &branch,
        is_remote,
        credentials.as_ref(),
        &db,
        &data_dir,
    )
    .await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_push_info(
    path: String,
    branch: Option<String>,
) -> Result<GitPushInfo, AppCommandError> {
    ensure_git_repo(&path)?;

    let branch = match branch.filter(|branch| !branch.trim().is_empty()) {
        Some(branch) => {
            let branch = branch.trim().to_string();
            ensure_pushable_branch_name(&branch)?;
            ensure_local_branch_exists(&path, &branch).await?;
            branch
        }
        None => {
            let output = crate::process::tokio_command("git")
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .current_dir(&path)
                .output()
                .await
                .map_err(AppCommandError::io)?;
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }
    };

    // Get tracking remote for current branch
    let remote_key = format!("branch.{}.remote", branch);
    let remote_output = crate::process::tokio_command("git")
        .args(["config", "--get", &remote_key])
        .current_dir(&path)
        .output()
        .await;
    let tracking_remote = remote_output
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|v| !v.is_empty());

    // Get all remotes
    let remotes = git_list_remotes(path).await?;

    Ok(GitPushInfo {
        branch,
        remotes,
        tracking_remote,
    })
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn git_push_core(
    data_dir: &std::path::Path,
    emitter: &EventEmitter,
    folder_id: Option<i32>,
    path: &str,
    remote: Option<&str>,
    branch: Option<&str>,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
) -> Result<GitPushResult, AppCommandError> {
    let branch = branch.map(str::trim).filter(|branch| !branch.is_empty());
    if let Some(branch) = branch {
        ensure_pushable_branch_name(branch)?;
        ensure_local_branch_exists(path, branch).await?;
    }
    let pushed_commits = estimate_push_commit_count(path, branch).await;

    let target_remote = remote.filter(|s| !s.is_empty()).unwrap_or("origin");

    let (push_ref, upstream_ref) = match branch {
        Some(branch) => (
            format!("refs/heads/{branch}:refs/heads/{branch}"),
            format!("{branch}@{{u}}"),
        ),
        None => {
            let branch_output = crate::process::tokio_command("git")
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .current_dir(path)
                .output()
                .await
                .map_err(AppCommandError::io)?;
            (
                String::from_utf8_lossy(&branch_output.stdout)
                    .trim()
                    .to_string(),
                "@{u}".to_string(),
            )
        }
    };

    let upstream_check = crate::process::tokio_command("git")
        .args([
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            &upstream_ref,
        ])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let current_upstream = if upstream_check.status.success() {
        Some(
            String::from_utf8_lossy(&upstream_check.stdout)
                .trim()
                .to_string(),
        )
    } else {
        None
    };

    let needs_set_upstream = match &current_upstream {
        None => true,
        Some(upstream) => !upstream.starts_with(&format!("{}/", target_remote)),
    };

    let output = if needs_set_upstream {
        let mut cmd = crate::process::tokio_command("git");
        cmd.args(["push", "--set-upstream", target_remote, &push_ref])
            .current_dir(path);
        prepare_remote_git_cmd_with_remote(
            &mut cmd,
            path,
            Some(target_remote),
            credentials,
            db,
            data_dir,
        )
        .await;
        cmd.output().await.map_err(AppCommandError::io)?
    } else {
        let mut cmd = crate::process::tokio_command("git");
        cmd.args(["push", target_remote, &push_ref])
            .current_dir(path);
        prepare_remote_git_cmd_with_remote(
            &mut cmd,
            path,
            Some(target_remote),
            credentials,
            db,
            data_dir,
        )
        .await;
        cmd.output().await.map_err(AppCommandError::io)?
    };

    if !output.status.success() {
        return Err(classify_remote_git_error("push", &output.stderr));
    }

    let upstream_set = needs_set_upstream;

    if let Some(folder_id) = folder_id {
        crate::web::event_bridge::emit_event(
            emitter,
            "folder://git-push-succeeded",
            GitPushSucceededEvent {
                folder_id,
                pushed_commits,
                upstream_set,
            },
        );
    }

    Ok(GitPushResult {
        pushed_commits,
        upstream_set,
    })
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
#[allow(clippy::too_many_arguments)]
pub async fn git_push(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    path: String,
    remote: Option<String>,
    branch: Option<String>,
    credentials: Option<GitCredentials>,
    folder_id: Option<i32>,
    db: tauri::State<'_, AppDatabase>,
) -> Result<GitPushResult, AppCommandError> {
    let folder_id = folder_id.or_else(|| {
        window
            .label()
            .strip_prefix("push-")
            .and_then(|value| value.parse::<i32>().ok())
    });
    let data_dir = app.path().app_data_dir().map_err(|e| {
        AppCommandError::external_command("Failed to resolve app data dir", e.to_string())
    })?;
    // Resolve through the effective data dir so a custom
    // `CODEG_DATA_DIR` reaches the git credential helper invoked by
    // this subprocess.
    let data_dir = crate::paths::resolve_effective_data_dir(&data_dir);
    let emitter = EventEmitter::from_app(&app);
    git_push_core(
        &data_dir,
        &emitter,
        folder_id,
        &path,
        remote.as_deref(),
        branch.as_deref(),
        credentials.as_ref(),
        &db,
    )
    .await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_new_branch(
    path: String,
    branch_name: String,
    start_point: Option<String>,
) -> Result<(), AppCommandError> {
    let mut args = vec!["checkout".to_string(), "-b".to_string(), branch_name];
    if let Some(start_point) = start_point {
        let trimmed = start_point.trim();
        if !trimmed.is_empty() {
            args.push(trimmed.to_string());
        }
    }

    let output = crate::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("checkout -b", &output.stderr));
    }
    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_worktree_add(
    path: String,
    branch_name: String,
    worktree_path: String,
    base: Option<String>,
) -> Result<(), AppCommandError> {
    // 校验分支是否已存在
    let check = crate::process::tokio_command("git")
        .args([
            "rev-parse",
            "--verify",
            &format!("refs/heads/{}", branch_name),
        ])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    if check.status.success() {
        return Err(
            AppCommandError::already_exists("Branch already exists").with_detail(branch_name)
        );
    }

    // 校验目录是否已存在
    if std::path::Path::new(&worktree_path).exists() {
        return Err(
            AppCommandError::already_exists("Worktree directory already exists")
                .with_detail(worktree_path),
        );
    }

    // 执行 git worktree add -b <branch> <path> [<base>]
    let mut args = vec![
        "worktree".to_string(),
        "add".to_string(),
        "-b".to_string(),
        branch_name,
        worktree_path,
    ];
    if let Some(base) = base {
        args.push(base);
    }
    let output = crate::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("worktree add", &output.stderr));
    }
    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_checkout(path: String, branch_name: String) -> Result<(), AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["checkout", &branch_name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("checkout", &output.stderr));
    }
    Ok(())
}

/// Whether the working tree at `path` has no uncommitted changes to *tracked*
/// files (untracked files are ignored — they survive a branch switch). Used to
/// refuse a `shared_in_root` automation before it `git checkout`s the user's
/// root tree, which would otherwise carry their in-progress edits onto the
/// target branch (or fail outright).
pub async fn git_is_clean(path: String) -> Result<bool, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["status", "--porcelain", "--untracked-files=no"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("status", &output.stderr));
    }
    // Porcelain prints one line per changed tracked path; clean ⇒ no output.
    Ok(output.stdout.iter().all(|b| b.is_ascii_whitespace()))
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_reset(path: String, commit: String, mode: String) -> Result<(), AppCommandError> {
    let mode = mode.trim().to_lowercase();
    let mode_flag = match mode.as_str() {
        "soft" | "mixed" | "hard" | "keep" => format!("--{mode}"),
        _ => {
            return Err(AppCommandError::invalid_input(
                "Reset mode must be one of: soft, mixed, hard, keep",
            ))
        }
    };

    let output = crate::process::tokio_command("git")
        .args(["reset", mode_flag.as_str(), commit.as_str()])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("reset", &output.stderr));
    }

    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_list_branches(path: String) -> Result<Vec<String>, AppCommandError> {
    ensure_git_repo(&path)?;

    let output = crate::process::tokio_command("git")
        .args(["branch", "--format=%(refname:short)"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("branch", &output.stderr));
    }

    let branches = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    Ok(branches)
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_stash_push(
    path: String,
    message: Option<String>,
    keep_index: bool,
) -> Result<String, AppCommandError> {
    let mut args = vec!["stash".to_string(), "push".to_string()];
    if let Some(msg) = message {
        if !msg.is_empty() {
            args.push("-m".to_string());
            args.push(msg);
        }
    }
    if keep_index {
        args.push("--keep-index".to_string());
    }
    let output = crate::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("stash push", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_stash_pop(
    path: String,
    stash_ref: Option<String>,
) -> Result<String, AppCommandError> {
    let mut args = vec!["stash", "pop"];
    let stash_ref_val;
    if let Some(ref r) = stash_ref {
        stash_ref_val = r.clone();
        args.push(&stash_ref_val);
    }
    let output = crate::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("stash pop", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_stash_list(path: String) -> Result<Vec<GitStashEntry>, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["stash", "list", "--format=%gd||%gs||%ci"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("stash list", &output.stderr));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let entries = stdout
        .lines()
        .filter(|l| !l.is_empty())
        .enumerate()
        .filter_map(|(i, line)| {
            let parts: Vec<&str> = line.splitn(3, "||").collect();
            if parts.len() < 3 {
                return None;
            }
            let ref_name = parts[0].to_string();
            let subject = parts[1];
            let date = parts[2].to_string();

            // Parse branch and message from subject like "On branch: message" or "WIP on branch: hash"
            let (branch, message) = if let Some(rest) = subject.strip_prefix("On ") {
                if let Some(colon_pos) = rest.find(": ") {
                    let branch = rest[..colon_pos].to_string();
                    let msg = rest[colon_pos + 2..].to_string();
                    (branch, msg)
                } else {
                    (String::new(), subject.to_string())
                }
            } else if let Some(rest) = subject.strip_prefix("WIP on ") {
                if let Some(colon_pos) = rest.find(": ") {
                    let branch = rest[..colon_pos].to_string();
                    let msg = rest[colon_pos + 2..].to_string();
                    (branch, msg)
                } else {
                    (String::new(), subject.to_string())
                }
            } else {
                (String::new(), subject.to_string())
            };

            Some(GitStashEntry {
                index: i,
                message,
                branch,
                date,
                ref_name,
            })
        })
        .collect();

    Ok(entries)
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_stash_apply(path: String, stash_ref: String) -> Result<String, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["stash", "apply", &stash_ref])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("stash apply", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_stash_drop(path: String, stash_ref: String) -> Result<String, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["stash", "drop", &stash_ref])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("stash drop", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_stash_clear(path: String) -> Result<String, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["stash", "clear"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("stash clear", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_stash_show(
    path: String,
    stash_ref: String,
) -> Result<Vec<GitStatusEntry>, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args(["stash", "show", "--name-status", &stash_ref])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("stash show", &output.stderr));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let entries = stdout
        .lines()
        .filter(|l| !l.is_empty())
        .filter_map(|line| {
            let mut parts = line.splitn(2, '\t');
            let status = parts.next()?.trim().to_string();
            let file = unquote_git_path(parts.next()?);
            Some(GitStatusEntry { status, file })
        })
        .collect();

    Ok(entries)
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_status(
    path: String,
    show_all_untracked: Option<bool>,
) -> Result<Vec<GitStatusEntry>, AppCommandError> {
    ensure_git_repo(&path)?;

    let untracked_mode = if show_all_untracked.unwrap_or(false) {
        "-uall"
    } else {
        "-unormal"
    };
    // `--no-optional-locks` keeps this read-only query from contending with
    // concurrent agent writes on `.git/index.lock`. See PR #215 follow-up.
    let output = crate::process::tokio_command("git")
        .arg("--no-optional-locks")
        .args(["-c", "core.quotePath=false"])
        .args(["status", "--porcelain=v1", untracked_mode])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("status", &output.stderr));
    }

    let entries = String::from_utf8_lossy(&output.stdout)
        .lines()
        .filter(|l| !l.is_empty())
        .map(|line| {
            let status = line[..2].trim().to_string();
            let file = unquote_status_path(&line[3..]);
            GitStatusEntry { status, file }
        })
        .collect();
    Ok(entries)
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_is_tracked(path: String, file: String) -> Result<bool, AppCommandError> {
    let literal_file = to_git_literal_pathspec(&file);
    let output = crate::process::tokio_command("git")
        .args(["ls-files", "--error-unmatch", "--"])
        .arg(&literal_file)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    Ok(output.status.success())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_diff(path: String, file: Option<String>) -> Result<String, AppCommandError> {
    ensure_git_repo(&path)?;

    let literal_file = file.as_deref().map(to_git_literal_pathspec);
    let mut args = vec!["diff".to_string(), "HEAD".to_string()];
    if let Some(ref f) = literal_file {
        args.push("--".to_string());
        args.push(f.clone());
    }

    // Unquoted paths, as `git_status` asks for: the overview's file list is
    // read from these headers, and its "view diff" / "open file" ask for the
    // file by the name found there — an octal-escaped one names no file.
    let output = crate::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        // For new repos with no HEAD, fall back to diff --cached
        let mut fallback_args = vec!["diff".to_string(), "--cached".to_string()];
        if let Some(ref f) = literal_file {
            fallback_args.push("--".to_string());
            fallback_args.push(f.clone());
        }
        let fallback = crate::process::tokio_command("git")
            .args(["-c", "core.quotePath=false"])
            .args(&fallback_args)
            .current_dir(&path)
            .output()
            .await
            .map_err(AppCommandError::io)?;
        return Ok(String::from_utf8_lossy(&fallback.stdout).to_string());
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_diff_with_branch(
    path: String,
    branch: String,
    file: Option<String>,
) -> Result<String, AppCommandError> {
    ensure_git_repo(&path)?;

    let target_branch = branch.trim();
    if target_branch.is_empty() {
        return Err(AppCommandError::invalid_input(
            "Branch name cannot be empty",
        ));
    }

    let literal_file = file.as_deref().map(to_git_literal_pathspec);
    let mut args = vec![
        "diff".to_string(),
        "--no-color".to_string(),
        target_branch.to_string(),
    ];
    if let Some(ref f) = literal_file {
        args.push("--".to_string());
        args.push(f.clone());
    }

    // Unquoted paths — see `git_diff`.
    let output = crate::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(AppCommandError::external_command(
            "git diff failed",
            format!("branch={target_branch}; {stderr}"),
        ));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_show_diff(
    path: String,
    commit: String,
    file: Option<String>,
) -> Result<String, AppCommandError> {
    ensure_git_repo(&path)?;

    let literal_file = file.as_deref().map(to_git_literal_pathspec);
    let mut args = vec![
        "show".to_string(),
        "--no-color".to_string(),
        "--format=".to_string(),
        commit,
    ];
    if let Some(ref f) = literal_file {
        args.push("--".to_string());
        args.push(f.clone());
    }

    // Unquoted paths — see `git_diff`.
    let output = crate::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("show", &output.stderr));
    }

    Ok(String::from_utf8_lossy(&output.stdout).to_string())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_show_file(
    path: String,
    file: String,
    ref_name: Option<String>,
) -> Result<String, AppCommandError> {
    ensure_git_repo(&path)?;

    let git_ref = ref_name.unwrap_or_else(|| "HEAD".to_string());
    let file_spec = format!("{}:{}", git_ref, file);

    let output = crate::process::tokio_command("git")
        .args(["show", &file_spec])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        // File doesn't exist at this ref (e.g. new/untracked file) — return empty
        return Ok(String::new());
    }

    let bytes = &output.stdout;
    if bytes.iter().take(2048).any(|b| *b == 0) {
        return Err(
            AppCommandError::invalid_input("Binary files are not supported").with_detail(file_spec),
        );
    }

    Ok(String::from_utf8_lossy(bytes).to_string())
}

/// A file's raw bytes at a git ref, base64-encoded — the binary counterpart of
/// `git_show_file`, which refuses anything with a NUL byte. Image diffs need
/// the "before" bytes of a PNG/JPEG/… that no text-shaped command can carry.
#[derive(Debug, Serialize)]
pub struct GitBlobBase64 {
    /// False when the path does not exist at that ref — the shape of an added
    /// file (no original) or a deleted one (no modified). Not an error: the
    /// caller renders it as a one-sided diff.
    pub exists: bool,
    /// True when the *revision* is what could not be resolved, rather than the
    /// path within it. Only the caller knows which of the two that is: the
    /// parent of a root commit legitimately does not exist ("nothing came
    /// before"), while a branch that stopped resolving mid-session is a failure
    /// to look, not proof the file was added.
    pub ref_missing: bool,
    /// Base64 of the blob. Empty when `exists` is false or `too_large` is true.
    pub data: String,
    /// Blob size in bytes as git records it, reported even when the bytes were
    /// skipped, so a caller can say how big the thing it refused to load is.
    pub byte_size: u64,
    pub too_large: bool,
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_show_file_base64(
    path: String,
    file: String,
    ref_name: Option<String>,
    max_bytes: Option<usize>,
) -> Result<GitBlobBase64, AppCommandError> {
    ensure_git_repo(&path)?;

    let git_ref = ref_name.unwrap_or_else(|| "HEAD".to_string());
    let file_spec = format!("{}:{}", git_ref, file);
    let limit = max_bytes
        .unwrap_or(FILE_BASE64_DEFAULT_MAX_BYTES)
        .clamp(4_096, FILE_BASE64_MAX_BYTES) as u64;

    let missing = |ref_missing: bool| GitBlobBase64 {
        exists: false,
        ref_missing,
        data: String::new(),
        byte_size: 0,
        too_large: false,
    };

    // Pin the object id first. Sizing and reading `<ref>:<path>` directly would
    // resolve the ref twice, and a ref that moves in between turns the size
    // check into a promise about a different blob — the read would then buffer
    // however many bytes the new one has before anything could refuse it. An
    // oid is immutable, so the size below is a fact about the exact bytes the
    // read returns.
    let oid_output = crate::process::tokio_command("git")
        .args(["rev-parse", "--verify", "--quiet", &file_spec])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let oid = if oid_output.status.success() {
        String::from_utf8_lossy(&oid_output.stdout)
            .trim()
            .to_string()
    } else {
        String::new()
    };

    if oid.is_empty() {
        // `<ref>:<path>` fails the same way whether the path is not in that
        // tree or the revision itself is gone, and the two mean opposite
        // things to the reader. Ask which it was.
        let revision = crate::process::tokio_command("git")
            .args([
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("{}^{{commit}}", git_ref),
            ])
            .current_dir(&path)
            .output()
            .await
            .map_err(AppCommandError::io)?;
        return Ok(missing(!revision.status.success()));
    }

    // `cat-file -s` reads the object header only, so an oversized blob is
    // reported without ever being buffered into memory (and then into a base64
    // string 4/3 as large, crossing the IPC boundary).
    let size_output = crate::process::tokio_command("git")
        .args(["cat-file", "-s", &oid])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    // The oid resolved a moment ago, so a failure here is a broken read (a
    // pruned or corrupt object), not evidence about the file's history.
    if !size_output.status.success() {
        return Err(git_command_error("cat-file", &size_output.stderr));
    }

    // A size we cannot read is not a size of zero: assuming the small end would
    // wave an arbitrarily large blob past the cap below.
    let byte_size: u64 = String::from_utf8_lossy(&size_output.stdout)
        .trim()
        .parse()
        .map_err(|_| {
            AppCommandError::external_command(
                "git cat-file returned an unreadable object size",
                String::from_utf8_lossy(&size_output.stdout)
                    .trim()
                    .to_string(),
            )
        })?;

    if byte_size > limit {
        return Ok(GitBlobBase64 {
            exists: true,
            ref_missing: false,
            data: String::new(),
            byte_size,
            too_large: true,
        });
    }

    // `cat-file blob` (not `show`) so the bytes come out raw, with no filter or
    // eol conversion applied on the way.
    let output = crate::process::tokio_command("git")
        .args(["cat-file", "blob", &oid])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("cat-file", &output.stderr));
    }

    Ok(GitBlobBase64 {
        exists: true,
        ref_missing: false,
        data: base64::engine::general_purpose::STANDARD.encode(&output.stdout),
        byte_size: output.stdout.len() as u64,
        too_large: false,
    })
}

pub(crate) async fn git_commit_core(
    emitter: &EventEmitter,
    folder_id: Option<i32>,
    conn: &sea_orm::DatabaseConnection,
    path: &str,
    message: &str,
    files: &[String],
) -> Result<GitCommitResult, AppCommandError> {
    // Find files already staged for deletion — git add would fail on these
    // because they no longer exist in either the working tree or the index.
    let staged_deletions: std::collections::HashSet<String> = crate::process::tokio_command("git")
        .args(["diff", "--cached", "--name-only", "--diff-filter=D", "-z"])
        .current_dir(path)
        .output()
        .await
        .ok()
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .split('\0')
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string())
                .collect()
        })
        .unwrap_or_default();

    // Stage only files that aren't already staged deletions
    let files_to_add: Vec<_> = files
        .iter()
        .filter(|f| !staged_deletions.contains(f.as_str()))
        .collect();

    let add_specs: Vec<String> = files_to_add
        .iter()
        .map(|file| to_git_literal_pathspec(file))
        .collect();
    // What the index holds for them before anything is staged here, so a
    // refused commit can give back exactly what it staged itself.
    let indexed_before = if add_specs.is_empty() {
        None
    } else {
        index_entries(path, &add_specs).await
    };

    if !files_to_add.is_empty() {
        let mut add_args = vec!["add".to_string(), "--".to_string()];
        add_args.extend(add_specs.iter().cloned());

        let add_output = crate::process::tokio_command("git")
            .args(&add_args)
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?;

        if !add_output.status.success() {
            return Err(git_command_error("add", &add_output.stderr));
        }
    }

    // The files that add brought into the index, untracked until now, with
    // what it staged for each.
    let added: Option<HashMap<String, String>> = match indexed_before {
        Some(before) => index_entries(path, &add_specs).await.map(|after| {
            after
                .into_iter()
                .filter(|(file, _)| !before.contains_key(file))
                .collect()
        }),
        None => None,
    };

    // Resolve commit author from matching account (e.g. GitHub username)
    let author_override = crate::git_credential::resolve_commit_author(path, conn).await;

    // Commit
    let mut commit_cmd = crate::process::tokio_command("git");
    if let Some((ref name, ref email)) = author_override {
        commit_cmd.args([
            "-c",
            &format!("user.name={name}"),
            "-c",
            &format!("user.email={email}"),
        ]);
    }
    commit_cmd.args(["commit", "-m", message]).current_dir(path);

    let commit_output = commit_cmd.output().await.map_err(AppCommandError::io)?;

    if !commit_output.status.success() {
        match added {
            Some(added) => unstage_added_files(path, &added).await,
            None if !add_specs.is_empty() => tracing::warn!(
                "[folders] can't tell which new files a refused commit staged in {path}"
            ),
            None => {}
        }
        return Err(git_command_error("commit", &commit_output.stderr));
    }

    let committed_files = count_files_in_commit(path, "HEAD")
        .await
        .unwrap_or(files.len());

    if let Some(folder_id) = folder_id {
        crate::web::event_bridge::emit_event(
            emitter,
            "folder://git-commit-succeeded",
            GitCommitSucceededEvent {
                folder_id,
                committed_files,
            },
        );
    }

    Ok(GitCommitResult { committed_files })
}

/// The index entries `pathspecs` match, as repository-relative path → staged
/// object id; `None` when git can't tell.
async fn index_entries(path: &str, pathspecs: &[String]) -> Option<HashMap<String, String>> {
    let output = crate::process::tokio_command("git")
        .args(["ls-files", "--stage", "--full-name", "-z", "--"])
        .args(pathspecs)
        .current_dir(path)
        .output()
        .await
        .ok()
        .filter(|output| output.status.success())?;
    Some(
        String::from_utf8_lossy(&output.stdout)
            .split('\0')
            .filter_map(|record| {
                // `<mode> <object> <stage>\t<path>`
                let (meta, file) = record.split_once('\t')?;
                let object = meta.split(' ').nth(1)?;
                Some((file.to_string(), object.to_string()))
            })
            .collect(),
    )
}

/// After a refused commit (a pre-commit hook, say), take the files its
/// `git add` brought into the index back out: they were untracked, and left
/// staged a later commit would take them whatever was picked for it. Only
/// while the index still holds what that add staged (`added`) and the
/// working copy still matches it — restaged since (by a hook or an agent) or
/// edited since, its staged content would be lost, so it stays. `git reset`
/// puts back what HEAD holds, so a file another commit has taken in since
/// stays as committed. Best effort: on a failure the index keeps what the
/// refused commit staged.
async fn unstage_added_files(path: &str, added: &HashMap<String, String>) {
    if added.is_empty() {
        return;
    }
    let specs: Vec<String> = added
        .keys()
        .map(|file| format!(":(top,literal){file}"))
        .collect();
    let (Some(now), Some(edited)) = (
        index_entries(path, &specs).await,
        edited_since_staged(path, &specs).await,
    ) else {
        tracing::warn!("[folders] can't tell what a refused commit left staged in {path}");
        return;
    };
    let ours: Vec<String> = added
        .iter()
        .filter(|(file, object)| now.get(*file) == Some(*object) && !edited.contains(*file))
        .map(|(file, _)| format!(":(top,literal){file}"))
        .collect();
    if ours.is_empty() {
        return;
    }
    // `git reset` reads HEAD once: when a commit lands while it runs, reset
    // again, so whatever that commit took in goes back as committed.
    let mut head = head_commit(path).await;
    let mut reset = reset_paths(path, &ours).await;
    for _ in 0..3 {
        let landed = head_commit(path).await;
        if landed == head {
            break;
        }
        head = landed;
        reset = reset_paths(path, &ours).await;
    }
    if !reset {
        tracing::warn!(
            "[folders] a refused commit left {} new file(s) staged in {path}",
            ours.len()
        );
    }
}

/// The commit HEAD names; `None` on an unborn branch or when git can't tell.
async fn head_commit(path: &str) -> Option<String> {
    let output = crate::process::tokio_command("git")
        .args(["rev-parse", "-q", "--verify", "HEAD"])
        .current_dir(path)
        .output()
        .await
        .ok()
        .filter(|output| output.status.success())?;
    Some(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Reset the index entries `pathspecs` match to HEAD's; whether git did.
async fn reset_paths(path: &str, pathspecs: &[String]) -> bool {
    crate::process::tokio_command("git")
        .args(["reset", "-q", "--"])
        .args(pathspecs)
        .current_dir(path)
        .output()
        .await
        .is_ok_and(|output| output.status.success())
}

/// Of the files `pathspecs` match, the ones whose working copy differs from
/// what is staged, repository-relative; `None` when git can't tell.
async fn edited_since_staged(path: &str, pathspecs: &[String]) -> Option<HashSet<String>> {
    let output = crate::process::tokio_command("git")
        .args([
            "--no-optional-locks",
            "-c",
            "diff.relative=false",
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            "--",
        ])
        .args(pathspecs)
        .current_dir(path)
        .output()
        .await
        .ok()
        .filter(|output| output.status.success())?;
    Some(
        String::from_utf8_lossy(&output.stdout)
            .split('\0')
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .collect(),
    )
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_commit(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    db: tauri::State<'_, AppDatabase>,
    path: String,
    message: String,
    files: Vec<String>,
    folder_id: Option<i32>,
) -> Result<GitCommitResult, AppCommandError> {
    let folder_id = folder_id.or_else(|| {
        window
            .label()
            .strip_prefix("commit-")
            .and_then(|value| value.parse::<i32>().ok())
    });
    let emitter = EventEmitter::from_app(&app);
    git_commit_core(&emitter, folder_id, &db.conn, &path, &message, &files).await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_rollback_file(path: String, file: String) -> Result<(), AppCommandError> {
    let target = file.trim();
    if target.is_empty() {
        return Err(AppCommandError::invalid_input("File path cannot be empty"));
    }

    let literal_file = to_git_literal_pathspec(target);
    let restore_output = crate::process::tokio_command("git")
        .args([
            "restore",
            "--source=HEAD",
            "--staged",
            "--worktree",
            "--",
            &literal_file,
        ])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if restore_output.status.success() {
        return Ok(());
    }

    let restore_stderr = String::from_utf8_lossy(&restore_output.stderr)
        .trim()
        .to_string();
    let restore_stderr_lower = restore_stderr.to_lowercase();
    let supports_restore = !restore_stderr_lower.contains("unknown option")
        && !restore_stderr_lower.contains("unknown switch")
        && !restore_stderr_lower.contains("not a git command")
        && !restore_stderr_lower.contains("did you mean");

    if supports_restore {
        return Err(AppCommandError::external_command(
            "git restore failed",
            restore_stderr,
        ));
    }

    let _ = crate::process::tokio_command("git")
        .args(["reset", "HEAD", "--", &literal_file])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let checkout_output = crate::process::tokio_command("git")
        .args(["checkout", "--", &literal_file])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !checkout_output.status.success() {
        return Err(git_command_error("checkout --", &checkout_output.stderr));
    }

    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_add_files(path: String, files: Vec<String>) -> Result<(), AppCommandError> {
    if files.is_empty() {
        return Ok(());
    }

    let mut args = vec!["add".to_string(), "--".to_string()];
    args.extend(files.iter().map(|file| to_git_literal_pathspec(file)));

    let output = crate::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("add", &output.stderr));
    }

    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_list_all_branches(path: String) -> Result<GitBranchList, AppCommandError> {
    ensure_git_repo(&path)?;

    let local_fut = crate::process::tokio_command("git")
        .args(["branch", "--format=%(refname:short)"])
        .current_dir(&path)
        .output();

    let remote_fut = crate::process::tokio_command("git")
        .args(["branch", "-r", "--format=%(refname:short)"])
        .current_dir(&path)
        .output();

    let wt_fut = crate::process::tokio_command("git")
        .args(["worktree", "list", "--porcelain"])
        .current_dir(&path)
        .output();

    let (local_output, remote_output, wt_output) = tokio::join!(local_fut, remote_fut, wt_fut);

    let local_output = local_output.map_err(AppCommandError::io)?;
    if !local_output.status.success() {
        return Err(git_command_error("branch", &local_output.stderr));
    }

    let local: Vec<String> = String::from_utf8_lossy(&local_output.stdout)
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();

    let remote: Vec<String> = match remote_output {
        Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout)
            .lines()
            .map(|l| l.trim().to_string())
            .filter(|l| !l.is_empty() && !l.contains("HEAD") && l.contains('/'))
            .collect(),
        _ => vec![],
    };

    // Git reports the main working tree first. Exclude the queried path while
    // retaining which remaining row is the non-removable main checkout.
    let (worktree_branches, main_worktree_branch) = match wt_output {
        Ok(output) if output.status.success() => {
            let stdout = String::from_utf8_lossy(&output.stdout);
            let canonical_path =
                std::fs::canonicalize(&path).unwrap_or_else(|_| PathBuf::from(&path));
            let mut branches = Vec::new();
            let mut main_branch = None;
            for (index, (worktree_path, branch)) in parse_worktrees(&stdout).into_iter().enumerate()
            {
                let Some(branch) = branch else { continue };
                let canonical_worktree = std::fs::canonicalize(&worktree_path)
                    .unwrap_or_else(|_| PathBuf::from(&worktree_path));
                if canonical_worktree == canonical_path {
                    continue;
                }
                if index == 0 {
                    main_branch = Some(branch.clone());
                }
                branches.push(branch);
            }
            (branches, main_branch)
        }
        _ => (vec![], None),
    };

    Ok(GitBranchList {
        local,
        remote,
        worktree_branches,
        main_worktree_branch,
    })
}

/// Parse `git worktree list --porcelain` into `(worktree_path, branch)` pairs.
/// Each porcelain block starts with a `worktree <path>` line and is terminated
/// by a blank line; a `branch refs/heads/<name>` line carries the checked-out
/// branch (absent for detached/bare worktrees → `None`). Trailing blocks with
/// no terminating blank line are flushed at EOF.
fn parse_worktrees(stdout: &str) -> Vec<(String, Option<String>)> {
    let mut entries: Vec<(String, Option<String>)> = Vec::new();
    let mut current_path: Option<String> = None;
    let mut current_branch: Option<String> = None;

    for line in stdout.lines() {
        if let Some(p) = line.strip_prefix("worktree ") {
            // Defensive flush in case a block wasn't blank-line terminated.
            if let Some(path) = current_path.take() {
                entries.push((path, current_branch.take()));
            }
            current_path = Some(p.trim().to_string());
            current_branch = None;
        } else if let Some(b) = line.strip_prefix("branch refs/heads/") {
            current_branch = Some(b.trim().to_string());
        } else if line.is_empty() {
            if let Some(path) = current_path.take() {
                entries.push((path, current_branch.take()));
            }
            current_branch = None;
        }
    }
    if let Some(path) = current_path.take() {
        entries.push((path, current_branch.take()));
    }
    entries
}

async fn folder_at_path(
    db: &AppDatabase,
    path: &Path,
) -> Result<Option<FolderDetail>, AppCommandError> {
    let folders = folder_service::list_all_folder_details(&db.conn)
        .await
        .map_err(AppCommandError::from)?;
    Ok(folders.into_iter().find(|folder| {
        let canonical =
            std::fs::canonicalize(&folder.path).unwrap_or_else(|_| PathBuf::from(&folder.path));
        canonical == path
    }))
}

/// Resolve where `branch` is checked out and which registered folder owns that
/// directory. Canonicalizes both the worktree path (from git) and every folder
/// path (from the DB) so symlinked / non-canonical paths still match — this
/// can only be done on the host that runs git, which is why it lives in the
/// backend rather than the webview.
pub async fn resolve_worktree_folder_core(
    db: &AppDatabase,
    repo_path: String,
    branch: String,
) -> Result<WorktreeResolution, AppCommandError> {
    ensure_git_repo(&repo_path)?;

    let output = crate::process::tokio_command("git")
        .args(["worktree", "list", "--porcelain"])
        .current_dir(&repo_path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    if !output.status.success() {
        return Err(git_command_error("worktree list", &output.stderr));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let wt_path = parse_worktrees(&stdout)
        .into_iter()
        .find(|(_, b)| b.as_deref() == Some(branch.as_str()))
        .map(|(p, _)| p);

    let Some(wt_path) = wt_path else {
        // Branch is not checked out in any worktree → caller checks it out in root.
        return Ok(WorktreeResolution {
            path: None,
            folder_id: None,
        });
    };

    let canonical_wt = std::fs::canonicalize(&wt_path).unwrap_or_else(|_| PathBuf::from(&wt_path));

    let folder_id = folder_at_path(db, &canonical_wt)
        .await?
        .map(|folder| folder.id);

    Ok(WorktreeResolution {
        path: Some(canonical_wt.to_string_lossy().to_string()),
        folder_id,
    })
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn resolve_worktree_folder(
    db: tauri::State<'_, AppDatabase>,
    repo_path: String,
    branch: String,
) -> Result<WorktreeResolution, AppCommandError> {
    resolve_worktree_folder_core(&db, repo_path, branch).await
}

/// Remove the linked worktree holding `branch_name`, then optionally delete the
/// branch and converge the registered workspace folder onto its project root.
pub async fn git_remove_worktree_core(
    emitter: &EventEmitter,
    db: &AppDatabase,
    repo_path: String,
    branch_name: String,
    source_folder_id: i32,
    delete_branch: bool,
    force: bool,
) -> Result<GitWorktreeRemoval, AppCommandError> {
    ensure_git_repo(&repo_path)?;

    let listed = crate::process::tokio_command("git")
        .args(["worktree", "list", "--porcelain"])
        .current_dir(&repo_path)
        .output()
        .await
        .map_err(AppCommandError::io)?;
    if !listed.status.success() {
        return Err(git_command_error("worktree list", &listed.stderr));
    }
    let entries = parse_worktrees(&String::from_utf8_lossy(&listed.stdout));
    let main_path = entries.first().map(|(path, _)| path.clone());
    let hosting = entries
        .into_iter()
        .find(|(_, branch)| branch.as_deref() == Some(branch_name.as_str()))
        .map(|(path, _)| path);

    let mut removal = GitWorktreeRemoval {
        worktree_path: None,
        branch_deleted: false,
        folder_id: None,
        reparented: 0,
    };

    if let Some(worktree_path) = hosting {
        let canonical_worktree =
            std::fs::canonicalize(&worktree_path).unwrap_or_else(|_| PathBuf::from(&worktree_path));
        if main_path.as_deref() == Some(worktree_path.as_str()) {
            return Err(
                AppCommandError::invalid_input("The main working tree cannot be removed")
                    .with_detail(worktree_path),
            );
        }
        let canonical_repo =
            std::fs::canonicalize(&repo_path).unwrap_or_else(|_| PathBuf::from(&repo_path));
        if canonical_worktree == canonical_repo {
            return Err(AppCommandError::invalid_input(
                "The worktree currently in use cannot be removed",
            )
            .with_detail(worktree_path));
        }

        let worktree_folder = folder_at_path(db, &canonical_worktree).await?;
        if let Some(folder) = &worktree_folder {
            let busy = crate::db::service::work_task_service::tasks_blocking_worktree_removal(
                &db.conn, folder.id,
            )
            .await
            .map_err(AppCommandError::from)?;
            if !busy.is_empty() {
                return Err(AppCommandError::invalid_input(
                    "A to-do task is still working in this worktree - cancel or finish it first",
                )
                .with_detail(busy.join(", ")));
            }
        }

        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        args.push(&worktree_path);
        let removed = crate::process::tokio_command("git")
            .args(&args)
            .current_dir(&repo_path)
            .output()
            .await
            .map_err(AppCommandError::io)?;
        if !removed.status.success() {
            if Path::new(&worktree_path).exists() {
                return Err(git_command_error("worktree remove", &removed.stderr));
            }
            let pruned = crate::process::tokio_command("git")
                .args(["worktree", "prune"])
                .current_dir(&repo_path)
                .output()
                .await
                .map_err(AppCommandError::io)?;
            if !pruned.status.success() {
                return Err(git_command_error("worktree prune", &pruned.stderr));
            }
        }
        removal.worktree_path = Some(worktree_path);

        if delete_branch {
            if let Some(worktree_folder) = worktree_folder {
                if let Some(project_folder_id) =
                    reparent_target(db, worktree_folder.id, source_folder_id).await
                {
                    removal.reparented = converge_removed_worktree_folder(
                        db,
                        emitter,
                        worktree_folder.id,
                        project_folder_id,
                        &worktree_folder.path,
                    )
                    .await;
                    removal.folder_id = Some(worktree_folder.id);
                }
            }
        }
    }

    if delete_branch {
        let flag = if force { "-D" } else { "-d" };
        let deleted = crate::process::tokio_command("git")
            .args(["branch", flag, &branch_name])
            .current_dir(&repo_path)
            .output()
            .await
            .map_err(AppCommandError::io)?;
        if !deleted.status.success() {
            let stderr = String::from_utf8_lossy(&deleted.stderr).to_lowercase();
            if !stderr.contains("not found") {
                return Err(git_command_error(
                    &format!("branch {flag}"),
                    &deleted.stderr,
                ));
            }
        }
        removal.branch_deleted = true;
    }

    Ok(removal)
}

async fn reparent_target(
    db: &AppDatabase,
    worktree_folder_id: i32,
    source_folder_id: i32,
) -> Option<i32> {
    let recorded = folder_service::get_folder_by_id(&db.conn, worktree_folder_id)
        .await
        .ok()
        .flatten()
        .and_then(|folder| folder.parent_id);
    let target = match recorded {
        Some(parent_id) => Some(parent_id),
        None if source_folder_id > 0 => {
            folder_service::get_folder_by_id(&db.conn, source_folder_id)
                .await
                .ok()
                .flatten()
                .map(|source| source.parent_id.unwrap_or(source.id))
        }
        None => None,
    };
    target.filter(|target| *target != worktree_folder_id)
}

/// Converge DB + clients once a worktree directory is off disk — the shared
/// sequence in [`crate::commands::worktree_convergence`] — plus what only this
/// path does: detach any to-do task that pointed at the folder and stop its
/// office watches. Returns the number of conversations moved.
///
/// The work-task engine runs the same shared sequence for the worktree it
/// minted (`converge_worktree_removal`), wrapped in its own task bookkeeping.
async fn converge_removed_worktree_folder(
    db: &AppDatabase,
    emitter: &EventEmitter,
    worktree_folder_id: i32,
    project_folder_id: i32,
    worktree_path: &str,
) -> u32 {
    use crate::commands::worktree_convergence;
    use crate::db::service::work_task_service;

    let outcome = worktree_convergence::converge_db(
        db,
        emitter,
        worktree_folder_id,
        project_folder_id,
        worktree_path,
    )
    .await;

    let detached = work_task_service::clear_worktree_by_folder(&db.conn, worktree_folder_id)
        .await
        .unwrap_or_else(|error| {
            tracing::warn!("[folders] task detach failed for folder {worktree_folder_id}: {error}");
            Vec::new()
        });

    worktree_convergence::announce(emitter, outcome, project_folder_id, worktree_folder_id);
    for task_id in detached {
        crate::web::event_bridge::emit_event(
            emitter,
            crate::web::event_bridge::WORK_TASK_CHANGED_EVENT,
            crate::web::event_bridge::WorkTaskChange::Upsert { id: task_id },
        );
    }
    crate::office_watch::stop_office_watches_under_root(worktree_path);
    outcome.moved as u32
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_remove_worktree(
    app: tauri::AppHandle,
    db: tauri::State<'_, AppDatabase>,
    path: String,
    branch_name: String,
    source_folder_id: i32,
    delete_branch: bool,
    force: bool,
) -> Result<GitWorktreeRemoval, AppCommandError> {
    git_remove_worktree_core(
        &EventEmitter::from_app(&app),
        &db,
        path,
        branch_name,
        source_folder_id,
        delete_branch,
        force,
    )
    .await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_list_remotes(path: String) -> Result<Vec<GitRemote>, AppCommandError> {
    ensure_git_repo(&path)?;

    let output = crate::process::tokio_command("git")
        .args(["remote", "-v"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("remote -v", &output.stderr));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut seen = HashSet::new();
    let mut remotes = Vec::new();
    for line in stdout.lines() {
        // Format: "name\turl (fetch|push)"
        if !line.ends_with("(fetch)") {
            continue;
        }
        let Some((name, rest)) = line.split_once('\t') else {
            continue;
        };
        let url = rest.trim_end_matches("(fetch)").trim();
        if seen.insert(name.to_string()) {
            remotes.push(GitRemote {
                name: name.to_string(),
                url: url.to_string(),
            });
        }
    }
    Ok(remotes)
}

pub(crate) async fn git_fetch_remote_core(
    path: &str,
    name: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<String, AppCommandError> {
    let mut cmd = crate::process::tokio_command("git");
    cmd.args(["fetch", name]).current_dir(path);
    prepare_remote_git_cmd_with_remote(&mut cmd, path, Some(name), credentials, db, data_dir).await;

    let output = cmd.output().await.map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(classify_remote_git_error("fetch", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stderr).trim().to_string())
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_fetch_remote(
    path: String,
    name: String,
    credentials: Option<GitCredentials>,
    db: tauri::State<'_, AppDatabase>,
    app_handle: tauri::AppHandle,
) -> Result<String, AppCommandError> {
    let data_dir = app_handle.path().app_data_dir().map_err(|e| {
        AppCommandError::external_command("Failed to resolve app data dir", e.to_string())
    })?;
    // Resolve through the effective data dir so a custom
    // `CODEG_DATA_DIR` reaches the git credential helper invoked by
    // this subprocess.
    let data_dir = crate::paths::resolve_effective_data_dir(&data_dir);
    git_fetch_remote_core(&path, &name, credentials.as_ref(), &db, &data_dir).await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_add_remote(
    path: String,
    name: String,
    url: String,
) -> Result<(), AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["remote", "add", &name, &url])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("remote add", &output.stderr));
    }
    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_remove_remote(path: String, name: String) -> Result<(), AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["remote", "remove", &name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("remote remove", &output.stderr));
    }
    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_set_remote_url(
    path: String,
    name: String,
    url: String,
) -> Result<(), AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["remote", "set-url", &name, &url])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("remote set-url", &output.stderr));
    }
    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_merge(
    path: String,
    branch_name: String,
) -> Result<GitMergeResult, AppCommandError> {
    // Count commits to be merged before performing merge
    let count_output = crate::process::tokio_command("git")
        .args(["rev-list", "--count", &format!("HEAD..{}", branch_name)])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let merged_commits = if count_output.status.success() {
        String::from_utf8_lossy(&count_output.stdout)
            .trim()
            .parse::<usize>()
            .unwrap_or(0)
    } else {
        0
    };

    let output = crate::process::tokio_command("git")
        .args(["merge", &branch_name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        let conflicted_files = detect_conflicts(&path).await?;
        if !conflicted_files.is_empty() {
            return Ok(GitMergeResult {
                merged_commits,
                conflict: Some(GitConflictInfo {
                    has_conflicts: true,
                    conflicted_files,
                    operation: "merge".to_string(),
                    upstream_commit: None,
                }),
            });
        }
        return Err(git_command_error("merge", &output.stderr));
    }
    Ok(GitMergeResult {
        merged_commits,
        conflict: None,
    })
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_rebase(
    path: String,
    branch_name: String,
) -> Result<GitRebaseResult, AppCommandError> {
    let output = crate::process::tokio_command("git")
        .args(["rebase", &branch_name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        let conflicted_files = detect_conflicts(&path).await?;
        if !conflicted_files.is_empty() {
            return Ok(GitRebaseResult {
                message: String::from_utf8_lossy(&output.stdout).trim().to_string(),
                conflict: Some(GitConflictInfo {
                    has_conflicts: true,
                    conflicted_files,
                    operation: "rebase".to_string(),
                    upstream_commit: None,
                }),
            });
        }
        return Err(git_command_error("rebase", &output.stderr));
    }
    Ok(GitRebaseResult {
        message: String::from_utf8_lossy(&output.stdout).trim().to_string(),
        conflict: None,
    })
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_delete_branch(
    path: String,
    branch_name: String,
    force: bool,
) -> Result<String, AppCommandError> {
    let flag = if force { "-D" } else { "-d" };
    let output = crate::process::tokio_command("git")
        .args(["branch", flag, &branch_name])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error(&format!("branch {flag}"), &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

pub(crate) async fn git_delete_remote_branch_core(
    path: &str,
    remote: &str,
    branch: &str,
    credentials: Option<&GitCredentials>,
    db: &AppDatabase,
    data_dir: &std::path::Path,
) -> Result<String, AppCommandError> {
    let mut cmd = crate::process::tokio_command("git");
    cmd.args(["push", remote, "--delete", branch])
        .current_dir(path);
    prepare_remote_git_cmd_with_remote(&mut cmd, path, Some(remote), credentials, db, data_dir)
        .await;

    let output = cmd.output().await.map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(classify_remote_git_error("push --delete", &output.stderr));
    }
    Ok(String::from_utf8_lossy(&output.stderr).trim().to_string())
}

#[cfg(feature = "tauri-runtime")]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_delete_remote_branch(
    path: String,
    remote: String,
    branch: String,
    credentials: Option<GitCredentials>,
    db: tauri::State<'_, AppDatabase>,
    app_handle: tauri::AppHandle,
) -> Result<String, AppCommandError> {
    let data_dir = app_handle.path().app_data_dir().map_err(|e| {
        AppCommandError::external_command("Failed to resolve app data dir", e.to_string())
    })?;
    // Resolve through the effective data dir so a custom
    // `CODEG_DATA_DIR` reaches the git credential helper invoked by
    // this subprocess.
    let data_dir = crate::paths::resolve_effective_data_dir(&data_dir);
    git_delete_remote_branch_core(
        &path,
        &remote,
        &branch,
        credentials.as_ref(),
        &db,
        &data_dir,
    )
    .await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_list_conflicts(path: String) -> Result<Vec<String>, AppCommandError> {
    detect_conflicts(&path).await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_conflict_file_versions(
    path: String,
    file: String,
) -> Result<GitConflictFileVersions, AppCommandError> {
    // :1: = base (common ancestor), :2: = ours (HEAD), :3: = theirs (incoming)
    let mut versions = Vec::with_capacity(3);
    for stage in ["1", "2", "3"] {
        let file_spec = format!(":{}:{}", stage, file);
        let output = crate::process::tokio_command("git")
            .args(["show", &file_spec])
            .current_dir(&path)
            .output()
            .await
            .map_err(AppCommandError::io)?;

        if !output.status.success() {
            // File may not exist at this stage (e.g. newly added on one side)
            versions.push(String::new());
        } else {
            let bytes = &output.stdout;
            if bytes.iter().take(2048).any(|b| *b == 0) {
                return Err(
                    AppCommandError::invalid_input("Binary files are not supported")
                        .with_detail(file_spec),
                );
            }
            versions.push(String::from_utf8_lossy(bytes).to_string());
        }
    }

    // Read the working tree file (contains conflict markers)
    let file_path = Path::new(&path).join(&file);
    let merged = std::fs::read_to_string(&file_path).unwrap_or_default();

    Ok(GitConflictFileVersions {
        base: versions.remove(0),
        ours: versions.remove(0),
        theirs: versions.remove(0),
        merged,
    })
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_resolve_conflict(
    path: String,
    file: String,
    content: String,
) -> Result<(), AppCommandError> {
    let file_path = Path::new(&path).join(&file);

    // Write resolved content
    std::fs::write(&file_path, content)
        .map_err(|e| AppCommandError::io_error(format!("Failed to write resolved file: {}", e)))?;

    // Stage the resolved file
    let output = crate::process::tokio_command("git")
        .args(["add", &file])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("add", &output.stderr));
    }

    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_abort_operation(path: String, operation: String) -> Result<(), AppCommandError> {
    let args = match operation.as_str() {
        "merge" | "pull" => vec!["merge", "--abort"],
        "rebase" => vec!["rebase", "--abort"],
        _ => {
            return Err(AppCommandError::invalid_input(format!(
                "Unknown operation: {operation}"
            )));
        }
    };

    let output = crate::process::tokio_command("git")
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error(
            &format!("{} --abort", operation),
            &output.stderr,
        ));
    }
    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_continue_operation(
    path: String,
    operation: String,
) -> Result<(), AppCommandError> {
    let (program, args): (&str, Vec<&str>) = match operation.as_str() {
        "merge" | "pull" => ("git", vec!["commit", "--no-edit"]),
        "rebase" => ("git", vec!["rebase", "--continue"]),
        _ => {
            return Err(AppCommandError::invalid_input(format!(
                "Unknown operation: {operation}"
            )));
        }
    };

    let output = crate::process::tokio_command(program)
        .args(&args)
        .current_dir(&path)
        .env("GIT_EDITOR", "true")
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error(
            &format!("{} --continue", operation),
            &output.stderr,
        ));
    }
    Ok(())
}

const FILE_TREE_IGNORED_DIRS: &[&str] = &[".git", "__pycache__"];
/// Ignore-file basenames (gitignore syntax) that we never surface as search hits.
const IGNORE_FILE_NAMES: &[&str] = &[".gitignore", ".ignore", ".rgignore"];
/// Hard ceiling for a single search response (clients request ≤ this).
const WORKSPACE_FILE_SEARCH_MAX_LIMIT: usize = 500;
/// Default search limit when the caller omits one (matches `@` mention cap).
const WORKSPACE_FILE_SEARCH_DEFAULT_LIMIT: usize = 50;
/// Legacy full-list endpoint ceiling. New callers should use the bounded,
/// cancellable `search_workspace_files` command instead.
const WORKSPACE_FILE_LIST_MAX_ENTRIES: usize = 10_000;
const WORKSPACE_FILE_SEARCH_MAX_CONCURRENT_OPS: usize = 4;
const WORKSPACE_FILE_SEARCH_ID_MAX_BYTES: usize = 128;

/// Shared walk options for file-tree builds and workspace file search.
/// Hard exclusions and visible dotfiles apply in both modes; ignore sources
/// can be disabled only for the auxiliary file-tree display.
///
/// Also used by incremental reference-search file cursors (ignores enabled).
pub(crate) fn workspace_walk_builder(
    root: &Path,
    max_depth: Option<usize>,
    respect_ignores: bool,
) -> ignore::WalkBuilder {
    let mut builder = ignore::WalkBuilder::new(root);
    if let Some(depth) = max_depth {
        builder.max_depth(Some(depth));
    }
    builder
        // Keep dotfiles like `.env` / `.eslintrc` visible; ignore rules still apply.
        .hidden(false)
        .follow_links(false)
        .git_ignore(respect_ignores)
        .git_global(respect_ignores)
        .git_exclude(respect_ignores)
        // Plain `.ignore` files (gitignore syntax).
        .ignore(respect_ignores)
        .parents(respect_ignores)
        // Apply `.gitignore` even when the folder is not a git worktree.
        .require_git(false)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                !FILE_TREE_IGNORED_DIRS.contains(&name.as_ref())
            } else {
                name != ".DS_Store"
            }
        });
    if respect_ignores {
        // `.rgignore` is not covered by `.ignore(true)` in the ignore crate.
        builder.add_custom_ignore_filename(".rgignore");
    }
    builder
}

/// One hit from [`search_workspace_files_sync`] (flat, ready for `@` / palette).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileHit {
    pub name: String,
    /// Relative path from the workspace root (`/` separators).
    pub path: String,
    /// `"file"` or `"dir"`.
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileSearchResult {
    pub files: Vec<WorkspaceFileHit>,
    /// True when more matches exist past `limit`.
    pub truncated: bool,
}

impl WorkspaceFileSearchResult {
    fn empty() -> Self {
        Self {
            files: Vec::new(),
            truncated: false,
        }
    }
}

const FILE_SEARCH_TIER_EXACT_NAME: u8 = 6;
const FILE_SEARCH_TIER_NAME_PREFIX: u8 = 5;
const FILE_SEARCH_TIER_NAME_SUBSTRING: u8 = 4;
const FILE_SEARCH_TIER_PATH_SUBSTRING: u8 = 3;
const FILE_SEARCH_TIER_NAME_SUBSEQUENCE: u8 = 2;
const FILE_SEARCH_TIER_PATH_SUBSEQUENCE: u8 = 1;

/// A candidate retained in the bounded top-K heap. `Ord` intentionally ranks
/// better matches higher, so `BinaryHeap<Reverse<_>>` exposes the worst kept
/// candidate for cheap replacement.
#[derive(Debug)]
struct RankedWorkspaceFileHit {
    hit: WorkspaceFileHit,
    tier: u8,
    position: usize,
    length: usize,
    ordinal: usize,
}

impl RankedWorkspaceFileHit {
    fn rank_key(&self) -> (u8, Reverse<usize>, Reverse<usize>, Reverse<usize>) {
        (
            self.tier,
            Reverse(self.position),
            Reverse(self.length),
            Reverse(self.ordinal),
        )
    }
}

impl PartialEq for RankedWorkspaceFileHit {
    fn eq(&self, other: &Self) -> bool {
        self.rank_key() == other.rank_key()
    }
}

impl Eq for RankedWorkspaceFileHit {}

impl PartialOrd for RankedWorkspaceFileHit {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Ord for RankedWorkspaceFileHit {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.rank_key().cmp(&other.rank_key())
    }
}

/// Returns the first character index when `query` is a subsequence of `value`.
fn subsequence_first_index(query: &str, value: &str) -> Option<usize> {
    let mut query_chars = query.chars();
    let mut expected = query_chars.next()?;
    let mut first_index = None;

    for (index, character) in value.chars().enumerate() {
        if character != expected {
            continue;
        }
        first_index.get_or_insert(index);
        match query_chars.next() {
            Some(next) => expected = next,
            None => return first_index,
        }
    }

    None
}

/// Score an already-lowercased name/path using the same relevance tiers as the
/// file-search picker: exact name, prefix, name substring, path substring,
/// name subsequence, then path subsequence.
fn score_workspace_file_match(
    query: &str,
    lower_name: &str,
    lower_path: &str,
) -> Option<(u8, usize, usize)> {
    if query.is_empty() {
        return None;
    }

    let name_length = lower_name.chars().count();
    let path_length = lower_path.chars().count();
    if lower_name == query {
        return Some((FILE_SEARCH_TIER_EXACT_NAME, 0, name_length));
    }
    if lower_name.starts_with(query) {
        return Some((FILE_SEARCH_TIER_NAME_PREFIX, 0, name_length));
    }
    if let Some(byte_position) = lower_name.find(query) {
        let position = lower_name[..byte_position].chars().count();
        return Some((FILE_SEARCH_TIER_NAME_SUBSTRING, position, name_length));
    }
    if let Some(byte_position) = lower_path.find(query) {
        let position = lower_path[..byte_position].chars().count();
        return Some((FILE_SEARCH_TIER_PATH_SUBSTRING, position, path_length));
    }
    if let Some(position) = subsequence_first_index(query, lower_name) {
        return Some((FILE_SEARCH_TIER_NAME_SUBSEQUENCE, position, name_length));
    }
    subsequence_first_index(query, lower_path)
        .map(|position| (FILE_SEARCH_TIER_PATH_SUBSEQUENCE, position, path_length))
}

#[derive(Clone)]
struct WorkspaceSearchRegistration {
    request_id: String,
    token: Arc<CancellationToken>,
}

static WORKSPACE_SEARCH_REGISTRY: LazyLock<Mutex<HashMap<String, WorkspaceSearchRegistration>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static WORKSPACE_SEARCH_SEMAPHORE: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(WORKSPACE_FILE_SEARCH_MAX_CONCURRENT_OPS)));

fn validate_workspace_search_identity(
    search_session_id: Option<&str>,
    request_id: Option<&str>,
) -> Result<Option<(String, String)>, AppCommandError> {
    match (search_session_id, request_id) {
        (None, None) => Ok(None),
        (Some(session_id), Some(request_id)) => {
            if session_id.trim().is_empty() || request_id.trim().is_empty() {
                return Err(AppCommandError::invalid_input(
                    "Workspace search identifiers cannot be empty",
                ));
            }
            if session_id.len() > WORKSPACE_FILE_SEARCH_ID_MAX_BYTES
                || request_id.len() > WORKSPACE_FILE_SEARCH_ID_MAX_BYTES
            {
                return Err(AppCommandError::invalid_input(
                    "Workspace search identifiers are too long",
                ));
            }
            Ok(Some((session_id.to_owned(), request_id.to_owned())))
        }
        _ => Err(AppCommandError::invalid_input(
            "Workspace search requires both searchSessionId and requestId",
        )),
    }
}

struct WorkspaceSearchLease {
    session_id: Option<String>,
    request_id: Option<String>,
    token: Arc<CancellationToken>,
}

impl WorkspaceSearchLease {
    fn token(&self) -> Arc<CancellationToken> {
        Arc::clone(&self.token)
    }
}

impl Drop for WorkspaceSearchLease {
    fn drop(&mut self) {
        self.token.cancel();
        let (Some(session_id), Some(request_id)) = (&self.session_id, &self.request_id) else {
            return;
        };
        let Ok(mut registry) = WORKSPACE_SEARCH_REGISTRY.lock() else {
            return;
        };
        let should_remove = registry.get(session_id).is_some_and(|current| {
            current.request_id == *request_id && Arc::ptr_eq(&current.token, &self.token)
        });
        if should_remove {
            registry.remove(session_id);
        }
    }
}

fn register_workspace_search(
    search_session_id: Option<&str>,
    request_id: Option<&str>,
) -> Result<WorkspaceSearchLease, AppCommandError> {
    let identity = validate_workspace_search_identity(search_session_id, request_id)?;
    let token = Arc::new(CancellationToken::new());
    let (session_id, request_id, replaced) = match identity {
        Some((session_id, request_id)) => {
            let replaced = WORKSPACE_SEARCH_REGISTRY
                .lock()
                .map_err(|_| {
                    AppCommandError::task_execution_failed(
                        "Failed to lock workspace search registry",
                    )
                })?
                .insert(
                    session_id.clone(),
                    WorkspaceSearchRegistration {
                        request_id: request_id.clone(),
                        token: Arc::clone(&token),
                    },
                );
            (Some(session_id), Some(request_id), replaced)
        }
        None => (None, None, None),
    };
    if let Some(previous) = replaced {
        previous.token.cancel();
    }
    Ok(WorkspaceSearchLease {
        session_id,
        request_id,
        token,
    })
}

fn cancel_workspace_search_registration(session_id: &str, request_id: &str) -> bool {
    let registration = {
        let Ok(mut registry) = WORKSPACE_SEARCH_REGISTRY.lock() else {
            return false;
        };
        if registry
            .get(session_id)
            .is_some_and(|current| current.request_id == request_id)
        {
            registry.remove(session_id)
        } else {
            None
        }
    };
    if let Some(registration) = registration {
        registration.token.cancel();
        true
    } else {
        false
    }
}

/// Search workspace files/dirs under `root` without materializing the full tree.
/// Applies the same ignore rules as [`build_file_tree_sync`]. Empty queries stop
/// after the first `limit` deterministic entries; non-empty queries scan the
/// workspace and retain only the globally best `limit` relevance-ranked hits.
pub(crate) fn search_workspace_files_sync(
    root: PathBuf,
    query: &str,
    limit: usize,
    token: &CancellationToken,
) -> Result<WorkspaceFileSearchResult, AppCommandError> {
    if token.is_cancelled() {
        return Ok(WorkspaceFileSearchResult::empty());
    }
    let limit = limit.clamp(1, WORKSPACE_FILE_SEARCH_MAX_LIMIT);
    let q = query.trim().to_lowercase();
    let mut files: Vec<WorkspaceFileHit> = Vec::with_capacity(limit);
    let mut ranked: BinaryHeap<Reverse<RankedWorkspaceFileHit>> =
        BinaryHeap::with_capacity(limit.saturating_add(1));
    let mut matched_count = 0usize;
    let mut truncated = false;

    let mut builder = workspace_walk_builder(&root, None, true);
    // Stable name order within each directory so empty-query results are
    // deterministic (same spirit as the nested tree builder).
    builder.sort_by_file_name(|a, b| a.cmp(b));

    for result in builder.build() {
        if token.is_cancelled() {
            return Ok(WorkspaceFileSearchResult::empty());
        }
        let entry = result.map_err(|e| {
            AppCommandError::io_error("Failed to search workspace files").with_detail(e.to_string())
        })?;
        let entry_path = entry.path();
        if entry_path == root {
            continue;
        }

        let name = entry.file_name().to_string_lossy();
        if IGNORE_FILE_NAMES.iter().any(|n| *n == name.as_ref()) {
            continue;
        }

        let rel_path = entry_path
            .strip_prefix(&root)
            .unwrap_or(entry_path)
            .to_string_lossy()
            .replace('\\', "/");

        let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
        let hit = WorkspaceFileHit {
            name: name.into_owned(),
            path: rel_path,
            kind: if is_dir {
                "dir".to_string()
            } else {
                "file".to_string()
            },
        };

        if q.is_empty() {
            if files.len() >= limit {
                truncated = true;
                break;
            }
            files.push(hit);
            continue;
        }

        let lower_name = hit.name.to_lowercase();
        let lower_path = hit.path.to_lowercase();
        let Some((tier, position, length)) =
            score_workspace_file_match(&q, &lower_name, &lower_path)
        else {
            continue;
        };

        let candidate = RankedWorkspaceFileHit {
            hit,
            tier,
            position,
            length,
            ordinal: matched_count,
        };
        matched_count = matched_count.saturating_add(1);
        ranked.push(Reverse(candidate));
        if ranked.len() > limit {
            ranked.pop();
        }
    }

    if token.is_cancelled() {
        Ok(WorkspaceFileSearchResult::empty())
    } else {
        if !q.is_empty() {
            truncated = matched_count > limit;
            let mut best = ranked
                .into_iter()
                .map(|Reverse(candidate)| candidate)
                .collect::<Vec<_>>();
            best.sort_unstable_by(|left, right| right.cmp(left));
            files = best.into_iter().map(|candidate| candidate.hit).collect();
        }
        Ok(WorkspaceFileSearchResult { files, truncated })
    }
}

async fn run_workspace_search_task<F>(
    semaphore: Arc<Semaphore>,
    token: Arc<CancellationToken>,
    task: F,
) -> Result<WorkspaceFileSearchResult, AppCommandError>
where
    F: FnOnce(&CancellationToken) -> Result<WorkspaceFileSearchResult, AppCommandError>
        + Send
        + 'static,
{
    let permit = tokio::select! {
        _ = token.cancelled() => return Ok(WorkspaceFileSearchResult::empty()),
        permit = semaphore.acquire_owned() => permit.map_err(|error| {
            AppCommandError::task_execution_failed(error.to_string())
        })?,
    };
    if token.is_cancelled() {
        return Ok(WorkspaceFileSearchResult::empty());
    }
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        task(&token)
    })
    .await
    .map_err(|error| {
        AppCommandError::io_error("Workspace file search task failed")
            .with_detail(error.to_string())
    })?
}

/// Build a nested file tree under `root`. Unless `include_ignored` is true, the
/// walk prunes using the same ignore sources ripgrep honors by default:
/// - `.gitignore` (always, even outside a git worktree — matches prior frontend
///   post-filter behavior used by `@` mentions / file search)
/// - `.ignore`
/// - `.rgignore`
/// - global/exclude git rules when present
///
/// Hard-skips [`FILE_TREE_IGNORED_DIRS`] and `.DS_Store` regardless of ignore
/// files. `max_depth` is measured like `walkdir` (root = 0).
///
/// Prefer [`search_workspace_files_sync`] for mention/palette queries — this
/// builds the full nested payload (used by the aux file tree and similar UIs).
pub(crate) fn build_file_tree_sync(
    root: PathBuf,
    max_depth: usize,
    include_ignored: bool,
) -> Result<Vec<FileTreeNode>, AppCommandError> {
    // Collect all entries, skipping ignored directories during the walk so large
    // trees (node_modules, target, dist, …) never enter the result payload.
    let mut dir_children: HashMap<PathBuf, Vec<FileTreeNode>> = HashMap::new();
    let mut dir_order: Vec<PathBuf> = Vec::new();
    let mut dir_paths_by_rel: HashMap<String, PathBuf> = HashMap::new();

    let mut builder = workspace_walk_builder(&root, Some(max_depth), !include_ignored);
    // Stable, case-sensitive name order (same spirit as the previous WalkDir
    // sort); final per-directory sort below is case-insensitive.
    builder.sort_by_file_name(|a, b| a.cmp(b));

    for result in builder.build() {
        let entry = result.map_err(|e| {
            AppCommandError::io_error("Failed to walk file tree").with_detail(e.to_string())
        })?;
        let entry_path = entry.path().to_path_buf();

        // Skip the root itself
        if entry_path == root {
            dir_children.entry(root.clone()).or_default();
            dir_order.push(root.clone());
            continue;
        }

        let parent = entry_path.parent().unwrap_or(&root).to_path_buf();
        let name = entry.file_name().to_string_lossy().to_string();
        let rel_path = entry_path
            .strip_prefix(&root)
            .unwrap_or(&entry_path)
            .to_string_lossy()
            .replace('\\', "/");

        let is_dir = entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false);
        if is_dir {
            dir_paths_by_rel.insert(rel_path.clone(), entry_path.clone());
            dir_children.entry(entry_path.clone()).or_default();
            dir_order.push(entry_path);
            // Add a placeholder Dir node to parent (children filled later)
            dir_children
                .entry(parent)
                .or_default()
                .push(FileTreeNode::Dir {
                    name,
                    path: rel_path,
                    children: vec![],
                    symlink: entry.path_is_symlink(),
                });
        } else {
            dir_children
                .entry(parent)
                .or_default()
                .push(FileTreeNode::File {
                    name,
                    path: rel_path,
                });
        }
    }

    // Build tree bottom-up: process dirs in reverse order so children are ready
    for dir_path in dir_order.iter().rev() {
        let children = dir_children.remove(dir_path).unwrap_or_default();

        // Sort: dirs first, then files, alphabetically within each group
        let mut dirs: Vec<FileTreeNode> = Vec::new();
        let mut files: Vec<FileTreeNode> = Vec::new();
        for child in children {
            match &child {
                FileTreeNode::Dir { .. } => dirs.push(child),
                FileTreeNode::File { .. } => files.push(child),
            }
        }
        dirs.sort_by(|a, b| {
            let a_name = match a {
                FileTreeNode::Dir { name, .. } => name,
                _ => unreachable!(),
            };
            let b_name = match b {
                FileTreeNode::Dir { name, .. } => name,
                _ => unreachable!(),
            };
            a_name.to_lowercase().cmp(&b_name.to_lowercase())
        });
        files.sort_by(|a, b| {
            let a_name = match a {
                FileTreeNode::File { name, .. } => name,
                _ => unreachable!(),
            };
            let b_name = match b {
                FileTreeNode::File { name, .. } => name,
                _ => unreachable!(),
            };
            a_name.to_lowercase().cmp(&b_name.to_lowercase())
        });

        let mut sorted: Vec<FileTreeNode> = Vec::with_capacity(dirs.len() + files.len());

        // Fill dir children from the map
        for d in dirs {
            if let FileTreeNode::Dir {
                name,
                path: rel_path,
                symlink,
                ..
            } = d
            {
                let full_path = dir_paths_by_rel
                    .get(&rel_path)
                    .cloned()
                    .unwrap_or_else(|| root.join(Path::new(&rel_path)));
                let sub_children = dir_children.remove(&full_path).unwrap_or_default();
                sorted.push(FileTreeNode::Dir {
                    name,
                    path: rel_path,
                    children: sub_children,
                    symlink,
                });
            }
        }
        sorted.extend(files);

        dir_children.insert(dir_path.clone(), sorted);
    }

    Ok(dir_children.remove(&root).unwrap_or_default())
}

/// Hard limit: refuse to open files larger than 50 MB in the text editor.
const FILE_OPEN_HARD_LIMIT: usize = 50_000_000;
/// Save limit: refuse to save content larger than 50 MB.
const FILE_SAVE_HARD_LIMIT: usize = 50_000_000;

pub(crate) fn to_git_literal_pathspec(path: &str) -> String {
    format!(":(literal){path}")
}

/// Remove surrounding quotes from a git output path.
/// Git quotes paths containing non-ASCII or special characters, e.g.
/// `"path/\344\270\255\346\226\207.txt"`.  With `core.quotePath=false`
/// the octal escapes are gone, but the quotes may still appear for paths
/// with spaces, tabs, etc.
fn unquote_git_path(path: &str) -> String {
    let trimmed = path.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        trimmed[1..trimmed.len() - 1].to_string()
    } else {
        trimmed.to_string()
    }
}

/// [`unquote_git_path`] for the path field of a `git status --porcelain=v1`
/// line, which for a rename or copy is `<from> -> <to>` with EACH side quoted
/// on its own. Status quotes a path that has a space in it, so moving
/// `my notes.md` reads `"my notes.md" -> "notes/my notes.md"`, and unquoting
/// the field as one string would keep the inner quotes
/// (`my notes.md" -> "notes/my notes.md`).
fn unquote_status_path(field: &str) -> String {
    let field = field.trim();
    let sides = match field.strip_prefix('"') {
        // The closing quote of a quoted `<from>`: inside the quotes git
        // escapes `"` and `\` with a backslash, so skip whatever follows one.
        Some(quoted) => {
            let mut close = None;
            let mut chars = quoted.char_indices();
            while let Some((i, c)) = chars.next() {
                match c {
                    '\\' => {
                        chars.next();
                    }
                    '"' => {
                        close = Some(i + 2);
                        break;
                    }
                    _ => {}
                }
            }
            close.and_then(|end| {
                field[end..]
                    .strip_prefix(" -> ")
                    .map(|to| (&field[..end], to))
            })
        }
        // An unquoted `<from>` has no space in it (status would have quoted
        // it), so the first ` -> ` is the separator.
        None => field.split_once(" -> "),
    };
    match sides {
        Some((from, to)) => format!("{} -> {}", unquote_git_path(from), unquote_git_path(to)),
        None => unquote_git_path(field),
    }
}

/// Both sides of a rename as `git diff --numstat` prints it: `old => new`, or
/// with the part they share factored out of braces, `src/{old => new}/main.rs`.
/// `None` for a path that is not written as a rename.
///
/// Around the braces git keeps the `/` that ends the shared prefix and the one
/// that starts the shared suffix, so a side left empty by a move up a directory
/// (`docs/{sub => }/moved.txt`) would join them into `docs//moved.txt`.
pub(crate) fn numstat_rename_sides(path: &str) -> Option<(String, String)> {
    if let (Some(open), Some(close)) = (path.find('{'), path.rfind('}')) {
        if open < close {
            let (prefix, suffix) = (&path[..open], &path[close + 1..]);
            if let Some((old, new)) = path[open + 1..close].split_once(" => ") {
                let side = |middle: &str| {
                    let suffix = if middle.is_empty() {
                        suffix.strip_prefix('/').unwrap_or(suffix)
                    } else {
                        suffix
                    };
                    format!("{prefix}{middle}{suffix}")
                };
                return Some((side(old), side(new)));
            }
        }
    }
    path.rsplit_once(" => ")
        .map(|(old, new)| (old.to_string(), new.to_string()))
}

pub(crate) fn resolve_tree_path(root: &Path, rel_path: &str) -> Result<PathBuf, AppCommandError> {
    let rel = Path::new(rel_path);
    if rel.is_absolute() {
        return Err(AppCommandError::invalid_input("Path must be relative"));
    }

    for component in rel.components() {
        match component {
            Component::Normal(_) | Component::CurDir => {}
            Component::ParentDir => {
                return Err(AppCommandError::invalid_input("Path cannot contain '..'"));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(AppCommandError::invalid_input("Invalid path component"));
            }
        }
    }

    Ok(root.join(rel))
}

fn validate_new_name(new_name: &str) -> Result<&str, AppCommandError> {
    let trimmed = new_name.trim();
    if trimmed.is_empty() {
        return Err(AppCommandError::invalid_input("New name cannot be empty"));
    }
    if trimmed == "." || trimmed == ".." {
        return Err(AppCommandError::invalid_input("Invalid file name"));
    }
    if trimmed.contains('/') || trimmed.contains('\\') {
        return Err(AppCommandError::invalid_input(
            "New name cannot contain path separators",
        ));
    }
    Ok(trimmed)
}

fn file_mtime_ms(metadata: &std::fs::Metadata) -> Option<i64> {
    let modified = metadata.modified().ok()?;
    let elapsed = modified.duration_since(UNIX_EPOCH).ok()?;
    let millis = elapsed.as_millis();
    if millis > i64::MAX as u128 {
        return Some(i64::MAX);
    }
    Some(millis as i64)
}

fn detect_line_ending(content: &[u8]) -> String {
    let mut has_lf = false;
    let mut has_crlf = false;

    for index in 0..content.len() {
        if content[index] != b'\n' {
            continue;
        }

        if index > 0 && content[index - 1] == b'\r' {
            has_crlf = true;
        } else {
            has_lf = true;
        }

        if has_lf && has_crlf {
            return "mixed".to_string();
        }
    }

    if has_crlf {
        "crlf".to_string()
    } else if has_lf {
        "lf".to_string()
    } else {
        "none".to_string()
    }
}

fn compute_etag(content: &[u8], metadata: &std::fs::Metadata) -> String {
    let mut hasher = DefaultHasher::new();
    content.hash(&mut hasher);
    metadata.len().hash(&mut hasher);
    if let Some(mtime_ms) = file_mtime_ms(metadata) {
        mtime_ms.hash(&mut hasher);
    }
    format!("{:016x}", hasher.finish())
}

/// Whether `canonical_target` may be touched by a workspace operation rooted at
/// `canonical_root`: either it is inside the root, or it is inside a directory
/// the user explicitly linked into that root (see [`crate::folder_links`]).
///
/// This is the *strict* rule, reserved for surfaces where the path comes from
/// something other than a user clicking a row in the file tree — HTML preview
/// sub-resources and the `codeg-doc:` guest. Desktop-only: the only caller is
/// `browser::doc_guest`, which is `tauri-runtime`.
#[cfg(feature = "tauri-runtime")]
pub(crate) fn is_within_workspace(canonical_root: &Path, canonical_target: &Path) -> bool {
    canonical_target.starts_with(canonical_root)
        || crate::folder_links::is_allowed(canonical_root, canonical_target)
}

fn ensure_path_in_workspace(root: &Path, target: &Path) -> Result<(), AppCommandError> {
    let canonical_root = std::fs::canonicalize(root).map_err(AppCommandError::io)?;
    let canonical_target = std::fs::canonicalize(target).map_err(AppCommandError::io)?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(AppCommandError::invalid_input(
            "Path is outside workspace root",
        ));
    }
    Ok(())
}

/// Decode a UTF-16 payload (BOM already stripped) little- or big-endian.
/// A trailing odd byte is dropped — text editors never need half a code unit.
fn decode_utf16_payload(payload: &[u8], little_endian: bool) -> String {
    let (chunks, _) = payload.as_chunks::<2>();
    let mut units = Vec::with_capacity(chunks.len());
    for &[b0, b1] in chunks {
        let unit = if little_endian {
            u16::from_le_bytes([b0, b1])
        } else {
            u16::from_be_bytes([b0, b1])
        };
        units.push(unit);
    }
    String::from_utf16_lossy(&units)
}

/// Decode raw file bytes for the text editor / preview path.
///
/// Recognizes UTF-16 LE/BE via BOM (common for Windows Unreal `.COPY` / `.T3D`
/// exports). Otherwise rejects NUL-heavy binary payloads and falls back to
/// lossy UTF-8 (including UTF-8 with no BOM).
fn decode_text_file_bytes(bytes: &[u8]) -> Result<String, AppCommandError> {
    // UTF-16 BOM must be checked before the NUL-byte binary probe: ASCII-range
    // UTF-16 stores a zero high/low byte on every unit, so the probe would
    // always reject legitimate Windows text exports.
    if bytes.len() >= 2 {
        if bytes[0] == 0xFF && bytes[1] == 0xFE {
            return Ok(decode_utf16_payload(&bytes[2..], true));
        }
        if bytes[0] == 0xFE && bytes[1] == 0xFF {
            return Ok(decode_utf16_payload(&bytes[2..], false));
        }
    }

    if bytes.iter().take(2_048).any(|b| *b == 0) {
        return Err(AppCommandError::invalid_input(
            "Binary files are not supported in preview",
        ));
    }

    Ok(String::from_utf8_lossy(bytes).to_string())
}

fn read_text_full(target: &Path, hard_limit: usize) -> Result<String, AppCommandError> {
    let metadata = std::fs::metadata(target).map_err(AppCommandError::io)?;
    if metadata.len() > hard_limit as u64 {
        return Err(
            AppCommandError::invalid_input("File is too large to open in editor")
                .with_detail(format!("size={}, limit={}", metadata.len(), hard_limit)),
        );
    }

    let bytes = std::fs::read(target).map_err(AppCommandError::io)?;
    decode_text_file_bytes(&bytes)
}

fn atomic_write_text(path: &Path, bytes: &[u8]) -> Result<(), AppCommandError> {
    let parent = path.parent().ok_or_else(|| {
        AppCommandError::invalid_input("Cannot determine parent directory for target file")
            .with_detail(path.display().to_string())
    })?;
    if !parent.exists() {
        return Err(
            AppCommandError::not_found("Parent directory does not exist")
                .with_detail(parent.display().to_string()),
        );
    }

    let temp_path = parent.join(format!(
        ".codeg-edit-{}.{}.tmp",
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    ));
    let existing_permissions = std::fs::metadata(path).ok().map(|m| m.permissions());

    let write_result = (|| -> Result<(), AppCommandError> {
        let mut temp = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temp_path)
            .map_err(AppCommandError::io)?;

        temp.write_all(bytes).map_err(AppCommandError::io)?;
        temp.sync_all().map_err(AppCommandError::io)?;

        if let Some(permissions) = existing_permissions {
            std::fs::set_permissions(&temp_path, permissions).map_err(AppCommandError::io)?;
        }

        replace_file(&temp_path, path)?;
        sync_directory(parent)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&temp_path);
    }

    write_result
}

#[cfg(unix)]
fn replace_file(temp_path: &Path, target_path: &Path) -> Result<(), AppCommandError> {
    std::fs::rename(temp_path, target_path).map_err(AppCommandError::io)
}

#[cfg(target_os = "windows")]
fn replace_file(temp_path: &Path, target_path: &Path) -> Result<(), AppCommandError> {
    use std::os::windows::ffi::OsStrExt;

    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    fn to_wide(path: &Path) -> Vec<u16> {
        path.as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }

    let src = to_wide(temp_path);
    let dst = to_wide(target_path);

    // SAFETY: pointers are valid and UTF-16 null-terminated for the duration of the call.
    let ok = unsafe {
        MoveFileExW(
            src.as_ptr(),
            dst.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };

    if ok == 0 {
        return Err(
            AppCommandError::io_error("Failed to atomically replace file")
                .with_detail(std::io::Error::last_os_error().to_string()),
        );
    }

    Ok(())
}

#[cfg(not(any(unix, target_os = "windows")))]
fn replace_file(temp_path: &Path, target_path: &Path) -> Result<(), AppCommandError> {
    std::fs::rename(temp_path, target_path).map_err(AppCommandError::io)
}

#[cfg(unix)]
fn sync_directory(path: &Path) -> Result<(), AppCommandError> {
    let dir = std::fs::File::open(path).map_err(AppCommandError::io)?;
    dir.sync_all().map_err(AppCommandError::io)
}

#[cfg(not(unix))]
fn sync_directory(_path: &Path) -> Result<(), AppCommandError> {
    Ok(())
}

// ─── Directory browser helpers (for web/server mode) ───

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_home_directory() -> Result<String, AppCommandError> {
    dirs::home_dir()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| AppCommandError::io_error("Could not determine home directory"))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryEntry {
    pub name: String,
    pub path: String,
    pub has_children: bool,
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_directory_entries(path: String) -> Result<Vec<DirectoryEntry>, AppCommandError> {
    let root = PathBuf::from(&path);
    if !root.is_dir() {
        return Err(AppCommandError::io_error("Path is not a directory").with_detail(path));
    }

    let mut entries: Vec<DirectoryEntry> = Vec::new();
    let read_dir = std::fs::read_dir(&root).map_err(|e| {
        AppCommandError::io_error("Failed to read directory").with_detail(e.to_string())
    })?;

    for entry in read_dir {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        // Follow symlinks: check if the resolved path is a directory
        let is_dir = if file_type.is_symlink() {
            entry.path().is_dir()
        } else {
            file_type.is_dir()
        };
        if !is_dir {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        // Skip hidden directories (starting with '.')
        if name.starts_with('.') {
            continue;
        }
        let abs_path = entry.path().to_string_lossy().to_string();

        // Peek into subdirectory to check if it has child directories
        let has_children = match std::fs::read_dir(entry.path()) {
            Ok(sub) => sub.filter_map(|e| e.ok()).any(|e| {
                let ft = e.file_type().ok();
                let is_sub_dir = ft.is_some_and(|ft| {
                    if ft.is_symlink() {
                        e.path().is_dir()
                    } else {
                        ft.is_dir()
                    }
                });
                if !is_sub_dir {
                    return false;
                }
                let sub_name = e.file_name().to_string_lossy().to_string();
                !sub_name.starts_with('.')
            }),
            Err(_) => false,
        };

        entries.push(DirectoryEntry {
            name,
            path: abs_path,
            has_children,
        });
    }

    // Sort by name, case-insensitive
    entries.sort_by_key(|a| a.name.to_lowercase());

    Ok(entries)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryItem {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    /// Only meaningful when `is_dir` is true.
    pub has_children: bool,
    /// File size in bytes; `None` for directories.
    pub size: Option<u64>,
}

/// List immediate children of `path`, returning both directories and files.
/// Mirrors `list_directory_entries` but does not filter out files, used by the
/// "attach server file" picker.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_directory_with_files(
    path: String,
) -> Result<Vec<DirectoryItem>, AppCommandError> {
    let root = PathBuf::from(&path);
    if !root.is_dir() {
        return Err(AppCommandError::io_error("Path is not a directory").with_detail(path));
    }

    let mut items: Vec<DirectoryItem> = Vec::new();
    let read_dir = std::fs::read_dir(&root).map_err(|e| {
        AppCommandError::io_error("Failed to read directory").with_detail(e.to_string())
    })?;

    for entry in read_dir {
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        let file_type = match entry.file_type() {
            Ok(ft) => ft,
            Err(_) => continue,
        };
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        // Follow symlinks for the dir/file classification.
        let is_dir = if file_type.is_symlink() {
            entry.path().is_dir()
        } else {
            file_type.is_dir()
        };
        let abs_path = entry.path().to_string_lossy().to_string();

        let (has_children, size) = if is_dir {
            let has = match std::fs::read_dir(entry.path()) {
                Ok(sub) => sub.filter_map(|e| e.ok()).any(|e| {
                    let sub_name = e.file_name().to_string_lossy().to_string();
                    !sub_name.starts_with('.')
                }),
                Err(_) => false,
            };
            (has, None)
        } else {
            let size = entry.metadata().ok().map(|m| m.len());
            (false, size)
        };

        items.push(DirectoryItem {
            name,
            path: abs_path,
            is_dir,
            has_children,
            size,
        });
    }

    // Sort: directories first, then files; each group by name case-insensitive.
    items.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    Ok(items)
}

/// Directories the user linked into `root`, as `(link name, canonical target)`
/// pairs, restricted to entries that are actually a symlink on disk right now.
///
/// Only *authorized* links are returned (see [`crate::folder_links`]): a
/// symlink that merely happens to sit in the tree — the `secrets -> ~/.ssh` a
/// cloned repo might ship — is not one of them and stays unfollowed.
pub(super) fn authorized_links_in(root: &Path) -> Vec<(String, PathBuf)> {
    let Ok(canonical_root) = std::fs::canonicalize(root) else {
        return Vec::new();
    };
    let targets = crate::folder_links::canonical_targets_for(&canonical_root);
    if targets.is_empty() {
        return Vec::new();
    }
    let Ok(entries) = std::fs::read_dir(root) else {
        return Vec::new();
    };

    let mut links = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_symlink() {
            continue;
        }
        let Ok(resolved) = std::fs::canonicalize(entry.path()) else {
            continue;
        };
        if !resolved.is_dir() || !targets.contains(&resolved) {
            continue;
        }
        links.push((entry.file_name().to_string_lossy().to_string(), resolved));
    }
    links.sort_by_key(|a| a.0.to_lowercase());
    links
}

/// Rewrite every `path` in `nodes` (recursively) to `<prefix>/<path>`. Used when
/// a subtree built against a different root is grafted into this one.
#[allow(dead_code)]
fn prefix_tree_paths(nodes: &mut [FileTreeNode], prefix: &str) {
    for node in nodes {
        match node {
            FileTreeNode::File { path, .. } => *path = format!("{prefix}/{path}"),
            FileTreeNode::Dir { path, children, .. } => {
                *path = format!("{prefix}/{path}");
                prefix_tree_paths(children, prefix);
            }
        }
    }
}

///
/// The directory walkers run with `follow_links` off, so a symlink's own
/// `FileType` is `symlink` — never `dir` — and classifying on it alone turns a
/// symlinked *directory* into a leaf file the panel then refuses to open
/// ("Path is not a file"). Resolving costs one extra `stat`, and only for the
/// entries that actually are links.
fn entry_presents_as_dir(file_type: &std::fs::FileType, path: &Path) -> bool {
    if file_type.is_symlink() {
        path.is_dir()
    } else {
        file_type.is_dir()
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn get_file_tree(
    path: String,
    max_depth: Option<usize>,
    include_ignored: Option<bool>,
) -> Result<Vec<FileTreeNode>, AppCommandError> {
    let root = PathBuf::from(&path);
    let depth = max_depth.unwrap_or(usize::MAX);
    let include_ignored = include_ignored.unwrap_or(false);
    // Blocking filesystem walk: keep it off the async workers. On a slow
    // network mount a single `readdir` can stall for minutes, and walking
    // inline pinned the worker awaiting it — enough of those starved the
    // runtime and codeg-server stopped accepting connections (issue #1292).
    tokio::task::spawn_blocking(move || build_file_tree_sync(root, depth, include_ignored))
        .await
        .map_err(|e| {
            AppCommandError::task_execution_failed("Failed to build file tree")
                .with_detail(e.to_string())
        })?
}

pub async fn search_workspace_files(
    path: String,
    query: Option<String>,
    limit: Option<usize>,
    search_session_id: Option<String>,
    request_id: Option<String>,
) -> Result<WorkspaceFileSearchResult, AppCommandError> {
    let root = PathBuf::from(&path);
    let q = query.unwrap_or_default();
    let lim = limit.unwrap_or(WORKSPACE_FILE_SEARCH_DEFAULT_LIMIT);
    let lease = register_workspace_search(search_session_id.as_deref(), request_id.as_deref())?;
    let token = lease.token();
    let result = run_workspace_search_task(
        Arc::clone(&WORKSPACE_SEARCH_SEMAPHORE),
        token,
        move |token| search_workspace_files_sync(root, &q, lim, token),
    )
    .await;
    drop(lease);
    result
}

pub async fn cancel_workspace_file_search(
    search_session_id: String,
    request_id: String,
) -> Result<bool, AppCommandError> {
    let Some((session_id, request_id)) = validate_workspace_search_identity(
        Some(search_session_id.as_str()),
        Some(request_id.as_str()),
    )?
    else {
        unreachable!("cancel always supplies both workspace search identifiers");
    };
    Ok(cancel_workspace_search_registration(
        &session_id,
        &request_id,
    ))
}

/// Collect a bounded, gitignore-aware flat listing. The legacy full-list API
/// returns an explicit error rather than silently omitting entries past `limit`.
fn collect_workspace_file_entries(
    root: &Path,
    limit: usize,
) -> Result<Vec<WorkspaceFileEntry>, AppCommandError> {
    // Respect in-tree `.gitignore`/`.ignore`/`.rgignore`/`.git/info/exclude`,
    // but not global or parent-directory ignores (the workspace root is the
    // boundary). `require_git(false)` keeps ignore files effective outside a
    // Git repo. The filter mirrors `get_file_tree`'s hardcoded ignores.
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .parents(false)
        .ignore(true)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(false)
        .require_git(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            if entry
                .file_type()
                .map(|file_type| file_type.is_dir())
                .unwrap_or(false)
            {
                !FILE_TREE_IGNORED_DIRS.contains(&name.as_ref())
            } else {
                name != ".DS_Store"
            }
        });
    // `.rgignore` is not covered by `WalkBuilder::ignore(true)`.
    builder.add_custom_ignore_filename(".rgignore");

    let mut entries = Vec::new();
    for result in builder.build() {
        // Skip unreadable entries (permission errors, transient races) rather
        // than failing the whole search.
        let Ok(entry) = result else { continue };
        let entry_path = entry.path();

        // Skip the root directory itself.
        if entry_path == root {
            continue;
        }
        if entries.len() == limit {
            return Err(
                AppCommandError::invalid_input("Workspace file list is too large").with_detail(
                    format!("max_entries={limit}; use search_workspace_files for bounded lookup"),
                ),
            );
        }

        let is_dir = entry
            .file_type()
            .map(|file_type| file_type.is_dir())
            .unwrap_or(false);
        let name = entry.file_name().to_string_lossy().to_string();
        let rel_path = entry_path
            .strip_prefix(root)
            .unwrap_or(entry_path)
            .to_string_lossy()
            .replace('\\', "/");

        entries.push(WorkspaceFileEntry {
            name,
            path: rel_path,
            kind: if is_dir {
                WorkspaceEntryKind::Dir
            } else {
                WorkspaceEntryKind::File
            },
        });
    }

    Ok(entries)
}

/// Flat, gitignore-aware listing of every file and directory under `path`, for
/// legacy callers. Unlike [`get_file_tree`], ignored directories
/// (`node_modules`, `target`, `dist`, …) are pruned *during* the walk. The
/// response is capped to prevent a single request from allocating an unbounded
/// payload; new fuzzy-search callers should use `search_workspace_files`.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn list_workspace_files(
    path: String,
) -> Result<Vec<WorkspaceFileEntry>, AppCommandError> {
    let root = PathBuf::from(path);
    run_file_io(move || collect_workspace_file_entries(&root, WORKSPACE_FILE_LIST_MAX_ENTRIES))
        .await
}

pub(super) fn visit_workspace_files(path: &str, mut visit: impl FnMut(WorkspaceFileEntry) -> bool) {
    let root = PathBuf::from(path);
    // Linked directories are walked separately below, rooted at the link so
    // their own `.gitignore` applies. Excluded from the main pass because the
    // walker reports a symlink as a leaf file.
    let linked = authorized_links_in(&root);
    let linked_names: HashSet<String> = linked.iter().map(|(name, _)| name.clone()).collect();
    if !visit_workspace_main_pass(&root, linked_names, None, &mut visit) {
        return;
    }

    for (link_name, target) in linked {
        if !visit(WorkspaceFileEntry {
            name: link_name.clone(),
            path: link_name.clone(),
            kind: WorkspaceEntryKind::Dir,
        }) {
            return;
        }
        // Rooted at the resolved target so the linked project's own ignore
        // files apply, then re-prefixed with the link name so every path stays
        // relative to the workspace root and resolves back through the link.
        if !visit_files_under(&target, &link_name, &mut visit) {
            return;
        }
    }
}

/// Relative-path predicate for [`visit_workspace_focused`]: entries it rejects
/// are neither yielded nor descended.
pub(super) type WalkFocus = Arc<dyn Fn(&str) -> bool + Send + Sync>;

/// The main pass of [`visit_workspace_files`] restricted to the entries
/// `focus` keeps. Descending through each kept ancestor reads that directory's
/// ignore files exactly as a full walk would, so a handful of changed paths
/// can be re-evaluated with full-walk semantics without walking everything.
/// Authorized linked roots are not visited.
pub(super) fn visit_workspace_focused(
    path: &str,
    focus: WalkFocus,
    mut visit: impl FnMut(WorkspaceFileEntry) -> bool,
) {
    let root = PathBuf::from(path);
    let linked_names = authorized_links_in(&root)
        .into_iter()
        .map(|(name, _)| name)
        .collect();
    visit_workspace_main_pass(&root, linked_names, Some(focus), &mut visit);
}

fn visit_workspace_main_pass(
    root: &Path,
    linked_names: HashSet<String>,
    focus: Option<WalkFocus>,
    visit: &mut impl FnMut(WorkspaceFileEntry) -> bool,
) -> bool {
    // Conservative gitignore parity with the previous client-side pass: respect
    // in-tree `.gitignore`/`.ignore`/`.git/info/exclude`, but not the global
    // gitignore or parent-directory ignores (the workspace root is the
    // boundary). `require_git(false)` keeps `.gitignore` effective even outside
    // a git repo. `hidden(false)` keeps dotfiles visible. The `filter_entry`
    // mirrors `get_file_tree`'s hardcoded ignores exactly.
    let filter_root = root.to_path_buf();
    let walker = WalkBuilder::new(root)
        .hidden(false)
        .parents(false)
        .ignore(true)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(false)
        .require_git(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(move |e| {
            if e.depth() == 0 {
                return true;
            }
            let name = e.file_name().to_string_lossy();
            if e.depth() == 1 && linked_names.contains(name.as_ref()) {
                return false;
            }
            let kept = if e
                .file_type()
                .is_some_and(|t| entry_presents_as_dir(&t, e.path()))
            {
                !FILE_TREE_IGNORED_DIRS.contains(&name.as_ref())
            } else {
                name != ".DS_Store"
            };
            kept && focus.as_ref().is_none_or(|focus| {
                let rel = e.path().strip_prefix(&filter_root).unwrap_or(e.path());
                focus(&rel.to_string_lossy().replace('\\', "/"))
            })
        })
        .build();

    for result in walker {
        // Skip unreadable entries (permission errors, transient races) rather
        // than failing the whole search.
        let Ok(entry) = result else { continue };
        let entry_path = entry.path();

        // Skip the root directory itself.
        if entry_path == root {
            continue;
        }

        // A symlinked directory is reported as a directory (the walker is not
        // following it — only its own contents stay out of the index).
        let is_dir = entry
            .file_type()
            .is_some_and(|t| entry_presents_as_dir(&t, entry_path));
        let name = entry.file_name().to_string_lossy().to_string();
        let rel_path = entry_path
            .strip_prefix(root)
            .unwrap_or(entry_path)
            .to_string_lossy()
            .replace('\\', "/");

        if !visit(WorkspaceFileEntry {
            name,
            path: rel_path,
            kind: if is_dir {
                WorkspaceEntryKind::Dir
            } else {
                WorkspaceEntryKind::File
            },
        }) {
            return false;
        }
    }
    true
}

/// Flat listing of `root`, with every path prefixed by `prefix/`. Shares the
/// ignore configuration of [`list_workspace_files`]; nested symlinks are not
/// followed, so this cannot recurse.
fn visit_files_under(
    root: &Path,
    prefix: &str,
    visit: &mut impl FnMut(WorkspaceFileEntry) -> bool,
) -> bool {
    let walker = WalkBuilder::new(root)
        .hidden(false)
        .parents(false)
        .ignore(true)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(false)
        .require_git(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            if e.file_type()
                .is_some_and(|t| entry_presents_as_dir(&t, e.path()))
            {
                !FILE_TREE_IGNORED_DIRS.contains(&name.as_ref())
            } else {
                name != ".DS_Store"
            }
        })
        .build();

    for result in walker {
        let Ok(entry) = result else { continue };
        let entry_path = entry.path();
        if entry_path == root {
            continue;
        }
        let Ok(rel) = entry_path.strip_prefix(root) else {
            continue;
        };
        let is_dir = entry
            .file_type()
            .is_some_and(|t| entry_presents_as_dir(&t, entry_path));
        if !visit(WorkspaceFileEntry {
            name: entry.file_name().to_string_lossy().to_string(),
            path: format!("{prefix}/{}", rel.to_string_lossy().replace('\\', "/")),
            kind: if is_dir {
                WorkspaceEntryKind::Dir
            } else {
                WorkspaceEntryKind::File
            },
        }) {
            return false;
        }
    }
    true
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn read_file_base64(
    path: String,
    max_bytes: Option<usize>,
) -> Result<String, AppCommandError> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(AppCommandError::invalid_input("Path cannot be empty"));
    }
    let target = PathBuf::from(trimmed);
    if !target.exists() {
        return Err(AppCommandError::not_found("File does not exist"));
    }
    if !target.is_file() {
        return Err(AppCommandError::invalid_input("Path is not a file"));
    }

    let limit = max_bytes
        .unwrap_or(FILE_BASE64_DEFAULT_MAX_BYTES)
        .clamp(4_096, FILE_BASE64_MAX_BYTES);

    run_file_io(move || {
        let metadata = std::fs::metadata(&target).map_err(AppCommandError::io)?;
        if metadata.len() > limit as u64 {
            return Err(
                AppCommandError::invalid_input("File is too large to attach")
                    .with_detail(format!("max_bytes={limit}")),
            );
        }
        let bytes = std::fs::read(&target).map_err(AppCommandError::io)?;
        if bytes.len() > limit {
            return Err(
                AppCommandError::invalid_input("File is too large to attach")
                    .with_detail(format!("max_bytes={limit}")),
            );
        }
        Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
    })
    .await
}

/// Open a file for reading, refusing a final-component symlink (unix) so a
/// path validated by canonicalization cannot be redirected through a symlink
/// swapped in afterward.
///
/// The only in-tree caller today is the non-unix `browser::doc_guest` arm.
/// Keep the unix implementation anyway so the helper stays available for
/// confined readers on every host.
#[cfg(unix)]
#[allow(dead_code)]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}

#[cfg(windows)]
#[allow(dead_code)]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    // FILE_FLAG_OPEN_REPARSE_POINT opens the reparse point itself instead of
    // following it, so a symlink/junction swapped in after validation is opened
    // (and then rejected by the is_file() check) rather than followed outside
    // the workspace root.
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

#[cfg(not(any(unix, windows)))]
#[allow(dead_code)]
pub(crate) fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::File::open(path)
}

/// Like `read_file_base64`, but confined to a workspace root: the path is
/// relative to `root_path` and is canonicalized (resolving symlinks) so it can
/// never read outside the workspace. Used by the HTML preview to inline local
/// sub-resources without exposing the unconfined `read_file_base64` to crafted
/// markup (e.g. a symlink pointing at `/etc/passwd`).
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn read_workspace_file_base64(
    root_path: String,
    path: String,
    max_bytes: Option<usize>,
) -> Result<String, AppCommandError> {
    let root = PathBuf::from(&root_path);
    let limit = max_bytes
        .unwrap_or(FILE_BASE64_DEFAULT_MAX_BYTES)
        .clamp(4_096, FILE_BASE64_MAX_BYTES);

    run_file_io(move || {
        let root_metadata = std::fs::metadata(&root).map_err(|error| match error.kind() {
            std::io::ErrorKind::NotFound => AppCommandError::not_found("Folder does not exist"),
            _ => AppCommandError::io(error),
        })?;
        if !root_metadata.is_dir() {
            return Err(AppCommandError::not_found("Folder does not exist"));
        }
        resolve_tree_path(&root, &path)?;
        match read_confined_regular_file(&root, Path::new(&path), None, limit, true)? {
            ConfinedRead::Absent => Err(AppCommandError::not_found("File does not exist")),
            ConfinedRead::Found(found) => {
                let bytes = found.bytes.ok_or_else(|| {
                    AppCommandError::task_execution_failed("Confined file reader returned no bytes")
                })?;
                Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
            }
        }
    })
    .await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn read_file_preview(
    root_path: String,
    path: String,
) -> Result<FilePreviewContent, AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }

    let target = resolve_tree_path(&root, &path)?;
    if !target.exists() {
        return Err(AppCommandError::not_found("File does not exist"));
    }
    if !target.is_file() {
        return Err(AppCommandError::invalid_input("Path is not a file"));
    }
    let path_for_response = path.clone();

    run_file_io(move || {
        ensure_path_in_workspace(&root, &target)?;
        let content = read_text_full(&target, FILE_OPEN_HARD_LIMIT)?;
        Ok(FilePreviewContent {
            path: path_for_response,
            content,
        })
    })
    .await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn read_file_for_edit(
    root_path: String,
    path: String,
) -> Result<FileEditContent, AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }

    let target = resolve_tree_path(&root, &path)?;
    if !target.exists() {
        return Err(AppCommandError::not_found("File does not exist"));
    }
    if !target.is_file() {
        return Err(AppCommandError::invalid_input("Path is not a file"));
    }

    let path_for_response = path.clone();

    run_file_io(move || {
        ensure_path_in_workspace(&root, &target)?;
        let metadata = std::fs::metadata(&target).map_err(AppCommandError::io)?;
        let content = read_text_full(&target, FILE_OPEN_HARD_LIMIT)?;
        let readonly = metadata.permissions().readonly();
        let mtime_ms = file_mtime_ms(&metadata);
        let etag = compute_etag(content.as_bytes(), &metadata);
        let line_ending = detect_line_ending(content.as_bytes());

        Ok(FileEditContent {
            path: path_for_response,
            content,
            etag,
            mtime_ms,
            readonly,
            line_ending,
        })
    })
    .await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn save_file_content(
    root_path: String,
    path: String,
    content: String,
    expected_etag: Option<String>,
) -> Result<FileSaveResult, AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }
    if content.len() > FILE_SAVE_HARD_LIMIT {
        return Err(
            AppCommandError::invalid_input("File is too large to save in editor")
                .with_detail(format!("max_bytes={FILE_SAVE_HARD_LIMIT}")),
        );
    }

    let target = resolve_tree_path(&root, &path)?;
    if !target.exists() {
        return Err(AppCommandError::not_found("File does not exist"));
    }
    if !target.is_file() {
        return Err(AppCommandError::invalid_input("Path is not a file"));
    }
    let path_for_response = path.clone();

    run_file_io(move || {
        ensure_path_in_workspace(&root, &target)?;

        let link_meta = std::fs::symlink_metadata(&target).map_err(AppCommandError::io)?;
        if link_meta.file_type().is_symlink() {
            return Err(AppCommandError::invalid_input(
                "Saving symlink targets is not supported",
            ));
        }

        let before_meta = std::fs::metadata(&target).map_err(AppCommandError::io)?;
        if before_meta.permissions().readonly() {
            return Err(AppCommandError::permission_denied("File is read-only"));
        }

        let current_bytes = std::fs::read(&target).map_err(AppCommandError::io)?;
        if current_bytes.iter().take(2_048).any(|b| *b == 0) {
            return Err(AppCommandError::invalid_input(
                "Binary files are not supported in editor",
            ));
        }
        let current_etag = compute_etag(&current_bytes, &before_meta);
        if let Some(expected) = expected_etag {
            if expected != current_etag {
                return Err(AppCommandError::invalid_input(
                    "File has changed on disk. Reload the file before saving.",
                ));
            }
        }

        atomic_write_text(&target, content.as_bytes())?;

        let after_meta = std::fs::metadata(&target).map_err(AppCommandError::io)?;
        let etag = compute_etag(content.as_bytes(), &after_meta);
        let mtime_ms = file_mtime_ms(&after_meta);
        let readonly = after_meta.permissions().readonly();
        let line_ending = detect_line_ending(content.as_bytes());

        Ok(FileSaveResult {
            path: path_for_response,
            etag,
            mtime_ms,
            readonly,
            line_ending,
        })
    })
    .await
}

fn build_local_copy_file_name(original_name: &str, attempt: usize) -> String {
    let original = Path::new(original_name);
    let stem = original
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or(original_name);
    let extension = original
        .extension()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty());

    let suffix = if attempt <= 1 {
        ".local".to_string()
    } else {
        format!(".local.{}", attempt)
    };

    match extension {
        Some(ext) => format!("{stem}{suffix}.{ext}"),
        None => format!("{stem}{suffix}"),
    }
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn save_file_copy(
    root_path: String,
    path: String,
    content: String,
) -> Result<FileSaveResult, AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }
    if content.len() > FILE_SAVE_HARD_LIMIT {
        return Err(
            AppCommandError::invalid_input("File is too large to save in editor")
                .with_detail(format!("max_bytes={FILE_SAVE_HARD_LIMIT}")),
        );
    }

    let source = resolve_tree_path(&root, &path)?;
    if !source.exists() {
        return Err(AppCommandError::not_found("File does not exist"));
    }
    if !source.is_file() {
        return Err(AppCommandError::invalid_input("Path is not a file"));
    }

    run_file_io(move || {
        ensure_path_in_workspace(&root, &source)?;

        let source_meta = std::fs::symlink_metadata(&source).map_err(AppCommandError::io)?;
        if source_meta.file_type().is_symlink() {
            return Err(AppCommandError::invalid_input(
                "Saving symlink targets is not supported",
            ));
        }

        let parent = source
            .parent()
            .ok_or_else(|| {
                AppCommandError::invalid_input("Cannot determine parent directory for source file")
            })?
            .to_path_buf();
        ensure_path_in_workspace(&root, &parent)?;

        let source_name = source
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .ok_or_else(|| AppCommandError::invalid_input("Cannot determine source file name"))?;

        let mut created_path: Option<PathBuf> = None;
        for attempt in 1..=9_999 {
            let candidate_name = build_local_copy_file_name(&source_name, attempt);
            let candidate_path = parent.join(candidate_name);
            if candidate_path.exists() {
                continue;
            }
            created_path = Some(candidate_path);
            break;
        }

        let created_path = created_path.ok_or_else(|| {
            AppCommandError::already_exists(
                "Unable to create copy file: too many existing local copies",
            )
        })?;
        atomic_write_text(&created_path, content.as_bytes())?;

        let metadata = std::fs::metadata(&created_path).map_err(AppCommandError::io)?;
        let etag = compute_etag(content.as_bytes(), &metadata);
        let mtime_ms = file_mtime_ms(&metadata);
        let readonly = metadata.permissions().readonly();
        let line_ending = detect_line_ending(content.as_bytes());
        let rel_path = created_path
            .strip_prefix(&root)
            .map_err(|e| {
                AppCommandError::invalid_input("Failed to compute relative path for copy")
                    .with_detail(e.to_string())
            })?
            .to_string_lossy()
            .replace('\\', "/");

        Ok(FileSaveResult {
            path: rel_path,
            etag,
            mtime_ms,
            readonly,
            line_ending,
        })
    })
    .await
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn rename_file_tree_entry(
    root_path: String,
    path: String,
    new_name: String,
) -> Result<String, AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }

    let target = resolve_tree_path(&root, &path)?;
    if !target.exists() {
        return Err(AppCommandError::not_found("Target file does not exist"));
    }
    if target == root {
        return Err(AppCommandError::invalid_input(
            "Cannot rename workspace root",
        ));
    }

    let parent = target
        .parent()
        .ok_or_else(|| AppCommandError::invalid_input("Cannot rename path without parent"))?;
    let validated_name = validate_new_name(&new_name)?;
    let next_path = parent.join(validated_name);

    if next_path == target {
        return Ok(path);
    }
    if next_path.exists() {
        return Err(AppCommandError::already_exists(
            "A file with this name already exists",
        ));
    }

    std::fs::rename(&target, &next_path).map_err(AppCommandError::io)?;

    let rel = next_path
        .strip_prefix(&root)
        .map_err(|e| {
            AppCommandError::invalid_input("Failed to compute relative path")
                .with_detail(e.to_string())
        })?
        .to_string_lossy()
        .to_string();
    Ok(rel)
}

/// Move a file/directory into a different directory of the same workspace,
/// keeping its name. `source_path` and `dest_dir` are both workspace-relative
/// (forward slashes); `dest_dir` is `""` for the workspace root. Returns the new
/// workspace-relative path of the moved entry.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn move_file_tree_entry(
    root_path: String,
    source_path: String,
    dest_dir: String,
) -> Result<String, AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }

    let source = resolve_tree_path(&root, &source_path)?;
    // `symlink_metadata` doesn't follow the final component, so a (possibly
    // dangling) symlink entry the tree still shows counts as existing — and
    // `fs::rename` moves the link itself rather than whatever it points at.
    match std::fs::symlink_metadata(&source) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(AppCommandError::not_found("Source file does not exist"));
        }
        Err(e) => return Err(AppCommandError::io(e)),
    }
    if source == root {
        return Err(AppCommandError::invalid_input("Cannot move workspace root"));
    }

    let dest = resolve_tree_path(&root, &dest_dir)?;
    if !dest.is_dir() {
        return Err(AppCommandError::invalid_input(
            "Destination is not a directory",
        ));
    }

    // Reject moving a directory into itself or one of its own descendants —
    // `starts_with` is component-wise, so `src` is not mistaken for `src-utils`.
    if dest == source || dest.starts_with(&source) {
        return Err(AppCommandError::invalid_input(
            "Cannot move a directory into itself",
        ));
    }

    let name = source
        .file_name()
        .ok_or_else(|| AppCommandError::invalid_input("Cannot move path without a name"))?;
    let target = dest.join(name);

    // Dropping onto the current parent is a no-op — report the unchanged path
    // rather than erroring so the UI can simply do nothing.
    if target == source {
        return Ok(source_path);
    }
    // Collision check via `symlink_metadata`: a same-name entry of ANY kind —
    // including a dangling symlink, which `Path::exists()` reports as absent —
    // must block the move so `fs::rename` can't silently clobber it.
    match std::fs::symlink_metadata(&target) {
        Ok(_) => {
            return Err(AppCommandError::already_exists(
                "An entry with this name already exists in the destination",
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(AppCommandError::io(e)),
    }

    std::fs::rename(&source, &target).map_err(AppCommandError::io)?;

    let rel = target
        .strip_prefix(&root)
        .map_err(|e| {
            AppCommandError::invalid_input("Failed to compute relative path")
                .with_detail(e.to_string())
        })?
        .to_string_lossy()
        .to_string();
    Ok(rel)
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn delete_file_tree_entry(
    root_path: String,
    path: String,
) -> Result<(), AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }

    let target = resolve_tree_path(&root, &path)?;
    // `Path::exists` follows symlinks and silently returns false on a
    // dangling link or any I/O error along the resolve chain, which gave
    // us "Target file does not exist" toasts even for files that were
    // physically present (case-only mismatches against a case-preserving
    // FS, NFD/NFC mismatches on macOS, files under a non-traversable
    // ancestor). `symlink_metadata` only stats the leaf and surfaces the
    // real OS error code in `detail`, which is what we want to diagnose
    // those reports.
    let meta = match std::fs::symlink_metadata(&target) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(AppCommandError::not_found("Target file does not exist")
                .with_detail(format!("resolved={} relative={}", target.display(), path)));
        }
        Err(err) => {
            return Err(
                AppCommandError::io_error("Failed to stat target").with_detail(format!(
                    "resolved={} relative={} error={}",
                    target.display(),
                    path,
                    err
                )),
            );
        }
    };
    if target == root {
        return Err(AppCommandError::invalid_input(
            "Cannot delete workspace root",
        ));
    }
    if meta.is_dir() {
        std::fs::remove_dir_all(&target).map_err(AppCommandError::io)?;
    } else {
        std::fs::remove_file(&target).map_err(AppCommandError::io)?;
    }

    Ok(())
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn create_file_tree_entry(
    root_path: String,
    path: String,
    name: String,
    kind: String,
) -> Result<String, AppCommandError> {
    let root = PathBuf::from(&root_path);
    if !root.exists() || !root.is_dir() {
        return Err(AppCommandError::not_found("Folder does not exist"));
    }

    let validated_name = validate_new_name(&name)?;

    let parent_dir = if path.is_empty() {
        root.clone()
    } else {
        let resolved = resolve_tree_path(&root, &path)?;
        if !resolved.exists() {
            return Err(AppCommandError::not_found("Parent path does not exist"));
        }
        if resolved.is_file() {
            resolved.parent().map(|p| p.to_path_buf()).ok_or_else(|| {
                AppCommandError::invalid_input("Cannot determine parent directory")
            })?
        } else {
            resolved
        }
    };

    let target = parent_dir.join(validated_name);
    if target.exists() {
        return Err(AppCommandError::already_exists(
            "A file or directory with this name already exists",
        ));
    }

    match kind.as_str() {
        "file" => {
            std::fs::File::create(&target).map_err(AppCommandError::io)?;
        }
        "dir" => {
            std::fs::create_dir(&target).map_err(AppCommandError::io)?;
        }
        _ => {
            return Err(AppCommandError::invalid_input(
                "Kind must be 'file' or 'dir'",
            ));
        }
    }

    let rel = target
        .strip_prefix(&root)
        .map_err(|e| {
            AppCommandError::invalid_input("Failed to compute relative path")
                .with_detail(e.to_string())
        })?
        .to_string_lossy()
        .to_string();
    Ok(rel)
}

// A Tauri command deserializes each named arg from JS, so the query knobs stay
// flat positional params rather than a bundled options struct.
#[allow(clippy::too_many_arguments)]
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_log(
    path: String,
    limit: Option<u32>,
    branch: Option<String>,
    remote: Option<String>,
    skip: Option<u32>,
    author: Option<String>,
    all_branches: Option<bool>,
    with_files: Option<bool>,
) -> Result<GitLogResult, AppCommandError> {
    ensure_git_repo(&path)?;

    const COMMIT_META_PREFIX: &str = "__COMMIT__\0";
    const MESSAGE_END_MARKER: &str = "__COMMIT_MESSAGE_END__";

    let all_branches = all_branches.unwrap_or(false);
    // Per-commit file changes (`--raw --numstat`) diff every commit against its
    // parent, which dominates the cost of a page. Callers that only need the
    // commit list (the log tab, which lazy-loads a commit's files on expand via
    // git_commit_files) pass with_files=false to skip it. Defaults to true for
    // back-compat (e.g. the push window renders files inline).
    let with_files = with_files.unwrap_or(true);

    // Offset for paginated (infinite-scroll) loading: the frontend requests
    // successive pages by their running commit count.
    let skip = skip.unwrap_or(0);
    let limit_str = format!("-{}", limit.unwrap_or(100));
    let mut args = vec![
        "log".to_string(),
        limit_str,
        format!("--format=__COMMIT__%x00%h%x00%H%x00%an%x00%aI%n%B%n{MESSAGE_END_MARKER}"),
    ];
    if with_files {
        args.push("--raw".to_string());
        args.push("--numstat".to_string());
        args.push("--no-renames".to_string());
    }
    if skip > 0 {
        args.push(format!("--skip={}", skip));
    }
    // Author filter (IDEA-style "User" filter): match the EXACT author name via
    // an anchored, BRE-escaped pattern (see git_author_match_pattern) so e.g.
    // "Alice" does not also match "Alice Smith" or a commit whose email contains
    // "alice". `--basic-regexp` pins the pattern language so a user's
    // grep.patternType config can't reinterpret it. Must precede the
    // revision/pathspec arg below.
    if let Some(ref a) = author {
        if !a.is_empty() {
            args.push("--basic-regexp".to_string());
            args.push(format!("--author={}", git_author_match_pattern(a)));
        }
    }
    // `--all` (all refs) is the default "all branches" view; an explicit branch
    // narrows to that ref. `--all` wins if both are somehow set.
    if all_branches {
        args.push("--all".to_string());
    } else if let Some(ref b) = branch {
        args.push(b.clone());
    }
    let output = crate::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args(&args)
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        // Empty repo (no commits yet) — return empty list instead of error
        let stderr_str = String::from_utf8_lossy(&output.stderr);
        if stderr_str.contains("does not have any commits yet")
            || stderr_str.contains("unknown revision or path not in the working tree")
        {
            return Ok(GitLogResult {
                entries: Vec::new(),
                has_upstream: false,
            });
        }
        return Err(git_command_error("log", &output.stderr));
    }

    let mut entries = Vec::<GitLogEntry>::new();
    let mut current: Option<GitLogEntryBuilder> = None;
    let mut reading_message = false;

    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if let Some(meta) = line.strip_prefix(COMMIT_META_PREFIX) {
            if let Some(entry) = current.take() {
                entries.push(entry.finish());
            }

            let parts: Vec<&str> = meta.splitn(4, '\0').collect();
            if parts.len() == 4 {
                current = Some(GitLogEntryBuilder::new(parts));
                reading_message = true;
            } else {
                reading_message = false;
            }
            continue;
        }

        let Some(entry) = current.as_mut() else {
            continue;
        };

        if reading_message {
            if line == MESSAGE_END_MARKER {
                reading_message = false;
                entry.finalize_message();
            } else {
                entry.push_message_line(line);
            }
            continue;
        }

        if line.is_empty() {
            continue;
        }

        if line.starts_with(':') {
            if let Some((status, file_path)) = parse_raw_file_line(line) {
                let file = entry.get_or_insert_file(file_path);
                file.status = status;
            }
            continue;
        }

        if let Some((additions, deletions, file_path)) = parse_numstat_file_line(line) {
            let file = entry.get_or_insert_file(file_path);
            file.additions = additions;
            file.deletions = deletions;
        }
    }

    if let Some(entry) = current {
        entries.push(entry.finish());
    }

    // Cover the full fetched range (skip + limit) so pushed status stays correct
    // on deeper pages — get_unpushed_hashes caps its rev-list to this count. The
    // all-branches path passes `author` through so the same filter narrows that
    // window (a sparse match still lands inside it); the single-branch upstream
    // paths below are not author-filtered, so a matched commit deep past the
    // window there can still report an inaccurate badge — an accepted limit for
    // that (rarer) branch+author combination.
    let log_limit = skip.saturating_add(limit.unwrap_or(100));
    let (unpushed_hashes, has_upstream) = get_unpushed_hashes(
        &path,
        log_limit,
        remote.as_deref(),
        branch.as_deref(),
        all_branches,
        author.as_deref(),
    )
    .await
    .unwrap_or((None, false));
    for entry in entries.iter_mut() {
        entry.pushed = unpushed_hashes
            .as_ref()
            .map(|hashes| !hashes.contains(&entry.full_hash));
    }

    Ok(GitLogResult {
        entries,
        has_upstream,
    })
}

#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_commit_branches(
    path: String,
    commit: String,
) -> Result<Vec<String>, AppCommandError> {
    ensure_git_repo(&path)?;

    let contains_arg = format!("--contains={commit}");
    let output = crate::process::tokio_command("git")
        .args([
            "for-each-ref",
            &contains_arg,
            "--format=%(refname:short)",
            "refs/heads",
            "refs/remotes",
        ])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("for-each-ref", &output.stderr));
    }

    let mut seen = HashSet::new();
    let mut branches = Vec::new();

    for line in String::from_utf8_lossy(&output.stdout).lines() {
        let branch = line.trim();
        if branch.is_empty() || branch.ends_with("/HEAD") {
            continue;
        }

        if seen.insert(branch.to_string()) {
            branches.push(branch.to_string());
        }
    }

    branches.sort();
    Ok(branches)
}

/// Build a `git log --author` pattern matching EXACTLY the given author name
/// (`%an`) — not a substring, and not a match inside the email. The name is
/// escaped for basic regular expressions (BRE) and anchored to the start of the
/// "Name <email>" author ident with a trailing " <", so "Alice" matches
/// "Alice <…>" but not "Alice Smith <…>" nor "Bob <alice@…>". Pair with
/// `--basic-regexp` so the escaping is interpreted as BRE regardless of the
/// user's grep.patternType config. Note `|`, `+`, `?`, `(`, `)`, `{`, `}` are
/// literal in BRE, so they are intentionally left unescaped. Pure — unit-tested
/// without a repo.
fn git_author_match_pattern(name: &str) -> String {
    let mut escaped = String::with_capacity(name.len() + 4);
    for ch in name.chars() {
        if matches!(ch, '\\' | '.' | '*' | '[' | ']' | '^' | '$') {
            escaped.push('\\');
        }
        escaped.push(ch);
    }
    format!("^{escaped} <")
}

/// The configured commit author name (`git config user.name`) so the author
/// filter can offer a pinned "me" quick-select. Best-effort: absent/blank →
/// None. Cheap (no history walk), unlike a full repo author scan.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_current_user(path: String) -> Result<Option<String>, AppCommandError> {
    ensure_git_repo(&path)?;

    let output = crate::process::tokio_command("git")
        .args(["config", "user.name"])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Ok(None);
    }
    let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
    Ok(if name.is_empty() { None } else { Some(name) })
}

/// Parse `git shortlog -sne` output into a de-duplicated, frequency-ordered list
/// of author names whose name contains `query` (case-insensitive). shortlog lines
/// look like `"   123\tAlice <alice@example.com>"` (a padded count, a tab, then
/// `Name <email>`); we return just the display names. Pure — unit-tested without
/// a repo.
fn filter_shortlog_authors(stdout: &str, query: &str, limit: usize) -> Vec<String> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for line in stdout.lines() {
        // Strip the leading count column ("   123\t").
        let rest = match line.split_once('\t') {
            Some((_count, rest)) => rest.trim(),
            None => continue,
        };
        // Drop the trailing " <email>" so we key on the display name only (the
        // author filter matches names, see git_author_match_pattern).
        let name = match rest.rsplit_once(" <") {
            Some((name, _email)) => name.trim(),
            None => rest,
        };
        if name.is_empty() || !name.to_lowercase().contains(&needle) {
            continue;
        }
        // Same author under two emails collapses to one name (first = most
        // frequent, since shortlog is count-sorted).
        if seen.insert(name.to_string()) {
            out.push(name.to_string());
            if out.len() >= limit {
                break;
            }
        }
    }
    out
}

/// On-demand author search for the log filter: real commit authors whose name
/// matches `query` (case-insensitive substring), most-active first. Backed by
/// `git shortlog -s -n -e --all` (dedup + counts across all refs). Unlike a full
/// upfront author scan (removed for perf), this runs only while the user is
/// actively typing in the filter box (debounced client-side), so the history walk
/// is paid on demand.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_search_authors(
    path: String,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<String>, AppCommandError> {
    ensure_git_repo(&path)?;

    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }

    // `--all` summarizes every ref; `-s -n -e` = counts only, sorted by count
    // desc, identities distinguished by email. stdin is nulled so shortlog never
    // blocks trying to read a revision range from a (possibly piped) stdin.
    let output = crate::process::tokio_command("git")
        .args(["shortlog", "-s", "-n", "-e", "--all"])
        .current_dir(&path)
        .stdin(Stdio::null())
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("shortlog", &output.stderr));
    }

    let limit = limit.unwrap_or(20).clamp(1, 100) as usize;
    Ok(filter_shortlog_authors(
        &String::from_utf8_lossy(&output.stdout),
        trimmed,
        limit,
    ))
}

/// File changes for a single commit, loaded on demand when a commit row is
/// expanded (git_log with with_files=false omits these to keep the list fast).
/// Same `--raw`/`--numstat` shape as git_log so the same parsing applies.
#[cfg_attr(feature = "tauri-runtime", tauri::command)]
pub async fn git_commit_files(
    path: String,
    commit: String,
) -> Result<Vec<GitLogFileChange>, AppCommandError> {
    ensure_git_repo(&path)?;

    // `--first-parent` keeps merge commits on a normal (first-parent) diff
    // instead of git show's default combined (`--cc`) output, whose `--raw`
    // section uses a different shape that would mis-parse (files defaulting to
    // "M"). This matches the first-parent diff git_log itself produces.
    let output = crate::process::tokio_command("git")
        .args(["-c", "core.quotePath=false"])
        .args([
            "show",
            "--format=",
            "--first-parent",
            "--raw",
            "--numstat",
            "--no-renames",
            &commit,
        ])
        .current_dir(&path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    if !output.status.success() {
        return Err(git_command_error("show", &output.stderr));
    }

    // `git show` for a single commit emits the same `:`-prefixed raw lines and
    // numstat lines git_log parses; reuse the same builder to merge them.
    let mut builder = GitLogFilesBuilder::default();
    for line in String::from_utf8_lossy(&output.stdout).lines() {
        if line.is_empty() {
            continue;
        }
        if line.starts_with(':') {
            if let Some((status, file_path)) = parse_raw_file_line(line) {
                builder.get_or_insert_file(file_path).status = status;
            }
            continue;
        }
        if let Some((additions, deletions, file_path)) = parse_numstat_file_line(line) {
            let file = builder.get_or_insert_file(file_path);
            file.additions = additions;
            file.deletions = deletions;
        }
    }

    Ok(builder.files)
}

/// Accumulates a commit's file changes, merging the `--raw` (status) and
/// `--numstat` (+/-) lines that describe the same path. Shared by git_log's
/// per-commit builder and the standalone git_commit_files command.
#[derive(Default)]
struct GitLogFilesBuilder {
    files: Vec<GitLogFileChange>,
    index_by_path: HashMap<String, usize>,
}

impl GitLogFilesBuilder {
    fn get_or_insert_file(&mut self, path: String) -> &mut GitLogFileChange {
        let index = if let Some(index) = self.index_by_path.get(&path) {
            *index
        } else {
            self.files.push(GitLogFileChange {
                path: path.clone(),
                status: "M".to_string(),
                additions: 0,
                deletions: 0,
            });
            let index = self.files.len() - 1;
            self.index_by_path.insert(path, index);
            index
        };

        &mut self.files[index]
    }
}

struct GitLogEntryBuilder {
    hash: String,
    full_hash: String,
    author: String,
    date: String,
    message: String,
    files: GitLogFilesBuilder,
}

impl GitLogEntryBuilder {
    fn new(parts: Vec<&str>) -> Self {
        Self {
            hash: parts[0].to_string(),
            full_hash: parts[1].to_string(),
            author: parts[2].to_string(),
            date: parts[3].to_string(),
            message: String::new(),
            files: GitLogFilesBuilder::default(),
        }
    }

    fn push_message_line(&mut self, line: &str) {
        if !self.message.is_empty() {
            self.message.push('\n');
        }
        self.message.push_str(line);
    }

    fn finalize_message(&mut self) {
        self.message = self.message.trim_end_matches('\n').to_string();
    }

    fn get_or_insert_file(&mut self, path: String) -> &mut GitLogFileChange {
        self.files.get_or_insert_file(path)
    }

    fn finish(self) -> GitLogEntry {
        GitLogEntry {
            hash: self.hash,
            full_hash: self.full_hash,
            author: self.author,
            date: self.date,
            message: self.message,
            files: self.files.files,
            pushed: None,
        }
    }
}

fn parse_raw_file_line(line: &str) -> Option<(String, String)> {
    let mut parts = line.split('\t');
    let meta = parts.next()?;
    let file_path = unquote_git_path(parts.next()?);
    let status = meta
        .split_whitespace()
        .last()
        .and_then(|v| v.chars().next())
        .unwrap_or('M')
        .to_string();
    Some((status, file_path))
}

fn parse_numstat_file_line(line: &str) -> Option<(u32, u32, String)> {
    let mut parts = line.splitn(3, '\t');
    let additions = parse_numstat_count(parts.next()?);
    let deletions = parse_numstat_count(parts.next()?);
    let file_path = unquote_git_path(parts.next()?);
    Some((additions, deletions, file_path))
}

fn parse_numstat_count(value: &str) -> u32 {
    if value == "-" {
        return 0;
    }

    value.parse::<u32>().unwrap_or(0)
}

/// Returns (unpushed_hashes, has_upstream).
async fn get_unpushed_hashes(
    path: &str,
    limit: u32,
    remote_override: Option<&str>,
    branch: Option<&str>,
    all_branches: bool,
    author: Option<&str>,
) -> Result<(Option<HashSet<String>>, bool), AppCommandError> {
    let limit_arg = format!("-{}", limit);

    // `HEAD` as the log's rev is the git-log tab's dynamic "current branch"
    // filter — a rev, not a branch NAME. Push status needs the name (to find the
    // branch's remote and its `<remote>/<branch>` ref), so normalize it to "no
    // branch specified", which resolves the real checked-out branch below and
    // reports unknown when detached. Taken literally it would instead look up
    // `branch.HEAD.remote` and compare against `refs/remotes/origin/HEAD` — the
    // remote's DEFAULT branch — so on a feature branch with no upstream every
    // commit missing from origin/main would wrongly read "not pushed".
    let branch = branch.filter(|b| *b != "HEAD");

    // All-branches view: a commit counts as "pushed" iff it is reachable from any
    // remote-tracking ref. "unpushed" = commits the log (`git log --all`) shows
    // that sit on no remote. Two things must line up with git_log so every
    // *displayed* commit gets a correct, definite badge:
    //  - Walk the SAME `--all` ref universe (not just `--branches`), so tag-/
    //    stash-only commits that appear in the log are classified too (walking
    //    only `--branches` would leave them absent from the set → wrongly
    //    "pushed").
    //  - Apply the SAME `--author` filter (anchored BRE, see
    //    git_author_match_pattern), so a sparse author-filtered page's commits
    //    fall inside the `-{limit}` window instead of being pushed past it by
    //    unrelated commits and mislabeled "pushed".
    // The status is always definite (never "unknown"): with no remote-tracking
    // refs `--not --remotes` is a no-op, so every listed commit reads "not
    // pushed" — accurate, nothing is on a remote — instead of a question mark.
    if all_branches {
        // Drives only the has_upstream flag; push status is resolved regardless.
        let has_remotes = crate::process::tokio_command("git")
            .args(["for-each-ref", "--count=1", "refs/remotes"])
            .current_dir(path)
            .output()
            .await
            .map(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
            .unwrap_or(false);
        let mut rev_args = vec!["rev-list".to_string(), limit_arg.clone()];
        if let Some(a) = author.filter(|a| !a.is_empty()) {
            rev_args.push("--basic-regexp".to_string());
            rev_args.push(format!("--author={}", git_author_match_pattern(a)));
        }
        rev_args.push("--all".to_string());
        rev_args.push("--not".to_string());
        rev_args.push("--remotes".to_string());
        let output = crate::process::tokio_command("git")
            .args(&rev_args)
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?;
        if !output.status.success() {
            return Ok((None, has_remotes));
        }
        let hashes = String::from_utf8_lossy(&output.stdout)
            .lines()
            .filter(|line| !line.is_empty())
            .map(|line| line.to_string())
            .collect::<HashSet<_>>();
        return Ok((Some(hashes), has_remotes));
    }

    // If viewing a remote branch (e.g. "origin/main"), all commits are pushed
    if let Some(b) = branch {
        let is_remote = crate::process::tokio_command("git")
            .args([
                "rev-parse",
                "--verify",
                "--quiet",
                &format!("refs/remotes/{}", b),
            ])
            .current_dir(path)
            .output()
            .await
            .is_ok_and(|o| o.status.success());
        if is_remote {
            return Ok((Some(HashSet::new()), true));
        }
    }

    // The local ref to compare: specified branch or HEAD
    let local_ref = branch.unwrap_or("HEAD");

    // Check upstream for the target branch
    let upstream_arg = if branch.is_some() {
        format!("{}@{{upstream}}", local_ref)
    } else {
        "@{upstream}".to_string()
    };

    let upstream_output = crate::process::tokio_command("git")
        .args([
            "rev-parse",
            "--abbrev-ref",
            "--symbolic-full-name",
            &upstream_arg,
        ])
        .current_dir(path)
        .output()
        .await
        .map_err(AppCommandError::io)?;

    let has_upstream = upstream_output.status.success()
        && !String::from_utf8_lossy(&upstream_output.stdout)
            .trim()
            .is_empty();

    // Determine the comparison target for unpushed commits.
    // We compare against <remote>/<branch> specifically rather than all remote
    // branches, so that commits shared with other remote branches still appear.
    let rev_list_output = if has_upstream && remote_override.is_none() {
        // Fast path: branch has an upstream tracking ref, use it directly
        let upstream = String::from_utf8_lossy(&upstream_output.stdout)
            .trim()
            .to_string();
        let range = format!("{upstream}..{local_ref}");
        crate::process::tokio_command("git")
            .args(["rev-list", &limit_arg, &range])
            .current_dir(path)
            .output()
            .await
            .map_err(AppCommandError::io)?
    } else {
        // Either remote_override is specified or no upstream exists.
        // Resolve the branch name and the target remote.
        let branch_name = if let Some(b) = branch {
            b.to_string()
        } else {
            let branch_output = crate::process::tokio_command("git")
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .current_dir(path)
                .output()
                .await
                .map_err(AppCommandError::io)?;
            if !branch_output.status.success() {
                return Ok((None, has_upstream));
            }
            let name = String::from_utf8_lossy(&branch_output.stdout)
                .trim()
                .to_string();
            if name.is_empty() || name == "HEAD" {
                return Ok((None, has_upstream));
            }
            name
        };

        let remote = if let Some(r) = remote_override {
            r.to_string()
        } else {
            let remote_key = format!("branch.{}.remote", branch_name);
            let remote_output = crate::process::tokio_command("git")
                .args(["config", "--get", &remote_key])
                .current_dir(path)
                .output()
                .await;
            remote_output
                .ok()
                .filter(|output| output.status.success())
                .map(|output| String::from_utf8_lossy(&output.stdout).trim().to_string())
                .filter(|value| !value.is_empty())
                .unwrap_or_else(|| "origin".to_string())
        };

        // Try comparing against <remote>/<branch> directly
        let remote_branch_ref = format!("refs/remotes/{}/{}", remote, branch_name);
        let verify_output = crate::process::tokio_command("git")
            .args(["rev-parse", "--verify", "--quiet", &remote_branch_ref])
            .current_dir(path)
            .output()
            .await;
        let remote_branch_exists = verify_output.is_ok_and(|o| o.status.success());

        if remote_branch_exists {
            let range = format!("{}/{}..{}", remote, branch_name, local_ref);
            crate::process::tokio_command("git")
                .args(["rev-list", &limit_arg, &range])
                .current_dir(path)
                .output()
                .await
                .map_err(AppCommandError::io)?
        } else {
            // Branch doesn't exist on remote yet (new branch).
            // Try merge-base with the remote's default branch to show
            // the meaningful divergence point.
            let remote_head = format!("{}/HEAD", remote);
            let mb_output = crate::process::tokio_command("git")
                .args(["merge-base", local_ref, &remote_head])
                .current_dir(path)
                .output()
                .await;
            let merge_base = mb_output
                .ok()
                .filter(|o| o.status.success())
                .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                .filter(|s| !s.is_empty());

            if let Some(base) = merge_base {
                let range = format!("{}..{}", base, local_ref);
                crate::process::tokio_command("git")
                    .args(["rev-list", &limit_arg, &range])
                    .current_dir(path)
                    .output()
                    .await
                    .map_err(AppCommandError::io)?
            } else {
                // Last resort: compare against all branches on the remote
                let remote_arg = format!("--remotes={}", remote);
                crate::process::tokio_command("git")
                    .args(["rev-list", &limit_arg, local_ref, "--not", &remote_arg])
                    .current_dir(path)
                    .output()
                    .await
                    .map_err(AppCommandError::io)?
            }
        }
    };

    if !rev_list_output.status.success() {
        return Ok((None, has_upstream));
    }

    let hashes = String::from_utf8_lossy(&rev_list_output.stdout)
        .lines()
        .filter(|line| !line.is_empty())
        .map(|line| line.to_string())
        .collect::<HashSet<_>>();

    Ok((Some(hashes), has_upstream))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::service::folder_service::EnsureFolderMode;
    use crate::db::test_helpers::fresh_in_memory_db;
    use crate::models::agent::AgentType;
    use tokio_util::sync::CancellationToken;

    fn utf16_le_bytes(text: &str) -> Vec<u8> {
        let mut out = vec![0xFF, 0xFE];
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    }

    fn utf16_be_bytes(text: &str) -> Vec<u8> {
        let mut out = vec![0xFE, 0xFF];
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_be_bytes());
        }
        out
    }

    /// Issue #1292: the tree walk is blocking filesystem I/O, and on a slow
    /// network mount (SSHFS) one `getdents64` can stall for minutes. Run
    /// inline it pinned the async worker that awaited it, and a few of those
    /// starved the whole runtime — codeg-server stopped accepting
    /// connections. On this single-threaded runtime an inline walk finishes
    /// without ever yielding, so the ticker never gets a turn (verified
    /// before the fix: `ticks == 0`); off-loaded, awaiting it yields.
    #[tokio::test]
    async fn get_file_tree_does_not_walk_on_the_async_worker() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let dir = tempfile::tempdir().expect("tempdir");
        for i in 0..40 {
            let sub = dir.path().join(format!("d{i:02}"));
            std::fs::create_dir(&sub).expect("mkdir");
            for j in 0..50 {
                std::fs::write(sub.join(format!("f{j:02}.txt")), b"x").expect("write");
            }
        }

        let ticks = Arc::new(AtomicUsize::new(0));
        let ticker = {
            let ticks = Arc::clone(&ticks);
            tokio::spawn(async move {
                loop {
                    ticks.fetch_add(1, Ordering::Relaxed);
                    tokio::task::yield_now().await;
                }
            })
        };

        let tree = get_file_tree(dir.path().to_string_lossy().into_owned(), None, None)
            .await
            .expect("tree");
        ticker.abort();

        assert_eq!(tree.len(), 40, "the walk itself still completes");
        assert!(
            ticks.load(Ordering::Relaxed) > 0,
            "the runtime thread must stay free while the tree is walked"
        );
    }

    /// The frontend reads `symlink` as an optional boolean, and the tree
    /// snapshot is rebroadcast over the WebSocket on every filesystem change —
    /// so the flag must be present when true and *absent* (not `false`) on the
    /// overwhelming majority of directories.
    #[test]
    fn decode_text_file_bytes_accepts_utf16_le_bom() {
        // Unreal material exports on Windows are often UTF-16 LE with BOM.
        let text = "Begin Object Class=/Script/Engine.Material\nDirtAmount\n";
        let bytes = utf16_le_bytes(text);
        assert!(
            bytes.iter().take(32).any(|b| *b == 0),
            "fixture must contain NULs so the old binary check would fire"
        );
        let decoded = decode_text_file_bytes(&bytes).expect("UTF-16 LE should open");
        assert_eq!(decoded, text);
    }

    #[test]
    fn decode_text_file_bytes_accepts_utf16_be_bom() {
        let text = "hello\nworld";
        let decoded = decode_text_file_bytes(&utf16_be_bytes(text)).expect("UTF-16 BE should open");
        assert_eq!(decoded, text);
    }

    #[test]
    fn decode_text_file_bytes_still_rejects_true_binary() {
        // No text BOM, but NULs in the probe window → still binary.
        let bytes = b"\x00\x01PNG\r\n\x1a\n\0\0\0\rIHDR";
        let err = decode_text_file_bytes(bytes).expect_err("binary must stay rejected");
        assert!(
            err.to_string().contains("Binary files"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn decode_text_file_bytes_keeps_utf8() {
        let decoded = decode_text_file_bytes("plain utf-8\n".as_bytes()).expect("utf-8");
        assert_eq!(decoded, "plain utf-8\n");
    }

    #[tokio::test]
    async fn read_file_for_edit_opens_utf16_le_copy_export() {
        let root = tempfile::tempdir().expect("root");
        let text = "Begin Object Name=\"M_VehicleExterior\"\n";
        std::fs::write(
            root.path().join("M_VehicleExterior.COPY"),
            utf16_le_bytes(text),
        )
        .expect("write utf-16");

        let result = read_file_for_edit(
            root.path().to_string_lossy().into_owned(),
            "M_VehicleExterior.COPY".to_string(),
        )
        .await
        .expect("UTF-16 .COPY should open in editor");

        assert_eq!(result.content, text);
        assert_eq!(result.path, "M_VehicleExterior.COPY");
    }

    #[test]
    fn git_author_match_pattern_anchors_and_escapes() {
        // Anchored to the name start + trailing " <" so it can't match a longer
        // name or the email portion.
        assert_eq!(git_author_match_pattern("Alice"), "^Alice <");
        // BRE metacharacters are backslash-escaped...
        assert_eq!(git_author_match_pattern("a.b*c"), "^a\\.b\\*c <");
        assert_eq!(git_author_match_pattern("na[me]"), "^na\\[me\\] <");
        assert_eq!(git_author_match_pattern("back\\slash"), "^back\\\\slash <");
        // ...but `|` is literal in BRE, so a name like `程相|cx` is left as-is.
        assert_eq!(git_author_match_pattern("程相|cx"), "^程相|cx <");
    }

    #[test]
    fn filter_shortlog_authors_matches_dedupes_and_caps() {
        // Real shortlog rows: a space-padded count, a tab, then `Name <email>`.
        let out = "    10\tAlice <alice@example.com>\n     5\tBob <bob@example.com>\n     3\tAlice <alice@other.com>\n     1\tCarol <carol@example.com>\n";
        // Case-insensitive substring on the name; the same name under two emails
        // collapses to a single entry (first/most-frequent wins).
        assert_eq!(filter_shortlog_authors(out, "ali", 20), vec!["Alice"]);
        assert_eq!(filter_shortlog_authors(out, "B", 20), vec!["Bob"]);
        // Empty / whitespace query → no candidates.
        assert!(filter_shortlog_authors(out, "  ", 20).is_empty());
        // The limit caps the result count.
        let many = "   3\tAaa <a@x>\n   2\tAab <b@x>\n   1\tAac <c@x>\n";
        assert_eq!(filter_shortlog_authors(many, "aa", 2), vec!["Aaa", "Aab"]);
    }

    #[test]
    fn emit_folder_upsert_broadcasts_on_folder_channel() {
        // A headlessly-created folder must reach every client on
        // `folder://changed` carrying its full detail, so the sidebar can place a
        // conversation produced inside it without a re-fetch.
        use crate::db::entities::folder::FolderKind;
        use crate::web::event_bridge::{WebEventBroadcaster, FOLDER_CHANGED_EVENT};
        use std::sync::Arc;

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        emit_folder_upsert(
            &emitter,
            FolderDetail {
                id: 7,
                name: "repo-automation-3-run-9".to_string(),
                path: "/home/me/repo-automation-3-run-9".to_string(),
                git_branch: Some("automation/3/run-9".to_string()),
                default_agent_type: None,
                last_agent_type: None,
                last_opened_at: chrono::Utc::now(),
                sort_order: 0,
                color: "inherit".to_string(),
                parent_id: Some(1),
                kind: FolderKind::Regular,
                alias: None,
                group_id: None,
            },
        );

        let evt = rx.try_recv().expect("folder upsert should broadcast");
        let p = &*evt.payload;
        assert_eq!(evt.channel, FOLDER_CHANGED_EVENT);
        assert_eq!(p["kind"], "upsert");
        assert_eq!(p["folder"]["id"], 7);
        assert_eq!(p["folder"]["parent_id"], 1);
    }

    #[test]
    fn emit_folder_close_broadcasts_cause_on_folder_channel() {
        use crate::web::event_bridge::{
            FolderCloseCause, WebEventBroadcaster, FOLDER_CHANGED_EVENT,
        };
        use std::sync::Arc;

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        emit_folder_close(&emitter, 12, FolderCloseCause::AutoEmpty);
        let evt = rx.try_recv().expect("auto_empty close should broadcast");
        let p = &*evt.payload;
        assert_eq!(evt.channel, FOLDER_CHANGED_EVENT);
        assert_eq!(p["kind"], "close");
        assert_eq!(p["folder_id"], 12);
        assert_eq!(p["cause"], "auto_empty");

        emit_folder_close(&emitter, 12, FolderCloseCause::UserRemove);
        let evt2 = rx.try_recv().expect("user_remove close should broadcast");
        assert_eq!((&*evt2.payload)["cause"], "user_remove");
    }

    /// Startup barrier contract: the reconcile helper must run to completion
    /// before any open-folder list surface; after it finishes,
    /// `list_open_folder_details` must contain no regular opens without
    /// sidebar-visible root conversations.
    #[tokio::test]
    async fn reconcile_empty_open_folders_core_then_list_has_no_empty_regular() {
        use crate::db::service::conversation_service;
        use crate::db::test_helpers::fresh_in_memory_db;
        use crate::models::agent::AgentType;

        let db = fresh_in_memory_db().await;
        let empty = folder_service::add_folder(&db.conn, "/tmp/codeg-startup-empty-open")
            .await
            .expect("empty open regular");
        let kept = folder_service::add_folder(&db.conn, "/tmp/codeg-startup-kept-open")
            .await
            .expect("non-empty open regular");
        conversation_service::create(&db.conn, kept.id, AgentType::ClaudeCode, None, None)
            .await
            .expect("live conv on kept");

        // Precondition: both open before barrier.
        let before = list_open_folder_details_core(&db)
            .await
            .expect("list before");
        let before_ids: Vec<i32> = before.iter().map(|f| f.id).collect();
        assert!(before_ids.contains(&empty.id));
        assert!(before_ids.contains(&kept.id));

        // Barrier: await reconcile to completion (same helper startup paths use).
        let closed = reconcile_empty_open_folders_core(&db)
            .await
            .expect("startup reconcile");
        assert_eq!(closed, vec![empty.id]);

        // First client-visible open list: no empty regular opens remain.
        let after = list_open_folder_details_core(&db)
            .await
            .expect("list after");
        let after_ids: Vec<i32> = after.iter().map(|f| f.id).collect();
        assert!(
            !after_ids.contains(&empty.id),
            "empty open regular must be closed before list_open_folder_details"
        );
        assert!(
            after_ids.contains(&kept.id),
            "folder with sidebar root conversations must stay open"
        );
        for detail in &after {
            let roots =
                folder_service::count_sidebar_root_conversations_for_folder(&db.conn, detail.id)
                    .await
                    .expect("count roots");
            assert!(
                roots > 0,
                "post-reconcile open list must not include zero-root regular folder {}",
                detail.id
            );
        }
    }

    #[tokio::test]
    async fn close_folder_if_empty_core_emits_only_on_flip() {
        use crate::db::test_helpers::fresh_in_memory_db;
        use crate::web::event_bridge::{WebEventBroadcaster, FOLDER_CHANGED_EVENT};
        use std::sync::Arc;

        let db = fresh_in_memory_db().await;
        let entry = folder_service::add_folder(&db.conn, "/tmp/codeg-close-if-empty")
            .await
            .expect("add open empty regular");
        let folder_id = entry.id;

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());

        let closed = close_folder_if_empty_core(&db, &emitter, folder_id)
            .await
            .expect("close empty");
        assert!(closed, "empty open regular must flip closed");
        let evt = rx.try_recv().expect("must emit AutoEmpty on flip");
        assert_eq!(evt.channel, FOLDER_CHANGED_EVENT);
        assert_eq!((&*evt.payload)["kind"], "close");
        assert_eq!((&*evt.payload)["folder_id"], folder_id);
        assert_eq!((&*evt.payload)["cause"], "auto_empty");

        // Second call: already closed → no emit.
        let closed_again = close_folder_if_empty_core(&db, &emitter, folder_id)
            .await
            .expect("idempotent");
        assert!(!closed_again);
        assert!(
            rx.try_recv().is_err(),
            "must not emit when already closed / no flip"
        );
    }

    #[tokio::test]
    async fn close_folder_if_empty_core_no_emit_when_nonempty() {
        use crate::db::service::conversation_service;
        use crate::db::test_helpers::fresh_in_memory_db;
        use crate::models::agent::AgentType;
        use crate::web::event_bridge::WebEventBroadcaster;
        use std::sync::Arc;

        let db = fresh_in_memory_db().await;
        let entry = folder_service::add_folder(&db.conn, "/tmp/codeg-close-nonempty")
            .await
            .expect("add folder");
        conversation_service::create(&db.conn, entry.id, AgentType::ClaudeCode, None, None)
            .await
            .expect("live conv");

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster);

        let closed = close_folder_if_empty_core(&db, &emitter, entry.id)
            .await
            .expect("call");
        assert!(!closed);
        assert!(rx.try_recv().is_err(), "non-empty must not emit Close");
    }

    #[tokio::test]
    async fn remove_folder_from_workspace_core_emits_user_remove_close() {
        use crate::db::test_helpers::fresh_in_memory_db;
        use crate::web::event_bridge::{WebEventBroadcaster, FOLDER_CHANGED_EVENT};
        use std::sync::Arc;

        let db = fresh_in_memory_db().await;
        let entry = folder_service::add_folder(&db.conn, "/tmp/codeg-user-remove-close")
            .await
            .expect("add");
        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster);

        remove_folder_from_workspace_core(&emitter, &db, entry.id)
            .await
            .expect("remove");

        // May also emit tabs://changed when tabs change; drain until folder close.
        let mut saw_close = false;
        for _ in 0..8 {
            let Ok(evt) = rx.try_recv() else {
                break;
            };
            if evt.channel == FOLDER_CHANGED_EVENT {
                let p = &*evt.payload;
                assert_eq!(p["kind"], "close");
                assert_eq!(p["folder_id"], entry.id);
                assert_eq!(p["cause"], "user_remove");
                saw_close = true;
                break;
            }
        }
        assert!(saw_close, "user remove must emit Close{{UserRemove}}");
    }

    /// Surface contract: Tauri command name + JSON `{ closed }` shape (core path
    /// shared with the registered `close_folder_if_empty` command).
    #[test]
    fn close_folder_if_empty_result_serializes_closed_field() {
        let true_body =
            serde_json::to_value(CloseFolderIfEmptyResult { closed: true }).expect("serialize");
        assert_eq!(true_body, serde_json::json!({ "closed": true }));
        let false_body =
            serde_json::to_value(CloseFolderIfEmptyResult { closed: false }).expect("serialize");
        assert_eq!(false_body, serde_json::json!({ "closed": false }));
    }

    /// AutoEmpty is visibility-only: never deletes opened tabs, never stops
    /// office watches under the folder root, never soft-deletes the folder row,
    /// and never removes files from disk.
    #[tokio::test]
    async fn close_folder_if_empty_core_does_not_cascade_tabs_watches_soft_delete_or_disk() {
        use crate::db::entities::folder as folder_entity;
        use crate::db::service::conversation_service;
        use crate::db::service::folder_service as fs;
        use crate::db::test_helpers::fresh_in_memory_db;
        use crate::models::agent::AgentType;
        use crate::models::OpenedTab;
        use crate::web::event_bridge::{WebEventBroadcaster, FOLDER_CHANGED_EVENT};
        use sea_orm::EntityTrait;
        use std::sync::Arc;

        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        let marker = root.join("keep-me.txt");
        std::fs::write(&marker, b"disk must survive AutoEmpty").expect("write marker");
        let root_str = root.to_string_lossy().to_string();
        let root_canonical = std::fs::canonicalize(root).expect("canonicalize root");
        let watch_file = root_canonical.join("deck.pptx");

        let db = fresh_in_memory_db().await;
        let entry = fs::add_folder(&db.conn, &root_str)
            .await
            .expect("add folder at real path");
        let folder_id = entry.id;

        // Conversation + persisted tab, then soft-delete the conversation *without*
        // tab cleanup so the folder is empty-for-live while tabs still exist.
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .expect("create conv");
        let conv_id = conv.id;
        crate::commands::conversations::save_opened_tabs_core(
            &db.conn,
            &EventEmitter::Noop,
            vec![OpenedTab {
                id: 0,
                folder_id,
                conversation_id: Some(conv_id),
                agent_type: AgentType::ClaudeCode,
                position: 0,
                is_active: true,
                is_pinned: true,
            }],
            0,
            "auto-empty-side-effect".into(),
        )
        .await
        .expect("save tabs");
        conversation_service::soft_delete(&db.conn, conv_id)
            .await
            .expect("soft-delete conv only");
        assert_eq!(
            fs::count_live_conversations_for_folder(&db.conn, folder_id)
                .await
                .expect("count"),
            0,
            "soft-deleted conv must leave folder empty for AutoEmpty"
        );
        let tabs_before = crate::commands::conversations::list_opened_tabs_core(&db.conn)
            .await
            .expect("list tabs");
        assert_eq!(tabs_before.items.len(), 1, "tab fixture must be present");

        let port = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind free port");
            listener.local_addr().expect("local_addr").port()
        };
        // RAII: Drop kills/joins the short-lived sleeper even on panic.
        let _watch_guard = crate::office_watch::KnownWatchForFileGuard::install(
            port,
            "auto-empty-cap",
            watch_file,
        );
        assert!(
            crate::office_watch::is_known_watch_port(port),
            "watch fixture must be live before AutoEmpty"
        );

        let before_row = folder_entity::Entity::find_by_id(folder_id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("folder row");
        assert!(before_row.is_open);
        assert!(before_row.deleted_at.is_none());

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster);

        let closed = close_folder_if_empty_core(&db, &emitter, folder_id)
            .await
            .expect("AutoEmpty");
        assert!(closed, "empty open regular must flip closed");

        let evt = rx.try_recv().expect("must emit Close{{AutoEmpty}}");
        assert_eq!(evt.channel, FOLDER_CHANGED_EVENT);
        assert_eq!((&*evt.payload)["kind"], "close");
        assert_eq!((&*evt.payload)["cause"], "auto_empty");
        // No tabs://changed cascade.
        assert!(
            rx.try_recv().is_err(),
            "AutoEmpty must not emit further events (tabs cascade)"
        );

        let tabs_after = crate::commands::conversations::list_opened_tabs_core(&db.conn)
            .await
            .expect("list tabs after");
        assert_eq!(
            tabs_after.items.len(),
            1,
            "AutoEmpty must not delete opened tabs"
        );
        assert_eq!(tabs_after.items[0].folder_id, folder_id);

        assert!(
            crate::office_watch::is_known_watch_port(port),
            "AutoEmpty must not stop office watches under the folder root"
        );

        let after_row = folder_entity::Entity::find_by_id(folder_id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("folder row");
        assert!(!after_row.is_open, "visibility flip only");
        assert!(
            after_row.deleted_at.is_none(),
            "AutoEmpty must not soft-delete the folder row"
        );

        assert!(
            marker.is_file(),
            "AutoEmpty must not remove on-disk files under the folder"
        );
        // `_watch_guard` drops here → reaps sleeper if still registered.
    }

    /// UserRemove on a non-empty folder still cascades tabs, stops office
    /// watches under the root, emits `Close{{UserRemove}}`, leaves
    /// `deleted_at` alone (not a history soft-delete), and does not wipe disk.
    #[tokio::test]
    async fn remove_folder_from_workspace_core_cascades_tabs_watches_and_emits_user_remove_for_nonempty(
    ) {
        use crate::db::entities::folder as folder_entity;
        use crate::db::service::conversation_service;
        use crate::db::service::folder_service as fs;
        use crate::db::test_helpers::fresh_in_memory_db;
        use crate::models::agent::AgentType;
        use crate::models::OpenedTab;
        use crate::web::event_bridge::{
            WebEventBroadcaster, FOLDER_CHANGED_EVENT, TABS_CHANGED_EVENT,
        };
        use sea_orm::EntityTrait;
        use std::sync::Arc;

        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        let marker = root.join("keep-me-user-remove.txt");
        std::fs::write(&marker, b"disk must survive UserRemove").expect("write marker");
        let root_str = root.to_string_lossy().to_string();
        let root_canonical = std::fs::canonicalize(root).expect("canonicalize root");
        let watch_file = root_canonical.join("sheet.xlsx");

        let db = fresh_in_memory_db().await;
        let entry = fs::add_folder(&db.conn, &root_str)
            .await
            .expect("add folder");
        let folder_id = entry.id;

        // Live conversation so the folder is non-empty — UserRemove must still work.
        let conv =
            conversation_service::create(&db.conn, folder_id, AgentType::ClaudeCode, None, None)
                .await
                .expect("create live conv");
        let conv_id = conv.id;
        assert_eq!(
            fs::count_live_conversations_for_folder(&db.conn, folder_id)
                .await
                .expect("count"),
            1
        );
        crate::commands::conversations::save_opened_tabs_core(
            &db.conn,
            &EventEmitter::Noop,
            vec![OpenedTab {
                id: 0,
                folder_id,
                conversation_id: Some(conv_id),
                agent_type: AgentType::ClaudeCode,
                position: 0,
                is_active: true,
                is_pinned: true,
            }],
            0,
            "user-remove-side-effect".into(),
        )
        .await
        .expect("save tabs");

        let port = {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind free port");
            listener.local_addr().expect("local_addr").port()
        };
        // RAII: UserRemove stops the watch via production path; Drop is still a
        // no-op-safe reap if the entry was already removed (or test panics early).
        let _watch_guard = crate::office_watch::KnownWatchForFileGuard::install(
            port,
            "user-remove-cap",
            watch_file,
        );
        assert!(crate::office_watch::is_known_watch_port(port));

        let before_row = folder_entity::Entity::find_by_id(folder_id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("folder row");
        assert!(before_row.deleted_at.is_none());

        let broadcaster = Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster);

        remove_folder_from_workspace_core(&emitter, &db, folder_id)
            .await
            .expect("UserRemove non-empty");

        let mut saw_tabs = false;
        let mut saw_user_remove = false;
        for _ in 0..12 {
            let Ok(evt) = rx.try_recv() else {
                break;
            };
            if evt.channel == TABS_CHANGED_EVENT {
                saw_tabs = true;
                assert_eq!((&*evt.payload)["origin"], "server");
            }
            if evt.channel == FOLDER_CHANGED_EVENT {
                assert_eq!((&*evt.payload)["kind"], "close");
                assert_eq!((&*evt.payload)["folder_id"], folder_id);
                assert_eq!((&*evt.payload)["cause"], "user_remove");
                saw_user_remove = true;
            }
        }
        assert!(
            saw_tabs,
            "UserRemove must cascade tab deletion + emit tabs://changed"
        );
        assert!(
            saw_user_remove,
            "UserRemove must emit Close{{UserRemove}} for non-empty folder"
        );

        let tabs_after = crate::commands::conversations::list_opened_tabs_core(&db.conn)
            .await
            .expect("list tabs after");
        assert!(
            tabs_after.items.is_empty(),
            "UserRemove must delete folder tabs"
        );

        assert!(
            !crate::office_watch::is_known_watch_port(port),
            "UserRemove must stop office watches under the folder root"
        );

        let after_row = folder_entity::Entity::find_by_id(folder_id)
            .one(&db.conn)
            .await
            .expect("query")
            .expect("folder row");
        assert!(!after_row.is_open);
        assert!(
            after_row.deleted_at.is_none(),
            "UserRemove closes membership only; history soft-delete is a separate path"
        );
        // Live conversation row still present (not cascaded away).
        assert_eq!(
            fs::count_live_conversations_for_folder(&db.conn, folder_id)
                .await
                .expect("count"),
            1,
            "UserRemove must not soft-delete conversations"
        );

        assert!(
            marker.is_file(),
            "UserRemove must not remove on-disk files under the folder"
        );
        // `_watch_guard` drops here (no-op if production path already reaped).
    }

    /// Create `rel` (relative to `root`) as a file, making parent dirs.
    fn write_file(root: &std::path::Path, rel: &str, contents: &str) {
        let full = root.join(rel);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("create parent dirs");
        }
        std::fs::write(full, contents).expect("write file");
    }

    #[tokio::test]
    async fn list_workspace_files_includes_deep_and_prunes_ignored() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();

        // A file nested 12 levels deep — beyond the old hardcoded depth-10 cap
        // this command replaces. It must still be discovered (the core fix).
        let deep_rel = "a/b/c/d/e/f/g/h/i/j/k/deep.txt";
        write_file(root, deep_rel, "deep");

        // Gitignore rules must be honored even without a real git repo
        // (`require_git(false)`), pruning ignored trees during the walk.
        write_file(root, ".gitignore", "node_modules/\nignored.txt\n");
        write_file(root, "node_modules/pkg/index.js", "junk");
        write_file(root, "ignored.txt", "junk");

        // The hardcoded ignores (mirroring FILE_TREE_IGNORED_DIRS) must be pruned.
        write_file(root, ".git/config", "[core]");
        write_file(root, "src/.DS_Store", "junk");

        // A normal file that must survive.
        write_file(root, "src/main.rs", "fn main() {}");

        let entries = list_workspace_files(root.to_string_lossy().to_string())
            .await
            .expect("list_workspace_files");
        let paths: std::collections::HashSet<&str> =
            entries.iter().map(|e| e.path.as_str()).collect();

        // Deep and normal files are reachable.
        assert!(
            paths.contains(deep_rel),
            "deep file must be listed, got {paths:?}"
        );
        assert!(paths.contains("src/main.rs"), "normal file must be listed");

        // Gitignored entries are pruned during traversal.
        assert!(
            !paths.iter().any(|p| p.starts_with("node_modules")),
            "gitignored node_modules must be pruned, got {paths:?}"
        );
        assert!(
            !paths.contains("ignored.txt"),
            "gitignored file must be pruned"
        );

        // Hardcoded ignores are pruned.
        // Precisely the `.git` dir / its contents — not `.gitignore`, which is
        // intentionally listed.
        assert!(
            !paths.iter().any(|p| *p == ".git" || p.starts_with(".git/")),
            ".git dir must be pruned, got {paths:?}"
        );
        assert!(
            !paths.iter().any(|p| p.ends_with(".DS_Store")),
            ".DS_Store must be pruned"
        );

        // Intermediate directory entries are emitted alongside files — the
        // `@`-mention picker relies on directories being present.
        assert!(
            entries
                .iter()
                .any(|e| e.path == "a" && matches!(e.kind, WorkspaceEntryKind::Dir)),
            "directory entries must be present"
        );
    }

    #[tokio::test]
    async fn list_workspace_files_honors_rgignore() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        write_file(root, ".rgignore", "rg-only/\nrg-only.txt\n");
        write_file(root, "rg-only/nested.txt", "ignored");
        write_file(root, "rg-only.txt", "ignored");
        write_file(root, "kept.txt", "kept");

        let entries = list_workspace_files(root.to_string_lossy().to_string())
            .await
            .expect("list_workspace_files");
        let paths: std::collections::HashSet<&str> =
            entries.iter().map(|entry| entry.path.as_str()).collect();

        assert!(
            paths.contains("kept.txt"),
            "normal files must remain visible"
        );
        assert!(
            !paths.iter().any(|path| path.starts_with("rg-only")),
            ".rgignore directory pattern must prune its subtree: {paths:?}"
        );
        assert!(
            !paths.contains("rg-only.txt"),
            ".rgignore file pattern must hide matching files: {paths:?}"
        );
    }

    #[test]
    fn collect_workspace_file_entries_rejects_result_sets_over_limit() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        write_file(root, "first.txt", "first");
        write_file(root, "second.txt", "second");

        assert!(
            collect_workspace_file_entries(root, 1).is_err(),
            "a bounded listing must reject a result set that exceeds its limit"
        );
    }

    /// Run a git command in `dir`, supplying identity via env so the test does
    /// not depend on (or mutate) the developer's global git config.
    fn git_run(dir: &std::path::Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    #[tokio::test]
    async fn resolve_git_head_reports_branch_name() {
        let dir = tempfile::tempdir().expect("tempdir");
        git_run(dir.path(), &["init", "-q"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "c1"]);
        git_run(dir.path(), &["checkout", "-q", "-b", "feature"]);

        let path = dir.path().to_str().unwrap();
        let info = resolve_git_head(path).await.expect("resolve");
        assert!(info.is_repo);
        assert_eq!(info.branch.as_deref(), Some("feature"));
        assert!(!info.detached);
        assert_eq!(info.short_sha, None);
        assert!(info.head_sha.as_deref().is_some_and(|s| s.len() >= 40));
        assert!(info.canonical_repo.is_some());
        assert!(info
            .reference_source_epoch
            .as_deref()
            .is_some_and(|e| e.starts_with("v1:")));
    }

    #[tokio::test]
    async fn resolve_git_head_detects_detached_head() {
        let dir = tempfile::tempdir().expect("tempdir");
        git_run(dir.path(), &["init", "-q"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "c1"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "c2"]);
        git_run(dir.path(), &["checkout", "-q", "HEAD~1"]);

        let info = resolve_git_head(dir.path().to_str().unwrap())
            .await
            .expect("resolve");
        assert!(info.is_repo, "detached HEAD is still a repo");
        assert!(info.detached, "must be flagged detached");
        assert_eq!(info.branch, None, "no branch when detached");
        assert!(
            info.short_sha.as_deref().is_some_and(|s| !s.is_empty()),
            "detached HEAD should expose a short sha, got {:?}",
            info.short_sha
        );
        assert!(info.head_sha.as_deref().is_some_and(|s| s.len() >= 40));
        assert!(info.canonical_repo.is_some());
        assert!(info.reference_source_epoch.is_some());
    }

    #[tokio::test]
    async fn resolve_git_head_handles_non_repo() {
        let dir = tempfile::tempdir().expect("tempdir");
        let info = resolve_git_head(dir.path().to_str().unwrap())
            .await
            .expect("resolve");
        assert_eq!(
            info,
            GitHeadInfo {
                is_repo: false,
                branch: None,
                detached: false,
                short_sha: None,
                canonical_repo: None,
                head_sha: None,
                reference_source_epoch: None,
            }
        );
    }

    #[tokio::test]
    async fn resolve_git_head_handles_unborn_branch() {
        let dir = tempfile::tempdir().expect("tempdir");
        git_run(dir.path(), &["init", "-q"]);

        let info = resolve_git_head(dir.path().to_str().unwrap())
            .await
            .expect("resolve");
        assert!(info.is_repo, "freshly-initialized repo is a repo");
        assert!(!info.detached, "unborn branch is not detached");
        assert!(
            info.branch.is_some(),
            "unborn branch should resolve a name, got {:?}",
            info.branch
        );
        assert_eq!(info.head_sha, None);
        assert!(info.canonical_repo.is_some());
        assert!(info
            .reference_source_epoch
            .as_deref()
            .is_some_and(|e| e.starts_with("v1:")));
        // First commit must change both head_sha and epoch.
        let epoch_before = info.reference_source_epoch.clone();
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "c1"]);
        let after = resolve_git_head(dir.path().to_str().unwrap())
            .await
            .expect("resolve after commit");
        assert!(after.head_sha.is_some());
        assert_ne!(after.reference_source_epoch, epoch_before);
    }

    /// Like `git_run` but returns the command's trimmed stdout (e.g. a resolved
    /// commit hash), with the same isolated identity/config env.
    fn git_capture(dir: &std::path::Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git")
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("spawn git");
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    /// What the hook `refusing_hook` installs writes to stderr as it refuses.
    const HOOK_REFUSAL: &str = "refused by the test pre-commit hook";

    /// Point the repository at a pre-commit hook that runs `script` and then
    /// refuses the commit, whatever hooks path the user's own config names:
    /// the repository's setting wins.
    fn refusing_hook(root: &std::path::Path, script: &str) {
        let hooks = root.join(".test-hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("pre-commit");
        std::fs::write(
            &hook,
            format!("#!/bin/sh\n{script}\necho '{HOOK_REFUSAL}' >&2\nexit 1\n"),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        git_run(root, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    }

    /// Commit `files` as the app does and return git's stderr from the
    /// refusal. `git_commit_core` runs git with this process's environment,
    /// not `git_run`'s, and git looks for an author before it runs pre-commit:
    /// without one in the repository's own config, a machine that has none
    /// configured (a CI runner) would refuse every commit before the hook ran.
    async fn refused_commit(path: &std::path::Path, files: &[&str]) -> String {
        git_run(path, &["config", "user.name", "t"]);
        git_run(path, &["config", "user.email", "t@example.com"]);
        let db = fresh_in_memory_db().await;
        let files: Vec<String> = files.iter().map(|f| f.to_string()).collect();
        match git_commit_core(
            &EventEmitter::Noop,
            None,
            &db.conn,
            path.to_str().unwrap(),
            "feat: refused",
            &files,
        )
        .await
        {
            Ok(_) => panic!("the commit went through"),
            Err(err) => err.detail.unwrap_or(err.message),
        }
    }

    /// A commit refused after its `git add` gives back the files that add
    /// brought into the index, so a later commit with another pick can't take
    /// them. What the index held before stays; so does a new file restaged
    /// (here by the hook) or edited since, whose staged content would be lost.
    #[tokio::test]
    async fn a_refused_commit_gives_back_the_new_files_it_staged() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        git_run(root, &["init", "-q", "-b", "main"]);
        std::fs::write(root.join("tracked.txt"), "one\n").unwrap();
        git_run(root, &["add", "tracked.txt"]);
        git_run(root, &["commit", "-q", "-m", "base"]);
        std::fs::write(root.join("tracked.txt"), "one\ntwo\n").unwrap();
        for file in ["picked.txt", "restaged.txt", "edited.txt", "staged.txt"] {
            std::fs::write(root.join(file), "new\n").unwrap();
        }
        git_run(root, &["add", "staged.txt"]);
        refusing_hook(
            root,
            "echo changed > restaged.txt && git add restaged.txt\necho changed > edited.txt",
        );

        let files = [
            "edited.txt",
            "picked.txt",
            "restaged.txt",
            "staged.txt",
            "tracked.txt",
        ];
        let refusal = refused_commit(root, &files).await;
        assert!(refusal.contains(HOOK_REFUSAL), "{refusal}");

        let status = git_capture(root, &["status", "--porcelain=v1", "-uall"]);
        let lines: Vec<&str> = status.lines().collect();
        assert!(lines.contains(&"?? picked.txt"), "{status}");
        assert!(lines.contains(&"A  restaged.txt"), "{status}");
        assert!(lines.contains(&"AM edited.txt"), "{status}");
        assert!(lines.contains(&"A  staged.txt"), "{status}");
        // A tracked file is never taken out of the index, only re-staged.
        assert!(lines.contains(&"M  tracked.txt"), "{status}");
    }

    /// A file another process committed between the refusal and the clean-up
    /// stays as committed: what goes back is HEAD's, never a deletion.
    #[tokio::test]
    async fn giving_back_a_file_committed_meanwhile_leaves_it_committed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        git_run(root, &["init", "-q", "-b", "main"]);
        git_run(root, &["commit", "-q", "--allow-empty", "-m", "base"]);
        std::fs::write(root.join("f.txt"), "x\n").unwrap();
        git_run(root, &["add", "f.txt"]);
        let path = root.to_str().unwrap();
        let added = index_entries(path, &[to_git_literal_pathspec("f.txt")])
            .await
            .expect("index entries");
        git_run(root, &["commit", "-q", "-m", "another process"]);

        unstage_added_files(path, &added).await;
        assert_eq!(
            git_capture(root, &["status", "--porcelain=v1", "-uall"]),
            ""
        );
    }

    /// Below the repository root, what goes back is what the add actually
    /// staged: its pathspecs resolve against the folder, the index's paths
    /// against the root.
    #[tokio::test]
    async fn a_refused_commit_below_the_root_gives_back_what_its_add_staged() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        git_run(root, &["init", "-q", "-b", "main"]);
        git_run(root, &["commit", "-q", "--allow-empty", "-m", "base"]);
        let folder = root.join("pkg");
        std::fs::create_dir_all(folder.join("src")).unwrap();
        std::fs::write(folder.join("src/new.txt"), "new\n").unwrap();
        refusing_hook(root, ":");

        let refusal = refused_commit(&folder, &["src/new.txt"]).await;
        assert!(refusal.contains(HOOK_REFUSAL), "{refusal}");
        let status = git_capture(root, &["status", "--porcelain=v1", "-uall"]);
        assert!(
            status.lines().any(|l| l == "?? pkg/src/new.txt"),
            "{status}"
        );
    }

    // All-branches push status: with no remote-tracking refs every listed commit
    // is a definite "not pushed" (never the old unknown/None), and the classified
    // set walks the same `--all` universe as the log so a tag-only commit shown in
    // the log is covered too (a `--branches`-only walk would miss it → wrongly
    // "pushed").
    #[tokio::test]
    async fn git_log_all_branches_no_remote_marks_every_commit_not_pushed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c1"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c2"]);
        // A tag-only commit: create c3, tag it, then move the branch back so c3 is
        // reachable only via refs/tags — shown by `git log --all` but absent from
        // `--branches`.
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c3"]);
        let c3 = git_capture(p, &["rev-parse", "HEAD"]);
        git_run(p, &["tag", "v1"]);
        git_run(p, &["reset", "-q", "--hard", "HEAD~1"]);

        let result = git_log(
            p.to_string_lossy().to_string(),
            None,        // limit
            None,        // branch
            None,        // remote
            None,        // skip
            None,        // author
            Some(true),  // all_branches
            Some(false), // with_files
        )
        .await
        .expect("git_log");

        assert!(
            result.entries.iter().any(|e| e.full_hash == c3),
            "tag-only commit must be listed (proves the --all universe is walked)"
        );
        for e in &result.entries {
            assert_eq!(
                e.pushed,
                Some(false),
                "commit {} must read not-pushed, got {:?}",
                e.hash,
                e.pushed
            );
        }
        assert!(!result.has_upstream, "no remotes → has_upstream=false");
    }

    // A commit reachable from a remote-tracking ref reads "pushed"; commits ahead
    // of it read "not pushed". The remote-tracking ref is faked with update-ref so
    // the test needs no network.
    #[tokio::test]
    async fn git_log_all_branches_marks_remote_reachable_commits_pushed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c1"]);
        let c1 = git_capture(p, &["rev-parse", "HEAD"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c2"]);
        let c2 = git_capture(p, &["rev-parse", "HEAD"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c3"]);
        let c3 = git_capture(p, &["rev-parse", "HEAD"]);
        // "Pushed up to c2" without a network: point a remote-tracking ref at c2.
        git_run(p, &["update-ref", "refs/remotes/origin/main", &c2]);

        let result = git_log(
            p.to_string_lossy().to_string(),
            None,
            None,
            None,
            None,
            None,
            Some(true),
            Some(false),
        )
        .await
        .expect("git_log");

        let pushed_of = |hash: &str| {
            result
                .entries
                .iter()
                .find(|e| e.full_hash == hash)
                .unwrap_or_else(|| panic!("commit {hash} missing from log"))
                .pushed
        };
        assert_eq!(pushed_of(&c1), Some(true), "c1 is on the remote → pushed");
        assert_eq!(pushed_of(&c2), Some(true), "c2 is the remote tip → pushed");
        assert_eq!(
            pushed_of(&c3),
            Some(false),
            "c3 is ahead of the remote → not pushed"
        );
        assert!(result.has_upstream, "a remote-tracking ref → has_upstream");
    }

    // An author-filtered match that sits past the status rev-list's `-{limit}`
    // window in unfiltered history must still be classified: the status walk
    // applies the same `--author` filter as the log, so the sparse match stays
    // inside the window. An unfiltered walk would drop it and mislabel it
    // "pushed".
    #[tokio::test]
    async fn git_log_all_branches_author_match_past_window_stays_not_pushed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q"]);
        git_run(
            p,
            &[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "a1",
                "--author=Alice <alice@example.com>",
            ],
        );
        let alice = git_capture(p, &["rev-parse", "HEAD"]);
        // Six Bob commits push Alice (the root) to rank 7, past a `-5` window.
        for i in 0..6 {
            let msg = format!("b{i}");
            git_run(
                p,
                &[
                    "commit",
                    "-q",
                    "--allow-empty",
                    "-m",
                    &msg,
                    "--author=Bob <bob@example.com>",
                ],
            );
        }

        let result = git_log(
            p.to_string_lossy().to_string(),
            Some(5), // limit → status window is `-5`
            None,
            None,
            None,
            Some("Alice".to_string()), // author filter
            Some(true),
            Some(false),
        )
        .await
        .expect("git_log");

        assert_eq!(result.entries.len(), 1, "only the one Alice commit matches");
        let e = &result.entries[0];
        assert_eq!(e.full_hash, alice);
        assert_eq!(
            e.pushed,
            Some(false),
            "author-filtered match past the unfiltered window must read not-pushed"
        );
    }

    // The git-log tab's dynamic "current branch" filter sends the literal `HEAD`
    // rev. Push status must resolve it to the CHECKED-OUT branch, i.e. read the
    // same as selecting that branch by name. Taken literally it would look up
    // `refs/remotes/origin/HEAD` — the remote's default branch — and mislabel a
    // feature branch's already-pushed commits "not pushed" whenever the branch
    // has no upstream configured.
    #[tokio::test]
    async fn git_log_head_rev_scores_push_status_against_the_checked_out_branch() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q", "-b", "main"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "base"]);
        let base = git_capture(p, &["rev-parse", "HEAD"]);
        // A cloned repo's remote HEAD (origin/main) plus a feature branch that is
        // fully pushed to origin/feature but has NO upstream configured — the
        // combination that made the literal-HEAD comparison wrong. Remote-tracking
        // refs are faked with update-ref so the test needs no network.
        git_run(p, &["update-ref", "refs/remotes/origin/main", &base]);
        git_run(
            p,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );
        git_run(p, &["checkout", "-q", "-b", "feature"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "f1"]);
        let f1 = git_capture(p, &["rev-parse", "HEAD"]);
        git_run(p, &["update-ref", "refs/remotes/origin/feature", &f1]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "f2"]);
        let f2 = git_capture(p, &["rev-parse", "HEAD"]);

        let by_head = git_log(
            p.to_string_lossy().to_string(),
            None,
            Some("HEAD".to_string()), // the dynamic current-branch filter
            None,
            None,
            None,
            Some(false),
            Some(false),
        )
        .await
        .expect("git_log HEAD");

        let pushed_of = |result: &GitLogResult, hash: &str| {
            result
                .entries
                .iter()
                .find(|e| e.full_hash == hash)
                .unwrap_or_else(|| panic!("commit {hash} missing from log"))
                .pushed
        };
        assert_eq!(
            pushed_of(&by_head, &f1),
            Some(true),
            "f1 is on origin/feature → pushed (not scored against origin/HEAD)"
        );
        assert_eq!(
            pushed_of(&by_head, &f2),
            Some(false),
            "f2 is ahead of origin/feature → not pushed"
        );

        // …and it agrees with selecting the same branch by name.
        let by_name = git_log(
            p.to_string_lossy().to_string(),
            None,
            Some("feature".to_string()),
            None,
            None,
            None,
            Some(false),
            Some(false),
        )
        .await
        .expect("git_log feature");
        assert_eq!(
            by_head
                .entries
                .iter()
                .map(|e| (e.full_hash.clone(), e.pushed))
                .collect::<Vec<_>>(),
            by_name
                .entries
                .iter()
                .map(|e| (e.full_hash.clone(), e.pushed))
                .collect::<Vec<_>>(),
            "the HEAD rev must read exactly like the branch it points at"
        );
    }

    // A detached HEAD has no branch, so push status is genuinely unknown — the
    // literal `HEAD` rev must not fall back to comparing against the remote's
    // default branch (which would report a definite, wrong badge).
    #[tokio::test]
    async fn git_log_head_rev_reports_unknown_push_status_when_detached() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q", "-b", "main"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c1"]);
        let c1 = git_capture(p, &["rev-parse", "HEAD"]);
        git_run(p, &["update-ref", "refs/remotes/origin/main", &c1]);
        git_run(
            p,
            &[
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main",
            ],
        );
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c2"]);
        git_run(p, &["checkout", "-q", "--detach"]);

        let result = git_log(
            p.to_string_lossy().to_string(),
            None,
            Some("HEAD".to_string()),
            None,
            None,
            None,
            Some(false),
            Some(false),
        )
        .await
        .expect("git_log HEAD detached");

        assert!(
            !result.entries.is_empty(),
            "a detached HEAD still logs its history"
        );
        for e in &result.entries {
            assert_eq!(
                e.pushed, None,
                "commit {} must read unknown while detached, got {:?}",
                e.hash, e.pushed
            );
        }
    }

    /// A 1x1 transparent PNG: real binary bytes (NUL inside the IHDR length),
    /// so it exercises the path `git_show_file` refuses.
    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    #[tokio::test]
    async fn git_show_file_base64_returns_committed_binary_bytes() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q", "-b", "main"]);
        std::fs::write(p.join("logo.png"), TINY_PNG).expect("write png");
        git_run(p, &["add", "logo.png"]);
        git_run(p, &["commit", "-q", "-m", "add logo"]);
        // Working tree diverges from HEAD; the command must read the ref, not
        // the file on disk.
        std::fs::write(p.join("logo.png"), b"not a png").expect("overwrite png");

        let blob = git_show_file_base64(
            p.to_string_lossy().to_string(),
            "logo.png".to_string(),
            None,
            None,
        )
        .await
        .expect("show blob");

        assert!(blob.exists, "committed file must exist at HEAD");
        assert!(!blob.too_large);
        assert_eq!(blob.byte_size, TINY_PNG.len() as u64);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&blob.data)
                .expect("decode base64"),
            TINY_PNG,
            "bytes must round-trip unmodified"
        );
    }

    #[tokio::test]
    async fn git_show_file_base64_reports_missing_path_without_erroring() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q", "-b", "main"]);
        git_run(p, &["commit", "-q", "--allow-empty", "-m", "c1"]);

        let blob = git_show_file_base64(
            p.to_string_lossy().to_string(),
            "added-later.png".to_string(),
            None,
            None,
        )
        .await
        .expect("missing path is not an error");

        assert!(!blob.exists, "an added file has no original side");
        assert!(
            !blob.ref_missing,
            "HEAD resolved fine — it is the path that is not there"
        );
        assert!(blob.data.is_empty());
        assert_eq!(blob.byte_size, 0);
    }

    #[tokio::test]
    async fn git_show_file_base64_separates_a_missing_ref_from_a_missing_path() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q", "-b", "main"]);
        std::fs::write(p.join("logo.png"), TINY_PNG).expect("write png");
        git_run(p, &["add", "logo.png"]);
        git_run(p, &["commit", "-q", "-m", "add logo"]);

        // A revision that does not resolve is not evidence that the file was
        // added — the caller must be able to tell the two apart.
        let gone = git_show_file_base64(
            p.to_string_lossy().to_string(),
            "logo.png".to_string(),
            Some("deleted-branch".to_string()),
            None,
        )
        .await
        .expect("unresolvable ref is reported, not raised");

        assert!(!gone.exists);
        assert!(gone.ref_missing, "the revision is what went missing");

        // The parent of the root commit: also unresolvable, and this is exactly
        // the case where "nothing came before" is the truthful reading.
        let root = git_capture(p, &["rev-parse", "HEAD"]);
        let before_root = git_show_file_base64(
            p.to_string_lossy().to_string(),
            "logo.png".to_string(),
            Some(format!("{}~1", root.trim())),
            None,
        )
        .await
        .expect("root commit has no parent");

        assert!(!before_root.exists);
        assert!(before_root.ref_missing);
    }

    #[tokio::test]
    async fn git_show_file_base64_flags_a_shallow_boundary_parent_as_missing() {
        // A shallow clone's oldest commit keeps its `parent` header, but the
        // graft hides that object: `rev-parse` cannot resolve it and
        // `rev-list --parents` reports none. git's own diff reads such a commit
        // as all-additions, and the commit-diff callers follow it by opting
        // into `missingRefIsAbsent`; the command's job is only to report
        // truthfully that the revision did not resolve.
        let dir = tempfile::tempdir().expect("tempdir");
        let origin = dir.path().join("origin");
        std::fs::create_dir(&origin).expect("mkdir origin");
        git_run(&origin, &["init", "-q", "-b", "main"]);
        std::fs::write(origin.join("logo.png"), TINY_PNG).expect("write png");
        git_run(&origin, &["add", "logo.png"]);
        git_run(&origin, &["commit", "-q", "-m", "c1"]);
        std::fs::write(origin.join("logo.png"), b"changed").expect("rewrite png");
        git_run(&origin, &["add", "logo.png"]);
        git_run(&origin, &["commit", "-q", "-m", "c2"]);

        let shallow = dir.path().join("shallow");
        git_run(
            dir.path(),
            &[
                "clone",
                "-q",
                "--depth",
                "1",
                &format!("file://{}", origin.to_string_lossy()),
                &shallow.to_string_lossy(),
            ],
        );

        let head = git_capture(&shallow, &["rev-parse", "HEAD"]);
        let blob = git_show_file_base64(
            shallow.to_string_lossy().to_string(),
            "logo.png".to_string(),
            Some(format!("{}~1", head.trim())),
            None,
        )
        .await
        .expect("a truncated history is reported, not raised");

        assert!(!blob.exists);
        assert!(
            blob.ref_missing,
            "the parent revision is unreachable in a shallow clone"
        );
    }

    #[tokio::test]
    async fn git_show_file_base64_skips_bytes_over_the_cap() {
        let dir = tempfile::tempdir().expect("tempdir");
        let p = dir.path();
        git_run(p, &["init", "-q", "-b", "main"]);
        std::fs::write(p.join("big.png"), vec![0u8; 8_000]).expect("write big");
        git_run(p, &["add", "big.png"]);
        git_run(p, &["commit", "-q", "-m", "add big"]);

        // 4_096 is the floor the clamp allows, and the blob is comfortably over it.
        let blob = git_show_file_base64(
            p.to_string_lossy().to_string(),
            "big.png".to_string(),
            None,
            Some(4_096),
        )
        .await
        .expect("show blob");

        assert!(blob.exists, "the blob is there, we just refused to load it");
        assert!(blob.too_large);
        assert!(blob.data.is_empty(), "no bytes when over the cap");
        assert_eq!(blob.byte_size, 8_000, "size is reported anyway");
    }

    #[tokio::test]
    async fn add_folder_to_history_core_derives_name_from_path() {
        let db = fresh_in_memory_db().await;
        let entry = add_folder_to_history_core(&db, "/tmp/codeg-test-project".into())
            .await
            .expect("add folder");
        assert_eq!(entry.name, "codeg-test-project");
        assert_eq!(entry.path, "/tmp/codeg-test-project");
    }

    #[tokio::test]
    async fn add_folder_to_history_core_upserts_on_duplicate_path() {
        let db = fresh_in_memory_db().await;
        let path = "/tmp/codeg-dup-test".to_string();
        let first = add_folder_to_history_core(&db, path.clone())
            .await
            .expect("add 1st");
        let second = add_folder_to_history_core(&db, path.clone())
            .await
            .expect("add 2nd");
        assert_eq!(first.id, second.id, "duplicate path must reuse id");

        let history = load_folder_history_core(&db).await.expect("history");
        assert_eq!(
            history.iter().filter(|f| f.path == path).count(),
            1,
            "no duplicate rows for same path"
        );
    }

    #[tokio::test]
    async fn remove_folder_from_history_core_soft_deletes() {
        let db = fresh_in_memory_db().await;
        let path = "/tmp/codeg-remove-test".to_string();
        add_folder_to_history_core(&db, path.clone())
            .await
            .expect("add");
        remove_folder_from_history_core(&db, path.clone())
            .await
            .expect("remove");
        let history = load_folder_history_core(&db).await.expect("history");
        assert!(
            history.iter().all(|f| f.path != path),
            "soft-deleted folder must not appear in list"
        );
    }

    #[tokio::test]
    async fn open_folder_by_id_core_errors_when_missing() {
        let db = fresh_in_memory_db().await;
        let err = open_folder_by_id_core(&db, 99_999)
            .await
            .expect_err("missing id should error");
        // Either the not_found wrapper (when set_folder_open returns Ok(()) on no-op)
        // or the underlying DbError propagates — both are acceptable for "missing".
        let msg = format!("{err:?}");
        assert!(
            msg.to_lowercase().contains("not found") || msg.to_lowercase().contains("99999"),
            "expected not-found-ish error, got: {msg}"
        );
    }

    /// A delegated child's `working_dir` is whatever the agent picked — a PR
    /// checkout under /tmp, a throwaway worktree. It needs a folder row (the
    /// conversation's `folder_id`, and the cwd a resume reads back), but it must
    /// not become a project in the user's sidebar. Both cwd lookups ignore
    /// `is_open`, so a closed row serves the delegation fully.
    #[tokio::test]
    async fn registration_only_creates_a_closed_row() {
        let db = fresh_in_memory_db().await;
        let entry = folder_service::ensure_folder(
            &db.conn,
            "/tmp/codeg-pr666",
            EnsureFolderMode::RegistrationOnly,
        )
        .await
        .expect("ensure folder");

        let open = list_open_folder_details_core(&db).await.expect("open list");
        assert!(
            !open.iter().any(|f| f.id == entry.id),
            "an agent's scratch cwd must not land in the workspace folder list"
        );

        // ...but it is still fully resolvable, which is all the delegation needs.
        assert!(
            folder_service::get_folder_by_id(&db.conn, entry.id)
                .await
                .expect("by id")
                .is_some(),
            "resume resolves the child's cwd through get_folder_by_id"
        );
        let all = list_all_folder_details_core(&db).await.expect("all list");
        assert!(all.iter().any(|f| f.id == entry.id));
    }

    /// Two callers making the row of one new path at once — the runs of a
    /// `codeg-cli -a x -a y` in a new workspace, delegations into a new cwd —
    /// both get it: the one that lost the insert reads the winner's.
    #[tokio::test]
    async fn ensure_folder_for_path_made_twice_at_once_is_one_row() {
        let db = fresh_in_memory_db().await;
        let path = "/tmp/codeg-ensure-race";
        let (a, b) = tokio::join!(
            folder_service::ensure_folder_for_path(&db.conn, path),
            folder_service::ensure_folder_for_path(&db.conn, path),
        );
        let (a, b) = (a.expect("first"), b.expect("second"));
        assert_eq!(a.id, b.id);
        let all = list_all_folder_details_core(&db).await.expect("all list");
        assert_eq!(all.iter().filter(|f| f.path == path).count(), 1);
    }

    /// The overwhelmingly common case: the child runs in the same folder as its
    /// parent. That folder is already open and must stay exactly as it was —
    /// including `last_opened_at`, which orders the folder history and has no
    /// business being bumped by a background delegation.
    #[tokio::test]
    async fn registration_only_leaves_an_open_folder_untouched() {
        let db = fresh_in_memory_db().await;
        let opened = open_folder_core(&db, "/tmp/codeg-ensure-open".into())
            .await
            .expect("open folder");

        let entry = folder_service::ensure_folder(
            &db.conn,
            "/tmp/codeg-ensure-open",
            EnsureFolderMode::RegistrationOnly,
        )
        .await
        .expect("ensure folder");

        assert_eq!(entry.id, opened.id, "the existing row is reused");
        assert_eq!(
            entry.last_opened_at, opened.last_opened_at,
            "a background delegation must not reorder the folder history"
        );
        let open = list_open_folder_details_core(&db).await.expect("open list");
        assert!(
            open.iter().any(|f| f.id == opened.id),
            "an already-open folder stays open"
        );
    }

    /// The regression this replaced `add_folder` for: that helper flips
    /// `is_open = true` on an existing row, so delegating into a folder the user
    /// had closed put it back in their sidebar behind their back.
    #[tokio::test]
    async fn registration_only_does_not_reopen_a_closed_folder() {
        let db = fresh_in_memory_db().await;
        let opened = open_folder_core(&db, "/tmp/codeg-ensure-closed".into())
            .await
            .expect("open folder");
        folder_service::set_folder_open(&db.conn, opened.id, false)
            .await
            .expect("close folder");

        folder_service::ensure_folder(
            &db.conn,
            "/tmp/codeg-ensure-closed",
            EnsureFolderMode::RegistrationOnly,
        )
        .await
        .expect("ensure folder");

        let open = list_open_folder_details_core(&db).await.expect("open list");
        assert!(
            !open.iter().any(|f| f.id == opened.id),
            "a folder the user closed stays closed"
        );
    }

    /// `deleted_at` is the one field that must be cleared: both cwd lookups
    /// filter on it, so leaving a soft-deleted row deleted would break the very
    /// resume the row is created for. Reviving it must still not open it.
    #[tokio::test]
    async fn registration_only_revives_a_soft_deleted_row_but_leaves_it_closed() {
        let db = fresh_in_memory_db().await;
        let opened = open_folder_core(&db, "/tmp/codeg-ensure-deleted".into())
            .await
            .expect("open folder");
        remove_folder_from_history_core(&db, "/tmp/codeg-ensure-deleted".into())
            .await
            .expect("soft delete");
        assert!(
            folder_service::get_folder_by_id(&db.conn, opened.id)
                .await
                .expect("by id")
                .is_none(),
            "precondition: a soft-deleted row is invisible to cwd resolution"
        );

        let entry = folder_service::ensure_folder(
            &db.conn,
            "/tmp/codeg-ensure-deleted",
            EnsureFolderMode::RegistrationOnly,
        )
        .await
        .expect("ensure folder");

        assert_eq!(
            entry.id, opened.id,
            "the same row is revived, not a new one"
        );
        assert!(
            folder_service::get_folder_by_id(&db.conn, opened.id)
                .await
                .expect("by id")
                .is_some(),
            "cwd resolution works again"
        );
        let open = list_open_folder_details_core(&db).await.expect("open list");
        assert!(
            !open.iter().any(|f| f.id == opened.id),
            "reviving the row must not put it back in the sidebar"
        );
    }

    #[tokio::test]
    async fn open_worktree_folder_core_records_parent_as_root() {
        let db = fresh_in_memory_db().await;
        let root = open_folder_core(&db, "/tmp/codeg-wt-root".into())
            .await
            .expect("open root");
        assert_eq!(root.parent_id, None, "root folder has no parent");

        let wt = open_worktree_folder_core(&db, "/tmp/codeg-wt-a".into(), root.id)
            .await
            .expect("open worktree");
        assert_eq!(
            wt.parent_id,
            Some(root.id),
            "worktree records its source root folder"
        );
    }

    #[tokio::test]
    async fn open_worktree_folder_core_flattens_nested_worktrees() {
        let db = fresh_in_memory_db().await;
        let root = open_folder_core(&db, "/tmp/codeg-wt-flat-root".into())
            .await
            .expect("open root");
        let child = open_worktree_folder_core(&db, "/tmp/codeg-wt-flat-1".into(), root.id)
            .await
            .expect("open child worktree");
        // A worktree created *from* the child must still point at the root, not
        // the intermediate child.
        let grandchild = open_worktree_folder_core(&db, "/tmp/codeg-wt-flat-2".into(), child.id)
            .await
            .expect("open grandchild worktree");
        assert_eq!(child.parent_id, Some(root.id));
        assert_eq!(
            grandchild.parent_id,
            Some(root.id),
            "worktree of a worktree flattens to the original root"
        );
    }

    #[tokio::test]
    async fn open_worktree_folder_core_unknown_source_is_root() {
        let db = fresh_in_memory_db().await;
        let wt = open_worktree_folder_core(&db, "/tmp/codeg-wt-orphan".into(), 0)
            .await
            .expect("open worktree with no source");
        assert_eq!(
            wt.parent_id, None,
            "non-positive / unknown source degrades to a top-level folder"
        );
    }

    /// The point of seeding: a worktree's directory name says far less about it
    /// than the branch it holds, so registering one labels it by branch.
    #[tokio::test]
    async fn open_worktree_folder_core_labels_the_folder_with_its_branch() {
        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo).await.expect("root");

        let wt = open_worktree_folder_core(&db, wt_path, root.id)
            .await
            .expect("worktree folder");

        assert_eq!(
            wt.alias.as_deref(),
            Some("wt"),
            "the fresh worktree folder is labeled with its checked-out branch"
        );
    }

    /// Re-registering a worktree is routine — a task retry re-creating its
    /// checkout, an automation re-resolving the same directory — and must never
    /// undo the name the user gave it in the sidebar.
    #[tokio::test]
    async fn open_worktree_folder_core_keeps_a_user_alias_on_re_register() {
        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo).await.expect("root");
        let wt = open_worktree_folder_core(&db, wt_path.clone(), root.id)
            .await
            .expect("worktree folder");
        update_folder_alias_core(&db, wt.id, Some("Payment rewrite".into()))
            .await
            .expect("user renames it");

        let again = open_worktree_folder_core(&db, wt_path, root.id)
            .await
            .expect("re-register the same worktree");

        assert_eq!(again.id, wt.id, "same folder row");
        assert_eq!(
            again.alias.as_deref(),
            Some("Payment rewrite"),
            "the user's name survives re-registration"
        );
    }

    /// The seed is best-effort: a directory git knows nothing about (or that is
    /// gone entirely) still registers, just without a label — the sidebar then
    /// falls back to the directory name as it always did.
    #[tokio::test]
    async fn open_worktree_folder_core_leaves_a_non_repo_unlabeled() {
        let db = fresh_in_memory_db().await;
        let dir = tempfile::tempdir().expect("tempdir");
        let plain = dir
            .path()
            .join("not-a-repo")
            .to_str()
            .expect("utf-8 path")
            .to_string();
        std::fs::create_dir_all(&plain).expect("mkdir");

        let wt = open_worktree_folder_core(&db, plain, 0)
            .await
            .expect("registers anyway");

        assert_eq!(wt.alias, None, "no branch to label it with");
    }

    /// Worktrees registered before seeding existed keep showing their directory
    /// name forever without this — the whole reason the backfill exists.
    #[tokio::test]
    async fn backfill_labels_an_already_registered_worktree() {
        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo).await.expect("root");
        let wt = open_worktree_folder_core(&db, wt_path, root.id)
            .await
            .expect("worktree folder");
        // Back to the pre-seeding state: a worktree folder row with no alias.
        update_folder_alias_core(&db, wt.id, None)
            .await
            .expect("clear the alias");

        let labeled = backfill_worktree_folder_aliases(&test_emitter(), &db).await;

        assert_eq!(labeled, 1);
        assert_eq!(
            get_folder_core(&db, wt.id)
                .await
                .expect("folder")
                .alias
                .as_deref(),
            Some("wt")
        );
        assert_eq!(
            get_folder_core(&db, root.id).await.expect("root").alias,
            None,
            "the root repo is not a worktree and is left alone"
        );
    }

    /// A `folder://changed` Upsert means "insert-or-replace in the OPEN folder
    /// list", so announcing a closed folder would put one the user removed from
    /// the workspace back in their sidebar. Label it anyway — reopening it later
    /// should already read as the branch — but stay silent about it.
    #[tokio::test]
    async fn backfill_labels_a_closed_worktree_without_announcing_it() {
        use crate::web::event_bridge::WebEventBroadcaster;

        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo.clone()).await.expect("root");
        let open_wt = open_worktree_folder_core(&db, wt_path, root.id)
            .await
            .expect("open worktree folder");
        let (_dir2, repo2, wt_path2) = repo_with_worktree();
        let root2 = open_folder_core(&db, repo2).await.expect("second root");
        let closed_wt = open_worktree_folder_core(&db, wt_path2, root2.id)
            .await
            .expect("worktree folder to close");
        // Back to the pre-seeding state for both, then close the second one the
        // way the UI does (the row stays alive, just out of the workspace).
        for id in [open_wt.id, closed_wt.id] {
            update_folder_alias_core(&db, id, None)
                .await
                .expect("clear the alias");
        }
        let broadcaster = std::sync::Arc::new(WebEventBroadcaster::new());
        let emitter = EventEmitter::test_web_only(broadcaster.clone());
        remove_folder_from_workspace_core(&emitter, &db, closed_wt.id)
            .await
            .expect("close the folder");

        // Subscribe only now, so the queue holds just the backfill's events.
        let mut rx = broadcaster.subscribe();
        let labeled = backfill_worktree_folder_aliases(&emitter, &db).await;

        // Both rows get the label…
        assert_eq!(labeled, 2);
        for id in [open_wt.id, closed_wt.id] {
            assert_eq!(
                get_folder_core(&db, id).await.expect("folder").alias,
                Some("wt".to_string()),
                "every worktree row is labeled, open or not"
            );
        }
        // …but only the open one is announced.
        let mut announced = Vec::new();
        while let Ok(evt) = rx.try_recv() {
            if evt.channel == crate::web::event_bridge::FOLDER_CHANGED_EVENT {
                let p = &*evt.payload;
                if p["kind"] == "upsert" {
                    announced.push(p["folder"]["id"].as_i64().unwrap_or(-1) as i32);
                }
            }
        }
        assert_eq!(
            announced,
            vec![open_wt.id],
            "a closed folder must not be broadcast back into the sidebar"
        );
    }

    /// The backfill decides whether to announce a folder by re-reading it, not
    /// from the snapshot its work list was built from — otherwise closing a
    /// folder while the backfill walks (one git call per folder, so the window is
    /// real) still announces it and puts it back in the sidebar. This is that
    /// re-read: the same id that was announceable a moment ago no longer is.
    #[tokio::test]
    async fn a_folder_closed_after_enumeration_is_no_longer_announceable() {
        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo).await.expect("root");
        let wt = open_worktree_folder_core(&db, wt_path, root.id)
            .await
            .expect("worktree folder");

        // Enumeration-time reading: open, so this row would be announced.
        assert!(folder_service::get_open_folder_by_id(&db.conn, wt.id)
            .await
            .expect("query")
            .is_some());

        // The user closes it mid-walk.
        remove_folder_from_workspace_core(&test_emitter(), &db, wt.id)
            .await
            .expect("close the folder");

        assert!(
            folder_service::get_open_folder_by_id(&db.conn, wt.id)
                .await
                .expect("query")
                .is_none(),
            "a folder closed since enumeration must not be announced"
        );
        // Still a live row the backfill may label — just silently.
        assert!(get_folder_core(&db, wt.id).await.is_ok());
    }

    /// A second launch must be a no-op — both for folders it already labeled and
    /// for ones the user has since named.
    #[tokio::test]
    async fn backfill_skips_folders_that_already_have_a_label() {
        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo).await.expect("root");
        let wt = open_worktree_folder_core(&db, wt_path, root.id)
            .await
            .expect("worktree folder");
        update_folder_alias_core(&db, wt.id, Some("Payment rewrite".into()))
            .await
            .expect("user renames it");

        assert_eq!(
            backfill_worktree_folder_aliases(&test_emitter(), &db).await,
            0
        );
        assert_eq!(
            get_folder_core(&db, wt.id)
                .await
                .expect("folder")
                .alias
                .as_deref(),
            Some("Payment rewrite")
        );
    }

    /// A repo with one commit on `main` plus a linked worktree at `<dir>/wt`
    /// holding branch `wt`. Returns `(tempdir, repo_path, worktree_path)`.
    fn repo_with_worktree() -> (tempfile::TempDir, String, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        git_run(dir.path(), &["init", "-q", "-b", "main"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "base"]);
        let wt_path = dir.path().join("wt");
        let wt_str = wt_path.to_str().expect("utf-8 path").to_string();
        git_run(dir.path(), &["worktree", "add", "-q", "-b", "wt", &wt_str]);
        let repo = dir.path().to_str().expect("utf-8 path").to_string();
        (dir, repo, wt_str)
    }

    fn test_emitter() -> EventEmitter {
        EventEmitter::test_web_only(std::sync::Arc::new(
            crate::web::event_bridge::WebEventBroadcaster::new(),
        ))
    }

    /// Spell a path git printed and one we resolved ourselves the same way
    /// before comparing them. git reports the fully resolved location (on
    /// macOS `/var` is a symlink into `/private/var`) with `/` separators,
    /// while `fs::canonicalize` on Windows hands back the verbatim
    /// `\\?\C:\…` form of what git prints as `C:/…`. Resolve, drop the
    /// verbatim prefix, settle on forward slashes.
    fn comparable_path(path: &str) -> String {
        let resolved = std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path));
        crate::paths::simplify_verbatim_path(&resolved)
            .to_string_lossy()
            .replace('\\', "/")
    }

    /// The bug this command exists for: git flatly refuses to delete a branch a
    /// worktree has checked out, so the branch selector's "delete branch" could
    /// only ever report an error. Removing the checkout first is the fix.
    #[tokio::test]
    async fn remove_worktree_deletes_a_branch_plain_delete_cannot() {
        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();

        let refused = git_delete_branch(repo.clone(), "wt".into(), false)
            .await
            .expect_err("git refuses a branch held by a worktree");
        assert!(
            format!("{refused:?}").contains("used by worktree"),
            "expected git's worktree refusal, got: {refused:?}"
        );

        // Resolve ours the way git resolves its own — while the directory is
        // still there to resolve.
        let canonical_wt = comparable_path(&wt_path);

        let removal = git_remove_worktree_core(
            &test_emitter(),
            &db,
            repo.clone(),
            "wt".into(),
            0,
            true,
            false,
        )
        .await
        .expect("worktree + branch removal");

        assert_eq!(
            removal.worktree_path.as_deref().map(comparable_path),
            Some(canonical_wt),
            "reports the directory it removed"
        );
        assert!(removal.branch_deleted);
        assert!(!Path::new(&wt_path).exists(), "worktree directory is gone");
        let branches = git_list_all_branches(repo).await.expect("branches");
        assert_eq!(branches.local, vec!["main".to_string()]);
        assert!(branches.worktree_branches.is_empty());
    }

    /// The "worktree only" variant frees the checkout but is not a branch
    /// delete: the commits — and the workspace folder you may want to recreate
    /// the worktree under — survive.
    #[tokio::test]
    async fn remove_worktree_without_branch_keeps_branch_and_folder() {
        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo.clone()).await.expect("root");
        let wt_folder = open_worktree_folder_core(&db, wt_path.clone(), root.id)
            .await
            .expect("worktree folder");

        let removal = git_remove_worktree_core(
            &test_emitter(),
            &db,
            repo.clone(),
            "wt".into(),
            root.id,
            false,
            false,
        )
        .await
        .expect("worktree removal");

        assert!(!removal.branch_deleted);
        assert_eq!(removal.folder_id, None);
        assert!(!Path::new(&wt_path).exists());
        let branches = git_list_all_branches(repo).await.expect("branches");
        assert!(
            branches.local.contains(&"wt".to_string()),
            "the branch outlives its worktree"
        );
        assert!(
            folder_service::get_folder_by_id(&db.conn, wt_folder.id)
                .await
                .expect("lookup")
                .is_some(),
            "the workspace folder outlives its worktree"
        );
    }

    /// Deleting everything also drops the workspace folder — and its sessions
    /// have to land somewhere first, or they are orphaned under a folder no
    /// client can fetch.
    #[tokio::test]
    async fn remove_worktree_with_branch_rehomes_sessions_then_drops_the_folder() {
        use crate::db::service::conversation_service;
        use crate::models::agent::AgentType;

        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo.clone()).await.expect("root");
        let wt_folder = open_worktree_folder_core(&db, wt_path.clone(), root.id)
            .await
            .expect("worktree folder");
        let conv =
            conversation_service::create(&db.conn, wt_folder.id, AgentType::ClaudeCode, None, None)
                .await
                .expect("conversation");

        let removal = git_remove_worktree_core(
            &test_emitter(),
            &db,
            repo,
            "wt".into(),
            root.id,
            true,
            false,
        )
        .await
        .expect("worktree + branch removal");

        assert_eq!(removal.folder_id, Some(wt_folder.id));
        assert_eq!(removal.reparented, 1);
        assert!(
            folder_service::get_folder_by_id(&db.conn, wt_folder.id)
                .await
                .expect("lookup")
                .is_none(),
            "the workspace folder goes with the branch"
        );
        let moved = conversation_service::get_by_id(&db.conn, conv.id)
            .await
            .expect("conversation row");
        assert_eq!(moved.folder_id, root.id);
        assert_eq!(
            moved.origin_cwd.as_deref(),
            Some(wt_path.as_str()),
            "the session remembers where it actually ran"
        );
    }

    /// The branch selector's removal runs the same shared convergence as the
    /// task engine, with its own bookkeeping after the folder drop: closed tabs,
    /// the conversations' refetch, the folder drop, then the detached task.
    #[tokio::test]
    async fn remove_worktree_announces_in_order_and_detaches_the_task_last() {
        use crate::db::service::{conversation_service, tab_service};
        use crate::models::agent::AgentType;
        use crate::web::event_bridge::{
            WebEventBroadcaster, CONVERSATIONS_BULK_CHANGED_EVENT, FOLDER_CHANGED_EVENT,
            TABS_CHANGED_EVENT, WORK_TASK_CHANGED_EVENT,
        };

        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo.clone()).await.expect("root");
        let wt_folder = open_worktree_folder_core(&db, wt_path.clone(), root.id)
            .await
            .expect("worktree folder");
        let conv =
            conversation_service::create(&db.conn, wt_folder.id, AgentType::ClaudeCode, None, None)
                .await
                .expect("conversation");
        tab_service::save_all_tabs_cas(
            &db.conn,
            vec![crate::models::OpenedTab {
                id: 0,
                folder_id: wt_folder.id,
                conversation_id: Some(conv.id),
                agent_type: AgentType::ClaudeCode,
                position: 0,
                is_active: true,
                is_pinned: false,
            }],
            0,
        )
        .await
        .expect("tabs");
        seed_task_on_worktree(&db, root.id, wt_folder.id).await;

        let broadcaster = std::sync::Arc::new(WebEventBroadcaster::new());
        let mut rx = broadcaster.subscribe();
        let emitter = EventEmitter::test_web_only(broadcaster.clone());
        let removal =
            git_remove_worktree_core(&emitter, &db, repo, "wt".into(), root.id, true, false)
                .await
                .expect("worktree + branch removal");
        assert_eq!(removal.reparented, 1);

        let channels: Vec<String> = std::iter::from_fn(|| rx.try_recv().ok())
            .map(|ev| ev.channel.to_string())
            .filter(|c| {
                [
                    TABS_CHANGED_EVENT,
                    CONVERSATIONS_BULK_CHANGED_EVENT,
                    FOLDER_CHANGED_EVENT,
                    WORK_TASK_CHANGED_EVENT,
                ]
                .contains(&c.as_str())
            })
            .collect();
        assert_eq!(
            channels,
            vec![
                TABS_CHANGED_EVENT.to_string(),
                CONVERSATIONS_BULK_CHANGED_EVENT.to_string(),
                FOLDER_CHANGED_EVENT.to_string(),
                WORK_TASK_CHANGED_EVENT.to_string(),
            ]
        );
    }

    /// Seed a to-do task that owns `wt_folder_id` as its worktree.
    async fn seed_task_on_worktree(
        db: &AppDatabase,
        project_folder_id: i32,
        wt_folder_id: i32,
    ) -> i32 {
        use crate::db::service::work_task_service;

        let task = work_task_service::create(
            &db.conn,
            crate::models::WorkTaskDraft {
                folder_id: project_folder_id,
                title: "fix login".to_string(),
                config: serde_json::json!({
                    "display_text": "fix login",
                    "prompt_blocks": [{ "type": "text", "text": "fix login" }],
                }),
            },
        )
        .await
        .expect("task");
        work_task_service::attach_worktree(&db.conn, task.id, wt_folder_id, "main", "abc", "wt")
            .await
            .expect("attach worktree");
        task.id
    }

    /// The branch selector cannot tell a to-do task's worktree from any other,
    /// so a task that has settled must not be left advertising a checkout that
    /// is gone — its card would offer a cleanup and a diff that can only fail.
    #[tokio::test]
    async fn remove_worktree_detaches_the_task_that_owned_it() {
        use crate::db::service::work_task_service;

        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo.clone()).await.expect("root");
        let wt_folder = open_worktree_folder_core(&db, wt_path.clone(), root.id)
            .await
            .expect("worktree folder");
        let task_id = seed_task_on_worktree(&db, root.id, wt_folder.id).await;

        git_remove_worktree_core(
            &test_emitter(),
            &db,
            repo,
            "wt".into(),
            root.id,
            true,
            false,
        )
        .await
        .expect("worktree + branch removal");

        let after = work_task_service::get_model(&db.conn, task_id)
            .await
            .expect("task row");
        assert_eq!(after.worktree_folder_id, None);
    }

    /// A task mid-run is working inside that directory right now. `--force`
    /// would happily delete it out from under the live agent, so the refusal
    /// has to come before git is asked — exactly as the task card's own
    /// "remove worktree" refuses these statuses.
    #[tokio::test]
    async fn remove_worktree_refuses_while_a_task_is_running_in_it() {
        use crate::db::entities::work_task::WorkTaskStatus;

        let db = fresh_in_memory_db().await;
        let (_dir, repo, wt_path) = repo_with_worktree();
        let root = open_folder_core(&db, repo.clone()).await.expect("root");
        let wt_folder = open_worktree_folder_core(&db, wt_path.clone(), root.id)
            .await
            .expect("worktree folder");
        let task_id = seed_task_on_worktree(&db, root.id, wt_folder.id).await;
        // Straight to `running` — the real transition chain would need a live
        // engine, and only the status matters here.
        {
            use sea_orm::{ActiveModelTrait, EntityTrait, IntoActiveModel, Set};
            let row = crate::db::entities::work_task::Entity::find_by_id(task_id)
                .one(&db.conn)
                .await
                .expect("query")
                .expect("task row");
            let mut active = row.into_active_model();
            active.status = Set(WorkTaskStatus::Running);
            active.update(&db.conn).await.expect("mark running");
        }

        // Even the destructive variant, which is the one that would succeed.
        let err = git_remove_worktree_core(
            &test_emitter(),
            &db,
            repo.clone(),
            "wt".into(),
            root.id,
            true,
            true,
        )
        .await
        .expect_err("a running task must block the removal");
        assert!(
            format!("{err:?}").contains("still working in this worktree"),
            "expected a busy-task refusal, got: {err:?}"
        );
        assert!(Path::new(&wt_path).exists(), "the working tree survives");
        let branches = git_list_all_branches(repo).await.expect("branches");
        assert!(branches.local.contains(&"wt".to_string()));
    }

    /// Seen from a linked worktree, the repo's own checkout is just another
    /// entry in `worktree_branches` — and the branch selector would offer to
    /// remove it. Naming it separately is what lets the UI leave it alone.
    #[tokio::test]
    async fn list_all_branches_names_the_main_working_tree_branch() {
        let (_dir, repo, wt_path) = repo_with_worktree();

        let from_main = git_list_all_branches(repo).await.expect("from main tree");
        assert_eq!(from_main.worktree_branches, vec!["wt".to_string()]);
        assert_eq!(
            from_main.main_worktree_branch, None,
            "the queried path IS the main tree — it is not one of the others"
        );

        let from_worktree = git_list_all_branches(wt_path)
            .await
            .expect("from linked worktree");
        assert_eq!(from_worktree.worktree_branches, vec!["main".to_string()]);
        assert_eq!(
            from_worktree.main_worktree_branch.as_deref(),
            Some("main"),
            "and from over here it is the one entry that can't be removed"
        );
    }

    /// The main working tree hosts the repo itself — removing it would take the
    /// project with it, so it is refused before git is asked.
    #[tokio::test]
    async fn remove_worktree_refuses_the_main_working_tree() {
        let db = fresh_in_memory_db().await;
        let (_dir, repo, _wt_path) = repo_with_worktree();

        let err = git_remove_worktree_core(
            &test_emitter(),
            &db,
            repo.clone(),
            "main".into(),
            0,
            true,
            false,
        )
        .await
        .expect_err("main working tree must be refused");
        assert!(
            format!("{err:?}").contains("main working tree"),
            "expected a main-working-tree refusal, got: {err:?}"
        );
        let branches = git_list_all_branches(repo).await.expect("branches");
        assert!(branches.local.contains(&"main".to_string()));
    }

    #[test]
    fn parse_worktrees_extracts_path_branch_pairs() {
        // Main tree + a linked worktree + a detached worktree, trailing blank line.
        let stdout = "\
worktree /repo/main
HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch refs/heads/main

worktree /repo/wt-feature
HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
branch refs/heads/feature-x

worktree /repo/wt-detached
HEAD cccccccccccccccccccccccccccccccccccccccc
detached

";
        let entries = parse_worktrees(stdout);
        assert_eq!(
            entries,
            vec![
                ("/repo/main".to_string(), Some("main".to_string())),
                (
                    "/repo/wt-feature".to_string(),
                    Some("feature-x".to_string())
                ),
                ("/repo/wt-detached".to_string(), None),
            ]
        );
    }

    #[test]
    fn parse_worktrees_flushes_trailing_block_without_blank_line() {
        // No terminating blank line on the last block (git omits it at EOF here).
        let stdout = "\
worktree /repo/main
HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch refs/heads/main";
        let entries = parse_worktrees(stdout);
        assert_eq!(
            entries,
            vec![("/repo/main".to_string(), Some("main".to_string()))]
        );
    }

    #[test]
    fn parse_worktrees_handles_empty_and_bare() {
        assert!(parse_worktrees("").is_empty());
        // A bare repo entry carries no branch.
        let entries = parse_worktrees("worktree /repo/bare\nbare\n\n");
        assert_eq!(entries, vec![("/repo/bare".to_string(), None)]);
    }

    #[tokio::test]
    async fn open_folder_core_preserves_existing_worktree_parent() {
        let db = fresh_in_memory_db().await;
        let root = open_folder_core(&db, "/tmp/codeg-wt-preserve-root".into())
            .await
            .expect("open root");
        let wt = open_worktree_folder_core(&db, "/tmp/codeg-wt-preserve".into(), root.id)
            .await
            .expect("open worktree");
        assert_eq!(wt.parent_id, Some(root.id));
        // A plain reopen of the same path must not clear the recorded parent.
        let reopened = open_folder_core(&db, "/tmp/codeg-wt-preserve".into())
            .await
            .expect("reopen plain");
        assert_eq!(
            reopened.parent_id,
            Some(root.id),
            "plain open_folder must preserve an existing worktree parent"
        );
    }

    #[tokio::test]
    async fn open_worktree_folder_core_unknown_source_demotes_existing_to_root() {
        let db = fresh_in_memory_db().await;
        let root = open_folder_core(&db, "/tmp/codeg-wt-demote-root".into())
            .await
            .expect("open root");
        let path = "/tmp/codeg-wt-demote".to_string();
        let wt = open_worktree_folder_core(&db, path.clone(), root.id)
            .await
            .expect("open worktree");
        assert_eq!(wt.parent_id, Some(root.id));
        // Reopening the same path as a worktree with an unknown source writes the
        // authoritative value (top-level) rather than keeping the stale parent.
        let demoted = open_worktree_folder_core(&db, path, 0)
            .await
            .expect("reopen worktree with no source");
        assert_eq!(
            demoted.parent_id, None,
            "explicit worktree open with unknown source demotes to top-level"
        );
    }

    fn repo_with_remote_feature() -> (tempfile::TempDir, String, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let remote = dir.path().join("remote.git");
        let repo = dir.path().join("repo");
        let updater = dir.path().join("updater");
        let remote_s = remote.to_str().expect("utf-8 remote").to_string();
        let repo_s = repo.to_str().expect("utf-8 repo").to_string();
        let updater_s = updater.to_str().expect("utf-8 updater").to_string();

        git_run(dir.path(), &["init", "-q", "--bare", &remote_s]);
        git_run(dir.path(), &["init", "-q", "-b", "main", &repo_s]);
        git_run(&repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
        git_run(&repo, &["remote", "add", "origin", &remote_s]);
        git_run(&repo, &["push", "-q", "-u", "origin", "main"]);
        git_run(&repo, &["checkout", "-q", "-b", "feature"]);
        std::fs::write(repo.join("feature.txt"), "one\n").expect("write feature");
        git_run(&repo, &["add", "feature.txt"]);
        git_run(&repo, &["commit", "-q", "-m", "feature one"]);
        git_run(&repo, &["push", "-q", "-u", "origin", "feature"]);
        git_run(&repo, &["checkout", "-q", "main"]);

        git_run(
            dir.path(),
            &["clone", "-q", "--branch", "feature", &remote_s, &updater_s],
        );
        std::fs::write(updater.join("feature.txt"), "two\n").expect("advance feature");
        git_run(&updater, &["add", "feature.txt"]);
        git_run(&updater, &["commit", "-q", "-m", "feature two"]);
        git_run(&updater, &["push", "-q", "origin", "feature"]);
        let advanced = git_capture(&updater, &["rev-parse", "HEAD"]);

        (dir, repo_s, advanced)
    }

    #[tokio::test]
    async fn git_update_branch_fast_forwards_non_current_branch_without_checkout() {
        let db = fresh_in_memory_db().await;
        let (data_dir, repo, advanced) = repo_with_remote_feature();
        let before_branch = git_capture(Path::new(&repo), &["branch", "--show-current"]);

        let result = git_update_branch_core(&repo, "feature", false, None, &db, data_dir.path())
            .await
            .expect("update non-current branch");

        assert!(result.updated_files > 0);
        assert_eq!(
            git_capture(Path::new(&repo), &["branch", "--show-current"]),
            before_branch,
            "updating another branch must not check it out"
        );
        assert_eq!(
            git_capture(Path::new(&repo), &["rev-parse", "refs/heads/feature"]),
            advanced
        );
    }

    #[tokio::test]
    async fn git_update_branch_rejects_malformed_remote_ref() {
        let db = fresh_in_memory_db().await;
        let dir = tempfile::tempdir().expect("tempdir");
        git_run(dir.path(), &["init", "-q", "-b", "main"]);
        git_run(dir.path(), &["commit", "-q", "--allow-empty", "-m", "base"]);
        let path = dir.path().to_str().expect("utf-8 path");

        let err = git_update_branch_core(path, "origin", true, None, &db, dir.path())
            .await
            .expect_err("remote branch must include remote and branch names");
        assert_eq!(err.code, crate::app_error::AppErrorCode::InvalidInput);
        assert!(err.message.contains("Malformed remote branch ref"));
    }

    fn repo_with_unpushed_feature() -> (tempfile::TempDir, String, String, String) {
        let dir = tempfile::tempdir().expect("tempdir");
        let remote = dir.path().join("push-remote.git");
        let repo = dir.path().join("push-repo");
        let remote_s = remote.to_str().expect("utf-8 remote").to_string();
        let repo_s = repo.to_str().expect("utf-8 repo").to_string();

        git_run(dir.path(), &["init", "-q", "--bare", &remote_s]);
        git_run(dir.path(), &["init", "-q", "-b", "main", &repo_s]);
        git_run(&repo, &["commit", "-q", "--allow-empty", "-m", "base"]);
        git_run(&repo, &["remote", "add", "origin", &remote_s]);
        git_run(&repo, &["push", "-q", "-u", "origin", "main"]);
        git_run(&repo, &["checkout", "-q", "-b", "feature"]);
        std::fs::write(repo.join("feature.txt"), "feature\n").expect("write feature");
        git_run(&repo, &["add", "feature.txt"]);
        git_run(&repo, &["commit", "-q", "-m", "feature"]);
        let feature_head = git_capture(&repo, &["rev-parse", "HEAD"]);
        git_run(&repo, &["checkout", "-q", "main"]);

        (dir, repo_s, remote_s, feature_head)
    }

    #[tokio::test]
    async fn git_push_info_reads_explicit_non_current_branch() {
        let (_dir, repo, _advanced) = repo_with_remote_feature();
        let info = git_push_info(repo, Some("feature".to_string()))
            .await
            .expect("push info for feature");
        assert_eq!(info.branch, "feature");
        assert_eq!(info.tracking_remote.as_deref(), Some("origin"));
    }

    #[tokio::test]
    async fn git_push_explicit_branch_without_checkout() {
        let db = fresh_in_memory_db().await;
        let (data_dir, repo, remote, feature_head) = repo_with_unpushed_feature();
        let before_branch = git_capture(Path::new(&repo), &["branch", "--show-current"]);

        let result = git_push_core(
            data_dir.path(),
            &worktree_test_emitter(),
            None,
            &repo,
            Some("origin"),
            Some("feature"),
            None,
            &db,
        )
        .await
        .expect("push explicit feature");

        assert!(result.pushed_commits > 0);
        assert_eq!(
            git_capture(Path::new(&repo), &["branch", "--show-current"]),
            before_branch
        );
        assert_eq!(
            git_capture(Path::new(&remote), &["rev-parse", "refs/heads/feature"]),
            feature_head
        );
    }

    #[tokio::test]
    async fn git_push_rejects_refspec_as_branch_name() {
        let db = fresh_in_memory_db().await;
        let (data_dir, repo, _remote, _feature_head) = repo_with_unpushed_feature();
        let err = git_push_core(
            data_dir.path(),
            &worktree_test_emitter(),
            None,
            &repo,
            Some("origin"),
            Some(":main"),
            None,
            &db,
        )
        .await
        .expect_err("a branch argument cannot be a destructive refspec");
        assert_eq!(err.code, crate::app_error::AppErrorCode::InvalidInput);
    }

    /// Git porcelain on Windows emits `C:/...`; `canonicalize` emits `\\?\C:\...`.
    fn same_worktree_path(left: &str, right: &str) -> bool {
        let norm = |s: &str| {
            crate::db::service::folder_service::normalize_folder_storage_path(s)
                .replace('\\', "/")
                .trim_end_matches('/')
                .to_string()
        };
        norm(left) == norm(right)
    }

    fn worktree_test_emitter() -> EventEmitter {
        EventEmitter::test_web_only(std::sync::Arc::new(
            crate::web::event_bridge::WebEventBroadcaster::new(),
        ))
    }

    #[tokio::test]
    async fn git_remove_worktree_refuses_main_working_tree() {
        let db = fresh_in_memory_db().await;
        let (_dir, repo, _worktree) = repo_with_worktree();

        let err = git_remove_worktree_core(
            &worktree_test_emitter(),
            &db,
            repo.clone(),
            "main".to_string(),
            0,
            true,
            false,
        )
        .await
        .expect_err("main worktree removal must be refused");

        assert!(err.message.contains("main working tree"));
        assert!(Path::new(&repo).exists());
    }

    #[tokio::test]
    async fn git_remove_worktree_refuses_busy_task_even_with_force() {
        use crate::db::entities::work_task::WorkTaskStatus;
        use sea_orm::{ActiveModelTrait, EntityTrait, IntoActiveModel, Set};

        let db = fresh_in_memory_db().await;
        let (_dir, repo, worktree) = repo_with_worktree();
        let root = open_folder_core(&db, repo.clone())
            .await
            .expect("open root");
        let wt_folder = open_worktree_folder_core(&db, worktree.clone(), root.id)
            .await
            .expect("open worktree folder");
        let task_id = seed_task_on_worktree(&db, root.id, wt_folder.id).await;
        let row = crate::db::entities::work_task::Entity::find_by_id(task_id)
            .one(&db.conn)
            .await
            .expect("query task")
            .expect("task row");
        let mut active = row.into_active_model();
        active.status = Set(WorkTaskStatus::Running);
        active.update(&db.conn).await.expect("mark task running");

        let err = git_remove_worktree_core(
            &worktree_test_emitter(),
            &db,
            repo,
            "wt".to_string(),
            root.id,
            true,
            true,
        )
        .await
        .expect_err("busy task must block force removal");

        assert!(err.message.contains("still working in this worktree"));
        assert!(Path::new(&worktree).exists());
    }

    #[tokio::test]
    async fn git_remove_worktree_force_reparents_conversations_and_deletes_branch() {
        use crate::db::service::conversation_service;

        let db = fresh_in_memory_db().await;
        let (_dir, repo, worktree) = repo_with_worktree();
        let root = open_folder_core(&db, repo.clone())
            .await
            .expect("open root");
        let wt_folder = open_worktree_folder_core(&db, worktree.clone(), root.id)
            .await
            .expect("open worktree folder");
        let canonical_worktree = std::fs::canonicalize(&worktree)
            .expect("canonical worktree")
            .to_string_lossy()
            .to_string();
        let conversation =
            conversation_service::create(&db.conn, wt_folder.id, AgentType::ClaudeCode, None, None)
                .await
                .expect("create conversation");
        std::fs::write(Path::new(&worktree).join("dirty.txt"), "uncommitted\n")
            .expect("write dirty file");

        let removal = git_remove_worktree_core(
            &worktree_test_emitter(),
            &db,
            repo.clone(),
            "wt".to_string(),
            root.id,
            true,
            true,
        )
        .await
        .expect("force remove worktree and branch");

        assert!(
            removal
                .worktree_path
                .as_deref()
                .is_some_and(|reported| { same_worktree_path(reported, &canonical_worktree) }),
            "worktree_path {:?} should match {:?}",
            removal.worktree_path,
            canonical_worktree
        );
        assert!(removal.branch_deleted);
        assert_eq!(removal.folder_id, Some(wt_folder.id));
        assert_eq!(removal.reparented, 1);
        assert!(!Path::new(&worktree).exists());
        assert!(folder_service::get_folder_by_id(&db.conn, wt_folder.id)
            .await
            .expect("query removed worktree folder")
            .is_none());
        let moved = conversation_service::get_by_id(&db.conn, conversation.id)
            .await
            .expect("moved conversation");
        assert_eq!(moved.folder_id, root.id);
        assert_eq!(moved.origin_cwd.as_deref(), Some(worktree.as_str()));
        assert!(!git_list_all_branches(repo)
            .await
            .expect("branches")
            .local
            .contains(&"wt".to_string()));
    }

    #[tokio::test]
    async fn git_remove_worktree_branch_list_marks_main_working_tree() {
        let (_dir, _repo, worktree) = repo_with_worktree();
        let branches = git_list_all_branches(worktree)
            .await
            .expect("list from linked worktree");
        assert_eq!(branches.worktree_branches, vec!["main".to_string()]);
        assert_eq!(branches.main_worktree_branch.as_deref(), Some("main"));
    }

    #[tokio::test]
    async fn update_folder_color_core_roundtrips() {
        let db = fresh_in_memory_db().await;
        let entry = add_folder_to_history_core(&db, "/tmp/codeg-color-test".into())
            .await
            .expect("add");
        let updated = update_folder_color_core(&db, entry.id, "#ff8800".into())
            .await
            .expect("update color");
        assert_eq!(updated.color, "#ff8800");
        let read_back = get_folder_core(&db, entry.id).await.expect("get");
        assert_eq!(read_back.color, "#ff8800");
    }

    #[tokio::test]
    async fn update_folder_default_agent_core_set_then_clear() {
        let db = fresh_in_memory_db().await;
        let entry = add_folder_to_history_core(&db, "/tmp/codeg-agent-test".into())
            .await
            .expect("add");
        let set = update_folder_default_agent_core(
            &EventEmitter::test_web_only(std::sync::Arc::new(
                crate::web::event_bridge::WebEventBroadcaster::new(),
            )),
            &db,
            entry.id,
            Some(AgentType::ClaudeCode),
        )
        .await
        .expect("set agent");
        assert_eq!(set.default_agent_type, Some(AgentType::ClaudeCode));
        let cleared = update_folder_default_agent_core(
            &EventEmitter::test_web_only(std::sync::Arc::new(
                crate::web::event_bridge::WebEventBroadcaster::new(),
            )),
            &db,
            entry.id,
            None,
        )
        .await
        .expect("clear agent");
        assert_eq!(cleared.default_agent_type, None);
    }

    fn collect_tree_paths(nodes: &[FileTreeNode], out: &mut Vec<String>) {
        for node in nodes {
            match node {
                FileTreeNode::File { path, .. } => out.push(path.clone()),
                FileTreeNode::Dir { path, children, .. } => {
                    out.push(path.clone());
                    collect_tree_paths(children, out);
                }
            }
        }
    }

    fn write_tree_fixture(path: &std::path::Path, contents: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("mkdir");
        }
        std::fs::write(path, contents).expect("write");
    }

    #[test]
    fn build_file_tree_prunes_gitignore_ignore_and_rgignore() {
        // Layout:
        //   src/a.ts                 kept
        //   keep/me.ts               kept
        //   node_modules/pkg/x.js    pruned by .gitignore
        //   dist/out.js              pruned by .ignore
        //   target/debug/foo         pruned by .rgignore
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join(".gitignore"), "node_modules/\n");
        write_tree_fixture(&root.path().join(".ignore"), "dist/\n");
        write_tree_fixture(&root.path().join(".rgignore"), "target/\n");
        write_tree_fixture(&root.path().join("src/a.ts"), "export {}\n");
        write_tree_fixture(&root.path().join("keep/me.ts"), "export {}\n");
        write_tree_fixture(
            &root.path().join("node_modules/pkg/x.js"),
            "module.exports=1\n",
        );
        write_tree_fixture(&root.path().join("dist/out.js"), "bundle\n");
        write_tree_fixture(&root.path().join("target/debug/foo"), "bin\n");

        let tree =
            build_file_tree_sync(root.path().to_path_buf(), usize::MAX, false).expect("walk tree");
        let mut paths = Vec::new();
        collect_tree_paths(&tree, &mut paths);
        paths.sort();

        assert!(
            paths.iter().any(|p| p == "src" || p == "src/a.ts"),
            "src should remain, got {paths:?}"
        );
        assert!(
            paths.iter().any(|p| p == "keep/me.ts"),
            "keep/me.ts should remain, got {paths:?}"
        );
        assert!(
            !paths.iter().any(|p| p.starts_with("node_modules")),
            ".gitignore should prune node_modules, got {paths:?}"
        );
        assert!(
            !paths.iter().any(|p| p.starts_with("dist")),
            ".ignore should prune dist, got {paths:?}"
        );
        assert!(
            !paths.iter().any(|p| p.starts_with("target")),
            ".rgignore should prune target, got {paths:?}"
        );
    }

    #[test]
    fn build_file_tree_still_skips_git_dir_and_shows_dotfiles() {
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join(".env"), "SECRET=1\n");
        write_tree_fixture(&root.path().join(".git/config"), "[core]\n");
        write_tree_fixture(&root.path().join("src/main.rs"), "fn main(){}\n");

        let tree =
            build_file_tree_sync(root.path().to_path_buf(), usize::MAX, false).expect("walk tree");
        let mut paths = Vec::new();
        collect_tree_paths(&tree, &mut paths);

        assert!(
            paths.iter().any(|p| p == ".env"),
            ".env should stay visible, got {paths:?}"
        );
        assert!(
            !paths.iter().any(|p| p == ".git" || p.starts_with(".git/")),
            ".git is a hard skip, got {paths:?}"
        );
    }

    #[test]
    fn build_file_tree_can_include_ignored_entries() {
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join(".gitignore"), "dist/\n");
        write_tree_fixture(&root.path().join("dist/bundle.js"), "bundle\n");
        write_tree_fixture(&root.path().join("src/main.ts"), "main\n");
        write_tree_fixture(&root.path().join(".git/config"), "[core]\n");
        write_tree_fixture(&root.path().join("__pycache__/module.pyc"), "cache\n");
        write_tree_fixture(&root.path().join(".DS_Store"), "metadata\n");

        let hidden = build_file_tree_sync(root.path().to_path_buf(), usize::MAX, false)
            .expect("pruned tree");
        let shown =
            build_file_tree_sync(root.path().to_path_buf(), usize::MAX, true).expect("full tree");
        let mut hidden_paths = Vec::new();
        let mut shown_paths = Vec::new();
        collect_tree_paths(&hidden, &mut hidden_paths);
        collect_tree_paths(&shown, &mut shown_paths);

        assert!(!hidden_paths.iter().any(|path| path.starts_with("dist")));
        assert!(shown_paths.iter().any(|path| path == "dist/bundle.js"));
        assert!(!shown_paths.iter().any(|path| {
            path == ".git"
                || path.starts_with(".git/")
                || path == "__pycache__"
                || path.starts_with("__pycache__/")
                || path == ".DS_Store"
        }));
    }

    #[tokio::test]
    async fn get_file_tree_async_respects_ignore_files() {
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join(".rgignore"), "heavy/\n");
        write_tree_fixture(&root.path().join("ok.txt"), "hi\n");
        write_tree_fixture(&root.path().join("heavy/blob.bin"), "x\n");

        let tree = get_file_tree(root.path().to_string_lossy().into_owned(), Some(10), None)
            .await
            .expect("async walk");
        let mut paths = Vec::new();
        collect_tree_paths(&tree, &mut paths);
        assert!(paths.iter().any(|p| p == "ok.txt"), "got {paths:?}");
        assert!(
            !paths.iter().any(|p| p.starts_with("heavy")),
            "heavy pruned via .rgignore, got {paths:?}"
        );
    }

    #[test]
    fn search_workspace_files_matches_and_early_exits() {
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join(".gitignore"), "node_modules/\n");
        write_tree_fixture(&root.path().join("src/foo.ts"), "a\n");
        write_tree_fixture(&root.path().join("src/bar.ts"), "b\n");
        write_tree_fixture(&root.path().join("docs/foo.md"), "c\n");
        write_tree_fixture(&root.path().join("node_modules/pkg/index.js"), "skip\n");
        let token = CancellationToken::new();

        let by_name = search_workspace_files_sync(root.path().to_path_buf(), "foo", 50, &token)
            .expect("search");
        let paths: Vec<_> = by_name.files.iter().map(|h| h.path.as_str()).collect();
        assert!(paths.contains(&"src/foo.ts"), "got {paths:?}");
        assert!(paths.contains(&"docs/foo.md"), "got {paths:?}");
        assert!(
            !paths.iter().any(|p| p.contains("node_modules")),
            "ignored paths must not appear, got {paths:?}"
        );

        let capped = search_workspace_files_sync(root.path().to_path_buf(), "", 2, &token)
            .expect("capped empty query");
        assert_eq!(capped.files.len(), 2);
        assert!(capped.truncated, "more than 2 entries exist under the root");
    }

    #[test]
    fn search_workspace_files_ranks_deep_name_matches_over_early_shallow_matches() {
        let root = tempfile::tempdir().expect("tempdir");
        for index in 0..110 {
            write_tree_fixture(
                &root.path().join(format!("a/configuration-{index:03}.ts")),
                "shallow\n",
            );
        }
        let deep_path = "z/a/b/c/d/e/f/g/h/i/j/config.ts";
        write_tree_fixture(&root.path().join(deep_path), "deep\n");

        let token = CancellationToken::new();
        let result = search_workspace_files_sync(root.path().to_path_buf(), "config", 10, &token)
            .expect("search");

        assert_eq!(
            result.files.first().map(|hit| hit.path.as_str()),
            Some(deep_path)
        );
        assert!(
            result.files.iter().any(|hit| hit.path == deep_path),
            "deep basename match must not be crowded out: {:?}",
            result.files
        );
    }

    #[test]
    fn search_workspace_files_matches_filename_subsequences() {
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join("src/foobarbaz.ts"), "match\n");
        write_tree_fixture(&root.path().join("src/nope.ts"), "nope\n");

        let token = CancellationToken::new();
        let result = search_workspace_files_sync(root.path().to_path_buf(), "fbz", 10, &token)
            .expect("search");

        assert_eq!(
            result
                .files
                .iter()
                .map(|hit| hit.path.as_str())
                .collect::<Vec<_>>(),
            vec!["src/foobarbaz.ts"]
        );
    }

    #[test]
    fn search_workspace_files_orders_name_tiers_before_path_matches() {
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join("a/app/index.ts"), "path\n");
        write_tree_fixture(&root.path().join("x/myapp.ts"), "substring\n");
        write_tree_fixture(&root.path().join("y/app.ts"), "prefix\n");
        write_tree_fixture(&root.path().join("z/app"), "exact\n");

        let token = CancellationToken::new();
        let result = search_workspace_files_sync(root.path().to_path_buf(), "app", 10, &token)
            .expect("search");

        let paths = result
            .files
            .iter()
            .map(|hit| hit.path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            paths,
            vec!["a/app", "z/app", "y/app.ts", "x/myapp.ts", "a/app/index.ts",]
        );
    }

    #[test]
    fn search_workspace_files_ranks_multibyte_substrings_by_character_position() {
        let root = tempfile::tempdir().expect("tempdir");
        let multibyte_name = "\u{00e9}xfoo";
        write_tree_fixture(&root.path().join(multibyte_name), "match\n");
        write_tree_fixture(&root.path().join("abfoo-long"), "match\n");

        let token = CancellationToken::new();
        let result = search_workspace_files_sync(root.path().to_path_buf(), "foo", 1, &token)
            .expect("search");

        assert_eq!(
            result.files.first().map(|hit| hit.path.as_str()),
            Some(multibyte_name),
            "equal character positions must prefer the shorter name"
        );
    }

    #[test]
    fn workspace_search_identity_requires_a_complete_valid_pair() {
        assert!(validate_workspace_search_identity(None, None)
            .expect("legacy request")
            .is_none());
        assert!(validate_workspace_search_identity(Some("session"), None).is_err());
        assert!(validate_workspace_search_identity(None, Some("request")).is_err());
        assert!(validate_workspace_search_identity(Some(""), Some("request")).is_err());
        assert!(validate_workspace_search_identity(Some("   "), Some("request")).is_err());
        let longest_valid = "x".repeat(128);
        assert!(
            validate_workspace_search_identity(Some(&longest_valid), Some("request"),)
                .expect("128-byte id")
                .is_some()
        );
        let too_long = "x".repeat(129);
        assert!(validate_workspace_search_identity(Some(&too_long), Some("request")).is_err());
    }

    #[test]
    fn workspace_search_replacement_and_delayed_cancel_are_request_scoped() {
        let first = register_workspace_search(Some("replace-session"), Some("request-1"))
            .expect("first registration");
        let second = register_workspace_search(Some("replace-session"), Some("request-2"))
            .expect("replacement registration");

        assert!(first.token().is_cancelled());
        assert!(!second.token().is_cancelled());
        assert!(!cancel_workspace_search_registration(
            "replace-session",
            "request-1",
        ));
        assert!(!second.token().is_cancelled());

        drop(first);
        assert!(cancel_workspace_search_registration(
            "replace-session",
            "request-2",
        ));
        assert!(second.token().is_cancelled());
    }

    #[test]
    fn workspace_search_pre_cancelled_walk_returns_empty() {
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join("src/main.rs"), "fn main() {}\n");
        let token = CancellationToken::new();
        token.cancel();

        let result = search_workspace_files_sync(root.path().to_path_buf(), "", 10, &token)
            .expect("cancelled search");

        assert!(result.files.is_empty());
        assert!(!result.truncated);
    }

    #[test]
    fn workspace_search_matches_unicode_case() {
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join("Ä.TXT"), "x\n");
        let token = CancellationToken::new();

        for query in ["ä", "Ä"] {
            let result = search_workspace_files_sync(root.path().to_path_buf(), query, 10, &token)
                .expect("search");
            assert_eq!(result.files.len(), 1, "query {query}");
            assert_eq!(result.files[0].path, "Ä.TXT");
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn workspace_search_gate_limits_walks_and_cancels_waiters() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::sync::{Arc, Condvar, Mutex};
        use std::time::Duration;

        let semaphore = Arc::new(Semaphore::new(4));
        let active = Arc::new(AtomicUsize::new(0));
        let max_active = Arc::new(AtomicUsize::new(0));
        let started = Arc::new(AtomicUsize::new(0));
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let mut tasks = Vec::new();

        for _ in 0..5 {
            let active = Arc::clone(&active);
            let max_active = Arc::clone(&max_active);
            let started = Arc::clone(&started);
            let release = Arc::clone(&release);
            tasks.push(tokio::spawn(run_workspace_search_task(
                Arc::clone(&semaphore),
                Arc::new(CancellationToken::new()),
                move |_| {
                    let now = active.fetch_add(1, Ordering::SeqCst) + 1;
                    max_active.fetch_max(now, Ordering::SeqCst);
                    started.fetch_add(1, Ordering::SeqCst);

                    let (lock, wake) = &*release;
                    let mut released = lock.lock().expect("release lock");
                    while !*released {
                        released = wake.wait(released).expect("release wait");
                    }
                    active.fetch_sub(1, Ordering::SeqCst);
                    Ok(WorkspaceFileSearchResult {
                        files: Vec::new(),
                        truncated: false,
                    })
                },
            )));
        }

        tokio::time::timeout(Duration::from_secs(5), async {
            while started.load(Ordering::SeqCst) < 4 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("four searches should enter");
        assert_eq!(active.load(Ordering::SeqCst), 4);
        assert_eq!(max_active.load(Ordering::SeqCst), 4);

        {
            let (lock, wake) = &*release;
            *lock.lock().expect("release lock") = true;
            wake.notify_all();
        }
        for task in tasks {
            task.await
                .expect("search task join")
                .expect("search task result");
        }
        assert_eq!(started.load(Ordering::SeqCst), 5);
        assert_eq!(max_active.load(Ordering::SeqCst), 4);

        let waiting_semaphore = Arc::new(Semaphore::new(1));
        let held_permit = Arc::clone(&waiting_semaphore)
            .acquire_owned()
            .await
            .expect("held permit");
        let waiting_token = Arc::new(CancellationToken::new());
        let ran = Arc::new(AtomicBool::new(false));
        let ran_in_task = Arc::clone(&ran);
        let waiting_task = tokio::spawn(run_workspace_search_task(
            waiting_semaphore,
            Arc::clone(&waiting_token),
            move |_| {
                ran_in_task.store(true, Ordering::SeqCst);
                Ok(WorkspaceFileSearchResult {
                    files: Vec::new(),
                    truncated: false,
                })
            },
        ));
        tokio::task::yield_now().await;
        assert!(!waiting_task.is_finished());

        waiting_token.cancel();
        let cancelled = tokio::time::timeout(Duration::from_secs(5), waiting_task)
            .await
            .expect("cancelled waiter should finish")
            .expect("cancelled waiter join")
            .expect("cancelled waiter result");
        assert!(cancelled.files.is_empty());
        assert!(!cancelled.truncated);
        assert!(!ran.load(Ordering::SeqCst));
        drop(held_permit);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn workspace_search_gate_holds_permit_after_caller_abort() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::{Arc, Condvar, Mutex};
        use std::time::Duration;

        let semaphore = Arc::new(Semaphore::new(1));
        let entered = Arc::new(AtomicBool::new(false));
        let entered_in_task = Arc::clone(&entered);
        let release = Arc::new((Mutex::new(false), Condvar::new()));
        let release_in_task = Arc::clone(&release);
        let task = tokio::spawn(run_workspace_search_task(
            Arc::clone(&semaphore),
            Arc::new(CancellationToken::new()),
            move |_| {
                entered_in_task.store(true, Ordering::SeqCst);
                let (lock, wake) = &*release_in_task;
                let mut released = lock.lock().expect("release lock");
                while !*released {
                    released = wake.wait(released).expect("release wait");
                }
                Ok(WorkspaceFileSearchResult {
                    files: Vec::new(),
                    truncated: false,
                })
            },
        ));

        tokio::time::timeout(Duration::from_secs(5), async {
            while !entered.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("blocking search should start");

        task.abort();
        assert!(task
            .await
            .expect_err("caller task should abort")
            .is_cancelled());
        let permits_while_detached = semaphore.available_permits();
        let could_acquire_while_detached = semaphore.try_acquire().is_ok();

        {
            let (lock, wake) = &*release;
            *lock.lock().expect("release lock") = true;
            wake.notify_all();
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            while semaphore.available_permits() == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("permit should return after blocking search exits");
        assert_eq!(permits_while_detached, 0);
        assert!(!could_acquire_while_detached);
        assert_eq!(semaphore.available_permits(), 1);
    }

    #[tokio::test]
    async fn search_workspace_files_async_returns_hits() {
        let root = tempfile::tempdir().expect("tempdir");
        write_tree_fixture(&root.path().join("lib/util.rs"), "fn x(){}\n");
        let result = search_workspace_files(
            root.path().to_string_lossy().into_owned(),
            Some("util".into()),
            Some(10),
            None,
            None,
        )
        .await
        .expect("async search");
        assert_eq!(result.files.len(), 1);
        assert_eq!(result.files[0].path, "lib/util.rs");
        assert_eq!(result.files[0].kind, "file");
        assert!(!result.truncated);
    }

    #[tokio::test]
    async fn move_file_tree_entry_moves_file_into_subdir() {
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("a.txt"), b"x").expect("write");
        std::fs::create_dir(root.path().join("sub")).expect("mkdir");

        let new_rel = move_file_tree_entry(
            root.path().to_string_lossy().into_owned(),
            "a.txt".to_string(),
            "sub".to_string(),
        )
        .await
        .expect("move");

        assert_eq!(new_rel.replace('\\', "/"), "sub/a.txt");
        assert!(!root.path().join("a.txt").exists());
        assert!(root.path().join("sub/a.txt").exists());
    }

    #[tokio::test]
    async fn move_file_tree_entry_moves_back_to_root() {
        let root = tempfile::tempdir().expect("root");
        std::fs::create_dir(root.path().join("sub")).expect("mkdir");
        std::fs::write(root.path().join("sub/a.txt"), b"x").expect("write");

        let new_rel = move_file_tree_entry(
            root.path().to_string_lossy().into_owned(),
            "sub/a.txt".to_string(),
            String::new(),
        )
        .await
        .expect("move to root");

        assert_eq!(new_rel, "a.txt");
        assert!(root.path().join("a.txt").exists());
        assert!(!root.path().join("sub/a.txt").exists());
    }

    #[tokio::test]
    async fn move_file_tree_entry_rejects_move_into_own_descendant() {
        let root = tempfile::tempdir().expect("root");
        std::fs::create_dir_all(root.path().join("src/inner")).expect("mkdir");

        let res = move_file_tree_entry(
            root.path().to_string_lossy().into_owned(),
            "src".to_string(),
            "src/inner".to_string(),
        )
        .await;
        assert!(
            res.is_err(),
            "moving a dir into its own descendant must fail"
        );
        assert!(root.path().join("src/inner").is_dir(), "source untouched");
    }

    #[tokio::test]
    async fn move_file_tree_entry_rejects_existing_target() {
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("a.txt"), b"1").expect("write");
        std::fs::create_dir(root.path().join("sub")).expect("mkdir");
        std::fs::write(root.path().join("sub/a.txt"), b"2").expect("write");

        let res = move_file_tree_entry(
            root.path().to_string_lossy().into_owned(),
            "a.txt".to_string(),
            "sub".to_string(),
        )
        .await;
        assert!(res.is_err(), "name collision in destination must fail");
        assert!(root.path().join("a.txt").exists(), "source untouched");
    }

    #[tokio::test]
    async fn move_file_tree_entry_same_parent_is_noop() {
        let root = tempfile::tempdir().expect("root");
        std::fs::create_dir(root.path().join("sub")).expect("mkdir");
        std::fs::write(root.path().join("sub/a.txt"), b"x").expect("write");

        let rel = move_file_tree_entry(
            root.path().to_string_lossy().into_owned(),
            "sub/a.txt".to_string(),
            "sub".to_string(),
        )
        .await
        .expect("no-op move");
        assert_eq!(rel, "sub/a.txt");
        assert!(root.path().join("sub/a.txt").exists());
    }

    #[tokio::test]
    async fn move_file_tree_entry_rejects_parent_escape() {
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("a.txt"), b"x").expect("write");

        let res = move_file_tree_entry(
            root.path().to_string_lossy().into_owned(),
            "a.txt".to_string(),
            "../evil".to_string(),
        )
        .await;
        assert!(res.is_err(), "dest containing '..' must be rejected");
    }

    #[test]
    fn unquote_status_path_unquotes_each_side_of_a_rename() {
        assert_eq!(unquote_status_path("src/main.rs"), "src/main.rs");
        assert_eq!(unquote_status_path("\"with space.txt\""), "with space.txt");
        assert_eq!(
            unquote_status_path("d/旧.txt -> d/新.txt"),
            "d/旧.txt -> d/新.txt"
        );
        assert_eq!(
            unquote_status_path("\"d/old name.txt\" -> \"d/new name.txt\""),
            "d/old name.txt -> d/new name.txt"
        );
        assert_eq!(
            unquote_status_path("plain.txt -> \"with space.txt\""),
            "plain.txt -> with space.txt"
        );
        assert_eq!(
            unquote_status_path("\"with space.txt\" -> plain.txt"),
            "with space.txt -> plain.txt"
        );
        // An escaped quote inside the first side does not end it. (The sides
        // keep git's escapes, as `unquote_git_path` always has.)
        assert_eq!(
            unquote_status_path(r#""q\" -> x.txt" -> "y z.txt""#),
            r#"q\" -> x.txt -> y z.txt"#
        );
    }

    #[test]
    fn numstat_rename_sides_reads_both_sides() {
        let sides = |raw: &str| numstat_rename_sides(raw);
        let pair = |old: &str, new: &str| Some((old.to_string(), new.to_string()));
        assert_eq!(sides("src/main.rs"), None);
        assert_eq!(sides("src/{a}.rs"), None);
        assert_eq!(sides("old.rs => new.rs"), pair("old.rs", "new.rs"));
        assert_eq!(
            sides("src/{old => new}/main.rs"),
            pair("src/old/main.rs", "src/new/main.rs")
        );
        assert_eq!(
            sides("d/{old name.txt => new name.txt}"),
            pair("d/old name.txt", "d/new name.txt")
        );
        assert_eq!(sides("{a => b}/x.rs"), pair("a/x.rs", "b/x.rs"));
        // An emptied side: into a directory, and up out of one.
        assert_eq!(
            sides("src/{ => sub}/main.rs"),
            pair("src/main.rs", "src/sub/main.rs")
        );
        assert_eq!(
            sides("src/{sub => }/main.rs"),
            pair("src/sub/main.rs", "src/main.rs")
        );
    }

    /// Init a repo for the tests below, with the config the code under test
    /// would otherwise read from the developer's machine pinned repo-locally
    /// (the one layer both this helper and that code read): git's default
    /// `core.quotePath`, which a global `false` would hide the bugs behind,
    /// and no CRLF conversion, which Git for Windows turns on system-wide.
    fn init_quoting_fixture(root: &std::path::Path) {
        git_run(root, &["init", "-q", "-b", "main"]);
        git_run(root, &["config", "core.quotePath", "true"]);
        git_run(root, &["config", "core.autocrlf", "false"]);
        git_run(root, &["config", "status.renames", "true"]);
    }

    /// Status quotes a path that has a space in it, and a rename quotes its two
    /// sides separately: the whole field unquoted as one string read
    /// `d/old name.txt" -> "d/new name.txt`, so the Git panel showed the
    /// rename as `"d/new name.txt` and asked for that file by that name.
    #[tokio::test]
    async fn git_status_unquotes_both_sides_of_a_rename() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        init_quoting_fixture(root);
        std::fs::create_dir(root.join("d")).expect("mkdir");
        std::fs::write(root.join("d").join("old name.txt"), "1\n2\n3\n").expect("write");
        std::fs::write(root.join("d").join("旧.txt"), "1\n2\n3\n").expect("write");
        git_run(root, &["add", "-A"]);
        git_run(root, &["commit", "-q", "-m", "base"]);
        git_run(root, &["mv", "d/old name.txt", "d/new name.txt"]);
        git_run(root, &["mv", "d/旧.txt", "d/新.txt"]);

        let entries = git_status(root.to_str().expect("utf-8 path").to_string(), Some(true))
            .await
            .expect("status");
        let files: Vec<(&str, &str)> = entries
            .iter()
            .map(|e| (e.status.as_str(), e.file.as_str()))
            .collect();
        assert_eq!(
            files,
            [
                ("R", "d/old name.txt -> d/new name.txt"),
                ("R", "d/旧.txt -> d/新.txt"),
            ]
        );
    }

    /// The diff overviews (working tree, branch, commit) list their files by
    /// the paths in the patch headers, and "view diff" / "open file" ask for a
    /// file by that path — so a header has to name a non-ASCII file as itself,
    /// not by git's default octal escapes.
    #[tokio::test]
    async fn diff_headers_name_a_non_ascii_path_as_itself() {
        let dir = tempfile::tempdir().expect("tempdir");
        let root = dir.path();
        let path = root.to_str().expect("utf-8 path").to_string();
        init_quoting_fixture(root);
        std::fs::create_dir(root.join("docs")).expect("mkdir");
        std::fs::write(root.join("docs").join("需求.md"), "one\n").expect("write");
        git_run(root, &["add", "-A"]);
        // Not a `+++ b/…` match: a developer's `diff.mnemonicPrefix` or
        // `diff.noprefix` changes the prefix, and the name is the point here.
        let names_itself = |patch: &str| patch.contains("docs/需求.md") && !patch.contains("\\351");

        // No commit yet: `diff HEAD` fails and the `--cached` fallback answers.
        let unborn = git_diff(path.clone(), None).await.expect("unborn diff");
        assert!(names_itself(&unborn), "{unborn}");

        git_run(root, &["commit", "-q", "-m", "base"]);
        git_run(root, &["branch", "base"]);
        std::fs::write(root.join("docs").join("需求.md"), "one\ntwo\n").expect("write");
        let working = git_diff(path.clone(), None).await.expect("working diff");
        assert!(names_itself(&working), "{working}");
        let one = git_diff(path.clone(), Some("docs/需求.md".to_string()))
            .await
            .expect("file diff");
        assert!(names_itself(&one), "{one}");

        git_run(root, &["commit", "-q", "-am", "edit"]);
        let commit = git_show_diff(path.clone(), "HEAD".to_string(), None)
            .await
            .expect("commit diff");
        assert!(names_itself(&commit), "{commit}");
        let branch = git_diff_with_branch(path, "base".to_string(), None)
            .await
            .expect("branch diff");
        assert!(names_itself(&branch), "{branch}");
    }
}

// Symlink confinement that `read_workspace_file_base64` relies on. Unix-only
// because it uses real filesystem symlinks.
#[cfg(all(test, unix))]
mod workspace_confinement_tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[tokio::test]
    async fn reads_in_root_file() {
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("a.txt"), b"hello").expect("write");
        let b64 = read_workspace_file_base64(
            root.path().to_string_lossy().into_owned(),
            "a.txt".to_string(),
            None,
        )
        .await
        .expect("should read in-root file");
        assert_eq!(b64, "aGVsbG8="); // base64("hello")
    }

    #[tokio::test]
    async fn rejects_symlink_escaping_root() {
        let root = tempfile::tempdir().expect("root");
        let outside = tempfile::tempdir().expect("outside");
        std::fs::write(outside.path().join("secret"), b"top").expect("write");
        symlink(outside.path().join("secret"), root.path().join("link")).expect("symlink");
        // The canonical target resolves outside the root, so the read is denied
        // even though `root/link` is lexically inside the workspace.
        let res = read_workspace_file_base64(
            root.path().to_string_lossy().into_owned(),
            "link".to_string(),
            None,
        )
        .await;
        assert!(
            res.is_err(),
            "symlink escaping the workspace must be rejected"
        );
    }

    #[tokio::test]
    async fn workspace_reader_preserves_minimum_limit_clamping() {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join("exact.bin"), vec![1_u8; 4_096]).unwrap();
        std::fs::write(root.path().join("over.bin"), vec![1_u8; 4_097]).unwrap();
        assert!(read_workspace_file_base64(
            root.path().to_string_lossy().into_owned(),
            "exact.bin".into(),
            Some(1),
        )
        .await
        .is_ok());
        let error = read_workspace_file_base64(
            root.path().to_string_lossy().into_owned(),
            "over.bin".into(),
            Some(1),
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, crate::app_error::AppErrorCode::InvalidInput);
        assert_eq!(error.detail.as_deref(), Some("max_bytes=4096"));
    }

    #[tokio::test]
    async fn workspace_reader_preserves_root_before_path_error_precedence() {
        let temp = tempfile::tempdir().unwrap();
        let error = read_workspace_file_base64(
            temp.path().join("missing").to_string_lossy().into_owned(),
            "../escape.png".into(),
            None,
        )
        .await
        .unwrap_err();
        assert_eq!(error.code, crate::app_error::AppErrorCode::NotFound);
        assert_eq!(error.message, "Folder does not exist");
    }

    #[test]
    fn ensure_path_in_workspace_rejects_symlink() {
        let root = tempfile::tempdir().expect("root");
        let outside = tempfile::tempdir().expect("outside");
        let secret = outside.path().join("secret.txt");
        std::fs::write(&secret, b"x").expect("write");
        let link = root.path().join("asset.txt");
        symlink(&secret, &link).expect("symlink");
        assert!(ensure_path_in_workspace(root.path(), &link).is_err());
    }

    #[tokio::test]
    async fn move_file_tree_entry_does_not_clobber_dangling_symlink() {
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("a.txt"), b"real").expect("write");
        std::fs::create_dir(root.path().join("sub")).expect("mkdir");
        // A dangling symlink occupies the destination name. `Path::exists()`
        // follows it and reports `false`, so the collision check must instead
        // use `symlink_metadata` or `fs::rename` would destroy the link.
        symlink(
            root.path().join("nonexistent-target"),
            root.path().join("sub/a.txt"),
        )
        .expect("symlink");

        let res = move_file_tree_entry(
            root.path().to_string_lossy().into_owned(),
            "a.txt".to_string(),
            "sub".to_string(),
        )
        .await;
        assert!(
            res.is_err(),
            "must not clobber a dangling destination symlink"
        );
        assert!(
            std::fs::symlink_metadata(root.path().join("sub/a.txt")).is_ok(),
            "dangling symlink must remain intact",
        );
        assert!(root.path().join("a.txt").exists(), "source untouched");
    }

    #[tokio::test]
    async fn move_file_tree_entry_moves_a_symlink_entry() {
        let root = tempfile::tempdir().expect("root");
        std::fs::write(root.path().join("target.txt"), b"x").expect("write");
        symlink(root.path().join("target.txt"), root.path().join("link.txt")).expect("symlink");
        std::fs::create_dir(root.path().join("sub")).expect("mkdir");

        let new_rel = move_file_tree_entry(
            root.path().to_string_lossy().into_owned(),
            "link.txt".to_string(),
            "sub".to_string(),
        )
        .await
        .expect("move symlink");
        assert_eq!(new_rel.replace('\\', "/"), "sub/link.txt");
        // The moved entry is still a symlink (the link itself moved, not its target).
        let meta =
            std::fs::symlink_metadata(root.path().join("sub/link.txt")).expect("moved link exists");
        assert!(meta.file_type().is_symlink(), "entry stays a symlink");
        assert!(!root.path().join("link.txt").exists(), "old link gone");
    }
}
