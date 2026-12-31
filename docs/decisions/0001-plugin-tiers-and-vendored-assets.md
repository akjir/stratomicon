# ADR 0001: Three-Tier Plugin Ownership, Block Naming, and Vendored Assets

**Date:** 2026-12-09
**Status:** Accepted

## Context

Stratomicon separates rule-blind `.nom` storage (`stratomicon-core`) from schemas (`STRAT-RULESET 0.5.0`) and UI renderers (`STRAT-PLUGIN 0.4.0`). Bundling third-party tools (e.g. Mermaid diagrams) as Core plugins creates three risks:

1. **Spec bloat:** Adding tool-specific blocks to `STRAT-DOC` ([strat-document-spec.md](../specs/strat-document-spec.md)) or `app-docs` couples the universal format to third-party ecosystems.
2. **Directive lock-in:** Unprefixed `namespace core` directives cannot move to `origin external` without breaking existing `.nom` files (`STRAT-RULESET-010`).
3. **Footprint & supply-chain drift:** Heavy third-party JS libraries imported into the main Shell ES Module Map stay pinned in WebView memory after disabling, and unverified vendored files violate license hygiene and `P-MINIMAL-DEPS`.

## Decision

### 1. Three-Tier Plugin Ownership Model

| Tier | Provenance | Toggleable | Spec Ownership | Third-Party `vendor/` |
| :--- | :--- | :--- | :--- | :--- |
| **Tier 1: Mandatory Core (`app-*`)** | `origin core`, `required true` | No (`RequiredPluginCannotBeDisabled`) | Baseline specs (`STRAT-DOC` via `app-docs`, `app-log`, `app-sync`) | Forbidden |
| **Tier 2: Optional Core** | `origin core`, `required false` | Yes (`Settings -> Plugins`) | Excluded from mandatory `STRAT-DOC`; documented in plugin `README.md` & `docs/guides/plugins.md` | Permitted with user approval + `vendor/` manifest |
| **Tier 3: External** | `origin external` | Yes (opt-in trust) | Self-contained outside core specs | Permitted (`vendor/` convention recommended) |

- Optional Core plugins (`app-media`, `app-gallery`, `app-pdf`, `app-table`) MUST NOT add blocks to mandatory `STRAT-DOC` or `plugins/core/app-docs/`.
- `app-media` owns prefixed `app-media::image` and `app-media::video` (`namespace app-media`, external-plugin parity); `app-gallery` declares `requires app-media`; Mermaid lives in standalone Tier 3 plugin `stratomicon-mermaid`.

### 1.1 Code Auditability vs Technical Runtime Isolation

Orthogonal `PluginTrustProfile` matrix:

| Category | Execution Model | Technical Isolation | Code Auditability | Trust Requirement |
| :--- | :--- | :--- | :--- | :--- |
| **Verified Core** | `core_integrated` | `none` (SHA-256 whitelisted) | Plain JS/CSS and/or WASM | `built_in_trusted` |
| **Declarative external** | `declarative_only` | `data_model_only` (zero code) | `declarative_data` | `minimal_data_only` |
| **External WASM-only** | `wasm_sandbox` | `wasm_sandbox` (memory + fuel) | `opaque_binary` | `explicit_wasm_opt_in` |
| **External JS-UI** | `isolated_iframe_context` | `iframe_sandbox` (`<iframe sandbox="allow-scripts">`, strict CSP, `plugin-bridge/1` RPC; no host DOM/tokens/Tauri) | `inspectable_script` or `mixed_script_and_opaque_wasm` | `explicit_user_trust` |
| **Native *(Unsupported)*** | Native process | None | Opaque binary | Separate trust decision (unsupported) |

- External JS UI plugins run solely inside `<iframe sandbox="allow-scripts">` over `plugin-bridge/1` `MessageChannel` RPC (never main-realm `import()`).
- UI warnings and docs MUST disclose remaining risks: isolated plugins can exercise granted permissions and spoof UI inside their own panel.

### 2. Directive Naming (`<plugin_id>::<noun>`)

Optional Core (`!required`) and External plugins defining `.nom` entities/blocks MUST use `<plugin_id>::<noun>` (e.g. `app-media::image`, `app-media::video`, `stratomicon-mermaid::diagram`), enforced by `stratomicon-plugin` (`InvalidDirectiveNamespace`) and compiled under `(RulesetOrigin::External, plugin_id)`:
- Distinguishes optional/third-party blocks from `STRAT-DOC`.
- Preserves lossless Tier 2 <-> Tier 3 portability without vault migration (`STRAT-RULESET-010`).
- Lets `app-docs` display the owning `<plugin_id>::` prefix when uninstalled.

### 3. Zero-Footprint Unloading & Heavy Runtime Isolation

- Handler-only plugins (`file_handler`, `entity_handler`, `block_handler`, zero `ui_slot`) stay lazy (`shouldActivateUiPlugin === false`).
- Heavy third-party JS runtimes isolate in an on-demand hidden `<iframe>` with zero-exfiltration CSP (`default-src 'none'; img-src 'none'; media-src 'none'; connect-src 'none'; object-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'`), authenticated `MessagePort`, and `disposePluginRuntime()` / `trimPluginMemory()`.
- Untrusted SVGs pass host `DOMParser` sanitization (normalizing CSS comments/escapes before stripping external URLs and `@import`/`@font-face`, inert `text/html` fallback for `<br>`/`<hr>` `<foreignObject>`, per-mount SVG `id` scoping) and mount in an open `ShadowRoot`.
- Disable, hash reload, vault close, `trimMemory`, or idle teardown synchronously aborts active mounts before `disposePluginRuntime()`, guards queued renders with a monotonic generation, and tears down the iframe (`port.close()`, `iframe.src = "about:blank"`, DOM removal) for full GC reclamation.

### 4. Vendored Third-Party Assets (`vendor/`)

- Permitted ONLY under `plugins/core/<id>/vendor/` (with user approval, `P-MINIMAL-DEPS`) and `plugins/examples/<id>/vendor/`; forbidden in `frontend/` and `crates/`.
- Must ship `THIRD_PARTY_NOTICES.json` (package, exact SemVer, GPL-3.0-compatible SPDX: `MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `0BSD`, `MPL-2.0`, bundled license path, `https://` upstream URL, SHA-256 per file).
- `scripts/check-rules.py` validates manifest, SHA-256, SPDX allowlist, `MAX_PLUGIN_ASSET_BYTES` (`4 MiB`), and entry cap (`<= 512`) while exempting verified `vendor/` from GPL headers and sink regexes; `jsconfig.json` excludes `plugins/**/vendor/**`.

### 5. Unsupported / Disabled-Plugin Blocks

- Shell exposes read-only inactive metadata (`resolveInactiveBlockHandler` / `resolveInactiveEntityHandler`) without activating the plugin.
- `app-docs` renders a read-only fallback card showing inactive plugin status (**Open plugin settings**) or `<plugin_id>::` prefix while preserving raw Layer 1 fields (`NOM-EXT-001`).

## Consequences

- `STRAT-DOC` stays minimal and independent of external ecosystems.
- Disabling Optional Core or External plugins restores the baseline lean memory footprint.
- All Core Optional and External block plugins follow one machine-verified blueprint.
