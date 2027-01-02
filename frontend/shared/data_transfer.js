// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure validation, sanitization, bounded cloning, and strict default-deny result normalization
 * for Shell-brokered cross-window drag-and-drop data transfers.
 */

export const ALLOWED_TRANSFER_EFFECTS = Object.freeze(["move", "copy"]);
export const CLIPBOARD_EFFECTS = Object.freeze(["copy", "cut"]);
export const CLIPBOARD_SURFACES = Object.freeze([
    "file-tree",
    "global",
    "nom-editor",
    "raw-editor",
    "text-input",
]);
export const DEFAULT_TRANSFER_DRAG_THRESHOLD_PX = 6;
export const MAX_CLIPBOARD_ACTION_ID_BYTES = 64;
export const MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN = 16;
export const MAX_CLIPBOARD_TARGETS_PER_WINDOW = 8;
export const MAX_DROP_TARGETS_PER_WINDOW = 8;
export const MAX_TRANSFER_DRAG_THRESHOLD_PX = 48;
export const MAX_TRANSFER_ENTRIES = 256;
export const MAX_TRANSFER_HINTS_BYTES = 16_384;
export const MAX_TRANSFER_JSON_BYTES = 262_144;
export const MAX_TRANSFER_JSON_DEPTH = 16;
export const MAX_TRANSFER_LABEL_CHARS = 120;
export const MAX_TRANSFER_PATH_CHARS = 4_096;
export const MAX_TRANSFER_PREVIEW_COUNT = 1_000_000;
export const MAX_TRANSFER_SAME_PLUGIN_META_BYTES = 32_768;
export const MAX_TRANSFER_TYPES = 8;
export const STANDARD_TRANSFER_TYPES = Object.freeze([
    "stratomicon/nom-blocks",
    "stratomicon/nom-entities",
    "stratomicon/system-fs-entries",
    "stratomicon/vault-files",
    "text/plain",
]);
export const SYSTEM_FS_ENTRIES_TRANSFER_TYPE = "stratomicon/system-fs-entries";
export const VAULT_FILES_TRANSFER_TYPE = "stratomicon/vault-files";

const BACKSLASH_PATTERN = /\\+/g;
const CLIPBOARD_ACTION_ID_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;
const CLIPBOARD_SURFACE_SET = new Set(CLIPBOARD_SURFACES);
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]+/g;
const CUSTOM_TRANSFER_TYPE_PATTERN = /^plugin:[a-z][a-z0-9-]{0,31}\/[a-z][a-z0-9._-]{0,63}$/;
const FORBIDDEN_CONTROL_PATH_PATTERN = /[\u0000-\u001f\u007f]/;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ICON_NAME_PATTERN = /^[a-z0-9-]{1,32}$/;
const MAX_ENTITY_ID_CHARS = 64;
const MAX_MIME_CHARS = 128;
const SAFE_SCALAR_TOKEN_PATTERN = /^[^\u0000-\u001f\u007f]+$/;
const STANDARD_TRANSFER_TYPE_SET = new Set(STANDARD_TRANSFER_TYPES);
const TRIM_SLASH_PATTERN = /^\/+|\/+$/g;

/**
 * Deeply clones and freezes a JSON-compatible value while stripping prototype-pollution keys
 * and enforcing strict depth, cycle, and serialized UTF-8 byte limits.
 * @param {unknown} rawValue Untrusted transfer payload or metadata value.
 * @param {{ maxBytes?: number, maxDepth?: number }} [options] Optional bounds overrides.
 * @returns {{ ok: boolean, reason: string | null, value: unknown }}
 */
export function cloneBoundedTransferData(rawValue, options = {}) {
    const maxBytes =
        typeof options?.maxBytes === "number" &&
        Number.isFinite(options.maxBytes) &&
        options.maxBytes > 0
            ? Math.trunc(options.maxBytes)
            : MAX_TRANSFER_JSON_BYTES;
    const maxDepth =
        typeof options?.maxDepth === "number" &&
        Number.isFinite(options.maxDepth) &&
        options.maxDepth > 0
            ? Math.trunc(options.maxDepth)
            : MAX_TRANSFER_JSON_DEPTH;

    const state = { budget: maxBytes, error: /** @type {string | null} */ (null) };
    return cloneBoundedTransferDataWithState(rawValue, state, maxBytes, maxDepth);
}

/**
 * Extracts bounded, deduplicated desktop OS filesystem entries (`stratomicon/system-fs-entries`)
 * from a transfer drop payload, `dataByType` map, or raw entry collection.
 * @param {unknown} transferOrPayload Transfer drop payload or raw representation value.
 * @param {{ maxEntries?: number }} [options] Optional entry cap override (clamped to `MAX_TRANSFER_ENTRIES`).
 * @returns {ReadonlyArray<Readonly<{ isDir: boolean, mimeType: string | null, name: string, path: string }>>}
 */
export function extractTransferSystemFsEntries(transferOrPayload, options = {}) {
    const maxEntries = resolveEntryLimit(options?.maxEntries);
    const representation = resolveTypedTransferRepresentation(
        transferOrPayload,
        SYSTEM_FS_ENTRIES_TRANSFER_TYPE
    );
    const rawList = extractRawSystemEntryList(representation);
    if (rawList === null || rawList.length === 0) {
        return Object.freeze([]);
    }
    /** @type {Array<Readonly<{ isDir: boolean, mimeType: string | null, name: string, path: string }>>} */
    const entries = [];
    /** @type {Set<string>} */
    const seenPaths = new Set();
    for (const item of rawList) {
        if (entries.length >= maxEntries) {
            break;
        }
        const parsed = normalizeSystemFsEntryItem(item);
        if (parsed === null || seenPaths.has(parsed.path)) {
            continue;
        }
        seenPaths.add(parsed.path);
        entries.push(parsed);
    }
    return Object.freeze(entries);
}

