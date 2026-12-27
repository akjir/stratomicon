// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM candidate list renderer for the floating Quick Switcher dialog.
 */

import { resolveEntityDirectiveBadge } from "./block_ui_helpers.js";

/**
 * Renders matching vault entities and files inside the Quick Switcher dialog.
 * @param {HTMLElement} container Quick switcher results container.
 * @param {Array<any>} candidates Filtered entity or vault file candidates.
 * @param {number} selectedIndex Highlighted candidate index.
 * @param {(candidate: any, openInNewWindow: boolean) => void} onSelect Selection callback.
 */
export function renderQuickSwitcherList(container, candidates, selectedIndex, onSelect) {
    const documentObject = container.ownerDocument;
    if (!Array.isArray(candidates) || candidates.length === 0) {
        const empty = documentObject.createElement("p");
        empty.className = "muted-note quick-switcher-empty";
        empty.textContent = "No matching files.";
        container.replaceChildren(empty);
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    candidates.forEach((candidate, index) => {
        const isVaultFile = candidate?.kind === "vault_file";
        const displayName = isVaultFile
            ? candidate.displayName || candidate.relativePath
            : candidate.displayName || candidate.titlePlain || candidate.entityId || candidate.id;
        const badgeText = isVaultFile
            ? candidate.badgeText
            : resolveEntityDirectiveBadge(candidate.directive);

        const button = documentObject.createElement("button");
        button.type = "button";
        button.className =
            index === selectedIndex
                ? "quick-switcher-item quick-switcher-item-active"
                : "quick-switcher-item";
        button.setAttribute("role", "option");
        button.setAttribute("aria-selected", String(index === selectedIndex));

        const topRow = documentObject.createElement("div");
        topRow.className = "quick-switcher-item-top";

        const titleSpan = documentObject.createElement("span");
        titleSpan.className = "quick-switcher-title";
        titleSpan.textContent = displayName;
        topRow.appendChild(titleSpan);

        if (badgeText !== null && badgeText !== undefined && badgeText !== "") {
            const badge = documentObject.createElement("span");
            badge.className = candidate.isInvalidNom
                ? "tree-ext-badge tree-error-badge"
                : isVaultFile
                  ? "tree-ext-badge"
                  : "tree-kind-badge";
            badge.textContent = badgeText;
            topRow.appendChild(badge);
        }
        button.appendChild(topRow);

        if (
            !isVaultFile &&
            typeof candidate.matchedAlias === "string" &&
            candidate.matchedAlias.length > 0
        ) {
            const aliasSpan = documentObject.createElement("span");
            aliasSpan.className = "quick-switcher-alias";
            aliasSpan.textContent = `aka ${candidate.matchedAlias}`;
            button.appendChild(aliasSpan);
        }

        const pathSpan = documentObject.createElement("span");
        pathSpan.className = "quick-switcher-path";
        pathSpan.textContent = candidate.relativePath ?? "";
        button.appendChild(pathSpan);

        button.addEventListener("click", (event) => {
            onSelect(candidate, Boolean(event.ctrlKey || event.metaKey));
        });
        fragment.appendChild(button);
    });
    container.replaceChildren(fragment);
}
