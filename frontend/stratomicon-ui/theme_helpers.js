// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `STRAT-UI` Tier 2 design token catalog, canonical z-index tiers, live computed token
 * readers for Canvas/SVG/Shadow DOM renderers, and plugin-prefixed CSS class scoping helpers.
 */

const ALLOWED_TOKEN_VARS = new Set();
const PLUGIN_CLASS_PART_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PLUGIN_PREFIX_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const SHARED_THEME_TOKENS = Object.freeze({
    "--font-mono": 'ui-monospace, "JetBrains Mono", "Cascadia Code", monospace',
    "--font-sans": 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    "--radius": "8px",
    "--radius-sm": "6px",
});

export const UI_THEME_PALETTES = Object.freeze({
    dark: Object.freeze({
        "--accent": "#5e9ff8",
        "--accent-soft": "rgba(94, 159, 248, 0.15)",
        "--backdrop": "rgba(0, 0, 0, 0.54)",
        "--bg": "#0f1318",
        "--border": "#2a3442",
        "--border-subtle": "rgba(152, 164, 181, 0.14)",
        "--chrome-bg": "var(--surface)",
        "--danger": "#f27474",
        "--danger-soft": "rgba(242, 116, 116, 0.15)",
        "--font-mono": SHARED_THEME_TOKENS["--font-mono"],
        "--font-sans": SHARED_THEME_TOKENS["--font-sans"],
        "--on-accent": "#0f1318",
        "--on-danger": "#0f1318",
        "--radius": SHARED_THEME_TOKENS["--radius"],
        "--radius-sm": SHARED_THEME_TOKENS["--radius-sm"],
        "--scrim": "rgba(0, 0, 0, 0.34)",
        "--select-chevron":
            "url(\"data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='16'%20height='16'%20viewBox='0%200%2016%2016'%20fill='none'%20stroke='%2393a1b5'%20stroke-width='1.8'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Cpolyline%20points='4%206%208%2010%2012%206'/%3E%3C/svg%3E\")",
        "--shadow-popover": "0 10px 28px rgba(0, 0, 0, 0.42)",
        "--success": "#46be8a",
        "--success-soft": "rgba(70, 190, 138, 0.14)",
        "--surface": "#161b22",
        "--surface-alt": "#1c232d",
        "--surface-hover": "#232c39",
        "--template": "#ae89fa",
        "--template-soft": "rgba(174, 137, 250, 0.15)",
        "--text": "#e8edf4",
        "--text-muted": "#93a1b5",
        "--warn": "#e3aa4f",
        "--warn-soft": "rgba(227, 170, 79, 0.15)",
        "--workspace-bg": "var(--bg)",
    }),
    light: Object.freeze({
        "--accent": "#2260c4",
        "--accent-soft": "rgba(34, 96, 196, 0.11)",
        "--backdrop": "rgba(15, 23, 42, 0.32)",
        "--bg": "#f1f4f8",
        "--border": "#d5dde8",
        "--border-subtle": "rgba(24, 32, 44, 0.08)",
        "--chrome-bg": "var(--bg)",
        "--danger": "#b42c2c",
        "--danger-soft": "rgba(198, 57, 57, 0.11)",
        "--font-mono": SHARED_THEME_TOKENS["--font-mono"],
        "--font-sans": SHARED_THEME_TOKENS["--font-sans"],
        "--on-accent": "#ffffff",
        "--on-danger": "#ffffff",
        "--radius": SHARED_THEME_TOKENS["--radius"],
        "--radius-sm": SHARED_THEME_TOKENS["--radius-sm"],
        "--scrim": "rgba(15, 23, 42, 0.18)",
        "--select-chevron":
            "url(\"data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'%20width='16'%20height='16'%20viewBox='0%200%2016%2016'%20fill='none'%20stroke='%235a677a'%20stroke-width='1.8'%20stroke-linecap='round'%20stroke-linejoin='round'%3E%3Cpolyline%20points='4%206%208%2010%2012%206'/%3E%3C/svg%3E\")",
        "--shadow-popover": "0 10px 26px rgba(15, 23, 42, 0.14)",
        "--success": "#157347",
        "--success-soft": "rgba(21, 115, 71, 0.11)",
        "--surface": "#ffffff",
        "--surface-alt": "#f7f9fc",
        "--surface-hover": "#eef2f8",
        "--template": "#6942bf",
        "--template-soft": "rgba(105, 66, 191, 0.11)",
        "--text": "#161e2a",
        "--text-muted": "#5a677a",
        "--warn": "#8f5808",
        "--warn-soft": "rgba(143, 88, 8, 0.12)",
        "--workspace-bg": "var(--surface)",
    }),
});

