// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM builders for the unified OCC and multi-device Sync Conflict Center, status/sidebar
 * conflict indicators, side-by-side comparison views, per-block `.nom` merge cards, and manual
 * merge controls using `stratomicon-ui` primitives and `textContent` exclusively.
 */

import {
    buildSyncManualMergeSeed,
    describeBlockDiffStatus,
    describeSyncConflictKind,
    formatShortRevision,
    formatSyncStrategyLabel,
} from "./conflict_model.js";

/**
 * @typedef {import("./conflict_model.js").OccConflictComparisonModel} OccConflictComparisonModel
 * @typedef {import("./conflict_model.js").UnifiedConflictListItem} UnifiedConflictListItem
 */

/**
 * Builds the Status Bar conflict pill button (hidden while unresolved count is `0`).
 * @param {Document} documentObject DOM document factory.
 * @param {() => void} onOpenOverview Callback opening the Conflict Center modal.
 * @returns {HTMLButtonElement}
 */
export function buildStatusConflictIndicator(documentObject, onOpenOverview) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.id = "sync-conflicts-status-button";
    button.className = "btn btn-xs conflict-status-pill";
    button.hidden = true;
    button.setAttribute("aria-label", "Open sync conflicts");
    button.addEventListener("click", onOpenOverview);
    return button;
}

/**
 * Synchronizes indicator visibility and Sentence-case count text on a status or sidebar conflict button.
 * @param {HTMLButtonElement | null | undefined} button Target indicator button.
 * @param {number} conflictCount Total unresolved conflict count.
 */
export function syncConflictIndicatorButton(button, conflictCount) {
    if (!button) {
        return;
    }
    const safeCount = Number.isFinite(conflictCount) && conflictCount > 0 ? conflictCount : 0;
    button.hidden = safeCount === 0;
    if (safeCount === 0) {
        button.textContent = "";
        return;
    }
    const label = safeCount === 1 ? "1 conflict" : `${safeCount} conflicts`;
    button.textContent = label;
    button.setAttribute("aria-label", `Review ${label}`);
    button.title = `Review ${label}`;
}

/**
 * Renders the unified Conflict Center overview list inside `hostContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` component kit.
 * @param {HTMLElement} hostContainer Modal body host container.
 * @param {Array<UnifiedConflictListItem>} items Combined OCC and Sync conflict list items.
 * @param {{ onClose: () => void, onInspectItem: (item: UnifiedConflictListItem) => void, onRefresh: () => void }} callbacks Action callbacks.
 * @returns {{ firstFocusable: HTMLElement | null }}
 */
export function renderConflictOverview(documentObject, ui, hostContainer, items, callbacks) {
    const root = documentObject.createElement("div");
    root.className = "conflict-dialog-root";
    root.dataset.conflictView = "overview";

    const intro = documentObject.createElement("p");
    intro.className = "conflict-dialog-intro";
    intro.textContent =
        "Review unresolved editor and multi-device sync conflicts below. Choose a conflict to inspect changes and resolve it safely.";
    root.appendChild(intro);

    /** @type {HTMLElement | null} */
    let firstFocusable = null;

    if (items.length === 0) {
        const emptyState = createSafeEmptyState(
            documentObject,
            ui,
            "No unresolved conflicts",
            "All local edits and synchronized files are currently consistent."
        );
        root.appendChild(emptyState);
    } else {
        const list = documentObject.createElement("div");
        list.className = "conflict-overview-list";
        list.setAttribute("role", "list");
        list.setAttribute("aria-label", "Unresolved conflicts");

        for (const item of items) {
            const row = documentObject.createElement("div");
            row.className = "conflict-overview-row";
            row.setAttribute("role", "listitem");
            row.dataset.conflictMode = item.mode;
            if (item.conflictId !== null) {
                row.dataset.conflictId = item.conflictId;
            }

            const metaColumn = documentObject.createElement("div");
            metaColumn.className = "conflict-overview-meta";

            const headerRow = documentObject.createElement("div");
            headerRow.className = "conflict-overview-header";

            const pathNode = documentObject.createElement("span");
            pathNode.className = "conflict-overview-path";
            pathNode.textContent = item.relativePath;

            const kindBadge = createSafeBadge(documentObject, ui, item.kindBadge, item.kindTone);
            headerRow.append(pathNode, kindBadge);

            if (item.detectedAt !== null) {
                const timestampNode = documentObject.createElement("span");
                timestampNode.className = "conflict-overview-time";
                timestampNode.textContent = item.detectedAt;
                headerRow.appendChild(timestampNode);
            }

            const detailNode = documentObject.createElement("div");
            detailNode.className = "conflict-overview-detail";
            detailNode.textContent = item.detail;

            metaColumn.append(headerRow, detailNode);

            const inspectButton = createSafeButton(documentObject, ui, {
                label: "Inspect & resolve",
                onClick: () => callbacks.onInspectItem(item),
                size: "sm",
                variant: "primary",
            });
            inspectButton.dataset.conflictInspect = item.conflictId ?? item.paneId ?? "occ";
            if (firstFocusable === null) {
                firstFocusable = inspectButton;
            }

            row.append(metaColumn, inspectButton);
            list.appendChild(row);
        }
        root.appendChild(list);
    }

    const footer = documentObject.createElement("div");
    footer.className = "conflict-dialog-footer";
    const refreshButton = createSafeButton(documentObject, ui, {
        label: "Refresh",
        onClick: callbacks.onRefresh,
        size: "sm",
        variant: "subtle",
    });
    const closeButton = createSafeButton(documentObject, ui, {
        label: "Close",
        onClick: callbacks.onClose,
        size: "sm",
        variant: "subtle",
    });
    if (firstFocusable === null) {
        firstFocusable = closeButton;
    }
    footer.append(refreshButton, closeButton);
    root.appendChild(footer);

    hostContainer.replaceChildren(root);
    return { firstFocusable };
}

