// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unified Tile App Shell context-menu host coordinating the classic cascading list menu and the
 * Kando-style radial pie menu across `classic`, `radial_default` (with `Shift+Right-Click` classic
 * fallback), and `radial_trigger` (configurable pointer or keyboard trigger) modes.
 */

import { createContextMenu } from "../shared/context_menu.js";
import { isEditableTarget } from "../shared/dom.js";
import { createRadialContextMenu } from "../shared/radial_menu.js";
import {
    DEFAULT_CUSTOM_PROFILE_ID,
    resolveCustomRadialProfile,
} from "../shared/radial_menu_config.js";
import { normalizeContextMenuTrigger } from "./context_menu_resolver.js";

export const DEFAULT_CONTEXT_MENU_MODE = "classic";
export const DEFAULT_RADIAL_MARKING_MODE = true;
export const DEFAULT_RADIAL_MENU_TRIGGER = "ctrl+right-click";

const ALLOWED_CONTEXT_MENU_MODES = new Set(["classic", "radial_default", "radial_trigger"]);
const DRAG_ARM_THRESHOLD_PX = 10;
const POINTER_TRIGGER_SET = new Set([
    "alt+right-click",
    "ctrl+right-click",
    "middle-click",
    "shift+right-click",
]);
const SINGLE_ALNUM_PATTERN = /^[a-z0-9]$/;
const SUPPRESS_TRAILING_CONTEXTMENU_MS = 400;
const SYNTHETIC_CONTEXTMENU_TAG = Symbol("stratomicon.syntheticContextMenu");

/**
 * Builds the default curated custom radial pie menu backed by the central Action Registry.
 * Includes a `Context` submenu when opened over a surface that supplied contextual items.
 * @param {ShellActionRegistry | null | undefined} actionRegistry Active Shell Action Registry.
 * @param {ReadonlyArray<ContextMenuItem> | null | undefined} targetItems Contextual items for the clicked target, if any.
 * @param {{ onOpenCommandPalette?: (() => void) | null }} [options] Extra Shell callbacks.
 * @returns {Array<ContextMenuItem>}
 */
export function buildCustomRadialMenuItems(actionRegistry, targetItems, options = {}) {
    /** @type {Array<ContextMenuItem>} */
    const items = [];
    const cleanedTarget = Array.isArray(targetItems)
        ? targetItems.filter((entry) => entry && entry.type !== "separator")
        : [];
    if (cleanedTarget.length > 0) {
        items.push({
            actionId: "shell:radial-context-group",
            children: [...cleanedTarget],
            icon: "edit",
            label: "Context",
            shortLabel: "Context",
        });
    }

    const commandSnapshots =
        actionRegistry && typeof actionRegistry.getCommands === "function"
            ? actionRegistry.getCommands()
            : [];
    const commandById = new Map(commandSnapshots.map((entry) => [entry.id, entry]));

    const makeCommandItem = (commandId, fallbackShortLabel) => {
        const snapshot = commandById.get(commandId);
        if (!snapshot || !actionRegistry) {
            return null;
        }
        return {
            actionId: snapshot.id,
            icon: snapshot.icon || undefined,
            label: snapshot.title,
            onSelect: () => {
                actionRegistry.executeCommand(snapshot.id);
            },
            shortLabel: fallbackShortLabel || snapshot.title,
            shortcut: snapshot.shortcut || undefined,
        };
    };

    const clipboardChildren = [
        makeCommandItem("shell:clipboard-copy", "Copy"),
        makeCommandItem("shell:clipboard-cut", "Cut"),
        makeCommandItem("shell:clipboard-paste", "Paste"),
        makeCommandItem("shell:clipboard-paste-as", "Paste as"),
        makeCommandItem("shell:clipboard-clear", "Clear"),
    ].filter(Boolean);
    if (clipboardChildren.length > 0) {
        items.push({
            actionId: "shell:radial-clipboard-group",
            children: /** @type {Array<ContextMenuItem>} */ (clipboardChildren),
            icon: "copy",
            label: "Clipboard",
            shortLabel: "Clipboard",
        });
    }

    const layoutChildren = [
        makeCommandItem("shell:toggle-maximize", "Maximize"),
        makeCommandItem("shell:balance-splits", "Balance"),
        makeCommandItem("shell:duplicate-window", "Duplicate"),
        makeCommandItem("shell:toggle-headers", "Headers"),
        makeCommandItem("shell:undo-layout", "Undo"),
        makeCommandItem("shell:redo-layout", "Redo"),
        makeCommandItem("shell:save-preset", "Save preset"),
    ].filter(Boolean);
    if (layoutChildren.length > 0) {
        items.push({
            actionId: "shell:radial-layout-group",
            children: /** @type {Array<ContextMenuItem>} */ (layoutChildren),
            icon: "grid",
            label: "Layout",
            shortLabel: "Layout",
        });
    }

    if (typeof options?.onOpenCommandPalette === "function") {
        items.push({
            actionId: "shell:open-command-palette",
            icon: "search",
            label: "Command palette",
            onSelect: () => options.onOpenCommandPalette?.(),
            shortLabel: "Commands",
            shortcut: "Alt+Shift+P",
        });
    }

    const vaultsItem = makeCommandItem("shell:open-vaults", "Vaults");
    if (vaultsItem !== null) {
        items.push(vaultsItem);
    }
    const themeItem = makeCommandItem("shell:toggle-theme", "Theme");
    if (themeItem !== null) {
        items.push(themeItem);
    }
    const settingsItem = makeCommandItem("shell:open-settings", "Settings");
    if (settingsItem !== null) {
        items.push(settingsItem);
    }
    const shortcutsItem = makeCommandItem("shell:open-shortcuts", "Shortcuts");
    if (shortcutsItem !== null && items.length < 8) {
        items.push(shortcutsItem);
    }

    return items;
}

