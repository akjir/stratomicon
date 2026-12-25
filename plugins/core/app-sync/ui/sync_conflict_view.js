// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM builders for the `app-sync` Conflict Center overview, detailed multi-device
 * sync conflict comparison dialogs, per-block `.nom` merge controls, and manual merge panel.
 * Uses `context.ui.components` and `textContent` exclusively (zero HTML sinks).
 */

import {
    buildSyncManualMergeSeed,
    describeBlockDiffStatus,
    describeSyncConflictKind,
    formatShortRevision,
    formatSyncStrategyLabel,
} from "./sync_conflict_model.js";

/**
 * @typedef {import("./sync_conflict_model.js").SyncConflictListItem} SyncConflictListItem
 */

/**
 * Renders the Sync Conflict Center overview list inside `hostContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Shared `stratomicon-ui` component kit.
 * @param {HTMLElement} hostContainer Modal body host container.
 * @param {Array<SyncConflictListItem>} items Unresolved sync conflict list items.
 * @param {{ onClose: () => void, onInspectItem: (item: SyncConflictListItem) => void, onRefresh: () => void }} callbacks Action callbacks.
 * @returns {{ firstFocusable: HTMLElement | null }}
 */
export function renderSyncConflictOverview(documentObject, ui, hostContainer, items, callbacks) {
    const root = documentObject.createElement("div");
    root.className = "sync-conflict-dialog-root";
    root.dataset.conflictView = "overview";

    const intro = documentObject.createElement("p");
    intro.className = "sync-conflict-intro";
    intro.textContent =
        "Review unresolved multi-device synchronization conflicts below. Choose a conflict to inspect changes and resolve it safely.";
    root.appendChild(intro);

    /** @type {HTMLElement | null} */
    let firstFocusable = null;

    if (items.length === 0) {
        root.appendChild(
            createSafeEmptyState(
                documentObject,
                ui,
                "No unresolved sync conflicts",
                "All synchronized files are currently consistent."
            )
        );
    } else {
        const list = documentObject.createElement("div");
        list.className = "sync-conflict-overview-list";
        list.setAttribute("role", "list");
        list.setAttribute("aria-label", "Unresolved sync conflicts");

        for (const item of items) {
            const row = documentObject.createElement("div");
            row.className = "sync-conflict-overview-row";
            row.setAttribute("role", "listitem");
            row.dataset.conflictId = item.conflictId;

            const metaColumn = documentObject.createElement("div");
            metaColumn.className = "sync-conflict-overview-meta";

            const headerRow = documentObject.createElement("div");
            headerRow.className = "sync-conflict-overview-header";

            const pathNode = documentObject.createElement("span");
            pathNode.className = "sync-conflict-overview-path";
            pathNode.textContent = item.relativePath;

            const kindBadge = createSafeBadge(documentObject, ui, item.kindBadge, item.kindTone);
            headerRow.append(pathNode, kindBadge);

            if (item.detectedAt !== null) {
                const timestampNode = documentObject.createElement("span");
                timestampNode.className = "sync-conflict-overview-time";
                timestampNode.textContent = item.detectedAt;
                headerRow.appendChild(timestampNode);
            }

            const detailNode = documentObject.createElement("div");
            detailNode.className = "sync-conflict-overview-detail";
            detailNode.textContent = item.detail;

            metaColumn.append(headerRow, detailNode);

            const inspectButton = createSafeButton(documentObject, ui, {
                label: "Inspect and resolve",
                onClick: () => callbacks.onInspectItem(item),
                size: "sm",
                variant: "primary",
            });
            inspectButton.dataset.conflictInspect = item.conflictId;
            if (firstFocusable === null) {
                firstFocusable = inspectButton;
            }

            row.append(metaColumn, inspectButton);
            list.appendChild(row);
        }
        root.appendChild(list);
    }

    const footer = documentObject.createElement("div");
    footer.className = "sync-conflict-footer";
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
 * Renders the multi-device Sync conflict comparison and resolution view inside `hostContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Shared `stratomicon-ui` component kit.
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
    root.className = "sync-conflict-dialog-root";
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

    const errorAlert = documentObject.createElement("div");
    errorAlert.className = "sync-conflict-inline-error";
    errorAlert.setAttribute("role", "alert");
    errorAlert.hidden = true;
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
    footer.className = "sync-conflict-footer";
    const leftGroup = documentObject.createElement("div");
    leftGroup.className = "sync-conflict-footer-group";
    const rightGroup = documentObject.createElement("div");
    rightGroup.className = "sync-conflict-footer-group";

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

function buildBlockDiffSection(documentObject, ui, options) {
    const section = documentObject.createElement("div");
    section.className = "sync-conflict-section";

    const heading = documentObject.createElement("h4");
    heading.className = "sync-conflict-section-title";
    heading.textContent =
        options.blockDiffs.length === 1
            ? "Affected block (1)"
            : `Affected blocks (${options.blockDiffs.length})`;
    section.appendChild(heading);

    for (const diff of options.blockDiffs) {
        const card = documentObject.createElement("div");
        card.className = "sync-conflict-block-card";
        card.dataset.blockId = diff.blockId;

        const cardHeader = documentObject.createElement("div");
        cardHeader.className = "sync-conflict-block-header";
        const idLabel = documentObject.createElement("span");
        idLabel.className = "sync-conflict-block-id";
        idLabel.textContent =
            diff.directive !== null ? `${diff.directive} (${diff.blockId})` : diff.blockId;
        const statusBadge = createSafeBadge(
            documentObject,
            ui,
            describeBlockDiffStatus(diff.status),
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
        columns.className = "sync-conflict-compare-grid";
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
                diff.remoteModified ? `Remote (${diff.remoteModified})` : "Remote",
                diff.remoteText ??
                    (diff.remoteDeletedAt
                        ? `[Deleted remotely at ${diff.remoteDeletedAt}]`
                        : "[Absent remotely]")
            )
        );
        card.appendChild(columns);

        if (diff.baseText !== null) {
            const baseBox = documentObject.createElement("details");
            baseBox.className = "sync-conflict-base-details";
            const summary = documentObject.createElement("summary");
            summary.textContent = "Show common base block";
            const pre = documentObject.createElement("pre");
            pre.className = "sync-conflict-code-box";
            pre.textContent = diff.baseText;
            baseBox.append(summary, pre);
            card.appendChild(baseBox);
        }

        section.appendChild(card);
    }
    return section;
}

function buildCodeColumn(documentObject, title, content) {
    const column = documentObject.createElement("div");
    column.className = "sync-conflict-compare-column";

    const label = documentObject.createElement("div");
    label.className = "sync-conflict-compare-label";
    label.textContent = title;

    const pre = documentObject.createElement("pre");
    pre.className = "sync-conflict-code-box";
    pre.textContent = content;

    column.append(label, pre);
    return column;
}

function buildConflictHeaderStrip(documentObject, ui, options) {
    const header = documentObject.createElement("div");
    header.className = "sync-conflict-header";

    const titleRow = documentObject.createElement("div");
    titleRow.className = "sync-conflict-title-row";
    const pathNode = documentObject.createElement("span");
    pathNode.className = "sync-conflict-path";
    pathNode.textContent = options.relativePath;
    const badge = createSafeBadge(documentObject, ui, options.badge, options.badgeTone);
    titleRow.append(pathNode, badge);
    header.appendChild(titleRow);

    header.appendChild(createSafeBanner(documentObject, ui, options.explanation, options.badgeTone));

    const chipsRow = documentObject.createElement("div");
    chipsRow.className = "sync-conflict-revision-strip";
    for (const pathItem of options.extraPaths) {
        const chip = documentObject.createElement("span");
        chip.className = "sync-conflict-meta-chip";
        chip.textContent = `${pathItem.label}: ${pathItem.value}`;
        chipsRow.appendChild(chip);
    }
    for (const revisionItem of options.revisions) {
        const chip = documentObject.createElement("span");
        chip.className = "sync-conflict-meta-chip";
        chip.textContent = `${revisionItem.label}: ${formatShortRevision(revisionItem.value)}`;
        if (typeof revisionItem.value === "string" && revisionItem.value.length > 0) {
            chip.title = revisionItem.value;
        }
        chipsRow.appendChild(chip);
    }
    header.appendChild(chipsRow);
    return header;
}

function buildManualMergePanel(documentObject, ui, initialValue, submitLabel, onSubmit) {
    const container = documentObject.createElement("div");
    container.className = "sync-conflict-manual-merge";

    const label = documentObject.createElement("label");
    label.className = "sync-conflict-section-title";
    label.textContent = "Manual merge content";

    const textarea =
        typeof ui?.components?.createTextarea === "function"
            ? ui.components.createTextarea(documentObject, {
                  ariaLabel: "Manual merge content",
                  className: "sync-conflict-manual-input",
                  ltrCode: true,
                  mono: true,
                  rows: 10,
                  value: initialValue,
              })
            : createFallbackTextarea(documentObject, initialValue);
    textarea.dataset.nomPlainInput = "true";

    const actions = documentObject.createElement("div");
    actions.className = "sync-conflict-manual-actions";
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

function buildPerBlockChoiceGroup(documentObject, blockId, blockChoices) {
    const group = documentObject.createElement("div");
    group.className = "sync-conflict-choice-group";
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
        button.className = "btn btn-subtle btn-xs sync-conflict-choice-btn";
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

function buildSideBySideSection(documentObject, options) {
    const section = documentObject.createElement("div");
    section.className = "sync-conflict-section";

    const heading = documentObject.createElement("h4");
    heading.className = "sync-conflict-section-title";
    heading.textContent = "Side-by-side comparison";
    section.appendChild(heading);

    const grid = documentObject.createElement("div");
    grid.className = "sync-conflict-compare-grid";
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
        baseDetails.className = "sync-conflict-base-details";
        const summary = documentObject.createElement("summary");
        summary.textContent = "Show common ancestor (base)";
        const pre = documentObject.createElement("pre");
        pre.className = "sync-conflict-code-box";
        pre.textContent = describeSidePreview(options.baseSnapshot);
        baseDetails.append(summary, pre);
        section.appendChild(baseDetails);
    }
    return section;
}

function createFallbackTextarea(documentObject, initialValue) {
    const textarea = documentObject.createElement("textarea");
    textarea.className = "sync-conflict-manual-input";
    textarea.rows = 10;
    textarea.value = initialValue;
    textarea.setAttribute("aria-label", "Manual merge content");
    return textarea;
}

function createSafeBadge(documentObject, ui, label, tone) {
    if (typeof ui?.components?.createBadge === "function") {
        return ui.components.createBadge(documentObject, {
            label,
            tone: tone === "info" ? "neutral" : tone,
        });
    }
    const badge = documentObject.createElement("span");
    badge.className = `pill sync-conflict-badge sync-conflict-badge-${tone}`;
    badge.textContent = label;
    return badge;
}

function createSafeBanner(documentObject, ui, message, tone) {
    if (typeof ui?.components?.createBanner === "function") {
        return ui.components.createBanner(documentObject, { message, tone });
    }
    const banner = documentObject.createElement("div");
    banner.className = `sync-conflict-banner sync-conflict-banner-${tone}`;
    banner.setAttribute("role", "status");
    banner.textContent = message;
    return banner;
}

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

function createSafeEmptyState(documentObject, ui, title, description) {
    if (typeof ui?.components?.createEmptyState === "function") {
        return ui.components.createEmptyState(documentObject, { description, title });
    }
    const empty = documentObject.createElement("div");
    empty.className = "sync-conflict-empty";
    const heading = documentObject.createElement("strong");
    heading.textContent = title;
    const text = documentObject.createElement("p");
    text.textContent = description;
    empty.append(heading, text);
    return empty;
}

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
