// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure AST parser, canonical serializer, key/label normalizer, and immutable model helpers for
 * Optional Core `app-infobox` (`app-infobox::infobox`).
 *
 * Preserves `block.attributes` (such as `fixed=top`), exact existing raw keys, interleaved
 * `section`/`slot`/row order, multi-value `arg rest` rows, and unrecognized `NOM-EXT-001` fields
 * and sub-blocks across round-trips.
 */

/** @type {ReadonlyArray<InfoboxAccent>} */
export const ACCENT_VALUES = Object.freeze(["none", "accent", "success", "warn", "danger"]);
export const APP_INFOBOX_BLOCK_DIRECTIVE = "app-infobox::infobox";
export const APP_INFOBOX_PLUGIN_ID = "app-infobox";
/** @type {ReadonlyArray<InfoboxBadgeTone>} */
export const BADGE_TONE_VALUES = Object.freeze(["neutral", "accent", "success", "warn", "danger"]);
/** @type {ReadonlyArray<InfoboxLayout>} */
export const LAYOUT_VALUES = Object.freeze(["full", "split-right", "split-left"]);
export const MAX_BADGE_SCALARS = 64;
export const MAX_CAPTION_SCALARS = 512;
export const MAX_FIELD_KEY_BYTES = 64;
export const MAX_HEADER_TEXT_SCALARS = 256;
export const MAX_INFOBOX_ROWS = 128;
export const MAX_INFOBOX_SECTIONS = 32;
export const MAX_INFOBOX_SLOTS = 8;
export const MAX_LABEL_SCALARS = 128;
export const MAX_ROW_VALUE_SCALARS = 1_024;
export const MAX_ROW_VALUES = 32;
export const MAX_SECTION_TITLE_SCALARS = 128;
/** @type {ReadonlyArray<InfoboxSlotPlacement>} */
export const SLOT_PLACEMENT_VALUES = Object.freeze(["hero", "banner", "body"]);

const BASE62_ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const FIELD_KEY_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/;
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const HEADER_KNOWN_FIELDS = new Set([
    "accent",
    "badge",
    "badge_tone",
    "layout",
    "subtitle",
    "title",
]);
const SECTION_KNOWN_FIELDS = new Set(["collapsed", "title"]);
const SLOT_KNOWN_FIELDS = new Set(["caption", "placement"]);
const UNBIASED_BASE62_LIMIT = 248;

let fallbackIdCounter = 1;

/**
 * @typedef {"none" | "accent" | "success" | "warn" | "danger"} InfoboxAccent
 * @typedef {"neutral" | "accent" | "success" | "warn" | "danger"} InfoboxBadgeTone
 * @typedef {"full" | "split-right" | "split-left"} InfoboxLayout
 * @typedef {"hero" | "banner" | "body"} InfoboxSlotPlacement
 * @typedef {{
 *   accent: InfoboxAccent,
 *   badge: string,
 *   badgeTone: InfoboxBadgeTone,
 *   extraChildren: Array<NomBlockMember>,
 *   id: string,
 *   layout: InfoboxLayout,
 *   subtitle: string,
 *   title: string,
 * }} InfoboxHeaderModel
 * @typedef {{
 *   key: string,
 *   kind: "row",
 *   label: string,
 *   values: Array<string>,
 * }} InfoboxRowItem
 * @typedef {{
 *   collapsed: boolean,
 *   extraChildren: Array<NomBlockMember>,
 *   id: string,
 *   kind: "section",
 *   title: string,
 * }} InfoboxSectionItem
 * @typedef {{
 *   caption: string,
 *   embeddedBlocks: Array<NomBlock & { kind: "sub_block" }>,
 *   extraChildren: Array<NomBlockMember>,
 *   id: string,
 *   kind: "slot",
 *   placement: InfoboxSlotPlacement,
 * }} InfoboxSlotItem
 * @typedef {InfoboxRowItem | InfoboxSectionItem | InfoboxSlotItem} InfoboxItem
 * @typedef {{
 *   header: InfoboxHeaderModel,
 *   items: Array<InfoboxItem>,
 *   labelsExtraChildren: Array<NomBlockMember>,
 *   labelsSubBlockId: string,
 *   unknownSubBlocks: Array<NomBlock & { kind: "sub_block" }>,
 * }} InfoboxModel
 */

