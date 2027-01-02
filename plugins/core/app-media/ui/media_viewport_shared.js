// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared viewport chrome, file descriptor normalization, sibling navigation, external open/reveal,
 * overflow popover menus, and `WindowShell` 4-tier presentation-mode hover-overlay coordination
 * used across `app-media`'s image, video, and audio viewers.
 */

import { createMediaIcon } from "./media_icons.js";
import {
    extractFileName,
    extractLowercaseExtension,
    resolveSiblingNavigation,
} from "./media_model.js";

const DEFAULT_OVERLAY_AUTOHIDE_MS = 2_600;
const MAX_FULLSCREEN_EXIT_STEPS = 4;

/**
 * @typedef {{
 *   canNavigateSiblings: boolean,
 *   displayPath: string,
 *   fileName: string,
 *   fileUrl: string | null,
 *   grantToken: string | null,
 *   mimeType: string,
 *   probeMedia: (() => Promise<MediaProbeReport>) | null,
 *   readBase64: (() => Promise<{ bytesBase64?: string, mimeType?: string } | null>) | null,
 *   readByteRange: ((start: number, end: number, options?: { signal?: AbortSignal | null } | null) => Promise<{ bytes: Uint8Array, totalBytes: number | null } | null>) | null,
 *   readCompanionSubtitle: (() => Promise<SystemFileBinary | null>) | null,
 *   relativePath: string,
 *   resolveMediaUrl: (() => string | null | Promise<string | null>) | null,
 *   siblingCount: number,
 *   siblingIndex: number,
 *   sizeBytes: number,
 *   sourceKind: "vault" | "system",
 * }} NormalizedMediaFileDescriptor
 */

/**
 * Builds the destructive `Delete file` overflow menu section placed at the bottom of Image,
 * Video, and Audio `More` popovers when deletion is available for the active vault file.
 * @param {{
 *   canDelete: boolean,
 *   disabled?: boolean,
 *   onDelete?: (() => void) | null,
 * }} config Delete menu item configuration.
 * @returns {Array<Record<string, any>>}
 */
export function buildDeleteFileMenuItems(config) {
    if (!config.canDelete || typeof config.onDelete !== "function") {
        return [];
    }
    return [
        { divider: true },
        {
            action: "delete-file",
            danger: true,
            disabled: Boolean(config.disabled),
            icon: "trash",
            label: "Delete file",
            onSelect: () => config.onDelete?.(),
        },
    ];
}

/**
 * Builds the declarative overflow menu DOM inside `container` using safe DOM primitives.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLElement} container Popover host container.
 * @param {() => void} closePopover Closes the active popover.
 * @param {ReadonlyArray<{
 *   action?: string,
 *   active?: boolean,
 *   danger?: boolean,
 *   disabled?: boolean,
 *   divider?: boolean,
 *   hidden?: boolean,
 *   icon?: string,
 *   keepOpen?: boolean,
 *   label?: string,
 *   onSelect?: () => void,
 *   shortcut?: string,
 * }>} items Menu item descriptors.
 * @param {Readonly<StratomiconUiApi> | null} [ui] Optional host UI kit.
 */
export function buildOverflowMenu(documentObject, container, closePopover, items, ui = null) {
    const menu = documentObject.createElement("div");
    menu.className = "media-overflow-menu";
    menu.setAttribute("role", "menu");

    for (const item of items) {
        if (!item) {
            continue;
        }
        if (item.divider === true) {
            if (item.hidden === true) {
                continue;
            }
            const divider = documentObject.createElement("div");
            divider.className = "media-overflow-divider";
            divider.setAttribute("role", "separator");
            menu.appendChild(divider);
            continue;
        }
        const button = documentObject.createElement("button");
        button.type = "button";
        const itemClasses = ["media-overflow-item"];
        if (item.active) {
            itemClasses.push("is-active");
        }
        if (item.danger) {
            itemClasses.push("is-danger");
        }
        button.className = itemClasses.join(" ");
        button.setAttribute("role", "menuitem");
        if (typeof item.action === "string" && item.action.length > 0) {
            button.setAttribute("data-action", item.action);
        }
        if (item.disabled) {
            button.disabled = true;
        }
        if (item.hidden) {
            button.hidden = true;
        }
        const leading = documentObject.createElement("span");
        leading.className = "media-overflow-item-leading";
        if (typeof item.icon === "string" && item.icon.length > 0) {
            leading.appendChild(createMediaIcon(documentObject, item.icon, { size: "xs", ui }));
        }
        leading.appendChild(documentObject.createTextNode(String(item.label ?? "")));
        button.appendChild(leading);
        if (typeof item.shortcut === "string" && item.shortcut.length > 0) {
            const kbd =
                typeof ui?.dom?.createKbdBadge === "function"
                    ? ui.dom.createKbdBadge(documentObject, item.shortcut)
                    : createMediaFallbackKbd(documentObject, item.shortcut);
            button.appendChild(kbd);
        }
        button.addEventListener("click", () => {
            if (item.keepOpen !== true) {
                closePopover();
            }
            item.onSelect?.();
        });
        menu.appendChild(button);
    }

    container.replaceChildren(menu);
}

/**
 * Builds the `Display mode` menu entries shared by Image, Video, and Audio `More` popovers.
 * @param {{
 *   currentMode: WindowPresentationMode,
 *   hasWindowShell: boolean,
 *   onSelectMode: (mode: WindowPresentationMode) => void,
 * }} config Mode menu configuration.
 */
