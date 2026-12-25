// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM floating `[[` interlink autocomplete and inline formatting shortcut controller.
 */

import {
    applyInlineFormat,
    extractLinkTrigger,
    filterLinkCandidates,
    insertLinkSuggestion,
} from "./editor_model.js";

const CARET_NAVIGATION_KEYS = new Set(["ArrowLeft", "ArrowRight", "End", "Home"]);
const FORMAT_SHORTCUTS = new Map([
    ["b", "bold"],
    ["e", "code"],
    ["i", "italic"],
    ["l", "link"],
]);
const MAX_SUGGESTIONS = 8;
const POPOVER_MARGIN_PX = 8;
const POPOVER_MAX_WIDTH_PX = 340;
const POPOVER_OFFSET_PX = 6;

/**
 * Creates a leak-free delegated interlink autocomplete and formatting shortcut controller.
 * @param {{ documentObject: Document, getContext: () => { activeBlocks: Array<NomBlock>, activeEntityId: string | null, entities: Array<EntitySummary>, getEntityBlocks?: (entityId: string) => Promise<Array<NomBlock>> }, globalObject?: StratomiconGlobalObject }} options Controller options.
 * @returns {{ applyFormatToField: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "italic" | "link") => boolean, close: () => void, containsNode: (node: Node | null | undefined) => boolean, dispose: () => void, isOpen: () => boolean, registerField: (inputElement: HTMLInputElement | HTMLTextAreaElement, onValueChange: (nextValue: string) => void, fieldOptions?: { disableFormatShortcuts?: boolean }) => void }}
 */
export function createLinkAutocomplete(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const getContext = options.getContext;

    const fieldRegistrations = new WeakMap();
    const popover = createAutocompletePopover(documentObject);
    const state = {
        activeInput: null,
        candidates: [],
        lookupSeq: 0,
        selectedIndex: 0,
        trigger: null,
    };

    const close = () => closeAutocompletePopover(popover, state);
    const applyCandidate = (candidate) =>
        applyAutocompleteCandidate(candidate, state, fieldRegistrations, close);
    const render = () =>
        renderAutocompletePopover(documentObject, globalObject, popover, state, applyCandidate, close);
    const refreshForInput = (inputElement) =>
        refreshAutocompleteForInput(
            inputElement,
            fieldRegistrations,
            getContext,
            state,
            render,
            close
        );
    const applyFormatToField = (inputElement, formatKind) =>
        applyFormatToRegisteredField(inputElement, formatKind, fieldRegistrations, refreshForInput);

    const handleInput = (event) => {
        const target = event.target;
        if (fieldRegistrations.has(target)) {
            state.selectedIndex = 0;
            refreshForInput(target);
        }
    };
    const handleKeyup = (event) => {
        const target = event.target;
        if (!fieldRegistrations.has(target) || !CARET_NAVIGATION_KEYS.has(event.key)) {
            return;
        }
        refreshForInput(target);
    };
    const handleKeydown = (event) =>
        dispatchAutocompleteKeydown(
            event,
            fieldRegistrations,
            popover,
            state,
            applyFormatToField,
            applyCandidate,
            render,
            close
        );
    const handlePointerDown = (event) => {
        if (popover.hidden) {
            return;
        }
        const target = event.target;
        if (target === state.activeInput || popover.contains(target)) {
            return;
        }
        close();
    };
    const handleFocusOut = (event) => {
        if (event.target === state.activeInput) {
            close();
        }
    };
    const handleViewportChange = () => {
        if (!popover.hidden && state.activeInput !== null) {
            positionPopover(popover, state.activeInput, globalObject);
        }
    };

    documentObject.addEventListener("input", handleInput, true);
    documentObject.addEventListener("keyup", handleKeyup, true);
    documentObject.addEventListener("keydown", handleKeydown, true);
    documentObject.addEventListener("mousedown", handlePointerDown, true);
    documentObject.addEventListener("focusout", handleFocusOut, true);
    documentObject.addEventListener("scroll", handleViewportChange, true);
    if (typeof globalObject.addEventListener === "function") {
        globalObject.addEventListener("resize", handleViewportChange);
    }

    return {
        applyFormatToField,
        close,
        containsNode(node) {
            return node !== null && node !== undefined && popover.contains(node);
        },
        dispose() {
            close();
            documentObject.removeEventListener("input", handleInput, true);
            documentObject.removeEventListener("keyup", handleKeyup, true);
            documentObject.removeEventListener("keydown", handleKeydown, true);
            documentObject.removeEventListener("mousedown", handlePointerDown, true);
            documentObject.removeEventListener("focusout", handleFocusOut, true);
            documentObject.removeEventListener("scroll", handleViewportChange, true);
            if (typeof globalObject.removeEventListener === "function") {
                globalObject.removeEventListener("resize", handleViewportChange);
            }
            if (popover.parentNode) {
                popover.parentNode.removeChild(popover);
            }
        },
        isOpen() {
            return !popover.hidden;
        },
        registerField(inputElement, onValueChange, fieldOptions = {}) {
            if (inputElement === null || inputElement === undefined) {
                return;
            }
            fieldRegistrations.set(inputElement, {
                disableFormatShortcuts: Boolean(fieldOptions?.disableFormatShortcuts),
                onValueChange,
            });
        },
    };
}

