// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable plugin lifecycle, hidden-tile visibility trim, declarative `.nom` Web Component,
 * lossless `NOM-EXT-001` block-field patching, byte formatting, and vault-path helpers exposed
 * under `context.ui.dom` across both Core plugins and sandboxed external iframes.
 */

const BYTE_UNITS = Object.freeze(["B", "KB", "MB", "GB", "TB"]);
const DEFAULT_HIDDEN_TILE_TRIM_DELAY_MS = 15_000;
const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_CUSTOM_ELEMENT_TAG_PATTERN = /^[a-z][a-z0-9-]*-[a-z0-9-]*[a-z0-9]$/;

/**
 * Creates a leak-safe disposable resource scope bound to an optional parent `AbortSignal`.
 * Automatically disposes listeners, timeouts, debounced callbacks, and registered disposers
 * in reverse order when `dispose()` is invoked or when `parentSignal` aborts.
 * @param {AbortSignal | null | undefined} [parentSignal] Optional parent lifecycle abort signal.
 * @returns {UiDisposableScope}
 */
export function createDisposableScope(parentSignal = null) {
    const controller = new AbortController();
    /** @type {Set<() => void>} */
    const disposers = new Set();
    /** @type {Set<ReturnType<typeof setTimeout>>} */
    const activeTimers = new Set();
    let disposed = Boolean(parentSignal?.aborted);
    /** @type {(() => void) | null} */
    let parentAbortCleanup = null;

    const clearTimer = (timerId) => {
        if (activeTimers.delete(timerId)) {
            clearTimeout(timerId);
        }
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        if (parentAbortCleanup !== null) {
            const cleanup = parentAbortCleanup;
            parentAbortCleanup = null;
            cleanup();
        }
        for (const timerId of [...activeTimers]) {
            clearTimeout(timerId);
        }
        activeTimers.clear();
        try {
            controller.abort();
        } catch {
            // Isolate abort listener errors during scope teardown.
        }
        for (const cleanup of [...disposers].reverse()) {
            try {
                cleanup();
            } catch {
                // Isolate individual disposer failures so remaining resources still tear down.
            }
        }
        disposers.clear();
    };

    if (disposed) {
        try {
            controller.abort();
        } catch {
            // Ignore already-aborted parent signal setup errors.
        }
    } else if (
        parentSignal !== null &&
        parentSignal !== undefined &&
        typeof parentSignal.addEventListener === "function"
    ) {
        parentSignal.addEventListener("abort", dispose, { once: true });
        parentAbortCleanup = () => parentSignal.removeEventListener("abort", dispose);
    }

    const isAlive = () => !disposed && !controller.signal.aborted;

    const add = (disposer) => {
        if (typeof disposer !== "function") {
            return () => {};
        }
        if (disposed) {
            try {
                disposer();
            } catch {
                // Isolate immediate cleanup error when scope is already disposed.
            }
            return () => {};
        }
        disposers.add(disposer);
        let removed = false;
        return () => {
            if (removed) {
                return;
            }
            removed = true;
            disposers.delete(disposer);
            try {
                disposer();
            } catch {
                // Isolate individual disposer errors.
            }
        };
    };

    const on = (target, eventType, listener, listenerOptions) => {
        if (
            disposed ||
            !target ||
            typeof target.addEventListener !== "function" ||
            typeof eventType !== "string" ||
            typeof listener !== "function"
        ) {
            return () => {};
        }
        const capture =
            typeof listenerOptions === "boolean"
                ? listenerOptions
                : Boolean(listenerOptions?.capture);
        target.addEventListener(eventType, listener, listenerOptions);
        return add(() => {
            if (typeof target.removeEventListener === "function") {
                target.removeEventListener(eventType, listener, capture);
            }
        });
    };

    const timeout = (callback, delayMs) => {
        if (disposed || typeof callback !== "function") {
            return () => {};
        }
        const safeDelay =
            typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 0;
        const timerId = setTimeout(() => {
            activeTimers.delete(timerId);
            if (!disposed) {
                callback();
            }
        }, safeDelay);
        unrefTimerSafely(timerId);
        activeTimers.add(timerId);
        return () => clearTimer(timerId);
    };

    const debounce = (callback, delayMs) => {
        if (typeof callback !== "function") {
            return Object.assign(() => {}, { cancel() {}, flush() {} });
        }
        const safeDelay =
            typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 0;
        /** @type {ReturnType<typeof setTimeout> | null} */
        let pendingTimer = null;
        /** @type {Array<unknown> | null} */
        let lastArgs = null;

        const cancel = () => {
            if (pendingTimer !== null) {
                clearTimer(pendingTimer);
                pendingTimer = null;
            }
            lastArgs = null;
        };

        const flush = () => {
            if (pendingTimer === null) {
                return;
            }
            const args = lastArgs ?? [];
            cancel();
            if (!disposed) {
                callback(...args);
            }
        };

        const wrapped = (...args) => {
            if (disposed) {
                return;
            }
            lastArgs = args;
            if (pendingTimer !== null) {
                clearTimer(pendingTimer);
            }
            const timerId = setTimeout(() => {
                if (pendingTimer === timerId) {
                    pendingTimer = null;
                }
                activeTimers.delete(timerId);
                const invokeArgs = lastArgs ?? [];
                lastArgs = null;
                if (!disposed) {
                    callback(...invokeArgs);
                }
            }, safeDelay);
            unrefTimerSafely(timerId);
            activeTimers.add(timerId);
            pendingTimer = timerId;
        };
        wrapped.cancel = cancel;
        wrapped.flush = flush;
        return wrapped;
    };

    /**
     * @template {(...args: any[]) => Promise<any>} T
     * @param {T} asyncFn
     * @param {(() => unknown) | null} [getEpoch]
     */
    const guardAsync = (asyncFn, getEpoch = null) => {
        let generation = 0;
        const readEpoch = typeof getEpoch === "function" ? getEpoch : null;
        return async (...args) => {
            if (!isAlive()) {
                return undefined;
            }
            const runGeneration = ++generation;
            const epochBefore = readEpoch !== null ? readEpoch() : null;
            const result = await asyncFn(...args);
            if (!isAlive() || runGeneration !== generation) {
                return undefined;
            }
            if (readEpoch !== null && readEpoch() !== epochBefore) {
                return undefined;
            }
            return result;
        };
    };

    return Object.freeze(
        /** @type {UiDisposableScope} */ ({
            add,
            debounce,
            dispose,
            guardAsync,
            isAlive,
            on,
            signal: controller.signal,
            timeout,
        })
    );
}

