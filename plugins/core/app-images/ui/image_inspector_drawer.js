// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM collapsible Right `Inspector` drawer renderer for Stratomicon's multi-window
 * `app-images:viewer` Tile Window, displaying file metadata, pixel dimensions, XMP storage source,
 * and an interactive hierarchical tag editor for vault images (read-only for system files).
 */

import {
    extractParentFolder,
    formatByteSize,
    formatDimensionsSummary,
    formatDuration,
    formatVideoDimensionsSummary,
    getImageFormatBadge,
    getMediaKind,
} from "./image_model.js";

const FORBIDDEN_TAG_CHARS_PATTERN =
    /[\s#,;\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const MAX_TAG_DEPTH = 32;
const MAX_TAG_LENGTH = 256;
const MAX_TAGS_PER_FILE = 128;
const UTF8_ENCODER = new TextEncoder();

/**
 * Normalizes and validates one user-entered hierarchical tag (`#Travel/Italy` -> `Travel/Italy`).
 * @param {unknown} rawTag Candidate tag string.
 * @returns {string | null}
 */
export function normalizeInspectorTagInput(rawTag) {
    if (typeof rawTag !== "string") {
        return null;
    }
    const trimmed = rawTag.trim().replace(/^#+/, "").replace(/\\/g, "/");
    if (trimmed.length === 0 || FORBIDDEN_TAG_CHARS_PATTERN.test(trimmed)) {
        return null;
    }
    if (UTF8_ENCODER.encode(trimmed).byteLength > MAX_TAG_LENGTH) {
        return null;
    }
    const segments = trimmed.split("/");
    if (segments.length === 0 || segments.length > MAX_TAG_DEPTH) {
        return null;
    }
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            return null;
        }
    }
    return segments.join("/");
}

/**
 * Renders the collapsible Right `Inspector` drawer for one `app-images:viewer` window.
 * @param {{
 *   allTagCounts?: ReadonlyArray<VaultTagCount>,
 *   container: HTMLElement,
 *   documentObject: Document,
 *   durationSeconds?: number,
 *   fileName: string,
 *   isLoadingTags?: boolean,
 *   isSavingTags?: boolean,
 *   isSystemFile: boolean,
 *   mimeType?: string,
 *   naturalHeight?: number,
 *   naturalWidth?: number,
 *   onChangeTags?: (nextTags: Array<string>) => void,
 *   pathLabel: string | null,
 *   sizeBytes?: number,
 *   tagDetail: VaultFileTagDetail | null,
 * }} options Inspector render arguments.
 */
