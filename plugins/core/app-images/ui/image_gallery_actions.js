// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Epoch-guarded binary image import, desktop OS file drop, and validated CRUD prompt actions
 * for Stratomicon's multi-window `app-images` workspace.
 */

import {
    MAX_VAULT_BINARY_BYTES,
    buildPastedImageFileName,
    buildUniqueImportTargetPath,
    encodeUint8ArrayToBase64,
    extractFileName,
    extractParentFolder,
    formatByteSize,
    isImageRelativePath,
    isValidPathSegment,
    normalizeImportFolder,
    resolveSupportedImageExtension,
    splitStemExtension,
} from "./image_model.js";

/**
 * @typedef {{
 *   activeFolder: string | null,
 *   mode: "gallery" | "lightbox",
 *   selectedPath: string | null,
 *   windowId: string,
 * }} ImageActionPaneTarget
 */

/**
 * @typedef {{
 *   dimensionsByPath: Map<string, { naturalHeight: number, naturalWidth: number }>,
 *   filesApi: Readonly<PluginFilesApi> | null | undefined,
 *   getAllVaultPaths: () => Set<string>,
 *   getPreferences: () => import("./image_model.js").ImagePreferences,
 *   isDisposed: () => boolean,
 *   isPaneOpen: (windowId: string) => boolean,
 *   onStateChanged: () => void,
 *   refreshVaultImages: () => Promise<void>,
 *   shell: Readonly<ShellPluginApi>,
 *   syncWindowView: (pane: any) => void,
 * }} ImageGalleryActionDeps
 */

/**
 * Imports one or more browser `File` objects (file picker, HTML5 drop, clipboard paste) into the
 * open vault via `filesApi.createBinaryVaultFile`, guarding against oversized payloads, unsupported
 * MIME types, disposal, and cross-vault epoch switches.
 * @param {ImageGalleryActionDeps} deps Workspace dependencies.
 * @param {ImageActionPaneTarget} pane Target Images pane.
 * @param {FileList | Array<File> | null | undefined} fileList Candidate browser files.
 */