/**
 * Allocates a sibling-unique Base62 sub-block ID not present in `usedIds`.
 * @param {Set<string>} usedIds Reserved IDs in the current infobox block.
 * @param {string} [prefix] Optional short ASCII prefix (`"s"`, `"sl"`, etc.).
 * @returns {string}
 */
export function allocateSubBlockId(usedIds, prefix = "") {
    const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 8);
    const suffixLength = Math.max(4, 6 - cleanPrefix.length);
    for (let attempt = 0; attempt < 256; attempt += 1) {
        const candidate = `${cleanPrefix}${generateRandomBase62(suffixLength)}`;
        if (!usedIds.has(candidate)) {
            usedIds.add(candidate);
            return candidate;
        }
    }
    let counter = usedIds.size + 1;
    while (usedIds.has(`${cleanPrefix || "id"}${counter}`)) {
        counter += 1;
    }
    const fallback = `${cleanPrefix || "id"}${counter}`;
    usedIds.add(fallback);
    return fallback;
}

/**
 * Collects all live sub-block IDs currently used inside `model` (including embedded slot children).
 * @param {InfoboxModel} model Infobox model.
 * @returns {Set<string>}
 */
export function collectModelSubBlockIds(model) {
    /** @type {Set<string>} */
    const used = new Set();
    if (model.header.id) {
        used.add(model.header.id);
    }
    if (model.labelsSubBlockId) {
        used.add(model.labelsSubBlockId);
    }
    for (const item of model.items) {
        if (item.kind === "section") {
            used.add(item.id);
        } else if (item.kind === "slot") {
            used.add(item.id);
            for (const embedded of item.embeddedBlocks) {
                if (embedded.id) {
                    used.add(embedded.id);
                }
            }
        }
    }
    for (const extra of model.unknownSubBlocks) {
        if (extra.id) {
            used.add(extra.id);
        }
    }
    return used;
}

/**
 * Formats a raw snake_case or kebab-case `.nom` field key into a clean Sentence-case display label.
 * @param {string} key Valid `.nom` field identifier.
 * @returns {string}
 */
