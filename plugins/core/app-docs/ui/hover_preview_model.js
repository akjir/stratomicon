// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free data extraction, target-block lookup, bounded LRU entity caching, and
 * viewport-clamped positioning geometry for `app-docs` hover page previews.
 */

import { resolveEntityDirectiveBadge } from "./block_ui_helpers.js";
import { computeHeadingNumbers } from "./editor_model.js";
import { inlineToDisplayText } from "./inline.js";
import { formatBlockTypeLabel } from "./inspector_views.js";
import {
    formatDirectiveLabel,
    getBlockDirectFields,
    getBlockFieldInt,
    getBlockFieldString,
    getBlockFieldsByName,
    getBlockSubBlocks,
    getDirectFieldString,
    getEntityAliases,
    getEntityTags,
    isValidBlockId,
} from "./nom_ast_helpers.js";

export const HOVER_PREVIEW_DEFAULT_CARD_HEIGHT_PX = 240;
export const HOVER_PREVIEW_DEFAULT_CARD_WIDTH_PX = 360;
export const HOVER_PREVIEW_GAP_PX = 8;
export const HOVER_PREVIEW_MARGIN_PX = 10;
export const MAX_HOVER_PREVIEW_ALIASES = 6;
export const MAX_HOVER_PREVIEW_CACHE_ENTRIES = 48;
export const MAX_HOVER_PREVIEW_CODE_CHARS = 520;
export const MAX_HOVER_PREVIEW_CODE_LINES = 10;
export const MAX_HOVER_PREVIEW_DIRECT_FIELDS = 6;
export const MAX_HOVER_PREVIEW_EXCERPT_BLOCKS = 4;
export const MAX_HOVER_PREVIEW_HEADING_FOLLOW_BLOCKS = 2;
export const MAX_HOVER_PREVIEW_LIST_ITEMS = 8;
export const MAX_HOVER_PREVIEW_PROPERTIES = 6;
export const MAX_HOVER_PREVIEW_TAGS = 8;
export const MAX_HOVER_PREVIEW_TARGET_PROPERTIES = 12;
export const MAX_HOVER_PREVIEW_TEXT_CHARS = 600;

const ENCODED_TRAVERSAL_PATTERN = /%(?:2f|5c|00)/i;
const IMAGE_PREVIEW_EXTENSIONS = new Set([
    ".avif",
    ".bmp",
    ".gif",
    ".ico",
    ".jpeg",
    ".jpg",
    ".png",
    ".svg",
    ".webp",
]);
const KNOWN_META_ENTITY_FIELDS = new Set([
    "aliases",
    "default_folder",
    "description",
    "doc_spec",
    "tags",
    "target_entity",
    "template",
    "template_spec",
    "title_pattern",
]);
const MAX_ADDRESS_BLOCK_DEPTH = 7;
const MAX_GENERIC_BLOCK_FIELDS = 6;
const MAX_LIST_DEPTH = 6;
const MAX_MEDIA_CAPTION_CHARS = 180;
const MAX_VAULT_MEDIA_PATH_CHARS = 1024;
const MIN_CARD_MAX_HEIGHT_PX = 120;
const PREVIEW_DETAIL_ALLOWED_KEYS = new Set(["file", "relativePath", "title"]);
const TARGET_BLOCK_TEXT_BUDGET_CHARS = 900;
const UNSAFE_MEDIA_PATH_CHARS_PATTERN = /[\u0000-\u001f\u007f\\]/;
const UNSAFE_MEDIA_URL_SCHEME_PATTERN = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;
const VALID_LIST_ITEM_KINDS = new Set(["bullet", "checked", "ordered", "unchecked"]);
const VIDEO_PREVIEW_EXTENSIONS = new Set([
    ".3gp",
    ".avi",
    ".m4v",
    ".mkv",
    ".mov",
    ".mp4",
    ".mpeg",
    ".mpg",
    ".ogv",
    ".rm",
    ".webm",
    ".wmv",
]);

/**
 * @typedef {{ key: string, value: string }} HoverPreviewKeyValue
 * @typedef {{ depth: number, itemKind: "bullet" | "checked" | "ordered" | "unchecked", marker: string, text: string }} HoverPreviewListItem
 * @typedef {{
 *   body?: string,
 *   caption?: string | null,
 *   directiveLabel?: string,
 *   entries?: Array<HoverPreviewKeyValue>,
 *   fields?: Array<HoverPreviewKeyValue>,
 *   heading?: string,
 *   headingNumber?: string | null,
 *   id: string,
 *   isSectionFollow: boolean,
 *   items?: Array<HoverPreviewListItem>,
 *   kind: "callout" | "code" | "divider" | "generic" | "heading" | "list" | "media" | "properties" | "text",
 *   language?: string,
 *   level?: number,
 *   mediaKind?: "image" | "video",
 *   overflowCount?: number,
 *   src?: string,
 *   style?: "ordered" | "unordered",
 *   text?: string,
 *   tone?: "info" | "note" | "warn",
 *   truncated?: boolean,
 * }} HoverPreviewBlockItem
 * @typedef {{
 *   aliases: Array<string>,
 *   aliasesOverflow: number,
 *   blockPath: string | null,
 *   blocks: Array<HoverPreviewBlockItem>,
 *   description: string | null,
 *   directFields: Array<HoverPreviewKeyValue>,
 *   directFieldsOverflow: number,
 *   directive: string | null,
 *   directiveBadge: string | null,
 *   entityId: string,
 *   errorMessage: string | null,
 *   hasMoreBlocks: boolean,
 *   loading: boolean,
 *   mediaKind?: "image" | "video" | null,
 *   missingBlockPath: string | null,
 *   properties: Array<HoverPreviewKeyValue>,
 *   propertiesOverflow: number,
 *   relativePath: string,
 *   status: "block" | "broken" | "entity" | "error" | "loading" | "media_file" | "missing_block",
 *   tags: Array<string>,
 *   tagsOverflow: number,
 *   targetBlockLabel: string | null,
 *   title: string,
 * }} HoverPreviewModel
 * @typedef {{
 *   clear: () => void,
 *   get: (entityId: string, vaultGeneration: number) => EntityDetail | null,
 *   getOrLoad: (entityId: string, vaultGeneration: number, loader: () => Promise<EntityDetail | null>) => Promise<EntityDetail | null>,
 *   invalidate: (entityId: string) => void,
 *   set: (entityId: string, detail: EntityDetail | null, vaultGeneration: number) => void,
 *   readonly size: number,
 * }} PreviewEntityCache
 */

