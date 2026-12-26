// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-window header chrome controller for `window_shell.js`: builds the draggable title bar,
 * manages icon/title/subtitle/dirty/badge/actions metadata, enforces safe plugin header action
 * filtering, and synchronizes drawer toggle buttons and maximize icon state.
 */

import { createShellIcon } from "../shared/icons.js";
import { MAX_TITLE_LENGTH, sanitizeLabel } from "./types.js";

const DRAWER_TOGGLE_SPECS = Object.freeze([
    { openKey: "leftOpen", side: "left" },
    { openKey: "rightOpen", side: "right" },
    { openKey: "bottomOpen", side: "bottom" },
]);
const MAX_HEADER_ACTIONS = 6;
const MAX_HEADER_BADGE_LENGTH = 32;
const MAX_ICON_NAME_LENGTH = 64;

/**
 * Creates the per-window header element and metadata/control synchronization handle.
 * @param {{ callbacks: { onClose: () => void, onFocus: () => void, onOpenActionMenu: (anchorElement: HTMLElement) => void, onStartWindowDrag: (event: PointerEvent) => void, onToggleDrawer: (side: WindowDrawerSide) => void, onToggleMaximize: () => void, onUpdateMeta: (patch: Record<string, unknown>) => void }, documentObject: Document, isDisposed: () => boolean, record: TileWindowRecord, root: HTMLElement, signal: AbortSignal, surface: HTMLElement }} options Header construction options.
 */