/**
 * Creates the Shell context menu host switching seamlessly between classic cascading menus and
 * Kando-style radial pie menus according to `contextMenuMode`, `radialMenuTrigger`, and `radialMarkingMode`.
 * @param {{
 *   commandRegistry?: ShellActionRegistry | null,
 *   documentObject: Document,
 *   getContextMenuMode?: () => "classic" | "radial_default" | "radial_trigger",
 *   getCustomMenus?: () => ContextMenusConfig | null,
 *   getRadialMarkingMode?: () => boolean,
 *   getRadialMenuTrigger?: () => string,
 *   globalObject?: StratomiconGlobalObject,
 *   isModalOpen?: () => boolean,
 *   onError?: ((topic: string, error: unknown) => void) | null,
 *   onOpenCommandPalette?: (() => void) | null,
 *   onOpenStateChange?: ((isOpen: boolean) => void) | null,
 * }} options Host dependencies.
 * @returns {ShellContextMenuHost}
 */
export function createShellContextMenuHost(options) {
    const documentObject = options.documentObject;
    const globalObject = options.globalObject ?? globalThis;
    const commandRegistry = options.commandRegistry ?? null;
    const getContextMenuMode =
        typeof options.getContextMenuMode === "function"
            ? options.getContextMenuMode
            : () => DEFAULT_CONTEXT_MENU_MODE;
    const getCustomMenus =
        typeof options.getCustomMenus === "function" ? options.getCustomMenus : () => null;
    const getRadialMarkingMode =
        typeof options.getRadialMarkingMode === "function"
            ? options.getRadialMarkingMode
            : () => DEFAULT_RADIAL_MARKING_MODE;
    const getRadialMenuTrigger =
        typeof options.getRadialMenuTrigger === "function"
            ? options.getRadialMenuTrigger
            : () => DEFAULT_RADIAL_MENU_TRIGGER;
    const isModalOpen =
        typeof options.isModalOpen === "function" ? options.isModalOpen : () => false;
    const onError = typeof options.onError === "function" ? options.onError : null;
    const onOpenCommandPalette =
        typeof options.onOpenCommandPalette === "function" ? options.onOpenCommandPalette : null;
    const onOpenStateChange =
        typeof options.onOpenStateChange === "function" ? options.onOpenStateChange : null;

    let lastReportedOpen = false;
    const notifyOpenStateChange = () => {
        const nextOpen = classicMenu.isOpen() || radialMenu.isOpen();
        if (nextOpen !== lastReportedOpen) {
            lastReportedOpen = nextOpen;
            onOpenStateChange?.(nextOpen);
        }
    };

    const classicMenu = createContextMenu({
        documentObject,
        globalObject,
        onError,
        onOpenStateChange: notifyOpenStateChange,
    });
    const radialMenu = createRadialContextMenu({
        documentObject,
        globalObject,
        isMarkingModeEnabled: () => Boolean(getRadialMarkingMode()),
        onError,
        onOpenStateChange: notifyOpenStateChange,
    });

    /** @type {"classic" | "radial" | null} */
    let activePresentation = null;
    let lastPointerX = 0;
    let lastPointerY = 0;
    let hasPointerCoords = false;
    let suppressTrailingContextMenuUntilMs = 0;

    const close = () => {
        activePresentation = null;
        classicMenu.close();
        radialMenu.close();
    };

    const closeForOwner = (ownerPluginId) => {
        classicMenu.closeForOwner?.(ownerPluginId);
        radialMenu.closeForOwner?.(ownerPluginId);
        if (!classicMenu.isOpen() && !radialMenu.isOpen()) {
            activePresentation = null;
        }
    };

    const openClassic = (clientX, clientY, items, ownerPluginId) => {
        radialMenu.close();
        classicMenu.open(clientX, clientY, items, ownerPluginId);
        activePresentation = classicMenu.isOpen() ? "classic" : null;
    };

    const openRadial = (clientX, clientY, items, ownerPluginId, trigger) => {
        classicMenu.close();
        radialMenu.open(clientX, clientY, items, ownerPluginId, trigger);
        activePresentation = radialMenu.isOpen() ? "radial" : null;
    };

    const resolveConfiguredProfileItems = (profileKey, targetItems) => {
        const customConfig = getCustomMenus();
        const profile =
            customConfig?.profiles && Object.hasOwn(customConfig.profiles, profileKey)
                ? customConfig.profiles[profileKey]
                : null;
        if (!profile || !Array.isArray(profile.items) || profile.items.length === 0) {
            return null;
        }
        /** @type {ReadonlyArray<Readonly<ShellActionSnapshot>>} */
        const actionsList =
            commandRegistry && typeof commandRegistry.listAllActions === "function"
                ? commandRegistry.listAllActions()
                : commandRegistry && typeof commandRegistry.getCommands === "function"
                  ? commandRegistry.getCommands().map((entry) => ({
                        canExecuteGlobally: true,
                        category: entry.category,
                        contexts: ["global"],
                        danger: false,
                        description: entry.description ?? "",
                        hasDynamicCondition: false,
                        icon: entry.icon ?? null,
                        id: entry.id,
                        isBuiltIn: entry.pluginId === null,
                        isCore: false,
                        keywords: entry.keywords ?? [],
                        menuGroup: "default",
                        menuOrder: 100,
                        origin: entry.pluginId === null ? "shell" : "external",
                        placements: ["command_palette"],
                        pluginId: entry.pluginId ?? null,
                        routing: null,
                        shortLabel: "",
                        shortcut: entry.shortcut ?? null,
                        shortcuts: entry.shortcut ? [entry.shortcut] : [],
                        sourceKind: "command",
                        title: entry.title,
                        windowTypeId: null,
                    }))
                  : [];
        /** @type {Map<string, Readonly<ShellActionSnapshot>>} */
        const actionsById = new Map();
        for (const entry of actionsList) {
            actionsById.set(entry.id, entry);
        }
        const resolved = resolveCustomRadialProfile(profile, {
            actionsById,
            executeAction: (actionId) => {
                commandRegistry?.executeCommand(actionId);
            },
            onOpenCommandPalette,
            targetItems,
        });
        return resolved.length > 0 ? resolved : null;
    };

    const resolveCustomMenuItems = (targetItems, preferredProfileId = DEFAULT_CUSTOM_PROFILE_ID) => {
        const preferred = resolveConfiguredProfileItems(preferredProfileId, targetItems);
        if (preferred !== null) {
            return preferred;
        }
        if (preferredProfileId !== DEFAULT_CUSTOM_PROFILE_ID) {
            const fallbackCustom = resolveConfiguredProfileItems(
                DEFAULT_CUSTOM_PROFILE_ID,
                targetItems
            );
            if (fallbackCustom !== null) {
                return fallbackCustom;
            }
        }
        return buildCustomRadialMenuItems(commandRegistry, targetItems, {
            onOpenCommandPalette,
        });
    };

    /**
     * Opens either the classic cascading menu or the radial pie menu according to live Shell mode
     * and triggering modifier/input metadata.
     * @param {number} clientX Pointer X coordinate.
     * @param {number} clientY Pointer Y coordinate.
     * @param {Array<ContextMenuItem>} items Target context menu items.
     * @param {string | null} [ownerPluginId] Owning plugin ID.
     * @param {Readonly<ContextMenuTriggerInfo> | null} [rawTrigger] Trigger metadata.
     * @param {string | null} [contextKind] Optional primary target context kind for per-context custom profiles.
     */
    const open = (
        clientX,
        clientY,
        items,
        ownerPluginId = null,
        rawTrigger = null,
        contextKind = null
    ) => {
        const mode = normalizeContextMenuMode(getContextMenuMode());
        const trigger = rawTrigger ? normalizeContextMenuTrigger(rawTrigger) : null;

        if (mode === "classic") {
            openClassic(clientX, clientY, items, ownerPluginId);
            return;
        }

        if (mode === "radial_default") {
            if (trigger?.shiftKey) {
                openClassic(clientX, clientY, items, ownerPluginId);
                return;
            }
            const contextOverride =
                typeof contextKind === "string" && contextKind.length > 0
                    ? resolveConfiguredProfileItems(contextKind, items)
                    : null;
            openRadial(clientX, clientY, contextOverride ?? items, ownerPluginId, trigger);
            return;
        }

        // mode === "radial_trigger": unmodified right-click stays classic; matching trigger opens custom radial pie.
        const triggerSpec = normalizeRadialMenuTrigger(getRadialMenuTrigger());
        if (trigger !== null && matchesRadialTriggerEvent(trigger, triggerSpec)) {
            const customItems = resolveCustomMenuItems(
                items,
                typeof contextKind === "string" && contextKind.length > 0
                    ? contextKind
                    : DEFAULT_CUSTOM_PROFILE_ID
            );
            openRadial(clientX, clientY, customItems, ownerPluginId, trigger);
            return;
        }
        openClassic(clientX, clientY, items, ownerPluginId);
    };

    const openGlobalRadialAt = (clientX, clientY, trigger) => {
        const customItems = resolveCustomMenuItems(null, DEFAULT_CUSTOM_PROFILE_ID);
        if (customItems.length === 0) {
            return false;
        }
        openRadial(clientX, clientY, customItems, null, trigger);
        return radialMenu.isOpen();
    };

    const openPreviewRadial = (items) => {
        if (!Array.isArray(items) || items.length === 0) {
            return;
        }
        const width =
            typeof globalObject.innerWidth === "number" && Number.isFinite(globalObject.innerWidth)
                ? globalObject.innerWidth
                : 1024;
        const height =
            typeof globalObject.innerHeight === "number" && Number.isFinite(globalObject.innerHeight)
                ? globalObject.innerHeight
                : 768;
        openRadial(Math.round(width / 2), Math.round(height / 2), items, null, {
            altKey: false,
            buttons: 0,
            ctrlKey: false,
            metaKey: false,
            shiftKey: false,
            source: "keyboard",
        });
    };

    const readFallbackPointerPoint = () => {
        if (hasPointerCoords) {
            return { x: lastPointerX, y: lastPointerY };
        }
        const width =
            typeof globalObject.innerWidth === "number" && Number.isFinite(globalObject.innerWidth)
                ? globalObject.innerWidth
                : 1024;
        const height =
            typeof globalObject.innerHeight === "number" && Number.isFinite(globalObject.innerHeight)
                ? globalObject.innerHeight
                : 768;
        return { x: Math.round(width / 2), y: Math.round(height / 2) };
    };

    const bindGlobalTriggers = (targetDocument = documentObject) => {
        if (!targetDocument || typeof targetDocument.addEventListener !== "function") {
            return () => {};
        }
        /** @type {{ active: boolean, modifiers: { altKey: boolean, ctrlKey: boolean, metaKey: boolean, shiftKey: boolean }, startX: number, startY: number, target: EventTarget | null }} */
        const rightDragArm = {
            active: false,
            modifiers: { altKey: false, ctrlKey: false, metaKey: false, shiftKey: false },
            startX: 0,
            startY: 0,
            target: null,
        };
        let rightDragMarkingActive = false;
        /** @type {Event | null} */
        let activeSyntheticContextMenuEvent = null;

        const handlePointerMovePassive = (event) => {
            if (Number.isFinite(event?.clientX) && Number.isFinite(event?.clientY)) {
                lastPointerX = event.clientX;
                lastPointerY = event.clientY;
                hasPointerCoords = true;
            }
            if (!rightDragArm.active) {
                return;
            }
            if (radialMenu.isOpen() || classicMenu.isOpen() || isModalOpen()) {
                rightDragArm.active = false;
                rightDragArm.target = null;
                return;
            }
            const dist = Math.hypot(
                lastPointerX - rightDragArm.startX,
                lastPointerY - rightDragArm.startY
            );
            if (dist >= DRAG_ARM_THRESHOLD_PX) {
                const startX = rightDragArm.startX;
                const startY = rightDragArm.startY;
                const modifiers = rightDragArm.modifiers;
                const armedTarget = rightDragArm.target;
                rightDragArm.active = false;
                rightDragArm.target = null;
                rightDragMarkingActive = true;

                // On Windows WebView2 (where contextmenu fires on mouseup), dispatch a synthetic
                // bubbling contextmenu on the original mousedown target so target-specific actions
                // (files, blocks, graph nodes, workspaces) still populate the marking-mode ring.
                const MouseEventCtor = /** @type {typeof MouseEvent | undefined} */ (
                    /** @type {Record<string, unknown>} */ (globalObject).MouseEvent
                );
                if (
                    armedTarget !== null &&
                    typeof /** @type {any} */ (armedTarget).dispatchEvent === "function" &&
                    /** @type {any} */ (armedTarget).isConnected !== false &&
                    typeof MouseEventCtor === "function"
                ) {
                    const syntheticEvent = new MouseEventCtor("contextmenu", {
                        altKey: modifiers.altKey,
                        bubbles: true,
                        button: 2,
                        buttons: 2,
                        cancelable: true,
                        clientX: startX,
                        clientY: startY,
                        ctrlKey: modifiers.ctrlKey,
                        metaKey: modifiers.metaKey,
                        shiftKey: modifiers.shiftKey,
                    });
                    /** @type {Record<symbol, unknown>} */ (/** @type {unknown} */ (syntheticEvent))[
                        SYNTHETIC_CONTEXTMENU_TAG
                    ] = true;
                    activeSyntheticContextMenuEvent = syntheticEvent;
                    try {
                        /** @type {EventTarget} */ (armedTarget).dispatchEvent(syntheticEvent);
                    } finally {
                        activeSyntheticContextMenuEvent = null;
                    }
                }
                if (!radialMenu.isOpen() && !classicMenu.isOpen()) {
                    openGlobalRadialAt(startX, startY, {
                        ...modifiers,
                        buttons: 2,
                        source: "pointer",
                    });
                }
                suppressTrailingContextMenuUntilMs = Date.now() + SUPPRESS_TRAILING_CONTEXTMENU_MS;
            }
        };

        const handleMouseDownCapture = (event) => {
            if (isModalOpen() || radialMenu.isOpen() || classicMenu.isOpen()) {
                rightDragArm.active = false;
                rightDragArm.target = null;
                return;
            }
            const mode = normalizeContextMenuMode(getContextMenuMode());
            if (mode === "classic") {
                rightDragArm.active = false;
                rightDragArm.target = null;
                return;
            }
            const triggerSpec = normalizeRadialMenuTrigger(getRadialMenuTrigger());
            const parsed = parseRadialMenuTrigger(triggerSpec);

            // Middle-click trigger in radial_trigger mode.
            if (
                event.button === 1 &&
                mode === "radial_trigger" &&
                parsed.kind === "middle-click" &&
                !isEditableTarget(event.target)
            ) {
                event.preventDefault?.();
                openGlobalRadialAt(
                    Number.isFinite(event.clientX) ? event.clientX : readFallbackPointerPoint().x,
                    Number.isFinite(event.clientY) ? event.clientY : readFallbackPointerPoint().y,
                    {
                        altKey: Boolean(event.altKey),
                        buttons: 4,
                        ctrlKey: Boolean(event.ctrlKey),
                        metaKey: Boolean(event.metaKey),
                        shiftKey: Boolean(event.shiftKey),
                        source: "pointer",
                    }
                );
                return;
            }

            // Cross-platform right-button marking-mode arming (supports Windows WebView2 where
            // contextmenu fires on mouseup rather than mousedown).
            if (event.button === 2 && Boolean(getRadialMarkingMode())) {
                const shouldArm =
                    (mode === "radial_default" && !event.shiftKey) ||
                    (mode === "radial_trigger" &&
                        parsed.kind === "right-click" &&
                        matchesRadialTriggerEvent(
                            {
                                altKey: Boolean(event.altKey),
                                ctrlKey: Boolean(event.ctrlKey),
                                metaKey: Boolean(event.metaKey),
                                shiftKey: Boolean(event.shiftKey),
                                source: "contextmenu",
                            },
                            triggerSpec
                        ));
                if (shouldArm && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
                    rightDragArm.active = true;
                    rightDragMarkingActive = false;
                    rightDragArm.startX = event.clientX;
                    rightDragArm.startY = event.clientY;
                    rightDragArm.target = event.target ?? null;
                    rightDragArm.modifiers = {
                        altKey: Boolean(event.altKey),
                        ctrlKey: Boolean(event.ctrlKey),
                        metaKey: Boolean(event.metaKey),
                        shiftKey: Boolean(event.shiftKey),
                    };
                }
            }
        };

        const handlePointerUpClear = () => {
            rightDragArm.active = false;
            rightDragArm.target = null;
            if (rightDragMarkingActive) {
                rightDragMarkingActive = false;
                suppressTrailingContextMenuUntilMs = Date.now() + SUPPRESS_TRAILING_CONTEXTMENU_MS;
            }
        };

        const isHostSyntheticContextMenu = (event) =>
            event === activeSyntheticContextMenuEvent ||
            (activeSyntheticContextMenuEvent !== null &&
                Boolean(
                    event &&
                        /** @type {Record<symbol, unknown>} */ (event)[SYNTHETIC_CONTEXTMENU_TAG] ===
                            true
                ));

        const handleContextMenuCapture = (event) => {
            if (isHostSyntheticContextMenu(event)) {
                return;
            }
            rightDragArm.active = false;
            rightDragArm.target = null;
            if (rightDragMarkingActive || Date.now() <= suppressTrailingContextMenuUntilMs) {
                rightDragMarkingActive = false;
                suppressTrailingContextMenuUntilMs = 0;
                event.preventDefault?.();
                event.stopImmediatePropagation?.();
            }
        };

        const handleFallbackContextMenu = (event) => {
            if (!isHostSyntheticContextMenu(event)) {
                rightDragArm.active = false;
                if (Date.now() <= suppressTrailingContextMenuUntilMs) {
                    event.preventDefault?.();
                    suppressTrailingContextMenuUntilMs = 0;
                    return;
                }
            }
            if (event.defaultPrevented) {
                return;
            }
            // Suppress the native browser/WebKit fallback context menu when no surface requested one.
            event.preventDefault?.();
            if (isModalOpen() || classicMenu.isOpen() || radialMenu.isOpen()) {
                return;
            }
            const mode = normalizeContextMenuMode(getContextMenuMode());
            if (mode === "classic") {
                return;
            }
            const trigger = normalizeContextMenuTrigger(event);
            const triggerSpec = normalizeRadialMenuTrigger(getRadialMenuTrigger());
            const shouldOpen =
                (mode === "radial_default" && !trigger.shiftKey) ||
                (mode === "radial_trigger" && matchesRadialTriggerEvent(trigger, triggerSpec));
            if (!shouldOpen) {
                return;
            }
            openGlobalRadialAt(
                Number.isFinite(event.clientX) ? event.clientX : readFallbackPointerPoint().x,
                Number.isFinite(event.clientY) ? event.clientY : readFallbackPointerPoint().y,
                trigger
            );
        };

        const handleKeyDownTrigger = (event) => {
            if (!event || event.defaultPrevented || event.isComposing || isModalOpen()) {
                return;
            }
            const mode = normalizeContextMenuMode(getContextMenuMode());
            if (mode !== "radial_trigger") {
                return;
            }
            const triggerSpec = normalizeRadialMenuTrigger(getRadialMenuTrigger());
            const parsed = parseRadialMenuTrigger(triggerSpec);
            if (parsed.kind !== "keyboard") {
                return;
            }
            if (!matchesRadialTriggerEvent(event, triggerSpec)) {
                return;
            }
            if (isEditableTarget(event.target) && !parsed.ctrlKey && !parsed.altKey) {
                return;
            }
            event.preventDefault?.();
            event.stopPropagation?.();
            event.stopImmediatePropagation?.();
            if (radialMenu.isOpen()) {
                close();
                return;
            }
            const point = readFallbackPointerPoint();
            openGlobalRadialAt(point.x, point.y, {
                altKey: Boolean(event.altKey),
                buttons: 0,
                ctrlKey: Boolean(event.ctrlKey),
                metaKey: Boolean(event.metaKey),
                shiftKey: Boolean(event.shiftKey),
                source: "keyboard",
            });
        };

        targetDocument.addEventListener("pointermove", handlePointerMovePassive, {
            capture: true,
            passive: true,
        });
        targetDocument.addEventListener("mousedown", handleMouseDownCapture, true);
        targetDocument.addEventListener("pointerup", handlePointerUpClear, true);
        targetDocument.addEventListener("contextmenu", handleContextMenuCapture, true);
        targetDocument.addEventListener("contextmenu", handleFallbackContextMenu, false);
        targetDocument.addEventListener("keydown", handleKeyDownTrigger, true);

        return () => {
            rightDragArm.active = false;
            rightDragArm.target = null;
            rightDragMarkingActive = false;
            activeSyntheticContextMenuEvent = null;
            suppressTrailingContextMenuUntilMs = 0;
            targetDocument.removeEventListener("pointermove", handlePointerMovePassive, true);
            targetDocument.removeEventListener("mousedown", handleMouseDownCapture, true);
            targetDocument.removeEventListener("pointerup", handlePointerUpClear, true);
            targetDocument.removeEventListener("contextmenu", handleContextMenuCapture, true);
            targetDocument.removeEventListener("contextmenu", handleFallbackContextMenu, false);
            targetDocument.removeEventListener("keydown", handleKeyDownTrigger, true);
        };
    };

    return {
        bindGlobalTriggers,
        close,
        closeForOwner,
        containsNode(node) {
            return classicMenu.containsNode(node) || radialMenu.containsNode(node);
        },
        dispose() {
            close();
            classicMenu.dispose();
            radialMenu.dispose();
        },
        getActivePresentation() {
            if (radialMenu.isOpen()) {
                return "radial";
            }
            if (classicMenu.isOpen()) {
                return "classic";
            }
            return activePresentation && (classicMenu.isOpen() || radialMenu.isOpen())
                ? activePresentation
                : null;
        },
        isOpen() {
            return classicMenu.isOpen() || radialMenu.isOpen();
        },
        open,
        openPreviewRadial,
    };
}