export function buildPresentationMenuItems(config) {
    const { currentMode, hasWindowShell, onSelectMode } = config;
    /** @type {Array<Record<string, any>>} */
    const items = [];
    if (hasWindowShell) {
        items.push(
            {
                action: "mode-normal",
                active: currentMode === "normal",
                icon: "fit",
                label: "Normal mode",
                onSelect: () => onSelectMode("normal"),
            },
            {
                action: "mode-pane-full",
                active: currentMode === "pane-full",
                icon: "pane-full",
                label: "Window full (overlay)",
                onSelect: () => onSelectMode("pane-full"),
                shortcut: "Alt+F",
            },
            {
                action: "mode-app-fullscreen",
                active: currentMode === "app-fullscreen",
                icon: "app-fullscreen",
                label: "App fullscreen",
                onSelect: () => onSelectMode("app-fullscreen"),
                shortcut: "Alt+Shift+F",
            }
        );
    }
    items.push({
        action: "mode-os-fullscreen",
        active: currentMode === "os-fullscreen",
        icon: "monitor",
        label: "Screen fullscreen",
        onSelect: () => onSelectMode("os-fullscreen"),
        shortcut: "F",
    });
    return items;
}

/**
 * Builds the shared Prev / Counter / Next sibling navigation group used in all viewer toolbars.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ nextLabel: string, prevLabel: string }} labels Accessible button labels.
 */
export function buildSiblingNavGroup(documentObject, ui, labels) {
    const navGroup = documentObject.createElement("div");
    navGroup.className = "media-viewer-toolbar-group";
    navGroup.hidden = true;
    const prevButton = makeMediaIconButton(documentObject, ui, {
        action: "prev",
        ariaLabel: labels.prevLabel,
        icon: "prev",
    });
    const siblingReadout = documentObject.createElement("span");
    siblingReadout.className = "media-viewer-meta skit-tabular";
    const nextButton = makeMediaIconButton(documentObject, ui, {
        action: "next",
        ariaLabel: labels.nextLabel,
        icon: "next",
    });
    navGroup.append(prevButton, siblingReadout, nextButton);
    return { navGroup, nextButton, prevButton, siblingReadout };
}

/**
 * Returns true when `file` is a vault-contained media file and `filesApi.deleteVaultFile` is available.
 * @param {NormalizedMediaFileDescriptor} file Active normalized media file descriptor.
 * @param {Readonly<PluginFilesApi> | null | undefined} filesApi Scoped plugin files API.
 * @returns {boolean}
 */
export function canDeleteVaultMediaFile(file, filesApi) {
    return (
        file.sourceKind !== "system" &&
        file.relativePath.length > 0 &&
        typeof filesApi?.deleteVaultFile === "function"
    );
}

/**
 * Creates a fallback badge span when `context.ui.components` is unavailable in minimal mocks.
 * @param {Document} documentObject DOM factory.
 * @param {string} className Extra class name.
 * @returns {HTMLSpanElement}
 */
export function createMediaFallbackBadge(documentObject, className) {
    const badge = documentObject.createElement("span");
    badge.className = `skit-chip skit-badge-accent skit-tabular ${className}`;
    return badge;
}

/**
 * Creates a fallback `<kbd>` badge when `context.ui.dom` is unavailable in minimal mocks.
 * @param {Document} documentObject DOM factory.
 * @param {string} label Key label.
 * @returns {HTMLElement}
 */
export function createMediaFallbackKbd(documentObject, label) {
    const kbd = documentObject.createElement("kbd");
    kbd.className = "skit-kbd";
    kbd.textContent = label;
    return kbd;
}

/**
 * Creates a fallback `<select>` control when `context.ui.components` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @param {{ action: string, ariaLabel: string, className: string, options: ReadonlyArray<{ label: string, value: string }>, value: string }} config Select config.
 * @returns {HTMLSelectElement}
 */
export function createMediaFallbackSelect(documentObject, config) {
    const select = documentObject.createElement("select");
    select.className = config.className;
    select.setAttribute("data-action", config.action);
    select.setAttribute("aria-label", config.ariaLabel);
    for (const choice of config.options) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = choice.value;
        optionElement.textContent = choice.label;
        select.appendChild(optionElement);
    }
    select.value = config.value;
    return select;
}

/**
 * Creates a fallback toolbar element when `context.ui.components.createToolbar` is unavailable.
 * @param {Document} documentObject DOM factory.
 * @param {{ ariaLabel: string, center: HTMLElement, className: string, left: HTMLElement, right: Array<HTMLElement> }} config Toolbar slots.
 * @returns {HTMLDivElement}
 */
export function createMediaFallbackToolbar(documentObject, config) {
    const toolbar = documentObject.createElement("div");
    toolbar.className = config.className;
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", config.ariaLabel);
    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "media-viewer-toolbar-group";
    for (const child of config.right) {
        rightGroup.appendChild(child);
    }
    toolbar.append(config.left, config.center, rightGroup);
    return toolbar;
}

/**
 * Coordinates `WindowShell` 4-tier presentation modes (`normal`, `pane-full`, `app-fullscreen`,
 * `os-fullscreen`) and YouTube-style hover-reveal overlay controls across Image, Video, and Audio.
 *
 * When hosted inside a `WindowShell`, delegates fullscreen transitions through `windowShell` and
 * suppresses the duplicate Shell exit chip so the media overlay toolbar owns mode switching.
 * When embedded standalone without a `WindowShell`, falls back to the DOM Fullscreen API.
 * @param {{
 *   autoHideMs?: number,
 *   chromeElements: ReadonlyArray<HTMLElement | null | undefined>,
 *   documentObject: Document,
 *   fullscreenButton?: HTMLButtonElement | null,
 *   isKeepVisible?: (() => boolean) | null,
 *   onModeChange?: ((mode: WindowPresentationMode) => void) | null,
 *   paneFullButton?: HTMLButtonElement | null,
 *   shellElement: HTMLElement,
 *   stageTarget?: HTMLElement | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 *   windowShell?: Readonly<WindowShellApi> | null,
 * }} options Overlay controller options.
 */
