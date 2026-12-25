// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM non-`.nom` vault file views: raw text editor, binary unsupported fallback, and plugin host container.
 */

import {
    disposeUnregisteredLazyModule,
    registerLazyPluginModule,
    registerLazyPluginMount,
    serializePluginHostPermissionsKey,
} from "./lazy_plugin_runtime.js";
import { mountSandboxedPluginIframe } from "./plugin_iframe_host.js";
import {
    createScopedPluginConfigApi,
    createScopedPluginTransport,
} from "./plugin_sandbox.js";
import { acquirePluginStylesheet } from "./plugin_style_registry.js";
import { appendPackageVersionQuery, createPluginLogApi } from "./shell_dom.js";
import { STRATOMICON_UI } from "./stratomicon-ui/index.js";

const CUSTOM_ELEMENT_TAG_PATTERN = /^[a-z][a-z0-9-]*-[a-z0-9-]+$/;

/**
 * Extracts the full relative parent folder path from a vault file path (`""` at vault root).
 * @param {unknown} relativePath Normalized relative vault file path.
 * @returns {string}
 */
export function extractVaultFolderPath(relativePath) {
    if (typeof relativePath !== "string") {
        return "";
    }
    const normalized = relativePath.replace(/\\/g, "/").trim().replace(/^\/+|\/+$/g, "");
    const slashIndex = normalized.lastIndexOf("/");
    if (slashIndex <= 0) {
        return "";
    }
    return normalized.slice(0, slashIndex);
}

/**
 * Formats a byte size into a concise Sentence-case size label.
 * @param {number} rawBytes Byte count.
 * @returns {string}
 */
export function formatVaultFileSize(rawBytes) {
    if (!Number.isFinite(rawBytes) || rawBytes < 0) {
        return "0 B";
    }
    if (rawBytes >= 1024 * 1024) {
        return `${(rawBytes / (1024 * 1024)).toFixed(2)} MiB`;
    }
    if (rawBytes >= 1024) {
        return `${(rawBytes / 1024).toFixed(1)} KiB`;
    }
    return `${Math.floor(rawBytes)} B`;
}

/**
 * Dynamically loads and mounts a plugin's registered vanilla Web Component inside `container`.
 * Verified Core plugins mount directly; external file-handler plugins always execute inside an
 * isolated `<iframe sandbox="allow-scripts">` over `plugin-bridge/1` without main-realm `import()`.
 * @param {HTMLElement} container Host mount container.
 * @param {OpenedPluginHandledFile} openedFile `OpenedVaultFileDto` with `kind === "plugin_handled"`.
 * @param {{ entrySource?: string, fetchAssetText?: MountSandboxedPluginIframeOptions["fetchAssetText"], globalObject?: StratomiconGlobalObject, handshakeTimeoutMs?: number, importModule?: (url: string) => Promise<unknown>, isCurrentEpoch?: () => boolean, isPluginActive?: (pluginId: string) => boolean, onIframeMounted?: MountSandboxedPluginIframeOptions["onIframeMounted"], onOpenExternally?: (path: string) => void, onShellEvent?: (eventName: string, handler: (payload?: any) => void) => () => void, plugin?: PluginDescriptor | null, stylesSource?: string | null, transport: StratomiconTransport | Readonly<ScopedPluginTransport>, unmountTimeoutMs?: number, vaultEpoch?: number }} options Host callbacks, staleness guards, optional verified plugin descriptor, and transport.
 * @returns {Promise<{ dispose: () => void, element?: HTMLElement | null, ready?: Promise<boolean> }>}
 */