/**
 * Returns true when `triggerInfoOrEvent` matches the parsed `triggerSpec`.
 * @param {unknown} triggerInfoOrEvent Normalized trigger info or DOM event.
 * @param {string} triggerSpec Configured radial trigger token.
 * @returns {boolean}
 */
export function matchesRadialTriggerEvent(triggerInfoOrEvent, triggerSpec) {
    if (!triggerInfoOrEvent || typeof triggerInfoOrEvent !== "object") {
        return false;
    }
    const eventObj = /** @type {Record<string, unknown>} */ (triggerInfoOrEvent);
    const parsed = parseRadialMenuTrigger(triggerSpec);
    const altKey = Boolean(eventObj.altKey);
    const ctrlKey = Boolean(eventObj.ctrlKey);
    const shiftKey = Boolean(eventObj.shiftKey);
    const metaKey = Boolean(eventObj.metaKey);

    if (parsed.kind === "right-click") {
        const source =
            typeof eventObj.source === "string"
                ? eventObj.source
                : eventObj.type === "contextmenu"
                  ? "contextmenu"
                  : "pointer";
        if (source !== "contextmenu" && source !== "pointer") {
            return false;
        }
        return (
            altKey === parsed.altKey &&
            ctrlKey === parsed.ctrlKey &&
            shiftKey === parsed.shiftKey &&
            !metaKey
        );
    }

    if (parsed.kind === "middle-click") {
        return eventObj.button === 1 || eventObj.source === "middle-click";
    }

    // Keyboard chord trigger.
    const rawKey = normalizeEventKeyToken(eventObj);
    if (rawKey === null || rawKey !== parsed.key) {
        return false;
    }
    return (
        altKey === parsed.altKey &&
        ctrlKey === parsed.ctrlKey &&
        shiftKey === parsed.shiftKey &&
        !metaKey
    );
}