/**
 * Extracts bounded, deduplicated vault file and folder entries (`stratomicon/vault-files`)
 * from a transfer drop payload, `dataByType` map, or raw entry collection.
 * @param {unknown} transferOrPayload Transfer drop payload or raw representation value.
 * @param {{ maxEntries?: number }} [options] Optional entry cap override (clamped to `MAX_TRANSFER_ENTRIES`).
 * @returns {ReadonlyArray<Readonly<{ displayName: string, entityId: string | null, kind: "file" | "folder", relativePath: string }>>}
 */
export function extractTransferVaultFileEntries(transferOrPayload, options = {}) {
    const maxEntries = resolveEntryLimit(options?.maxEntries);
    const representation = resolveTypedTransferRepresentation(
        transferOrPayload,
        VAULT_FILES_TRANSFER_TYPE
    );
    const rawList = extractRawVaultEntryList(representation);
    if (rawList === null || rawList.length === 0) {
        return Object.freeze([]);
    }
    /** @type {Array<Readonly<{ displayName: string, entityId: string | null, kind: "file" | "folder", relativePath: string }>>} */
    const entries = [];
    /** @type {Set<string>} */
    const seenPaths = new Set();
    for (const item of rawList) {
        if (entries.length >= maxEntries) {
            break;
        }
        const parsed = normalizeVaultFileEntryItem(item);
        if (parsed === null || seenPaths.has(parsed.relativePath)) {
            continue;
        }
        seenPaths.add(parsed.relativePath);
        entries.push(parsed);
    }
    return Object.freeze(entries);
}

/**
 * Creates a frozen rejected transfer completion result.
 * @param {{ cancelled?: boolean, targetWindowId?: string | null }} [options] Rejection metadata.
 * @returns {Readonly<WindowTransferResult>}
 */
export function createRejectedTransferResult(options = {}) {
    return Object.freeze({
        accepted: false,
        cancelled: Boolean(options?.cancelled),
        effect: /** @type {"none"} */ ("none"),
        targetWindowId:
            typeof options?.targetWindowId === "string" && options.targetWindowId.length > 0
                ? options.targetWindowId
                : null,
    });
}

/**
 * Returns true when at least one offered type matches the target's accepted type allowlist.
 * @param {ReadonlyArray<string> | null | undefined} acceptedTypes Target accepted types.
 * @param {ReadonlyArray<string> | null | undefined} offeredTypes Source offered types.
 * @returns {boolean}
 */
export function hasMatchingTransferType(acceptedTypes, offeredTypes) {
    if (!Array.isArray(acceptedTypes) || !Array.isArray(offeredTypes)) {
        return false;
    }
    if (acceptedTypes.length === 0 || offeredTypes.length === 0) {
        return false;
    }
    for (const offeredType of offeredTypes) {
        if (acceptedTypes.includes(offeredType)) {
            return true;
        }
    }
    return false;
}

/**
 * Validates a canonical Shell standard type (`stratomicon/*`) or plugin-namespaced type
 * (`plugin:<plugin_id>/<name>`).
 * @param {unknown} rawType Candidate transfer type token.
 * @returns {boolean}
 */
export function isValidTransferType(rawType) {
    if (typeof rawType !== "string" || rawType.length === 0) {
        return false;
    }
    return STANDARD_TRANSFER_TYPE_SET.has(rawType) || CUSTOM_TRANSFER_TYPE_PATTERN.test(rawType);
}

/**
 * Normalizes `allowedEffects` to unique allowlisted values, defaulting to `["move"]`.
 * @param {unknown} rawEffects Candidate allowed effects array.
 * @returns {ReadonlyArray<"move" | "copy">}
 */
export function normalizeAllowedTransferEffects(rawEffects) {
    /** @type {Array<"move" | "copy">} */
    const normalized = [];
    if (Array.isArray(rawEffects)) {
        for (const candidate of rawEffects) {
            if (
                (candidate === "move" || candidate === "copy") &&
                !normalized.includes(candidate)
            ) {
                normalized.push(candidate);
            }
        }
    }
    if (normalized.length === 0) {
        normalized.push("move");
    }
    return Object.freeze(normalized);
}

/**
 * Coerces an `onDrop` return value under strict default-deny semantics.
 * @param {unknown} rawResult Raw target `onDrop` return value.
 * @param {ReadonlyArray<"move" | "copy">} allowedEffects Source allowed effects.
 * @param {"move" | "copy"} fallbackEffect Previously negotiated effect.
 * @returns {Readonly<WindowDropCommitResult>}
 */
export function normalizeDropCommitResult(rawResult, allowedEffects, fallbackEffect) {
    const safeAllowed = normalizeAllowedTransferEffects(allowedEffects);
    const defaultEffect = safeAllowed.includes(fallbackEffect) ? fallbackEffect : safeAllowed[0];
    if (rawResult === true) {
        return Object.freeze({ accepted: true, effect: defaultEffect });
    }
    if (
        rawResult === null ||
        typeof rawResult !== "object" ||
        Array.isArray(rawResult) ||
        /** @type {{ accepted?: unknown }} */ (rawResult).accepted !== true
    ) {
        return Object.freeze({ accepted: false, effect: /** @type {"none"} */ ("none") });
    }
    const rawEffect = /** @type {{ effect?: unknown }} */ (rawResult).effect;
    const resolvedEffect =
        (rawEffect === "move" || rawEffect === "copy") && safeAllowed.includes(rawEffect)
            ? rawEffect
            : defaultEffect;
    return Object.freeze({ accepted: true, effect: resolvedEffect });
}

/**
 * Coerces an `onDragOver` evaluation under strict default-deny semantics.
 * @param {unknown} rawEvaluation Raw target `onDragOver` return value.
 * @param {ReadonlyArray<"move" | "copy">} allowedEffects Source allowed effects.
 * @param {"move" | "copy"} requestedEffect Requested effect for current modifier keys.
 * @returns {Readonly<WindowDropEvaluation>}
 */
