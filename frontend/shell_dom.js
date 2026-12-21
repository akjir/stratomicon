// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Public facade re-exporting stateless App Shell DOM query, plugin metadata, sorting,
 * and chrome rendering utilities from `shell_dom_queries.js` and `shell_dom_render.js`.
 */

export {
    advanceVaultTransitionGeneration,
    appendPackageVersionQuery,
    canUseCoreBottomRibbon,
    createDefaultWindowState,
    createInitialShellState,
    createPluginLogApi,
    defaultDynamicImport,
    deriveExternalPluginsPath,
    formatShellError,
    isInteractiveTitlebarTarget,
    isPluginActive,
    isStaleVaultTransition,
    isTabCloseTarget,
    isValidSidePanel,
    normalizeViewportPaneId,
    queryShellElements,
    runCleanup,
    runMount,
    shouldActivateUiPlugin,
    sortByOrderThenId,
    sortPluginsForLoad,
} from "./shell_dom_queries.js";
export {
    buildEmptySkeletonViewport,
    buildPanelTabButton,
    removeOrphanPluginStylesheets,
    renderRibbonActionGroup,
    renderSidePanelElements,
    renderSlotContainers,
    renderStatusBarItems,
    syncPanelLayoutElements,
    syncPanelToggleButton,
    syncViewportFocusElements,
    syncViewportSplitElements,
    syncWindowChromeElements,
} from "./shell_dom_render.js";
