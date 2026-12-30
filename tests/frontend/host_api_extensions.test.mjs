// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for Stratomicon Host API Extensions:
 * cascading context menu submenus, Shell overlays, expanded icons, desktop OS drag-and-drop,
 * Vault v1 mutations, permission-gated `context.systemFs`, live approval reload, and transport parity.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountApp } from "../../frontend/app.js";
import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
import {
    createScopedPluginFilesApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
    isReservedShellEventTopic,
} from "../../frontend/plugin-host/sandbox.js";
import { projectSystemFsJobProgressForPlugin } from "../../frontend/plugin-host/sandbox_system_fs.js";
import { createContextMenu } from "../../frontend/shared/context_menu.js";
import { createShellIcon } from "../../frontend/shared/icons.js";
import { createShellEventController } from "../../frontend/shell/events.js";
import { createShellOverlayController } from "../../frontend/shell/overlays.js";
import { createHttpTransport } from "../../frontend/transport/http.js";
import { TransportError } from "../../frontend/transport/normalizers.js";
import { createTauriTransport } from "../../frontend/transport/tauri.js";
import { renderPluginsOverview } from "../../frontend/views/plugins.js";
import { createMockDocumentFromIndexHtml, flushMicrotasks } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";
import { createEmptyVaultStats, createSkeletonTransport } from "./helpers/shell_harness.mjs";

const NEW_ICON_TOKENS = [
    "archive",
    "arrow-up",
    "chevron-right",
    "chevron-up",
    "clock",
    "code",
    "columns",
    "cut",
    "documents",
    "download",
    "external-link",
    "eye",
    "eye-off",
    "folder-open",
    "grid",
    "hard-drive",
    "home",
    "image",
    "keyboard",
    "list",
    "music",
    "paste",
    "pin",
    "redo",
    "sort",
    "terminal",
    "trash",
    "undo",
    "video",
];

function createKeyEvent(key, target = null) {
    return {
        defaultPrevented: false,
        key,
        preventDefault() {
            this.defaultPrevented = true;
        },
        stopPropagation() {},
        target,
        type: "keydown",
    };
}

function serializeSvgMarkup(svgElement) {
    return svgElement.childNodes
        .map((child) => `${child.tagName}:${JSON.stringify(Object.fromEntries(child.attributes))}`)
        .join("|");
}

test("context menu renders cascading submenus with hover, keyboard navigation, left-flip, and depth cap", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = { innerHeight: 700, innerWidth: 320 };
    const controller = createContextMenu({ documentObject, globalObject });
    const selections = [];

    const nestedLevel5 = [{ label: "Depth 5 leaf", onSelect: () => selections.push("d5") }];
    const nestedLevel4 = [{ children: nestedLevel5, label: "Depth 4" }];
    const nestedLevel3 = [{ children: nestedLevel4, label: "Depth 3" }];
    const nestedLevel2 = [
        { label: "Editor A", onSelect: () => selections.push("editor-a") },
        { children: nestedLevel3, label: "Depth 2" },
    ];

    controller.open(220, 40, [
        { label: "Open", onSelect: () => selections.push("open") },
        {
            children: nestedLevel2,
            icon: "external-link",
            label: "Open with",
        },
    ]);

    assert.equal(controller.isOpen(), true);
    const rootMenus = documentObject.body.querySelectorAll(".context-menu");
    assert.equal(rootMenus.length, 1);

    const openWithButton = rootMenus[0].querySelectorAll(".context-menu-item")[1];
    assert.equal(openWithButton.getAttribute("aria-haspopup"), "menu");
    assert.equal(openWithButton.getAttribute("aria-expanded"), "false");
    assert.ok(openWithButton.querySelector(".context-menu-submenu-chevron"));

    // Position stub near right edge to verify left-flip calculation.
    openWithButton.getBoundingClientRect = () => ({
        bottom: 80,
        height: 30,
        left: 190,
        right: 310,
        top: 50,
        width: 120,
    });

    // Focus parent item and press ArrowRight to open submenu.
    openWithButton.focus();
    documentObject.dispatchEvent(createKeyEvent("ArrowRight", openWithButton));

    const menusAfterExpand = documentObject.body.querySelectorAll(".context-menu");
    assert.equal(menusAfterExpand.length, 2);
    assert.equal(openWithButton.getAttribute("aria-expanded"), "true");
    assert.equal(controller.containsNode(menusAfterExpand[1]), true);

    // Submenu must flip left because right edge (310 + 210 > 320) does not fit.
    const flippedLeft = Number.parseInt(menusAfterExpand[1].style.left, 10);
    assert.ok(flippedLeft < 190, `expected left-flip < 190, got ${flippedLeft}`);

    // ArrowLeft closes submenu and restores focus to parent button.
    const firstChildButton = menusAfterExpand[1].querySelectorAll(".context-menu-item")[0];
    firstChildButton.focus();
    documentObject.dispatchEvent(createKeyEvent("ArrowLeft", firstChildButton));
    assert.equal(documentObject.body.querySelectorAll(".context-menu").length, 1);
    assert.equal(documentObject.activeElement, openWithButton);

    // Re-open via mouseenter and invoke child action.
    openWithButton.dispatchEvent({ type: "mouseenter" });
    const reopenedSubmenu = documentObject.body.querySelectorAll(".context-menu")[1];
    reopenedSubmenu.querySelectorAll(".context-menu-item")[0].click();
    assert.deepEqual(selections, ["editor-a"]);
    assert.equal(controller.isOpen(), false);

    // Verify depth cap (MAX_SUBMENU_DEPTH = 4 -> depths 0, 1, 2, 3; depth 3 item drops children).
    controller.open(20, 20, [{ children: nestedLevel2, label: "Depth 0" }]);
    for (let level = 0; level < 3; level += 1) {
        const menus = documentObject.body.querySelectorAll(".context-menu");
        const buttons = menus[menus.length - 1].querySelectorAll(".context-menu-item");
        const submenuTrigger = buttons[buttons.length - 1];
        submenuTrigger.dispatchEvent({ type: "mouseenter" });
    }
    const maxMenus = documentObject.body.querySelectorAll(".context-menu");
    assert.equal(maxMenus.length, 4);
    const deepestButton = maxMenus[3].querySelectorAll(".context-menu-item")[0];
    assert.equal(deepestButton.getAttribute("aria-haspopup"), null);

    // Escape closes the entire submenu tree cleanly (removing all submenu panels and hiding root).
    documentObject.dispatchEvent(createKeyEvent("Escape"));
    assert.equal(controller.isOpen(), false);
    const remainingMenus = documentObject.body.querySelectorAll(".context-menu");
    assert.equal(remainingMenus.length, 1);
    assert.equal(remainingMenus[0].hidden, true);

    controller.dispose();
});

test("shell overlay controller manages confirm, prompt with selectStem and validation, dialog cleanup, and single-instance popover", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = { innerHeight: 800, innerWidth: 1200 };
    const overlays = createShellOverlayController({ documentObject, globalObject });

    assert.equal(overlays.isModalOpen(), false);
    assert.equal(overlays.isPopoverOpen(), false);

    // Confirm accept & Escape dismiss.
    const confirmAccepted = overlays.showConfirm(
        {
            body: "Delete permanently?",
            confirmDanger: true,
            confirmLabel: "Delete",
            title: "Confirm delete",
        },
        "plugin-a"
    );
    assert.equal(overlays.isModalOpen(), true);
    const confirmBtn = documentObject.body.querySelector('[data-shell-dialog-confirm="true"]');
    assert.ok(confirmBtn.className.includes("shell-dialog-btn-danger"));
    confirmBtn.click();
    assert.equal(await confirmAccepted, true);
    assert.equal(overlays.isModalOpen(), false);

    const confirmDismissed = overlays.showConfirm({ title: "Discard" }, "plugin-a");
    documentObject.dispatchEvent(createKeyEvent("Escape"));
    assert.equal(await confirmDismissed, false);

    // Prompt selectStem + inline validation + Enter submit.
    let selectedRange = null;
    const promptPromise = overlays.showPrompt(
        {
            defaultValue: "report.nom",
            selectStem: true,
            title: "Rename file",
            validate: (value) => (value.includes("/") ? "Slashes are not allowed." : null),
        },
        "plugin-a"
    );
    const input = documentObject.body.querySelector('[data-shell-prompt-input="true"]');
    assert.equal(input.value, "report.nom");
    input.setSelectionRange = (start, end) => {
        selectedRange = [start, end];
    };
    // Trigger validation failure first.
    input.value = "bad/name.nom";
    input.dispatchEvent(createKeyEvent("Enter", input));
    assert.equal(overlays.isModalOpen(), true);
    const errorNode = documentObject.body.querySelector(".shell-dialog-error");
    assert.equal(errorNode.hidden, false);
    assert.equal(errorNode.textContent, "Slashes are not allowed.");

    // Fix value and submit with Enter.
    input.value = "summary.nom";
    input.dispatchEvent(createKeyEvent("Enter", input));
    assert.equal(await promptPromise, "summary.nom");
    assert.equal(overlays.isModalOpen(), false);
    assert.equal(selectedRange, null);

    // Verify selectStem selects before the final dot when input supports setSelectionRange.
    const originalCreate = documentObject.createElement.bind(documentObject);
    let capturedStemSelection = null;
    documentObject.createElement = (tagName) => {
        const element = originalCreate(tagName);
        if (tagName === "input") {
            element.setSelectionRange = (start, end) => {
                capturedStemSelection = [start, end];
            };
        }
        return element;
    };
    const stemPrompt = overlays.showPrompt(
        { defaultValue: "archive.tar.gz", selectStem: true, title: "Rename" },
        "plugin-a"
    );
    assert.deepEqual(capturedStemSelection, [0, 11]);
    documentObject.dispatchEvent(createKeyEvent("Escape"));
    assert.equal(await stemPrompt, null);
    documentObject.createElement = originalCreate;

    // Dialog invokes body cleanup when closed via owner teardown.
    let dialogCleanedUp = false;
    overlays.showDialog(
        {
            body(container) {
                const note = container.ownerDocument.createElement("p");
                note.textContent = "Inspector body";
                container.appendChild(note);
                return () => {
                    dialogCleanedUp = true;
                };
            },
            title: "Properties",
            width: "lg",
        },
        "plugin-a"
    );
    assert.ok(documentObject.body.querySelector(".shell-dialog-lg"));
    overlays.closeForOwner("plugin-a");
    assert.equal(dialogCleanedUp, true);
    assert.equal(overlays.isModalOpen(), false);

    // Popover enforces single-instance replacement and closes on outside click.
    const anchorA = documentObject.createElement("button");
    const anchorB = documentObject.createElement("button");
    const outsideNode = documentObject.createElement("div");
    documentObject.body.append(anchorA, anchorB, outsideNode);
    let popoverACleanups = 0;
    let popoverBCleanups = 0;

    overlays.showPopover(
        {
            anchor: anchorA,
            mount(container) {
                container.textContent = "Popover A";
                return () => {
                    popoverACleanups += 1;
                };
            },
        },
        "plugin-a"
    );
    assert.equal(overlays.isPopoverOpen(), true);
    assert.equal(documentObject.body.querySelectorAll(".shell-popover").length, 1);

    overlays.showPopover(
        {
            align: "end",
            anchor: anchorB,
            mount(container) {
                container.textContent = "Popover B";
                return () => {
                    popoverBCleanups += 1;
                };
            },
            placement: "top",
        },
        "plugin-a"
    );
    assert.equal(popoverACleanups, 1);
    assert.equal(documentObject.body.querySelectorAll(".shell-popover").length, 1);

    documentObject.dispatchEvent({ target: outsideNode, type: "mousedown" });
    assert.equal(popoverBCleanups, 1);
    assert.equal(overlays.isPopoverOpen(), false);

    overlays.dispose();
});

