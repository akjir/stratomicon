// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Epoch-guarded binary media import (images + videos, browser FileList/paste/drop and desktop
 * Tauri native streaming picker/drop), multi-select clipboard operations, and validated single &
 * batch CRUD prompt actions with diagnostic logging for Stratomicon's `app-gallery` plugin.
 */

import {
    MAX_VAULT_BINARY_BYTES,
    MEDIA_EXTENSIONS,
    VIDEO_EXTENSIONS,
    buildPastedImageFileName,
    buildUniqueImportTargetPath,
    encodeUint8ArrayToBase64,
    extractFileName,
    extractLowercaseExtension,
    extractParentFolder,
    formatByteSize,
    isMediaRelativePath,
    isValidPathSegment,
    normalizeImportFolder,
    resolveSupportedMediaExtension,
    splitStemExtension,
} from "./gallery_model.js";

const ACTIVE_MUTATION_PANES = new WeakSet();
const ASCII_UPPERCASE_PATTERN = /[A-Z]/g;
const DUPLICATE_SLASH_PATTERN = /\/{2,}/g;
const LEADING_OR_TRAILING_SLASH_PATTERN = /^\/+|\/+$/g;
const TRAILING_SLASH_PATTERN = /\/+$/;
const WINDOWS_OS_PATH_PATTERN = /^(?:[A-Za-z]:(?:\/|$)|\/\/[^/])/;
const WINDOWS_VERBATIM_PREFIX_PATTERN = /^\/\/\?\//;
const WINDOWS_VERBATIM_UNC_PREFIX_PATTERN = /^\/\/\?\/UNC\//i;

/**
 * @typedef {{
 *   activeFolder: string | null,
 *   selectedPath: string | null,
 *   selectedPaths?: Set<string>,
 *   windowId: string,
 * }} GalleryActionPaneTarget
 */

/**
 * @typedef {{
 *   dimensionsByPath: Map<string, { naturalHeight: number, naturalWidth: number }>,
 *   filesApi: Readonly<PluginFilesApi> | null | undefined,
 *   getAllVaultPaths: () => Set<string>,
 *   getPreferences: () => import("./gallery_model.js").GalleryPreferences,
 *   isDisposed: () => boolean,
 *   isPaneOpen: (windowId: string) => boolean,
 *   log?: Readonly<PluginLogApi> | null,
 *   onOpenVaultImage: (pane: any, relativePath: string, newWindow?: boolean) => void,
 *   onStateChanged: () => void,
 *   refreshVaultImages: () => Promise<void>,
 *   shell: Readonly<ShellPluginApi>,
 *   syncWindowView: (pane: any) => void,
 *   transport?: Readonly<ScopedPluginTransport> | StratomiconTransport | null,
 * }} GalleryActionDeps
 */

/**
 * Copies or cuts one or more selected vault media items to the unified Shell clipboard.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {VaultFileEntry | ReadonlyArray<VaultFileEntry>} entryOrEntries Selected vault media entry or entries.
 * @param {"copy" | "cut"} effect Clipboard effect.
 * @returns {Promise<boolean>}
 */
export async function copyOrCutGalleryImage(deps, entryOrEntries, effect) {
    const { shell } = deps;
    if (deps.isDisposed() || typeof shell.clipboard?.write !== "function") {
        return false;
    }
    const list = (Array.isArray(entryOrEntries) ? entryOrEntries : [entryOrEntries]).filter(
        (entry) => Boolean(entry) && typeof entry.relativePath === "string"
    );
    if (list.length === 0) {
        return false;
    }
    const info = await shell.clipboard.write({
        dataByType: {
            "stratomicon/vault-files": {
                entries: list.map((entry) => ({
                    isDir: false,
                    mimeType: entry.mimeType ?? null,
                    relativePath: entry.relativePath,
                })),
            },
            "text/plain": list.map((entry) => entry.relativePath).join("\n"),
        },
        effect,
        types: ["stratomicon/vault-files", "text/plain"],
    });
    if (info !== null && !deps.isDisposed()) {
        const label = list.length === 1 ? list[0].fileName : `${list.length} items`;
        shell.notify(effect === "cut" ? `Cut ${label}.` : `Copied ${label}.`, "info");
        return true;
    }
    return false;
}

/**
 * Handles desktop Tauri OS file drops (`windowShell.onExternalFileDrop`): routes already-in-vault
 * images and videos through Shell file handling or streams external host files via `importVaultFile`
 * (supporting >32 MiB videos without Base64 overhead).
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Target Gallery pane.
 * @param {{ paths?: ReadonlyArray<string> } | null | undefined} dropEvent Host file drop payload.
 */
