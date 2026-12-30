// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit and integration tests for disk space enrichment, removable device inventory/control,
 * hotplug `core:devices:changed` routing, live host-permission revocation, cross-plugin watcher
 * owner isolation, interactive/activation RPC guards, and external link confirmation prompts.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    createPluginBridgeRpcDispatcher,
    filterCoreEventForPlugin,
} from "../../frontend/plugin-host/iframe_rpc.js";
import { attachSandboxHostObservers } from "../../frontend/plugin-host/iframe_slots.js";
import { createScopedPluginSystemFsApi } from "../../frontend/plugin-host/sandbox_system_fs.js";
import { PLUGIN_BRIDGE_PROTOCOL } from "../../frontend/plugin-host/sandbox_crypto.js";
import { createShellEventController } from "../../frontend/shell/events.js";
import { createShellLinkRouter } from "../../frontend/shell/link_routing.js";
import { createShellApiForPlugin } from "../../frontend/shell/plugin_api.js";
import { createHttpTransport } from "../../frontend/transport/http.js";
import { createTauriTransport } from "../../frontend/transport/tauri.js";
import { renderPluginsOverview } from "../../frontend/views/plugins.js";
import { createMockDocumentFromIndexHtml } from "./helpers/mock_dom.mjs";

test("Tauri and HTTP transports normalize disk space, enriched places, devices, and capabilities", async () => {
    const invoked = [];
    const tauriTransport = createTauriTransport({
        core: {
            invoke: async (command, args) => {
                        invoked.push({ args, command });
                        if (command === "plugin_system_fs_get_capabilities") {
                            return {
                                canChmod: true,
                                canCompress: true,
                                canDiskSpace: true,
                                canEject: true,
                                canMountDevice: true,
                                canOpenTerminal: true,
                                canOpenWith: true,
                                canRead: true,
                                canReadDevices: true,
                                canRecents: true,
                                canTrash: true,
                                canUnmount: true,
                                canWatch: true,
                                canWatchDevices: true,
                                canWrite: true,
                                pathSeparator: "/",
                                platform: "linux",
                            };
                        }
                        if (command === "plugin_system_fs_list_places") {
                            return [
                                {
                                    availableBytes: 120_000,
                                    busType: "usb",
                                    canEject: true,
                                    canUnmount: true,
                                    deviceId: "udisks2:sdb1",
                                    freeBytes: 125_000,
                                    fsType: "exfat",
                                    icon: "hard-drive",
                                    id: "mount-0123456789ab",
                                    isReadOnly: false,
                                    isRemovable: true,
                                    kind: "mount",
                                    label: "Backup USB",
                                    path: "/run/media/user/BACKUP",
                                    totalBytes: 500_000,
                                    volumeLabel: "BACKUP",
                                },
                                {
                                    icon: "home",
                                    id: "home",
                                    kind: "home",
                                    label: "Home",
                                    path: "/home/user",
                                },
                            ];
                        }
                        if (command === "plugin_system_fs_get_disk_space") {
                            return {
                                availableBytes: 80_000,
                                freeBytes: 90_000,
                                fsType: "ext4",
                                isReadOnly: false,
                                path: args.path,
                                totalBytes: 400_000,
                            };
                        }
                        if (command === "plugin_system_fs_list_devices") {
                            return [
                                {
                                    availableBytes: 120_000,
                                    busType: "usb",
                                    canEject: true,
                                    canMount: false,
                                    canUnmount: true,
                                    deviceId: "udisks2:sdb1",
                                    freeBytes: 125_000,
                                    fsType: "exfat",
                                    isMounted: true,
                                    isReadOnly: false,
                                    isRemovable: true,
                                    label: "Backup USB",
                                    model: "SanDisk Ultra",
                                    mountPath: "/run/media/user/BACKUP",
                                    totalBytes: 500_000,
                                    volumeLabel: "BACKUP",
                                },
                            ];
                        }
                        if (command === "plugin_system_fs_mount_device") {
                            return {
                                availableBytes: 120_000,
                                busType: "usb",
                                canEject: true,
                                canMount: false,
                                canUnmount: true,
                                deviceId: args.deviceId,
                                freeBytes: 125_000,
                                fsType: "exfat",
                                isMounted: true,
                                isReadOnly: false,
                                isRemovable: true,
                                label: "Backup USB",
                                model: "SanDisk Ultra",
                                mountPath: "/run/media/user/BACKUP",
                                totalBytes: 500_000,
                                volumeLabel: "BACKUP",
                            };
                        }
                        if (command === "plugin_system_fs_watch_devices") {
                            return "sysdev-watch-1";
                        }
                        if (command === "plugin_system_fs_unwatch_devices") {
                            return true;
                        }
                        return null;
                    },
                },
        event: {
            listen: async () => () => {},
        },
    });

    const caps = await tauriTransport.pluginSystemFsGetCapabilities("files-ext");
    assert.equal(caps.canDiskSpace, true);
    assert.equal(caps.canReadDevices, true);
    assert.equal(caps.canWatchDevices, true);
    assert.equal(caps.canMountDevice, true);
    assert.equal(caps.canUnmount, true);
    assert.equal(caps.canEject, true);

    const places = await tauriTransport.pluginSystemFsListPlaces("files-ext");
    assert.equal(places.length, 2);
    assert.equal(places[0].deviceId, "udisks2:sdb1");
    assert.equal(places[0].busType, "usb");
    assert.equal(places[0].fsType, "exfat");
    assert.equal(places[0].totalBytes, 500_000);
    assert.equal(places[0].availableBytes, 120_000);
    assert.equal(places[0].isRemovable, true);
    assert.equal(places[0].canUnmount, true);
    assert.equal(places[0].canEject, true);
    assert.equal(places[1].totalBytes, null);
    assert.equal(places[1].canEject, false);

    const diskSpace = await tauriTransport.pluginSystemFsGetDiskSpace("files-ext", "/home/user");
    assert.equal(diskSpace.totalBytes, 400_000);
    assert.equal(diskSpace.freeBytes, 90_000);
    assert.equal(diskSpace.availableBytes, 80_000);
    assert.equal(diskSpace.fsType, "ext4");

    const devices = await tauriTransport.pluginSystemFsListDevices("files-ext");
    assert.equal(devices.length, 1);
    assert.equal(devices[0].deviceId, "udisks2:sdb1");
    assert.equal(devices[0].model, "SanDisk Ultra");

    const mounted = await tauriTransport.pluginSystemFsMountDevice("files-ext", "udisks2:sdb1");
    assert.equal(mounted.isMounted, true);
    assert.equal(await tauriTransport.pluginSystemFsUnmountDevice("files-ext", "udisks2:sdb1"), null);
    assert.equal(await tauriTransport.pluginSystemFsEjectDevice("files-ext", "udisks2:sdb1"), null);
    assert.equal(await tauriTransport.pluginSystemFsWatchDevices("files-ext"), "sysdev-watch-1");
    assert.equal(
        await tauriTransport.pluginSystemFsUnwatchDevices("files-ext", "sysdev-watch-1"),
        true
    );

    const httpTransport = createHttpTransport({ baseUrl: "http://127.0.0.1:8787" });
    const httpCaps = await httpTransport.pluginSystemFsGetCapabilities("files-ext");
    assert.equal(httpCaps.canDiskSpace, false);
    assert.equal(httpCaps.canReadDevices, false);
    assert.equal(httpCaps.canWatchDevices, false);
    assert.equal(httpCaps.canMountDevice, false);
    assert.equal(httpCaps.canUnmount, false);
    assert.equal(httpCaps.canEject, false);
});