test("shell_icons renders distinct non-fallback monochrome SVGs for all 29 expanded icon tokens", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const fallbackSignature = serializeSvgMarkup(
        createShellIcon(documentObject, "__unknown_icon_token__")
    );
    assert.ok(fallbackSignature.length > 0);

    for (const token of NEW_ICON_TOKENS) {
        const icon = createShellIcon(documentObject, token, "ui-icon-sm");
        assert.equal(icon.tagName.toLowerCase(), "svg");
        assert.equal(icon.getAttribute("viewBox"), "0 0 24 24");
        assert.equal(icon.getAttribute("aria-hidden"), "true");
        const signature = serializeSvgMarkup(icon);
        assert.notEqual(
            signature,
            fallbackSignature,
            `icon token "${token}" must not fall back to generic unknown icon`
        );
    }
});

test("desktop external file drag-and-drop bridge dispatches window-aware drops to hovered tile window and suppresses during modals", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const stage = documentObject.getElementById("tile-stage");
    stage.getBoundingClientRect = () => ({
        bottom: 800,
        height: 764,
        left: 44,
        right: 1280,
        top: 36,
        width: 1236,
    });
    let emitDropEvent = null;
    const receivedDrops = [];
    let filesShellApi = null;

    const pluginModules = new Map();
    pluginModules.set("mock-plugin://files-ext/ui/entry.js", {
        activate(context) {
            filesShellApi = context.shell;
            const disposers = [
                context.shell.mountWindowSlot("files-vp", ({ container, windowId, windowShell }) => {
                    const marker = container.ownerDocument.createElement("div");
                    marker.textContent = `Window ${windowId}`;
                    container.replaceChildren(marker);
                    return windowShell.onExternalFileDrop((event) => {
                        receivedDrops.push({ ...event, windowId });
                    });
                }),
            ];
            return { dispose: () => disposers.forEach((fn) => fn()) };
        },
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "files-ext",
                    name: "Files",
                    origin: "core",
                    permissions: ["file:read"],
                    required: false,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/entry.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "files-vp",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Files",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
        subscribeExternalFileDrop(handler) {
            emitDropEvent = handler;
            return () => {
                emitDropEvent = null;
            };
        },
    });

    const app = await mountApp({
        documentObject,
        globalObject: { innerHeight: 800, innerWidth: 1280 },
        importPluginModule: async (url) => pluginModules.get(url),
        transport,
    });
    await flushMicrotasks();

    assert.equal(typeof emitDropEvent, "function");
    const secondWindowId = filesShellApi.spawnWindow("files-ext:files-vp", {
        placement: "right",
    });
    await flushMicrotasks();
    assert.ok(secondWindowId);

    const secondWindowRoot = documentObject.querySelector(
        `.tile-window[data-window-id="${secondWindowId}"]`
    );
    assert.ok(secondWindowRoot);

    // Drag enter highlights target tile window; drop removes highlight and dispatches payload.
    emitDropEvent({ clientX: 900, clientY: 200, paths: ["/tmp/a.txt"], type: "enter" });
    assert.equal(secondWindowRoot.classList.contains("is-external-drag-over"), true);

    emitDropEvent({ clientX: 900, clientY: 200, paths: ["/tmp/a.txt"], type: "drop" });
    assert.equal(secondWindowRoot.classList.contains("is-external-drag-over"), false);
    assert.deepEqual(receivedDrops, [
        { clientX: 900, clientY: 200, paths: ["/tmp/a.txt"], windowId: secondWindowId },
    ]);

    // While a shell modal dialog is open, external drops are suppressed.
    const confirmPromise = filesShellApi.showConfirm({ title: "Busy" });
    assert.equal(filesShellApi.isModalOpen(), true);
    emitDropEvent({ clientX: 900, clientY: 200, paths: ["/tmp/blocked.txt"], type: "drop" });
    assert.equal(receivedDrops.length, 1);

    // Reserved shell:external-file-drop topic cannot be forged by external plugins via shell.emit.
    assert.throws(
        () => filesShellApi.emit("shell:external-file-drop", { paths: ["/etc/passwd"] }),
        /reserved/i
    );

    documentObject.dispatchEvent(createKeyEvent("Escape"));
    assert.equal(await confirmPromise, false);

    app.dispose();
});

