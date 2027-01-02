// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Optional Core `app-screenshot` plugin entry point for Stratomicon (`0.1.0`, `requires app-media`).
 *
 * Provides:
 * - Ribbon action (`capture`, icon `camera`, top placement, order `25`)
 * - Command Palette command (`app-screenshot:capture`, shortcut `Alt+Shift+S`)
 * - Single-instance Omasnap-style full-viewport selection overlay (`screenshot_overlay.js`)
 * - Vault PNG saving into configurable `save_folder` + collision-free timestamped naming
 * - Floating bottom-right timed preview overlay (`screenshot_preview_card.js`) with Copy
 *   (OS PNG pixels + internal Shell vault-file clipboard) and Edit (`app-media:viewer` edit mode)
 * - `Settings -> Screenshot` configuration section (`screenshot-settings`)
 */

import {
    APP_SCREENSHOT_COMMAND_ID,
    APP_SCREENSHOT_PLUGIN_ID,
    APP_SCREENSHOT_RIBBON_ACTION_ID,
    APP_SCREENSHOT_SETTINGS_SECTION_ID,
    DEFAULT_SCREENSHOT_PREFERENCES,
    buildScreenshotVaultPath,
    isEditableEventTarget,
    normalizeScreenshotPreferences,
    readScreenshotPreferences,
} from "./screenshot_model.js";
import {
    collectVisibleTileWindowRects,
    openScreenshotSelectionOverlay,
    renderStructuralViewportSnapshot,
} from "./screenshot_overlay.js";
import { showScreenshotPreviewCard } from "./screenshot_preview_card.js";
import { createScreenshotSettingsController } from "./screenshot_settings_view.js";

const MAX_COLLISION_LIST_PAGES = 20;
const SCREENSHOT_LIST_PAGE_LIMIT = 200;
const SLOW_SCREENSHOT_OP_WARN_MS = 1000;

export {
    APP_SCREENSHOT_COMMAND_ID,
    APP_SCREENSHOT_PLUGIN_ID,
    APP_SCREENSHOT_RIBBON_ACTION_ID,
    APP_SCREENSHOT_SETTINGS_SECTION_ID,
    DEFAULT_SCREENSHOT_PREFERENCES,
};

/**
 * Activates the optional Core `app-screenshot` plugin inside the Stratomicon Tile App Shell.
 * @param {ShellPluginContext} context Host-supplied plugin context.
 * @returns {Promise<{ dispose: () => void, trimMemory: () => void }>}
 */
