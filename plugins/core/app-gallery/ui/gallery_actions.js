// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Epoch-guarded binary image import, desktop OS file drop, and validated CRUD prompt actions
 * for Stratomicon's single-window `app-gallery` plugin.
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
} from "./gallery_model.js";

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
 *   onOpenVaultImage: (pane: any, relativePath: string, newWindow?: boolean) => void,
 *   onStateChanged: () => void,
 *   refreshVaultImages: () => Promise<void>,
 *   shell: Readonly<ShellPluginApi>,
 *   syncWindowView: (pane: any) => void,
 * }} GalleryActionDeps
 */

/**
 * Imports one or more browser `File` objects (file picker, HTML5 drop, clipboard paste) into the
 * open vault via `filesApi.createBinaryVaultFile`, guarding against oversized payloads, unsupported
 * MIME types, disposal, and cross-vault epoch switches.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Target Gallery pane.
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
 * Handles desktop Tauri OS file drops (`windowShell.onExternalFileDrop`): routes already-in-vault
 * images through Shell file handling (`onOpenVaultImage`) or imports external host files via
 * Core-only `filesApi.importVaultFile`.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Target Gallery pane.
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
        if (typeof rawPath !== "string" || !isImageRelativePath(rawPath)) {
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
        deps.syncWindowView(pane);
        deps.onOpenVaultImage(pane, selectedTarget, false);
        deps.onStateChanged();
        return;
    }
    shell.notify("Drop supported image files to import or open them.", "info");
}

/**
 * Copies or cuts a selected vault image to the unified Shell clipboard (`stratomicon/vault-files`
 * plus `text/plain` relative-path fallback).
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {VaultFileEntry} entry Selected vault image entry.
 * @param {"copy" | "cut"} effect Clipboard effect.
 * @returns {Promise<boolean>}
 */
export async function copyOrCutGalleryImage(deps, entry, effect) {
    const { shell } = deps;
    if (deps.isDisposed() || !entry || typeof entry.relativePath !== "string") {
        return false;
    }
    if (typeof shell.clipboard?.write !== "function") {
        return false;
    }
    const info = await shell.clipboard.write({
        dataByType: {
            "stratomicon/vault-files": {
                entries: [
                    {
                        isDir: false,
                        mimeType: entry.mimeType ?? null,
                        relativePath: entry.relativePath,
                    },
                ],
            },
            "text/plain": entry.relativePath,
        },
        effect,
        types: ["stratomicon/vault-files", "text/plain"],
    });
    if (info !== null && !deps.isDisposed()) {
        shell.notify(
            effect === "cut" ? `Cut ${entry.fileName}.` : `Copied ${entry.fileName}.`,
            "info"
        );
        return true;
    }
    return false;
}

/**
 * Pastes vault images (copy or move on cut) or external OS image files into the active gallery folder.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Target Gallery pane.
 * @param {ClipboardPayload | null} [explicitPayload] Optional pre-read clipboard payload.
 * @returns {Promise<{ accepted: boolean, consumeCut: boolean, effect: "copy" | "cut" | "none" }>}
 */
export async function pasteIntoGallery(deps, pane, explicitPayload = null) {
    const { dimensionsByPath, filesApi, shell } = deps;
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
        const imageEntries = vaultEntries.filter(
            (entry) =>
                entry &&
                !entry.isDir &&
                typeof entry.relativePath === "string" &&
                isImageRelativePath(entry.relativePath)
        );
        if (imageEntries.length > 0) {
            const isCut = payload.effect === "cut";
            const workingPaths = new Set(deps.getAllVaultPaths());
            let changedCount = 0;
            let failedCount = 0;
            /** @type {string | null} */
            let lastTarget = null;
            for (const entry of imageEntries) {
                if (isStale()) {
                    return none;
                }
                const fileName = extractFileName(entry.relativePath);
                const destFolder =
                    pane.activeFolder !== null
                        ? pane.activeFolder
                        : extractParentFolder(entry.relativePath);
                if (isCut) {
                    const desiredPath = destFolder ? `${destFolder}/${fileName}` : fileName;
                    if (desiredPath === entry.relativePath) {
                        continue;
                    }
                    const targetPath = buildUniqueImportTargetPath(workingPaths, destFolder, fileName);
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
                        shell.notify(
                            typeof error?.message === "string" && error.message.length > 0
                                ? error.message
                                : `Could not move ${fileName}.`,
                            "error"
                        );
                    }
                } else {
                    const targetPath = buildUniqueImportTargetPath(workingPaths, destFolder, fileName);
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
                await deps.refreshVaultImages();
                if (!isStale()) {
                    shell.notify(
                        isCut
                            ? changedCount === 1
                                ? "Moved 1 image."
                                : `Moved ${changedCount} images.`
                            : changedCount === 1
                              ? "Pasted 1 image."
                              : `Pasted ${changedCount} images.`,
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
        const imagePaths = systemEntries
            .filter(
                (entry) =>
                    entry &&
                    !entry.isDir &&
                    typeof entry.path === "string" &&
                    isImageRelativePath(entry.path)
            )
            .map((entry) => entry.path);
        if (imagePaths.length > 0) {
            await handleExternalOsDrop(deps, pane, { paths: imagePaths });
            return { accepted: true, consumeCut: false, effect: "copy" };
        }
    }
    return none;
}

/**
 * Runs a validated CRUD action (`rename`, `move`, `delete`) on one vault image,
 * verifying `vaultEpoch` and pane liveness across interactive prompt/confirm awaits.
 * @param {GalleryActionDeps} deps Workspace dependencies.
 * @param {GalleryActionPaneTarget} pane Active Gallery pane.
 * @param {"rename" | "move" | "delete"} action Mutation action kind.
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
