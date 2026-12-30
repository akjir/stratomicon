# Rust Performance & Memory Reference

Details for Sections 3 and 4 of [SKILL.md](../SKILL.md).

## 1. Borrowing & Bounds (`P-ZERO-ALLOC`, `P-BOUND-ALLOC`)
- Read-only params: `&str`, `&[u8]`, `&Path`, `Cow<'a, str>` (never owned `String`/`PathBuf`).
- Cut redundant `.to_string()`, `.to_owned()`, `.clone()`, `PathBuf::from()`, hot-path `format!`, `.cloned()` (prefer `.copied()`), and loop `.collect::<Vec<_>>()`.
- Prefer `[T; N]`/`&[T]`/`Cow<'a, str>` for small fixed or rarely mutated data; reuse scratch buffers (`buffer.clear()`) across iterations.
- Pre-allocate (`with_capacity`) with named `const MAX_*`/`INITIAL_*_CAPACITY` (no magic sizes like `[T; 8]`); exact lengths for hex/Base64.
- Clamp dynamic capacity via `.min(MAX_*)`; verify `MAX_*` BEFORE reading/scanning/allocating `(N+1)`; bound every `Read` via `Read::take(MAX_*)`.
- In WASM runtimes, validate guest pointer arithmetic with checked math and bounds-check guest linear memory slices (`memory.data(store).get(ptr..end)`) BEFORE allocating host output buffers.

## 2. Lookups, Hashing, Slicing & CLI (`P-ZERO-COST-LOOKUP`, `P-STREAM-HASH`, `P-CRYPTO-KEY-SEP`, `P-ZERO-COPY`, `P-IDIOM-REPEAT`, `P-UTF8-LOOKAROUND`, `P-ZERO-ALLOC-CASE`, `P-CLI-PURE`)
- Query `HashMap::get`/`BTreeMap::get` with borrowed `&str`/`&Path` keys.
- Stream chunks directly into `Hasher::update(...)` without temp concatenation; separate multi-part hash inputs and composite keys with length prefixes or `\0` (`A:`+`B` vs `A`+`:B`).
- Use `.split_once()`, `.strip_prefix()`, `.split_first()`, safe cursor offsets (no `as_ptr` diffs), `str::repeat()`, UTF-8 clamping helpers, `eq_ignore_ascii_case`, and pure `OsStr`/`OsString` CLI parsing (handle `=` flags, reject empty values).

## 3. Scans, Output & Dispatch (`P-UNIFIED-PARSER`, `P-NO-QUADRATIC`, `P-EFFICIENT-IO-LOOPS`, `P-O1-DISPATCH`, `P-MASK-SAFE`)
- Single `O(N)` quote/comment-aware pass for scan/parse/serialize; forbid chained `.replace()` and backtracking regexes; unify duplicate scans.
- Eliminate `O(N^2)`: `Vec::remove(0)`, linear `.contains()` in loops, re-scans, uncached `fs::metadata`/`canonicalize` in loops.
- Math-based sizing + `1`-`2` pass I/O/transform loops; `out.write_str("...")` for literals and consolidated `write!(out, ...)` for dynamic output.
- Static `[&'static dyn Trait; N]` / index / bitmask routing over linear scans or `ptr::eq` (+ explicit-length tripwire test); `SEEN_*` bitflags (width-asserted), arrays, or enums over bool chains.
- Key read-only SQLite summary and aggregate caches by `PRAGMA data_version` (and invalidate on local writes) so cached results avoid repeated scans while staying WAL-coherent across both writer and pooled `query_only` connections.

## 4. Loops, Control Flow, Traits & Attributes (`P-LOOP-COMPLEXITY`, `P-LOOP-MODULARITY`, `P-FLAT-CONTROL-FLOW`, `P-FLATTEN-DISPATCH`, `P-FUNCTIONAL-COMBINATORS`, `P-ATTR-USAGE`)
- Evaluate nested `for`/`while`/`loop` constructs by algorithmic complexity and readability: permitted when datasets are bounded or clearer than artificial micro-helpers, while `O(n * m)` behavior MUST be checked deliberately for large vaults (prefer map/set lookups on unbounded or hot paths). Treat `<= 3` indent as a guideline (a 4th level is acceptable when extraction fragments cohesive flow) and loops `> 25`L as a review cue (split only when genuinely self-contained sub-tasks emerge). Command, event, or message dispatchers may exceed `40`L when a single central routing table is clearer than fragmented sub-dispatchers. Prefer early-exit guards and flat `for` over dense `?` combinators.
- `#[inline]` ONLY on trivial getters or proven hot paths; NEVER on allocs, I/O, process spawns, CLI/protocol parsing, or large `match`.
- Implement `Default` for ZSTs/parameterless types (`new()` delegates to `Self::default()` or `Self`), `Display`/`FromStr`, `#[must_use]` on constructors/pure getters, `const fn` on pure compile-time helpers, and `BTreeMap`/`BTreeSet`/`.sort_unstable()` whenever order affects output, hashing, or diagnostics.
- **Monomorphization erasure at async/IPC boundaries:** For high-fan-out RPC or IPC command layers, erase closures (`Box<dyn FnOnce() -> ... + Send + 'static>`) and return payloads (pre-encoded response or `Box<dyn Any + Send>`) before calling `spawn_blocking` so all endpoints share one task/future vtable instead of instantiating N copies of executor machinery.

## 5. Pragmatic Boundary
Never sacrifice `P-VERTICAL-CLARITY` or `P-IMMUTABLE-MODELS` for contrived lifetimes. Bounded, structurally required allocations (`Cow::Owned` for unescaped text, `P-BOUND-ALLOC` AST/domain collections, `OsString` command vectors, `format!` errors) are acceptable.
