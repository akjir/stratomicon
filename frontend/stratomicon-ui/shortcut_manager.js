// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Active-viewport and modal-guarded keyboard shortcut matcher, dispatcher, and
 * cheat-sheet section builder.
 */

import { attachOptionalSignalListener, isEditableTarget } from "./dom_helpers.js";

const KEY_DISPLAY_LABELS = Object.freeze({
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    ArrowUp: "↑",
    Backspace: "Backspace",
    Delete: "Delete",
    Enter: "↵",
    Escape: "Escape",
    PageDown: "Page Down",
    PageUp: "Page Up",
    Space: "Space",
    Tab: "Tab",
    arrowdown: "↓",
    arrowleft: "←",
    arrowright: "→",
    arrowup: "↑",
    backspace: "Backspace",
    delete: "Delete",
    enter: "↵",
    escape: "Escape",
    pagedown: "Page Down",
    pageup: "Page Up",
    plus: "+",
    space: "Space",
    tab: "Tab",
});

/**
 * Builds grouped cheat-sheet sections from declarative shortcut bindings for `overlays.showShortcutsModal`.
 * Bindings without both a non-empty `section` and `description` are omitted.
 * @param {ReadonlyArray<UiShortcutBinding>} bindings Declarative shortcut definitions.
 * @returns {Array<UiOverlayShortcutSection>}
 */
export function buildShortcutSections(bindings) {
    const safeBindings = Array.isArray(bindings) ? bindings : [];
    /** @type {Map<string, Array<UiOverlayShortcutItem>>} */
    const grouped = new Map();

    for (const binding of safeBindings) {
        if (!binding || typeof binding.section !== "string" || typeof binding.description !== "string") {
            continue;
        }
        const sectionTitle = binding.section.trim();
        const description = binding.description.trim();
        if (sectionTitle.length === 0 || description.length === 0) {
            continue;
        }
        const spec = parseCombo(binding.combo);
        if (spec.key.length === 0) {
            continue;
        }
        let items = grouped.get(sectionTitle);
        if (!items) {
            items = [];
            grouped.set(sectionTitle, items);
        }
        /** @type {UiOverlayShortcutItem} */
        const item = {
            description,
            keys: formatComboTokens(spec),
        };
        if (typeof binding.note === "string" && binding.note.trim().length > 0) {
            item.note = binding.note.trim();
        }
        items.push(item);
    }

    /** @type {Array<UiOverlayShortcutSection>} */
    const sections = [];
    for (const [title, items] of grouped.entries()) {
        sections.push({ items, title });
    }
    return sections;
}

/**
 * Creates a declarative keyboard shortcut manager respecting active-viewport and modal guards.
 * @param {UiShortcutManagerOptions} options Shortcut registry configuration.
 * @returns {UiShortcutManager}
 */
