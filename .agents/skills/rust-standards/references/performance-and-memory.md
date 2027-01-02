# Rust Performance & Memory Reference

Details for Section 3 of [SKILL.md](../SKILL.md).

## 1. Borrowing & Bounds (`P-ZERO-ALLOC`, `P-BOUND-ALLOC`)
- **Borrowed inputs:** Accept `&str`, `&[u8]`, `&Path`, or `Cow<'a, str>` for read-only params (never owned `String`/`PathBuf`).
- **Allocation hygiene:** Avoid redundant `.to_string()`, `.to_owned()`, `.clone()`, `PathBuf::from()`, hot `format!`, `.cloned()` (prefer `.copied()`), and loop `.collect::<Vec<_>>()`.
- **Fixed & scratch buffers:** Prefer `[T; N]`, `&[T]`, or `Cow<'a, str>` for small/rarely mutated data; reuse scratch buffers (`buffer.clear()`) across iterations.
- **Bounds & caps:** Pre-allocate via named `const MAX_*`/`INITIAL_*_CAPACITY` (no magic sizes), exact hex/Base64 lengths, `.min(MAX_*)`, `MAX_*` checks BEFORE `(N+1)`, and `Read::take(MAX_*)`.
- **WASM guest memory:** Use checked guest pointer math and bounds-check `memory.data(store).get(ptr..end)` BEFORE allocating host output buffers.

## 2. Lookups, Hashing, Slicing & CLI (`P-ZERO-COST-LOOKUP`, `P-STREAM-HASH`, `P-ZERO-COPY`, `P-CLI-PURE`)
- **Borrowed lookups & streaming hash:** Query maps with `&str`/`&Path`; stream into `Hasher::update(...)`; separate composite hash/key parts via length prefixes or `\0` (`A:`+`B` vs `A`+`:B`).
- **Zero-copy slicing & CLI:** Use `.split_once()`, `.strip_prefix()`, `.split_first()`, safe offsets (no `as_ptr` diffs), `str::repeat()`, UTF-8 clamping, `eq_ignore_ascii_case`, and pure `OsStr`/`OsString` CLI parsing (`=` flags, reject empty).

## 3. Scans, Output & Dispatch (`P-UNIFIED-PARSER`, `P-NO-QUADRATIC`, `P-O1-DISPATCH`, `P-MASK-SAFE`)
- **Single-pass parsing:** Use one `O(N)` quote/comment-aware pass; forbid chained `.replace()` and backtracking regexes; unify duplicate scans.
- **No quadratic patterns:** Avoid `Vec::remove(0)`, linear `.contains()` in loops, repeated re-scans, and uncached `fs::metadata`/`canonicalize` in loops.
- **Binary container parsers & sniffers:** Keep header sniffers zero-allocation (stack `[u8; 4]` transforms instead of heap `String` uppercase allocations, lightweight structural follow-ups instead of allocating full probe reports). Enforce a bounded total scan budget with strictly monotonic cursor advancement past scanned bytes on variable or zero-length packet formats (such as zero-length MPEG-PS PES packets) so worst-case parsing stays `O(N)` rather than `O(MAX_BOXES * N)`.
- **Output & dispatch:** Use math sizing + `1`-`2` pass loops, `out.write_str("...")`, static `[&'static dyn Trait; N]` / index / bitmask routing (+ length tripwire test), and width-asserted `SEEN_*` bitflags.
- **SQLite WAL caches:** Key read-only aggregate caches by `PRAGMA data_version` (invalidate on local writes) to stay coherent across writer and pooled `query_only` connections.

## 4. Loops, Traits & Monomorphization (`P-LOOP-COMPLEXITY`, `P-ATTR-USAGE`)
- **Loops & dispatchers:** Nested loops are fine on bounded sets; check `O(n * m)` on large inputs (use maps/sets). Treat `<= 3` indent and loops `> 25`L as review cues; central dispatchers may exceed `40`L when cohesive. Prefer early exits and flat `for`.
- **Attributes & traits:** Put `#[inline]` ONLY on trivial getters or proven hot paths (never on allocs, I/O, spawns, parsing, or large `match`). Implement `Default`, `Display`/`FromStr`, `#[must_use]`, `const fn`, and `BTreeMap`/`BTreeSet`/`.sort_unstable()`.
- **Monomorphization erasure:** At high-fan-out async/IPC layers, erase closures (`Box<dyn FnOnce() -> ... + Send + 'static>`) and return payloads before `spawn_blocking` to share one executor vtable.
- **Benchmark peak-RSS measurement:** Prefer `scripts/run-scale-benchmarks.sh --rss` (never `/usr/bin/time`, which may be absent, and never wrap `cargo test` in `ru_maxrss`, which measures `cargo`'s own `~81 MiB` RSS). For custom targets, resolve the compiled executable via `cargo test --release --no-run --message-format=json`, run it directly inside an isolated Python child reading `resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss`, and omit `--exact` unless passing full module paths (`tests::<fn>`).

## 5. Pragmatic Boundary
Never sacrifice `P-VERTICAL-CLARITY` or `P-IMMUTABLE-MODELS` for contrived lifetimes. Bounded required allocations (`Cow::Owned` unescaped text, `P-BOUND-ALLOC` ASTs, `OsString` args, `format!` errors) are acceptable.
