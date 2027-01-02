// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Live vault watcher` settings section rendered inside `Settings -> Vault & storage`
 * on desktop platforms where `PlatformCapabilities.vaultWatcherSupported` is `true` (Windows and
 * Linux). Hidden on Android and standalone HTTP browsers.
 */

import { createBadge, createCard, createToggle } from "../stratomicon-ui/components.js";

/**
 * Creates a reusable safe-DOM `Live vault watcher` section controller for
 * `Settings -> Vault & storage`.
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

    const scopeBadge = createBadge(documentObject, {
        attrs: { "data-settings-scope-badge": "vault_local" },
        className: "settings-scope-badge",
        label: "This vault (local)",
    });

    headerRow.append(heading, scopeBadge);
    section.appendChild(headerRow);

    const intro = documentObject.createElement("p");
    intro.className = "muted-note file-handling-intro";
    intro.textContent =
        "Automatically index and refresh open views when vault files change outside Stratomicon, such as during Git operations or external edits.";
    section.appendChild(intro);

    const toggleRow = documentObject.createElement("div");
    toggleRow.className = "settings-panel-row vault-watcher-settings-row";

    const toggle = createToggle(documentObject, {
        ariaLabel: "Watch active vault for external file changes",
        checked: true,
        className: "vault-watcher-settings-toggle-row",
        label: "Watch active vault for external file changes",
        onChange: (nextChecked) => {
            callbacks.onToggle?.(Boolean(nextChecked));
        },
    });
    toggle.button.setAttribute("data-action", "toggle-vault-watch-enabled");
    toggleRow.appendChild(toggle.root);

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

    const panel = createCard(documentObject, {
        children: [toggleRow, metaRow],
        className: "file-handling-panel vault-watcher-settings-panel",
        padding: "none",
    });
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
        toggle.setChecked(snapshot?.enabled !== false);
        toggle.setDisabled(Boolean(snapshot?.saving));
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
