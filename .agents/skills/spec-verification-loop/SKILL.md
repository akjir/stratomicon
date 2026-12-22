---
name: spec-verification-loop
description: Bounded (max 5 iterations), single-agent, non-oscillating verification loop on Stratomicon specs/docs until 0 defects or hard abort. Triggered by /verify-spec <filepath>.
---

# Bounded Specification Verification Loop

Run on Category 1 (Public Standards) and Category 2 (Extension Contracts) specs (`docs/specs/*-draft.md`, read-only audit on finalized Category 1/2 `docs/specs/*.md`), or on explicit request for Category 3 living architecture docs (`docs/spec-governance.md`). Category 3 (Internal Architecture) docs do not require `/verify-spec` for normal code refactors.

## 1. Hard Invariants
1. **Cap (`MAX_ITERATIONS = 5`):** Max 4 resolution passes + Audit Pass 5 (`defect_count > 0` on Pass 5 -> `ERR_CONVERGENCE_FAILED`). No background polling.
2. **Single-Agent:** Execute all reads, audits, and edits directly; NEVER call `invoke_subagent`.
3. **Evidence-Only:** Cite `[Target <file>:<lines>]` (+ `[Conflicting Source <file>:<lines>]` for drift/contradictions). Discard uncited claims, nitpicks, preferences, and out-of-scope hypotheticals.
4. **Validity & `Decision Ledger`:** Keep coherent defect-free choices. Log every resolution/user answer append-only:
   `[DECISION-XX | Iter N | LOCKED | <Target Section/Lines>]: <Committed rule and rationale>`
   Later iterations MUST NOT question, reopen, or reverse any `LOCKED` entry.
5. **Circuit Breaker (`ERR_OSCILLATION_DETECTED`):** Abort immediately at any `iteration >= 2` if a `LOCKED` decision is modified/reopened, a prior defect reappears, or `defect_count >= previous_defect_count`.
6. **Open Boundaries (`AGENTS.md` Sec 7):** Never silently freeze open areas without explicit user confirmation.
7. **Draft-Only Spec Edits (`P-SPEC-DRAFT`):** Per `docs/spec-governance.md`, finalized Category 1 and Category 2 specs under `docs/specs/` are strictly immutable; edit ONLY `*-draft.md` files (`<namespace>-<topic>-spec-<X.Y.Z>-draft.md`). If `/verify-spec` targets a finalized Category 1 or Category 2 `docs/specs/*.md` file, NEVER edit it in place: run Pass 1 read-only and report findings (Format A if `0` defects, or Format B with `READ_ONLY_FINAL_SPEC` instructing the user to branch `<family>-<next-X.Y.Z>-draft.md` before applying fixes). Category 3 (Internal Architecture) documents are flexible living documentation and may be updated directly alongside code refactors without running `/verify-spec`.

## 2. Pre-Loop Alignment & Pillars
1. **Inspect:** Range-read target (`read_file`) to establish scope, draft vs. final status (`P-SPEC-DRAFT`), and baselines (`docs/architecture.md`, sibling `docs/specs/*.md`, `AGENTS.md`).
2. **Clarify:** If scope, baseline, foundational premise, or Sec 7 open boundary is underspecified, ask FIRST (`ask_question` or concise text) and seed answers as `LOCKED` before `Iteration 1`.
3. **Pillars:**
   - **Coherence:** Internal consistency (terms, schemas, states, events, examples) and baseline alignment.
   - **Defect-Freedom:** Logical/technical/grammatical accuracy; zero broken cross-refs, unreachable states, or `AGENTS.md` / `P-SPEC-DRAFT` violations (matching `<X.Y.Z>-draft` filename, `Version`, and non-final `Status` on drafts).
   - **Completeness:** Deterministic specs of sections, boundaries, `MAX_*` limits, error paths, security invariants, edge cases; zero `TBD`/`TODO` or ambiguities.

## 3. Loop (`Iteration 1` to `5`)
Init `iteration = 1`, `previous_defect_count = infinity`, `Decision Ledger`. Run automatically without intermediate pauses:
1. **Audit & Filter:** Audit against the 3 pillars; drop items failing Invariants 3, 4, 6 -> `defect_count`.
2. **Gate:** `defect_count == 0` -> **Format A**. Finalized `docs/specs/*.md` target with `defect_count > 0` (Invariant 7) -> **Format B** (`READ_ONLY_FINAL_SPEC`, zero edits). Invariant 5 tripped (`iteration >= 2`) -> **Format B** (`ERR_OSCILLATION_DETECTED`, no partial edits). `iteration == 5` and `defect_count > 0` -> **Format B** (`ERR_CONVERGENCE_FAILED`, no partial edits). Else -> Step 3.
3. **Resolve & Lock:** Apply one definitive edit per defect by precedence: (1) user + `LOCKED`, (2) `AGENTS.md`, `docs/architecture.md`, sibling `docs/specs/*.md`, (3) target spec's goals, (4) simplest deterministic closure. Zero `TBD`/competing options. Append to `Decision Ledger`, set `previous_defect_count = defect_count`, increment `iteration`, repeat Step 1.

## 4. Output Formats
- **A (`CONVERGED (PASS)`):** (1) `CONVERGED (PASS)` in `N / 5` iterations, (2) Evaluated Scope, (3) Iteration Log (`Iter 1: 4 defects fixed -> Iter 2: 0 defects (Clean)`), (4) Locked Decision Ledger (`DECISION-XX`).
- **B (`HARD ABORT`):** (1) `HARD ABORT: ERR_CONVERGENCE_FAILED (Limit 5/5 reached)`, `HARD ABORT: ERR_OSCILLATION_DETECTED`, or `HARD ABORT: READ_ONLY_FINAL_SPEC (Finalized spec cannot be edited in place; create <name>-<next-X.Y.Z>-draft.md)`, (2) Unresolved Defects (section, lines, pillar, description), (3) Root-Cause Analysis (*Conflicting Axioms*, *Missing Domain Premise*, *Cascade Effect*), (4) Locked Decisions Preserved, (5) Required User Decision (`Option A` vs. `Option B`).
