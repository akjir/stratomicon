---
name: stratomicon-dev-workflow
description: Develops, builds, and tests Stratomicon crates, vanilla frontend, and Core plugins using Red-Green-Refactor TDD and AGENTS.md invariants.
---

# Stratomicon Development Workflow

Enforce `AGENTS.md`, **`rust-standards`** (`.agents/skills/rust-standards/SKILL.md`) for `.rs`, and **`javascript-standards`** (`.agents/skills/javascript-standards/SKILL.md`) for `.js`/`.mjs`.

## 1. Orientation & Scripts
- Check `docs/codebase-map.md` first for module locations and vertical-slice checklists; range-read large files (`P-FILE-SIZE`).
- Preserve DAG (`stratomicon-library` < `stratomicon-plugin` / `stratomicon-ruleset` < `stratomicon-core` < `stratomicon-protocol` < `stratomicon-server`/`stratomicon-app`); reuse `stratomicon-library` primitives and `stratomicon-protocol` DTOs/`CoreBridge`; weigh risk, maintainability, and custom-implementation alternatives and confirm with the user in writing before adding any external dependency (`P-MINIMAL-DEPS`).
- Scripts: `scripts/verify.sh` (`--changed`, `--crate <name>`, `--frontend <layer>`, `--plugin <id>`, or `--fast` for inner loops; default parallel full gate / `--full` / `--e2e` once at completion; pass `STRATOMICON_MERMAID_NOMP=none` with `--e2e` when breaking `.nom`/plugin changes make an out-of-workspace sibling `stratomicon-mermaid` `.nomp` archive stale), `scripts/build-plugin-wasm.sh` (Core WASM crates), `scripts/pack-plugin.sh` (`.nomp` archive).

## 2. TDD Cycle (`P-TDD-FIRST`, `P-ANTI-HANG`)
1. **Baseline:** Verify targeted scope (`scripts/verify.sh --crate <name>`, `--frontend <layer>`, `--plugin <id>`, `cargo test -p <crate> --test integration <module>::`, or `timeout 60 node --test --test-force-exit --test-timeout=30000 tests/frontend/<suite>.test.mjs`). For fast JS static type checks, invoke `tsc --noEmit -p jsconfig.json && tsc --noEmit -p frontend/jsconfig.strict.json` directly (never `npx tsc`; the workspace has no `package.json`). Always set `NotificationTimeoutSeconds` on long commands.
2. **Red (`P-TEST-MIRROR`):** Add/update mirrored tests (no line caps; use `t.after(...)` / `createSafeTestTimers` / `createSandboxTestHarness({ testContext })` in frontend tests) per `rust-standards` Sec 6, `javascript-standards` Sec 5, and `AGENTS.md` Sec 6 `M-*`; confirm failure.
3. **Green:** Minimal implementation enforcing language standards, crate/transport boundaries (`CoreApi`, `frontend/transport/`, syntax vs display split, `vault_epoch`/plugin-unload guards, Sentence case UI), and `stratomicon-core` diagnostic logs (zero allocs when disabled).
4. **Refactor:** Audit against `rust-standards`/`javascript-standards` (load `references/` for hot paths, I/O, DOM/async). Review domain/UI splits only if a prod file >~800L or JS closure >~300L (never arbitrary line splits). Run `scripts/verify.sh --changed` during iterations.
5. **Parallel Waves (`P-SUBAGENT-ISOLATION`):** Disjoint `Write Set`s per write subagent; verify assigned targets per subagent using scoped checks; set a `schedule` watchdog timer while waiting; terminate completed/wedged subagents; run full `scripts/verify.sh` once at wave barrier.
6. **Sync & Verify:** Apply `nom-spec-workflow`, `update-documentation` (including checking the `docs/assets/*.svg` Ownership & Change-Trigger Matrix in `docs/codebase-map.md` and updating any affected visual diagrams), `changelog-updater` (skip `CHANGELOG.md` if absent/internal/unreleased fix), then run full `scripts/verify.sh` once (add `--e2e` when UI/shell/plugin runtime changed). Do not bump existing crate or plugin versions during implementation; architectural minor bumps (`0.X.0` -> `0.(X+1).0`) happen strictly during `/commit` (`.agents/skills/commit/SKILL.md`).