/**
 * Inserts a selected autocomplete interlink candidate into the active text field.
 * @param {any} candidate Selected suggestion entry.
 * @param {{ activeInput: HTMLInputElement | HTMLTextAreaElement | null, trigger: any }} state Live popover state.
 * @param {WeakMap<object, { disableFormatShortcuts: boolean, onValueChange: (nextValue: string) => void }>} fieldRegistrations Registered field descriptors.
 * @param {() => void} close Popover close callback.
 */
function applyAutocompleteCandidate(candidate, state, fieldRegistrations, close) {
    const inputElement = state.activeInput;
    const trigger = state.trigger;
    if (inputElement === null || trigger === null) {
        return;
    }
    const registration = fieldRegistrations.get(inputElement);
    const updater = registration?.onValueChange;
    const cursorOffset = Number.isFinite(inputElement.selectionStart)
        ? inputElement.selectionStart
        : inputElement.value.length;
    const result = insertLinkSuggestion(
        inputElement.value,
        trigger.triggerStart,
        cursorOffset,
        candidate.entityId,
        candidate.blockId
    );
    inputElement.value = result.text;
    if (typeof inputElement.setSelectionRange === "function") {
        inputElement.setSelectionRange(result.cursorOffset, result.cursorOffset);
    }
    if (typeof updater === "function") {
        updater(result.text);
    }
    close();
    if (typeof inputElement.focus === "function") {
        inputElement.focus();
    }
}

/**
 * Applies inline formatting syntax (`bold`, `italic`, `code`, `link`) to a registered text field.
 * @param {HTMLInputElement | HTMLTextAreaElement | null | undefined} inputElement Target text control.
 * @param {"bold" | "code" | "italic" | "link"} formatKind Formatting kind.
 * @param {WeakMap<object, { disableFormatShortcuts: boolean, onValueChange: (nextValue: string) => void }>} fieldRegistrations Registered field descriptors.
 * @param {(inputElement: HTMLInputElement | HTMLTextAreaElement) => void} refreshForInput Suggestion refresher.
 * @returns {boolean}
 */
function applyFormatToRegisteredField(
    inputElement,
    formatKind,
    fieldRegistrations,
    refreshForInput
) {
    if (
        inputElement === null ||
        inputElement === undefined ||
        !fieldRegistrations.has(inputElement)
    ) {
        return false;
    }
    const selectionStart = Number.isFinite(inputElement.selectionStart)
        ? inputElement.selectionStart
        : inputElement.value.length;
    const selectionEnd = Number.isFinite(inputElement.selectionEnd)
        ? inputElement.selectionEnd
        : inputElement.value.length;
    const result = applyInlineFormat(inputElement.value, selectionStart, selectionEnd, formatKind);
    inputElement.value = result.text;
    if (typeof inputElement.focus === "function") {
        inputElement.focus();
    }
    if (typeof inputElement.setSelectionRange === "function") {
        inputElement.setSelectionRange(result.selectionStart, result.selectionEnd);
    }
    const updater = fieldRegistrations.get(inputElement)?.onValueChange;
    if (typeof updater === "function") {
        updater(result.text);
    }
    if (formatKind === "link") {
        refreshForInput(inputElement);
    }
    return true;
}

/**
 * Resets autocomplete state and hides the floating listbox node.
 * @param {HTMLElement} popover Floating listbox element.
 * @param {{ activeInput: any, candidates: Array<any>, lookupSeq: number, selectedIndex: number, trigger: any }} state Mutable state record.
 */
function closeAutocompletePopover(popover, state) {
    state.lookupSeq += 1;
    state.activeInput = null;
    state.candidates = [];
    state.selectedIndex = 0;
    state.trigger = null;
    popover.hidden = true;
    popover.replaceChildren();
}

/**
 * Creates and mounts the hidden floating autocomplete listbox DOM node on `documentObject.body`.
 * @param {Document} documentObject Active DOM document.
 * @returns {HTMLElement}
 */
