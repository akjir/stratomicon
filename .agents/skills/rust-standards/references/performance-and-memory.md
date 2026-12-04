# Rust Performance & Memory Reference

Details for Sections 3 and 4 of [SKILL.md](../SKILL.md).

## 1. Borrowing & Bounds (`P-ZERO-ALLOC`, `P-BOUND-ALLOC`)
- Read-only params: `&str`, `&[u8]`, `&Path`, `Cow<'a, str>` (never owned `String`/`PathBuf`).
- Cut redundant `.to_string()`, `.to_owned()`, `.clone()`, `PathBuf::from()`, hot-path `format!`, `.cloned()` (prefer `.copied()`), and loop `.collect::<Vec<_>>()`.
- Prefer `[T; N]`/`&[T]`/`Cow<'a, str>` for small fixed or rarely mutated data; reuse scratch buffers (`buffer.clear()`) across iterations.
- Pre-allocate (`with_capacity`) with named `const MAX_*`/`INITIAL_*_CAPACITY` (no magic sizes like `[T; 8]`); exact lengths for hex/Base64.
- Clamp dynamic capacity via `.min(MAX_*)`; verify `MAX_*` BEFORE reading/scanning/allocating `(N+1)`; bound every `Read` via `Read::take(MAX_*)`.

## 2. Lookups, Hashing, Slicing & CLI (`P-ZERO-COST-LOOKUP`, `P-STREAM-HASH`, `P-CRYPTO-KEY-SEP`, `P-ZERO-COPY`, `P-IDIOM-REPEAT`, `P-UTF8-LOOKAROUND`, `P-ZERO-ALLOC-CASE`, `P-CLI-PURE`)
- Query `HashMap::get`/`BTreeMap::get` with borrowed `&str`/`&Path` keys.
- Stream chunks directly into `Hasher::update(...)` without temp concatenation; separate multi-part hash inputs and composite keys with length prefixes or `\0` (`A:`+`B` vs `A`+`:B`).
- Use `.split_once()`, `.strip_prefix()`, `.split_first()`, safe cursor offsets (no `as_ptr` diffs), `str::repeat()`, UTF-8 clamping helpers, `eq_ignore_ascii_case`, and pure `OsStr`/`OsString` CLI parsing (handle `=` flags, reject empty values).

## 3. Scans, Output & Dispatch (`P-UNIFIED-PARSER`, `P-NO-QUADRATIC`, `P-EFFICIENT-IO-LOOPS`, `P-O1-DISPATCH`, `P-MASK-SAFE`)
- Single `O(N)` quote/comment-aware pass for scan/parse/serialize; forbid chained `.replace()` and backtracking regexes; unify duplicate scans.
- Eliminate `O(N^2)`: `Vec::remove(0)`, linear `.contains()` in loops, re-scans, uncached `fs::metadata`/`canonicalize` in loops.
- Math-based sizing + `1`-`2` pass I/O/transform loops; `out.write_str("...")` for literals and consolidated `write!(out, ...)` for dynamic output.
- Static `[&'static dyn Trait; N]` / index / bitmask routing over linear scans or `ptr::eq` (+ explicit-length tripwire test); `SEEN_*` bitflags (width-asserted), arrays, or enums over bool chains.

## 4. Loops, Traits & Attributes (`P-NO-NESTED-LOOPS`, `P-LOOP-MODULARITY`, `P-FLAT-CONTROL-FLOW`, `P-FLATTEN-DISPATCH`, `P-FUNCTIONAL-COMBINATORS`, `P-ATTR-USAGE`)
- Never nest `for`/`while`/`loop` inside loops or closures; extract stateless helpers + map/set lookups. Indent `<= 3`, single-level loops `< 25`L, dispatchers `< 40`L; guard clauses + early exits; no multi-arm `match` or deep `if/else` in loops/closures; flat `for` + helper over dense `?` combinators.
- `#[inline]` ONLY on trivial getters or proven hot paths; NEVER on allocs, I/O, process spawns, CLI/protocol parsing, or large `match`.
- Implement `Default` for ZSTs/parameterless types (`new()` delegates to `Self::default()` or `Self`), `Display`/`FromStr`, `#[must_use]` on constructors/pure getters, `const fn` on pure compile-time helpers, and `BTreeMap`/`BTreeSet`/`.sort_unstable()` whenever order affects output, hashing, or diagnostics.

## 5. Pragmatic Boundary
Never sacrifice `P-VERTICAL-CLARITY` or `P-IMMUTABLE-MODELS` for contrived lifetimes. Bounded, structurally required allocations (`Cow::Owned` for unescaped text, `P-BOUND-ALLOC` AST/domain collections, `OsString` command vectors, `format!` errors) are acceptable.