/**
 * Defines an idempotent `.nom` `block_handler`, `entity_handler`, or `file_handler` Custom Element
 * with managed `WeakMap` host state, `AbortSignal` teardown, optional `chrome`/`commitMode`
 * registration, and clean `setPluginContext` / `updateNomContext` dispatch.
 * @param {string} tagName Valid lowercase hyphenated custom element tag name.
 * @param {UiNomElementSpec} spec Lifecycle callbacks and optional chrome/commit metadata.
 * @param {Record<string, any>} [globalObject] Target window or sandbox global scope.
 * @returns {boolean} True when the element is defined (or already registered), false if unsupported.
 */
export function defineNomElement(tagName, spec, globalObject = globalThis) {
    const normalizedTag = typeof tagName === "string" ? tagName.trim().toLowerCase() : "";
    if (!VALID_CUSTOM_ELEMENT_TAG_PATTERN.test(normalizedTag)) {
        throw new RangeError(`Invalid custom element tag name: ${String(tagName)}`);
    }
    if (!spec || typeof spec !== "object" || typeof spec.mount !== "function") {
        throw new TypeError("defineNomElement requires spec.mount function.");
    }
    const registry = globalObject?.customElements;
    const BaseElement = globalObject?.HTMLElement ?? globalThis?.HTMLElement;
    if (!registry || typeof registry.define !== "function" || typeof BaseElement !== "function") {
        return false;
    }
    if (typeof registry.get === "function" && registry.get(normalizedTag)) {
        return true;
    }

    /** @type {WeakMap<HTMLElement, { abortCleanup: (() => void) | null, context: any, mounted: any, scope: UiDisposableScope | null }>} */
    const states = new WeakMap();

    const teardownHost = (host) => {
        const state = states.get(host);
        if (!state) {
            return;
        }
        if (state.abortCleanup !== null) {
            const cleanup = state.abortCleanup;
            state.abortCleanup = null;
            cleanup();
        }
        if (state.mounted !== null) {
            const mounted = state.mounted;
            state.mounted = null;
            try {
                if (typeof mounted === "function") {
                    mounted();
                } else if (typeof mounted?.dispose === "function") {
                    mounted.dispose();
                }
            } catch {
                // Isolate mount cleanup errors on element disconnect.
            }
        }
        if (state.scope !== null) {
            const scope = state.scope;
            state.scope = null;
            scope.dispose();
        }
        state.context = null;
        if (typeof host.replaceChildren === "function") {
            host.replaceChildren();
        }
    };

    const mountOrUpdateHost = (host, state, isIncrementalUpdate) => {
        const context = state.context;
        if (!context || context.signal?.aborted) {
            teardownHost(host);
            return;
        }
        if (context.nom) {
            const resolvedChrome =
                spec.chrome === "framed"
                    ? "framed"
                    : spec.chrome === "default" || spec.chrome === "inline"
                      ? "default"
                      : null;
            const isEditing =
                typeof context.nom.isEditing === "boolean"
                    ? context.nom.isEditing
                    : Boolean(context.nom.isEditing) || context.nom.mode === "edit";
            if (resolvedChrome !== null && typeof context.nom.onRegisterCardChrome === "function") {
                context.nom.onRegisterCardChrome(isEditing ? "default" : resolvedChrome);
            }
            const rawCommitMode = /** @type {string | undefined} */ (spec.commitMode);
            if (
                (rawCommitMode === "enter" ||
                    rawCommitMode === "ctrl-enter" ||
                    rawCommitMode === "explicit" ||
                    rawCommitMode === "live") &&
                typeof context.nom.onRegisterCommitMode === "function"
            ) {
                context.nom.onRegisterCommitMode(rawCommitMode);
            }
        }
        if (
            isIncrementalUpdate &&
            state.mounted &&
            typeof state.mounted === "object" &&
            typeof state.mounted.update === "function"
        ) {
            const handled = state.mounted.update(context);
            if (handled !== false) {
                return;
            }
        }
        if (state.mounted !== null) {
            const previousMounted = state.mounted;
            state.mounted = null;
            try {
                if (typeof previousMounted === "function") {
                    previousMounted();
                } else if (typeof previousMounted?.dispose === "function") {
                    previousMounted.dispose();
                }
            } catch {
                // Isolate prior render cleanup errors during remount.
            }
        }
        if (state.scope !== null) {
            state.scope.dispose();
        }
        const nextScope = createDisposableScope(context.signal ?? null);
        state.scope = nextScope;
        try {
            state.mounted = spec.mount(host, context, nextScope) ?? null;
        } catch (error) {
            nextScope.dispose();
            if (state.scope === nextScope) {
                state.scope = null;
            }
            throw error;
        }
    };

    const ElementBase = /** @type {typeof HTMLElement} */ (/** @type {unknown} */ (BaseElement));

    class StratomiconNomElement extends ElementBase {
        disconnectedCallback() {
            teardownHost(this);
        }

        /** @param {any} pluginContext */
        setPluginContext(pluginContext) {
            if (!pluginContext || pluginContext.signal?.aborted) {
                teardownHost(this);
                return;
            }
            let state = states.get(this);
            if (!state) {
                state = { abortCleanup: null, context: null, mounted: null, scope: null };
                states.set(this, state);
            }
            if (state.abortCleanup !== null) {
                state.abortCleanup();
                state.abortCleanup = null;
            }
            state.context = pluginContext;
            const signal = pluginContext.signal ?? null;
            if (signal && typeof signal.addEventListener === "function") {
                const onAbort = () => teardownHost(this);
                signal.addEventListener("abort", onAbort, { once: true });
                state.abortCleanup = () => signal.removeEventListener("abort", onAbort);
            }
            mountOrUpdateHost(this, state, false);
        }

        trimMemory() {
            const state = states.get(this);
            if (!state || !state.context) {
                return;
            }
            if (typeof state.mounted?.trimMemory === "function") {
                try {
                    state.mounted.trimMemory();
                } catch {
                    // Isolate mounted handle trimMemory errors.
                }
            }
            if (typeof spec.trimMemory === "function") {
                try {
                    spec.trimMemory(this, state.context);
                } catch {
                    // Isolate spec trimMemory hook errors.
                }
            }
        }

        /** @param {any} nextNomContext */
        updateNomContext(nextNomContext) {
            const state = states.get(this);
            if (!state || !state.context) {
                return;
            }
            state.context = Object.freeze({
                ...state.context,
                nom: Object.freeze({ ...(nextNomContext ?? {}) }),
            });
            mountOrUpdateHost(this, state, true);
        }
    }

    registry.define(normalizedTag, StratomiconNomElement);
    return true;
}

