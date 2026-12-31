---
name: commit
description: Applies commit-time architectural minor version bumps for touched crates, plugins, and specifications, verifies, stages, and commits open workspace changes (guarding against build artifacts or secrets), and optionally pushes to origin. Triggered by /commit [force] [push] [<message>].
---

# Commit Workflow

Trigger: `/commit [force] [push] [<message>]`. Authorizes commit (and push if `push` is set). Never fix code, refactor, or edit `CHANGELOG.md` here; only Step 2 version bumps and mirror syncs are allowed pre-commit.
- **`force`:** Skip Step 3 verification.
- **`push`:** Push to `origin` (Step 5), including local commits on a clean tree.
- **`<message>`:** Explicit commit subject overriding the auto-generated subject.

## 1. Pre-Flight
- **Git & remote:** Run `git rev-parse --is-inside-work-tree` (abort if false); with `push`, verify `git remote get-url origin`.
- **Tree state:** Run `git status --porcelain`. If empty: stop cleanly without `push`, or jump to Step 5 with `push`.

## 2. Commit-Time Minor Version Bump (Authoritative SSOT)
Preview via `python3 -B scripts/bump-versions.py` (`--json`, `--staged`, `--since <ref>`, `--paths <p...>`), then apply with `--apply`.
- **Eligible targets:** Existing crates (`crates/<name>/{src/,build.rs,Cargo.toml}`, `tauri.conf.json`, `frontend/` -> `stratomicon-app`, `app-pdf/wasm/src/`), plugins (`plugins/<core|examples>/<id>/`), and specs (`docs/specs/*.md`) on behavioral/contract edits.
- **Exclusions & new items:** Skip non-spec docs, comments, formatting, and test-only edits (`--exclude <id...>`). New crates/plugins stay `0.1.0`; new specs start at `0.10.0`.
- **Increment:** Bump each touched existing minor by `+1` (`X.Y.0` -> `X.(Y+1).0`; specs `>= 0.10.0`). Never bump before `/commit` or `/wt-merge`.
- **Renamed dirs (`D` + `??`):** `bump-versions.py` skips manifests absent from `HEAD`; pass explicit `--crates ... --plugins ... --specs ...` (disables auto-detection across all 3 categories) and verify dry-run before `--apply`.
- **Workspace crates:** `--all-workspace` bumps `[workspace.package].version` (or `[workspace.metadata.stratomicon].version` if no member inherits) and syncs `frontend/index.html` (`#vault-manager-version`), `frontend/views/vault.js` (`coreVersion`), and `README.md`.
- **Subset crates:** Set explicit `version = "0.(X+1).0"` in touched `crates/<name>/Cargo.toml`; prod `frontend/` edits bump `stratomicon-app` (`tauri.conf.json`) without forcing `stratomicon-core`.
- **PDF WASM (`plugins/core/app-pdf/wasm/`):** Bump `Cargo.toml`, `src/abi.rs` (`PLUGIN_INFO_JSON`), `plugin_system.rs`, `plugin_packaging.rs`, and `wasmi_engine.rs`, then run `scripts/build-plugin-wasm.sh`.
- **Plugins, specs & matrix:** Bump `plugin.nom` (syncing `plugin_{system,packaging}.rs` for Core), `**Version:** X.(Y+1).0` in `docs/specs/*.md`, and `docs/codebase-map.md` Sec 1.2 so `scripts/check-rules.py` passes.

## 3. Verify (Skip if `force`)
- **Local commit:** `scripts/verify.sh --changed --mode merge --memory-cap 14G` (with `NotificationTimeoutSeconds`).
- **Pre-push (`push`):** `scripts/verify.sh --push --memory-cap 16G` (reuses `v3` toolchain-aware stamp; on contended Windows, pass `--serial` with `STRATOMICON_RULES_TIMEOUT_SECS=180 STRATOMICON_STEP_TIMEOUT_SECS=600`).
- **Failure gate:** On non-zero exit, abort without staging, committing, or pushing.

## 4. Stage & Commit (Authoritative Staging Guard)
- **Stage & inspect:** Run `git add -A`, then inspect `git status --short` and `git diff --cached --stat`.
- **Artifact guard:** Abort if staged: `build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`.
- **Secret/local guard:** Abort if staged: `.stratomicon/`, `*.sqlite3`, `settings.json`, vault/global `config.nom` or `settings.nom` outside `plugins/**/rulesets/`, `.env`, private keys, credentials.
- **Commit:** Use factual imperative English (`P-LANG-RULES`). Append `-m "Versions: <target> <X.Y.Z>, ..."` when Step 2 bumped versions. Report `git log -n 1 --oneline` and `git status --short`.

## 5. Push (Only if `push`)
- **Gate & push:** If Step 1 had a clean tree and `force` is unset, run `scripts/verify.sh --push --memory-cap 16G` first. Run `git push origin HEAD` and report `git status -sb`.
