# ADR 0001: Three-Tier Plugin Ownership, Block Naming, and Vendored Assets

**Date:** 2026-12-09
**Status:** Accepted

## Context

Stratomicon separates rule-blind `.nom` storage (`stratomicon-core`) from concrete schemas (`STRAT-RULESET 0.5.0`) and UI renderers (`STRAT-PLUGIN 0.4.0`). Integrating third-party tools such as Mermaid diagrams as bundled Core plugins creates three architectural risks if left uncodified:

1. **Specification bloat:** Adding tool-specific blocks to `STRAT-DOC` ([strat-document-spec.md](../specs/strat-document-spec.md)) or `plugins/core/app-docs/rulesets/document.nom` couples the universal document format to third-party ecosystems.
2. **Directive lock-in:** Unprefixed directives under `namespace core` cannot move cleanly to `origin external` without breaking existing `.nom` files under `STRAT-RULESET-010`.
3. **Runtime footprint and supply-chain drift:** Heavy third-party JS libraries loaded directly into the main App Shell JS realm stay pinned in the WebView ES Module Map even after disabling a plugin, and unverified vendored files violate license hygiene and `P-MINIMAL-DEPS`.

## Decision

### 1. Three-Tier Plugin and Specification Ownership Model

Every Stratomicon plugin belongs to exactly one of three tiers:

| Tier | Manifest Provenance | Toggleable | Spec Ownership | Third-Party `vendor/` |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1: Mandatory Core (`app-*`)** | `origin core`, `required true` | No (`RequiredPluginCannotBeDisabled`) | Owns baseline specs (`STRAT-DOC` via `app-docs`, `logging` via `app-log`, sync via `app-sync`, workspace shell) | Forbidden |
| **Tier 2: Optional Core** | `origin core`, `required false` | Yes (Settings -> Plugins) | Excluded from mandatory `STRAT-DOC` core blocks; documented in `plugins/core/<id>/README.md` and `docs/guides/plugins.md` | Permitted with explicit user approval and `vendor/` manifest |
| **Tier 3: External** | `origin external` | Yes (opt-in trust policy) | Self-contained outside Stratomicon core specs | Permitted (`vendor/` convention recommended) |

Optional Core plugins (`app-media`, `app-gallery`, `app-pdf`, and first-party integrations such as `app-table`) MUST NOT add domain entities or blocks to `STRAT-DOC`'s mandatory core set or `plugins/core/app-docs/`. Under this tier model, `app-media` operates as an Optional Core plugin owning the prefixed `app-media::image` and `app-media::video` blocks (`plugins/core/app-media/rulesets/media.nom` under `namespace app-media`) with strict external-plugin parity, while `app-gallery` operates as an Optional Core plugin declaring `requires app-media`. Mermaid diagrams were extracted under this tier model into the standalone Tier 3 external plugin repository `stratomicon-mermaid`.

### 1.1 Separation of Code Auditability and Technical Runtime Isolation

Ownership tiers (`Core` vs `External`) are complemented by an orthogonal trust profile (`PluginTrustProfile`) separating **execution model**, **technical runtime isolation**, **code auditability**, and **trust requirements**:

| Plugin Category | Execution Model | Technical Isolation | Code Auditability | Trust Requirement |
| :--- | :--- | :--- | :--- | :--- |
| **Verified Core** | `core_integrated` | `none` (part of application, SHA-256 whitelisted) | Plain-text JS/CSS and/or compiled WASM | `built_in_trusted` |
| **Declarative external** | `declarative_only` | `data_model_only` (no executable code) | `declarative_data` | `minimal_data_only` |
| **External WASM-only** | `wasm_sandbox` | `wasm_sandbox` (high: memory + fuel sandbox) | `opaque_binary` | `explicit_wasm_opt_in` |
| **External JS-UI (with or without WASM)** | `isolated_iframe_context` | `iframe_sandbox` (medium: `<iframe sandbox="allow-scripts">` + strict CSP + host-enforced `plugin-bridge/1` `ScopedPluginTransport` RPC; no host DOM, session tokens, or direct Tauri IPC) | `inspectable_script` or `mixed_script_and_opaque_wasm` | `explicit_user_trust` |
| **Native extensions *(Future, unsupported)*** | Native process code | None (no process isolation) | Opaque native binary | Separate explicit trust decision (not supported) |

All external JavaScript UI plugins execute inside isolated `<iframe sandbox="allow-scripts">` contexts communicating solely over permission-checked `plugin-bridge/1` `MessageChannel` RPC (never via main-realm ES-module `import()`). Verified Core plugins remain directly integrated in the App Shell, and declarative-only plugins (including `.nom` views) execute zero JavaScript. UI labels, warnings, and documentation MUST continue disclosing remaining risks honestly: isolated external UI plugins can still exercise explicitly granted permissions and control content (including potential UI spoofing) inside their own panel.