/**
 * Renders the unified OCC conflict comparison and resolution view inside `hostContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` component kit.
 * @param {HTMLElement} hostContainer Modal body host container.
 * @param {OccConflictComparisonModel} model Live OCC comparison model.
 * @param {{
 *   fromOverview: boolean,
 *   onAdoptDisk: () => Promise<void>,
 *   onBack: () => void,
 *   onClose: () => void,
 *   onKeepLocalOnNewBase: () => Promise<void>,
 *   onManualMergeSave: (mergedText: string) => Promise<void>,
 * }} callbacks Resolution action callbacks.
 * @returns {{ firstFocusable: HTMLElement | null, setBusy: (busy: boolean) => void, showError: (message: string | null) => void }}
 */
export function renderOccConflictDetail(documentObject, ui, hostContainer, model, callbacks) {
    const root = documentObject.createElement("div");
    root.className = "conflict-dialog-root";
    root.dataset.conflictView = "occ-detail";

    const headerMeta = buildConflictHeaderStrip(documentObject, ui, {
        badge: model.deletedOnDisk ? "Editor delete conflict" : "Editor OCC conflict",
        badgeTone: "warn",
        explanation: model.deletedOnDisk
            ? "This file was deleted on disk while you had unsaved editor changes. Unsaved edits are preserved."
            : "This file was modified outside the editor (for example via MCP or another process) since your last save. Compare both versions below.",
        extraPaths: [],
        relativePath: model.relativePath,
        revisions: [
            { label: "Expected revision", value: model.expectedRevision },
            {
                label: "Current disk revision",
                value: model.deletedOnDisk ? null : model.currentDiskRevision,
            },
        ],
    });
    root.appendChild(headerMeta);

    const errorAlert = buildInlineErrorBox(documentObject);
    root.appendChild(errorAlert);

    if (model.blockDiffs.length > 0) {
        root.appendChild(
            buildBlockDiffSection(documentObject, ui, {
                allowBlockChoices: false,
                blockChoices: null,
                blockDiffs: model.blockDiffs,
                mode: "occ",
                remoteLabel: "Current on disk",
            })
        );
    }

    root.appendChild(
        buildSideBySideSection(documentObject, {
            baseSnapshot: null,
            localLabel: "Local unsaved edits",
            localSnapshot: {
                byteSize: null,
                exists: model.localText !== null,
                isBinary: false,
                path: model.relativePath,
                revision: model.expectedRevision,
                text: model.localText,
                truncated: false,
            },
            remoteLabel: model.deletedOnDisk ? "Disk (deleted)" : "Current on disk",
            remoteSnapshot: {
                byteSize: null,
                exists: !model.deletedOnDisk,
                isBinary: false,
                path: model.relativePath,
                revision: model.currentDiskRevision,
                text: model.diskText,
                truncated: false,
            },
        })
    );

    const manualPanel = buildManualMergePanel(
        documentObject,
        ui,
        model.localText ?? model.diskText ?? "",
        "Save merged result",
        (mergedText) => runGuardedAction(() => callbacks.onManualMergeSave(mergedText))
    );
    manualPanel.container.hidden = true;
    root.appendChild(manualPanel.container);

    /** @type {Array<HTMLButtonElement>} */
    const actionButtons = [];
    const setBusy = (busy) => {
        for (const button of actionButtons) {
            button.disabled = busy;
        }
        manualPanel.saveButton.disabled = busy;
        manualPanel.textarea.disabled = busy;
    };
    const showError = (message) => {
        if (typeof message === "string" && message.length > 0) {
            errorAlert.textContent = message;
            errorAlert.hidden = false;
        } else {
            errorAlert.textContent = "";
            errorAlert.hidden = true;
        }
    };
    const runGuardedAction = async (action) => {
        showError(null);
        setBusy(true);
        try {
            await action();
        } catch (error) {
            showError(error instanceof Error ? error.message : String(error));
        } finally {
            setBusy(false);
        }
    };

    const footer = documentObject.createElement("div");
    footer.className = "conflict-dialog-footer";
    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "conflict-footer-group";
    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "conflict-footer-group";

    if (callbacks.fromOverview) {
        const backButton = createSafeButton(documentObject, ui, {
            label: "Back to conflicts",
            onClick: callbacks.onBack,
            size: "sm",
            variant: "subtle",
        });
        actionButtons.push(backButton);
        leftGroup.appendChild(backButton);
    }

    const closeButton = createSafeButton(documentObject, ui, {
        label: "Close",
        onClick: callbacks.onClose,
        size: "sm",
        variant: "subtle",
    });
    actionButtons.push(closeButton);
    leftGroup.appendChild(closeButton);

    /** @type {HTMLElement | null} */
    let firstFocusable = null;

    if (!model.deletedOnDisk) {
        const adoptDiskButton = createSafeButton(documentObject, ui, {
            label: "Adopt disk version",
            onClick: () => void runGuardedAction(callbacks.onAdoptDisk),
            size: "sm",
            variant: "danger",
        });
        adoptDiskButton.dataset.conflictAction = "occ-adopt-disk";
        actionButtons.push(adoptDiskButton);
        rightGroup.appendChild(adoptDiskButton);
        firstFocusable = adoptDiskButton;
    }

    const toggleMergeButton = createSafeButton(documentObject, ui, {
        label: "Manual merge",
        onClick: () => {
            manualPanel.container.hidden = !manualPanel.container.hidden;
            if (!manualPanel.container.hidden && typeof manualPanel.textarea.focus === "function") {
                manualPanel.textarea.focus();
            }
        },
        size: "sm",
        variant: "subtle",
    });
    toggleMergeButton.dataset.conflictAction = "occ-toggle-merge";
    actionButtons.push(toggleMergeButton);
    rightGroup.appendChild(toggleMergeButton);

    const keepLocalButton = createSafeButton(documentObject, ui, {
        label: model.deletedOnDisk ? "Recreate from local edits" : "Save local on new base",
        onClick: () => void runGuardedAction(callbacks.onKeepLocalOnNewBase),
        size: "sm",
        variant: "primary",
    });
    keepLocalButton.dataset.conflictAction = "occ-keep-local";
    actionButtons.push(keepLocalButton);
    rightGroup.appendChild(keepLocalButton);
    if (firstFocusable === null) {
        firstFocusable = keepLocalButton;
    }

    footer.append(leftGroup, rightGroup);
    root.appendChild(footer);
    hostContainer.replaceChildren(root);

    return { firstFocusable, setBusy, showError };
}

