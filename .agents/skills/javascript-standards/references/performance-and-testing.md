# JavaScript Performance, Disposal & Testing Reference

Details for Sections 4 and 5 of [SKILL.md](../SKILL.md).

## 1. DOM Batching, Shapes & GC (`P-BATCH-DOM`, `P-ZERO-ALLOC`, `P-MONOMORPHIC-SHAPES`, `P-NO-QUADRATIC`)
- Batch layout reads (`offsetWidth`, `offsetHeight`, `clientWidth`, `getBoundingClientRect()`, `scrollTop`, `getComputedStyle()`) before DOM/style writes (never interleave in loops).
- Build multi-node subtrees in `DocumentFragment` or array passed once to `replaceChildren(...nodes)` / `append(fragment)`; prefer `classList` + CSS custom properties over repeated `.style.*`.
- Keep hot objects monomorphic (identical property init order, `null`/defaults for optional fields); never `delete` hot properties (assign `null`/`undefined` or use `Map`).
- Avoid short-lived allocs in tight loops, pointer/scroll/resize handlers, and `requestAnimationFrame`; hoist static `Set`/`Map`/`RegExp`; use `Uint8Array`/`Float64Array` for binary/numeric data; use `Map`/`Set` over `Array.includes()`/`find()` in loops.
- Memoize per-`Document` DOM capability probes (such as offscreen `<canvas>` `getContext`/`toBlob` support) in a `WeakMap<Document, boolean>` rather than allocating throwaway probe elements on every item load.

## 2. Events, Lists & Disposal (`P-EVENT-PERF`, `P-LAZY-LISTS`, `P-DISPOSE-RESOURCES`)
- Delegate dynamic-list events via ancestor listener + `event.target.closest(...)`; pass `{ passive: true }` on `scroll`/`wheel`/`touchstart`/`touchmove` when not calling `preventDefault()`.
- Throttle/debounce `input`/`resize`/`scroll`/`pointermove`; chunk `> 50ms` tasks (`requestAnimationFrame` or `scheduler.yield()` / `setTimeout(..., 0)` fallback); use keyed incremental updates, pagination, or virtualization on large lists.
- Bind listeners and `fetch` to a component `AbortController` (`{ signal }`); clear all timers (`clearTimeout`/`clearInterval`/`cancelAnimationFrame`), observers (`MutationObserver`/`ResizeObserver`/`IntersectionObserver`), `EventSource`/WebSocket/streams, and custom unlisteners on teardown; call `URL.revokeObjectURL(url)` after load or teardown.
- Store per-DOM-node metadata in `WeakMap`/`WeakSet` (never custom DOM props or retained detached nodes); guard post-`await` writes against disposed views, `signal.aborted`, or stale epochs.
- Preserve scroll position across async container re-renders: measure and lock `container.style.minHeight` before tearing down children, suppress scroll-persistence listeners while replacing, await the async mount promise before restoring `scrollTop` or scrolling to newly inserted elements, and clear `minHeight` and suppression in success, error, and dispose paths. Focus inline controls with `element.focus({ preventScroll: true })` (wrapped in `try/catch` fallback to `element.focus()` for minimal shims) and nudge the scroll container minimally via `getBoundingClientRect()` only when the target lies outside visible bounds.
- Keep inline editor re-renders detach-safe: prefer synchronous in-place subtree updates under a re-render guard that ignores detach-triggered `focusout`, cancel pending deferred blur timers before re-renders, guard `focusout` and blur-flush handlers with `editorRoot?.isConnected === false` and stale-render checks, and register a fallback focus target (for example an add button) when removing the last editable row.

## 3. Pragmatic Boundary
Never sacrifice `P-VERTICAL-CLARITY` or security (`P-NO-INNER-HTML`, `P-PROTO-SAFE`) for micro-obfuscation; prioritize XSS/pollution, layout thrashing, `O(N^2)` scans, and leaks.

## 4. Loops, Control Flow, Typing & Errors (`P-LOOP-COMPLEXITY`, `P-LOOP-MODULARITY`, `P-FLAT-CONTROL-FLOW`, `P-FLATTEN-BUILD`, `P-FUNCTIONAL-COMBINATORS`, `P-STRICT-TYPES`, `P-GLOBAL-ERROR-BOUNDARY`, `P-ERR-PRESERVE`)
- Evaluate nested loops (`for`/`while`/`do...while`/`.forEach`/`.map`) by algorithmic complexity and readability: permitted when datasets are bounded or clearer than artificial extraction, while `O(n * m)` behavior MUST be checked deliberately for large vaults (prefer `Map`/`Set` lookups on unbounded or hot paths). Treat `<= 3` indent as a guideline (a 4th level is acceptable when extraction fragments cohesive flow) and loops `> 25`L as a review cue (split only when genuinely self-contained sub-tasks emerge). Command, event, or message dispatchers and cohesive builders may exceed `40`L when a single central routing table is clearer than fragmented sub-dispatchers. Prefer early-exit guards and flat `for..of` over chained `.filter().map().reduce()` with `await`/`break`/errors.
- Encapsulate state (no mutable module globals); guard nullish values (`??`, `?.`, `typeof`, `Array.isArray`); validate numbers (`timestamp`, `size`, `offset`, `limit`, `index`, coords) via `Number.isFinite()` (+ `Number.isSafeInteger()` for ints) before math/slicing/`new Date(...)`; use explicit radix `Number.parseInt(value, 10)` or `Number(value)` + `Number.isFinite()`.
- When performing case-insensitive text scanning and in-place replacement via `.toLowerCase()`, guard against multi-code-unit UTF-16 expansions (for example `İ` -> `i\u0307`) by mapping lowercased offsets back to original UTF-16 indices (rejecting partial-character boundary splits) before slicing or replacing raw spans.
- No empty `catch {}`; handle, wrap with `{ cause: error }`, or propagate. Await or `.catch()` every `Promise` (`AbortError` = expected cancel); isolate error boundaries without exposing raw stacks.

## 5. Testing (`P-TEST-MIRROR`, `M-*`)
- Mirror prod modules (no line caps); parallel-safe deterministic tests with injected clocks, DOM/window adapters, `AbortController`, mock transports (no `Date.now()` flakiness, external net, or shared globals). Semantic assertions + concise context messages in loops/tables.
- In custom DOM event dispatch shims, explicitly copy non-enumerable `Event`/`CustomEvent` prototype properties (`type`, `bubbles`, `cancelable`, `detail`) when normalizing native event instances; `{ ...rawEvent }` spread silently drops prototype getters.
- `M-EXHAUSTIVE-STATE-TESTS` & `M-FALLBACK-TESTS`: every state transition, error branch, default `switch` arm.
- `M-EXTREME-BOUND-TESTS`: `0`, negatives, `NaN`, `Infinity`, `Number.MAX_SAFE_INTEGER`, empty strings/arrays, max payload bounds.
- `M-XSS-PROTO-INJECT-TESTS`: `<img src=x onerror=...>`, `<svg onload=...>`, `javascript:alert(1)`, `//evil.example`, `__proto__`/`constructor`/`prototype`, ReDoS inputs inert or rejected.
- `M-LIFECYCLE-ASYNC-TESTS`: post-`dispose()`/`abort()` `await`s, stale epoch races, teardown of listeners/timers/observers/object URLs.