/**
 * Builds a compact broken-link preview model when the target entity ID is absent from the vault.
 * @param {string} targetId Unresolved entity ID.
 * @param {string | null} [blockPath] Optional targeted block path.
 * @returns {HoverPreviewModel}
 */
export function buildBrokenLinkPreviewModel(targetId, blockPath = null) {
    const normalizedId = typeof targetId === "string" ? targetId : "";
    const normalizedBlockPath = normalizeBlockPath(blockPath);
    return {
        aliases: [],
        aliasesOverflow: 0,
        blockPath: normalizedBlockPath,
        blocks: [],
        description: null,
        directFields: [],
        directFieldsOverflow: 0,
        directive: null,
        directiveBadge: null,
        entityId: normalizedId,
        errorMessage: "Target document was not found in this vault.",
        hasMoreBlocks: false,
        loading: false,
        missingBlockPath: null,
        properties: [],
        propertiesOverflow: 0,
        relativePath: "",
        status: "broken",
        tags: [],
        tagsOverflow: 0,
        targetBlockLabel: null,
        title: normalizedId || "Unknown link",
    };
}

/**
 * Builds a bounded, read-only preview model for either a whole entity (`[[entityId]]`) or a
 * targeted block (`[[entityId:blockId]]` / nested `[[entityId:b1:b2]]`).
 * @param {{
 *   blockPath?: string | null,
 *   detail?: EntityDetail | null,
 *   entityId: string,
 *   entityLookup?: Map<string, EntitySummary> | null,
 *   errorMessage?: string | null,
 *   loading?: boolean,
 *   summary?: EntitySummary | null,
 * }} input Source metadata and optional full entity detail.
 * @returns {HoverPreviewModel}
 */
export function buildHoverPreviewModel(input) {
    const entityId = typeof input?.entityId === "string" ? input.entityId : "";
    const blockPath = normalizeBlockPath(input?.blockPath ?? null);
    const detail = input?.detail ?? null;
    const summary = input?.summary ?? null;
    const entityLookup = input?.entityLookup ?? null;
    const entity = detail?.file?.entity ?? null;
    const fields = entity?.fields ?? summary?.fields ?? [];
    const directive = entity?.directive ?? summary?.directive ?? "document";

    const rawTags = getEntityTags(fields);
    const tags = rawTags.slice(0, MAX_HOVER_PREVIEW_TAGS);
    const tagsOverflow = Math.max(0, rawTags.length - tags.length);

    const rawAliases = getEntityAliases(fields);
    const aliases = rawAliases.slice(0, MAX_HOVER_PREVIEW_ALIASES);
    const aliasesOverflow = Math.max(0, rawAliases.length - aliases.length);

    const rawDescription = getDirectFieldString(fields, "description", "").trim();
    const description = rawDescription.length > 0 ? clampTextScalar(rawDescription, 240).text : null;

    const { entries: directFields, overflow: directFieldsOverflow } = extractCustomEntityFields(
        directive,
        fields
    );

    const baseModel = {
        aliases,
        aliasesOverflow,
        blockPath,
        blocks: /** @type {Array<HoverPreviewBlockItem>} */ ([]),
        description,
        directFields,
        directFieldsOverflow,
        directive,
        directiveBadge: resolveEntityDirectiveBadge(directive),
        entityId,
        errorMessage: null,
        hasMoreBlocks: false,
        loading: false,
        missingBlockPath: null,
        properties: /** @type {Array<HoverPreviewKeyValue>} */ ([]),
        propertiesOverflow: 0,
        relativePath: detail?.relativePath ?? summary?.relativePath ?? "",
        status: /** @type {HoverPreviewModel["status"]} */ ("entity"),
        tags,
        tagsOverflow,
        targetBlockLabel: null,
        title: detail?.title || summary?.titlePlain || entityId,
    };

    if (entity === null) {
        if (input?.loading) {
            baseModel.loading = true;
            baseModel.status = "loading";
            return baseModel;
        }
        baseModel.errorMessage =
            typeof input?.errorMessage === "string" && input.errorMessage.trim().length > 0
                ? input.errorMessage.trim()
                : "Could not load preview.";
        baseModel.status = "error";
        return baseModel;
    }

    const topLevelBlocks = Array.isArray(entity.blocks) ? entity.blocks : [];
    const headingNumbers = computeHeadingNumbers(topLevelBlocks);

    if (blockPath !== null) {
        return populateTargetedBlockModel(baseModel, topLevelBlocks, blockPath, headingNumbers, entityLookup);
    }

    return populateWholeEntityModel(baseModel, topLevelBlocks, headingNumbers, entityLookup);
}

/**
 * Builds a lightweight hover preview model for a safe vault image or video file row in the explorer.
 * Returns `null` when `relativePath` is unsafe or does not refer to a supported image/video file.
 * @param {string} relativePath Vault-relative media file path.
 * @param {string | null} [displayName] Optional extension-free display label from the file tree.
 * @returns {HoverPreviewModel | null}
 */