export async function handleExternalOsDrop(deps, pane, dropEvent) {
    const { filesApi, log, shell } = deps;
    const rawPaths = Array.isArray(dropEvent?.paths) ? dropEvent.paths : [];
    if (rawPaths.length === 0 || deps.isDisposed()) {
        return;
    }

    const capturedEpoch = shell.getVaultEpoch?.() ?? null;
    const isStale = () =>
        deps.isDisposed() ||
        !deps.isPaneOpen(pane.windowId) ||
        (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch);

    const vaultPath = shell.getVaultSnapshot?.()?.vaultPath ?? "";
    const normalizedRoot = normalizeOsPathForVaultMatch(vaultPath).replace(
        TRAILING_SLASH_PATTERN,
        ""
    );
    const caseInsensitiveRoot = WINDOWS_OS_PATH_PATTERN.test(normalizedRoot);
    const rootPrefix = normalizedRoot.length > 0 ? `${normalizedRoot}/` : "";
    const loweredRootPrefix = caseInsensitiveRoot ? toAsciiLowerCase(rootPrefix) : "";
    const targetFolder =
        pane.activeFolder !== null ? pane.activeFolder : deps.getPreferences().importFolder;
    const allVaultPaths = deps.getAllVaultPaths();
    /** @type {Map<string, string> | null} */
    let canonicalVaultPathsByLower = null;
    const workingPaths = new Set(allVaultPaths);
    let importedCount = 0;
    /** @type {string | null} */
    let selectedTarget = null;

    for (const rawPath of rawPaths) {
        if (isStale()) {
            return;
        }
        if (typeof rawPath !== "string" || !isMediaRelativePath(rawPath)) {
            continue;
        }
        const normalizedPath = normalizeOsPathForVaultMatch(rawPath);
        const matchesVaultRoot =
            rootPrefix.length > 0 &&
            (caseInsensitiveRoot
                ? toAsciiLowerCase(normalizedPath).startsWith(loweredRootPrefix)
                : normalizedPath.startsWith(rootPrefix));
        if (matchesVaultRoot) {
            const relativeInsideVault = normalizedPath
                .slice(rootPrefix.length)
                .replace(DUPLICATE_SLASH_PATTERN, "/")
                .replace(LEADING_OR_TRAILING_SLASH_PATTERN, "");
            if (allVaultPaths.has(relativeInsideVault)) {
                selectedTarget = relativeInsideVault;
                continue;
            }
            if (caseInsensitiveRoot && relativeInsideVault.length > 0) {
                if (canonicalVaultPathsByLower === null) {
                    canonicalVaultPathsByLower = buildAsciiLowerPathMap(allVaultPaths);
                }
                const canonicalPath = canonicalVaultPathsByLower.get(
                    toAsciiLowerCase(relativeInsideVault)
                );
                if (canonicalPath !== undefined) {
                    selectedTarget = canonicalPath;
                    continue;
                }
            }
        }
        if (typeof filesApi?.importVaultFile !== "function") {
            continue;
        }
        const ext = extractLowercaseExtension(normalizedPath) || ".png";
        const targetPath = buildUniqueImportTargetPath(
            workingPaths,
            targetFolder,
            extractFileName(normalizedPath),
            ext
        );
        try {
            const created = await filesApi.importVaultFile(rawPath, targetPath);
            if (isStale()) {
                return;
            }
            workingPaths.add(created.relativePath);
            selectedTarget = created.relativePath;
            importedCount += 1;
        } catch (error) {
            if (isStale()) {
                return;
            }
            void log?.warn?.("gallery.import_failed", {
                code: String(error?.code ?? "import_error"),
                extension: ext,
                source: "os_drop",
            });
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : `Could not import ${extractFileName(normalizedPath)}.`,
                "error"
            );
        }
    }

    if (isStale()) {
        return;
    }
    if (importedCount > 0) {
        pane.selectedPath = selectedTarget;
        if (pane.selectedPaths && selectedTarget !== null) {
            pane.selectedPaths.clear();
            pane.selectedPaths.add(selectedTarget);
        }
        await deps.refreshVaultImages();
        if (isStale()) {
            return;
        }
        shell.notify(
            importedCount === 1
                ? `Imported ${extractFileName(selectedTarget)} into the vault.`
                : `Imported ${importedCount} media files into the vault.`,
            "success"
        );
        deps.onStateChanged();
        return;
    }
    if (selectedTarget !== null) {
        pane.selectedPath = selectedTarget;
        if (pane.selectedPaths) {
            pane.selectedPaths.clear();
            pane.selectedPaths.add(selectedTarget);
        }
        deps.syncWindowView(pane);
        deps.onOpenVaultImage(pane, selectedTarget, false);
        deps.onStateChanged();
        return;
    }
    shell.notify("Drop supported image or video files to import or open them.", "info");
}

