// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free custom color/filter group editing, precedence reordering, and bounded
 * vault-scoped group preset codecs for the optional Core `app-graph` plugin.
 */

import { normalizeNomFieldName } from "./graph_query.js";
import {
    MAX_COLOR_GROUPS,
    createColorGroupRule,
    normalizeColorByMode,
    sanitizeSingleLineLabel,
} from "./graph_state.js";

/** @typedef {import("./graph_state.js").GraphColorByMode} GraphColorByMode */
/** @typedef {import("./graph_state.js").GraphColorGroupRule} GraphColorGroupRule */
/** @typedef {import("./graph_state.js").GraphGroupCriterion} GraphGroupCriterion */
/** @typedef {import("./graph_state.js").GraphWindowState} GraphWindowState */
/** @typedef {import("./graph_theme.js").GraphColorSlot} GraphColorSlot */

/**
 * @typedef {{
 *   colorBy: GraphColorByMode,
 *   colorByField: string,
 *   colorGroups: Array<GraphColorGroupRule>,
 *   id: string,
 *   name: string,
 * }} GraphGroupPreset
 */

export const GRAPH_DEFAULT_PRESET_SETTINGS_KEY = "default_preset_id";
export const GRAPH_PRESETS_SETTINGS_KEY = "presets";
export const MAX_GROUP_PRESETS = 16;
export const MAX_PRESET_NAME_LENGTH = 48;

const FORBIDDEN_NOM_SCALARS_PATTERN =
    /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const FORBIDDEN_SECRET_KEY_PATTERN =
    /api_key|apikey|authorization|bearer|credential|passwd|password|private_key|secret|token/i;
const INVALID_RECORD_KEY_CHARS_PATTERN = /[^0-9A-Za-z_-]+/g;
const LEADING_TRAILING_DASHES_PATTERN = /^-+|-+$/g;
const MAX_RECORD_KEY_LENGTH = 64;
const RULE_KEY_PREFIX = "r_";
const SAFE_RECORD_KEY_PATTERN = /^[0-9A-Za-z_-]{1,64}$/;
const UNSAFE_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Applies a saved group preset to a window state, replacing `colorBy` and `colorGroups` and
 * clearing `soloGroupId` while preserving active search, mode, camera, pins, and facet filters.
 * @param {GraphWindowState} windowState Existing window state.
 * @param {GraphGroupPreset} preset Preset to apply.
 * @returns {GraphWindowState}
 */
export function applyGroupPresetToState(windowState, preset) {
    return {
        ...windowState,
        colorBy: preset.colorBy,
        colorByField: preset.colorByField ?? "",
        colorGroups: preset.colorGroups.map((rule) => ({ ...rule })),
        soloGroupId: null,
    };
}

/**
 * Creates a validated reusable color/filter group preset from a draft name and active rules.
 * @param {{
 *   colorBy?: unknown,
 *   colorByField?: unknown,
 *   colorGroups?: unknown,
 *   id?: unknown,
 *   name: unknown,
 * }} input Raw preset fields.
 * @param {number} [sequenceIndex] Fallback sequence index for generated IDs.
 * @returns {GraphGroupPreset | null}
 */
export function createGroupPreset(input, sequenceIndex = 0) {
    if (!input || typeof input !== "object") {
        return null;
    }
    const name = sanitizeSingleLineLabel(input.name, MAX_PRESET_NAME_LENGTH);
    if (name.length === 0) {
        return null;
    }

    const colorBy = normalizeColorByMode(input.colorBy, "custom");
    const colorByField = normalizeNomFieldName(input.colorByField) ?? "";
    /** @type {Array<GraphColorGroupRule>} */
    const colorGroups = [];
    /** @type {Set<string>} */
    const seenIds = new Set();
    if (Array.isArray(input.colorGroups)) {
        for (
            let index = 0;
            index < input.colorGroups.length && colorGroups.length < MAX_COLOR_GROUPS;
            index += 1
        ) {
            const rule = createColorGroupRule(
                /** @type {any} */ (input.colorGroups[index]),
                index
            );
            if (rule !== null) {
                let uniqueId = rule.id;
                let suffix = 2;
                while (seenIds.has(uniqueId)) {
                    uniqueId = `${rule.id.slice(0, 56)}-${suffix}`;
                    suffix += 1;
                }
                seenIds.add(uniqueId);
                colorGroups.push(uniqueId === rule.id ? rule : { ...rule, id: uniqueId });
            }
        }
    }

    const rawId = sanitizeSingleLineLabel(input.id, MAX_RECORD_KEY_LENGTH);
    const id = sanitizePresetRecordKey(rawId, sequenceIndex);

    return {
        colorBy,
        colorByField,
        colorGroups,
        id,
        name,
    };
}

