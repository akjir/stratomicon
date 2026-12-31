// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Per-vault shared document store for `app-base` decoupling document lifecycle state from viewport
 * views (`left` / `right` split panes). Manages unique `DocumentInstance` records by canonical key
 * (`entity:<id>` or `file:<normalizedPath>`), reference-counted `retain`/`release`, centralized
 * autosave timers, in-flight load deduplication, and subscriber broadcasts.
 */

import {
    DOCUMENT_EVENTS,
    DOCUMENT_STATES,
    createDocumentStateMachine,
} from "./document_state_machine.js";
import { normalizeVaultRelativePath } from "./workspace_helpers.js";

/**
 * @typedef {import("./document_state_machine.js").DocumentLifecycleState} DocumentLifecycleState
 * @typedef {import("./document_state_machine.js").DocumentMachineState} DocumentMachineState
 * @typedef {import("./document_state_machine.js").DocumentResourceKind} DocumentResourceKind
 * @typedef {import("./document_state_machine.js").DocumentTransitionEvent} DocumentTransitionEvent
 * @typedef {import("./document_state_machine.js").DocumentTransitionResult} DocumentTransitionResult
 */

/**
 * @typedef {{
 *   entityId?: string | null,
 *   key?: string | null,
 *   kind?: DocumentResourceKind,
 *   relativePath?: string | null,
 * }} DocumentIdentityDescriptor
 */

/**
 * @typedef {(instance: DocumentInstance, result: DocumentTransitionResult, event: DocumentTransitionEvent) => void} DocumentSubscriber
 */

/**
 * @typedef {{
 *   autoSaveTimerId: ReturnType<typeof setTimeout> | null,
 *   canAutoSave: () => boolean,
 *   clearAutoSaveTimer: () => void,
 *   close: () => DocumentTransitionResult,
 *   dirtyWhileSaving: boolean,
 *   inFlightLoadPromise: Promise<unknown> | null,
 *   inFlightLoadSeq: number,
 *   isDirty: () => boolean,
 *   key: string,
 *   loadSeq: number,
 *   refCount: number,
 *   release: (viewId: string) => { closed: boolean, refCount: number },
 *   retain: (viewId: string) => boolean,
 *   revision: string | null,
 *   saveSeq: number,
 *   scheduleAutoSave: (delayMs: number, callback: () => void) => boolean,
 *   state: Readonly<DocumentMachineState>,
 *   status: DocumentLifecycleState,
 *   subscribe: (listener: DocumentSubscriber) => () => void,
 *   transition: (event: DocumentTransitionEvent) => DocumentTransitionResult,
 *   updateMetadata: (patch: Partial<DocumentMachineState>, notify?: boolean) => boolean,
 *   vaultGeneration: number,
 *   viewIds: ReadonlySet<string>,
 * }} DocumentInstance
 */

/**
 * @typedef {{
 *   acquire: (descriptor: DocumentIdentityDescriptor | string, viewId: string) => { created: boolean, instance: DocumentInstance },
 *   closeAll: () => void,
 *   findByEntityId: (entityId: string | null | undefined) => DocumentInstance | null,
 *   findByPath: (relativePath: string | null | undefined) => DocumentInstance | null,
 *   get: (key: string) => DocumentInstance | null,
 *   getVaultGeneration: () => number,
 *   handleExternalChange: (event: {
 *     deleted?: boolean,
 *     entityId?: string | null,
 *     message?: string,
 *     relativePath?: string | null,
 *     revision?: string | null,
 *     revisionConflict?: boolean,
 *     source?: string | null,
 *   }) => { instance: DocumentInstance, result: DocumentTransitionResult } | null,
 *   listActive: () => Array<DocumentInstance>,
 *   rekey: (instance: DocumentInstance, nextIdentity: DocumentIdentityDescriptor) => boolean,
 *   release: (keyOrInstance: DocumentInstance | string | null | undefined, viewId: string) => { closed: boolean, refCount: number },
 *   resetForVaultGeneration: (nextGeneration: number) => void,
 *   retain: (key: string, viewId: string) => DocumentInstance | null,
 *   readonly size: number,
 * }} DocumentStore
 */

/**
 * Builds the canonical store key for a valid `.nom` entity ID.
 * @param {string} entityId Stable 10-char Base62 entity identifier.
 * @returns {string}
 */
