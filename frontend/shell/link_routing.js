// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Authoritative Tile App Shell external link router (`shell.openExternalLink`) handling web URLs
 * (`url`) and local OS paths (`local_path`) according to local `Settings -> File handling` link
 * handler preferences: registered plugin `link_handler` window slots, OS browser / OS file manager
 * (reveal-only), or disabled (`none`).
 */

import {
    isPluginActive,
    isValidExternalHttpUrl,
    isValidInlineLocalPath,
} from "../plugin-host/helpers.js";
import { logShellListenerError } from "./chrome_bindings.js";
import { logShellDiagnostic } from "./diagnostics.js";
import { formatShellError } from "./dom.js";
import { resolveOrSpawnHostWindow } from "./file_routing.js";

const HANDLER_EXTERNAL = "external";
const HANDLER_NONE = "none";
const PLUGIN_HANDLER_PREFIX = "plugin:";
const VALID_LINK_TARGETS = new Set(["local_path", "url"]);

/**
 * Creates the authoritative Shell link router shared by `shell.openExternalLink` across Core
 * plugins and sandboxed external plugins.
 * @param {{
 *   emit: (eventName: string, payload?: unknown) => void,
 *   getSettingsController?: () => ShellSettingsController | null,
 *   notify: (message: string, tone?: string, undoHandler?: (() => void) | null) => void,
 *   overlayController?: { showConfirm?: (spec: Record<string, unknown>) => Promise<boolean> } | null,
 *   spawnWindowByType: (typeId: string, spawnOptions?: Record<string, unknown>) => TileWindowRecord | null,
 *   state: ShellHostState,
 *   workspaceStore: TileWorkspaceStore,
 * }} context Shell link routing dependencies.
 */
export function createShellLinkRouter(context) {
    const {
        emit,
        getSettingsController = null,
        notify,
        overlayController = null,
        spawnWindowByType,
        state,
        workspaceStore,
    } = context;
    /** @type {Set<string>} */
    const activeExternalConfirmPlugins = new Set();

    /**
     * Routes an external web URL (`"url"`) or local OS path (`"local_path"`) through the effective
     * link handler configured in `Settings -> File handling`.
     * @param {LinkTargetKind} kind Link target category (`"url"` or `"local_path"`).
     * @param {string} target Validated URL or local path string.
     * @param {ShellOpenExternalLinkOptions} [openOptions] Optional label and window placement options.
     * @param {{ hasOsLaunch?: boolean, isCore?: boolean, pluginId?: string, pluginName?: string } | null} [callerContext] Internal host-verified caller provenance.
     * @returns {Promise<boolean>}
     */
    const openExternalLink = async (kind, target, openOptions = {}, callerContext = null) => {
        if (
            state.disposed ||
            !VALID_LINK_TARGETS.has(kind) ||
            typeof target !== "string" ||
            target.trim().length === 0
        ) {
            return false;
        }
        const normalizedTarget = target.trim();
        const isTargetValid =
            kind === "url"
                ? isValidExternalHttpUrl(normalizedTarget)
                : isValidInlineLocalPath(normalizedTarget);
        if (!isTargetValid) {
            notify(
                kind === "url"
                    ? "External URL must be a valid HTTP or HTTPS address."
                    : "Local path must be an absolute, home, or file:/// path without traversal.",
                "error"
            );
            return false;
        }
        const initialEpoch = state.activeVaultEpoch;

        if (
            (!Array.isArray(state.linkHandlers) || state.linkHandlers.length === 0) &&
            typeof state.transport?.listLinkHandlers === "function"
        ) {
            try {
                const loaded = await state.transport.listLinkHandlers();
                if (state.disposed || state.activeVaultEpoch !== initialEpoch) {
                    return false;
                }
                if (Array.isArray(loaded)) {
                    state.linkHandlers = loaded;
                    getSettingsController?.()?.setLinkHandlers?.(loaded);
                }
            } catch (error) {
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    "shell.link_routing.list_handlers_failed",
                    { error: formatShellError(error), kind },
                    null
                );
                if (state.disposed || state.activeVaultEpoch !== initialEpoch) {
                    return false;
                }
            }
        }

        const resolved = resolveEffectiveLinkHandler(kind, state);
        if (resolved.handler === HANDLER_NONE) {
            notify(formatDisabledLinkNotice(kind), "info");
            return false;
        }
        if (resolved.handler.startsWith(PLUGIN_HANDLER_PREFIX)) {
            const pluginId = resolved.handler.slice(PLUGIN_HANDLER_PREFIX.length).trim();
            const openedInPlugin = dispatchLinkToPluginWindow(
                kind,
                normalizedTarget,
                pluginId,
                openOptions,
                { emit, spawnWindowByType, state, workspaceStore }
            );
            if (openedInPlugin) {
                return true;
            }
            if (resolved.explicitlyConfigured) {
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    "shell.link_routing.plugin_unavailable",
                    { kind, pluginId },
                    null
                );
                notify("The configured link handler plugin is unavailable.", "warn");
                return false;
            }
        }
        if (callerContext && !callerContext.isCore && !callerContext.hasOsLaunch) {
            if (typeof overlayController?.showConfirm !== "function") {
                return false;
            }
            const callerPluginId = String(callerContext.pluginId ?? "");
            if (callerPluginId && activeExternalConfirmPlugins.has(callerPluginId)) {
                return false;
            }
            const pluginLabel =
                typeof callerContext.pluginName === "string" &&
                callerContext.pluginName.trim().length > 0
                    ? callerContext.pluginName.trim()
                    : callerPluginId || "External plugin";
            if (callerPluginId) {
                activeExternalConfirmPlugins.add(callerPluginId);
            }
            let confirmed = false;
            try {
                confirmed = await overlayController.showConfirm({
                    body:
                        kind === "url"
                            ? `Plugin "${pluginLabel}" wants to open this web address in your system browser:\n${normalizedTarget}`
                            : `Plugin "${pluginLabel}" wants to reveal this local path in your system file manager:\n${normalizedTarget}`,
                    cancelLabel: "Cancel",
                    confirmLabel: kind === "url" ? "Open link" : "Reveal path",
                    ownerPluginId: callerPluginId || undefined,
                    title: kind === "url" ? "Open external link" : "Reveal local path",
                });
            } finally {
                if (callerPluginId) {
                    activeExternalConfirmPlugins.delete(callerPluginId);
                }
            }
            if (!confirmed || state.disposed || state.activeVaultEpoch !== initialEpoch) {
                return false;
            }
            if (
                callerPluginId &&
                state.pluginDescriptors instanceof Map &&
                state.pluginDescriptors.size > 0 &&
                !isPluginActive(state.pluginDescriptors.get(callerPluginId))
            ) {
                return false;
            }
        }
        return dispatchExternalLinkToTransport(kind, normalizedTarget, state, notify, initialEpoch);
    };

    return {
        openExternalLink,
    };
}

