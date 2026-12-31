// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit tests for Package 1 screenshot and OS image clipboard contracts:
 * PNG base64 validation, native-to-Web `writeClipboardImageWithFallback`, Tauri transport
 * `captureWindowScreenshot` and `writeClipboardImage`, `shell.clipboard.writeImage`, and
 * entity-blind `shell.openVaultFile(..., { mode: "edit" })` routing.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    MAX_CLIPBOARD_IMAGE_BASE64_BYTES,
    validateClipboardImageBase64,
    writeClipboardImageWithFallback,
} from "../../frontend/shared/clipboard.js";
import { createShellIcon } from "../../frontend/shared/icons.js";
import { createShellClipboardController } from "../../frontend/shell/clipboard.js";
import { createShellFileRouter } from "../../frontend/shell/file_routing.js";
import { createShellApiForPlugin } from "../../frontend/shell/plugin_api.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import { createTauriTransport } from "../../frontend/transport/tauri.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

const SAMPLE_PNG_BASE64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("validateClipboardImageBase64 accepts canonical PNG base64 and rejects malformed or oversized payloads", () => {
    assert.equal(validateClipboardImageBase64(SAMPLE_PNG_BASE64).ok, true);
    assert.equal(validateClipboardImageBase64("").code, "invalid_clipboard_image");
    assert.equal(validateClipboardImageBase64("aGVsbG8=").code, "invalid_clipboard_image");
    assert.equal(validateClipboardImageBase64("iVBORw0KGgo!").code, "invalid_clipboard_image");
    assert.equal(
        validateClipboardImageBase64("iVBORw0KGgo" + "A".repeat(MAX_CLIPBOARD_IMAGE_BASE64_BYTES)).code,
        "clipboard_image_too_large"
    );
});

test("writeClipboardImageWithFallback prefers native Tauri IPC and falls back cleanly to Web ClipboardItem", async () => {
    const nativeWrites = [];
    const webWrites = [];
    class FakeClipboardItem {
        constructor(items) {
            this.items = items;
        }
    }
    const globalObject = {
        Blob,
        ClipboardItem: FakeClipboardItem,
        atob: globalThis.atob,
        navigator: {
            clipboard: {
                async write(entries) {
                    webWrites.push(entries);
                },
            },
        },
    };

    const nativeOk = await writeClipboardImageWithFallback(SAMPLE_PNG_BASE64, {
        globalObject,
        transport: {
            kind: "tauri",
            async writeClipboardImage(payload) {
                nativeWrites.push(payload);
                return true;
            },
        },
    });
    assert.equal(nativeOk, true);
    assert.deepEqual(nativeWrites, [SAMPLE_PNG_BASE64]);
    assert.equal(webWrites.length, 0);

    const webOk = await writeClipboardImageWithFallback(SAMPLE_PNG_BASE64, {
        globalObject,
        transport: { kind: "http" },
    });
    assert.equal(webOk, true);
    assert.equal(webWrites.length, 1);
    assert.equal(webWrites[0][0].items["image/png"].type, "image/png");

    // Validation errors fail closed without calling Web fallback.
    const invalidOk = await writeClipboardImageWithFallback("not-a-png", {
        globalObject,
        transport: { kind: "http" },
    });
    assert.equal(invalidOk, false);
    assert.equal(webWrites.length, 1);
});

test("createTauriTransport normalizes captureWindowScreenshot and validates writeClipboardImage", async () => {
    const calls = [];
    const transport = createTauriTransport({
        core: {
            async invoke(command, args) {
                calls.push({ args, command });
                if (command === "capture_window_screenshot") {
                    return {
                        height: 720,
                        pngBase64: SAMPLE_PNG_BASE64,
                        scaleFactor: 2,
                        width: 1280,
                    };
                }
                if (command === "write_clipboard_image") {
                    return null;
                }
                return null;
            },
        },
    });

    const captured = await transport.captureWindowScreenshot();
    assert.equal(captured.width, 1280);
    assert.equal(captured.height, 720);
    assert.equal(captured.scaleFactor, 2);
    assert.equal(captured.pngBase64, SAMPLE_PNG_BASE64);

    const copied = await transport.writeClipboardImage(SAMPLE_PNG_BASE64);
    assert.equal(copied, true);
    assert.equal(calls[1].command, "write_clipboard_image");
    assert.equal(calls[1].args.pngBase64, SAMPLE_PNG_BASE64);

    await assert.rejects(
        () => transport.writeClipboardImage("not-png"),
        (error) => error?.code === "invalid_clipboard_image"
    );
});

