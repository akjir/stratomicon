// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free Editor OCC conflict view models, Sentence-case status labels,
 * revision formatting, and `.nom` block diff computation for `app-docs`.
 * Multi-device Sync conflicts are owned separately by the mandatory Core `app-sync` plugin.
 */

const SHORT_REVISION_HEX_CHARS = 10;

/**
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 */

/**
 * @typedef {{
 *   detail: string,
 *   entityId: string | null,
 *   kindBadge: string,
 *   kindTone: "danger" | "info" | "warn",
 *   paneId: string,
 *   relativePath: string,
 * }} OccConflictListItem
 */

/**
 * @typedef {{
 *   blockDiffs: Array<SyncConflictBlockDiff>,
 *   currentDiskRevision: string | null,
 *   deletedOnDisk: boolean,
 *   diskText: string | null,
 *   entityId: string | null,
 *   expectedRevision: string | null,
 *   isNom: boolean,
 *   localText: string | null,
 *   paneId: string,
 *   relativePath: string,
 * }} OccConflictComparisonModel
 */

/**
 * Computes per-block diff cards comparing an unsaved local `.nom` draft against the live disk entity.
 * @param {NomFile | null | undefined} localFile Unsaved local `.nom` AST.
 * @param {NomFile | null | undefined} diskFile Current persisted disk `.nom` AST.
 * @returns {Array<SyncConflictBlockDiff>}
 */
export function buildOccBlockDiffs(localFile, diskFile) {
    const localBlocks = new Map();
    const diskBlocks = new Map();
    const orderedIds = [];
    const seenIds = new Set();

    const addOrderedId = (blockId) => {
        if (typeof blockId === "string" && blockId.length > 0 && !seenIds.has(blockId)) {
            seenIds.add(blockId);
            orderedIds.push(blockId);
        }
    };

    for (const block of localFile?.entity?.blocks ?? []) {
        localBlocks.set(block.id, block);
        addOrderedId(block.id);
    }
    for (const block of diskFile?.entity?.blocks ?? []) {
        diskBlocks.set(block.id, block);
        addOrderedId(block.id);
    }

    /** @type {Array<SyncConflictBlockDiff>} */
    const diffs = [];
    for (const blockId of orderedIds) {
        const localBlock = localBlocks.get(blockId) ?? null;
        const diskBlock = diskBlocks.get(blockId) ?? null;
        const localText = localBlock !== null ? formatNomBlockForDiff(localBlock) : null;
        const diskText = diskBlock !== null ? formatNomBlockForDiff(diskBlock) : null;
        if (localText === diskText) {
            continue;
        }
        /** @type {SyncConflictBlockStatus} */
        let status = "modified_both";
        if (localBlock !== null && diskBlock === null) {
            status = "edited_locally_deleted_remotely";
        } else if (localBlock === null && diskBlock !== null) {
            status = "deleted_locally_edited_remotely";
        }
        diffs.push({
            baseText: null,
            blockId,
            directive: localBlock?.directive ?? diskBlock?.directive ?? null,
            localDeletedAt: null,
            localModified: localBlock?.modified ?? null,
            localText,
            remoteDeletedAt: null,
            remoteModified: diskBlock?.modified ?? null,
            remoteText: diskText,
            status,
        });
    }
    return diffs;
}

/**
 * Builds the list of active editor OCC conflicts across currently mounted `app-docs` windows.
 * @param {Array<AppBasePaneRuntime>} visiblePanes Currently mounted or visible viewport panes.
 * @returns {Array<OccConflictListItem>}
 */
export function buildOccConflictList(visiblePanes) {
    /** @type {Array<OccConflictListItem>} */
    const items = [];
    const seenOccKeys = new Set();

    for (const pane of visiblePanes) {
        const conflict = pane.externalChangeConflict ?? pane.document?.state.conflict ?? null;
        if (conflict === null) {
            continue;
        }
        const dedupeKey = pane.documentKey ?? conflict.entityId ?? conflict.relativePath ?? pane.paneId;
        if (seenOccKeys.has(dedupeKey)) {
            continue;
        }
        seenOccKeys.add(dedupeKey);
        const relativePath =
            conflict.relativePath ??
            pane.activeDetail?.relativePath ??
            pane.activeInvalidNom?.relativePath ??
            pane.activeVaultFile?.relativePath ??
            "Active document";
        items.push({
            detail:
                conflict.message ??
                (conflict.deleted
                    ? "Deleted outside the editor while local edits were unsaved."
                    : "Modified outside the editor while local edits were unsaved."),
            entityId: conflict.entityId ?? pane.activeDetail?.file?.entity?.id ?? null,
            kindBadge: conflict.deleted ? "Editor delete conflict" : "Editor OCC conflict",
            kindTone: "warn",
            paneId: pane.paneId,
            relativePath,
        });
    }
    return items;
}

/**
 * Returns the Sentence-case status label for one `.nom` OCC block diff entry.
 * @param {SyncConflictBlockStatus} status Block diff status token.
 * @returns {string}
 */
export function describeOccBlockDiffStatus(status) {
    if (status === "edited_locally_deleted_remotely") {
        return "Present locally, removed on disk";
    }
    if (status === "deleted_locally_edited_remotely") {
        return "Removed locally, present on disk";
    }
    if (status === "modified_both") {
        return "Changed locally and on disk";
    }
    return "Changed block";
}

/**
 * Formats a canonical `sha256:<hex>` revision into a concise readable label.
 * @param {string | null | undefined} revision Canonical content revision token.
 * @returns {string}
 */
export function formatShortRevision(revision) {
    if (typeof revision !== "string" || revision.length === 0) {
        return "Missing";
    }
    if (revision.startsWith("sha256:") && revision.length > 7 + SHORT_REVISION_HEX_CHARS) {
        return `${revision.slice(0, 7 + SHORT_REVISION_HEX_CHARS)}...`;
    }
    return revision;
}

/**
 * Serializes a single `NomBlock` AST node into deterministic readable text for safe-DOM diff rendering.
 * @param {NomBlock} block Block AST node.
 * @param {number} [depth] Indentation depth.
 * @returns {string}
 */
export function formatNomBlockForDiff(block, depth = 0) {
    const indent = "    ".repeat(depth);
    const childIndent = "    ".repeat(depth + 1);
    const lines = [`${indent}${block.directive} ${block.id} {`];
    for (const member of block.children ?? []) {
        if (member.kind === "field") {
            const args = (member.arguments ?? [])
                .map((token) =>
                    token.kind === "quoted" ? JSON.stringify(token.value) : String(token.value)
                )
                .join(" ");
            lines.push(`${childIndent}${member.name} ${args}`);
        } else if (member.kind === "sub_block") {
            lines.push(formatNomBlockForDiff(member, depth + 1));
        }
    }
    lines.push(`${indent}}`);
    return lines.join("\n");
}
