// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared `.nom` block AST helpers, Framed Block Card header builder, searchable existing-vault
 * media picker, tile visibility binding, and per-document single-active-media playback coordinator
 * shared by `<stratomicon-image-block>`, `<stratomicon-video-block>`, and `<stratomicon-audio-block>`.
 */

import {
    extractFileName,
    formatByteSize,
    formatTimecode,
    getMediaFormatBadge,
} from "./media_model.js";

export const COPY_FEEDBACK_MS = 1_500;
export const MAX_FIELD_SCALARS = 512;
export const MAX_PICKER_VISIBLE_ITEMS = 60;
export const MEDIA_BLOCK_PLAY_EVENT = "stratomicon:media-video-play";
export const PICKER_FILTER_DEBOUNCE_MS = 100;
export const PREVIEW_SYNC_DEBOUNCE_MS = 160;
export const VIDEO_BLOCK_PLAY_EVENT = MEDIA_BLOCK_PLAY_EVENT;

/** @type {WeakMap<Document, Set<(activeSource: HTMLElement) => void>>} */
const ACTIVE_MEDIA_LISTENERS_BY_DOCUMENT = new WeakMap();

/**
 * Attaches tile visibility observation to the nearest tile container (or host element) so mounted
 * block media pauses and releases memory when its hosting tile is hidden.
 * @param {HTMLElement} host Custom element host.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 * @param {{
 *   onHide?: () => void,
 *   onRestore?: () => void,
 *   onTrim?: () => void,
 *   signal?: AbortSignal | null,
 *   trimDelayMs?: number,
 * }} callbacks Visibility callbacks.
 * @returns {() => void}
 */
export function attachBlockTileVisibility(host, ui, callbacks) {
    const target =
        typeof host.closest === "function"
            ? (host.closest("[data-tile-window-body]") ?? host)
            : host;
    if (typeof ui?.dom?.observeTileVisibility === "function") {
        const handle = ui.dom.observeTileVisibility(target, {
            onRestore: callbacks.onRestore,
            onTrim: callbacks.onTrim,
            onVisibilityChange: (visible) => {
                if (!visible) {
                    callbacks.onHide?.();
                }
            },
            signal: callbacks.signal ?? null,
            trimDelayMs: callbacks.trimDelayMs ?? 15_000,
        });
        return () => handle.dispose();
    }
    const onTileVisibility = (event) => {
        const visible = Boolean(
            /** @type {CustomEvent<{ visible?: boolean }>} */ (event)?.detail?.visible
        );
        if (!visible) {
            callbacks.onHide?.();
            callbacks.onTrim?.();
        } else {
            callbacks.onRestore?.();
        }
    };
    target.addEventListener("stratomicon:tile-visibility", onTileVisibility);
    return () => target.removeEventListener("stratomicon:tile-visibility", onTileVisibility);
}

/**
 * Binds `AbortSignal` cleanup for a mounted media block custom element host.
 * @param {HTMLElement} host Custom element host.
 * @param {{ abortCleanup: (() => void) | null }} state Per-host state.
 * @param {AbortSignal | null} signal Per-mount abort signal.
 * @param {(host: HTMLElement) => void} disposeHost Disposer invoked on abort.
 */
export function bindBlockAbortCleanup(host, state, signal, disposeHost) {
    if (typeof state.abortCleanup === "function") {
        state.abortCleanup();
        state.abortCleanup = null;
    }
    if (!signal || typeof signal.addEventListener !== "function") {
        return;
    }
    if (signal.aborted) {
        disposeHost(host);
        return;
    }
    const onAbort = () => disposeHost(host);
    signal.addEventListener("abort", onAbort, { once: true });
    state.abortCleanup = () => signal.removeEventListener("abort", onAbort);
}

