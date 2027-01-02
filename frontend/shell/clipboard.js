// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-brokered Stratomicon Shell Clipboard Controller (`STRAT-PLUGIN-025`).
 *
 * Unifies cross-window Cut/Copy/Paste across Core and sandboxed External `<iframe>` plugins,
 * synchronizes cleanly with the native OS clipboard via SHA-256 freshness fingerprints, enforces
 * two-stage privacy (metadata-only `getInfo()` and `clipboard:changed`), manages per-window
 * clipboard targets, and resolves registrable contextual paste actions (`Paste as...`).
 */

import {
    readClipboardFingerprintWithFallback,
    readClipboardSnapshotWithFallback,
    validateClipboardImageBase64,
    validateClipboardText,
    writeClipboardFilesWithFallback,
    writeClipboardImageWithFallback,
    writeClipboardTextWithFallback,
} from "../shared/clipboard.js";
import {
    ClipboardItem,
    createClipboardItemFromOsSnapshot,
    createClipboardItemFromSpec,
} from "../shared/clipboard_model.js";
import {
    MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN,
    MAX_CLIPBOARD_TARGETS_PER_WINDOW,
    hasMatchingTransferType,
    matchesClipboardHints,
    normalizeClipboardActionSpec,
    normalizeClipboardPasteResult,
    normalizeTransferTypes,
    sanitizeExternalSurfaceContext,
} from "../shared/data_transfer.js";

const DEFAULT_ACTION_TIMEOUT_MS = 15_000;
const DEFAULT_PROBE_TIMEOUT_MS = 250;

const EMPTY_CLIPBOARD_INFO = Object.freeze({
    createdAtMs: 0,
    effect: /** @type {"copy"} */ ("copy"),
    hasContent: false,
    hints: Object.freeze({}),
    id: null,
    itemCount: 0,
    preview: Object.freeze({ count: 0, icon: null, label: "" }),
    revision: 0,
    sourceOrigin: /** @type {"internal"} */ ("internal"),
    sourcePluginId: null,
    sourceWindowId: null,
    types: Object.freeze([]),
});

/**
 * Creates the host-brokered Shell clipboard controller.
 * @param {{
 *   actionTimeoutMs?: number,
 *   documentObject: Document,
 *   emit: (eventName: string, payload?: unknown) => void,
 *   getTransport: () => StratomiconTransport | null,
 *   getVaultEpoch: () => number,
 *   globalObject?: StratomiconGlobalObject,
 *   isDisposed?: () => boolean,
 *   onError?: (context: string, error: unknown) => void,
 *   probeTimeoutMs?: number,
 *   workspaceStore: TileWorkspaceStore,
 * }} deps Controller dependencies.
 */