test("plugin sandbox gates Vault v1 mutations by file:write and gates context.systemFs strictly by declared + approved host permissions", async () => {
    const rawCalls = [];
    const rawTransport = {
        kind: "tauri",
        async pluginCopyVaultFile(pluginId, source, target) {
            rawCalls.push({ op: "copy", pluginId, source, target });
            return { fileName: "b.txt", isNom: false, relativePath: target, sizeBytes: 5 };
        },
        async pluginDeleteFolder(pluginId, relativePath, recursive) {
            rawCalls.push({ op: "deleteFolder", pluginId, recursive, relativePath });
            return { deletedEntityCount: 0, folders: [], relativePath };
        },
        async pluginDeleteVaultFile(pluginId, relativePath) {
            rawCalls.push({ op: "deleteFile", pluginId, relativePath });
            return createEmptyVaultStats();
        },
        async pluginMoveFolder(pluginId, oldPath, newPath) {
            rawCalls.push({ newPath, oldPath, op: "moveFolder", pluginId });
            return { folders: [newPath], movedEntityCount: 0, newRelativePath: newPath, oldRelativePath: oldPath };
        },
        async pluginMoveVaultFile(pluginId, oldPath, newPath) {
            rawCalls.push({ newPath, oldPath, op: "moveFile", pluginId });
            return { fileName: "b.txt", isNom: false, newRelativePath: newPath, oldRelativePath: oldPath, sizeBytes: 5 };
        },
        async pluginRenameFolder(pluginId, oldPath, newName) {
            rawCalls.push({ newName, oldPath, op: "renameFolder", pluginId });
            return { folders: [newName], movedEntityCount: 0, newRelativePath: newName, oldRelativePath: oldPath };
        },
        async pluginSystemFsGetCapabilities(pluginId) {
            rawCalls.push({ op: "sysfs:caps", pluginId });
            return {
                canChmod: false,
                canCompress: false,
                canCreateSymlink: false,
                canExtract: false,
                canOpenTerminal: false,
                canOpenWith: false,
                canRead: true,
                canRecents: true,
                canSetDefaultApp: false,
                canTrash: false,
                canWatch: true,
                canWrite: false,
                pathSeparator: "/",
                platform: "linux",
            };
        },
        async pluginSystemFsListDirectory(pluginId, path, options) {
            rawCalls.push({ op: "sysfs:list", options, path, pluginId });
            return { entries: [], parentPath: "/", path, truncated: false };
        },
        async pluginSystemFsMeasureDirectorySize(pluginId, path, options) {
            rawCalls.push({ op: "sysfs:measure", options, path, pluginId });
            return {
                directoryCount: 1,
                fileCount: 2,
                path,
                sizeOnDiskBytes: 4096,
                symlinkCount: 0,
                totalBytes: 256,
                truncated: false,
                unreadableCount: 0,
            };
        },
        async pluginSystemFsCreateDirectory(pluginId, parentPath, name) {
            rawCalls.push({ name, op: "sysfs:mkdir", parentPath, pluginId });
            return { name, path: `${parentPath}/${name}` };
        },
        async pluginSystemFsCreateSymlink(pluginId, parentPath, name, targetPath, options) {
            rawCalls.push({ name, op: "sysfs:symlink", options, parentPath, pluginId, targetPath });
            return { isSymlink: true, name, path: `${parentPath}/${name}`, symlinkTarget: targetPath };
        },
        async pluginSystemFsExtractArchive(pluginId, archivePath, targetDir, options) {
            rawCalls.push({ archivePath, op: "sysfs:extract", options, pluginId, targetDir });
            return {
                destinationPath: targetDir,
                entries: [],
                extractedDirs: 0,
                extractedFiles: 1,
                skippedEntries: 0,
                totalBytes: 12,
                truncated: false,
            };
        },
        async pluginSystemFsSetPermissions(pluginId, path, options) {
            rawCalls.push({ op: "sysfs:chmod", options, path, pluginId });
            return { name: "item", path, permissionsMode: options?.mode ?? null };
        },
        async pluginSystemFsSetDefaultApp(pluginId, path, appId) {
            rawCalls.push({ appId, op: "sysfs:defaultApp", path, pluginId });
            return { id: appId, isDefault: true, mimeType: "text/plain", name: "Editor" };
        },
        async pluginSystemFsTrashEntries(pluginId, paths) {
            rawCalls.push({ op: "sysfs:trash", paths, pluginId });
            return paths.map((_entryPath, index) => `trash-id-${index + 1}`);
        },
        async pluginSystemFsOpenTerminal(pluginId, directoryPath) {
            rawCalls.push({ directoryPath, op: "sysfs:term", pluginId });
            return null;
        },
        resolvePluginAssetUrl: () => null,
    };

    // Plugin without file:write is rejected for all 4 new Vault v1 file mutations.
    const readOnlyPlugin = {
        approvedHostPermissions: [],
        id: "reader-only",
        origin: "external",
        permissions: ["file:read", "system_fs:read", "system_fs:write"],
    };
    const readOnlyScoped = createScopedPluginTransport(rawTransport, readOnlyPlugin);
    const readOnlyFiles = createScopedPluginFilesApi(readOnlyScoped, readOnlyPlugin);

    await assert.rejects(
        () => readOnlyFiles.copyVaultFile("a.txt", "b.txt"),
        (err) => err instanceof TransportError && err.code === "permission_denied"
    );
    await assert.rejects(
        () => readOnlyFiles.deleteVaultFile("a.txt"),
        (err) => err instanceof TransportError && err.code === "permission_denied"
    );
    await assert.rejects(
        () => readOnlyFiles.deleteFolder("sub", { recursive: true }),
        (err) => err instanceof TransportError && err.code === "permission_denied"
    );
    await assert.rejects(
        () => readOnlyFiles.moveFolder("sub", "archive/sub"),
        (err) => err instanceof TransportError && err.code === "permission_denied"
    );

    // Unapproved system_fs permissions omit methods while keeping getCapabilities().
    const unapprovedSystemFs = createScopedPluginSystemFsApi(rawTransport, readOnlyPlugin);
    assert.equal(typeof unapprovedSystemFs.getCapabilities, "function");
    assert.equal(unapprovedSystemFs.listDirectory, undefined);
    assert.equal(unapprovedSystemFs.createDirectory, undefined);
    assert.equal(unapprovedSystemFs.extractArchive, undefined);
    assert.equal(unapprovedSystemFs.trashEntries, undefined);
    assert.equal(unapprovedSystemFs.openTerminal, undefined);

    // Plugin with file:write + approved system_fs:read gets Vault v1 mutations AND read-only systemFs.
    const approvedReadPlugin = {
        approvedHostPermissions: ["system_fs:read", "system_fs:trash"],
        id: "files-plugin",
        origin: "external",
        permissions: ["file:read", "file:write", "system_fs:read", "system_fs:write"],
    };
    const writeScoped = createScopedPluginTransport(rawTransport, approvedReadPlugin);
    const writeFiles = createScopedPluginFilesApi(writeScoped, approvedReadPlugin);
    await writeFiles.copyVaultFile("notes/a.txt", "notes/b.txt");
    await writeFiles.deleteVaultFile("notes/b.txt");
    await writeFiles.deleteFolder("notes/old", { recursive: true });
    await writeFiles.deleteFolder("notes/empty", false);
    await writeFiles.moveFolder("notes/src", "archive/src");

    const systemFs = createScopedPluginSystemFsApi(rawTransport, approvedReadPlugin);
    assert.equal(typeof systemFs.listDirectory, "function");
    assert.equal(typeof systemFs.measureDirectorySize, "function");
    // Declared system_fs:write is NOT approved -> omitted.
    assert.equal(systemFs.createDirectory, undefined);
    assert.equal(systemFs.createSymlink, undefined);
    assert.equal(systemFs.extractArchive, undefined);
    assert.equal(systemFs.setPermissions, undefined);
    // Approved system_fs:trash is NOT declared in manifest -> omitted!
    assert.equal(systemFs.trashEntries, undefined);
    assert.equal(systemFs.setDefaultApp, undefined);

    await systemFs.listDirectory("/home/demo", { includeHidden: true });
    await systemFs.measureDirectorySize("/home/demo", { jobId: "size-1" });
    assert.deepEqual(rawCalls, [
        { op: "copy", pluginId: "files-plugin", source: "notes/a.txt", target: "notes/b.txt" },
        { op: "deleteFile", pluginId: "files-plugin", relativePath: "notes/b.txt" },
        { op: "deleteFolder", pluginId: "files-plugin", recursive: true, relativePath: "notes/old" },
        { op: "deleteFolder", pluginId: "files-plugin", recursive: false, relativePath: "notes/empty" },
        { newPath: "archive/src", oldPath: "notes/src", op: "moveFolder", pluginId: "files-plugin" },
        {
            op: "sysfs:list",
            options: { includeHidden: true },
            path: "/home/demo",
            pluginId: "files-plugin",
        },
        {
            op: "sysfs:measure",
            options: { jobId: "size-1" },
            path: "/home/demo",
            pluginId: "files-plugin",
        },
    ]);

    const fullApprovedPlugin = {
        approvedHostPermissions: ["system_fs:read", "system_fs:write", "os:launch"],
        id: "files-full",
        origin: "external",
        permissions: ["system_fs:read", "system_fs:write", "os:launch"],
    };
    const fullSystemFs = createScopedPluginSystemFsApi(rawTransport, fullApprovedPlugin);
    assert.equal(typeof fullSystemFs.createSymlink, "function");
    assert.equal(typeof fullSystemFs.setPermissions, "function");
    assert.equal(typeof fullSystemFs.setDefaultApp, "function");
    await fullSystemFs.createSymlink("/home/demo", "link.txt", "target.txt", { targetKind: "file" });
    await fullSystemFs.setPermissions("/home/demo/target.txt", { mode: 0o640 });
    await fullSystemFs.setDefaultApp("/home/demo/target.txt", "editor.desktop");
    assert.deepEqual(rawCalls.slice(-3), [
        {
            name: "link.txt",
            op: "sysfs:symlink",
            options: { targetKind: "file" },
            parentPath: "/home/demo",
            pluginId: "files-full",
            targetPath: "target.txt",
        },
        {
            op: "sysfs:chmod",
            options: { mode: 0o640 },
            path: "/home/demo/target.txt",
            pluginId: "files-full",
        },
        {
            appId: "editor.desktop",
            op: "sysfs:defaultApp",
            path: "/home/demo/target.txt",
            pluginId: "files-full",
        },
    ]);

    // HTTP-like transport without pluginSystemFs* methods degrades safely with all-false capabilities.
    const httpSystemFs = createScopedPluginSystemFsApi({ kind: "http" }, approvedReadPlugin);
    assert.equal(httpSystemFs.listDirectory, undefined);
    const httpCaps = await httpSystemFs.getCapabilities();
    assert.equal(httpCaps.canRead, false);
    assert.equal(httpCaps.canCreateSymlink, false);
    assert.equal(httpCaps.canExtract, false);
    assert.equal(httpCaps.canSetDefaultApp, false);
    assert.equal(httpCaps.platform, "browser");
});

