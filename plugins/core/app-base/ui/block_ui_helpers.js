// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared safe-DOM interaction and `NOM Base 1.0.0` string validation helpers for `app-base`
 * building block Web Components and Display/Edit frames.
 */

import { hasSelectedText } from "./inline.js";

const MAX_NOM_TOKEN_BYTES = 65_536;

/**
 * Attaches keyboard commit (`Enter` or `Ctrl+Enter`) and cancel (`Escape`) handlers on an inline control,
 * ignoring IME composition keystrokes.
 * @param {HTMLInputElement | HTMLTextAreaElement} control Input or textarea element.
 * @param {boolean} multiline True when `Ctrl+Enter` commits instead of plain `Enter`.
 * @param {NomHandlerViewContext} nom Block view context.
 */
export function attachInlineKeyHandlers(control, multiline, nom) {
    control.addEventListener("keydown", (rawEvent) => {
        const event = /** @type {KeyboardEvent} */ (rawEvent);
        if (event.isComposing || event.keyCode === 229) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            nom.onCancelInline?.();
            return;
        }
        const isCommitCombo = multiline
            ? event.key === "Enter" && (event.ctrlKey || event.metaKey)
            : event.key === "Enter" && !event.shiftKey;
        if (isCommitCombo) {
            event.preventDefault();
            nom.onCommitInline?.();
        }
    });
}

/**
 * Attaches click and `Enter`/`F2` triggers to activate inline editing on a resting block surface,
 * suppressing click activation when the user finished dragging a non-empty text selection.
 * @param {HTMLElement} element Interactive resting surface.
 * @param {() => void} onActivate Activation callback.
 * @param {StratomiconGlobalObject | null} [globalObject] Optional host window/global scope.
 */
export function bindInlineEditTrigger(element, onActivate, globalObject = null) {
    element.tabIndex = 0;
    element.addEventListener("click", (event) => {
        if (hasSelectedText(element.ownerDocument, globalObject)) {
            return;
        }
        event.stopPropagation();
        onActivate();
    });
    element.addEventListener("keydown", (rawEvent) => {
        const event = /** @type {KeyboardEvent} */ (rawEvent);
        if (event.key === "Enter" || event.key === "F2") {
            event.preventDefault();
            event.stopPropagation();
            onActivate();
        }
    });
}

/**
 * Prevents toolbar or utility button clicks from blurring an active inline editor before click executes.
 * @param {HTMLElement} element Button element.
 */
export function preventMouseDownFocusLoss(element) {
    element.addEventListener("mousedown", (event) => {
        event.preventDefault();
    });
}

/**
 * Validates a `.nom` `QuotedString` field value against `NOM-LEX-001` forbidden scalars,
 * `NOM-VAL-002` `MAX_TOKEN_BYTES` (`65_536` serialized bytes), and an optional Unicode scalar cap
 * in a single bounded, zero-allocation pass.
 * @param {string} text Candidate field text.
 * @param {number | null} [maxScalars] Optional maximum decoded Unicode scalar count.
 * @returns {{ message: string | null, ok: boolean }}
 */
export function validateNomStringControl(text, maxScalars = null) {
    if (typeof text !== "string") {
        return { message: "Value must be text.", ok: false };
    }
    let scalarCount = 0;
    let serializedBytes = 2;
    for (let index = 0; index < text.length; index += 1) {
        const codePoint = text.codePointAt(index);
        if (codePoint === undefined) {
            break;
        }
        if (codePoint > 0xffff) {
            index += 1;
        }
        if (isForbiddenNomScalar(codePoint)) {
            return {
                message: "Contains unsupported control, BOM, or BiDi override characters.",
                ok: false,
            };
        }
        scalarCount += 1;
        if (maxScalars !== null && scalarCount > maxScalars) {
            return { message: `Must be at most ${maxScalars} characters.`, ok: false };
        }
        serializedBytes += nomSerializedScalarBytes(codePoint);
        if (serializedBytes > MAX_NOM_TOKEN_BYTES) {
            return { message: "Exceeds the 64 KiB .nom string limit.", ok: false };
        }
    }
    return { message: null, ok: true };
}

/**
 * Returns true when `codePoint` is rejected by `NOM Base 1.0.0` (`NOM-LEX-001`) string lexing/serialization.
 * @param {number} codePoint Unicode scalar or unpaired UTF-16 surrogate code point.
 * @returns {boolean}
 */
function isForbiddenNomScalar(codePoint) {
    if (codePoint <= 0x08 || codePoint === 0x0b || codePoint === 0x0c) {
        return true;
    }
    if (codePoint >= 0x0e && codePoint <= 0x1f) {
        return true;
    }
    if (codePoint >= 0x7f && codePoint <= 0x9f) {
        return true;
    }
    if (codePoint >= 0x202a && codePoint <= 0x202e) {
        return true;
    }
    if (codePoint >= 0x2066 && codePoint <= 0x2069) {
        return true;
    }
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
        return true;
    }
    return codePoint === 0xfeff;
}

/**
 * Returns the UTF-8 byte length occupied by one decoded scalar inside a serialized `.nom` `QuotedString`.
 * @param {number} codePoint Validated Unicode scalar value.
 * @returns {number}
 */
function nomSerializedScalarBytes(codePoint) {
    if (
        codePoint === 0x09 ||
        codePoint === 0x0a ||
        codePoint === 0x0d ||
        codePoint === 0x22 ||
        codePoint === 0x5c
    ) {
        return 2;
    }
    if (codePoint <= 0x7f) {
        return 1;
    }
    if (codePoint <= 0x7ff) {
        return 2;
    }
    if (codePoint <= 0xffff) {
        return 3;
    }
    return 4;
}
