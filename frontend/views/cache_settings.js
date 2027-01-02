// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Application cache` settings section rendered inside `Settings -> Vault & storage`
 * displaying live persistent (`LOCAL_CACHE`) and session-ephemeral (`LOCAL_TEMP`) disk usage
 * alongside immediate `Clear persistent cache` and `Clear session temp` controls.
 */

import { createBadge, createButton, createCard } from "../stratomicon-ui/components.js";

/**
 * Creates a reusable safe-DOM `Application cache` section controller for Host Settings.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   onClearPersistentCache?: () => void,
 *   onClearTempCache?: () => void,
 * }} callbacks Action callbacks.
 */
export function createCacheSettingsSection(documentObject, callbacks) {
    const section = documentObject.createElement("section");
    section.className = "file-handling-section thumbnail-settings-section cache-settings-section";
    section.setAttribute("data-section", "application-cache");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "settings-label-row";

    const heading = documentObject.createElement("h4");
    heading.className = "file-handling-section-title";
    heading.textContent = "Application cache";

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
        "Disposable caches are stored in OS-native cache and temporary directories outside your vault and are never synchronized.";
    section.appendChild(intro);

    const persistentRow = documentObject.createElement("div");
    persistentRow.className =
        "settings-panel-row thumbnail-settings-row thumbnail-settings-stats-row";

    const persistentSummary = documentObject.createElement("span");
    persistentSummary.className = "muted-note thumbnail-settings-stats-text";
    persistentSummary.setAttribute("data-persistent-cache-stats", "true");
    persistentSummary.textContent = "Persistent cache usage unavailable.";

    const clearPersistentButton = createButton(documentObject, {
        attrs: { "data-action": "clear-persistent-cache" },
        className: "btn btn-xs",
        label: "Clear persistent cache",
        onClick: () => {
            callbacks.onClearPersistentCache?.();
        },
        size: "xs",
    });
    const clearPersistentLabel = clearPersistentButton.querySelector("span");
    persistentRow.append(persistentSummary, clearPersistentButton);

    const tempRow = documentObject.createElement("div");
    tempRow.className = "settings-panel-row thumbnail-settings-row thumbnail-settings-stats-row";

    const tempSummary = documentObject.createElement("span");
    tempSummary.className = "muted-note thumbnail-settings-stats-text";
    tempSummary.setAttribute("data-temp-cache-stats", "true");
    tempSummary.textContent = "Session temp cache is empty.";

    const clearTempButton = createButton(documentObject, {
        attrs: { "data-action": "clear-temp-cache" },
        className: "btn btn-xs",
        label: "Clear session temp",
        onClick: () => {
            callbacks.onClearTempCache?.();
        },
        size: "xs",
    });
    const clearTempLabel = clearTempButton.querySelector("span");
    tempRow.append(tempSummary, clearTempButton);

    const errorNote = documentObject.createElement("span");
    errorNote.className = "muted-note thumbnail-settings-error";
    errorNote.setAttribute("role", "alert");
    errorNote.hidden = true;

    const panel = createCard(documentObject, {
        children: [persistentRow, tempRow, errorNote],
        className: "file-handling-panel thumbnail-settings-panel",
        padding: "none",
    });
    section.appendChild(panel);

    /**
     * Synchronizes live cache statistics and busy/error state into the section.
     * @param {{
     *   clearingScope?: "persistent" | "temp" | null,
     *   errorMessage?: string | null,
     *   stats?: CacheStats | null,
     * }} snapshot Current state.
     */
    const sync = (snapshot) => {
        const stats = snapshot?.stats ?? null;
        if (stats !== null) {
            const persistentCountLabel = stats.persistentEntries === 1 ? "entry" : "entries";
            const persistentParts = [
                `Persistent cache: ${stats.persistentEntries} ${persistentCountLabel}`,
                `${formatByteSize(stats.persistentBytes)} of ${formatByteSize(stats.persistentQuotaBytes)}`,
            ];
            if (Array.isArray(stats.pluginPartitions) && stats.pluginPartitions.length > 0) {
                const pluginCount = stats.pluginPartitions.length;
                persistentParts.push(
                    `${pluginCount} ${pluginCount === 1 ? "plugin" : "plugins"}`
                );
            }
            persistentSummary.textContent = persistentParts.join(" · ");

            const tempCountLabel = stats.tempEntries === 1 ? "entry" : "entries";
            tempSummary.textContent =
                `Session temp: ${stats.tempEntries} ${tempCountLabel} · ${formatByteSize(stats.tempBytes)} · Cleared on exit`;
        } else {
            persistentSummary.textContent = "No persistent cache entries yet.";
            tempSummary.textContent = "Session temp cache is empty.";
        }

        const clearingScope = snapshot?.clearingScope ?? null;
        const isBusy = clearingScope !== null;
        clearPersistentButton.disabled = isBusy;
        clearTempButton.disabled = isBusy;
        setButtonText(
            clearPersistentButton,
            clearPersistentLabel,
            clearingScope === "persistent" ? "Clearing..." : "Clear persistent cache"
        );
        setButtonText(
            clearTempButton,
            clearTempLabel,
            clearingScope === "temp" ? "Clearing..." : "Clear session temp"
        );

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
 * Formats byte counts concisely as KB or MB labels for the cache usage summary.
 * @param {number} bytes Byte count.
 * @returns {string}
 */
function formatByteSize(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return "0 MB";
    }
    if (bytes < 1024 * 1024) {
        return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    }
    const megabytes = bytes / (1024 * 1024);
    return megabytes >= 10 ? `${Math.round(megabytes)} MB` : `${megabytes.toFixed(1)} MB`;
}

/**
 * Updates the inner label span (or button textContent fallback) safely via textContent.
 * @param {HTMLButtonElement} button Target button element.
 * @param {Element | null} labelSpan Optional nested label span.
 * @param {string} nextText Display label text.
 */
function setButtonText(button, labelSpan, nextText) {
    if (labelSpan !== null) {
        labelSpan.textContent = nextText;
    } else {
        button.textContent = nextText;
    }
}