export async function mountPluginHostView(container, openedFile, options) {
    const documentObject = container.ownerDocument;
    const globalObject = options.globalObject ?? globalThis;
    const targetPlugin = resolveFileHostPluginDescriptor(openedFile, options.plugin);
    const isCore = targetPlugin.origin === "core";
    const importModule = options.importModule ?? defaultDynamicImport;
    const tagName = String(openedFile.uiTagName ?? "");
    const mountAbortController = new AbortController();
    let disposed = false;
    let styleHandle = { release() {} };
    /** @type {PluginHostElement | null} */
    let mountedElement = null;
    let unregisterMount = () => {};

    const detachStylesheet = () => {
        styleHandle.release();
    };

    const isStale = () => {
        if (disposed) {
            return true;
        }
        if (typeof options.isCurrentEpoch === "function" && !options.isCurrentEpoch()) {
            return true;
        }
        if (
            typeof options.isPluginActive === "function" &&
            !options.isPluginActive(openedFile.pluginId)
        ) {
            return true;
        }
        return false;
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        unregisterMount();
        unregisterMount = () => {};
        try {
            mountAbortController.abort();
        } catch {
            // Continue element disposal even if an abort listener throws.
        }
        const activeElement = mountedElement;
        mountedElement = null;
        try {
            detachAndDisconnectElement(activeElement, container, globalObject, tagName);
        } finally {
            detachStylesheet();
        }
    };

    const uiEntry = openedFile.uiEntry ?? null;
    if (!CUSTOM_ELEMENT_TAG_PATTERN.test(tagName) || typeof uiEntry !== "string") {
        renderPluginUnavailableCard(
            container,
            openedFile,
            "Plugin does not provide a mountable UI component.",
            options.onOpenExternally
        );
        return { dispose };
    }

    const packageSha256 = options.plugin?.packageSha256 ?? null;
    const rawEntryUrl =
        typeof options.transport?.resolvePluginAssetUrl === "function"
            ? options.transport.resolvePluginAssetUrl(openedFile.pluginId, uiEntry)
            : null;
    const entryUrl = appendPackageVersionQuery(rawEntryUrl, packageSha256);
    if (entryUrl === null && (isCore || typeof options.entrySource !== "string")) {
        renderPluginUnavailableCard(
            container,
            openedFile,
            "Plugin UI asset URL could not be resolved.",
            options.onOpenExternally
        );
        return { dispose };
    }

    if (!isCore) {
        if (isStale()) {
            disposed = true;
            return { dispose };
        }
        const sandboxHandle = mountSandboxedPluginIframe(container, {
            documentObject,
            entryPath: uiEntry,
            entrySource: options.entrySource,
            fetchAssetText: options.fetchAssetText,
            fileCallbacks:
                typeof options.onOpenExternally === "function"
                    ? {
                          onOpenExternally: () => options.onOpenExternally(openedFile.relativePath),
                      }
                    : null,
            fileContext: {
                file: {
                    fileName: openedFile.fileName,
                    relativePath: openedFile.relativePath,
                    sizeBytes: openedFile.sizeBytes,
                },
                handler: freezeFileHandlerSpec(openedFile.handler),
                hasWasm: Boolean(openedFile.hasWasm),
                syncRules: openedFile.syncRules ?? null,
                wasmEnabled: Boolean(openedFile.wasmEnabled),
            },
            globalObject,
            handshakeTimeoutMs: options.handshakeTimeoutMs,
            isAlive: () => !disposed,
            isCurrentEpoch: options.isCurrentEpoch,
            isPluginActive: () =>
                typeof options.isPluginActive !== "function" ||
                Boolean(options.isPluginActive(openedFile.pluginId)),
            onIframeMounted: options.onIframeMounted,
            onShellEvent: options.onShellEvent,
            plugin: targetPlugin,
            stylesPath: openedFile.uiStyles ?? null,
            stylesSource: options.stylesSource,
            surface: "file_handler",
            tagName,
            title: openedFile.fileName || openedFile.relativePath,
            transport: options.transport,
            unmountTimeoutMs: options.unmountTimeoutMs,
            vaultEpoch: options.vaultEpoch ?? 0,
        });
        const disposeSandbox = () => {
            if (disposed) {
                return;
            }
            disposed = true;
            unregisterMount();
            unregisterMount = () => {};
            sandboxHandle.dispose({ immediate: true });
        };
        unregisterMount = registerLazyPluginMount(
            openedFile.pluginId,
            disposeSandbox,
            targetPlugin.origin,
            {
                hostPermissionsKey: serializePluginHostPermissionsKey(targetPlugin),
                packageSha256: targetPlugin.packageSha256 ?? null,
            }
        );
        return {
            dispose: disposeSandbox,
            element: sandboxHandle.element,
            ready: sandboxHandle.ready,
        };
    }

    if (typeof openedFile.uiStyles === "string" && openedFile.uiStyles.length > 0) {
        const rawStylesUrl = options.transport.resolvePluginAssetUrl(
            openedFile.pluginId,
            openedFile.uiStyles
        );
        const stylesUrl = appendPackageVersionQuery(rawStylesUrl, packageSha256);
        styleHandle = acquirePluginStylesheet(documentObject, openedFile.pluginId, stylesUrl);
    }

    try {
        const loadedModule = await importModule(entryUrl);
        if (isStale()) {
            disposed = true;
            mountAbortController.abort();
            disposeUnregisteredLazyModule(loadedModule, openedFile.pluginId);
            detachStylesheet();
            return { dispose };
        }
        registerLazyPluginModule(targetPlugin, loadedModule);
        unregisterMount = registerLazyPluginMount(
            openedFile.pluginId,
            dispose,
            targetPlugin.origin,
            {
                hostPermissionsKey: serializePluginHostPermissionsKey(targetPlugin),
                packageSha256: targetPlugin.packageSha256 ?? null,
            }
        );
        const element = /** @type {PluginHostElement} */ (documentObject.createElement(tagName));
        element.className = "plugin-mounted-element";
        container.replaceChildren(element);
        mountedElement = element;

        const scopedTransport = createScopedPluginTransport(options.transport, targetPlugin);
        const pluginContext = Object.freeze({
            config: createScopedPluginConfigApi(scopedTransport, targetPlugin),
            file: Object.freeze({
                fileName: openedFile.fileName,
                relativePath: openedFile.relativePath,
                sizeBytes: openedFile.sizeBytes,
            }),
            handler: freezeFileHandlerSpec(openedFile.handler),
            hasWasm: Boolean(openedFile.hasWasm),
            log: createPluginLogApi(scopedTransport, openedFile.pluginId),
            pluginId: openedFile.pluginId,
            signal: mountAbortController.signal,
            syncRules: openedFile.syncRules ?? null,
            transport: scopedTransport,
            ui: STRATOMICON_UI,
            wasmEnabled: Boolean(openedFile.wasmEnabled),
        });
        if (typeof element.setPluginContext === "function") {
            element.setPluginContext(pluginContext);
        } else {
            element.pluginContext = pluginContext;
        }
    } catch {
        const failedElement = mountedElement;
        mountedElement = null;
        unregisterMount();
        unregisterMount = () => {};
        try {
            mountAbortController.abort();
        } catch {
            // Continue mount failure cleanup even if an abort listener throws.
        }
        detachAndDisconnectElement(failedElement, container, globalObject, tagName);
        detachStylesheet();
        if (!isStale()) {
            renderPluginUnavailableCard(
                container,
                openedFile,
                "Could not load the plugin UI module.",
                options.onOpenExternally
            );
        } else {
            disposed = true;
        }
    }

    return { dispose };
}