/**
 * Deserializes a `vault_shared` settings `Record` back into an ordered `Array<GraphGroupPreset>`
 * sorted by `order` then `id` (with each preset's `colorGroups` sorted by `order` then `id`),
 * mapping `color` -> `colorToken`, rejecting prototype keys and malformed entries, and capping at
 * `MAX_GROUP_PRESETS` and `MAX_COLOR_GROUPS`.
 * @param {unknown} rawRecord Raw `presets` value read from `vault_shared` settings.
 * @returns {Array<GraphGroupPreset>}
 */
export function deserializeGraphPresetsRecord(rawRecord) {
    if (!rawRecord || typeof rawRecord !== "object" || Array.isArray(rawRecord)) {
        return [];
    }
    /** @type {Array<{ id: string, order: number, raw: Record<string, unknown> }>} */
    const candidates = [];
    for (const [rawPresetKey, rawValue] of Object.entries(rawRecord)) {
        if (
            UNSAFE_OBJECT_KEYS.has(rawPresetKey) ||
            !isSafeSettingsRecordKey(rawPresetKey) ||
            !rawValue ||
            typeof rawValue !== "object" ||
            Array.isArray(rawValue)
        ) {
            continue;
        }
        const entry = /** @type {Record<string, unknown>} */ (rawValue);
        const order =
            typeof entry.order === "number" && Number.isFinite(entry.order)
                ? Math.trunc(entry.order)
                : Number.MAX_SAFE_INTEGER;
        candidates.push({ id: rawPresetKey, order, raw: entry });
    }
    candidates.sort(compareOrderThenId);

    /** @type {Array<GraphGroupPreset>} */
    const presets = [];
    /** @type {Set<string>} */
    const seenPresetIds = new Set();
    for (
        let index = 0;
        index < candidates.length && presets.length < MAX_GROUP_PRESETS;
        index += 1
    ) {
        const candidate = candidates[index];
        const colorGroups = deserializePresetGroupsRecord(candidate.raw.groups);
        const preset = createGroupPreset(
            {
                colorBy: candidate.raw.color_by,
                colorByField: candidate.raw.color_by_field,
                colorGroups,
                id: candidate.id,
                name: candidate.raw.name,
            },
            index
        );
        if (preset === null) {
            continue;
        }
        const uniqueId = resolveUniqueRecordKey(preset.id, "preset-", index, seenPresetIds);
        presets.push(uniqueId === preset.id ? preset : { ...preset, id: uniqueId });
    }
    return presets;
}

/**
 * Moves a custom color/filter group rule up (`delta < 0`) or down (`delta > 0`) in precedence
 * order, returning a new array without mutating the input.
 * @param {ReadonlyArray<GraphColorGroupRule>} rules Existing ordered group rules.
 * @param {string} groupId Target rule identifier.
 * @param {number} delta Relative index offset (`-1` up, `+1` down).
 * @returns {Array<GraphColorGroupRule>}
 */
export function moveColorGroupRule(rules, groupId, delta) {
    const currentIndex = rules.findIndex((rule) => rule.id === groupId);
    if (currentIndex < 0 || !Number.isFinite(delta) || delta === 0) {
        return [...rules];
    }
    const targetIndex = Math.max(
        0,
        Math.min(rules.length - 1, currentIndex + Math.trunc(delta))
    );
    if (targetIndex === currentIndex) {
        return [...rules];
    }
    const nextRules = [...rules];
    const [moved] = nextRules.splice(currentIndex, 1);
    nextRules.splice(targetIndex, 0, moved);
    return nextRules;
}

