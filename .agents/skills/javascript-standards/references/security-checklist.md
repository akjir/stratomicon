# JavaScript Security Reference

Details for Section 3 of [SKILL.md](../SKILL.md).

## 1. DOM XSS, Dynamic Code & CSP (`P-NO-INNER-HTML`, `P-NO-DYNAMIC-CODE`)
- **Forbidden sinks:** Never pass untrusted input to `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `document.writeln`, `iframe.srcdoc`, or `Range.createContextualFragment`.
- **Safe DOM & SVG:** Build DOM via `createElement`, `textContent`, `replaceChildren`, validated `setAttribute`, and `classList`; forbid inline `on*` (use `addEventListener`). Treat untrusted SVG as executable; allow only trusted static templates or safe nodes without `<script>`/`on*`.
- **No dynamic code:** Forbid `eval()`, `new Function()`, and string `setTimeout()`/`setInterval()`; validate `JSON.parse()` schema/types/bounds; stay strict-CSP safe (no `unsafe-inline`/`unsafe-eval`).
- **CSP Level 3 `blob:` iframe trap:** `<iframe sandbox="allow-scripts">` loaded via a `blob:` HTML URL inherits host CSP and enforces host + `<meta>` CSPs simultaneously, blocking inline bootstrap scripts and `blob:` ES module imports under strict host CSPs.
- **Safe sandbox loader:** Serve sandbox loaders from a dedicated static origin/scheme route with a runtime-hashed CSP, exact origin+path allowlist (no query/fragment/userinfo), and nonce-authenticated `postMessage` handshake (`event.origin === "null"` and `event.source === iframe.contentWindow`).

## 2. Prototype Pollution, Clobbering & URLs (`P-PROTO-SAFE`, `P-TRANSPORT-SECURITY`)
- **Prototype & clobbering:** Use `Map`/`Set`/`Object.create(null)` for untrusted keys; reject `__proto__`/`constructor`/`prototype`, guard reads with `Object.hasOwn`, and verify `!(value instanceof Node)` on shared globals.
- **URL validation:** Validate `href`, `src`, `action`, `formAction`, `window.open`, and `location` via `new URL(input, base)` + scheme allowlist (`https:`, `http:`, verified app schemes); reject `javascript:`, `vbscript:`, untrusted `data:`/`blob:`, userinfo, and `//host`.
- **Window & messaging:** Set `rel="noopener noreferrer"` on external `target="_blank"` links and `"noopener,noreferrer"` on `window.open`; verify exact `event.origin` in `postMessage`/`MessageChannel` (never send secrets to `"*"`) and validate `event.data`.

## 3. ReDoS, Randomness & Secrets (`P-BOUND-ALLOC`, `P-NO-REDOS`, `P-SECRET-HYGIENE`)
- **Bounds & regex:** Enforce `MAX_*` length/cardinality bounds BEFORE regexes, parsers, or allocations; forbid nested quantifiers `(a+)+`, overlapping alternations `(a|a)+`, and unbounded greedy spans (prefer `indexOf`/`startsWith`/`slice`).
- **Randomness & secrets:** Use `crypto.getRandomValues()`/`crypto.randomUUID()` over `Math.random()`. Never hardcode secrets, store them in `localStorage`/`sessionStorage`, expose `Authorization`/raw stacks, or leave prod `console.log`/`console.info`.