export function createPresentationOverlayController(options) {
    const {
        chromeElements,
        documentObject,
        fullscreenButton = null,
        isKeepVisible = null,
        onModeChange = null,
        paneFullButton = null,
        shellElement,
        stageTarget = null,
        ui = null,
        windowShell = null,
    } = options;
    const autoHideMs =
        typeof options.autoHideMs === "number" &&
        Number.isFinite(options.autoHideMs) &&
        options.autoHideMs >= 0
            ? options.autoHideMs
            : DEFAULT_OVERLAY_AUTOHIDE_MS;
    const hasWindowShellModeApi =
        typeof windowShell?.setPresentationMode === "function" &&
        typeof windowShell?.getPresentationMode === "function";

    /** @type {Array<() => void>} */
    const disposers = [];
    const on = (target, type, handler, listenerOptions = undefined) => {
        if (!target || typeof target.addEventListener !== "function") {
            return;
        }
        target.addEventListener(type, handler, listenerOptions);
        disposers.push(() => target.removeEventListener(type, handler, listenerOptions));
    };

    /** @type {WindowPresentationMode} */
    let currentMode = hasWindowShellModeApi
        ? (windowShell.getPresentationMode?.() ?? "normal")
        : "normal";
    let disposed = false;
    let isPointerInsideChrome = false;
    let modeTransitionGeneration = 0;
    let overlayVisible = true;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let hideTimerId = null;

    const clearHideTimer = () => {
        if (hideTimerId !== null) {
            clearTimeout(hideTimerId);
            hideTimerId = null;
        }
    };

    const isOverlayActive = () => currentMode !== "normal";

    const isFocusInsideChrome = () => {
        const activeElement = /** @type {Node | null} */ (documentObject.activeElement ?? null);
        if (!activeElement) {
            return false;
        }
        for (const chromeEl of chromeElements) {
            if (chromeEl && chromeEl.contains?.(activeElement)) {
                return true;
            }
        }
        return false;
    };

    const setOverlayVisible = (visible) => {
        overlayVisible = Boolean(visible);
        shellElement.setAttribute("data-overlay-visible", overlayVisible ? "true" : "false");
    };

    const scheduleAutoHide = () => {
        clearHideTimer();
        if (
            disposed ||
            !isOverlayActive() ||
            isPointerInsideChrome ||
            isFocusInsideChrome() ||
            isKeepVisible?.() === true
        ) {
            setOverlayVisible(true);
            return;
        }
        hideTimerId = setTimeout(() => {
            hideTimerId = null;
            if (
                !disposed &&
                isOverlayActive() &&
                !isPointerInsideChrome &&
                !isFocusInsideChrome() &&
                isKeepVisible?.() !== true
            ) {
                setOverlayVisible(false);
            }
        }, autoHideMs);
    };

    const revealOverlay = () => {
        setOverlayVisible(true);
        scheduleAutoHide();
    };

    const syncButtonsAndAttributes = () => {
        const overlayUi = isOverlayActive();
        const isFullscreen =
            currentMode === "app-fullscreen" || currentMode === "os-fullscreen";
        shellElement.setAttribute("data-presentation-mode", currentMode);
        shellElement.setAttribute("data-overlay-ui", overlayUi ? "true" : "false");
        if (!overlayUi) {
            clearHideTimer();
            setOverlayVisible(true);
        }

        if (paneFullButton) {
            const paneFullActive = currentMode === "pane-full";
            paneFullButton.hidden = !hasWindowShellModeApi;
            paneFullButton.classList?.toggle("is-active", paneFullActive);
            paneFullButton.setAttribute("aria-pressed", paneFullActive ? "true" : "false");
            const label = paneFullActive
                ? "Exit window full overlay (Alt+F)"
                : "Window full overlay (Alt+F)";
            paneFullButton.setAttribute("aria-label", label);
            paneFullButton.title = label;
        }

        if (fullscreenButton) {
            const desiredIcon = isFullscreen ? "fullscreen-exit" : "fullscreen";
            if (fullscreenButton.getAttribute("data-icon-name") !== desiredIcon) {
                fullscreenButton.setAttribute("data-icon-name", desiredIcon);
                fullscreenButton.replaceChildren(
                    createMediaIcon(documentObject, desiredIcon, { size: "sm", ui })
                );
            }
            const label = isFullscreen ? "Exit fullscreen (F)" : "Fullscreen (F)";
            fullscreenButton.setAttribute("aria-label", label);
            fullscreenButton.title = label;
            fullscreenButton.classList?.toggle("is-active", isFullscreen);
            fullscreenButton.setAttribute("aria-pressed", isFullscreen ? "true" : "false");
        }
    };

    const applyMode = (nextMode) => {
        const normalized =
            nextMode === "pane-full" ||
            nextMode === "app-fullscreen" ||
            nextMode === "os-fullscreen"
                ? nextMode
                : "normal";
        const changed = normalized !== currentMode;
        currentMode = normalized;
        syncButtonsAndAttributes();
        if (isOverlayActive()) {
            revealOverlay();
        }
        if (changed) {
            onModeChange?.(currentMode);
        }
    };

    const setMode = async (requestedMode) => {
        if (disposed) {
            return currentMode;
        }
        const transitionGeneration = ++modeTransitionGeneration;
        if (hasWindowShellModeApi) {
            if (requestedMode === currentMode && requestedMode !== "normal") {
                const exited =
                    (await windowShell.exitPresentationMode?.()) ??
                    (await windowShell.setPresentationMode?.("normal")) ??
                    "normal";
                if (!disposed && modeTransitionGeneration === transitionGeneration) {
                    applyMode(exited);
                }
                return currentMode;
            }
            const resolved = (await windowShell.setPresentationMode?.(requestedMode)) ?? currentMode;
            if (!disposed && modeTransitionGeneration === transitionGeneration) {
                applyMode(resolved);
            }
            return currentMode;
        }

        const docAny = /** @type {any} */ (documentObject);
        const shellAny = /** @type {any} */ (shellElement);
        const activeFullscreenElement =
            docAny.fullscreenElement ?? docAny.webkitFullscreenElement ?? null;
        try {
            if (requestedMode === "normal" || activeFullscreenElement === shellElement) {
                if (activeFullscreenElement === shellElement) {
                    if (typeof docAny.exitFullscreen === "function") {
                        await docAny.exitFullscreen();
                    } else if (typeof docAny.webkitExitFullscreen === "function") {
                        await docAny.webkitExitFullscreen();
                    }
                }
                if (!disposed && modeTransitionGeneration === transitionGeneration) {
                    applyMode("normal");
                }
            } else if (typeof shellAny.requestFullscreen === "function") {
                await shellAny.requestFullscreen();
                if (!disposed && modeTransitionGeneration === transitionGeneration) {
                    applyMode("os-fullscreen");
                }
            }
        } catch {
            // DOM Fullscreen API unavailable or denied.
        }
        return currentMode;
    };

    const isFullscreenMode = (mode) => mode === "app-fullscreen" || mode === "os-fullscreen";

    const exitFullscreen = async () => {
        if (disposed || !isFullscreenMode(currentMode)) {
            return currentMode;
        }
        if (!hasWindowShellModeApi) {
            return setMode("normal");
        }
        const transitionGeneration = ++modeTransitionGeneration;
        if (typeof windowShell.exitPresentationMode === "function") {
            for (
                let step = 0;
                step < MAX_FULLSCREEN_EXIT_STEPS &&
                isFullscreenMode(currentMode) &&
                modeTransitionGeneration === transitionGeneration;
                step += 1
            ) {
                const previousMode = currentMode;
                try {
                    const resolved = await windowShell.exitPresentationMode();
                    if (disposed || modeTransitionGeneration !== transitionGeneration) {
                        return currentMode;
                    }
                    if (typeof resolved === "string") {
                        applyMode(resolved);
                    } else if (typeof windowShell.getPresentationMode === "function") {
                        applyMode(windowShell.getPresentationMode());
                    } else {
                        break;
                    }
                } catch {
                    break;
                }
                if (currentMode === previousMode) {
                    break;
                }
            }
        }
        if (
            !disposed &&
            modeTransitionGeneration === transitionGeneration &&
            isFullscreenMode(currentMode)
        ) {
            try {
                return await setMode("normal");
            } catch {
                // Ignore host fullscreen exit errors after fallback.
            }
        }
        return currentMode;
    };

    const toggleFullscreen = () =>
        isFullscreenMode(currentMode)
            ? hasWindowShellModeApi
                ? Promise.resolve(windowShell.exitPresentationMode?.()).then((mode) => {
                      if (!disposed && typeof mode === "string") {
                          applyMode(mode);
                      }
                      return currentMode;
                  })
                : setMode("normal")
            : setMode("os-fullscreen");

    const togglePaneFull = () =>
        hasWindowShellModeApi
            ? setMode(currentMode === "pane-full" ? "normal" : "pane-full")
            : Promise.resolve(currentMode);

    if (hasWindowShellModeApi && typeof windowShell?.onPresentationModeChange === "function") {
        disposers.push(
            windowShell.onPresentationModeChange(
                (detail) => {
                    if (!disposed) {
                        applyMode(detail?.mode ?? "normal");
                    }
                },
                { suppressShellExitControl: true }
            )
        );
    } else {
        const handleDomFullscreenChange = () => {
            if (!disposed) {
                const docAny = /** @type {any} */ (documentObject);
                const isDomFs =
                    (docAny.fullscreenElement ?? docAny.webkitFullscreenElement ?? null) ===
                    shellElement;
                applyMode(isDomFs ? "os-fullscreen" : "normal");
            }
        };
        on(documentObject, "fullscreenchange", handleDomFullscreenChange);
        on(documentObject, "webkitfullscreenchange", handleDomFullscreenChange);
    }

    on(shellElement, "pointermove", () => {
        if (isOverlayActive()) {
            revealOverlay();
        }
    });
    on(shellElement, "pointerleave", () => {
        isPointerInsideChrome = false;
        if (isOverlayActive()) {
            scheduleAutoHide();
        }
    });
    if (stageTarget) {
        on(stageTarget, "pointerdown", (event) => {
            if (isOverlayActive() && event?.pointerType === "touch") {
                if (overlayVisible) {
                    clearHideTimer();
                    setOverlayVisible(false);
                } else {
                    revealOverlay();
                }
            }
        });
    }

    for (const chromeEl of chromeElements) {
        if (!chromeEl) {
            continue;
        }
        on(chromeEl, "pointerenter", () => {
            isPointerInsideChrome = true;
            if (isOverlayActive()) {
                clearHideTimer();
                setOverlayVisible(true);
            }
        });
        on(chromeEl, "pointerleave", () => {
            isPointerInsideChrome = false;
            if (isOverlayActive()) {
                scheduleAutoHide();
            }
        });
        on(chromeEl, "focusin", () => {
            if (isOverlayActive()) {
                clearHideTimer();
                setOverlayVisible(true);
            }
        });
        on(chromeEl, "focusout", () => {
            if (isOverlayActive()) {
                scheduleAutoHide();
            }
        });
    }

    if (paneFullButton) {
        on(paneFullButton, "click", () => {
            void togglePaneFull();
        });
    }
    if (fullscreenButton) {
        on(fullscreenButton, "click", () => {
            void toggleFullscreen();
        });
    }

    syncButtonsAndAttributes();

    return {
        dispose() {
            if (disposed) {
                return;
            }
            disposed = true;
            clearHideTimer();
            for (const dispose of disposers) {
                dispose();
            }
            disposers.length = 0;
        },
        exitFullscreen,
        getMode: () => currentMode,
        hasWindowShell: () => hasWindowShellModeApi,
        isFullscreen: () => isFullscreenMode(currentMode),
        isOverlayActive,
        revealOverlay,
        scheduleAutoHide,
        setMode,
        toggleFullscreen,
        togglePaneFull,
    };
}