/**
 * Builds one `role="switch"` bubble toggle control for boolean `.nom` block fields (`loop`, `muted`)
 * via `context.ui.components.createToggle` (with a matching `.skit-toggle` fallback), exposing
 * `.checked` getter/setter and `"change"` event compatibility on the switch button.
 * @param {Document} documentObject DOM factory.
 * @param {string} labelText Toggle label.
 * @param {boolean} checked Initial checked state.
 * @param {Readonly<StratomiconUiApi> | null} [ui] Optional host UI kit.
 * @param {AbortSignal | null} [signal] Optional lifecycle abort signal.
 * @returns {{ button: HTMLButtonElement & { checked: boolean }, checkbox: HTMLButtonElement & { checked: boolean }, label: HTMLElement, root: HTMLElement }}
 */
export function buildBlockCheckboxControl(
    documentObject,
    labelText,
    checked,
    ui = null,
    signal = null
) {
    const dispatchToggleChange = (targetButton) => {
        if (typeof targetButton?.dispatchEvent !== "function") {
            return;
        }
        const changeEvent =
            typeof globalThis.Event === "function"
                ? new Event("change", { bubbles: true })
                : /** @type {Event} */ (/** @type {unknown} */ ({ bubbles: true, type: "change" }));
        targetButton.dispatchEvent(changeEvent);
    };

    /** @type {UiToggleHandle} */
    let toggleHandle;
    if (typeof ui?.components?.createToggle === "function") {
        toggleHandle = ui.components.createToggle(documentObject, {
            ariaLabel: labelText,
            checked: Boolean(checked),
            className: "video-block-checkbox",
            label: labelText,
            onChange: () => {
                dispatchToggleChange(toggleHandle.button);
            },
            signal: signal ?? undefined,
        });
    } else {
        let isOn = Boolean(checked);
        const root = documentObject.createElement("div");
        root.className = "skit-toggle-row video-block-checkbox";
        const info = documentObject.createElement("div");
        info.className = "skit-toggle-info";
        const labelSpan = documentObject.createElement("span");
        labelSpan.className = "skit-toggle-label";
        labelSpan.textContent = labelText;
        info.appendChild(labelSpan);

        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "skit-toggle";
        button.setAttribute("role", "switch");
        button.setAttribute("aria-label", labelText);
        button.setAttribute("aria-checked", String(isOn));
        const thumb = documentObject.createElement("span");
        thumb.className = "skit-toggle-thumb";
        button.appendChild(thumb);
        button.addEventListener(
            "click",
            () => {
                if (button.disabled) {
                    return;
                }
                isOn = !isOn;
                button.setAttribute("aria-checked", String(isOn));
                dispatchToggleChange(button);
            },
            { signal: signal ?? undefined }
        );
        root.append(info, button);
        toggleHandle = {
            button,
            isChecked: () => isOn,
            root,
            setChecked(next) {
                isOn = Boolean(next);
                button.setAttribute("aria-checked", String(isOn));
            },
            setDisabled(next) {
                button.disabled = Boolean(next);
            },
        };
    }

    const switchButton = /** @type {HTMLButtonElement & { checked: boolean }} */ (
        /** @type {unknown} */ (toggleHandle.button)
    );
    Object.defineProperty(switchButton, "checked", {
        configurable: true,
        get() {
            return toggleHandle.isChecked();
        },
        set(nextValue) {
            toggleHandle.setChecked(Boolean(nextValue));
        },
    });
    return {
        button: switchButton,
        checkbox: switchButton,
        label: toggleHandle.root,
        root: toggleHandle.root,
    };
}

/**
 * Builds one labeled dropdown select group for an enum field (`align`, `width`, `backdrop`).
 * @param {Document} documentObject DOM factory.
 * @param {string} label Field label.
 * @param {ReadonlyArray<string>} values Allowed enum values.
 * @param {string} currentValue Initial value.
 * @param {Readonly<StratomiconUiApi> | null} [ui] Optional host UI kit.
 * @returns {{ group: HTMLDivElement, select: HTMLSelectElement }}
 */