export function formatAutoLabel(key) {
    const cleaned = String(key ?? "")
        .replace(/[_-]+/g, " ")
        .trim();
    if (cleaned.length === 0) {
        return "";
    }
    return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

/**
 * Returns true when `rawKey` is a valid `NOM-LEX-003` direct field identifier (`1..=64` ASCII bytes).
 * @param {unknown} rawKey Candidate field key.
 * @returns {boolean}
 */
export function isValidNomFieldKey(rawKey) {
    return (
        typeof rawKey === "string" &&
        rawKey.length > 0 &&
        rawKey.length <= MAX_FIELD_KEY_BYTES &&
        !FORBIDDEN_PROTO_KEYS.has(rawKey) &&
        FIELD_KEY_PATTERN.test(rawKey)
    );
}

/**
 * Parses a Layer 1 `app-infobox::infobox` `NomBlock` AST into a structured mutable `InfoboxModel`.
 * @param {NomBlock | null | undefined} block Source block AST node.
 * @param {{ expandFreshDefault?: boolean }} [options] Parsing options.
 * @returns {InfoboxModel}
 */
export function parseInfoboxBlock(block, options = {}) {
    const children = Array.isArray(block?.children) ? block.children : [];
    const isFreshEmpty =
        options.expandFreshDefault === true &&
        (block?.modified === null || block?.modified === undefined) &&
        children.length === 0;

    /** @type {InfoboxHeaderModel} */
    const header = {
        accent: "none",
        badge: "",
        badgeTone: "neutral",
        extraChildren: [],
        id: "hdr",
        layout: "full",
        subtitle: "",
        title: "",
    };
    /** @type {Map<string, string>} */
    const labelOverrides = new Map();
    /** @type {Array<NomBlockMember>} */
    const labelsExtraChildren = [];
    let labelsSubBlockId = "lbl";
    /** @type {Array<InfoboxItem>} */
    const items = [];
    /** @type {Array<NomBlock & { kind: "sub_block" }>} */
    const unknownSubBlocks = [];

    for (const member of children) {
        if (!member || typeof member !== "object") {
            continue;
        }
        if (member.kind === "sub_block" && member.directive === "labels") {
            labelsSubBlockId = member.id || "lbl";
            parseLabelsSubBlock(member, labelOverrides, labelsExtraChildren);
        }
    }

    let seenHeader = false;
    for (const member of children) {
        if (!member || typeof member !== "object") {
            continue;
        }
        if (member.kind === "field") {
            const values = extractQuotedOrBareArguments(member.arguments);
            items.push({
                key: member.name,
                kind: "row",
                label: labelOverrides.get(member.name) ?? formatAutoLabel(member.name),
                values: values.length > 0 ? values : [""],
            });
            continue;
        }
        if (member.kind !== "sub_block") {
            continue;
        }
        if (member.directive === "header" && !seenHeader) {
            seenHeader = true;
            parseHeaderSubBlock(member, header);
        } else if (member.directive === "labels") {
            // Parsed in pass 1 so display labels resolve regardless of sub-block position.
        } else if (member.directive === "section") {
            items.push(parseSectionSubBlock(member));
        } else if (member.directive === "slot") {
            items.push(parseSlotSubBlock(member));
        } else {
            unknownSubBlocks.push(cloneSubBlock(member));
        }
    }

    if (isFreshEmpty) {
        items.push(
            { key: "type", kind: "row", label: "Type", values: [""] },
            { key: "status", kind: "row", label: "Status", values: [""] }
        );
    }

    return {
        header,
        items,
        labelsExtraChildren,
        labelsSubBlockId,
        unknownSubBlocks,
    };
}

/**
 * Serializes `model` back into a canonical `NomBlock` preserving `baseBlock.id`, `directive`,
 * `modified`, `attributes` (such as `fixed=top`), exact existing field keys, and `NOM-EXT-001`
 * extra fields/sub-blocks while enforcing `modified: null` on all depth >= 3 nested sub-blocks.
 * @param {NomBlock} baseBlock Original Top-Level Block AST node.
 * @param {InfoboxModel} model Updated infobox model.
 * @returns {NomBlock}
 */
export function serializeInfoboxBlock(baseBlock, model) {
    /** @type {Array<NomBlockMember>} */
    const children = [];

    const headerSubBlock = buildHeaderSubBlock(model.header);
    if (headerSubBlock !== null) {
        children.push(headerSubBlock);
    }

    /** @type {Array<{ key: string, label: string }>} */
    const labelOverrides = [];
    /** @type {Set<string>} */
    const seenRowKeys = new Set();

    for (const item of model.items) {
        if (item.kind === "row") {
            const key = String(item.key ?? "").trim();
            if (!isValidNomFieldKey(key) || seenRowKeys.has(key)) {
                continue;
            }
            seenRowKeys.add(key);
            const rawValues = Array.isArray(item.values) ? item.values : [""];
            const boundedValues = rawValues
                .slice(0, MAX_ROW_VALUES)
                .map((value) => truncateScalars(String(value ?? ""), MAX_ROW_VALUE_SCALARS));
            if (boundedValues.length === 0) {
                boundedValues.push("");
            }
            children.push({
                arguments: boundedValues.map((value) => ({ kind: "quoted", value })),
                kind: "field",
                name: key,
            });
            const trimmedLabel = truncateScalars(String(item.label ?? "").trim(), MAX_LABEL_SCALARS);
            if (trimmedLabel.length > 0 && trimmedLabel !== formatAutoLabel(key)) {
                labelOverrides.push({ key, label: trimmedLabel });
            }
        } else if (item.kind === "section") {
            children.push(buildSectionSubBlock(item));
        } else if (item.kind === "slot") {
            children.push(buildSlotSubBlock(item));
        }
    }

    const labelsSubBlock = buildLabelsSubBlock(
        model.labelsSubBlockId || "lbl",
        labelOverrides,
        model.labelsExtraChildren
    );
    if (labelsSubBlock !== null) {
        children.push(labelsSubBlock);
    }

    for (const extraSubBlock of model.unknownSubBlocks) {
        children.push(cloneSubBlock(extraSubBlock));
    }

    /** @type {NomBlock} */
    const serialized = {
        children,
        directive: baseBlock?.directive ?? APP_INFOBOX_BLOCK_DIRECTIVE,
        id: baseBlock?.id ?? "",
        modified: baseBlock?.modified ?? null,
    };
    const safeAttributes = cloneSafeAttributes(baseBlock?.attributes);
    if (safeAttributes !== null) {
        serialized.attributes = safeAttributes;
    }
    return serialized;
}

/**
 * Generates a valid, unique `NOM-LEX-003` field key slug from a UTF-8 display label (transliterating
 * German umlauts and stripping diacritics/punctuation) without colliding with `existingKeys`.
 * @param {string} rawLabel User-visible UTF-8 field label.
 * @param {Set<string>} existingKeys Existing row keys to avoid colliding with.
 * @returns {string}
 */
export function slugifyFieldKey(rawLabel, existingKeys) {
    const transliterated = String(rawLabel ?? "")
        .replace(/Ä/g, "ae")
        .replace(/Ö/g, "oe")
        .replace(/Ü/g, "ue")
        .replace(/ä/g, "ae")
        .replace(/ö/g, "oe")
        .replace(/ü/g, "ue")
        .replace(/ß/g, "ss")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "");

    let base = transliterated;
    if (base.length === 0 || !/^[a-z_]/.test(base)) {
        base = base.length > 0 ? `f_${base}` : "field";
    }
    if (FORBIDDEN_PROTO_KEYS.has(base)) {
        base = `${base}_field`;
    }
    base = base.slice(0, MAX_FIELD_KEY_BYTES - 4);
    if (!existingKeys.has(base)) {
        return base;
    }
    let suffix = 2;
    while (existingKeys.has(`${base}_${suffix}`)) {
        suffix += 1;
    }
    return `${base}_${suffix}`;
}