export function createShellClipboardController(deps) {
    const {
        documentObject,
        emit,
        getTransport,
        getVaultEpoch,
        globalObject = globalThis,
        isDisposed = () => false,
        onError = null,
        workspaceStore,
    } = deps;

    const actionTimeoutMs =
        typeof deps.actionTimeoutMs === "number" && deps.actionTimeoutMs > 0
            ? deps.actionTimeoutMs
            : DEFAULT_ACTION_TIMEOUT_MS;
    const probeTimeoutMs =
        typeof deps.probeTimeoutMs === "number" && deps.probeTimeoutMs > 0
            ? deps.probeTimeoutMs
            : DEFAULT_PROBE_TIMEOUT_MS;

    /** @type {ClipboardItem | null} */
    let activeItem = null;
    /** @type {string | null} */
    let activeCutPluginId = null;
    /** @type {string | null} */
    let activeCutItemId = null;
    /** @type {Readonly<ClipboardInfo> | null} */
    let pendingOsInfo = null;
    /** @type {string | null} */
    let pendingOsFingerprint = null;
    /** @type {string | null} */
    let lastSyncedOsFingerprint = null;
    let revisionCounter = 0;
    let mutationSeq = 0;
    /** @type {Promise<Readonly<ClipboardInfo>> | null} */
    let inFlightSyncPromise = null;
    /** @type {Promise<void> | null} */
    let inFlightOsWritePromise = null;
    /** @type {Set<string>} */
    const activeCutConsumptionIds = new Set();

    /** @type {Map<string, { accepts: ReadonlyArray<string>, actionId: string, icon: string | null, id: string, isCore: boolean, label: string, pluginId: string, priority: number, run: Function, surfaces: ReadonlyArray<string>, whenHints: Record<string, unknown> | null }>} */
    const registeredActions = new Map();

    /** @type {Map<string, Set<{ accepts: ReadonlyArray<string>, onCopy: Function | null, onCut: Function | null, onPaste: Function | null, onProbe: Function | null, pluginId: string, priority: number }>>} */
    const targetsByWindow = new Map();

    const nextRevision = () => {
        revisionCounter += 1;
        return revisionCounter;
    };

    const buildEmptyInfo = () =>
        Object.freeze({
            ...EMPTY_CLIPBOARD_INFO,
            revision: revisionCounter,
        });

    const getInfo = () => {
        if (pendingOsInfo !== null) {
            return pendingOsInfo;
        }
        if (activeItem !== null) {
            return activeItem.toInfo();
        }
        return buildEmptyInfo();
    };

    const buildInactiveCutState = () =>
        Object.freeze({
            active: false,
            itemId: null,
            keys: Object.freeze([]),
            revision: revisionCounter,
            sourceWindowId: null,
        });

    /**
     * Returns passive cut-target state scoped strictly to `requestingPluginId`.
     * @param {string | null} [requestingPluginId] Calling plugin ID.
     * @returns {Readonly<ClipboardCutState>}
     */
    const getCutState = (requestingPluginId = null) => {
        if (activeItem !== null && pendingOsInfo === null) {
            return activeItem.toCutState(requestingPluginId);
        }
        return buildInactiveCutState();
    };

    const syncCutStateNotifications = () => {
        const nextCutPluginId =
            pendingOsInfo === null &&
            activeItem !== null &&
            activeItem.effect === "cut" &&
            typeof activeItem.sourcePluginId === "string" &&
            activeItem.sourcePluginId.length > 0
                ? activeItem.sourcePluginId
                : null;
        const nextCutItemId =
            nextCutPluginId !== null && activeItem !== null ? activeItem.id : null;
        const prevPluginId = activeCutPluginId;
        const prevItemId = activeCutItemId;
        if (prevPluginId === nextCutPluginId && prevItemId === nextCutItemId) {
            return;
        }
        activeCutPluginId = nextCutPluginId;
        activeCutItemId = nextCutItemId;
        if (isDisposed()) {
            return;
        }
        if (prevPluginId !== null && prevPluginId !== nextCutPluginId) {
            emit(
                "clipboard:cut-changed",
                Object.freeze({
                    active: false,
                    itemId: null,
                    keys: Object.freeze([]),
                    revision: revisionCounter,
                    sourcePluginId: prevPluginId,
                    sourceWindowId: null,
                })
            );
        }
        if (nextCutPluginId !== null && activeItem !== null) {
            const cutState = activeItem.toCutState(nextCutPluginId);
            emit(
                "clipboard:cut-changed",
                Object.freeze({
                    ...cutState,
                    sourcePluginId: nextCutPluginId,
                })
            );
        }
    };

    const emitChanged = () => {
        syncCutStateNotifications();
        if (!isDisposed()) {
            emit("clipboard:changed", getInfo());
        }
    };

    const syncFromOs = () => {
        if (isDisposed()) {
            return Promise.resolve(getInfo());
        }
        if (inFlightSyncPromise !== null) {
            return inFlightSyncPromise;
        }
        const run = (async () => {
            while (inFlightOsWritePromise !== null) {
                await inFlightOsWritePromise;
                if (isDisposed()) {
                    return getInfo();
                }
            }
            const startSeq = mutationSeq;
            const transport = getTransport();
            const fp = await readClipboardFingerprintWithFallback({
                isDisposed,
                transport,
            });
            if (isDisposed() || fp === null || mutationSeq !== startSeq) {
                return getInfo();
            }
            if (fp.kind === "empty") {
                if (pendingOsInfo !== null || activeItem?.sourceOrigin === "os") {
                    pendingOsInfo = null;
                    pendingOsFingerprint = null;
                    activeItem = null;
                    lastSyncedOsFingerprint = fp.fingerprint;
                    nextRevision();
                    emitChanged();
                } else if (lastSyncedOsFingerprint === null) {
                    lastSyncedOsFingerprint = fp.fingerprint;
                }
                return getInfo();
            }
            if (fp.fingerprint === lastSyncedOsFingerprint || fp.fingerprint === pendingOsFingerprint) {
                return getInfo();
            }
            // OS clipboard changed externally outside Stratomicon: record metadata-only placeholder
            // until an explicit paste/read hydrates the bounded snapshot.
            const rev = nextRevision();
            const types =
                fp.kind === "files"
                    ? Object.freeze(["stratomicon/system-fs-entries", "text/plain"])
                    : Object.freeze(["text/plain"]);
            const label =
                fp.kind === "files"
                    ? fp.itemCount === 1
                        ? "1 external file"
                        : `${fp.itemCount} external files`
                    : "External text";
            activeItem = null;
            pendingOsFingerprint = fp.fingerprint;
            pendingOsInfo = Object.freeze({
                createdAtMs: Date.now(),
                effect: /** @type {"copy"} */ ("copy"),
                hasContent: true,
                hints: Object.freeze({
                    itemCount: fp.itemCount,
                    osKind: fp.kind,
                }),
                id: `clip-os-${rev}`,
                itemCount: fp.itemCount,
                preview: Object.freeze({
                    count: fp.itemCount,
                    icon: fp.kind === "files" ? "files" : "file-text",
                    label,
                }),
                revision: rev,
                sourceOrigin: /** @type {"os"} */ ("os"),
                sourcePluginId: null,
                sourceWindowId: null,
                types,
            });
            emitChanged();
            return pendingOsInfo;
        })();
        inFlightSyncPromise = run;
        void run.finally(() => {
            if (inFlightSyncPromise === run) {
                inFlightSyncPromise = null;
            }
        });
        return run;
    };

    const hydrateOsIfNeeded = async (hydrateOptions = {}) => {
        if (isDisposed()) {
            return null;
        }
        const skipSync = Boolean(hydrateOptions?.skipSync);
        // When pendingOsFingerprint is already known, skip the redundant fingerprint IPC round-trip
        // and hydrate directly from readClipboardSnapshotWithFallback (which includes the fingerprint).
        if (!skipSync && pendingOsFingerprint === null) {
            await syncFromOs();
            if (isDisposed()) {
                return null;
            }
        }
        const transport = getTransport();
        const shouldHydrate =
            pendingOsFingerprint !== null ||
            (activeItem === null && (transport === null || transport.kind === "http"));
        if (!shouldHydrate) {
            return activeItem;
        }
        const startSeq = mutationSeq;
        const snapshot = await readClipboardSnapshotWithFallback({
            globalObject,
            isDisposed,
            transport,
        });
        if (isDisposed()) {
            return null;
        }
        if (mutationSeq !== startSeq) {
            return activeItem;
        }
        if (snapshot === null || snapshot.kind === "empty") {
            if (pendingOsInfo !== null || activeItem?.sourceOrigin === "os") {
                pendingOsInfo = null;
                pendingOsFingerprint = null;
                activeItem = null;
                if (snapshot !== null) {
                    lastSyncedOsFingerprint = snapshot.fingerprint;
                }
                nextRevision();
                emitChanged();
            }
            return activeItem;
        }
        const rev = pendingOsInfo?.revision ?? nextRevision();
        const hydrated = createClipboardItemFromOsSnapshot(snapshot, {
            id: pendingOsInfo?.id ?? `clip-os-${rev}`,
            revision: rev,
        });
        pendingOsInfo = null;
        pendingOsFingerprint = null;
        lastSyncedOsFingerprint = snapshot.fingerprint;
        activeItem = hydrated;
        syncCutStateNotifications();
        return activeItem;
    };

    const enqueueOsWrite = (task) => {
        const chained =
            inFlightOsWritePromise === null
                ? new Promise((resolve, reject) => {
                      try {
                          Promise.resolve(task()).then(resolve, reject);
                      } catch (error) {
                          reject(error);
                      }
                  })
                : inFlightOsWritePromise.then(task, task);
        const tail = chained.then(
            () => {},
            () => {}
        );
        inFlightOsWritePromise = tail;
        void tail.finally(() => {
            if (inFlightOsWritePromise === tail) {
                inFlightOsWritePromise = null;
            }
        });
        return chained;
    };

    /**
     * Writes a typed item to the Shell clipboard and synchronizes its plain-text projection to the OS.
     * @param {unknown} rawSpec Clipboard write specification.
     * @param {{ sourcePluginId: string | null, sourceWindowId?: string | null }} writerContext Verified writer metadata.
     * @returns {Promise<Readonly<ClipboardInfo> | null>}
     */
    const write = async (rawSpec, writerContext) => {
        if (isDisposed()) {
            return null;
        }
        const rev = nextRevision();
        const built = createClipboardItemFromSpec(rawSpec, {
            id: `clip-${rev}`,
            revision: rev,
            sourcePluginId: writerContext?.sourcePluginId ?? null,
            sourceWindowId: writerContext?.sourceWindowId ?? null,
            vaultEpoch: getVaultEpoch(),
        });
        if (!built.ok || built.value === null) {
            return null;
        }
        const item = built.value;
        mutationSeq += 1;
        const writeSeq = mutationSeq;
        activeItem = item;
        pendingOsInfo = null;
        pendingOsFingerprint = null;
        emitChanged();

        const shouldSyncToOs =
            rawSpec === null ||
            typeof rawSpec !== "object" ||
            /** @type {{ syncToOs?: unknown }} */ (rawSpec).syncToOs !== false;
        const osFiles = shouldSyncToOs ? item.toOsFiles() : null;
        const osText = shouldSyncToOs ? item.toOsText() : null;
        const transport = getTransport();
        await enqueueOsWrite(async () => {
            if (isDisposed() || mutationSeq !== writeSeq || activeItem !== item) {
                return;
            }
            let wroteToOs = false;
            if (osFiles !== null && osFiles.length > 0) {
                wroteToOs = await writeClipboardFilesWithFallback(osFiles, {
                    isDisposed,
                    transport,
                });
            }
            if (
                !wroteToOs &&
                osText !== null &&
                !isDisposed() &&
                mutationSeq === writeSeq &&
                activeItem === item
            ) {
                wroteToOs = await writeClipboardTextWithFallback(osText, {
                    documentObject,
                    globalObject,
                    isDisposed,
                    transport,
                });
            }
            if (wroteToOs && !isDisposed() && mutationSeq === writeSeq && activeItem === item) {
                const fp = await readClipboardFingerprintWithFallback({
                    isDisposed,
                    transport,
                });
                if (!isDisposed() && mutationSeq === writeSeq && activeItem === item && fp !== null) {
                    lastSyncedOsFingerprint = fp.fingerprint;
                }
            } else if (
                !wroteToOs &&
                lastSyncedOsFingerprint === null &&
                !isDisposed() &&
                mutationSeq === writeSeq &&
                activeItem === item
            ) {
                // Snapshot baseline OS fingerprint so pre-existing OS content is not later mistaken
                // for a fresh external OS change when reading an internal-only clipboard item.
                const fp = await readClipboardFingerprintWithFallback({
                    isDisposed,
                    transport,
                });
                if (!isDisposed() && mutationSeq === writeSeq && activeItem === item && fp !== null) {
                    lastSyncedOsFingerprint = fp.fingerprint;
                }
            }
        });
        return item.toInfo();
    };

    /**
     * Writes a validated PNG Base64 image to the native OS clipboard (with Web ClipboardItem
     * fallback) without clobbering any structured internal Stratomicon clipboard entry.
     * @param {string} pngBase64 Canonical RFC 4648 Base64-encoded PNG image.
     * @returns {Promise<boolean>}
     */
    const writeImage = async (pngBase64) => {
        if (isDisposed() || !validateClipboardImageBase64(pngBase64).ok) {
            return false;
        }
        const writeSeq = mutationSeq;
        const transport = getTransport();
        return enqueueOsWrite(async () => {
            if (isDisposed() || mutationSeq !== writeSeq) {
                return false;
            }
            const wrote = await writeClipboardImageWithFallback(pngBase64, {
                globalObject,
                isDisposed,
                transport,
            });
            if (!wrote || isDisposed() || mutationSeq !== writeSeq) {
                return false;
            }
            const fp = await readClipboardFingerprintWithFallback({
                isDisposed,
                transport,
            });
            if (!isDisposed() && mutationSeq === writeSeq && fp !== null) {
                lastSyncedOsFingerprint = fp.fingerprint;
            }
            return !isDisposed() && mutationSeq === writeSeq;
        });
    };

    /**
     * Convenience plain-text write backing `shell.copyText` while keeping Shell and OS clipboards in sync.
     * @param {string} text Validated plain text.
     * @param {{ sourcePluginId: string | null, sourceWindowId?: string | null }} [writerContext] Optional writer metadata.
     * @returns {Promise<boolean>}
     */
    const writeText = async (text, writerContext = { sourcePluginId: null }) => {
        if (isDisposed() || typeof text !== "string") {
            return false;
        }
        if (text.length > 0 && !validateClipboardText(text).ok) {
            return false;
        }
        /** @type {ClipboardItem | null} */
        let expectedItem = null;
        if (text.length === 0) {
            mutationSeq += 1;
            activeItem = null;
            pendingOsInfo = null;
            pendingOsFingerprint = null;
            nextRevision();
            emitChanged();
        } else {
            const rev = nextRevision();
            const built = createClipboardItemFromSpec(
                {
                    effect: "copy",
                    payload: text,
                    syncToOs: false,
                    types: ["text/plain"],
                },
                {
                    id: `clip-${rev}`,
                    revision: rev,
                    sourcePluginId: writerContext?.sourcePluginId ?? null,
                    sourceWindowId: writerContext?.sourceWindowId ?? null,
                    vaultEpoch: getVaultEpoch(),
                }
            );
            if (!built.ok || built.value === null) {
                return false;
            }
            expectedItem = built.value;
            mutationSeq += 1;
            activeItem = expectedItem;
            pendingOsInfo = null;
            pendingOsFingerprint = null;
            emitChanged();
        }
        const writeSeq = mutationSeq;
        const transport = getTransport();
        return enqueueOsWrite(async () => {
            if (isDisposed() || mutationSeq !== writeSeq || activeItem !== expectedItem) {
                return false;
            }
            const wrote = await writeClipboardTextWithFallback(text, {
                documentObject,
                globalObject,
                isDisposed,
                transport,
            });
            if (!wrote || isDisposed() || mutationSeq !== writeSeq || activeItem !== expectedItem) {
                return false;
            }
            const fp = await readClipboardFingerprintWithFallback({
                isDisposed,
                transport,
            });
            if (
                !isDisposed() &&
                mutationSeq === writeSeq &&
                activeItem === expectedItem &&
                fp !== null
            ) {
                lastSyncedOsFingerprint = fp.fingerprint;
            }
            return !isDisposed() && mutationSeq === writeSeq && activeItem === expectedItem;
        });
    };

    /**
     * @param {string | null} [requestingPluginId]
     * @param {{ skipSync?: boolean }} [readOptions]
     */
    const read = async (requestingPluginId = null, readOptions = {}) => {
        const item = await hydrateOsIfNeeded(readOptions);
        if (item === null || isDisposed()) {
            return null;
        }
        return item.toPayload(requestingPluginId);
    };

    const clear = () => {
        if (activeItem === null && pendingOsInfo === null) {
            return false;
        }
        mutationSeq += 1;
        activeItem = null;
        pendingOsInfo = null;
        pendingOsFingerprint = null;
        nextRevision();
        emitChanged();
        return true;
    };

    const clearVaultScoped = () => {
        if (activeItem === null || !activeItem.isVaultScoped()) {
            return false;
        }
        mutationSeq += 1;
        activeItem = null;
        nextRevision();
        emitChanged();
        return true;
    };

    /**
     * @param {string | null} [consumedByPluginId]
     * @param {string | null} [expectedItemId]
     * @param {{ requireExpectedItemId?: boolean } | null} [consumeOptions]
     */
    const consumeCut = (
        consumedByPluginId = null,
        expectedItemId = null,
        consumeOptions = null
    ) => {
        if (activeItem === null || activeItem.effect !== "cut") {
            return false;
        }
        if (consumeOptions?.requireExpectedItemId) {
            if (
                typeof expectedItemId !== "string" ||
                expectedItemId.trim().length === 0 ||
                activeItem.id !== expectedItemId
            ) {
                return false;
            }
        } else if (
            expectedItemId !== null &&
            expectedItemId !== undefined &&
            activeItem.id !== expectedItemId
        ) {
            return false;
        }
        mutationSeq += 1;
        const consumedItem = activeItem;
        activeItem = null;
        pendingOsInfo = null;
        pendingOsFingerprint = null;
        nextRevision();

        if (!isDisposed()) {
            emit(
                "clipboard:consumed",
                Object.freeze({
                    consumedByPluginId,
                    id: consumedItem.id,
                    revision: consumedItem.revision,
                    samePluginMeta: consumedItem.samePluginMeta,
                    sourcePluginId: consumedItem.sourcePluginId,
                    sourceWindowId: consumedItem.sourceWindowId,
                    types: consumedItem.types,
                })
            );
            emitChanged();
        }
        return true;
    };

    const registerAction = (pluginId, isCore, spec) => {
        if (typeof pluginId !== "string" || pluginId.trim().length === 0) {
            return () => {};
        }
        if (spec === null || typeof spec !== "object" || typeof spec.run !== "function") {
            return () => {};
        }
        const normalized = normalizeClipboardActionSpec(spec, pluginId);
        if (!normalized.ok || normalized.value === null) {
            return () => {};
        }
        const existing = registeredActions.get(normalized.value.actionId);
        if (existing !== undefined && existing.pluginId !== pluginId) {
            return () => {};
        }
        if (!isCore && existing === undefined) {
            let ownedCount = 0;
            for (const entry of registeredActions.values()) {
                if (entry.pluginId === pluginId) {
                    ownedCount += 1;
                }
            }
            if (ownedCount >= MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN) {
                return () => {};
            }
        }
        const record = {
            ...normalized.value,
            isCore: Boolean(isCore),
            pluginId,
            run: spec.run,
        };
        registeredActions.set(record.actionId, record);
        if (!isDisposed()) {
            emit("clipboard:actions-changed");
        }

        let disposed = false;
        return () => {
            if (disposed) {
                return;
            }
            disposed = true;
            if (registeredActions.get(record.actionId) === record) {
                registeredActions.delete(record.actionId);
                if (!isDisposed()) {
                    emit("clipboard:actions-changed");
                }
            }
        };
    };

    const listRegisteredActions = () => {
        /** @type {Array<Readonly<ClipboardRegisteredActionSnapshot>>} */
        const snapshots = [];
        for (const action of registeredActions.values()) {
            snapshots.push(
                Object.freeze({
                    accepts: action.accepts,
                    actionId: action.actionId,
                    icon: action.icon,
                    id: action.id,
                    isCore: action.isCore,
                    label: action.label,
                    pluginId: action.pluginId,
                    priority: action.priority,
                    surfaces: action.surfaces,
                })
            );
        }
        snapshots.sort((left, right) => {
            if (right.priority !== left.priority) {
                return right.priority - left.priority;
            }
            if (left.isCore !== right.isCore) {
                return left.isCore ? -1 : 1;
            }
            return left.actionId.localeCompare(right.actionId);
        });
        return Object.freeze(snapshots);
    };

    /**
     * @param {string} actionId
     * @param {Record<string, any>} [surfaceContext]
     * @param {{ callerIsCore?: boolean, callerPluginId?: string | null } | null} [callerOptions]
     */
    const executeAction = async (actionId, surfaceContext = {}, callerOptions = null) => {
        if (isDisposed() || typeof actionId !== "string") {
            return normalizeClipboardPasteResult(false, "copy");
        }
        const action = registeredActions.get(actionId);
        if (!action) {
            return normalizeClipboardPasteResult(false, "copy");
        }
        const callerIsCore = callerOptions?.callerIsCore !== false;
        const callerPluginId =
            typeof callerOptions?.callerPluginId === "string" ? callerOptions.callerPluginId : null;
        if (!callerIsCore && (callerPluginId === null || action.pluginId !== callerPluginId)) {
            return normalizeClipboardPasteResult(false, "copy");
        }
        const startEpoch = getVaultEpoch();
        const payload = await read(action.pluginId);
        if (payload === null || isDisposed() || getVaultEpoch() !== startEpoch) {
            return normalizeClipboardPasteResult(false, "copy");
        }
        if (
            !hasMatchingTransferType(action.accepts, payload.types) ||
            !matchesClipboardHints(action.whenHints, payload.hints)
        ) {
            return normalizeClipboardPasteResult(false, payload.effect);
        }
        const cutLockId = payload.effect === "cut" ? payload.id : null;
        if (cutLockId !== null && activeCutConsumptionIds.has(cutLockId)) {
            return normalizeClipboardPasteResult(false, payload.effect);
        }
        if (cutLockId !== null) {
            activeCutConsumptionIds.add(cutLockId);
        }
        const deliveredSurfaceContext =
            action.isCore && callerIsCore
                ? surfaceContext
                : sanitizeExternalSurfaceContext(surfaceContext);
        try {
            const rawResult = await runWithTimeout(
                () => action.run(payload, deliveredSurfaceContext),
                actionTimeoutMs
            );
            if (isDisposed() || getVaultEpoch() !== startEpoch) {
                return normalizeClipboardPasteResult(false, payload.effect);
            }
            const normalized = normalizeClipboardPasteResult(rawResult, payload.effect);
            if (normalized.accepted && normalized.consumeCut) {
                consumeCut(action.pluginId, payload.id);
            }
            return normalized;
        } catch (error) {
            onError?.(`clipboard.action:${actionId}`, error);
            return normalizeClipboardPasteResult(false, payload.effect);
        } finally {
            if (cutLockId !== null) {
                activeCutConsumptionIds.delete(cutLockId);
            }
        }
    };

    /**
     * @param {Record<string, any>} [surfaceContext]
     * @param {{ callerIsCore?: boolean, callerPluginId?: string | null } | null} [callerOptions]
     */
    const resolvePasteMenuSync = (surfaceContext = {}, callerOptions = null) => {
        if (isDisposed()) {
            return Object.freeze([]);
        }
        const info = getInfo();
        if (!info.hasContent) {
            return Object.freeze([]);
        }
        const callerIsCore = callerOptions?.callerIsCore !== false;
        const callerPluginId =
            typeof callerOptions?.callerPluginId === "string" ? callerOptions.callerPluginId : null;
        const effectiveSurfaceContext = callerIsCore
            ? surfaceContext
            : sanitizeExternalSurfaceContext(surfaceContext);
        const surface =
            typeof effectiveSurfaceContext?.surface === "string"
                ? effectiveSurfaceContext.surface.trim()
                : "global";
        const extraAccepts = Array.isArray(effectiveSurfaceContext?.accepts)
            ? normalizeTransferTypes(effectiveSurfaceContext.accepts)
            : null;

        const matching = [];
        for (const action of registeredActions.values()) {
            if (!callerIsCore && (callerPluginId === null || action.pluginId !== callerPluginId)) {
                continue;
            }
            const surfaceMatches =
                action.surfaces.includes(surface) || action.surfaces.includes("global");
            if (!surfaceMatches) {
                continue;
            }
            if (!hasMatchingTransferType(action.accepts, info.types)) {
                continue;
            }
            if (
                extraAccepts !== null &&
                extraAccepts.length > 0 &&
                !hasMatchingTransferType(extraAccepts, action.accepts)
            ) {
                continue;
            }
            if (!matchesClipboardHints(action.whenHints, info.hints)) {
                continue;
            }
            matching.push(action);
        }

        matching.sort((left, right) => {
            if (right.priority !== left.priority) {
                return right.priority - left.priority;
            }
            if (left.isCore !== right.isCore) {
                return left.isCore ? -1 : 1;
            }
            return left.actionId.localeCompare(right.actionId);
        });

        return Object.freeze(
            matching.map((action) =>
                Object.freeze({
                    actionId: action.actionId,
                    icon: action.icon,
                    label: action.label,
                    priority: action.priority,
                    run: () => executeAction(action.actionId, effectiveSurfaceContext, callerOptions),
                })
            )
        );
    };

    /**
     * @param {Record<string, any>} [surfaceContext]
     * @param {{ callerIsCore?: boolean, callerPluginId?: string | null } | null} [callerOptions]
     */
    const resolvePasteMenu = async (surfaceContext = {}, callerOptions = null) => {
        if (isDisposed()) {
            return Object.freeze([]);
        }
        await syncFromOs();
        return resolvePasteMenuSync(surfaceContext, callerOptions);
    };

    const registerClipboardTarget = (windowId, pluginId, spec) => {
        if (
            isDisposed() ||
            typeof windowId !== "string" ||
            windowId.length === 0 ||
            spec === null ||
            typeof spec !== "object"
        ) {
            return () => {};
        }
        const accepts = normalizeTransferTypes(spec.accepts);
        const hasHandler =
            typeof spec.onCopy === "function" ||
            typeof spec.onCut === "function" ||
            typeof spec.onPaste === "function";
        if (!hasHandler) {
            return () => {};
        }
        let set = targetsByWindow.get(windowId);
        if (!set) {
            set = new Set();
            targetsByWindow.set(windowId, set);
        }
        if (set.size >= MAX_CLIPBOARD_TARGETS_PER_WINDOW) {
            return () => {};
        }
        const priority =
            typeof spec.priority === "number" && Number.isFinite(spec.priority)
                ? Math.round(spec.priority)
                : 100;
        const entry = {
            accepts,
            onCopy: typeof spec.onCopy === "function" ? spec.onCopy : null,
            onCut: typeof spec.onCut === "function" ? spec.onCut : null,
            onPaste: typeof spec.onPaste === "function" ? spec.onPaste : null,
            onProbe: typeof spec.onProbe === "function" ? spec.onProbe : null,
            pluginId: typeof pluginId === "string" ? pluginId : "",
            priority,
        };
        set.add(entry);
        let removed = false;
        return () => {
            if (removed) {
                return;
            }
            removed = true;
            set.delete(entry);
            if (set.size === 0) {
                targetsByWindow.delete(windowId);
            }
        };
    };

    const getOrderedWindowTargets = (windowId) => {
        const set = targetsByWindow.get(windowId);
        if (!set || set.size === 0) {
            return [];
        }
        return [...set].sort((left, right) => right.priority - left.priority);
    };

    const dispatchCopyToFocusedWindow = async (mode = "copy") => {
        if (isDisposed()) {
            return false;
        }
        const focusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (!focusedWindowId) {
            return false;
        }
        const startEpoch = getVaultEpoch();
        const targets = getOrderedWindowTargets(focusedWindowId);
        for (const target of targets) {
            if (isDisposed() || getVaultEpoch() !== startEpoch) {
                return false;
            }
            const handler = mode === "cut" ? target.onCut : target.onCopy;
            if (typeof handler !== "function") {
                continue;
            }
            try {
                const spec = await runWithTimeout(() => handler(), actionTimeoutMs);
                if (isDisposed() || getVaultEpoch() !== startEpoch) {
                    return false;
                }
                if (spec === null || spec === undefined || spec === false) {
                    continue;
                }
                if (spec === true) {
                    return true;
                }
                const nextSpec =
                    typeof spec === "object" && !Array.isArray(spec)
                        ? { .../** @type {Record<string, unknown>} */ (spec), effect: mode }
                        : null;
                if (nextSpec !== null) {
                    const written = await write(nextSpec, {
                        sourcePluginId: target.pluginId || null,
                        sourceWindowId: focusedWindowId,
                    });
                    if (isDisposed() || getVaultEpoch() !== startEpoch) {
                        return false;
                    }
                    if (written !== null) {
                        return true;
                    }
                }
            } catch (error) {
                onError?.(`clipboard.${mode}:${focusedWindowId}`, error);
            }
        }
        return false;
    };

    /**
     * @param {Record<string, any>} [surfaceContext]
     * @param {{ callerIsCore?: boolean, callerPluginId?: string | null } | null} [callerOptions]
     */
    const dispatchPasteToFocusedWindow = async (surfaceContext = {}, callerOptions = null) => {
        if (isDisposed()) {
            return normalizeClipboardPasteResult(false, "copy");
        }
        const focusedWindowId = workspaceStore.getActiveWorkspace()?.focusedWindowId ?? null;
        if (!focusedWindowId) {
            return normalizeClipboardPasteResult(false, "copy");
        }
        const startEpoch = getVaultEpoch();
        const callerIsCore = callerOptions?.callerIsCore !== false;
        const callerPluginId =
            typeof callerOptions?.callerPluginId === "string" ? callerOptions.callerPluginId : null;
        const deliveredSurfaceContext = callerIsCore
            ? surfaceContext
            : sanitizeExternalSurfaceContext(surfaceContext);
        const info = await syncFromOs();
        if (!info.hasContent || isDisposed() || getVaultEpoch() !== startEpoch) {
            return normalizeClipboardPasteResult(false, "copy");
        }
        const targets = getOrderedWindowTargets(focusedWindowId);
        for (const target of targets) {
            if (isDisposed() || getVaultEpoch() !== startEpoch) {
                return normalizeClipboardPasteResult(false, info.effect);
            }
            if (typeof target.onPaste !== "function") {
                continue;
            }
            if (!callerIsCore && (callerPluginId === null || target.pluginId !== callerPluginId)) {
                continue;
            }
            if (target.accepts.length > 0 && !hasMatchingTransferType(target.accepts, info.types)) {
                continue;
            }
            const probeFn = target.onProbe;
            if (typeof probeFn === "function") {
                try {
                    const accepted = await runWithTimeout(
                        () => probeFn(info, deliveredSurfaceContext),
                        probeTimeoutMs
                    );
                    if (isDisposed() || getVaultEpoch() !== startEpoch) {
                        return normalizeClipboardPasteResult(false, info.effect);
                    }
                    if (!accepted) {
                        continue;
                    }
                } catch {
                    if (isDisposed() || getVaultEpoch() !== startEpoch) {
                        return normalizeClipboardPasteResult(false, info.effect);
                    }
                    continue;
                }
            }
            const payload = await read(target.pluginId || null, { skipSync: true });
            if (payload === null || isDisposed() || getVaultEpoch() !== startEpoch) {
                return normalizeClipboardPasteResult(false, "copy");
            }
            const cutLockId = payload.effect === "cut" ? payload.id : null;
            if (cutLockId !== null && activeCutConsumptionIds.has(cutLockId)) {
                return normalizeClipboardPasteResult(false, payload.effect);
            }
            if (cutLockId !== null) {
                activeCutConsumptionIds.add(cutLockId);
            }
            const pasteFn = target.onPaste;
            try {
                const rawResult = await runWithTimeout(
                    () => pasteFn(payload, deliveredSurfaceContext),
                    actionTimeoutMs
                );
                if (isDisposed() || getVaultEpoch() !== startEpoch) {
                    return normalizeClipboardPasteResult(false, payload.effect);
                }
                const normalized = normalizeClipboardPasteResult(rawResult, payload.effect);
                if (normalized.accepted) {
                    if (normalized.consumeCut) {
                        consumeCut(target.pluginId || null, payload.id);
                    }
                    return normalized;
                }
            } catch (error) {
                onError?.(`clipboard.paste:${focusedWindowId}`, error);
                if (isDisposed() || getVaultEpoch() !== startEpoch) {
                    return normalizeClipboardPasteResult(false, payload.effect);
                }
            } finally {
                if (cutLockId !== null) {
                    activeCutConsumptionIds.delete(cutLockId);
                }
            }
        }
        return normalizeClipboardPasteResult(false, info.effect);
    };

    const onVaultEpochChanged = (nextVaultEpoch) => {
        if (activeItem !== null && activeItem.isVaultScoped() && activeItem.vaultEpoch !== nextVaultEpoch) {
            mutationSeq += 1;
            activeItem = null;
            nextRevision();
            emitChanged();
        }
    };

    const unregisterWindow = (windowId) => {
        targetsByWindow.delete(windowId);
    };

    const unregisterPlugin = (pluginId) => {
        if (typeof pluginId !== "string" || pluginId.length === 0) {
            return;
        }
        let removedActions = false;
        for (const [actionId, entry] of [...registeredActions.entries()]) {
            if (entry.pluginId === pluginId) {
                registeredActions.delete(actionId);
                removedActions = true;
            }
        }
        if (removedActions && !isDisposed()) {
            emit("clipboard:actions-changed");
        }
        for (const [windowId, set] of [...targetsByWindow.entries()]) {
            for (const target of [...set]) {
                if (target.pluginId === pluginId) {
                    set.delete(target);
                }
            }
            if (set.size === 0) {
                targetsByWindow.delete(windowId);
            }
        }
        if (activeItem !== null && activeItem.sourcePluginId === pluginId) {
            mutationSeq += 1;
            activeItem = null;
            nextRevision();
            emitChanged();
        }
    };

    const dispose = () => {
        mutationSeq += 1;
        inFlightSyncPromise = null;
        inFlightOsWritePromise = null;
        activeCutConsumptionIds.clear();
        registeredActions.clear();
        targetsByWindow.clear();
        activeItem = null;
        activeCutPluginId = null;
        activeCutItemId = null;
        pendingOsInfo = null;
        pendingOsFingerprint = null;
    };

    const getDiagnosticsSnapshot = () => {
        /** @type {Map<string, { clipboardActions: number, clipboardTargets: number }>} */
        const countsByPlugin = new Map();
        const ensureBucket = (pluginId) => {
            let bucket = countsByPlugin.get(pluginId);
            if (!bucket) {
                bucket = { clipboardActions: 0, clipboardTargets: 0 };
                countsByPlugin.set(pluginId, bucket);
            }
            return bucket;
        };
        for (const action of registeredActions.values()) {
            if (typeof action.pluginId === "string" && action.pluginId.length > 0) {
                ensureBucket(action.pluginId).clipboardActions += 1;
            }
        }
        for (const targetSet of targetsByWindow.values()) {
            for (const target of targetSet) {
                if (typeof target.pluginId === "string" && target.pluginId.length > 0) {
                    ensureBucket(target.pluginId).clipboardTargets += 1;
                }
            }
        }
        return countsByPlugin;
    };

    return Object.freeze({
        clear,
        clearVaultScoped,
        consumeCut,
        dispatchCopyToFocusedWindow,
        dispatchPasteToFocusedWindow,
        dispose,
        executeAction,
        getCutState,
        getDiagnosticsSnapshot,
        getInfo,
        listRegisteredActions,
        onVaultEpochChanged,
        read,
        registerAction,
        registerClipboardTarget,
        resolvePasteMenu,
        resolvePasteMenuSync,
        syncFromOs,
        unregisterPlugin,
        unregisterWindow,
        write,
        writeImage,
        writeText,
    });
}

/**
 * Executes an async or sync callback under a bounded fail-closed timeout without leaking timers.
 * @template T
 * @param {() => Promise<T> | T} callback Target operation.
 * @param {number} timeoutMs Maximum milliseconds to wait.
 * @returns {Promise<T>}
 */
function runWithTimeout(callback, timeoutMs) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
            if (!settled) {
                settled = true;
                reject(new Error(`Clipboard operation timed out after ${timeoutMs}ms.`));
            }
        }, timeoutMs);
        /** @type {any} */ (timer)?.unref?.();
        Promise.resolve()
            .then(callback)
            .then(
                (value) => {
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        resolve(value);
                    }
                },
                (error) => {
                    if (!settled) {
                        settled = true;
                        clearTimeout(timer);
                        reject(error);
                    }
                }
            );
    });
}