export function buildBlockEnumSelect(documentObject, label, values, currentValue, ui = null) {
    const group = documentObject.createElement("div");
    group.className = "media-block-field-group";
    const labelElement = documentObject.createElement("label");
    labelElement.className = "media-block-field-label";
    labelElement.textContent = label;
    const select =
        typeof ui?.components?.createSelect === "function"
            ? ui.components.createSelect(documentObject, {
                  ariaLabel: label,
                  className: "select-input",
                  options: values.map((value) => ({
                      label: value.charAt(0).toUpperCase() + value.slice(1),
                      value,
                  })),
                  size: "sm",
                  value: currentValue,
              })
            : createFallbackEnumSelect(documentObject, label, values, currentValue);
    group.append(labelElement, select);
    return { group, select };
}

/**
 * Builds the Canonical Framed Block Card resting header bar with format badge, `Open` button
 * (honoring `Ctrl/Meta+Click` -> `{ newWindow: true }`), and optional `Copy path` button.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   activeShellHandle: Readonly<ShellPluginApi> | null,
 *   clearCopyTimer: () => void,
 *   copyLabel: string,
 *   emptyBadgeLabel: string,
 *   isSafePath: (path: string) => boolean,
 *   nom: Readonly<NomHandlerViewContext>,
 *   openTitle: string,
 *   renderGeneration: number,
 *   setCopyTimer: (timerId: ReturnType<typeof setTimeout> | null) => void,
 *   sourcePath: string,
 *   state: { disposed: boolean, generation: number },
 * }} options Header options.
 * @returns {HTMLDivElement}
 */
export function buildBlockRestingHeader(documentObject, options) {
    const {
        activeShellHandle,
        clearCopyTimer,
        copyLabel,
        emptyBadgeLabel,
        isSafePath,
        nom,
        openTitle,
        renderGeneration,
        setCopyTimer,
        sourcePath,
        state,
    } = options;
    const header = documentObject.createElement("div");
    header.className = "media-block-header";

    const badge = documentObject.createElement("span");
    badge.className = "media-block-label";
    badge.textContent =
        sourcePath.length > 0
            ? `${getMediaFormatBadge(sourcePath)} · ${extractFileName(sourcePath)}`
            : emptyBadgeLabel;
    header.appendChild(badge);

    const actions = documentObject.createElement("div");
    actions.className = "media-block-header-actions";

    if (sourcePath.length > 0 && activeShellHandle !== null && isSafePath(sourcePath)) {
        const openButton = documentObject.createElement("button");
        openButton.type = "button";
        openButton.className = "btn btn-xs btn-ghost media-block-action-btn";
        openButton.textContent = "Open";
        openButton.title = `${openTitle} (Ctrl+Click for new window)`;
        openButton.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        openButton.addEventListener("click", (event) => {
            const mouseEvent = /** @type {MouseEvent} */ (event);
            mouseEvent.stopPropagation();
            const openOptions =
                mouseEvent.ctrlKey || mouseEvent.metaKey ? { newWindow: true } : undefined;
            void activeShellHandle?.openVaultFile?.(sourcePath, openOptions);
        });
        actions.appendChild(openButton);
    }

    if (typeof nom.onCopyText === "function" && sourcePath.length > 0) {
        const copyButton = documentObject.createElement("button");
        copyButton.type = "button";
        copyButton.className = "btn btn-xs btn-ghost media-block-action-btn";
        copyButton.textContent = "Copy path";
        copyButton.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        copyButton.addEventListener("click", (event) => {
            event.stopPropagation();
            void Promise.resolve(nom.onCopyText?.(sourcePath, copyLabel)).then((copied) => {
                if (!copied || state.disposed || state.generation !== renderGeneration) {
                    return;
                }
                copyButton.textContent = "Copied";
                clearCopyTimer();
                setCopyTimer(
                    setTimeout(() => {
                        setCopyTimer(null);
                        if (!state.disposed && state.generation === renderGeneration) {
                            copyButton.textContent = "Copy path";
                        }
                    }, COPY_FEEDBACK_MS)
                );
            });
        });
        actions.appendChild(copyButton);
    }

    header.appendChild(actions);
    return header;
}

