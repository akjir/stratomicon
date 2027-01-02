// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM floating `[[` interlink autocomplete and inline formatting shortcut controller.
 */

import {
    applyInlineFormat,
    buildCreateStubLinkCandidate,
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
const SHIFT_FORMAT_SHORTCUTS = new Map([
    ["h", "highlight"],
    ["x", "strikethrough"],
]);

/**
 * Creates a leak-free delegated interlink autocomplete and formatting shortcut controller.
 * @param {{ documentObject: Document, getContext: () => { activeBlocks: Array<NomBlock>, activeEntityId: string | null, entities: Array<EntitySummary>, getEntityBlocks?: (entityId: string) => Promise<Array<NomBlock>>, vaultFiles?: Array<VaultFileEntry> }, globalObject?: StratomiconGlobalObject, onCreateStubEntity?: (target: { relativePath: string, title: string }) => Promise<{ entityId: string } | null> | { entityId: string } | null }} options Controller options.
 * @returns {{ applyFormatToField: (inputElement: HTMLInputElement | HTMLTextAreaElement, formatKind: "bold" | "code" | "highlight" | "italic" | "link" | "strikethrough") => boolean, close: () => void, containsNode: (node: Node | null | undefined) => boolean, dispose: () => void, isOpen: () => boolean, registerField: (inputElement: HTMLInputElement | HTMLTextAreaElement, onValueChange: (nextValue: string) => void, fieldOptions?: { disableFormatShortcuts?: boolean }) => void }}
 */
export function createLinkAutocomplete(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const getContext = options.getContext;
    const onCreateStubEntity =
        typeof options.onCreateStubEntity === "function" ? options.onCreateStubEntity : null;

    const fieldRegistrations = new WeakMap();
    const popover = createAutocompletePopover(documentObject);
    const state = {
        activeInput: null,
        candidates: [],
        createSeq: 0,
        creating: false,
        disposed: false,
        lookupSeq: 0,
        selectedIndex: 0,
        trigger: null,
        viewportListenersBound: false,
    };

    const handleViewportChange = () => {
        if (!popover.hidden && state.activeInput !== null) {
            positionPopover(popover, state.activeInput, globalObject);
        }
    };
    const bindViewportListeners = () => {
        if (state.viewportListenersBound || state.disposed) {
            return;
        }
        state.viewportListenersBound = true;
        documentObject.addEventListener("scroll", handleViewportChange, {
            capture: true,
            passive: true,
        });
        if (typeof globalObject.addEventListener === "function") {
            globalObject.addEventListener("resize", handleViewportChange, { passive: true });
        }
    };
    const unbindViewportListeners = () => {
        if (!state.viewportListenersBound) {
            return;
        }
        state.viewportListenersBound = false;
        documentObject.removeEventListener("scroll", handleViewportChange, true);
        if (typeof globalObject.removeEventListener === "function") {
            globalObject.removeEventListener("resize", handleViewportChange);
        }
    };

    const close = () => {
        unbindViewportListeners();
        closeAutocompletePopover(popover, state);
    };
    const applyCandidate = (candidate, useAliasLabel = false) =>
        applyAutocompleteCandidate(
            documentObject,
            candidate,
            state,
            fieldRegistrations,
            onCreateStubEntity,
            close,
            useAliasLabel
        );
    const render = () => {
        renderAutocompletePopover(
            documentObject,
            globalObject,
            popover,
            state,
            applyCandidate,
            close
        );
        if (!popover.hidden) {
            bindViewportListeners();
        }
    };
    const refreshForInput = (inputElement) =>
        refreshAutocompleteForInput(
            inputElement,
            fieldRegistrations,
            getContext,
            onCreateStubEntity,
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

    documentObject.addEventListener("input", handleInput, true);
    documentObject.addEventListener("keyup", handleKeyup, true);
    documentObject.addEventListener("keydown", handleKeydown, true);
    documentObject.addEventListener("mousedown", handlePointerDown, true);
    documentObject.addEventListener("focusout", handleFocusOut, true);

    return {
        applyFormatToField,
        close,
        containsNode(node) {
            return node !== null && node !== undefined && popover.contains(node);
        },
        dispose() {
            state.disposed = true;
            state.creating = false;
            state.createSeq += 1;
            close();
            documentObject.removeEventListener("input", handleInput, true);
            documentObject.removeEventListener("keyup", handleKeyup, true);
            documentObject.removeEventListener("keydown", handleKeydown, true);
            documentObject.removeEventListener("mousedown", handlePointerDown, true);
            documentObject.removeEventListener("focusout", handleFocusOut, true);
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
 * Inserts a selected autocomplete interlink candidate (or creates a stub entity first) into the active text field.
 * Emits canonical `[[<entityId>]]` by default (`Enter`/`Tab`) or `[[<entityId>|<matchedAlias>]]`
 * when `useAliasLabel` is true (`Shift+Enter`/`Shift+Click`) and an alias matched.
 * @param {Document} documentObject Active DOM document.
 * @param {any} candidate Selected suggestion entry.
 * @param {{ activeInput: HTMLInputElement | HTMLTextAreaElement | null, createSeq: number, creating: boolean, disposed: boolean, trigger: any }} state Live popover state.
 * @param {WeakMap<object, { disableFormatShortcuts: boolean, onValueChange: (nextValue: string) => void }>} fieldRegistrations Registered field descriptors.
 * @param {((target: { relativePath: string, title: string }) => Promise<{ entityId: string } | null> | { entityId: string } | null) | null} onCreateStubEntity Optional stub creator callback.
 * @param {() => void} close Popover close callback.
 * @param {boolean} [useAliasLabel] True to insert a labeled interlink with `candidate.matchedAlias`.
 */
function applyAutocompleteCandidate(
    documentObject,
    candidate,
    state,
    fieldRegistrations,
    onCreateStubEntity,
    close,
    useAliasLabel = false
) {
    const inputElement = state.activeInput;
    const trigger = state.trigger;
    if (inputElement === null || trigger === null || candidate === null || candidate === undefined) {
        return;
    }
    if (candidate.kind === "create") {
        applyCreateStubCandidate(
            documentObject,
            candidate,
            inputElement,
            trigger,
            state,
            fieldRegistrations,
            onCreateStubEntity,
            close
        );
        return;
    }
    const registration = fieldRegistrations.get(inputElement);
    const updater = registration?.onValueChange;
    const cursorOffset = Number.isFinite(inputElement.selectionStart)
        ? inputElement.selectionStart
        : inputElement.value.length;
    const explicitLabel =
        useAliasLabel &&
        typeof candidate.matchedAlias === "string" &&
        candidate.matchedAlias.length > 0
            ? candidate.matchedAlias
            : null;
    insertResolvedLinkIntoField(
        documentObject,
        inputElement,
        trigger.triggerStart,
        cursorOffset,
        candidate.entityId,
        candidate.blockId,
        updater,
        explicitLabel
    );
    close();
}

/**
 * Creates a stub `.nom` entity asynchronously and inserts its canonical Base62 link into `inputElement`
 * only when the field remains connected, editable, and unchanged since creation started, and no
 * subsequent external `close()` (vault close, window switch, mode toggle, or cancel) invalidated the request.
 * @param {Document} documentObject Active DOM document.
 * @param {{ relativePath: string, title: string }} candidate Create-stub candidate descriptor.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Active input or textarea element.
 * @param {{ triggerStart: number }} trigger Active `[[` trigger descriptor.
 * @param {{ createSeq: number, creating: boolean, disposed: boolean }} state Live popover state.
 * @param {WeakMap<object, { disableFormatShortcuts: boolean, onValueChange: (nextValue: string) => void }>} fieldRegistrations Registered field descriptors.
 * @param {((target: { relativePath: string, title: string }) => Promise<{ entityId: string } | null> | { entityId: string } | null) | null} onCreateStubEntity Optional stub creator callback.
 * @param {() => void} close Popover close callback.
 */
function applyCreateStubCandidate(
    documentObject,
    candidate,
    inputElement,
    trigger,
    state,
    fieldRegistrations,
    onCreateStubEntity,
    close
) {
    if (state.disposed || state.creating || typeof onCreateStubEntity !== "function") {
        return;
    }
    const inputSnapshot = inputElement.value;
    const triggerStart = trigger.triggerStart;
    const cursorOffset = Number.isFinite(inputElement.selectionStart)
        ? inputElement.selectionStart
        : inputElement.value.length;
    const targetPayload = {
        relativePath: candidate.relativePath,
        title: candidate.title,
    };

    close();
    state.creating = true;
    state.createSeq += 1;
    const requestSeq = state.createSeq;

    let creationPromise;
    try {
        creationPromise = Promise.resolve(onCreateStubEntity(targetPayload));
    } catch {
        if (state.createSeq === requestSeq) {
            state.creating = false;
        }
        return;
    }

    void creationPromise
        .then((created) => {
            const createdEntityId =
                typeof created?.entityId === "string" ? created.entityId : "";
            if (
                state.disposed ||
                state.createSeq !== requestSeq ||
                createdEntityId.length === 0 ||
                !fieldRegistrations.has(inputElement) ||
                inputElement.isConnected === false ||
                inputElement.readOnly ||
                inputElement.disabled ||
                inputElement.value !== inputSnapshot
            ) {
                return;
            }
            const updater = fieldRegistrations.get(inputElement)?.onValueChange;
            insertResolvedLinkIntoField(
                documentObject,
                inputElement,
                triggerStart,
                cursorOffset,
                createdEntityId,
                null,
                updater
            );
        })
        .catch(() => {
            // Creation errors are surfaced via host notices inside onCreateStubEntity.
        })
        .finally(() => {
            if (state.createSeq === requestSeq) {
                state.creating = false;
            }
        });
}

/**
 * Applies inline formatting syntax (`bold`, `italic`, `strikethrough`, `highlight`, `code`, `link`) to a registered text field.
 * @param {HTMLInputElement | HTMLTextAreaElement | null | undefined} inputElement Target text control.
 * @param {"bold" | "code" | "highlight" | "italic" | "link" | "strikethrough"} formatKind Formatting kind.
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
 * Resets autocomplete state, invalidates any in-flight async creation insertion, and hides the floating listbox node.
 * @param {HTMLElement} popover Floating listbox element.
 * @param {{ activeInput: any, candidates: Array<any>, createSeq: number, creating: boolean, lookupSeq: number, selectedIndex: number, trigger: any }} state Mutable state record.
 */
function closeAutocompletePopover(popover, state) {
    state.lookupSeq += 1;
    state.createSeq += 1;
    state.creating = false;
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
 * Dispatches inline formatting shortcuts (`Ctrl/Cmd+B/I/E/L` and `Ctrl/Cmd+Shift+X/H`, ignoring IME composition)
 * and keyboard navigation inside the open autocomplete listbox.
 * @param {KeyboardEvent} event Capture-phase keydown event.
 * @param {WeakMap<object, { disableFormatShortcuts: boolean, onValueChange: (nextValue: string) => void }>} fieldRegistrations Registered field descriptors.
 * @param {HTMLElement} popover Floating listbox element.
 * @param {{ activeInput: any, candidates: Array<any>, selectedIndex: number, trigger: any }} state Mutable state record.
 * @param {(inputElement: any, formatKind: any) => boolean} applyFormatToField Formatting helper.
 * @param {(candidate: any, useAliasLabel?: boolean) => void} applyCandidate Candidate insertion callback.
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
        !event.isComposing
    ) {
        const normalizedKey = String(event.key ?? "").toLowerCase();
        const shortcutFormat = event.shiftKey
            ? SHIFT_FORMAT_SHORTCUTS.get(normalizedKey)
            : FORMAT_SHORTCUTS.get(normalizedKey);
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
        const useAliasLabel = event.key === "Enter" && Boolean(event.shiftKey);
        applyCandidate(state.candidates[state.selectedIndex], useAliasLabel);
    } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
    }
}

/**
 * Replaces the `[[...` range in `inputElement` with a canonical `NOM-ADDR-001` link token,
 * places the caret immediately after `]]`, notifies `updater`, and restores focus only when focus
 * has not already moved to another interactive control.
 * @param {Document} documentObject Active DOM document.
 * @param {HTMLInputElement | HTMLTextAreaElement} inputElement Target text field.
 * @param {number} triggerStart Start index of `[[`.
 * @param {number} cursorOffset Caret offset captured when accepting the candidate.
 * @param {string} entityId Resolved 10-character Base62 entity ID.
 * @param {string | null} blockId Optional target block ID.
 * @param {((nextValue: string) => void) | undefined} updater Field change callback.
 * @param {string | null} [explicitLabel] Optional sanitized display label (`[[<address>|<label>]]`).
 */
function insertResolvedLinkIntoField(
    documentObject,
    inputElement,
    triggerStart,
    cursorOffset,
    entityId,
    blockId,
    updater,
    explicitLabel = null
) {
    const result = insertLinkSuggestion(
        inputElement.value,
        triggerStart,
        cursorOffset,
        entityId,
        blockId,
        explicitLabel
    );
    inputElement.value = result.text;
    if (typeof inputElement.setSelectionRange === "function") {
        inputElement.setSelectionRange(result.cursorOffset, result.cursorOffset);
    }
    if (typeof updater === "function") {
        updater(result.text);
    }
    const activeElement = documentObject.activeElement ?? null;
    if (
        typeof inputElement.focus === "function" &&
        (activeElement === null ||
            activeElement === documentObject.body ||
            activeElement === inputElement)
    ) {
        inputElement.focus();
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
 * @param {() => { activeBlocks: Array<NomBlock>, activeEntityId: string | null, entities: Array<EntitySummary>, getEntityBlocks?: (entityId: string) => Promise<Array<NomBlock>>, vaultFiles?: Array<VaultFileEntry> }} getContext Context provider.
 * @param {((target: { relativePath: string, title: string }) => Promise<{ entityId: string } | null> | { entityId: string } | null) | null} onCreateStubEntity Optional stub creator callback.
 * @param {{ activeInput: any, candidates: Array<any>, creating: boolean, disposed: boolean, lookupSeq: number, selectedIndex: number, trigger: any }} state Mutable state record.
 * @param {() => void} render Popover render callback.
 * @param {() => void} close Popover close callback.
 */
function refreshAutocompleteForInput(
    inputElement,
    fieldRegistrations,
    getContext,
    onCreateStubEntity,
    state,
    render,
    close
) {
    if (state.disposed || state.creating) {
        return;
    }
    if (!fieldRegistrations.has(inputElement) || inputElement.readOnly || inputElement.disabled) {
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
                    state.disposed ||
                    state.lookupSeq !== requestSeq ||
                    !fieldRegistrations.has(inputElement) ||
                    inputElement.readOnly ||
                    inputElement.disabled ||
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

    /** @type {Array<{ blockId: string | null, entityId: string | null, kind?: "create", label: string, matchedAlias?: string | null, relativePath?: string, subtitle: string, title?: string }>} */
    const candidates = filterLinkCandidates(
        context.entities,
        context.activeBlocks,
        context.activeEntityId,
        trigger,
        MAX_SUGGESTIONS
    );
    if (!trigger.isBlockLookup && typeof onCreateStubEntity === "function") {
        const createCandidate = buildCreateStubLinkCandidate(
            trigger.entityQuery,
            context.entities,
            context.vaultFiles
        );
        if (createCandidate !== null) {
            candidates.push(createCandidate);
        }
    }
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
 * @param {(candidate: any, useAliasLabel?: boolean) => void} applyCandidate Candidate insertion callback.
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
        const candidateKind =
            candidate.kind === "create"
                ? "create"
                : candidate.blockId !== null
                  ? "block"
                  : "entity";
        const classNames = ["link-autocomplete-item"];
        if (candidateKind === "create") {
            classNames.push("link-autocomplete-item-create");
        }
        if (index === state.selectedIndex) {
            classNames.push("link-autocomplete-item-active");
        }
        optionButton.className = classNames.join(" ");
        optionButton.dataset.candidateKind = candidateKind;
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

        if (typeof candidate.matchedAlias === "string" && candidate.matchedAlias.length > 0) {
            optionButton.title = "Enter inserts canonical link; Shift+Enter inserts alias label";
        }
        optionButton.addEventListener("mousedown", (event) => {
            event.preventDefault();
        });
        optionButton.addEventListener("click", (event) => {
            applyCandidate(candidate, Boolean(event.shiftKey));
        });
        fragment.appendChild(optionButton);
    });

    popover.replaceChildren(fragment);
    popover.hidden = false;
    positionPopover(popover, state.activeInput, globalObject);
}