test("scoped systemFs enforces system_devices permissions and immediate live revocation", async () => {
    const calls = [];
    const transport = {
        kind: "tauri",
        async pluginSystemFsEjectDevice(pluginId, deviceId) {
            calls.push(["eject", pluginId, deviceId]);
            return null;
        },
        async pluginSystemFsGetDiskSpace(pluginId, path) {
            calls.push(["diskSpace", pluginId, path]);
            return {
                availableBytes: 10,
                freeBytes: 10,
                fsType: "ext4",
                isReadOnly: false,
                path,
                totalBytes: 20,
            };
        },
        async pluginSystemFsListDevices(pluginId) {
            calls.push(["listDevices", pluginId]);
            return [];
        },
        async pluginSystemFsMountDevice(pluginId, deviceId) {
            calls.push(["mount", pluginId, deviceId]);
            return {
                availableBytes: null,
                busType: "usb",
                canEject: true,
                canMount: false,
                canUnmount: true,
                deviceId,
                freeBytes: null,
                fsType: "exfat",
                isMounted: true,
                isReadOnly: false,
                isRemovable: true,
                label: "USB",
                model: null,
                mountPath: "/media/usb",
                totalBytes: null,
                volumeLabel: null,
            };
        },
        async pluginSystemFsUnmountDevice(pluginId, deviceId) {
            calls.push(["unmount", pluginId, deviceId]);
            return null;
        },
        async pluginSystemFsUnwatchDevices(pluginId, watchId) {
            calls.push(["unwatchDevices", pluginId, watchId]);
            return true;
        },
        async pluginSystemFsWatchDevices(pluginId) {
            calls.push(["watchDevices", pluginId]);
            return "sysdev-watch-1";
        },
    };

    const readOnlyDevicesPlugin = {
        approvedHostPermissions: ["system_devices:read"],
        id: "dev-reader",
        origin: "external",
        permissions: ["system_devices:read", "system_devices:manage"],
    };
    const readOnlyApi = createScopedPluginSystemFsApi(transport, readOnlyDevicesPlugin);
    assert.equal(typeof readOnlyApi.listDevices, "function");
    assert.equal(typeof readOnlyApi.watchDevices, "function");
    assert.equal(typeof readOnlyApi.unwatchDevices, "function");
    assert.equal(readOnlyApi.mountDevice, undefined, "unapproved manage must omit mountDevice");
    assert.equal(readOnlyApi.unmountDevice, undefined, "unapproved manage must omit unmountDevice");
    assert.equal(readOnlyApi.ejectDevice, undefined, "unapproved manage must omit ejectDevice");
    assert.equal(readOnlyApi.getDiskSpace, undefined, "undeclared system_fs:read must omit getDiskSpace");

    let liveDescriptor = {
        approvedHostPermissions: ["system_fs:read", "system_devices:read", "system_devices:manage"],
        id: "dev-manager",
        origin: "external",
        permissions: ["system_fs:read", "system_devices:read", "system_devices:manage"],
    };
    const liveApi = createScopedPluginSystemFsApi(
        transport,
        liveDescriptor,
        () => liveDescriptor
    );
    await liveApi.getDiskSpace("/tmp");
    await liveApi.listDevices();
    await liveApi.ejectDevice("udisks2:sdb1");
    assert.equal(calls.length, 3);

    // Revoke system_devices:manage live without recreating the API wrapper.
    liveDescriptor = {
        ...liveDescriptor,
        approvedHostPermissions: ["system_fs:read", "system_devices:read"],
    };
    await assert.rejects(
        () => liveApi.ejectDevice("udisks2:sdb1"),
        (error) => error?.code === "permission_denied",
        "live revocation must deny subsequent ejectDevice immediately"
    );
    assert.equal(calls.length, 3, "revoked call must never reach transport");
});