export function createShortcutManager(options) {
    const safeOptions = options ?? { bindings: [] };
    const sourceBindings = Array.isArray(safeOptions.bindings) ? [...safeOptions.bindings] : [];
    const isActive = typeof safeOptions.isActive === "function" ? safeOptions.isActive : () => true;
    const isSuspended =
        typeof safeOptions.isSuspended === "function" ? safeOptions.isSuspended : () => false;
    const shell =
        safeOptions.shell && typeof safeOptions.shell === "object" ? safeOptions.shell : null;
    const guardOverlays =
        safeOptions.guardOverlays !== undefined ? Boolean(safeOptions.guardOverlays) : shell !== null;
    const ignoreWhenHidden =
        safeOptions.ignoreWhenHidden !== undefined ? Boolean(safeOptions.ignoreWhenHidden) : true;
    /** @type {Document | null} */
    let attachedDocument = null;

    /** @type {Map<string, Array<CompiledShortcutBinding>>} */
    const bindingsByKey = new Map();
    for (const binding of sourceBindings) {
        if (!binding || typeof binding.action !== "function") {
            continue;
        }
        const spec = parseCombo(binding.combo);
        if (spec.key.length === 0) {
            continue;
        }
        const entry = {
            allowInInput: Boolean(binding.allowInInput),
            binding,
            spec,
        };
        let bucket = bindingsByKey.get(spec.key);
        if (!bucket) {
            bucket = [];
            bindingsByKey.set(spec.key, bucket);
        }
        bucket.push(entry);
    }

    const handleKeyDown = (event) => {
        if (!event || event.isComposing || event.key === "Process") {
            return false;
        }
        if (event.defaultPrevented || !isActive() || isSuspended()) {
            return false;
        }
        if (ignoreWhenHidden) {
            const targetDocument =
                attachedDocument ??
                /** @type {{ ownerDocument?: Document | null } | null} */ (event.target)
                    ?.ownerDocument ??
                null;
            if (targetDocument?.visibilityState === "hidden") {
                return false;
            }
        }
        if (
            guardOverlays &&
            shell !== null &&
            ((typeof shell.isModalOpen === "function" && shell.isModalOpen()) ||
                (typeof shell.isContextMenuOpen === "function" && shell.isContextMenuOpen()))
        ) {
            return false;
        }
        const bucket = bindingsByKey.get(normalizeEventKey(event.key));
        if (!bucket) {
            return false;
        }
        const eventPath = typeof event.composedPath === "function" ? event.composedPath() : null;
        const resolvedTarget =
            Array.isArray(eventPath) &&
            eventPath.length > 0 &&
            eventPath[0] !== null &&
            eventPath[0] !== undefined
                ? eventPath[0]
                : event.target;
        const inEditable = isEditableTarget(resolvedTarget);
        for (const entry of bucket) {
            if (inEditable && !entry.allowInInput) {
                continue;
            }
            if (!matchesSpec(event, entry.spec)) {
                continue;
            }
            if (typeof entry.binding.when === "function" && !entry.binding.when(event)) {
                continue;
            }
            event.preventDefault();
            event.stopPropagation();
            entry.binding.action(event);
            return true;
        }
        return false;
    };

    return {
        attach(documentObject, signal) {
            attachedDocument = documentObject ?? null;
            attachOptionalSignalListener(documentObject, "keydown", handleKeyDown, signal);
        },
        getSections() {
            return buildShortcutSections(sourceBindings);
        },
        handleKeyDown,
    };
}

/**
 * Converts a DOM key name into a compact keycap display string.
 * @param {string} keyName Canonical key identifier.
 * @returns {string}
 */
export function formatShortcutKey(keyName) {
    if (typeof keyName !== "string") {
        return "";
    }
    if (Object.hasOwn(KEY_DISPLAY_LABELS, keyName)) {
        return KEY_DISPLAY_LABELS[keyName];
    }
    const lower = keyName.toLowerCase();
    if (Object.hasOwn(KEY_DISPLAY_LABELS, lower)) {
        return KEY_DISPLAY_LABELS[lower];
    }
    if (keyName.length === 1) {
        return keyName.toUpperCase();
    }
    if (/^f\d{1,2}$/i.test(keyName)) {
        return keyName.toUpperCase();
    }
    return keyName;
}

/**
 * Formats a parsed shortcut spec into display keycap tokens interleaved with `"+"`.
 * @param {ParsedShortcutSpec} spec Parsed modifier and key expectation.
 * @returns {Array<string>}
 */
function formatComboTokens(spec) {
    /** @type {Array<string>} */
    const tokens = [];
    if (spec.ctrl) {
        tokens.push("Ctrl");
    }
    if (spec.alt) {
        tokens.push("Alt");
    }
    if (spec.shift) {
        tokens.push("Shift");
    }
    tokens.push(formatShortcutKey(spec.displayKey));
    /** @type {Array<string>} */
    const interleaved = [];
    for (let index = 0; index < tokens.length; index += 1) {
        if (index > 0) {
            interleaved.push("+");
        }
        interleaved.push(tokens[index]);
    }
    return interleaved;
}

/**
 * Returns true when a single-character shortcut token is punctuation/symbol (not a cased letter)
 * whose production may require holding Shift depending on the user's keyboard layout (`+`, `?`, `/`).
 * @param {string} character Single character key token.
 * @returns {boolean}
 */
