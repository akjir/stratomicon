// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared safe-DOM interaction, entity lookup, block slot mounting, and `NOM Base 1.0.0` token
 * validation helpers for `app-base` building block Web Components and Display/Edit views.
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
 * Attaches click (suppressed during text selection) and `Enter`/`Space` keyboard activation
 * handlers onto a focusable `role="link"` element.
 * @param {HTMLElement} linkElement Focusable `role="link"` element.
 * @param {() => void} onActivate Navigation callback.
 * @param {StratomiconGlobalObject | null} [globalObject] Optional host window/global scope.
 */
export function bindRoleLinkActivation(linkElement, onActivate, globalObject = null) {
    linkElement.addEventListener("click", (event) => {
        event.stopPropagation();
        if (hasSelectedText(linkElement.ownerDocument, globalObject)) {
            return;
        }
        onActivate();
    });
    linkElement.addEventListener("keydown", (rawEvent) => {
        const event = /** @type {KeyboardEvent} */ (rawEvent);
        if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            event.stopPropagation();
            onActivate();
        }
    });
}

/**
 * Builds a `STRAT-UI` bubble switch (`role="switch"`, `.skit-toggle`) via `ui.components.createToggle`
 * with an identical semantic fallback when `ui` is unavailable.
 * Exposes a `.checked` boolean property shim on `button` and dispatches a bubbling `"change"` event
 * on click so interactive clicks, keyboard activation, and programmatic `.checked` + `"change"`
 * test harnesses stay consistent.
 * @param {Document} documentObject DOM document factory.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host `STRAT-UI` kit.
 * @param {{
 *   ariaLabel: string,
 *   buttonClassName?: string,
 *   checked?: boolean,
 *   className?: string,
 *   disabled?: boolean,
 *   id?: string,
 *   label?: string,
 *   onChange?: (checked: boolean) => void,
 *   preventFocusLoss?: boolean,
 *   title?: string,
 * }} config Toggle switch options.
 * @returns {{
 *   button: HTMLButtonElement & { checked: boolean },
 *   isChecked: () => boolean,
 *   labelNode: HTMLElement | null,
 *   root: HTMLElement,
 *   setChecked: (checked: boolean) => void,
 *   setDisabled: (disabled: boolean) => void,
 * }}
 */
export function createAppDocsToggle(documentObject, ui, config) {
    const emitChange = (buttonElement) => {
        const EventCtor = documentObject.defaultView?.Event ?? globalThis.Event;
        const changeEvent =
            typeof EventCtor === "function"
                ? new EventCtor("change", { bubbles: true })
                : /** @type {Event} */ (/** @type {unknown} */ ({ bubbles: true, type: "change" }));
        buttonElement.dispatchEvent(changeEvent);
    };

    /** @type {UiToggleHandle} */
    let handle;
    if (typeof ui?.components?.createToggle === "function") {
        handle = ui.components.createToggle(documentObject, {
            ariaLabel: config.ariaLabel,
            checked: Boolean(config.checked),
            className: config.className,
            disabled: Boolean(config.disabled),
            label: config.label,
            onChange: () => {
                emitChange(handle.button);
            },
        });
    } else {
        let checked = Boolean(config.checked);
        const root = documentObject.createElement("div");
        root.className = config.className
            ? `skit-toggle-row ${config.className}`
            : "skit-toggle-row";
        if (typeof config.label === "string" && config.label.length > 0) {
            const info = documentObject.createElement("div");
            info.className = "skit-toggle-info";
            const labelSpan = documentObject.createElement("span");
            labelSpan.className = "skit-toggle-label";
            labelSpan.textContent = config.label;
            info.appendChild(labelSpan);
            root.appendChild(info);
        }
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "skit-toggle";
        button.setAttribute("role", "switch");
        button.setAttribute("aria-label", config.ariaLabel);
        button.setAttribute("aria-checked", String(checked));
        const thumb = documentObject.createElement("span");
        thumb.className = "skit-toggle-thumb";
        button.appendChild(thumb);
        const setChecked = (nextChecked) => {
            checked = Boolean(nextChecked);
            button.setAttribute("aria-checked", String(checked));
        };
        const setDisabled = (nextDisabled) => {
            const isDisabled = Boolean(nextDisabled);
            button.disabled = isDisabled;
            if (isDisabled) {
                button.setAttribute("aria-disabled", "true");
            } else {
                button.removeAttribute("aria-disabled");
            }
        };
        setDisabled(Boolean(config.disabled));
        button.addEventListener("click", () => {
            if (button.disabled) {
                return;
            }
            setChecked(!checked);
            emitChange(button);
        });
        root.appendChild(button);
        handle = {
            button,
            isChecked: () => checked,
            root,
            setChecked,
            setDisabled,
        };
    }

    const button = /** @type {HTMLButtonElement & { checked: boolean }} */ (handle.button);
    if (typeof config.id === "string" && config.id.length > 0) {
        button.id = config.id;
    }
    if (typeof config.buttonClassName === "string" && config.buttonClassName.length > 0) {
        for (const token of config.buttonClassName.split(/\s+/)) {
            if (token.length > 0) {
                button.classList?.add(token);
            }
        }
    }
    if (typeof config.title === "string" && config.title.length > 0) {
        handle.root.title = config.title;
        button.title = config.title;
    }
    Object.defineProperty(button, "checked", {
        configurable: true,
        enumerable: true,
        get() {
            return handle.isChecked();
        },
        set(nextValue) {
            handle.setChecked(Boolean(nextValue));
        },
    });
    if (config.preventFocusLoss) {
        preventMouseDownFocusLoss(button);
    }
    if (typeof config.onChange === "function") {
        button.addEventListener("change", () => config.onChange?.(Boolean(button.checked)));
    }
    const labelNode = /** @type {HTMLElement | null} */ (
        handle.root.querySelector?.(".skit-toggle-label") ?? null
    );
    if (labelNode !== null) {
        if (config.preventFocusLoss) {
            preventMouseDownFocusLoss(labelNode);
        }
        labelNode.addEventListener("click", () => {
            if (button.disabled) {
                return;
            }
            handle.setChecked(!handle.isChecked());
            emitChange(button);
        });
    }

    return {
        button,
        isChecked: handle.isChecked,
        labelNode,
        root: handle.root,
        setChecked: handle.setChecked,
        setDisabled: handle.setDisabled,
    };
}