/**
 * Scaffolds a minimal valid `NomBlock & { kind: "sub_block" }` for an embedded active `BlockRule`.
 * @param {BlockRule | null | undefined} blockRule Compiled target block rule.
 * @param {string} blockId Newly allocated unique sub-block ID.
 * @returns {NomBlock & { kind: "sub_block" }}
 */
export function scaffoldEmbeddedBlockFromRule(blockRule, blockId) {
    const directive = blockRule?.directive ?? "text";
    /** @type {Array<NomBlockMember>} */
    const children = [];
    for (const fieldRule of blockRule?.fields ?? []) {
        const minCount = Number.isSafeInteger(fieldRule?.minOccurrences)
            ? fieldRule.minOccurrences
            : 0;
        for (let count = 0; count < minCount; count += 1) {
            children.push({
                arguments: buildStarterFieldArgs(fieldRule),
                kind: "field",
                name: fieldRule.name,
            });
        }
    }
    if (children.length === 0 && blockRule?.anyField) {
        children.push({
            arguments: buildStarterFieldArgs(blockRule.anyField),
            kind: "field",
            name: "entry",
        });
    }
    return {
        children,
        directive,
        id: blockId,
        kind: "sub_block",
        modified: null,
    };
}

/**
 * Counts row, section, and slot items in `model` in one pass.
 * @param {InfoboxModel} model Infobox model.
 * @returns {{ rows: number, sections: number, slots: number }}
 */
export function countModelItems(model) {
    let rows = 0;
    let sections = 0;
    let slots = 0;
    for (const item of model.items) {
        if (item.kind === "row") {
            rows += 1;
        } else if (item.kind === "section") {
            sections += 1;
        } else if (item.kind === "slot") {
            slots += 1;
        }
    }
    return { rows, sections, slots };
}

/**
 * Collects all current row keys inside `model` into a `Set`.
 * @param {InfoboxModel} model Infobox model.
 * @param {number} [excludeIndex] Optional item index to exclude (for rename uniqueness checks).
 * @returns {Set<string>}
 */
