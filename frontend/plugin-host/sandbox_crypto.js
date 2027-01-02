// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Sandbox bridge protocol constant, strict Content-Security-Policy builder, deterministic
 * FIPS 180-4 SHA-256 Base64 digest implementation, and canonical sandbox base stylesheet
 * generated from `UI_THEME_PALETTES`.
 */

import { UI_THEME_PALETTES } from "../stratomicon-ui/theme_helpers.js";

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** @type {"plugin-bridge/1"} */
export const PLUGIN_BRIDGE_PROTOCOL = "plugin-bridge/1";
const SANDBOX_LAYOUT_STYLES = Object.freeze([
    "*, *::before, *::after { box-sizing: border-box; }",
    "[hidden] { display: none !important; }",
    "html, body {",
    "    margin: 0;",
    "    padding: 0;",
    "    width: 100%;",
    "    height: 100%;",
    "    background: transparent;",
    "    color: var(--text);",
    "    font-family: var(--font-sans);",
    "    font-size: 13px;",
    "    line-height: 1.5;",
    "}",
    "#plugin-root { width: 100%; height: 100%; display: flex; flex-direction: column; min-height: 0; }",
    'html[data-surface="nom_block"], html[data-surface="nom_block"] body, html[data-surface="nom_block"] #plugin-root,',
    'html[data-surface="nom_entity"], html[data-surface="nom_entity"] body, html[data-surface="nom_entity"] #plugin-root,',
    'html[data-surface="settings"], html[data-surface="settings"] body, html[data-surface="settings"] #plugin-root { height: auto; }',
    'html[data-surface="settings"], html[data-surface="settings"][data-height-clamped="true"] { overflow-y: auto; }',
    ".muted-note { color: var(--text-muted); margin: 0; font-size: 12px; }",
    ".tile-sandbox-window-body { position: relative; flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: row; overflow: hidden; }",
    ".tile-sandbox-center { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }",
    ".tile-sandbox-surface { flex: 1; min-width: 0; min-height: 0; overflow: auto; }",
    ".tile-sandbox-drawer { display: flex; flex-direction: column; min-width: 0; min-height: 0; background: var(--chrome-bg); overflow: hidden; }",
    ".tile-sandbox-drawer-left { width: var(--tile-sandbox-left-width, 224px); flex-shrink: 0; border-right: 1px solid var(--border); }",
    ".tile-sandbox-drawer-right { width: var(--tile-sandbox-right-width, 232px); flex-shrink: 0; border-left: 1px solid var(--border); }",
    ".tile-sandbox-drawer-bottom { height: var(--tile-sandbox-bottom-height, 156px); flex-shrink: 0; border-top: 1px solid var(--border); }",
    ".tile-sandbox-drawer-resize { flex-shrink: 0; background: transparent; transition: background-color 120ms ease; }",
    ".tile-sandbox-drawer-resize-left, .tile-sandbox-drawer-resize-right { width: 5px; cursor: col-resize; }",
    ".tile-sandbox-drawer-resize-bottom { height: 5px; cursor: row-resize; }",
    ".tile-sandbox-drawer-resize:hover { background: var(--accent-soft); }",
    '.tile-sandbox-window-body[data-drawer-mode="overlay"] .tile-sandbox-drawer-left { position: absolute; top: 0; bottom: 0; left: 0; z-index: 10; width: min(var(--tile-sandbox-left-width, 224px), 84%); box-shadow: var(--shadow-popover); }',
    '.tile-sandbox-window-body[data-drawer-mode="overlay"] .tile-sandbox-drawer-right { position: absolute; top: 0; bottom: 0; right: 0; z-index: 10; width: min(var(--tile-sandbox-right-width, 232px), 84%); box-shadow: var(--shadow-popover); }',
    '.tile-sandbox-window-body[data-drawer-mode="overlay"] .tile-sandbox-drawer-resize-left, .tile-sandbox-window-body[data-drawer-mode="overlay"] .tile-sandbox-drawer-resize-right { display: none; }',
    ".tile-sandbox-scrim { position: absolute; inset: 0; z-index: 9; background: var(--scrim); }",
    ".tile-sandbox-drawer-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 3px; min-height: 38px; padding: 4px 6px; border-bottom: 1px solid var(--border-subtle); background: var(--surface); flex-shrink: 0; }",
    ".tile-sandbox-drawer-tab { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-height: 28px; max-width: 100%; padding: 3px 8px; border: 1px solid transparent; border-radius: 4px; background: transparent; color: var(--text-muted); font: inherit; font-size: 11.5px; font-weight: 500; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: 1 0 auto; }",
    ".tile-sandbox-drawer-bottom .tile-sandbox-drawer-tab { flex: 0 0 auto; }",
    ".tile-sandbox-drawer-tab:hover { background: var(--surface-hover); color: var(--text); }",
    ".tile-sandbox-drawer-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }",
    '.tile-sandbox-drawer-tab[aria-selected="true"] { background: var(--accent-soft); border-color: color-mix(in srgb, var(--accent) 32%, transparent); color: var(--accent); font-weight: 600; }',
    ".tile-sandbox-drawer-tab-icon { display: inline-block; width: 6px; height: 6px; border-radius: 999px; background: currentColor; opacity: 0.7; flex-shrink: 0; }",
    ".tile-sandbox-drawer-body { flex: 1; min-height: 0; overflow: auto; padding: 8px; }",
    ".tile-sandbox-drawer-pane { height: 100%; display: flex; flex-direction: column; min-height: 0; }",
    ".btn {",
    "    display: inline-flex; align-items: center; justify-content: center; gap: 6px;",
    "    border: 1px solid var(--border); border-radius: var(--radius-sm);",
    "    background: var(--surface-alt); color: var(--text); font: inherit; font-size: 12px;",
    "    padding: 5px 10px; cursor: pointer;",
    "}",
    ".btn:hover:not(:disabled) { background: var(--surface-hover); border-color: var(--accent); }",
    ".btn-primary { background: var(--accent-soft); border-color: var(--accent); color: var(--accent); font-weight: 600; }",
    ".btn-xs { padding: 3px 8px; font-size: 11.5px; }",
    "@media (prefers-reduced-motion: reduce) {",
    '    html:not([data-motion="no-preference"]) *,',
    '    html:not([data-motion="no-preference"]) *::before,',
    '    html:not([data-motion="no-preference"]) *::after {',
    "        transition: none !important;",
    "        animation-duration: 0.001ms !important;",
    "        animation-iteration-count: 1 !important;",
    "    }",
    "}",
    'html[data-motion="reduce"] *,',
    'html[data-motion="reduce"] *::before,',
    'html[data-motion="reduce"] *::after {',
    "    transition: none !important;",
    "    animation-duration: 0.001ms !important;",
    "    animation-iteration-count: 1 !important;",
    "}",
]);
const SHA256_INITIAL_HASH = Object.freeze([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);
const SHA256_ROUND_CONSTANTS = Object.freeze([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const UTF8_ENCODER = new TextEncoder();

export const SANDBOX_BASE_STYLES = buildSandboxBaseStyles();

/**
 * Builds the strict Content-Security-Policy string for external plugin sandbox `<iframe>` documents.
 * @param {string} scriptSha256Base64 Base64-encoded SHA-256 digest of the inline bootstrap script.
 * @returns {string}
 */
export function buildSandboxFrameCsp(scriptSha256Base64) {
    return [
        "default-src 'none'",
        `script-src 'self' 'sha256-${scriptSha256Base64}' blob:`,
        "style-src 'unsafe-inline' blob:",
        "img-src data: blob:",
        "font-src data:",
        "media-src 'none'",
        "connect-src 'none'",
        "object-src 'none'",
        "frame-src 'none'",
        "child-src 'none'",
        "worker-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ].join("; ");
}

/**
 * Computes a deterministic FIPS 180-4 SHA-256 digest encoded in standard Base64 for CSP hashing.
 * @param {string} inputText UTF-8 input text.
 * @returns {string}
 */
export function computeSha256Base64(inputText) {
    const inputBytes = UTF8_ENCODER.encode(String(inputText ?? ""));
    const padded = padSha256Message(inputBytes);
    const words = new Uint32Array(64);
    const hash = new Uint32Array(SHA256_INITIAL_HASH);

    for (let chunkOffset = 0; chunkOffset < padded.length; chunkOffset += 64) {
        for (let index = 0; index < 16; index += 1) {
            const offset = chunkOffset + index * 4;
            words[index] =
                ((padded[offset] << 24) |
                    (padded[offset + 1] << 16) |
                    (padded[offset + 2] << 8) |
                    padded[offset + 3]) >>>
                0;
        }
        for (let index = 16; index < 64; index += 1) {
            const prev15 = words[index - 15];
            const prev2 = words[index - 2];
            const sigma0 = (rotateRight(prev15, 7) ^ rotateRight(prev15, 18) ^ (prev15 >>> 3)) >>> 0;
            const sigma1 = (rotateRight(prev2, 17) ^ rotateRight(prev2, 19) ^ (prev2 >>> 10)) >>> 0;
            words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
        }

        let regA = hash[0];
        let regB = hash[1];
        let regC = hash[2];
        let regD = hash[3];
        let regE = hash[4];
        let regF = hash[5];
        let regG = hash[6];
        let regH = hash[7];

        for (let round = 0; round < 64; round += 1) {
            const sum1 = (rotateRight(regE, 6) ^ rotateRight(regE, 11) ^ rotateRight(regE, 25)) >>> 0;
            const choice = ((regE & regF) ^ (~regE & regG)) >>> 0;
            const temp1 = (regH + sum1 + choice + SHA256_ROUND_CONSTANTS[round] + words[round]) >>> 0;
            const sum0 = (rotateRight(regA, 2) ^ rotateRight(regA, 13) ^ rotateRight(regA, 22)) >>> 0;
            const majority = ((regA & regB) ^ (regA & regC) ^ (regB & regC)) >>> 0;
            const temp2 = (sum0 + majority) >>> 0;

            regH = regG;
            regG = regF;
            regF = regE;
            regE = (regD + temp1) >>> 0;
            regD = regC;
            regC = regB;
            regB = regA;
            regA = (temp1 + temp2) >>> 0;
        }

        hash[0] = (hash[0] + regA) >>> 0;
        hash[1] = (hash[1] + regB) >>> 0;
        hash[2] = (hash[2] + regC) >>> 0;
        hash[3] = (hash[3] + regD) >>> 0;
        hash[4] = (hash[4] + regE) >>> 0;
        hash[5] = (hash[5] + regF) >>> 0;
        hash[6] = (hash[6] + regG) >>> 0;
        hash[7] = (hash[7] + regH) >>> 0;
    }

    const digestBytes = new Uint8Array(32);
    for (let index = 0; index < 8; index += 1) {
        digestBytes[index * 4] = (hash[index] >>> 24) & 0xff;
        digestBytes[index * 4 + 1] = (hash[index] >>> 16) & 0xff;
        digestBytes[index * 4 + 2] = (hash[index] >>> 8) & 0xff;
        digestBytes[index * 4 + 3] = hash[index] & 0xff;
    }
    return encodeBytesToBase64(digestBytes);
}

/**
 * Generates the sandbox base `<style>` rules programmatically from the canonical `UI_THEME_PALETTES`
 * dark/light token maps paired with the sandbox layout and drawer stylesheet rules.
 * @returns {string}
 */
function buildSandboxBaseStyles() {
    const darkPalette = UI_THEME_PALETTES.dark;
    const lightPalette = UI_THEME_PALETTES.light;
    const lines = [":root {", "    color-scheme: dark;"];
    for (const [cssVar, cssValue] of Object.entries(darkPalette)) {
        lines.push(`    ${cssVar}: ${cssValue};`);
    }
    lines.push("}", 'html[data-theme="light"] {', "    color-scheme: light;");
    for (const [cssVar, cssValue] of Object.entries(lightPalette)) {
        if (darkPalette[cssVar] !== cssValue) {
            lines.push(`    ${cssVar}: ${cssValue};`);
        }
    }
    lines.push("}", ...SANDBOX_LAYOUT_STYLES);
    return lines.join("\n");
}

function encodeBytesToBase64(bytes) {
    let output = "";
    for (let index = 0; index < bytes.length; index += 3) {
        const byte0 = bytes[index];
        const byte1 = index + 1 < bytes.length ? bytes[index + 1] : 0;
        const byte2 = index + 2 < bytes.length ? bytes[index + 2] : 0;
        const triple = (byte0 << 16) | (byte1 << 8) | byte2;
        output += BASE64_ALPHABET[(triple >>> 18) & 0x3f];
        output += BASE64_ALPHABET[(triple >>> 12) & 0x3f];
        output += index + 1 < bytes.length ? BASE64_ALPHABET[(triple >>> 6) & 0x3f] : "=";
        output += index + 2 < bytes.length ? BASE64_ALPHABET[triple & 0x3f] : "=";
    }
    return output;
}

function padSha256Message(messageBytes) {
    const bitLengthHigh = Math.floor((messageBytes.length * 8) / 0x1_0000_0000);
    const bitLengthLow = (messageBytes.length * 8) >>> 0;
    const totalLength = Math.ceil((messageBytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(totalLength);
    padded.set(messageBytes);
    padded[messageBytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(totalLength - 8, bitLengthHigh, false);
    view.setUint32(totalLength - 4, bitLengthLow, false);
    return padded;
}

function rotateRight(value, bits) {
    return ((value >>> bits) | (value << (32 - bits))) >>> 0;
}