export function buildEntityDocumentKey(entityId) {
    return `entity:${entityId}`;
}

/**
 * Builds the canonical store key for a path-keyed vault file or invalid `.nom` file.
 * @param {string} relativePath Vault-relative file path.
 * @returns {string}
 */
export function buildFileDocumentKey(relativePath) {
    return `file:${normalizeVaultRelativePath(relativePath)}`;
}

/**
 * Creates a centralized `DocumentStore` scoped to the active vault lifecycle generation.
 * @param {{
 *   getVaultGeneration?: () => number,
 *   onInvalidTransition?: (result: DocumentTransitionResult, event: DocumentTransitionEvent, instance: DocumentInstance) => void,
 *   timers?: {
 *     clearTimeout?: (timerId: ReturnType<typeof setTimeout>) => void,
 *     setTimeout?: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>,
 *   } | null,
 * }} [options] Optional vault-generation provider, timer overrides, and invalid-transition logger hook.
 * @returns {DocumentStore}
 */
export function createDocumentStore(options = {}) {
    let fallbackVaultGeneration = 0;
    const readVaultGeneration =
        typeof options.getVaultGeneration === "function"
            ? () => options.getVaultGeneration()
            : () => fallbackVaultGeneration;
    const onInvalidTransition =
        typeof options.onInvalidTransition === "function" ? options.onInvalidTransition : null;
    const scheduleTimer =
        typeof options.timers?.setTimeout === "function" ? options.timers.setTimeout : setTimeout;
    const cancelTimer =
        typeof options.timers?.clearTimeout === "function"
            ? options.timers.clearTimeout
            : clearTimeout;

    /** @type {Map<string, DocumentInstance>} */
    const instancesByKey = new Map();
    /** @type {Map<string, string>} */
    const keyByNormalizedPath = new Map();

    /**
     * Removes any secondary path-index pointer referencing `targetKey`.
     * @param {string} targetKey Canonical store key.
     * @param {string | null} [knownPath] Optional known relative path.
     */
    const unindexPathForKey = (targetKey, knownPath = null) => {
        if (typeof knownPath === "string" && knownPath.length > 0) {
            const normalized = normalizeVaultRelativePath(knownPath);
            if (keyByNormalizedPath.get(normalized) === targetKey) {
                keyByNormalizedPath.delete(normalized);
            }
            return;
        }
        for (const [indexedPath, mappedKey] of keyByNormalizedPath.entries()) {
            if (mappedKey === targetKey) {
                keyByNormalizedPath.delete(indexedPath);
            }
        }
    };

    /**
     * Registers or refreshes the secondary path lookup for `instance`.
     * @param {DocumentInstance} instance Open document instance.
     * @param {string | null} previousPath Previous relative path before update.
     */
    const syncPathIndex = (instance, previousPath) => {
        if (previousPath && previousPath !== instance.state.relativePath) {
            unindexPathForKey(instance.key, previousPath);
        }
        if (instance.status === DOCUMENT_STATES.CLOSED) {
            unindexPathForKey(instance.key, instance.state.relativePath);
            return;
        }
        if (
            typeof instance.state.relativePath === "string" &&
            instance.state.relativePath.length > 0
        ) {
            keyByNormalizedPath.set(
                normalizeVaultRelativePath(instance.state.relativePath),
                instance.key
            );
        }
    };

    /**
     * Evicts a closed document instance from both primary and secondary maps.
     * @param {DocumentInstance} instance Closed document instance.
     */
    const evictInstance = (instance) => {
        if (instancesByKey.get(instance.key) === instance) {
            instancesByKey.delete(instance.key);
        }
        unindexPathForKey(instance.key, instance.state.relativePath);
        unindexPathForKey(instance.key, null);
    };

    /**
     * Creates one reference-counted `DocumentInstance` registered inside this store.
     * @param {string} canonicalKey Canonical store key.
     * @param {DocumentIdentityDescriptor} descriptor Identity metadata.
     * @param {number} vaultGeneration Active vault lifecycle generation.
     * @returns {DocumentInstance}
     */
    const createManagedInstance = (canonicalKey, descriptor, vaultGeneration) => {
        const normalizedPath =
            typeof descriptor.relativePath === "string" && descriptor.relativePath.length > 0
                ? normalizeVaultRelativePath(descriptor.relativePath)
                : null;
        /** @type {Set<string>} */
        const viewIds = new Set();
        /** @type {Set<DocumentSubscriber>} */
        const subscribers = new Set();
        /** @type {ReturnType<typeof setTimeout> | null} */
        let autoSaveTimerId = null;
        /** @type {Promise<unknown> | null} */
        let inFlightLoadPromise = null;
        let inFlightLoadSeq = 0;

        /** @type {DocumentInstance} */
        let instance;

        const machine = createDocumentStateMachine({
            entityId: descriptor.entityId ?? null,
            key: canonicalKey,
            kind: descriptor.kind ?? (descriptor.entityId ? "nom_entity" : "vault_file"),
            onInvalidTransition: onInvalidTransition
                ? (result, event) => onInvalidTransition(result, event, instance)
                : undefined,
            relativePath: normalizedPath,
            vaultGeneration,
        });

        const clearAutoSaveTimer = () => {
            if (autoSaveTimerId !== null) {
                cancelTimer(autoSaveTimerId);
                autoSaveTimerId = null;
            }
        };

        const notifySubscribers = (result, event) => {
            for (const listener of [...subscribers]) {
                listener(instance, result, event);
            }
        };

        const forceClose = () => {
            clearAutoSaveTimer();
            inFlightLoadPromise = null;
            inFlightLoadSeq = 0;
            viewIds.clear();
            const closeEvent = { type: DOCUMENT_EVENTS.CLOSE, vaultGeneration };
            const result = machine.transition(closeEvent);
            evictInstance(instance);
            if (result.accepted) {
                notifySubscribers(result, closeEvent);
            }
            subscribers.clear();
            return result;
        };

        instance = {
            get autoSaveTimerId() {
                return autoSaveTimerId;
            },
            canAutoSave: () => machine.canAutoSave(),
            clearAutoSaveTimer,
            close: forceClose,
            get dirtyWhileSaving() {
                return machine.getState().dirtyWhileSaving;
            },
            get inFlightLoadPromise() {
                return inFlightLoadPromise;
            },
            set inFlightLoadPromise(value) {
                inFlightLoadPromise = value;
            },
            get inFlightLoadSeq() {
                return inFlightLoadSeq;
            },
            set inFlightLoadSeq(value) {
                inFlightLoadSeq = value;
            },
            isDirty: () => machine.isDirty(),
            get key() {
                return machine.getState().key;
            },
            get loadSeq() {
                return machine.getState().loadSeq;
            },
            get refCount() {
                return viewIds.size;
            },
            release(viewId) {
                if (typeof viewId === "string") {
                    viewIds.delete(viewId);
                }
                if (viewIds.size === 0 && machine.getState().status !== DOCUMENT_STATES.CLOSED) {
                    forceClose();
                    return { closed: true, refCount: 0 };
                }
                return {
                    closed: machine.getState().status === DOCUMENT_STATES.CLOSED,
                    refCount: viewIds.size,
                };
            },
            retain(viewId) {
                if (
                    machine.getState().status === DOCUMENT_STATES.CLOSED ||
                    typeof viewId !== "string" ||
                    viewId.length === 0
                ) {
                    return false;
                }
                viewIds.add(viewId);
                return true;
            },
            get revision() {
                return machine.getState().revision;
            },
            get saveSeq() {
                return machine.getState().saveSeq;
            },
            scheduleAutoSave(delayMs, callback) {
                clearAutoSaveTimer();
                if (
                    machine.getState().status !== DOCUMENT_STATES.DIRTY ||
                    readVaultGeneration() !== vaultGeneration
                ) {
                    return false;
                }
                const safeDelay = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 0;
                autoSaveTimerId = scheduleTimer(() => {
                    autoSaveTimerId = null;
                    if (
                        machine.getState().status === DOCUMENT_STATES.CLOSED ||
                        readVaultGeneration() !== vaultGeneration
                    ) {
                        return;
                    }
                    callback();
                }, safeDelay);
                return true;
            },
            get state() {
                return machine.getState();
            },
            get status() {
                return machine.getState().status;
            },
            subscribe(listener) {
                if (
                    typeof listener !== "function" ||
                    machine.getState().status === DOCUMENT_STATES.CLOSED
                ) {
                    return () => {};
                }
                subscribers.add(listener);
                let active = true;
                return () => {
                    if (!active) {
                        return;
                    }
                    active = false;
                    subscribers.delete(listener);
                };
            },
            transition(event) {
                const previousPath = machine.getState().relativePath;
                const result = machine.transition(event);
                if (!result.accepted) {
                    return result;
                }
                if (
                    result.toState === DOCUMENT_STATES.CLEAN ||
                    result.toState === DOCUMENT_STATES.SAVING ||
                    result.toState === DOCUMENT_STATES.CLOSED ||
                    result.toState === DOCUMENT_STATES.CONFLICT ||
                    result.toState === DOCUMENT_STATES.LOADING
                ) {
                    clearAutoSaveTimer();
                }
                if (result.toState === DOCUMENT_STATES.CLOSED) {
                    inFlightLoadPromise = null;
                    inFlightLoadSeq = 0;
                    viewIds.clear();
                    evictInstance(instance);
                    notifySubscribers(result, event);
                    subscribers.clear();
                    return result;
                }
                syncPathIndex(instance, previousPath);
                if (shouldNotifyTransition(result, event)) {
                    notifySubscribers(result, event);
                }
                return result;
            },
            updateMetadata(patch, notify = false) {
                const previousPath = machine.getState().relativePath;
                const updated = machine.updateMetadata(patch);
                if (!updated) {
                    return false;
                }
                syncPathIndex(instance, previousPath);
                if (notify) {
                    const current = machine.getState();
                    notifySubscribers(
                        {
                            accepted: true,
                            changed: false,
                            deferredExternalRevision: null,
                            eventType: "METADATA_UPDATED",
                            fromState: current.status,
                            ignoredReason: null,
                            loadSeq: current.loadSeq,
                            saveSeq: current.saveSeq,
                            toState: current.status,
                        },
                        { type: "METADATA_UPDATED" }
                    );
                }
                return true;
            },
            get vaultGeneration() {
                return vaultGeneration;
            },
            get viewIds() {
                return viewIds;
            },
        };

        instancesByKey.set(canonicalKey, instance);
        syncPathIndex(instance, null);
        return instance;
    };

    const findByEntityId = (entityId) => {
        if (typeof entityId !== "string" || entityId.length === 0) {
            return null;
        }
        return instancesByKey.get(buildEntityDocumentKey(entityId)) ?? null;
    };

    const findByPath = (relativePath) => {
        if (typeof relativePath !== "string" || relativePath.length === 0) {
            return null;
        }
        const normalized = normalizeVaultRelativePath(relativePath);
        if (normalized.length === 0) {
            return null;
        }
        const directFile = instancesByKey.get(buildFileDocumentKey(normalized));
        if (directFile) {
            return directFile;
        }
        const mappedKey = keyByNormalizedPath.get(normalized);
        return mappedKey ? (instancesByKey.get(mappedKey) ?? null) : null;
    };

    const closeAll = () => {
        for (const instance of [...instancesByKey.values()]) {
            instance.close();
        }
        instancesByKey.clear();
        keyByNormalizedPath.clear();
    };

    return {
        acquire(descriptor, viewId) {
            const normalizedDescriptor =
                typeof descriptor === "string"
                    ? { key: descriptor }
                    : (descriptor ?? {});
            const canonicalKey = resolveCanonicalKey(normalizedDescriptor);
            const currentGeneration = readVaultGeneration();

            let existing = instancesByKey.get(canonicalKey) ?? null;
            if (existing === null && normalizedDescriptor.relativePath) {
                existing = findByPath(normalizedDescriptor.relativePath);
            }
            if (
                existing !== null &&
                existing.status !== DOCUMENT_STATES.CLOSED &&
                existing.vaultGeneration === currentGeneration
            ) {
                existing.retain(viewId);
                return { created: false, instance: existing };
            }

            const created = createManagedInstance(
                canonicalKey,
                normalizedDescriptor,
                currentGeneration
            );
            created.retain(viewId);
            return { created: true, instance: created };
        },
        closeAll,
        findByEntityId,
        findByPath,
        get: (key) => instancesByKey.get(key) ?? null,
        getVaultGeneration: readVaultGeneration,
        handleExternalChange(event) {
            const target =
                (event?.entityId ? findByEntityId(event.entityId) : null) ??
                (event?.relativePath ? findByPath(event.relativePath) : null);
            if (target === null) {
                return null;
            }
            const result = target.transition({
                deleted: Boolean(event.deleted),
                entityId: event.entityId ?? target.state.entityId,
                message: event.message,
                relativePath: event.relativePath ?? target.state.relativePath,
                revision: event.revision ?? null,
                revisionConflict: Boolean(event.revisionConflict),
                source: event.source ?? null,
                type: DOCUMENT_EVENTS.EXTERNAL_CHANGE,
                vaultGeneration: readVaultGeneration(),
            });
            return { instance: target, result };
        },
        listActive: () => [...instancesByKey.values()],
        rekey(instance, nextIdentity) {
            if (
                !instance ||
                instance.status === DOCUMENT_STATES.CLOSED ||
                instancesByKey.get(instance.key) !== instance
            ) {
                return false;
            }
            const previousKey = instance.key;
            const previousPath = instance.state.relativePath;
            const nextKey = resolveCanonicalKey(nextIdentity);
            if (nextKey.length === 0) {
                return false;
            }
            if (nextKey !== previousKey) {
                const colliding = instancesByKey.get(nextKey);
                if (colliding && colliding !== instance) {
                    return false;
                }
                instancesByKey.delete(previousKey);
                unindexPathForKey(previousKey, previousPath);
                instancesByKey.set(nextKey, instance);
            }
            instance.updateMetadata({
                entityId:
                    Object.hasOwn(nextIdentity, "entityId")
                        ? (nextIdentity.entityId ?? null)
                        : instance.state.entityId,
                key: nextKey,
                kind: nextIdentity.kind ?? instance.state.kind,
                relativePath:
                    Object.hasOwn(nextIdentity, "relativePath") && nextIdentity.relativePath
                        ? normalizeVaultRelativePath(nextIdentity.relativePath)
                        : instance.state.relativePath,
            });
            syncPathIndex(instance, previousPath);
            return true;
        },
        release(keyOrInstance, viewId) {
            if (!keyOrInstance) {
                return { closed: false, refCount: 0 };
            }
            const target =
                typeof keyOrInstance === "string"
                    ? (instancesByKey.get(keyOrInstance) ?? null)
                    : keyOrInstance;
            if (target === null) {
                return { closed: false, refCount: 0 };
            }
            return target.release(viewId);
        },
        resetForVaultGeneration(nextGeneration) {
            closeAll();
            if (Number.isFinite(nextGeneration)) {
                fallbackVaultGeneration = nextGeneration;
            }
        },
        retain(key, viewId) {
            const target = instancesByKey.get(key) ?? null;
            if (target === null || !target.retain(viewId)) {
                return null;
            }
            return target;
        },
        get size() {
            return instancesByKey.size;
        },
    };
}