export function collectRowKeys(model, excludeIndex = -1) {
    /** @type {Set<string>} */
    const keys = new Set();
    for (let index = 0; index < model.items.length; index += 1) {
        if (index === excludeIndex) {
            continue;
        }
        const item = model.items[index];
        if (item.kind === "row" && item.key) {
            keys.add(item.key);
        }
    }
    return keys;
}

/**
 * Builds the `header` nested sub-block or returns `null` when all values are default/empty.
 * @param {InfoboxHeaderModel} header Header model.
 * @returns {(NomBlock & { kind: "sub_block" }) | null}
 */
function buildHeaderSubBlock(header) {
    /** @type {Array<NomBlockMember>} */
    const children = [];
    const title = truncateScalars(String(header.title ?? "").trim(), MAX_HEADER_TEXT_SCALARS);
    const subtitle = truncateScalars(String(header.subtitle ?? "").trim(), MAX_HEADER_TEXT_SCALARS);
    const badge = truncateScalars(String(header.badge ?? "").trim(), MAX_BADGE_SCALARS);
    const badgeTone = normalizeEnum(header.badgeTone, BADGE_TONE_VALUES, "neutral");
    const layout = normalizeEnum(header.layout, LAYOUT_VALUES, "full");
    const accent = normalizeEnum(header.accent, ACCENT_VALUES, "none");

    if (title.length > 0) {
        children.push({ arguments: [{ kind: "quoted", value: title }], kind: "field", name: "title" });
    }
    if (subtitle.length > 0) {
        children.push({
            arguments: [{ kind: "quoted", value: subtitle }],
            kind: "field",
            name: "subtitle",
        });
    }
    if (badge.length > 0) {
        children.push({ arguments: [{ kind: "quoted", value: badge }], kind: "field", name: "badge" });
    }
    if (badgeTone !== "neutral") {
        children.push({
            arguments: [{ kind: "bare", value: badgeTone }],
            kind: "field",
            name: "badge_tone",
        });
    }
    if (layout !== "full") {
        children.push({ arguments: [{ kind: "bare", value: layout }], kind: "field", name: "layout" });
    }
    if (accent !== "none") {
        children.push({ arguments: [{ kind: "bare", value: accent }], kind: "field", name: "accent" });
    }
    for (const extra of header.extraChildren) {
        children.push(cloneMember(extra));
    }
    if (children.length === 0) {
        return null;
    }
    return {
        children,
        directive: "header",
        id: header.id || "hdr",
        kind: "sub_block",
        modified: null,
    };
}

/**
 * Builds the `labels` nested sub-block or returns `null` when no overrides or extra members exist.
 * @param {string} id Sub-block ID.
 * @param {Array<{ key: string, label: string }>} overrides Display label overrides.
 * @param {Array<NomBlockMember>} extraChildren Preserved unknown members.
 * @returns {(NomBlock & { kind: "sub_block" }) | null}
 */
function buildLabelsSubBlock(id, overrides, extraChildren) {
    /** @type {Array<NomBlockMember>} */
    const children = [];
    for (const entry of overrides) {
        children.push({
            arguments: [{ kind: "quoted", value: entry.label }],
            kind: "field",
            name: entry.key,
        });
    }
    for (const extra of extraChildren) {
        children.push(cloneMember(extra));
    }
    if (children.length === 0) {
        return null;
    }
    return {
        children,
        directive: "labels",
        id: id || "lbl",
        kind: "sub_block",
        modified: null,
    };
}

/**
 * Builds one `section` nested sub-block AST node.
 * @param {InfoboxSectionItem} section Section model item.
 * @returns {NomBlock & { kind: "sub_block" }}
 */
function buildSectionSubBlock(section) {
    const title = truncateScalars(
        String(section.title ?? "").trim() || "Section",
        MAX_SECTION_TITLE_SCALARS
    );
    /** @type {Array<NomBlockMember>} */
    const children = [
        { arguments: [{ kind: "quoted", value: title }], kind: "field", name: "title" },
    ];
    if (section.collapsed) {
        children.push({
            arguments: [{ kind: "bare", value: "true" }],
            kind: "field",
            name: "collapsed",
        });
    }
    for (const extra of section.extraChildren) {
        children.push(cloneMember(extra));
    }
    return {
        children,
        directive: "section",
        id: section.id || "sec",
        kind: "sub_block",
        modified: null,
    };
}