/**
 * Formats a non-negative byte count into a concise human-readable binary size label (`B`..`TB`).
 * @param {unknown} rawBytes Candidate byte size.
 * @returns {string}
 */
export function formatByteSize(rawBytes) {
    const bytes = typeof rawBytes === "number" && Number.isFinite(rawBytes) ? Math.max(0, rawBytes) : 0;
    if (bytes < 1024) {
        return `${Math.round(bytes)} B`;
    }
    let value = bytes;
    let unitIndex = 0;
    while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
        value /= 1024;
        unitIndex += 1;
    }
    const decimals = value >= 100 ? 0 : 1;
    return `${value.toFixed(decimals)} ${BYTE_UNITS[unitIndex]}`;
}

/**
 * Observes `stratomicon:tile-visibility` events on a Tile Window surface with a built-in grace
 * timer (default `15_000 ms`) for memory trimming (`onTrim`) and visibility restoration (`onRestore`).
 * @param {EventTarget | null | undefined} target Tile Window `container` or surface node.
 * @param {UiTileVisibilityOptions} [options] Visibility callbacks, grace delay, and abort signal.
 * @returns {UiTileVisibilityHandle}
 */
export function observeTileVisibility(target, options = {}) {
    const safeOptions = options ?? {};
    const trimDelayMs =
        typeof safeOptions.trimDelayMs === "number" &&
        Number.isFinite(safeOptions.trimDelayMs) &&
        safeOptions.trimDelayMs >= 0
            ? safeOptions.trimDelayMs
            : DEFAULT_HIDDEN_TILE_TRIM_DELAY_MS;
    const scope = createDisposableScope(safeOptions.signal ?? null);
    let hidden = false;
    let trimmed = false;
    /** @type {(() => void) | null} */
    let cancelPendingTrim = null;

    const clearPendingTrim = () => {
        if (cancelPendingTrim !== null) {
            const cancel = cancelPendingTrim;
            cancelPendingTrim = null;
            cancel();
        }
    };

    const handleVisibilityEvent = (event) => {
        if (!scope.isAlive()) {
            return;
        }
        const detail = /** @type {{ hidden?: unknown, visible?: unknown } | null} */ (
            /** @type {CustomEvent} */ (event)?.detail ?? null
        );
        const nextHidden =
            detail !== null && typeof detail.hidden === "boolean"
                ? detail.hidden
                : detail !== null && typeof detail.visible === "boolean"
                  ? !detail.visible
                  : false;
        hidden = nextHidden;
        clearPendingTrim();
        try {
            safeOptions.onVisibilityChange?.(!nextHidden);
        } catch {
            // Isolate observer callback errors.
        }
        if (nextHidden) {
            if (typeof safeOptions.onTrim === "function") {
                cancelPendingTrim = scope.timeout(() => {
                    cancelPendingTrim = null;
                    if (!scope.isAlive() || !hidden || trimmed) {
                        return;
                    }
                    trimmed = true;
                    try {
                        safeOptions.onTrim?.();
                    } catch {
                        // Isolate trim callback errors.
                    }
                }, trimDelayMs);
            }
            return;
        }
        if (trimmed) {
            trimmed = false;
            try {
                safeOptions.onRestore?.();
            } catch {
                // Isolate restore callback errors.
            }
        }
    };

    if (target && typeof target.addEventListener === "function") {
        scope.on(target, "stratomicon:tile-visibility", handleVisibilityEvent);
    }

    return Object.freeze({
        dispose() {
            clearPendingTrim();
            scope.dispose();
        },
        isHidden: () => hidden,
        isTrimmed: () => trimmed,
        markTrimmed() {
            if (scope.isAlive()) {
                trimmed = true;
            }
        },
    });
}

