# Upstream Synchronization

MyCodeBuddy tracks the upstream [Codeg](https://github.com/xintaofei/codeg)
repository while preserving fork-specific release policy and functionality.

## Remote Setup

Configure the original Codeg repository as `upstream` and MyCodeBuddy as
`origin`:

```bash
git remote rename origin upstream
git remote add origin https://github.com/icannotwait/MyCodeBuddy.git
git fetch --all --prune
git config rerere.enabled true
```

## Sync Flow

Create a merge branch from the current MyCodeBuddy `main` and merge upstream
history without rebasing:

```bash
git fetch upstream
git switch main
git pull --ff-only origin main
git switch -c sync/codeg-0.55.0
git merge --no-ff v0.55.0
```

Resolve conflicts on the sync branch, then open a pull request into
MyCodeBuddy `main`. Do not rebase published MyCodeBuddy history. Run the full
repository verification suite before merging the pull request.

For an upstream Codeg `0.55.0` sync, reset the fork version in `package.json`,
`src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, and
`src-tauri/tauri.conf.json` to `0.55.0-mycodebuddy.1`. Run
`pnpm test:release` to verify that the versions and runtime URLs remain
consistent. A fork-only release on the same upstream base bumps only the
suffix in those files, plus `install.ps1` and the README install examples
(current: `0.55.0-mycodebuddy.1`). The server entrypoint stays `src-tauri/src/server_bin/main.rs`.
Feature `server` still builds `codeg-server`; `server-bin` enables `server`.
`codeg-mcp`, `codeg-cli`, and `codeg-computer-helper` are workspace packages under `apps/`.
The 0.55.0 cookbook is `docs/UPSTREAM_0.55.0_CONFLICT_RESOLUTION.md`. The 0.51.1 cookbook is `docs/UPSTREAM_0.51.1_CONFLICT_RESOLUTION.md`. The 0.50.2 cookbook is `docs/UPSTREAM_0.50.2_CONFLICT_RESOLUTION.md`. Earlier
cookbooks remain at `docs/UPSTREAM_0.47.0_CONFLICT_RESOLUTION.md`,
`docs/UPSTREAM_0.45.0_CONFLICT_RESOLUTION.md`,
`docs/UPSTREAM_0.31.1_CONFLICT_RESOLUTION.md`, and
`docs/UPSTREAM_0.31.0_CONFLICT_RESOLUTION.md`.

## Conflict Priorities

Resolve conflicts in this order:

1. Preserve MyCodeBuddy branding, version suffixes, repository metadata,
   updater endpoints, download links, installers, and user-facing links.
2. Preserve deletion of OpenClaw code unless a MyCodeBuddy change explicitly
   restores a reviewed replacement.
3. Preserve the MyCodeBuddy release workflow and its Windows-only release,
   signing, compliance, and repository policy.
4. Preserve functional fork changes, then adapt incoming upstream changes
   around them instead of silently discarding either behavior.

After conflict resolution, review all branding/updater files, deleted OpenClaw
paths, the release workflow, and functional fork diffs explicitly in the pull
request. Complete the frontend and Rust checks required by `AGENTS.md`, in
addition to `pnpm test:release`, before merge.

## 0.33.0 compatibility notes

Grok's current MCP client reads individual JSONL responses through an 8,192-byte
buffer without reassembling split records. The fork keeps its compact delegation,
task-reporting, and enabled automation/taskboard tools below a 7,680-byte catalog
budget. Browser and computer tools are temporarily unavailable for Grok: their
schemas cannot all fit even with descriptions removed, and image results need
separate transport support. A session notice explains this limitation. Other
agents keep these tool groups. Restore them for Grok only after validating its
catalog and result transport, not just shortening tool descriptions.