/**
 * Builds one `slot` nested sub-block AST node with normalized `modified: null` embedded children.
 * @param {InfoboxSlotItem} slot Slot model item.
 * @returns {NomBlock & { kind: "sub_block" }}
 */
function buildSlotSubBlock(slot) {
    /** @type {Array<NomBlockMember>} */
    const children = [];
    const placement = normalizeEnum(slot.placement, SLOT_PLACEMENT_VALUES, "hero");
    if (placement !== "hero") {
        children.push({
            arguments: [{ kind: "bare", value: placement }],
            kind: "field",
            name: "placement",
        });
    }
    const caption = truncateScalars(String(slot.caption ?? "").trim(), MAX_CAPTION_SCALARS);
    if (caption.length > 0) {
        children.push({
            arguments: [{ kind: "quoted", value: caption }],
            kind: "field",
            name: "caption",
        });
    }
    for (const extra of slot.extraChildren) {
        children.push(cloneMember(extra));
    }
    for (const embedded of slot.embeddedBlocks) {
        children.push(cloneSubBlock(embedded));
    }
    return {
        children,
        directive: "slot",
        id: slot.id || "slot",
        kind: "sub_block",
        modified: null,
    };
}

/**
 * Builds minimum starter argument tokens for one `FieldRule` or `WildcardFieldRule`.
 * @param {FieldRule | WildcardFieldRule} rule Compiled field rule.
 * @returns {Array<NomArgToken>}
 */
function buildStarterFieldArgs(rule) {
    /** @type {Array<NomArgToken>} */
    const tokens = [];
    for (const slot of rule?.fixedArgs ?? []) {
        if (!slot.optional) {
            tokens.push(defaultArgForSlot(slot));
        }
    }
    if (rule?.restArg) {
        const minRest = Number.isSafeInteger(rule.restArg.minArgs) ? rule.restArg.minArgs : 0;
        for (let count = 0; count < minRest; count += 1) {
            tokens.push(defaultArgForSlot(rule.restArg));
        }
    }
    if (tokens.length === 0) {
        tokens.push({ kind: "quoted", value: "" });
    }
    return tokens;
}

/**
 * Deeply clones a `NomBlockMember` while enforcing `modified: null` on nested sub-blocks.
 * @param {NomBlockMember} member Source member.
 * @returns {NomBlockMember}
 */
function cloneMember(member) {
    if (member.kind === "sub_block") {
        return cloneSubBlock(member);
    }
    return {
        arguments: Array.isArray(member.arguments)
            ? member.arguments.map((arg) => ({ kind: arg.kind, value: String(arg.value ?? "") }))
            : [],
        kind: "field",
        name: member.name,
    };
}

/**
 * Deeply clones a nested `sub_block` enforcing `kind: "sub_block"` and `modified: null`.
 * @param {NomBlock} block Source nested block.
 * @returns {NomBlock & { kind: "sub_block" }}
 */
function cloneSubBlock(block) {
    /** @type {NomBlock & { kind: "sub_block" }} */
    const copy = {
        children: Array.isArray(block.children) ? block.children.map(cloneMember) : [],
        directive: String(block.directive ?? ""),
        id: String(block.id ?? ""),
        kind: "sub_block",
        modified: null,
    };
    const safeAttributes = cloneSafeAttributes(block.attributes);
    if (safeAttributes !== null) {
        copy.attributes = safeAttributes;
    }
    return copy;
}

/**
 * Copies own string block header attributes while filtering prototype-polluting keys.
 * @param {Record<string, string> | undefined} attributes Source attribute record.
 * @returns {Record<string, string> | null}
 */
