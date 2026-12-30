---
name: release
description: Runs the Stratomicon release workflow: Git and gh pre-flight, full verification + rustdoc, version alignment, optional CHANGELOG.md finalization, commit, X.Y.Z tag, push, and GitHub Release handling. Triggered by /release <version> or /release v<version>.
---

# Stratomicon Release Workflow (`/release`)

Trigger: `/release <X.Y.Z>` or `/release v<X.Y.Z>`. Invoking `/release` is the explicit instruction to execute the release commit, annotated tag, push, and GitHub Release workflow once all gates pass. Never bypass verification gates.

## 1. Pre-Flight
1. **Normalize Version & Tag:** Strip any leading `v` -> `<VERSION>` (`^\d+\.\d+\.\d+$`; tags omit `v`, e.g. `1.0.0`). Abort and ask for `X.Y.Z` if invalid.
2. **Git Branch & Tree:** Confirm `git rev-parse --is-inside-work-tree`, confirm `git branch --show-current` is `main` (or the target release branch), and verify `git status --porcelain` is empty; abort if dirty.
3. **Verify `gh` CLI & Remote:** Verify `git remote get-url origin`, run `gh auth status`, and resolve `REPO` via `gh repo view --json nameWithOwner --jq .nameWithOwner`. Abort if `origin` or `gh` auth is missing.
4. **Check Conflicting Tags & Releases:** Abort if any of these return a match:
   - Local tags: `git tag -l "<VERSION>" "v<VERSION>"`
   - Remote tags: `git ls-remote --tags origin "refs/tags/<VERSION>" "refs/tags/v<VERSION>"`
   - GitHub Releases: `gh release view "<VERSION>"` or `gh release view "v<VERSION>"`
5. **Docs & Baseline Gates:** Verify `README.md`, `AGENTS.md`, and `docs/` match the workspace (`update-documentation`). Run `scripts/verify.sh` (which includes `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps`) and verify `python3 scripts/sync-plugin-api.py --check`; abort on failure.
6. **Plugin Dev SDK Artifact:** Build the deterministic release Dev SDK tarball and checksum via `./scripts/build-plugin-sdk.sh --version "<VERSION>"` (`dist/sdk/stratomicon-plugin-sdk-<VERSION>.tar.gz` + `.sha256`, gitignored under `dist/`) to attach alongside GitHub Release assets when publishing external release artifacts.

## 2. Version Alignment
1. `Cargo.toml` and `crates/*/Cargo.toml`: set `[workspace.package]` `version = "<VERSION>"` in root `Cargo.toml` (removing or syncing `[workspace.metadata.stratomicon].version`), and inspect every `crates/*/Cargo.toml` for explicit `version = "..."` overrides introduced by commit-time bumps. By default restore `version.workspace = true` so all workspace crates align to `<VERSION>` (or, if all crates retain independent versions, store `<VERSION>` under `[workspace.metadata.stratomicon].version` and omit `[workspace.package].version`).
2. `crates/stratomicon-app/tauri.conf.json`: set `"version": "<VERSION>"`.
3. `frontend/index.html` (`#vault-manager-version`) and `frontend/views/vault.js` (`coreVersion` fallback): align fallback version strings to `<VERSION>`.
4. `README.md`: update the development status or version note if it references a specific version.
5. `docs/codebase-map.md` (Section 1.2 Crates, Plugins, and Specs Version Matrix): update crate and any bumped plugin or spec versions so `scripts/check-rules.py` parity passes.
6. Run `cargo check --workspace` to refresh local `Cargo.lock` (gitignored unless explicitly tracked).
7. Confirm with the user before bumping `plugins/core/*/plugin.nom` (syncing version assertions in `crates/stratomicon-plugin/tests/plugin_system.rs` and `crates/stratomicon-plugin/tests/plugin_packaging.rs`), `plugins/core/app-pdf/wasm/Cargo.toml`, or `plugins/core/app-pdf/wasm/src/abi.rs` (`PLUGIN_INFO_JSON`, running `scripts/build-plugin-wasm.sh` if the PDF WASM crate changes so `plugins/core/app-pdf/pdf_toolkit.wasm` stays in sync).

## 3. Changelog (`CHANGELOG.md`, Optional)
Never create `CHANGELOG.md` unless explicitly requested by the user.
- If `CHANGELOG.md` is absent: skip this section cleanly.
- If `CHANGELOG.md` exists: confirm `## [Unreleased]` is non-empty (else ask the user), audit per `changelog-updater` (user-visible outcomes only, zero code internals), and replace `## [Unreleased]` with `## [<VERSION>] - <YYYY-MM-DD>` (current local date; never insert or leave an empty `## [Unreleased]` heading).

## 4. Post-Bump Verification, Commit, Tag & Push
1. Re-run `scripts/verify.sh` (which includes `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps`; abort and fix or roll back on failure).
2. Run `git add -A`; inspect `git status --short` and `git diff --cached --stat`. Abort if any disposable build/package artifacts (`build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`) or local/secret files (`.stratomicon/`, `*.sqlite3`, `settings.json`, vault or global `config.nom` outside `plugins/**/rulesets/`, `.env`, private keys, credentials) are staged.
3. Commit, create an annotated tag (no `v`), verify clean `git status --porcelain`, and push:
   ```bash
   git commit -m "Release <VERSION>"
   git tag -a "<VERSION>" -m "Release <VERSION>"
   git push origin HEAD
   git push origin "<VERSION>"
   ```

## 5. GitHub Release & Verification (`gh`)
- **If `.github/workflows/release.yml` exists:** Never bypass it with manual `gh release create`.
  1. Resolve `COMMIT_SHA=$(git rev-parse "<VERSION>^{commit}")` and find the triggered run via `gh run list --workflow release.yml --commit "$COMMIT_SHA" --event push --limit 1 --json databaseId,status,conclusion,url`.
  2. Monitor completion via `gh run watch <run-id> --exit-status`; on failure, inspect `gh run view <run-id> --log-failed` and abort.
  3. Verify the published GitHub Release via `gh release view "<VERSION>" --json tagName,isDraft,isPrerelease,url,assets` (`tagName` equals `"<VERSION>"`, `isDraft` is `false`, expected assets have `size > 0`).
  4. Download published assets into a temporary directory, verify `SHA256SUMS` (when present), verify provenance attestations via `gh attestation verify "<asset>" --repo "$REPO" --signer-workflow "$REPO/.github/workflows/release.yml"` (when the workflow attests artifacts), and remove the temporary directory on exit.
- **If `.github/workflows/release.yml` does not exist:** Do not upload unverified local binaries silently. Confirm with the user whether to stop at the pushed annotated tag `<VERSION>` or create a tag-only GitHub Release via `gh release create "<VERSION>" --title "Stratomicon <VERSION>" --generate-notes` (or extracted `CHANGELOG.md` notes when present).
- **Final Report:** Report `git log -1 --stat`, `git tag -n -l "<VERSION>"`, `git status -sb`, and GitHub workflow/release URLs and verification status when applicable.