export function buildMediaFileHoverPreviewModel(relativePath, displayName = null) {
    const trimmed = typeof relativePath === "string" ? relativePath.trim() : "";
    const mediaKind = classifyVaultMediaPath(trimmed);
    if (mediaKind === null) {
        return null;
    }
    const fileName = trimmed.split("/").pop() || trimmed;
    const resolvedTitle =
        typeof displayName === "string" && displayName.trim().length > 0
            ? displayName.trim()
            : fileName;
    return {
        aliases: [],
        aliasesOverflow: 0,
        blockPath: null,
        blocks: [
            {
                caption: null,
                id: "",
                isSectionFollow: false,
                kind: "media",
                mediaKind,
                src: trimmed,
            },
        ],
        description: null,
        directFields: [],
        directFieldsOverflow: 0,
        directive: null,
        directiveBadge: mediaKind === "video" ? "VIDEO" : "IMAGE",
        entityId: "",
        errorMessage: null,
        hasMoreBlocks: false,
        loading: false,
        mediaKind,
        missingBlockPath: null,
        properties: [],
        propertiesOverflow: 0,
        relativePath: trimmed,
        status: "media_file",
        tags: [],
        tagsOverflow: 0,
        targetBlockLabel: null,
        title: resolvedTitle,
    };
}

/**
 * Validates that `rawPath` is a safe vault-relative image or video path (rejecting traversal,
 * absolute paths, backslashes, control characters, and URL schemes) and returns its media kind.
 * @param {unknown} rawPath Candidate vault-relative media path.
 * @returns {"image" | "video" | null}
 */
export function classifyVaultMediaPath(rawPath) {
    if (typeof rawPath !== "string") {
        return null;
    }
    const trimmed = rawPath.trim();
    if (
        trimmed.length === 0 ||
        trimmed.length > MAX_VAULT_MEDIA_PATH_CHARS ||
        trimmed.startsWith("/") ||
        trimmed.endsWith("/") ||
        UNSAFE_MEDIA_PATH_CHARS_PATTERN.test(trimmed) ||
        UNSAFE_MEDIA_URL_SCHEME_PATTERN.test(trimmed) ||
        ENCODED_TRAVERSAL_PATTERN.test(trimmed)
    ) {
        return null;
    }
    const segments = trimmed.split("/");
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            return null;
        }
    }
    const fileName = segments[segments.length - 1].toLowerCase();
    const dotIndex = fileName.lastIndexOf(".");
    if (dotIndex <= 0) {
        return null;
    }
    const extension = fileName.slice(dotIndex);
    if (IMAGE_PREVIEW_EXTENSIONS.has(extension)) {
        return "image";
    }
    if (VIDEO_PREVIEW_EXTENSIONS.has(extension)) {
        return "video";
    }
    return null;
}

/**
 * Computes viewport-clamped floating preview coordinates relative to `anchorRect`, preferring
 * placement below the link chip and flipping above when vertical space below is insufficient.
 * @param {{
 *   anchorRect: { bottom?: number, height?: number, left?: number, right?: number, top?: number, width?: number } | null | undefined,
 *   cardHeight?: number,
 *   cardWidth?: number,
 *   gap?: number,
 *   margin?: number,
 *   viewportHeight?: number,
 *   viewportWidth?: number,
 * }} params Layout metrics.
 * @returns {{ left: number, maxHeight: number, placement: "above" | "below", top: number }}
 */
export function computeHoverPreviewPosition(params) {
    const viewportWidth =
        Number.isFinite(params?.viewportWidth) && params.viewportWidth > 0
            ? params.viewportWidth
            : 1200;
    const viewportHeight =
        Number.isFinite(params?.viewportHeight) && params.viewportHeight > 0
            ? params.viewportHeight
            : 800;
    const margin =
        Number.isFinite(params?.margin) && params.margin >= 0
            ? params.margin
            : HOVER_PREVIEW_MARGIN_PX;
    const gap =
        Number.isFinite(params?.gap) && params.gap >= 0 ? params.gap : HOVER_PREVIEW_GAP_PX;

    const cardWidth =
        Number.isFinite(params?.cardWidth) && params.cardWidth > 0
            ? params.cardWidth
            : HOVER_PREVIEW_DEFAULT_CARD_WIDTH_PX;
    const cardHeight =
        Number.isFinite(params?.cardHeight) && params.cardHeight > 0
            ? params.cardHeight
            : HOVER_PREVIEW_DEFAULT_CARD_HEIGHT_PX;

    const rawAnchor = params?.anchorRect ?? null;
    const anchorLeft = Number.isFinite(rawAnchor?.left) ? rawAnchor.left : margin;
    const anchorTop = Number.isFinite(rawAnchor?.top) ? rawAnchor.top : margin;
    const anchorBottom = Number.isFinite(rawAnchor?.bottom)
        ? rawAnchor.bottom
        : anchorTop + (Number.isFinite(rawAnchor?.height) && rawAnchor.height > 0 ? rawAnchor.height : 20);

    const maxAvailableWidth = Math.max(160, viewportWidth - margin * 2);
    const effectiveWidth = Math.min(cardWidth, maxAvailableWidth);
    const maxLeft = Math.max(margin, viewportWidth - effectiveWidth - margin);
    const left = clampNumber(anchorLeft, margin, maxLeft);

    const spaceBelow = viewportHeight - anchorBottom - gap - margin;
    const spaceAbove = anchorTop - gap - margin;
    const placeAbove = spaceBelow < cardHeight && spaceAbove > spaceBelow;
    const placement = placeAbove ? "above" : "below";

    const availableVertical = Math.max(
        MIN_CARD_MAX_HEIGHT_PX,
        Math.min(360, placeAbove ? spaceAbove : spaceBelow, viewportHeight - margin * 2)
    );
    const effectiveHeight = Math.min(cardHeight, availableVertical);
    const rawTop = placeAbove
        ? anchorTop - effectiveHeight - gap
        : anchorBottom + gap;
    const maxTop = Math.max(margin, viewportHeight - effectiveHeight - margin);
    const top = clampNumber(rawTop, margin, maxTop);

    return {
        left: Math.round(left),
        maxHeight: Math.round(availableVertical),
        placement,
        top: Math.round(top),
    };
}