export const UI_TOKENS = Object.freeze({
    accent: "--accent",
    accentSoft: "--accent-soft",
    backdrop: "--backdrop",
    bg: "--bg",
    border: "--border",
    borderSubtle: "--border-subtle",
    chromeBg: "--chrome-bg",
    danger: "--danger",
    dangerSoft: "--danger-soft",
    fontMono: "--font-mono",
    fontSans: "--font-sans",
    onAccent: "--on-accent",
    onDanger: "--on-danger",
    radius: "--radius",
    radiusSm: "--radius-sm",
    scrim: "--scrim",
    selectChevron: "--select-chevron",
    shadowPopover: "--shadow-popover",
    success: "--success",
    successSoft: "--success-soft",
    surface: "--surface",
    surfaceAlt: "--surface-alt",
    surfaceHover: "--surface-hover",
    template: "--template",
    templateSoft: "--template-soft",
    text: "--text",
    textMuted: "--text-muted",
    warn: "--warn",
    warnSoft: "--warn-soft",
    workspaceBg: "--workspace-bg",
});

for (const cssVar of Object.values(UI_TOKENS)) {
    ALLOWED_TOKEN_VARS.add(cssVar);
}

export const UI_Z_INDEX = Object.freeze({
    extensionOverlay: 1200,
    hostModal: 1220,
    local: 1,
    priorityTop: 1300,
    workspace: 20,
});

/**
 * Creates a validated plugin-prefixed CSS class and custom-property helper so plugins extend
 * `.skit-*` elements with `<plugin_id>-*` classes without colliding with host or peer selectors.
 * @param {string} rawPrefix Plugin prefix matching `[a-z][a-z0-9-]{0,31}`.
 * @returns {Readonly<UiStyleScope>}
 */
export function createStyleScope(rawPrefix) {
    const prefix = typeof rawPrefix === "string" ? rawPrefix.trim().toLowerCase() : "";
    if (!PLUGIN_PREFIX_PATTERN.test(prefix)) {
        throw new RangeError(
            "Style scope prefix must match [a-z][a-z0-9-]{0,31} (lowercase ASCII letters, digits, hyphens)."
        );
    }

    const formatClass = (rawPart) => {
        const part = typeof rawPart === "string" ? rawPart.trim().toLowerCase() : "";
        if (!PLUGIN_CLASS_PART_PATTERN.test(part)) {
            return "";
        }
        return `${prefix}-${part}`;
    };

    const className = (...parts) => {
        /** @type {Array<string>} */
        const resolved = [];
        for (const rawPart of parts) {
            const token = formatClass(rawPart);
            if (token.length > 0 && !resolved.includes(token)) {
                resolved.push(token);
            }
        }
        return resolved.join(" ");
    };

    return Object.freeze({
        className,
        extend(element, ...parts) {
            if (!element || !element.classList) {
                return element;
            }
            for (const rawPart of parts) {
                const token = formatClass(rawPart);
                if (token.length > 0) {
                    element.classList.add(token);
                }
            }
            return element;
        },
        prefix,
        varName(rawSuffix) {
            const suffix = typeof rawSuffix === "string" ? rawSuffix.trim().toLowerCase() : "";
            if (!PLUGIN_CLASS_PART_PATTERN.test(suffix)) {
                throw new RangeError(
                    "CSS custom property suffix must match [a-z0-9][a-z0-9_-]{0,63}."
                );
            }
            return `--${prefix}-${suffix}`;
        },
    });
}

/**
 * Returns the active host polarity (`"dark"` or `"light"`) from `documentElement`.
 * @param {Document | null | undefined} documentObject Host document.
 * @returns {"dark" | "light"}
 */