### 2. Directive Naming Blueprint (`<plugin_id>::<noun>`)

All Optional Core plugins (`origin == Core && !required`) and External plugins defining `.nom` entities or Top-Level Blocks MUST name directives using `<plugin_id>::<noun>` (for example `app-media::image`, `app-media::video`, `stratomicon-mermaid::diagram`, `acme::card`), enforced identically by `stratomicon-plugin` (`InvalidDirectiveNamespace`) and compiled by `stratomicon-core` under `(RulesetOrigin::External, plugin_id)`:

- Visually distinguishes optional or third-party blocks from universal `STRAT-DOC` blocks.
- Preserves lossless portability between Tier 2 (Optional Core) and Tier 3 (External) without vault migration under `STRAT-RULESET-010`.
- Allows the App Shell and `app-docs` to surface the probable owning plugin prefix when a `.nom` file is opened on a device where the providing plugin is not installed.

### 3. Zero-Footprint Plugin Unloading and Isolated Heavy Runtimes

- Handler-only plugins (`file_handler`, `entity_handler`, `block_handler` with zero `ui_slot`) MUST remain lazy at startup (`shouldActivateUiPlugin === false`).
- Plugins wrapping large third-party JS runtimes (such as Mermaid) MUST NOT import the heavy library into the main App Shell ES Module Map. They MUST isolate the engine inside an on-demand hidden `<iframe>` realm declaring a strict zero-exfiltration `<meta http-equiv="Content-Security-Policy">` (`default-src 'none'; img-src 'none'; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`), communicating over an authenticated `MessageChannel` `MessagePort`, and exporting `disposePluginRuntime()` and `trimPluginMemory()`.
- Rendered untrusted SVGs MUST pass host `DOMParser` sanitization (normalizing CSS comments and CSS backslash escapes before stripping external URLs and `@import`/`@font-face`, supporting HTML5 `<br>`/`<hr>` `<foreignObject>` labels via safe inert `text/html` fallback, and scoping internal SVG `id` attributes uniquely per mount) and mount inside an open `ShadowRoot` so SVG `<style>` and `@keyframes` cannot leak into the App Shell Light DOM.
- Disabling any plugin (Core Optional or External), reloading on package-hash change, closing a vault, triggering background `trimMemory`, or idling with zero mounted instances MUST synchronously abort active mounts BEFORE running `disposePluginRuntime()`, guard queued renders with a monotonic runtime generation against post-dispose iframe respawns, and tear down the isolated realm (`port.close()`, `iframe.src = "about:blank"`, DOM removal) so WebView garbage collection reclaims 100% of the third-party heap.

### 4. Vendored Third-Party Asset Governance (`vendor/`)

- Vendored third-party runtime assets are permitted ONLY under `plugins/core/<id>/vendor/` (after explicit user approval per `P-MINIMAL-DEPS`) and `plugins/examples/<id>/vendor/`. They are forbidden under `frontend/` and `crates/`.
- Every `vendor/` directory MUST contain `THIRD_PARTY_NOTICES.json` recording package name, exact pinned SemVer version, GPL-3.0-compatible SPDX license (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `0BSD`, or `MPL-2.0`), bundled license file path, upstream `https://` source URL, and exact SHA-256 hex digest for every vendored artifact.
- `scripts/check-rules.py` enforces manifest completeness, SHA-256 integrity, SPDX license allowlist, per-file `MAX_PLUGIN_ASSET_BYTES` (`4 MiB`), and package entry cap (`<= 512`) while exempting verified `vendor/` files from first-party GPL-3.0 SPDX headers and first-party JS sink regex checks.
- `jsconfig.json` excludes `plugins/**/vendor/**` from static JSDoc/TS checking.

### 5. Unsupported and Disabled-Plugin Block Presentation

When no active `block_handler` (or `entity_handler`) claims a node and no active `STRAT-RULESET` rule governs it:

- The App Shell exposes read-only inactive-handler metadata (`shell.nomViews.resolveInactiveBlockHandler` / `resolveInactiveEntityHandler`) from discovered plugin descriptors without activating the plugin.
- `app-docs` renders a visually distinct non-editable read-only fallback card with a notice banner identifying the exact inactive plugin and status (with a direct **Open plugin settings** button), or the `<plugin_id>::` directive prefix when uninstalled, blocking visual inline edit while preserving all raw Layer 1 `.nom` fields losslessly for Raw `.nom` editing (`NOM-EXT-001`).

## Consequences

- `STRAT-DOC` stays minimal, stable, and independent of external ecosystems.
- Disabling Optional Core or External plugins returns Stratomicon to its baseline lean runtime memory footprint.
- Future Core Optional and External block plugins follow one codified, machine-verified blueprint.
