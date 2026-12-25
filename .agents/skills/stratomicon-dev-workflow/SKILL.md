---
name: stratomicon-dev-workflow
description: Develops, builds, and tests Stratomicon crates, vanilla frontend, and Core plugins using Red-Green-Refactor TDD and AGENTS.md invariants.
---

# Stratomicon Development Workflow

Enforce `AGENTS.md`, **`rust-standards`** (`.agents/skills/rust-standards/SKILL.md`) for `.rs`, and **`javascript-standards`** (`.agents/skills/javascript-standards/SKILL.md`) for `.js`/`.mjs`.

## 1. Orientation & Scripts
- Check `docs/codebase-map.md` first for module locations and vertical-slice checklists; range-read large files (`P-FILE-SIZE`).
- Preserve DAG (`stratomicon-library` < `stratomicon-plugin` / `stratomicon-ruleset` < `stratomicon-core` < `stratomicon-protocol` < `stratomicon-server`/`stratomicon-app`); reuse `stratomicon-library` primitives and `stratomicon-protocol` DTOs/`CoreBridge`; weigh risk, maintainability, and custom-implementation alternatives and confirm with the user in writing before adding any external dependency (`P-MINIMAL-DEPS`).
- Scripts: `scripts/verify.sh` (`--fast` for inner loop; default full gates), `scripts/build-plugin-wasm.sh` (Core WASM crates), `scripts/pack-plugin.sh` (`.nomp` archive).

## 2. TDD Cycle (`P-TDD-FIRST`)
1. **Baseline:** Verify targeted suite (`cargo test -p <crate>` or `node --test tests/frontend/<suite>.test.mjs`).
2. **Red (`P-TEST-MIRROR`):** Add/update mirrored tests (no line caps) per `rust-standards` Sec 6, `javascript-standards` Sec 5, and `AGENTS.md` Sec 6 `M-*`; confirm failure.
3. **Green:** Minimal implementation enforcing language standards, crate/transport boundaries (`CoreApi`, `frontend/transport.js`, syntax vs display split, `vault_epoch`/plugin-unload guards, Sentence case UI), and `stratomicon-core` diagnostic logs (zero allocs when disabled).
4. **Refactor:** Audit against `rust-standards`/`javascript-standards` (load `references/` for hot paths, I/O, DOM/async). Review domain/UI splits only if a prod file >~800L or JS closure >~300L (never arbitrary line splits).
5. **Parallel Waves (`P-SUBAGENT-ISOLATION`):** Disjoint `Write Set`s per write subagent; verify assigned targets per subagent, then run `scripts/verify.sh` once at wave barrier.
6. **Sync & Verify:** Apply `nom-spec-workflow`, `update-documentation` (including checking the `docs/assets/*.svg` Ownership & Change-Trigger Matrix in `docs/codebase-map.md` and updating any affected visual diagrams), `changelog-updater` (skip `CHANGELOG.md` if absent/internal/unreleased fix), then run `scripts/verify.sh`.
