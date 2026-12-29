// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Live `STRAT-UI` Tier 2 token reader and semantic swatch palette derivation for the
 * `app-graph` Canvas 2D renderer and drawer legends.
 *
 * Uses zero hardcoded literal colors: every rendered stroke, fill, halo, and blended swatch
 * is derived directly from computed host Tier 2 CSS tokens (`context.ui.theme.readThemeSnapshot`).
 */

/** @typedef {"accent" | "danger" | "neutral" | "olive" | "rose" | "success" | "teal" | "template" | "warn"} GraphColorSlot */

/**
 * @typedef {{
 *   accent: string,
 *   accentSoft: string,
 *   background: string,
 *   border: string,
 *   borderSubtle: string,
 *   danger: string,
 *   edgeColor: string,
 *   edgeDimmedColor: string,
 *   edgeIncidentColor: string,
 *   edgeIncomingColor: string,
 *   edgeMutualColor: string,
 *   edgeNormalColor: string,
 *   edgeOutgoingColor: string,
 *   edgePathColor: string,
 *   fontMono: string,
 *   fontSans: string,
 *   labelColor: string,
 *   labelPillBg: string,
 *   nodeFill: string,
 *   nodeStubFill: string,
 *   nodeStubStroke: string,
 *   onAccent: string,
 *   slots: Readonly<Record<GraphColorSlot, string>>,
 *   success: string,
 *   surface: string,
 *   surfaceAlt: string,
 *   template: string,
 *   text: string,
 *   textMuted: string,
 *   theme: "dark" | "light",
 *   warn: string,
 * }} GraphThemePalette
 */

