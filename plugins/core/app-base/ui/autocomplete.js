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
 * @param {{ documentObject: Document, getContext: () => { activeBlocks: Array<NomBlock>, activeDocumentId: string | null, documents: Array<DocumentSummary> }, globalObject?: StratomiconGlobalObject }} options Controller options.
 * @returns {{ applyFormatToField: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "italic" | "link") => boolean, close: () => void, containsNode: (node: Node | null | undefined) => boolean, dispose: () => void, isOpen: () => boolean, registerField: (inputElement: HTMLInputElement | HTMLTextAreaElement, onValueChange: (nextValue: string) => void) => void }}
 */
export function createLinkAutocomplete(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const getContext = options.getContext;

    const fieldUpdaters = new WeakMap();
    const popover = documentObject.createElement("div");
    popover.className = "link-autocomplete";
    popover.setAttribute("role", "listbox");
    popover.setAttribute("aria-label", "Interlink suggestions");
    popover.hidden = true;
    if (documentObject.body) {
        documentObject.body.appendChild(popover);
    }

    const state = {
        activeInput: null,
        candidates: [],
        selectedIndex: 0,
        trigger: null,
    };

    const close = () => {
        state.activeInput = null;
        state.candidates = [];
        state.selectedIndex = 0;
        state.trigger = null;
        popover.hidden = true;
        popover.replaceChildren();
    };

    const applyCandidate = (candidate) => {
        const inputElement = state.activeInput;
        const trigger = state.trigger;
        if (inputElement === null || trigger === null) {
            return;
        }
        const updater = fieldUpdaters.get(inputElement);
        const cursorOffset = Number.isFinite(inputElement.selectionStart)
            ? inputElement.selectionStart
            : inputElement.value.length;
        const result = insertLinkSuggestion(
            inputElement.value,
            trigger.triggerStart,
            cursorOffset,
            candidate.documentId,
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
    };

    const renderPopover = () => {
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
    };

    const refreshForInput = (inputElement) => {
        if (!fieldUpdaters.has(inputElement)) {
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
        const candidates = filterLinkCandidates(
            context.documents,
            context.activeBlocks,
            context.activeDocumentId,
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
        renderPopover();
    };

    const applyFormatToField = (inputElement, formatKind) => {
        if (inputElement === null || inputElement === undefined || !fieldUpdaters.has(inputElement)) {
            return false;
        }
        const selectionStart = Number.isFinite(inputElement.selectionStart)
            ? inputElement.selectionStart
            : inputElement.value.length;
        const selectionEnd = Number.isFinite(inputElement.selectionEnd)
            ? inputElement.selectionEnd
            : inputElement.value.length;
        const result = applyInlineFormat(
            inputElement.value,
            selectionStart,
            selectionEnd,
            formatKind
        );
        inputElement.value = result.text;
        if (typeof inputElement.focus === "function") {
            inputElement.focus();
        }
        if (typeof inputElement.setSelectionRange === "function") {
            inputElement.setSelectionRange(result.selectionStart, result.selectionEnd);
        }
        const updater = fieldUpdaters.get(inputElement);
        if (typeof updater === "function") {
            updater(result.text);
        }
        if (formatKind === "link") {
            refreshForInput(inputElement);
        }
        return true;
    };

    const handleInput = (event) => {
        const target = event.target;
        if (fieldUpdaters.has(target)) {
            state.selectedIndex = 0;
            refreshForInput(target);
        }
    };

    const handleKeyup = (event) => {
        const target = event.target;
        if (!fieldUpdaters.has(target)) {
            return;
        }
        if (
            event.key === "ArrowUp" ||
            event.key === "ArrowDown" ||
            event.key === "Enter" ||
            event.key === "Tab" ||
            event.key === "Escape"
        ) {
            return;
        }
        refreshForInput(target);
    };

    const handleKeydown = (event) => {
        const target = event.target;
        if (!fieldUpdaters.has(target)) {
            return;
        }

        if ((event.ctrlKey || event.metaKey) && !event.altKey) {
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
            renderPopover();
        } else if (event.key === "ArrowUp") {
            event.preventDefault();
            state.selectedIndex =
                (state.selectedIndex - 1 + state.candidates.length) % state.candidates.length;
            renderPopover();
        } else if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault();
            event.stopPropagation();
            applyCandidate(state.candidates[state.selectedIndex]);
        } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
        }
    };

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
        registerField(inputElement, onValueChange) {
            if (inputElement === null || inputElement === undefined) {
                return;
            }
            fieldUpdaters.set(inputElement, onValueChange);
        },
    };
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