/**
 * Builds a compact corner `Open` button used when an `app-media::*` block renders with
 * `nom.embedded === true` inside a parent container slot (such as `app-infobox`).
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   activeShellHandle: Readonly<ShellPluginApi> | null,
 *   isSafePath: (path: string) => boolean,
 *   openTitle: string,
 *   sourcePath: string,
 * }} options Open action options.
 * @returns {HTMLButtonElement | null}
 */
export function buildEmbeddedOpenButton(documentObject, options) {
    const { activeShellHandle, isSafePath, openTitle, sourcePath } = options;
    if (sourcePath.length === 0 || activeShellHandle === null || !isSafePath(sourcePath)) {
        return null;
    }
    const openButton = documentObject.createElement("button");
    openButton.type = "button";
    openButton.className = "btn btn-xs media-block-embedded-open-btn";
    openButton.textContent = "Open";
    openButton.title = `${openTitle} (Ctrl+Click for new window)`;
    openButton.addEventListener("mousedown", (event) => {
        event.preventDefault();
        event.stopPropagation();
    });
    openButton.addEventListener("click", (event) => {
        const mouseEvent = /** @type {MouseEvent} */ (event);
        mouseEvent.stopPropagation();
        const openOptions =
            mouseEvent.ctrlKey || mouseEvent.metaKey ? { newWindow: true } : undefined;
        void activeShellHandle?.openVaultFile?.(sourcePath, openOptions);
    });
    return openButton;
}

/**
 * Builds one labeled text or numeric input field group.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   label: string,
 *   placeholder: string,
 *   type?: "number" | "text",
 *   ui?: Readonly<StratomiconUiApi> | null,
 *   value: string,
 * }} descriptor Field metadata.
 * @returns {{ group: HTMLDivElement, input: HTMLInputElement }}
 */
export function buildBlockTextFieldControl(documentObject, descriptor) {
    const group = documentObject.createElement("div");
    group.className = "media-block-field-group";
    const labelElement = documentObject.createElement("label");
    labelElement.className = "media-block-field-label";
    labelElement.textContent = descriptor.label;
    const inputType = descriptor.type ?? "text";
    const input =
        typeof descriptor.ui?.components?.createInput === "function"
            ? descriptor.ui.components.createInput(documentObject, {
                  ariaLabel: descriptor.label,
                  className: "text-input",
                  placeholder: descriptor.placeholder,
                  size: "sm",
                  type: inputType,
                  value: descriptor.value,
              })
            : createFallbackTextInput(documentObject, descriptor.label, inputType, descriptor.placeholder, descriptor.value);
    group.append(labelElement, input);
    return { group, input };
}

/**
 * Builds a searchable existing-vault media picker with delegated clicks and debounced filtering.
 * @param {{
 *   clearPickerTimer: () => void,
 *   collectEntries: (files: Array<VaultFileEntry>) => Array<VaultFileEntry>,
 *   documentObject: Document,
 *   emptyMatchesText: string,
 *   emptyVaultText: string,
 *   filterAriaLabel: string,
 *   filterPlaceholder: string,
 *   getPluginContext: () => NomPluginContext | null,
 *   listAriaLabel: string,
 *   nounPlural: string,
 *   onSelectPath: (relativePath: string) => void,
 *   renderGeneration: number,
 *   setPickerTimer: (timerId: ReturnType<typeof setTimeout> | null) => void,
 *   state: { disposed: boolean, generation: number },
 * }} options Picker configuration.
 * @returns {{ container: HTMLDivElement, refreshList: () => Promise<void> }}
 */