test("plugins view renders host-permission approvals with write->read coupling and shell reloads plugin on approval change", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);
    const hostUpdates = [];

    const externalFilesDescriptor = {
        active: true,
        approvedHostPermissions: [],
        description: "Dual-pane explorer",
        enabled: true,
        hostPermissionsDeclared: true,
        id: "stratomicon-files",
        name: "Files",
        origin: "external",
        permissions: ["file:read", "file:write", "system_fs:read", "system_fs:write", "os:launch"],
        required: false,
        riskLabel: "High (Host access)",
        riskLevel: "high",
        status: "active",
        ui: { entry: "ui/entry.js", styles: null, tagName: null },
        uiSlots: [],
        version: "0.2.0",
        wasmMode: "none",
    };

    renderPluginsOverview(container, [externalFilesDescriptor], {
        allowExternalPlugins: true,
        expandedPluginIds: new Set(["stratomicon-files"]),
        globalWasmEnabled: false,
        onSetHostPermissions(pluginId, permissions) {
            hostUpdates.push({ permissions, pluginId });
        },
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
    });

    assert.ok(container.textContent.includes("Pending host approval"));
    assert.ok(container.textContent.includes("High (Host access)"));

    // Checking system_fs:write automatically includes system_fs:read.
    const writeCheckbox = container
        .querySelectorAll('input[data-action="toggle-host-permission"]')
        .find((node) => node.getAttribute("data-permission") === "system_fs:write");
    assert.ok(writeCheckbox);
    writeCheckbox.checked = true;
    writeCheckbox.dispatchEvent({ stopPropagation() {}, type: "change" });
    assert.deepEqual(hostUpdates[0], {
        permissions: ["system_fs:read", "system_fs:write"],
        pluginId: "stratomicon-files",
    });

    // Clicking "Approve host access" approves all declared host permissions.
    const approveAllButton = container.querySelector('button[data-action="approve-host-permissions"]');
    assert.ok(approveAllButton);
    approveAllButton.click();
    assert.deepEqual(hostUpdates[1], {
        permissions: ["os:launch", "system_fs:read", "system_fs:write"],
        pluginId: "stratomicon-files",
    });

    // When both read and write are approved, unchecking system_fs:read also clears system_fs:write.
    renderPluginsOverview(
        container,
        [{ ...externalFilesDescriptor, approvedHostPermissions: ["system_fs:read", "system_fs:write"] }],
        {
            allowExternalPlugins: true,
            expandedPluginIds: new Set(["stratomicon-files"]),
            globalWasmEnabled: false,
            onSetHostPermissions(pluginId, permissions) {
                hostUpdates.push({ permissions, pluginId });
            },
            onToggleExternalApproval() {},
            onToggleGlobalWasm() {},
        }
    );
    const readCheckbox = container
        .querySelectorAll('input[data-action="toggle-host-permission"]')
        .find((node) => node.getAttribute("data-permission") === "system_fs:read");
    readCheckbox.checked = false;
    readCheckbox.dispatchEvent({ stopPropagation() {}, type: "change" });
    assert.deepEqual(hostUpdates[2], {
        permissions: [],
        pluginId: "stratomicon-files",
    });

    // Verify live reload inside mountApp when Settings approves host permissions!
    const appDoc = createMockDocumentFromIndexHtml();
    const activationSnapshots = [];
    let currentPlugins = [{ ...externalFilesDescriptor }];
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "stratomicon-files": {
                activate(context) {
                    activationSnapshots.push({
                        hasListDirectory: typeof context.systemFs?.listDirectory === "function",
                        hasOpenTerminal: typeof context.systemFs?.openTerminal === "function",
                    });
                    return { dispose() {} };
                },
            },
        },
    });

    const baseTransport = createSkeletonTransport();
    const appTransport = createSkeletonTransport({
        async getSettings() {
            const snapshot = await baseTransport.getSettings();
            return {
                ...snapshot,
                device: {
                    ...snapshot.device,
                    global: {
                        ...snapshot.device.global,
                        plugins: { allow_external: true, wasm_enabled: false },
                    },
                },
                effective: {
                    ...snapshot.effective,
                    global: {
                        ...snapshot.effective.global,
                        plugins: { allow_external: true, wasm_enabled: false },
                    },
                },
            };
        },
        async listPlugins() {
            return currentPlugins;
        },
        async pluginSystemFsListDirectory() {
            return { entries: [], parentPath: null, path: "/", truncated: false };
        },
        async pluginSystemFsOpenTerminal() {
            return null;
        },
        async setPluginHostPermissions(pluginId, permissions) {
            currentPlugins = currentPlugins.map((descriptor) =>
                descriptor.id === pluginId
                    ? { ...descriptor, approvedHostPermissions: [...permissions] }
                    : descriptor
            );
            return currentPlugins[0];
        },
    });

    const app = await mountApp({
        documentObject: appDoc,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async () => {
            throw new Error("External plugin must not load via main-realm import()");
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport: appTransport,
    });
    try {
        await app.ready;
        await settleSandboxMessages(25);
        assert.deepEqual(activationSnapshots, [{ hasListDirectory: false, hasOpenTerminal: false }]);

        // Open Settings -> Plugins and trigger Approve host access via the Settings controller.
        const settingsBtn = appDoc.getElementById("ribbon-settings-button");
        settingsBtn.click();
        await flushMicrotasks();
        const pluginsNav = appDoc.getElementById("settings-tab-plugins");
        pluginsNav.click();
        await flushMicrotasks();
        const card = appDoc.querySelector('[data-plugin-id="stratomicon-files"]');
        assert.ok(card);
        card.click();
        const settingsApproveBtn = appDoc.querySelector('button[data-action="approve-host-permissions"]');
        assert.ok(settingsApproveBtn);
        settingsApproveBtn.click();
        await settleSandboxMessages(30);

        // Plugin must have reloaded inside a fresh sandboxed iframe with both listDirectory and openTerminal live.
        assert.equal(activationSnapshots.length, 2);
        assert.deepEqual(activationSnapshots[1], { hasListDirectory: true, hasOpenTerminal: true });
    } finally {
        app.dispose();
        await settleSandboxMessages(20);
    }
});

