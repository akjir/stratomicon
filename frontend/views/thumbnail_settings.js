// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Thumbnails` settings section rendered inside `Settings -> Vault & storage` showing live
 * disposable disk cache usage, device-local cache/source limits (`thumbnails.max_cache_mb`,
 * `thumbnails.max_source_file_mb`), and an immediate `Clear thumbnail cache` control.
 */

import {
    createBadge,
    createButton,
    createCard,
    createInput,
} from "../stratomicon-ui/components.js";

const CACHE_LIMIT_INPUT_ID = "settings-thumbnails-max-cache-mb";
const DEFAULT_MAX_CACHE_MB = 128;
const DEFAULT_MAX_SOURCE_MB = 50;
const MAX_CACHE_MB = 2048;
const MAX_SOURCE_MB = 512;
const MIN_CACHE_MB = 8;
const MIN_SOURCE_MB = 1;
const SOURCE_LIMIT_INPUT_ID = "settings-thumbnails-max-source-mb";

/**
 * Creates a reusable safe-DOM `Thumbnails` section controller for `Settings -> Vault & storage`.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   onClearCache?: () => void,
 *   onSaveLimits?: (limits: { maxCacheMb: number, maxSourceFileMb: number }) => void,
 * }} callbacks Action callbacks.
 */
