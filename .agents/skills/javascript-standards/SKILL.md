---
name: javascript-standards
description: Project-independent vanilla ES-module JS standards: DOM XSS/prototype/ReDoS/URL security, batched DOM, GC/disposal, clear control flow, layout, testing. Activate for .js/.mjs work.
---

# JavaScript Engineering Standards

Load on demand:
- [references/security-checklist.md](references/security-checklist.md): untrusted DOM/SVG, CSP `blob:` inheritance, prototype/clobbering, URLs, `postMessage`, ReDoS, secrets.
- [references/performance-and-testing.md](references/performance-and-testing.md): DOM batching, scroll/focus stability, GC, disposal, control flow, `M-*` tests.

## 1. Core & Hygiene
- **TDD & language (`P-TDD-FIRST`, `P-LANG-RULES`):** Red-Green-Refactor; concise factual English, zero emojis/filler; LF, single EOF newline, zero trailing space; `/** ... */` JSDoc and `//` (quirks only), forbid non-JSDoc `/* */`.
- **Cohesion (`P-VERTICAL-CLARITY`, `P-FILE-SIZE`):** Prefer flat flow (`<= 3` indent guideline, 4th ok for cohesion); split `.js`/`.mjs` strictly by responsibility (no test caps); forbid `export * from`; range-read large files.
- **Naming, docs & DAG (`P-NO-ABBREV-VARS`, `P-FN-DOCS`, `P-NO-DEAD-CODE`, `P-NO-IGNORE`, `P-ACYCLIC-DAG`):** No abbreviated vars (`i`,`j`,`x`,`y` ok); write JSDoc on public APIs/invariants; delete orphans immediately; zero prod `eslint-disable`/`@ts-ignore`; `0` import cycles.

## 2. ES-Module Layout & Idioms (`P-DIRECTIVES-ORDER`)
ES modules (strict mode, no global pollution), 4-space indent, 5-part order:
1. Module `/** ... */` JSDoc (below license header + blank line).
2. Sorted `import`s (built-in/external, blank line, relative `./`/`../` ASCII-sorted; named imports; no `export * from`).
3. Sorted `UPPER_SNAKE_CASE` constants and hoisted static `Set`/`Map`/`RegExp`.
4. Sorted classes (`export` first): `#field` + constructor (fixed property order), sorted getters/setters, public methods, private methods.
5. Sorted module functions (`export` first).

Default `const` (`let` only if reassigned, no `var`, no implicit `undefined`); `===`/`!==`; treat caller objects/arrays read-only unless contract mutates; `Object.freeze` static tables; use `Map`/`Set` for dynamic keys.

## 3. Security, Performance & Errors
- **Security ([security-checklist.md](references/security-checklist.md)):** Forbid HTML sinks (`innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`/`srcdoc`), inline `on*`, raw SVG, `eval`/`new Function`/string timers, secrets, and prod `console.log`.
- **Validation:** Guard prototype keys and DOM clobbering; validate URLs and `postMessage` `event.origin`; check `MAX_*` before regex/parse; use `crypto` randomness.
- **Performance & disposal ([performance-and-testing.md](references/performance-and-testing.md)):** Batch layout reads before writes; use `DocumentFragment`/`replaceChildren`, monomorphic shapes, `Map`/`Set`, passive listeners, `AbortController`, full disposal, `WeakMap`, and post-`await` guards.
- **Control flow & errors:** Check `O(n * m)` loops on large inputs, prefer early exits and flat `for..of`, validate numbers via `Number.isFinite`/`isSafeInteger`/radix `10`, preserve `{ cause: error }`, and never leave empty `catch {}` or unhandled rejections.

## 4. Testing (`P-TEST-MIRROR`, `M-*`)
- **Catalog:** Load [references/performance-and-testing.md](references/performance-and-testing.md) Sec 4 for `M-*` edge cases (state, bounds, XSS/proto, lifecycle async) and scroll-regression tests.
- **`node:assert/strict` OOM guardrail (SSOT reminder):** Never pass DOM/mock nodes or cyclic graphs to `assert.equal`/`strictEqual`/`deepEqual` (`myersDiff` allocates `O(L^2)` off-heap memory on failure). Project to primitives first (`local-oom-guardrails` + `check-rules.py --audit-diff`).
