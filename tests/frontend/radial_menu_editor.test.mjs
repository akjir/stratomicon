// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
import {
    buildDefaultCustomRadialConfig,
    resolveCustomRadialProfile,
} from "../../frontend/shared/radial_menu_config.js";
import { createShellActionRegistry } from "../../frontend/shell/action_registry.js";
import { createShellContextMenuHost } from "../../frontend/shell/context_menu_host.js";
import { createShellApiForPlugin } from "../../frontend/shell/plugin_api.js";
import { queryShellElements } from "../../frontend/shell/dom.js";
import {
    normalizeSettingsReadResult,
    normalizeSettingsScopeSnapshot,
} from "../../frontend/transport/norm_config_plugins.js";
import { createRadialMenuEditorController } from "../../frontend/views/radial_menu_editor.js";
import { createShellSettingsController } from "../../frontend/views/settings.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    createMockGlobalObject,
    waitForCondition,
} from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

function makeSampleActions() {
    return [
        {
            category: "Shell",
            contexts: ["global"],
            danger: false,
            icon: "settings",
            id: "shell:open-settings",
            isBuiltIn: true,
            pluginId: null,
            shortLabel: "Settings",
            shortcut: "Ctrl+,",
            title: "Open settings",
        },
        {
            category: "Shell",
            contexts: ["global"],
            danger: false,
            icon: "sun",
            id: "shell:toggle-theme",
            isBuiltIn: true,
            pluginId: null,
            shortLabel: "Theme",
            shortcut: "",
            title: "Toggle theme",
        },
        {
            category: "Documents",
            contexts: ["nom-entity"],
            danger: true,
            icon: "trash",
            id: "app-docs:entity-delete",
            isBuiltIn: false,
            pluginId: "app-docs",
            shortLabel: "Delete",
            shortcut: "",
            title: "Delete document",
        },
    ];
}

test("normalizeSettingsReadResult and normalizeSettingsScopeSnapshot sanitize global:context-menus profiles and strip prototype keys", () => {
    const emptyRead = normalizeSettingsReadResult(
        { entries: {}, value: null, view: "device" },
        "http"
    );
    assert.deepEqual({ ...emptyRead.entries }, {});
    assert.equal(emptyRead.value, null);
    assert.equal(emptyRead.view, "device");

    const payloadWithProto = JSON.parse(
        JSON.stringify({
            entries: {
                profiles: {
                    __proto__: { items: [{ id: "bad", kind: "context_slot" }] },
                    custom: {
                        items: [
                            {
                                actionId: "shell:open-settings",
                                angle: 270,
                                icon: "settings",
                                id: "n1",
                                kind: "action",
                                label: "Settings",
                                shortLabel: "Settings",
                            },
                            {
                                children: [
                                    {
                                        id: "c1",
                                        kind: "context_slot",
                                        label: "Context",
                                    },
                                ],
                                id: "sub1",
                                kind: "submenu",
                                label: "Tools",
                            },
                        ],
                    },
                },
                version: 1,
            },
            value: null,
            view: "device",
        })
    );

    const normalized = normalizeSettingsReadResult(payloadWithProto, "tauri");
    assert.equal(normalized.entries.version, 1);
    assert.equal(Object.hasOwn(normalized.entries.profiles ?? {}, "__proto__"), false);
    assert.equal(Object.hasOwn(normalized.entries.profiles ?? {}, "custom"), true);
    assert.equal(normalized.entries.profiles.custom.items.length, 2);
    assert.equal(normalized.entries.profiles.custom.items[0].angle, 270);
    assert.equal(normalized.entries.profiles.custom.items[1].children?.length, 1);

    const scopeSnap = normalizeSettingsScopeSnapshot(
        {
            bucket: "device",
            bucketEntries: { profiles: normalized.entries.profiles, version: 1 },
            effectiveEntries: { profiles: normalized.entries.profiles, version: 1 },
            scope: { kind: "global", name: "context-menus" },
        },
        "http"
    );
    assert.equal(scopeSnap.bucket, "device");
    assert.deepEqual(scopeSnap.scope, { kind: "global", name: "context-menus" });
    assert.equal(scopeSnap.effectiveEntries.version, 1);

    assert.throws(
        () => normalizeSettingsReadResult({ entries: {}, value: null, view: "invalid_view" }, "http"),
        /invalid settings read result/i
    );
});