/**
 * Renders the unified multi-device Sync conflict comparison and resolution view inside `hostContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` component kit.
 * @param {HTMLElement} hostContainer Modal body host container.
 * @param {SyncConflictDetail} detail Detailed sync conflict payload from `getSyncConflict`.
 * @param {{
 *   fromOverview: boolean,
 *   onBack: () => void,
 *   onClose: () => void,
 *   onRefreshDetail: () => Promise<void>,
 *   onResolve: (request: { blockResolutions?: Record<string, SyncBlockMergeChoice> | null, mergedContent?: string | null, strategy: SyncConflictResolutionStrategy }) => Promise<void>,
 * }} callbacks Resolution action callbacks.
 * @returns {{ firstFocusable: HTMLElement | null, setBusy: (busy: boolean) => void, showError: (message: string | null) => void }}
 */
export function renderSyncConflictDetail(documentObject, ui, hostContainer, detail, callbacks) {
    const root = documentObject.createElement("div");
    root.className = "conflict-dialog-root";
    root.dataset.conflictView = "sync-detail";
    root.dataset.conflictId = detail.report.conflictId;
    root.dataset.conflictKind = detail.report.kind;

    const descriptor = describeSyncConflictKind(detail.report.kind, detail.report);
    const extraPaths = [];
    if (detail.report.localPath) {
        extraPaths.push({ label: "Local path", value: detail.report.localPath });
    }
    if (detail.report.remotePath) {
        extraPaths.push({ label: "Remote path", value: detail.report.remotePath });
    }

    const explanationText =
        detail.report.detail && detail.report.detail !== descriptor.explanation
            ? `${descriptor.explanation} ${detail.report.detail}`
            : descriptor.explanation;

    root.appendChild(
        buildConflictHeaderStrip(documentObject, ui, {
            badge: descriptor.badge,
            badgeTone: descriptor.tone,
            explanation: explanationText,
            extraPaths,
            relativePath: detail.report.relativePath,
            revisions: [
                { label: "Local revision", value: detail.currentLocalRevision },
                { label: "Remote revision", value: detail.remote.revision },
                { label: "Base revision", value: detail.base.revision },
            ],
        })
    );

    if (detail.localChangedSinceDetection) {
        root.appendChild(
            createSafeBanner(
                documentObject,
                ui,
                "The local file changed on disk since this conflict was detected. Resolution checks the current disk revision.",
                "warn"
            )
        );
    }

    const errorAlert = buildInlineErrorBox(documentObject);
    root.appendChild(errorAlert);

    const canManualMerge = detail.allowedStrategies.includes("apply_manual_merge");
    const allowBlockChoices =
        canManualMerge &&
        detail.isNom &&
        detail.blockDiffs.length > 0 &&
        detail.currentLocalExists &&
        detail.remote.exists;

    /** @type {Record<string, SyncBlockMergeChoice>} */
    const blockChoices = {};
    if (allowBlockChoices) {
        for (const diff of detail.blockDiffs) {
            blockChoices[diff.blockId] = "local";
        }
    }

    if (detail.blockDiffs.length > 0) {
        root.appendChild(
            buildBlockDiffSection(documentObject, ui, {
                allowBlockChoices,
                blockChoices,
                blockDiffs: detail.blockDiffs,
                mode: "sync",
                remoteLabel: "Remote",
            })
        );
    }

    root.appendChild(
        buildSideBySideSection(documentObject, {
            baseSnapshot: detail.base.exists ? detail.base : null,
            localLabel: detail.currentLocalExists ? "Local" : "Local (deleted)",
            localSnapshot: detail.local,
            remoteLabel: detail.remote.exists ? "Remote" : "Remote (deleted)",
            remoteSnapshot: detail.remote,
        })
    );

    /** @type {Array<HTMLButtonElement>} */
    const actionButtons = [];
    let manualPanel = null;

    const setBusy = (busy) => {
        for (const button of actionButtons) {
            button.disabled = busy;
        }
        if (manualPanel !== null) {
            manualPanel.saveButton.disabled = busy;
            manualPanel.textarea.disabled = busy;
        }
    };
    const showError = (message) => {
        if (typeof message === "string" && message.length > 0) {
            errorAlert.textContent = message;
            errorAlert.hidden = false;
        } else {
            errorAlert.textContent = "";
            errorAlert.hidden = true;
        }
    };
    const runGuardedAction = async (action) => {
        showError(null);
        setBusy(true);
        try {
            await action();
        } catch (error) {
            showError(error instanceof Error ? error.message : String(error));
        } finally {
            setBusy(false);
        }
    };

    if (canManualMerge) {
        manualPanel = buildManualMergePanel(
            documentObject,
            ui,
            buildSyncManualMergeSeed(detail),
            "Apply merged content",
            (mergedText) =>
                runGuardedAction(() =>
                    callbacks.onResolve({
                        mergedContent: mergedText,
                        strategy: "apply_manual_merge",
                    })
                )
        );
        manualPanel.container.hidden = true;
        root.appendChild(manualPanel.container);
    }

    const footer = documentObject.createElement("div");
    footer.className = "conflict-dialog-footer";
    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "conflict-footer-group";
    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "conflict-footer-group";

    if (callbacks.fromOverview) {
        const backButton = createSafeButton(documentObject, ui, {
            label: "Back to conflicts",
            onClick: callbacks.onBack,
            size: "sm",
            variant: "subtle",
        });
        actionButtons.push(backButton);
        leftGroup.appendChild(backButton);
    }

    const refreshButton = createSafeButton(documentObject, ui, {
        label: "Refresh disk state",
        onClick: () => void runGuardedAction(callbacks.onRefreshDetail),
        size: "sm",
        variant: "subtle",
    });
    actionButtons.push(refreshButton);
    leftGroup.appendChild(refreshButton);

    const closeButton = createSafeButton(documentObject, ui, {
        label: "Close",
        onClick: callbacks.onClose,
        size: "sm",
        variant: "subtle",
    });
    actionButtons.push(closeButton);
    leftGroup.appendChild(closeButton);

    /** @type {HTMLElement | null} */
    let firstFocusable = null;

    if (allowBlockChoices) {
        const applyBlocksButton = createSafeButton(documentObject, ui, {
            label: "Apply block choices",
            onClick: () =>
                void runGuardedAction(() =>
                    callbacks.onResolve({
                        blockResolutions: { ...blockChoices },
                        strategy: "apply_manual_merge",
                    })
                ),
            size: "sm",
            variant: "primary",
        });
        applyBlocksButton.dataset.conflictAction = "sync-apply-block-choices";
        actionButtons.push(applyBlocksButton);
        rightGroup.appendChild(applyBlocksButton);
        firstFocusable = applyBlocksButton;
    }

    for (const strategy of detail.allowedStrategies) {
        if (strategy === "apply_manual_merge") {
            const toggleButton = createSafeButton(documentObject, ui, {
                label: formatSyncStrategyLabel(strategy, detail),
                onClick: () => {
                    if (manualPanel !== null) {
                        manualPanel.container.hidden = !manualPanel.container.hidden;
                        if (
                            !manualPanel.container.hidden &&
                            typeof manualPanel.textarea.focus === "function"
                        ) {
                            manualPanel.textarea.focus();
                        }
                    }
                },
                size: "sm",
                variant: "subtle",
            });
            toggleButton.dataset.conflictAction = `sync-${strategy}`;
            actionButtons.push(toggleButton);
            rightGroup.appendChild(toggleButton);
            continue;
        }

        const variant =
            strategy === "keep_local"
                ? "primary"
                : strategy === "keep_remote" && !detail.remote.exists
                  ? "danger"
                  : "subtle";
        const strategyButton = createSafeButton(documentObject, ui, {
            label: formatSyncStrategyLabel(strategy, detail),
            onClick: () => void runGuardedAction(() => callbacks.onResolve({ strategy })),
            size: "sm",
            variant,
        });
        strategyButton.dataset.conflictAction = `sync-${strategy}`;
        actionButtons.push(strategyButton);
        rightGroup.appendChild(strategyButton);
        if (firstFocusable === null) {
            firstFocusable = strategyButton;
        }
    }

    if (firstFocusable === null) {
        firstFocusable = closeButton;
    }

    footer.append(leftGroup, rightGroup);
    root.appendChild(footer);
    hostContainer.replaceChildren(root);

    return { firstFocusable, setBusy, showError };
}