function createAutocompletePopover(documentObject) {
    const popover = documentObject.createElement("div");
    popover.className = "link-autocomplete";
    popover.setAttribute("role", "listbox");
    popover.setAttribute("aria-label", "Interlink suggestions");
    popover.hidden = true;
    if (documentObject.body) {
        documentObject.body.appendChild(popover);
    }
    return popover;
}

/**
 * Dispatches inline formatting shortcuts (`Ctrl/Cmd+B/I/E/L` without Shift or IME composition)
 * and keyboard navigation inside the open autocomplete listbox.
 * @param {KeyboardEvent} event Capture-phase keydown event.
 * @param {WeakMap<object, { disableFormatShortcuts: boolean, onValueChange: (nextValue: string) => void }>} fieldRegistrations Registered field descriptors.
 * @param {HTMLElement} popover Floating listbox element.
 * @param {{ activeInput: any, candidates: Array<any>, selectedIndex: number, trigger: any }} state Mutable state record.
 * @param {(inputElement: any, formatKind: any) => boolean} applyFormatToField Formatting helper.
 * @param {(candidate: any) => void} applyCandidate Candidate insertion callback.
 * @param {() => void} render Popover render callback.
 * @param {() => void} close Popover close callback.
 */
function dispatchAutocompleteKeydown(
    event,
    fieldRegistrations,
    popover,
    state,
    applyFormatToField,
    applyCandidate,
    render,
    close
) {
    const target = event.target;
    const registration = fieldRegistrations.get(target);
    if (!registration) {
        return;
    }

    if (
        !registration.disableFormatShortcuts &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        !event.isComposing
    ) {
        const shortcutFormat = FORMAT_SHORTCUTS.get(String(event.key ?? "").toLowerCase());
        if (shortcutFormat) {
            event.preventDefault();
            applyFormatToField(target, shortcutFormat);
            return;
        }
    }

    if (popover.hidden || state.activeInput !== target || state.candidates.length === 0) {
        return;
    }

    if (event.key === "ArrowDown") {
        event.preventDefault();
        state.selectedIndex = (state.selectedIndex + 1) % state.candidates.length;
        render();
    } else if (event.key === "ArrowUp") {
        event.preventDefault();
        state.selectedIndex =
            (state.selectedIndex - 1 + state.candidates.length) % state.candidates.length;
        render();
    } else if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        event.stopPropagation();
        applyCandidate(state.candidates[state.selectedIndex]);
    } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
    }
}

/**
 * Positions the floating autocomplete popover cleanly near `inputElement` inside viewport bounds.
 * @param {HTMLElement} popover Floating listbox node.
 * @param {HTMLElement} inputElement Active input or textarea node.
 * @param {StratomiconGlobalObject} globalObject Window or global scope.
 */
function positionPopover(popover, inputElement, globalObject) {
    if (typeof inputElement.getBoundingClientRect !== "function") {
        return;
    }
    const rect = inputElement.getBoundingClientRect();
    const viewportWidth = Number.isFinite(globalObject.innerWidth) ? globalObject.innerWidth : 1024;
    const viewportHeight = Number.isFinite(globalObject.innerHeight) ? globalObject.innerHeight : 768;

    const width = Math.min(Math.max(rect.width, 220), POPOVER_MAX_WIDTH_PX);
    const clampedLeft = Math.max(
        POPOVER_MARGIN_PX,
        Math.min(rect.left, viewportWidth - width - POPOVER_MARGIN_PX)
    );
    const spaceBelow = viewportHeight - rect.bottom;
    const placeAbove = spaceBelow < 220 && rect.top > spaceBelow;
    const topPosition = placeAbove
        ? Math.max(POPOVER_MARGIN_PX, rect.top - POPOVER_OFFSET_PX)
        : Math.min(viewportHeight - POPOVER_MARGIN_PX, rect.bottom + POPOVER_OFFSET_PX);

    popover.style.left = `${Math.round(clampedLeft)}px`;
    popover.style.width = `${Math.round(width)}px`;
    popover.style.top = `${Math.round(topPosition)}px`;
    popover.dataset.placement = placeAbove ? "above" : "below";
}

/**
 * Evaluates `[[` interlink trigger state at the caret of `inputElement` and updates the suggestion list.
 * Supports asynchronous cross-entity block lookups when `getContext().getEntityBlocks` is provided.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Active input or textarea node.
 * @param {WeakMap<object, { disableFormatShortcuts: boolean, onValueChange: (nextValue: string) => void }>} fieldRegistrations Registered field descriptors.
 * @param {() => { activeBlocks: Array<NomBlock>, activeEntityId: string | null, entities: Array<EntitySummary>, getEntityBlocks?: (entityId: string) => Promise<Array<NomBlock>> }} getContext Context provider.
 * @param {{ activeInput: any, candidates: Array<any>, lookupSeq: number, selectedIndex: number, trigger: any }} state Mutable state record.
 * @param {() => void} render Popover render callback.
 * @param {() => void} close Popover close callback.
 */