/**
 * Creates the unified vault + host-granted system sibling navigation controller.
 * @param {{
 *   getCurrentFile: () => NormalizedMediaFileDescriptor,
 *   getSiblings: () => Array<VaultFileEntry>,
 *   isDisposed: () => boolean,
 *   navGroup: HTMLElement,
 *   nextButton: HTMLButtonElement,
 *   onBeforeVaultNavigate?: ((options: { skipReportPosition?: boolean }) => void) | null,
 *   onNavigateSibling?: ((nextRelativePath: string) => void) | null,
 *   onNavigateSystemSibling?: ((offset: -1 | 1) => Promise<void> | void) | null,
 *   onUpdateCurrentFile: (patch: Partial<NormalizedMediaFileDescriptor>) => void,
 *   prevButton: HTMLButtonElement,
 *   siblingReadout: HTMLElement,
 * }} config Sibling navigation bindings.
 */
export function createSiblingNavigationHelper(config) {
    let systemNavigationPending = false;
    let systemNavigationToken = 0;

    const updateControls = () => {
        const currentFile = config.getCurrentFile();
        if (currentFile.sourceKind === "system") {
            const totalCount = currentFile.siblingCount;
            const currentIndex = currentFile.siblingIndex;
            const showNav =
                typeof config.onNavigateSystemSibling === "function" &&
                currentFile.canNavigateSiblings &&
                totalCount > 1 &&
                currentIndex >= 0 &&
                currentIndex < totalCount;
            config.navGroup.hidden = !showNav;
            config.prevButton.disabled = !showNav || systemNavigationPending || currentIndex <= 0;
            config.nextButton.disabled =
                !showNav || systemNavigationPending || currentIndex + 1 >= totalCount;
            config.siblingReadout.textContent = showNav
                ? `${currentIndex + 1} / ${totalCount}`
                : "";
            return;
        }
        const nav = resolveSiblingNavigation(config.getSiblings(), currentFile.relativePath);
        const showNav =
            typeof config.onNavigateSibling === "function" &&
            nav.totalCount > 1 &&
            nav.currentIndex >= 0;
        config.navGroup.hidden = !showNav;
        config.prevButton.disabled = nav.previousPath === null;
        config.nextButton.disabled = nav.nextPath === null;
        config.siblingReadout.textContent =
            nav.currentIndex >= 0 ? `${nav.currentIndex + 1} / ${nav.totalCount}` : "";
    };

    const navigate = (offset, navOptions = {}) => {
        const currentFile = config.getCurrentFile();
        if (currentFile.sourceKind === "system") {
            if (
                systemNavigationPending ||
                !currentFile.canNavigateSiblings ||
                typeof config.onNavigateSystemSibling !== "function"
            ) {
                return false;
            }
            const normalizedOffset = offset < 0 ? -1 : 1;
            if (
                (normalizedOffset < 0 && currentFile.siblingIndex <= 0) ||
                (normalizedOffset > 0 && currentFile.siblingIndex + 1 >= currentFile.siblingCount)
            ) {
                return false;
            }
            systemNavigationToken += 1;
            const activeNavigationToken = systemNavigationToken;
            systemNavigationPending = true;
            updateControls();
            void Promise.resolve(config.onNavigateSystemSibling(normalizedOffset)).finally(() => {
                if (!config.isDisposed() && systemNavigationToken === activeNavigationToken) {
                    systemNavigationPending = false;
                    updateControls();
                }
            });
            return true;
        }
        if (typeof config.onNavigateSibling !== "function") {
            return false;
        }
        const nav = resolveSiblingNavigation(config.getSiblings(), currentFile.relativePath);
        const targetPath = offset < 0 ? nav.previousPath : nav.nextPath;
        if (targetPath !== null) {
            config.onBeforeVaultNavigate?.(navOptions);
            config.onNavigateSibling(targetPath);
            return true;
        }
        return false;
    };

    const handleSystemBoundary = (offset) => {
        const currentFile = config.getCurrentFile();
        if (config.isDisposed() || currentFile.sourceKind !== "system") {
            return;
        }
        if (offset > 0) {
            config.onUpdateCurrentFile({
                siblingCount: Math.max(1, currentFile.siblingIndex + 1),
            });
        } else if (offset < 0) {
            config.onUpdateCurrentFile({
                siblingCount: Math.max(1, currentFile.siblingCount - currentFile.siblingIndex),
                siblingIndex: 0,
            });
        }
        updateControls();
    };

    const resetPending = () => {
        systemNavigationToken += 1;
        systemNavigationPending = false;
    };

    return {
        canNavigateOffset(offset) {
            const currentFile = config.getCurrentFile();
            if (currentFile.sourceKind === "system") {
                if (!currentFile.canNavigateSiblings || currentFile.siblingCount <= 1) {
                    return false;
                }
                return offset < 0
                    ? currentFile.siblingIndex > 0
                    : currentFile.siblingIndex + 1 < currentFile.siblingCount;
            }
            const nav = resolveSiblingNavigation(config.getSiblings(), currentFile.relativePath);
            return offset < 0 ? nav.previousPath !== null : nav.nextPath !== null;
        },
        handleSystemBoundary,
        navigate,
        resetPending,
        updateControls,
    };
}