export function renderImageInspectorDrawer(options) {
    const {
        container,
        documentObject,
        durationSeconds = 0,
        fileName,
        isLoadingTags = false,
        isSavingTags = false,
        isSystemFile,
        mimeType = "",
        naturalHeight = 0,
        naturalWidth = 0,
        onChangeTags,
        pathLabel,
        sizeBytes = 0,
        tagDetail,
    } = options;
    const allTagCounts = Array.isArray(options.allTagCounts) ? options.allTagCounts : [];

    const root = documentObject.createElement("div");
    root.className = "app-images-inspector-body";

    if (!pathLabel) {
        const empty = documentObject.createElement("p");
        empty.className = "app-images-inspector-empty";
        empty.textContent = "Open an image or video to inspect metadata and tags.";
        root.appendChild(empty);
        container.replaceChildren(root);
        return;
    }

    const mediaKind = getMediaKind(fileName || pathLabel, mimeType);
    const title = documentObject.createElement("div");
    title.className = "app-images-inspector-title";
    title.textContent = fileName || pathLabel;

    const metaList = documentObject.createElement("dl");
    metaList.className = "app-images-inspector-list";
    appendMetaRow(documentObject, metaList, "Path", pathLabel);
    if (!isSystemFile) {
        appendMetaRow(
            documentObject,
            metaList,
            "Folder",
            extractParentFolder(pathLabel) || "Vault root"
        );
    }
    const badge = getImageFormatBadge(fileName || pathLabel);
    appendMetaRow(
        documentObject,
        metaList,
        "Format",
        mimeType.length > 0 ? `${badge} (${mimeType})` : badge
    );
    if (sizeBytes > 0) {
        appendMetaRow(documentObject, metaList, "Size", formatByteSize(sizeBytes));
    }
    if (naturalWidth > 0 && naturalHeight > 0) {
        appendMetaRow(
            documentObject,
            metaList,
            "Dimensions",
            mediaKind === "video"
                ? formatVideoDimensionsSummary(naturalWidth, naturalHeight)
                : formatDimensionsSummary(naturalWidth, naturalHeight)
        );
    }
    const formattedDuration = mediaKind === "video" ? formatDuration(durationSeconds) : "";
    if (formattedDuration.length > 0) {
        appendMetaRow(documentObject, metaList, "Duration", formattedDuration);
    }

    root.append(title, metaList);

    if (isSystemFile) {
        const readonlyNote = documentObject.createElement("p");
        readonlyNote.className = "app-images-inspector-note";
        readonlyNote.setAttribute("data-system-file-readonly", "true");
        readonlyNote.textContent =
            mediaKind === "video"
                ? "External system file (read-only). Import this video into a vault to edit hierarchical XMP tags."
                : "External system file (read-only). Import this image into a vault to edit hierarchical XMP tags.";
        root.appendChild(readonlyNote);
        container.replaceChildren(root);
        return;
    }

    const tagsSection = documentObject.createElement("div");
    tagsSection.className = "app-images-inspector-section";
    tagsSection.setAttribute("data-section", "inspector-tags");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "app-images-inspector-tag-header";
    const heading = documentObject.createElement("div");
    heading.className = "app-images-inspector-heading";
    heading.textContent = "Tags";

    const sourceBadge = documentObject.createElement("span");
    sourceBadge.className = "app-images-inspector-source-badge";
    const source = tagDetail?.source ?? "none";
    sourceBadge.setAttribute("data-tag-source", source);
    sourceBadge.textContent = formatSourceLabel(source);
    if (typeof tagDetail?.sidecarPath === "string" && tagDetail.sidecarPath.length > 0) {
        sourceBadge.title = tagDetail.sidecarPath;
    }
    headerRow.append(heading, sourceBadge);
    tagsSection.appendChild(headerRow);

    if (typeof tagDetail?.sidecarPath === "string" && tagDetail.sidecarPath.length > 0) {
        const sidecarNote = documentObject.createElement("div");
        sidecarNote.className = "app-images-inspector-sidecar";
        sidecarNote.textContent = `Sidecar: ${tagDetail.sidecarPath}`;
        tagsSection.appendChild(sidecarNote);
    }

    const currentTags = Array.isArray(tagDetail?.tags) ? [...tagDetail.tags] : [];
    const currentKeys = new Set(currentTags.map((tag) => tag.toLowerCase()));
    const canEdit = typeof onChangeTags === "function";

    const chipList = documentObject.createElement("div");
    chipList.className = "app-images-inspector-chips";
    if (isLoadingTags && tagDetail === null) {
        const loading = documentObject.createElement("span");
        loading.className = "app-images-inspector-empty";
        loading.textContent = "Loading tags...";
        chipList.appendChild(loading);
    } else if (currentTags.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "app-images-inspector-empty";
        empty.textContent = "No tags yet.";
        chipList.appendChild(empty);
    } else {
        for (const tag of currentTags) {
            const targetKey = tag.toLowerCase();
            const chip = documentObject.createElement("span");
            chip.className = "app-images-inspector-chip";
            chip.setAttribute("data-tag", tag);

            const labelSpan = documentObject.createElement("span");
            labelSpan.className = "app-images-inspector-chip-label";
            labelSpan.textContent = `#${tag}`;
            chip.appendChild(labelSpan);

            if (canEdit) {
                const removeBtn = documentObject.createElement("button");
                removeBtn.type = "button";
                removeBtn.className = "app-images-inspector-chip-remove";
                removeBtn.disabled = isSavingTags;
                removeBtn.setAttribute("data-action", "remove-tag");
                removeBtn.setAttribute("data-tag", tag);
                removeBtn.setAttribute("aria-label", `Remove tag ${tag}`);
                removeBtn.textContent = "×";
                removeBtn.addEventListener("click", () => {
                    const next = currentTags.filter((item) => item.toLowerCase() !== targetKey);
                    onChangeTags(next);
                });
                chip.appendChild(removeBtn);
            }
            chipList.appendChild(chip);
        }
    }
    tagsSection.appendChild(chipList);

    if (canEdit) {
        tagsSection.appendChild(
            buildInspectorTagInput(documentObject, {
                allTagCounts,
                currentKeys,
                currentTags,
                disabled: isSavingTags || currentTags.length >= MAX_TAGS_PER_FILE,
                isSaving: isSavingTags,
                onChangeTags,
            })
        );
    }

    root.appendChild(tagsSection);
    container.replaceChildren(root);
}

/**
 * Appends one `<dt>` / `<dd>` metadata row inside the Inspector `<dl>`.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLDListElement} list Target definition list.
 * @param {string} label Field heading.
 * @param {string} value Field value.
 */
function appendMetaRow(documentObject, list, label, value) {
    const dt = documentObject.createElement("dt");
    dt.className = "app-images-inspector-key";
    dt.textContent = label;
    const dd = documentObject.createElement("dd");
    dd.className = "app-images-inspector-value";
    dd.textContent = value;
    list.append(dt, dd);
}

/**
 * Builds the autocomplete tag input widget for the Image viewer Inspector drawer.
 * @param {Document} documentObject DOM factory.
 * @param {{
 *   allTagCounts: ReadonlyArray<VaultTagCount>,
 *   currentKeys: Set<string>,
 *   currentTags: Array<string>,
 *   disabled: boolean,
 *   isSaving: boolean,
 *   onChangeTags: (nextTags: Array<string>) => void,
 * }} options Widget options.
 * @returns {HTMLDivElement}
 */