export function normalizeDropEvaluation(rawEvaluation, allowedEffects, requestedEffect) {
    const safeAllowed = normalizeAllowedTransferEffects(allowedEffects);
    const defaultEffect = safeAllowed.includes(requestedEffect) ? requestedEffect : safeAllowed[0];
    if (rawEvaluation === true) {
        return Object.freeze({ accepted: true, effect: defaultEffect, label: null });
    }
    if (
        rawEvaluation === null ||
        typeof rawEvaluation !== "object" ||
        Array.isArray(rawEvaluation) ||
        /** @type {{ accepted?: unknown }} */ (rawEvaluation).accepted !== true
    ) {
        return Object.freeze({
            accepted: false,
            effect: /** @type {"none"} */ ("none"),
            label: null,
        });
    }
    const record = /** @type {{ effect?: unknown, label?: unknown }} */ (rawEvaluation);
    const resolvedEffect =
        (record.effect === "move" || record.effect === "copy") && safeAllowed.includes(record.effect)
            ? record.effect
            : defaultEffect;
    const label = sanitizeTransferLabel(record.label, MAX_TRANSFER_LABEL_CHARS);
    return Object.freeze({ accepted: true, effect: resolvedEffect, label });
}

/**
 * Validates, bounds, and deeply freezes a `windowShell.startDrag` specification.
 * @param {unknown} rawSpec Caller-supplied drag specification.
 * @returns {{ ok: boolean, reason: string | null, value: Readonly<NormalizedWindowTransferDragSpec> | null }}
 */
export function normalizeTransferDragSpec(rawSpec) {
    if (rawSpec === null || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
        return { ok: false, reason: "Transfer drag spec must be an object.", value: null };
    }
    const specRecord = /** @type {Record<string, unknown>} */ (rawSpec);
    const types = normalizeTransferTypes(specRecord.types);
    if (types.length === 0) {
        return {
            ok: false,
            reason: "Transfer drag spec requires at least one valid transfer type.",
            value: null,
        };
    }
    const allowedEffects = normalizeAllowedTransferEffects(specRecord.allowedEffects);
    const rawPreview = normalizeTransferPreview(specRecord.preview);
    const rawThreshold = specRecord.thresholdPx;
    const thresholdPx =
        typeof rawThreshold === "number" && Number.isFinite(rawThreshold)
            ? Math.min(MAX_TRANSFER_DRAG_THRESHOLD_PX, Math.max(0, Math.round(rawThreshold)))
            : DEFAULT_TRANSFER_DRAG_THRESHOLD_PX;

    /** @type {Record<string, unknown> | null} */
    let hints = null;
    if (specRecord.hints !== undefined && specRecord.hints !== null) {
        if (typeof specRecord.hints !== "object" || Array.isArray(specRecord.hints)) {
            return { ok: false, reason: "Transfer hints must be a plain object.", value: null };
        }
        const clonedHints = cloneBoundedTransferData(specRecord.hints, {
            maxBytes: MAX_TRANSFER_HINTS_BYTES,
        });
        if (!clonedHints.ok) {
            return { ok: false, reason: clonedHints.reason ?? "Invalid transfer hints.", value: null };
        }
        hints = /** @type {Record<string, unknown>} */ (clonedHints.value);
    }

    /** @type {Record<string, unknown> | null} */
    let samePluginMeta = null;
    if (specRecord.samePluginMeta !== undefined && specRecord.samePluginMeta !== null) {
        if (
            typeof specRecord.samePluginMeta !== "object" ||
            Array.isArray(specRecord.samePluginMeta)
        ) {
            return {
                ok: false,
                reason: "Transfer samePluginMeta must be a plain object.",
                value: null,
            };
        }
        const clonedMeta = cloneBoundedTransferData(specRecord.samePluginMeta, {
            maxBytes: MAX_TRANSFER_SAME_PLUGIN_META_BYTES,
        });
        if (!clonedMeta.ok) {
            return {
                ok: false,
                reason: clonedMeta.reason ?? "Invalid transfer samePluginMeta.",
                value: null,
            };
        }
        samePluginMeta = /** @type {Record<string, unknown>} */ (clonedMeta.value);
    }

    const sharedBudgetState = {
        budget: MAX_TRANSFER_JSON_BYTES,
        error: /** @type {string | null} */ (null),
    };

    /** @type {Readonly<Record<string, unknown>> | null} */
    let dataByType = null;
    if (specRecord.dataByType !== undefined && specRecord.dataByType !== null) {
        if (!isPlainTransferObject(specRecord.dataByType)) {
            return {
                ok: false,
                reason: "Transfer dataByType must be a plain object.",
                value: null,
            };
        }
        const offeredTypeSet = new Set(types);
        const rawDataByType = /** @type {Record<string, unknown>} */ (specRecord.dataByType);
        /** @type {Record<string, unknown>} */
        const filteredDataByType = {};
        for (const key of Object.keys(rawDataByType)) {
            if (FORBIDDEN_OBJECT_KEYS.has(key) || !offeredTypeSet.has(key)) {
                continue;
            }
            const entryValue = rawDataByType[key];
            if (entryValue !== undefined) {
                filteredDataByType[key] = entryValue;
            }
        }
        const clonedDataByType = cloneBoundedTransferDataWithState(
            filteredDataByType,
            sharedBudgetState,
            MAX_TRANSFER_JSON_BYTES,
            MAX_TRANSFER_JSON_DEPTH
        );
        if (!clonedDataByType.ok) {
            return {
                ok: false,
                reason: clonedDataByType.reason ?? "Invalid transfer dataByType.",
                value: null,
            };
        }
        dataByType = /** @type {Readonly<Record<string, unknown>>} */ (clonedDataByType.value);
    }

    /** @type {unknown} */
    let payload = null;
    if (specRecord.payload === undefined && dataByType !== null) {
        const primaryType = types.find((candidate) => Object.hasOwn(dataByType, candidate)) ?? types[0];
        payload = dataByType[primaryType] ?? null;
    } else {
        const clonedPayload = cloneBoundedTransferDataWithState(
            specRecord.payload ?? null,
            sharedBudgetState,
            MAX_TRANSFER_JSON_BYTES,
            MAX_TRANSFER_JSON_DEPTH
        );
        if (!clonedPayload.ok) {
            return {
                ok: false,
                reason: clonedPayload.reason ?? "Invalid transfer payload.",
                value: null,
            };
        }
        payload = clonedPayload.value;
    }

    const inferredCount = inferTransferItemCount(payload, dataByType, types);
    const itemCount = normalizeItemCount(specRecord.itemCount, rawPreview.count, inferredCount);
    const preview =
        rawPreview.count === null && itemCount > 1
            ? Object.freeze({ count: itemCount, icon: rawPreview.icon, label: rawPreview.label })
            : rawPreview;

    return {
        ok: true,
        reason: null,
        value: Object.freeze({
            allowedEffects,
            dataByType,
            hints,
            itemCount,
            payload,
            preview,
            samePluginMeta,
            thresholdPx,
            types,
        }),
    };
}