test("Tauri and HTTP transports enforce parity for Vault v1 mutations, host permissions, System-FS desktop boundary, and core:fs:changed events", async () => {
    const tauriCalls = [];
    const tauriTransport = createTauriTransport({
        core: {
            async invoke(command, payload) {
                    tauriCalls.push({ command, payload });
                    switch (command) {
                        case "copy_vault_file":
                        case "plugin_copy_vault_file":
                            return {
                                createdAtMs: 1_700_000_000_000,
                                entityDirective: null,
                                entityId: null,
                                fileName: "copy.txt",
                                isHidden: false,
                                isNom: false,
                                mimeType: "text/plain; charset=utf-8",
                                modifiedAtMs: 1_700_000_000_500,
                                relativePath: "notes/copy.txt",
                                sizeBytes: 12,
                            };
                        case "delete_vault_file":
                        case "plugin_delete_vault_file":
                            return createEmptyVaultStats();
                        case "delete_folder":
                        case "plugin_delete_folder":
                            return { deletedEntityCount: 1, folders: [], relativePath: "old" };
                        case "move_folder":
                        case "plugin_move_folder":
                            return {
                                folders: ["archive/old"],
                                movedEntityCount: 1,
                                newRelativePath: "archive/old",
                                oldRelativePath: "old",
                            };
                        case "set_plugin_host_permissions":
                            return {
                                active: true,
                                approvedHostPermissions: payload.permissions,
                                enabled: true,
                                hostPermissionsDeclared: true,
                                id: payload.pluginId,
                                name: "Files",
                                origin: "external",
                                permissions: ["system_fs:read", "system_fs:write"],
                                required: false,
                                riskLabel: "High (Host access)",
                                riskLevel: "high",
                                status: "active",
                                uiSlots: [],
                                wasmMode: "none",
                            };
                        case "plugin_system_fs_get_capabilities":
                            return {
                                canChmod: true,
                                canCompress: true,
                                canCreateSymlink: true,
                                canExtract: true,
                                canOpenTerminal: true,
                                canOpenWith: true,
                                canRead: true,
                                canRecents: true,
                                canSetDefaultApp: true,
                                canTrash: true,
                                canWatch: true,
                                canWrite: true,
                                pathSeparator: "/",
                                platform: "linux",
                            };
                        case "plugin_system_fs_list_places":
                            return [{ icon: "home", id: "home", kind: "home", label: "Home", path: "/home/demo" }];
                        case "plugin_system_fs_list_directory":
                            return {
                                entries: [
                                    {
                                        childCount: null,
                                        createdAtMs: 100,
                                        extension: "txt",
                                        isDir: false,
                                        isExecutable: false,
                                        isHidden: false,
                                        isReadonly: false,
                                        isSymlink: false,
                                        mimeType: "text/plain",
                                        modifiedAtMs: 200,
                                        name: "hello.txt",
                                        path: "/home/demo/hello.txt",
                                        permissionsMode: 0o644,
                                        permissionsText: "rw-r--r--",
                                        sizeBytes: 42,
                                        symlinkTarget: null,
                                    },
                                ],
                                parentPath: "/home",
                                path: "/home/demo",
                                truncated: false,
                            };
                        case "plugin_system_fs_measure_directory_size":
                            return {
                                directoryCount: 3,
                                fileCount: 12,
                                path: payload.path,
                                sizeOnDiskBytes: 8192,
                                symlinkCount: 1,
                                totalBytes: 4096,
                                truncated: false,
                                unreadableCount: 0,
                            };
                        case "plugin_system_fs_create_symlink":
                            return {
                                childCount: null,
                                createdAtMs: 150,
                                extension: "txt",
                                isDir: false,
                                isExecutable: false,
                                isHidden: false,
                                isReadonly: false,
                                isSymlink: true,
                                mimeType: "",
                                modifiedAtMs: 150,
                                name: payload.name,
                                path: `${payload.parentPath}/${payload.name}`,
                                permissionsMode: 0o777,
                                permissionsText: "rwxrwxrwx",
                                sizeBytes: 9,
                                symlinkTarget: payload.targetPath,
                            };
                        case "plugin_system_fs_set_permissions":
                            return {
                                childCount: null,
                                createdAtMs: 100,
                                extension: "txt",
                                isDir: false,
                                isExecutable: false,
                                isHidden: false,
                                isReadonly: false,
                                isSymlink: false,
                                mimeType: "text/plain",
                                modifiedAtMs: 250,
                                name: "hello.txt",
                                path: payload.path,
                                permissionsMode: payload.options?.mode ?? 0o600,
                                permissionsText: "rw-------",
                                sizeBytes: 42,
                                symlinkTarget: null,
                            };
                        case "plugin_system_fs_set_default_app":
                            return {
                                id: payload.appId,
                                isDefault: true,
                                mimeType: "text/plain",
                                name: "Text Editor",
                            };
                        case "plugin_system_fs_list_trash":
                            return [
                                {
                                    deletedAtMs: 300,
                                    id: "trash-1",
                                    isDir: false,
                                    name: "old.txt",
                                    originalPath: "/home/demo/old.txt",
                                    sizeBytes: 10,
                                    trashPath: "/home/demo/.local/share/Trash/files/old.txt",
                                },
                            ];
                        case "plugin_system_fs_trash_entries":
                            return ["trash-created-1", "trash-created-2"];
                        case "plugin_system_fs_list_open_with_apps":
                            return [{ id: "org.gnome.TextEditor.desktop", isDefault: true, name: "Text Editor" }];
                        case "plugin_system_fs_copy_entries":
                            return [
                                {
                                    destinationPath: "/tmp/dst/hello.txt",
                                    errorCode: null,
                                    sourcePath: "/home/demo/hello.txt",
                                    status: "ok",
                                },
                            ];
                        case "plugin_system_fs_extract_archive":
                            return {
                                destinationPath: "/tmp/extracted",
                                entries: [
                                    {
                                        childCount: null,
                                        createdAtMs: 100,
                                        extension: "txt",
                                        isDir: false,
                                        isExecutable: false,
                                        isHidden: false,
                                        isReadonly: false,
                                        isSymlink: false,
                                        mimeType: "text/plain",
                                        modifiedAtMs: 200,
                                        name: "hello.txt",
                                        path: "/tmp/extracted/hello.txt",
                                        permissionsText: "rw-r--r--",
                                        sizeBytes: 42,
                                        symlinkTarget: null,
                                    },
                                ],
                                extractedDirs: 0,
                                extractedFiles: 1,
                                skippedEntries: 0,
                                totalBytes: 42,
                                truncated: false,
                            };
                        case "plugin_system_fs_watch_directory":
                            return "watch-1";
                        case "plugin_system_fs_unwatch_directory":
                        case "plugin_system_fs_cancel_job":
                            return true;
                        default:
                            throw new Error(`Unexpected Tauri command: ${command}`);
                    }
                },
        },
    });

    const httpRequests = [];
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: async (url, init = {}) => {
            const parsed = new URL(String(url));
            const body = init.body ? JSON.parse(String(init.body)) : null;
            httpRequests.push({ body, method: init.method ?? "GET", path: parsed.pathname });
            let responseBody = null;
            if (parsed.pathname === "/api/files/copy" || parsed.pathname === "/api/plugins/files/copy") {
                responseBody = {
                    createdAtMs: 1_700_000_000_000,
                    entityDirective: null,
                    entityId: null,
                    fileName: "copy.txt",
                    isHidden: false,
                    isNom: false,
                    mimeType: "text/plain; charset=utf-8",
                    modifiedAtMs: 1_700_000_000_500,
                    relativePath: "notes/copy.txt",
                    sizeBytes: 12,
                };
            } else if (
                parsed.pathname === "/api/files/delete" ||
                parsed.pathname === "/api/plugins/files/delete"
            ) {
                responseBody = createEmptyVaultStats();
            } else if (
                parsed.pathname === "/api/folders/delete" ||
                parsed.pathname === "/api/plugins/folders/delete"
            ) {
                responseBody = { deletedEntityCount: 1, folders: [], relativePath: "old" };
            } else if (
                parsed.pathname === "/api/folders/move" ||
                parsed.pathname === "/api/plugins/folders/move"
            ) {
                responseBody = {
                    folders: ["archive/old"],
                    movedEntityCount: 1,
                    newRelativePath: "archive/old",
                    oldRelativePath: "old",
                };
            } else if (parsed.pathname === "/api/plugins/host-permissions") {
                responseBody = {
                    active: true,
                    approvedHostPermissions: body.permissions,
                    enabled: true,
                    hostPermissionsDeclared: true,
                    id: body.pluginId,
                    name: "Files",
                    origin: "external",
                    permissions: ["system_fs:read", "system_fs:write"],
                    required: false,
                    riskLabel: "High (Host access)",
                    riskLevel: "high",
                    status: "active",
                    uiSlots: [],
                    wasmMode: "none",
                };
            }
            return {
                async json() {
                    return responseBody;
                },
                ok: true,
                status: 200,
            };
        },
    });

    // Vault v1 mutations + metadata normalization parity between Tauri and HTTP.
    const tauriCopied = await tauriTransport.copyVaultFile("notes/a.txt", "notes/copy.txt");
    const httpCopied = await httpTransport.copyVaultFile("notes/a.txt", "notes/copy.txt");
    assert.deepEqual(tauriCopied, httpCopied);
    assert.equal(tauriCopied.createdAtMs, 1_700_000_000_000);
    assert.equal(tauriCopied.modifiedAtMs, 1_700_000_000_500);
    assert.equal(tauriCopied.mimeType, "text/plain; charset=utf-8");

    assert.deepEqual(
        await tauriTransport.pluginCopyVaultFile("files", "notes/a.txt", "notes/copy.txt"),
        await httpTransport.pluginCopyVaultFile("files", "notes/a.txt", "notes/copy.txt")
    );
    assert.deepEqual(
        await tauriTransport.deleteVaultFile("notes/copy.txt"),
        await httpTransport.deleteVaultFile("notes/copy.txt")
    );
    assert.deepEqual(
        await tauriTransport.pluginDeleteVaultFile("files", "notes/copy.txt"),
        await httpTransport.pluginDeleteVaultFile("files", "notes/copy.txt")
    );
    assert.deepEqual(
        await tauriTransport.deleteFolder("old", true),
        await httpTransport.deleteFolder("old", true)
    );
    assert.deepEqual(
        await tauriTransport.pluginDeleteFolder("files", "old", true),
        await httpTransport.pluginDeleteFolder("files", "old", true)
    );
    assert.deepEqual(
        await tauriTransport.moveFolder("old", "archive/old"),
        await httpTransport.moveFolder("old", "archive/old")
    );
    assert.deepEqual(
        await tauriTransport.pluginMoveFolder("files", "old", "archive/old"),
        await httpTransport.pluginMoveFolder("files", "old", "archive/old")
    );
    assert.deepEqual(
        await tauriTransport.setPluginHostPermissions("files", ["system_fs:read"]),
        await httpTransport.setPluginHostPermissions("files", ["system_fs:read"])
    );

    // Desktop System-FS methods work over Tauri IPC and are omitted from HTTP transport.
    const desktopCaps = await tauriTransport.pluginSystemFsGetCapabilities("files");
    assert.equal(desktopCaps.canRead, true);
    assert.equal(desktopCaps.canWrite, true);
    assert.equal(desktopCaps.canCreateSymlink, true);
    assert.equal(desktopCaps.canExtract, true);
    assert.equal(desktopCaps.canSetDefaultApp, true);
    assert.equal((await tauriTransport.pluginSystemFsListPlaces("files"))[0].path, "/home/demo");
    const listedDir = await tauriTransport.pluginSystemFsListDirectory("files", "/home/demo");
    assert.equal(listedDir.entries.length, 1);
    assert.equal(listedDir.entries[0].permissionsMode, 0o644);
    const measuredDir = await tauriTransport.pluginSystemFsMeasureDirectorySize("files", "/home/demo", {
        jobId: "measure-1",
    });
    assert.equal(measuredDir.totalBytes, 4096);
    assert.equal(measuredDir.sizeOnDiskBytes, 8192);
    assert.equal(measuredDir.directoryCount, 3);
    assert.equal(measuredDir.fileCount, 12);
    assert.equal(measuredDir.symlinkCount, 1);
    const createdLink = await tauriTransport.pluginSystemFsCreateSymlink(
        "files",
        "/home/demo",
        "hello-link.txt",
        "hello.txt",
        { targetKind: "file" }
    );
    assert.equal(createdLink.isSymlink, true);
    assert.equal(createdLink.symlinkTarget, "hello.txt");
    const updatedPerms = await tauriTransport.pluginSystemFsSetPermissions(
        "files",
        "/home/demo/hello.txt",
        { mode: 0o600 }
    );
    assert.equal(updatedPerms.permissionsMode, 0o600);
    assert.equal(updatedPerms.permissionsText, "rw-------");
    const updatedDefaultApp = await tauriTransport.pluginSystemFsSetDefaultApp(
        "files",
        "/home/demo/hello.txt",
        "org.gnome.TextEditor.desktop"
    );
    assert.equal(updatedDefaultApp.id, "org.gnome.TextEditor.desktop");
    assert.equal(updatedDefaultApp.isDefault, true);
    assert.equal(updatedDefaultApp.mimeType, "text/plain");
    assert.equal((await tauriTransport.pluginSystemFsListTrash("files"))[0].id, "trash-1");
    assert.deepEqual(
        await tauriTransport.pluginSystemFsTrashEntries("files", ["/home/demo/a.txt", "/home/demo/b.txt"]),
        ["trash-created-1", "trash-created-2"]
    );
    assert.equal((await tauriTransport.pluginSystemFsListOpenWithApps("files", "/home/demo/hello.txt"))[0].isDefault, true);
    assert.equal(
        (await tauriTransport.pluginSystemFsCopyEntries("files", ["/home/demo/hello.txt"], "/tmp/dst"))[0].status,
        "ok"
    );
    const extracted = await tauriTransport.pluginSystemFsExtractArchive(
        "files",
        "/home/demo/bundle.zip",
        "/tmp/extracted",
        { conflictPolicy: "rename", subfolderMode: "auto" }
    );
    assert.equal(extracted.destinationPath, "/tmp/extracted");
    assert.equal(extracted.extractedFiles, 1);
    assert.equal(extracted.entries[0].name, "hello.txt");
    assert.equal(await tauriTransport.pluginSystemFsWatchDirectory("files", "/home/demo"), "watch-1");
    assert.equal(await tauriTransport.pluginSystemFsUnwatchDirectory("files", "watch-1"), true);
    assert.equal(await tauriTransport.pluginSystemFsCancelJob("files", "job-1"), true);

    const browserCaps = await httpTransport.pluginSystemFsGetCapabilities("files");
    assert.equal(browserCaps.canRead, false);
    assert.equal(browserCaps.canCreateSymlink, false);
    assert.equal(browserCaps.canExtract, false);
    assert.equal(browserCaps.canSetDefaultApp, false);
    assert.equal(browserCaps.platform, "browser");
    assert.equal(/** @type {any} */ (httpTransport).pluginSystemFsListDirectory, undefined);
    assert.equal(/** @type {any} */ (httpTransport).pluginSystemFsExtractArchive, undefined);
    assert.equal(/** @type {any} */ (httpTransport).pluginSystemFsMeasureDirectorySize, undefined);
    assert.equal(/** @type {any} */ (httpTransport).pluginSystemFsCreateSymlink, undefined);
    assert.equal(/** @type {any} */ (httpTransport).pluginSystemFsSetPermissions, undefined);
    assert.equal(/** @type {any} */ (httpTransport).pluginSystemFsSetDefaultApp, undefined);
    assert.ok(httpRequests.some((req) => req.path === "/api/plugins/host-permissions"));
    assert.ok(tauriCalls.some((call) => call.command === "plugin_system_fs_list_directory"));

    // Verify shell_events maps folder_deleted and system_fs_changed to exact Shell event topics.
    const emitted = [];
    const router = createShellEventController({
        emit(topic, payload) {
            emitted.push({ payload, topic });
        },
        emitAsync: async () => {},
        pluginManager: { reconcileUiPlugins: async () => {}, unloadExternalUiPlugins: () => {} },
        refreshWindowState: async () => ({ available: false, decorated: true, frameMode: "native", maximized: false, platform: "linux" }),
        setPanelOpen: () => {},
        setStatus: () => {},
        setTheme: () => {},
        settingsController: {
            closeSettings() {},
            openSettings() {},
            refreshFileHandlers: async () => [],
            refreshPluginsList: async () => [],
            refreshServerStatus: async () => {},
            registerPluginSection: () => () => {},
            setExternalPluginsPath() {},
            setFileHandlers() {},
            setPluginPolicy() {},
            setPlugins() {},
            setTheme() {},
            setTransport() {},
            setWindowState() {},
        },
        state: {
            activeVaultEpoch: 1,
            lastCoreEventSeq: 0,
            theme: "dark",
            transport: null,
            vaultSnapshot: null,
        },
        vaultController: {
            closeQuickSwitcher() {},
            closeVaultManager() {},
            openQuickSwitcher() {},
            openVaultManager() {},
            refreshVaults: async () => null,
            setCoreVersion() {},
            setFolderPickerAvailable() {},
            setLanguage() {},
            setTransport() {},
            setVaultPath() {},
        },
    });
    router.handleCoreEvent({
        event: { relativePath: "old", type: "folder_deleted" },
        seq: 1,
        source: "ui",
        vaultEpoch: 1,
    });
    router.handleCoreEvent({
        event: { changeKind: "modified", path: "/home/demo", type: "system_fs_changed", watchId: "watch-1" },
        seq: 2,
        source: "watcher",
        vaultEpoch: 1,
    });
    assert.equal(emitted.some((entry) => entry.topic === "core:folder:deleted"), true);
    assert.equal(emitted.some((entry) => entry.topic === "core:fs:changed"), true);
    const fsChanged = emitted.find((entry) => entry.topic === "core:fs:changed");
    assert.equal(fsChanged.payload.event.watchId, "watch-1");
    assert.equal(fsChanged.payload.event.path, "/home/demo");
});

