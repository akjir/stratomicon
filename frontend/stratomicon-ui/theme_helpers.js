// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * `STRAT-UI` Tier 2 design token catalog, canonical z-index tiers, live computed token
 * readers for Canvas/SVG/Shadow DOM renderers, and plugin-prefixed CSS class scoping helpers.
 */

const ALLOWED_TOKEN_VARS = new Set();
const PLUGIN_CLASS_PART_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const PLUGIN_PREFIX_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export const UI_TOKENS = Object.freeze({
    accent: "--accent",
    accentSoft: "--accent-soft",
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