/**
 * Filters, deduplicates, and caps a transfer type list to at most `MAX_TRANSFER_TYPES` entries.
 * @param {unknown} rawTypes Candidate transfer type array.
 * @returns {ReadonlyArray<string>}
 */
export function normalizeTransferTypes(rawTypes) {
    if (!Array.isArray(rawTypes)) {
        return Object.freeze([]);
    }
    /** @type {Array<string>} */
    const normalized = [];
    for (const candidate of rawTypes) {
        if (normalized.length >= MAX_TRANSFER_TYPES) {
            break;
        }
        if (typeof candidate !== "string") {
            continue;
        }
        const trimmed = candidate.trim();
        if (isValidTransferType(trimmed) && !normalized.includes(trimmed)) {
            normalized.push(trimmed);
        }
    }
    return Object.freeze(normalized);
}

/**
 * Evaluates declarative `whenHints` predicates against a clipboard item's sanitized `hints` object.
 * Every declared key in `whenHints` must strictly equal the corresponding value in `itemHints`.
 * @param {Record<string, unknown> | null | undefined} whenHints Declarative action hint constraints.
 * @param {Record<string, unknown> | null | undefined} itemHints Clipboard item metadata hints.
 * @returns {boolean}
 */
export function matchesClipboardHints(whenHints, itemHints) {
    if (whenHints === null || whenHints === undefined) {
        return true;
    }
    if (typeof whenHints !== "object" || Array.isArray(whenHints)) {
        return false;
    }
    const keys = Object.keys(whenHints);
    if (keys.length === 0) {
        return true;
    }
    if (itemHints === null || itemHints === undefined || typeof itemHints !== "object") {
        return false;
    }
    const safeItemHints = /** @type {Record<string, unknown>} */ (itemHints);
    const safeWhenHints = /** @type {Record<string, unknown>} */ (whenHints);
    for (const key of keys) {
        if (FORBIDDEN_OBJECT_KEYS.has(key)) {
            continue;
        }
        if (safeItemHints[key] !== safeWhenHints[key]) {
            return false;
        }
    }
    return true;
}

/**
 * Normalizes a clipboard action registration specification (`shell.clipboard.registerAction`).
 * @param {unknown} rawSpec Caller-supplied action specification.
 * @param {string} pluginId Owning plugin identifier.
 * @returns {{ ok: boolean, reason: string | null, value: Readonly<{ accepts: ReadonlyArray<string>, actionId: string, icon: string | null, id: string, label: string, priority: number, surfaces: ReadonlyArray<string>, whenHints: Record<string, unknown> | null }> | null }}
 */
export function normalizeClipboardActionSpec(rawSpec, pluginId) {
    if (rawSpec === null || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
        return { ok: false, reason: "Clipboard action spec must be an object.", value: null };
    }
    const record = /** @type {Record<string, unknown>} */ (rawSpec);
    const rawId = typeof record.id === "string" ? record.id.trim() : "";
    if (!CLIPBOARD_ACTION_ID_PATTERN.test(rawId)) {
        return {
            ok: false,
            reason: "Clipboard action id must match [a-z][a-z0-9._-]{0,63}.",
            value: null,
        };
    }
    const label = sanitizeTransferLabel(record.label, MAX_TRANSFER_LABEL_CHARS);
    if (label === null) {
        return { ok: false, reason: "Clipboard action requires a non-empty label.", value: null };
    }
    const accepts = normalizeTransferTypes(record.accepts);
    if (accepts.length === 0) {
        return {
            ok: false,
            reason: "Clipboard action requires at least one valid accepted type.",
            value: null,
        };
    }
    const surfaces = normalizeClipboardSurfaces(record.surfaces);
    if (surfaces.length === 0) {
        return {
            ok: false,
            reason: "Clipboard action requires at least one valid target surface.",
            value: null,
        };
    }
    const rawIcon = typeof record.icon === "string" ? record.icon.trim().toLowerCase() : "";
    const icon = ICON_NAME_PATTERN.test(rawIcon) ? rawIcon : null;
    const rawPriority = record.priority;
    const priority =
        typeof rawPriority === "number" && Number.isFinite(rawPriority)
            ? Math.max(-10_000, Math.min(10_000, Math.round(rawPriority)))
            : 100;

    /** @type {Record<string, unknown> | null} */
    let whenHints = null;
    if (record.whenHints !== undefined && record.whenHints !== null) {
        if (typeof record.whenHints !== "object" || Array.isArray(record.whenHints)) {
            return {
                ok: false,
                reason: "Clipboard action whenHints must be a plain object.",
                value: null,
            };
        }
        const cloned = cloneBoundedTransferData(record.whenHints, {
            maxBytes: MAX_TRANSFER_HINTS_BYTES,
            maxDepth: 4,
        });
        if (!cloned.ok) {
            return {
                ok: false,
                reason: cloned.reason ?? "Invalid clipboard action whenHints.",
                value: null,
            };
        }
        whenHints = /** @type {Record<string, unknown>} */ (cloned.value);
    }

    return {
        ok: true,
        reason: null,
        value: Object.freeze({
            accepts,
            actionId: `${pluginId}:${rawId}`,
            icon,
            id: rawId,
            label,
            priority,
            surfaces,
            whenHints,
        }),
    };
}