test("iframe RPC enforces focus on all mutating systemFs ops, focus+activation on device actions, and live revocation", async () => {
    let interactive = false;
    let userActivated = false;
    let livePlugin = {
        approvedHostPermissions: [
            "system_fs:read",
            "system_fs:write",
            "system_fs:trash",
            "system_devices:read",
            "system_devices:manage",
        ],
        id: "ext-files",
        origin: "external",
        permissions: [
            "system_fs:read",
            "system_fs:write",
            "system_fs:trash",
            "system_devices:read",
            "system_devices:manage",
        ],
    };

    const transportCalls = [];
    const scopedSystemFs = {
        createDirectory: async (parentPath, name) => {
            transportCalls.push(["createDirectory", parentPath, name]);
            return { name, path: `${parentPath}/${name}` };
        },
        ejectDevice: async (deviceId) => {
            transportCalls.push(["ejectDevice", deviceId]);
            return null;
        },
        getCapabilities: async () => ({ platform: "linux" }),
        listDevices: async () => {
            transportCalls.push(["listDevices"]);
            return [];
        },
        mountDevice: async (deviceId) => {
            transportCalls.push(["mountDevice", deviceId]);
            return { deviceId, isMounted: true };
        },
        renameEntry: async (path, newName) => {
            transportCalls.push(["renameEntry", path, newName]);
            return { name: newName, path };
        },
        trashEntries: async (paths) => {
            transportCalls.push(["trashEntries", paths]);
            return null;
        },
        unmountDevice: async (deviceId) => {
            transportCalls.push(["unmountDevice", deviceId]);
            return null;
        },
    };

    const dispatcher = createPluginBridgeRpcDispatcher({
        getPluginDescriptor: () => livePlugin,
        globalObject: {
            navigator: {
                userActivation: {
                    get isActive() {
                        return userActivated;
                    },
                },
            },
        },
        isAlive: () => true,
        isAuthorizedInteractive: () => interactive,
        plugin: livePlugin,
        scopedSettings: {
            get: async () => null,
            remove: async () => null,
            set: async () => null,
            setBatch: async () => null,
        },
        scopedLog: {
            batch: async () => ({ droppedCount: 0, recordedCount: 0 }),
            event: async () => ({ recorded: true }),
        },
        scopedSystemFs,
        scopedTransport: { kind: "plugin-bridge/1" },
    });

    const rpc = (id, method, params = {}) =>
        dispatcher.handleRequest({
            id,
            method,
            params,
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });

    // Unfocused mutating writes and trash calls must be denied.
    for (const [idx, method, params] of [
        [1, "systemFs.createDirectory", { name: "a", parentPath: "/tmp" }],
        [2, "systemFs.renameEntry", { newName: "b", path: "/tmp/a" }],
        [3, "systemFs.trashEntries", { paths: ["/tmp/a"] }],
    ]) {
        const response = await rpc(idx, method, params);
        assert.equal(response.ok, false, `${method} must fail without focus`);
        assert.equal(response.error?.code, "permission_denied");
    }

    // Focused without userActivation allows write/trash but still denies mount/unmount/eject.
    interactive = true;
    userActivated = false;
    const createOk = await rpc(4, "systemFs.createDirectory", { name: "a", parentPath: "/tmp" });
    assert.equal(createOk.ok, true);
    for (const [idx, method] of [
        [5, "systemFs.mountDevice"],
        [6, "systemFs.unmountDevice"],
        [7, "systemFs.ejectDevice"],
    ]) {
        const response = await rpc(idx, method, { deviceId: "udisks2:sdb1" });
        assert.equal(response.ok, false, `${method} must require userActivation`);
        assert.equal(response.error?.code, "permission_denied");
    }

    // Focused WITH userActivation permits ejectDevice.
    userActivated = true;
    const ejectOk = await rpc(8, "systemFs.ejectDevice", { deviceId: "udisks2:sdb1" });
    assert.equal(ejectOk.ok, true);

    // Revoking system_devices:read live blocks listDevices immediately even though scopedSystemFs has the method.
    livePlugin = {
        ...livePlugin,
        approvedHostPermissions: ["system_fs:read", "system_fs:write"],
    };
    const deniedAfterRevoke = await rpc(9, "systemFs.listDevices", {});
    assert.equal(deniedAfterRevoke.ok, false);
    assert.equal(deniedAfterRevoke.error?.code, "permission_denied");
    assert.equal(transportCalls.length, 2, "only authorized createDirectory and ejectDevice should execute");
    dispatcher.dispose();
});

