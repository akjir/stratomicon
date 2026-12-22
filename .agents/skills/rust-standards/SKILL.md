---
name: rust-standards
description: Project-independent Rust standards: heap/memory efficiency, clear control flow, 7-part layout, panic/type safety, I/O security, and testing. Activate for any .rs work.
---

# Rust Engineering Standards

Load on demand:
- [references/performance-and-memory.md](references/performance-and-memory.md): parsers, hot loops, hashing, CLI/path parsing, `O(1)` dispatch, bitmasks, attributes, Pragmatic Boundary.
- [references/security-and-testing.md](references/security-and-testing.md): FS/process/net I/O, TOCTOU, control/BiDi sanitization, error boundaries, atomic state, `M-*` test catalog.

## 1. Core & Hygiene
- `P-TDD-FIRST`: Red-Green-Refactor (failing test -> minimal code -> refactor, gates green).
- `P-LANG-RULES`: Factual English (ASD-STE100 80%), no emojis/filler/greetings; LF, EOF newline, no trailing space; `//!`/`///`/`//` (quirks only), forbid `/* */`.
- `P-VERTICAL-CLARITY`, `P-FILE-SIZE`, `P-CLASS-COHESION`: Prioritize domain cohesion and readability; prefer flat flow and early returns (`<= 3` indent guideline; a 4th level is acceptable when micro-extraction fragments flow); split `.rs` strictly by responsibility (never for line count; no test caps); minimal `lib.rs`/`mod.rs`, no pass-through shims; range-read large files.
- `P-NO-ABBREV-VARS`, `P-FN-DOCS`: Never abbreviate vars (`i`, `j`, `x`, `y` ok); target `///` docs by criticality: document public API contracts, crate boundaries, format/sync invariants, and complex non-trivial logic thoroughly (omit redundant docs on trivial internal boilerplate and routine tests).
- `P-NO-DEAD-CODE`, `P-NO-IGNORE`, `P-ACYCLIC-DAG`: Delete orphans in same edit (active `Ok(())`/`Default` stubs ok), no `_unused`/commented code; no prod `#[allow(...)]`/`#![allow(...)]` (config in `Cargo.toml`/`clippy.toml`); `0` circular import SCCs (bottom-up).

## 2. `.rs` Layout (`P-DIRECTIVES-ORDER`)
`cargo fmt` (4-space, `max_width = 100`, LF). Leaf 7-part order:
1. `//!` module docs (below license header + blank line).
2. `#![...]` (`#![forbid(unsafe_code)]` in `lib.rs`/`main.rs`).
3. Up to 3 ASCII-sorted import groups (blank line between, omit empty): `std::`, external, `crate::`/`self::`/`super::` (also in `mod tests`; never `super::` before `crate::`). `imports_granularity = Module`, no nested `::`, no prod `use ...::*;` (`use super::*;` in tests only). Direct type imports; module-qualified non-local free fns (`parser::parse_document`).
4. Sorted module `const`/`static`.
5. Sorted types (`pub` first) -> inherent `impl` (`new`/`with_capacity` first, rest sorted) -> trait `impl`s (sorted by trait).
6. Sorted free fns (`pub` first).
7. `#[cfg(test)] mod tests`.

Sort `#[derive]`, fields, and variants per visibility (`pub` first); explicit named `pub use`.

## 3. Memory & Performance
Load [references/performance-and-memory.md](references/performance-and-memory.md) for deep tuning and Pragmatic Boundary.
- `P-ZERO-ALLOC`, `P-BOUND-ALLOC`, `P-ZERO-COST-LOOKUP`, `P-STREAM-HASH`, `P-CRYPTO-KEY-SEP`: Borrow read-only params (`&str`/`&[u8]`/`&Path`/`Cow`), reuse scratch buffers, pre-alloc via named `MAX_*` before `(N+1)`, `Read::take(MAX_*)`, borrowed map keys, streaming hash with length/`\0` separators.
- `P-ZERO-COPY`, `P-IDIOM-REPEAT`, `P-UTF8-LOOKAROUND`, `P-ZERO-ALLOC-CASE`, `P-CLI-PURE`, `P-UNIFIED-PARSER`, `P-NO-QUADRATIC`, `P-EFFICIENT-IO-LOOPS`, `P-O1-DISPATCH`, `P-MASK-SAFE`: Zero-copy slices (no `as_ptr` diffs), `str::repeat`, UTF-8 helpers, `eq_ignore_ascii_case`, `OsStr` CLI, single-pass `O(N)` parsers (no chained `.replace()`/`O(N^2)`), `1`-`2` pass I/O, `out.write_str`/`write!`, static `O(1)` dispatch + tripwires, bitflags/enums.