/**
 * Creates a bounded LRU cache for `EntityDetail` hover previews with in-flight load deduplication
 * and invalidation guards preventing stale in-flight fetches from repopulating evicted entries.
 * @param {{ maxEntries?: number }} [options] Optional cache size override.
 * @returns {PreviewEntityCache}
 */
export function createPreviewEntityCache(options = {}) {
    const maxEntries =
        Number.isSafeInteger(options.maxEntries) && options.maxEntries > 0
            ? options.maxEntries
            : MAX_HOVER_PREVIEW_CACHE_ENTRIES;

    /** @type {Map<string, { detail: EntityDetail, vaultGeneration: number }>} */
    const entries = new Map();
    /** @type {Map<string, Promise<EntityDetail | null>>} */
    const inFlight = new Map();
    /** @type {Map<string, number>} */
    const inFlightCountByEntity = new Map();
    /** @type {Map<string, number>} */
    const entityEpoch = new Map();
    let clearEpoch = 0;

    const touchEntry = (entityId, record) => {
        entries.delete(entityId);
        entries.set(entityId, record);
    };

    const evictOverflow = () => {
        while (entries.size > maxEntries) {
            const oldestKey = entries.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            entries.delete(oldestKey);
        }
    };

    const get = (entityId, vaultGeneration) => {
        if (typeof entityId !== "string" || entityId.length === 0) {
            return null;
        }
        const record = entries.get(entityId);
        if (!record) {
            return null;
        }
        if (record.vaultGeneration !== vaultGeneration) {
            entries.delete(entityId);
            return null;
        }
        touchEntry(entityId, record);
        return record.detail;
    };

    const set = (entityId, detail, vaultGeneration) => {
        if (typeof entityId !== "string" || entityId.length === 0 || detail === null) {
            return;
        }
        const projected = projectPreviewEntityDetail(detail);
        if (projected === null) {
            return;
        }
        touchEntry(entityId, { detail: projected, vaultGeneration });
        evictOverflow();
    };

    const invalidate = (entityId) => {
        if (typeof entityId !== "string" || entityId.length === 0) {
            return;
        }
        entries.delete(entityId);
        if ((inFlightCountByEntity.get(entityId) ?? 0) > 0) {
            entityEpoch.set(entityId, (entityEpoch.get(entityId) ?? 0) + 1);
        } else {
            entityEpoch.delete(entityId);
        }
    };

    const clear = () => {
        clearEpoch += 1;
        entries.clear();
        inFlight.clear();
        inFlightCountByEntity.clear();
        entityEpoch.clear();
    };

    const getOrLoad = (entityId, vaultGeneration, loader) => {
        const cached = get(entityId, vaultGeneration);
        if (cached !== null) {
            return Promise.resolve(cached);
        }
        const flightKey = `${vaultGeneration}:${entityId}`;
        const existing = inFlight.get(flightKey);
        if (existing) {
            return existing;
        }
        const capturedClearEpoch = clearEpoch;
        const capturedEntityEpoch = entityEpoch.get(entityId) ?? 0;

        /** @type {Promise<EntityDetail | null>} */
        let loaderPromise;
        try {
            loaderPromise = Promise.resolve(loader());
        } catch (error) {
            return Promise.reject(error);
        }

        inFlightCountByEntity.set(entityId, (inFlightCountByEntity.get(entityId) ?? 0) + 1);
        const pending = loaderPromise
            .then((detail) => {
                const projected =
                    detail !== null && detail !== undefined
                        ? projectPreviewEntityDetail(detail)
                        : null;
                const stillFresh =
                    capturedClearEpoch === clearEpoch &&
                    (entityEpoch.get(entityId) ?? 0) === capturedEntityEpoch;
                if (stillFresh && projected !== null) {
                    set(entityId, projected, vaultGeneration);
                }
                return projected;
            })
            .finally(() => {
                if (inFlight.get(flightKey) === pending) {
                    inFlight.delete(flightKey);
                }
                const remaining = (inFlightCountByEntity.get(entityId) ?? 0) - 1;
                if (remaining <= 0) {
                    inFlightCountByEntity.delete(entityId);
                    entityEpoch.delete(entityId);
                } else {
                    inFlightCountByEntity.set(entityId, remaining);
                }
            });

        inFlight.set(flightKey, pending);
        return pending;
    };

    return {
        clear,
        get,
        getOrLoad,
        invalidate,
        set,
        get size() {
            return entries.size;
        },
    };
}

/**
 * Resolves a Top-Level Block or nested sub-block path (`blockId` or `parentId:childId`) inside `blocks`.
 * @param {Array<NomBlock> | null | undefined} blocks Entity top-level blocks.
 * @param {string | null | undefined} rawBlockPath Colon-delimited block address path.
 * @returns {{ block: NomBlock, isNested: boolean, topLevelIndex: number } | null}
 */
