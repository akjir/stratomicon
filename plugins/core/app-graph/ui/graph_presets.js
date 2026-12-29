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

export const MAX_GROUP_PRESETS = 16;
export const MAX_PRESET_NAME_LENGTH = 48;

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

    const rawId = sanitizeSingleLineLabel(input.id, 64);
    const id = rawId.length > 0 ? rawId : generateUniquePresetId(sequenceIndex);

    return {
        colorBy,
        colorByField,
        colorGroups,
        id,
        name,
    };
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

function generateUniquePresetId(sequenceIndex) {
    const cryptoApi = globalThis.crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === "function") {
        return `preset-${cryptoApi.randomUUID().slice(0, 12)}`;
    }
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const bytes = new Uint32Array(2);
        cryptoApi.getRandomValues(bytes);
        return `preset-${bytes[0].toString(36)}${bytes[1].toString(36)}`;
    }
    return `preset-${sequenceIndex + 1}-${Date.now()}`;
}
