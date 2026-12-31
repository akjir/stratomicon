---
name: rust-standards
description: Project-independent Rust standards: heap/memory efficiency, clear control flow, 7-part layout, panic/type safety, I/O security, and testing. Activate for any .rs work.
---

# Rust Engineering Standards

Load on demand:
- [references/performance-and-memory.md](references/performance-and-memory.md): borrowing, bounds, parsers, hot loops, hashing, dispatch, attributes, monomorphization, Pragmatic Boundary.
- [references/security-and-testing.md](references/security-and-testing.md): I/O/TOCTOU, sanitization, errors, Rust `1.101` / `--all-targets` Clippy SSOT, `M-*` tests.

## 1. Core & Hygiene
- **TDD & language (`P-TDD-FIRST`, `P-LANG-RULES`):** Red-Green-Refactor; concise factual English, zero emojis/filler; LF, single EOF newline, zero trailing space; use `//!`/`///`/`//` (quirks only), forbid `/* */`.
- **Cohesion (`P-VERTICAL-CLARITY`, `P-FILE-SIZE`):** Prefer flat flow (`<= 3` indent guideline, 4th ok for cohesion); split `.rs` strictly by responsibility (no test caps); keep `lib.rs`/`mod.rs` thin; range-read large files.
- **Naming, docs & DAG (`P-NO-ABBREV-VARS`, `P-FN-DOCS`, `P-NO-DEAD-CODE`, `P-NO-IGNORE`, `P-ACYCLIC-DAG`):** No abbreviated vars (`i`,`j`,`x`,`y` ok); write `///` docs on public APIs/invariants; delete orphans immediately; zero prod `#[allow]`/`#![allow]`; `0` import cycles.

## 2. `.rs` Layout (`P-DIRECTIVES-ORDER`)
Format via `cargo fmt` (4-space, `max_width = 100`, LF). Leaf 7-part order:
1. `//!` module docs (below license header + blank line).
2. `#![...]` (`#![forbid(unsafe_code)]` in `lib.rs`/`main.rs`).
3. Up to 3 ASCII-sorted import groups (blank line between): `std::`, external, `crate::`/`self::`/`super::` (never `super::` before `crate::`; `imports_granularity = Module`; no nested `::`; no prod globs; module-qualified non-local free fns).
4. Sorted `const`/`static`.
5. Sorted types (`pub` first) -> inherent `impl` (`new`/`with_capacity` first, rest sorted) -> trait `impl`s (sorted by trait).
6. Sorted free functions (`pub` first).
7. `#[cfg(test)] mod tests`.

Sort `#[derive]`, fields, and variants per visibility (`pub` first); use explicit named `pub use`.

## 3. Memory, Safety & Errors
- **Memory (`P-ZERO-ALLOC`, `P-BOUND-ALLOC`, `P-NO-QUADRATIC`):** Borrow read-only inputs, reuse scratch buffers, check `MAX_*` before `(N+1)`, bound reads via `Read::take`, use `O(N)` parsers and `O(1)` dispatch ([performance-and-memory.md](references/performance-and-memory.md)).
- **Control flow & safety (`P-STRICT-TYPES`, `P-NULL-SAFE`):** Check `O(n * m)` loops on large inputs; `#![forbid(unsafe_code)]`; forbid `static mut`, globals, `panic!`, `todo!`, `unreachable!`, and prod `.unwrap()`/`.expect()`; use checked math and `TryFrom`.
- **Models & errors (`P-IMMUTABLE-MODELS`, `P-ATOMIC-STATE`, `P-ERR-PRESERVE`):** Prefer immutable structs/enums, `Default`/`Display`/`FromStr`, `#[must_use]`, `BTreeMap`/`BTreeSet`, atomic rollback, exhaustive `match`, and typed error enums preserving `Error::source`/`io::ErrorKind`.

## 4. Security & Testing
- **I/O security (`P-IO-ISOLATION`, `P-TRANSPORT-SECURITY`, `P-SECRET-HYGIENE`):** Isolate `fs`/`Command`/DB/net; forbid `println!`/`eprintln!`/`dbg!` in core libs; direct `Command` args (no shell); reject symlinks/traversal; sanitize control/BiDi chars; never log secrets.
- **Testing (`P-TEST-MIRROR`, `M-*`):** Deterministic parallel-safe mirrored tests with semantic assertions and context strings; follow Rust `1.101` / `--all-targets` Clippy rules ([references/security-and-testing.md](references/security-and-testing.md)).
- **Gates:** `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace` (release: `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps`).