test("App Shell injects deeply frozen context.ui (stratomicon-ui) into UI plugins, nom handlers, and file handlers", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = {
        HTMLElement: documentObject.body.constructor,
        addEventListener() {},
        customElements: documentObject.customElements,
        innerHeight: 800,
        innerWidth: 1200,
        removeEventListener() {},
    };
    const capturedContexts = {
        fileHandler: null,
        nomHandler: null,
        uiPlugin: null,
    };

    const customElementClass = class {
        setPluginContext(pluginContext) {
            if ("nom" in pluginContext) {
                capturedContexts.nomHandler = pluginContext;
            } else {
                capturedContexts.fileHandler = pluginContext;
            }
        }
    };
    documentObject.registerCustomElement("demo-nom-block", customElementClass);
    documentObject.registerCustomElement("demo-file-viewer", customElementClass);

    const uiPluginDescriptor = {
        active: true,
        blockHandlers: [
            { appliesTo: ["*"], directive: "demo_block", priority: 100, tagName: "demo-nom-block" },
        ],
        enabled: true,
        fileHandlers: [
            { extensions: ["demo"], mimeTypes: ["application/x-demo"], mode: "view", priority: 100 },
        ],
        id: "demo-ui-plugin",
        name: "Demo UI plugin",
        origin: "core",
        packageSha256: "a".repeat(64),
        permissions: ["file:read"],
        required: false,
        riskLevel: "medium",
        status: "active",
        ui: { entry: "ui/demo.js", styles: null, tagName: "demo-file-viewer" },
        uiSlots: [{ default: true, icon: "folder", id: "demo-vp", order: 10, placement: "top", region: "window", title: "Demo", windowMode: "multi" }],
        version: "0.1.0",
        wasmMode: "none",
    };

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [uiPluginDescriptor];
        },
    });

    const host = await mountApp({
        documentObject,
        globalObject,
        importPluginModule: async () => ({
            async activate(context) {
                capturedContexts.uiPlugin = context;
                const disposeWindow = context.shell.mountWindowSlot("demo-vp", ({ container }) => {
                    const label = context.ui.dom.createElement(documentObject, "div", {
                        textContent: `UI ${context.ui.version}`,
                    });
                    container.replaceChildren(label);
                });
                const nomHost = documentObject.createElement("div");
                const fileHost = documentObject.createElement("div");
                documentObject.body.append(nomHost, fileHost);
                await context.shell.nomViews.mountBlockView(nomHost, "document", "demo_block", {});
                await context.shell.fileViews.mountPluginHostView(
                    fileHost,
                    {
                        fileName: "sample.demo",
                        handler: uiPluginDescriptor.fileHandlers[0],
                        hasWasm: false,
                        kind: "plugin_handled",
                        pluginId: "demo-ui-plugin",
                        relativePath: "sample.demo",
                        sizeBytes: 12,
                        syncRules: null,
                        uiEntry: "ui/demo.js",
                        uiStyles: null,
                        uiTagName: "demo-file-viewer",
                        wasmEnabled: false,
                    },
                    { transport: context.transport }
                );
                return { dispose: disposeWindow };
            },
        }),
        transport,
    });
    await flushMicrotasks();

    assert.ok(capturedContexts.uiPlugin?.ui, "UI plugin activate(context) must receive context.ui");
    assert.equal(capturedContexts.uiPlugin.ui.version, "1.0.0");
    assert.equal(Object.isFrozen(capturedContexts.uiPlugin.ui), true);
    for (const namespaceKey of [
        "components",
        "dom",
        "overlays",
        "pointerDrag",
        "selection",
        "shortcuts",
        "theme",
    ]) {
        assert.equal(
            Object.isFrozen(capturedContexts.uiPlugin.ui[namespaceKey]),
            true,
            `context.ui.${namespaceKey} must be frozen`
        );
    }
    assert.equal("splitWorkspace" in capturedContexts.uiPlugin.ui, false);
    assert.equal(typeof capturedContexts.uiPlugin.ui.components.createFramedCard, "function");
    assert.equal(typeof capturedContexts.uiPlugin.ui.theme.createStyleScope, "function");
    assert.equal(typeof capturedContexts.uiPlugin.ui.selection.createSelectionState, "function");
    assert.equal(typeof capturedContexts.uiPlugin.ui.pointerDrag.createPointerDragController, "function");
    assert.equal(typeof capturedContexts.uiPlugin.ui.overlays.createOverlayService, "function");
    assert.equal(typeof capturedContexts.uiPlugin.ui.shortcuts.createShortcutManager, "function");
    assert.equal(
        capturedContexts.nomHandler?.ui,
        capturedContexts.uiPlugin.ui,
        "Nom handler Web Component must receive shared frozen context.ui"
    );
    assert.equal(
        capturedContexts.fileHandler?.ui,
        capturedContexts.uiPlugin.ui,
        "File handler Web Component must receive shared frozen context.ui"
    );

    // Verify shell-less handler contexts can use createOverlayService, components, and theme helpers safely.
    const nomOverlay = capturedContexts.nomHandler.ui.overlays.createOverlayService({
        documentObject,
    });
    const confirmPromise = nomOverlay.confirm({ body: "Proceed?", title: "Handler confirm" });
    assert.equal(nomOverlay.isModalOpen(), true);
    documentObject.body.querySelector("[data-skit-dialog-confirm]").click();
    assert.equal(await confirmPromise, true);
    nomOverlay.dispose();

    const nomFramed = capturedContexts.nomHandler.ui.components.createFramedCard(documentObject, {
        chip: "demo",
        embeddedInBlockCard: true,
    });
    assert.equal(nomFramed.root.classList.contains("skit-framed-embedded"), true);

    host.dispose();
});

test("shell overlays avoid synchronous-close popover leaks, close stacked modals top-first on Escape, and respect open popovers", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = { innerHeight: 800, innerWidth: 1200 };
    const overlays = createShellOverlayController({ documentObject, globalObject });
    const anchor = documentObject.createElement("button");
    documentObject.body.appendChild(anchor);

    const baselineListeners = documentObject.listenerCount();
    let syncCleanupCalls = 0;
    overlays.showPopover(
        {
            anchor,
            mount(_container, close) {
                close();
                return () => {
                    syncCleanupCalls += 1;
                };
            },
        },
        "plugin-sync"
    );
    assert.equal(overlays.isPopoverOpen(), false, "synchronously closed popover must not stay open");
    assert.equal(documentObject.body.querySelectorAll(".shell-popover").length, 0);
    assert.equal(
        documentObject.listenerCount(),
        baselineListeners,
        "synchronously closed popover must not leak document listeners"
    );
    assert.equal(syncCleanupCalls, 1);

    // Stacked modals: single Escape closes ONLY the top-most modal; popover on top closes before modal.
    let modal1Closed = false;
    let modal2Closed = false;
    overlays.showDialog(
        {
            body() {
                return () => {
                    modal1Closed = true;
                };
            },
            title: "Modal 1",
        },
        "plugin-a"
    );
    overlays.showDialog(
        {
            body() {
                return () => {
                    modal2Closed = true;
                };
            },
            title: "Modal 2",
        },
        "plugin-a"
    );
    overlays.showPopover(
        {
            anchor,
            mount(container) {
                container.textContent = "Nested popover";
            },
        },
        "plugin-a"
    );

    assert.equal(overlays.isModalOpen(), true);
    assert.equal(overlays.isPopoverOpen(), true);

    // Escape #1 closes only the popover on top.
    documentObject.dispatchEvent(createKeyEvent("Escape"));
    assert.equal(overlays.isPopoverOpen(), false);
    assert.equal(modal2Closed, false, "Escape closing popover must not also close modal 2");
    assert.equal(modal1Closed, false, "Escape closing popover must not also close modal 1");

    // Escape #2 closes only top-most modal 2.
    documentObject.dispatchEvent(createKeyEvent("Escape"));
    assert.equal(modal2Closed, true);
    assert.equal(modal1Closed, false, "single Escape must close only top-most stacked modal");
    assert.equal(overlays.isModalOpen(), true);

    // Escape #3 closes bottom modal 1.
    documentObject.dispatchEvent(createKeyEvent("Escape"));
    assert.equal(modal1Closed, true);
    assert.equal(overlays.isModalOpen(), false);

    overlays.dispose();
});