test("resolveCustomRadialProfile preserves pinned angles, binds live target items, expands context_slot, and skips unavailable items", () => {
    const executed = [];
    const actionsById = new Map(makeSampleActions().map((entry) => [entry.id, entry]));

    const profile = {
        items: [
            {
                actionId: "shell:toggle-theme",
                angle: 270,
                id: "n-theme",
                kind: "action",
                label: "Switch theme",
                shortLabel: "Theme",
            },
            {
                actionId: "app-docs:entity-delete",
                angle: 90,
                id: "n-delete",
                kind: "action",
                label: "Remove doc",
                shortLabel: "Remove",
            },
            {
                actionId: "disabled-plugin:missing-action",
                id: "n-missing",
                kind: "action",
                label: "Missing",
            },
            {
                id: "n-ctx",
                kind: "context_slot",
                label: "Context",
            },
            {
                children: [
                    {
                        actionId: "disabled-plugin:only-child",
                        id: "n-dead-child",
                        kind: "action",
                        label: "Dead",
                    },
                ],
                id: "n-empty-sub",
                kind: "submenu",
                label: "Empty submenu",
            },
            {
                children: [
                    {
                        actionId: "shell:open-settings",
                        id: "n-sub-settings",
                        kind: "action",
                        label: "Settings",
                    },
                ],
                id: "n-live-sub",
                kind: "submenu",
                label: "More",
            },
        ],
    };

    // Without targetItems: context_slot, contextual-only action, missing action, and empty submenu are skipped.
    const blankResolved = resolveCustomRadialProfile(profile, {
        actionsById,
        executeAction: (actionId) => executed.push(`global:${actionId}`),
        targetItems: [],
    });
    assert.deepEqual(
        blankResolved.map((entry) => entry.actionId),
        ["shell:toggle-theme", "shell:custom-submenu:n-live-sub"]
    );
    assert.equal(blankResolved[0].angle, 270);
    assert.equal(blankResolved[0].label, "Switch theme");
    blankResolved[0].onSelect?.();
    assert.deepEqual(executed, ["global:shell:toggle-theme"]);

    // With live targetItems: contextual action binds directly to live target closure, and context_slot expands.
    const entityTargetItems = [
        {
            actionId: "app-docs:entity-delete",
            danger: true,
            icon: "trash",
            label: "Delete document",
            onSelect: () => executed.push("target:delete:Doc1234567"),
            shortLabel: "Delete",
        },
        {
            actionId: "app-docs:entity-rename",
            icon: "edit",
            label: "Rename document",
            onSelect: () => executed.push("target:rename:Doc1234567"),
            shortLabel: "Rename",
        },
    ];
    const contextResolved = resolveCustomRadialProfile(profile, {
        actionsById,
        executeAction: (actionId) => executed.push(`global:${actionId}`),
        targetItems: entityTargetItems,
    });
    assert.deepEqual(
        contextResolved.map((entry) => entry.actionId),
        [
            "shell:toggle-theme",
            "app-docs:entity-delete",
            "shell:custom-context:n-ctx",
            "shell:custom-submenu:n-live-sub",
        ]
    );
    assert.equal(contextResolved[1].angle, 90);
    assert.equal(contextResolved[1].label, "Remove doc");
    assert.equal(contextResolved[1].shortLabel, "Remove");
    assert.equal(contextResolved[2].children?.length, 2);
    contextResolved[1].onSelect?.();
    assert.equal(executed.includes("target:delete:Doc1234567"), true);

    // Preview mode (`allowNonGlobalFallback: true`) retains non-global actions even with empty targetItems.
    const previewResolved = resolveCustomRadialProfile(profile, {
        actionsById,
        allowNonGlobalFallback: true,
        executeAction: (actionId) => executed.push(`preview:${actionId}`),
        targetItems: [],
    });
    assert.equal(
        previewResolved.some((entry) => entry.actionId === "app-docs:entity-delete"),
        true
    );
});