export function buildVaultMediaPickerSection(options) {
    const {
        clearPickerTimer,
        collectEntries,
        documentObject,
        emptyMatchesText,
        emptyVaultText,
        filterAriaLabel,
        filterPlaceholder,
        getPluginContext,
        listAriaLabel,
        nounPlural,
        onSelectPath,
        renderGeneration,
        setPickerTimer,
        state,
    } = options;
    const container = documentObject.createElement("div");
    container.className = "media-block-picker";

    const controls = documentObject.createElement("div");
    controls.className = "media-block-picker-bar";

    const filterInput = documentObject.createElement("input");
    filterInput.type = "search";
    filterInput.className = "text-input media-block-picker-search";
    filterInput.placeholder = filterPlaceholder;
    filterInput.setAttribute("aria-label", filterAriaLabel);
    controls.appendChild(filterInput);

    const list = documentObject.createElement("div");
    list.className = "media-block-picker-list";
    list.setAttribute("role", "listbox");
    list.setAttribute("aria-label", listAriaLabel);

    /** @type {Array<VaultFileEntry>} */
    let vaultEntries = [];

    const renderList = () => {
        const query = filterInput.value.trim().toLowerCase();
        const matches = vaultEntries.filter((entry) =>
            query.length === 0
                ? true
                : `${entry.fileName} ${entry.relativePath}`.toLowerCase().includes(query)
        );
        if (matches.length === 0) {
            const empty = documentObject.createElement("div");
            empty.className = "media-block-picker-empty";
            empty.textContent = vaultEntries.length === 0 ? emptyVaultText : emptyMatchesText;
            list.replaceChildren(empty);
            return;
        }
        const fragment = documentObject.createDocumentFragment();
        const visibleMatches = matches.slice(0, MAX_PICKER_VISIBLE_ITEMS);
        for (const entry of visibleMatches) {
            const item = documentObject.createElement("button");
            item.type = "button";
            item.className = "media-block-picker-item";
            item.setAttribute("data-relative-path", entry.relativePath);
            const pathSpan = documentObject.createElement("span");
            pathSpan.className = "media-block-picker-path";
            pathSpan.textContent = entry.relativePath;
            const metaSpan = documentObject.createElement("span");
            metaSpan.className = "media-block-picker-meta";
            metaSpan.textContent = `${getMediaFormatBadge(entry.relativePath)} · ${formatByteSize(entry.sizeBytes)}`;
            item.append(pathSpan, metaSpan);
            fragment.appendChild(item);
        }
        if (matches.length > MAX_PICKER_VISIBLE_ITEMS) {
            const overflow = documentObject.createElement("div");
            overflow.className = "media-block-picker-empty";
            overflow.textContent = `Showing ${MAX_PICKER_VISIBLE_ITEMS} of ${matches.length} ${nounPlural}. Narrow the filter to see more.`;
            fragment.appendChild(overflow);
        }
        list.replaceChildren(fragment);
    };

    list.addEventListener("click", (event) => {
        let current = /** @type {HTMLElement | null} */ (event.target);
        while (current && current !== list) {
            const relativePath = current.getAttribute?.("data-relative-path");
            if (relativePath) {
                onSelectPath(relativePath);
                return;
            }
            current = /** @type {HTMLElement | null} */ (current.parentNode ?? null);
        }
    });

    const refreshList = async () => {
        const transport = getPluginContext()?.transport;
        if (typeof transport?.listVaultFiles !== "function") {
            return;
        }
        try {
            const files = await transport.listVaultFiles();
            if (state.disposed || state.generation !== renderGeneration) {
                return;
            }
            vaultEntries = collectEntries(files);
            renderList();
        } catch {
            // Keep picker gracefully empty if listing fails.
        }
    };

    filterInput.addEventListener("input", () => {
        clearPickerTimer();
        setPickerTimer(
            setTimeout(() => {
                setPickerTimer(null);
                if (!state.disposed && state.generation === renderGeneration) {
                    renderList();
                }
            }, PICKER_FILTER_DEBOUNCE_MS)
        );
    });

    container.append(controls, list);
    void refreshList();
    return { container, refreshList };
}