function cloneSafeAttributes(attributes) {
    if (!attributes || typeof attributes !== "object") {
        return null;
    }
    /** @type {Record<string, string>} */
    const out = {};
    let count = 0;
    for (const [key, value] of Object.entries(attributes)) {
        if (!Object.hasOwn(attributes, key) || FORBIDDEN_PROTO_KEYS.has(key)) {
            continue;
        }
        out[key] = String(value ?? "");
        count += 1;
    }
    return count > 0 ? out : null;
}

/**
 * Produces a valid default Layer 1 token for one `ArgSlotRule`.
 * @param {ArgSlotRule} slot Argument slot rule.
 * @returns {NomArgToken}
 */
function defaultArgForSlot(slot) {
    const def = slot?.defaultValue ?? null;
    if (def !== null) {
        return def.type === "string" || def.type === "url"
            ? { kind: "quoted", value: String(def.value ?? "") }
            : { kind: "bare", value: String(def.value ?? "") };
    }
    switch (slot?.primitiveType) {
        case "bool":
            return { kind: "bare", value: "false" };
        case "int":
            return { kind: "bare", value: String(slot.intRange?.min ?? 0) };
        case "float":
            return { kind: "bare", value: String(slot.floatRange?.min ?? 0) };
        case "enum":
            return { kind: "bare", value: slot.enumValues?.[0] ?? "value" };
        case "date":
            return { kind: "bare", value: "2027-01-01" };
        case "utc_timestamp":
            return { kind: "bare", value: "2027-01-01T00:00:00Z" };
        case "semver":
            return { kind: "bare", value: "0.1.0" };
        case "url":
            return { kind: "quoted", value: "https://example.invalid" };
        case "entity_id":
        case "node_address":
            return { kind: "bare", value: "0000000000" };
        case "ident":
            return { kind: "bare", value: "value" };
        default: {
            const minLen = Number.isSafeInteger(slot?.lengthRange?.min) ? slot.lengthRange.min : 0;
            return { kind: "quoted", value: minLen > 0 ? "x".repeat(Math.min(minLen, 16)) : "" };
        }
    }
}

/**
 * Extracts raw string values from a field's `NomArgToken[]` list.
 * @param {Array<NomArgToken> | undefined} args Field arguments.
 * @returns {Array<string>}
 */
function extractQuotedOrBareArguments(args) {
    if (!Array.isArray(args)) {
        return [];
    }
    return args.map((token) => String(token?.value ?? ""));
}

/**
 * Generates an unbiased Base62 random suffix of `length` characters.
 * @param {number} length Character count.
 * @returns {string}
 */
function generateRandomBase62(length) {
    const cryptoApi = globalThis.crypto;
    let output = "";
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        const buffer = new Uint8Array(length * 2);
        while (output.length < length) {
            cryptoApi.getRandomValues(buffer);
            for (let index = 0; index < buffer.length && output.length < length; index += 1) {
                if (buffer[index] < UNBIASED_BASE62_LIMIT) {
                    output += BASE62_ALPHABET[buffer[index] % 62];
                }
            }
        }
        return output;
    }
    let seed = (Date.now() ^ (fallbackIdCounter * 2654435761)) >>> 0;
    fallbackIdCounter += 1;
    while (output.length < length) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        output += BASE62_ALPHABET[seed % 62];
    }
    return output;
}

/**
 * Normalizes a candidate enum value against an allowlist.
 * @template {string} T
 * @param {unknown} raw Candidate value.
 * @param {ReadonlyArray<T>} allowed Allowed enum values.
 * @param {T} fallback Default value.
 * @returns {T}
 */
function normalizeEnum(raw, allowed, fallback) {
    const text = String(raw ?? "");
    return allowed.includes(/** @type {T} */ (text)) ? /** @type {T} */ (text) : fallback;
}

/**
 * Populates `header` from a `header` nested sub-block while retaining unrecognized members.
 * @param {NomBlock} subBlock Source `header` sub-block.
 * @param {InfoboxHeaderModel} header Target header model.
 */