export function findBlockByPath(blocks, rawBlockPath) {
    if (!Array.isArray(blocks) || blocks.length === 0) {
        return null;
    }
    const blockPath = normalizeBlockPath(rawBlockPath);
    if (blockPath === null) {
        return null;
    }
    const segments = blockPath.split(":");
    if (segments.length === 0 || segments.length > MAX_ADDRESS_BLOCK_DEPTH) {
        return null;
    }
    for (const segment of segments) {
        if (!isValidBlockId(segment)) {
            return null;
        }
    }

    let topLevelIndex = -1;
    /** @type {NomBlock | null} */
    let current = null;
    for (let index = 0; index < blocks.length; index += 1) {
        if (blocks[index]?.id === segments[0]) {
            current = blocks[index];
            topLevelIndex = index;
            break;
        }
    }
    if (current === null) {
        return null;
    }

    for (let depth = 1; depth < segments.length; depth += 1) {
        const subBlocks = getBlockSubBlocks(current);
        let nextMatch = null;
        for (const subBlock of subBlocks) {
            if (subBlock?.id === segments[depth]) {
                nextMatch = subBlock;
                break;
            }
        }
        if (nextMatch === null) {
            return null;
        }
        current = nextMatch;
    }

    return {
        block: current,
        isNested: segments.length > 1,
        topLevelIndex,
    };
}

/**
 * Projects an `EntityDetail` payload down to the minimal preview fields (`file`, `relativePath`,
 * `title`), dropping heavy `rawNom`, `backlinks`, `outgoingLinks`, `validation`, and
 * `rulesetErrors` properties before retaining in the hover LRU cache.
 * @param {EntityDetail | null | undefined} detail Candidate entity detail payload.
 * @returns {EntityDetail | null}
 */
function projectPreviewEntityDetail(detail) {
    if (!detail || typeof detail !== "object") {
        return null;
    }
    let hasExtraFields = false;
    for (const key of Object.keys(detail)) {
        if (!PREVIEW_DETAIL_ALLOWED_KEYS.has(key)) {
            hasExtraFields = true;
            break;
        }
    }
    if (!hasExtraFields) {
        return detail;
    }
    /** @type {Record<string, unknown>} */
    const projected = {};
    if ("file" in detail) {
        projected.file = detail.file;
    }
    if ("relativePath" in detail) {
        projected.relativePath = detail.relativePath;
    }
    if ("title" in detail) {
        projected.title = detail.title;
    }
    return /** @type {EntityDetail} */ (/** @type {unknown} */ (projected));
}

/**
 * Builds one bounded preview descriptor for any core or entity-blind custom/plugin block.
 * @param {NomBlock} block Target block AST node.
 * @param {Map<string, string>} headingNumbers Computed heading numbering map.
 * @param {Map<string, EntitySummary> | null} entityLookup Entity lookup for measuring display length.
 * @param {{ charBudget: number, isSectionFollow: boolean, isTargeted: boolean }} options Extraction options.
 * @returns {{ charsUsed: number, item: HoverPreviewBlockItem | null }}
 */