export async function activate(context) {
    if (context.signal?.aborted) {
        return { dispose() {}, trimMemory() {} };
    }

    const documentObject = context.documentObject ?? globalThis.document;
    const globalObject = context.globalObject ?? globalThis;
    const shell = context.shell;
    const transport = context.transport;
    const filesApi = context.files ?? null;
    const scope = createPluginScope(context.ui, context.signal ?? null);

    let preferencesGeneration = 0;
    let captureInFlight = false;
    /** @type {import("./screenshot_model.js").ScreenshotPreferences} */
    let preferences = { ...DEFAULT_SCREENSHOT_PREFERENCES };
    /** @type {{ dispose: () => void, root: HTMLElement } | null} */
    let activeOverlay = null;
    /** @type {{ dispose: () => void, root: HTMLElement } | null} */
    let activePreviewCard = null;
    /** @type {import("./screenshot_model.js").PixelRect | null} */
    let lastCapturedRegion = null;

    const dismissPreviewCard = () => {
        if (activePreviewCard !== null) {
            const cardHandle = activePreviewCard;
            activePreviewCard = null;
            cardHandle.dispose();
        }
    };

    const dismissOverlay = () => {
        if (activeOverlay !== null) {
            const overlayHandle = activeOverlay;
            activeOverlay = null;
            overlayHandle.dispose();
            shell.refreshRibbon?.();
        }
    };

    const refreshPreferences = async () => {
        if (!scope.isAlive() || typeof context.settings?.get !== "function") {
            return;
        }
        preferencesGeneration += 1;
        const requestGeneration = preferencesGeneration;
        const loaded = await readScreenshotPreferences(context.settings);
        if (!scope.isAlive() || requestGeneration !== preferencesGeneration || loaded === null) {
            return;
        }
        preferences = loaded;
        settingsController.sync();
    };

    const copyCapturedImageToClipboards = async (pngBase64, savedRelativePath) => {
        if (!scope.isAlive()) {
            return false;
        }
        // Populate internal Shell clipboard first without overwriting OS clipboard, then write PNG
        // pixels to the native OS clipboard so pasting works both inside .nom docs and external apps.
        if (
            savedRelativePath !== null &&
            typeof shell.clipboard?.write === "function"
        ) {
            try {
                await shell.clipboard.write({
                    dataByType: {
                        "stratomicon/vault-files": {
                            entries: [
                                {
                                    isDir: false,
                                    mimeType: "image/png",
                                    relativePath: savedRelativePath,
                                },
                            ],
                        },
                        "text/plain": savedRelativePath,
                    },
                    effect: "copy",
                    syncToOs: false,
                    types: ["stratomicon/vault-files", "text/plain"],
                });
            } catch {
                // Internal Shell clipboard sync is best-effort; continue with OS PNG write.
            }
        }
        if (typeof shell.clipboard?.writeImage === "function") {
            const copied = Boolean(await shell.clipboard.writeImage(pngBase64));
            if (copied) {
                return true;
            }
        }
        return false;
    };

    const saveScreenshotToVault = async (pngBase64, capturedVaultEpoch) => {
        const vaultSnapshot = shell.getVaultSnapshot?.() ?? null;
        if (
            !vaultSnapshot ||
            typeof filesApi?.createBinaryVaultFile !== "function"
        ) {
            return null;
        }
        const saveStartMs = nowScreenshotPerformanceMs(globalObject);
        const existingPaths = await listFolderFilePathsForCollisionCheck(
            transport,
            preferences.saveFolder
        );
        if (!scope.isAlive() || (shell.getVaultEpoch?.() ?? null) !== capturedVaultEpoch) {
            return null;
        }
        const targetPath = buildScreenshotVaultPath(existingPaths, preferences, new Date());
        const created = await filesApi.createBinaryVaultFile(targetPath, pngBase64);
        if (!scope.isAlive() || (shell.getVaultEpoch?.() ?? null) !== capturedVaultEpoch) {
            return null;
        }
        const durationMs = measureScreenshotDurationMs(globalObject, saveStartMs);
        logScreenshotTrace(
            context.log,
            "screenshot.save",
            {
                duration_ms: durationMs,
                sizeBytes: Math.floor((pngBase64.length * 3) / 4),
                status: "ok",
            },
            durationMs >= SLOW_SCREENSHOT_OP_WARN_MS ? "Slow screenshot vault save" : null
        );
        return created?.relativePath ?? targetPath;
    };

    const handleCommittedCapture = async (committed, capturedVaultEpoch) => {
        if (!scope.isAlive()) {
            return;
        }
        lastCapturedRegion = committed.region;
        const capturedWidth = committed.width;
        const capturedHeight = committed.height;
        const editImmediately = Boolean(committed.editImmediately);
        /** @type {string | null} */
        let pngBase64 = committed.pngBase64;
        /** @type {string | null} */
        let savedRelativePath = null;
        try {
            savedRelativePath = await saveScreenshotToVault(pngBase64, capturedVaultEpoch);
        } catch (error) {
            if (scope.isAlive()) {
                void context.log?.warn?.("screenshot.save_failed", {
                    reason: String(error?.code ?? error?.name ?? "save_failed"),
                });
                shell.notify("Could not save screenshot to vault.", "error");
            }
        }
        if (!scope.isAlive() || (shell.getVaultEpoch?.() ?? null) !== capturedVaultEpoch) {
            return;
        }

        let autoCopied = false;
        if (preferences.autoCopy && pngBase64 !== null) {
            autoCopied = await copyCapturedImageToClipboards(pngBase64, savedRelativePath);
        }
        if (!scope.isAlive() || (shell.getVaultEpoch?.() ?? null) !== capturedVaultEpoch) {
            return;
        }

        if (editImmediately) {
            if (savedRelativePath !== null) {
                dismissPreviewCard();
                await shell.openVaultFile(savedRelativePath, { mode: "edit" });
                return;
            }
            shell.notify(
                "No vault is open; copy the screenshot from the preview card.",
                "info"
            );
        }

        const canRereadFromVault =
            savedRelativePath !== null && typeof transport?.readVaultFileBase64 === "function";
        const previewPngBase64 = pngBase64;
        /** @type {string | null} */
        let retainedPngBase64 = canRereadFromVault ? null : pngBase64;
        pngBase64 = null;

        dismissPreviewCard();
        activePreviewCard = showScreenshotPreviewCard({
            autoCopied,
            documentObject,
            durationSeconds: preferences.previewDurationSeconds,
            globalObject,
            height: capturedHeight,
            onCopy: async () => {
                if (!scope.isAlive() || (shell.getVaultEpoch?.() ?? null) !== capturedVaultEpoch) {
                    return false;
                }
                let payloadBase64 = retainedPngBase64;
                if (
                    payloadBase64 === null &&
                    savedRelativePath !== null &&
                    typeof transport?.readVaultFileBase64 === "function"
                ) {
                    try {
                        const binaryFile = await transport.readVaultFileBase64(savedRelativePath);
                        if (
                            !scope.isAlive() ||
                            (shell.getVaultEpoch?.() ?? null) !== capturedVaultEpoch
                        ) {
                            return false;
                        }
                        if (typeof binaryFile?.bytesBase64 === "string" && binaryFile.bytesBase64.length > 0) {
                            payloadBase64 = binaryFile.bytesBase64;
                        }
                    } catch (error) {
                        void context.log?.warn?.("screenshot.reread_failed", {
                            reason: String(error?.code ?? error?.name ?? "read_failed"),
                        });
                    }
                }
                const copied =
                    typeof payloadBase64 === "string" && payloadBase64.length > 0
                        ? await copyCapturedImageToClipboards(payloadBase64, savedRelativePath)
                        : false;
                if (scope.isAlive()) {
                    shell.notify(
                        copied
                            ? "Copied screenshot to clipboard."
                            : "Could not copy screenshot to clipboard.",
                        copied ? "info" : "warn"
                    );
                }
                return copied;
            },
            onDismiss: () => {
                retainedPngBase64 = null;
                activePreviewCard = null;
            },
            onEdit:
                savedRelativePath !== null
                    ? async () => {
                          if (scope.isAlive()) {
                              await shell.openVaultFile(savedRelativePath, { mode: "edit" });
                          }
                          return true;
                      }
                    : null,
            pngBase64: previewPngBase64,
            savedRelativePath,
            width: capturedWidth,
        });
    };

    const toggleCaptureSession = async () => {
        if (!scope.isAlive()) {
            return;
        }
        // Single-instance toggle: pressing the ribbon action or shortcut while overlay is active
        // dismisses the overlay instead of screenshotting the overlay itself.
        if (activeOverlay !== null) {
            dismissOverlay();
            return;
        }
        if (captureInFlight) {
            return;
        }
        captureInFlight = true;
        const capturedVaultEpoch = shell.getVaultEpoch?.() ?? null;
        try {
            dismissPreviewCard();
            const captureStartMs = nowScreenshotPerformanceMs(globalObject);
            const tileRects = collectVisibleTileWindowRects(documentObject);
            const capturedFrame = await captureViewportFrame(
                transport,
                documentObject,
                globalObject,
                tileRects
            );
            if (!scope.isAlive() || (shell.getVaultEpoch?.() ?? null) !== capturedVaultEpoch) {
                return;
            }
            const captureDurationMs = measureScreenshotDurationMs(globalObject, captureStartMs);
            logScreenshotTrace(
                context.log,
                "screenshot.capture",
                {
                    duration_ms: captureDurationMs,
                    height: capturedFrame?.height ?? 0,
                    status: capturedFrame !== null ? "ok" : "unavailable",
                    synthetic: Boolean(capturedFrame?.synthetic),
                    width: capturedFrame?.width ?? 0,
                },
                captureDurationMs >= SLOW_SCREENSHOT_OP_WARN_MS
                    ? "Slow screenshot viewport capture"
                    : null
            );
            if (capturedFrame === null) {
                shell.notify("Screenshot capture is unavailable in this environment.", "warn");
                return;
            }
            activeOverlay = openScreenshotSelectionOverlay({
                capture: capturedFrame,
                documentObject,
                globalObject,
                lastRegion: lastCapturedRegion,
                onCancel: () => {
                    activeOverlay = null;
                    shell.refreshRibbon?.();
                },
                onCommit: (committed) => {
                    activeOverlay = null;
                    shell.refreshRibbon?.();
                    void handleCommittedCapture(committed, capturedVaultEpoch);
                },
                tileRects,
            });
            shell.refreshRibbon?.();
        } catch (error) {
            if (scope.isAlive()) {
                void context.log?.warn?.("screenshot.capture_failed", {
                    reason: String(error?.code ?? error?.name ?? "capture_failed"),
                });
                shell.notify("Could not capture screenshot.", "error");
            }
        } finally {
            captureInFlight = false;
        }
    };

    const settingsController = createScreenshotSettingsController({
        documentObject,
        getPreferences: () => preferences,
        onCaptureNow: () => {
            shell.closeSettings?.();
            void toggleCaptureSession();
        },
        onInvalidInput: (message) => {
            shell.notify(message, "warn");
        },
        onUpdatePreference: async (key, value, bucket, successMessage) => {
            if (!scope.isAlive() || typeof context.settings?.set !== "function") {
                return;
            }
            preferencesGeneration += 1;
            const requestGeneration = preferencesGeneration;
            try {
                const snapshot = await context.settings.set(key, value, { bucket });
                if (!scope.isAlive() || requestGeneration !== preferencesGeneration) {
                    return;
                }
                const updatedEntries =
                    snapshot && typeof snapshot === "object"
                        ? (snapshot.effectiveEntries ?? snapshot.bucketEntries ?? null)
                        : null;
                if (updatedEntries && typeof updatedEntries === "object") {
                    preferences = normalizeScreenshotPreferences(
                        /** @type {Record<string, unknown>} */ (updatedEntries)
                    );
                } else {
                    preferences = normalizeScreenshotPreferences({
                        ...preferences,
                        [key]: value,
                    });
                }
                settingsController.sync();
                shell.notify(successMessage, "success");
            } catch (error) {
                if (scope.isAlive()) {
                    void context.log?.warn?.("screenshot.preference_save_failed", {
                        key,
                        reason: String(error?.code ?? error?.name ?? "save_failed"),
                    });
                    settingsController.sync();
                    shell.notify("Could not save screenshot preference.", "error");
                }
            }
        },
        ui: context.ui ?? null,
    });

    if (typeof shell.registerRibbonAction === "function") {
        scope.add(
            shell.registerRibbonAction({
                icon: "camera",
                id: APP_SCREENSHOT_RIBBON_ACTION_ID,
                isActive: () => activeOverlay !== null,
                onClick: () => {
                    void toggleCaptureSession();
                },
                order: 25,
                placement: "top",
                title: "Capture screenshot",
                tooltip: "Capture screenshot (Alt+Shift+S)",
            })
        );
    }

    if (typeof shell.registerCommand === "function") {
        scope.add(
            shell.registerCommand({
                category: "Tools",
                description: "Capture a region or window screenshot and save it to the vault.",
                icon: "camera",
                id: APP_SCREENSHOT_COMMAND_ID,
                keywords: ["screenshot", "capture", "snap", "screen", "annotate"],
                run: () => {
                    void toggleCaptureSession();
                },
                shortcut: "Alt+Shift+S",
                title: "Capture screenshot",
            })
        );
    }

    if (typeof shell.registerSettingsSection === "function") {
        scope.add(
            shell.registerSettingsSection({
                id: APP_SCREENSHOT_SETTINGS_SECTION_ID,
                mount: (container) => settingsController.mount(container),
                onActivate: () => {
                    void refreshPreferences();
                },
                order: 27,
                title: "Screenshot",
            })
        );
    }

    const handleGlobalKeyDown = (event) => {
        const keyboardEvent = /** @type {KeyboardEvent} */ (event);
        if (
            !scope.isAlive() ||
            keyboardEvent.defaultPrevented ||
            !keyboardEvent.altKey ||
            !keyboardEvent.shiftKey ||
            keyboardEvent.ctrlKey ||
            keyboardEvent.metaKey
        ) {
            return;
        }
        const key = typeof keyboardEvent.key === "string" ? keyboardEvent.key.toLowerCase() : "";
        if (key !== "s") {
            return;
        }
        if (
            activeOverlay === null &&
            (isEditableEventTarget(keyboardEvent.target) ||
                shell.isModalOpen?.() === true ||
                shell.isContextMenuOpen?.() === true)
        ) {
            return;
        }
        keyboardEvent.preventDefault();
        keyboardEvent.stopPropagation();
        void toggleCaptureSession();
    };
    documentObject.addEventListener("keydown", handleGlobalKeyDown, {
        capture: true,
        signal: scope.signal ?? undefined,
    });

    if (typeof context.settings?.watch === "function") {
        scope.add(
            context.settings.watch(() => {
                if (scope.isAlive()) {
                    void refreshPreferences();
                }
            })
        );
    } else if (typeof shell.on === "function") {
        scope.add(
            shell.on("core:settings:changed", (envelope) => {
                if (isRelevantSettingsChangeEvent(envelope)) {
                    void refreshPreferences();
                }
            })
        );
    }

    if (typeof shell.on === "function") {
        scope.add(
            shell.on("core:vault:closed", () => {
                dismissOverlay();
                dismissPreviewCard();
            })
        );
    }

    scope.add(() => {
        dismissOverlay();
        dismissPreviewCard();
    });

    await refreshPreferences();

    return {
        dispose: scope.dispose,
        trimMemory() {
            dismissPreviewCard();
        },
    };
}

