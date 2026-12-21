// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Stratomicon built-in vanilla ES-module UI kit (`stratomicon-ui`) injected as deeply frozen
 * `context.ui` into UI plugins, `.nom` entity/block handlers, and file-handler Web Components.
 */

import {
    createBadge,
    createBanner,
    createButton,
    createCard,
    createEmptyState,
    createField,
    createFramedCard,
    createIconButton,
    createInput,
    createListRow,
    createSection,
    createSelect,
    createSurface,
    createTextarea,
    createToggle,
    createToolbar,
} from "./components.js";
import {
    SVG_NAMESPACE,
    appendChildren,
    clampNumber,
    composeClasses,
    createElement,
    createKbdBadge,
    createSvgIcon,
    isEditableTarget,
    readBoundingRect,
    replaceChildrenSafe,
} from "./dom_helpers.js";
import { createOverlayService } from "./overlay_service.js";
import { createPointerDragController } from "./pointer_drag.js";
import {
    clearSelection,
    computeNormalizedRect,
    createSelectionState,
    getSelectedIds,
    moveCursor,
    reconcileSelection,
    selectAll,
    selectByMarqueeRect,
    selectRange,
    selectSingle,
    toggleItem,
} from "./selection_engine.js";
import {
    buildShortcutSections,
    createShortcutManager,
    formatShortcutKey,
} from "./shortcut_manager.js";
import {
    activateTab,
    buildShellTabsPayload,
    canGoBack,
    canGoForward,
    closeOtherTabs,
    closeSplit,
    closeTab,
    createSplitWorkspace,
    getActiveTab,
    getHistoryState,
    getOppositePaneId,
    getPane,
    goBack,
    goForward,
    hydrateSplitWorkspace,
    moveTab,
    navigateTab,
    openSplit,
    openTab,
    serializeSplitWorkspace,
    setHistoryState,
} from "./split_workspace.js";
import {
    UI_TOKENS,
    UI_Z_INDEX,
    createStyleScope,
    getActiveTheme,
    readThemeSnapshot,
    readToken,
    tokenVar,
} from "./theme_helpers.js";

export const STRATOMICON_UI_VERSION = "1.0.0";

/**
 * Builds a deeply frozen `StratomiconUiApi` namespace exposed to plugins at `context.ui`.
 * @returns {Readonly<StratomiconUiApi>}
 */
export function createStratomiconUiApi() {
    return Object.freeze({
        components: Object.freeze({
            createBadge,
            createBanner,
            createButton,
            createCard,
            createEmptyState,
            createField,
            createFramedCard,
            createIconButton,
            createInput,
            createListRow,
            createSection,
            createSelect,
            createSurface,
            createTextarea,
            createToggle,
            createToolbar,
        }),
        dom: Object.freeze({
            SVG_NAMESPACE,
            appendChildren,
            clampNumber,
            composeClasses,
            createElement,
            createKbdBadge,
            createSvgIcon,
            isEditableTarget,
            readBoundingRect,
            replaceChildrenSafe,
        }),
        overlays: Object.freeze({
            createOverlayService,
        }),
        pointerDrag: Object.freeze({
            createPointerDragController,
        }),
        selection: Object.freeze({
            clearSelection,
            computeNormalizedRect,
            createSelectionState,
            getSelectedIds,
            moveCursor,
            reconcileSelection,
            selectAll,
            selectByMarqueeRect,
            selectRange,
            selectSingle,
            toggleItem,
        }),
        shortcuts: Object.freeze({
            buildShortcutSections,
            createShortcutManager,
            formatShortcutKey,
        }),
        splitWorkspace: Object.freeze({
            activateTab,
            buildShellTabsPayload,
            canGoBack,
            canGoForward,
            closeOtherTabs,
            closeSplit,
            closeTab,
            createSplitWorkspace,
            getActiveTab,
            getHistoryState,
            getOppositePaneId,
            getPane,
            goBack,
            goForward,
            hydrateSplitWorkspace,
            moveTab,
            navigateTab,
            openSplit,
            openTab,
            serializeSplitWorkspace,
            setHistoryState,
        }),
        theme: Object.freeze({
            UI_TOKENS,
            UI_Z_INDEX,
            createStyleScope,
            getActiveTheme,
            readThemeSnapshot,
            readToken,
            tokenVar,
        }),
        version: STRATOMICON_UI_VERSION,
    });
}

export const STRATOMICON_UI = createStratomiconUiApi();