test("createRadialMenuEditorController edits slices, enforces 8-slice limit, drills submenus, preserves unavailable actions, previews, saves, and resets", async (t) => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    const notifications = [];
    const savedConfigs = [];
    const previewedRings = [];
    let resetCalls = 0;

    const initialConfig = {
        profiles: {
            custom: {
                items: [
                    {
                        actionId: "ext-offline:legacy-cmd",
                        angle: 270,
                        id: "slice-offline",
                        kind: "action",
                        label: "Offline plugin action",
                        shortLabel: "Offline",
                    },
                ],
            },
        },
        version: 1,
    };

    const controller = createRadialMenuEditorController({
        container,
        documentObject,
        getAvailableActions: () => makeSampleActions(),
        getCustomMenus: () => initialConfig,
        onConfirmAction: async () => true,
        onNotify: (message, tone) => notifications.push({ message, tone }),
        onPreviewMenu: (items) => previewedRings.push(items),
        onResetContextMenus: async () => {
            resetCalls += 1;
            return { config: null, updatedUtc: null };
        },
        onSaveContextMenus: async (config) => {
            savedConfigs.push(config);
            return { config, updatedUtc: "2026-12-29T21:00:00Z" };
        },
    });
    t.after(() => controller.dispose());

    // Unavailable plugin action stays selectable and preserved without silent corruption.
    const actionSelect = container.querySelector('[data-testid="radial-editor-action-select"]');
    assert.equal(actionSelect !== null, true);
    const unavailableOptionTexts = [...actionSelect.children].map((opt) => opt.textContent);
    assert.equal(
        unavailableOptionTexts.some((text) => text.includes("[Unavailable] ext-offline:legacy-cmd")),
        true
    );

    // Add a submenu, edit its label and pinned angle, then drill into it and add an action.
    container.querySelector('[data-testid="radial-editor-add-submenu"]').dispatchEvent({ type: "click" });
    const labelInput = container.querySelector('[data-testid="radial-editor-label-input"]');
    labelInput.value = "Quick tools";
    labelInput.dispatchEvent({ type: "change" });
    const angleSelect = container.querySelector('[data-testid="radial-editor-angle-select"]');
    angleSelect.value = "90";
    angleSelect.dispatchEvent({ type: "change" });

    container.querySelector('[data-testid="radial-editor-open-submenu"]').dispatchEvent({ type: "click" });
    container.querySelector('[data-testid="radial-editor-add-action"]').dispatchEvent({ type: "click" });

    // Navigate back to Root via first breadcrumb button.
    const rootCrumb = container.querySelector(".radial-editor-crumb");
    assert.equal(rootCrumb !== null, true);
    rootCrumb.dispatchEvent({ type: "click" });

    // Add slices until 8-slice ring limit is reached and verify add buttons disable.
    for (let count = 0; count < 6; count += 1) {
        container.querySelector('[data-testid="radial-editor-add-context"]').dispatchEvent({ type: "click" });
    }
    assert.equal(
        container.querySelector('[data-testid="radial-editor-add-action"]').disabled,
        true
    );
    assert.equal(
        container.querySelector('[data-testid="radial-editor-add-submenu"]').disabled,
        true
    );

    // Trigger Preview live menu.
    container.querySelector('[data-testid="radial-editor-preview-btn"]').dispatchEvent({ type: "click" });
    assert.equal(previewedRings.length, 1);
    assert.equal(previewedRings[0].length > 0, true);

    // Switch to nom-entity profile (leave empty to confirm Save prunes empty non-custom profiles).
    const profileSelect = container.querySelector('[data-testid="radial-editor-profile-select"]');
    profileSelect.value = "nom-entity";
    profileSelect.dispatchEvent({ type: "change" });

    // Save changes and inspect persisted payload.
    container.querySelector('[data-testid="radial-editor-save-btn"]').dispatchEvent({ type: "click" });
    await waitForCondition(() => savedConfigs.length === 1, "save callback must complete");
    assert.equal(savedConfigs[0].version, 1);
    assert.equal(Object.hasOwn(savedConfigs[0].profiles, "nom-entity"), false);
    assert.equal(savedConfigs[0].profiles.custom.items.length, 8);
    assert.equal(savedConfigs[0].profiles.custom.items[0].actionId, "ext-offline:legacy-cmd");
    assert.equal(savedConfigs[0].profiles.custom.items[1].label, "Quick tools");
    assert.equal(savedConfigs[0].profiles.custom.items[1].angle, 90);
    assert.equal(savedConfigs[0].profiles.custom.items[1].children?.length, 1);

    // Reset to default restores the built-in curated custom profile.
    container.querySelector('[data-testid="radial-editor-reset-btn"]').dispatchEvent({ type: "click" });
    await waitForCondition(() => resetCalls === 1, "reset callback must complete");
    const defaultCount = buildDefaultCustomRadialConfig().profiles.custom.items.length;
    const countBadgeText = container.querySelector(".radial-editor-count-badge")?.textContent ?? "";
    assert.equal(countBadgeText.startsWith(`${defaultCount} / 8`), true);

    // Dispose clears container safely.
    controller.dispose();
    assert.equal(container.children.length, 0);
});