/**
 * Renders the clear notice page for unsupported binary files with external-open controls.
 * @param {HTMLElement} container Fallback pane container.
 * @param {{ alwaysOpenExternally?: boolean, detectedType: string, extension?: string | null, fileName: string, folderPath?: string, isKnownExtension?: boolean, relativePath: string, sizeBytes: number }} openedFile Binary file metadata.
 * @param {{ onOpenExternally?: (relativePath: string) => void, onToggleAlwaysOpenExternally?: (extension: string, enabled: boolean, checkboxElement: HTMLInputElement) => void } | null | undefined} callbacks Action callbacks.
 */
export function renderBinaryUnsupportedView(container, openedFile, callbacks) {
    const documentObject = container.ownerDocument;
    const card = documentObject.createElement("section");
    card.className = "file-fallback-card";

    const heading = documentObject.createElement("h2");
    heading.className = "file-fallback-title";
    heading.textContent = openedFile.fileName || openedFile.relativePath;
    card.appendChild(heading);

    const notice = documentObject.createElement("p");
    notice.className = "file-fallback-notice";
    notice.textContent = "No plugin is installed for this binary file type.";
    card.appendChild(notice);

    const rawFolder =
        typeof openedFile.folderPath === "string"
            ? openedFile.folderPath.trim()
            : extractVaultFolderPath(openedFile.relativePath);
    const displayFolder = rawFolder.length > 0 ? rawFolder : "Vault root";

    const details = documentObject.createElement("dl");
    details.className = "file-fallback-meta";
    appendMetadataRow(documentObject, details, "Folder", displayFolder);
    appendMetadataRow(documentObject, details, "Size", formatVaultFileSize(openedFile.sizeBytes));
    appendMetadataRow(
        documentObject,
        details,
        "Detected type",
        openedFile.detectedType || "Binary data"
    );
    card.appendChild(details);

    const actions = documentObject.createElement("div");
    actions.className = "file-fallback-actions";
    const openButton = documentObject.createElement("button");
    openButton.type = "button";
    openButton.className = "btn btn-primary";
    openButton.setAttribute("data-action", "open-externally");
    openButton.textContent = "Open externally";
    openButton.addEventListener("click", () => {
        if (typeof callbacks?.onOpenExternally === "function") {
            callbacks.onOpenExternally(openedFile.relativePath);
        }
    });
    actions.appendChild(openButton);

    const canConfigureExternal =
        Boolean(openedFile.isKnownExtension) &&
        typeof openedFile.extension === "string" &&
        openedFile.extension.length > 0 &&
        typeof callbacks?.onToggleAlwaysOpenExternally === "function";
    if (canConfigureExternal) {
        const extension = openedFile.extension;
        const alwaysLabel = documentObject.createElement("label");
        alwaysLabel.className = "file-fallback-checkbox";

        const alwaysCheckbox = documentObject.createElement("input");
        alwaysCheckbox.type = "checkbox";
        alwaysCheckbox.checked = Boolean(openedFile.alwaysOpenExternally);
        alwaysCheckbox.setAttribute("data-action", "always-open-externally");
        alwaysCheckbox.setAttribute("data-extension", extension);
        alwaysCheckbox.addEventListener("change", () => {
            callbacks.onToggleAlwaysOpenExternally(
                extension,
                Boolean(alwaysCheckbox.checked),
                alwaysCheckbox
            );
        });
        alwaysLabel.appendChild(alwaysCheckbox);

        const alwaysText = documentObject.createElement("span");
        alwaysText.textContent = "Always open externally";
        alwaysLabel.appendChild(alwaysText);
        actions.appendChild(alwaysLabel);
    }

    card.appendChild(actions);

    container.replaceChildren(card);
}