function buildPreviewBlockItem(block, headingNumbers, entityLookup, options) {
    const directive = block?.directive ?? "";
    const id = block?.id ?? "";
    const isSectionFollow = Boolean(options.isSectionFollow);
    const charBudget = Math.max(40, options.charBudget);

    if (directive === "text") {
        const rawBody = getBlockFieldString(block, "body", "").trim();
        if (rawBody.length === 0 && !options.isTargeted) {
            return { charsUsed: 0, item: null };
        }
        const clamped = clampInlineRawText(rawBody, charBudget, entityLookup);
        return {
            charsUsed: clamped.displayLength,
            item: {
                body: clamped.text,
                id,
                isSectionFollow,
                kind: "text",
                truncated: clamped.truncated,
            },
        };
    }

    if (directive === "heading") {
        const level = clampNumber(getBlockFieldInt(block, "level", 2), 1, 6);
        const rawText = getBlockFieldString(block, "text", "").trim();
        if (rawText.length === 0 && !options.isTargeted) {
            return { charsUsed: 0, item: null };
        }
        const clamped = clampInlineRawText(rawText, Math.min(charBudget, 200), entityLookup);
        return {
            charsUsed: Math.max(20, clamped.displayLength),
            item: {
                headingNumber: headingNumbers.get(id) ?? null,
                id,
                isSectionFollow,
                kind: "heading",
                level,
                text: clamped.text,
                truncated: clamped.truncated,
            },
        };
    }

    if (directive === "properties") {
        const maxEntries = options.isTargeted
            ? MAX_HOVER_PREVIEW_TARGET_PROPERTIES
            : MAX_HOVER_PREVIEW_PROPERTIES;
        const { entries, overflow } = extractPropertyRows(block, maxEntries);
        if (entries.length === 0 && !options.isTargeted) {
            return { charsUsed: 0, item: null };
        }
        return {
            charsUsed: Math.min(charBudget, Math.max(40, entries.length * 32)),
            item: {
                entries,
                id,
                isSectionFollow,
                kind: "properties",
                overflowCount: overflow,
            },
        };
    }

    if (directive === "callout") {
        const rawTone = getBlockFieldString(block, "tone", "info");
        const tone = rawTone === "note" || rawTone === "warn" ? rawTone : "info";
        const heading = getBlockFieldString(block, "heading", "").trim();
        const rawBody = getBlockFieldString(block, "body", "").trim();
        if (heading.length === 0 && rawBody.length === 0 && !options.isTargeted) {
            return { charsUsed: 0, item: null };
        }
        const clamped = clampInlineRawText(rawBody, charBudget, entityLookup);
        return {
            charsUsed: Math.max(30, clamped.displayLength + heading.length),
            item: {
                body: clamped.text,
                heading,
                id,
                isSectionFollow,
                kind: "callout",
                tone,
                truncated: clamped.truncated,
            },
        };
    }

    if (directive === "list") {
        const rawItems = getBlockFieldsByName(block, "item");
        if (rawItems.length === 0 && !options.isTargeted) {
            return { charsUsed: 0, item: null };
        }
        const style = getBlockFieldString(block, "style", "unordered") === "ordered" ? "ordered" : "unordered";
        const limit = options.isTargeted
            ? MAX_HOVER_PREVIEW_LIST_ITEMS
            : Math.min(4, MAX_HOVER_PREVIEW_LIST_ITEMS);
        const { charsUsed, items } = extractListPreviewItems(rawItems, style, limit, entityLookup);
        return {
            charsUsed,
            item: {
                id,
                isSectionFollow,
                items,
                kind: "list",
                overflowCount: Math.max(0, rawItems.length - items.length),
                style,
            },
        };
    }

    if (directive === "code") {
        const language = getBlockFieldString(block, "language", "").trim();
        const rawBody = getBlockFieldString(block, "body", "");
        if (rawBody.trim().length === 0 && !options.isTargeted) {
            return { charsUsed: 0, item: null };
        }
        const clampedCode = clampCodeSnippet(rawBody, options.isTargeted ? MAX_HOVER_PREVIEW_CODE_LINES : 5);
        return {
            charsUsed: Math.max(40, clampedCode.text.length),
            item: {
                body: clampedCode.text,
                id,
                isSectionFollow,
                kind: "code",
                language,
                truncated: clampedCode.truncated,
            },
        };
    }

    if (directive === "divider") {
        if (!options.isTargeted) {
            return { charsUsed: 0, item: null };
        }
        return {
            charsUsed: 16,
            item: {
                id,
                isSectionFollow,
                kind: "divider",
            },
        };
    }

    // Entity-blind media-block detection: any custom/plugin block exposing a safe vault image/video `src`
    // renders a bounded lazy thumbnail + optional caption instead of dumping raw AST layout fields.
    const rawMediaSrc = getBlockFieldString(block, "src", "").trim();
    const mediaKind = classifyVaultMediaPath(rawMediaSrc);
    if (mediaKind !== null) {
        const rawCaption = getBlockFieldString(block, "caption", "").trim();
        const caption =
            rawCaption.length > 0 ? clampTextScalar(rawCaption, MAX_MEDIA_CAPTION_CHARS).text : null;
        return {
            charsUsed: 120,
            item: {
                caption,
                directiveLabel: formatDirectiveLabel(directive),
                id,
                isSectionFollow,
                kind: "media",
                mediaKind,
                src: rawMediaSrc,
            },
        };
    }

    // Entity-blind fallback for optional Core plugin blocks and external plugin blocks.
    const directFields = getBlockDirectFields(block);
    /** @type {Array<HoverPreviewKeyValue>} */
    const summarizedFields = [];
    for (const field of directFields.slice(0, MAX_GENERIC_BLOCK_FIELDS)) {
        const rawValue = formatFieldArgumentsSummary(field);
        if (rawValue.length === 0) {
            continue;
        }
        summarizedFields.push({
            key: field.name,
            value: clampTextScalar(rawValue, 140).text,
        });
    }
    return {
        charsUsed: Math.max(36, summarizedFields.length * 28),
        item: {
            directiveLabel: formatDirectiveLabel(directive),
            fields: summarizedFields,
            id,
            isSectionFollow,
            kind: "generic",
            overflowCount: Math.max(0, directFields.length - MAX_GENERIC_BLOCK_FIELDS),
        },
    };
}

/**
 * Clamps a verbatim monospace code snippet by line count and total character budget.
 * @param {string} rawCode Verbatim code text.
 * @param {number} maxLines Maximum lines to preserve.
 * @returns {{ text: string, truncated: boolean }}
 */
function clampCodeSnippet(rawCode, maxLines) {
    const normalized = String(rawCode ?? "").replace(/\r\n?/g, "\n");
    const lines = normalized.split("\n");
    let truncated = false;
    let slice = lines;
    if (lines.length > maxLines) {
        slice = lines.slice(0, maxLines);
        truncated = true;
    }
    let joined = slice.join("\n");
    if (joined.length > MAX_HOVER_PREVIEW_CODE_CHARS) {
        joined = joined.slice(0, MAX_HOVER_PREVIEW_CODE_CHARS).trimEnd();
        truncated = true;
    }
    return { text: joined, truncated };
}

/**
 * Clamps inline syntax without splitting inside a `[[...]]` token or surrogate pair.
 * @param {string} rawInput Raw `.nom` inline text.
 * @param {number} maxDisplayChars Maximum display character budget.
 * @param {Map<string, EntitySummary> | null} entityLookup Optional entity lookup for display width estimation.
 * @returns {{ displayLength: number, text: string, truncated: boolean }}
 */
function clampInlineRawText(rawInput, maxDisplayChars, entityLookup) {
    const input = String(rawInput ?? "");
    if (!input.includes("[[") && input.length <= maxDisplayChars) {
        return { displayLength: input.length, text: input, truncated: false };
    }
    const displayText = inlineToDisplayText(input, entityLookup);
    if (displayText.length <= maxDisplayChars) {
        return { displayLength: displayText.length, text: input, truncated: false };
    }
    // Truncate on display text safely when raw string contains rich syntax exceeding budget.
    const clampedDisplay = clampTextScalar(displayText, maxDisplayChars);
    return {
        displayLength: clampedDisplay.text.length,
        text: clampedDisplay.text,
        truncated: true,
    };
}

/**
 * Clamps `value` to the inclusive numeric range `[min, max]`.
 * @param {number} value Input number.
 * @param {number} min Minimum bound.
 * @param {number} max Maximum bound.
 * @returns {number}
 */
function clampNumber(value, min, max) {
    if (!Number.isFinite(value)) {
        return min;
    }
    if (value < min) {
        return min;
    }
    if (value > max) {
        return max;
    }
    return value;
}