/**
 * Imports one or more browser `File` objects (file picker, HTML5 drop, clipboard paste) into the
 * open vault via `filesApi.createBinaryVaultFile`, supporting images and videos and surfacing
 * a clear hint if a browser-only drop exceeds 32 MiB.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Target Gallery pane.
 * @param {FileList | Array<File> | null | undefined} fileList Candidate browser files.
 */
export async function importBrowserImageFiles(deps, pane, fileList) {
    const { filesApi, log, shell } = deps;
    if (deps.isDisposed() || !filesApi || typeof filesApi.createBinaryVaultFile !== "function") {
        shell.notify("Media import is unavailable in this environment.", "warn");
        return;
    }

    const candidates = Array.from(fileList ?? [])
        .map((entry) => ({
            extension: resolveSupportedMediaExtension(entry),
            file: entry,
        }))
        .filter((item) => item.file && item.extension !== null);
    if (candidates.length === 0) {
        shell.notify("Select, drop, or paste supported image or video files to import them.", "info");
        return;
    }

    const capturedEpoch = shell.getVaultEpoch?.() ?? null;
    const isStale = () =>
        deps.isDisposed() ||
        !deps.isPaneOpen(pane.windowId) ||
        (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch);

    const targetFolder =
        pane.activeFolder !== null ? pane.activeFolder : deps.getPreferences().importFolder;
    const workingPaths = new Set(deps.getAllVaultPaths());
    let importedCount = 0;
    /** @type {string | null} */
    let lastImportedPath = null;

    for (const { extension, file } of candidates) {
        if (isStale()) {
            return;
        }
        const fallbackExtension = /** @type {string} */ (extension);
        const isVideo = VIDEO_EXTENSIONS.has(fallbackExtension);
        const candidateName =
            typeof file.name === "string" && file.name.trim().length > 0
                ? file.name
                : buildPastedImageFileName(file.type);
        if (typeof file.size === "number" && file.size > MAX_VAULT_BINARY_BYTES) {
            void log?.warn?.("gallery.import_failed", {
                code: "binary_limit_exceeded",
                extension: fallbackExtension,
                sizeBytes: file.size,
                source: "browser_file",
            });
            shell.notify(
                isVideo
                    ? `${candidateName} exceeds the ${formatByteSize(MAX_VAULT_BINARY_BYTES)} browser drop limit. Use the desktop Import picker or OS drag-and-drop to stream larger videos.`
                    : `${candidateName} exceeds the ${formatByteSize(MAX_VAULT_BINARY_BYTES)} binary limit.`,
                "error"
            );
            continue;
        }
        const targetPath = buildUniqueImportTargetPath(
            workingPaths,
            targetFolder,
            candidateName,
            fallbackExtension
        );
        try {
            const buffer = await file.arrayBuffer();
            if (isStale()) {
                return;
            }
            if (buffer.byteLength > MAX_VAULT_BINARY_BYTES) {
                void log?.warn?.("gallery.import_failed", {
                    code: "binary_limit_exceeded",
                    extension: fallbackExtension,
                    sizeBytes: buffer.byteLength,
                    source: "browser_file",
                });
                shell.notify(
                    isVideo
                        ? `${candidateName} exceeds the ${formatByteSize(MAX_VAULT_BINARY_BYTES)} browser drop limit. Use the desktop Import picker or OS drag-and-drop to stream larger videos.`
                        : `${candidateName} exceeds the ${formatByteSize(MAX_VAULT_BINARY_BYTES)} binary limit.`,
                    "error"
                );
                continue;
            }
            const bytesBase64 = encodeUint8ArrayToBase64(new Uint8Array(buffer));
            const created = await filesApi.createBinaryVaultFile(targetPath, bytesBase64);
            if (isStale()) {
                return;
            }
            workingPaths.add(created.relativePath);
            lastImportedPath = created.relativePath;
            importedCount += 1;
        } catch (error) {
            if (isStale()) {
                return;
            }
            void log?.warn?.("gallery.import_failed", {
                code: String(error?.code ?? "import_error"),
                extension: fallbackExtension,
                source: "browser_file",
            });
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : `Could not import ${candidateName}.`,
                "error"
            );
        }
    }

    if (importedCount > 0 && !isStale()) {
        pane.selectedPath = lastImportedPath;
        if (pane.selectedPaths && lastImportedPath !== null) {
            pane.selectedPaths.clear();
            pane.selectedPaths.add(lastImportedPath);
        }
        await deps.refreshVaultImages();
        if (isStale()) {
            return;
        }
        shell.notify(
            importedCount === 1
                ? `Imported ${extractFileName(lastImportedPath)} into the vault.`
                : `Imported ${importedCount} media files into the vault.`,
            "success"
        );
        deps.onStateChanged();
    }
}