/**
 * Mounts every Top-Level Block sequentially into `blocksHost` via `nom.mountBlock`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} blocksHost Stack host container.
 * @param {Array<NomBlock>} blocks Ordered Top-Level Blocks.
 * @param {NomHandlerViewContext} nom Entity view context.
 * @param {string} [emptyNoun] Noun used in the empty-state prompt (`"document"` or `"entity"`).
 */
export function mountEntityBlockSlots(
    documentObject,
    blocksHost,
    blocks,
    nom,
    emptyNoun = "document"
) {
    if (blocks.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note empty-blocks-hint";
        empty.textContent = nom.readOnly
            ? `This ${emptyNoun} has no building blocks yet.`
            : `This ${emptyNoun} has no building blocks yet. Add a block below to start writing.`;
        blocksHost.appendChild(empty);
        return;
    }
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
        const slot = documentObject.createElement("div");
        slot.className = "block-mount-slot";
        blocksHost.appendChild(slot);
        void nom.mountBlock?.(slot, blocks[blockIndex], blockIndex);
    }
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
 * Resolves a short uppercase tree/list badge for non-default entity directives.
 * @param {string} directive Entity directive name.
 * @returns {string | null}
 */
export function resolveEntityDirectiveBadge(directive) {
    if (directive === "document") {
        return null;
    }
    if (directive === "template") {
        return "TPL";
    }
    const normalized = String(directive ?? "").trim();
    return normalized.length > 0 ? normalized.toUpperCase().slice(0, 10) : null;
}

/**
 * Resolves an `EntitySummary` lookup map from `nom.entityLookup` or `nom.entities`.
 * @param {NomHandlerViewContext} nom Active view context.
 * @returns {Map<string, EntitySummary>}
 */
export function resolveEntityLookup(nom) {
    if (nom.entityLookup instanceof Map) {
        return nom.entityLookup;
    }
    /** @type {Map<string, EntitySummary>} */
    const lookup = new Map();
    for (const summary of nom.entities ?? []) {
        if (summary?.id) {
            lookup.set(summary.id, summary);
        }
    }
    return lookup;
}

/**
 * Validates a `.nom` `BareWord` argument token against `NOM-LEX-003` and `NOM-VAL-002`
 * (`1..=65_536` printable ASCII bytes `0x21..=0x7E` excluding `{`, `}`, `"`, `#`).
 * @param {unknown} text Candidate bare token value.
 * @returns {{ message: string | null, ok: boolean }}
 */
export function validateNomBareToken(text) {
    if (typeof text !== "string" || text.length === 0) {
        return { message: "Bare token must not be empty.", ok: false };
    }
    if (text.length > MAX_NOM_TOKEN_BYTES) {
        return { message: "Exceeds the 64 KiB .nom token limit.", ok: false };
    }
    for (let index = 0; index < text.length; index += 1) {
        const codeUnit = text.charCodeAt(index);
        if (
            codeUnit < 0x21 ||
            codeUnit > 0x7e ||
            codeUnit === 0x22 ||
            codeUnit === 0x23 ||
            codeUnit === 0x7b ||
            codeUnit === 0x7d
        ) {
            return {
                message:
                    "Bare token must contain only printable ASCII without whitespace, quotes, braces, or '#'.",
                ok: false,
            };
        }
    }
    return { message: null, ok: true };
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