/**
 * Creates a re-entrancy-safe vault media deletion helper with confirmation, vault-epoch and
 * source-staleness guards, privacy-safe logging, and error reporting.
 * @param {{
 *   fallbackErrorMessage: string,
 *   files?: Readonly<PluginFilesApi> | null,
 *   getConfirmBodySuffix?: (() => string) | null,
 *   getCurrentFile: () => NormalizedMediaFileDescriptor,
 *   isDisposed: () => boolean,
 *   log?: Readonly<PluginLogApi> | null,
 *   mediaKind: "audio" | "image" | "video",
 *   onAfterDelete?: ((relativePath: string) => void) | null,
 *   onBeforeDelete?: ((relativePath: string) => void) | null,
 *   onDeleteFailed?: ((relativePath: string) => void) | null,
 *   onFileDeleted?: ((relativePath: string) => void) | null,
 *   overlayService?: UiOverlayService | null,
 *   setStatusError?: ((message: string) => void) | null,
 *   shell?: Partial<ShellPluginApi> | null,
 *   signal?: AbortSignal | null,
 * }} options Deletion dependencies and lifecycle hooks.
 * @returns {{
 *   canDelete: () => boolean,
 *   deleteCurrentFile: () => Promise<boolean>,
 *   isDeleting: () => boolean,
 * }}
 */
