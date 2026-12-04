---
name: nom-spec-workflow
description: Spec-Driven TDD for docs/specs/nom.md. Activate when editing the .nom spec or lexer, parser, serializer, inline syntax, IDs, templates, or SQLite index.
---

# `.nom` Spec-Driven Workflow

## 1. Boundaries & Spec Discipline
- **Open Boundary Gate (`AGENTS.md` Sec 7):** `.nom` grammar/ID/link notation beyond Draft v0.1 and inline formatting beyond (`bold`, `italic`, `code`, `links`) remain revisable. Confirm changes with user and record in `docs/specs/nom.md` + `docs/architecture.md` before coding.
- **Spec Clarity:** Keep `docs/specs/nom.md` concise, deterministic, and focused on format semantics (encoding, tokens, IDs, blocks, inline, templates, bounds, errors, SQLite parity); omit internal Rust paths and `AGENTS.md` rule IDs.

## 2. Codebase Map
- **Rust (`rust-standards`):** Enforce `.agents/skills/rust-standards/SKILL.md`; check every `MAX_*` before `(N+1)` (`P-BOUND-ALLOC`).
  - `crates/stratomicon-library/src/{identifier,time,base64,sha256}.rs`
  - `crates/stratomicon-core/src/{nom_lexer,nom_parser,nom_serializer,inline,model,error}.rs` (single-pass `O(N)`, LF `\n`)
  - `crates/stratomicon-core/src/{vault,index,api/}.rs` (`rayon` scan; rebuilding `.stratomicon/index.sqlite3` from `.nom` reproduces identical state)
- **Frontend (`javascript-standards`):** Enforce `.agents/skills/javascript-standards/SKILL.md` in `plugins/core/app-base/ui/`; separate stored `.nom` syntax from rendered display text.

## 3. TDD Steps (`P-TDD-FIRST`)
1. **Inspect:** Read relevant ranges of `docs/specs/nom.md` and `docs/architecture.md` Sec 7-8.
2. **Red:** Add/update tests (`crates/stratomicon-core/`, plus `tests/frontend/` if UI) for round-trips, path-independent ID survival across moves/renames, SQLite rebuild parity, and `M-*` negative/bound cases; confirm failure via `cargo test -p stratomicon-core` (and `node --test`).
3. **Green & Refactor:** Minimal fix per `AGENTS.md`/`rust-standards`; update `NOM`/`INDEX` diagnostic logs.
4. **Sync & Verify:** Update `docs/specs/nom.md`, `docs/architecture.md`, `AGENTS.md` (`update-documentation`); run `/verify-spec docs/specs/nom.md` on normative edits; run `scripts/verify.sh`.