function isNonLetterCharacter(character) {
    return character.toLowerCase() === character.toUpperCase();
}

/**
 * Checks whether a keyboard event matches a normalized shortcut spec.
 * @param {KeyboardEvent} event Incoming keyboard event.
 * @param {ParsedShortcutSpec} spec Parsed modifier and key expectation.
 * @returns {boolean}
 */
function matchesSpec(event, spec) {
    if (spec.key.length === 0) {
        return false;
    }
    const ctrlPressed = Boolean(event.ctrlKey || event.metaKey);
    const rawKey = typeof event.key === "string" ? event.key : "";
    const ignoreLayoutShift =
        !spec.shift &&
        spec.key.length === 1 &&
        isNonLetterCharacter(spec.key) &&
        rawKey === spec.key;
    if (
        ctrlPressed !== spec.ctrl ||
        Boolean(event.altKey) !== spec.alt ||
        (!ignoreLayoutShift && Boolean(event.shiftKey) !== spec.shift)
    ) {
        return false;
    }
    if (spec.key === "space") {
        return rawKey === " " || rawKey.toLowerCase() === "spacebar";
    }
    return rawKey.toLowerCase() === spec.key;
}

/**
 * Normalizes a DOM keyboard event key string into the bucket lookup key.
 * @param {unknown} rawKey Incoming `event.key` value.
 * @returns {string}
 */
function normalizeEventKey(rawKey) {
    if (typeof rawKey !== "string" || rawKey.length === 0) {
        return "";
    }
    if (rawKey === " ") {
        return "space";
    }
    const lower = rawKey.toLowerCase();
    return lower === "spacebar" ? "space" : lower;
}

/**
 * Parses a combo string such as `"Ctrl+Shift+N"`, `"Ctrl++"`, `"plus"`, `" "`, or `"Alt+ArrowLeft"`.
 * @param {string} combo Shortcut combination string.
 * @returns {ParsedShortcutSpec}
 */
function parseCombo(combo) {
    const raw = String(combo ?? "");
    if (raw === " ") {
        return { alt: false, ctrl: false, displayKey: "Space", key: "space", shift: false };
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        return { alt: false, ctrl: false, displayKey: "", key: "", shift: false };
    }
    if (trimmed === "+") {
        return { alt: false, ctrl: false, displayKey: "+", key: "+", shift: false };
    }

    const parts = raw.split("+");
    let key = "";
    let displayKey = "";
    let prefixParts = parts;
    if (
        parts.length >= 2 &&
        parts[parts.length - 1].trim() === "" &&
        parts[parts.length - 2].trim() === ""
    ) {
        key = "+";
        displayKey = "+";
        prefixParts = parts.slice(0, -2);
    } else if (parts[parts.length - 1] === " ") {
        key = "space";
        displayKey = "Space";
        prefixParts = parts.slice(0, -1);
    }

    let alt = false;
    let ctrl = false;
    let shift = false;
    for (const part of prefixParts) {
        const clean = part.trim();
        const lower = clean.toLowerCase();
        if (lower.length === 0) {
            continue;
        }
        if (lower === "ctrl" || lower === "cmd" || lower === "mod") {
            ctrl = true;
        } else if (lower === "alt") {
            alt = true;
        } else if (lower === "shift") {
            shift = true;
        } else if (lower === "plus") {
            key = "+";
            displayKey = "+";
        } else {
            key = lower;
            displayKey = clean;
        }
    }
    return { alt, ctrl, displayKey, key, shift };
}

/**
 * @typedef {{
 *   allowInInput: boolean,
 *   binding: UiShortcutBinding,
 *   spec: ParsedShortcutSpec,
 * }} CompiledShortcutBinding
 */

/**
 * @typedef {{
 *   alt: boolean,
 *   ctrl: boolean,
 *   displayKey: string,
 *   key: string,
 *   shift: boolean,
 * }} ParsedShortcutSpec
 */