const HEX_SHORT_PATTERN = /^#([0-9a-f]{3})$/i;
const HEX_LONG_PATTERN = /^#([0-9a-f]{6})$/i;
const RGB_FUNCTION_PATTERN =
    /^rgba?\(\s*([0-9]+(?:\.[0-9]+)?)\s*[,\s]\s*([0-9]+(?:\.[0-9]+)?)\s*[,\s]\s*([0-9]+(?:\.[0-9]+)?)/i;

/**
 * Ordered chromatic semantic color slots rotated for automatic directive/tag/folder grouping.
 * @type {ReadonlyArray<GraphColorSlot>}
 */
export const GRAPH_COLOR_SLOTS = Object.freeze([
    "accent",
    "success",
    "template",
    "warn",
    "danger",
    "teal",
    "rose",
    "olive",
]);

/**
 * All valid color slots including the muted neutral fallback.
 * @type {ReadonlyArray<GraphColorSlot>}
 */
export const ALL_GRAPH_COLOR_SLOTS = Object.freeze([...GRAPH_COLOR_SLOTS, "neutral"]);

/** Sentence-case display labels for each semantic graph color slot. */
export const GRAPH_COLOR_SLOT_LABELS = Object.freeze({
    accent: "Accent",
    danger: "Coral",
    neutral: "Neutral",
    olive: "Olive",
    rose: "Rose",
    success: "Emerald",
    teal: "Teal",
    template: "Violet",
    warn: "Amber",
});

/**
 * Returns true when either the user's explicit shell preference (`data-motion="reduce"`) or
 * the OS `prefers-reduced-motion: reduce` media query is active.
 * @param {Document | null | undefined} documentObject Host document.
 * @param {StratomiconGlobalObject | Record<string, any> | null | undefined} globalObject Host window/global.
 * @returns {boolean}
 */
export function isReducedMotionActive(documentObject, globalObject) {
    const rootElement = documentObject?.documentElement;
    const motionAttr =
        rootElement && typeof rootElement.getAttribute === "function"
            ? rootElement.getAttribute("data-motion")
            : null;
    if (motionAttr === "reduce") {
        return true;
    }
    if (motionAttr === "no-preference") {
        return false;
    }
    if (typeof globalObject?.matchMedia === "function") {
        try {
            return Boolean(globalObject.matchMedia("(prefers-reduced-motion: reduce)")?.matches);
        } catch {
            return false;
        }
    }
    return false;
}

/**
 * Validates and normalizes a candidate graph color slot identifier.
 * @param {unknown} candidate Raw color slot value.
 * @param {GraphColorSlot} [fallback] Default slot when invalid.
 * @returns {GraphColorSlot}
 */
export function normalizeGraphColorSlot(candidate, fallback = "accent") {
    if (
        typeof candidate === "string" &&
        Object.hasOwn(GRAPH_COLOR_SLOT_LABELS, candidate)
    ) {
        return /** @type {GraphColorSlot} */ (candidate);
    }
    return fallback;
}

/**
 * Reads live computed `STRAT-UI` Tier 2 CSS tokens and derives the 8 chromatic + neutral
 * semantic color slots for Canvas 2D rendering.
 * @param {Document | null | undefined} documentObject Host document.
 * @param {StratomiconGlobalObject | Record<string, any> | null | undefined} globalObject Host window/global.
 * @param {Readonly<StratomiconUiThemeApi> | null | undefined} uiTheme Frozen `context.ui.theme` helper.
 * @returns {Readonly<GraphThemePalette>}
 */
export function readGraphThemePalette(documentObject, globalObject, uiTheme) {
    const snapshot =
        uiTheme && typeof uiTheme.readThemeSnapshot === "function"
            ? uiTheme.readThemeSnapshot(documentObject, globalObject ?? globalThis)
            : null;
    const tokens = snapshot?.tokens ?? null;
    const theme = snapshot?.theme === "light" ? "light" : "dark";

    const accent = pickToken(tokens, "accent", "var(--accent)");
    const accentSoft = pickToken(tokens, "accentSoft", "var(--accent-soft)");
    const background =
        pickToken(tokens, "workspaceBg", "") || pickToken(tokens, "bg", "var(--workspace-bg)");
    const border = pickToken(tokens, "border", "var(--border)");
    const borderSubtle = pickToken(tokens, "borderSubtle", "var(--border-subtle)");
    const danger = pickToken(tokens, "danger", "var(--danger)");
    const fontMono = pickToken(tokens, "fontMono", "monospace");
    const fontSans = pickToken(tokens, "fontSans", "sans-serif");
    const onAccent = pickToken(tokens, "onAccent", "var(--on-accent)");
    const success = pickToken(tokens, "success", "var(--success)");
    const surface = pickToken(tokens, "surface", "var(--surface)");
    const surfaceAlt = pickToken(tokens, "surfaceAlt", "var(--surface-alt)");
    const template = pickToken(tokens, "template", "var(--template)");
    const text = pickToken(tokens, "text", "var(--text)");
    const textMuted = pickToken(tokens, "textMuted", "var(--text-muted)");
    const warn = pickToken(tokens, "warn", "var(--warn)");

    const teal = blendResolvedColors(accent, success, 0.5);
    const rose = blendResolvedColors(danger, template, 0.45);
    const olive = blendResolvedColors(warn, success, 0.48);

    const nodeFill = blendResolvedColors(
        textMuted,
        text,
        theme === "dark" ? 0.56 : 0.22
    );
    const edgeColor = blendResolvedColors(
        border,
        textMuted,
        theme === "dark" ? 0.38 : 0.48
    );
    const edgeNormalColor = withResolvedAlpha(edgeColor, theme === "dark" ? 0.34 : 0.42);
    const edgeDimmedColor = withResolvedAlpha(edgeColor, theme === "dark" ? 0.08 : 0.1);
    const edgeIncidentColor = withResolvedAlpha(accent, 0.88);
    const edgeIncomingColor = withResolvedAlpha(success, 0.88);
    const edgeOutgoingColor = withResolvedAlpha(accent, 0.9);
    const edgeMutualColor = withResolvedAlpha(template, 0.9);
    const edgePathColor = withResolvedAlpha(warn, 0.95);
    const labelColor = blendResolvedColors(
        textMuted,
        text,
        theme === "dark" ? 0.46 : 0.32
    );
    const labelPillBg = withResolvedAlpha(surface, 0.92);
    const nodeStubFill = withResolvedAlpha(textMuted, theme === "dark" ? 0.2 : 0.16);
    const nodeStubStroke = withResolvedAlpha(textMuted, theme === "dark" ? 0.72 : 0.68);

    return Object.freeze({
        accent,
        accentSoft,
        background,
        border,
        borderSubtle,
        danger,
        edgeColor,
        edgeDimmedColor,
        edgeIncidentColor,
        edgeIncomingColor,
        edgeMutualColor,
        edgeNormalColor,
        edgeOutgoingColor,
        edgePathColor,
        fontMono,
        fontSans,
        labelColor,
        labelPillBg,
        nodeFill,
        nodeStubFill,
        nodeStubStroke,
        onAccent,
        slots: Object.freeze({
            accent,
            danger,
            neutral: nodeFill,
            olive,
            rose,
            success,
            teal,
            template,
            warn,
        }),
        success,
        surface,
        surfaceAlt,
        template,
        text,
        textMuted,
        theme,
        warn,
    });
}

/**
 * Applies a fractional alpha multiplier to a resolved CSS color string when RGB channels can be
 * parsed, returning the original color string otherwise.
 * @param {string} colorValue Computed CSS color string.
 * @param {number} alpha Clamped alpha in `[0, 1]`.
 * @returns {string}
 */
export function withResolvedAlpha(colorValue, alpha) {
    const clampedAlpha = Math.max(0, Math.min(1, Number.isFinite(alpha) ? alpha : 1));
    const parsed = parseRgbChannels(colorValue);
    if (parsed === null) {
        return colorValue;
    }
    return `rgba(${parsed.red}, ${parsed.green}, ${parsed.blue}, ${clampedAlpha.toFixed(3)})`;
}

/**
 * Linearly blends two computed CSS color strings in sRGB space when both resolve to RGB channels.
 * Falls back to `firstColor` when running in headless environments without computed CSS values.
 * @param {string} firstColor First computed CSS color.
 * @param {string} secondColor Second computed CSS color.
 * @param {number} weight Blend weight for `secondColor` in `[0, 1]`.
 * @returns {string}
 */
function blendResolvedColors(firstColor, secondColor, weight) {
    const firstRgb = parseRgbChannels(firstColor);
    const secondRgb = parseRgbChannels(secondColor);
    if (firstRgb === null || secondRgb === null) {
        return firstColor;
    }
    const clampedWeight = Math.max(0, Math.min(1, weight));
    const inverse = 1 - clampedWeight;
    const red = Math.round(firstRgb.red * inverse + secondRgb.red * clampedWeight);
    const green = Math.round(firstRgb.green * inverse + secondRgb.green * clampedWeight);
    const blue = Math.round(firstRgb.blue * inverse + secondRgb.blue * clampedWeight);
    return `rgb(${red}, ${green}, ${blue})`;
}

/**
 * Parses hex (`#rgb`, `#rrggbb`) or `rgb(...)` / `rgba(...)` computed strings into RGB channels.
 * @param {string} rawColor Computed color string.
 * @returns {{ blue: number, green: number, red: number } | null}
 */
function parseRgbChannels(rawColor) {
    if (typeof rawColor !== "string") {
        return null;
    }
    const trimmed = rawColor.trim();
    const shortHex = HEX_SHORT_PATTERN.exec(trimmed);
    if (shortHex) {
        const digits = shortHex[1];
        return {
            blue: Number.parseInt(digits[2] + digits[2], 16),
            green: Number.parseInt(digits[1] + digits[1], 16),
            red: Number.parseInt(digits[0] + digits[0], 16),
        };
    }
    const longHex = HEX_LONG_PATTERN.exec(trimmed);
    if (longHex) {
        const digits = longHex[1];
        return {
            blue: Number.parseInt(digits.slice(4, 6), 16),
            green: Number.parseInt(digits.slice(2, 4), 16),
            red: Number.parseInt(digits.slice(0, 2), 16),
        };
    }
    const rgbMatch = RGB_FUNCTION_PATTERN.exec(trimmed);
    if (rgbMatch) {
        return {
            blue: Math.max(0, Math.min(255, Math.round(Number(rgbMatch[3])))),
            green: Math.max(0, Math.min(255, Math.round(Number(rgbMatch[2])))),
            red: Math.max(0, Math.min(255, Math.round(Number(rgbMatch[1])))),
        };
    }
    return null;
}

/**
 * Reads one non-empty token string from a `UiThemeTokenValues` record with a fallback.
 * @param {Readonly<Record<string, string>> | null} tokens Token dictionary.
 * @param {string} key Token key.
 * @param {string} fallback Fallback value when empty.
 * @returns {string}
 */
function pickToken(tokens, key, fallback) {
    const candidate = tokens && typeof tokens[key] === "string" ? tokens[key].trim() : "";
    return candidate.length > 0 ? candidate : fallback;
}
