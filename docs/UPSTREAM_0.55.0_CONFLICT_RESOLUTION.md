# Upstream 0.55.0 conflict resolution

Merged upstream `10261bd9877b8333b48539b139d1e14087249be2` (v0.55.0) into
`cursor/merge-upstream-v0.47.0-c123`. Fork version is
`0.55.0-mycodebuddy.1`.

1. **Branding stays ours.** DrawCode, `app.mycodebuddy`, the MyCodeBuddy
   updater endpoint and pubkey, `requireSignedVersion`, and the NSIS template
   stay. `bundle.createUpdaterArtifacts` stays false.
2. **OpenClaw stays deleted.** `from_wire("open_claw")` is `None`, OpenClaw is
   not in `BUILTIN_AGENT_TYPES`, the launch-flag block is gone, and the parser
   plus snapshots stay removed. The enum variant remains so existing matches
   compile, but it is not a launchable builtin.
3. **Server entry stays** `src-tauri/src/server_bin/main.rs`. `server-bin`
   enables `server`. `codeg-mcp`, `codeg-cli`, and `codeg-computer-helper` are
   workspace packages under `apps/`.
4. **Codex ACP pin stays 2.1.1** (`@agentclientprotocol/codex-acp@2.1.1`, node
   20.0.0). Nested fallback stays `0.159.3`.
5. **CodeBuddy route constant** matches the registry pin (`2.191.1`).
6. **Fork runtime stays on `AppState`:** internal sessions, auto-title,
   document translation, conversation-experience gate, reference search,
   continuation coordinator, delegation metrics, completion outbox,
   runtime settings, leases, and roundtable. Assistants settings UI stays
   removed. Desktop setup registers `invoke_handler::handler()`; the old
   `production_tauri_commands!` macro remains unused.
7. **i18n** is a JSON deep merge. DrawCode and MyCodeBuddy strings stay ours.
8. **Locks** follow upstream, then the fork version and fork-only packages.
