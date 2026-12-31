// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Composable, safe-DOM `STRAT-UI` component builders (`context.ui.components`) giving plugins
 * consistent Stratomicon look-and-feel out of the box while remaining freely customizable and
 * extensible via plugin-prefixed classes, slots, and standard DOM nodes.
 */

export { createConfigForm } from "./components_config_form.js";
export {
    createButton,
    createField,
    createIconButton,
    createInput,
    createSearchInput,
    createSelect,
    createTextarea,
    createToggle,
} from "./components_controls.js";
export {
    createChipList,
    createKeyValueList,
    createStatusPill,
} from "./components_data_display.js";
export {
    createBadge,
    createBanner,
    createCard,
    createEmptyState,
    createFramedCard,
    createListRow,
    createProgressBar,
    createSection,
    createSurface,
    createTabs,
    createToolbar,
} from "./components_layout.js";
export { createVirtualGrid } from "./components_virtual_grid.js";
export { createVirtualList } from "./components_virtual_list.js";
