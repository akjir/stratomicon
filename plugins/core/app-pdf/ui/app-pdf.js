// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Optional Core `app-pdf` plugin entry point for Stratomicon.
 *
 * Provides:
 * - Multi-window `PDF viewer` Tile Window (`app-pdf:viewer`, `window_mode multi`, `placement none`,
 *   no Ribbon icon) supporting vault PDFs and read-only host-granted `onOpenSystemFile` PDFs with
 *   Right `WindowShell` drawers (`Inspector`, `Tools`)
 * - Embedded `<stratomicon-pdf-viewer>` `file_handler` fallback custom element
 * - Unified `trimPluginMemory()` and `disposePluginRuntime()` lifecycle hooks
 */

import {
    APP_PDF_PLUGIN_ID,
    APP_PDF_VIEWER_WINDOW_TYPE_ID,
    formatByteSize,
    formatPageDimensions,
    parsePageRanges,
    parseSplitSpec,
} from "./pdf_model.js";
import { disposeAllPdfLoaders, trimAllPdfMemory } from "./pdf_source_loader.js";
import {
    StratomiconPdfViewer,
    registerPdfViewerElement,
    setPdfViewerActiveShellHandle,
} from "./pdf_viewer_element.js";
import { createPdfViewerWorkspaceController } from "./pdf_viewer_workspace.js";

registerPdfViewerElement(globalThis);

let activeActivationCount = 0;

export {
    APP_PDF_PLUGIN_ID,
    APP_PDF_VIEWER_WINDOW_TYPE_ID,
    StratomiconPdfViewer,
    formatByteSize,
    formatPageDimensions,
    parsePageRanges,
    parseSplitSpec,
    registerPdfViewerElement,
};

/**
 * Activates the optional Core `app-pdf` plugin inside the Stratomicon Tile App Shell.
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
    registerPdfViewerElement(globalObject);

    const scope = createPluginScope(context.ui, context.signal ?? null);

    activeActivationCount += 1;
    setPdfViewerActiveShellHandle(shell);
    scope.add(() => {
        activeActivationCount = Math.max(0, activeActivationCount - 1);
        if (activeActivationCount === 0) {
            setPdfViewerActiveShellHandle(null);
        }
    });

    const workspaceController = createPdfViewerWorkspaceController({
        context,
        documentObject,
        globalObject,
        onStateChanged: () => {
            if (scope.isAlive()) {
                context.state?.markDirty();
            }
        },
    });
    scope.add(() => workspaceController.dispose());

    scope.add(
        shell.mountWindowSlot(APP_PDF_VIEWER_WINDOW_TYPE_ID, {
            findWindowForVaultFile: (relativePath) =>
                workspaceController.findWindowForVaultFile(relativePath),
            mount: (windowContext) => workspaceController.mount(windowContext),
            onOpenSystemFile: (payload) => workspaceController.openSystemFile(payload),
            onOpenVaultFile: (payload) => workspaceController.openVaultFile(payload),
            ribbonVisible: false,
        })
    );

    if (typeof context.state?.registerProvider === "function") {
        scope.add(
            context.state.registerProvider({
                capture: () => workspaceController.captureState(),
                resetToDefault: () => workspaceController.resetState(),
                restore: (saved) => workspaceController.applySavedState(saved),
                version: 1,
            })
        );
    }

    if (typeof shell.watchVault === "function") {
        scope.add(
            shell.watchVault(
                {
                    debounceMs: 0,
                    extensions: [".pdf"],
                    signal: scope.signal,
                },
                (batch) => {
                    if (scope.isAlive()) {
                        handleVaultWatchBatch(workspaceController, batch);
                    }
                }
            )
        );
    } else if (typeof shell.on === "function") {
        /** @type {Array<[string, (event?: any) => void]>} */
        const fallbackTopics = [
            ["core:file:changed", (event) => workspaceController.handleVaultFileEvent(event)],
            ["core:file:moved", (event) => workspaceController.handleVaultFileEvent(event)],
            ["core:folder:renamed", (event) => workspaceController.handleVaultFileEvent(event)],
            ["core:folder:deleted", (event) => workspaceController.handleVaultFileEvent(event)],
            ["core:index:rebuilt", () => void workspaceController.refreshVaultPdfs({ bustCache: true })],
            ["core:sync:completed", () => void workspaceController.refreshVaultPdfs({ bustCache: true })],
            ["core:resync", () => void workspaceController.refreshVaultPdfs({ bustCache: true })],
            [
                "core:vault:opened",
                () => {
                    void workspaceController.refreshWasmAvailability();
                    void workspaceController.refreshVaultPdfs();
                },
            ],
            ["core:vault:closed", () => workspaceController.handleVaultClosed()],
        ];
        for (const [topic, handler] of fallbackTopics) {
            scope.add(shell.on(topic, handler));
        }
    }

    if (typeof shell.on === "function") {
        scope.add(
            shell.on("plugins:changed", () => void workspaceController.refreshWasmAvailability())
        );
    }

    await workspaceController.refreshWasmAvailability();
    return { dispose: scope.dispose, trimMemory: trimPluginMemory };
}

/**
 * Tears down lazy managed PDF loaders on lazy-module unload while preserving live `PDF viewer`
 * Tile Windows whenever an `activate()` session remains active.
 */
export function disposePluginRuntime() {
    if (activeActivationCount > 0) {
        disposeAllPdfLoaders("lazy");
        return;
    }
    setPdfViewerActiveShellHandle(null);
    disposeAllPdfLoaders(null);
}

/**
 * Reclaims active PDF preview iframes (`about:blank`) and Blob URLs while preserving paths
 * for automatic `visibilitychange` restoration.
 */
export function trimPluginMemory() {
    trimAllPdfMemory();
}

/**
 * Creates a disposable plugin lifecycle scope using `ui.dom.createDisposableScope` when present,
 * falling back to a minimal abort-bound scope for bare unit-test mocks.
 * @param {Readonly<StratomiconUiApi> | null | undefined} ui Optional host UI kit.
 * @param {AbortSignal | null} parentSignal Optional parent lifecycle signal.
 */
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

/**
 * Routes one coalesced `shell.watchVault` lifecycle batch into the PDF viewer workspace controller.
 * @param {ReturnType<typeof createPdfViewerWorkspaceController>} workspaceController Active workspace controller.
 * @param {Readonly<PluginVaultWatchBatch>} batch Coalesced vault lifecycle batch.
 */
function handleVaultWatchBatch(workspaceController, batch) {
    if (batch.kind === "vault_opened") {
        void workspaceController.refreshWasmAvailability();
        void workspaceController.refreshVaultPdfs();
        return;
    }
    if (batch.kind === "vault_closed") {
        workspaceController.handleVaultClosed();
        return;
    }
    if (batch.kind === "full") {
        for (const envelope of batch.events) {
            const eventType = envelope?.event?.type ?? null;
            if (
                eventType === "vault_file_moved" ||
                eventType === "folder_renamed" ||
                eventType === "folder_deleted"
            ) {
                workspaceController.handleVaultFileEvent(envelope);
            }
        }
        void workspaceController.refreshVaultPdfs({ bustCache: batch.bustCache });
        return;
    }
    if (batch.events.length > 0) {
        for (const envelope of batch.events) {
            workspaceController.handleVaultFileEvent(envelope);
        }
        return;
    }
    for (const relativePath of batch.changedPaths) {
        workspaceController.handleVaultFileEvent({ relativePath, type: "vault_file_changed" });
    }
}