function buildInspectorTagInput(documentObject, options) {
    const wrapper = documentObject.createElement("div");
    wrapper.className = "app-images-inspector-input-wrap";

    const row = documentObject.createElement("div");
    row.className = "app-images-inspector-input-row";

    const input = documentObject.createElement("input");
    input.type = "text";
    input.className = "text-input app-images-inspector-input";
    input.placeholder = "Add #tag/subtag...";
    input.disabled = options.disabled;
    input.setAttribute("data-action", "inspector-tag-input");
    input.setAttribute("aria-label", "Add hierarchical media tag");
    input.setAttribute("autocomplete", "off");

    const addButton = documentObject.createElement("button");
    addButton.type = "button";
    addButton.className = "btn btn-xs";
    addButton.disabled = options.disabled;
    addButton.setAttribute("data-action", "inspector-add-tag");
    addButton.textContent = options.isSaving ? "Saving..." : "Add";

    const suggestions = documentObject.createElement("div");
    suggestions.className = "app-images-inspector-suggestions";
    suggestions.hidden = true;

    const errorNote = documentObject.createElement("div");
    errorNote.className = "app-images-inspector-error";
    errorNote.setAttribute("role", "alert");
    errorNote.hidden = true;

    const commitAddedTags = (addedTags) => {
        const next = [...options.currentTags];
        const seen = new Set(options.currentKeys);
        for (const tag of addedTags) {
            const key = tag.toLowerCase();
            if (!seen.has(key) && next.length < MAX_TAGS_PER_FILE) {
                seen.add(key);
                next.push(tag);
            }
        }
        if (next.length !== options.currentTags.length) {
            options.onChangeTags(next);
        }
    };

    const renderSuggestions = () => {
        const query = input.value.trim().replace(/^#+/, "").toLowerCase();
        if (options.disabled || query.length === 0) {
            suggestions.hidden = true;
            suggestions.replaceChildren();
            return;
        }
        const ranked = options.allTagCounts
            .filter((entry) => !options.currentKeys.has(entry.key) && entry.key.includes(query))
            .sort((left, right) => {
                const leftPrefix = left.key.startsWith(query) ? 0 : 1;
                const rightPrefix = right.key.startsWith(query) ? 0 : 1;
                if (leftPrefix !== rightPrefix) {
                    return leftPrefix - rightPrefix;
                }
                if (right.count !== left.count) {
                    return right.count - left.count;
                }
                return left.key.localeCompare(right.key);
            })
            .slice(0, 6);
        if (ranked.length === 0) {
            suggestions.hidden = true;
            suggestions.replaceChildren();
            return;
        }
        const fragment = documentObject.createDocumentFragment();
        for (const candidate of ranked) {
            const item = documentObject.createElement("button");
            item.type = "button";
            item.className = "app-images-inspector-suggestion";
            item.setAttribute("data-suggested-tag", candidate.tag);
            const nameSpan = documentObject.createElement("span");
            nameSpan.textContent = `#${candidate.tag}`;
            const countSpan = documentObject.createElement("span");
            countSpan.className = "app-images-inspector-suggestion-count";
            countSpan.textContent = String(candidate.count);
            item.append(nameSpan, countSpan);
            item.addEventListener("click", () => {
                input.value = "";
                suggestions.hidden = true;
                errorNote.hidden = true;
                commitAddedTags([candidate.tag]);
            });
            fragment.appendChild(item);
        }
        suggestions.replaceChildren(fragment);
        suggestions.hidden = false;
    };

    const submitRaw = () => {
        if (options.disabled) {
            return;
        }
        const tokens = input.value
            .split(/[\s,;]+/)
            .map((token) => token.trim())
            .filter((token) => token.length > 0);
        /** @type {Array<string>} */
        const valid = [];
        let sawInvalid = false;
        for (const token of tokens) {
            const normalized = normalizeInspectorTagInput(token);
            if (normalized === null) {
                sawInvalid = true;
            } else {
                valid.push(normalized);
            }
        }
        if (valid.length === 0 && sawInvalid) {
            errorNote.textContent =
                "Enter valid tags like #travel/italy (no spaces, max depth 32, max 256 bytes).";
            errorNote.hidden = false;
            return;
        }
        if (valid.length === 0) {
            return;
        }
        errorNote.hidden = true;
        input.value = "";
        suggestions.hidden = true;
        commitAddedTags(valid);
    };

    input.addEventListener("input", () => {
        errorNote.hidden = true;
        renderSuggestions();
    });
    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            submitRaw();
        } else if (event.key === "Escape") {
            suggestions.hidden = true;
        }
    });
    addButton.addEventListener("click", submitRaw);

    row.append(input, addButton);
    wrapper.append(row, suggestions, errorNote);
    return wrapper;
}

/**
 * Formats an on-disk image tag source discriminator into Sentence-case UI text.
 * @param {string} source Tag source (`"sidecar"`, `"embedded"`, or `"none"`).
 * @returns {string}
 */
function formatSourceLabel(source) {
    if (source === "sidecar") {
        return "XMP sidecar";
    }
    if (source === "embedded") {
        return "Embedded XMP";
    }
    return "No tags";
}