test("context menu uses passive scroll capture and ignores scroll events originating inside the menu", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const globalObject = { innerHeight: 700, innerWidth: 1000 };
    const listenerRegistrations = [];
    const origAdd = documentObject.addEventListener.bind(documentObject);
    documentObject.addEventListener = (type, handler, opts) => {
        listenerRegistrations.push({ opts, type });
        return origAdd(type, handler, opts);
    };

    const controller = createContextMenu({ documentObject, globalObject });
    const scrollReg = listenerRegistrations.find((entry) => entry.type === "scroll");
    assert.ok(scrollReg, "context menu must register scroll listener");
    assert.equal(scrollReg.opts?.capture, true);
    assert.equal(scrollReg.opts?.passive, true, "scroll capture listener must be passive");

    controller.open(40, 40, [{ label: "Item 1" }, { label: "Item 2" }]);
    const menuItem = documentObject.body.querySelector(".context-menu-item");
    assert.equal(controller.isOpen(), true);

    // Scroll originating inside the menu must NOT dismiss the menu.
    documentObject.dispatchEvent({ target: menuItem, type: "scroll" });
    assert.equal(controller.isOpen(), true, "scrolling inside a tall context menu must keep it open");

    // Scroll originating outside the menu MUST dismiss it.
    const outside = documentObject.createElement("div");
    documentObject.body.appendChild(outside);
    documentObject.dispatchEvent({ target: outside, type: "scroll" });
    assert.equal(controller.isOpen(), false, "scrolling outside context menu must dismiss it");

    controller.dispose();
});

test("systemFs binds cancelJob for read, write, or trash and mirrors exact host-enabled methods into external iframes", async () => {
    const cancelCalls = [];
    const extractCalls = [];
    const desktopTransport = {
        kind: "tauri",
        async pluginSystemFsCancelJob(pluginId, jobId) {
            cancelCalls.push({ jobId, pluginId });
            return true;
        },
        async pluginSystemFsCreateDirectory(pluginId, parentPath, name) {
            return { name, path: `${parentPath}/${name}` };
        },
        async pluginSystemFsExtractArchive(pluginId, archivePath, targetDir, options) {
            extractCalls.push({ archivePath, options, pluginId, targetDir });
            return {
                destinationPath: targetDir,
                entries: [],
                extractedDirs: 1,
                extractedFiles: 2,
                skippedEntries: 0,
                totalBytes: 64,
                truncated: false,
            };
        },
        async pluginSystemFsGetCapabilities() {
            return {
                canChmod: false,
                canCompress: false,
                canExtract: true,
                canOpenTerminal: false,
                canOpenWith: false,
                canRead: false,
                canRecents: false,
                canTrash: true,
                canWatch: false,
                canWrite: true,
                pathSeparator: "/",
                platform: "linux",
            };
        },
        async pluginSystemFsListDirectory() {
            return { entries: [], parentPath: null, path: "/", truncated: false };
        },
        async pluginSystemFsListTrash() {
            return [];
        },
        async pluginSystemFsOpenTerminal() {
            return null;
        },
    };

    const writeOnlyPlugin = {
        approvedHostPermissions: ["system_fs:write"],
        id: "write-only",
        origin: "external",
        permissions: ["system_fs:write"],
    };
    const writeOnlyApi = createScopedPluginSystemFsApi(desktopTransport, writeOnlyPlugin);
    assert.equal(typeof writeOnlyApi.cancelJob, "function", "write-only plugin must have cancelJob");
    assert.equal(await writeOnlyApi.cancelJob("job-write"), true);

    const trashOnlyPlugin = {
        approvedHostPermissions: ["system_fs:trash"],
        id: "trash-only",
        origin: "external",
        permissions: ["system_fs:trash"],
    };
    const trashOnlyApi = createScopedPluginSystemFsApi(desktopTransport, trashOnlyPlugin);
    assert.equal(typeof trashOnlyApi.cancelJob, "function", "trash-only plugin must have cancelJob");
    assert.equal(await trashOnlyApi.cancelJob("job-trash"), true);

    const launchOnlyPlugin = {
        approvedHostPermissions: ["os:launch"],
        id: "launch-only",
        origin: "external",
        permissions: ["os:launch"],
    };
    const launchOnlyApi = createScopedPluginSystemFsApi(desktopTransport, launchOnlyPlugin);
    assert.equal(launchOnlyApi.cancelJob, undefined, "os:launch-only plugin must not get cancelJob");
    assert.deepEqual(cancelCalls, [
        { jobId: "job-write", pluginId: "write-only" },
        { jobId: "job-trash", pluginId: "trash-only" },
    ]);

    // External iframe feature-detection must mirror host-enabled scopedSystemFs methods exactly
    // (e.g. HTTP transport exposes only getCapabilities even if system_fs:read was approved).
    const doc = createMockDocumentFromIndexHtml();
    const httpContainer = doc.createElement("div");
    const desktopContainer = doc.createElement("div");
    doc.body.append(httpContainer, desktopContainer);

    const observedHttpKeys = [];
    const observedDesktopKeys = [];
    let iframeExtractOutcome = null;
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-http-sysfs": {
                activate(ctx) {
                    observedHttpKeys.push(...Object.keys(ctx.systemFs).sort());
                    return { dispose() {} };
                },
            },
            "ext-write-sysfs": {
                async activate(ctx) {
                    observedDesktopKeys.push(...Object.keys(ctx.systemFs).sort());
                    iframeExtractOutcome = await ctx.systemFs.extractArchive(
                        "/tmp/archive.tar.gz",
                        "/tmp/out",
                        { conflictPolicy: "skip", subfolderMode: "always" }
                    );
                    return { dispose() {} };
                },
            },
        },
    });

    const httpHandle = mountSandboxedPluginIframe(httpContainer, {
        documentObject: doc,
        entrySource: "mock-http-sysfs",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: {
            approvedHostPermissions: ["system_fs:read"],
            id: "ext-http-sysfs",
            origin: "external",
            permissions: ["system_fs:read"],
        },
        surface: "window",
        transport: { kind: "http" },
    });
    const desktopHandle = mountSandboxedPluginIframe(desktopContainer, {
        documentObject: doc,
        entrySource: "mock-desktop-sysfs",
        globalObject: harness.globalObject,
        isAuthorizedInteractive: () => true,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: {
            approvedHostPermissions: ["system_fs:write", "system_fs:trash"],
            id: "ext-write-sysfs",
            origin: "external",
            permissions: ["system_fs:write"],
        },
        surface: "window",
        transport: desktopTransport,
    });

    try {
        await Promise.all([httpHandle.ready, desktopHandle.ready]);
        await settleSandboxMessages();
        assert.deepEqual(
            observedHttpKeys,
            ["getCapabilities"],
            "HTTP transport must not expose desktop systemFs methods inside external iframe"
        );
        assert.deepEqual(
            observedDesktopKeys,
            ["cancelJob", "createDirectory", "extractArchive", "getCapabilities"],
            "desktop external iframe must expose exact declared+approved+host-supported systemFs methods"
        );
        assert.deepEqual(extractCalls, [
            {
                archivePath: "/tmp/archive.tar.gz",
                options: { conflictPolicy: "skip", subfolderMode: "always" },
                pluginId: "ext-write-sysfs",
                targetDir: "/tmp/out",
            },
        ]);
        assert.equal(iframeExtractOutcome?.extractedFiles, 2);
    } finally {
        await httpHandle.disposeAsync();
        await desktopHandle.disposeAsync();
    }
});

test("pluginSystemFsTrashEntries normalizes created Trash IDs across Tauri, scoped API, and sandboxed iframe RPC", async (t) => {
    let nextTrashPayload = ["/trash/info/a.txt.trashinfo", "/trash/info/b.txt.trashinfo"];
    const restoredBatches = [];
    const tauriTransport = createTauriTransport({
        core: {
            invoke: async (command, args) => {
                if (command === "plugin_system_fs_trash_entries") {
                    return nextTrashPayload;
                }
                if (command === "plugin_system_fs_restore_trash_entries") {
                    restoredBatches.push(args.ids);
                    return null;
                }
                if (command === "plugin_system_fs_get_capabilities") {
                    return {
                        canChmod: false,
                        canCompress: false,
                        canOpenTerminal: false,
                        canOpenWith: false,
                        canRead: false,
                        canRecents: false,
                        canTrash: true,
                        canWatch: false,
                        canWrite: false,
                        pathSeparator: "/",
                        platform: "linux",
                    };
                }
                throw new Error(`Unexpected Tauri command: ${command}`);
            },
        },
    });

    const createdIds = await tauriTransport.pluginSystemFsTrashEntries("ext-files", [
        "/home/demo/a.txt",
        "/home/demo/b.txt",
    ]);
    assert.deepEqual(createdIds, ["/trash/info/a.txt.trashinfo", "/trash/info/b.txt.trashinfo"]);

    // Empty array is valid when backend degrades gracefully without captured IDs.
    nextTrashPayload = [];
    assert.deepEqual(
        await tauriTransport.pluginSystemFsTrashEntries("ext-files", ["/home/demo/a.txt"]),
        []
    );

    // Malformed payloads (null, non-array, non-string element, empty/whitespace string) must fail strictly.
    for (const invalidPayload of [null, "trash-1", [123], [""], ["   "], ["valid-id", null]]) {
        nextTrashPayload = /** @type {any} */ (invalidPayload);
        await assert.rejects(
            () => tauriTransport.pluginSystemFsTrashEntries("ext-files", ["/home/demo/a.txt"]),
            (err) => err instanceof TransportError && err.code === "invalid_response"
        );
    }

    // Scoped API and sandboxed external iframe RPC forward created Trash IDs into undo restore.
    nextTrashPayload = ["undo-id-1", "undo-id-2"];
    const plugin = {
        approvedHostPermissions: ["system_fs:trash"],
        id: "ext-files",
        origin: "external",
        permissions: ["system_fs:trash"],
    };
    const scopedSystemFs = createScopedPluginSystemFsApi(tauriTransport, plugin);
    const scopedIds = await scopedSystemFs.trashEntries(["/home/demo/a.txt", "/home/demo/b.txt"]);
    assert.deepEqual(scopedIds, ["undo-id-1", "undo-id-2"]);

    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    doc.body.append(container);
    const iframeUndoResults = [];
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-files": {
                async activate(ctx) {
                    const ids = await ctx.systemFs.trashEntries(["/home/demo/c.txt"]);
                    iframeUndoResults.push(ids);
                    await ctx.systemFs.restoreTrashEntries(ids);
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });
    nextTrashPayload = ["iframe-undo-id-1"];
    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "mock-ext-files-trash",
        globalObject: harness.globalObject,
        isAuthorizedInteractive: () => true,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin,
        surface: "window",
        transport: tauriTransport,
    });
    t.after(async () => {
        await handle.disposeAsync();
    });

    await handle.ready;
    await settleSandboxMessages();
    assert.deepEqual(iframeUndoResults, [["iframe-undo-id-1"]]);
    assert.deepEqual(restoredBatches, [["iframe-undo-id-1"]]);
});

