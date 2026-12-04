---
name: release
description: Runs the Stratomicon release workflow: Git pre-flight, full verification + rustdoc, version alignment, CHANGELOG finalization, commit, X.Y.Z tag, and push. Triggered by /release <version>.
---

# Stratomicon Release Workflow (`/release`)

Run all gates before committing, tagging, and pushing.

## 1. Pre-Flight
1. `git rev-parse --is-inside-work-tree` (abort if not Git).
2. Strip leading `v` -> `<VERSION>` (`^\d+\.\d+\.\d+$`; tags omit `v`, e.g. `1.0.0`); abort if invalid.
3. Verify `git branch --show-current` is `main` (or target branch) and `git status --porcelain` is empty; abort if dirty.
4. Abort if `git tag -l "<VERSION>" "v<VERSION>"` or (with `origin`) `git ls-remote --tags origin "refs/tags/<VERSION>" "refs/tags/v<VERSION>"` is non-empty.
5. Run `scripts/verify.sh` and `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps`; abort on failure.

## 2. Version Alignment
1. `Cargo.toml`: `[workspace.package]` `version = "<VERSION>"`.
2. `crates/stratomicon-app/tauri.conf.json`: `"version": "<VERSION>"`.
3. Run `cargo check --workspace` to refresh `Cargo.lock`.
4. Confirm with user before bumping `plugins/core/*/plugin.nom` or `plugins/core/pdf/wasm/Cargo.toml` (run `scripts/build-plugin-wasm.sh` if modified).

## 3. Changelog (`CHANGELOG.md`)
If `CHANGELOG.md` exists: confirm `## [Unreleased]` is non-empty (else ask user), audit per `changelog-updater` (user-visible only, zero code internals), and replace `## [Unreleased]` with `## [<VERSION>] - <YYYY-MM-DD>` (local date; no empty `[Unreleased]`).

## 4. Re-Verify, Commit, Tag & Push
1. Re-run `scripts/verify.sh` and `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps` (abort and fix/rollback on failure).
2. `git add -A`; inspect `git status --short` + `git diff --cached --stat`.
3. Commit, tag (no `v`), verify clean `git status --porcelain`, and push:
   ```bash
   git commit -m "Release <VERSION>"
   git tag -a "<VERSION>" -m "Release <VERSION>"
   git push origin HEAD
   git push origin "<VERSION>"
   ```
4. Verify via `git log -1 --stat`, `git tag -n -l "<VERSION>"`, and `git status -sb`.