/**
 * Invokes the active transport adapter to launch a web URL in the OS browser or reveal a local
 * path in the OS file manager (strictly reveal-only, never executing files).
 * @param {LinkTargetKind} kind Link target category.
 * @param {string} target Trimmed URL or local path.
 * @param {ShellHostState} state Shared shell host state.
 * @param {(message: string, tone?: string) => void} notify User toast notification helper.
 * @param {number} initialEpoch Captured vault epoch before async transport invocation.
 * @returns {Promise<boolean>}
 */
async function dispatchExternalLinkToTransport(kind, target, state, notify, initialEpoch) {
    const activeTransport = state.transport;
    if (kind === "url") {
        if (typeof activeTransport?.openExternalUrl !== "function") {
            logShellDiagnostic(
                state,
                "warn",
                "ui",
                "shell.link_routing.external_launch_failed",
                { kind, reason: "unsupported" },
                null
            );
            notify("Opening web URLs externally is unavailable in this environment.", "error");
            return false;
        }
        try {
            await activeTransport.openExternalUrl(target);
            return !state.disposed && state.activeVaultEpoch === initialEpoch;
        } catch (error) {
            if (!state.disposed && state.activeVaultEpoch === initialEpoch) {
                logShellDiagnostic(
                    state,
                    "warn",
                    "ui",
                    "shell.link_routing.external_launch_failed",
                    { error: formatShellError(error), kind },
                    null
                );
                notify(formatShellError(error), "error");
            }
            return false;
        }
    }

    if (typeof activeTransport?.openLocalPathInFileManager !== "function") {
        logShellDiagnostic(
            state,
            "warn",
            "ui",
            "shell.link_routing.external_launch_failed",
            { kind, reason: "unsupported" },
            null
        );
        notify(
            "Revealing local paths in the OS file manager is unavailable in this environment.",
            "error"
        );
        return false;
    }
    try {
        await activeTransport.openLocalPathInFileManager(target);
        return !state.disposed && state.activeVaultEpoch === initialEpoch;
    } catch (error) {
        if (!state.disposed && state.activeVaultEpoch === initialEpoch) {
            logShellDiagnostic(
                state,
                "warn",
                "ui",
                "shell.link_routing.external_launch_failed",
                { error: formatShellError(error), kind },
                null
            );
            notify(formatShellError(error), "error");
        }
        return false;
    }
}

/**
 * Routes a web URL or local path into a verified active plugin's declared `link_handler` Tile
 * Window slot.
 * @param {LinkTargetKind} kind Link target category.
 * @param {string} target Trimmed URL or local path.
 * @param {string} pluginId Owning plugin identifier.
 * @param {ShellOpenExternalLinkOptions} openOptions Optional label and window placement options.
 * @param {{ emit: (eventName: string, payload?: unknown) => void, spawnWindowByType: (typeId: string, spawnOptions?: Record<string, unknown>) => TileWindowRecord | null, state: ShellHostState, workspaceStore: TileWorkspaceStore }} context Dispatch dependencies.
 * @returns {boolean}
 */
