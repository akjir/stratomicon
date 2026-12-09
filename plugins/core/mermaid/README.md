# Mermaid Diagrams Core Plugin

Optional Core plugin (`id: mermaid`, `required: false`) that adds the `mermaid_diagram` Top-Level building block to `.nom` entities without modifying `STRAT-DOC` (`app-base/rulesets/document.nom`).

## Block Schema

Defined in `rulesets/mermaid.nom` (`STRAT-RULESET 0.5.0`):

- **Directive:** `mermaid_diagram` (`applies_to *`)
- **`body`** (required `string`): Verbatim Mermaid diagram source text (default: `"flowchart TD\n    A[Start] --> B[End]"`).
- **`caption`** (optional `string`, `0..=256` Unicode scalars): Short diagram caption displayed below the rendered diagram.

## Architecture and Memory Lifecycle

- **Zero startup cost:** The plugin declares no `ui_slot` and is not `required`. Its UI module loads only when a `.nom` document containing a `mermaid_diagram` block opens.
- **Isolated render realm:** Mermaid executes exclusively inside a hidden, sandboxed `<iframe>` (`ui/mermaid-sandbox.html` + `ui/mermaid-sandbox.js`) over a private `MessageChannel` `MessagePort`. The main App Shell JS realm never imports `vendor/mermaid.esm.min.mjs`.
- **Clean unload:** Disabling the plugin in **Settings > Plugins**, closing the vault, idling with zero mounted diagram blocks, or background memory trimming synchronously aborts active mounts, increments the runtime generation to prevent queued renders from respawning iframes, and invokes `disposePluginRuntime()` / `trimPluginMemory()`, closing the `MessagePort`, navigating the `<iframe>` to `about:blank`, detaching it from the DOM, and clearing the bounded SVG cache so WebView garbage collection reclaims the entire Mermaid heap and module map.
- **Defense in depth:** `ui/mermaid-sandbox.html` enforces a strict zero-exfiltration `<meta http-equiv="Content-Security-Policy">` (`default-src 'none'; img-src 'none'; media-src 'none'; connect-src 'none'`), Mermaid runs with `securityLevel: "strict"` and DOMPurify `FORBID_TAGS` blocking media/active tags, the host parses returned SVG via inert `DOMParser` (with safe `text/html` fallback for HTML5 `<br>`/`<hr>` `<foreignObject>` labels), normalizes CSS comments and backslash escapes before stripping unsafe elements/URLs/at-rules, scopes every internal SVG `id` uniquely per mount, and mounts the final SVG inside an open `ShadowRoot` to trap `<style>` and `@keyframes`.

## Vendored Third-Party Assets

`vendor/` contains the verbatim official ESM distribution of `mermaid@12.4.1` (`MIT`), tracked with exact SHA-256 digests in `vendor/THIRD_PARTY_NOTICES.json` and bundled with `vendor/LICENSE-mermaid`.

To reproduce the vendored files offline from npm:

```bash
npm pack mermaid@12.4.1
tar -xzf mermaid-12.4.1.tgz
# Copy package/LICENSE -> vendor/LICENSE-mermaid
# Copy package/dist/mermaid.esm.min.mjs -> vendor/mermaid.esm.min.mjs
# Copy package/dist/chunks/mermaid.esm.min/*.mjs -> vendor/chunks/mermaid.esm.min/
# Regenerate vendor/THIRD_PARTY_NOTICES.json SHA-256 digests and run python3 scripts/check-rules.py
```