/**
 * Produces a new `NomBlock` AST with updated direct field members inside `block.children` while
 * losslessly preserving unknown `NOM-EXT-001` fields, existing member order, nested `sub_block`
 * children, `attributes`, `directive`, `id`, and `modified`. Setting a field value to `null` or
 * `undefined` removes that field.
 * @param {NomBlock} block Source `.nom` block AST.
 * @param {Readonly<Record<string, unknown>>} fieldUpdates Map of field names to next scalar/list values or `null`/`undefined` to delete.
 * @returns {NomBlock}
 */
export function patchNomBlockFields(block, fieldUpdates) {
    const safeUpdates =
        fieldUpdates && typeof fieldUpdates === "object" ? fieldUpdates : Object.create(null);
    /** @type {Set<string>} */
    const handledKeys = new Set();
    const existingChildren = Array.isArray(block?.children) ? block.children : [];
    /** @type {Array<NomBlockMember>} */
    const nextChildren = [];
    let firstSubBlockIndex = -1;

    for (const member of existingChildren) {
        if (!member || typeof member !== "object") {
            continue;
        }
        if (member.kind !== "field") {
            if (firstSubBlockIndex < 0) {
                firstSubBlockIndex = nextChildren.length;
            }
            nextChildren.push(member);
            continue;
        }
        const fieldName = member.name;
        if (!Object.hasOwn(safeUpdates, fieldName) || FORBIDDEN_FIELD_KEYS.has(fieldName)) {
            nextChildren.push(member);
            continue;
        }
        if (handledKeys.has(fieldName)) {
            continue;
        }
        handledKeys.add(fieldName);
        const replacement = buildNomFieldMember(fieldName, safeUpdates[fieldName]);
        if (replacement !== null) {
            nextChildren.push(replacement);
        }
    }

    /** @type {Array<NomBlockMember>} */
    const appendedMembers = [];
    for (const key of Object.keys(safeUpdates)) {
        if (FORBIDDEN_FIELD_KEYS.has(key) || handledKeys.has(key)) {
            continue;
        }
        handledKeys.add(key);
        const appended = buildNomFieldMember(key, safeUpdates[key]);
        if (appended !== null) {
            appendedMembers.push(appended);
        }
    }
    if (appendedMembers.length > 0) {
        if (firstSubBlockIndex >= 0) {
            nextChildren.splice(firstSubBlockIndex, 0, ...appendedMembers);
        } else {
            nextChildren.push(...appendedMembers);
        }
    }

    return {
        ...block,
        children: nextChildren,
    };
}

