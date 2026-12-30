// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Thumbnails` settings section rendered inside `Settings -> File handling` showing live
 * disposable disk cache usage, device-local cache/source limits (`thumbnails.max_cache_mb`,
 * `thumbnails.max_source_file_mb`), and an immediate `Clear thumbnail cache` control.
 */

const CACHE_LIMIT_INPUT_ID = "settings-thumbnails-max-cache-mb";
const DEFAULT_MAX_CACHE_MB = 128;
const DEFAULT_MAX_SOURCE_MB = 50;
const MAX_CACHE_MB = 2048;
const MAX_SOURCE_MB = 512;
const MIN_CACHE_MB = 8;
const MIN_SOURCE_MB = 1;
const SOURCE_LIMIT_INPUT_ID = "settings-thumbnails-max-source-mb";

/**
 * Creates a reusable safe-DOM `Thumbnails` section controller for `Settings -> File handling`.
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

    const scopeBadge = documentObject.createElement("span");
    scopeBadge.className = "settings-scope-badge";
    scopeBadge.setAttribute("data-settings-scope-badge", "device");
    scopeBadge.textContent = "This device";

    headerRow.append(heading, scopeBadge);
    section.appendChild(headerRow);

    const intro = documentObject.createElement("p");
    intro.className = "muted-note file-handling-intro";
    intro.textContent =
        "Thumbnails are generated through native OS thumbnailers or approved plugin providers and stored in a disposable device-local cache.";
    section.appendChild(intro);

    const panel = documentObject.createElement("div");
    panel.className = "file-handling-panel thumbnail-settings-panel";

    const statsRow = documentObject.createElement("div");
    statsRow.className = "thumbnail-settings-row thumbnail-settings-stats-row";

    const statsSummary = documentObject.createElement("span");
    statsSummary.className = "muted-note thumbnail-settings-stats-text";
    statsSummary.setAttribute("data-thumbnail-cache-stats", "true");
    statsSummary.textContent = "Cache usage unavailable.";

    const clearButton = documentObject.createElement("button");
    clearButton.type = "button";
    clearButton.className = "btn btn-xs";
    clearButton.setAttribute("data-action", "clear-thumbnail-cache");
    clearButton.textContent = "Clear thumbnail cache";
    clearButton.addEventListener("click", () => {
        callbacks.onClearCache?.();
    });

    statsRow.append(statsSummary, clearButton);
    panel.appendChild(statsRow);

    const cacheLimitRow = documentObject.createElement("div");
    cacheLimitRow.className = "thumbnail-settings-row";
    const cacheLimitLabel = documentObject.createElement("label");
    cacheLimitLabel.className = "thumbnail-settings-label";
    cacheLimitLabel.htmlFor = CACHE_LIMIT_INPUT_ID;
    cacheLimitLabel.setAttribute("for", CACHE_LIMIT_INPUT_ID);
    cacheLimitLabel.textContent = "Max cache size (MB)";
    const cacheLimitInput = documentObject.createElement("input");
    cacheLimitInput.id = CACHE_LIMIT_INPUT_ID;
    cacheLimitInput.type = "number";
    cacheLimitInput.min = String(MIN_CACHE_MB);
    cacheLimitInput.max = String(MAX_CACHE_MB);
    cacheLimitInput.step = "1";
    cacheLimitInput.value = String(DEFAULT_MAX_CACHE_MB);
    cacheLimitInput.className = "text-input thumbnail-settings-input";
    cacheLimitInput.setAttribute("aria-label", "Max cache size (MB)");
    cacheLimitInput.setAttribute("data-field", "thumbnails-max-cache-mb");
    cacheLimitRow.append(cacheLimitLabel, cacheLimitInput);
    panel.appendChild(cacheLimitRow);

    const sourceLimitRow = documentObject.createElement("div");
    sourceLimitRow.className = "thumbnail-settings-row";
    const sourceLimitLabel = documentObject.createElement("label");
    sourceLimitLabel.className = "thumbnail-settings-label";
    sourceLimitLabel.htmlFor = SOURCE_LIMIT_INPUT_ID;
    sourceLimitLabel.setAttribute("for", SOURCE_LIMIT_INPUT_ID);
    sourceLimitLabel.textContent = "Max source file size (MB)";
    const sourceLimitInput = documentObject.createElement("input");
    sourceLimitInput.id = SOURCE_LIMIT_INPUT_ID;
    sourceLimitInput.type = "number";
    sourceLimitInput.min = String(MIN_SOURCE_MB);
    sourceLimitInput.max = String(MAX_SOURCE_MB);
    sourceLimitInput.step = "1";
    sourceLimitInput.value = String(DEFAULT_MAX_SOURCE_MB);
    sourceLimitInput.className = "text-input thumbnail-settings-input";
    sourceLimitInput.setAttribute("aria-label", "Max source file size (MB)");
    sourceLimitInput.setAttribute("data-field", "thumbnails-max-source-mb");
    sourceLimitRow.append(sourceLimitLabel, sourceLimitInput);
    panel.appendChild(sourceLimitRow);

    const actionsRow = documentObject.createElement("div");
    actionsRow.className = "thumbnail-settings-row thumbnail-settings-actions-row";
    const errorNote = documentObject.createElement("span");
    errorNote.className = "muted-note";
    errorNote.setAttribute("role", "alert");
    errorNote.hidden = true;

    const saveButton = documentObject.createElement("button");
    saveButton.type = "button";
    saveButton.className = "btn btn-xs btn-primary";
    saveButton.setAttribute("data-action", "save-thumbnail-limits");
    saveButton.textContent = "Save limits";
    saveButton.addEventListener("click", () => {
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
    });

    actionsRow.append(errorNote, saveButton);
    panel.appendChild(actionsRow);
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
        clearButton.textContent = snapshot?.clearing ? "Clearing..." : "Clear thumbnail cache";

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