/**
 * Builds the top header metadata, explanation banner, path badges, and revision strip.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` kit.
 * @param {{
 *   badge: string,
 *   badgeTone: "danger" | "info" | "warn",
 *   explanation: string,
 *   extraPaths: Array<{ label: string, value: string }>,
 *   relativePath: string,
 *   revisions: Array<{ label: string, value: string | null | undefined }>,
 * }} options Header content.
 * @returns {HTMLDivElement}
 */
function buildConflictHeaderStrip(documentObject, ui, options) {
    const header = documentObject.createElement("div");
    header.className = "conflict-detail-header";

    const titleRow = documentObject.createElement("div");
    titleRow.className = "conflict-detail-title-row";
    const pathNode = documentObject.createElement("span");
    pathNode.className = "conflict-detail-path";
    pathNode.textContent = options.relativePath;
    const badge = createSafeBadge(documentObject, ui, options.badge, options.badgeTone);
    titleRow.append(pathNode, badge);
    header.appendChild(titleRow);

    header.appendChild(createSafeBanner(documentObject, ui, options.explanation, options.badgeTone));

    const chipsRow = documentObject.createElement("div");
    chipsRow.className = "conflict-revision-strip";
    for (const pathItem of options.extraPaths) {
        const chip = documentObject.createElement("span");
        chip.className = "conflict-meta-chip";
        chip.textContent = `${pathItem.label}: ${pathItem.value}`;
        chipsRow.appendChild(chip);
    }
    for (const revisionItem of options.revisions) {
        const chip = documentObject.createElement("span");
        chip.className = "conflict-meta-chip";
        chip.textContent = `${revisionItem.label}: ${formatShortRevision(revisionItem.value)}`;
        if (typeof revisionItem.value === "string" && revisionItem.value.length > 0) {
            chip.title = revisionItem.value;
        }
        chipsRow.appendChild(chip);
    }
    header.appendChild(chipsRow);
    return header;
}