test("core:fs:changed and core:devices:changed enforce ownerPluginId isolation, strip ownerPluginId, and respect live revocation", () => {
    const pluginAlpha = {
        approvedHostPermissions: ["system_fs:read", "system_devices:read"],
        id: "alpha",
        origin: "external",
        permissions: ["system_fs:read", "system_devices:read"],
    };
    const pluginBeta = {
        approvedHostPermissions: ["system_fs:read", "system_devices:read"],
        id: "beta",
        origin: "external",
        permissions: ["system_fs:read", "system_devices:read"],
    };

    const fsEnvelope = {
        event: {
            changeKind: "modified",
            ownerPluginId: "alpha",
            path: "/home/user/secret.txt",
            type: "system_fs_changed",
            watchId: "sysfs-watch-1",
        },
        seq: 0,
        source: "file_watcher",
        vaultEpoch: 1,
    };
    const devEnvelope = {
        event: {
            busType: "usb",
            changeKind: "added",
            deviceId: "udisks2:sdb1",
            fsType: "exfat",
            isMounted: true,
            isRemovable: true,
            label: "USB",
            mountPath: "/run/media/user/USB",
            ownerPluginId: "alpha",
            type: "system_devices_changed",
            watchId: "sysdev-watch-1",
        },
        seq: 0,
        source: "file_watcher",
        vaultEpoch: 1,
    };

    const alphaFs = filterCoreEventForPlugin(fsEnvelope, pluginAlpha);
    assert.equal(alphaFs !== null, true);
    assert.equal(alphaFs?.topic, "core:fs:changed");
    assert.equal("ownerPluginId" in (alphaFs?.envelope.event ?? {}), false, "ownerPluginId must be stripped");
    assert.equal(
        filterCoreEventForPlugin(fsEnvelope, pluginBeta),
        null,
        "beta must not receive alpha's system_fs_changed event"
    );

    const alphaDev = filterCoreEventForPlugin(devEnvelope, pluginAlpha);
    assert.equal(alphaDev !== null, true);
    assert.equal(alphaDev?.topic, "core:devices:changed");
    assert.equal("ownerPluginId" in (alphaDev?.envelope.event ?? {}), false, "ownerPluginId must be stripped");
    assert.equal(
        filterCoreEventForPlugin(devEnvelope, pluginBeta),
        null,
        "beta must not receive alpha's system_devices_changed event"
    );

    // Verify attachSandboxHostObservers reads live descriptor via getPluginDescriptor.
    const listeners = new Map();
    const sentEvents = [];
    let currentDescriptor = { ...pluginAlpha };
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    const wrapper = doc.createElement("div");
    const hostCleanups = [];
    attachSandboxHostObservers({
        container,
        documentObject: doc,
        getPluginDescriptor: () => currentDescriptor,
        globalObject: {},
        hostCleanups,
        onShellEvent: (topic, fn) => {
            listeners.set(topic, fn);
            return () => listeners.delete(topic);
        },
        plugin: pluginAlpha,
        sendEvent: (name, payload) => {
            sentEvents.push({ name, payload });
            return true;
        },
        setLastSentTheme() {},
        wrapper,
    });

    listeners.get("core:event")?.(devEnvelope);
    assert.equal(sentEvents.length, 1);
    assert.equal(sentEvents[0].payload.topic, "core:devices:changed");

    // Revoke system_devices:read live -> observer must drop subsequent events immediately.
    currentDescriptor = { ...pluginAlpha, approvedHostPermissions: ["system_fs:read"] };
    listeners.get("core:event")?.(devEnvelope);
    assert.equal(sentEvents.length, 1, "live permission revocation must block subsequent sandbox events");

    for (const cleanup of hostCleanups) {
        cleanup();
    }

    // Verify shell.on in plugin_api.js enforces live host permissions and owner isolation.
    const shellBus = new Map();
    const emitBus = (topic, payload) => {
        for (const fn of shellBus.get(topic) ?? []) {
            fn(payload);
        }
    };
    const onBus = (topic, fn) => {
        let bucket = shellBus.get(topic);
        if (!bucket) {
            bucket = new Set();
            shellBus.set(topic, bucket);
        }
        bucket.add(fn);
        return () => bucket.delete(fn);
    };
    const descriptorMap = new Map([
        ["alpha", { ...pluginAlpha }],
        ["beta", { ...pluginBeta }],
    ]);
    const shellApiAlpha = createShellApiForPlugin(
        {
            clipboardController: null,
            closeWindowById: async () => false,
            commandRegistry: null,
            contextMenu: { containsNode: () => false, isOpen: () => false, open() {} },
            copyText: async () => false,
            documentObject: doc,
            emit: emitBus,
            focusWindowById: () => false,
            getActiveEntity: () => null,
            getFocusedPluginId: () => "alpha",
            globalObject: {},
            isModalOpen: () => false,
            isPluginSettingsTabActive: () => false,
            notify() {},
            on: onBus,
            openEntity: () => false,
            openExternalLink: async () => false,
            openFileHandlerWindow: () => false,
            openSystemFile: async () => false,
            openVaultFile: async () => false,
            openVaultPath: async () => false,
            overlayController: null,
            setTheme() {},
            setWindowActiveEntity: () => false,
            settingsController: { closeSettings() {}, openSettings() {}, registerPluginSection: () => () => {} },
            spawnWindowByType: () => null,
            state: { activeEntity: null, activeVaultEpoch: 1, disposed: false, pluginDescriptors: descriptorMap, theme: "dark", vaultSnapshot: null },
            toggleTheme() {},
            triggerRebuildIndex: async () => {},
            vaultController: { openQuickSwitcher() {} },
            workspaceStore: { getActiveWorkspace: () => null, getAllWindows: () => [], getWindow: () => null },
        },
        pluginAlpha
    );

    const alphaReceived = [];
    const alphaRawReceived = [];
    shellApiAlpha.on("core:devices:changed", (env) => alphaReceived.push(env));
    shellApiAlpha.on("core:event", (env) => alphaRawReceived.push(env));

    emitBus("core:devices:changed", devEnvelope);
    emitBus("core:devices:changed", { ...devEnvelope, event: { ...devEnvelope.event, ownerPluginId: "beta" } });
    emitBus("core:event", devEnvelope);
    assert.equal(alphaReceived.length, 1, "shell.on(core:devices:changed) must filter foreign ownerPluginId");
    assert.equal("ownerPluginId" in alphaReceived[0].event, false);
    assert.equal(alphaRawReceived.length, 1);
    assert.equal("ownerPluginId" in alphaRawReceived[0].event, false);

    // Revoke alpha's system_devices:read live -> shell.on must stop delivering immediately.
    descriptorMap.set("alpha", { ...pluginAlpha, approvedHostPermissions: ["system_fs:read"] });
    emitBus("core:devices:changed", devEnvelope);
    assert.equal(alphaReceived.length, 1, "revoking system_devices:read must stop shell.on delivery");

    // Verify shell events controller maps system_devices_changed -> core:devices:changed.
    const emittedTopics = [];
    const eventController = createShellEventController({
        emit: (topic, payload) => emittedTopics.push({ payload, topic }),
        emitAsync: async () => {},
        notify() {},
        pluginManager: {
            reconcileUiPlugins: async () => {},
            unloadExternalUiPlugins() {},
        },
        refreshWindowState: async () => ({ available: false, decorated: true, frameMode: "native", maximized: false, platform: "linux" }),
        setTheme() {},
        setWindowHeaderMode() {},
        settingsController: { setExternalPluginsPath() {} },
        state: {
            activeEntity: null,
            activeVaultEpoch: 1,
            disposed: false,
            lastCoreEventSeq: 1,
            openingVaultPath: null,
            pluginDescriptors: new Map(),
            restoreWorkspaceState: true,
            theme: "dark",
            transport: null,
            vaultSnapshot: null,
            vaultWatchEnabled: true,
            windowActiveEntities: new Map(),
        },
        vaultController: { openVaultManager() {}, refreshVaults: async () => {}, setVaultPath() {} },
    });
    eventController.handleCoreEvent(devEnvelope);
    assert.equal(
        emittedTopics.some((entry) => entry.topic === "core:devices:changed"),
        true,
        "handleCoreEvent must emit core:devices:changed for system_devices_changed"
    );
});

