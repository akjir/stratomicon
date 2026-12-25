// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Safe-DOM builders for `app-docs` Editor OCC conflict comparison dialogs and sidebar OCC
 * indicator using `stratomicon-ui` primitives and `textContent` exclusively.
 */

import { describeOccBlockDiffStatus, formatShortRevision } from "./conflict_model.js";

/**
 * @typedef {import("./conflict_model.js").OccConflictComparisonModel} OccConflictComparisonModel
 * @typedef {import("./conflict_model.js").OccConflictListItem} OccConflictListItem
 */

/**
 * Synchronizes indicator visibility and Sentence-case count text on a sidebar conflict button.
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
 * Renders the Editor OCC conflicts overview list inside `hostContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Shared `stratomicon-ui` component kit.
 * @param {HTMLElement} hostContainer Modal body host container.
 * @param {Array<OccConflictListItem>} items Open editor OCC conflict items.
 * @param {{ onClose: () => void, onInspectItem: (item: OccConflictListItem) => void, onOpenSyncConflicts?: () => void, syncConflictCount?: number }} callbacks Action callbacks.
 * @returns {{ firstFocusable: HTMLElement | null }}
 */
export function renderOccConflictOverview(documentObject, ui, hostContainer, items, callbacks) {
    const root = documentObject.createElement("div");
    root.className = "conflict-dialog-root";
    root.dataset.conflictView = "overview";

    const intro = documentObject.createElement("p");
    intro.className = "conflict-dialog-intro";
    intro.textContent =
        "Review unresolved editor conflicts below. Choose a document to compare local edits against disk.";
    root.appendChild(intro);

    /** @type {HTMLElement | null} */
    let firstFocusable = null;

    if (items.length === 0) {
        root.appendChild(
            createSafeEmptyState(
                documentObject,
                ui,
                "No unresolved editor conflicts",
                "All open documents match their latest saved disk revisions."
            )
        );
    } else {
        const list = documentObject.createElement("div");
        list.className = "conflict-overview-list";
        list.setAttribute("role", "list");
        list.setAttribute("aria-label", "Unresolved editor conflicts");

        for (const item of items) {
            const row = documentObject.createElement("div");
            row.className = "conflict-overview-row";
            row.setAttribute("role", "listitem");
            row.dataset.conflictMode = "occ";

            const metaColumn = documentObject.createElement("div");
            metaColumn.className = "conflict-overview-meta";

            const headerRow = documentObject.createElement("div");
            headerRow.className = "conflict-overview-header";

            const pathNode = documentObject.createElement("span");
            pathNode.className = "conflict-overview-path";
            pathNode.textContent = item.relativePath;

            const kindBadge = createSafeBadge(documentObject, ui, item.kindBadge, item.kindTone);
            headerRow.append(pathNode, kindBadge);

            const detailNode = documentObject.createElement("div");
            detailNode.className = "conflict-overview-detail";
            detailNode.textContent = item.detail;

            metaColumn.append(headerRow, detailNode);

            const inspectButton = createSafeButton(documentObject, ui, {
                label: "Inspect and resolve",
                onClick: () => callbacks.onInspectItem(item),
                size: "sm",
                variant: "primary",
            });
            inspectButton.dataset.conflictInspect = item.paneId;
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
    if ((callbacks.syncConflictCount ?? 0) > 0 && typeof callbacks.onOpenSyncConflicts === "function") {
        const syncButton = createSafeButton(documentObject, ui, {
            label: "Open sync conflicts",
            onClick: callbacks.onOpenSyncConflicts,
            size: "sm",
            variant: "primary",
        });
        footer.appendChild(syncButton);
        if (firstFocusable === null) {
            firstFocusable = syncButton;
        }
    }
    const closeButton = createSafeButton(documentObject, ui, {
        label: "Close",
        onClick: callbacks.onClose,
        size: "sm",
        variant: "subtle",
    });
    if (firstFocusable === null) {
        firstFocusable = closeButton;
    }
    footer.appendChild(closeButton);
    root.appendChild(footer);

    hostContainer.replaceChildren(root);
    return { firstFocusable };
}

/**
 * Renders the Editor OCC conflict comparison and resolution view inside `hostContainer`.
 * @param {Document} documentObject DOM document factory.
 * @param {StratomiconUiApi | null | undefined} ui Shared `stratomicon-ui` component kit.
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

    const header = documentObject.createElement("div");
    header.className = "conflict-detail-header";
    const titleRow = documentObject.createElement("div");
    titleRow.className = "conflict-detail-title-row";
    const pathNode = documentObject.createElement("span");
    pathNode.className = "conflict-detail-path";
    pathNode.textContent = model.relativePath;
    titleRow.append(
        pathNode,
        createSafeBadge(
            documentObject,
            ui,
            model.deletedOnDisk ? "Editor delete conflict" : "Editor OCC conflict",
            "warn"
        )
    );
    header.append(
        titleRow,
        createSafeBanner(
            documentObject,
            ui,
            model.deletedOnDisk
                ? "This file was deleted on disk while you had unsaved editor changes. Unsaved edits are preserved."
                : "This file was modified outside the editor since your last save. Compare both versions below.",
            "warn"
        )
    );

    const chipsRow = documentObject.createElement("div");
    chipsRow.className = "conflict-revision-strip";
    for (const item of [
        { label: "Expected revision", value: model.expectedRevision },
        {
            label: "Current disk revision",
            value: model.deletedOnDisk ? null : model.currentDiskRevision,
        },
    ]) {
        const chip = documentObject.createElement("span");
        chip.className = "conflict-meta-chip";
        chip.textContent = `${item.label}: ${formatShortRevision(item.value)}`;
        if (typeof item.value === "string" && item.value.length > 0) {
            chip.title = item.value;
        }
        chipsRow.appendChild(chip);
    }
    header.appendChild(chipsRow);
    root.appendChild(header);

    const errorAlert = documentObject.createElement("div");
    errorAlert.className = "conflict-inline-error";
    errorAlert.setAttribute("role", "alert");
    errorAlert.hidden = true;
    root.appendChild(errorAlert);

    if (model.blockDiffs.length > 0) {
        root.appendChild(buildBlockDiffSection(documentObject, ui, model.blockDiffs));
    }

    root.appendChild(
        buildSideBySideSection(documentObject, {
            diskExists: !model.deletedOnDisk,
            diskText: model.diskText,
            localText: model.localText,
        })
    );

    /** @type {Array<HTMLButtonElement>} */
    const actionButtons = [];
    const manualPanel = buildManualMergePanel(
        documentObject,
        ui,
        model.localText ?? model.diskText ?? "",
        "Save merged result",
        (mergedText) => runGuardedAction(() => callbacks.onManualMergeSave(mergedText))
    );
    manualPanel.container.hidden = true;
    root.appendChild(manualPanel.container);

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

function buildBlockDiffSection(documentObject, ui, blockDiffs) {
    const section = documentObject.createElement("div");
    section.className = "conflict-section";

    const heading = documentObject.createElement("h4");
    heading.className = "conflict-section-title";
    heading.textContent =
        blockDiffs.length === 1 ? "Affected block (1)" : `Affected blocks (${blockDiffs.length})`;
    section.appendChild(heading);

    for (const diff of blockDiffs) {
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
            describeOccBlockDiffStatus(diff.status),
            "warn"
        );
        cardHeader.append(idLabel, statusBadge);
        card.appendChild(cardHeader);

        const columns = documentObject.createElement("div");
        columns.className = "conflict-compare-grid";
        columns.append(
            buildCodeColumn(
                documentObject,
                diff.localModified ? `Local (${diff.localModified})` : "Local",
                diff.localText ?? "[Absent locally]"
            ),
            buildCodeColumn(
                documentObject,
                diff.remoteModified ? `Current on disk (${diff.remoteModified})` : "Current on disk",
                diff.remoteText ?? "[Absent on disk]"
            )
        );
        card.appendChild(columns);
        section.appendChild(card);
    }
    return section;
}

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
    textarea.dataset.nomPlainInput = "true";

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
            "Local unsaved edits",
            options.localText ?? "[No local text available]"
        ),
        buildCodeColumn(
            documentObject,
            options.diskExists ? "Current on disk" : "Disk (deleted)",
            options.diskExists
                ? (options.diskText ?? "[Content preview unavailable]")
                : "[File does not exist on disk]"
        )
    );
    section.appendChild(grid);
    return section;
}

function createFallbackTextarea(documentObject, initialValue) {
    const textarea = documentObject.createElement("textarea");
    textarea.className = "conflict-manual-merge-input";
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
    badge.className = `pill conflict-badge conflict-badge-${tone}`;
    badge.textContent = label;
    return badge;
}

function createSafeBanner(documentObject, ui, message, tone) {
    if (typeof ui?.components?.createBanner === "function") {
        return ui.components.createBanner(documentObject, { message, tone });
    }
    const banner = documentObject.createElement("div");
    banner.className = `conflict-banner conflict-banner-${tone}`;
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
    empty.className = "conflict-empty-state";
    const heading = documentObject.createElement("strong");
    heading.textContent = title;
    const text = documentObject.createElement("p");
    text.textContent = description;
    empty.append(heading, text);
    return empty;
}
