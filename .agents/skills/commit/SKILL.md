---
name: commit
description: Applies commit-time architectural minor version bumps for touched crates/plugins, verifies, stages, and commits open workspace changes (guarding against build artifacts or secrets), and optionally pushes to origin. Triggered by /commit [force] [push] [<message>].
---

# Commit Workflow

Trigger: `/commit [force] [push] [<message>]`. Invoking `/commit` is the explicit instruction to commit (and push when `push` is set). Never fix code, refactor logic, or edit `CHANGELOG.md` during this workflow; the sole permitted pre-commit edit is the Step 2 architectural minor version bump and its required version-mirror sync.
- `force`: Skip Step 3 verification.
- `push`: Push the created commit to `origin` (Step 5). May combine with `force`.
- `<message>`: Explicit commit subject (overrides auto-generated subject).

1. **Pre-Flight:** Run `git rev-parse --is-inside-work-tree`; abort if not a Git repo. Run `git status --porcelain`; stop cleanly if empty. When `push` is set, verify `git remote get-url origin` succeeds; abort if `origin` is missing.
2. **Architectural Minor Version Bump (Commit Time Only):** Inspect the open diff (`git status --porcelain` and `git diff --stat`) to determine whether the change set includes architectural, contract, or behavioral changes to production code/manifests of any existing crate (`crates/<name>/src/`, `build.rs`, `Cargo.toml`, `tauri.conf.json`, `plugins/core/pdf/wasm/src/`) or existing plugin (`plugins/<core|examples>/<id>/`). Pure documentation, comment, formatting, or test-only edits (`tests/`, `*_tests.rs`) do not bump versions. Newly added crates or plugins keep their initial version (`0.1.0`). For each modified existing crate or plugin on architectural changes:
   - Bump its minor version by `1` (`0.X.0` -> `0.(X+1).0`, e.g., `0.10.0` -> `0.11.0`, `0.11.0` -> `0.12.0`). Never bump before `/commit`.
   - **Workspace crates (`crates/<name>/Cargo.toml`):** If all workspace crates are bumped together, bump `[workspace.package].version` in root `Cargo.toml` and sync `frontend/index.html` (`#vault-manager-version`), `frontend/views/vault.js` (`coreVersion` fallback), and `README.md`. If only a subset of workspace crates changed, set explicit `version = "0.(X+1).0"` in each touched `crates/<name>/Cargo.toml` (replacing `version.workspace = true`). Whenever `stratomicon-app` bumps, sync `crates/stratomicon-app/tauri.conf.json` (`"version"`).
   - **Standalone PDF WASM crate (`plugins/core/pdf/wasm/`):** Bump `plugins/core/pdf/wasm/Cargo.toml` and `plugins/core/pdf/wasm/src/abi.rs` (`PLUGIN_INFO_JSON`) and rebuild via `scripts/build-plugin-wasm.sh`.
   - **Plugins (`plugins/<core|examples>/<id>/plugin.nom`):** Bump `version 0.(X+1).0` in `plugin.nom`.
   - **Version Matrix Sync:** Update `docs/codebase-map.md` Section 1.2 so `scripts/check-rules.py` passes (note: `tauri.conf.json` mirrors `stratomicon-app`'s crate version, while `frontend/index.html`, `frontend/views/vault.js`, and `README.md` mirror `[workspace.package].version`).
3. **Verify (skip if `force`):** Run `scripts/verify.sh --if-dirty` (with `NotificationTimeoutSeconds`). When `build/.verify-stamp` matches the exact current workspace hash from an immediately preceding clean full gate, it skips redundant re-execution; otherwise it runs full `scripts/verify.sh`. On non-zero exit, abort immediately without staging, committing, or pushing; report the exact failure.
4. **Stage & Commit:** Run `git add -A`, then inspect `git status --short` and `git diff --cached --stat`. Abort immediately without committing or pushing if any disposable build/package artifacts (`build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`) or local/secret files (`.stratomicon/`, `*.sqlite3`, `config.nom`, `.env`, private keys, credentials) are staged. Choose subject per `P-LANG-RULES` (`<message>` or concise factual imperative English, zero emojis or filler). When Step 2 bumped versions, reflect every bumped crate and plugin version in the commit body (for example `Versions: stratomicon-plugin 0.11.0, app-images 0.11.0`). Run `git commit -m "<subject>"` (with `-m "<body-line>"` when versions changed); report `git log -n 1 --oneline` and `git status --short`.
5. **Push (only if `push`):** Run `git push origin HEAD`; report the push result and `git status -sb`.