export function createThumbnailSettingsSection(documentObject, callbacks) {
    const section = documentObject.createElement("section");
    section.className = "file-handling-section thumbnail-settings-section";
    section.setAttribute("data-section", "thumbnails");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "settings-label-row";

    const heading = documentObject.createElement("h4");
    heading.className = "file-handling-section-title";
    heading.textContent = "Thumbnails";

    const scopeBadge = createBadge(documentObject, {
        attrs: { "data-settings-scope-badge": "device" },
        className: "settings-scope-badge",
        label: "This device",
    });

    headerRow.append(heading, scopeBadge);
    section.appendChild(headerRow);

    const intro = documentObject.createElement("p");
    intro.className = "muted-note file-handling-intro";
    intro.textContent =
        "Thumbnails are generated through native OS thumbnailers or approved plugin providers and stored in a disposable device-local cache.";
    section.appendChild(intro);

    const statsRow = documentObject.createElement("div");
    statsRow.className = "settings-panel-row thumbnail-settings-row thumbnail-settings-stats-row";

    const statsSummary = documentObject.createElement("span");
    statsSummary.className = "muted-note thumbnail-settings-stats-text";
    statsSummary.setAttribute("data-thumbnail-cache-stats", "true");
    statsSummary.textContent = "Cache usage unavailable.";

    const clearButton = createButton(documentObject, {
        attrs: { "data-action": "clear-thumbnail-cache" },
        className: "btn btn-xs",
        label: "Clear thumbnail cache",
        onClick: () => {
            callbacks.onClearCache?.();
        },
        size: "xs",
    });
    const clearButtonLabel = clearButton.querySelector("span");

    statsRow.append(statsSummary, clearButton);

    const cacheLimitRow = documentObject.createElement("div");
    cacheLimitRow.className = "settings-panel-row thumbnail-settings-row";
    const cacheLimitLabel = documentObject.createElement("label");
    cacheLimitLabel.className = "thumbnail-settings-label";
    cacheLimitLabel.htmlFor = CACHE_LIMIT_INPUT_ID;
    cacheLimitLabel.setAttribute("for", CACHE_LIMIT_INPUT_ID);
    cacheLimitLabel.textContent = "Max cache size (MB)";
    const cacheLimitInput = createInput(documentObject, {
        ariaLabel: "Max cache size (MB)",
        attrs: {
            "data-field": "thumbnails-max-cache-mb",
            id: CACHE_LIMIT_INPUT_ID,
            max: String(MAX_CACHE_MB),
            min: String(MIN_CACHE_MB),
            step: "1",
        },
        className: "text-input thumbnail-settings-input",
        type: "number",
        value: String(DEFAULT_MAX_CACHE_MB),
    });
    cacheLimitInput.id = CACHE_LIMIT_INPUT_ID;
    cacheLimitRow.append(cacheLimitLabel, cacheLimitInput);

    const sourceLimitRow = documentObject.createElement("div");
    sourceLimitRow.className = "settings-panel-row thumbnail-settings-row";
    const sourceLimitLabel = documentObject.createElement("label");
    sourceLimitLabel.className = "thumbnail-settings-label";
    sourceLimitLabel.htmlFor = SOURCE_LIMIT_INPUT_ID;
    sourceLimitLabel.setAttribute("for", SOURCE_LIMIT_INPUT_ID);
    sourceLimitLabel.textContent = "Max source file size (MB)";
    const sourceLimitInput = createInput(documentObject, {
        ariaLabel: "Max source file size (MB)",
        attrs: {
            "data-field": "thumbnails-max-source-mb",
            id: SOURCE_LIMIT_INPUT_ID,
            max: String(MAX_SOURCE_MB),
            min: String(MIN_SOURCE_MB),
            step: "1",
        },
        className: "text-input thumbnail-settings-input",
        type: "number",
        value: String(DEFAULT_MAX_SOURCE_MB),
    });
    sourceLimitInput.id = SOURCE_LIMIT_INPUT_ID;
    sourceLimitRow.append(sourceLimitLabel, sourceLimitInput);

    const actionsRow = documentObject.createElement("div");
    actionsRow.className = "settings-panel-row thumbnail-settings-row thumbnail-settings-actions-row";
    const errorNote = documentObject.createElement("span");
    errorNote.className = "muted-note thumbnail-settings-error";
    errorNote.setAttribute("role", "alert");
    errorNote.hidden = true;

    const saveButton = createButton(documentObject, {
        attrs: { "data-action": "save-thumbnail-limits" },
        className: "btn btn-xs btn-primary",
        label: "Save limits",
        onClick: () => {
            const parsedCache = clampInt(
                Number.parseInt(String(cacheLimitInput.value ?? ""), 10),
                MIN_CACHE_MB,
                MAX_CACHE_MB,
                DEFAULT_MAX_CACHE_MB
            );
            const parsedSource = clampInt(
                Number.parseInt(String(sourceLimitInput.value ?? ""), 10),
                MIN_SOURCE_MB,
                MAX_SOURCE_MB,
                DEFAULT_MAX_SOURCE_MB
            );
            cacheLimitInput.value = String(parsedCache);
            sourceLimitInput.value = String(parsedSource);
            callbacks.onSaveLimits?.({
                maxCacheMb: parsedCache,
                maxSourceFileMb: parsedSource,
            });
        },
        size: "xs",
        variant: "primary",
    });

    actionsRow.append(errorNote, saveButton);

    const panel = createCard(documentObject, {
        children: [statsRow, cacheLimitRow, sourceLimitRow, actionsRow],
        className: "file-handling-panel thumbnail-settings-panel",
        padding: "none",
    });
    section.appendChild(panel);

    /**
     * Synchronizes live cache statistics and configured limits into the section without stealing focus.
     * @param {{
     *   clearing?: boolean,
     *   errorMessage?: string | null,
     *   maxCacheMb?: number,
     *   maxSourceFileMb?: number,
     *   saving?: boolean,
     *   stats?: ThumbnailCacheStats | null,
     * }} snapshot Current state.
     */
    const sync = (snapshot) => {
        const stats = snapshot?.stats ?? null;
        if (stats !== null) {
            const countLabel = stats.totalEntries === 1 ? "thumbnail" : "thumbnails";
            const parts = [
                `${stats.totalEntries} cached ${countLabel}`,
                `${formatMegabytes(stats.totalBytes)} of ${formatMegabytes(stats.maxCacheBytes)}`,
            ];
            if (stats.vaultEntries > 0 || stats.systemEntries > 0) {
                parts.push(`vault: ${stats.vaultEntries}, system: ${stats.systemEntries}`);
            }
            statsSummary.textContent = parts.join(" · ");
        } else {
            statsSummary.textContent = "No cached thumbnails yet.";
        }

        if (documentObject.activeElement !== cacheLimitInput) {
            cacheLimitInput.value = String(
                clampInt(snapshot?.maxCacheMb, MIN_CACHE_MB, MAX_CACHE_MB, DEFAULT_MAX_CACHE_MB)
            );
        }
        if (documentObject.activeElement !== sourceLimitInput) {
            sourceLimitInput.value = String(
                clampInt(
                    snapshot?.maxSourceFileMb,
                    MIN_SOURCE_MB,
                    MAX_SOURCE_MB,
                    DEFAULT_MAX_SOURCE_MB
                )
            );
        }

        const isBusy = Boolean(snapshot?.clearing || snapshot?.saving);
        clearButton.disabled = isBusy;
        saveButton.disabled = isBusy;
        const nextClearLabel = snapshot?.clearing ? "Clearing..." : "Clear thumbnail cache";
        if (clearButtonLabel !== null) {
            clearButtonLabel.textContent = nextClearLabel;
        } else {
            clearButton.textContent = nextClearLabel;
        }

        const errorText =
            typeof snapshot?.errorMessage === "string" && snapshot.errorMessage.trim().length > 0
                ? snapshot.errorMessage.trim()
                : "";
        errorNote.textContent = errorText;
        errorNote.hidden = errorText.length === 0;
    };

    return {
        element: section,
        sync,
    };
}

/**
 * Clamps an integer value within `[min, max]`, returning `fallback` when non-finite.
 * @param {unknown} rawValue Candidate number.
 * @param {number} min Minimum inclusive.
 * @param {number} max Maximum inclusive.
 * @param {number} fallback Default value.
 * @returns {number}
 */
function clampInt(rawValue, min, max, fallback) {
    if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
        return fallback;
    }
    const rounded = Math.round(rawValue);
    return Math.min(max, Math.max(min, rounded));
}

/**
 * Formats byte counts cleanly as MB or KB labels for the settings summary.
 * @param {number} bytes Byte count.
 * @returns {string}
 */
function formatMegabytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return "0 MB";
    }
    if (bytes < 1024 * 1024) {
        return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    }
    const megabytes = bytes / (1024 * 1024);
    return megabytes >= 10 ? `${Math.round(megabytes)} MB` : `${megabytes.toFixed(1)} MB`;
}