/**
 * Truncates plain text cleanly at a Unicode scalar boundary with an ASCII ellipsis when needed.
 * @param {string} text Source text.
 * @param {number} maxLength Maximum UTF-16 code units before ellipsis.
 * @returns {{ text: string, truncated: boolean }}
 */
function clampTextScalar(text, maxLength) {
    const source = String(text ?? "");
    if (source.length <= maxLength) {
        return { text: source, truncated: false };
    }
    let cutIndex = Math.max(0, maxLength - 3);
    if (cutIndex > 0) {
        const prevCodeUnit = source.charCodeAt(cutIndex - 1);
        if (prevCodeUnit >= 0xd800 && prevCodeUnit <= 0xdbff) {
            cutIndex -= 1;
        }
    }
    const lastSpace = source.lastIndexOf(" ", cutIndex);
    if (lastSpace > Math.floor(cutIndex * 0.65)) {
        cutIndex = lastSpace;
    }
    return { text: `${source.slice(0, cutIndex).trimEnd()}...`, truncated: true };
}

/**
 * Extracts non-standard direct entity fields for custom ruleset entities (entity-blind preview).
 * @param {string} directive Root entity directive.
 * @param {Array<NomField>} fields Direct entity fields.
 * @returns {{ entries: Array<HoverPreviewKeyValue>, overflow: number }}
 */
function extractCustomEntityFields(directive, fields) {
    if (directive === "document" || directive === "template" || !Array.isArray(fields)) {
        return { entries: [], overflow: 0 };
    }
    /** @type {Array<HoverPreviewKeyValue>} */
    const custom = [];
    for (const field of fields) {
        if (!field || KNOWN_META_ENTITY_FIELDS.has(field.name)) {
            continue;
        }
        const value = formatFieldArgumentsSummary(field);
        if (value.length === 0) {
            continue;
        }
        custom.push({
            key: field.name,
            value: clampTextScalar(value, 140).text,
        });
    }
    const entries = custom.slice(0, MAX_HOVER_PREVIEW_DIRECT_FIELDS);
    return {
        entries,
        overflow: Math.max(0, custom.length - entries.length),
    };
}

/**
 * Projects heterogeneous unified `list` block items (`bullet`, `ordered`, `unchecked`, `checked`
 * across depth `0..=6`, with 2-argument legacy fallback) into bounded preview descriptors.
 * @param {Array<NomField>} rawItems List `item` fields.
 * @param {"ordered" | "unordered"} style Fallback style for legacy 2-argument items.
 * @param {number} limit Maximum items to emit.
 * @param {Map<string, EntitySummary> | null} entityLookup Optional entity lookup.
 * @returns {{ charsUsed: number, items: Array<HoverPreviewListItem> }}
 */
function extractListPreviewItems(rawItems, style, limit, entityLookup) {
    /** @type {Array<HoverPreviewListItem>} */
    const items = [];
    /** @type {Array<number>} */
    const counters = [];
    let previousDepth = -1;
    let charsUsed = 0;

    for (const field of rawItems.slice(0, limit)) {
        const rawDepth = Number.parseInt(field.arguments?.[0]?.value ?? "0", 10);
        const boundedDepth = Number.isSafeInteger(rawDepth)
            ? clampNumber(rawDepth, 0, MAX_LIST_DEPTH)
            : 0;
        const depth = previousDepth < 0 ? 0 : Math.min(boundedDepth, previousDepth + 1);
        previousDepth = depth;

        const secondArg = field.arguments?.[1]?.value ?? "";
        const isUnifiedThreeArg =
            (field.arguments?.length ?? 0) >= 3 && VALID_LIST_ITEM_KINDS.has(secondArg);
        /** @type {"bullet" | "checked" | "ordered" | "unchecked"} */
        const itemKind = isUnifiedThreeArg
            ? /** @type {"bullet" | "checked" | "ordered" | "unchecked"} */ (secondArg)
            : style === "ordered"
              ? "ordered"
              : "bullet";
        const rawText = isUnifiedThreeArg
            ? (field.arguments?.[2]?.value ?? "")
            : (field.arguments?.[1]?.value ?? "");
        const clamped = clampInlineRawText(rawText, 160, entityLookup);

        let marker = "\u2022";
        if (itemKind === "ordered") {
            counters.length = depth + 1;
            counters[depth] = (counters[depth] ?? 0) + 1;
            marker = `${counters[depth]}.`;
        } else {
            counters.length = depth;
            if (itemKind === "checked") {
                marker = "\u2611";
            } else if (itemKind === "unchecked") {
                marker = "\u2610";
            }
        }
        items.push({ depth, itemKind, marker, text: clamped.text });
        charsUsed += Math.max(16, clamped.displayLength);
    }
    return { charsUsed, items };
}

/**
 * Extracts bounded key-value entries from a `properties` block.
 * @param {NomBlock} block Properties block AST node.
 * @param {number} maxEntries Maximum entries to include.
 * @returns {{ entries: Array<HoverPreviewKeyValue>, overflow: number }}
 */
function extractPropertyRows(block, maxEntries) {
    const fields = getBlockDirectFields(block);
    /** @type {Array<HoverPreviewKeyValue>} */
    const entries = [];
    for (const field of fields.slice(0, maxEntries)) {
        entries.push({
            key: field.name,
            value: field.arguments?.[0]?.value ?? "",
        });
    }
    return {
        entries,
        overflow: Math.max(0, fields.length - entries.length),
    };
}

/**
 * Formats all arguments of a direct `.nom` field into a single concise display string.
 * @param {NomField} field Field AST node.
 * @returns {string}
 */
function formatFieldArgumentsSummary(field) {
    if (!Array.isArray(field?.arguments) || field.arguments.length === 0) {
        return "";
    }
    const parts = [];
    for (const token of field.arguments) {
        if (typeof token?.value === "string" && token.value.length > 0) {
            parts.push(token.value);
        }
    }
    return parts.join(", ");
}

