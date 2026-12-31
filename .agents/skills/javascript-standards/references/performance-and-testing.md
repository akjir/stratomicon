# JavaScript Performance, Disposal & Testing Reference

Details for Sections 3 and 4 of [SKILL.md](../SKILL.md).

## 1. DOM Batching, Shapes & GC (`P-BATCH-DOM`, `P-ZERO-ALLOC`, `P-MONOMORPHIC-SHAPES`, `P-NO-QUADRATIC`)
- **Batch reads before writes:** Read layout metrics (`offsetWidth`, `clientWidth`, `getBoundingClientRect()`, `scrollTop`, `getComputedStyle()`) before DOM/style writes; never interleave in loops.
- **Bulk DOM & styling:** Assemble multi-node subtrees in `DocumentFragment` or arrays passed once to `replaceChildren(...nodes)`/`append(fragment)`; prefer `classList` + CSS variables over repeated `.style.*`.
- **Shapes & allocations:** Keep hot objects monomorphic (fixed property init order, `null` defaults, never `delete`); hoist static `Set`/`Map`/`RegExp`; use typed arrays and `Map`/`Set` over `Array.includes()`/`find()` in loops.
- **Capability probe caching:** Memoize per-`Document` probes (e.g. offscreen `<canvas>` support) in `WeakMap<Document, boolean>` instead of allocating throwaway elements per load.

## 2. Events, Disposal & Scroll-Safe UI (`P-EVENT-PERF`, `P-LAZY-LISTS`, `P-DISPOSE-RESOURCES`)
- **Delegation & chunking:** Delegate dynamic lists via ancestor + `event.target.closest(...)`; pass `{ passive: true }` on non-preventing `scroll`/`wheel`/`touch*`; debounce frequent input; chunk `> 50ms` tasks (`requestAnimationFrame` / `scheduler.yield()`).
- **Deterministic disposal:** Bind listeners and `fetch` to a component `AbortController`; clear timers, observers, `EventSource`/WebSocket/streams, and unlisteners on teardown; revoke `blob:` URLs on load/abort/dispose; keep DOM metadata in `WeakMap`/`WeakSet`.
- **Signal composition & visibility:** Compose `requestSignal` + `lifecycleSignal` (`AbortSignal.any` or linked controller cleaned in `finally`); gate `visibilitychange` reloads on document ownership, `isConnected`, and visible non-inert containers.
- **Scroll preservation:** Wrap scrollable DOM replacements in `context.ui.dom.preserveScrollPosition` or `replaceChildrenSafe` (which locks descendant `minHeight` and restores scrolled ancestors in `finally`); for async mounts, lock `container.style.minHeight`, suppress scroll listeners during replacement, await mount before restoring `scrollTop`, and clear locks in success/error/dispose paths; focus inline/replaced controls via `focus({ preventScroll: true })`.
- **Detach-safe inline editors:** Prefer synchronous in-place updates under a re-render guard ignoring detach `focusout`, cancel blur timers before re-render, guard blur with `root?.isConnected === false`, and fall back focus when deleting the last row.
- **Scroll-safe `O(1)` trees:** Use a `WeakMap` DOM cache + single `sync*ActiveRow(s)` writer for in-place selection and single-node toggle updates; paginate long branches; clone one SVG template per rebuild; save/restore `scrollTop` on genuine rebuilds.
- **Hidden drawers & narrow deltas:** Skip DOM rebuilds for hidden keep-alive drawers (`hidden === true`, syncing on activate and flushing on close), and split catalog delta flags (`tagsChanged` vs `structureChanged`).

## 3. Control Flow, Typing & Errors (`P-LOOP-COMPLEXITY`, `P-STRICT-TYPES`, `P-ERR-PRESERVE`)
- **Loops & pragmatic boundary:** Check `O(n * m)` on unbounded datasets (use `Map`/`Set`); treat `<= 3` indent and loops `> 25`L as review cues; central dispatchers/builders may exceed `40`L when cohesive. Never trade clarity or security for micro-obfuscation.
- **Nullish, numeric & sentinel safety:** Avoid mutable module globals; validate numbers via `Number.isFinite()`/`isSafeInteger()`/radix `10`; use `"prop" in options` when `null` clears a value; separate in-flight save generation from background refresh generation.
- **Unicode case-folding & errors:** When scanning via `.toLowerCase()`, map offsets back to original UTF-16 indices (guarding expansions like `İ` -> `i\u0307`) before slicing raw text. No empty `catch {}`; preserve `{ cause: error }`; handle every `Promise`.
- **Cross-origin `<canvas>` export (`crossOrigin` ordering):** Any `<img>` drawn to `<canvas>` for `toBlob()`/`toDataURL()`/`getImageData()` across origins (including custom app URI schemes) MUST set `crossOrigin = "anonymous"` before assigning `.src`; setting `.src` first triggers a no-CORS fetch that taints the canvas.
- **Error classification & post-write isolation:** Never run `error?.code ?? error?.name` blindly: browser `DOMException` carries a legacy numeric `.code` (e.g. `18` for `SECURITY_ERR`) that shadows `error.name`. Prefer `typeof error?.code === "string"` before `error?.name`, classify tainted-canvas `SecurityError` explicitly, redact URLs/OS paths from native error text, and wrap secondary post-write actions (such as post-save clipboard copy) in their own `try`/`catch` so secondary failures never misreport a succeeded primary write.

## 4. Testing (`P-TEST-MIRROR`, `M-*`)
- **Determinism & speed:** Mirror prod modules with injected clocks, DOM adapters, `AbortController`, and mock transports. Keep `flushMicrotasks()` strictly `Promise.resolve()`-based, prefer condition polling over fixed sleeps, and split `> 3,000`-line test files.
- **DOM shims & scroll traps:** Copy non-enumerable `Event`/`CustomEvent` getters (`type`, `bubbles`, `cancelable`, `detail`) in custom shims (`{ ...event }` drops them). Wrap `replaceChildren` to clamp `scrollTop = 0` and assert zero rebuilds on selection/toggle/tab switch.
- **Cross-origin canvas regression tests:** Same-origin HTTP E2E tests and mocked `canvas.toBlob()` hide missing `crossOrigin`; assert via a `.src` setter spy that `crossOrigin === "anonymous"` is set before `.src` is written, and test numeric-code `DOMException` (`{ code: 18, name: "SecurityError" }`) handling explicitly.
- **Safe assertions & triage:** Follow [SKILL.md](../SKILL.md) Sec 4 for safe `node:assert/strict` primitive projections. If `node --test` stalls with `Interrupted while running` + pending promise, check for worker OOM or assertion diff hang first.
- **`M-*` catalog:** Cover `M-EXHAUSTIVE-STATE-TESTS`, `M-FALLBACK-TESTS`, `M-EXTREME-BOUND-TESTS` (`0`, negatives, `NaN`, `Infinity`, `MAX_*`), `M-XSS-PROTO-INJECT-TESTS` (`<img onerror>`, `<svg onload>`, `javascript:`, `//evil.example`, `__proto__`, ReDoS), and `M-LIFECYCLE-ASYNC-TESTS`.
