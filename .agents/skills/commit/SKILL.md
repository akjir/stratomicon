---
name: commit
description: Stages and commits changes after workspace verification gates (or immediately with force), optionally pushing. Triggered by /commit [force] [push] [<message>].
---

# Commit Workflow

Trigger: `/commit [force] [push] [<message>]`. Never edit, fix, or refactor any files.
- `force`: Skip Step 2. `push`: Push to `origin` (Step 4). `<message>`: Explicit commit subject.

1. **Pre-Flight:** Run `git rev-parse --is-inside-work-tree`; abort if not a Git repo.
2. **Verify (skip if `force`):** Run `scripts/verify.sh`. On non-zero exit, abort immediately without staging, committing, or pushing; report exact failure.
3. **Stage & Commit:** Run `git status --porcelain` (stop if empty). Run `git add -A`, verify `git status --short` + `git diff --cached --stat`. Choose subject per `P-LANG-RULES` (`<message>` or concise factual imperative English, no emojis/filler). Run `git commit -m "<subject>"`; report `git log -n 1 --oneline` + `git status --short`.
4. **Push (only if `push`):** Run `git push origin HEAD`; report result + `git status -sb`.