test("shell.openExternalLink prompts confirmation for external plugins without os:launch on OS launch only", async () => {
    const confirmSpecs = [];
    const openedUrls = [];
    const revealedPaths = [];
    const openedInPlugin = [];
    let nextConfirmResult = false;

    const state = {
        activeVaultEpoch: 1,
        disposed: false,
        linkHandlers: [
            { configuredHandler: null, effectiveHandler: "external", target: "url" },
            { configuredHandler: null, effectiveHandler: "external", target: "local_path" },
        ],
        pluginDescriptors: new Map([
            [
                "ext-reader",
                {
                    active: true,
                    approvedHostPermissions: [],
                    id: "ext-reader",
                    name: "External Reader",
                    origin: "external",
                    permissions: [],
                },
            ],
            [
                "inapp-browser",
                {
                    active: true,
                    id: "inapp-browser",
                    linkHandlers: [{ priority: 100, targets: ["url"], windowSlot: "browser" }],
                    name: "In-app Browser",
                    origin: "external",
                },
            ],
        ]),
        transport: {
            openExternalUrl: async (url) => {
                openedUrls.push(url);
                return null;
            },
            openLocalPathInFileManager: async (localPath) => {
                revealedPaths.push(localPath);
                return null;
            },
        },
    };

    const router = createShellLinkRouter({
        emit() {},
        notify() {},
        overlayController: {
            showConfirm: async (spec) => {
                confirmSpecs.push(spec);
                return nextConfirmResult;
            },
        },
        spawnWindowByType: () => ({ windowId: "win-browser-1" }),
        state,
        workspaceStore: {
            getActiveWorkspace: () => ({ focusedWindowId: null }),
            getActiveWorkspaceId: () => 1,
            getAllWindows: () => [],
            getWorkspaceWindows: () => [],
            getWindowType: (typeId) =>
                typeId === "inapp-browser:browser"
                    ? {
                          onOpenLink: (payload) => openedInPlugin.push(payload),
                          pluginId: "inapp-browser",
                          singleton: false,
                          typeId,
                      }
                    : null,
        },
    });

    // 1. External plugin without os:launch -> cancelled confirmation must NOT launch OS browser.
    nextConfirmResult = false;
    const cancelled = await router.openExternalLink(
        "url",
        "https://example.com/docs",
        {},
        { hasOsLaunch: false, isCore: false, pluginId: "ext-reader", pluginName: "External Reader" }
    );
    assert.equal(cancelled, false);
    assert.equal(confirmSpecs.length, 1);
    assert.equal(confirmSpecs[0].title, "Open external link");
    assert.equal(confirmSpecs[0].body.includes("https://example.com/docs"), true);
    assert.equal(confirmSpecs[0].body.includes("External Reader"), true);
    assert.equal(openedUrls.length, 0);

    // 2. External plugin without os:launch -> accepted confirmation launches OS file manager reveal.
    nextConfirmResult = true;
    const confirmedLocal = await router.openExternalLink(
        "local_path",
        "/home/user/report.pdf",
        {},
        { hasOsLaunch: false, isCore: false, pluginId: "ext-reader", pluginName: "External Reader" }
    );
    assert.equal(confirmedLocal, true);
    assert.equal(confirmSpecs.length, 2);
    assert.equal(confirmSpecs[1].title, "Reveal local path");
    assert.equal(confirmSpecs[1].body.includes("/home/user/report.pdf"), true);
    assert.deepEqual(revealedPaths, ["/home/user/report.pdf"]);

    // 3. External plugin WITH approved os:launch bypasses confirmation prompt.
    const directLaunch = await router.openExternalLink(
        "url",
        "https://example.com/direct",
        {},
        { hasOsLaunch: true, isCore: false, pluginId: "ext-launcher", pluginName: "Launcher" }
    );
    assert.equal(directLaunch, true);
    assert.equal(confirmSpecs.length, 2, "approved os:launch must not prompt");
    assert.deepEqual(openedUrls, ["https://example.com/direct"]);

    // 4. Core plugin bypasses confirmation prompt.
    const coreLaunch = await router.openExternalLink(
        "url",
        "https://example.com/core",
        {},
        { hasOsLaunch: false, isCore: true, pluginId: "app-docs", pluginName: "Docs" }
    );
    assert.equal(coreLaunch, true);
    assert.equal(confirmSpecs.length, 2, "Core plugin must not prompt");
    assert.deepEqual(openedUrls, ["https://example.com/direct", "https://example.com/core"]);

    // 5. Routing to an in-app plugin link_handler never prompts even without os:launch.
    state.linkHandlers[0].effectiveHandler = "plugin:inapp-browser";
    const inApp = await router.openExternalLink(
        "url",
        "https://example.com/in-app",
        {},
        { hasOsLaunch: false, isCore: false, pluginId: "ext-reader", pluginName: "External Reader" }
    );
    assert.equal(inApp, true);
    assert.equal(confirmSpecs.length, 2, "in-app plugin link_handler must not prompt for OS launch");
    assert.equal(openedInPlugin.length, 1);

    // 6. Fail-closed when overlayController is unavailable for external OS launch without os:launch.
    state.linkHandlers[0].effectiveHandler = "external";
    const noOverlayRouter = createShellLinkRouter({
        emit() {},
        notify() {},
        spawnWindowByType: () => null,
        state,
        workspaceStore: { getAllWindows: () => [], getWindowType: () => null },
    });
    const failClosed = await noOverlayRouter.openExternalLink(
        "url",
        "https://example.com/fail-closed",
        {},
        { hasOsLaunch: false, isCore: false, pluginId: "ext-reader", pluginName: "External Reader" }
    );
    assert.equal(failClosed, false, "external OS launch without overlayController must fail closed");
});

