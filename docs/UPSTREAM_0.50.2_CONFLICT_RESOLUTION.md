# Upstream 0.50.2 conflict resolution

Merge of upstream `main` `7b19e7c9504358a4e7ac3d5d70e035e1c758ade1`
(`# Release version 0.50.2`) into MyCodeBuddy PR 56
(`cursor/merge-upstream-v0.47.0-c123`). The previous upstream tip on that
branch was `a7427c4e66926f1de7f928d1b963cdb7f8566fe5` (v0.47.0). `origin/main`
is still `bc0b2673388d8857655c99cc09587dded614f475`. Resulting fork version is
`0.50.2-mycodebuddy.1`.

## Decisions that must survive the next sync

1. **Branding stays ours.** Version `0.50.2-mycodebuddy.1` in `package.json`,
   `src-tauri/Cargo.toml`, the `codeg` package in `src-tauri/Cargo.lock`,
   `src-tauri/tauri.conf.json`, `install.ps1`, and the README install
   examples. `productName` / `mainBinaryName` stay `DrawCode`, identifier
   `app.mycodebuddy`, updater endpoint and pubkey stay the MyCodeBuddy ones.
   `bundle.createUpdaterArtifacts` stays `false`. `requireSignedVersion` stays
   `true`. NSIS targets stay, including the Restart Manager include in
   `src-tauri/windows/installer.nsi`.
2. **OpenClaw stays deleted.** Do not take upstream's OpenClaw registry pin
   or settings block. `ALL_MCP_APPS` stays `pub(crate)`.
3. **`codeg-server` stays** `src/server_bin/main.rs`. Do not take an upstream
   `src/bin/codeg_server.rs`. The server process pins the personal-agent data
   dir, then uses `build_delegation_stack` and the fork roundtable /
   auto-title / document-translation startup.
4. **Codex ACP stays pinned at 2.1.1** (`codex_distribution()`, preflight and
   the registry test `@agentclientprotocol/codex-acp@2.1.1`). Nested fallback
   stays `0.159.3`. Upstream 2.12.1 was not taken.
5. **Keep `production_tauri_commands!`.** New upstream commands (personal
   agent, ask/check conversations, harness plugins, composer mode, local-file
   open) are registered inside the macro. Do not replace it with an expanded
   `generate_handler!`.
6. **CodeBuddy route constant follows the registry.** `PINNED_CODEBUDDY_VERSION`
   is `2.187.0`, matching
   `@tencent-ai/codebuddy-code@2.187.0`. It is a recommended fallback, not a
   capability gate.
7. **Delegation, roundtable, admission, codeg-boot, Superpowers, and Grok
   stay.** The desktop setup keeps the fork broker block and calls
   `personal_agent::host::pin_data_dir` before `build_delegation_stack`.
   `EventEmitter::from_app` stays the Tauri constructor. The automatic global
   `conversation://changed` status bridge stays removed; activity-ask fan-out
   (`activity://asks`) from upstream is kept.
8. **Temp reclaim stays deleted.** Upstream removed `acp/temp_reclaim.rs`.
   The fork delta on that file was the previous merge residue, so the deletion
   stands.
9. **Locks follow upstream, then the fork version.** `Cargo.lock` keeps the
   merged upstream lock with the `codeg` package version
   `0.50.2-mycodebuddy.1`. `pnpm-lock.yaml` is the merge result refreshed by
   `pnpm install` after `package.json`.
10. **i18n is a JSON deep merge** from the merge-base, ours, and upstream.
    Unchanged leaves follow the side that edited them. DrawCode / MyCodeBuddy
    strings and roundtable / admission / boot paths stay ours. A key we
    removed and upstream left untouched stays removed.