/**
 * Normalizes a candidate `app.context_menu_mode` setting into one of the 3 valid modes.
 * @param {unknown} rawMode Raw config value.
 * @returns {"classic" | "radial_default" | "radial_trigger"}
 */
export function normalizeContextMenuMode(rawMode) {
    if (typeof rawMode === "string" && ALLOWED_CONTEXT_MENU_MODES.has(rawMode)) {
        return /** @type {"classic" | "radial_default" | "radial_trigger"} */ (rawMode);
    }
    return DEFAULT_CONTEXT_MENU_MODE;
}

/**
 * Normalizes a candidate `app.radial_menu_trigger` setting, falling back to `"ctrl+right-click"`.
 * @param {unknown} rawTrigger Raw config value.
 * @returns {string}
 */
export function normalizeRadialMenuTrigger(rawTrigger) {
    if (typeof rawTrigger !== "string") {
        return DEFAULT_RADIAL_MENU_TRIGGER;
    }
    const trimmed = rawTrigger.trim().toLowerCase();
    if (isValidRadialMenuTriggerString(trimmed)) {
        return trimmed;
    }
    return DEFAULT_RADIAL_MENU_TRIGGER;
}

/**
 * Parses a validated radial trigger string into structured matcher fields.
 * @param {string} rawTrigger Raw trigger token.
 * @returns {{ altKey: boolean, ctrlKey: boolean, key: string | null, kind: "keyboard" | "middle-click" | "right-click", shiftKey: boolean }}
 */