export function getActiveTheme(documentObject) {
    const root = documentObject?.documentElement;
    if (root && typeof root.getAttribute === "function" && root.getAttribute("data-theme") === "light") {
        return "light";
    }
    return "dark";
}

/**
 * Reads all Tier 2 design token computed values in a single batched `getComputedStyle` lookup
 * for Canvas, SVG, and Shadow DOM renderers synchronizing with `theme:changed`.
 * @param {Document | null | undefined} documentObject Host document.
 * @param {StratomiconGlobalObject | Record<string, any>} [globalObject] Window/global providing `getComputedStyle`.
 * @returns {Readonly<UiThemeSnapshot>}
 */
export function readThemeSnapshot(documentObject, globalObject = globalThis) {
    const theme = getActiveTheme(documentObject);
    const computedStyle = resolveRootComputedStyle(documentObject, globalObject);
    /** @type {Record<string, string>} */
    const tokens = {};
    for (const [tokenKey, cssVar] of Object.entries(UI_TOKENS)) {
        tokens[tokenKey] =
            computedStyle && typeof computedStyle.getPropertyValue === "function"
                ? String(computedStyle.getPropertyValue(cssVar) ?? "").trim()
                : "";
    }
    return Object.freeze({
        theme,
        tokens: Object.freeze(/** @type {Readonly<UiThemeTokenValues>} */ (tokens)),
    });
}

/**
 * Reads one allowlisted Tier 2 CSS custom property value from `documentElement`.
 * Accepts either a `UI_TOKENS` key (for example `"accent"`) or CSS variable name (`"--accent"`).
 * @param {Document | null | undefined} documentObject Host document.
 * @param {string} tokenKeyOrVar `UI_TOKENS` key or `"--*"` variable name.
 * @param {StratomiconGlobalObject | Record<string, any>} [globalObject] Window/global providing `getComputedStyle`.
 * @returns {string}
 */
export function readToken(documentObject, tokenKeyOrVar, globalObject = globalThis) {
    const cssVar = resolveAllowedTokenVar(tokenKeyOrVar);
    if (cssVar === null) {
        return "";
    }
    const computedStyle = resolveRootComputedStyle(documentObject, globalObject);
    if (!computedStyle || typeof computedStyle.getPropertyValue !== "function") {
        return "";
    }
    return String(computedStyle.getPropertyValue(cssVar) ?? "").trim();
}

/**
 * Returns a `var(--token)` CSS expression for an allowlisted Tier 2 token key or variable name.
 * @param {string} tokenKeyOrVar `UI_TOKENS` key or `"--*"` variable name.
 * @returns {string}
 */
export function tokenVar(tokenKeyOrVar) {
    const cssVar = resolveAllowedTokenVar(tokenKeyOrVar);
    if (cssVar === null) {
        throw new RangeError(`Unknown STRAT-UI Tier 2 token: ${String(tokenKeyOrVar)}`);
    }
    return `var(${cssVar})`;
}

/**
 * Resolves a `UI_TOKENS` key or `"--*"` variable name against the strict Tier 2 allowlist.
 * @param {unknown} tokenKeyOrVar Candidate token identifier.
 * @returns {string | null}
 */
function resolveAllowedTokenVar(tokenKeyOrVar) {
    if (typeof tokenKeyOrVar !== "string" || tokenKeyOrVar.length === 0) {
        return null;
    }
    if (Object.hasOwn(UI_TOKENS, tokenKeyOrVar)) {
        return UI_TOKENS[tokenKeyOrVar];
    }
    if (ALLOWED_TOKEN_VARS.has(tokenKeyOrVar)) {
        return tokenKeyOrVar;
    }
    return null;
}

/**
 * Retrieves `getComputedStyle(documentElement)` safely when available in the current host.
 * @param {Document | null | undefined} documentObject Host document.
 * @param {Record<string, any>} globalObject Window/global object.
 * @returns {CSSStyleDeclaration | null}
 */
function resolveRootComputedStyle(documentObject, globalObject) {
    const root = documentObject?.documentElement;
    if (!root || typeof globalObject?.getComputedStyle !== "function") {
        return null;
    }
    return globalObject.getComputedStyle(root);
}
