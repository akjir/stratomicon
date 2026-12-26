---
name: commit
description: Stages and commits open workspace changes after verification gates (or immediately with force), guarding against build artifacts or secrets, and optionally pushes to origin. Triggered by /commit [force] [push] [<message>].
---

# Commit Workflow

Trigger: `/commit [force] [push] [<message>]`. Invoking `/commit` is the explicit instruction to commit (and push when `push` is set). Never edit, fix, refactor, or create files (including `CHANGELOG.md`) during this workflow.
- `force`: Skip Step 2 verification.
- `push`: Push the created commit to `origin` (Step 4). May combine with `force`.
- `<message>`: Explicit commit subject (overrides auto-generated subject).

1. **Pre-Flight:** Run `git rev-parse --is-inside-work-tree`; abort if not a Git repo. Run `git status --porcelain`; stop cleanly if empty. When `push` is set, verify `git remote get-url origin` succeeds; abort if `origin` is missing.
2. **Verify (skip if `force`):** Run `scripts/verify.sh --if-dirty` (with `NotificationTimeoutSeconds`). When `build/.verify-stamp` matches the exact current workspace hash from an immediately preceding clean full gate, it skips redundant re-execution; otherwise it runs full `scripts/verify.sh`. On non-zero exit, abort immediately without staging, committing, or pushing; report the exact failure.
3. **Stage & Commit:** Run `git add -A`, then inspect `git status --short` and `git diff --cached --stat`. Abort immediately without committing or pushing if any disposable build/package artifacts (`build/`, `dist/`, `target/`, `crates/stratomicon-app/gen/`, `Cargo.lock`, `*.apk`, `*.nomp`, `*.keystore`, `*.jks`) or local/secret files (`.stratomicon/`, `*.sqlite3`, `config.nom`, `.env`, private keys, credentials) are staged. Choose subject per `P-LANG-RULES` (`<message>` or concise factual imperative English, zero emojis or filler). Run `git commit -m "<subject>"`; report `git log -n 1 --oneline` and `git status --short`.
4. **Push (only if `push`):** Run `git push origin HEAD`; report the push result and `git status -sb`.
