// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM `Image tag storage` settings section rendered inside `Settings -> File handling`
 * controlling the vault-synced `core.image_tag_storage` preference (`"sidecar"` default vs
 * `"embedded"` with automatic sidecar fallback for unsupported formats).
 */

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
 * `Settings -> File handling`.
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

    const scopeBadge = documentObject.createElement("span");
    scopeBadge.className = "settings-scope-badge";
    scopeBadge.setAttribute("data-settings-scope-badge", "vault_shared");
    scopeBadge.textContent = "Synced with vault";

    headerRow.append(heading, scopeBadge);
    section.appendChild(headerRow);

    const intro = documentObject.createElement("p");
    intro.className = "muted-note file-handling-intro";
    intro.textContent =
        "Choose where edited image and video tags are written. Stratomicon always reads both .xmp sidecars (Immich and digiKam compatible) and embedded XMP metadata, with sidecars taking precedence.";
    section.appendChild(intro);

    const panel = documentObject.createElement("div");
    panel.className = "file-handling-panel image-tag-storage-settings-panel";

    const row = documentObject.createElement("div");
    row.className = "thumbnail-settings-row image-tag-storage-settings-row";

    const label = documentObject.createElement("label");
    label.className = "thumbnail-settings-label";
    label.textContent = "Tag write location";
    label.setAttribute("for", "settings-image-tag-storage");

    const select = documentObject.createElement("select");
    select.id = "settings-image-tag-storage";
    select.className = "select-input";
    select.setAttribute("data-action", "select-image-tag-storage");
    select.setAttribute("aria-label", "Image tag write location");
    for (const option of IMAGE_TAG_STORAGE_MODES) {
        const optionElement = documentObject.createElement("option");
        optionElement.value = option.value;
        optionElement.textContent = option.label;
        select.appendChild(optionElement);
    }
    select.addEventListener("change", () => {
        const nextMode = select.value === "embedded" ? "embedded" : "sidecar";
        callbacks.onSelectMode?.(nextMode);
    });

    row.append(label, select);
    panel.appendChild(row);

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
    panel.appendChild(metaRow);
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