export function createWindowHeader(options) {
    const { callbacks, documentObject, isDisposed, record, root, signal, surface } = options;

    let isMaximized = false;
    let lastIcon = record.icon;
    let lastTitle = record.title;
    let lastSubtitle = typeof record.subtitle === "string" ? record.subtitle : "";
    let lastDirty = Boolean(record.dirty);
    /** @type {{ text: string, tone: string } | null} */
    let lastBadge = null;
    const lastToggleHidden = { bottom: true, left: true, right: true };
    /** @type {{ bottom: boolean | null, left: boolean | null, right: boolean | null }} */
    const lastTogglePressed = { bottom: null, left: null, right: null };

    const header = documentObject.createElement("header");
    header.className = "tile-window-header";

    const dragHandle = documentObject.createElement("div");
    dragHandle.className = "tile-window-drag-zone";
    dragHandle.title = "Drag to tile or swap (double-click to maximize; Alt+drag anywhere)";

    const gripIcon = createShellIcon(documentObject, "grip", "ui-icon-xs tile-window-grip");
    const leftDrawerToggle = createHeaderIconButton(
        documentObject,
        "panel-left",
        "Toggle left drawer (Alt+[)",
        "tile-window-drawer-btn tile-window-left-toggle"
    );
    leftDrawerToggle.hidden = true;

    const titleIconSlot = documentObject.createElement("span");
    titleIconSlot.className = "tile-window-icon-slot";
    titleIconSlot.appendChild(createShellIcon(documentObject, record.icon, "ui-icon-xs"));

    const titleLabel = documentObject.createElement("span");
    titleLabel.className = "tile-window-title";
    titleLabel.textContent = record.title;

    const subtitleLabel = documentObject.createElement("span");
    subtitleLabel.className = "tile-window-subtitle";
    subtitleLabel.textContent = lastSubtitle;
    subtitleLabel.hidden = lastSubtitle.length === 0;

    const dirtyDot = documentObject.createElement("span");
    dirtyDot.className = "tile-window-dirty-dot";
    dirtyDot.title = "Unsaved changes";
    dirtyDot.hidden = !record.dirty;

    const headerBadge = documentObject.createElement("span");
    headerBadge.className = "tile-window-header-badge";
    headerBadge.hidden = true;

    /**
     * Normalizes and applies a header badge descriptor to DOM state, updating `lastBadge`.
     * @param {{ text?: unknown, tone?: unknown } | null | undefined} rawBadge Candidate badge payload.
     * @returns {{ text: string, tone: string } | null}
     */
    const applyBadgeDom = (rawBadge) => {
        const normalizedText =
            rawBadge && typeof rawBadge === "object"
                ? sanitizeLabel(rawBadge.text, MAX_HEADER_BADGE_LENGTH, "")
                : "";
        if (normalizedText.length === 0) {
            if (
                lastBadge !== null ||
                !headerBadge.hidden ||
                headerBadge.textContent !== "" ||
                headerBadge.dataset.tone !== undefined
            ) {
                headerBadge.hidden = true;
                headerBadge.textContent = "";
                delete headerBadge.dataset.tone;
            }
            lastBadge = null;
            return null;
        }
        const rawTone = rawBadge && typeof rawBadge === "object" ? rawBadge.tone : "info";
        const safeTone =
            rawTone === "error" || rawTone === "warn" || rawTone === "success" ? rawTone : "info";
        if (
            lastBadge === null ||
            lastBadge.text !== normalizedText ||
            lastBadge.tone !== safeTone
        ) {
            headerBadge.textContent = normalizedText;
            headerBadge.dataset.tone = safeTone;
            headerBadge.hidden = false;
            lastBadge = { text: normalizedText, tone: safeTone };
        }
        return { text: normalizedText, tone: safeTone };
    };
    applyBadgeDom(record.badge);

    dragHandle.append(gripIcon, titleIconSlot, titleLabel, subtitleLabel, dirtyDot, headerBadge);

    const pluginActionsHost = documentObject.createElement("div");
    pluginActionsHost.className = "tile-window-plugin-actions";

    const headerControls = documentObject.createElement("div");
    headerControls.className = "tile-window-controls";

    const rightDrawerToggle = createHeaderIconButton(
        documentObject,
        "panel-right",
        "Toggle right drawer (Alt+])",
        "tile-window-drawer-btn tile-window-right-toggle"
    );
    rightDrawerToggle.hidden = true;

    const bottomDrawerToggle = createHeaderIconButton(
        documentObject,
        "panel-bottom",
        "Toggle bottom drawer (Alt+/)",
        "tile-window-drawer-btn tile-window-bottom-toggle"
    );
    bottomDrawerToggle.hidden = true;

    const actionsMenuButton = createHeaderIconButton(
        documentObject,
        "more-vertical",
        "Window actions",
        "tile-window-menu-btn"
    );

    const maximizeButton = createHeaderIconButton(
        documentObject,
        "maximize",
        "Toggle maximum mode (Alt+M)",
        "tile-window-max-btn"
    );

    const closeButton = createHeaderIconButton(
        documentObject,
        "close",
        "Close window (Alt+Q)",
        "tile-window-close-btn"
    );

    headerControls.append(
        rightDrawerToggle,
        bottomDrawerToggle,
        actionsMenuButton,
        maximizeButton,
        closeButton
    );
    header.append(leftDrawerToggle, dragHandle, pluginActionsHost, headerControls);

    const toggleButtonsBySide = {
        bottom: bottomDrawerToggle,
        left: leftDrawerToggle,
        right: rightDrawerToggle,
    };

    dragHandle.addEventListener(
        "pointerdown",
        (event) => {
            if (event.button !== 0) {
                return;
            }
            callbacks.onFocus();
            callbacks.onStartWindowDrag(event);
        },
        { signal }
    );

    dragHandle.addEventListener(
        "dblclick",
        (event) => {
            event.preventDefault();
            callbacks.onToggleMaximize();
        },
        { signal }
    );

    for (const toggleSpec of DRAWER_TOGGLE_SPECS) {
        const side = /** @type {WindowDrawerSide} */ (toggleSpec.side);
        toggleButtonsBySide[side].addEventListener(
            "click",
            () => {
                callbacks.onToggleDrawer(side);
            },
            { signal }
        );
    }

    actionsMenuButton.addEventListener(
        "click",
        (event) => {
            event.stopPropagation();
            callbacks.onOpenActionMenu(actionsMenuButton);
        },
        { signal }
    );

    maximizeButton.addEventListener(
        "click",
        () => {
            callbacks.onToggleMaximize();
        },
        { signal }
    );

    closeButton.addEventListener(
        "click",
        () => {
            callbacks.onClose();
        },
        { signal }
    );

    return {
        header,
        setDirty(dirty) {
            if (isDisposed()) {
                return;
            }
            const nextDirty = Boolean(dirty);
            lastDirty = nextDirty;
            dirtyDot.hidden = !nextDirty;
            callbacks.onUpdateMeta({ dirty: nextDirty });
        },
        setHeaderActions(elements) {
            if (isDisposed()) {
                return;
            }
            const safeElements = filterSafeHeaderActions(
                elements,
                documentObject,
                pluginActionsHost,
                root,
                surface
            );
            pluginActionsHost.replaceChildren(...safeElements);
        },
        setHeaderBadge(text, tone = "info") {
            if (isDisposed()) {
                return;
            }
            const nextBadge = applyBadgeDom({ text, tone });
            callbacks.onUpdateMeta({ badge: nextBadge });
        },
        setIcon(iconName) {
            if (isDisposed() || typeof iconName !== "string") {
                return;
            }
            const cleaned = sanitizeLabel(iconName, MAX_ICON_NAME_LENGTH, "");
            if (cleaned.length === 0 || cleaned === lastIcon) {
                return;
            }
            lastIcon = cleaned;
            titleIconSlot.replaceChildren(createShellIcon(documentObject, cleaned, "ui-icon-xs"));
            callbacks.onUpdateMeta({ icon: cleaned });
        },
        setSubtitle(nextSubtitle) {
            if (isDisposed()) {
                return;
            }
            const sanitized = sanitizeLabel(nextSubtitle ?? "", MAX_TITLE_LENGTH, "");
            if (sanitized === lastSubtitle) {
                return;
            }
            lastSubtitle = sanitized;
            subtitleLabel.textContent = sanitized;
            subtitleLabel.hidden = sanitized.length === 0;
            callbacks.onUpdateMeta({ subtitle: sanitized });
        },
        setTitle(nextTitle) {
            if (isDisposed()) {
                return;
            }
            const sanitized = sanitizeLabel(nextTitle, MAX_TITLE_LENGTH, lastTitle);
            if (sanitized === lastTitle) {
                return;
            }
            lastTitle = sanitized;
            titleLabel.textContent = sanitized;
            root.setAttribute("aria-label", sanitized);
            callbacks.onUpdateMeta({ title: sanitized });
        },
        syncDrawerToggles(availability, openState) {
            for (const toggleSpec of DRAWER_TOGGLE_SPECS) {
                const side = toggleSpec.side;
                const button = toggleButtonsBySide[side];
                const nextHidden = !availability[side];
                if (nextHidden !== lastToggleHidden[side]) {
                    lastToggleHidden[side] = nextHidden;
                    button.hidden = nextHidden;
                }
                const nextPressed = Boolean(availability[side] && openState[toggleSpec.openKey]);
                if (nextPressed !== lastTogglePressed[side]) {
                    lastTogglePressed[side] = nextPressed;
                    button.setAttribute("aria-pressed", String(nextPressed));
                }
            }
        },
        syncMaximizeState(nextMaximized) {
            if (typeof nextMaximized === "boolean" && nextMaximized !== isMaximized) {
                isMaximized = nextMaximized;
                maximizeButton.replaceChildren(
                    createShellIcon(
                        documentObject,
                        isMaximized ? "restore" : "maximize",
                        "ui-icon-xs"
                    )
                );
                maximizeButton.title = isMaximized
                    ? "Restore tiled layout (Alt+M)"
                    : "Maximize window (Alt+M)";
            }
        },
        syncRecordMeta(nextRecord) {
            if (nextRecord.title !== lastTitle) {
                lastTitle = nextRecord.title;
                titleLabel.textContent = nextRecord.title;
                root.setAttribute("aria-label", nextRecord.title);
            }
            const nextSubtitle = typeof nextRecord.subtitle === "string" ? nextRecord.subtitle : "";
            if (nextSubtitle !== lastSubtitle) {
                lastSubtitle = nextSubtitle;
                subtitleLabel.textContent = nextSubtitle;
                subtitleLabel.hidden = nextSubtitle.length === 0;
            }
            if (
                typeof nextRecord.icon === "string" &&
                nextRecord.icon &&
                nextRecord.icon !== lastIcon
            ) {
                lastIcon = nextRecord.icon;
                titleIconSlot.replaceChildren(
                    createShellIcon(documentObject, nextRecord.icon, "ui-icon-xs")
                );
            }
            const nextDirty = Boolean(nextRecord.dirty);
            if (nextDirty !== lastDirty) {
                lastDirty = nextDirty;
                dirtyDot.hidden = !nextDirty;
            }
            const nextBadge = nextRecord.badge ?? null;
            if (
                (nextBadge === null) !== (lastBadge === null) ||
                (nextBadge !== null &&
                    lastBadge !== null &&
                    (nextBadge.text !== lastBadge.text || nextBadge.tone !== lastBadge.tone))
            ) {
                applyBadgeDom(nextBadge);
            }
        },
    };
}

