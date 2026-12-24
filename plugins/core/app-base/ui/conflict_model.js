// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free conflict view models, Sentence-case labels, revision formatting, and OCC/Sync
 * `.nom` block diff computation shared by the unified Conflict Center and resolution dialogs.
 */

const SHORT_REVISION_HEX_CHARS = 10;

const SYNC_CONFLICT_METADATA = Object.freeze({
    binary_conflict: Object.freeze({
        badge: "Binary conflict",
        explanation: "This binary file was modified concurrently on multiple devices.",
        tone: "warn",
    }),
    block_content_conflict: Object.freeze({
        badge: "Block content conflict",
        explanation: "The same block was edited concurrently on multiple devices.",
        tone: "warn",
    }),
    corrupt_remote_file: Object.freeze({
        badge: "Corrupt remote file",
        explanation:
            "The remote file failed NOM Base 1.0.0 syntax validation. The local file is preserved.",
        tone: "danger",
    }),
    deletion_conflict: Object.freeze({
        badge: "Deletion conflict",
        explanation: "One device edited a block while another device deleted it.",
        tone: "warn",
    }),
    duplicate_entity_id: Object.freeze({
        badge: "Duplicate entity ID",
        explanation: "A remote file uses an entity ID already owned by a local file.",
        tone: "danger",
    }),
    entity_mismatch: Object.freeze({
        badge: "Entity mismatch",
        explanation: "Local and remote files at this path declare different entity IDs.",
        tone: "danger",
    }),
    expired_tombstone: Object.freeze({
        badge: "Expired tombstone",
        explanation: "A previously deleted block reappeared from an offline device.",
        tone: "warn",
    }),
    file_edit_delete_conflict: Object.freeze({
        badge: "Edit vs. delete conflict",
        explanation: "This file was modified on one device and deleted on another.",
        tone: "warn",
    }),
    path_conflict: Object.freeze({
        badge: "Path conflict",
        explanation: "This entity was moved or renamed to different paths on both devices.",
        tone: "warn",
    }),
    plugin_conflict: Object.freeze({
        badge: "Plugin conflict",
        explanation: "The plugin sync handler deferred this conflict to manual review.",
        tone: "warn",
    }),
    sync_generation_rollback: Object.freeze({
        badge: "Backup rollback",
        explanation:
            "The remote backup is older than the local state. The newer local version is preserved.",
        tone: "danger",
    }),
});

const BLOCK_DIFF_STATUS_LABELS = Object.freeze({
    added_both: "Added on both sides",
    deleted_locally_edited_remotely: "Deleted locally, edited remotely",
    edited_locally_deleted_remotely: "Edited locally, deleted remotely",
    modified_both: "Modified on both sides",
    only_local: "Local only",
    only_remote: "Remote or disk only",
});

/**
 * @typedef {import("./workspace_types.js").AppBasePaneRuntime} AppBasePaneRuntime
 */

/**
 * @typedef {{
 *   badge: string,
 *   explanation: string,
 *   tone: "danger" | "info" | "warn",
 * }} ConflictDescriptor
 */

/**
 * @typedef {{
 *   conflictId: string | null,
 *   detectedAt: string | null,
 *   detail: string,
 *   entityId: string | null,
 *   kindBadge: string,
 *   kindTone: "danger" | "info" | "warn",
 *   mode: "occ" | "sync",
 *   paneId: ViewportPaneId | null,
 *   relativePath: string,
 * }} UnifiedConflictListItem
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
 *   paneId: ViewportPaneId,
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
 * Returns the initial UTF-8 content pre-filled into the manual merge editor for a sync conflict.
 * @param {SyncConflictDetail} detail Detailed sync conflict payload.
 * @returns {string}
 */
export function buildSyncManualMergeSeed(detail) {
    if (typeof detail.local?.text === "string" && detail.local.text.length > 0) {
        return detail.local.text;
    }
    if (typeof detail.remote?.text === "string" && detail.remote.text.length > 0) {
        return detail.remote.text;
    }
    if (typeof detail.base?.text === "string") {
        return detail.base.text;
    }
    return "";
}