/**
 * Triggers the desktop Tauri native file picker when available to stream-import arbitrary-size
 * images and videos via `filesApi.importVaultFile` (bypassing the 32 MiB browser Base64 cap).
 * Returns `true` when handled natively, or `false` when the caller should fall back to `<input type="file">`.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Target Gallery pane.
 * @returns {Promise<boolean>}
 */
export async function importViaNativePickerIfAvailable(deps, pane) {
    const { filesApi, log, shell, transport } = deps;
    const pickerTransport = /** @type {{ kind?: string, pickFiles?: (options?: any) => Promise<Array<string> | null> } | null | undefined} */ (
        transport
    );
    if (
        deps.isDisposed() ||
        !deps.isPaneOpen(pane.windowId) ||
        pickerTransport?.kind === "http" ||
        typeof pickerTransport?.pickFiles !== "function" ||
        typeof filesApi?.importVaultFile !== "function"
    ) {
        return false;
    }
    const startEpoch = shell.getVaultEpoch?.() ?? null;
    try {
        const extensions = [...MEDIA_EXTENSIONS].map((ext) => ext.replace(/^\./, ""));
        const pickedPaths = await pickerTransport.pickFiles({
            filters: [{ extensions, name: "Images & videos" }],
            multiple: true,
            title: "Import images or videos",
        });
        if (
            deps.isDisposed() ||
            !deps.isPaneOpen(pane.windowId) ||
            (shell.getVaultEpoch?.() ?? null) !== startEpoch
        ) {
            return true;
        }
        if (Array.isArray(pickedPaths) && pickedPaths.length > 0) {
            await handleExternalOsDrop(deps, pane, { paths: pickedPaths });
        }
        return true;
    } catch (error) {
        if (!deps.isDisposed()) {
            void log?.warn?.("gallery.import_failed", {
                code: String(error?.code ?? "picker_error"),
                source: "native_picker",
            });
        }
        return true;
    }
}

/**
 * Pastes vault media files (copy or move on cut) or external OS media files into the active folder.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Target Gallery pane.
 * @param {ClipboardPayload | null} [explicitPayload] Optional pre-read clipboard payload.
 * @returns {Promise<{ accepted: boolean, consumeCut: boolean, effect: "copy" | "cut" | "none" }>}
 */