/**
 * Builds the per-block `.nom` comparison section with optional per-block merge choice controls.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` kit.
 * @param {{
 *   allowBlockChoices: boolean,
 *   blockChoices: Record<string, SyncBlockMergeChoice> | null,
 *   blockDiffs: Array<SyncConflictBlockDiff>,
 *   mode: "occ" | "sync",
 *   remoteLabel: string,
 * }} options Block diff section inputs.
 * @returns {HTMLDivElement}
 */
function buildBlockDiffSection(documentObject, ui, options) {
    const section = documentObject.createElement("div");
    section.className = "conflict-section";

    const heading = documentObject.createElement("h4");
    heading.className = "conflict-section-title";
    heading.textContent =
        options.blockDiffs.length === 1
            ? "Affected block (1)"
            : `Affected blocks (${options.blockDiffs.length})`;
    section.appendChild(heading);

    for (const diff of options.blockDiffs) {
        const card = documentObject.createElement("div");
        card.className = "conflict-block-card";
        card.dataset.blockId = diff.blockId;

        const cardHeader = documentObject.createElement("div");
        cardHeader.className = "conflict-block-card-header";
        const idLabel = documentObject.createElement("span");
        idLabel.className = "conflict-block-id";
        idLabel.textContent =
            diff.directive !== null ? `${diff.directive} (${diff.blockId})` : diff.blockId;
        const statusBadge = createSafeBadge(
            documentObject,
            ui,
            describeBlockDiffStatus(diff.status, options.mode),
            "warn"
        );
        cardHeader.append(idLabel, statusBadge);

        if (options.allowBlockChoices && options.blockChoices !== null) {
            cardHeader.appendChild(
                buildPerBlockChoiceGroup(documentObject, diff.blockId, options.blockChoices)
            );
        }
        card.appendChild(cardHeader);

        const columns = documentObject.createElement("div");
        columns.className = "conflict-compare-grid";
        columns.append(
            buildCodeColumn(
                documentObject,
                diff.localModified ? `Local (${diff.localModified})` : "Local",
                diff.localText ??
                    (diff.localDeletedAt
                        ? `[Deleted locally at ${diff.localDeletedAt}]`
                        : "[Absent locally]")
            ),
            buildCodeColumn(
                documentObject,
                diff.remoteModified
                    ? `${options.remoteLabel} (${diff.remoteModified})`
                    : options.remoteLabel,
                diff.remoteText ??
                    (diff.remoteDeletedAt
                        ? `[Deleted remotely at ${diff.remoteDeletedAt}]`
                        : "[Absent remotely]")
            )
        );
        card.appendChild(columns);

        if (diff.baseText !== null) {
            const baseBox = documentObject.createElement("details");
            baseBox.className = "conflict-base-details";
            const summary = documentObject.createElement("summary");
            summary.textContent = "Show common base block";
            const pre = documentObject.createElement("pre");
            pre.className = "conflict-code-box";
            pre.textContent = diff.baseText;
            baseBox.append(summary, pre);
            card.appendChild(baseBox);
        }

        section.appendChild(card);
    }
    return section;
}