/**
 * Builds the unified conflict overview list combining open OCC editor conflicts and persisted sync conflicts.
 * @param {Array<AppBasePaneRuntime>} visiblePanes Currently mounted or visible viewport panes.
 * @param {Array<SyncConflictReport>} syncConflicts Unresolved multi-device sync conflicts.
 * @returns {Array<UnifiedConflictListItem>}
 */
export function buildUnifiedConflictList(visiblePanes, syncConflicts) {
    /** @type {Array<UnifiedConflictListItem>} */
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
            conflictId: null,
            detectedAt: null,
            detail:
                conflict.message ??
                (conflict.deleted
                    ? "Deleted outside the editor while local edits were unsaved."
                    : "Modified outside the editor while local edits were unsaved."),
            entityId: conflict.entityId ?? pane.activeDetail?.file?.entity?.id ?? null,
            kindBadge: conflict.deleted ? "Editor delete conflict" : "Editor OCC conflict",
            kindTone: "warn",
            mode: "occ",
            paneId: pane.paneId,
            relativePath,
        });
    }

    for (const report of syncConflicts) {
        const descriptor = describeSyncConflictKind(report.kind, report);
        items.push({
            conflictId: report.conflictId,
            detectedAt: report.detectedAt,
            detail: report.detail || descriptor.explanation,
            entityId: report.entityId,
            kindBadge: descriptor.badge,
            kindTone: descriptor.tone,
            mode: "sync",
            paneId: null,
            relativePath: report.relativePath,
        });
    }
    return items;
}

/**
 * Returns the Sentence-case status label for one `.nom` block diff entry.
 * @param {SyncConflictBlockStatus} status Block diff status token.
 * @param {"occ" | "sync"} [mode] Conflict source mode (`"occ"` or `"sync"`).
 * @returns {string}
 */
export function describeBlockDiffStatus(status, mode = "sync") {
    if (mode === "occ") {
        if (status === "edited_locally_deleted_remotely") {
            return "Present locally, removed on disk";
        }
        if (status === "deleted_locally_edited_remotely") {
            return "Removed locally, present on disk";
        }
        if (status === "modified_both") {
            return "Changed locally and on disk";
        }
    }
    return BLOCK_DIFF_STATUS_LABELS[status] ?? "Changed block";
}

/**
 * Returns a human-readable Sentence-case badge, explanation, and tone for a sync conflict kind.
 * @param {SyncConflictKind} kind Machine-readable conflict kind.
 * @param {SyncConflictReport | null | undefined} [report] Optional conflict report for directional detail.
 * @returns {ConflictDescriptor}
 */
export function describeSyncConflictKind(kind, report = null) {
    if (kind === "file_edit_delete_conflict" && report !== null && report !== undefined) {
        if (report.remoteRevision === null) {
            return {
                badge: "Edit vs. delete conflict",
                explanation: "Modified locally and deleted on the remote device.",
                tone: "warn",
            };
        }
        if (report.localRevision === null) {
            return {
                badge: "Edit vs. delete conflict",
                explanation: "Deleted locally and modified on the remote device.",
                tone: "warn",
            };
        }
    }
    return (
        SYNC_CONFLICT_METADATA[kind] ?? {
            badge: "Sync conflict",
            explanation: "This file diverged across devices and requires manual review.",
            tone: "warn",
        }
    );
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
 * Formats a sync conflict resolution strategy into a clear Sentence-case action button label.
 * @param {SyncConflictResolutionStrategy} strategy Resolution strategy token.
 * @param {SyncConflictDetail} detail Active sync conflict detail.
 * @returns {string}
 */
export function formatSyncStrategyLabel(strategy, detail) {
    if (strategy === "keep_local") {
        if (!detail.currentLocalExists) {
            return "Confirm local deletion";
        }
        return "Keep local version";
    }
    if (strategy === "keep_remote") {
        if (!detail.remote.exists) {
            return "Confirm remote deletion";
        }
        return "Adopt remote version";
    }
    if (strategy === "keep_both") {
        return "Keep both";
    }
    return "Manual merge";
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