export async function pasteIntoGallery(deps, pane, explicitPayload = null) {
    const { dimensionsByPath, filesApi, log, shell } = deps;
    const none = { accepted: false, consumeCut: false, effect: /** @type {"none"} */ ("none") };
    if (deps.isDisposed() || !deps.isPaneOpen(pane.windowId)) {
        return none;
    }
    const capturedEpoch = shell.getVaultEpoch?.() ?? null;
    const isStale = () =>
        deps.isDisposed() ||
        !deps.isPaneOpen(pane.windowId) ||
        (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch);

    const payload =
        explicitPayload ??
        (typeof shell.clipboard?.read === "function" ? await shell.clipboard.read() : null);
    if (isStale() || !payload || typeof payload !== "object") {
        return none;
    }

    const vaultEntries = payload.dataByType?.["stratomicon/vault-files"]?.entries ?? null;
    if (Array.isArray(vaultEntries) && vaultEntries.length > 0 && filesApi) {
        const mediaEntries = vaultEntries.filter(
            (entry) =>
                entry &&
                !entry.isDir &&
                typeof entry.relativePath === "string" &&
                isMediaRelativePath(entry.relativePath)
        );
        if (mediaEntries.length > 0) {
            const isCut = payload.effect === "cut";
            const workingPaths = new Set(deps.getAllVaultPaths());
            let changedCount = 0;
            let failedCount = 0;
            /** @type {string | null} */
            let lastTarget = null;
            for (const entry of mediaEntries) {
                if (isStale()) {
                    return none;
                }
                const fileName = extractFileName(entry.relativePath);
                const ext = extractLowercaseExtension(fileName) || ".png";
                const destFolder =
                    pane.activeFolder !== null
                        ? pane.activeFolder
                        : extractParentFolder(entry.relativePath);
                if (isCut) {
                    const desiredPath = destFolder ? `${destFolder}/${fileName}` : fileName;
                    if (desiredPath === entry.relativePath) {
                        continue;
                    }
                    const targetPath = buildUniqueImportTargetPath(workingPaths, destFolder, fileName, ext);
                    try {
                        const moved = await filesApi.moveVaultFile(entry.relativePath, targetPath);
                        if (isStale()) {
                            return none;
                        }
                        rekeyDimensions(dimensionsByPath, entry.relativePath, moved.newRelativePath);
                        workingPaths.delete(entry.relativePath);
                        workingPaths.add(moved.newRelativePath);
                        lastTarget = moved.newRelativePath;
                        changedCount += 1;
                    } catch (error) {
                        if (isStale()) {
                            return none;
                        }
                        failedCount += 1;
                        void log?.warn?.("gallery.file_action_failed", {
                            action: "paste_move",
                            code: String(error?.code ?? "unknown"),
                            extension: ext,
                        });
                        shell.notify(
                            typeof error?.message === "string" && error.message.length > 0
                                ? error.message
                                : `Could not move ${fileName}.`,
                            "error"
                        );
                    }
                } else {
                    const targetPath = buildUniqueImportTargetPath(workingPaths, destFolder, fileName, ext);
                    try {
                        const copied = await filesApi.copyVaultFile(entry.relativePath, targetPath);
                        if (isStale()) {
                            return none;
                        }
                        workingPaths.add(copied.relativePath);
                        lastTarget = copied.relativePath;
                        changedCount += 1;
                    } catch (error) {
                        if (isStale()) {
                            return none;
                        }
                        failedCount += 1;
                        void log?.warn?.("gallery.file_action_failed", {
                            action: "paste_copy",
                            code: String(error?.code ?? "unknown"),
                            extension: ext,
                        });
                        shell.notify(
                            typeof error?.message === "string" && error.message.length > 0
                                ? error.message
                                : `Could not copy ${fileName}.`,
                            "error"
                        );
                    }
                }
            }
            if (changedCount > 0) {
                const consumeCut = isCut && failedCount === 0;
                if (
                    explicitPayload === null &&
                    consumeCut &&
                    typeof shell.clipboard?.consumeCut === "function"
                ) {
                    shell.clipboard.consumeCut(payload.id);
                }
                pane.selectedPath = lastTarget;
                if (pane.selectedPaths) {
                    pane.selectedPaths.clear();
                    if (lastTarget !== null) {
                        pane.selectedPaths.add(lastTarget);
                    }
                }
                await deps.refreshVaultImages();
                if (!isStale()) {
                    shell.notify(
                        isCut
                            ? changedCount === 1
                                ? "Moved 1 file."
                                : `Moved ${changedCount} files.`
                            : changedCount === 1
                              ? "Pasted 1 file."
                              : `Pasted ${changedCount} files.`,
                        "success"
                    );
                    deps.onStateChanged();
                }
                return {
                    accepted: true,
                    consumeCut,
                    effect: isCut ? "cut" : "copy",
                };
            }
            return none;
        }
    }

    const systemEntries = payload.dataByType?.["stratomicon/system-fs-entries"]?.entries ?? null;
    if (Array.isArray(systemEntries) && systemEntries.length > 0) {
        const mediaPaths = systemEntries
            .filter(
                (entry) =>
                    entry &&
                    !entry.isDir &&
                    typeof entry.path === "string" &&
                    isMediaRelativePath(entry.path)
            )
            .map((entry) => entry.path);
        if (mediaPaths.length > 0) {
            await handleExternalOsDrop(deps, pane, { paths: mediaPaths });
            return { accepted: true, consumeCut: false, effect: "copy" };
        }
    }
    return none;
}

/**
 * Runs a batch move or delete mutation across multiple selected vault media files.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Active Gallery pane.
 * @param {"delete" | "move"} action Batch mutation kind.
 * @param {ReadonlyArray<VaultFileEntry>} entries Selected media entries.
 */