test("plugins card renders system_devices permissions and enforces manage <-> read checkbox coupling", () => {
    const doc = createMockDocumentFromIndexHtml();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const savedApprovals = [];

    renderPluginsOverview(
        container,
        [
            {
                active: true,
                approvedHostPermissions: [],
                enabled: true,
                id: "ext-devices",
                name: "External Devices",
                origin: "external",
                permissions: ["system_devices:read", "system_devices:manage"],
                required: false,
                riskLevel: "high",
                status: "active",
                uiSlots: [],
                version: "1.0.0",
                wasmMode: "none",
            },
        ],
        {
            allowExternalPlugins: true,
            expandedPluginIds: new Set(["ext-devices"]),
            globalWasmEnabled: false,
            onSetHostPermissions: (pluginId, permissions) => {
                savedApprovals.push({ permissions: [...permissions].sort(), pluginId });
            },
            onToggleExternalApproval() {},
            onToggleExternalPlugins() {},
            onToggleGlobalWasm() {},
            onTogglePluginEnabled() {},
        }
    );

    const readBox = container.querySelector(
        'input[data-action="toggle-host-permission"][data-permission="system_devices:read"]'
    );
    const manageBox = container.querySelector(
        'input[data-action="toggle-host-permission"][data-permission="system_devices:manage"]'
    );
    assert.equal(readBox !== null, true, "system_devices:read checkbox must render");
    assert.equal(manageBox !== null, true, "system_devices:manage checkbox must render");

    // Checking system_devices:manage must automatically check system_devices:read.
    manageBox.checked = true;
    manageBox.dispatchEvent({ stopPropagation() {}, type: "change" });
    assert.equal(readBox.checked, true, "checking system_devices:manage must check system_devices:read");
    assert.deepEqual(savedApprovals[0], {
        permissions: ["system_devices:manage", "system_devices:read"],
        pluginId: "ext-devices",
    });

    // Unchecking system_devices:read must automatically uncheck system_devices:manage.
    readBox.checked = false;
    readBox.dispatchEvent({ stopPropagation() {}, type: "change" });
    assert.equal(
        manageBox.checked,
        false,
        "unchecking system_devices:read must uncheck system_devices:manage"
    );
    assert.deepEqual(savedApprovals[1], {
        permissions: [],
        pluginId: "ext-devices",
    });
});

