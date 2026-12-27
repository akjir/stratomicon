# JavaScript Security Reference

Details for Section 3 of [SKILL.md](../SKILL.md).

## 1. DOM XSS & Dynamic Code (`P-NO-INNER-HTML`, `P-NO-DYNAMIC-CODE`)
- Forbid untrusted input to `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `document.writeln`, `iframe.srcdoc`, `Range.createContextualFragment`.
- Construct DOM via `document.createElement`, `textContent`, `replaceChildren`, validated `setAttribute`, `classList`; forbid inline `on*` (use `addEventListener`).
- Treat untrusted SVG as executable: never inject raw SVG; use trusted static templates or safe DOM nodes without `<script>` or `on*`.
- Forbid `eval()`, `new Function()`, string `setTimeout()`/`setInterval()`; validate `JSON.parse()` schema/types/bounds; stay strict-CSP safe (no `unsafe-inline`/`unsafe-eval`).
- Guard against W3C CSP Level 3 `blob:` document inheritance: `<iframe sandbox="allow-scripts">` loaded via a `blob:` HTML URL inherits the creator document's CSP and enforces both the inherited host CSP and the iframe's `<meta http-equiv="Content-Security-Policy">` simultaneously, silently blocking inline bootstrap scripts and `blob:` ES module imports under strict host CSPs (invisible in Node mocks or un-CSP'd dev servers). Serve sandboxed plugin loaders from a dedicated static custom-protocol or static-origin route with a runtime-hashed CSP, exact origin+path URL allowlist (rejecting query strings, fragments, and userinfo), and a nonce-authenticated `postMessage` bootstrap handshake (`event.origin === "null"` and `event.source === iframe.contentWindow`).

## 2. Prototype Pollution, Clobbering & URLs (`P-PROTO-SAFE`, `P-TRANSPORT-SECURITY`)
- Use `Map`/`Set`/`Object.create(null)` for untrusted keys; on plain objects reject `__proto__`, `constructor`, `prototype` and guard reads with `Object.hasOwn` (no unguarded `for...in`).
- Defend DOM clobbering: never rely on bare global DOM IDs; verify `!(value instanceof Node)` and `typeof` on shared/global reads.
- Validate `href`, `src`, `action`, `formAction`, `window.open`, `location` via `new URL(input, base)` + allowlist (`https:`, `http:`, verified app schemes); reject `javascript:`, `vbscript:`, untrusted `data:`/`blob:`, userinfo (`user:pass@host`), protocol-relative `//host`.
- Set `rel="noopener noreferrer"` on external `target="_blank"` links and `"noopener,noreferrer"` in `window.open`; in `postMessage`/`MessageChannel` verify exact `event.origin` (never send secrets to `"*"`) and validate `event.data`.

## 3. ReDoS, Randomness & Secrets (`P-BOUND-ALLOC`, `P-NO-REDOS`, `P-SECRET-HYGIENE`)
- Enforce `MAX_*` length/byte/cardinality bounds BEFORE regexes, parsers, or allocations; forbid nested quantifiers `(a+)+`, overlapping alternations `(a|a)+`, unbounded greedy spans (prefer linear `indexOf`/`startsWith`/`slice`).
- Use `crypto.getRandomValues()`/`crypto.randomUUID()` over `Math.random()`. Never hardcode secrets, store secrets in `localStorage`/`sessionStorage`, expose secrets/`Authorization`/raw stacks, or leave `console.log`/`console.info` in prod UI.
