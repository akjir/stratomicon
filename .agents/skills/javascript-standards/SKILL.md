---
name: javascript-standards
description: Project-independent vanilla ES-module JS standards: DOM XSS/prototype/ReDoS/URL security, batched DOM, GC/disposal, clear control flow, layout, testing. Activate for .js/.mjs work.
---

# JavaScript Engineering Standards

Load on demand:
- [references/security-checklist.md](references/security-checklist.md): untrusted DOM/SVG, JSON/URL/regex, `postMessage`, CSP, security audits.
- [references/performance-and-testing.md](references/performance-and-testing.md): DOM batching, GC, events, disposal, loops, errors, `M-*` test catalog.

## 1. Core & Hygiene
- `P-TDD-FIRST`: Red-Green-Refactor (failing test -> minimal code -> refactor, tests green).
- `P-LANG-RULES`: Factual English (ASD-STE100 80%), no emojis/filler/greetings; LF, EOF newline, no trailing space; `/** ... */` JSDoc and `//` (quirks only), forbid non-JSDoc `/* */`.
- `P-VERTICAL-CLARITY`, `P-FILE-SIZE`, `P-CLASS-COHESION`: Prioritize domain cohesion and readability; prefer flat flow and early returns (`<= 3` indent guideline; a 4th level is acceptable when micro-extraction fragments flow); split `.js`/`.mjs` strictly by responsibility (never for line count; no test caps); no `export * from` barrels; range-read large files.
- `P-NO-ABBREV-VARS`, `P-FN-DOCS`: Never abbreviate vars (`i`, `j`, `x`, `y` ok); target `/** ... */` JSDoc by criticality: document public API contracts, module boundaries, format/sync invariants, and complex non-trivial logic thoroughly (omit redundant docs on trivial internal boilerplate and routine tests).
- `P-NO-DEAD-CODE`, `P-NO-IGNORE`, `P-ACYCLIC-DAG`: Delete orphans in same edit, no unused params/imports, commented code, or prod `eslint-disable`/`@ts-ignore`; `0` circular ES-module SCCs (bottom-up).

## 2. ES-Module Layout & Idioms (`P-DIRECTIVES-ORDER`)
ES modules (strict mode, no `window`/global pollution), 4-space indent, 5-part order:
1. Module `/** ... */` JSDoc (below license header + blank line).
2. Sorted `import`s (built-in/external, blank line, relative `./`/`../` ASCII-sorted; named imports; no `export * from`).
3. Sorted `UPPER_SNAKE_CASE` constants and hoisted static `Set`/`Map`/`RegExp`.
4. Sorted classes (`export` first): `#field` + constructor (fixed property order), sorted getters/setters, public methods, private methods.
5. Sorted module functions (`export` first).

`const` default, `let` only if reassigned (no `var`, no implicit `undefined`); `===`/`!==`; caller objects/arrays read-only unless contract mutates; `Object.freeze` static tables; `Map`/`Set` for dynamic keys.

## 3. Security
Load [references/security-checklist.md](references/security-checklist.md) for full checklists.
- `P-NO-INNER-HTML`, `P-NO-DYNAMIC-CODE`: No HTML sinks (`innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`srcdoc`/`createContextualFragment`), inline `on*`, or raw untrusted SVG; use `createElement`/`textContent`/`replaceChildren`/validated `setAttribute`/`addEventListener`. No `eval`/`new Function`/string timers; validate `JSON.parse()`; strict-CSP safe.
- `P-PROTO-SAFE`, `P-TRANSPORT-SECURITY`, `P-BOUND-ALLOC`, `P-NO-REDOS`, `P-SECRET-HYGIENE`: `Map`/`Set`/`Object.create(null)` for untrusted keys; reject `__proto__`/`constructor`/`prototype`; `Object.hasOwn`; guard DOM clobbering. Validate URLs (`new URL` + allowlist; reject `javascript:`, `vbscript:`, untrusted `data:`/`blob:`, userinfo, `//host`), `noopener noreferrer`, exact `event.origin` in `postMessage`. Check `MAX_*` before regex/parse/alloc; no backtracking regexes; `crypto` randomness; no secrets in code/Web Storage/logs, no raw stacks, no prod `console.log`/`console.info`.

## 4. Performance, Disposal, Loops & Errors
Load [references/performance-and-testing.md](references/performance-and-testing.md) for detailed rules and Pragmatic Boundary.
- `P-BATCH-DOM`, `P-ZERO-ALLOC`, `P-MONOMORPHIC-SHAPES`, `P-NO-QUADRATIC`, `P-EVENT-PERF`, `P-LAZY-LISTS`, `P-DISPOSE-RESOURCES`: Batch layout reads before writes; `DocumentFragment`/`replaceChildren`; monomorphic hot objects (never `delete`); hoist static collections/regexes; `Map`/`Set` lookups; delegate list events; `{ passive: true }` on scroll/wheel/touch; throttle/chunk `> 50ms` work; incremental list updates; component `AbortController`, clear timers/observers/streams/unlisteners, `URL.revokeObjectURL`, `WeakMap`/`WeakSet` DOM metadata, post-`await` disposal/abort/epoch guards.
- `P-LOOP-COMPLEXITY`, `P-LOOP-MODULARITY`, `P-FLAT-CONTROL-FLOW`, `P-FLATTEN-BUILD`, `P-FUNCTIONAL-COMBINATORS`, `P-STRICT-TYPES`, `P-GLOBAL-ERROR-BOUNDARY`, `P-ERR-PRESERVE`: Nested loops are permitted when datasets are bounded or clearer than artificial extraction, provided `O(n * m)` runtime is evaluated deliberately on large vaults (prefer `Map`/`Set` when unbounded or hot); treat `<= 3` indent as a guideline (4th level acceptable for cohesion) and `> 25`L loops as a review cue (split only for self-contained sub-tasks); central command/event/message dispatchers and cohesive builders may exceed `40`L when clearer than fragmented helpers; no mutable globals; `Number.isFinite`/`isSafeInteger`/radix `10`; never swallow errors or leave unhandled rejections; preserve `{ cause: error }`.

## 5. Testing
Load [references/performance-and-testing.md](references/performance-and-testing.md) for the `M-*` catalog.
- `P-TEST-MIRROR`, `M-EXHAUSTIVE-STATE-TESTS`, `M-FALLBACK-TESTS`, `M-EXTREME-BOUND-TESTS`, `M-XSS-PROTO-INJECT-TESTS`, `M-LIFECYCLE-ASYNC-TESTS`: Deterministic parallel-safe mirrored tests; semantic assertions with context strings.