function parseHeaderSubBlock(subBlock, header) {
    header.id = subBlock.id || "hdr";
    for (const member of subBlock.children ?? []) {
        if (member.kind === "field" && HEADER_KNOWN_FIELDS.has(member.name)) {
            const value = String(member.arguments?.[0]?.value ?? "");
            if (member.name === "title") {
                header.title = value;
            } else if (member.name === "subtitle") {
                header.subtitle = value;
            } else if (member.name === "badge") {
                header.badge = value;
            } else if (member.name === "badge_tone") {
                header.badgeTone = normalizeEnum(value, BADGE_TONE_VALUES, "neutral");
            } else if (member.name === "layout") {
                header.layout = normalizeEnum(value, LAYOUT_VALUES, "full");
            } else if (member.name === "accent") {
                header.accent = normalizeEnum(value, ACCENT_VALUES, "none");
            }
        } else {
            header.extraChildren.push(cloneMember(member));
        }
    }
}

/**
 * Populates `labelOverrides` from a `labels` nested sub-block.
 * @param {NomBlock} subBlock Source `labels` sub-block.
 * @param {Map<string, string>} labelOverrides Output override map.
 * @param {Array<NomBlockMember>} extraChildren Output preserved non-field members.
 */
function parseLabelsSubBlock(subBlock, labelOverrides, extraChildren) {
    for (const member of subBlock.children ?? []) {
        if (member.kind === "field") {
            const label = String(member.arguments?.[0]?.value ?? "").trim();
            if (label.length > 0 && !labelOverrides.has(member.name)) {
                labelOverrides.set(member.name, label);
            }
        } else {
            extraChildren.push(cloneMember(member));
        }
    }
}

/**
 * Parses one `section` nested sub-block into an `InfoboxSectionItem`.
 * @param {NomBlock} subBlock Source `section` sub-block.
 * @returns {InfoboxSectionItem}
 */
function parseSectionSubBlock(subBlock) {
    let title = "";
    let collapsed = false;
    /** @type {Array<NomBlockMember>} */
    const extraChildren = [];
    for (const member of subBlock.children ?? []) {
        if (member.kind === "field" && SECTION_KNOWN_FIELDS.has(member.name)) {
            const value = String(member.arguments?.[0]?.value ?? "");
            if (member.name === "title") {
                title = value;
            } else if (member.name === "collapsed") {
                collapsed = value.trim().toLowerCase() === "true";
            }
        } else {
            extraChildren.push(cloneMember(member));
        }
    }
    return {
        collapsed,
        extraChildren,
        id: subBlock.id || "sec",
        kind: "section",
        title: title || "Section",
    };
}

/**
 * Parses one `slot` nested sub-block into an `InfoboxSlotItem`.
 * @param {NomBlock} subBlock Source `slot` sub-block.
 * @returns {InfoboxSlotItem}
 */
function parseSlotSubBlock(subBlock) {
    /** @type {InfoboxSlotPlacement} */
    let placement = "hero";
    let caption = "";
    /** @type {Array<NomBlock & { kind: "sub_block" }>} */
    const embeddedBlocks = [];
    /** @type {Array<NomBlockMember>} */
    const extraChildren = [];
    for (const member of subBlock.children ?? []) {
        if (member.kind === "field" && SLOT_KNOWN_FIELDS.has(member.name)) {
            const value = String(member.arguments?.[0]?.value ?? "");
            if (member.name === "placement") {
                placement = normalizeEnum(value, SLOT_PLACEMENT_VALUES, "hero");
            } else if (member.name === "caption") {
                caption = value;
            }
        } else if (member.kind === "sub_block") {
            embeddedBlocks.push(cloneSubBlock(member));
        } else {
            extraChildren.push(cloneMember(member));
        }
    }
    return {
        caption,
        embeddedBlocks,
        extraChildren,
        id: subBlock.id || "slot",
        kind: "slot",
        placement,
    };
}

/**
 * Truncates `text` safely by Unicode code points without splitting surrogate pairs.
 * @param {string} text Input string.
 * @param {number} maxScalars Inclusive scalar limit.
 * @returns {string}
 */
function truncateScalars(text, maxScalars) {
    if (text.length <= maxScalars) {
        return text;
    }
    return Array.from(text).slice(0, maxScalars).join("");
}