export async function runBatchMediaMutationAction(deps, pane, action, entries) {
    const { dimensionsByPath, filesApi, log, shell } = deps;
    if (deps.isDisposed() || !filesApi || !Array.isArray(entries) || entries.length === 0) {
        return;
    }
    if (entries.length === 1) {
        await runImageMutationAction(deps, pane, action, entries[0]);
        return;
    }
    if (ACTIVE_MUTATION_PANES.has(pane)) {
        return;
    }
    ACTIVE_MUTATION_PANES.add(pane);
    const capturedEpoch = shell.getVaultEpoch?.() ?? null;
    const isStale = () =>
        deps.isDisposed() ||
        !deps.isPaneOpen(pane.windowId) ||
        (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch);

    try {
        if (action === "move") {
            const initialFolder = pane.activeFolder ?? extractParentFolder(entries[0].relativePath);
            const nextFolder = await shell.showPrompt({
                confirmLabel: "Move all",
                defaultValue: initialFolder,
                label: `Target vault folder for ${entries.length} items (leave empty for vault root)`,
                title: `Move ${entries.length} items`,
                validate: (candidate) =>
                    normalizeImportFolder(candidate, null) === null
                        ? "Enter a valid vault-relative folder path."
                        : null,
            });
            if (isStale() || nextFolder === null || nextFolder === undefined) {
                return;
            }
            const normalizedFolder = normalizeImportFolder(nextFolder, null);
            if (normalizedFolder === null) {
                return;
            }
            const workingPaths = new Set(deps.getAllVaultPaths());
            let movedCount = 0;
            let failedCount = 0;
            /** @type {Array<string>} */
            const newSelectedPaths = [];
            for (const entry of entries) {
                if (isStale()) {
                    return;
                }
                const ext = extractLowercaseExtension(entry.fileName) || ".png";
                const desiredPath = normalizedFolder
                    ? `${normalizedFolder}/${entry.fileName}`
                    : entry.fileName;
                if (desiredPath === entry.relativePath) {
                    newSelectedPaths.push(entry.relativePath);
                    continue;
                }
                const targetPath = buildUniqueImportTargetPath(
                    workingPaths,
                    normalizedFolder,
                    entry.fileName,
                    ext
                );
                try {
                    const moved = await filesApi.moveVaultFile(entry.relativePath, targetPath);
                    if (isStale()) {
                        return;
                    }
                    rekeyDimensions(dimensionsByPath, entry.relativePath, moved.newRelativePath);
                    workingPaths.delete(entry.relativePath);
                    workingPaths.add(moved.newRelativePath);
                    newSelectedPaths.push(moved.newRelativePath);
                    movedCount += 1;
                } catch (error) {
                    failedCount += 1;
                    void log?.warn?.("gallery.file_action_failed", {
                        action: "batch_move",
                        code: String(error?.code ?? "unknown"),
                        extension: ext,
                    });
                }
            }
            if (movedCount > 0 && !isStale()) {
                if (pane.selectedPaths) {
                    pane.selectedPaths.clear();
                    for (const selectedPath of newSelectedPaths) {
                        pane.selectedPaths.add(selectedPath);
                    }
                }
                pane.selectedPath = newSelectedPaths[0] ?? null;
                await deps.refreshVaultImages();
                if (!isStale()) {
                    shell.notify(
                        failedCount > 0
                            ? `Moved ${movedCount} items; ${failedCount} failed.`
                            : `Moved ${movedCount} items.`,
                        failedCount > 0 ? "warn" : "success"
                    );
                    deps.onStateChanged();
                }
            } else if (failedCount > 0 && !isStale()) {
                shell.notify(
                    failedCount === 1
                        ? "Could not move 1 item."
                        : `Could not move ${failedCount} items.`,
                    "error"
                );
            }
            return;
        }

        if (action === "delete") {
            const confirmed = await shell.showConfirm({
                body: `Delete ${entries.length} media files permanently from the vault?`,
                confirmDanger: true,
                confirmLabel: "Delete all",
                title: `Delete ${entries.length} items`,
            });
            if (isStale() || !confirmed) {
                return;
            }
            let deletedCount = 0;
            let failedCount = 0;
            for (const entry of entries) {
                if (isStale()) {
                    return;
                }
                try {
                    await filesApi.deleteVaultFile(entry.relativePath);
                    if (isStale()) {
                        return;
                    }
                    dimensionsByPath.delete(entry.relativePath);
                    pane.selectedPaths?.delete(entry.relativePath);
                    if (pane.selectedPath === entry.relativePath) {
                        pane.selectedPath = null;
                    }
                    deletedCount += 1;
                } catch (error) {
                    failedCount += 1;
                    void log?.warn?.("gallery.file_action_failed", {
                        action: "batch_delete",
                        code: String(error?.code ?? "unknown"),
                        extension: extractLowercaseExtension(entry.relativePath),
                    });
                }
            }
            if (deletedCount > 0 && !isStale()) {
                void log?.info?.("gallery.file_deleted", {
                    count: deletedCount,
                    failedCount,
                    mode: "batch",
                });
                if (pane.selectedPath === null && pane.selectedPaths && pane.selectedPaths.size > 0) {
                    pane.selectedPath = [...pane.selectedPaths][0] ?? null;
                }
                await deps.refreshVaultImages();
                if (!isStale()) {
                    shell.notify(
                        failedCount > 0
                            ? `Deleted ${deletedCount} items; ${failedCount} failed.`
                            : `Deleted ${deletedCount} items.`,
                        failedCount > 0 ? "warn" : "info"
                    );
                    deps.onStateChanged();
                }
            } else if (failedCount > 0 && !isStale()) {
                shell.notify(
                    failedCount === 1
                        ? "Could not delete 1 item."
                        : `Could not delete ${failedCount} items.`,
                    "error"
                );
            }
        }
    } finally {
        ACTIVE_MUTATION_PANES.delete(pane);
    }
}

