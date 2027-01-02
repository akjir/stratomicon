# JavaScript Security Reference

Details for Section 3 of [SKILL.md](../SKILL.md).

## 1. DOM XSS, Dynamic Code & CSP (`P-NO-INNER-HTML`, `P-NO-DYNAMIC-CODE`)
- **Forbidden sinks:** Never pass untrusted input to `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `document.writeln`, `iframe.srcdoc`, or `Range.createContextualFragment`.
- **Safe DOM & SVG:** Build DOM via `createElement`, `textContent`, `replaceChildren`, validated `setAttribute`, and `classList`; forbid inline `on*` (use `addEventListener`). Treat untrusted SVG as executable; allow only trusted static templates or safe nodes without `<script>`/`on*`.
- **No dynamic code:** Forbid `eval()`, `new Function()`, and string `setTimeout()`/`setInterval()`; validate `JSON.parse()` schema/types/bounds; stay strict-CSP safe (no `unsafe-inline`/`unsafe-eval`).
- **CSP Level 3 `blob:` iframe trap:** `<iframe sandbox="allow-scripts">` loaded via a `blob:` HTML URL inherits host CSP and enforces host + `<meta>` CSPs simultaneously, blocking inline bootstrap scripts and `blob:` ES module imports under strict host CSPs.
- **Safe sandbox loader:** Serve sandbox loaders from a dedicated static origin/scheme route with a runtime-hashed CSP, exact origin+path allowlist (no query/fragment/userinfo), and nonce-authenticated `postMessage` handshake (`event.origin === "null"` and `event.source === iframe.contentWindow`).
- **Media Blob & iframe hardening (`media_security.js`, `PluginMediaUrlPool`, `app-pdf`):** Pass `maxBase64Bytes` (pre-decode char cap + post-decode byte cap) and `validateDecodedBytes(bytes, payloadMime)` magic-byte sniffing to `PluginMediaUrlPool` (`frontend/shared/plugin_media_urls.js`) via `plugins/core/app-media/ui/media_security.js` to block active XML/HTML/unverified SVG `blob:` URLs (`text/html`, `application/xhtml+xml`, `application/xml`, `text/xml`, `image/svg+xml`, JS MIME types). Never list `.svg`/XML MIME types in extension-fallback maps (`DEFAULT_MIME_BY_EXTENSION`), or rejecting a declared MIME falls through to extension lookup; require explicit byte-sniffed `validateDecodedBytes` approval before minting an `image/svg+xml` `blob:` URL. Strip Base64 whitespace (`\s+`) BEFORE computing compact length or decoding magic-byte prefixes. Set `frame.referrerPolicy = "no-referrer"` + `referrerpolicy="no-referrer"` on PDF preview `<iframe>`s (`plugins/core/app-pdf/ui/pdf_viewport.js`). Clamp `<canvas>` export dimensions proportionally via `clampCanvasExportDimensions` (`8192` px max edge, `33_554_432` px / `33.5M` px max area ~= `128 MiB` RGBA).

## 2. Prototype Pollution, Clobbering & URLs (`P-PROTO-SAFE`, `P-TRANSPORT-SECURITY`)
- **Prototype & clobbering:** Use `Map`/`Set`/`Object.create(null)` for untrusted keys; reject `__proto__`/`constructor`/`prototype`, guard reads with `Object.hasOwn`, and verify `!(value instanceof Node)` on shared globals.
- **URL validation:** Validate `href`, `src`, `action`, `formAction`, `window.open`, and `location` via `new URL(input, base)` + scheme allowlist (`https:`, `http:`, verified app schemes); reject `javascript:`, `vbscript:`, untrusted `data:`/`blob:`, userinfo, and `//host`.
- **Window & messaging:** Set `rel="noopener noreferrer"` on external `target="_blank"` links and `"noopener,noreferrer"` on `window.open`; verify exact `event.origin` in `postMessage`/`MessageChannel` (never send secrets to `"*"`) and validate `event.data`.

## 3. ReDoS, Randomness & Secrets (`P-BOUND-ALLOC`, `P-NO-REDOS`, `P-SECRET-HYGIENE`)
- **Bounds & regex:** Enforce `MAX_*` length/cardinality bounds BEFORE regexes, parsers, or allocations; forbid nested quantifiers `(a+)+`, overlapping alternations `(a|a)+`, and unbounded greedy spans (prefer `indexOf`/`startsWith`/`slice`).
- **Randomness & secrets:** Use `crypto.getRandomValues()`/`crypto.randomUUID()` over `Math.random()`. Never hardcode secrets, store them in `localStorage`/`sessionStorage`, expose `Authorization`/raw stacks, or leave prod `console.log`/`console.info`.