/**
 * Normalizes a clipboard effect token to `"copy"` or `"cut"`.
 * @param {unknown} rawEffect Candidate effect string.
 * @returns {"copy" | "cut"}
 */
export function normalizeClipboardEffect(rawEffect) {
    return rawEffect === "cut" ? "cut" : "copy";
}

/**
 * Coerces a clipboard paste handler or action execution result under strict default-deny semantics.
 * @param {unknown} rawResult Raw handler return value.
 * @param {"copy" | "cut"} itemEffect Active clipboard item effect.
 * @returns {Readonly<{ accepted: boolean, consumeCut: boolean, effect: "copy" | "cut" | "none", message: string | null }>}
 */
export function normalizeClipboardPasteResult(rawResult, itemEffect) {
    const defaultEffect = normalizeClipboardEffect(itemEffect);
    if (rawResult === true) {
        return Object.freeze({
            accepted: true,
            consumeCut: defaultEffect === "cut",
            effect: defaultEffect,
            message: null,
        });
    }
    if (
        rawResult === null ||
        typeof rawResult !== "object" ||
        Array.isArray(rawResult) ||
        /** @type {{ accepted?: unknown }} */ (rawResult).accepted !== true
    ) {
        const message =
            rawResult !== null && typeof rawResult === "object" && !Array.isArray(rawResult)
                ? sanitizeTransferLabel(
                      /** @type {{ message?: unknown }} */ (rawResult).message,
                      MAX_TRANSFER_LABEL_CHARS
                  )
                : null;
        return Object.freeze({
            accepted: false,
            consumeCut: false,
            effect: /** @type {"none"} */ ("none"),
            message,
        });
    }
    const record = /** @type {{ consumeCut?: unknown, effect?: unknown, message?: unknown }} */ (
        rawResult
    );
    const resolvedEffect =
        record.effect === "copy" || record.effect === "cut" ? record.effect : defaultEffect;
    const consumeCut =
        typeof record.consumeCut === "boolean"
            ? record.consumeCut && defaultEffect === "cut"
            : resolvedEffect === "cut" && defaultEffect === "cut";
    const message = sanitizeTransferLabel(record.message, MAX_TRANSFER_LABEL_CHARS);
    return Object.freeze({
        accepted: true,
        consumeCut,
        effect: resolvedEffect,
        message,
    });
}

/**
 * Filters and deduplicates clipboard surface tokens against `CLIPBOARD_SURFACES`.
 * @param {unknown} rawSurfaces Candidate surface list.
 * @returns {ReadonlyArray<string>}
 */
export function normalizeClipboardSurfaces(rawSurfaces) {
    if (!Array.isArray(rawSurfaces)) {
        return Object.freeze([]);
    }
    /** @type {Array<string>} */
    const normalized = [];
    for (const candidate of rawSurfaces) {
        if (typeof candidate !== "string") {
            continue;
        }
        const trimmed = candidate.trim();
        if (CLIPBOARD_SURFACE_SET.has(trimmed) && !normalized.includes(trimmed)) {
            normalized.push(trimmed);
        }
    }
    return Object.freeze(normalized);
}

/**
 * Resolves the requested transfer effect given `allowedEffects` and whether `Ctrl` is pressed.
 * @param {ReadonlyArray<"move" | "copy">} allowedEffects Allowed transfer effects.
 * @param {boolean} ctrlKey Whether the Control modifier key is held.
 * @returns {"move" | "copy"}
 */
export function resolveRequestedTransferEffect(allowedEffects, ctrlKey) {
    const safeAllowed = normalizeAllowedTransferEffects(allowedEffects);
    if (ctrlKey && safeAllowed.includes("copy")) {
        return "copy";
    }
    return safeAllowed[0];
}

/**
 * Summarizes privacy-safe hover metadata from a `WindowTransferOffer` across `types`, `itemCount`,
 * `hints`, `samePluginMeta`, and `sourceOrigin`.
 * @param {unknown} rawOffer Candidate hover offer object.
 * @returns {Readonly<{
 *   hasFiles: boolean,
 *   hasFolders: boolean,
 *   hasSystemFsEntries: boolean,
 *   hasVaultFiles: boolean,
 *   inVaultHint: boolean | null,
 *   itemCount: number,
 *   samePluginEntries: ReadonlyArray<Readonly<{ kind: "file" | "folder", parentFolder: string | null, relativePath: string }>>,
 *   sourceOrigin: "internal" | "os",
 * }>}
 */
export function resolveTransferOfferSummary(rawOffer) {
    const offer =
        rawOffer !== null && typeof rawOffer === "object" && !Array.isArray(rawOffer)
            ? /** @type {Record<string, unknown>} */ (rawOffer)
            : {};
    const types = Array.isArray(offer.types) ? offer.types : [];
    const hasVaultFiles = types.includes(VAULT_FILES_TRANSFER_TYPE);
    const hasSystemFsEntries = types.includes(SYSTEM_FS_ENTRIES_TRANSFER_TYPE);
    const sourceOrigin = offer.sourceOrigin === "os" ? "os" : "internal";
    const hints =
        offer.hints !== null && typeof offer.hints === "object" && !Array.isArray(offer.hints)
            ? /** @type {Record<string, unknown>} */ (offer.hints)
            : null;
    const inVaultHint = typeof hints?.inVault === "boolean" ? hints.inVault : null;

    const samePluginEntries = extractSamePluginMetaEntries(offer.samePluginMeta);
    let hasFiles = false;
    let hasFolders = false;
    if (samePluginEntries.length > 0) {
        hasFiles = samePluginEntries.some((entry) => entry.kind === "file");
        hasFolders = samePluginEntries.some((entry) => entry.kind === "folder");
    } else if (hints !== null) {
        if (typeof hints.hasFiles === "boolean") {
            hasFiles = hints.hasFiles;
        }
        if (typeof hints.hasFolders === "boolean") {
            hasFolders = hints.hasFolders;
        }
        if (Array.isArray(hints.kinds)) {
            for (const kind of hints.kinds) {
                if (kind === "folder") {
                    hasFolders = true;
                } else if (kind === "file") {
                    hasFiles = true;
                }
            }
        }
    }
    if (!hasFiles && !hasFolders) {
        hasFiles = true;
    }

    const hintCount =
        typeof hints?.itemCount === "number" && Number.isSafeInteger(hints.itemCount) && hints.itemCount >= 1
            ? hints.itemCount
            : null;
    const itemCount = normalizeItemCount(
        offer.itemCount,
        samePluginEntries.length > 0 ? samePluginEntries.length : null,
        hintCount
    );

    return Object.freeze({
        hasFiles,
        hasFolders,
        hasSystemFsEntries,
        hasVaultFiles,
        inVaultHint,
        itemCount,
        samePluginEntries,
        sourceOrigin,
    });
}