/**
 * Builds an accessible segmented choice group (`Local` / `Remote` / `Delete`) for one conflicted block.
 * @param {Document} documentObject DOM document factory.
 * @param {string} blockId Target Top-Level block identifier.
 * @param {Record<string, SyncBlockMergeChoice>} blockChoices Mutable per-block choice map.
 * @returns {HTMLDivElement}
 */
function buildPerBlockChoiceGroup(documentObject, blockId, blockChoices) {
    const group = documentObject.createElement("div");
    group.className = "conflict-block-choice-group";
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", `Resolution choice for block ${blockId}`);

    /** @type {Array<{ choice: SyncBlockMergeChoice, label: string }>} */
    const choices = [
        { choice: "local", label: "Use local" },
        { choice: "remote", label: "Use remote" },
        { choice: "delete", label: "Delete block" },
    ];
    /** @type {Array<HTMLButtonElement>} */
    const buttons = [];

    const syncPressedState = () => {
        const selected = blockChoices[blockId] ?? "local";
        for (const button of buttons) {
            const active = button.dataset.blockChoice === selected;
            button.setAttribute("aria-pressed", String(active));
            button.classList.toggle("is-selected", active);
        }
    };

    for (const entry of choices) {
        const button = documentObject.createElement("button");
        button.type = "button";
        button.className = "btn btn-subtle btn-xs conflict-choice-btn";
        button.dataset.blockChoice = entry.choice;
        button.dataset.blockId = blockId;
        button.textContent = entry.label;
        button.addEventListener("click", () => {
            blockChoices[blockId] = entry.choice;
            syncPressedState();
        });
        buttons.push(button);
        group.appendChild(button);
    }
    syncPressedState();
    return group;
}