/**
 * Renders a plain, unadorned raw UTF-8 text editor for non-`.nom` text files with automatic saving hooks.
 * @param {HTMLElement} container Raw text pane container.
 * @param {{ content: string, fileName: string, relativePath: string, sizeBytes: number }} openedFile Raw text file payload.
 * @param {{ onBlur?: (content: string) => void, onInput?: (content: string) => void, onOpenExternally?: (relativePath: string) => void } | null | undefined} callbacks Editor callbacks.
 * @returns {{ getContent: () => string, isDirty: () => boolean, markSaved: (savedContent: string, savedSizeBytes?: number) => void, textarea: HTMLTextAreaElement }}
 */
export function renderRawTextFileView(container, openedFile, callbacks) {
    const documentObject = container.ownerDocument;
    const shell = documentObject.createElement("section");
    shell.className = "raw-text-view";

    const header = documentObject.createElement("header");
    header.className = "raw-text-header";

    const infoGroup = documentObject.createElement("div");
    infoGroup.className = "raw-text-info";

    const title = documentObject.createElement("h2");
    title.className = "raw-text-title";
    title.textContent = openedFile.fileName || openedFile.relativePath;
    infoGroup.appendChild(title);

    const pathMeta = documentObject.createElement("span");
    pathMeta.className = "raw-text-meta";
    pathMeta.textContent = `${openedFile.relativePath} · ${formatVaultFileSize(openedFile.sizeBytes)}`;
    infoGroup.appendChild(pathMeta);
    header.appendChild(infoGroup);

    const controls = documentObject.createElement("div");
    controls.className = "inline-group";

    const openExternalButton = documentObject.createElement("button");
    openExternalButton.type = "button";
    openExternalButton.className = "btn btn-subtle btn-xs";
    openExternalButton.textContent = "Open externally";
    openExternalButton.addEventListener("click", () => {
        if (typeof callbacks?.onOpenExternally === "function") {
            callbacks.onOpenExternally(openedFile.relativePath);
        }
    });
    controls.appendChild(openExternalButton);

    header.appendChild(controls);
    shell.appendChild(header);

    const textarea = documentObject.createElement("textarea");
    textarea.className = "raw-text-editor";
    textarea.setAttribute("spellcheck", "false");
    textarea.setAttribute("aria-label", `Raw text editor for ${openedFile.relativePath}`);
    let savedContent = openedFile.content ?? "";
    textarea.value = savedContent;

    const isDirty = () => textarea.value !== savedContent;

    textarea.addEventListener("input", () => {
        if (typeof callbacks?.onInput === "function") {
            callbacks.onInput(textarea.value);
        }
    });
    textarea.addEventListener("blur", () => {
        if (typeof callbacks?.onBlur === "function") {
            callbacks.onBlur(textarea.value);
        }
    });

    shell.appendChild(textarea);
    container.replaceChildren(shell);

    return {
        getContent: () => textarea.value,
        isDirty,
        markSaved(nextContent, nextSizeBytes) {
            savedContent = nextContent ?? "";
            if (Number.isFinite(nextSizeBytes)) {
                pathMeta.textContent =
                    `${openedFile.relativePath} · ${formatVaultFileSize(nextSizeBytes)}`;
            }
        },
        textarea,
    };
}

