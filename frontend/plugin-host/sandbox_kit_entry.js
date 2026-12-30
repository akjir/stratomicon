// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Canonical single-source runtime kit entry module loaded by both Node sandbox harnesses (direct
 * ES import) and live browser external plugin iframes (cached `blob:` ES module graph).
 * Eliminates duplicated `stratomicon-ui`, config-watch, thumbnail-pool, and context-menu-budget
 * implementations across Core and External plugin boundaries.
 */

import { budgetContextMenuItems } from "../shared/context_menu_budget.js";
import {
    cloneAndFreezePluginConfigValue,
    createPluginConfigWatcher,
    normalizePluginConfigWatchScope,
} from "../shared/plugin_config_watch.js";
import { createPluginMediaUrlPool, decodeBase64ToBytes } from "../shared/plugin_media_urls.js";
import {
    createManagedThumbnailBinding,
    createManagedThumbnailPool,
    isThumbnailElementVisibleForRestore,
    normalizeThumbnailPoolRequest,
} from "../shared/plugin_thumbnail_pool.js";
import { createPluginVaultWatcher } from "../shared/plugin_vault_watch.js";
import { STRATOMICON_UI, STRATOMICON_UI_VERSION } from "../stratomicon-ui/index.js";

export const SANDBOX_KIT = Object.freeze({
    STRATOMICON_UI,
    STRATOMICON_UI_VERSION,
    budgetContextMenuItems,
    cloneAndFreezePluginConfigValue,
    createManagedThumbnailBinding,
    createManagedThumbnailPool,
    createPluginConfigWatcher,
    createPluginMediaUrlPool,
    createPluginVaultWatcher,
    decodeBase64ToBytes,
    isThumbnailElementVisibleForRestore,
    normalizePluginConfigWatchScope,
    normalizeThumbnailPoolRequest,
});

export {
    STRATOMICON_UI,
    STRATOMICON_UI_VERSION,
    budgetContextMenuItems,
    cloneAndFreezePluginConfigValue,
    createManagedThumbnailBinding,
    createManagedThumbnailPool,
    createPluginConfigWatcher,
    createPluginMediaUrlPool,
    createPluginVaultWatcher,
    decodeBase64ToBytes,
    isThumbnailElementVisibleForRestore,
    normalizePluginConfigWatchScope,
    normalizeThumbnailPoolRequest,
};