function dispatchLinkToPluginWindow(kind, target, pluginId, openOptions, context) {
    const { emit, spawnWindowByType, state, workspaceStore } = context;
    if (pluginId.length === 0) {
        return false;
    }
    const descriptor = state.pluginDescriptors?.get(pluginId) ?? null;
    if (!descriptor || !isPluginActive(descriptor)) {
        return false;
    }
    const matchedHandler = resolveMatchingLinkHandlerSpec(descriptor, kind);
    if (matchedHandler === null) {
        return false;
    }

    const targetTypeId = `${pluginId}:${matchedHandler.windowSlot}`;
    const targetType = workspaceStore.getWindowType(targetTypeId);
    if (!targetType || targetType.pluginId !== pluginId) {
        return false;
    }

    const label =
        typeof openOptions?.label === "string" && openOptions.label.trim().length > 0
            ? openOptions.label.trim()
            : null;
    const openInNewWindow = Boolean(openOptions?.newWindow);
    const targetRecord = resolveOrSpawnHostWindow(
        workspaceStore,
        targetType,
        {
            launchParams: {
                kind,
                label,
                target,
            },
            newWindow: openInNewWindow,
            placement: openOptions?.placement ?? "auto",
            targetWindowId: openOptions?.targetWindowId,
        },
        spawnWindowByType
    );
    if (!targetRecord) {
        return false;
    }

    /** @type {ShellOpenLinkPayload} */
    const payload = {
        kind,
        label,
        newWindow: openInNewWindow,
        target,
        windowId: targetRecord.windowId,
    };
    if (typeof targetType.onOpenLink === "function") {
        try {
            targetType.onOpenLink(payload);
        } catch (error) {
            logShellListenerError(state, "shell:open-link", error);
        }
    }
    emit("shell:open-link", payload);
    return true;
}

/**
 * Formats the concise Sentence-case notification shown when a link target is disabled (`none`).
 * @param {LinkTargetKind} kind Link target category.
 * @returns {string}
 */
function formatDisabledLinkNotice(kind) {
    return kind === "url"
        ? "Opening web URLs is disabled in File handling settings."
        : "Opening local paths is disabled in File handling settings.";
}

/**
 * Resolves the effective link handler string (`"external"`, `"none"`, or `"plugin:<id>"`) from
 * cached preferences or active plugin descriptors when preferences have not been populated.
 * @param {LinkTargetKind} kind Link target category.
 * @param {ShellHostState} state Shared shell host state.
 * @returns {{ explicitlyConfigured: boolean, handler: string }}
 */
function resolveEffectiveLinkHandler(kind, state) {
    const entries = Array.isArray(state.linkHandlers) ? state.linkHandlers : [];
    const matchedEntry = entries.find((entry) => entry?.target === kind) ?? null;
    if (matchedEntry !== null && typeof matchedEntry.effectiveHandler === "string") {
        return {
            explicitlyConfigured:
                typeof matchedEntry.configuredHandler === "string" &&
                matchedEntry.configuredHandler.length > 0,
            handler: matchedEntry.effectiveHandler,
        };
    }

    /** @type {Array<{ originRank: number, pluginId: string, priority: number }>} */
    const candidates = [];
    if (state.pluginDescriptors instanceof Map) {
        for (const descriptor of state.pluginDescriptors.values()) {
            if (!isPluginActive(descriptor)) {
                continue;
            }
            const spec = resolveMatchingLinkHandlerSpec(descriptor, kind);
            if (spec !== null) {
                candidates.push({
                    originRank: descriptor.origin === "core" ? 0 : 1,
                    pluginId: descriptor.id,
                    priority: spec.priority,
                });
            }
        }
    }
    candidates.sort((left, right) => {
        if (left.priority !== right.priority) {
            return right.priority - left.priority;
        }
        if (left.originRank !== right.originRank) {
            return left.originRank - right.originRank;
        }
        return left.pluginId.localeCompare(right.pluginId);
    });
    if (candidates.length > 0) {
        return {
            explicitlyConfigured: false,
            handler: `${PLUGIN_HANDLER_PREFIX}${candidates[0].pluginId}`,
        };
    }
    return {
        explicitlyConfigured: false,
        handler: HANDLER_EXTERNAL,
    };
}

/**
 * Returns the highest-priority valid `LinkHandlerSpec` declared on `descriptor` matching `kind`.
 * @param {PluginDescriptor} descriptor Verified plugin descriptor.
 * @param {LinkTargetKind} kind Link target category.
 * @returns {LinkHandlerSpec | null}
 */
function resolveMatchingLinkHandlerSpec(descriptor, kind) {
    if (!Array.isArray(descriptor.linkHandlers) || descriptor.linkHandlers.length === 0) {
        return null;
    }
    /** @type {LinkHandlerSpec | null} */
    let best = null;
    for (const handler of descriptor.linkHandlers) {
        if (
            !handler ||
            typeof handler.windowSlot !== "string" ||
            handler.windowSlot.trim().length === 0 ||
            !Array.isArray(handler.targets) ||
            !handler.targets.includes(kind)
        ) {
            continue;
        }
        const priority = Number.isFinite(handler.priority) ? handler.priority : 100;
        if (best === null || priority > best.priority) {
            best = {
                priority,
                targets: handler.targets,
                windowSlot: handler.windowSlot.trim(),
            };
        }
    }
    return best;
}