/**
 * Normalizes a persisted array of reusable vault group presets, deduplicating IDs and capping
 * cardinality at `MAX_GROUP_PRESETS`.
 * @param {unknown} raw Persisted preset array.
 * @returns {Array<GraphGroupPreset>}
 */
export function normalizeGraphPresetCatalog(raw) {
    if (!Array.isArray(raw)) {
        return [];
    }
    /** @type {Array<GraphGroupPreset>} */
    const presets = [];
    /** @type {Set<string>} */
    const seenIds = new Set();

    for (let index = 0; index < raw.length && presets.length < MAX_GROUP_PRESETS; index += 1) {
        const preset = createGroupPreset(/** @type {any} */ (raw[index]), index);
        if (preset === null) {
            continue;
        }
        let uniqueId = preset.id;
        let suffix = 2;
        while (seenIds.has(uniqueId)) {
            uniqueId = `${preset.id.slice(0, 56)}-${suffix}`;
            suffix += 1;
        }
        seenIds.add(uniqueId);
        presets.push(uniqueId === preset.id ? preset : { ...preset, id: uniqueId });
    }
    return presets;
}

/**
 * Serializes an ordered array of group presets into a `vault_shared`-compliant nested `Record`
 * (max depth 4, safe `[0-9A-Za-z_-]{1,64}` keys with zero forbidden secret substrings, zero null/
 * undefined fields, and zero arrays). Returns `null` when empty.
 * @param {ReadonlyArray<GraphGroupPreset>} presets Ordered group presets.
 * @returns {Record<string, Record<string, any>> | null}
 */
export function serializeGraphPresetsRecord(presets) {
    if (!Array.isArray(presets) || presets.length === 0) {
        return null;
    }
    /** @type {Record<string, Record<string, any>>} */
    const presetsRecord = {};
    /** @type {Set<string>} */
    const seenPresetKeys = new Set();
    let presetOrder = 0;

    for (let index = 0; index < presets.length && presetOrder < MAX_GROUP_PRESETS; index += 1) {
        const normalized = createGroupPreset(presets[index], index);
        if (normalized === null) {
            continue;
        }
        const cleanName = stripForbiddenNomScalars(normalized.name);
        if (cleanName.length === 0) {
            continue;
        }
        const presetKey = resolveUniqueRecordKey(
            sanitizePresetRecordKey(normalized.id, presetOrder),
            "preset-",
            presetOrder,
            seenPresetKeys
        );

        /** @type {Record<string, Record<string, boolean | number | string>>} */
        const groupsRecord = {};
        /** @type {Set<string>} */
        const seenRuleKeys = new Set();
        let ruleOrder = 0;
        for (
            let ruleIndex = 0;
            ruleIndex < normalized.colorGroups.length && ruleOrder < MAX_COLOR_GROUPS;
            ruleIndex += 1
        ) {
            const rule = normalized.colorGroups[ruleIndex];
            const ruleKey = resolveUniqueRecordKey(
                sanitizeRuleRecordKey(rule.id, ruleOrder),
                RULE_KEY_PREFIX,
                ruleOrder,
                seenRuleKeys
            );
            /** @type {Record<string, boolean | number | string>} */
            const ruleRecord = {
                color: rule.colorToken,
                kind: rule.kind,
                order: ruleOrder,
                value: stripForbiddenNomScalars(rule.value),
                visible: Boolean(rule.visible),
            };
            const cleanLabel = stripForbiddenNomScalars(rule.label);
            if (cleanLabel.length > 0) {
                ruleRecord.label = cleanLabel;
            }
            groupsRecord[ruleKey] = ruleRecord;
            ruleOrder += 1;
        }

        /** @type {Record<string, any>} */
        const presetRecord = {
            color_by: normalized.colorBy,
            name: cleanName,
            order: presetOrder,
        };
        const cleanColorByField = stripForbiddenNomScalars(normalized.colorByField ?? "");
        if (cleanColorByField.length > 0) {
            presetRecord.color_by_field = cleanColorByField;
        }
        if (ruleOrder > 0) {
            presetRecord.groups = groupsRecord;
        }
        presetsRecord[presetKey] = presetRecord;
        presetOrder += 1;
    }

    return presetOrder > 0 ? presetsRecord : null;
}

