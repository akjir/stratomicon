// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Persistent incremental collapsible Right `Inspector` drawer renderer for Stratomicon's
 * multi-window `app-media:viewer` Tile Window.
 *
 * Caches DOM handles per container keyed by active file path so live metadata updates (dimensions,
 * duration, bitrate, tag suggestions, saves) patch rows and chips incrementally via
 * `createKeyValueList` / `createChipList` without resetting or losing focus on the live tag input.
 */

import {
    extractParentFolder,
    formatBitrate,
    formatByteSize,
    formatDimensionsSummary,
    formatDuration,
    formatUtcTimestampMs,
    formatVideoDimensionsSummary,
    getMediaFormatBadge,
    getMediaKind,
} from "./media_model.js";
import { buildInspectorProbeMetadataRows } from "./media_playback_diagnostics.js";

const FORBIDDEN_TAG_CHARS_PATTERN =
    /[\s#,;\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const MAX_TAG_DEPTH = 32;
const MAX_TAG_LENGTH = 256;
const MAX_TAGS_PER_FILE = 128;
const UTF8_ENCODER = new TextEncoder();

/**
 * @typedef {{
 *   actionsRow: HTMLDivElement,
 *   activePathKey: string | null,
 *   addButton: HTMLButtonElement,
 *   allTagCounts: ReadonlyArray<VaultTagCount>,
 *   chipListHandle: UiChipListHandle | null,
 *   chipsContainer: HTMLElement,
 *   copyBlockBtn: HTMLButtonElement,
 *   copyPathBtn: HTMLButtonElement,
 *   currentKeys: Set<string>,
 *   currentTags: Array<string>,
 *   emptyWrap: HTMLDivElement,
 *   errorNote: HTMLDivElement,
 *   input: HTMLInputElement,
 *   inputDisabled: boolean,
 *   inputWrap: HTMLDivElement,
 *   kvListHandle: UiKeyValueListHandle | null,
 *   metaFallbackList: HTMLDListElement | null,
 *   onChangeTags: ((nextTags: Array<string>) => void) | null,
 *   onCopyNomBlock: (() => void) | null,
 *   onCopyPath: (() => void) | null,
 *   onOpenExternally: (() => void) | null,
 *   onRevealInExplorer: (() => void) | null,
 *   openExternalBtn: HTMLButtonElement,
 *   readonlyNote: HTMLParagraphElement,
 *   revealBtn: HTMLButtonElement,
 *   root: HTMLDivElement,
 *   sidecarNote: HTMLDivElement,
 *   sourceBadge: HTMLElement,
 *   suggestions: HTMLDivElement,
 *   tagsSection: HTMLDivElement,
 *   titleNode: HTMLDivElement,
 * }} InspectorDrawerHandle
 */

/** @type {WeakMap<HTMLElement, InspectorDrawerHandle>} */
const INSPECTOR_HANDLES = new WeakMap();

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
 * Mounts or incrementally updates the collapsible Right `Inspector` drawer for one `app-media:viewer`
 * window while keeping the live tag `<input>` mounted and focused across asynchronous refreshes.
 * @param {{
 *   allTagCounts?: ReadonlyArray<VaultTagCount>,
 *   animated?: boolean,
 *   container: HTMLElement,
 *   documentObject: Document,
 *   durationSeconds?: number,
 *   fileName: string,
 *   isLoadingTags?: boolean,
 *   isSavingTags?: boolean,
 *   isSystemFile: boolean,
 *   mimeType?: string,
 *   modifiedAtMs?: number | null,
 *   naturalHeight?: number,
 *   naturalWidth?: number,
 *   onChangeTags?: (nextTags: Array<string>) => void,
 *   onCopyNomBlock?: () => void,
 *   onCopyPath?: () => void,
 *   onOpenExternally?: () => void,
 *   onRevealInExplorer?: () => void,
 *   pathLabel: string | null,
 *   probeState?: import("./media_playback_diagnostics.js").MediaProbeDiagnosticState | null,
 *   sizeBytes?: number,
 *   tagDetail: VaultFileTagDetail | null,
 *   ui?: Readonly<StratomiconUiApi> | null,
 * }} options Inspector render arguments.
 */
export function renderMediaInspectorDrawer(options) {
    const {
        animated = false,
        container,
        documentObject,
        durationSeconds = 0,
        fileName,
        isLoadingTags = false,
        isSavingTags = false,
        isSystemFile,
        mimeType = "",
        modifiedAtMs = null,
        naturalHeight = 0,
        naturalWidth = 0,
        onChangeTags,
        onCopyNomBlock,
        onCopyPath,
        onOpenExternally,
        onRevealInExplorer,
        pathLabel,
        probeState = null,
        sizeBytes = 0,
        tagDetail,
        ui = null,
    } = options;
    const allTagCounts = Array.isArray(options.allTagCounts) ? options.allTagCounts : [];

    let handle = INSPECTOR_HANDLES.get(container) ?? null;
    if (handle === null || !container.contains?.(handle.root)) {
        handle = mountInspectorShell(container, documentObject, ui);
        INSPECTOR_HANDLES.set(container, handle);
    }

    handle.allTagCounts = allTagCounts;
    handle.onChangeTags = typeof onChangeTags === "function" ? onChangeTags : null;
    handle.onCopyNomBlock = typeof onCopyNomBlock === "function" ? onCopyNomBlock : null;
    handle.onCopyPath = typeof onCopyPath === "function" ? onCopyPath : null;
    handle.onOpenExternally = typeof onOpenExternally === "function" ? onOpenExternally : null;
    handle.onRevealInExplorer = typeof onRevealInExplorer === "function" ? onRevealInExplorer : null;

    if (!pathLabel) {
        handle.activePathKey = null;
        handle.emptyWrap.hidden = false;
        handle.titleNode.hidden = true;
        if (handle.kvListHandle) {
            handle.kvListHandle.root.hidden = true;
        } else if (handle.metaFallbackList) {
            handle.metaFallbackList.hidden = true;
        }
        handle.actionsRow.hidden = true;
        handle.readonlyNote.hidden = true;
        handle.tagsSection.remove?.();
        return;
    }

    const nextPathKey = `${isSystemFile ? "sys" : "vault"}:${pathLabel}`;
    const pathChanged = handle.activePathKey !== nextPathKey;
    handle.activePathKey = nextPathKey;

    handle.emptyWrap.hidden = true;
    handle.titleNode.hidden = false;
    handle.titleNode.textContent = fileName || pathLabel;

    const mediaKind = getMediaKind(fileName || pathLabel, mimeType);
    const metaItems = buildMetadataItems({
        animated: Boolean(animated || probeState?.report?.image?.animated),
        durationSeconds,
        fileName,
        isSystemFile,
        mediaKind,
        mimeType,
        modifiedAtMs,
        naturalHeight,
        naturalWidth,
        pathLabel,
        probeState,
        sizeBytes,
    });
    if (handle.kvListHandle) {
        handle.kvListHandle.root.hidden = false;
        handle.kvListHandle.setItems(metaItems);
    } else if (handle.metaFallbackList) {
        handle.metaFallbackList.hidden = false;
        renderFallbackMetaList(documentObject, handle.metaFallbackList, metaItems);
    }

    const hasAnyAction =
        handle.onCopyPath !== null ||
        (!isSystemFile &&
            (handle.onCopyNomBlock !== null ||
                handle.onOpenExternally !== null ||
                handle.onRevealInExplorer !== null));
    handle.actionsRow.hidden = !hasAnyAction;
    handle.copyPathBtn.hidden = handle.onCopyPath === null;
    handle.copyBlockBtn.hidden = isSystemFile || handle.onCopyNomBlock === null;
    handle.openExternalBtn.hidden = isSystemFile || handle.onOpenExternally === null;
    handle.revealBtn.hidden = isSystemFile || handle.onRevealInExplorer === null;

    if (isSystemFile) {
        handle.readonlyNote.hidden = false;
        handle.readonlyNote.textContent =
            mediaKind === "audio"
                ? "External system file (read-only). Import this audio file into a vault to edit hierarchical XMP tags."
                : mediaKind === "video"
                  ? "External system file (read-only). Import this video into a vault to edit hierarchical XMP tags."
                  : "External system file (read-only). Import this image into a vault to edit hierarchical XMP tags.";
        handle.tagsSection.remove?.();
        if (pathChanged) {
            handle.input.value = "";
            handle.suggestions.hidden = true;
            handle.errorNote.hidden = true;
        }
        return;
    }

    handle.readonlyNote.hidden = true;
    handle.tagsSection.hidden = false;
    if (handle.tagsSection.parentNode !== handle.root) {
        handle.root.appendChild(handle.tagsSection);
    }

    const source = tagDetail?.source ?? "none";
    handle.sourceBadge.setAttribute("data-tag-source", source);
    handle.sourceBadge.textContent = formatSourceLabel(source);
    if (typeof tagDetail?.sidecarPath === "string" && tagDetail.sidecarPath.length > 0) {
        handle.sourceBadge.title = tagDetail.sidecarPath;
        handle.sidecarNote.textContent = `Sidecar: ${tagDetail.sidecarPath}`;
        handle.sidecarNote.hidden = false;
    } else {
        handle.sourceBadge.title = "";
        handle.sidecarNote.textContent = "";
        handle.sidecarNote.hidden = true;
    }

    const currentTags = Array.isArray(tagDetail?.tags) ? [...tagDetail.tags] : [];
    const currentKeys = new Set(currentTags.map((tag) => tag.toLowerCase()));
    handle.currentTags = currentTags;
    handle.currentKeys = currentKeys;
    const canEdit = handle.onChangeTags !== null;

    renderInspectorChips(documentObject, handle, {
        canEdit,
        currentTags,
        isLoadingTags,
        isSavingTags,
        tagDetail,
    });

    handle.inputWrap.hidden = !canEdit;
    const inputDisabled = !canEdit || isSavingTags || currentTags.length >= MAX_TAGS_PER_FILE;
    handle.inputDisabled = inputDisabled;
    handle.input.disabled = inputDisabled;
    handle.addButton.disabled = inputDisabled;
    handle.addButton.textContent = isSavingTags ? "Saving..." : "Add";

    if (pathChanged) {
        handle.input.value = "";
        handle.suggestions.hidden = true;
        handle.suggestions.replaceChildren();
        handle.errorNote.hidden = true;
    } else if (!handle.suggestions.hidden && handle.input.value.trim().length > 0) {
        renderInspectorSuggestions(documentObject, handle);
    }
}

/**
 * Builds structured metadata rows for the Inspector `KeyValueList`.
 * @param {Record<string, any>} info Active file metadata snapshot.
 * @returns {Array<UiKeyValueItem>}
 */
function buildMetadataItems(info) {
    /** @type {Array<UiKeyValueItem>} */
    const items = [{ label: "Path", mono: true, value: info.pathLabel }];
    if (!info.isSystemFile) {
        items.push({
            label: "Folder",
            mono: true,
            value: extractParentFolder(info.pathLabel) || "Vault root",
        });
    }
    const badge = getMediaFormatBadge(info.fileName || info.pathLabel);
    items.push({
        label: "Format",
        mono: true,
        value: info.mimeType.length > 0 ? `${badge} (${info.mimeType})` : badge,
    });
    if (info.sizeBytes > 0) {
        items.push({ label: "Size", mono: true, tabular: true, value: formatByteSize(info.sizeBytes) });
    }
    const probeReport = info.probeState?.report ?? null;
    const effectiveWidth =
        info.naturalWidth > 0
            ? info.naturalWidth
            : (probeReport?.image?.width ?? probeReport?.videoTracks?.[0]?.width ?? 0);
    const effectiveHeight =
        info.naturalHeight > 0
            ? info.naturalHeight
            : (probeReport?.image?.height ?? probeReport?.videoTracks?.[0]?.height ?? 0);
    if (effectiveWidth > 0 && effectiveHeight > 0) {
        items.push({
            label: "Dimensions",
            mono: true,
            tabular: true,
            value:
                info.mediaKind === "video"
                    ? formatVideoDimensionsSummary(effectiveWidth, effectiveHeight)
                    : formatDimensionsSummary(effectiveWidth, effectiveHeight),
        });
    }
    if (info.animated) {
        items.push({ label: "Animated", tone: "accent", value: "Yes" });
    }
    const isTimedMedia = info.mediaKind === "video" || info.mediaKind === "audio";
    const effectiveDurationSeconds =
        info.durationSeconds > 0
            ? info.durationSeconds
            : typeof probeReport?.durationMs === "number" && probeReport.durationMs > 0
              ? probeReport.durationMs / 1000
              : 0;
    const formattedDuration = isTimedMedia ? formatDuration(effectiveDurationSeconds) : "";
    if (formattedDuration.length > 0) {
        items.push({ label: "Duration", mono: true, tabular: true, value: formattedDuration });
    }
    const bitrate = isTimedMedia
        ? formatBitrate(info.sizeBytes, effectiveDurationSeconds) ||
          (typeof probeReport?.bitrateKbps === "number" && probeReport.bitrateKbps > 0
              ? `${probeReport.bitrateKbps} kbps`
              : "")
        : "";
    if (bitrate.length > 0) {
        items.push({ label: "Bitrate", mono: true, tabular: true, value: bitrate });
    }
    for (const probeRow of buildInspectorProbeMetadataRows(info.probeState, info.mediaKind)) {
        items.push(probeRow);
    }
    const modifiedText = formatUtcTimestampMs(info.modifiedAtMs);
    if (modifiedText.length > 0) {
        items.push({ label: "Modified", mono: true, tabular: true, value: modifiedText });
    }
    return items;
}

/**
 * Formats an on-disk media tag source discriminator into Sentence-case UI text.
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

/**
 * Creates a compact action button via `context.ui.components.createButton` or fallback.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @param {string} label Visible label.
 * @param {string} action `data-action` identifier.
 * @param {() => void} onClick Click handler.
 * @returns {HTMLButtonElement}
 */
function makeQuickActionButton(documentObject, ui, label, action, onClick) {
    if (typeof ui?.components?.createButton === "function") {
        return ui.components.createButton(documentObject, {
            attrs: { "data-action": action },
            label,
            onClick,
            size: "xs",
            variant: "default",
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "btn btn-xs";
    button.setAttribute("data-action", action);
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
}

/**
 * Mounts the persistent Inspector drawer DOM once per drawer container.
 * @param {HTMLElement} container Drawer host container.
 * @param {Document} documentObject DOM factory.
 * @param {Readonly<StratomiconUiApi> | null} ui Optional host UI kit.
 * @returns {InspectorDrawerHandle}
 */
function mountInspectorShell(container, documentObject, ui) {
    const root = documentObject.createElement("div");
    root.className = "app-media-inspector-body";

    const emptyWrap = documentObject.createElement("div");
    emptyWrap.className = "app-media-inspector-empty-wrap";
    if (typeof ui?.components?.createEmptyState === "function") {
        emptyWrap.appendChild(
            ui.components.createEmptyState(documentObject, {
                compact: true,
                description: "Open an image, video, or audio file to inspect metadata and tags.",
                title: "No media selected",
            })
        );
    } else {
        const empty = documentObject.createElement("p");
        empty.className = "app-media-inspector-empty";
        empty.textContent = "Open an image, video, or audio file to inspect metadata and tags.";
        emptyWrap.appendChild(empty);
    }
    emptyWrap.hidden = true;

    const titleNode = documentObject.createElement("div");
    titleNode.className = "app-media-inspector-title";

    const kvListHandle =
        typeof ui?.components?.createKeyValueList === "function"
            ? ui.components.createKeyValueList(documentObject, {
                  className: "app-media-inspector-kv",
                  compact: true,
                  items: [],
              })
            : null;
    const metaFallbackList =
        kvListHandle === null ? documentObject.createElement("dl") : null;
    if (metaFallbackList !== null) {
        metaFallbackList.className = "app-media-inspector-list";
    }

    const actionsRow = documentObject.createElement("div");
    actionsRow.className = "app-media-inspector-actions";
    actionsRow.hidden = true;

    const readonlyNote = documentObject.createElement("p");
    readonlyNote.className = "app-media-inspector-note";
    readonlyNote.setAttribute("data-system-file-readonly", "true");
    readonlyNote.hidden = true;

    const tagsSection = documentObject.createElement("div");
    tagsSection.className = "app-media-inspector-section";
    tagsSection.setAttribute("data-section", "inspector-tags");

    const headerRow = documentObject.createElement("div");
    headerRow.className = "app-media-inspector-tag-header";
    const heading = documentObject.createElement("div");
    heading.className = "app-media-inspector-heading";
    heading.textContent = "Tags";
    const sourceBadge =
        typeof ui?.components?.createBadge === "function"
            ? ui.components.createBadge(documentObject, {
                  className: "app-media-inspector-source-badge",
                  label: "No tags",
                  tone: "neutral",
              })
            : documentObject.createElement("span");
    if (typeof ui?.components?.createBadge !== "function") {
        sourceBadge.className = "app-media-inspector-source-badge";
        sourceBadge.textContent = "No tags";
    }
    headerRow.append(heading, sourceBadge);

    const sidecarNote = documentObject.createElement("div");
    sidecarNote.className = "app-media-inspector-sidecar";
    sidecarNote.hidden = true;

    /** @type {InspectorDrawerHandle} */
    let handle;

    const chipListHandle =
        typeof ui?.components?.createChipList === "function"
            ? ui.components.createChipList(documentObject, {
                  ariaLabel: "Media tags",
                  className: "app-media-inspector-chips",
                  emptyLabel: "No tags yet.",
                  items: [],
                  onRemove: (tagId) => {
                      if (!handle || handle.inputDisabled || handle.onChangeTags === null) {
                          return;
                      }
                      const targetKey = tagId.toLowerCase();
                      const next = handle.currentTags.filter(
                          (item) => item.toLowerCase() !== targetKey
                      );
                      handle.onChangeTags(next);
                  },
              })
            : null;
    const chipsContainer = chipListHandle ? chipListHandle.root : documentObject.createElement("div");
    if (!chipListHandle) {
        chipsContainer.className = "app-media-inspector-chips";
    }

    const inputWrap = documentObject.createElement("div");
    inputWrap.className = "app-media-inspector-input-wrap";
    const inputRow = documentObject.createElement("div");
    inputRow.className = "app-media-inspector-input-row";

    const input =
        typeof ui?.components?.createInput === "function"
            ? ui.components.createInput(documentObject, {
                  ariaLabel: "Add hierarchical media tag",
                  attrs: { autocomplete: "off", "data-action": "inspector-tag-input" },
                  className: "text-input app-media-inspector-input",
                  placeholder: "Add #tag/subtag...",
                  size: "sm",
                  type: "text",
              })
            : documentObject.createElement("input");
    if (typeof ui?.components?.createInput !== "function") {
        input.type = "text";
        input.className = "text-input app-media-inspector-input";
        input.placeholder = "Add #tag/subtag...";
        input.setAttribute("data-action", "inspector-tag-input");
        input.setAttribute("aria-label", "Add hierarchical media tag");
        input.setAttribute("autocomplete", "off");
    }

    const addButton = makeQuickActionButton(
        documentObject,
        ui,
        "Add",
        "inspector-add-tag",
        () => submitInspectorInput(documentObject, handle)
    );

    const suggestions = documentObject.createElement("div");
    suggestions.className = "app-media-inspector-suggestions";
    suggestions.hidden = true;

    const errorNote = documentObject.createElement("div");
    errorNote.className = "app-media-inspector-error";
    errorNote.setAttribute("role", "alert");
    errorNote.hidden = true;

    inputRow.append(input, addButton);
    inputWrap.append(inputRow, suggestions, errorNote);
    tagsSection.append(headerRow, sidecarNote, chipsContainer, inputWrap);

    const copyPathBtn = makeQuickActionButton(
        documentObject,
        ui,
        "Copy path",
        "inspector-copy-path",
        () => handle.onCopyPath?.()
    );
    const copyBlockBtn = makeQuickActionButton(
        documentObject,
        ui,
        "Copy .nom block",
        "inspector-copy-nom-block",
        () => handle.onCopyNomBlock?.()
    );
    const openExternalBtn = makeQuickActionButton(
        documentObject,
        ui,
        "Open externally",
        "inspector-open-external",
        () => handle.onOpenExternally?.()
    );
    const revealBtn = makeQuickActionButton(
        documentObject,
        ui,
        "Reveal",
        "inspector-reveal",
        () => handle.onRevealInExplorer?.()
    );
    actionsRow.append(copyPathBtn, copyBlockBtn, openExternalBtn, revealBtn);

    root.append(
        emptyWrap,
        titleNode,
        kvListHandle ? kvListHandle.root : /** @type {HTMLElement} */ (metaFallbackList),
        actionsRow,
        readonlyNote,
        tagsSection
    );
    container.replaceChildren(root);

    handle = {
        actionsRow,
        activePathKey: null,
        addButton,
        allTagCounts: [],
        chipListHandle,
        chipsContainer,
        copyBlockBtn,
        copyPathBtn,
        currentKeys: new Set(),
        currentTags: [],
        emptyWrap,
        errorNote,
        input,
        inputDisabled: false,
        inputWrap,
        kvListHandle,
        metaFallbackList,
        onChangeTags: null,
        onCopyNomBlock: null,
        onCopyPath: null,
        onOpenExternally: null,
        onRevealInExplorer: null,
        openExternalBtn,
        readonlyNote,
        revealBtn,
        root,
        sidecarNote,
        sourceBadge,
        suggestions,
        tagsSection,
        titleNode,
    };

    input.addEventListener("input", () => {
        handle.errorNote.hidden = true;
        renderInspectorSuggestions(documentObject, handle);
    });
    input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            submitInspectorInput(documentObject, handle);
        } else if (event.key === "Escape") {
            handle.suggestions.hidden = true;
        }
    });

    return handle;
}

/**
 * Commits added hierarchical tags without duplicates.
 * @param {InspectorDrawerHandle} handle Persistent drawer handle.
 * @param {Array<string>} addedTags Normalized valid tags to append.
 */
function commitInspectorTags(handle, addedTags) {
    if (handle.onChangeTags === null) {
        return;
    }
    const next = [...handle.currentTags];
    const seen = new Set(handle.currentKeys);
    for (const tag of addedTags) {
        const key = tag.toLowerCase();
        if (!seen.has(key) && next.length < MAX_TAGS_PER_FILE) {
            seen.add(key);
            next.push(tag);
        }
    }
    if (next.length !== handle.currentTags.length) {
        handle.onChangeTags(next);
    }
}

/**
 * Renders metadata rows into the fallback `<dl>` when `context.ui.components` is omitted.
 * @param {Document} documentObject DOM factory.
 * @param {HTMLDListElement} list Target `<dl>`.
 * @param {ReadonlyArray<UiKeyValueItem>} items Metadata rows.
 */
function renderFallbackMetaList(documentObject, list, items) {
    const fragment = documentObject.createDocumentFragment();
    for (const item of items) {
        const dt = documentObject.createElement("dt");
        dt.className = "app-media-inspector-key";
        dt.textContent = item.label;
        const dd = documentObject.createElement("dd");
        dd.className = "app-media-inspector-value";
        if (typeof item.tone === "string" && item.tone.length > 0) {
            dd.setAttribute("data-tone", item.tone);
        }
        dd.textContent = String(item.value ?? "");
        fragment.append(dt, dd);
    }
    list.replaceChildren(fragment);
}

/**
 * Incrementally patches Inspector tag chips (preserving `.app-media-inspector-chip` semantics).
 * @param {Document} documentObject DOM factory.
 * @param {InspectorDrawerHandle} handle Persistent drawer handle.
 * @param {{
 *   canEdit: boolean,
 *   currentTags: Array<string>,
 *   isLoadingTags: boolean,
 *   isSavingTags: boolean,
 *   tagDetail: VaultFileTagDetail | null,
 * }} state Current tag state.
 */
function renderInspectorChips(documentObject, handle, state) {
    if (handle.chipListHandle !== null) {
        if (state.isLoadingTags && state.tagDetail === null) {
            handle.chipListHandle.setItems([]);
            const loading = documentObject.createElement("span");
            loading.className = "app-media-inspector-empty";
            loading.textContent = "Loading tags...";
            handle.chipsContainer.replaceChildren(loading);
            return;
        }
        handle.chipListHandle.setItems(
            state.currentTags.map((tag) => ({
                id: tag,
                label: `#${tag}`,
                removable: state.canEdit && !state.isSavingTags,
                removeLabel: `Remove tag ${tag}`,
                tone: "neutral",
            }))
        );
        for (const chipEl of handle.chipsContainer.querySelectorAll?.("[data-chip-id]") ?? []) {
            chipEl.classList?.add("app-media-inspector-chip");
            const tag = chipEl.getAttribute?.("data-chip-id") ?? "";
            chipEl.setAttribute?.("data-tag", tag);
        }
        return;
    }

    const fragment = documentObject.createDocumentFragment();
    if (state.isLoadingTags && state.tagDetail === null) {
        const loading = documentObject.createElement("span");
        loading.className = "app-media-inspector-empty";
        loading.textContent = "Loading tags...";
        fragment.appendChild(loading);
    } else if (state.currentTags.length === 0) {
        const empty = documentObject.createElement("span");
        empty.className = "app-media-inspector-empty";
        empty.textContent = "No tags yet.";
        fragment.appendChild(empty);
    } else {
        for (const tag of state.currentTags) {
            const targetKey = tag.toLowerCase();
            const chip = documentObject.createElement("span");
            chip.className = "app-media-inspector-chip";
            chip.setAttribute("data-tag", tag);

            const labelSpan = documentObject.createElement("span");
            labelSpan.className = "app-media-inspector-chip-label";
            labelSpan.textContent = `#${tag}`;
            chip.appendChild(labelSpan);

            if (state.canEdit) {
                const removeBtn = documentObject.createElement("button");
                removeBtn.type = "button";
                removeBtn.className = "app-media-inspector-chip-remove";
                removeBtn.disabled = state.isSavingTags;
                removeBtn.setAttribute("data-action", "remove-tag");
                removeBtn.setAttribute("data-tag", tag);
                removeBtn.setAttribute("aria-label", `Remove tag ${tag}`);
                removeBtn.textContent = "×";
                removeBtn.addEventListener("click", () => {
                    const next = handle.currentTags.filter(
                        (item) => item.toLowerCase() !== targetKey
                    );
                    handle.onChangeTags?.(next);
                });
                chip.appendChild(removeBtn);
            }
            fragment.appendChild(chip);
        }
    }
    handle.chipsContainer.replaceChildren(fragment);
}

/**
 * Renders live tag autocomplete suggestions for `handle.input`.
 * @param {Document} documentObject DOM factory.
 * @param {InspectorDrawerHandle} handle Persistent drawer handle.
 */
function renderInspectorSuggestions(documentObject, handle) {
    const query = handle.input.value.trim().replace(/^#+/, "").toLowerCase();
    if (handle.inputDisabled || query.length === 0) {
        handle.suggestions.hidden = true;
        handle.suggestions.replaceChildren();
        return;
    }
    const ranked = handle.allTagCounts
        .filter((entry) => !handle.currentKeys.has(entry.key) && entry.key.includes(query))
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
        handle.suggestions.hidden = true;
        handle.suggestions.replaceChildren();
        return;
    }
    const fragment = documentObject.createDocumentFragment();
    for (const candidate of ranked) {
        const item = documentObject.createElement("button");
        item.type = "button";
        item.className = "app-media-inspector-suggestion";
        item.setAttribute("data-suggested-tag", candidate.tag);
        const nameSpan = documentObject.createElement("span");
        nameSpan.textContent = `#${candidate.tag}`;
        const countSpan = documentObject.createElement("span");
        countSpan.className = "app-media-inspector-suggestion-count";
        countSpan.textContent = String(candidate.count);
        item.append(nameSpan, countSpan);
        item.addEventListener("click", () => {
            handle.input.value = "";
            handle.suggestions.hidden = true;
            handle.errorNote.hidden = true;
            commitInspectorTags(handle, [candidate.tag]);
        });
        fragment.appendChild(item);
    }
    handle.suggestions.replaceChildren(fragment);
    handle.suggestions.hidden = false;
}

/**
 * Validates and commits tags entered into `handle.input`.
 * @param {Document} _documentObject Unused document parameter for symmetry.
 * @param {InspectorDrawerHandle} handle Persistent drawer handle.
 */
function submitInspectorInput(_documentObject, handle) {
    if (handle.inputDisabled) {
        return;
    }
    const tokens = handle.input.value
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
        handle.errorNote.textContent =
            "Enter valid tags like #travel/italy (no spaces, max depth 32, max 256 bytes).";
        handle.errorNote.hidden = false;
        return;
    }
    if (valid.length === 0) {
        return;
    }
    handle.errorNote.hidden = true;
    handle.input.value = "";
    handle.suggestions.hidden = true;
    commitInspectorTags(handle, valid);
}