/**
 * Splits a normalized vault-relative path into `{ directory, extension, fileName, stem }`.
 * @param {unknown} rawRelativePath Vault-relative path using `/` separators.
 * @returns {Readonly<UiVaultPathParts>}
 */
export function splitVaultPath(rawRelativePath) {
    const normalized =
        typeof rawRelativePath === "string"
            ? rawRelativePath.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
            : "";
    if (normalized.length === 0) {
        return Object.freeze({ directory: "", extension: "", fileName: "", stem: "" });
    }
    const slashIndex = normalized.lastIndexOf("/");
    const directory = slashIndex >= 0 ? normalized.slice(0, slashIndex) : "";
    const fileName = slashIndex >= 0 ? normalized.slice(slashIndex + 1) : normalized;
    const dotIndex = fileName.lastIndexOf(".");
    const hasExtension = dotIndex > 0 && dotIndex < fileName.length - 1;
    const extension = hasExtension ? fileName.slice(dotIndex).toLowerCase() : "";
    const stem = hasExtension ? fileName.slice(0, dotIndex) : fileName;
    return Object.freeze({ directory, extension, fileName, stem });
}

/**
 * Converts a plain JS scalar or scalar array into a canonical `NomBlockMember` (`kind: "field"`),
 * or returns `null` when the value represents field deletion (`null`/`undefined`/empty array).
 * @param {string} name Field name.
 * @param {unknown} value Scalar or array of scalars.
 * @returns {({ kind: "field" } & NomField) | null}
 */
function buildNomFieldMember(name, value) {
    if (value === null || value === undefined) {
        return null;
    }
    const rawItems = Array.isArray(value) ? value : [value];
    /** @type {Array<NomArgToken>} */
    const args = [];
    for (const item of rawItems) {
        const token = toNomArgToken(item);
        if (token !== null) {
            args.push(token);
        }
    }
    if (args.length === 0) {
        return null;
    }
    return { arguments: args, kind: "field", name };
}

/**
 * Encodes one JS scalar (`string`, `number`, `boolean`, or pre-shaped `NomArgToken`) into a `NomArgToken`.
 * @param {unknown} item Candidate value.
 * @returns {NomArgToken | null}
 */
function toNomArgToken(item) {
    if (item === null || item === undefined) {
        return null;
    }
    if (
        typeof item === "object" &&
        "kind" in item &&
        "value" in item &&
        (item.kind === "bare" || item.kind === "quoted") &&
        typeof item.value === "string"
    ) {
        return { kind: item.kind, value: item.value };
    }
    if (typeof item === "boolean") {
        return { kind: "bare", value: item ? "true" : "false" };
    }
    if (typeof item === "number") {
        if (!Number.isFinite(item)) {
            return null;
        }
        return { kind: "bare", value: String(item) };
    }
    if (typeof item === "string") {
        return { kind: "quoted", value: item };
    }
    return null;
}

/**
 * Prevents Node.js timers from keeping test processes alive after synchronous assertions settle.
 * @param {unknown} timerId Timer handle returned by `setTimeout`.
 */
function unrefTimerSafely(timerId) {
    const timerHandle = /** @type {{ unref?: () => void } | null} */ (timerId);
    if (typeof timerHandle?.unref === "function") {
        timerHandle.unref();
    }
}