export function createVaultMediaDeleter(options) {
    let deleting = false;

    const canDelete = () =>
        !options.isDisposed() &&
        !options.signal?.aborted &&
        canDeleteVaultMediaFile(options.getCurrentFile(), options.files);

    const deleteCurrentFile = async () => {
        if (deleting || options.isDisposed() || options.signal?.aborted) {
            return false;
        }
        const file = options.getCurrentFile();
        if (!canDeleteVaultMediaFile(file, options.files)) {
            return false;
        }
        const capturedRelativePath = file.relativePath;
        const capturedFileName = file.fileName || extractFileName(capturedRelativePath);
        const capturedSourceKey = getMediaSourceKey(file);
        const capturedEpoch = options.shell?.getVaultEpoch?.() ?? null;
        const extension =
            extractLowercaseExtension(capturedRelativePath) || `.${options.mediaKind}`;

        const isLifecycleStale = () =>
            options.isDisposed() ||
            Boolean(options.signal?.aborted) ||
            (capturedEpoch !== null && (options.shell?.getVaultEpoch?.() ?? null) !== capturedEpoch);

        const isStale = () => {
            if (isLifecycleStale()) {
                return true;
            }
            const activeFile = options.getCurrentFile();
            return (
                getMediaSourceKey(activeFile) !== capturedSourceKey ||
                activeFile.sourceKind !== "vault" ||
                activeFile.relativePath !== capturedRelativePath
            );
        };

        const confirmDialog =
            typeof options.overlayService?.confirm === "function"
                ? (spec) => options.overlayService.confirm(spec)
                : typeof options.shell?.showConfirm === "function"
                  ? (spec) => options.shell.showConfirm(spec)
                  : null;
        if (confirmDialog === null) {
            const unavailableMessage =
                "Delete confirmation is unavailable in this environment.";
            void options.log?.warn?.("media.file_delete_confirm_unavailable", {
                extension,
                mediaKind: options.mediaKind,
            });
            if (typeof options.shell?.notify === "function") {
                options.shell.notify(unavailableMessage, "warn");
            } else {
                options.setStatusError?.(unavailableMessage);
            }
            return false;
        }

        deleting = true;
        let beforeDeleteCalled = false;
        try {
            const extraSuffix = options.getConfirmBodySuffix?.() ?? "";
            const body =
                extraSuffix.length > 0
                    ? `Delete "${capturedRelativePath}" permanently from the vault? ${extraSuffix}`
                    : `Delete "${capturedRelativePath}" permanently from the vault?`;
            const confirmed = Boolean(
                await confirmDialog({
                    body,
                    confirmDanger: true,
                    confirmLabel: "Delete",
                    title: "Delete file",
                })
            );
            if (!confirmed || isStale()) {
                return false;
            }
            beforeDeleteCalled = true;
            options.onBeforeDelete?.(capturedRelativePath);
            await options.files.deleteVaultFile(capturedRelativePath);
            void options.log?.info?.("media.file_deleted", {
                extension,
                mediaKind: options.mediaKind,
            });
            if (isLifecycleStale()) {
                return true;
            }
            options.onAfterDelete?.(capturedRelativePath);
            options.shell?.notify?.(
                `Deleted ${capturedFileName || capturedRelativePath}.`,
                "info"
            );
            if (getMediaSourceKey(options.getCurrentFile()) === capturedSourceKey) {
                options.onFileDeleted?.(capturedRelativePath);
            }
            return true;
        } catch (error) {
            if (beforeDeleteCalled) {
                options.onDeleteFailed?.(capturedRelativePath);
            }
            if (!isStale()) {
                void options.log?.warn?.("media.file_delete_failed", {
                    code: String(error?.code ?? "unknown"),
                    extension,
                    mediaKind: options.mediaKind,
                });
                const message =
                    typeof error?.message === "string" && error.message.length > 0
                        ? error.message
                        : options.fallbackErrorMessage;
                if (typeof options.shell?.notify === "function") {
                    options.shell.notify(message, "error");
                } else {
                    options.setStatusError?.(message);
                }
            }
            return false;
        } finally {
            deleting = false;
        }
    };

    return {
        canDelete,
        deleteCurrentFile,
        isDeleting: () => deleting,
    };
}

/**
 * Exits DOM or WebKit fullscreen when `videoElement` itself owns the active fullscreen session.
 * Leaves fullscreen untouched when another ancestor or window element owns fullscreen.
 * @param {Document | null | undefined} documentObject Owning document.
 * @param {HTMLVideoElement | null | undefined} videoElement Candidate `<video>` element.
 * @returns {boolean} True when a fullscreen exit call was initiated for `videoElement`.
 */
export function exitVideoElementFullscreen(documentObject, videoElement) {
    if (!documentObject || !videoElement) {
        return false;
    }
    const docAny = /** @type {any} */ (documentObject);
    const videoAny = /** @type {any} */ (videoElement);
    const fullscreenElement = docAny.fullscreenElement ?? docAny.webkitFullscreenElement ?? null;
    if (fullscreenElement === videoElement) {
        const exitFn =
            typeof docAny.exitFullscreen === "function"
                ? docAny.exitFullscreen
                : typeof docAny.webkitExitFullscreen === "function"
                  ? docAny.webkitExitFullscreen
                  : null;
        if (exitFn === null) {
            return false;
        }
        try {
            const result = exitFn.call(docAny);
            if (result && typeof result.catch === "function") {
                void result.catch(() => {
                    // Ignore rejected DOM fullscreen exit (e.g., already exited).
                });
            }
            return true;
        } catch {
            return false;
        }
    }
    if (
        videoAny.webkitDisplayingFullscreen === true &&
        typeof videoAny.webkitExitFullscreen === "function"
    ) {
        try {
            videoAny.webkitExitFullscreen();
            return true;
        } catch {
            return false;
        }
    }
    return false;
}