export function parseRadialMenuTrigger(rawTrigger) {
    const normalized = normalizeRadialMenuTrigger(rawTrigger);
    if (normalized === "middle-click") {
        return { altKey: false, ctrlKey: false, key: null, kind: "middle-click", shiftKey: false };
    }
    if (normalized.endsWith("+right-click")) {
        return {
            altKey: normalized === "alt+right-click",
            ctrlKey: normalized === "ctrl+right-click",
            key: null,
            kind: "right-click",
            shiftKey: normalized === "shift+right-click",
        };
    }
    const parts = normalized.split("+");
    const key = parts[parts.length - 1] ?? null;
    const modifiers = new Set(parts.slice(0, -1));
    return {
        altKey: modifiers.has("alt"),
        ctrlKey: modifiers.has("ctrl"),
        key,
        kind: "keyboard",
        shiftKey: modifiers.has("shift"),
    };
}

function isValidRadialMenuTriggerString(value) {
    if (POINTER_TRIGGER_SET.has(value)) {
        return true;
    }
    if (value.length === 0 || value.length > 32) {
        return false;
    }
    const parts = value.split("+");
    const seen = new Set();
    for (let index = 0; index < parts.length - 1; index += 1) {
        const mod = parts[index];
        if ((mod !== "ctrl" && mod !== "alt" && mod !== "shift") || seen.has(mod)) {
            return false;
        }
        seen.add(mod);
    }
    const key = parts[parts.length - 1] ?? "";
    if (/^f(?:[1-9]|1[0-2])$/.test(key)) {
        return true;
    }
    if (!seen.has("ctrl") && !seen.has("alt")) {
        return false;
    }
    return key === "space" || key === "tab" || SINGLE_ALNUM_PATTERN.test(key);
}

function normalizeEventKeyToken(eventObj) {
    const rawKey = typeof eventObj.key === "string" ? eventObj.key : "";
    const rawCode = typeof eventObj.code === "string" ? eventObj.code : "";
    if (rawKey === " " || rawKey === "Spacebar" || rawCode === "Space") {
        return "space";
    }
    const lowered = rawKey.toLowerCase();
    if (lowered === "tab" || /^f(?:[1-9]|1[0-2])$/.test(lowered) || SINGLE_ALNUM_PATTERN.test(lowered)) {
        return lowered;
    }
    return null;
}
