// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure DOM-free sync conflict view models, Sentence-case labels, revision formatting,
 * and manual merge seed helpers for `app-sync`.
 */

const SHORT_REVISION_HEX_CHARS = 10;

const BLOCK_DIFF_STATUS_LABELS = Object.freeze({
    added_both: "Added on both sides",
    deleted_locally_edited_remotely: "Deleted locally, edited remotely",
    edited_locally_deleted_remotely: "Edited locally, deleted remotely",
    modified_both: "Modified on both sides",
    only_local: "Local only",
    only_remote: "Remote only",
});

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

/**
 * @typedef {{
 *   badge: string,
 *   explanation: string,
 *   tone: "danger" | "info" | "warn",
 * }} SyncConflictDescriptor
 */

/**
 * @typedef {{
 *   conflictId: string,
 *   detectedAt: string | null,
 *   detail: string,
 *   entityId: string | null,
 *   kindBadge: string,
 *   kindTone: "danger" | "info" | "warn",
 *   relativePath: string,
 * }} SyncConflictListItem
 */

/**
 * Maps persisted `SyncConflictReport` entries into display-ready overview list items.
 * @param {Array<SyncConflictReport>} syncConflicts Persisted unresolved sync conflicts.
 * @returns {Array<SyncConflictListItem>}
 */
export function buildSyncConflictList(syncConflicts) {
    /** @type {Array<SyncConflictListItem>} */
    const items = [];
    for (const report of Array.isArray(syncConflicts) ? syncConflicts : []) {
        const descriptor = describeSyncConflictKind(report.kind, report);
        items.push({
            conflictId: report.conflictId,
            detectedAt: report.detectedAt ?? null,
            detail: report.detail || descriptor.explanation,
            entityId: report.entityId ?? null,
            kindBadge: descriptor.badge,
            kindTone: descriptor.tone,
            relativePath: report.relativePath,
        });
    }
    return items;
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
 * Returns the Sentence-case status label for one `.nom` block diff entry.
 * @param {SyncConflictBlockStatus} status Block diff status token.
 * @returns {string}
 */
export function describeBlockDiffStatus(status) {
    return BLOCK_DIFF_STATUS_LABELS[status] ?? "Changed block";
}

/**
 * Returns a human-readable Sentence-case badge, explanation, and tone for a sync conflict kind.
 * @param {SyncConflictKind} kind Machine-readable conflict kind.
 * @param {SyncConflictReport | null | undefined} [report] Optional conflict report for directional detail.
 * @returns {SyncConflictDescriptor}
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
 * Formats a `SyncCycleSummary` into a concise Sentence-case notification string.
 * @param {SyncCycleSummary | null | undefined} summary Sync cycle result summary.
 * @returns {string}
 */
export function formatSyncCycleSummary(summary) {
    if (!summary || typeof summary !== "object") {
        return "Sync completed.";
    }
    const pulled = Array.isArray(summary.pulled) ? summary.pulled.length : 0;
    const pushed = Array.isArray(summary.pushed) ? summary.pushed.length : 0;
    const merged = Array.isArray(summary.merged) ? summary.merged.length : 0;
    const conflicts = Array.isArray(summary.conflicts) ? summary.conflicts.length : 0;
    /** @type {Array<string>} */
    const parts = [];
    if (pulled > 0) {
        parts.push(`${pulled} pulled`);
    }
    if (pushed > 0) {
        parts.push(`${pushed} pushed`);
    }
    if (merged > 0) {
        parts.push(`${merged} merged`);
    }
    if (conflicts > 0) {
        parts.push(conflicts === 1 ? "1 conflict" : `${conflicts} conflicts`);
    }
    if (parts.length === 0) {
        return "Vault is up to date.";
    }
    return `Sync complete: ${parts.join(", ")}.`;
}

/**
 * Formats an error thrown by transport calls into a safe Sentence-case message.
 * @param {unknown} error Caught error object.
 * @param {string} [fallback] Fallback message.
 * @returns {string}
 */
export function formatSyncError(error, fallback = "Sync operation failed.") {
    if (error instanceof Error && error.message.trim().length > 0) {
        return error.message.trim();
    }
    if (error && typeof error === "object" && typeof /** @type {any} */ (error).message === "string") {
        const message = /** @type {any} */ (error).message.trim();
        if (message.length > 0) {
            return message;
        }
    }
    return fallback;
}

/**
 * Formats a sync conflict resolution strategy into a clear Sentence-case action button label.
 * @param {SyncConflictResolutionStrategy} strategy Resolution strategy token.
 * @param {SyncConflictDetail} detail Active sync conflict detail.
 * @returns {string}
 */
export function formatSyncStrategyLabel(strategy, detail) {
    if (strategy === "keep_local") {
        return detail.currentLocalExists ? "Keep local version" : "Confirm local deletion";
    }
    if (strategy === "keep_remote") {
        return detail.remote.exists ? "Adopt remote version" : "Confirm remote deletion";
    }
    if (strategy === "keep_both") {
        return "Keep both";
    }
    return "Manual merge";
}
