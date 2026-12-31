---
name: spec-verification-loop
description: Bounded (max 5 iterations), single-agent, non-oscillating verification loop on Stratomicon specs/docs until 0 defects or hard abort. Triggered by /verify-spec <filepath>.
---

# Bounded Specification Verification Loop

Run on Category 1/2 specs (`docs/specs/*.md`), or on explicit request for Category 3 living docs (`docs/spec-governance.md`). Category 3 docs do not require `/verify-spec` for routine refactors.

## 1. Hard Invariants
- **Cap (`MAX_ITERATIONS = 5`):** Max 4 resolution passes plus Audit Pass 5 (`defect_count > 0` on Pass 5 -> `ERR_CONVERGENCE_FAILED`). No background polling.
- **Single-agent:** Perform all reads, audits, and edits directly; NEVER call `invoke_subagent`.
- **Evidence-only:** Cite `[Target <file>:<lines>]` (plus `[Conflicting Source <file>:<lines>]` for drift). Drop uncited claims, nitpicks, and hypotheticals.
- **Append-only `Decision Ledger`:** Keep coherent defect-free choices. Log every resolution/answer:
  `[DECISION-XX | Iter N | LOCKED | <Target Section/Lines>]: <Committed rule and rationale>`
  Later iterations MUST NOT question, reopen, or reverse any `LOCKED` entry.
- **Circuit breaker (`ERR_OSCILLATION_DETECTED`):** Abort at `iteration >= 2` if any `LOCKED` entry changes, a prior defect recurs, or `defect_count >= previous_defect_count`.
- **Open boundaries (`AGENTS.md` Sec 7):** Never freeze open boundaries without explicit user confirmation.
- **Versioning & Category 1 (`P-SPEC-VERSION`):** Keep stable `docs/specs/<nom|strat>-<topic>-spec.md` (`**Version:** X.Y.Z >= 0.10.0`, non-draft, zero `-draft`). Do not manually bump `**Version:**` here ([commit/SKILL.md](../commit/SKILL.md) Step 2). Confirm before normative Category 1 edits.

## 2. Pre-Loop Alignment & Pillars
- **Inspect & clarify:** Range-read target (`read_file`) to confirm scope, tier (`docs/spec-governance.md`), and baselines (`architecture.md`, sibling specs, `AGENTS.md`). Ask FIRST if scope, Category 1 edits, or Sec 7 boundaries are underspecified, and seed answers as `LOCKED`.
- **Coherence:** Internal consistency (terms, schemas, states, events, examples) and baseline alignment.
- **Defect-Freedom:** Logical/technical/grammatical accuracy; zero broken cross-refs, unreachable states, or `AGENTS.md`/`P-SPEC-VERSION` violations.
- **Completeness:** Deterministic specs of sections, `MAX_*` limits, error paths, security invariants, and edge cases; zero `TBD`/`TODO`.

## 3. Loop (`Iteration 1` to `5`)
Init `iteration = 1`, `previous_defect_count = infinity`, `Decision Ledger`. Run without pauses:
1. **Audit & filter:** Check all 3 pillars; drop items failing evidence, locked-decision, or open-boundary invariants -> `defect_count`.
2. **Gate:** `defect_count == 0` -> **Format A**. Circuit breaker (`iteration >= 2`) -> **Format B** (`ERR_OSCILLATION_DETECTED`, no partial edits). `iteration == 5` and `defect_count > 0` -> **Format B** (`ERR_CONVERGENCE_FAILED`, no partial edits). Else Step 3.
3. **Resolve & lock:** Apply one definitive edit per defect by precedence: (1) user + `LOCKED`, (2) `AGENTS.md`, `architecture.md`, sibling specs, (3) target spec goals, (4) simplest deterministic closure. Append to `Decision Ledger`, update `previous_defect_count`, increment `iteration`, repeat.

## 4. Output Formats
- **Format A (`CONVERGED (PASS)`):** `CONVERGED (PASS)` in `N / 5` iterations, Evaluated Scope, Iteration Log, and Locked Decision Ledger (`DECISION-XX`).
- **Format B (`HARD ABORT`):** `ERR_CONVERGENCE_FAILED` or `ERR_OSCILLATION_DETECTED`, Unresolved Defects (section, lines, pillar, description), Root-Cause Analysis, Preserved Locked Decisions, and Required User Decision (`Option A` vs `Option B`).