/**
 * Returns the canonical source identity key for a normalized vault or system media file.
 * @param {NormalizedMediaFileDescriptor} file Normalized descriptor.
 * @returns {string}
 */
export function getMediaSourceKey(file) {
    return file.sourceKind === "system"
        ? `system:${file.grantToken ?? file.displayPath}`
        : `vault:${file.relativePath}`;
}

/**
 * Creates a compact text toggle button using `context.ui.components.createButton` or fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ action: string, label: string, pressed?: boolean, title: string }} config Button options.
 * @returns {HTMLButtonElement}
 */
export function makeMediaCompactButton(documentObject, ui, config) {
    if (typeof ui?.components?.createButton === "function") {
        const button = ui.components.createButton(documentObject, {
            attrs: {
                "aria-pressed": String(Boolean(config.pressed)),
                "data-action": config.action,
                title: config.title,
            },
            className: "media-viewer-btn",
            label: config.label,
            size: "xs",
            variant: "ghost",
        });
        if (config.pressed) {
            button.classList?.add("is-active");
        }
        return button;
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = config.pressed
        ? "skit-btn skit-btn-xs skit-btn-ghost media-viewer-btn is-active"
        : "skit-btn skit-btn-xs skit-btn-ghost media-viewer-btn";
    button.setAttribute("data-action", config.action);
    button.setAttribute("aria-pressed", String(Boolean(config.pressed)));
    button.title = config.title;
    button.textContent = config.label;
    return button;
}

/**
 * Creates a compact monochrome icon button via `context.ui.components.createIconButton` or safe fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {{ action: string, ariaLabel: string, className?: string, icon: string, pressed?: boolean }} config Button metadata.
 * @returns {HTMLButtonElement}
 */
export function makeMediaIconButton(documentObject, ui, config) {
    const iconNode = createMediaIcon(documentObject, config.icon, { size: "sm", ui });
    if (typeof ui?.components?.createIconButton === "function") {
        return ui.components.createIconButton(documentObject, {
            ariaLabel: config.ariaLabel,
            attrs: { "data-action": config.action },
            className: config.className,
            icon: iconNode,
            pressed: config.pressed,
            size: "sm",
            title: config.ariaLabel,
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = config.className
        ? `skit-icon-btn skit-icon-btn-sm ${config.className}`
        : "skit-icon-btn skit-icon-btn-sm";
    button.setAttribute("data-action", config.action);
    button.setAttribute("aria-label", config.ariaLabel);
    button.title = config.ariaLabel;
    if (typeof config.pressed === "boolean") {
        button.setAttribute("aria-pressed", String(config.pressed));
    }
    button.appendChild(iconNode);
    return button;
}

/**
 * Normalizes a partial vault or host-granted system media file descriptor across all 3 viewers.
 * @param {any} file Candidate file metadata.
 * @returns {NormalizedMediaFileDescriptor}
 */
export function normalizeMediaFileDescriptor(file) {
    const sourceKind = file?.sourceKind === "system" ? "system" : "vault";
    const relativePath = String(file?.relativePath ?? "").trim();
    const displayPath =
        typeof file?.displayPath === "string" && file.displayPath.trim().length > 0
            ? file.displayPath.trim()
            : relativePath;
    const fileName =
        typeof file?.fileName === "string" && file.fileName.length > 0
            ? file.fileName
            : extractFileName(displayPath);
    const sizeBytes =
        typeof file?.sizeBytes === "number" && Number.isFinite(file.sizeBytes)
            ? file.sizeBytes
            : 0;
    const siblingCount =
        Number.isInteger(file?.siblingCount) && file.siblingCount >= 1 ? file.siblingCount : 1;
    const siblingIndex =
        Number.isInteger(file?.siblingIndex) &&
        file.siblingIndex >= 0 &&
        file.siblingIndex < siblingCount
            ? file.siblingIndex
            : 0;
    return {
        canNavigateSiblings: Boolean(file?.canNavigateSiblings),
        displayPath,
        fileName,
        fileUrl:
            typeof file?.fileUrl === "string" && file.fileUrl.length > 0 ? file.fileUrl : null,
        grantToken:
            typeof file?.grantToken === "string" && file.grantToken.length > 0
                ? file.grantToken
                : null,
        mimeType: typeof file?.mimeType === "string" ? file.mimeType : "",
        probeMedia: typeof file?.probeMedia === "function" ? file.probeMedia : null,
        readBase64: typeof file?.readBase64 === "function" ? file.readBase64 : null,
        readByteRange: typeof file?.readByteRange === "function" ? file.readByteRange : null,
        readCompanionSubtitle:
            typeof file?.readCompanionSubtitle === "function" ? file.readCompanionSubtitle : null,
        relativePath,
        resolveMediaUrl:
            typeof file?.resolveMediaUrl === "function" ? file.resolveMediaUrl : null,
        siblingCount,
        siblingIndex,
        sizeBytes,
        sourceKind,
    };
}

/**
 * Opens an anchored popover using `context.ui.overlays` when available, falling back to a clean
 * self-contained document popover in minimal unit-test harnesses.
 * @param {{
 *   anchor: HTMLElement,
 *   ariaLabel: string,
 *   documentObject: Document,
 *   mount: (container: HTMLElement, close: () => void) => void,
 *   onClose?: () => void,
 *   overlayService?: UiOverlayService | null,
 *   placement?: "bottom" | "top",
 * }} options Popover configuration.
 * @returns {{ close: () => void }}
 */
export function openAnchoredMenuPopover(options) {
    const {
        anchor,
        ariaLabel,
        documentObject,
        mount,
        onClose,
        overlayService,
        placement = "bottom",
    } = options;
    if (overlayService && typeof overlayService.showPopover === "function") {
        let notified = false;
        const notifyClose = () => {
            if (!notified) {
                notified = true;
                onClose?.();
            }
        };
        const handle = overlayService.showPopover({
            align: "end",
            anchor,
            ariaLabel,
            mount: (popoverContainer, close) => {
                mount(popoverContainer, close);
                return notifyClose;
            },
            placement,
        });
        return {
            close() {
                handle.close();
                notifyClose();
            },
        };
    }

    const popover = documentObject.createElement("div");
    popover.className = "skit-popover media-fallback-popover";
    popover.setAttribute("role", "dialog");
    popover.setAttribute("aria-label", ariaLabel);
    let closed = false;
    const close = () => {
        if (closed) {
            return;
        }
        closed = true;
        documentObject.removeEventListener?.("keydown", onKeyDown);
        documentObject.removeEventListener?.("mousedown", onOutsideMouseDown);
        popover.remove();
        onClose?.();
    };
    const onKeyDown = (event) => {
        if (event?.key === "Escape") {
            event.preventDefault?.();
            close();
        }
    };
    const onOutsideMouseDown = (event) => {
        const target = /** @type {Node | null} */ (event?.target ?? null);
        if (target && !popover.contains(target) && !anchor.contains(target)) {
            close();
        }
    };
    mount(popover, close);
    (documentObject.body ?? anchor.parentNode)?.appendChild(popover);
    documentObject.addEventListener?.("keydown", onKeyDown);
    documentObject.addEventListener?.("mousedown", onOutsideMouseDown);
    return { close };
}

/**
 * Opens the active vault media file in the external OS application with staleness and epoch guards.
 * @param {{
 *   fallbackErrorMessage: string,
 *   getCurrentFile: () => NormalizedMediaFileDescriptor,
 *   isDisposed: () => boolean,
 *   log?: Readonly<PluginLogApi> | null,
 *   logEventName?: string,
 *   setStatusError: (message: string) => void,
 *   shell?: Partial<ShellPluginApi> | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options External open configuration.
 */
export async function openVaultMediaExternally(options) {
    const file = options.getCurrentFile();
    if (file.sourceKind === "system" || !file.relativePath) {
        return;
    }
    const relativePath = file.relativePath;
    const capturedEpoch = options.shell?.getVaultEpoch?.() ?? null;
    try {
        if (typeof options.transport?.openFileExternally === "function") {
            await options.transport.openFileExternally(relativePath);
        } else if (typeof options.transport?.call === "function") {
            await options.transport.call("open_file_externally", { relativePath });
        } else {
            if (options.logEventName) {
                void options.log?.warn?.(
                    options.logEventName,
                    {
                        code: "external_open_unavailable",
                        extension: extractLowercaseExtension(relativePath) || ".media",
                    },
                    "Opening media files externally is unavailable in this environment."
                );
            }
            options.setStatusError("Opening files externally is unavailable in this environment.");
            return;
        }
        if (
            !options.isDisposed() &&
            options.getCurrentFile().relativePath === relativePath &&
            (options.shell?.getVaultEpoch?.() ?? null) === capturedEpoch
        ) {
            options.setStatusError("");
        }
    } catch (error) {
        if (
            options.isDisposed() ||
            options.getCurrentFile().relativePath !== relativePath ||
            (options.shell?.getVaultEpoch?.() ?? null) !== capturedEpoch
        ) {
            return;
        }
        if (options.logEventName) {
            void options.log?.warn?.(options.logEventName, {
                code: String(error?.code ?? "unknown"),
                extension: extractLowercaseExtension(relativePath) || ".media",
            });
        }
        options.setStatusError(
            typeof error?.message === "string" && error.message.length > 0
                ? error.message
                : options.fallbackErrorMessage
        );
    }
}

/**
 * Selects the next media sibling to display after deleting `deletedRelativePath` from `siblings`
 * (preferring the following sibling, then the preceding sibling, or `null` when none remain).
 * @param {ReadonlyArray<VaultFileEntry>} siblings Active sibling list prior to removal.
 * @param {string} deletedRelativePath Deleted vault-relative path.
 * @returns {VaultFileEntry | null}
 */
export function resolveNextSiblingAfterDeletion(siblings, deletedRelativePath) {
    if (!Array.isArray(siblings) || siblings.length === 0 || !deletedRelativePath) {
        return null;
    }
    const deletedIndex = siblings.findIndex((entry) => entry?.relativePath === deletedRelativePath);
    if (deletedIndex < 0) {
        return null;
    }
    for (let index = deletedIndex + 1; index < siblings.length; index += 1) {
        const candidate = siblings[index];
        if (candidate && candidate.relativePath !== deletedRelativePath) {
            return candidate;
        }
    }
    for (let index = deletedIndex - 1; index >= 0; index -= 1) {
        const candidate = siblings[index];
        if (candidate && candidate.relativePath !== deletedRelativePath) {
            return candidate;
        }
    }
    return null;
}

/**
 * Reveals the active vault media file in the OS file explorer with staleness and epoch guards.
 * @param {{
 *   fallbackErrorMessage: string,
 *   getCurrentFile: () => NormalizedMediaFileDescriptor,
 *   isDisposed: () => boolean,
 *   log?: Readonly<PluginLogApi> | null,
 *   logEventName?: string,
 *   shell?: Partial<ShellPluginApi> | null,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} options Explorer reveal configuration.
 */
export async function revealVaultMediaInExplorer(options) {
    const file = options.getCurrentFile();
    if (file.sourceKind === "system" || !file.relativePath) {
        return;
    }
    const relativePath = file.relativePath;
    const capturedEpoch = options.shell?.getVaultEpoch?.() ?? null;
    try {
        if (typeof options.transport?.revealFileInExplorer === "function") {
            await options.transport.revealFileInExplorer(relativePath);
        }
    } catch (error) {
        if (
            !options.isDisposed() &&
            options.getCurrentFile().relativePath === relativePath &&
            (options.shell?.getVaultEpoch?.() ?? null) === capturedEpoch
        ) {
            if (options.logEventName) {
                void options.log?.warn?.(options.logEventName, {
                    code: String(error?.code ?? "unknown"),
                    extension: extractLowercaseExtension(relativePath) || ".media",
                });
            }
            options.shell?.notify?.(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : options.fallbackErrorMessage,
                "warn"
            );
        }
    }
}