function createHeaderIconButton(documentObject, iconName, label, extraClass) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = `tile-win-btn ${extraClass}`;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.appendChild(createShellIcon(documentObject, iconName, "ui-icon-xs"));
    return button;
}

function filterSafeHeaderActions(elements, documentObject, pluginActionsHost, root, surface) {
    if (!Array.isArray(elements)) {
        return [];
    }
    const HtmlElementCtor = documentObject.defaultView?.HTMLElement ?? null;
    /** @type {Array<HTMLElement>} */
    const accepted = [];
    const seen = new Set();
    for (const candidate of elements) {
        if (accepted.length >= MAX_HEADER_ACTIONS) {
            break;
        }
        if (
            !candidate ||
            typeof candidate !== "object" ||
            candidate.nodeType !== 1 ||
            typeof candidate.tagName !== "string" ||
            typeof candidate.setAttribute !== "function" ||
            candidate.ownerDocument !== documentObject
        ) {
            continue;
        }
        if (HtmlElementCtor && !(candidate instanceof HtmlElementCtor)) {
            continue;
        }
        if (
            seen.has(candidate) ||
            candidate === pluginActionsHost ||
            candidate === root ||
            candidate === surface ||
            candidate.contains?.(pluginActionsHost) ||
            candidate.contains?.(root)
        ) {
            continue;
        }
        const isAllowedOwnerLocation =
            !candidate.parentNode ||
            pluginActionsHost.contains(candidate) ||
            surface.contains(candidate);
        if (!isAllowedOwnerLocation) {
            continue;
        }
        seen.add(candidate);
        accepted.push(/** @type {HTMLElement} */ (candidate));
    }
    return accepted;
}
