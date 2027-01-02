// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Public facade re-exporting `app-base` file tree, quick switcher, inspector panel,
 * inline toolbar, and auto-sizing textarea view helpers.
 */

export {
    DEFAULT_TREE_FOLDER_FILE_PAGE_SIZE,
    collectRenderedSelectableKeys,
    disposeVaultFileTreeCache,
    renderVaultFileTree,
    trimVaultFileTreeMemory,
} from "./file_tree_view.js";
export {
    BLOCK_TYPE_LABELS,
    appendEntityListPage,
    autoSizeTextarea,
    createFormattingToolbar,
    formatBlockTypeLabel,
    renderBacklinks,
    renderBlockOutline,
    renderEntityList,
    renderOutgoingLinks,
    syncAutoSizeTextareas,
    syncBlockOutlineHighlight,
} from "./inspector_views.js";
export { renderQuickSwitcherList } from "./quick_switcher_view.js";