test("createShellContextMenuHost consumes saved custom and per-context profiles and opens live preview", (t) => {
    const documentObject = createMockDocument();
    const globalObject = createMockGlobalObject();
    const registry = createShellActionRegistry();
    const invoked = [];

    registry.registerAction(
        null,
        {
            category: "Shell",
            icon: "sun",
            id: "shell:toggle-theme",
            run: () => invoked.push("shell:toggle-theme"),
            shortLabel: "Theme",
            title: "Toggle theme",
        },
        { isBuiltIn: true }
    );

    let mode = "radial_default";
    let customMenus = {
        profiles: {
            custom: {
                items: [
                    {
                        actionId: "shell:toggle-theme",
                        angle: 270,
                        id: "c-theme",
                        kind: "action",
                        label: "Custom theme",
                        shortLabel: "Theme",
                    },
                ],
            },
            "nom-entity": {
                items: [
                    {
                        actionId: "app-docs:entity-rename",
                        angle: 0,
                        id: "e-rename",
                        kind: "action",
                        label: "Quick rename",
                        shortLabel: "Rename",
                    },
                    {
                        actionId: "shell:toggle-theme",
                        angle: 180,
                        id: "e-theme",
                        kind: "action",
                        label: "Theme",
                        shortLabel: "Theme",
                    },
                ],
            },
        },
        version: 1,
    };

    const host = createShellContextMenuHost({
        commandRegistry: registry,
        documentObject,
        getContextMenuMode: () => mode,
        getCustomMenus: () => customMenus,
        getRadialMarkingMode: () => true,
        getRadialMenuTrigger: () => "ctrl+right-click",
        globalObject,
    });
    t.after(() => host.dispose());

    // 1. radial_default with contextKind="nom-entity" uses saved nom-entity profile and binds live rename closure.
    const entityItems = [
        {
            actionId: "app-docs:entity-rename",
            icon: "edit",
            label: "Rename document",
            onSelect: () => invoked.push("entity:rename:Doc01"),
            shortLabel: "Rename",
        },
    ];
    host.open(
        300,
        240,
        entityItems,
        "app-docs",
        { altKey: false, buttons: 2, ctrlKey: false, metaKey: false, shiftKey: false, source: "contextmenu" },
        "nom-entity"
    );
    assert.equal(host.isOpen(), true);
    assert.equal(host.getActivePresentation(), "radial");
    const radialButtons = documentObject.body.querySelectorAll(".radial-menu-node");
    assert.equal(radialButtons.length, 2);
    const renameButton = radialButtons.find((btn) => btn.textContent.includes("Rename"));
    assert.equal(renameButton !== undefined, true);
    renameButton.dispatchEvent({ type: "click" });
    assert.deepEqual(invoked, ["entity:rename:Doc01"]);

    // 2. Shift+Right-Click in radial_default still falls back to classic list menu.
    host.open(
        300,
        240,
        entityItems,
        "app-docs",
        { altKey: false, buttons: 2, ctrlKey: false, metaKey: false, shiftKey: true, source: "contextmenu" },
        "nom-entity"
    );
    assert.equal(host.getActivePresentation(), "classic");
    host.close();

    // 3. radial_trigger + matching Ctrl+Right-Click uses saved custom profile on blank surface.
    mode = "radial_trigger";
    host.open(
        200,
        200,
        [],
        null,
        { altKey: false, buttons: 2, ctrlKey: true, metaKey: false, shiftKey: false, source: "contextmenu" },
        null
    );
    assert.equal(host.getActivePresentation(), "radial");
    const customNodes = documentObject.body.querySelectorAll(".radial-menu-node");
    assert.equal(customNodes.length, 1);
    customNodes[0].dispatchEvent({ type: "click" });
    assert.equal(invoked.includes("shell:toggle-theme"), true);

    // 4. openPreviewRadial opens radial menu centered in viewport.
    host.openPreviewRadial([
        { actionId: "preview:1", label: "Preview item", onSelect: () => invoked.push("preview"), shortLabel: "Preview" },
    ]);
    assert.equal(host.getActivePresentation(), "radial");
    host.close();
});