/**
 * Builds the side-by-side full document or binary metadata comparison section.
 * @param {Document} documentObject DOM document factory.
 * @param {{
 *   baseSnapshot: SyncConflictSideSnapshot | null,
 *   localLabel: string,
 *   localSnapshot: SyncConflictSideSnapshot,
 *   remoteLabel: string,
 *   remoteSnapshot: SyncConflictSideSnapshot,
 * }} options Side snapshot payloads.
 * @returns {HTMLDivElement}
 */
function buildSideBySideSection(documentObject, options) {
    const section = documentObject.createElement("div");
    section.className = "conflict-section";

    const heading = documentObject.createElement("h4");
    heading.className = "conflict-section-title";
    heading.textContent = "Side-by-side comparison";
    section.appendChild(heading);

    const grid = documentObject.createElement("div");
    grid.className = "conflict-compare-grid";
    grid.append(
        buildCodeColumn(
            documentObject,
            options.localLabel,
            describeSidePreview(options.localSnapshot)
        ),
        buildCodeColumn(
            documentObject,
            options.remoteLabel,
            describeSidePreview(options.remoteSnapshot)
        )
    );
    section.appendChild(grid);

    if (options.baseSnapshot !== null) {
        const baseDetails = documentObject.createElement("details");
        baseDetails.className = "conflict-base-details";
        const summary = documentObject.createElement("summary");
        summary.textContent = "Show common ancestor (base)";
        const pre = documentObject.createElement("pre");
        pre.className = "conflict-code-box";
        pre.textContent = describeSidePreview(options.baseSnapshot);
        baseDetails.append(summary, pre);
        section.appendChild(baseDetails);
    }
    return section;
}

/**
 * Builds one labeled safe-DOM `<pre>` column using `textContent` exclusively.
 * @param {Document} documentObject DOM document factory.
 * @param {string} title Column heading.
 * @param {string} content Verbatim display text.
 * @returns {HTMLDivElement}
 */
function buildCodeColumn(documentObject, title, content) {
    const column = documentObject.createElement("div");
    column.className = "conflict-compare-column";

    const label = documentObject.createElement("div");
    label.className = "conflict-compare-label";
    label.textContent = title;

    const pre = documentObject.createElement("pre");
    pre.className = "conflict-code-box";
    pre.textContent = content;

    column.append(label, pre);
    return column;
}

/**
 * Builds the editable manual merge panel with safe textarea and submit action.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` kit.
 * @param {string} initialValue Initial text content.
 * @param {string} submitLabel Submit button text.
 * @param {(mergedText: string) => void} onSubmit Callback receiving edited merge text.
 * @returns {{ container: HTMLDivElement, saveButton: HTMLButtonElement, textarea: HTMLTextAreaElement }}
 */
function buildManualMergePanel(documentObject, ui, initialValue, submitLabel, onSubmit) {
    const container = documentObject.createElement("div");
    container.className = "conflict-manual-merge-panel";

    const label = documentObject.createElement("label");
    label.className = "conflict-section-title";
    label.textContent = "Manual merge content";

    const textarea =
        typeof ui?.components?.createTextarea === "function"
            ? ui.components.createTextarea(documentObject, {
                  ariaLabel: "Manual merge content",
                  className: "conflict-manual-merge-input",
                  ltrCode: true,
                  mono: true,
                  rows: 10,
                  value: initialValue,
              })
            : createFallbackTextarea(documentObject, initialValue);

    const actions = documentObject.createElement("div");
    actions.className = "conflict-manual-merge-actions";
    const saveButton = createSafeButton(documentObject, ui, {
        label: submitLabel,
        onClick: () => onSubmit(textarea.value),
        size: "sm",
        variant: "primary",
    });
    saveButton.dataset.conflictAction = "submit-manual-merge";
    actions.appendChild(saveButton);

    container.append(label, textarea, actions);
    return { container, saveButton, textarea };
}

/**
 * Builds the inline ARIA alert box shown on validation or OCC failure without dismissing the dialog.
 * @param {Document} documentObject DOM document factory.
 * @returns {HTMLDivElement}
 */
function buildInlineErrorBox(documentObject) {
    const alertBox = documentObject.createElement("div");
    alertBox.className = "conflict-inline-error";
    alertBox.setAttribute("role", "alert");
    alertBox.hidden = true;
    return alertBox;
}