async function captureViewportFrame(transport, documentObject, globalObject, tileRects) {
    if (typeof transport?.captureWindowScreenshot === "function") {
        const captured = await transport.captureWindowScreenshot();
        if (
            captured &&
            typeof captured.pngBase64 === "string" &&
            captured.pngBase64.length > 0 &&
            captured.width > 0 &&
            captured.height > 0
        ) {
            return {
                height: captured.height,
                pngBase64: captured.pngBase64,
                synthetic: false,
                width: captured.width,
            };
        }
    }
    return renderStructuralViewportSnapshot(documentObject, globalObject, tileRects);
}

function createPluginScope(ui, parentSignal) {
    if (typeof ui?.dom?.createDisposableScope === "function") {
        return ui.dom.createDisposableScope(parentSignal);
    }
    const controller = new AbortController();
    /** @type {Set<() => void>} */
    const disposers = new Set();
    let disposed = Boolean(parentSignal?.aborted);
    /** @type {(() => void) | null} */
    let parentCleanup = null;
    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        parentCleanup?.();
        parentCleanup = null;
        controller.abort();
        for (const runDisposer of [...disposers].reverse()) {
            runDisposer();
        }
        disposers.clear();
    };
    if (disposed) {
        controller.abort();
    } else if (parentSignal && typeof parentSignal.addEventListener === "function") {
        parentSignal.addEventListener("abort", dispose, { once: true });
        parentCleanup = () => parentSignal.removeEventListener("abort", dispose);
    }
    return {
        add(disposer) {
            if (typeof disposer !== "function") {
                return () => {};
            }
            if (disposed) {
                disposer();
                return () => {};
            }
            disposers.add(disposer);
            return () => {
                if (disposers.delete(disposer)) {
                    disposer();
                }
            };
        },
        dispose,
        isAlive: () => !disposed && !controller.signal.aborted,
        signal: controller.signal,
    };
}