/**
 * Clones and freezes `rawValue` while tracking cumulative UTF-8 JSON bytes in `state`.
 * @param {unknown} rawValue Untrusted transfer payload or metadata value.
 * @param {{ budget: number, error: string | null }} state Shared byte-budget state.
 * @param {number} maxBytes Byte limit reported in error messages.
 * @param {number} maxDepth Maximum nesting depth.
 * @returns {{ ok: boolean, reason: string | null, value: unknown }}
 */
function cloneBoundedTransferDataWithState(rawValue, state, maxBytes, maxDepth) {
    const visited = new Set();

    const consumeBytes = (amount) => {
        state.budget -= amount;
        if (state.budget < 0) {
            state.error = `Transfer payload exceeds maximum size (${maxBytes} bytes).`;
            return false;
        }
        return true;
    };

    const visit = (value, depth) => {
        if (state.error !== null) {
            return null;
        }
        if (depth > maxDepth) {
            state.error = `Transfer payload exceeds maximum nesting depth (${maxDepth}).`;
            return null;
        }
        if (value === null || value === undefined) {
            consumeBytes(4);
            return null;
        }
        const valueType = typeof value;
        if (valueType === "boolean") {
            consumeBytes(value ? 4 : 5);
            return value;
        }
        if (valueType === "number") {
            if (!Number.isFinite(value)) {
                consumeBytes(4);
                return null;
            }
            consumeBytes(String(value).length);
            return value;
        }
        if (valueType === "string") {
            const text = /** @type {string} */ (value);
            if (!consumeBytes(estimateUtf8JsonBytes(text))) {
                return null;
            }
            return text;
        }
        if (valueType !== "object") {
            state.error = `Unsupported transfer payload value type: ${valueType}.`;
            return null;
        }
        if (visited.has(value)) {
            state.error = "Transfer payload must not contain cyclic references.";
            return null;
        }
        visited.add(value);
        try {
            if (Array.isArray(value)) {
                if (!consumeBytes(2)) {
                    return null;
                }
                const clonedArray = [];
                for (let index = 0; index < value.length; index += 1) {
                    if (index > 0 && !consumeBytes(1)) {
                        return null;
                    }
                    const clonedEntry = visit(value[index], depth + 1);
                    if (state.error !== null) {
                        return null;
                    }
                    clonedArray.push(clonedEntry);
                }
                return Object.freeze(clonedArray);
            }
            if (!isPlainTransferObject(value)) {
                state.error = "Transfer payload objects must be plain JSON-compatible objects.";
                return null;
            }
            if (!consumeBytes(2)) {
                return null;
            }
            /** @type {Record<string, unknown>} */
            const clonedObject = {};
            const keys = Object.keys(value);
            let emitted = 0;
            for (const key of keys) {
                if (FORBIDDEN_OBJECT_KEYS.has(key)) {
                    continue;
                }
                const rawProperty = /** @type {Record<string, unknown>} */ (value)[key];
                if (rawProperty === undefined) {
                    continue;
                }
                if (
                    !consumeBytes(
                        (emitted > 0 ? 1 : 0) + estimateUtf8JsonBytes(key) + 1
                    )
                ) {
                    return null;
                }
                const clonedProperty = visit(rawProperty, depth + 1);
                if (state.error !== null) {
                    return null;
                }
                clonedObject[key] = clonedProperty;
                emitted += 1;
            }
            return Object.freeze(clonedObject);
        } finally {
            visited.delete(value);
        }
    };

    const cloned = visit(rawValue, 0);
    if (state.error !== null) {
        return { ok: false, reason: state.error, value: null };
    }
    return { ok: true, reason: null, value: cloned };
}

/**
 * Estimates the UTF-8 JSON byte cost of a string without allocating an encoded buffer.
 * @param {string} text Input string.
 * @returns {number}
 */
