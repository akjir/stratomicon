// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Live vault watcher` settings section rendered inside `Settings -> File handling`
 * on desktop platforms where `PlatformCapabilities.vaultWatcherSupported` is `true` (Windows and
 * Linux). Hidden on Android and standalone HTTP browsers.
 */

/**
 * Creates a reusable safe-DOM `Live vault watcher` section controller for
 * `Settings -> File handling`.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   onToggle?: (enabled: boolean) => void,
 * }} callbacks Action callbacks.
 * @returns {{
 *   element: HTMLElement,
 *   sync: (snapshot: {
 *     enabled?: boolean,
 *     errorMessage?: string | null,
 *     hasActiveVault?: boolean,
 *     saving?: boolean,
 *   }) => void,
 * }}
 */
export function createVaultWatcherSettingsSection(documentObject, callbacks) {
    const section = documentObject.createElement("section");
    section.className = "file-handling-section vault-watcher-settings-section";
    section.setAttribute("data-section", "vault-watcher");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "settings-label-row";

    const heading = documentObject.createElement("h4");
    heading.className = "file-handling-section-title";
    heading.textContent = "Live vault watcher";

    const scopeBadge = documentObject.createElement("span");
    scopeBadge.className = "settings-scope-badge";
    scopeBadge.setAttribute("data-settings-scope-badge", "vault_local");
    scopeBadge.textContent = "This vault (local)";

    headerRow.append(heading, scopeBadge);
    section.appendChild(headerRow);

    const intro = documentObject.createElement("p");
    intro.className = "muted-note file-handling-intro";
    intro.textContent =
        "Automatically index and refresh open views when vault files change outside Stratomicon, such as during Git operations or external edits.";
    section.appendChild(intro);

    const panel = documentObject.createElement("div");
    panel.className = "file-handling-panel vault-watcher-settings-panel";

    const toggleRow = documentObject.createElement("div");
    toggleRow.className = "thumbnail-settings-row vault-watcher-settings-row";

    const toggleLabel = documentObject.createElement("label");
    toggleLabel.className = "vault-watcher-settings-toggle-label";

    const checkbox = documentObject.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    checkbox.setAttribute("data-action", "toggle-vault-watch-enabled");
    checkbox.setAttribute("aria-label", "Watch active vault for external file changes");
    checkbox.addEventListener("change", () => {
        callbacks.onToggle?.(Boolean(checkbox.checked));
    });

    const toggleText = documentObject.createElement("span");
    toggleText.className = "thumbnail-settings-label";
    toggleText.textContent = "Watch active vault for external file changes";

    toggleLabel.append(checkbox, toggleText);
    toggleRow.appendChild(toggleLabel);
    panel.appendChild(toggleRow);

    const metaRow = documentObject.createElement("div");
    metaRow.className = "vault-watcher-settings-meta";

    const scopeNote = documentObject.createElement("span");
    scopeNote.className = "muted-note vault-watcher-settings-scope";
    scopeNote.textContent = "Applies to the current vault on this device.";

    const errorNote = documentObject.createElement("span");
    errorNote.className = "muted-note vault-watcher-settings-error";
    errorNote.setAttribute("role", "alert");
    errorNote.hidden = true;

    metaRow.append(scopeNote, errorNote);
    panel.appendChild(metaRow);
    section.appendChild(panel);

    /**
     * Synchronizes effective `app.vault_watch_enabled` state, scope hint, and error notice.
     * @param {{
     *   enabled?: boolean,
     *   errorMessage?: string | null,
     *   hasActiveVault?: boolean,
     *   saving?: boolean,
     * }} snapshot Current section state.
     */
    const sync = (snapshot) => {
        checkbox.checked = snapshot?.enabled !== false;
        checkbox.disabled = Boolean(snapshot?.saving);
        scopeNote.textContent = snapshot?.hasActiveVault
            ? "Applies to the current vault on this device."
            : "Sets the default for vaults on this device.";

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