export async function importBrowserImageFiles(deps, pane, fileList) {
    const { filesApi, shell } = deps;
    if (deps.isDisposed() || !filesApi || typeof filesApi.createBinaryVaultFile !== "function") {
        shell.notify("Image import is unavailable in this environment.", "warn");
        return;
    }

    const candidates = Array.from(fileList ?? [])
        .map((entry) => ({
            extension: resolveSupportedImageExtension(entry),
            file: entry,
        }))
        .filter((item) => item.file && item.extension !== null);
    if (candidates.length === 0) {
        shell.notify("Select, drop, or paste supported image files to import them.", "info");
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
        const candidateName =
            typeof file.name === "string" && file.name.trim().length > 0
                ? file.name
                : buildPastedImageFileName(file.type);
        if (typeof file.size === "number" && file.size > MAX_VAULT_BINARY_BYTES) {
            shell.notify(
                `${candidateName} exceeds the ${formatByteSize(MAX_VAULT_BINARY_BYTES)} binary limit.`,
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
                shell.notify(
                    `${candidateName} exceeds the ${formatByteSize(MAX_VAULT_BINARY_BYTES)} binary limit.`,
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
        await deps.refreshVaultImages();
        if (isStale()) {
            return;
        }
        shell.notify(
            importedCount === 1
                ? `Imported ${extractFileName(lastImportedPath)} into the vault.`
                : `Imported ${importedCount} images into the vault.`,
            "success"
        );
        deps.onStateChanged();
    }
}

/**
 * Handles desktop Tauri OS file drops (`windowShell.onExternalFileDrop`): opens already-in-vault
 * images directly in Lightbox or imports external host files via Core-only `filesApi.importVaultFile`.
 * @param {ImageGalleryActionDeps} deps Workspace dependencies.
 * @param {ImageActionPaneTarget} pane Target Images pane.
 * @param {{ paths?: ReadonlyArray<string> } | null | undefined} dropEvent Host file drop payload.
 */
export async function handleExternalOsDrop(deps, pane, dropEvent) {
    const { filesApi, shell } = deps;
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
    const normalizedRoot = vaultPath.replace(/\\/g, "/").replace(/\/+$/, "");
    const targetFolder =
        pane.activeFolder !== null ? pane.activeFolder : deps.getPreferences().importFolder;
    const allVaultPaths = deps.getAllVaultPaths();
    const workingPaths = new Set(allVaultPaths);
    let importedCount = 0;
    /** @type {string | null} */
    let selectedTarget = null;

    for (const rawPath of rawPaths) {
        if (isStale()) {
            return;
        }
        if (typeof rawPath !== "string" || !isImageRelativePath(rawPath)) {
            continue;
        }
        const normalizedPath = rawPath.replace(/\\/g, "/");
        if (
            normalizedRoot.length > 0 &&
            normalizedPath.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`)
        ) {
            const relativeInsideVault = normalizedPath.slice(normalizedRoot.length + 1);
            if (allVaultPaths.has(relativeInsideVault)) {
                selectedTarget = relativeInsideVault;
                continue;
            }
        }
        if (typeof filesApi?.importVaultFile !== "function") {
            continue;
        }
        const targetPath = buildUniqueImportTargetPath(
            workingPaths,
            targetFolder,
            extractFileName(normalizedPath)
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
        await deps.refreshVaultImages();
        if (isStale()) {
            return;
        }
        shell.notify(
            importedCount === 1
                ? `Imported ${extractFileName(selectedTarget)} into the vault.`
                : `Imported ${importedCount} images into the vault.`,
            "success"
        );
        deps.onStateChanged();
        return;
    }
    if (selectedTarget !== null) {
        pane.selectedPath = selectedTarget;
        pane.mode = "lightbox";
        deps.syncWindowView(pane);
        deps.onStateChanged();
        return;
    }
    shell.notify("Drop supported image files to import or open them.", "info");
}

/**
 * Runs a validated CRUD action (`rename`, `move`, `duplicate`, `delete`) on one vault image,
 * verifying `vaultEpoch` and pane liveness across interactive prompt/confirm awaits.
 * @param {ImageGalleryActionDeps} deps Workspace dependencies.
 * @param {ImageActionPaneTarget} pane Active Images pane.
 * @param {"rename" | "move" | "duplicate" | "delete"} action Mutation action kind.
 * @param {VaultFileEntry} entry Target vault image entry.
 */
export async function runImageMutationAction(deps, pane, action, entry) {
    const { dimensionsByPath, filesApi, shell } = deps;
    if (deps.isDisposed() || !filesApi) {
        return;
    }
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
                label: "New image name",
                title: "Rename image",
                validate: (candidate) => {
                    const targetPath = buildRenameTarget(candidate);
                    if (targetPath === null) {
                        return "Enter a valid image filename without slashes or forbidden characters.";
                    }
                    if (
                        targetPath.toLowerCase() !== entry.relativePath.toLowerCase() &&
                        existingLower.has(targetPath.toLowerCase())
                    ) {
                        return "An image with that name already exists in this folder.";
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
            await deps.refreshVaultImages();
            if (!isStale()) {
                shell.notify(`Renamed image to ${moved.fileName}.`, "success");
            }
        } else if (action === "move") {
            const currentFolder = extractParentFolder(entry.relativePath);
            const existingLower = toLowerPathSet(deps.getAllVaultPaths());
            const nextFolder = await shell.showPrompt({
                confirmLabel: "Move",
                defaultValue: currentFolder,
                label: "Target vault folder (leave empty for vault root)",
                title: "Move image",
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
                        return "An image with that name already exists in the destination folder.";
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
            await deps.refreshVaultImages();
            if (!isStale()) {
                shell.notify(`Moved image to ${moved.newRelativePath}.`, "success");
            }
        } else if (action === "duplicate") {
            const targetPath = buildUniqueImportTargetPath(
                deps.getAllVaultPaths(),
                extractParentFolder(entry.relativePath),
                entry.fileName
            );
            const copied = await filesApi.copyVaultFile(entry.relativePath, targetPath);
            if (isStale()) {
                return;
            }
            pane.selectedPath = copied.relativePath;
            await deps.refreshVaultImages();
            if (!isStale()) {
                shell.notify(`Duplicated image as ${copied.fileName}.`, "success");
            }
        } else if (action === "delete") {
            const confirmed = await shell.showConfirm({
                body: `Delete ${entry.relativePath} permanently from the vault?`,
                confirmDanger: true,
                confirmLabel: "Delete",
                title: "Delete image",
            });
            if (isStale() || !confirmed) {
                return;
            }
            await filesApi.deleteVaultFile(entry.relativePath);
            if (isStale()) {
                return;
            }
            dimensionsByPath.delete(entry.relativePath);
            if (pane.selectedPath === entry.relativePath) {
                pane.selectedPath = null;
                pane.mode = "gallery";
            }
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
            shell.notify(
                typeof error?.message === "string" && error.message.length > 0
                    ? error.message
                    : "Image file operation failed.",
                "error"
            );
        }
    }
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