function estimateUtf8JsonBytes(text) {
    let bytes = 2;
    for (let index = 0; index < text.length; index += 1) {
        const codeUnit = text.charCodeAt(index);
        if (codeUnit < 0x80) {
            bytes += 1;
        } else if (codeUnit < 0x800) {
            bytes += 2;
        } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
            bytes += 4;
            index += 1;
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

function extractPathBaseName(rawPath) {
    const normalized = String(rawPath ?? "").replace(BACKSLASH_PATTERN, "/").replace(TRIM_SLASH_PATTERN, "");
    const parts = normalized.split("/");
    return parts[parts.length - 1] || normalized || "Item";
}

function extractRawSystemEntryList(rawValue) {
    if (Array.isArray(rawValue)) {
        return rawValue;
    }
    if (rawValue === null || typeof rawValue !== "object") {
        return null;
    }
    const record = /** @type {{ entries?: unknown, paths?: unknown }} */ (rawValue);
    if (Array.isArray(record.entries)) {
        return record.entries;
    }
    if (Array.isArray(record.paths)) {
        return record.paths;
    }
    return null;
}

function extractRawVaultEntryList(rawValue) {
    if (Array.isArray(rawValue)) {
        return rawValue;
    }
    if (rawValue === null || typeof rawValue !== "object") {
        return null;
    }
    const record = /** @type {{ entries?: unknown }} */ (rawValue);
    return Array.isArray(record.entries) ? record.entries : null;
}

function extractSamePluginMetaEntries(rawMeta) {
    if (rawMeta === null || typeof rawMeta !== "object" || Array.isArray(rawMeta)) {
        return Object.freeze([]);
    }
    const rawEntries = /** @type {{ entries?: unknown }} */ (rawMeta).entries;
    if (!Array.isArray(rawEntries) || rawEntries.length === 0) {
        return Object.freeze([]);
    }
    /** @type {Array<Readonly<{ kind: "file" | "folder", parentFolder: string | null, relativePath: string }>>} */
    const entries = [];
    for (const item of rawEntries) {
        if (entries.length >= MAX_TRANSFER_ENTRIES) {
            break;
        }
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
            continue;
        }
        const record = /** @type {Record<string, unknown>} */ (item);
        const relativePath = sanitizeSafeVaultRelativePath(record.relativePath);
        if (relativePath === null) {
            continue;
        }
        const kind = record.kind === "folder" || record.isDir === true ? "folder" : "file";
        const parentFolder =
            typeof record.parentFolder === "string"
                ? record.parentFolder.replace(BACKSLASH_PATTERN, "/").replace(TRIM_SLASH_PATTERN, "")
                : null;
        entries.push(Object.freeze({ kind, parentFolder, relativePath }));
    }
    return Object.freeze(entries);
}

function inferCollectionLength(rawValue) {
    if (Array.isArray(rawValue) && rawValue.length > 0) {
        return rawValue.length;
    }
    if (rawValue === null || typeof rawValue !== "object") {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (rawValue);
    for (const key of ["entries", "paths", "entities", "blocks"]) {
        const list = record[key];
        if (Array.isArray(list) && list.length > 0) {
            return list.length;
        }
    }
    return null;
}

function inferTransferItemCount(payload, dataByType, types) {
    if (dataByType !== null) {
        for (const transferType of types) {
            const count = inferCollectionLength(dataByType[transferType]);
            if (count !== null) {
                return count;
            }
        }
    }
    const directCount = inferCollectionLength(payload);
    if (directCount !== null) {
        return directCount;
    }
    if (payload !== null && typeof payload === "object" && !Array.isArray(payload)) {
        const record = /** @type {Record<string, unknown>} */ (payload);
        for (const transferType of types) {
            const count = inferCollectionLength(record[transferType]);
            if (count !== null) {
                return count;
            }
        }
    }
    return null;
}

function isPlainTransferObject(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
        return false;
    }
    const prototype = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null;
}

/**
 * Resolves a bounded positive item count from explicit count, preview count, or inferred collection size.
 * @param {unknown} rawItemCount Explicit `itemCount` candidate.
 * @param {number | null | undefined} previewCount Normalized preview count.
 * @param {number | null} [inferredCount] Inferred multi-entry payload length.
 * @returns {number}
 */
function normalizeItemCount(rawItemCount, previewCount, inferredCount = null) {
    if (typeof rawItemCount === "number" && Number.isSafeInteger(rawItemCount) && rawItemCount >= 1) {
        return Math.min(MAX_TRANSFER_PREVIEW_COUNT, rawItemCount);
    }
    if (typeof previewCount === "number" && Number.isSafeInteger(previewCount) && previewCount >= 1) {
        return Math.min(MAX_TRANSFER_PREVIEW_COUNT, previewCount);
    }
    if (typeof inferredCount === "number" && Number.isSafeInteger(inferredCount) && inferredCount >= 1) {
        return Math.min(MAX_TRANSFER_PREVIEW_COUNT, inferredCount);
    }
    return 1;
}

function normalizeSystemFsEntryItem(item) {
    if (typeof item === "string") {
        const path = sanitizeSafeSystemPath(item);
        if (path === null) {
            return null;
        }
        return Object.freeze({
            isDir: false,
            mimeType: null,
            name: extractPathBaseName(path),
            path,
        });
    }
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (item);
    const path = sanitizeSafeSystemPath(record.path);
    if (path === null) {
        return null;
    }
    const name = sanitizeTransferLabel(record.name, 160) ?? extractPathBaseName(path);
    const rawMime = typeof record.mimeType === "string" ? record.mimeType.trim().toLowerCase() : "";
    const mimeType =
        rawMime.length > 0 && rawMime.length <= MAX_MIME_CHARS && SAFE_SCALAR_TOKEN_PATTERN.test(rawMime)
            ? rawMime
            : null;
    return Object.freeze({
        isDir: Boolean(record.isDir || record.kind === "folder"),
        mimeType,
        name,
        path,
    });
}

function normalizeVaultFileEntryItem(item) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (item);
    const relativePath = sanitizeSafeVaultRelativePath(record.relativePath ?? record.path);
    if (relativePath === null) {
        return null;
    }
    const kind = record.kind === "folder" || record.isDir === true ? "folder" : "file";
    const displayName =
        sanitizeTransferLabel(record.displayName ?? record.name, 160) ??
        extractPathBaseName(relativePath);
    const rawEntityId = typeof record.entityId === "string" ? record.entityId.trim() : "";
    const entityId =
        rawEntityId.length > 0 &&
        rawEntityId.length <= MAX_ENTITY_ID_CHARS &&
        SAFE_SCALAR_TOKEN_PATTERN.test(rawEntityId)
            ? rawEntityId
            : null;
    return Object.freeze({
        displayName,
        entityId,
        kind,
        relativePath,
    });
}

function resolveEntryLimit(rawLimit) {
    if (typeof rawLimit === "number" && Number.isSafeInteger(rawLimit) && rawLimit >= 1) {
        return Math.min(MAX_TRANSFER_ENTRIES, rawLimit);
    }
    return MAX_TRANSFER_ENTRIES;
}