/**
 * Resolves a canonical store key from an identity descriptor.
 * Prefers stable `entity:<entityId>` over `file:<normalizedPath>` when both are present.
 * @param {DocumentIdentityDescriptor} descriptor Document identity descriptor.
 * @returns {string}
 */
export function resolveCanonicalKey(descriptor) {
    if (typeof descriptor.key === "string" && descriptor.key.length > 0) {
        return descriptor.key;
    }
    if (typeof descriptor.entityId === "string" && descriptor.entityId.length > 0) {
        return buildEntityDocumentKey(descriptor.entityId);
    }
    if (typeof descriptor.relativePath === "string" && descriptor.relativePath.length > 0) {
        return buildFileDocumentKey(descriptor.relativePath);
    }
    throw new Error("DocumentStore requires a non-empty key, entityId, or relativePath.");
}

/**
 * Returns true when a completed transition should notify subscribed views.
 * Suppresses no-op same-revision echoes while forwarding state changes and draft/conflict updates.
 * @param {DocumentTransitionResult} result Transition outcome.
 * @param {DocumentTransitionEvent} event Dispatched event.
 * @returns {boolean}
 */
function shouldNotifyTransition(result, event) {
    if (result.ignoredReason === "same_revision" || result.ignoredReason === "deferred_while_saving") {
        return false;
    }
    if (result.changed) {
        return true;
    }
    return (
        event.type === DOCUMENT_EVENTS.LOCAL_EDIT ||
        event.type === DOCUMENT_EVENTS.EXTERNAL_CHANGE
    );
}
