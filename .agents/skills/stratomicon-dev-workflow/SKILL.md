---
name: stratomicon-dev-workflow
description: Develops, builds, and tests Stratomicon crates, vanilla frontend, and Core plugins using Red-Green-Refactor TDD and AGENTS.md invariants.
---

# Stratomicon Development Workflow

Enforce `AGENTS.md`, [rust-standards](../rust-standards/SKILL.md), and [javascript-standards](../javascript-standards/SKILL.md). Load references on demand:
- [references/build-and-ipc-invariants.md](references/build-and-ipc-invariants.md): Cargo profiles, `build.rs`, `ci.yml`, cross-OS scripts, JSON sidecars, SQLite WAL, `getVaultSnapshot()`, harnesses, HTTP/IPC/`CoreBridge`, tombstones, `vault_watcher`.
- [references/clipboard-and-host-permissions.md](references/clipboard-and-host-permissions.md): clipboard broker, host permissions, `systemFs` gating, `surfaceContext`, Action Registry, radial/classic context menus, Settings tabs.
- [references/plugin-sandbox-and-sdk-invariants.md](references/plugin-sandbox-and-sdk-invariants.md): `plugin-host/`, `stratomicon-plugin`/`-cli`, Tauri `/sandbox` CSP, iframes, **Settings Store SSOT**, `loadUiPlugins`, `tile-visibility`/blur, JSDoc unions, Dev SDK.
- [references/core-plugin-ui-and-logging.md](references/core-plugin-ui-and-logging.md): **SSOT** for diagnostic logging, `STRAT-UI-017..019` minimalism & `stratomicon-ui` (`25` builders), media streaming/blocks, and test speed.

## 1. Orientation & Wave 3 Scripts
- **Orient first (`agent-orient.py`):** Run `python3 -B scripts/agent-orient.py` (`--paths`, `--changed`, `--since`, `--slice <command|settings|nom-block|plugin|svg>`, `--contracts [query]`, `--who-imports <js>`, `--json`) + single-read `docs/codebase-map.md` (`< 40 KB`).
- **Crate DAG & deps:** Keep `library` < `plugin`/`ruleset` < `core` < `protocol` < `server`/`app`; reuse `stratomicon-library`/`stratomicon-protocol`; get user confirmation before adding external deps (`P-MINIMAL-DEPS`).
- **`scripts/verify.sh`:** `--changed`, `--paths`, `--since`, `--staged`, `--mode task|merge`, `--explain-scope`, `--print-commands`, `--crate`/`--frontend`/`--plugin`, `--fast`, `--fail-fast`, `--summary-json`, `--memory-cap`, `--push` (`v3` stamp), `--full`, `--e2e`, `--cross`, `-wasm` dir.
- **`scripts/check-rules.py`:** Modular `scripts/rules/`; `--scope`, `--paths`, `--audit-diff <range>`, `--fail-on-audit`, `--json`, `--explain <CODE>`, self-explaining `[RULE_CODE] ... | Fix: ...` hints.
- **`impact-scope.py` & `bump-versions.py`:** `impact-scope.py --format commands|summary|json|shell` lists exact JS tests and `triggered_svgs`. `bump-versions.py --json` runs at commit time only ([commit/SKILL.md](../commit/SKILL.md)).
- **Other scripts:** `node-test-reporter.mjs`, `cargo-gc.py`, `wt.sh`, `build-plugin-wasm.sh`, `pack-plugin.sh`, `sync-{api-overview,plugin-api}.py`, `build-plugin-sdk.sh`. Enforce `CROSS-OS-SCRIPT-HYGIENE` and `CROSS-OS-JS-PATH`.

## 2. TDD Cycle (`P-TDD-FIRST`, `P-ANTI-HANG`)
1. **Baseline:** Verify target scope via `scripts/verify.sh --paths <p...> --memory-cap 14G` or `timeout 60 node --test --test-force-exit --test-timeout=30000 tests/frontend/<suite>.test.mjs`. Run `tsc --noEmit -p jsconfig.json && tsc --noEmit -p jsconfig.strict.json` directly (never `npx tsc`).
2. **Red (`P-TEST-MIRROR`):** Add mirrored tests (`t.after(...)`, `createSafeTestTimers`, `createSandboxTestHarness({ testContext })` in JS) per `rust-standards`, `javascript-standards`, `M-*`, and [UI & logging](references/core-plugin-ui-and-logging.md) Sec 4. Confirm failure.
3. **Green (Core & Security):** Enforce `CoreApi`/`transport/` isolation, syntax vs display split, `vault_epoch`/unload guards, Sentence case UI, `fs_util::canonicalize_contained_regular_file_retrying`, `safe_fs::canonicalize_directory_asset_checked`, `core.excluded_paths` (no oracles), and logging.
4. **Green (Frontend & Plugins):** Honor `FRONTEND_LAYER_ALLOWED_DEPS` (`shell` never imports `transport`; `views` imports `shared/` + `stratomicon-ui/`). Key drafts by `vaultContextKey`/`vault_epoch`; subscribe viewers to folder/sync/resync/index-rebuilt events.
5. **Routing & Refactor:** Open via `shell.open{VaultFile,SystemFile,ExternalLink}`; omit `findWindowForVaultFile` on `window_mode multi`; keep `touch-action: none` on pointer-capture mobile controls. Split prod files strictly by responsibility (`>~800`L / `>~300`L JS closure cue).
6. **Parallel Waves (`P-SUBAGENT-ISOLATION`):** Disjoint `Write Set`s, edit-only Rust writers with one parent Cargo barrier, `schedule` watchdogs, and immediate cleanup.
7. **Sync & Verify:**
   - Apply [nom-spec-workflow](../nom-spec-workflow/SKILL.md), [update-documentation](../update-documentation/SKILL.md) (`triggered_svgs`), and [changelog-updater](../changelog-updater/SKILL.md).
   - Run `scripts/verify.sh --changed --mode merge --memory-cap 14G` (`--push --memory-cap 16G` before push; `--e2e` on UI/shell/plugin edits).
   - On contract edits: keep `stratomicon-plugin://` out of `auxiliaryEndpoints`, match `IpcError` codes to `errorCodes`, run `python3 -B scripts/sync-{api-overview,plugin-api}.py --write`, and sync `docs/assets/workspace-crate-dag-and-transport.svg`.
   - Test Linux desktop `plugin-host/`, `protocol.rs`, or `tauri.conf.json` CSP edits in a real WebKitGTK binary with an external `.nomp` plugin.
   - Never bump versions during implementation ([commit/SKILL.md](../commit/SKILL.md)).