/**
 * Runs a validated CRUD action (`rename`, `move`, `delete`) on one vault media file,
 * verifying `vaultEpoch` and pane liveness across interactive prompt/confirm awaits.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Active Gallery pane.
 * @param {"rename" | "move" | "delete"} action Mutation action kind.
 * @param {VaultFileEntry} entry Target vault media entry.
 */
export async function runImageMutationAction(deps, pane, action, entry) {
    const { dimensionsByPath, filesApi, log, shell } = deps;
    if (deps.isDisposed() || !filesApi || ACTIVE_MUTATION_PANES.has(pane)) {
        return;
    }
    ACTIVE_MUTATION_PANES.add(pane);
    const capturedEpoch = shell.getVaultEpoch?.() ?? null;
    const isStale = () =>
        deps.isDisposed() ||
        !deps.isPaneOpen(pane.windowId) ||
        (capturedEpoch !== null && (shell.getVaultEpoch?.() ?? null) !== capturedEpoch);

    try {
        if (action === "rename") {
            const { extension, stem } = splitStemExtension(entry.fileName);
            const parentFolder = extractParentFolder(entry.relativePath);
            const existingLower = toLowerPathSet(deps.getAllVaultPaths());
            const buildRenameTarget = (rawInput) => {
                const cleaned = stripMatchingExtension(String(rawInput ?? "").trim(), extension);
                if (!isValidPathSegment(cleaned)) {
                    return null;
                }
                const nextName = `${cleaned}${extension}`;
                return parentFolder ? `${parentFolder}/${nextName}` : nextName;
            };
            const nextStem = await shell.showPrompt({
                confirmLabel: "Rename",
                defaultValue: stem,
                label: "New file name",
                title: "Rename media file",
                validate: (candidate) => {
                    const targetPath = buildRenameTarget(candidate);
                    if (targetPath === null) {
                        return "Enter a valid filename without slashes or forbidden characters.";
                    }
                    if (
                        targetPath.toLowerCase() !== entry.relativePath.toLowerCase() &&
                        existingLower.has(targetPath.toLowerCase())
                    ) {
                        return "A file with that name already exists in this folder.";
                    }
                    return null;
                },
            });
            if (isStale() || !nextStem) {
                return;
            }
            const targetPath = buildRenameTarget(nextStem);
            if (targetPath === null || targetPath === entry.relativePath) {
                return;
            }
            const moved = await filesApi.moveVaultFile(entry.relativePath, targetPath);
            if (isStale()) {
                return;
            }
            rekeyDimensions(dimensionsByPath, entry.relativePath, moved.newRelativePath);
            pane.selectedPath = moved.newRelativePath;
            if (pane.selectedPaths) {
                pane.selectedPaths.delete(entry.relativePath);
                pane.selectedPaths.add(moved.newRelativePath);
            }
            await deps.refreshVaultImages();
            if (!isStale()) {
                shell.notify(`Renamed to ${moved.fileName}.`, "success");
            }
        } else if (action === "move") {
            const currentFolder = extractParentFolder(entry.relativePath);
            const existingLower = toLowerPathSet(deps.getAllVaultPaths());
            const nextFolder = await shell.showPrompt({
                confirmLabel: "Move",
                defaultValue: currentFolder,
                label: "Target vault folder (leave empty for vault root)",
                title: "Move media file",
                validate: (candidate) => {
                    const normalized = normalizeImportFolder(candidate, null);
                    if (normalized === null) {
                        return "Enter a valid vault-relative folder path.";
                    }
                    const targetPath = normalized
                        ? `${normalized}/${entry.fileName}`
                        : entry.fileName;
                    if (
                        targetPath.toLowerCase() !== entry.relativePath.toLowerCase() &&
                        existingLower.has(targetPath.toLowerCase())
                    ) {
                        return "A file with that name already exists in the destination folder.";
                    }
                    return null;
                },
            });
            if (isStale() || nextFolder === null || nextFolder === undefined) {
                return;
            }
            const normalizedFolder = normalizeImportFolder(nextFolder, null);
            if (normalizedFolder === null) {
                return;
            }
            const targetPath = normalizedFolder
                ? `${normalizedFolder}/${entry.fileName}`
                : entry.fileName;
            if (targetPath === entry.relativePath) {
                return;
            }
            const moved = await filesApi.moveVaultFile(entry.relativePath, targetPath);
            if (isStale()) {
                return;
            }
            rekeyDimensions(dimensionsByPath, entry.relativePath, moved.newRelativePath);
            pane.selectedPath = moved.newRelativePath;
            if (pane.selectedPaths) {
                pane.selectedPaths.delete(entry.relativePath);
                pane.selectedPaths.add(moved.newRelativePath);
            }
            await deps.refreshVaultImages();
            if (!isStale()) {
                shell.notify(`Moved to ${moved.newRelativePath}.`, "success");
            }
        } else if (action === "delete") {
            const confirmed = await shell.showConfirm({
                body: `Delete ${entry.relativePath} permanently from the vault?`,
                confirmDanger: true,
                confirmLabel: "Delete",
                title: "Delete media file",
            });
            if (isStale() || !confirmed) {
                return;
            }
            await filesApi.deleteVaultFile(entry.relativePath);
            if (isStale()) {
                return;
            }
            dimensionsByPath.delete(entry.relativePath);
            pane.selectedPaths?.delete(entry.relativePath);
            if (pane.selectedPath === entry.relativePath) {
                pane.selectedPath = null;
            }
            void log?.info?.("gallery.file_deleted", {
                count: 1,
                extension: extractLowercaseExtension(entry.relativePath),
                mode: "single",
            });
            await deps.refreshVaultImages();
            if (!isStale()) {
                shell.notify(`Deleted ${entry.fileName}.`, "info");
            }
        }
        if (!isStale()) {
            deps.onStateChanged();
        }
    } catch (error) {
        if (!isStale()) {
            void log?.warn?.("gallery.file_action_failed", {
                action,
                code: String(error?.code ?? "unknown"),
                extension: extractLowercaseExtension(entry.relativePath),
            });
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Media file operation failed.",
                "error"
            );
        }
    } finally {
        ACTIVE_MUTATION_PANES.delete(pane);
    }
}