/**
 * Formats an optional `[start, end]` clip range label for resting video/audio block facades.
 * @param {number | null} start Start offset in seconds.
 * @param {number | null} end End offset in seconds.
 * @returns {string}
 */
export function formatMediaClipRangeBadge(start, end) {
    const hasStart = typeof start === "number" && Number.isFinite(start) && start > 0;
    const hasEnd = typeof end === "number" && Number.isFinite(end) && end > 0;
    if (hasStart && hasEnd) {
        return `${formatTimecode(start)}-${formatTimecode(end)}`;
    }
    if (hasStart) {
        return `from ${formatTimecode(start)}`;
    }
    if (hasEnd) {
        return `0:00-${formatTimecode(end)}`;
    }
    return "";
}

/**
 * Reads the first argument string of direct field `fieldName` on `block`.
 * @param {NomBlock} block Block AST node.
 * @param {string} fieldName Direct field name.
 * @param {string} fallback Default value when absent.
 * @returns {string}
 */
export function getBlockFieldValue(block, fieldName, fallback) {
    for (const member of block?.children ?? []) {
        if (member.kind === "field" && member.name === fieldName) {
            return String(member.arguments?.[0]?.value ?? fallback);
        }
    }
    return fallback;
}

/**
 * Returns true when an incoming `.nom` context update remains in inline Edit mode on the same block.
 * @param {{ editorBlock: NomBlock | null }} state Per-host state.
 * @param {Readonly<NomHandlerViewContext> | null | undefined} previousNom Previous context.
 * @param {Readonly<NomHandlerViewContext> | null | undefined} nextNom Incoming context.
 * @returns {boolean}
 */
export function isSameInlineEditSession(state, previousNom, nextNom) {
    return Boolean(
        state.editorBlock !== null &&
            previousNom?.isEditing &&
            !previousNom?.readOnly &&
            nextNom?.isEditing &&
            !nextNom?.readOnly &&
            state.editorBlock === nextNom.block
    );
}

/**
 * Normalizes a candidate enum value against an allowlist.
 * @param {string} rawValue Candidate enum string.
 * @param {ReadonlyArray<string>} allowedValues Allowed values.
 * @param {string} fallback Default value.
 * @returns {string}
 */
export function normalizeBlockEnum(rawValue, allowedValues, fallback) {
    return allowedValues.includes(rawValue) ? rawValue : fallback;
}

/**
 * Broadcasts that `activeSource` has started playing so every other mounted video or audio block
 * in the same `Document` pauses automatically (single active media playback per document).
 * @param {Document | null | undefined} documentObject Owning document.
 * @param {HTMLElement} activeSource Playing block host or media element.
 */
export function notifyDocumentMediaPlay(documentObject, activeSource) {
    if (!documentObject) {
        return;
    }
    const listeners = ACTIVE_MEDIA_LISTENERS_BY_DOCUMENT.get(documentObject);
    if (listeners) {
        for (const listener of [...listeners]) {
            listener(activeSource);
        }
    }
    if (typeof documentObject.dispatchEvent === "function") {
        const eventObj =
            typeof globalThis.CustomEvent === "function"
                ? new CustomEvent(MEDIA_BLOCK_PLAY_EVENT, { detail: { source: activeSource } })
                : /** @type {Event} */ (
                      /** @type {unknown} */ ({
                          detail: { source: activeSource },
                          type: MEDIA_BLOCK_PLAY_EVENT,
                      })
                  );
        try {
            documentObject.dispatchEvent(eventObj);
        } catch {
            // Ignore synthetic document dispatch quirks.
        }
    }
}

/**
 * Alias of `notifyDocumentMediaPlay` retained for video block callers.
 * @param {Document | null | undefined} documentObject Owning document.
 * @param {HTMLElement} activeSource Playing block host or `<video>` element.
 */
export function notifyDocumentVideoPlay(documentObject, activeSource) {
    notifyDocumentMediaPlay(documentObject, activeSource);
}