function refreshAutocompleteForInput(
    inputElement,
    fieldRegistrations,
    getContext,
    state,
    render,
    close
) {
    if (!fieldRegistrations.has(inputElement)) {
        close();
        return;
    }
    const cursorOffset = Number.isFinite(inputElement.selectionStart)
        ? inputElement.selectionStart
        : inputElement.value.length;
    const trigger = extractLinkTrigger(inputElement.value, cursorOffset);
    if (trigger === null) {
        close();
        return;
    }

    const context = getContext();
    state.lookupSeq += 1;
    const requestSeq = state.lookupSeq;
    const inputSnapshot = inputElement.value;

    if (
        trigger.isBlockLookup &&
        trigger.entityQuery.length > 0 &&
        trigger.entityQuery !== context.activeEntityId &&
        typeof context.getEntityBlocks === "function"
    ) {
        const targetEntityId = trigger.entityQuery;
        const targetSummary = (context.entities ?? []).find(
            (entity) => entity.id === targetEntityId
        );
        const targetLabel = targetSummary?.titlePlain || targetEntityId;
        void Promise.resolve(context.getEntityBlocks(targetEntityId))
            .then((remoteBlocks) => {
                if (
                    state.lookupSeq !== requestSeq ||
                    !fieldRegistrations.has(inputElement) ||
                    inputElement.value !== inputSnapshot
                ) {
                    return;
                }
                const remoteCandidates = filterLinkCandidates(
                    context.entities,
                    context.activeBlocks,
                    context.activeEntityId,
                    trigger,
                    MAX_SUGGESTIONS,
                    Array.isArray(remoteBlocks) ? remoteBlocks : [],
                    targetLabel
                );
                if (remoteCandidates.length === 0) {
                    close();
                    return;
                }
                state.activeInput = inputElement;
                state.candidates = remoteCandidates;
                state.selectedIndex = Math.min(state.selectedIndex, remoteCandidates.length - 1);
                state.trigger = trigger;
                render();
            })
            .catch(() => {
                if (state.lookupSeq === requestSeq) {
                    close();
                }
            });
        return;
    }

    const candidates = filterLinkCandidates(
        context.entities,
        context.activeBlocks,
        context.activeEntityId,
        trigger,
        MAX_SUGGESTIONS
    );
    if (candidates.length === 0) {
        close();
        return;
    }

    state.activeInput = inputElement;
    state.candidates = candidates;
    state.selectedIndex = Math.min(state.selectedIndex, candidates.length - 1);
    state.trigger = trigger;
    render();
}

/**
 * Renders the current suggestion list into `popover` using safe DOM APIs and positions it near the field.
 * @param {Document} documentObject Active DOM document.
 * @param {StratomiconGlobalObject} globalObject Host window/global scope.
 * @param {HTMLElement} popover Floating listbox element.
 * @param {{ activeInput: any, candidates: Array<any>, selectedIndex: number }} state Live popover state.
 * @param {(candidate: any) => void} applyCandidate Candidate insertion callback.
 * @param {() => void} close Popover close callback.
 */
function renderAutocompletePopover(
    documentObject,
    globalObject,
    popover,
    state,
    applyCandidate,
    close
) {
    if (state.activeInput === null || state.candidates.length === 0) {
        close();
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    state.candidates.forEach((candidate, index) => {
        const optionButton = documentObject.createElement("button");
        optionButton.type = "button";
        optionButton.className =
            index === state.selectedIndex
                ? "link-autocomplete-item link-autocomplete-item-active"
                : "link-autocomplete-item";
        optionButton.setAttribute("role", "option");
        optionButton.setAttribute("aria-selected", String(index === state.selectedIndex));

        const labelNode = documentObject.createElement("span");
        labelNode.className = "link-autocomplete-label";
        labelNode.textContent = candidate.label;
        optionButton.appendChild(labelNode);

        const subtitleNode = documentObject.createElement("span");
        subtitleNode.className = "link-autocomplete-meta";
        subtitleNode.textContent = candidate.subtitle;
        optionButton.appendChild(subtitleNode);

        optionButton.addEventListener("mousedown", (event) => {
            event.preventDefault();
        });
        optionButton.addEventListener("click", () => {
            applyCandidate(candidate);
        });
        fragment.appendChild(optionButton);
    });

    popover.replaceChildren(fragment);
    popover.hidden = false;
    positionPopover(popover, state.activeInput, globalObject);
}