/**
 * Appends one term-value pair row to a `<dl>` metadata table.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} listElement Target `<dl>` element.
 * @param {string} label Row label.
 * @param {string} value Row value.
 */
function appendMetadataRow(documentObject, listElement, label, value) {
    const row = documentObject.createElement("div");
    row.className = "file-fallback-row";

    const term = documentObject.createElement("dt");
    term.textContent = label;
    row.appendChild(term);

    const description = documentObject.createElement("dd");
    description.textContent = value;
    row.appendChild(description);

    listElement.appendChild(row);
}

/**
 * Performs standard browser ES-module dynamic import.
 * @param {string} moduleUrl Resolved plugin script URL.
 * @returns {Promise<unknown>}
 */
function defaultDynamicImport(moduleUrl) {
    return import(moduleUrl);
}

/**
 * Detaches `activeElement` from `container` and invokes `disconnectedCallback()` only when the
 * browser Custom Elements runtime did not already fire it natively on detach.
 * @param {PluginHostElement | null} activeElement Mounted custom element instance.
 * @param {HTMLElement} container Host mount container.
 * @param {StratomiconGlobalObject} globalObject Target window or test global scope.
 * @param {string} tagName Registered custom element tag name.
 */
function detachAndDisconnectElement(activeElement, container, globalObject, tagName) {
    if (activeElement === null) {
        return;
    }
    const wasConnected = Boolean(activeElement.isConnected);
    const isNativeConnectedCustomElement =
        wasConnected &&
        typeof globalObject?.HTMLElement === "function" &&
        activeElement instanceof globalObject.HTMLElement &&
        Boolean(globalObject?.customElements?.get?.(tagName));
    if (activeElement.parentNode === container) {
        container.removeChild(activeElement);
    }
    if (!isNativeConnectedCustomElement && typeof activeElement.disconnectedCallback === "function") {
        try {
            activeElement.disconnectedCallback();
        } catch {
            // Isolate custom element teardown errors so cleanup completes cleanly.
        }
    }
}