/**
 * Serializes a validated group preset into a clean JSON-safe record.
 * @param {GraphGroupPreset} preset Active preset.
 * @returns {Record<string, unknown>}
 */
export function serializeGroupPreset(preset) {
    return {
        colorBy: preset.colorBy,
        colorByField: preset.colorByField ?? "",
        colorGroups: preset.colorGroups.map((rule) => ({
            colorToken: rule.colorToken,
            id: rule.id,
            kind: rule.kind,
            label: rule.label,
            value: rule.value,
            visible: rule.visible,
        })),
        id: preset.id,
        name: preset.name,
    };
}

/**
 * Updates one existing custom color/filter group rule in place (preserving its `id` and
 * `visible` flag). Returns `null` when the target rule does not exist or validation fails.
 * @param {ReadonlyArray<GraphColorGroupRule>} rules Existing ordered group rules.
 * @param {string} groupId Rule identifier to edit.
 * @param {{
 *   colorToken?: GraphColorSlot,
 *   kind?: GraphGroupCriterion,
 *   label?: string,
 *   value?: string,
 * }} patch Proposed rule edits.
 * @returns {Array<GraphColorGroupRule> | null}
 */
export function updateColorGroupRule(rules, groupId, patch) {
    const index = rules.findIndex((rule) => rule.id === groupId);
    if (index < 0 || !patch || typeof patch !== "object") {
        return null;
    }
    const existing = rules[index];
    const nextKind = patch.kind ?? existing.kind;
    const nextValue = patch.value !== undefined ? patch.value : existing.value;
    const sanitizedLabel =
        patch.label !== undefined ? sanitizeSingleLineLabel(patch.label, 64) : existing.label;

    const validated = createColorGroupRule(
        {
            colorToken: patch.colorToken ?? existing.colorToken,
            id: existing.id,
            kind: nextKind,
            label: sanitizedLabel,
            value: nextValue,
            visible: existing.visible,
        },
        index
    );
    if (validated === null) {
        return null;
    }

    const nextRules = [...rules];
    nextRules[index] = validated;
    return nextRules;
}

function compareOrderThenId(left, right) {
    if (left.order !== right.order) {
        return left.order - right.order;
    }
    if (left.id < right.id) {
        return -1;
    }
    if (left.id > right.id) {
        return 1;
    }
    return 0;
}

function deserializePresetGroupsRecord(rawGroups) {
    if (!rawGroups || typeof rawGroups !== "object" || Array.isArray(rawGroups)) {
        return [];
    }
    /** @type {Array<{ id: string, order: number, raw: Record<string, unknown> }>} */
    const candidates = [];
    for (const [rawRuleKey, rawRule] of Object.entries(rawGroups)) {
        if (
            UNSAFE_OBJECT_KEYS.has(rawRuleKey) ||
            !isSafeSettingsRecordKey(rawRuleKey) ||
            !rawRule ||
            typeof rawRule !== "object" ||
            Array.isArray(rawRule)
        ) {
            continue;
        }
        const entry = /** @type {Record<string, unknown>} */ (rawRule);
        const ruleId =
            rawRuleKey.startsWith(RULE_KEY_PREFIX) && rawRuleKey.length > RULE_KEY_PREFIX.length
                ? rawRuleKey.slice(RULE_KEY_PREFIX.length)
                : rawRuleKey;
        const order =
            typeof entry.order === "number" && Number.isFinite(entry.order)
                ? Math.trunc(entry.order)
                : Number.MAX_SAFE_INTEGER;
        candidates.push({ id: ruleId, order, raw: entry });
    }
    candidates.sort(compareOrderThenId);

    /** @type {Array<GraphColorGroupRule>} */
    const rules = [];
    /** @type {Set<string>} */
    const seenIds = new Set();
    for (
        let index = 0;
        index < candidates.length && rules.length < MAX_COLOR_GROUPS;
        index += 1
    ) {
        const candidate = candidates[index];
        const rule = createColorGroupRule(
            {
                colorToken: candidate.raw.color,
                id: candidate.id,
                kind: candidate.raw.kind,
                label: candidate.raw.label,
                value: candidate.raw.value,
                visible: candidate.raw.visible,
            },
            index
        );
        if (rule === null) {
            continue;
        }
        let uniqueId = rule.id;
        let suffix = 2;
        while (seenIds.has(uniqueId)) {
            uniqueId = `${rule.id.slice(0, 56)}-${suffix}`;
            suffix += 1;
        }
        seenIds.add(uniqueId);
        rules.push(uniqueId === rule.id ? rule : { ...rule, id: uniqueId });
    }
    return rules;
}