/**
 * Returns true when `block` carries non-empty content worth noting as additional unseen content.
 * @param {NomBlock | null | undefined} block Candidate block AST node.
 * @returns {boolean}
 */
function hasVisibleBlockContent(block) {
    if (!block || typeof block.directive !== "string") {
        return false;
    }
    if (block.directive === "divider") {
        return false;
    }
    if (block.directive === "text") {
        return getBlockFieldString(block, "body", "").trim().length > 0;
    }
    if (block.directive === "heading") {
        return getBlockFieldString(block, "text", "").trim().length > 0;
    }
    return getBlockDirectFields(block).length > 0;
}

/**
 * Normalizes an optional block path string, returning `null` for empty/non-string values.
 * @param {unknown} rawBlockPath Candidate block path.
 * @returns {string | null}
 */
function normalizeBlockPath(rawBlockPath) {
    if (typeof rawBlockPath !== "string") {
        return null;
    }
    const trimmed = rawBlockPath.trim();
    return trimmed.length > 0 ? trimmed : null;
}

/**
 * Populates a `HoverPreviewModel` for a targeted block (`[[entityId:blockId]]` or nested path),
 * including up to 2 immediately following section blocks when targeting a top-level `heading`.
 * @param {HoverPreviewModel} model Mutable model scaffold.
 * @param {Array<NomBlock>} topLevelBlocks Entity top-level blocks.
 * @param {string} blockPath Non-empty targeted block path.
 * @param {Map<string, string>} headingNumbers Computed heading numbering map.
 * @param {Map<string, EntitySummary> | null} entityLookup Optional entity lookup.
 * @returns {HoverPreviewModel}
 */
function populateTargetedBlockModel(model, topLevelBlocks, blockPath, headingNumbers, entityLookup) {
    const resolved = findBlockByPath(topLevelBlocks, blockPath);
    if (resolved === null) {
        model.status = "missing_block";
        model.missingBlockPath = blockPath;
        return model;
    }

    const { block, isNested, topLevelIndex } = resolved;
    model.status = "block";
    model.targetBlockLabel = formatBlockTypeLabel(block);

    const primary = buildPreviewBlockItem(block, headingNumbers, entityLookup, {
        charBudget: TARGET_BLOCK_TEXT_BUDGET_CHARS,
        isSectionFollow: false,
        isTargeted: true,
    });
    if (primary.item !== null) {
        model.blocks.push(primary.item);
    }

    if (block.directive === "heading" && !isNested && topLevelIndex >= 0) {
        const targetLevel = clampNumber(getBlockFieldInt(block, "level", 2), 1, 6);
        let remainingChars = MAX_HOVER_PREVIEW_TEXT_CHARS;
        let followedCount = 0;

        for (let index = topLevelIndex + 1; index < topLevelBlocks.length; index += 1) {
            const candidate = topLevelBlocks[index];
            if (candidate.directive === "heading") {
                const candidateLevel = clampNumber(getBlockFieldInt(candidate, "level", 2), 1, 6);
                if (candidateLevel <= targetLevel) {
                    break;
                }
            }
            if (followedCount >= MAX_HOVER_PREVIEW_HEADING_FOLLOW_BLOCKS || remainingChars <= 40) {
                model.hasMoreBlocks = true;
                break;
            }
            const built = buildPreviewBlockItem(candidate, headingNumbers, entityLookup, {
                charBudget: remainingChars,
                isSectionFollow: true,
                isTargeted: false,
            });
            if (built.item !== null) {
                model.blocks.push(built.item);
                followedCount += 1;
                remainingChars -= built.charsUsed;
            }
        }
    }

    return model;
}

/**
 * Populates a `HoverPreviewModel` for a whole-entity link (`[[entityId]]`) with its first
 * `properties` block (if present) and bounded opening content blocks.
 * @param {HoverPreviewModel} model Mutable model scaffold.
 * @param {Array<NomBlock>} topLevelBlocks Entity top-level blocks.
 * @param {Map<string, string>} headingNumbers Computed heading numbering map.
 * @param {Map<string, EntitySummary> | null} entityLookup Optional entity lookup.
 * @returns {HoverPreviewModel}
 */
function populateWholeEntityModel(model, topLevelBlocks, headingNumbers, entityLookup) {
    model.status = "entity";

    let firstPropertiesIndex = -1;
    for (let index = 0; index < topLevelBlocks.length; index += 1) {
        if (topLevelBlocks[index]?.directive === "properties") {
            const extracted = extractPropertyRows(topLevelBlocks[index], MAX_HOVER_PREVIEW_PROPERTIES);
            if (extracted.entries.length > 0) {
                model.properties = extracted.entries;
                model.propertiesOverflow = extracted.overflow;
                firstPropertiesIndex = index;
                break;
            }
        }
    }

    let remainingChars = MAX_HOVER_PREVIEW_TEXT_CHARS;
    for (let index = 0; index < topLevelBlocks.length; index += 1) {
        if (index === firstPropertiesIndex) {
            continue;
        }
        const candidate = topLevelBlocks[index];
        if (model.blocks.length >= MAX_HOVER_PREVIEW_EXCERPT_BLOCKS || remainingChars <= 40) {
            if (hasVisibleBlockContent(candidate)) {
                model.hasMoreBlocks = true;
                break;
            }
            continue;
        }
        const built = buildPreviewBlockItem(candidate, headingNumbers, entityLookup, {
            charBudget: remainingChars,
            isSectionFollow: false,
            isTargeted: false,
        });
        if (built.item !== null) {
            model.blocks.push(built.item);
            remainingChars -= built.charsUsed;
        }
    }

    return model;
}