/**
 * Formats one conflict side snapshot into safe plain text.
 * @param {SyncConflictSideSnapshot} side Side snapshot record.
 * @returns {string}
 */
function describeSidePreview(side) {
    if (!side.exists) {
        return "[File does not exist on this side]";
    }
    if (side.isBinary) {
        const sizeLabel = side.byteSize !== null ? `${side.byteSize} bytes` : "unknown size";
        return `[Binary file (${sizeLabel}), revision ${formatShortRevision(side.revision)}]`;
    }
    if (typeof side.text === "string") {
        return side.truncated ? `${side.text}\n\n[Preview truncated]` : side.text;
    }
    return `[Content preview unavailable; revision ${formatShortRevision(side.revision)}]`;
}

/**
 * Creates a safe-DOM badge via `stratomicon-ui` when present or a plain `<span>` fallback.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` kit.
 * @param {string} label Badge text.
 * @param {"danger" | "info" | "warn"} tone Semantic tone.
 * @returns {HTMLElement}
 */
function createSafeBadge(documentObject, ui, label, tone) {
    if (typeof ui?.components?.createBadge === "function") {
        return ui.components.createBadge(documentObject, {
            label,
            tone: tone === "info" ? "neutral" : tone,
        });
    }
    const badge = documentObject.createElement("span");
    badge.className = `pill conflict-badge conflict-badge-${tone}`;
    badge.textContent = label;
    return badge;
}

/**
 * Creates a safe-DOM banner via `stratomicon-ui` when present or a plain `<div>` fallback.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` kit.
 * @param {string} message Banner message.
 * @param {"danger" | "info" | "warn"} tone Semantic tone.
 * @returns {HTMLElement}
 */
function createSafeBanner(documentObject, ui, message, tone) {
    if (typeof ui?.components?.createBanner === "function") {
        return ui.components.createBanner(documentObject, {
            message,
            tone,
        });
    }
    const banner = documentObject.createElement("div");
    banner.className = `conflict-banner conflict-banner-${tone}`;
    banner.setAttribute("role", "status");
    banner.textContent = message;
    return banner;
}

/**
 * Creates a safe-DOM button via `stratomicon-ui` when present or a standard `<button>` fallback.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` kit.
 * @param {{ label: string, onClick: () => void, size?: "md" | "sm", variant?: "danger" | "primary" | "subtle" }} spec Button spec.
 * @returns {HTMLButtonElement}
 */
function createSafeButton(documentObject, ui, spec) {
    if (typeof ui?.components?.createButton === "function") {
        const uiVariant =
            spec.variant === "primary"
                ? "primary"
                : spec.variant === "danger"
                  ? "danger"
                  : "default";
        const uiSize = spec.size === "md" ? "md" : "xs";
        return ui.components.createButton(documentObject, {
            label: spec.label,
            onClick: spec.onClick,
            size: uiSize,
            variant: uiVariant,
        });
    }
    const button = documentObject.createElement("button");
    button.type = "button";
    const variantClass =
        spec.variant === "primary"
            ? "btn-primary"
            : spec.variant === "danger"
              ? "btn-danger"
              : "btn-subtle";
    button.className = `btn ${variantClass} btn-xs`;
    button.textContent = spec.label;
    button.addEventListener("click", spec.onClick);
    return button;
}

/**
 * Creates a safe-DOM empty state via `stratomicon-ui` when present or a plain `<div>` fallback.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Optional `stratomicon-ui` kit.
 * @param {string} title Heading text.
 * @param {string} description Explanation text.
 * @returns {HTMLElement}
 */
function createSafeEmptyState(documentObject, ui, title, description) {
    if (typeof ui?.components?.createEmptyState === "function") {
        return ui.components.createEmptyState(documentObject, {
            description,
            title,
        });
    }
    const empty = documentObject.createElement("div");
    empty.className = "conflict-empty-state";
    const heading = documentObject.createElement("strong");
    heading.textContent = title;
    const text = documentObject.createElement("p");
    text.textContent = description;
    empty.append(heading, text);
    return empty;
}

/**
 * Builds a fallback monospace `<textarea>` when `context.ui.components.createTextarea` is absent.
 * @param {Document} documentObject DOM document factory.
 * @param {string} initialValue Initial value.
 * @returns {HTMLTextAreaElement}
 */
function createFallbackTextarea(documentObject, initialValue) {
    const textarea = documentObject.createElement("textarea");
    textarea.className = "conflict-manual-merge-input";
    textarea.rows = 10;
    textarea.value = initialValue;
    textarea.setAttribute("aria-label", "Manual merge content");
    return textarea;
}