/**
 * Updates or removes a direct field on `block.children`, omitting optional empty or default values
 * for minimal canonical `.nom` files while preserving all unrecognized `NOM-EXT-001` fields.
 * @param {NomBlock} block Target block AST node.
 * @param {string} fieldName Direct field identifier.
 * @param {string} value Next field value.
 * @param {"bare" | "quoted"} tokenKind Canonical `NOM Base 1.0.0` argument token kind.
 * @param {{ defaultValue?: string, keepWhenEmpty?: boolean }} [options] Serialization options.
 */
export function setBlockFieldValue(block, fieldName, value, tokenKind, options = {}) {
    if (!Array.isArray(block.children)) {
        block.children = [];
    }
    const existingIndex = block.children.findIndex(
        (member) => member.kind === "field" && member.name === fieldName
    );
    const shouldOmit =
        (!options.keepWhenEmpty && value.length === 0) ||
        (typeof options.defaultValue === "string" && value === options.defaultValue);
    if (shouldOmit) {
        if (existingIndex >= 0) {
            block.children.splice(existingIndex, 1);
        }
        return;
    }
    /** @type {NomBlockMember} */
    const nextField = {
        arguments: [{ kind: tokenKind, value }],
        kind: "field",
        name: fieldName,
    };
    if (existingIndex >= 0) {
        block.children[existingIndex] = nextField;
    } else {
        block.children.push(nextField);
    }
}

/**
 * Subscribes a media block instance to single-active-playback coordination for `documentObject`.
 * @param {Document | null | undefined} documentObject Owning document.
 * @param {(activeSource: HTMLElement) => void} callback Invoked whenever another media block starts playing.
 * @returns {() => void}
 */
export function subscribeDocumentMediaPlay(documentObject, callback) {
    if (!documentObject) {
        return () => {};
    }
    let listeners = ACTIVE_MEDIA_LISTENERS_BY_DOCUMENT.get(documentObject);
    if (!listeners) {
        listeners = new Set();
        ACTIVE_MEDIA_LISTENERS_BY_DOCUMENT.set(documentObject, listeners);
    }
    listeners.add(callback);
    return () => {
        listeners?.delete(callback);
        if (listeners && listeners.size === 0) {
            ACTIVE_MEDIA_LISTENERS_BY_DOCUMENT.delete(documentObject);
        }
    };
}

/**
 * Alias of `subscribeDocumentMediaPlay` retained for video block callers.
 * @param {Document | null | undefined} documentObject Owning document.
 * @param {(activeSource: HTMLElement) => void} callback Invoked whenever another media block starts playing.
 * @returns {() => void}
 */
export function subscribeDocumentVideoPlay(documentObject, callback) {
    return subscribeDocumentMediaPlay(documentObject, callback);
}

/**
 * Fallback `<select>` builder when `context.ui.components` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Accessible label.
 * @param {ReadonlyArray<string>} values Allowed values.
 * @param {string} currentValue Initial value.
 * @returns {HTMLSelectElement}
 */
function createFallbackEnumSelect(documentObject, label, values, currentValue) {
    const select = documentObject.createElement("select");
    select.className = "select-input";
    select.setAttribute("aria-label", label);
    for (const value of values) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = value;
        optionElement.textContent = value.charAt(0).toUpperCase() + value.slice(1);
        select.appendChild(optionElement);
    }
    select.value = currentValue;
    return select;
}

/**
 * Fallback `<input>` builder when `context.ui.components` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Accessible label.
 * @param {string} inputType Input type.
 * @param {string} placeholder Placeholder text.
 * @param {string} value Initial value.
 * @returns {HTMLInputElement}
 */
function createFallbackTextInput(documentObject, label, inputType, placeholder, value) {
    const input = documentObject.createElement("input");
    input.type = inputType;
    input.className = "text-input";
    input.value = value;
    input.placeholder = placeholder;
    input.setAttribute("aria-label", label);
    return input;
}