## 4. Loops, Safety, Types & Errors
- **Loops & Control Flow (`P-LOOP-COMPLEXITY`, `P-LOOP-MODULARITY`, `P-FLAT-CONTROL-FLOW`, `P-FLATTEN-DISPATCH`, `P-FUNCTIONAL-COMBINATORS`):** Nested loops are permitted when datasets are bounded or the structure is clearer than artificial extraction, provided `O(n * m)` runtime is evaluated deliberately on large vaults (prefer map/set lookups when unbounded or hot); treat `<= 3` indent as a guideline (4th level acceptable for cohesion) and `> 25`L loops as a review cue (split only for self-contained sub-tasks); command/event/message dispatchers may exceed `40`L when a single routing table stays clearer than fragmented sub-dispatchers; prefer early-exit guards and flat `for` over dense `?` chains.
- **Safety (`P-STRICT-TYPES`, `P-NULL-SAFE`):** `#![forbid(unsafe_code)]`; no `static mut`, globals, `panic!`, `todo!`, `unimplemented!`, `unreachable!`, or prod `.unwrap()`/`.expect()` (proven math invariants/tests only). Use `TryFrom`, checked/saturating math, `.get()`/`.split_first()`/`.split_once()`/`.strip_prefix()`, `match`/`if let`/`?`/`let ... else`.
- **Models & Errors (`P-IMMUTABLE-MODELS`, `P-ATOMIC-STATE`, `P-EXHAUSTIVE-MATCH`, `P-ATTR-USAGE`, `P-ERR-PRESERVE`, `P-GLOBAL-ERROR-BOUNDARY`):** Concrete immutable types, named structs over tuples, two-state enums over `bool`, `Default`/`Display`/`FromStr`, `#[must_use]`, `const fn`, `BTreeMap`/`BTreeSet`/`.sort_unstable()`, atomic rollback, declaration-order exhaustive `match` (`_ =>` last), `#[inline]` on trivial getters/hot paths only; typed error enums (no `Result<T, String>`), preserve `Error::source`/`io::ErrorKind`, clean `BrokenPipe`, sanitize/clamp boundaries.

## 5. Systems & I/O Security
Load [references/security-and-testing.md](references/security-and-testing.md) for TOCTOU steps and exact control/BiDi ranges.
- `P-IO-ISOLATION`, `P-TRANSPORT-SECURITY`, `P-SECRET-HYGIENE`: Isolate `fs`/`Command`/DB/net; no core `println!`/`eprintln!`/`dbg!`; direct `Command` arg lists (no shell, guard leading `-`); reject traversal/symlinks/special files (`symlink_metadata` + post-open `is_file()` + `Read::take`); sanitize `\n`/`\r`/`\0`/ANSI/C0-C1/BiDi; never expose secrets/`Authorization`.

## 6. Testing & Gates
Load [references/security-and-testing.md](references/security-and-testing.md) for the full `M-*` edge-case catalog.
- `P-TEST-MIRROR`, `M-GLOBAL-TEST-LOCK`, `M-EXHAUSTIVE-STATE-TESTS`, `M-FALLBACK-TESTS`, `M-EXTREME-BOUND-TESTS`, `M-DELIM-INJECT-TESTS`, `M-PATH-EDGE-TESTS`, `M-IO-TESTS`: Deterministic parallel-safe mirrored tests; semantic assertions with context strings.
- **Gates:** `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings`, `cargo test --workspace` (release: `RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps`).
