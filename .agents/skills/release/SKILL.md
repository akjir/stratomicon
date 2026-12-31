---
name: release
description: Runs the Stratomicon release workflow: Git and gh pre-flight, full verification + rustdoc, version alignment, optional CHANGELOG.md finalization, commit, X.Y.Z tag, push, and GitHub Release handling. Triggered by /release <version> or /release v<version>.
---

# Stratomicon Release Workflow (`/release`)

Trigger: `/release <X.Y.Z>` or `/release v<X.Y.Z>`. Authorizes release commit, annotated tag, push, and GitHub Release once all gates pass. Never bypass verification.

## 1. Pre-Flight
- **Normalize version:** Strip leading `v` -> `<VERSION>` (`^\d+\.\d+\.\d+$`; tags omit `v`, e.g. `1.0.0`). Abort if invalid.
- **Repo & auth:** Confirm `main` (or target release branch), empty `git status --porcelain`, `git remote get-url origin`, `gh auth status`, and `REPO=$(gh repo view --json nameWithOwner --jq .nameWithOwner)`.
- **Tag/release conflicts:** Abort if `git tag -l "<VERSION>" "v<VERSION>"`, `git ls-remote --tags origin "refs/tags/<VERSION>" "refs/tags/v<VERSION>"`, or `gh release view` matches.
- **Baseline gate:** Verify docs match (`update-documentation`), run `scripts/verify.sh --full --cross --memory-cap 16G` (includes `cargo doc -D warnings`, strict `tsc`, `wasm32`, `--no-default-features`, cross-Clippy), and `python3 -B scripts/sync-plugin-api.py --check`.
- **Dev SDK artifact:** Run `./scripts/build-plugin-sdk.sh --version "<VERSION>"` (`dist/sdk/stratomicon-plugin-sdk-<VERSION>.tar.gz` + `.sha256`, gitignored).

## 2. Version Alignment
- **Workspace crates:** Set `[workspace.package].version = "<VERSION>"` in root `Cargo.toml` (sync/drop `[workspace.metadata.stratomicon].version`). Restore `version.workspace = true` in `crates/*/Cargo.toml` unless keeping independent crate versions.
- **App & UI mirrors:** Set `<VERSION>` in `crates/stratomicon-app/tauri.conf.json`, `frontend/index.html` (`#vault-manager-version`), `frontend/views/vault.js` (`coreVersion`), and `README.md` (if referenced).
- **Matrix & lockfile:** Sync `docs/codebase-map.md` Sec 1.2 for `scripts/check-rules.py` parity; run `cargo check --workspace` to refresh local `Cargo.lock`.
- **Core plugins & PDF WASM:** Ask before bumping `plugins/core/*/plugin.nom` (syncing `plugin_{system,packaging}.rs`), `plugins/core/app-pdf/wasm/Cargo.toml`, or `abi.rs` (rebuild via `scripts/build-plugin-wasm.sh` if changed).

## 3. Changelog (`CHANGELOG.md`, Optional)
Never create `CHANGELOG.md` unless requested.
- **Absent:** Skip cleanly.
- **Present:** Verify `## [Unreleased]` is non-empty (else ask), audit via [changelog-updater](../changelog-updater/SKILL.md), and rename to `## [<VERSION>] - <YYYY-MM-DD>` (never leave an empty `[Unreleased]`).

## 4. Post-Bump Verification, Commit, Tag & Push
- **Verify:** Re-run `scripts/verify.sh --full --cross --memory-cap 16G`; abort and fix or roll back on failure.
- **Stage guard:** Run `git add -A` and enforce [commit/SKILL.md](../commit/SKILL.md) Step 4.
- **Commit, tag & push:** Confirm clean tree after commit:
  ```bash
  git commit -m "Release <VERSION>"
  git tag -a "<VERSION>" -m "Release <VERSION>"
  git push origin HEAD && git push origin "<VERSION>"
  ```

## 5. GitHub Release & Verification (`gh`)
- **If `.github/workflows/release.yml` exists (never bypass):**
  - Find run via `COMMIT_SHA=$(git rev-parse "<VERSION>^{commit}")` and `gh run list --workflow release.yml --commit "$COMMIT_SHA" --event push --limit 1 --json databaseId,status,conclusion,url`.
  - Watch via `gh run watch <run-id> --exit-status`; on failure inspect `gh run view <run-id> --log-failed` and abort.
  - Verify `gh release view "<VERSION>" --json tagName,isDraft,isPrerelease,url,assets` (`isDraft == false`, non-empty assets).
  - Download assets to a temp dir, verify `SHA256SUMS` and `gh attestation verify "<asset>" --repo "$REPO" --signer-workflow "$REPO/.github/workflows/release.yml"` (when present), then delete temp dir.
- **If `.github/workflows/release.yml` is absent:** Never upload local binaries silently. Ask whether to stop at the tag or run `gh release create "<VERSION>" --title "Stratomicon <VERSION>" --generate-notes` (or `CHANGELOG.md` notes).
- **Report:** Print `git log -1 --stat`, `git tag -n -l "<VERSION>"`, `git status -sb`, and release/workflow URLs.