function isRelevantSettingsChangeEvent(envelope) {
    const payload =
        envelope && typeof envelope === "object" && envelope.event ? envelope.event : envelope;
    if (!payload || typeof payload !== "object") {
        return true;
    }
    const scope = payload.scope;
    if (!scope || typeof scope !== "object") {
        return true;
    }
    if (scope.kind === "plugin" && scope.name === APP_SCREENSHOT_PLUGIN_ID) {
        return true;
    }
    return Array.isArray(payload.keys) && payload.keys.length === 0;
}

async function listFolderFilePathsForCollisionCheck(transport, saveFolder) {
    /** @type {Array<string>} */
    const paths = [];
    if (typeof transport?.listVaultFilesPage === "function") {
        try {
            /** @type {string | null} */
            let cursor = null;
            for (let pageIndex = 0; pageIndex < MAX_COLLISION_LIST_PAGES; pageIndex += 1) {
                /** @type {VaultFileFilter} */
                const filter = {
                    folderPrefix: saveFolder.length > 0 ? saveFolder : null,
                    limit: SCREENSHOT_LIST_PAGE_LIMIT,
                    recursive: false,
                };
                if (cursor !== null) {
                    filter.cursor = cursor;
                }
                const page = await transport.listVaultFilesPage(filter);
                if (!page || !Array.isArray(page.items)) {
                    break;
                }
                for (const entry of page.items) {
                    if (typeof entry?.relativePath === "string") {
                        paths.push(entry.relativePath);
                    }
                }
                if (
                    !page.hasMore ||
                    typeof page.nextCursor !== "string" ||
                    page.nextCursor.length === 0
                ) {
                    break;
                }
                cursor = page.nextCursor;
            }
            return paths;
        } catch {
            return [];
        }
    }
    if (typeof transport?.listVaultFiles === "function") {
        try {
            const listed = await transport.listVaultFiles();
            if (Array.isArray(listed)) {
                for (const entry of listed) {
                    if (typeof entry?.relativePath === "string") {
                        paths.push(entry.relativePath);
                    }
                }
            }
        } catch {
            return [];
        }
    }
    return paths;
}

function logScreenshotTrace(log, event, fields, slowMessage = null) {
    if (!log) {
        return;
    }
    const isSlow = typeof slowMessage === "string" && slowMessage.length > 0;
    const logFn = isSlow ? log.warn : log.trace;
    if (typeof logFn !== "function") {
        return;
    }
    try {
        const result = logFn.call(log, event, fields, isSlow ? slowMessage : null);
        if (result && typeof result.catch === "function") {
            void result.catch(() => undefined);
        }
    } catch {
        // Logging failures must never interrupt screenshot capture or save.
    }
}

function measureScreenshotDurationMs(globalObject, startMs) {
    return Math.round(Math.max(0, nowScreenshotPerformanceMs(globalObject) - startMs) * 10) / 10;
}

function nowScreenshotPerformanceMs(globalObject) {
    if (typeof globalObject?.performance?.now === "function") {
        return globalObject.performance.now();
    }
    if (typeof globalThis.performance?.now === "function") {
        return globalThis.performance.now();
    }
    return Date.now();
}
