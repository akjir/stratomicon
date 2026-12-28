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
- `P-NO-INNER-HTML`, `P-NO-DYNAMIC-CODE`, `P-PROTO-SAFE`, `P-TRANSPORT-SECURITY`, `P-BOUND-ALLOC`, `P-NO-REDOS`, `P-SECRET-HYGIENE`: forbid HTML sinks (`innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`srcdoc`), inline `on*`, raw untrusted SVG, `eval`/`new Function`/string timers; guard prototype keys (`__proto__`/`constructor`/`prototype`) and DOM clobbering; validate URLs (`new URL` + allowlist) and `postMessage` `event.origin`; check `MAX_*` before regex/parse/alloc; use `crypto` randomness; no secrets or prod `console.log`/`console.info`.

## 4. Performance, Disposal, Loops & Errors
Load [references/performance-and-testing.md](references/performance-and-testing.md) for detailed rules and Pragmatic Boundary.
- `P-BATCH-DOM`, `P-ZERO-ALLOC`, `P-MONOMORPHIC-SHAPES`, `P-NO-QUADRATIC`, `P-EVENT-PERF`, `P-LAZY-LISTS`, `P-DISPOSE-RESOURCES`: batch layout reads before writes, `DocumentFragment`/`replaceChildren`, monomorphic shapes, `Map`/`Set` lookups, passive scroll/wheel/touch listeners, component `AbortController`, deterministic timer/observer/stream/port/unlistener/ObjectURL disposal, `WeakMap` DOM metadata, post-`await` disposal/abort/epoch guards.
- `P-LOOP-COMPLEXITY`, `P-LOOP-MODULARITY`, `P-FLAT-CONTROL-FLOW`, `P-FLATTEN-BUILD`, `P-FUNCTIONAL-COMBINATORS`, `P-STRICT-TYPES`, `P-GLOBAL-ERROR-BOUNDARY`, `P-ERR-PRESERVE`: evaluate `O(n * m)` loops on large vaults, prefer early exits and flat `for..of`, no mutable globals, `Number.isFinite`/`isSafeInteger`/radix `10`, never swallow errors or leave unhandled rejections, preserve `{ cause: error }`.

## 5. Testing
Load [references/performance-and-testing.md](references/performance-and-testing.md) for the `M-*` catalog.
- `P-TEST-MIRROR`, `M-EXHAUSTIVE-STATE-TESTS`, `M-FALLBACK-TESTS`, `M-EXTREME-BOUND-TESTS`, `M-XSS-PROTO-INJECT-TESTS`, `M-LIFECYCLE-ASYNC-TESTS`: Deterministic parallel-safe mirrored tests; semantic assertions with context strings. Never pass DOM/mock nodes or cyclic/large object graphs directly to `node:assert/strict` `equal`/`strictEqual`/`deepEqual` (project to booleans or primitives first to prevent quadratic off-heap `myersDiff` OOM crashes).