test("sandboxed external iframe shell.openContextMenu translates and clamps coords, enforces focus, routes selection, and blocks spoofed events", async (t) => {
    const hostDoc = createMockDocument();
    const hostContainer = hostDoc.createElement("div");
    hostDoc.body.appendChild(hostContainer);

    const openedMenus = [];
    const selectedTokens = [];
    const rpcErrors = [];
    let focusedPluginId = "ext-radial";

    const registry = createShellActionRegistry({
        getPluginPermissions: (pluginId) => (pluginId === "ext-radial" ? ["file:read"] : []),
    });

    let exposedPluginApi = null;
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-radial": {
                activate(context) {
                    exposedPluginApi = context;
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const pluginDescriptor = {
        active: true,
        approvedHostPermissions: [],
        enabled: true,
        id: "ext-radial",
        name: "External radial",
        origin: "external",
        permissions: ["file:read"],
        required: false,
        riskLevel: "low",
        status: "active",
        ui: { entry: "ui/index.js", styles: null, tagName: null },
        uiSlots: [{ id: "main", region: "window", title: "Main", windowMode: "multi" }],
        version: "0.1.0",
        wasmMode: "none",
    };

    const shellApi = createShellApiForPlugin(
        {
            clipboardController: null,
            closeWindowById: async () => false,
            commandRegistry: registry,
            contextMenu: {
                close() {},
                closeForOwner() {},
                containsNode: () => false,
                dispose() {},
                isOpen: () => false,
                open(clientX, clientY, items, ownerPluginId, trigger, contextKind) {
                    openedMenus.push({ clientX, clientY, contextKind, items, ownerPluginId, trigger });
                },
            },
            copyText: async () => false,
            documentObject: hostDoc,
            emit() {},
            focusWindowById: () => false,
            getActiveEntity: () => null,
            getFocusedPluginId: () => focusedPluginId,
            globalObject: harness.globalObject,
            isModalOpen: () => false,
            isPluginSettingsTabActive: () => false,
            notify() {},
            on: () => () => {},
            openEntity: () => false,
            openExternalLink: async () => false,
            openFileHandlerWindow: () => false,
            openSystemFile: async () => false,
            openVaultFile: async () => false,
            openVaultPath: async () => null,
            overlayController: null,
            setTheme() {},
            setWindowActiveEntity: () => false,
            settingsController: { closeSettings() {}, openSettings() {}, registerPluginSection: () => () => {} },
            spawnWindowByType: () => null,
            state: {
                activeEntity: null,
                activeVaultEpoch: 1,
                disposed: false,
                platformCapabilities: null,
                pluginDescriptors: new Map([["ext-radial", pluginDescriptor]]),
                theme: "dark",
                transport: null,
                vaultSnapshot: null,
            },
            toggleTheme() {},
            triggerRebuildIndex: async () => null,
            vaultController: { openQuickSwitcher() {} },
            workspaceStore: {
                getActiveWorkspace: () => ({ focusedWindowId: "win-ext-1" }),
                getAllWindows: () => [{ pluginId: focusedPluginId, windowId: "win-ext-1" }],
                getWindow: (windowId) =>
                    windowId === "win-ext-1"
                        ? { pluginId: focusedPluginId, windowId: "win-ext-1" }
                        : null,
                getWindowType: () => null,
            },
        },
        pluginDescriptor
    );

    const mount = mountSandboxedPluginIframe(hostContainer, {
        documentObject: hostDoc,
        entrySource: "export function activate() {}",
        fetchAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: pluginDescriptor,
        scopedLog: {
            batch: async () => ({ droppedCount: 0, recordedCount: 0 }),
            debug: async () => ({ recorded: true }),
            error: async () => ({ recorded: true }),
            event: async () => ({ recorded: true }),
            info: async () => ({ recorded: true }),
            warn: async () => ({ recorded: true }),
        },
        scopedSettings: { get: async () => ({}), remove: async () => ({}), set: async () => ({}), setBatch: async () => ({}) },
        scopedTransport: { call: async () => null },
        shellApi,
        slotId: "main",
        surface: "window",
        vaultEpoch: 1,
    });
    t.after(() => mount.dispose());
    await mount.ready;
    await waitForCondition(() => exposedPluginApi !== null, "sandbox plugin must activate");

    // Set host-verified iframe bounding rectangle: left=120, top=80, width=400, height=300.
    const iframe = hostContainer.querySelector("iframe");
    assert.equal(iframe !== null, true);
    iframe.getBoundingClientRect = () => ({
        bottom: 380,
        height: 300,
        left: 120,
        right: 520,
        top: 80,
        width: 400,
    });

    // 1. Authorized openContextMenu translates coords, clamps overflow, forces ownerPluginId, and routes nested onSelect.
    await exposedPluginApi.shell.openContextMenu({
        clientX: 9999,
        clientY: -50,
        context: {
            data: { entityId: "ExtDoc0001" },
            kind: "ext-radial:item",
            ownerPluginId: "app-docs",
        },
        items: [
            {
                children: [
                    {
                        icon: "check",
                        label: "Run nested item",
                        onSelect: () => selectedTokens.push("nested-selected"),
                    },
                ],
                icon: "folder",
                label: "Submenu",
            },
        ],
        trigger: { ctrlKey: true, source: "contextmenu" },
    });

    assert.equal(openedMenus.length, 1);
    assert.equal(openedMenus[0].clientX, 520); // 120 + clamped(400)
    assert.equal(openedMenus[0].clientY, 80); // 80 + clamped(0)
    assert.equal(openedMenus[0].ownerPluginId, "ext-radial");
    assert.equal(openedMenus[0].contextKind, "ext-radial:item");
    assert.equal(openedMenus[0].trigger?.ctrlKey, true);
    assert.equal(openedMenus[0].items.length, 1);
    assert.equal(openedMenus[0].items[0].children?.length, 1);

    // Selecting the sanitized nested item routes back to sandbox callback via host-only shell:context-menu-select.
    openedMenus[0].items[0].children[0].onSelect?.();
    await waitForCondition(() => selectedTokens.length === 1, "nested sandbox menu callback must execute");
    assert.deepEqual(selectedTokens, ["nested-selected"]);

    // 2. Spoofing shell:context-menu-select via shell.emit is rejected with permission_denied.
    try {
        await exposedPluginApi.shell.emit("shell:context-menu-select", { token: "cm-1" });
    } catch (error) {
        rpcErrors.push(error?.code ?? String(error));
    }
    assert.equal(rpcErrors.includes("permission_denied"), true);

    // 3. Nested items across submenus respect the total 32-item budget without fan-out amplification.
    const wideSubmenus = Array.from({ length: 10 }, (_, groupIdx) => ({
        children: Array.from({ length: 10 }, (_, leafIdx) => ({
            label: `Item ${groupIdx}-${leafIdx}`,
            onSelect: () => selectedTokens.push(`leaf-${groupIdx}-${leafIdx}`),
        })),
        label: `Group ${groupIdx}`,
    }));
    await exposedPluginApi.shell.openContextMenu({
        clientX: 40,
        clientY: 40,
        items: wideSubmenus,
    });
    const countTotalNodes = (list) =>
        list.reduce(
            (sum, entry) =>
                sum + 1 + (Array.isArray(entry.children) ? countTotalNodes(entry.children) : 0),
            0
        );
    assert.equal(countTotalNodes(openedMenus[1].items) <= 32, true);

    // 4. Unfocused iframe cannot call shell.openContextMenu.
    focusedPluginId = "other-plugin";
    let deniedCode = "";
    try {
        await exposedPluginApi.shell.openContextMenu({
            clientX: 40,
            clientY: 40,
            items: [{ label: "Blocked", onSelect: () => {} }],
        });
    } catch (error) {
        deniedCode = String(error?.code ?? error);
    }
    assert.equal(deniedCode, "permission_denied");

    // 5. Post-unmount invocation of stale onSelect closure does not fire callback.
    mount.dispose();
    await settleSandboxMessages();
    openedMenus[0].items[0].children[0].onSelect?.();
    await settleSandboxMessages();
    assert.equal(selectedTokens.length, 1);
});

test("radial menu editor preserves focus and cursor on inspector edits, uses proportional canvas coords, discards changes, and resets dirty draft on Settings close", (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    let currentMenus = {
        profiles: {
            custom: {
                items: [
                    {
                        actionId: "shell:open-settings",
                        angle: 270,
                        icon: "settings",
                        id: "slice-1",
                        kind: "action",
                        label: "Open settings",
                        shortLabel: "Settings",
                    },
                    {
                        actionId: "shell:toggle-theme",
                        angle: 90,
                        icon: "sun",
                        id: "slice-2",
                        kind: "action",
                        label: "Toggle theme",
                        shortLabel: "Theme",
                    },
                ],
            },
        },
        version: 1,
    };

    const settingsController = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: doc,
        elements,
        getAvailableActions: () => makeSampleActions(),
        getCustomContextMenus: () => currentMenus,
        onNotify() {},
        async onPluginsChanged() {},
        onThemeChange() {},
        async onWindowFrameChange() {},
    });
    t.after(() => settingsController.dispose());

    settingsController.openSettings("context_menu");
    const root = elements.settingsRadialMenuEditorRoot;
    assert.equal(root !== null, true);

    // 1. Canvas center and slice pills use proportional percentage coordinates matching viewBox 320x320.
    const centerBtn = root.querySelector(".radial-editor-center");
    const slicePills = root.querySelectorAll(".radial-editor-slice");
    assert.equal(centerBtn !== null && slicePills.length === 2, true);
    assert.equal(centerBtn.style.left, "50%");
    assert.equal(centerBtn.style.top, "50%");
    assert.equal(slicePills[0].style.left.endsWith("%"), true);
    assert.equal(slicePills[0].style.top.endsWith("%"), true);

    // 2. Discard changes starts disabled while clean.
    const initialDiscardBtn = root.querySelector('[data-testid="radial-editor-discard-btn"]');
    assert.equal(initialDiscardBtn !== null, true, "radial editor must render Discard changes button");
    assert.equal(initialDiscardBtn.disabled, true);

    // 3. Editing Label preserves focus and selection range on the label input after re-render.
    const labelInput = root.querySelector('[data-testid="radial-editor-label-input"]');
    assert.equal(labelInput !== null, true);
    labelInput.focus();
    labelInput.value = "Preferences";
    labelInput.selectionStart = 4;
    labelInput.selectionEnd = 11;
    labelInput.dispatchEvent({ type: "change" });

    const reRenderedLabel = root.querySelector('[data-testid="radial-editor-label-input"]');
    assert.equal(
        doc.activeElement === reRenderedLabel,
        true,
        "editing Label must preserve focus on label input instead of dropping to body"
    );
    assert.equal(reRenderedLabel.selectionStart, 4);
    assert.equal(reRenderedLabel.selectionEnd, 11);

    // 4. Editing Short label, Bound action, Icon, Angle, reorder, and remove preserves focus cleanly.
    const shortInput = root.querySelector('[data-testid="radial-editor-short-label-input"]');
    shortInput.focus();
    shortInput.value = "Prefs";
    shortInput.dispatchEvent({ type: "change" });
    assert.equal(
        doc.activeElement === root.querySelector('[data-testid="radial-editor-short-label-input"]'),
        true,
        "editing Short label must preserve focus"
    );

    const actionSelect = root.querySelector('[data-testid="radial-editor-action-select"]');
    actionSelect.focus();
    actionSelect.value = "shell:toggle-theme";
    actionSelect.dispatchEvent({ type: "change" });
    assert.equal(
        doc.activeElement === root.querySelector('[data-testid="radial-editor-action-select"]'),
        true,
        "editing Bound action must preserve focus"
    );

    const iconSelect = root.querySelector('[data-testid="radial-editor-icon-select"]');
    iconSelect.focus();
    iconSelect.value = "settings";
    iconSelect.dispatchEvent({ type: "change" });
    assert.equal(
        doc.activeElement === root.querySelector('[data-testid="radial-editor-icon-select"]'),
        true,
        "editing Icon must preserve focus"
    );

    const angleSelect = root.querySelector('[data-testid="radial-editor-angle-select"]');
    angleSelect.focus();
    angleSelect.value = "0";
    angleSelect.dispatchEvent({ type: "change" });
    assert.equal(
        doc.activeElement === root.querySelector('[data-testid="radial-editor-angle-select"]'),
        true,
        "editing Angle must preserve focus"
    );

    const moveLaterBtn = root.querySelector('[data-testid="radial-editor-move-later-btn"]');
    assert.equal(moveLaterBtn !== null && !moveLaterBtn.disabled, true);
    moveLaterBtn.focus();
    moveLaterBtn.dispatchEvent({ type: "click" });
    assert.equal(
        root.contains(doc.activeElement),
        true,
        "reordering a slice must keep focus inside the radial editor even when button hits boundary"
    );

    const removeBtn = root.querySelector('[data-testid="radial-editor-remove-btn"]');
    assert.equal(removeBtn !== null, true);
    removeBtn.focus();
    removeBtn.dispatchEvent({ type: "click" });
    assert.equal(
        doc.activeElement === root.querySelector('[data-testid="radial-editor-remove-btn"]'),
        true,
        "removing a slice while another remains must keep focus on Remove slice"
    );

    // 5. Clicking Discard changes reverts unsaved edits and clears dirty state.
    const discardBtn = root.querySelector('[data-testid="radial-editor-discard-btn"]');
    assert.equal(discardBtn.disabled, false, "Discard changes must enable when draft is dirty");
    discardBtn.dispatchEvent({ type: "click" });
    assert.equal(
        root.querySelector('[data-testid="radial-editor-label-input"]').value,
        "Open settings",
        "Discard changes must restore synced label"
    );
    assert.equal(
        root.querySelector('[data-testid="radial-editor-discard-btn"]').disabled,
        true,
        "Discard changes must disable after reverting"
    );

    // 6. Unsaved dirty edit followed by Settings close clears dirty so later setCustomContextMenus applies.
    const dirtyLabel = root.querySelector('[data-testid="radial-editor-label-input"]');
    dirtyLabel.value = "Unsaved draft";
    dirtyLabel.dispatchEvent({ type: "change" });
    assert.equal(root.querySelector('[data-testid="radial-editor-discard-btn"]').disabled, false);

    settingsController.closeSettings();
    assert.equal(
        root.querySelector('[data-testid="radial-editor-label-input"]').value,
        "Open settings",
        "closing Settings must discard unsaved radial draft"
    );

    const refreshedConfig = {
        profiles: {
            custom: {
                items: [
                    {
                        actionId: "shell:toggle-theme",
                        angle: 180,
                        icon: "sun",
                        id: "slice-refreshed",
                        kind: "action",
                        label: "Synced from vault",
                        shortLabel: "Synced",
                    },
                ],
            },
        },
        version: 1,
    };
    currentMenus = refreshedConfig;
    settingsController.setCustomContextMenus(refreshedConfig);
    assert.equal(
        root.querySelector('[data-testid="radial-editor-label-input"]').value,
        "Synced from vault",
        "subsequent setCustomContextMenus after closing Settings must not be permanently ignored"
    );
});

