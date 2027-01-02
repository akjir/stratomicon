// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Image tag storage` settings section rendered inside `Settings -> Vault & storage`
 * controlling the vault-synced `core.image_tag_storage` preference (`"sidecar"` default vs
 * `"embedded"` with automatic sidecar fallback for unsupported formats).
 */

import { createBadge, createCard, createSelect } from "../stratomicon-ui/components.js";

const IMAGE_TAG_STORAGE_MODES = Object.freeze([
    {
        label: "XMP sidecar (recommended)",
        value: "sidecar",
    },
    {
        label: "Embedded XMP (with sidecar fallback)",
        value: "embedded",
    },
]);

/**
 * Creates a reusable safe-DOM `Image tag storage` section controller for
 * `Settings -> Vault & storage`.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   onSelectMode?: (mode: "sidecar" | "embedded") => void,
 * }} callbacks Action callbacks.
 * @returns {{
 *   element: HTMLElement,
 *   sync: (snapshot: {
 *     errorMessage?: string | null,
 *     hasActiveVault?: boolean,
 *     mode?: string | null,
 *     saving?: boolean,
 *   }) => void,
 * }}
 */
export function createImageTagStorageSettingsSection(documentObject, callbacks) {
    const section = documentObject.createElement("section");
    section.className = "file-handling-section image-tag-storage-settings-section";
    section.setAttribute("data-section", "image-tag-storage");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "settings-label-row";

    const heading = documentObject.createElement("h4");
    heading.className = "file-handling-section-title";
    heading.textContent = "Image tag storage";

    const scopeBadge = createBadge(documentObject, {
        attrs: { "data-settings-scope-badge": "vault_shared" },
        className: "settings-scope-badge",
        label: "Synced with vault",
        tone: "accent",
    });

    headerRow.append(heading, scopeBadge);
    section.appendChild(headerRow);

    const intro = documentObject.createElement("p");
    intro.className = "muted-note file-handling-intro";
    intro.textContent =
        "Choose where edited image and video tags are written. Stratomicon always reads both .xmp sidecars (Immich and digiKam compatible) and embedded XMP metadata, with sidecars taking precedence.";
    section.appendChild(intro);

    const row = documentObject.createElement("div");
    row.className = "settings-panel-row image-tag-storage-settings-row";

    const label = documentObject.createElement("label");
    label.className = "image-tag-storage-label";
    label.textContent = "Tag write location";
    label.setAttribute("for", "settings-image-tag-storage");

    const select = createSelect(documentObject, {
        ariaLabel: "Image tag write location",
        attrs: {
            "data-action": "select-image-tag-storage",
            id: "settings-image-tag-storage",
        },
        className: "select-input image-tag-storage-select",
        onChange: (value) => {
            const nextMode = value === "embedded" ? "embedded" : "sidecar";
            callbacks.onSelectMode?.(nextMode);
        },
        options: IMAGE_TAG_STORAGE_MODES,
        value: "sidecar",
    });
    select.id = "settings-image-tag-storage";

    row.append(label, select);

    const metaRow = documentObject.createElement("div");
    metaRow.className = "vault-watcher-settings-meta";

    const scopeNote = documentObject.createElement("span");
    scopeNote.className = "muted-note image-tag-storage-settings-scope";
    scopeNote.textContent =
        "Writes Immich-compatible <file>.xmp sidecars without modifying original image or video binaries.";

    const errorNote = documentObject.createElement("span");
    errorNote.className = "muted-note image-tag-storage-settings-error";
    errorNote.setAttribute("role", "alert");
    errorNote.hidden = true;

    metaRow.append(scopeNote, errorNote);

    const panel = createCard(documentObject, {
        children: [row, metaRow],
        className: "file-handling-panel image-tag-storage-settings-panel",
        padding: "none",
    });
    section.appendChild(panel);

    /**
     * Synchronizes effective `core.image_tag_storage` mode, vault availability, and error state.
     * @param {{
     *   errorMessage?: string | null,
     *   hasActiveVault?: boolean,
     *   mode?: string | null,
     *   saving?: boolean,
     * }} snapshot Current section state.
     */
    const sync = (snapshot) => {
        const mode = normalizeImageTagStorageMode(snapshot?.mode);
        const hasActiveVault = Boolean(snapshot?.hasActiveVault);
        select.value = mode;
        select.disabled = !hasActiveVault || Boolean(snapshot?.saving);
        if (!hasActiveVault) {
            scopeNote.textContent =
                "Open a vault to configure how image and video tags are written for that vault.";
        } else if (mode === "embedded") {
            scopeNote.textContent =
                "Losslessly embeds XMP into JPEG, PNG, WebP, and SVG without re-encoding pixels; falls back to .xmp sidecar for BMP, ICO, AVIF, GIF, and videos.";
        } else {
            scopeNote.textContent =
                "Writes Immich-compatible <file>.xmp sidecars without modifying original image or video binaries.";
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
 * Normalizes a raw `core.image_tag_storage` setting value to `"sidecar"` or `"embedded"`.
 * @param {unknown} rawMode Candidate mode string.
 * @returns {"sidecar" | "embedded"}
 */
export function normalizeImageTagStorageMode(rawMode) {
    return typeof rawMode === "string" && rawMode.trim().toLowerCase() === "embedded"
        ? "embedded"
        : "sidecar";
}