/**
 * Clones and freezes a `FileHandlerSpec` including its `extensions` and `mimeTypes` arrays.
 * @param {FileHandlerSpec | null | undefined} handler Source file handler specification.
 * @returns {Readonly<FileHandlerSpec>}
 */
function freezeFileHandlerSpec(handler) {
    return /** @type {Readonly<FileHandlerSpec>} */ (
        Object.freeze({
            extensions: Object.freeze(
                Array.isArray(handler?.extensions) ? [...handler.extensions] : []
            ),
            mimeTypes: Object.freeze(
                Array.isArray(handler?.mimeTypes) ? [...handler.mimeTypes] : []
            ),
            mode: String(handler?.mode ?? "view"),
            priority: Number.isFinite(handler?.priority) ? handler.priority : 100,
        })
    );
}

/**
 * Renders a fallback notice when a plugin UI module cannot be mounted.
 * @param {HTMLElement} container Host container.
 * @param {OpenedPluginHandledFile} openedFile Plugin-handled file metadata.
 * @param {string} reason Concise Sentence-case error note.
 * @param {((relativePath: string) => void) | undefined} onOpenExternally Optional external launcher callback.
 */
function renderPluginUnavailableCard(container, openedFile, reason, onOpenExternally) {
    const documentObject = container.ownerDocument;
    const card = documentObject.createElement("section");
    card.className = "file-fallback-card";

    const heading = documentObject.createElement("h2");
    heading.className = "file-fallback-title";
    heading.textContent = openedFile.fileName || openedFile.relativePath;
    card.appendChild(heading);

    const message = documentObject.createElement("p");
    message.className = "file-fallback-notice";
    message.textContent = reason;
    card.appendChild(message);

    if (typeof onOpenExternally === "function") {
        const openButton = documentObject.createElement("button");
        openButton.type = "button";
        openButton.className = "btn btn-primary";
        openButton.textContent = "Open externally";
        openButton.addEventListener("click", () => {
            onOpenExternally(openedFile.relativePath);
        });
        card.appendChild(openButton);
    }

    container.replaceChildren(card);
}

/**
 * Resolves the verified plugin descriptor used to scope a file-handler Web Component context.
 * @param {OpenedPluginHandledFile} openedFile Classified file payload.
 * @param {PluginDescriptor | null | undefined} explicitPlugin Verified descriptor supplied by the Shell.
 * @returns {{ approvedHostPermissions?: Array<string>, id: string, name?: string, origin: string, packageSha256?: string | null, permissions: Array<string> }}
 */
function resolveFileHostPluginDescriptor(openedFile, explicitPlugin) {
    if (explicitPlugin && explicitPlugin.id === openedFile.pluginId) {
        return {
            approvedHostPermissions: Array.isArray(explicitPlugin.approvedHostPermissions)
                ? [...explicitPlugin.approvedHostPermissions]
                : [],
            id: explicitPlugin.id,
            name: explicitPlugin.name ?? explicitPlugin.id,
            origin: explicitPlugin.origin ?? "external",
            packageSha256: explicitPlugin.packageSha256 ?? null,
            permissions: Array.isArray(explicitPlugin.permissions)
                ? explicitPlugin.permissions
                : [],
        };
    }
    return {
        approvedHostPermissions: [],
        id: openedFile.pluginId,
        name: openedFile.pluginId,
        origin: "external",
        packageSha256: null,
        permissions: [],
    };
}
