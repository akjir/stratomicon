// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Registers canonical `app-docs:*` contextual actions into the central Shell Action Registry so
 * context menus, future radial pie layouts, and visual menu configurators share stable IDs.
 */

import { parentFolderPath } from "./workspace_model.js";

/**
 * @typedef {import("./workspace_types.js").AppBaseContextMenuActions} AppBaseContextMenuActions
 * @typedef {import("./workspace_types.js").AppBaseRuntime} AppBaseRuntime
 */

/**
 * Registers reusable `app-docs` contextual actions with `shell.registerAction`.
 * @param {AppBaseRuntime} runtime Shared workspace runtime.
 * @param {AppBaseContextMenuActions} contextMenuActions Context menu action callbacks.
 * @param {Array<() => void>} disposers Disposer bucket.
 */
export function registerAppDocsContextActions(runtime, contextMenuActions, disposers) {
    const { shell, state } = runtime;
    if (typeof shell?.registerAction !== "function") {
        return;
    }

    const resolvePaneId = (actionContext) => {
        const ownerPaneId = actionContext?.ownerData?.paneId;
        if (typeof ownerPaneId === "string" && ownerPaneId.length > 0) {
            return ownerPaneId;
        }
        const windowId = actionContext?.data?.windowId;
        if (typeof windowId === "string" && windowId.length > 0) {
            return windowId;
        }
        return runtime.getFocusedPane?.()?.paneId ?? "";
    };

    const resolveEntityId = (actionContext) => {
        const candidate = actionContext?.data?.entityId;
        return typeof candidate === "string" && candidate.length > 0 ? candidate : null;
    };

    const resolveRelativePath = (actionContext) => {
        const candidate = actionContext?.data?.relativePath;
        if (typeof candidate === "string" && candidate.length > 0) {
            return candidate;
        }
        const entityId = resolveEntityId(actionContext);
        return entityId ? (state.entityLookup?.get(entityId)?.relativePath ?? null) : null;
    };

    const resolveFolderPath = (actionContext) => {
        const candidate = actionContext?.data?.folderPath;
        if (typeof candidate === "string") {
            return candidate;
        }
        const relativePath = resolveRelativePath(actionContext);
        return relativePath ? parentFolderPath(relativePath) : "";
    };

    const isAppDocsOwnedOrGlobal = (actionContext) =>
        !actionContext?.ownerPluginId || actionContext.ownerPluginId === "app-docs";

    const resolveBlockIndex = (actionContext) => {
        const candidate = actionContext?.data?.blockIndex;
        return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0
            ? candidate
            : -1;
    };

    /** @type {Array<ShellActionSpec>} */
    const specs = [
        {
            category: "Documents",
            contexts: ["nom-entity"],
            icon: "file-text",
            id: "app-docs:entity-open",
            menuGroup: "open",
            menuOrder: 10,
            run: (ctx) => {
                const entityId = resolveEntityId(ctx);
                if (entityId) {
                    contextMenuActions.openEntity(entityId, resolvePaneId(ctx));
                }
            },
            shortLabel: "Open",
            title: "Open",
            when: (ctx) => isAppDocsOwnedOrGlobal(ctx) && resolveEntityId(ctx) !== null,
        },
        {
            category: "Documents",
            contexts: ["nom-entity"],
            icon: "external-link",
            id: "app-docs:entity-open-new-window",
            menuGroup: "open",
            menuOrder: 20,
            run: (ctx) => {
                const entityId = resolveEntityId(ctx);
                if (entityId) {
                    contextMenuActions.openEntityInNewWindow(entityId, "auto", resolvePaneId(ctx));
                }
            },
            shortLabel: "New window",
            title: "Open in new window",
            when: (ctx) => isAppDocsOwnedOrGlobal(ctx) && resolveEntityId(ctx) !== null,
        },
        {
            category: "Documents",
            contexts: ["nom-entity"],
            icon: "external-link",
            id: "app-docs:entity-open-right",
            menuGroup: "open",
            menuOrder: 30,
            run: (ctx) => {
                const entityId = resolveEntityId(ctx);
                if (entityId) {
                    contextMenuActions.openEntityInNewWindow(entityId, "right", resolvePaneId(ctx));
                }
            },
            shortLabel: "Open right",
            title: "Open to the right",
            when: (ctx) => isAppDocsOwnedOrGlobal(ctx) && resolveEntityId(ctx) !== null,
        },
        {
            category: "Documents",
            contexts: ["nom-entity"],
            icon: "edit",
            id: "app-docs:entity-rename",
            menuGroup: "edit",
            menuOrder: 10,
            run: (ctx) => {
                const relativePath = resolveRelativePath(ctx);
                if (relativePath) {
                    contextMenuActions.startInlineFileRename(relativePath, resolvePaneId(ctx));
                }
            },
            shortLabel: "Rename",
            title: "Rename",
            when: (ctx) => isAppDocsOwnedOrGlobal(ctx) && resolveRelativePath(ctx) !== null,
        },
        {
            category: "Documents",
            contexts: ["nom-entity"],
            icon: "link",
            id: "app-docs:entity-copy-interlink",
            menuGroup: "clipboard",
            menuOrder: 40,
            run: (ctx) => {
                const entityId = resolveEntityId(ctx);
                if (entityId) {
                    contextMenuActions.copyInterlink(`[[${entityId}]]`);
                }
            },
            shortLabel: "Copy link",
            title: "Copy interlink",
            when: (ctx) => isAppDocsOwnedOrGlobal(ctx) && resolveEntityId(ctx) !== null,
        },
        {
            category: "Documents",
            contexts: ["nom-entity"],
            icon: "template",
            id: "app-docs:entity-save-as-template",
            menuGroup: "create",
            menuOrder: 20,
            run: (ctx) => {
                const entityId = resolveEntityId(ctx);
                if (entityId) {
                    contextMenuActions.saveAsTemplate?.(entityId, resolvePaneId(ctx));
                }
            },
            shortLabel: "Save template",
            title: "Save as template...",
            when: (ctx) =>
                isAppDocsOwnedOrGlobal(ctx) &&
                resolveEntityId(ctx) !== null &&
                !ctx?.data?.isTemplate,
        },
        {
            category: "Documents",
            contexts: ["nom-entity"],
            danger: true,
            icon: "trash",
            id: "app-docs:entity-delete",
            menuGroup: "danger",
            menuOrder: 10,
            run: (ctx) => {
                const entityId = resolveEntityId(ctx);
                if (entityId) {
                    contextMenuActions.deleteEntity(entityId);
                }
            },
            shortLabel: "Delete",
            title: "Delete",
            when: (ctx) => isAppDocsOwnedOrGlobal(ctx) && resolveEntityId(ctx) !== null,
        },
        {
            category: "Blocks",
            contexts: ["nom-block"],
            icon: "edit",
            id: "app-docs:block-edit",
            menuGroup: "edit",
            menuOrder: 10,
            run: (ctx) => {
                const blockId = ctx?.data?.blockId;
                if (typeof blockId === "string" && blockId.length > 0) {
                    contextMenuActions.startInlineBlock(blockId, resolvePaneId(ctx));
                }
            },
            shortLabel: "Edit block",
            title: "Edit block",
            when: (ctx) => Boolean(ctx?.data?.editMode) && typeof ctx?.data?.blockId === "string",
        },
        {
            category: "Blocks",
            contexts: ["nom-block"],
            icon: "link",
            id: "app-docs:block-copy-link",
            menuGroup: "clipboard",
            menuOrder: 10,
            run: (ctx) => {
                const entityId = resolveEntityId(ctx);
                const blockId = ctx?.data?.blockId;
                if (entityId && typeof blockId === "string" && blockId.length > 0) {
                    contextMenuActions.copyInterlink(`[[${entityId}:${blockId}]]`);
                }
            },
            shortLabel: "Block link",
            title: "Copy block link",
            when: (ctx) => resolveEntityId(ctx) !== null && typeof ctx?.data?.blockId === "string",
        },
        {
            category: "Blocks",
            contexts: ["nom-block"],
            icon: "copy",
            id: "app-docs:block-cut",
            menuGroup: "clipboard",
            menuOrder: 20,
            run: (ctx) => {
                const blockIndex = resolveBlockIndex(ctx);
                if (blockIndex >= 0) {
                    contextMenuActions.cutBlock?.(blockIndex, resolvePaneId(ctx));
                }
            },
            shortLabel: "Cut block",
            shortcut: "Ctrl+X",
            title: "Cut block",
            when: (ctx) => Boolean(ctx?.data?.editMode) && resolveBlockIndex(ctx) >= 0,
        },
        {
            category: "Blocks",
            contexts: ["nom-block"],
            icon: "copy",
            id: "app-docs:block-copy",
            menuGroup: "clipboard",
            menuOrder: 30,
            run: (ctx) => {
                const blockIndex = resolveBlockIndex(ctx);
                if (blockIndex >= 0) {
                    contextMenuActions.copyBlock?.(blockIndex, resolvePaneId(ctx));
                }
            },
            shortLabel: "Copy block",
            shortcut: "Ctrl+C",
            title: "Copy block",
            when: (ctx) => resolveBlockIndex(ctx) >= 0,
        },
        {
            category: "Blocks",
            contexts: ["nom-block"],
            icon: "arrow-up",
            id: "app-docs:block-move-up",
            menuGroup: "edit",
            menuOrder: 20,
            run: (ctx) => {
                const blockIndex = resolveBlockIndex(ctx);
                if (blockIndex > 0) {
                    contextMenuActions.moveBlock(blockIndex, -1, resolvePaneId(ctx));
                }
            },
            shortLabel: "Move up",
            title: "Move up",
            when: (ctx) => Boolean(ctx?.data?.editMode) && resolveBlockIndex(ctx) > 0,
        },
        {
            category: "Blocks",
            contexts: ["nom-block"],
            icon: "arrow-down",
            id: "app-docs:block-move-down",
            isDisabled: (ctx) => {
                const count = ctx?.data?.blockCount;
                return typeof count === "number" && resolveBlockIndex(ctx) >= count - 1;
            },
            menuGroup: "edit",
            menuOrder: 30,
            run: (ctx) => {
                const blockIndex = resolveBlockIndex(ctx);
                if (blockIndex >= 0) {
                    contextMenuActions.moveBlock(blockIndex, 1, resolvePaneId(ctx));
                }
            },
            shortLabel: "Move down",
            title: "Move down",
            when: (ctx) => Boolean(ctx?.data?.editMode) && resolveBlockIndex(ctx) >= 0,
        },
        {
            category: "Blocks",
            contexts: ["nom-block"],
            danger: true,
            icon: "trash",
            id: "app-docs:block-remove",
            menuGroup: "danger",
            menuOrder: 10,
            run: (ctx) => {
                const blockIndex = resolveBlockIndex(ctx);
                if (blockIndex >= 0) {
                    contextMenuActions.removeBlock(blockIndex, resolvePaneId(ctx));
                }
            },
            shortLabel: "Remove",
            title: "Remove block",
            when: (ctx) => Boolean(ctx?.data?.editMode) && resolveBlockIndex(ctx) >= 0,
        },
        {
            category: "Files",
            contexts: ["vault-file"],
            icon: "file-text",
            id: "app-docs:vault-file-open",
            menuGroup: "open",
            menuOrder: 10,
            run: (ctx) => {
                const relativePath = resolveRelativePath(ctx);
                if (relativePath) {
                    contextMenuActions.openVaultFile(relativePath, resolvePaneId(ctx));
                }
            },
            shortLabel: "Open",
            title: "Open",
            when: (ctx) => resolveRelativePath(ctx) !== null,
        },
        {
            category: "Files",
            contexts: ["vault-file"],
            icon: "external-link",
            id: "app-docs:vault-file-open-new-window",
            menuGroup: "open",
            menuOrder: 20,
            run: (ctx) => {
                const relativePath = resolveRelativePath(ctx);
                if (relativePath) {
                    contextMenuActions.openVaultFileInNewWindow(
                        relativePath,
                        "auto",
                        resolvePaneId(ctx)
                    );
                }
            },
            shortLabel: "New window",
            title: "Open in new window",
            when: (ctx) => resolveRelativePath(ctx) !== null,
        },
        {
            category: "Files",
            contexts: ["vault-file"],
            danger: true,
            icon: "trash",
            id: "app-docs:vault-file-delete",
            menuGroup: "danger",
            menuOrder: 10,
            run: (ctx) => {
                const relativePath = resolveRelativePath(ctx);
                if (relativePath) {
                    contextMenuActions.deleteVaultFile?.(relativePath, resolvePaneId(ctx));
                }
            },
            shortLabel: "Delete",
            title: "Delete",
            when: (ctx) => resolveRelativePath(ctx) !== null,
        },
        {
            category: "Files",
            contexts: ["vault-folder", "workspace-surface"],
            icon: "plus",
            id: "app-docs:new-empty-file",
            menuGroup: "create",
            menuOrder: 10,
            run: (ctx) => {
                contextMenuActions.createEmptyFile(resolveFolderPath(ctx), resolvePaneId(ctx));
            },
            shortLabel: "New file",
            title: "New empty file",
        },
        {
            category: "Files",
            contexts: ["vault-folder", "workspace-surface"],
            icon: "folder",
            id: "app-docs:new-folder",
            menuGroup: "create",
            menuOrder: 20,
            run: (ctx) => {
                contextMenuActions.openFolderDrawer(resolveFolderPath(ctx), resolvePaneId(ctx));
            },
            shortLabel: "New folder",
            title: "New folder",
        },
        {
            category: "Files",
            contexts: ["vault-folder"],
            icon: "edit",
            id: "app-docs:folder-rename",
            menuGroup: "edit",
            menuOrder: 10,
            run: (ctx) => {
                const folderPath = resolveFolderPath(ctx);
                if (folderPath) {
                    contextMenuActions.startInlineFolderRename(folderPath, resolvePaneId(ctx));
                }
            },
            shortLabel: "Rename",
            title: "Rename",
            when: (ctx) => resolveFolderPath(ctx).length > 0,
        },
        {
            category: "Files",
            contexts: ["vault-folder"],
            danger: true,
            icon: "trash",
            id: "app-docs:folder-delete",
            menuGroup: "danger",
            menuOrder: 10,
            run: (ctx) => {
                const folderPath = resolveFolderPath(ctx);
                if (folderPath) {
                    contextMenuActions.deleteFolder?.(folderPath, resolvePaneId(ctx));
                }
            },
            shortLabel: "Delete folder",
            title: "Delete folder",
            when: (ctx) => resolveFolderPath(ctx).length > 0,
        },
        {
            category: "Documents",
            contexts: ["workspace-surface"],
            icon: "search",
            id: "app-docs:go-to-file",
            menuGroup: "navigation",
            menuOrder: 10,
            run: () => {
                contextMenuActions.openQuickSwitcher();
            },
            shortLabel: "Go to file",
            shortcut: "Ctrl+O",
            title: "Go to file",
        },
        {
            category: "Documents",
            contexts: ["workspace-surface"],
            icon: "eye",
            id: "app-docs:mode-display",
            menuGroup: "view",
            menuOrder: 10,
            run: (ctx) => {
                contextMenuActions.setEditMode(false, resolvePaneId(ctx));
            },
            shortLabel: "Display",
            title: "Display mode",
            when: (ctx) => Boolean(ctx?.data?.editMode),
        },
        {
            category: "Documents",
            contexts: ["workspace-surface", "nom-block"],
            icon: "edit",
            id: "app-docs:mode-edit",
            menuGroup: "view",
            menuOrder: 20,
            run: (ctx) => {
                contextMenuActions.setEditMode(true, resolvePaneId(ctx));
            },
            shortLabel: "Edit mode",
            title: "Edit mode",
            when: (ctx) => !ctx?.data?.editMode,
        },
        {
            category: "Documents",
            contexts: ["workspace-surface", "nom-block"],
            icon: "code",
            id: "app-docs:mode-raw",
            menuGroup: "view",
            menuOrder: 30,
            run: (ctx) => {
                contextMenuActions.setRawMode(!ctx?.data?.rawMode, resolvePaneId(ctx));
            },
            shortLabel: "Raw .nom",
            title: "Raw .nom view",
        },
        {
            category: "Editor",
            contexts: ["text-input"],
            icon: "code",
            id: "app-docs:raw-format",
            menuGroup: "format",
            menuOrder: 10,
            run: (ctx) => {
                contextMenuActions.formatRawSource(resolvePaneId(ctx));
            },
            shortLabel: "Format .nom",
            shortcut: "Shift+Alt+F",
            title: "Format .nom",
            when: (ctx) => Boolean(ctx?.data?.rawEditor) && Boolean(ctx?.data?.editable),
        },
        {
            category: "Editor",
            contexts: ["text-input"],
            icon: "save",
            id: "app-docs:raw-save",
            menuGroup: "edit",
            menuOrder: 10,
            run: (ctx) => {
                contextMenuActions.saveRawEntity(resolvePaneId(ctx));
            },
            shortLabel: "Save",
            shortcut: "Ctrl+S",
            title: "Save",
            when: (ctx) => Boolean(ctx?.data?.rawEditor) && Boolean(ctx?.data?.editable),
        },
        {
            category: "Tags",
            contexts: ["tag"],
            icon: "search",
            id: "app-docs:tag-filter-search",
            menuGroup: "navigation",
            menuOrder: 10,
            run: (ctx) => {
                const tagPath = ctx?.data?.tagPath;
                if (typeof tagPath === "string" && tagPath.length > 0) {
                    contextMenuActions.filterTagInSearch?.(tagPath, resolvePaneId(ctx));
                }
            },
            shortLabel: "Filter tag",
            title: "Filter in Search",
            when: (ctx) => typeof ctx?.data?.tagPath === "string" && ctx.data.tagPath.length > 0,
        },
        {
            category: "Tags",
            contexts: ["tag"],
            icon: "copy",
            id: "app-docs:tag-copy",
            menuGroup: "clipboard",
            menuOrder: 10,
            run: (ctx) => {
                const tagPath = ctx?.data?.tagPath;
                if (typeof tagPath === "string" && tagPath.length > 0) {
                    contextMenuActions.copyText(`#${tagPath}`, "tag");
                }
            },
            shortLabel: "Copy tag",
            title: "Copy tag",
            when: (ctx) => typeof ctx?.data?.tagPath === "string" && ctx.data.tagPath.length > 0,
        },
    ];

    for (const spec of specs) {
        disposers.push(shell.registerAction(spec));
    }
}