function resolveTypedTransferRepresentation(transferOrPayload, targetType) {
    if (transferOrPayload === null || transferOrPayload === undefined) {
        return null;
    }
    if (Array.isArray(transferOrPayload)) {
        return transferOrPayload;
    }
    if (typeof transferOrPayload !== "object") {
        return null;
    }
    const record = /** @type {Record<string, unknown>} */ (transferOrPayload);
    const dataByType =
        record.dataByType !== null &&
        typeof record.dataByType === "object" &&
        !Array.isArray(record.dataByType)
            ? /** @type {Record<string, unknown>} */ (record.dataByType)
            : null;
    if (dataByType !== null && Object.hasOwn(dataByType, targetType)) {
        return dataByType[targetType];
    }
    const types = Array.isArray(record.types) ? record.types : null;
    if (types !== null && !types.includes(targetType)) {
        return null;
    }
    if ("payload" in record) {
        const inner = record.payload;
        if (inner !== null && typeof inner === "object" && !Array.isArray(inner)) {
            const innerRecord = /** @type {Record<string, unknown>} */ (inner);
            if (Object.hasOwn(innerRecord, targetType)) {
                return innerRecord[targetType];
            }
        }
        return inner;
    }
    if (Object.hasOwn(record, targetType)) {
        return record[targetType];
    }
    return record;
}

function sanitizeSafeSystemPath(rawPath) {
    if (typeof rawPath !== "string") {
        return null;
    }
    const trimmed = rawPath.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_TRANSFER_PATH_CHARS ||
        FORBIDDEN_CONTROL_PATH_PATTERN.test(trimmed)
    ) {
        return null;
    }
    return trimmed;
}

function sanitizeSafeVaultRelativePath(rawPath) {
    if (typeof rawPath !== "string") {
        return null;
    }
    const trimmed = rawPath.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_TRANSFER_PATH_CHARS ||
        FORBIDDEN_CONTROL_PATH_PATTERN.test(trimmed)
    ) {
        return null;
    }
    const normalized = trimmed.replace(BACKSLASH_PATTERN, "/");
    if (normalized.startsWith("/") || normalized.endsWith("/")) {
        return null;
    }
    const segments = normalized.split("/");
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            return null;
        }
    }
    return normalized;
}

function normalizeTransferPreview(rawPreview) {
    const record =
        rawPreview !== null && typeof rawPreview === "object" && !Array.isArray(rawPreview)
            ? /** @type {Record<string, unknown>} */ (rawPreview)
            : {};
    const label = sanitizeTransferLabel(record.label, MAX_TRANSFER_LABEL_CHARS) ?? "Item";
    const count =
        typeof record.count === "number" && Number.isSafeInteger(record.count) && record.count >= 1
            ? Math.min(MAX_TRANSFER_PREVIEW_COUNT, record.count)
            : null;
    const rawIcon = typeof record.icon === "string" ? record.icon.trim().toLowerCase() : "";
    const icon = ICON_NAME_PATTERN.test(rawIcon) ? rawIcon : null;
    return Object.freeze({ count, icon, label });
}

function sanitizeTransferLabel(rawValue, maxLength) {
    if (typeof rawValue !== "string") {
        return null;
    }
    const cleaned = rawValue.replace(CONTROL_CHARS_PATTERN, " ").trim();
    if (cleaned.length === 0) {
        return null;
    }
    return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/**
 * Strips functions, DOM/host objects, symbols, and prototype-pollution keys from `rawContext`
 * before crossing a `plugin-bridge/1` sandbox boundary, returning a bounded frozen JSON object.
 * @param {unknown} rawContext Candidate clipboard surface context.
 * @returns {Record<string, unknown>}
 */
export function sanitizeExternalSurfaceContext(rawContext) {
    if (rawContext === null || typeof rawContext !== "object" || Array.isArray(rawContext)) {
        return Object.freeze({});
    }
    const stripped = stripNonJsonObjectProperties(
        /** @type {Record<string, unknown>} */ (rawContext),
        0,
        new Set()
    );
    const cloned = cloneBoundedTransferData(stripped, { maxBytes: MAX_TRANSFER_HINTS_BYTES });
    if (
        cloned.ok &&
        cloned.value !== null &&
        typeof cloned.value === "object" &&
        !Array.isArray(cloned.value)
    ) {
        return /** @type {Record<string, unknown>} */ (cloned.value);
    }
    const fallbackSurface =
        typeof /** @type {{ surface?: unknown }} */ (rawContext).surface === "string"
            ? /** @type {{ surface: string }} */ (rawContext).surface
            : "global";
    return Object.freeze({ surface: fallbackSurface });
}

/**
 * @param {Record<string, unknown>} source
 * @param {number} depth
 * @param {Set<object>} seen
 * @returns {Record<string, unknown>}
 */
function stripNonJsonObjectProperties(source, depth, seen) {
    /** @type {Record<string, unknown>} */
    const out = {};
    if (depth >= MAX_TRANSFER_JSON_DEPTH || seen.has(source)) {
        return out;
    }
    seen.add(source);
    try {
        for (const [key, value] of Object.entries(source)) {
            if (FORBIDDEN_OBJECT_KEYS.has(key)) {
                continue;
            }
            const safe = stripNonJsonValue(value, depth + 1, seen);
            if (safe !== undefined) {
                out[key] = safe;
            }
        }
    } finally {
        seen.delete(source);
    }
    return out;
}

/**
 * @param {unknown} value
 * @param {number} depth
 * @param {Set<object>} seen
 * @returns {unknown}
 */
function stripNonJsonValue(value, depth, seen) {
    if (value === null || typeof value === "string" || typeof value === "boolean") {
        return value;
    }
    if (typeof value === "number") {
        return Number.isFinite(value) ? value : undefined;
    }
    if (depth >= MAX_TRANSFER_JSON_DEPTH || typeof value !== "object") {
        return undefined;
    }
    if (Array.isArray(value)) {
        if (seen.has(value)) {
            return undefined;
        }
        seen.add(value);
        try {
            const items = [];
            for (const item of value) {
                const safeItem = stripNonJsonValue(item, depth + 1, seen);
                if (safeItem !== undefined) {
                    items.push(safeItem);
                }
            }
            return items;
        } finally {
            seen.delete(value);
        }
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
        return undefined;
    }
    return stripNonJsonObjectProperties(/** @type {Record<string, unknown>} */ (value), depth, seen);
}