test("Tauri transport normalizes stratomicon://system-fs-job-progress, enforces per-plugin isolation, and disposes listeners", async (t) => {
    const channelHandlers = new Map();
    let unlistenCalls = 0;
    const tauriGlobal = {
        core: {
            invoke: async () => null,
        },
        event: {
            listen: async (channel, callback) => {
                channelHandlers.set(channel, callback);
                return () => {
                    unlistenCalls += 1;
                    channelHandlers.delete(channel);
                };
            },
        },
    };

    const tauriTransport = createTauriTransport(tauriGlobal);
    const received = [];
    const unsubscribe = tauriTransport.subscribeSystemFsJobProgress((event) => {
        received.push(event);
    });
    await flushMicrotasks();

    const listener = channelHandlers.get("stratomicon://system-fs-job-progress");
    assert.equal(typeof listener, "function", "Tauri transport must listen on stratomicon://system-fs-job-progress");

    listener({
        payload: {
            bytesDone: 32_768,
            bytesTotal: 65_536,
            currentPath: "/home/demo/report.bin",
            errorCode: null,
            indeterminate: false,
            itemsDone: 1,
            itemsTotal: 2,
            jobId: "copy-job-1",
            operation: "copy",
            phase: "running",
            pluginId: "plugin-alpha",
        },
    });
    // Malformed payloads must be isolated without breaking subsequent valid updates.
    listener({ payload: { jobId: "", operation: "invalid", phase: "running", pluginId: "plugin-alpha" } });
    listener({
        payload: {
            bytesDone: 65_536,
            bytesTotal: 65_536,
            currentPath: null,
            errorCode: null,
            indeterminate: false,
            itemsDone: 2,
            itemsTotal: 2,
            jobId: "copy-job-1",
            operation: "copy",
            phase: "completed",
            pluginId: "plugin-alpha",
        },
    });

    assert.equal(received.length, 2, "valid progress events must normalize and isolate malformed frames");
    assert.deepEqual(received[0], {
        bytesDone: 32_768,
        bytesTotal: 65_536,
        currentPath: "/home/demo/report.bin",
        errorCode: null,
        indeterminate: false,
        itemsDone: 1,
        itemsTotal: 2,
        jobId: "copy-job-1",
        operation: "copy",
        phase: "running",
        pluginId: "plugin-alpha",
    });
    assert.equal(received[1].phase, "completed");

    unsubscribe();
    assert.equal(unlistenCalls, 1, "unsubscribe must release Tauri unlisten handle cleanly");

    // HTTP transport provides no-op stub and omits onJobProgress from context.systemFs.
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:4321",
        fetchFunction: async () => ({ json: async () => ({}), ok: true, status: 200 }),
    });
    const httpUnsub = httpTransport.subscribeSystemFsJobProgress(() => {});
    assert.equal(typeof httpUnsub, "function");
    httpUnsub();
    const httpApi = createScopedPluginSystemFsApi(httpTransport, {
        approvedHostPermissions: ["system_fs:read", "system_fs:write"],
        id: "plugin-alpha",
        origin: "external",
        permissions: ["system_fs:read", "system_fs:write"],
    });
    assert.equal(httpApi.onJobProgress, undefined, "HTTP transport must never expose context.systemFs.onJobProgress");

    // Reserved topic guard blocks forging system-fs:* events.
    assert.equal(isReservedShellEventTopic("system-fs:job-progress"), true);
    assert.equal(isReservedShellEventTopic("system-fs:custom"), true);

    // Core Shell host end-to-end: strict per-plugin isolation, live permission revocation, and dispose.
    let progressStreamHandler = null;
    let coreEventHandler = null;
    let streamDisposed = 0;
    let corePlugins = [
        {
            active: true,
            approvedHostPermissions: ["system_fs:write"],
            enabled: true,
            id: "core-alpha",
            name: "Core Alpha",
            origin: "core",
            permissions: ["system_fs:write"],
            status: "active",
            ui: { entry: "ui/alpha.js", styles: null, tagName: null },
            uiSlots: [],
            version: "0.1.0",
        },
        {
            active: true,
            approvedHostPermissions: ["system_fs:read"],
            enabled: true,
            id: "core-beta",
            name: "Core Beta",
            origin: "core",
            permissions: ["system_fs:read"],
            status: "active",
            ui: { entry: "ui/beta.js", styles: null, tagName: null },
            uiSlots: [],
            version: "0.1.0",
        },
    ];
    const baseTransport = createSkeletonTransport({
        listPlugins: async () => corePlugins.map((entry) => ({ ...entry })),
    });
    const desktopShellTransport = {
        ...baseTransport,
        pluginSystemFsCancelJob: async () => true,
        subscribeEvents(handler) {
            coreEventHandler = handler;
            return () => {
                coreEventHandler = null;
            };
        },
        subscribeSystemFsJobProgress(handler) {
            progressStreamHandler = handler;
            return () => {
                streamDisposed += 1;
                progressStreamHandler = null;
            };
        },
    };

    const alphaViaMethod = [];
    const alphaViaShell = [];
    const betaViaMethod = [];
    const betaViaShell = [];
    let forgedTopicBlocked = false;
    const doc = createMockDocumentFromIndexHtml();
    const app = mountApp({
        documentObject: doc,
        globalObject: doc.defaultView ?? globalThis,
        importPluginModule: async (url) => {
            if (url.includes("core-alpha")) {
                return {
                    activate(ctx) {
                        assert.equal(typeof ctx.systemFs.onJobProgress, "function");
                        ctx.systemFs.onJobProgress((ev) => alphaViaMethod.push(ev));
                        ctx.shell.on("system-fs:job-progress", (ev) => alphaViaShell.push(ev));
                        try {
                            ctx.shell.emit("system-fs:job-progress", { jobId: "forged" });
                        } catch {
                            forgedTopicBlocked = true;
                        }
                        return { dispose() {} };
                    },
                };
            }
            return {
                activate(ctx) {
                    assert.equal(typeof ctx.systemFs.onJobProgress, "function");
                    ctx.systemFs.onJobProgress((ev) => betaViaMethod.push(ev));
                    ctx.shell.on("system-fs:job-progress", (ev) => betaViaShell.push(ev));
                    return { dispose() {} };
                },
            };
        },
        transport: desktopShellTransport,
    });
    t.after(() => app.dispose());
    await app.ready;

    assert.equal(forgedTopicBlocked, true, "plugins must not forge reserved system-fs:job-progress events");
    assert.equal(typeof progressStreamHandler, "function", "Shell host must subscribe to job progress stream");

    progressStreamHandler({
        bytesDone: 512,
        bytesTotal: 1_024,
        currentPath: "/home/demo/doc.pdf",
        errorCode: null,
        indeterminate: false,
        itemsDone: 1,
        itemsTotal: 2,
        jobId: "alpha-job-1",
        operation: "copy",
        phase: "running",
        pluginId: "core-alpha",
    });

    assert.equal(alphaViaMethod.length, 1, "owning plugin must receive job progress via onJobProgress");
    assert.equal(alphaViaShell.length, 1, "owning plugin must receive job progress via shell.on");
    assert.equal(betaViaMethod.length, 0, "sibling plugin must never observe another plugin's job progress");
    assert.equal(betaViaShell.length, 0, "sibling plugin shell.on must never observe another plugin's job progress");
    assert.equal(Object.hasOwn(alphaViaMethod[0], "pluginId"), false, "host-routing pluginId must be stripped");
    assert.equal(Object.isFrozen(alphaViaMethod[0]), true, "delivered progress payload must be frozen");
    assert.equal(alphaViaMethod[0].jobId, "alpha-job-1");
    assert.equal(alphaViaMethod[0].bytesDone, 512);

    // Inactive descriptor must be denied even when approvedHostPermissions remain listed.
    assert.equal(
        projectSystemFsJobProgressForPlugin(
            {
                bytesDone: 10,
                bytesTotal: 10,
                currentPath: null,
                errorCode: null,
                indeterminate: false,
                itemsDone: 1,
                itemsTotal: 1,
                jobId: "inactive-job",
                operation: "copy",
                phase: "completed",
                pluginId: "core-alpha",
            },
            {
                active: false,
                approvedHostPermissions: ["system_fs:write"],
                id: "core-alpha",
                permissions: ["system_fs:write"],
            }
        ),
        null,
        "inactive plugin descriptor must never observe job progress"
    );

    // Revoking host permissions via plugins_changed immediately blocks subsequent progress delivery.
    corePlugins = corePlugins.map((entry) =>
        entry.id === "core-alpha" ? { ...entry, approvedHostPermissions: [] } : entry
    );
    coreEventHandler?.({
        event: { type: "plugins_changed" },
        seq: 1,
        source: "core",
        vaultEpoch: 0,
    });
    await flushMicrotasks();
    await flushMicrotasks();
    progressStreamHandler({
        bytesDone: 1_024,
        bytesTotal: 1_024,
        currentPath: null,
        errorCode: null,
        indeterminate: false,
        itemsDone: 2,
        itemsTotal: 2,
        jobId: "alpha-job-1",
        operation: "copy",
        phase: "completed",
        pluginId: "core-alpha",
    });
    assert.equal(alphaViaMethod.length, 1, "revoked plugin must not receive further job progress via onJobProgress");
    assert.equal(alphaViaShell.length, 1, "revoked plugin must not receive further job progress via shell.on");

    app.dispose();
    assert.equal(streamDisposed, 1, "Shell host disposal must unsubscribe systemFsJobProgressUnsubscribe");
});
