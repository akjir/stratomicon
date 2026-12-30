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

    let disposed = false;
    /** @type {Array<() => void>} */
    const disposers = [];

    activeActivationCount += 1;
    setPdfViewerActiveShellHandle(shell);

    const workspaceController = createPdfViewerWorkspaceController({
        context,
        documentObject,
        globalObject,
        onStateChanged: () => {
            if (!disposed) {
                context.state?.markDirty();
            }
        },
    });

    disposers.push(
        shell.registerWindowType({
            default: false,
            description:
                "Inspect, view, and transform vault PDF files with optional sandboxed WASM tools.",
            findWindowForVaultFile: (relativePath) =>
                workspaceController.findWindowForVaultFile(relativePath),
            icon: "file-text",
            id: APP_PDF_VIEWER_WINDOW_TYPE_ID,
            minHeight: 260,
            minWidth: 360,
            mount: (windowContext) => workspaceController.mount(windowContext),
            onOpenSystemFile: (payload) => workspaceController.openSystemFile(payload),
            onOpenVaultFile: (payload) => workspaceController.openVaultFile(payload),
            order: 22,
            placement: "none",
            ribbonVisible: false,
            title: "PDF viewer",
            windowMode: "multi",
        })
    );

    if (typeof context.state?.registerProvider === "function") {
        disposers.push(
            context.state.registerProvider({
                capture: () => workspaceController.captureState(),
                resetToDefault: () => workspaceController.resetState(),
                restore: (saved) => workspaceController.applySavedState(saved),
                version: 1,
            })
        );
    }

    if (typeof shell.on === "function") {
        disposers.push(
            shell.on("core:file:changed", (event) =>
                workspaceController.handleVaultFileEvent(event)
            ),
            shell.on("core:file:moved", (event) => workspaceController.handleVaultFileEvent(event)),
            shell.on("core:folder:renamed", (event) =>
                workspaceController.handleVaultFileEvent(event)
            ),
            shell.on("core:folder:deleted", (event) =>
                workspaceController.handleVaultFileEvent(event)
            ),
            shell.on("core:index:rebuilt", () =>
                void workspaceController.refreshVaultPdfs({ bustCache: true })
            ),
            shell.on("core:sync:completed", () =>
                void workspaceController.refreshVaultPdfs({ bustCache: true })
            ),
            shell.on("core:resync", () =>
                void workspaceController.refreshVaultPdfs({ bustCache: true })
            ),
            shell.on("core:vault:opened", () => {
                void workspaceController.refreshWasmAvailability();
                void workspaceController.refreshVaultPdfs();
            }),
            shell.on("core:vault:closed", () => workspaceController.handleVaultClosed()),
            shell.on("plugins:changed", () => void workspaceController.refreshWasmAvailability())
        );
    }

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        activeActivationCount = Math.max(0, activeActivationCount - 1);
        if (activeActivationCount === 0) {
            setPdfViewerActiveShellHandle(null);
        }
        workspaceController.dispose();
        for (const runDisposer of disposers) {
            if (typeof runDisposer === "function") {
                runDisposer();
            }
        }
        disposers.length = 0;
    };

    if (context.signal && typeof context.signal.addEventListener === "function") {
        context.signal.addEventListener("abort", dispose, { once: true });
        disposers.push(() => context.signal.removeEventListener("abort", dispose));
    }

    await workspaceController.refreshWasmAvailability();
    return { dispose, trimMemory: trimPluginMemory };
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