/**
 * Builds an ASCII-lowercased map from vault-relative paths to their canonical casing.
 * @param {Set<string>} paths Canonical vault-relative paths.
 * @returns {Map<string, string>}
 */
function buildAsciiLowerPathMap(paths) {
    /** @type {Map<string, string>} */
    const lookup = new Map();
    for (const path of paths) {
        const lowered = toAsciiLowerCase(path);
        if (!lookup.has(lowered)) {
            lookup.set(lowered, path);
        }
    }
    return lookup;
}

/**
 * Normalizes an OS path for vault-root prefix matching, stripping Windows verbatim `\\?\` / `\\?\UNC\` prefixes.
 * @param {unknown} rawPath Candidate host filesystem path.
 * @returns {string}
 */
function normalizeOsPathForVaultMatch(rawPath) {
    if (typeof rawPath !== "string" || rawPath.length === 0) {
        return "";
    }
    const slashPath = rawPath.replace(/\\/g, "/");
    if (WINDOWS_VERBATIM_UNC_PREFIX_PATTERN.test(slashPath)) {
        return `//${slashPath.slice(8)}`;
    }
    if (WINDOWS_VERBATIM_PREFIX_PATTERN.test(slashPath)) {
        return slashPath.slice(4);
    }
    return slashPath;
}

/**
 * Moves cached dimensions from `oldPath` to `newPath` after a rename or move.
 * @param {Map<string, { naturalHeight: number, naturalWidth: number }>} dimensionsByPath Dimension cache.
 * @param {string} oldPath Previous vault-relative path.
 * @param {string} newPath Next vault-relative path.
 */
function rekeyDimensions(dimensionsByPath, oldPath, newPath) {
    const previous = dimensionsByPath.get(oldPath);
    dimensionsByPath.delete(oldPath);
    if (previous) {
        dimensionsByPath.set(newPath, previous);
    }
}

/**
 * Strips a trailing matching extension if the user typed `photo.png` into a stem-only Rename prompt.
 * @param {string} candidate Trimmed user input.
 * @param {string} extension Original dot-prefixed extension.
 * @returns {string}
 */
function stripMatchingExtension(candidate, extension) {
    if (
        extension.length > 0 &&
        candidate.length > extension.length &&
        candidate.toLowerCase().endsWith(extension.toLowerCase())
    ) {
        return candidate.slice(0, candidate.length - extension.length).trim();
    }
    return candidate;
}

/**
 * Lowercases ASCII letters (`A-Z`) without locale-dependent Unicode case folding.
 * @param {string} value Candidate path text.
 * @returns {string}
 */
function toAsciiLowerCase(value) {
    return value.replace(ASCII_UPPERCASE_PATTERN, (character) =>
        String.fromCharCode(character.charCodeAt(0) + 32)
    );
}

/**
 * Builds a lowercase path lookup set for collision validation.
 * @param {Set<string>} paths Vault relative paths.
 * @returns {Set<string>}
 */
function toLowerPathSet(paths) {
    const result = new Set();
    for (const path of paths) {
        result.add(path.toLowerCase());
    }
    return result;
}