function generateUniquePresetId(sequenceIndex) {
    const cryptoApi = globalThis.crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
        const candidate = `preset-${cryptoApi.randomUUID().slice(0, 12)}`;
        if (isSafeSettingsRecordKey(candidate)) {
            return candidate;
        }
    }
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const bytes = new Uint32Array(2);
        cryptoApi.getRandomValues(bytes);
        const candidate = `preset-${bytes[0].toString(16).padStart(8, "0")}${bytes[1].toString(16).padStart(8, "0")}`;
        if (isSafeSettingsRecordKey(candidate)) {
            return candidate;
        }
    }
    return `preset-${sequenceIndex + 1}-${Date.now().toString(16)}`;
}

function isSafeSettingsRecordKey(key) {
    if (
        typeof key !== "string" ||
        !SAFE_RECORD_KEY_PATTERN.test(key) ||
        UNSAFE_OBJECT_KEYS.has(key)
    ) {
        return false;
    }
    return !FORBIDDEN_SECRET_KEY_PATTERN.test(key);
}

function resolveUniqueRecordKey(candidate, fallbackPrefix, fallbackIndex, seenKeys) {
    const base = isSafeSettingsRecordKey(candidate)
        ? candidate
        : `${fallbackPrefix}${fallbackIndex + 1}`;
    let uniqueKey = base;
    let suffix = 2;
    while (seenKeys.has(uniqueKey) || !isSafeSettingsRecordKey(uniqueKey)) {
        uniqueKey = `${base.slice(0, 56)}_${suffix}`;
        suffix += 1;
    }
    seenKeys.add(uniqueKey);
    return uniqueKey;
}

function sanitizePresetRecordKey(rawId, sequenceIndex) {
    if (typeof rawId === "string" && rawId.length > 0) {
        const cleaned = rawId
            .replace(INVALID_RECORD_KEY_CHARS_PATTERN, "-")
            .replace(LEADING_TRAILING_DASHES_PATTERN, "")
            .slice(0, MAX_RECORD_KEY_LENGTH);
        if (isSafeSettingsRecordKey(cleaned)) {
            return cleaned;
        }
    }
    return generateUniquePresetId(sequenceIndex);
}

function sanitizeRuleRecordKey(rawId, sequenceIndex) {
    const fallback = `${RULE_KEY_PREFIX}${sequenceIndex + 1}`;
    if (typeof rawId !== "string" || rawId.length === 0) {
        return fallback;
    }
    const cleaned = rawId
        .replace(INVALID_RECORD_KEY_CHARS_PATTERN, "-")
        .replace(LEADING_TRAILING_DASHES_PATTERN, "")
        .slice(0, MAX_RECORD_KEY_LENGTH - RULE_KEY_PREFIX.length);
    if (cleaned.length === 0) {
        return fallback;
    }
    const prefixed = `${RULE_KEY_PREFIX}${cleaned}`;
    return isSafeSettingsRecordKey(prefixed) ? prefixed : fallback;
}

function stripForbiddenNomScalars(rawValue) {
    if (typeof rawValue !== "string") {
        return "";
    }
    return rawValue.replace(FORBIDDEN_NOM_SCALARS_PATTERN, "").trim();
}