test("radial menu editor sets ARIA breadcrumb/slice/status semantics, keeps toolbar intact on slice selection, and locks controls while saving", async (t) => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");
    documentObject.body.appendChild(container);

    /** @type {(value: unknown) => void} */
    let resolveSave = () => {};
    /** @type {(reason: unknown) => void} */
    let rejectSave = () => {};
    let shouldRejectSave = false;
    let saveCalls = 0;

    const initialConfig = {
        profiles: {
            custom: {
                items: [
                    {
                        actionId: "shell:open-settings",
                        angle: 270,
                        icon: "settings",
                        id: "slice-a",
                        kind: "action",
                        label: "Open settings",
                        shortLabel: "Settings",
                    },
                    {
                        children: [
                            {
                                actionId: "shell:toggle-theme",
                                id: "slice-sub-1",
                                kind: "action",
                                label: "Toggle theme",
                                shortLabel: "Theme",
                            },
                        ],
                        icon: "folder",
                        id: "slice-sub",
                        kind: "submenu",
                        label: "More tools",
                        shortLabel: "More",
                    },
                ],
            },
        },
        version: 1,
    };

    const controller = createRadialMenuEditorController({
        container,
        documentObject,
        getAvailableActions: () => makeSampleActions(),
        getCustomMenus: () => initialConfig,
        onNotify() {},
        onSaveContextMenus(config) {
            saveCalls += 1;
            return new Promise((resolve, reject) => {
                resolveSave = () => resolve({ config, updatedUtc: "2026-12-31T00:00:00Z" });
                rejectSave = reject;
            });
        },
    });
    t.after(() => controller.dispose());

    // 1. Scope badge and initial ARIA semantics.
    const scopeBadge = container.querySelector(".settings-scope-badge");
    assert.equal(scopeBadge?.getAttribute("data-settings-scope-badge"), "device");
    const rootCrumb = container.querySelector(".radial-editor-crumb");
    assert.equal(rootCrumb?.getAttribute("aria-current"), "page");

    const initialSlices = container.querySelectorAll(".radial-editor-slice");
    assert.equal(initialSlices.length, 2);
    assert.equal(initialSlices[0].getAttribute("aria-pressed"), "true");
    assert.equal(initialSlices[1].getAttribute("aria-pressed"), "false");

    // 2. Selecting another slice preserves the exact toolbar DOM nodes without rebuilding the toolbar.
    const toolbarBefore = container.querySelector(".radial-editor-toolbar");
    const profileSelectBefore = container.querySelector('[data-testid="radial-editor-profile-select"]');
    const saveButtonBefore = container.querySelector('[data-testid="radial-editor-save-btn"]');

    initialSlices[1].dispatchEvent({ type: "click" });

    const toolbarAfter = container.querySelector(".radial-editor-toolbar");
    const profileSelectAfter = container.querySelector('[data-testid="radial-editor-profile-select"]');
    const saveButtonAfter = container.querySelector('[data-testid="radial-editor-save-btn"]');
    assert.equal(toolbarBefore === toolbarAfter, true, "slice selection must not rebuild toolbar");
    assert.equal(profileSelectBefore === profileSelectAfter, true);
    assert.equal(saveButtonBefore === saveButtonAfter, true);

    const updatedSlices = container.querySelectorAll(".radial-editor-slice");
    assert.equal(updatedSlices[0].getAttribute("aria-pressed"), "false");
    assert.equal(updatedSlices[1].getAttribute("aria-pressed"), "true");

    // Drilling into submenu updates aria-current="page" to the active child crumb only.
    container.querySelector('[data-testid="radial-editor-open-submenu"]').dispatchEvent({ type: "click" });
    const nestedCrumbs = container.querySelectorAll(".radial-editor-crumb");
    assert.equal(nestedCrumbs.length, 2);
    assert.equal(nestedCrumbs[0].getAttribute("aria-current"), null);
    assert.equal(nestedCrumbs[1].getAttribute("aria-current"), "page");

    // Return to root and trigger Save to test saving lock.
    nestedCrumbs[0].dispatchEvent({ type: "click" });
    const labelInput = container.querySelector('[data-testid="radial-editor-label-input"]');
    labelInput.value = "Updated settings";
    labelInput.dispatchEvent({ type: "change" });

    saveButtonBefore.dispatchEvent({ type: "click" });
    assert.equal(saveCalls, 1);

    const statusLine = container.querySelector(".radial-editor-status");
    assert.equal(statusLine?.hidden, false);
    assert.equal(statusLine?.getAttribute("role"), "status");

    // While state.saving === true, all controls are disabled and mutation handlers are rejected.
    assert.equal(profileSelectBefore.disabled, true);
    assert.equal(container.querySelector('[data-testid="radial-editor-add-action"]').disabled, true);
    assert.equal(container.querySelector('[data-testid="radial-editor-add-submenu"]').disabled, true);
    assert.equal(container.querySelector('[data-testid="radial-editor-add-context"]').disabled, true);
    const lockedLabelInput = container.querySelector('[data-testid="radial-editor-label-input"]');
    const lockedActionSelect = container.querySelector('[data-testid="radial-editor-action-select"]');
    assert.equal(lockedLabelInput.disabled, true);
    assert.equal(lockedActionSelect.disabled, true);

    // Attempt programmatic mutation events during save: draft must stay untouched.
    container.querySelector('[data-testid="radial-editor-add-action"]').dispatchEvent({ type: "click" });
    lockedLabelInput.value = "Clobbered during save";
    lockedLabelInput.dispatchEvent({ type: "change" });
    assert.equal(container.querySelectorAll(".radial-editor-slice").length, 2);
    assert.equal(lockedLabelInput.value, "Updated settings");

    // Rejecting save displays role="alert" error status and re-enables controls.
    shouldRejectSave = true;
    if (shouldRejectSave) {
        rejectSave(new Error("Write rejected by disk"));
    }
    await waitForCondition(() => saveButtonBefore.disabled === false, "save lock must clear on error");
    assert.equal(statusLine?.getAttribute("role"), "alert");
    assert.equal(statusLine?.textContent, "Write rejected by disk");
    assert.equal(profileSelectBefore.disabled, false);

    // Successful save restores role="status" and clears dirty state.
    saveButtonBefore.dispatchEvent({ type: "click" });
    resolveSave(null);
    await waitForCondition(() => saveButtonBefore.disabled === false, "save must settle");
    assert.equal(statusLine?.getAttribute("role"), "status");
    assert.equal(statusLine?.textContent, "Saved custom radial menus.");
});