test("shell clipboard broker writeImage writes OS image without clobbering internal vault-files item", async () => {
    const documentObject = createMockDocument();
    const imageWrites = [];
    const workspaceStore = {
        getActiveWorkspace() {
            return { focusedWindowId: "win-1" };
        },
    };
    const broker = createShellClipboardController({
        documentObject,
        emit() {},
        getTransport: () => ({
            kind: "tauri",
            async readClipboardFingerprint() {
                return {
                    byteLength: 0,
                    fingerprint: "os-img-fp",
                    itemCount: 0,
                    kind: "empty",
                };
            },
            async writeClipboardImage(payload) {
                imageWrites.push(payload);
                return true;
            },
        }),
        getVaultEpoch: () => 1,
        workspaceStore,
    });

    await broker.write(
        {
            effect: "copy",
            payload: { entries: [{ isDir: false, relativePath: "Screenshots/shot.png" }] },
            syncToOs: false,
            types: ["stratomicon/vault-files"],
        },
        { sourcePluginId: "app-screenshot", sourceWindowId: "win-1" }
    );
    const wrote = await broker.writeImage(SAMPLE_PNG_BASE64);
    assert.equal(wrote, true);
    assert.deepEqual(imageWrites, [SAMPLE_PNG_BASE64]);
    assert.deepEqual(broker.getInfo().types, ["stratomicon/vault-files"]);
    broker.dispose();
});

test("shell.clipboard.writeImage enforces clipboard:write permission on plugin API", async () => {
    const documentObject = createMockDocument();
    const workspaceStore = createWorkspaceStore();
    const written = [];
    const baseContext = {
        clipboardController: {
            async writeImage(payload) {
                written.push(payload);
                return true;
            },
        },
        documentObject,
        emit() {},
        getFocusedPluginId: () => "ext-demo",
        globalObject: { navigator: { userActivation: { isActive: true } } },
        isModalOpen: () => false,
        isPluginSettingsTabActive: () => false,
        notify() {},
        on: () => () => {},
        state: {
            activeVaultEpoch: 1,
            pluginDescriptors: new Map(),
        },
        workspaceStore,
    };

    const unpermitted = {
        active: true,
        approvedHostPermissions: [],
        id: "ext-demo",
        origin: "external",
        permissions: ["file:read"],
    };
    baseContext.state.pluginDescriptors.set("ext-demo", unpermitted);
    const deniedApi = createShellApiForPlugin(baseContext, unpermitted);
    assert.equal(await deniedApi.clipboard.writeImage(SAMPLE_PNG_BASE64), false);
    assert.equal(written.length, 0);

    const permitted = {
        active: true,
        approvedHostPermissions: ["clipboard:write"],
        id: "app-screenshot",
        origin: "core",
        permissions: ["clipboard:write"],
    };
    baseContext.state.pluginDescriptors.set("app-screenshot", permitted);
    const allowedApi = createShellApiForPlugin(baseContext, permitted);
    assert.equal(await allowedApi.clipboard.writeImage(SAMPLE_PNG_BASE64), true);
    assert.deepEqual(written, [SAMPLE_PNG_BASE64]);
});

test("openVaultFile forwards normalized mode (edit/view) to file_handler window_slot launchParams and callback", async () => {
    const workspaceStore = createWorkspaceStore();
    const receivedCalls = [];
    const spawnCalls = [];
    workspaceStore.registerWindowType({
        icon: "image",
        mount: () => () => {},
        onOpenVaultFile: (payload) => receivedCalls.push(payload),
        pluginId: "app-media",
        title: "Media viewer",
        typeId: "app-media:viewer",
        windowMode: "multi",
    });

    const state = {
        activeVaultEpoch: 4,
        disposed: false,
        pluginDescriptors: new Map([
            [
                "app-media",
                {
                    active: true,
                    fileHandlers: [{ windowSlot: "viewer" }],
                    id: "app-media",
                },
            ],
        ]),
        transport: {
            async openVaultFile(relativePath) {
                return {
                    fileName: "shot.png",
                    handler: { windowSlot: "viewer" },
                    kind: "plugin_handled",
                    pluginId: "app-media",
                    relativePath,
                    sizeBytes: 123,
                };
            },
        },
    };

    const router = createShellFileRouter({
        emit() {},
        notify() {},
        openEntity: () => false,
        spawnWindowByType(typeId, spawnOptions) {
            spawnCalls.push({ spawnOptions, typeId });
            return { typeId, windowId: `win-${spawnCalls.length}` };
        },
        state,
        workspaceStore,
    });

    const openedEdit = await router.openVaultFile("Screenshots/shot.png", { mode: "edit" });
    assert.equal(openedEdit, true);
    assert.equal(spawnCalls[0].spawnOptions.launchParams.mode, "edit");
    assert.equal(receivedCalls[0].mode, "edit");

    const openedDefault = await router.openVaultFile("Screenshots/shot.png", {
        mode: /** @type {any} */ ("invalid"),
    });
    assert.equal(openedDefault, true);
    assert.equal(spawnCalls[1].spawnOptions.launchParams.mode, "view");
    assert.equal(receivedCalls[1].mode, "view");

    const doc = createMockDocument();
    const icon = createShellIcon(doc, "camera");
    assert.equal(icon.tagName.toLowerCase(), "svg");
});
