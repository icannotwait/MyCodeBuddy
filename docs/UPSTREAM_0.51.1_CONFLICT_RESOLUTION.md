# Upstream 0.51.1 conflict resolution

Merge of upstream `main` `f00a427aa103e1aef31e666d94196292b043bb6b`
(`# Release version 0.51.1`) into MyCodeBuddy PR 56
(`cursor/merge-upstream-v0.47.0-c123`). The previous upstream tip on that
branch was `7b19e7c9504358a4e7ac3d5d70e035e1c758ade1` (v0.50.2). `origin/main`
is still `bc0b2673388d8857655c99cc09587dded614f475`. Resulting fork version is
`0.51.1-mycodebuddy.1`.

## Decisions that must survive the next sync

The 0.50.2 list in `docs/UPSTREAM_0.50.2_CONFLICT_RESOLUTION.md` still applies,
with these updates from this merge:

1. **Branding stays ours** at version `0.51.1-mycodebuddy.1`. DrawCode,
   `app.mycodebuddy`, the MyCodeBuddy updater endpoint and pubkey,
   `createUpdaterArtifacts: false`, and `requireSignedVersion: true` stay.
2. **Codex ACP stays pinned at 2.1.1.** Upstream's inline `2.13.0`
   distribution and the matching preflight/registry assertions were not
   taken. `codex_distribution()` remains the pin.
3. **OpenClaw stays deleted.** The launch-argv conflict that reintroduced
   OpenClaw gateway flags was resolved without that block.
4. **Personal agent takes upstream 0.51 behavior** on top of the fork:
   handoff sources, `Yielded` delivery, dispatch ids rendered as `d{id}` and
   matter ids as `i{id}`, and `process_tree` for tree kills. `reference_search`
   and the roundtable database types stay.
5. **CodeBuddy route constant follows the registry:** `2.188.1`.