test("openExternalLink tags ownerPluginId, blocks concurrent prompts, and aborts if external plugin is disabled mid-prompt", async () => {
    const launchedUrls = [];
    const seenOwnerIds = [];
    let resolveConfirm = null;
    const state = {
        activeVaultEpoch: 3,
        disposed: false,
        linkHandlers: [{ effectiveHandler: "external", kind: "url" }],
        pluginDescriptors: new Map([
            [
                "ext-reader",
                {
                    active: true,
                    approvedHostPermissions: [],
                    id: "ext-reader",
                    name: "External Reader",
                    origin: "external",
                    permissions: [],
                },
            ],
        ]),
        transport: {
            async listLinkHandlers() {
                return state.linkHandlers;
            },
            async openExternalUrl(url) {
                launchedUrls.push(url);
            },
        },
    };
    const router = createShellLinkRouter({
        emit() {},
        notify() {},
        overlayController: {
            showConfirm(spec) {
                seenOwnerIds.push(spec.ownerPluginId);
                return new Promise((resolve) => {
                    resolveConfirm = resolve;
                });
            },
        },
        spawnWindowByType: () => null,
        state,
        workspaceStore: { getAllWindows: () => [], getWindowType: () => null },
    });

    const caller = {
        hasOsLaunch: false,
        isCore: false,
        pluginId: "ext-reader",
        pluginName: "External Reader",
    };
    const firstPromise = router.openExternalLink("url", "https://example.com/first", {}, caller);
    await Promise.resolve();
    assert.equal(seenOwnerIds[0], "ext-reader", "confirm dialog must be owner-tagged for unload cleanup");

    // Re-entrant concurrent prompt from the same external plugin must be rejected immediately.
    const concurrentBlocked = await router.openExternalLink(
        "url",
        "https://example.com/second",
        {},
        caller
    );
    assert.equal(concurrentBlocked, false, "concurrent external OS-launch confirm must be rejected");
    assert.equal(seenOwnerIds.length, 1);

    // Disable the external plugin before the user accepts the confirmation dialog.
    state.pluginDescriptors.set("ext-reader", {
        active: false,
        approvedHostPermissions: [],
        id: "ext-reader",
        name: "External Reader",
        origin: "external",
        permissions: [],
    });
    resolveConfirm(true);
    const firstResult = await firstPromise;
    assert.equal(
        firstResult,
        false,
        "confirm resolution after plugin disable must not launch OS browser"
    );
    assert.deepEqual(launchedUrls, []);
});
