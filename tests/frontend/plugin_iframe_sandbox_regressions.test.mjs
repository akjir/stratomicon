// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import { mountApp } from "../../frontend/app.js";
import {
    SLOW_RPC_THRESHOLD_MS,
    createPluginBridgeDiagnosticsCollector,
} from "../../frontend/plugin-host/bridge_diagnostics.js";
import { mountPluginHostView } from "../../frontend/plugin-host/file_views.js";
import { createPluginLogApi } from "../../frontend/plugin-host/helpers.js";
import { initializeSandboxSession } from "../../frontend/plugin-host/iframe_assets.js";
import {
    SANDBOX_IFRAME_ATTRIBUTE,
    activateSandboxedExternalPlugin,
    mountSandboxedPluginIframe,
    serializeNomContextSnapshot,
} from "../../frontend/plugin-host/iframe_host.js";
import {
    MAX_RPC_PAYLOAD_NODES,
    createPluginBridgeRpcDispatcher,
    filterCoreEventForPlugin,
    inspectUntrustedPayloadBounds,
    validatePluginBridgeRequest,
} from "../../frontend/plugin-host/iframe_rpc.js";
import {
    attachSandboxHostObservers,
    canAcceptSandboxFocus,
    canAcceptSandboxHover,
} from "../../frontend/plugin-host/iframe_slots.js";
import {
    disposeAllLazyPluginRuntimes,
    trimLazyPluginRuntimes,
} from "../../frontend/plugin-host/lazy_runtime.js";
import { mountNomPluginElement, resolveBlockHandler, resolveEntityHandler } from "../../frontend/plugin-host/nom_views.js";
import {
    createScopedPluginFilesApi,
    createScopedPluginSettingsApi,
    createScopedPluginSystemFsApi,
    createScopedPluginTransport,
    getActivePluginMediaUrlPoolStats,
    trimAllPluginMediaUrlPools,
} from "../../frontend/plugin-host/sandbox.js";
import {
    PLUGIN_BRIDGE_PROTOCOL,
    buildSandboxFrameDocument,
    computeSha256Base64,
} from "../../frontend/plugin-host/sandbox_bootstrap.js";
import { SANDBOX_BASE_STYLES } from "../../frontend/plugin-host/sandbox_crypto.js";
import { SANDBOX_KIT } from "../../frontend/plugin-host/sandbox_kit_entry.js";
import { createSandboxUiAdapter } from "../../frontend/plugin-host/sandbox_ui_adapter.js";
import { createSandboxWindowController } from "../../frontend/plugin-host/sandbox_window_shell.js";
import { MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN } from "../../frontend/shared/data_transfer.js";
import { createShellSessionStateController } from "../../frontend/shell/session_state.js";
import { createTilingStage } from "../../frontend/tiling/stage.js";
import { createWindowShell } from "../../frontend/tiling/window_shell.js";
import { createWorkspaceStore } from "../../frontend/tiling/workspace_store.js";
import { TransportError } from "../../frontend/transport/errors.js";
import {
    fetchPluginAssetText,
    fetchUiKitStylesText,
    validatePluginSandboxAssetUrl,
} from "../../frontend/transport/plugin_assets.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    MockElement,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

test("Pass 1 audit regressions (sandbox UI kit): CSP VM isolation, password/null inputs, array el className, nested isEditableTarget, pointerDrag parity/rAF/throw-safety, and overlay prompt/choose/popover fixes", async () => {
    // 1. CSP self-containment: compiled bootstrap script runs in a clean vm context with zero module closures.
    const frameDoc = buildSandboxFrameDocument();
    const postedReady = [];
    const vmDoc = createMockDocument();
    const vmRoot = vmDoc.createElement("div");
    vmRoot.id = "plugin-root";
    vmDoc.body.appendChild(vmRoot);
    const vmWindow = {
        addEventListener() {},
        history: { replaceState() {} },
        location: { hash: "#nonce=0123456789abcdef0123456789abcdef", pathname: "/", search: "" },
        parent: {
            postMessage(payload) {
                postedReady.push(payload);
            },
        },
        removeEventListener() {},
    };
    const vmContext = vm.createContext({
        AbortController,
        Blob,
        Date,
        Map,
        Math,
        Number,
        Object,
        Promise,
        RangeError,
        RegExp,
        Set,
        String,
        Symbol,
        URL,
        clearTimeout,
        document: vmDoc,
        setTimeout,
        window: vmWindow,
    });
    new vm.Script(frameDoc.scriptSource).runInContext(vmContext);
    assert.equal(postedReady.length, 1);
    assert.equal(postedReady[0].type, "sandbox:ready");

    // 2. Mount a real sandboxed plugin with shellApi to verify sandbox UI components, DOM, pointerDrag, and overlays.
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let capturedContext = null;
    const delegatedPromptCalls = [];
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-ui-audit": {
                activate(ctx) {
                    capturedContext = ctx;
                    return { dispose() {} };
                },
            },
        },
    });
    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "mock-ui-audit",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-ui-audit", origin: "external", permissions: [] },
        shellApi: {
            async showPrompt(spec) {
                delegatedPromptCalls.push(spec);
                return "from-host";
            },
        },
        surface: "window",
        transport: { kind: "tauri" },
    });
    try {
        await handle.ready;
        await settleSandboxMessages();
        const iframeDoc = harness.frames[0].frameDocument;
        const { components, dom, overlays, pointerDrag } = capturedContext.ui;

        // Finding 2 & 3: password input type + null value rendering as "" (not "null").
        const passwordInput = components.createInput(iframeDoc, { type: "password", value: null });
        assert.equal(passwordInput.type, "password", "password input must not degrade to text");
        assert.equal(passwordInput.value, "", "createInput({ value: null }) must render empty string");
        const nullTextarea = components.createTextarea(iframeDoc, { value: null });
        assert.equal(nullTextarea.value, "", "createTextarea({ value: null }) must render empty string");

        // Finding 4: el() array className uses composeClasses without comma coercion.
        const multiClassNode = dom.el("div", { className: ["alpha", "beta", null, "alpha"] });
        assert.equal(multiClassNode.className, "alpha beta");

        // Finding 5: isEditableTarget handles nested contenteditable="false" inside contenteditable="true"
        // while keeping form controls editable.
        const editableOuter = iframeDoc.createElement("div");
        editableOuter.setAttribute("contenteditable", "true");
        const nonEditableSpan = iframeDoc.createElement("span");
        nonEditableSpan.setAttribute("contenteditable", "false");
        const nestedButton = iframeDoc.createElement("button");
        const nestedInput = iframeDoc.createElement("input");
        nestedInput.isContentEditable = false;
        nonEditableSpan.append(nestedButton, nestedInput);
        editableOuter.appendChild(nonEditableSpan);
        assert.equal(dom.isEditableTarget(nestedButton), false, "button inside contenteditable=false must not be editable");
        assert.equal(dom.isEditableTarget(nestedInput), true, "actual input inside contenteditable=false remains editable");

        const browserSimulatedButton = iframeDoc.createElement("button");
        browserSimulatedButton.isContentEditable = false;
        editableOuter.isContentEditable = true;
        editableOuter.appendChild(browserSimulatedButton);
        assert.equal(
            dom.isEditableTarget(browserSimulatedButton),
            false,
            "HTMLElement with isContentEditable === false inside editable parent must not be editable"
        );
        const editableText = iframeDoc.createTextNode("text");
        editableOuter.appendChild(editableText);
        assert.equal(dom.isEditableTarget(editableText), true, "text node inside editable parent remains editable");

        // Findings 6, 7, 8: pointerDrag beginDrag, shouldSuppressClick, passive pointermove, rAF coalescing,
        // Read->Write ordering, Escape stopPropagation, live Ctrl copy toggle, resolved.label, 2D auto-scroll,
        // try...finally cleanup on resolveDropTarget throw, and 250ms click-suppression timer cleanup.
        let fakeNow = 1_000;
        const rafQueue = [];
        const timeoutQueue = [];
        const addListenerCalls = [];
        const removeListenerCalls = [];
        const dragDoc = createMockDocument();
        const origAdd = dragDoc.addEventListener.bind(dragDoc);
        const origRemove = dragDoc.removeEventListener.bind(dragDoc);
        dragDoc.addEventListener = (type, fn, opts) => {
            addListenerCalls.push({ opts, type });
            return origAdd(type, fn, opts);
        };
        dragDoc.removeEventListener = (type, fn, opts) => {
            removeListenerCalls.push({ opts, type });
            return origRemove(type, fn, opts);
        };
        const dragWin = {
            addEventListener() {},
            cancelAnimationFrame(id) {
                const index = rafQueue.findIndex((entry) => entry.id === id);
                if (index >= 0) {
                    rafQueue.splice(index, 1);
                }
            },
            clearTimeout(id) {
                const index = timeoutQueue.findIndex((entry) => entry.id === id);
                if (index >= 0) {
                    timeoutQueue.splice(index, 1);
                }
            },
            removeEventListener() {},
            requestAnimationFrame(cb) {
                const id = rafQueue.length + 1;
                rafQueue.push({ cb, id });
                return id;
            },
            setTimeout(cb, ms) {
                const id = timeoutQueue.length + 1;
                timeoutQueue.push({ cb, id, ms });
                return id;
            },
        };

        const dropTargetEl = dragDoc.createElement("div");
        const scrollContainer = dragDoc.createElement("div");
        dragDoc.body.append(dropTargetEl, scrollContainer);
        scrollContainer.scrollTop = 40;
        scrollContainer.scrollHeight = 400;
        scrollContainer.clientHeight = 100;
        scrollContainer.scrollLeft = 40;
        scrollContainer.scrollWidth = 400;
        scrollContainer.clientWidth = 100;
        scrollContainer.getBoundingClientRect = () => ({
            bottom: 100,
            height: 100,
            left: 0,
            right: 100,
            top: 0,
            width: 100,
        });
        let resolveCallCount = 0;
        let ghostTransformAtResolve = null;
        let throwOnNextResolve = false;
        const droppedPayloads = [];
        const dragController = pointerDrag.createPointerDragController({
            documentObject: dragDoc,
            enableCopyMode: true,
            globalObject: dragWin,
            now: () => fakeNow,
            onDrop: (payload) => droppedPayloads.push(payload),
            resolveDropTarget(pointerX, pointerY, info) {
                resolveCallCount += 1;
                const ghostNode = dragDoc.body.querySelector(".skit-drag-ghost");
                ghostTransformAtResolve = ghostNode?.style?.transform ?? "";
                if (throwOnNextResolve) {
                    throw new Error("drop resolve boom");
                }
                return {
                    element: dropTargetEl,
                    label: info.mode === "copy" ? "Clone here" : "Place here",
                    scrollContainer,
                    target: { x: pointerX, y: pointerY },
                };
            },
        });
        assert.equal(typeof dragController.beginDrag, "function");
        assert.equal(typeof dragController.shouldSuppressClick, "function");
        assert.equal("startDrag" in dragController, false);

        dragController.beginDrag({ button: 0, clientX: 50, clientY: 50, pointerId: 7 }, { items: ["item-a"], label: "Alpha" });
        const pointerMoveReg = addListenerCalls.find((entry) => entry.type === "pointermove");
        assert.equal(pointerMoveReg?.opts?.passive, true, "pointermove must be registered passive");
        const keyDownReg = addListenerCalls.find((entry) => entry.type === "keydown");
        assert.equal(keyDownReg?.opts, true, "keydown must be registered in capture phase");

        // Coalesce two pointermoves into a single rAF frame; Read (resolveDropTarget) runs BEFORE ghost transform write.
        dragDoc.dispatchEvent({ clientX: 5, clientY: 5, ctrlKey: false, pointerId: 7, type: "pointermove" });
        const ghostAfterActivate = dragDoc.body.querySelector(".skit-drag-ghost");
        const initialGhostTransform = ghostAfterActivate.style.transform;
        dragDoc.dispatchEvent({ clientX: 8, clientY: 8, ctrlKey: false, pointerId: 7, type: "pointermove" });
        assert.equal(resolveCallCount, 0, "pointermove must coalesce into rAF frame");
        assert.equal(rafQueue.length, 1);
        rafQueue.shift().cb(16);
        assert.equal(resolveCallCount, 1);
        assert.equal(
            ghostTransformAtResolve,
            initialGhostTransform,
            "resolveDropTarget DOM read must run before ghost transform write"
        );
        assert.ok(scrollContainer.scrollTop < 40 && scrollContainer.scrollLeft < 40, "2D edge auto-scroll must scroll both axes");
        assert.equal(dragDoc.body.querySelector(".skit-drag-ghost-mode").textContent, "Place here");

        // Live Control keydown/keyup toggles copy mode and badge override.
        dragDoc.dispatchEvent({ key: "Control", repeat: false, type: "keydown" });
        assert.equal(dragDoc.body.querySelector(".skit-drag-ghost-mode").textContent, "Clone here");
        assert.equal(ghostAfterActivate.classList.contains("skit-drag-ghost-copy"), true);
        dragDoc.dispatchEvent({ ctrlKey: false, key: "Control", type: "keyup" });
        assert.equal(dragDoc.body.querySelector(".skit-drag-ghost-mode").textContent, "Place here");

        // Escape stops propagation and cancels drag + arms 250ms click-suppression timer.
        let escapeStopped = false;
        dragDoc.dispatchEvent({
            key: "Escape",
            preventDefault() {},
            stopPropagation() {
                escapeStopped = true;
            },
            type: "keydown",
        });
        assert.equal(escapeStopped, true, "Escape during drag must call stopPropagation");
        assert.equal(dragController.isDragging(), false);
        assert.equal(dragController.shouldSuppressClick(), true);
        assert.equal(timeoutQueue.length, 1, "armClickSuppression must schedule 250ms cleanup timer");
        assert.equal(timeoutQueue[0].ms, 250);
        fakeNow += 300;
        timeoutQueue.shift().cb();
        assert.equal(dragController.shouldSuppressClick(), false);
        assert.ok(
            removeListenerCalls.some((entry) => entry.type === "click" && entry.opts === true),
            "250ms timer must clean up capture click listener"
        );

        // Throwing resolveDropTarget during pointerup still tears down drag session cleanly.
        dragController.beginDrag({ button: 0, clientX: 50, clientY: 50, pointerId: 9 }, { items: ["item-b"] });
        dragDoc.dispatchEvent({ clientX: 70, clientY: 70, ctrlKey: false, pointerId: 9, type: "pointermove" });
        assert.equal(dragController.isDragging(), true);
        throwOnNextResolve = true;
        assert.throws(() => {
            dragDoc.dispatchEvent({ clientX: 72, clientY: 72, ctrlKey: false, pointerId: 9, type: "pointerup" });
        }, /drop resolve boom/);
        assert.equal(dragController.isDragging(), false, "try...finally must clear active session on throw");
        assert.equal(dragDoc.body.querySelector(".skit-drag-ghost") === null, true, "ghost must be removed on throw");
        assert.equal(dragDoc.body.classList.contains("skit-is-dragging"), false);
        dragController.dispose();

        // Findings 9 & 10: overlays.prompt local fallback when validate is a function, choose ArrowLeft/ArrowRight,
        // and showPopover Escape stopImmediatePropagation.
        const overlayService = overlays.createOverlayService({ documentObject: iframeDoc });
        assert.equal(await overlayService.prompt({ title: "No validator" }), "from-host");
        assert.equal(delegatedPromptCalls.length, 1);

        const validatedPromptPromise = overlayService.prompt({
            defaultValue: "bad",
            title: "Validated",
            validate: (candidate) => (candidate === "good" ? null : "Must be good"),
        });
        assert.equal(
            delegatedPromptCalls.length,
            1,
            "prompt with validate function must fall back to local modal instead of RPC"
        );
        const localPromptInput = iframeDoc.body.querySelector('[data-skit-prompt-input="true"]');
        const localConfirmBtn = iframeDoc.body.querySelector('[data-skit-dialog-confirm="true"]');
        localConfirmBtn.click();
        assert.equal(iframeDoc.body.querySelector(".skit-dialog-error").textContent, "Must be good");
        localPromptInput.value = "good";
        localConfirmBtn.click();
        assert.equal(await validatedPromptPromise, "good");

        // choose() ArrowLeft/ArrowRight cycling.
        const choosePromise = overlayService.choose({
            choices: [
                { id: "first", label: "First" },
                { defaultFocus: true, id: "second", label: "Second" },
                { id: "third", label: "Third" },
            ],
            title: "Pick one",
        });
        const firstBtn = iframeDoc.body.querySelector('[data-skit-choice="first"]');
        const secondBtn = iframeDoc.body.querySelector('[data-skit-choice="second"]');
        const thirdBtn = iframeDoc.body.querySelector('[data-skit-choice="third"]');
        const actionsEl = iframeDoc.body.querySelector(".skit-dialog-actions");
        iframeDoc.activeElement = secondBtn;
        actionsEl.dispatchEvent({ key: "ArrowRight", preventDefault() {}, type: "keydown" });
        assert.ok(iframeDoc.activeElement === thirdBtn, "ArrowRight must move focus to next choice button");
        actionsEl.dispatchEvent({ key: "ArrowLeft", preventDefault() {}, type: "keydown" });
        assert.ok(iframeDoc.activeElement === secondBtn, "ArrowLeft must move focus to previous choice button");
        actionsEl.dispatchEvent({ key: "ArrowLeft", preventDefault() {}, type: "keydown" });
        assert.ok(iframeDoc.activeElement === firstBtn);
        firstBtn.click();
        assert.deepEqual(await choosePromise, { actionId: "first", applyToAll: false });

        // showPopover() Escape calls stopImmediatePropagation.
        const anchorBtn = iframeDoc.createElement("button");
        iframeDoc.body.appendChild(anchorBtn);
        overlayService.showPopover({
            anchor: anchorBtn,
            mount(popContainer) {
                popContainer.textContent = "Menu";
            },
        });
        let immediateStopped = false;
        iframeDoc.dispatchEvent({
            key: "Escape",
            preventDefault() {},
            stopImmediatePropagation() {
                immediateStopped = true;
            },
            stopPropagation() {},
            type: "keydown",
        });
        assert.equal(immediateStopped, true, "showPopover Escape must call stopImmediatePropagation");
        assert.equal(overlayService.isPopoverOpen(), false);
        overlayService.dispose();
    } finally {
        await handle.disposeAsync({ immediate: true });
    }
});

test("Pass 1 audit regressions (sandbox runtime & windowShell): clone-safe modal specs, state.clear timer cancel, command disposer guard, DataCloneError mapping, unmount overlays/native CE/slot snapshot, drawer resize/mount/disposer/captureCloseState", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let capturedContext = null;
    let capturedWindowShell = null;
    const confirmedSpecs = [];
    const promptedSpecs = [];
    const registeredCommands = new Map();
    const unregisteredIds = [];
    const savedStates = [];
    const clearedStates = [];
    const drawerSyncs = [];
    const pluginErrors = [];
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-rt-audit": {
                activate(ctx) {
                    capturedContext = ctx;
                    ctx.shell.mountWindowSlot("main", (windowContext) => {
                        capturedWindowShell = windowContext.windowShell;
                    });
                    return { dispose() {} };
                },
            },
        },
    });
    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "mock-rt-audit",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        onPluginError: (msg) => pluginErrors.push(msg),
        plugin: { id: "ext-rt-audit", origin: "external", permissions: [] },
        scopedState: {
            clear: async (epoch) => {
                clearedStates.push(epoch);
                return true;
            },
            load: async () => null,
            save: async (data) => {
                savedStates.push(data);
                return true;
            },
        },
        shellApi: {
            registerCommand(spec) {
                registeredCommands.set(spec.id, spec);
                return () => {
                    unregisteredIds.push(spec.id);
                    registeredCommands.delete(spec.id);
                };
            },
            async showConfirm(spec) {
                confirmedSpecs.push(spec);
                return true;
            },
            async showPrompt(spec) {
                promptedSpecs.push(spec);
                return "ok";
            },
        },
        slotId: "main",
        surface: "window",
        transport: { kind: "tauri" },
        windowShellCallbacks: {
            syncDrawers(payload) {
                drawerSyncs.push(payload);
            },
        },
    });
    try {
        await handle.ready;
        await settleSandboxMessages();
        const iframeDoc = harness.frames[0].frameDocument;

        // Finding 11: shell.showConfirm & shell.showPrompt project only clone-safe fields (no DataCloneError on functions).
        assert.equal(
            await capturedContext.shell.showConfirm({
                body: "Proceed?",
                cancelLabel: "No",
                confirmDanger: true,
                confirmLabel: "Yes",
                nonCloneable: () => "boom",
                title: "Confirm",
            }),
            true
        );
        assert.equal(confirmedSpecs[0].title, "Confirm");
        assert.equal(confirmedSpecs[0].confirmDanger, true);
        assert.equal(
            await capturedContext.shell.showPrompt({
                defaultValue: "abc",
                selectStem: true,
                title: "Enter",
                validate: () => null,
            }),
            "ok"
        );
        assert.equal(promptedSpecs[0].defaultValue, "abc");
        assert.equal(promptedSpecs[0].selectStem, true);

        // Finding 14: DataCloneError from postMessage maps to "invalid_params" (not "plugin_unloaded").
        await assert.rejects(
            () => capturedContext.bridge.request("shell.notify", { message: () => "uncloneable" }),
            (error) => error.code === "invalid_params",
            "DataCloneError on postMessage must reject with invalid_params"
        );

        // Finding 12: state.clear() cancels pending debounced markDirty save timer.
        capturedContext.state.registerProvider({
            autoRestore: false,
            capture: () => ({ stale: true }),
            restore() {},
        });
        capturedContext.state.markDirty();
        await capturedContext.state.clear();
        await new Promise((resolve) => setTimeout(resolve, 200));
        assert.equal(savedStates.length, 0, "state.clear must cancel pending debounced markDirty timer");
        assert.equal(clearedStates.length, 1);

        // Finding 13: stale registerCommand disposer must NOT unregister a newer overwritten handler.
        let runLog = [];
        const disposeFirst = capturedContext.shell.registerCommand({
            id: "dup-cmd",
            run: () => runLog.push("first"),
            title: "First",
        });
        await settleSandboxMessages();
        const disposeSecond = capturedContext.shell.registerCommand({
            id: "dup-cmd",
            run: () => runLog.push("second"),
            title: "Second",
        });
        await settleSandboxMessages();
        const unregCountBeforeStaleDispose = unregisteredIds.length;
        disposeFirst();
        await settleSandboxMessages();
        assert.equal(
            unregisteredIds.length,
            unregCountBeforeStaleDispose,
            "stale command disposer must not send shell.unregisterCommand"
        );
        assert.equal(registeredCommands.has("dup-cmd"), true);
        registeredCommands.get("dup-cmd").run();
        await settleSandboxMessages();
        assert.deepEqual(runLog, ["second"]);
        disposeSecond();
        await settleSandboxMessages();

        // Finding 17: slot:action snapshots handler list when a handler disposes itself mid-dispatch.
        const slotCalls = [];
        let disposeSelf = () => {};
        disposeSelf = capturedContext.shell.registerRibbonAction({
            id: "act",
            onClick() {
                slotCalls.push("first");
                disposeSelf();
            },
        });
        capturedContext.shell.registerRibbonAction({
            id: "act",
            onClick() {
                slotCalls.push("second");
            },
        });
        handle.sendEvent("slot:action", { slotId: "act" });
        await settleSandboxMessages();
        assert.deepEqual(slotCalls, ["first", "second"], "self-disposing ribbon action must not skip subsequent handlers");

        // Findings 18, 19, 20, 21: windowShell drawer mount error isolation, stale disposer reference safety,
        // pointerId filtering/passive resize/no-unmount-sync, and onCaptureCloseState parity.
        const syncCountBeforeThrowingDrawer = drawerSyncs.length;
        capturedWindowShell.registerDrawerView("left", {
            id: "broken-view",
            mount(pane) {
                pane.textContent = "partial";
                throw new Error("drawer mount failed");
            },
            title: "Broken",
        });
        capturedWindowShell.setDrawerOpen("left", true);
        await settleSandboxMessages();
        assert.equal(
            iframeDoc.querySelector('[data-drawer-view-id="broken-view"].tile-sandbox-drawer-pane'),
            null,
            "throwing drawer mount must clean up partial pane"
        );
        assert.ok(drawerSyncs.length > syncCountBeforeThrowingDrawer, "throwing drawer mount must still sync to host");
        assert.ok(pluginErrors.some((msg) => msg.includes("drawer mount failed")));

        // Finding 20: stale drawer disposer must not delete a newly re-registered view with the same id.
        const disposeDrawer1 = capturedWindowShell.registerDrawerView("right", {
            id: "shared-id",
            mount(pane) {
                pane.textContent = "v1";
            },
            title: "V1",
        });
        disposeDrawer1();
        const disposeDrawer2 = capturedWindowShell.registerDrawerView("right", {
            id: "shared-id",
            mount(pane) {
                pane.textContent = "v2";
            },
            title: "V2",
        });
        disposeDrawer1(); // stale second call
        capturedWindowShell.setDrawerOpen("right", true);
        await settleSandboxMessages();
        assert.equal(
            iframeDoc.querySelector('.tile-sandbox-drawer-right .tile-sandbox-drawer-pane')?.textContent,
            "v2",
            "stale drawer disposer must not remove re-registered drawer view"
        );
        disposeDrawer2();

        // Finding 18: drawer resize uses { passive: true } pointermove, filters pointerId,
        // does not accumulate drag cleanups, and skips syncToHost on unmount teardown.
        const iframeAddListenerCalls = [];
        const origIframeAdd = iframeDoc.addEventListener.bind(iframeDoc);
        iframeDoc.addEventListener = (type, fn, opts) => {
            iframeAddListenerCalls.push({ opts, type });
            return origIframeAdd(type, fn, opts);
        };
        const leftHandle = iframeDoc.querySelector(".tile-sandbox-drawer-resize-left");
        leftHandle.dispatchEvent({ button: 0, clientX: 200, clientY: 50, pointerId: 11, preventDefault() {}, type: "pointerdown" });
        const drawerMoveReg = iframeAddListenerCalls.find((entry) => entry.type === "pointermove");
        assert.equal(drawerMoveReg?.opts?.passive, true, "drawer resize pointermove must be passive");
        // Mismatched pointerId must be ignored.
        iframeDoc.dispatchEvent({ clientX: 350, clientY: 50, pointerId: 99, type: "pointermove" });
        assert.equal(
            iframeDoc.querySelector(".tile-sandbox-window-body").style.getPropertyValue("--tile-sandbox-left-width"),
            "224px",
            "mismatched pointerId must not resize drawer"
        );
        iframeDoc.dispatchEvent({ clientX: 260, clientY: 50, pointerId: 11, type: "pointermove" });
        assert.equal(
            iframeDoc.querySelector(".tile-sandbox-window-body").style.getPropertyValue("--tile-sandbox-left-width"),
            "284px"
        );
        // Leave drag active across unmount + open a local modal to verify Finding 16 & Finding 18 on unmount.
        const openModalService = capturedContext.ui.overlays.createOverlayService({ documentObject: iframeDoc });
        openModalService.showCustomModal({ body: "Open on unmount", title: "Modal" });
        assert.equal(iframeDoc.body.querySelector(".skit-modal-backdrop") !== null, true);

        // Finding 21: onCaptureCloseState handler invoked on window:captureCloseState event.
        let closeStateCaptured = 0;
        capturedWindowShell.onCaptureCloseState(() => {
            closeStateCaptured += 1;
            return { scrollTop: 42 };
        });
        handle.sendEvent("window:captureCloseState", {});
        await settleSandboxMessages();
        assert.equal(closeStateCaptured, 1, "window:captureCloseState must invoke registered onCaptureCloseState handlers");

        // Unmount must dispose active local overlay services cleanly (Finding 16) and skip resize syncToHost (Finding 18).
        const drawerSyncCountBeforeUnmount = drawerSyncs.length;
        await handle.disposeAsync();
        await settleSandboxMessages();
        const nonNullSyncsAfterUnmount = drawerSyncs
            .slice(drawerSyncCountBeforeUnmount)
            .filter((entry) => entry !== null);
        assert.equal(
            nonNullSyncsAfterUnmount.length,
            0,
            "unmounting during active drawer resize must not emit windowShell.syncDrawers"
        );
        assert.equal(
            iframeDoc.body.querySelector(".skit-modal-backdrop"),
            null,
            "performUnmount must dispose active local overlay services and remove backdrops"
        );
    } finally {
        handle.dispose({ immediate: true });
    }

    // Finding 15: performUnmount does not double-invoke disconnectedCallback on natively connected Custom Elements.
    const ceContainer = doc.createElement("div");
    doc.body.appendChild(ceContainer);
    let nativeDisconnectCount = 0;
    const ceHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-native-ce": {
                registerNomComponents(scope) {
                    scope.HTMLElement = MockElement;
                    scope.customElements.define(
                        "ext-native-elem",
                        class extends MockElement {
                            setPluginContext() {}

                            disconnectedCallback() {
                                nativeDisconnectCount += 1;
                            }
                        }
                    );
                },
            },
        },
    });
    const ceHandle = mountSandboxedPluginIframe(ceContainer, {
        documentObject: doc,
        entrySource: "mock-native-ce",
        globalObject: ceHarness.globalObject,
        nomContext: { block: { children: [], directive: "x", id: "b1" } },
        onIframeMounted(info) {
            ceHarness.onSandboxIframeMounted(info);
            const frameDoc = ceHarness.frames.at(-1).frameDocument;
            const pluginRoot = frameDoc.getElementById("plugin-root");
            const originalReplaceChildren = pluginRoot.replaceChildren.bind(pluginRoot);
            pluginRoot.replaceChildren = (...nextNodes) => {
                const previousChildren = [...pluginRoot.childNodes];
                originalReplaceChildren(...nextNodes);
                for (const child of previousChildren) {
                    if (typeof child.disconnectedCallback === "function") {
                        child.disconnectedCallback();
                    }
                }
            };
        },
        plugin: { id: "ext-native-ce", origin: "external", permissions: [] },
        surface: "nom_block",
        tagName: "ext-native-elem",
        transport: { kind: "tauri" },
    });
    try {
        await ceHandle.ready;
        await settleSandboxMessages();
        await ceHandle.disposeAsync();
        await settleSandboxMessages();
        assert.equal(
            nativeDisconnectCount,
            1,
            "connected native Custom Element must receive disconnectedCallback exactly once on sandbox unmount"
        );
    } finally {
        ceHandle.dispose({ immediate: true });
    }
});

test("Pass 1 audit regressions (iframe host, RPC, and slots): sync handler dispatch, array smuggling/sparse DoS, Escape focus gate, fail-closed interactive auth, drawer ID clamping, plugin-wide command cap, and retry guards", async () => {
    const plugin = {
        approvedHostPermissions: ["os:launch"],
        id: "ext-host-audit",
        origin: "external",
        permissions: ["file:read", "os:launch"],
    };
    const rawTransport = {
        kind: "tauri",
        async openFileExternally() {
            return null;
        },
    };
    const scopedTransport = createScopedPluginTransport(rawTransport, plugin);
    const scopedSettings = createScopedPluginSettingsApi(scopedTransport, plugin);
    const scopedLog = createPluginLogApi(scopedTransport, plugin.id);

    // Finding 22: handleRequest invokes handler(params) synchronously so immediate dispose() cleans up
    // commands/modals instead of letting them execute post-dispose on a microtask.
    let hostCommandRegistered = 0;
    let hostCommandDisposed = 0;
    const syncDispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => true,
        plugin,
        scopedLog,
        scopedSettings,
        scopedTransport,
        shellApi: {
            registerCommand() {
                hostCommandRegistered += 1;
                return () => {
                    hostCommandDisposed += 1;
                };
            },
        },
    });
    const inFlightReq = syncDispatcher.handleRequest({
        id: 1,
        method: "shell.registerCommand",
        params: { id: "sync-cmd", title: "Sync" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    syncDispatcher.dispose();
    const syncRes = await inFlightReq;
    assert.equal(hostCommandRegistered, 1, "handler must run synchronously before dispose");
    assert.equal(hostCommandDisposed, 1, "dispose must immediately release command registered synchronously");
    assert.equal(syncRes.ok, false);
    assert.equal(syncRes.error.code, "plugin_unloaded");

    // Finding 23: walkPayloadNode rejects smuggled non-index properties on arrays and giant sparse arrays in O(1).
    const smuggledArray = [1, 2];
    smuggledArray.evilProp = "smuggled";
    const smuggledCheck = inspectUntrustedPayloadBounds({ items: smuggledArray }, 1024 * 1024);
    assert.equal(smuggledCheck.ok, false);
    assert.equal(smuggledCheck.code, "invalid_params");

    const leadingZeroArray = [1];
    leadingZeroArray["01"] = "smuggled";
    const leadingZeroCheck = inspectUntrustedPayloadBounds({ items: leadingZeroArray }, 1024 * 1024);
    assert.equal(leadingZeroCheck.ok, false);
    assert.equal(leadingZeroCheck.code, "invalid_params");

    const sparseStart = Date.now();
    const giantSparseArray = new Array(1_000_000);
    const sparseCheck = inspectUntrustedPayloadBounds({ items: giantSparseArray }, 1024 * 1024);
    assert.equal(sparseCheck.ok, false);
    assert.equal(sparseCheck.code, "payload_too_large");
    assert.ok(Date.now() - sparseStart < 100, "sparse array rejection must be O(1)");

    // Finding 25: RPC dispatcher fails closed when neither isAuthorizedInteractive nor shellApi is supplied.
    let focusCalls = 0;
    const failClosedDispatcher = createPluginBridgeRpcDispatcher({
        globalObject: { navigator: { userActivation: { isActive: true } } },
        isAlive: () => true,
        plugin,
        scopedLog,
        scopedSettings,
        scopedTransport,
        windowShellCallbacks: {
            focus() {
                focusCalls += 1;
            },
        },
    });
    const closedFocusRes = await failClosedDispatcher.handleRequest({
        id: 1,
        method: "windowShell.focus",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(closedFocusRes.ok, true);
    assert.equal(closedFocusRes.result, false, "windowShell.focus must fail closed without interactive check/shellApi");
    assert.equal(focusCalls, 0);
    const closedLaunchRes = await failClosedDispatcher.handleRequest({
        id: 2,
        method: "transport.openFileExternally",
        params: { relativePath: "a.pdf" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(closedLaunchRes.ok, false);
    assert.equal(closedLaunchRes.error.code, "permission_denied");
    failClosedDispatcher.dispose();

    // Finding 28: sharedCommandState caps commands at 32 plugin-wide across multiple dispatchers/iframes.
    const sharedCommandState = { activeCount: 0 };
    const sentEvents = [];
    const createCommandDispatcher = () =>
        createPluginBridgeRpcDispatcher({
            isAlive: () => true,
            plugin,
            scopedLog,
            scopedSettings,
            scopedTransport,
            sendEvent: (eventName, payload) => {
                sentEvents.push({ eventName, payload });
                return true;
            },
            sharedCommandState,
            shellApi: {
                registerCommand(spec) {
                    spec.run();
                    return () => {};
                },
            },
        });
    const dispatcherA = createCommandDispatcher();
    const dispatcherB = createCommandDispatcher();
    for (let index = 0; index < 20; index += 1) {
        const res = await dispatcherA.handleRequest({
            id: `a-${index}`,
            method: "shell.registerCommand",
            params: { id: `cmd-a-${index}`, title: `A ${index}` },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(res.ok, true);
    }
    for (let index = 0; index < 12; index += 1) {
        const res = await dispatcherB.handleRequest({
            id: `b-${index}`,
            method: "shell.registerCommand",
            params: { id: `cmd-b-${index}`, title: `B ${index}` },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
        assert.equal(res.ok, true);
    }
    assert.equal(sharedCommandState.activeCount, 32);
    // Finding 33: sendEvent received shell:command-run directly.
    assert.ok(sentEvents.some((entry) => entry.eventName === "shell:command-run"));

    // 33rd command across the second iframe must be rejected with too_many_requests.
    const overflowCmd = await dispatcherB.handleRequest({
        id: "b-overflow",
        method: "shell.registerCommand",
        params: { id: "cmd-overflow", title: "Overflow" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(overflowCmd.ok, false);
    assert.equal(overflowCmd.error.code, "too_many_requests");

    // Disposing dispatcherA frees 20 slots so dispatcherB can register again.
    dispatcherA.dispose();
    assert.equal(sharedCommandState.activeCount, 12);
    const recoveredCmd = await dispatcherB.handleRequest({
        id: "b-recovered",
        method: "shell.registerCommand",
        params: { id: "cmd-recovered", title: "Recovered" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(recoveredCmd.ok, true);
    assert.equal(sharedCommandState.activeCount, 13);
    dispatcherB.dispose();
    assert.equal(sharedCommandState.activeCount, 0);

    // Finding 24 & 25 (host): Escape shortcut requires activeElement === sessionIframe and visible tile-window,
    // and file_handler iframe defaults isAuthorizedInteractive to canAcceptSandboxFocus.
    const doc = createMockDocument();
    const tileWin = doc.createElement("section");
    tileWin.className = "tile-window";
    const slotContainer = doc.createElement("div");
    tileWin.appendChild(slotContainer);
    doc.body.appendChild(tileWin);
    const shortcutsReceived = [];
    let isModalOpenFlag = true;
    const shortcutHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-esc-focus": {
                activate() {
                    return { dispose() {} };
                },
            },
        },
    });
    const escHandle = mountSandboxedPluginIframe(slotContainer, {
        documentObject: doc,
        entrySource: "mock-esc-focus",
        globalObject: shortcutHarness.globalObject,
        isModalOpen: () => isModalOpenFlag,
        onIframeMounted: shortcutHarness.onSandboxIframeMounted,
        onSandboxShortcut: (shortcut) => shortcutsReceived.push(shortcut),
        plugin: { id: "ext-esc-focus", origin: "external", permissions: [] },
        surface: "window",
        transport: { kind: "tauri" },
    });
    try {
        await escHandle.ready;
        await settleSandboxMessages();
        const iframeDoc = shortcutHarness.frames[0].frameDocument;

        // Unfocused iframe sending Escape must be rejected.
        doc.activeElement = doc.body;
        iframeDoc.dispatchEvent({ key: "Escape", type: "keydown" });
        await settleSandboxMessages();
        assert.equal(shortcutsReceived.length, 0, "unfocused iframe must not forward Escape");

        // Focused iframe inside hidden tile-window sending Escape must be rejected.
        doc.activeElement = escHandle.element;
        tileWin.classList.add("is-hidden-tile");
        iframeDoc.dispatchEvent({ key: "Escape", type: "keydown" });
        await settleSandboxMessages();
        assert.equal(shortcutsReceived.length, 0, "hidden tile-window iframe must not forward Escape");

        // Focused iframe inside visible tile-window CAN forward Escape even when a host modal is open.
        tileWin.classList.remove("is-hidden-tile");
        iframeDoc.dispatchEvent({ key: "Escape", type: "keydown" });
        await settleSandboxMessages();
        assert.equal(shortcutsReceived.length, 1);
        assert.equal(shortcutsReceived[0].key, "Escape");
    } finally {
        escHandle.dispose({ immediate: true });
    }

    // Finding 25 (host default): file_handler iframe without shellApi or isAuthorizedInteractive
    // defaults to canAcceptSandboxFocus (denied while unfocused, allowed while focused with userActivation).
    const fileHandlerContainer = doc.createElement("div");
    doc.body.appendChild(fileHandlerContainer);
    let fileOpenExternalCalls = 0;
    let fileHandlerCtx = null;
    const fileHandlerHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-file-auth": {
                activate() {},
            },
        },
    });
    fileHandlerHarness.globalObject.navigator = { userActivation: { isActive: true } };
    const fileHandlerHandle = mountSandboxedPluginIframe(fileHandlerContainer, {
        documentObject: doc,
        entrySource: "mock-file-auth",
        fileCallbacks: {
            onOpenExternally() {
                fileOpenExternalCalls += 1;
            },
        },
        globalObject: fileHandlerHarness.globalObject,
        onIframeMounted(info) {
            fileHandlerHarness.onSandboxIframeMounted(info);
            const frameDoc = fileHandlerHarness.frames.at(-1).frameDocument;
            frameDoc.customElements.define(
                "ext-file-auth-el",
                class extends MockElement {
                    setPluginContext(ctx) {
                        fileHandlerCtx = ctx;
                    }
                }
            );
        },
        plugin,
        surface: "file_handler",
        tagName: "ext-file-auth-el",
        transport: rawTransport,
    });
    try {
        await fileHandlerHandle.ready;
        await settleSandboxMessages();
        assert.ok(fileHandlerCtx);
        doc.activeElement = doc.body;
        await assert.rejects(
            () => fileHandlerCtx.openExternally(),
            (error) => error.code === "permission_denied",
            "unfocused file_handler iframe must fail closed on openExternally"
        );
        assert.equal(fileOpenExternalCalls, 0);
        doc.activeElement = fileHandlerHandle.element;
        await fileHandlerCtx.openExternally();
        assert.equal(fileOpenExternalCalls, 1, "focused file_handler iframe with activation must succeed");
    } finally {
        fileHandlerHandle.dispose({ immediate: true });
    }

    // Finding 26: iframe_slots clamps activeLeftViewId/activeRightViewId/activeBottomViewId to 80 chars,
    // strips control chars, and maps empty strings to null.
    const persistedPatches = [];
    let registeredWindowMount = null;
    const slotHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-drawer-clamp": {
                activate(ctx) {
                    ctx.shell.mountWindowSlot("main", (windowContext) => {
                        windowContext.windowShell.registerDrawerView("left", {
                            id: `${"L".repeat(120)}\u0007`,
                            mount() {},
                            title: "Long",
                        });
                        windowContext.windowShell.registerDrawerView("right", {
                            id: "\u0000\u001f   ",
                            mount() {},
                            title: "ControlOnly",
                        });
                        windowContext.windowShell.setDrawerOpen("left", true);
                        windowContext.windowShell.setDrawerOpen("right", true);
                    });
                },
            },
        },
    });
    const slotDisposers = new Set();
    const slotAbort = new AbortController();
    const activation = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: async () => "mock-drawer-clamp",
            getWindowShell: () => ({ setExternalDrawerMirror() {} }),
            globalObject: slotHarness.globalObject,
            on: () => () => {},
            onSandboxIframeMounted: slotHarness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors: new Map([
                    [
                        "ext-drawer-clamp",
                        { id: "ext-drawer-clamp", origin: "external", permissions: [], ui: { entry: "ui/main.js" } },
                    ],
                ]),
                restoreWorkspaceState: true,
                transport: {
                    kind: "tauri",
                    resolvePluginAssetUrl: (id, p) => `mock-plugin://${id}/${p}`,
                },
                vaultSnapshot: { vaultPath: "/vault" },
            },
            workspaceStore: {
                getWindow: () => null,
                updateWindowDrawerState: (_winId, patch) => persistedPatches.push(patch),
            },
        },
        {
            id: "ext-drawer-clamp",
            origin: "external",
            permissions: [],
            ui: { entry: "ui/main.js" },
            uiSlots: [{ id: "main", region: "window", title: "Clamp" }],
        },
        () => ({
            mountWindowSlot(_slotId, mountOrOptions) {
                registeredWindowMount =
                    typeof mountOrOptions === "function" ? mountOrOptions : mountOrOptions.mount;
                return () => {};
            },
        }),
        slotDisposers,
        slotAbort,
        () => true
    );
    const drawerMountContainer = doc.createElement("div");
    doc.body.appendChild(drawerMountContainer);
    const cleanupDrawerWin = registeredWindowMount({
        container: drawerMountContainer,
        windowId: "w-clamp",
        windowShell: {
            close() {},
            focus() {},
            getMetrics: () => ({ drawerMode: "docked", height: 600, sizeClass: "wide", width: 800 }),
            onBeforeClose: () => () => {},
            onExternalFileDrop: () => () => {},
            setDirty() {},
            setHeaderActions() {},
            setHeaderBadge() {},
            setIcon() {},
            setSubtitle() {},
            setTitle() {},
        },
        workspaceId: 1,
    });
    await settleSandboxMessages(30);
    const latestPatch = persistedPatches.at(-1);
    assert.ok(latestPatch, "drawer sync must persist sanitized drawer patch");
    assert.equal(latestPatch.activeLeftViewId.length, 80, "activeLeftViewId must be clamped to 80 chars");
    assert.equal(latestPatch.activeLeftViewId.includes("\u0007"), false, "control chars must be stripped");
    assert.equal(latestPatch.activeRightViewId, null, "control/whitespace-only drawer view id must map to null");
    await cleanupDrawerWin();
    activation.dispose();

    // Finding 31: retry() clears synced drawers, aborts cleanly if onIframeReplaced disposes handle,
    // and never starts fetches when disposed before start.
    const retryDrawerSyncs = [];
    let fetchCallsAfterDispose = 0;
    const retryContainer = doc.createElement("div");
    doc.body.appendChild(retryContainer);
    const retryHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-retry-guard": {
                activate() {
                    return { dispose() {} };
                },
            },
        },
    });
    let retryHandleRef = null;
    retryHandleRef = mountSandboxedPluginIframe(retryContainer, {
        documentObject: doc,
        entryPath: "ui/main.js",
        fetchAssetText: async () => {
            fetchCallsAfterDispose += 1;
            return "mock-retry-guard";
        },
        globalObject: retryHarness.globalObject,
        onIframeMounted: retryHarness.onSandboxIframeMounted,
        onIframeReplaced() {
            retryHandleRef.dispose({ immediate: true });
        },
        plugin: { id: "ext-retry-guard", origin: "external", permissions: [] },
        surface: "window",
        transport: {
            kind: "tauri",
            resolvePluginAssetUrl: (id, p) => `mock-plugin://${id}/${p}`,
        },
        windowShellCallbacks: {
            syncDrawers(payload) {
                retryDrawerSyncs.push(payload);
            },
        },
    });
    await retryHandleRef.ready;
    await settleSandboxMessages();
    const fetchesBeforeRetry = fetchCallsAfterDispose;
    const retryOutcome = await retryHandleRef.retry();
    assert.equal(retryOutcome, false, "retry must return false when onIframeReplaced disposes handle");
    assert.equal(
        fetchCallsAfterDispose,
        fetchesBeforeRetry,
        "retry aborted during onIframeReplaced must not launch new asset fetches"
    );
    assert.ok(retryDrawerSyncs.includes(null), "retry/stopActiveChannel must clear synced drawers");
});

test("Pass 2 audit regressions (plugin-host): ancestor focus check, drawer size clamping, re-entrant retry, nom pluginContext setter, isEditableTarget parity, pre-aborted asset fetch, rAF drawer resize, and dead export cleanup", async () => {
    const doc = createMockDocument();

    // Finding 2: canAcceptSandboxFocus rejects any hidden/inert/aria-hidden/is-hidden-tile ancestor
    // while retaining the hostWindow .closest(".tile-window") fallback for detached mock parents.
    const ancestorWrapper = doc.createElement("div");
    const middleWrapper = doc.createElement("div");
    const testIframe = doc.createElement("iframe");
    middleWrapper.appendChild(testIframe);
    ancestorWrapper.appendChild(middleWrapper);
    doc.body.appendChild(ancestorWrapper);
    doc.activeElement = testIframe;
    assert.equal(canAcceptSandboxFocus(doc, testIframe), true, "visible connected iframe must accept focus");

    ancestorWrapper.hidden = true;
    assert.equal(canAcceptSandboxFocus(doc, testIframe), false, "hidden non-tile ancestor must reject sandbox focus");
    ancestorWrapper.hidden = false;

    middleWrapper.inert = true;
    assert.equal(canAcceptSandboxFocus(doc, testIframe), false, "inert ancestor must reject sandbox focus");
    middleWrapper.inert = false;

    ancestorWrapper.setAttribute("aria-hidden", "true");
    assert.equal(canAcceptSandboxFocus(doc, testIframe), false, "aria-hidden ancestor must reject sandbox focus");
    ancestorWrapper.removeAttribute("aria-hidden");

    middleWrapper.classList.add("is-hidden-tile");
    assert.equal(canAcceptSandboxFocus(doc, testIframe), false, "is-hidden-tile ancestor must reject sandbox focus");
    middleWrapper.classList.remove("is-hidden-tile");

    const mockHiddenTileWindow = doc.createElement("section");
    mockHiddenTileWindow.className = "tile-window is-hidden-tile";
    const detachedMockIframe = {
        closest: (selector) => (selector === ".tile-window" ? mockHiddenTileWindow : null),
        hidden: false,
        parentNode: {},
    };
    const stubDoc = { activeElement: detachedMockIframe, body: {} };
    assert.equal(
        canAcceptSandboxFocus(stubDoc, detachedMockIframe),
        false,
        "hostWindow fallback must still reject hidden tile-window when parentNode chain is detached"
    );

    // Finding 3: extractPersistedDrawerStatePatch clamps leftWidthPx/rightWidthPx to [160, 360]
    // and bottomHeightPx to [100, 340], omitting non-finite values.
    const persistedSizePatches = [];
    let sizePluginContext = null;
    let sizeWindowMount = null;
    const sizeHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-drawer-size-clamp": {
                activate(ctx) {
                    sizePluginContext = ctx;
                    ctx.shell.mountWindowSlot("main", () => {});
                },
            },
        },
    });
    const sizeDisposers = new Set();
    const sizeAbort = new AbortController();
    const sizeActivation = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: async () => "mock-drawer-size-clamp",
            getWindowShell: () => ({ setExternalDrawerMirror() {} }),
            globalObject: sizeHarness.globalObject,
            on: () => () => {},
            onSandboxIframeMounted: sizeHarness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors: new Map([
                    [
                        "ext-drawer-size-clamp",
                        {
                            id: "ext-drawer-size-clamp",
                            origin: "external",
                            permissions: [],
                            ui: { entry: "ui/main.js" },
                        },
                    ],
                ]),
                restoreWorkspaceState: true,
                transport: {
                    kind: "tauri",
                    resolvePluginAssetUrl: (id, path) => `mock-plugin://${id}/${path}`,
                },
                vaultSnapshot: { vaultPath: "/vault" },
            },
            workspaceStore: {
                getWindow: () => null,
                updateWindowDrawerState: (_winId, patch) => persistedSizePatches.push(patch),
            },
        },
        {
            id: "ext-drawer-size-clamp",
            origin: "external",
            permissions: [],
            ui: { entry: "ui/main.js" },
            uiSlots: [{ id: "main", region: "window", title: "Size Clamp" }],
        },
        () => ({
            mountWindowSlot(_slotId, mountOrOptions) {
                sizeWindowMount =
                    typeof mountOrOptions === "function" ? mountOrOptions : mountOrOptions.mount;
                return () => {};
            },
        }),
        sizeDisposers,
        sizeAbort,
        () => true
    );
    const sizeContainer = doc.createElement("div");
    doc.body.appendChild(sizeContainer);
    const cleanupSizeWin = sizeWindowMount({
        container: sizeContainer,
        windowId: "w-size-clamp",
        windowShell: {
            close() {},
            focus() {},
            getMetrics: () => ({ drawerMode: "docked", height: 600, sizeClass: "wide", width: 800 }),
            onBeforeClose: () => () => {},
            onExternalFileDrop: () => () => {},
            setDirty() {},
            setHeaderActions() {},
            setHeaderBadge() {},
            setIcon() {},
            setSubtitle() {},
            setTitle() {},
        },
        workspaceId: 1,
    });
    try {
        await settleSandboxMessages(30);
        assert.ok(sizePluginContext);
        await sizePluginContext.bridge.request("windowShell.syncDrawers", {
            availability: { bottom: true, left: true, right: true },
            state: { bottomHeightPx: 99999, leftWidthPx: -500, rightWidthPx: 12000 },
        });
        assert.deepEqual(
            {
                bottomHeightPx: persistedSizePatches.at(-1).bottomHeightPx,
                leftWidthPx: persistedSizePatches.at(-1).leftWidthPx,
                rightWidthPx: persistedSizePatches.at(-1).rightWidthPx,
            },
            { bottomHeightPx: 340, leftWidthPx: 160, rightWidthPx: 360 },
            "persisted drawer dimensions must clamp upper and lower extremes to tiling bounds"
        );
        await sizePluginContext.bridge.request("windowShell.syncDrawers", {
            availability: { bottom: true, left: true, right: true },
            state: { bottomHeightPx: 12.4, leftWidthPx: 420, rightWidthPx: 159.2 },
        });
        assert.deepEqual(
            {
                bottomHeightPx: persistedSizePatches.at(-1).bottomHeightPx,
                leftWidthPx: persistedSizePatches.at(-1).leftWidthPx,
                rightWidthPx: persistedSizePatches.at(-1).rightWidthPx,
            },
            { bottomHeightPx: 100, leftWidthPx: 360, rightWidthPx: 160 },
            "persisted drawer dimensions must enforce exact min/max bounds [160,360] and [100,340]"
        );
    } finally {
        await cleanupSizeWin();
        sizeActivation.dispose();
    }

    // Finding 4: re-entrant handle.retry() inside onIframeReplaced must not allow the superseded
    // outer session to clobber the newer live session's AbortController, RpcDispatcher, or ready promise,
    // and stale session cleanup must not revoke the live session's frame blob URL or clear its timer.
    const reentrantContainer = doc.createElement("div");
    doc.body.appendChild(reentrantContainer);
    let reentrantFetchCalls = 0;
    let reentrantReplacedCount = 0;
    let loggedEvents = 0;
    let nestedRetryPromise = null;
    const activeContexts = [];
    const reentrantHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-reentrant-retry": {
                activate(ctx) {
                    activeContexts.push(ctx);
                    return { dispose() {} };
                },
            },
        },
    });
    const createdBlobUrls = [];
    const revokedBlobUrls = [];
    const originalCreateObjectUrl = URL.createObjectURL;
    const originalRevokeObjectUrl = URL.revokeObjectURL;
    let blobSequence = 0;
    URL.createObjectURL = () => {
        blobSequence += 1;
        const url = `blob:mock-reentrant-${blobSequence}`;
        createdBlobUrls.push(url);
        return url;
    };
    URL.revokeObjectURL = (url) => {
        revokedBlobUrls.push(url);
    };
    let reentrantHandle = null;
    try {
        reentrantHandle = mountSandboxedPluginIframe(reentrantContainer, {
            documentObject: doc,
            entryPath: "ui/main.js",
            fetchAssetText: async () => {
                reentrantFetchCalls += 1;
                return "mock-reentrant-retry";
            },
            globalObject: reentrantHarness.globalObject,
            onIframeMounted: reentrantHarness.onSandboxIframeMounted,
            onIframeReplaced() {
                reentrantReplacedCount += 1;
                if (reentrantReplacedCount === 1) {
                    nestedRetryPromise = reentrantHandle.retry();
                }
            },
            plugin: { id: "ext-reentrant-retry", origin: "external", permissions: [] },
            scopedLog: {
                async event() {
                    loggedEvents += 1;
                    return null;
                },
            },
            surface: "window",
            transport: {
                kind: "tauri",
                resolvePluginAssetUrl: (id, path) => `mock-plugin://${id}/${path}`,
            },
        });
        assert.equal(await reentrantHandle.ready, true);
        await settleSandboxMessages();
        assert.equal(reentrantFetchCalls, 1);

        const outerRetryResult = await reentrantHandle.retry();
        assert.equal(
            outerRetryResult,
            false,
            "outer retry superseded by re-entrant retry inside onIframeReplaced must return false"
        );
        assert.ok(nestedRetryPromise !== null, "onIframeReplaced must have triggered nested retry");
        assert.equal(await nestedRetryPromise, true, "inner re-entrant retry must succeed cleanly");
        assert.equal(
            await reentrantHandle.ready,
            true,
            "handle.ready must remain bound to the newer live session"
        );
        await settleSandboxMessages();
        assert.equal(
            reentrantFetchCalls,
            2,
            "superseded outer retry must not launch an extra fetch after re-entrant retry"
        );
        assert.equal(
            createdBlobUrls.length,
            2,
            "superseded outer retry must not allocate a third frame blob URL"
        );
        assert.deepEqual(
            revokedBlobUrls,
            createdBlobUrls,
            "each active frame blob URL must be revoked cleanly once on handshake completion"
        );
        await activeContexts.at(-1).log.info("reentrant.live", { ok: true });
        assert.equal(
            loggedEvents,
            1,
            "RPC dispatcher of newer live session must remain intact after re-entrant retry"
        );
    } finally {
        reentrantHandle?.dispose({ immediate: true });
        URL.createObjectURL = originalCreateObjectUrl;
        URL.revokeObjectURL = originalRevokeObjectUrl;
    }

    // Verify stale session finish(false) cannot clear the live session's handshake timer or revoke
    // its frame blob URL when retry() fires mid-handshake during onIframeMounted.
    const midHandshakeContainer = doc.createElement("div");
    doc.body.appendChild(midHandshakeContainer);
    let midHandshakeMounts = 0;
    let midHandshakeRetryPromise = null;
    const midCreatedBlobs = [];
    const midRevokedBlobs = [];
    const midHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-mid-retry": {
                activate() {
                    return { dispose() {} };
                },
            },
        },
    });
    URL.createObjectURL = () => {
        blobSequence += 1;
        const url = `blob:mock-mid-${blobSequence}`;
        midCreatedBlobs.push(url);
        return url;
    };
    URL.revokeObjectURL = (url) => {
        midRevokedBlobs.push(url);
    };
    let midHandle = null;
    try {
        midHandle = mountSandboxedPluginIframe(midHandshakeContainer, {
            documentObject: doc,
            entrySource: "mock-mid-retry",
            globalObject: midHarness.globalObject,
            handshakeTimeoutMs: 60,
            onIframeMounted(info) {
                midHandshakeMounts += 1;
                if (midHandshakeMounts === 1) {
                    midHandshakeRetryPromise = midHandle.retry();
                    return;
                }
                midHarness.onSandboxIframeMounted(info);
            },
            plugin: { id: "ext-mid-retry", origin: "external", permissions: [] },
            surface: "window",
            transport: { kind: "tauri" },
        });
        await settleSandboxMessages(20);
        assert.ok(midHandshakeRetryPromise !== null);
        assert.equal(
            await midHandshakeRetryPromise,
            true,
            "retried session triggered during onIframeMounted must complete handshake cleanly"
        );
        assert.equal(await midHandle.ready, true);
        assert.equal(midCreatedBlobs.length, 2);
        assert.deepEqual(
            midRevokedBlobs,
            midCreatedBlobs,
            "stale session must not revoke the live session's blob URL prematurely"
        );
    } finally {
        midHandle?.dispose({ immediate: true });
        URL.createObjectURL = originalCreateObjectUrl;
        URL.revokeObjectURL = originalRevokeObjectUrl;
    }

    // Finding 5: hostEventHandlers["nom:update"] falls back to `element.pluginContext = ...`
    // for external .nom Web Components implementing only a `set pluginContext` setter.
    const nomSetterContainer = doc.createElement("div");
    doc.body.appendChild(nomSetterContainer);
    const setterSnapshots = [];
    const nomSetterHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-nom-setter": {
                registerNomComponents(scope) {
                    scope.customElements.define(
                        "ext-nom-setter-el",
                        class extends MockElement {
                            set pluginContext(ctx) {
                                setterSnapshots.push(ctx);
                            }
                        }
                    );
                },
            },
        },
    });
    const nomSetterHandle = mountSandboxedPluginIframe(nomSetterContainer, {
        documentObject: doc,
        entrySource: "mock-nom-setter",
        globalObject: nomSetterHarness.globalObject,
        nomContext: {
            detail: { entityId: "ent-1", title: "Initial Title" },
            isEditing: false,
            readOnly: false,
        },
        onIframeMounted: nomSetterHarness.onSandboxIframeMounted,
        plugin: { id: "ext-nom-setter", origin: "external", permissions: [] },
        surface: "nom_entity",
        tagName: "ext-nom-setter-el",
        transport: { kind: "tauri" },
    });
    try {
        assert.equal(await nomSetterHandle.ready, true);
        await settleSandboxMessages();
        assert.equal(setterSnapshots.length, 1, "initial mount must invoke pluginContext setter");
        assert.equal(setterSnapshots[0].nom.detail.title, "Initial Title");

        nomSetterHandle.sendNomUpdate({
            detail: { entityId: "ent-1", title: "Updated Title" },
            isEditing: true,
            readOnly: false,
        });
        await settleSandboxMessages();
        assert.equal(
            setterSnapshots.length,
            2,
            "nom:update must invoke element.pluginContext setter fallback when updateNomContext and setPluginContext are absent"
        );
        assert.equal(Object.isFrozen(setterSnapshots[1]), true);
        assert.equal(setterSnapshots[1].nom.detail.title, "Updated Title");
        assert.equal(setterSnapshots[1].nom.isEditing, true);
        assert.equal(setterSnapshots[1].pluginId, "ext-nom-setter");
    } finally {
        nomSetterHandle.dispose({ immediate: true });
    }

    // Finding 6: single-source sandbox adapter isEditableTarget parity with dom_helpers.js:
    // Text/SVG inside <textarea>/<select>, exact un-trimmed contenteditable="", and target.closest fallback.
    const domThemeApi = createSandboxUiAdapter({
        activeLocalOverlayServices: new Set(),
        defaultShell: null,
        documentObject: doc,
        getThemeState: () => ({ cssVars: {}, theme: "dark", tokens: {} }),
        uiKit: SANDBOX_KIT.STRATOMICON_UI,
        windowObject: globalThis,
    });
    const { isEditableTarget } = domThemeApi.dom;

    const textareaEl = doc.createElement("textarea");
    const textareaTextNode = doc.createTextNode("draft");
    textareaEl.appendChild(textareaTextNode);
    assert.equal(
        isEditableTarget(textareaTextNode),
        true,
        "text node inside <textarea> must be classified as editable"
    );

    const selectEl = doc.createElement("select");
    const svgChild = { parentNode: selectEl, tagName: "svg" };
    assert.equal(
        isEditableTarget(svgChild),
        true,
        "SVG node inside <select> must be classified as editable"
    );

    const whitespaceEditable = doc.createElement("div");
    whitespaceEditable.setAttribute("contenteditable", "   ");
    assert.equal(
        isEditableTarget(whitespaceEditable),
        false,
        "contenteditable=\"   \" (whitespace-only) must not be classified as editable"
    );

    const emptyEditable = doc.createElement("div");
    emptyEditable.setAttribute("contenteditable", "");
    assert.equal(
        isEditableTarget(emptyEditable),
        true,
        "exact empty contenteditable=\"\" must be classified as editable"
    );

    const mockRootWithoutClosest = { parentNode: null };
    const closestTarget = {
        closest: (selector) => (selector === "[contenteditable]" ? emptyEditable : null),
        parentNode: mockRootWithoutClosest,
        tagName: "SPAN",
    };
    assert.equal(
        isEditableTarget(closestTarget),
        true,
        "isEditableTarget must use target.closest fallback instead of calling closest on Document/ShadowRoot"
    );

    const textWithClosestParent = {
        parentElement: {
            closest: (selector) => (selector === "[contenteditable]" ? emptyEditable : null),
            parentNode: mockRootWithoutClosest,
            tagName: "SPAN",
        },
    };
    assert.equal(
        isEditableTarget(textWithClosestParent),
        true,
        "isEditableTarget must fall back to target.parentElement.closest for text nodes"
    );

    // Finding 7: fetchCachedPluginAssetText rejects immediately on pre-aborted AbortSignal
    // without calling fetchAsset or poisoning inflight cache.
    const preAbortedController = new AbortController();
    preAbortedController.abort();
    let assetFetchCount = 0;
    const spyFetchAsset = async () => {
        assetFetchCount += 1;
        return "export function activate() {}";
    };
    const cachedPlugin = {
        id: "ext-preabort-asset",
        origin: "external",
        packageSha256: "deadbeef12345678",
        permissions: [],
        ui: { entry: "ui/main.js" },
    };
    const preAbortErrors = [];
    const preAbortContainer = doc.createElement("div");
    const preAbortIframe = doc.createElement("iframe");
    const preAbortOk = await initializeSandboxSession({
        attachHostObservers() {},
        bindPortHandlers() {},
        clearHandshakeTimer() {},
        container: preAbortContainer,
        documentObject: doc,
        fetchAbortController: preAbortedController,
        finalizeTeardown() {},
        frameDocument: buildSandboxFrameDocument(),
        getLatestNomContext: () => null,
        globalObject: { MessageChannel, location: { href: "http://127.0.0.1:3847/" } },
        handshakeTimeoutMs: 500,
        hostCleanups: [],
        iframe: preAbortIframe,
        isDisposedOrUnmounting: () => false,
        options: {
            fetchAssetText: spyFetchAsset,
            transport: {
                resolvePluginAssetUrl: (id, path) => `http://127.0.0.1:3847/plugins/${id}/${path}`,
            },
        },
        plugin: cachedPlugin,
        renderLocalPluginError: (message) => preAbortErrors.push(message),
        revokeFrameBlob() {},
        scopedSystemFs: null,
        setFrameBlobUrl() {},
        setHandshakeTimer() {},
        setLastSentTheme() {},
        slotId: "main",
        surface: "window",
        windowId: "w-preabort",
        workspaceId: 1,
    });
    assert.equal(preAbortOk, false);
    assert.equal(
        assetFetchCount,
        0,
        "pre-aborted signal must reject before invoking fetchAsset or populating inflight cache"
    );
    assert.equal(preAbortErrors.length, 1);

    // Follow-up live mount with the exact same fetcher + packageSha256 must invoke spyFetchAsset cleanly.
    const liveAbortHarness = createSandboxTestHarness({
        modulesByPluginId: { [cachedPlugin.id]: { activate() {} } },
    });
    const liveAbortContainer = doc.createElement("div");
    doc.body.appendChild(liveAbortContainer);
    const liveAbortHandle = mountSandboxedPluginIframe(liveAbortContainer, {
        documentObject: doc,
        fetchAssetText: spyFetchAsset,
        globalObject: liveAbortHarness.globalObject,
        onIframeMounted: liveAbortHarness.onSandboxIframeMounted,
        plugin: cachedPlugin,
        surface: "window",
        transport: {
            kind: "tauri",
            resolvePluginAssetUrl: (id, path) => `http://127.0.0.1:3847/plugins/${id}/${path}`,
        },
    });
    try {
        assert.equal(await liveAbortHandle.ready, true);
        assert.equal(assetFetchCount, 1, "subsequent live fetch must succeed cleanly after pre-aborted call");
    } finally {
        liveAbortHandle.dispose({ immediate: true });
    }

    // Finding 8: sandbox_window_shell bindDrawerResize skips unchanged clamped pixels, coalesces via rAF,
    // writes ONLY the dragged side CSS var, and cancels/flushes pending rAF inside finishDrag.
    const rafContainer = doc.createElement("div");
    doc.body.appendChild(rafContainer);
    const rafDrawerSyncs = [];
    let rafWindowShell = null;
    const rafHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-raf-drawer": {
                activate(ctx) {
                    ctx.shell.mountWindowSlot("main", (windowContext) => {
                        rafWindowShell = windowContext.windowShell;
                        rafWindowShell.registerDrawerView("left", {
                            id: "nav",
                            mount() {},
                            title: "Nav",
                        });
                        rafWindowShell.setDrawerOpen("left", true);
                    });
                },
            },
        },
    });
    const rafHandle = mountSandboxedPluginIframe(rafContainer, {
        documentObject: doc,
        entrySource: "mock-raf-drawer",
        globalObject: rafHarness.globalObject,
        onIframeMounted: rafHarness.onSandboxIframeMounted,
        plugin: { id: "ext-raf-drawer", origin: "external", permissions: [] },
        surface: "window",
        transport: { kind: "tauri" },
        windowShellCallbacks: {
            syncDrawers(payload) {
                rafDrawerSyncs.push(payload);
            },
        },
    });
    try {
        assert.equal(await rafHandle.ready, true);
        await settleSandboxMessages();
        const frameEntry = rafHarness.frames[0];
        const frameDoc = frameEntry.frameDocument;
        const frameWin = frameEntry.frameWindow;
        let nextRafId = 1;
        const scheduledFrames = new Map();
        const cancelledFrameIds = [];
        frameWin.requestAnimationFrame = (callback) => {
            const id = nextRafId;
            nextRafId += 1;
            scheduledFrames.set(id, callback);
            return id;
        };
        frameWin.cancelAnimationFrame = (id) => {
            cancelledFrameIds.push(id);
            scheduledFrames.delete(id);
        };

        const windowBody = frameDoc.querySelector(".tile-sandbox-window-body");
        const styleWrites = [];
        const originalSetProperty = windowBody.style.setProperty.bind(windowBody.style);
        windowBody.style.setProperty = (name, value) => {
            styleWrites.push({ name, value });
            return originalSetProperty(name, value);
        };
        const leftHandle = frameDoc.querySelector(".tile-sandbox-drawer-resize-left");
        leftHandle.dispatchEvent({
            button: 0,
            clientX: 200,
            clientY: 50,
            pointerId: 5,
            preventDefault() {},
            type: "pointerdown",
        });

        // Sub-pixel move that rounds to unchanged integer width (224) -> no rAF, no style write.
        frameDoc.dispatchEvent({ clientX: 200.2, clientY: 50, pointerId: 5, type: "pointermove" });
        assert.equal(scheduledFrames.size, 0, "unchanged clamped integer pixel width must skip rAF");
        assert.equal(styleWrites.length, 0);

        // Multiple moves in the same frame coalesce to a single rAF and write ONLY --tile-sandbox-left-width.
        frameDoc.dispatchEvent({ clientX: 210, clientY: 50, pointerId: 5, type: "pointermove" });
        frameDoc.dispatchEvent({ clientX: 225, clientY: 50, pointerId: 5, type: "pointermove" });
        frameDoc.dispatchEvent({ clientX: 240, clientY: 50, pointerId: 5, type: "pointermove" });
        assert.equal(scheduledFrames.size, 1, "multiple pointermoves must coalesce to one pending rAF");
        assert.equal(styleWrites.length, 0, "DOM style writes must wait for scheduled rAF");

        const [firstId, firstCallback] = [...scheduledFrames.entries()][0];
        scheduledFrames.delete(firstId);
        firstCallback();
        assert.deepEqual(
            styleWrites,
            [{ name: "--tile-sandbox-left-width", value: "264px" }],
            "live drag must write ONLY the dragged side CSS custom property once per frame"
        );

        // Pending rAF on pointerup must be cancelled, flushed immediately, and synced to host.
        styleWrites.length = 0;
        frameDoc.dispatchEvent({ clientX: 256, clientY: 50, pointerId: 5, type: "pointermove" });
        assert.equal(scheduledFrames.size, 1);
        const pendingBeforeUpId = [...scheduledFrames.keys()][0];
        frameDoc.dispatchEvent({ clientX: 256, clientY: 50, pointerId: 5, type: "pointerup" });
        await settleSandboxMessages();
        assert.ok(
            cancelledFrameIds.includes(pendingBeforeUpId),
            "finishDrag(true) must cancel pending rAF"
        );
        assert.deepEqual(
            styleWrites,
            [{ name: "--tile-sandbox-left-width", value: "280px" }],
            "finishDrag(true) must flush final dragged CSS custom property"
        );
        assert.equal(
            rafDrawerSyncs.at(-1)?.state?.leftWidthPx,
            280,
            "finishDrag(true) must sync final resized drawer dimension to host"
        );

        // Pending rAF on unmount (finishDrag(false)) must be cancelled without writing styles.
        styleWrites.length = 0;
        leftHandle.dispatchEvent({
            button: 0,
            clientX: 256,
            clientY: 50,
            pointerId: 6,
            preventDefault() {},
            type: "pointerdown",
        });
        frameDoc.dispatchEvent({ clientX: 276, clientY: 50, pointerId: 6, type: "pointermove" });
        assert.equal(scheduledFrames.size, 1);
        const [unmountRafId, unmountRafCallback] = [...scheduledFrames.entries()][0];
        await rafHandle.disposeAsync();
        assert.ok(
            cancelledFrameIds.includes(unmountRafId),
            "unmount teardown must cancel pending drawer resize rAF"
        );
        unmountRafCallback();
        assert.equal(styleWrites.length, 0, "cancelled drag rAF callback must not mutate DOM after teardown");
    } finally {
        rafHandle.dispose({ immediate: true });
    }

    // Finding 9: dead exports and unused return property removed while preserving CSP VM isolation.
    const [bootstrapMod, cryptoMod, hostMod, rpcMod, sandboxMod] = await Promise.all([
        import("../../frontend/plugin-host/sandbox_bootstrap.js"),
        import("../../frontend/plugin-host/sandbox_crypto.js"),
        import("../../frontend/plugin-host/iframe_host.js"),
        import("../../frontend/plugin-host/iframe_rpc.js"),
        import("../../frontend/plugin-host/sandbox.js"),
    ]);
    assert.equal("buildSandboxFrameCsp" in bootstrapMod, false, "sandbox_bootstrap must not re-export buildSandboxFrameCsp");
    assert.equal(typeof cryptoMod.buildSandboxFrameCsp, "function", "sandbox_crypto must keep buildSandboxFrameCsp");
    assert.equal("uiTokens" in domThemeApi, false, "createSandboxDomAndTheme must not return unused uiTokens property");
    assert.equal(typeof domThemeApi.theme.UI_TOKENS.accent, "string", "theme.UI_TOKENS must remain exposed");
    assert.equal("isPluginAuthorizedForConfigScope" in sandboxMod, false, "sandbox.js must not export isPluginAuthorizedForConfigScope");
    assert.equal("DEFAULT_BEFORE_CLOSE_TIMEOUT_MS" in hostMod, false, "iframe_host.js must not export DEFAULT_BEFORE_CLOSE_TIMEOUT_MS");
    assert.equal("DEFAULT_HANDSHAKE_TIMEOUT_MS" in hostMod, false, "iframe_host.js must not export DEFAULT_HANDSHAKE_TIMEOUT_MS");
    assert.equal("MAX_RPC_METHOD_LENGTH" in rpcMod, false, "iframe_rpc.js must not export MAX_RPC_METHOD_LENGTH");
});

test("Pass 3 regressions: sandbox window drawers enforce 160..360 width bounds and iframe_rpc omits duplicate PLUGIN_BRIDGE_PROTOCOL re-export", async () => {
    // 1. sandbox_window_shell enforces 160..360 drawer width bounds for both initial state and live resize.
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const drawerSyncs = [];
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-p3-bounds": {
                activate(ctx) {
                    ctx.shell.mountWindowSlot("main", (windowContext) => {
                        windowContext.windowShell.registerDrawerView("left", {
                            id: "nav",
                            mount() {},
                            title: "Nav",
                        });
                        windowContext.windowShell.registerDrawerView("right", {
                            id: "meta",
                            mount() {},
                            title: "Meta",
                        });
                        windowContext.windowShell.setDrawerOpen("left", true);
                        windowContext.windowShell.setDrawerOpen("right", true);
                    });
                },
            },
        },
    });
    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "mock-p3-bounds",
        globalObject: harness.globalObject,
        initialDrawerState: {
            leftOpen: true,
            leftWidthPx: 165,
            rightOpen: true,
            rightWidthPx: 410,
        },
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-p3-bounds", origin: "external", permissions: [] },
        surface: "window",
        transport: { kind: "tauri" },
        windowShellCallbacks: {
            syncDrawers(payload) {
                drawerSyncs.push(payload);
            },
        },
    });
    try {
        assert.equal(await handle.ready, true);
        await settleSandboxMessages();
        const latestInitial = drawerSyncs.at(-1)?.state;
        assert.equal(
            latestInitial?.leftWidthPx,
            165,
            "initial leftWidthPx 165 must be preserved inside [160, 360]"
        );
        assert.equal(
            latestInitial?.rightWidthPx,
            360,
            "initial rightWidthPx 410 must clamp to DRAWER_MAX_WIDTH 360"
        );

        const frameDoc = harness.frames[0].frameDocument;
        const leftHandle = frameDoc.querySelector(".tile-sandbox-drawer-resize-left");

        // Dragging below 160 clamps to 160; dragging above 360 clamps to 360.
        leftHandle.dispatchEvent({
            button: 0,
            clientX: 200,
            clientY: 50,
            pointerId: 11,
            preventDefault() {},
            type: "pointerdown",
        });
        frameDoc.dispatchEvent({ clientX: 100, clientY: 50, pointerId: 11, type: "pointermove" });
        frameDoc.dispatchEvent({ clientX: 100, clientY: 50, pointerId: 11, type: "pointerup" });
        await settleSandboxMessages();
        assert.equal(
            drawerSyncs.at(-1)?.state?.leftWidthPx,
            160,
            "dragging left drawer narrower than 160px must clamp to 160px"
        );

        leftHandle.dispatchEvent({
            button: 0,
            clientX: 100,
            clientY: 50,
            pointerId: 12,
            preventDefault() {},
            type: "pointerdown",
        });
        frameDoc.dispatchEvent({ clientX: 500, clientY: 50, pointerId: 12, type: "pointermove" });
        frameDoc.dispatchEvent({ clientX: 500, clientY: 50, pointerId: 12, type: "pointerup" });
        await settleSandboxMessages();
        assert.equal(
            drawerSyncs.at(-1)?.state?.leftWidthPx,
            360,
            "dragging left drawer wider than 360px must clamp to 360px"
        );
    } finally {
        handle.dispose({ immediate: true });
    }

    // 2. iframe_rpc.js omits duplicate PLUGIN_BRIDGE_PROTOCOL re-export while sandbox_crypto.js keeps it.
    const [cryptoMod, rpcMod] = await Promise.all([
        import("../../frontend/plugin-host/sandbox_crypto.js"),
        import("../../frontend/plugin-host/iframe_rpc.js"),
    ]);
    assert.equal(
        "PLUGIN_BRIDGE_PROTOCOL" in rpcMod,
        false,
        "iframe_rpc.js must not re-export duplicate PLUGIN_BRIDGE_PROTOCOL"
    );
    assert.equal(
        cryptoMod.PLUGIN_BRIDGE_PROTOCOL,
        "plugin-bridge/1",
        "sandbox_crypto.js must remain the canonical PLUGIN_BRIDGE_PROTOCOL export"
    );
});

test("Pass 4 regressions: sandbox drawer unmount guards prevent post-abort sibling mounts, clear tabs/views, and isolate async drawer cleanup rejections", async () => {
    const doc = createMockDocument();

    // 1. Finding 3: Unregistering a drawer view during sandbox unmount (after lifecycleSignal abort)
    //    must dispose the unregistered view without mounting sibling drawer views, and teardown must
    //    clear drawerViews/tabs and guard subsequent API/resize/command calls.
    let viewAMounts = 0;
    let viewACleanups = 0;
    let viewBMounts = 0;
    let viewBActivates = 0;
    let viewCMounts = 0;
    let capturedWindowShell = null;
    const drawerSyncs = [];
    const unmountContainer = doc.createElement("div");
    doc.body.appendChild(unmountContainer);
    const unmountHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-p4-unmount": {
                activate(ctx) {
                    ctx.shell.mountWindowSlot("main", {
                        mount(windowContext) {
                            capturedWindowShell = windowContext.windowShell;
                            const unregisterA = capturedWindowShell.registerDrawerView("left", {
                                default: true,
                                id: "view-a",
                                mount(pane) {
                                    viewAMounts += 1;
                                    pane.textContent = "View A";
                                    return () => {
                                        viewACleanups += 1;
                                    };
                                },
                                order: 10,
                                title: "View A",
                            });
                            capturedWindowShell.registerDrawerView("left", {
                                id: "view-b",
                                mount(pane) {
                                    viewBMounts += 1;
                                    pane.textContent = "View B";
                                },
                                onActivate() {
                                    viewBActivates += 1;
                                },
                                order: 20,
                                title: "View B",
                            });
                            return () => {
                                unregisterA();
                            };
                        },
                    });
                },
            },
        },
    });
    const unmountHandle = mountSandboxedPluginIframe(unmountContainer, {
        documentObject: doc,
        entrySource: "mock-p4-unmount",
        globalObject: unmountHarness.globalObject,
        initialDrawerState: { leftOpen: true },
        onIframeMounted: unmountHarness.onSandboxIframeMounted,
        plugin: { id: "ext-p4-unmount", origin: "external", permissions: [] },
        surface: "window",
        transport: { kind: "tauri" },
        windowShellCallbacks: {
            syncDrawers(payload) {
                drawerSyncs.push(payload);
            },
        },
    });
    try {
        assert.equal(await unmountHandle.ready, true);
        await settleSandboxMessages();
        assert.equal(viewAMounts, 1);
        assert.equal(viewBMounts, 0);
        assert.equal(viewBActivates, 0);

        const frameDoc = unmountHarness.frames[0].frameDocument;
        const leftTabs = frameDoc.querySelector(".tile-sandbox-drawer-left .tile-sandbox-drawer-tabs");
        const tabButtons = leftTabs.querySelectorAll(".tile-sandbox-drawer-tab");
        assert.equal(tabButtons.length, 2);
        assert.equal(leftTabs.listenerCount(), 1, "sandbox drawer tabs must use one delegated listener");
        assert.equal(tabButtons[0].listenerCount(), 0);
        assert.equal(tabButtons[1].listenerCount(), 0);

        const syncCountBeforeUnmount = drawerSyncs.filter(Boolean).length;
        await unmountHandle.disposeAsync();
        await settleSandboxMessages();

        assert.equal(viewACleanups, 1, "unregister during unmount must still dispose the mounted entry");
        assert.equal(
            viewBMounts,
            0,
            "unregister during unmount must not mount sibling drawer views after lifecycleSignal abort"
        );
        assert.equal(
            viewBActivates,
            0,
            "unregister during unmount must not activate sibling drawer views after abort"
        );
        assert.equal(
            drawerSyncs.filter(Boolean).length,
            syncCountBeforeUnmount,
            "unregister during unmount must not send syncDrawers RPC after abort"
        );
        assert.equal(leftTabs.children.length, 0, "teardown must clear drawer tabs DOM");
        assert.equal(leftTabs.listenerCount(), 0, "teardown must detach delegated drawer tab click listener");

        // Post-teardown API calls and clicks on retained tab references must remain inert.
        capturedWindowShell.registerDrawerView("left", {
            id: "view-c",
            mount() {
                viewCMounts += 1;
            },
            title: "View C",
        });
        capturedWindowShell.setDrawerOpen("left", true);
        capturedWindowShell.activateDrawerView("left", "view-b");
        tabButtons[1].click();
        leftTabs.dispatchEvent({ target: tabButtons[1], type: "click" });
        await settleSandboxMessages();
        assert.equal(viewBMounts, 0);
        assert.equal(viewCMounts, 0);
        assert.equal(drawerSyncs.filter(Boolean).length, syncCountBeforeUnmount);
    } finally {
        unmountHandle.dispose({ immediate: true });
    }

    // Direct controller check: mountedCleanups sets disposed flag so onResize and handleDrawerCommand
    // are no-ops even if lifecycleSignal is not aborted yet, and unregister after abort skips syncToHost.
    const directRoot = doc.createElement("div");
    const directAbort = new AbortController();
    const directCleanups = [];
    const directRpcCalls = [];
    let directFirstCleanups = 0;
    let directSiblingMounts = 0;
    const directController = createSandboxWindowController({
        documentObject: doc,
        getDimensions: () => ({ height: 500, width: 800 }),
        initialDrawerState: { leftOpen: true },
        lifecycleSignal: directAbort.signal,
        mountedCleanups: directCleanups,
        reportPluginError() {},
        rootElement: directRoot,
        sendRpcRequest: async (method, params) => {
            directRpcCalls.push({ method, params });
            return { ok: true };
        },
    });
    const unregisterDirectA = directController.windowShellApi.registerDrawerView("left", {
        default: true,
        id: "direct-a",
        mount() {
            return () => {
                directFirstCleanups += 1;
            };
        },
        title: "Direct A",
    });
    directController.windowShellApi.registerDrawerView("left", {
        id: "direct-b",
        mount() {
            directSiblingMounts += 1;
        },
        title: "Direct B",
    });
    let rightTabTwoMounts = 0;
    directController.windowShellApi.registerDrawerView("right", {
        default: true,
        id: "right-1",
        mount() {},
        order: 10,
        title: "Right 1",
    });
    directController.windowShellApi.registerDrawerView("right", {
        id: "right-2",
        mount() {
            rightTabTwoMounts += 1;
        },
        order: 20,
        title: "Right 2",
    });
    directController.windowShellApi.setDrawerOpen("right", true);
    const rightTabs = directRoot.querySelector(".tile-sandbox-drawer-right .tile-sandbox-drawer-tabs");
    const rightSecondTabLabel = rightTabs.querySelectorAll(".tile-sandbox-drawer-tab")[1]?.children.at(-1);
    assert.ok(rightSecondTabLabel, "sandbox drawer tab must render label child");
    rightSecondTabLabel.click();
    assert.equal(
        rightTabTwoMounts,
        1,
        "clicking label child inside sandbox drawer tab must switch active view via delegation"
    );

    // Abort lifecycleSignal before mountedCleanups and call unregisterDirectA(): must clean up direct-a
    // without mounting direct-b or sending windowShell.syncDrawers RPC.
    const rpcCountBeforeAbort = directRpcCalls.length;
    directAbort.abort();
    unregisterDirectA();
    assert.equal(directFirstCleanups, 1, "unregister after abort must still dispose mounted direct-a");
    assert.equal(directSiblingMounts, 0, "unregister after abort must not mount direct-b");
    assert.equal(
        directRpcCalls.length,
        rpcCountBeforeAbort,
        "unregister after abort must not call syncToHost RPC"
    );

    // Also verify mountedCleanups sets disposed flag independently of lifecycleSignal.
    const directRootTwo = doc.createElement("div");
    const directAbortTwo = new AbortController();
    const directCleanupsTwo = [];
    const directRpcCallsTwo = [];
    let directTwoSiblingMounts = 0;
    const directControllerTwo = createSandboxWindowController({
        documentObject: doc,
        getDimensions: () => ({ height: 500, width: 800 }),
        initialDrawerState: { leftOpen: true },
        lifecycleSignal: directAbortTwo.signal,
        mountedCleanups: directCleanupsTwo,
        reportPluginError() {},
        rootElement: directRootTwo,
        sendRpcRequest: async (method, params) => {
            directRpcCallsTwo.push({ method, params });
            return { ok: true };
        },
    });
    directControllerTwo.windowShellApi.registerDrawerView("left", {
        default: true,
        id: "direct2-a",
        mount() {},
        title: "Direct2 A",
    });
    directControllerTwo.windowShellApi.registerDrawerView("left", {
        id: "direct2-b",
        mount() {
            directTwoSiblingMounts += 1;
        },
        title: "Direct2 B",
    });
    const directTwoTabs = directRootTwo.querySelector(".tile-sandbox-drawer-left .tile-sandbox-drawer-tabs");
    for (const cleanup of [...directCleanupsTwo]) {
        cleanup();
    }
    assert.equal(directTwoTabs.children.length, 0);
    assert.equal(directTwoTabs.listenerCount(), 0);
    const rpcCountAfterDirectTeardown = directRpcCallsTwo.length;
    directControllerTwo.onResize();
    directControllerTwo.handleDrawerCommand({ side: "left", type: "activate-view", viewId: "direct2-b" });
    directControllerTwo.handleDrawerCommand({ open: true, side: "left", type: "set-open" });
    directControllerTwo.handleDrawerCommand({ side: "left", type: "toggle" });
    assert.equal(directTwoSiblingMounts, 0, "post-teardown commands must not mount drawers");
    assert.equal(
        directRpcCallsTwo.length,
        rpcCountAfterDirectTeardown,
        "post-teardown onResize and handleDrawerCommand must not emit syncDrawers RPC"
    );

    // 2. Finding 4: Async drawer cleanup rejections (both function and { dispose } forms) must be
    //    caught inside disposeDrawerView without causing unhandledRejection.
    const unhandledRejections = [];
    const onUnhandledRejection = (reason) => {
        unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    let unregisterAsyncFnView = null;
    let asyncFnCleanupInvoked = 0;
    let asyncDisposeCleanupInvoked = 0;
    const asyncCleanupContainer = doc.createElement("div");
    doc.body.appendChild(asyncCleanupContainer);
    const asyncCleanupHarness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-p4-async-cleanup": {
                activate(ctx) {
                    ctx.shell.mountWindowSlot("main", (windowContext) => {
                        unregisterAsyncFnView = windowContext.windowShell.registerDrawerView(
                            "left",
                            {
                                id: "async-fn",
                                mount() {
                                    return async () => {
                                        asyncFnCleanupInvoked += 1;
                                        throw new Error("async fn drawer cleanup failed");
                                    };
                                },
                                title: "Async Fn",
                            }
                        );
                        windowContext.windowShell.registerDrawerView("right", {
                            id: "async-dispose",
                            mount() {
                                return {
                                    async dispose() {
                                        asyncDisposeCleanupInvoked += 1;
                                        throw new Error("async dispose drawer cleanup failed");
                                    },
                                };
                            },
                            title: "Async Dispose",
                        });
                    });
                },
            },
        },
    });
    const asyncCleanupHandle = mountSandboxedPluginIframe(asyncCleanupContainer, {
        documentObject: doc,
        entrySource: "mock-p4-async-cleanup",
        globalObject: asyncCleanupHarness.globalObject,
        initialDrawerState: { leftOpen: true, rightOpen: true },
        onIframeMounted: asyncCleanupHarness.onSandboxIframeMounted,
        plugin: { id: "ext-p4-async-cleanup", origin: "external", permissions: [] },
        surface: "window",
        transport: { kind: "tauri" },
    });
    try {
        assert.equal(await asyncCleanupHandle.ready, true);
        await settleSandboxMessages();

        // Trigger async function cleanup via live unregister, and async dispose() cleanup via unmount.
        unregisterAsyncFnView();
        await asyncCleanupHandle.disposeAsync();
        await flushMicrotasks();
        await settleSandboxMessages();

        assert.equal(asyncFnCleanupInvoked, 1);
        assert.equal(asyncDisposeCleanupInvoked, 1);
        assert.equal(
            unhandledRejections.length,
            0,
            "async drawer view cleanup rejections must never escape as unhandledRejection"
        );
    } finally {
        asyncCleanupHandle.dispose({ immediate: true });
        process.off("unhandledRejection", onUnhandledRejection);
    }
});

test("sandbox drawer tabs expose title/aria-label/roving tabindex, preserve DOM nodes on switch, and handle arrow keyboard navigation", () => {
    const doc = createMockDocument();
    const rootElement = doc.createElement("div");
    doc.body.appendChild(rootElement);
    const abortController = new AbortController();
    const cleanups = [];
    const controller = createSandboxWindowController({
        documentObject: doc,
        getDimensions: () => ({ height: 500, width: 800 }),
        initialDrawerState: { rightOpen: true },
        lifecycleSignal: abortController.signal,
        mountedCleanups: cleanups,
        reportPluginError() {},
        rootElement,
        sendRpcRequest: async () => ({ ok: true }),
    });

    try {
        for (const spec of [
            { default: true, icon: "links-in", id: "view-1", order: 10, title: "Backlinks" },
            { default: false, icon: "links-out", id: "view-2", order: 20, title: "Outgoing" },
            { default: false, icon: "outline", id: "view-3", order: 30, title: "Outline" },
        ]) {
            controller.windowShellApi.registerDrawerView("right", {
                ...spec,
                mount(container) {
                    container.textContent = spec.title;
                },
            });
        }

        const rightTabs = rootElement.querySelector(".tile-sandbox-drawer-right .tile-sandbox-drawer-tabs");
        const initialButtons = [...rightTabs.querySelectorAll(".tile-sandbox-drawer-tab")];
        assert.equal(initialButtons.length, 3);
        assert.equal(rightTabs.listenerCount(), 1, "sandbox drawer tabs must keep one delegated click listener");
        assert.equal(initialButtons[0].title, "Backlinks");
        assert.equal(initialButtons[0].getAttribute("aria-label"), "Backlinks");
        assert.equal(initialButtons[0].getAttribute("tabindex"), "0");
        assert.equal(initialButtons[1].getAttribute("tabindex"), "-1");

        const bodyElement = rootElement.querySelector(".tile-sandbox-window-body");
        initialButtons[0].focus();
        bodyElement.dispatchEvent({ key: "ArrowRight", target: initialButtons[0], type: "keydown" });
        assert.equal(initialButtons[1].getAttribute("aria-selected"), "true");
        assert.equal(initialButtons[1].getAttribute("tabindex"), "0");
        assert.equal(initialButtons[0].getAttribute("tabindex"), "-1");
        assert.ok(doc.activeElement === initialButtons[1]);

        bodyElement.dispatchEvent({ key: "End", target: initialButtons[1], type: "keydown" });
        assert.equal(initialButtons[2].getAttribute("aria-selected"), "true");
        assert.ok(doc.activeElement === initialButtons[2]);

        bodyElement.dispatchEvent({ key: "Home", target: initialButtons[2], type: "keydown" });
        assert.equal(initialButtons[0].getAttribute("aria-selected"), "true");
        assert.ok(doc.activeElement === initialButtons[0]);

        assert.deepEqual(
            [...rightTabs.querySelectorAll(".tile-sandbox-drawer-tab")],
            initialButtons,
            "sandbox drawer tab switches must preserve existing button DOM nodes"
        );
    } finally {
        for (const cleanup of [...cleanups]) {
            cleanup();
        }
    }
    const bodyAfter = rootElement.querySelector(".tile-sandbox-window-body");
    assert.equal(bodyAfter.listenerCount(), 0, "teardown must detach sandbox drawer keyboard listener");
});

test("sandboxed external plugin tracks only Shell drawer toggles per window type and preserves unavailable sides", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const syncPayloads = [];
    const workspaceStore = createWorkspaceStore();
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-drawer-mem": {
                activate(ctx) {
                    ctx.shell.mountWindowSlot("main", (windowContext) => {
                        windowContext.windowShell.registerDrawerView("left", {
                            default: true,
                            id: "nav",
                            mount(drawerEl) {
                                drawerEl.textContent = "Nav";
                            },
                            title: "Nav",
                        });
                        // Programmatic open on first mount must NOT count as a Shell drawer toggle.
                        windowContext.windowShell.setDrawerOpen("left", true);
                    });
                },
            },
        },
        testContext: t,
    });

    const stage = createTilingStage({
        container: doc.getElementById("tile-stage"),
        documentObject: doc,
        globalObject: harness.globalObject,
        onFocusWindow: (id) => workspaceStore.focusWindow(id),
        onKeyboardResizeSplit() {},
        onResetSplitRatio() {},
        onSpawnType: (typeId) => workspaceStore.spawnWindow(typeId),
        onStartDrawerResize() {},
        onStartGutterResize() {},
        onStartWindowDrag() {},
        onWindowAction() {},
        store: workspaceStore,
    });
    t.after(() => stage.dispose());

    const registrationDisposers = new Set();
    const abortController = new AbortController();
    const state = {
        activeVaultEpoch: 1,
        disposed: false,
        pluginDescriptors: new Map([
            [
                "ext-drawer-mem",
                {
                    enabled: true,
                    id: "ext-drawer-mem",
                    name: "External Drawer Memory",
                    origin: "external",
                    permissions: [],
                    status: "active",
                    ui: { entry: "ui/main.js" },
                    uiSlots: [{ id: "main", order: 10, region: "window", title: "External", windowMode: "multi" }],
                },
            ],
        ]),
        transport: {
            kind: "tauri",
            resolvePluginAssetUrl: (id, assetPath) => `mock-plugin://${id}/${assetPath}`,
        },
        vaultSnapshot: { vaultId: "v1" },
    };
    const plugin = state.pluginDescriptors.get("ext-drawer-mem");
    const activated = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: harness.fetchPluginAssetText,
            focusWindowFromSandbox: (id) => workspaceStore.focusWindow(id),
            getFocusedPluginId: () => "ext-drawer-mem",
            getWindowShell: (id) => stage.getWindowShell(id),
            globalObject: harness.globalObject,
            isModalOpen: () => false,
            on: () => () => {},
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            registerWindowIframe: (id, el) => stage.registerWindowIframe(id, el),
            state,
            workspaceStore,
        },
        plugin,
        () => ({}),
        registrationDisposers,
        abortController,
        () => !abortController.signal.aborted,
        (spec) => {
            workspaceStore.registerWindowType({
                ...spec,
                origin: "external",
                pluginId: plugin.id,
                typeId: spec.id,
            });
            return () => workspaceStore.unregisterWindowType(spec.id);
        }
    );
    t.after(() => {
        abortController.abort();
        activated.dispose();
    });

    const reconcile = () =>
        stage.reconcile(
            { height: 600, width: 1200, x: 0, y: 0 },
            { effectiveMode: "tiled", gapPx: 6, gutterHitPx: 10, headerMode: "pinned", outerGapPx: 6 }
        );

    // Spawn Window 1 with pre-existing rightOpen=true on store; external plugin registers only Left and calls programmatic setDrawerOpen("left", true).
    const win1 = workspaceStore.spawnWindow("ext-drawer-mem:main", { drawerState: { rightOpen: true } });
    reconcile();
    await settleSandboxMessages();
    assert.equal(
        workspaceStore.getWindow(win1.windowId).drawerState.leftOpen,
        true,
        "external plugin programmatic setDrawerOpen must open Left drawer on Window 1"
    );
    assert.equal(
        workspaceStore.getWindow(win1.windowId).drawerState.rightOpen,
        true,
        "initial syncDrawers from a left-only external plugin must not clobber unavailable rightOpen"
    );
    assert.deepEqual(
        workspaceStore.getLastDrawerOpenState("ext-drawer-mem:main"),
        { bottomOpen: false, leftOpen: false, rightOpen: false },
        "programmatic setDrawerOpen inside sandbox must not update lastDrawerOpenStateByType"
    );

    // Click host header Left toggle (true -> false) -> records leftOpen=false; click again (false -> true) -> records leftOpen=true.
    const shell1 = stage.getWindowShell(win1.windowId);
    shell1.root.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
    await settleSandboxMessages();
    assert.equal(workspaceStore.getWindow(win1.windowId).drawerState.leftOpen, false);
    assert.equal(workspaceStore.getLastDrawerOpenState("ext-drawer-mem:main").leftOpen, false);

    shell1.root.querySelector(".tile-window-left-toggle").dispatchEvent({ type: "click" });
    await settleSandboxMessages();
    assert.equal(workspaceStore.getWindow(win1.windowId).drawerState.leftOpen, true);
    assert.equal(workspaceStore.getLastDrawerOpenState("ext-drawer-mem:main").leftOpen, true);

    // Close Window 1 and spawn Window 2 -> inherits leftOpen=true for ext-drawer-mem:main.
    workspaceStore.closeWindow(win1.windowId);
    reconcile();
    const win2 = workspaceStore.spawnWindow("ext-drawer-mem:main");
    assert.equal(win2.drawerState.leftOpen, true, "new external plugin window must inherit last Shell drawer toggle");
    reconcile();
    await settleSandboxMessages();

    // Direct sandbox controller check: scrim click emits shellToggle=true while programmatic setDrawerOpen emits shellToggle=false.
    const directRoot = doc.createElement("div");
    doc.body.appendChild(directRoot);
    const directAbort = new AbortController();
    const directCleanups = [];
    const directCtrl = createSandboxWindowController({
        documentObject: doc,
        getDimensions: () => ({ height: 500, width: 400 }),
        initialDrawerState: { leftOpen: false, rightOpen: true },
        lifecycleSignal: directAbort.signal,
        mountedCleanups: directCleanups,
        reportPluginError() {},
        rootElement: directRoot,
        sendRpcRequest: async (method, params) => {
            if (method === "windowShell.syncDrawers") {
                syncPayloads.push(params);
            }
            return { ok: true };
        },
    });
    t.after(() => {
        for (const fn of [...directCleanups]) {
            fn();
        }
    });
    directCtrl.windowShellApi.registerDrawerView("left", { id: "l1", mount() {}, title: "L1" });
    directCtrl.windowShellApi.setDrawerOpen("left", true);
    assert.equal(syncPayloads.at(-1)?.shellToggle, false, "programmatic setDrawerOpen must emit shellToggle=false");
    directRoot.querySelector(".tile-sandbox-scrim").dispatchEvent({ type: "click" });
    assert.equal(syncPayloads.at(-1)?.shellToggle, true, "overlay scrim click must emit shellToggle=true");
});

test("sandbox two-stage custom-protocol handshake verifies loader-ready, rejects spoofing and duplicates, and skips frame blob creation", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    /** @type {Set<Function>} */
    const hostMessageListeners = new Set();
    let capturedNonce = null;
    let capturedIframe = null;
    let capturedFrameDocument = null;
    const postedToFrame = [];

    const originalCreateObjectURL = URL.createObjectURL;
    let createObjectUrlCalls = 0;
    URL.createObjectURL = (...args) => {
        createObjectUrlCalls += 1;
        return originalCreateObjectURL.apply(URL, args);
    };
    t.after(() => {
        URL.createObjectURL = originalCreateObjectURL;
    });

    const globalObject = {
        MessageChannel,
        addEventListener(type, fn) {
            if (type === "message") {
                hostMessageListeners.add(fn);
            }
        },
        removeEventListener(type, fn) {
            if (type === "message") {
                hostMessageListeners.delete(fn);
            }
        },
    };
    const fakeFrameWindow = {
        postMessage(data, targetOrigin, transfer) {
            postedToFrame.push({ data, targetOrigin, transfer });
        },
    };

    const transport = {
        kind: "tauri",
        resolvePluginAssetUrl: (pluginId, assetPath) =>
            `stratomicon-plugin://localhost/plugins/${pluginId}/${assetPath}`,
        resolveSandboxFrameUrl: () => "stratomicon-plugin://localhost/sandbox",
    };

    // ScopedPluginTransport must never leak resolveSandboxFrameUrl to plugin code.
    const scoped = createScopedPluginTransport(transport, {
        id: "ext-two-stage",
        origin: "external",
        permissions: [],
    });
    assert.equal(
        /** @type {Record<string, unknown>} */ (scoped).resolveSandboxFrameUrl,
        undefined,
        "ScopedPluginTransport must not expose resolveSandboxFrameUrl"
    );

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject,
        handshakeTimeoutMs: 500,
        onIframeMounted({ frameDocument, iframe, nonce }) {
            capturedFrameDocument = frameDocument;
            capturedIframe = iframe;
            capturedNonce = nonce;
            iframe.contentWindow = fakeFrameWindow;
        },
        plugin: { id: "ext-two-stage", name: "Two Stage", origin: "external", permissions: [] },
        surface: "window",
        transport,
    });
    t.after(() => {
        for (const msg of postedToFrame) {
            for (const port of msg.transfer ?? []) {
                try {
                    port.close?.();
                } catch {
                    // Ignore already-closed ports.
                }
            }
        }
        handle.dispose({ immediate: true });
    });

    await flushMicrotasks();
    assert.ok(capturedNonce && capturedIframe && capturedFrameDocument);
    assert.equal(
        capturedIframe.src,
        `stratomicon-plugin://localhost/sandbox#nonce=${capturedNonce}`,
        "iframe.src must target custom-protocol /sandbox route with CSPRNG nonce hash"
    );
    assert.equal(
        createObjectUrlCalls,
        0,
        "custom-protocol /sandbox load must not allocate a host blob URL for frame HTML"
    );
    assert.equal(capturedIframe.getAttribute("sandbox"), "allow-scripts");
    assert.equal(capturedIframe.getAttribute("referrerpolicy"), "no-referrer");

    const dispatch = (event) => {
        for (const fn of [...hostMessageListeners]) {
            fn(event);
        }
    };

    // Reject spoofed sandbox:loader-ready messages (wrong origin, source, nonce, protocol).
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:loader-ready" },
        origin: "stratomicon-plugin://localhost",
        source: fakeFrameWindow,
    });
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:loader-ready" },
        origin: "tauri://localhost",
        source: fakeFrameWindow,
    });
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:loader-ready" },
        origin: "null",
        source: { postMessage() {} },
    });
    dispatch({
        data: { nonce: "0".repeat(32), protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:loader-ready" },
        origin: "null",
        source: fakeFrameWindow,
    });
    dispatch({
        data: { nonce: capturedNonce, protocol: "plugin-bridge/2", type: "sandbox:loader-ready" },
        origin: "null",
        source: fakeFrameWindow,
    });
    assert.equal(postedToFrame.length, 0, "spoofed sandbox:loader-ready must never trigger host:bootstrap");

    // First authentic sandbox:loader-ready triggers host:bootstrap with baseStyles and bootstrapSource.
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:loader-ready" },
        origin: "null",
        source: fakeFrameWindow,
    });
    assert.equal(postedToFrame.length, 1);
    assert.equal(postedToFrame[0].targetOrigin, "*");
    assert.equal(postedToFrame[0].transfer, undefined);
    assert.equal(postedToFrame[0].data.protocol, PLUGIN_BRIDGE_PROTOCOL);
    assert.equal(postedToFrame[0].data.type, "host:bootstrap");
    assert.equal(postedToFrame[0].data.nonce, capturedNonce);
    assert.equal(postedToFrame[0].data.baseStyles, SANDBOX_BASE_STYLES);
    assert.equal(postedToFrame[0].data.bootstrapSource, capturedFrameDocument.scriptSource);

    // Duplicate authentic sandbox:loader-ready must be ignored (single-use enforcement).
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:loader-ready" },
        origin: "null",
        source: fakeFrameWindow,
    });
    assert.equal(postedToFrame.length, 1, "duplicate sandbox:loader-ready must not resend host:bootstrap");

    // Spoofed sandbox:ready with non-null origin or wrong source/nonce must be ignored.
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
        origin: "stratomicon-plugin://localhost",
        source: fakeFrameWindow,
    });
    dispatch({
        data: { nonce: "f".repeat(32), protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
        origin: "null",
        source: fakeFrameWindow,
    });
    assert.equal(postedToFrame.length, 1, "spoofed sandbox:ready must never trigger host:init");

    // Authentic sandbox:ready completes the handshake and transfers MessageChannel.port2.
    dispatch({
        data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
        origin: "null",
        source: fakeFrameWindow,
    });
    assert.equal(await handle.ready, true);
    assert.equal(postedToFrame.length, 2);
    assert.equal(postedToFrame[1].data.type, "host:init");
    assert.equal(postedToFrame[1].transfer.length, 1);
    assert.equal(hostMessageListeners.size, 0, "global handshake listener must detach on completion");
});

test("sandbox falls back to blob document and never sends host:bootstrap when resolveSandboxFrameUrl is absent, null, or invalid", async (t) => {
    const cases = [
        { label: "absent", transport: { kind: "http" } },
        {
            label: "returns null",
            transport: { kind: "http", resolveSandboxFrameUrl: () => null },
        },
        {
            label: "unsafe javascript scheme",
            transport: { kind: "tauri", resolveSandboxFrameUrl: () => "javascript:alert(1)" },
        },
        {
            label: "host tauri scheme rejected",
            transport: { kind: "tauri", resolveSandboxFrameUrl: () => "tauri://localhost/sandbox" },
        },
        {
            label: "embedded credentials rejected",
            transport: {
                kind: "tauri",
                resolveSandboxFrameUrl: () => "https://user:pass@stratomicon-plugin.localhost/sandbox",
            },
        },
        {
            label: "fragment injection rejected",
            transport: {
                kind: "tauri",
                resolveSandboxFrameUrl: () => "stratomicon-plugin://localhost/sandbox#evil",
            },
        },
        {
            label: "remote https origin rejected",
            transport: {
                kind: "tauri",
                resolveSandboxFrameUrl: () => "https://evil.example/sandbox",
            },
        },
        {
            label: "non-sandbox path on plugin origin rejected",
            transport: {
                kind: "tauri",
                resolveSandboxFrameUrl: () => "stratomicon-plugin://localhost/plugins/a/ui/a.js",
            },
        },
    ];

    for (const testCase of cases) {
        const doc = createMockDocument();
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        /** @type {Set<Function>} */
        const hostMessageListeners = new Set();
        let capturedNonce = null;
        let capturedIframe = null;
        const postedToFrame = [];

        const globalObject = {
            MessageChannel,
            addEventListener(type, fn) {
                if (type === "message") {
                    hostMessageListeners.add(fn);
                }
            },
            removeEventListener(type, fn) {
                if (type === "message") {
                    hostMessageListeners.delete(fn);
                }
            },
        };
        const fakeFrameWindow = {
            postMessage(data, targetOrigin, transfer) {
                postedToFrame.push({ data, targetOrigin, transfer });
            },
        };

        const handle = mountSandboxedPluginIframe(container, {
            documentObject: doc,
            entrySource: "export function activate() {}",
            globalObject,
            handshakeTimeoutMs: 500,
            onIframeMounted({ iframe, nonce }) {
                capturedIframe = iframe;
                capturedNonce = nonce;
                iframe.contentWindow = fakeFrameWindow;
            },
            plugin: { id: "ext-blob-fallback", name: "Fallback", origin: "external", permissions: [] },
            surface: "window",
            transport: testCase.transport,
        });
        t.after(() => {
            for (const msg of postedToFrame) {
                for (const port of msg.transfer ?? []) {
                    try {
                        port.close?.();
                    } catch {
                        // Ignore already-closed ports.
                    }
                }
            }
            handle.dispose({ immediate: true });
        });

        await flushMicrotasks();
        assert.ok(capturedNonce && capturedIframe, `case=${testCase.label}`);
        assert.ok(
            capturedIframe.src.startsWith("blob:") &&
                capturedIframe.src.endsWith(`#nonce=${capturedNonce}`),
            `case=${testCase.label}: expected blob fallback src, got ${capturedIframe.src}`
        );

        const dispatch = (event) => {
            for (const fn of [...hostMessageListeners]) {
                fn(event);
            }
        };

        // Direct blob path must never send host:bootstrap even if sandbox:loader-ready arrives.
        dispatch({
            data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:loader-ready" },
            origin: "null",
            source: fakeFrameWindow,
        });
        assert.equal(
            postedToFrame.length,
            0,
            `case=${testCase.label}: blob path must never send host:bootstrap`
        );

        // Authentic sandbox:ready still completes cleanly.
        dispatch({
            data: { nonce: capturedNonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
            origin: "null",
            source: fakeFrameWindow,
        });
        assert.equal(await handle.ready, true, `case=${testCase.label}: blob fallback must complete`);
        assert.equal(postedToFrame.length, 1);
        assert.equal(postedToFrame[0].data.type, "host:init");
    }
});

test("Rust /sandbox static loader script executes single-use host:bootstrap and preserves #nonce for bootstrap runtime", () => {
    const testDirectory = path.dirname(fileURLToPath(import.meta.url));
    const protocolRsPath = path.resolve(
        testDirectory,
        "..",
        "..",
        "crates",
        "stratomicon-app",
        "src",
        "protocol.rs"
    );
    const protocolSource = fs.readFileSync(protocolRsPath, "utf8");
    const match = protocolSource.match(/const SANDBOX_HOST_SCRIPT:\s*&str\s*=\s*r(#+)"([\s\S]*?)"\1;/);
    assert.ok(match, "protocol.rs must define SANDBOX_HOST_SCRIPT raw string constant");
    const loaderScript = match[2];

    const nonce = "0123456789abcdef0123456789abcdef";
    /** @type {Set<Function>} */
    const frameMessageListeners = new Set();
    /** @type {Set<Function>} */
    const frameContextMenuListeners = new Set();
    const sentToParent = [];
    const createdBlobs = [];
    const revokedUrls = [];
    const appendedHead = [];
    const appendedBody = [];
    const parentWindow = {
        postMessage(data, targetOrigin) {
            sentToParent.push({ data, targetOrigin });
        },
    };
    const fakeDocument = {
        body: {
            appendChild(node) {
                appendedBody.push(node);
                return node;
            },
        },
        createElement(tagName) {
            return {
                onerror: null,
                onload: null,
                src: "",
                tagName: tagName.toLowerCase(),
                textContent: "",
            };
        },
        head: {
            appendChild(node) {
                appendedHead.push(node);
                return node;
            },
        },
    };
    const fakeWindow = {
        addEventListener(type, fn) {
            if (type === "message") {
                frameMessageListeners.add(fn);
            } else if (type === "contextmenu") {
                frameContextMenuListeners.add(fn);
            }
        },
        location: { hash: `#nonce=${nonce}` },
        parent: parentWindow,
        removeEventListener(type, fn) {
            if (type === "message") {
                frameMessageListeners.delete(fn);
            } else if (type === "contextmenu") {
                frameContextMenuListeners.delete(fn);
            }
        },
    };
    const fakeUrl = {
        createObjectURL(blob) {
            const url = `blob:null/loader-${createdBlobs.length + 1}`;
            createdBlobs.push({ blob, url });
            return url;
        },
        revokeObjectURL(url) {
            revokedUrls.push(url);
        },
    };

    vm.runInNewContext(loaderScript, {
        Blob,
        URL: fakeUrl,
        document: fakeDocument,
        window: fakeWindow,
    });

    assert.equal(
        frameContextMenuListeners.size,
        1,
        "loader must suppress native contextmenu while /sandbox is bootstrapping"
    );
    let loaderPrevented = false;
    for (const fn of [...frameContextMenuListeners]) {
        fn({
            defaultPrevented: false,
            preventDefault() {
                loaderPrevented = true;
            },
        });
    }
    assert.equal(loaderPrevented, true, "loader contextmenu listener must prevent unhandled native menus");
    let alreadyHandledPrevented = false;
    for (const fn of [...frameContextMenuListeners]) {
        fn({
            defaultPrevented: true,
            preventDefault() {
                alreadyHandledPrevented = true;
            },
        });
    }
    assert.equal(alreadyHandledPrevented, false, "loader contextmenu listener must ignore already-prevented events");

    assert.equal(sentToParent.length, 1);
    assert.equal(sentToParent[0].targetOrigin, "*");
    assert.deepEqual(
        {
            nonce: sentToParent[0].data.nonce,
            protocol: sentToParent[0].data.protocol,
            type: sentToParent[0].data.type,
        },
        { nonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:loader-ready" }
    );
    assert.equal(frameMessageListeners.size, 1);
    assert.equal(
        fakeWindow.location.hash,
        `#nonce=${nonce}`,
        "loader must leave #nonce intact for runSandboxBootstrap"
    );

    const dispatchToLoader = (event) => {
        for (const fn of [...frameMessageListeners]) {
            fn(event);
        }
    };

    // Reject spoofed host:bootstrap events before authentic delivery.
    dispatchToLoader({
        data: { bootstrapSource: "1", nonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "host:bootstrap" },
        source: {},
    });
    dispatchToLoader({
        data: { bootstrapSource: "1", nonce: "f".repeat(32), protocol: PLUGIN_BRIDGE_PROTOCOL, type: "host:bootstrap" },
        source: parentWindow,
    });
    dispatchToLoader({
        data: { bootstrapSource: "1", nonce, protocol: "other/1", type: "host:bootstrap" },
        source: parentWindow,
    });
    dispatchToLoader({
        data: { bootstrapSource: 42, nonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "host:bootstrap" },
        source: parentWindow,
    });
    assert.equal(appendedBody.length, 0);
    assert.equal(appendedHead.length, 0);
    assert.equal(frameMessageListeners.size, 1);

    // Authentic host:bootstrap injects base style and blob script once, detaches listener, and revokes blob on load.
    dispatchToLoader({
        data: {
            baseStyles: "body { color: red; }",
            bootstrapSource: "console.log('bootstrap');",
            nonce,
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "host:bootstrap",
        },
        source: parentWindow,
    });
    assert.equal(frameMessageListeners.size, 0, "loader must remove message listener on first valid host:bootstrap");
    assert.equal(appendedHead.length, 1);
    assert.equal(appendedHead[0].tagName, "style");
    assert.equal(appendedHead[0].textContent, "body { color: red; }");
    assert.equal(appendedBody.length, 1);
    assert.equal(appendedBody[0].tagName, "script");
    assert.equal(appendedBody[0].src, "blob:null/loader-1");
    assert.equal(revokedUrls.length, 0);
    assert.equal(
        frameContextMenuListeners.size,
        1,
        "loader contextmenu guard must stay active until bootstrap script finishes loading"
    );
    appendedBody[0].onload();
    assert.deepEqual(revokedUrls, ["blob:null/loader-1"]);
    assert.equal(
        frameContextMenuListeners.size,
        0,
        "loader must hand off contextmenu suppression once bootstrap script loads"
    );

    // If bootstrap script fails to load (onerror), the loader retains native contextmenu suppression.
    /** @type {Set<Function>} */
    const errorContextMenuListeners = new Set();
    /** @type {Set<Function>} */
    const errorMessageListeners = new Set();
    const errorAppendedBody = [];
    const errorFakeWindow = {
        addEventListener(type, fn) {
            if (type === "message") {
                errorMessageListeners.add(fn);
            } else if (type === "contextmenu") {
                errorContextMenuListeners.add(fn);
            }
        },
        location: { hash: `#nonce=${nonce}` },
        parent: { postMessage() {} },
        removeEventListener(type, fn) {
            if (type === "message") {
                errorMessageListeners.delete(fn);
            } else if (type === "contextmenu") {
                errorContextMenuListeners.delete(fn);
            }
        },
    };
    const errorFakeDocument = {
        body: {
            appendChild(node) {
                errorAppendedBody.push(node);
                return node;
            },
        },
        createElement(tagName) {
            return { onerror: null, onload: null, src: "", tagName: tagName.toLowerCase(), textContent: "" };
        },
        head: { appendChild(node) { return node; } },
    };
    vm.runInNewContext(loaderScript, {
        Blob,
        URL: fakeUrl,
        document: errorFakeDocument,
        window: errorFakeWindow,
    });
    for (const fn of [...errorMessageListeners]) {
        fn({
            data: {
                baseStyles: "",
                bootstrapSource: "throw new Error('fail');",
                nonce,
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                type: "host:bootstrap",
            },
            source: errorFakeWindow.parent,
        });
    }
    assert.equal(errorAppendedBody.length, 1);
    errorAppendedBody[0].onerror();
    assert.equal(
        errorContextMenuListeners.size,
        1,
        "loader must keep contextmenu suppression active when bootstrap script errors"
    );

    // Second host:bootstrap must be ignored cleanly.
    dispatchToLoader({
        data: {
            baseStyles: "body { color: blue; }",
            bootstrapSource: "second();",
            nonce,
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "host:bootstrap",
        },
        source: parentWindow,
    });
    assert.equal(appendedBody.length, 1);
    assert.equal(appendedHead.length, 1);
});

test("external plugin settings iframe auto-sizes on slot:activate and dynamic content resize without clipping", async (t) => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const windowShellCss = fs.readFileSync(
        path.join(repoRoot, "frontend/styles/window_shell.css"),
        "utf8"
    );
    assert.match(
        windowShellCss,
        /\.plugin-sandbox-host\[data-plugin-surface="settings"\][\s\S]*?flex:\s*none;[\s\S]*?height:\s*auto;/,
        "window_shell.css must give settings sandbox host flex: none and height: auto"
    );
    assert.match(
        windowShellCss,
        /\.plugin-sandbox-iframe-settings\s*\{[\s\S]*?flex:\s*none;[\s\S]*?min-height:\s*120px;/,
        "window_shell.css must configure settings sandbox iframe with flex: none and 120px min-height"
    );
    assert.ok(
        SANDBOX_BASE_STYLES.includes('html[data-surface="settings"]') &&
            SANDBOX_BASE_STYLES.includes('html[data-surface="settings"] body') &&
            SANDBOX_BASE_STYLES.includes('html[data-surface="settings"] #plugin-root'),
        "SANDBOX_BASE_STYLES must set height: auto for settings surface root elements"
    );

    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let currentMeasuredHeight = 0;
    /** @type {Array<() => void>} */
    const resizeCallbacks = [];
    let resizeObserverDisconnected = false;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-settings-height": {
                activate(context) {
                    const card = context.document?.createElement?.("section");
                    if (card && context.container) {
                        context.container.appendChild(card);
                    }
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject: harness.globalObject,
        onIframeMounted(info) {
            harness.onSandboxIframeMounted(info);
            const mountedFrame = harness.frames.at(-1);
            const root = mountedFrame.frameDocument.getElementById("plugin-root");
            Object.defineProperty(root, "scrollHeight", {
                configurable: true,
                get: () => currentMeasuredHeight,
            });
            root.getBoundingClientRect = () => ({
                bottom: currentMeasuredHeight,
                height: currentMeasuredHeight,
                left: 0,
                right: 640,
                top: 0,
                width: 640,
            });
            mountedFrame.frameWindow.ResizeObserver = class FakeResizeObserver {
                constructor(callback) {
                    this.callback = callback;
                    resizeCallbacks.push(callback);
                }
                disconnect() {
                    resizeObserverDisconnected = true;
                }
                observe() {}
            };
        },
        plugin: {
            id: "ext-settings-height",
            name: "Settings Height",
            origin: "external",
            permissions: [],
        },
        slotId: "settings",
        surface: "settings",
    });

    t.after(() => handle.dispose({ immediate: true }));

    assert.equal(await handle.ready, true);
    await settleSandboxMessages(40);

    const iframe = container.querySelector("iframe");
    assert.ok(iframe, "settings sandbox iframe must be mounted");
    assert.equal(iframe.className.includes("plugin-sandbox-iframe-settings"), true);
    assert.equal(
        iframe.style.height ?? "",
        "",
        "initial 0px hidden measurement must not apply an empty or collapsed height"
    );

    // Selecting the settings tab unhides the pane and emits slot:activate.
    currentMeasuredHeight = 460;
    handle.sendEvent("slot:activate", { slotId: "settings" });
    await waitForSandboxCondition(() => iframe.style.height === "460px");
    assert.equal(
        iframe.style.height,
        "460px",
        "slot:activate must re-measure settings content and resize iframe height"
    );

    // Dynamic content growth triggers ResizeObserver and expands iframe height.
    currentMeasuredHeight = 720;
    assert.ok(resizeCallbacks.length > 0, "settings surface must attach ResizeObserver");
    for (const notifyResize of resizeCallbacks) {
        notifyResize();
    }
    await waitForSandboxCondition(() => iframe.style.height === "720px");
    assert.equal(
        iframe.style.height,
        "720px",
        "dynamic content resize must update settings iframe height"
    );

    // Floor and ceiling bounds clamp to [120, 4800] and mark data-height-clamped when exceeded.
    currentMeasuredHeight = 9_999;
    for (const notifyResize of resizeCallbacks) {
        notifyResize();
    }
    await waitForSandboxCondition(() => iframe.style.height === "4800px");
    assert.equal(iframe.style.height, "4800px", "reported settings height must clamp to 4800px");
    assert.equal(
        iframe.getAttribute("data-height-clamped"),
        "true",
        "clamped settings iframe must set data-height-clamped=true"
    );
    await waitForSandboxCondition(
        () => harness.frames[0].frameDocument.documentElement.getAttribute("data-height-clamped") === "true"
    );
    assert.equal(
        SANDBOX_BASE_STYLES.includes('html[data-surface="settings"]') &&
            SANDBOX_BASE_STYLES.includes("overflow-y: auto;"),
        true,
        "settings surface base stylesheet must enable overflow-y: auto when clamped"
    );

    currentMeasuredHeight = 40;
    for (const notifyResize of resizeCallbacks) {
        notifyResize();
    }
    await waitForSandboxCondition(() => iframe.style.height === "120px");
    assert.equal(iframe.style.height, "120px", "reported settings height must clamp to 120px floor");
    assert.equal(
        iframe.getAttribute("data-height-clamped"),
        null,
        "unclamped settings iframe must clear data-height-clamped"
    );

    await handle.disposeAsync();
    assert.equal(resizeObserverDisconnected, true, "ResizeObserver must disconnect on teardown");
});

test("surface.reportHeight RPC enforces surface scope, clamping, and numeric validation", async () => {
    const reportedHeights = [];
    const settingsDispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => true,
        plugin: { id: "ext-settings-rpc", origin: "external", permissions: [] },
        scopedSettings: {},
        scopedLog: { event: () => Promise.resolve() },
        scopedTransport: {},
        surfaceCallbacks: {
            onReportHeight(heightPx) {
                reportedHeights.push(heightPx);
            },
        },
    });
    const validResponse = await settingsDispatcher.handleRequest({
        id: 1,
        method: "surface.reportHeight",
        params: { heightPx: 540 },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(validResponse.ok, true);
    assert.deepEqual(reportedHeights, [540]);

    const nanResponse = await settingsDispatcher.handleRequest({
        id: 2,
        method: "surface.reportHeight",
        params: { heightPx: "not-a-number" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(nanResponse.ok, false);
    assert.equal(nanResponse.error.code, "invalid_params");
    assert.deepEqual(reportedHeights, [540]);

    const windowDispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => true,
        plugin: { id: "ext-window-rpc", origin: "external", permissions: [] },
        scopedSettings: {},
        scopedLog: { event: () => Promise.resolve() },
        scopedTransport: {},
    });
    const rejectedWindowResponse = await windowDispatcher.handleRequest({
        id: 3,
        method: "surface.reportHeight",
        params: { heightPx: 540 },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(rejectedWindowResponse.ok, false);
    assert.equal(rejectedWindowResponse.error.code, "unknown_method");
});

test("shell.openSystemFile RPC enforces interactive focus, approved system_fs:read, and forwards options", async () => {
    let interactiveAuthorized = false;
    let userActivationActive = false;
    const forwardedCalls = [];

    const makeDispatcher = (plugin) =>
        createPluginBridgeRpcDispatcher({
            globalObject: {
                navigator: {
                    get userActivation() {
                        return { isActive: userActivationActive };
                    },
                },
            },
            isAlive: () => true,
            isAuthorizedInteractive: () => interactiveAuthorized,
            plugin,
            scopedSettings: {},
            scopedLog: { event: () => Promise.resolve() },
            scopedTransport: {},
            shellApi: {
                openSystemFile(absolutePath, options) {
                    forwardedCalls.push({ absolutePath, options });
                    return Promise.resolve(true);
                },
            },
        });

    const unapproved = makeDispatcher({
        approvedHostPermissions: [],
        id: "ext-files-unapproved",
        origin: "external",
        permissions: ["system_fs:read"],
    });
    interactiveAuthorized = true;
    const unapprovedResp = await unapproved.handleRequest({
        id: 1,
        method: "shell.openSystemFile",
        params: { absolutePath: "/home/stefan/Pictures/photo.webp" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(unapprovedResp.ok, false);
    assert.equal(unapprovedResp.error.code, "permission_denied");

    const approved = makeDispatcher({
        approvedHostPermissions: ["system_fs:read"],
        id: "ext-files-approved",
        origin: "external",
        permissions: ["system_fs:read"],
    });
    interactiveAuthorized = false;
    const unfocusedResp = await approved.handleRequest({
        id: 2,
        method: "shell.openSystemFile",
        params: { absolutePath: "/home/stefan/Pictures/photo.webp" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(unfocusedResp.ok, false);
    assert.equal(unfocusedResp.error.code, "permission_denied");

    interactiveAuthorized = true;
    userActivationActive = true;
    const validResp = await approved.handleRequest({
        id: 3,
        method: "shell.openSystemFile",
        params: {
            absolutePath: "/home/stefan/Pictures/photo.webp",
            options: { mimeType: "image/webp", newWindow: true },
        },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(validResp.ok, true);
    assert.equal(validResp.result, true);
    assert.deepEqual(forwardedCalls, [
        {
            absolutePath: "/home/stefan/Pictures/photo.webp",
            options: { mimeType: "image/webp", newWindow: true },
        },
    ]);
});

test("systemFs destructive and external-launch RPCs enforce focus and userActivation for non-Core plugins", async () => {
    let interactiveAuthorized = false;
    let userActivationActive = false;
    const executedCalls = [];
    const scopedSystemFs = {
        createSymlink: (parentPath, name, targetPath, options) => {
            executedCalls.push({ method: "createSymlink", name, options, parentPath, targetPath });
            return { isSymlink: true, name, path: `${parentPath}/${name}` };
        },
        deletePermanently: (paths, options) => {
            executedCalls.push({ method: "deletePermanently", options, paths });
            return { ok: true };
        },
        emptyTrash: () => {
            executedCalls.push({ method: "emptyTrash" });
            return { ok: true };
        },
        measureDirectorySize: (targetPath, options) => {
            executedCalls.push({ method: "measureDirectorySize", options, targetPath });
            return { directoryCount: 0, fileCount: 1, path: targetPath, totalBytes: 42 };
        },
        openTerminal: (directoryPath) => {
            executedCalls.push({ directoryPath, method: "openTerminal" });
            return true;
        },
        openWithApp: (targetPath, appId) => {
            executedCalls.push({ appId, method: "openWithApp", targetPath });
            return true;
        },
        setDefaultApp: (targetPath, appId) => {
            executedCalls.push({ appId, method: "setDefaultApp", targetPath });
            return { id: appId, isDefault: true, mimeType: "text/plain", name: "Editor" };
        },
        setExecutable: (targetPath, executable) => {
            executedCalls.push({ executable, method: "setExecutable", targetPath });
            return true;
        },
        setPermissions: (targetPath, options) => {
            executedCalls.push({ method: "setPermissions", options, targetPath });
            return { path: targetPath, permissionsMode: options?.mode ?? null };
        },
    };

    let liveExternalApproved = [
        "os:launch",
        "system_fs:delete",
        "system_fs:read",
        "system_fs:trash",
        "system_fs:write",
    ];
    const makeDispatcher = (origin) => {
        const pluginDescriptor = {
            approvedHostPermissions: [
                "os:launch",
                "system_fs:delete",
                "system_fs:read",
                "system_fs:trash",
                "system_fs:write",
            ],
            id: origin === "core" ? "app-files" : "ext-files",
            origin,
            permissions: [
                "os:launch",
                "system_fs:delete",
                "system_fs:read",
                "system_fs:trash",
                "system_fs:write",
            ],
        };
        return createPluginBridgeRpcDispatcher({
            getPluginDescriptor: () =>
                origin === "core"
                    ? pluginDescriptor
                    : { ...pluginDescriptor, approvedHostPermissions: liveExternalApproved },
            globalObject: {
                navigator: {
                    get userActivation() {
                        return { isActive: userActivationActive };
                    },
                },
            },
            isAlive: () => true,
            isAuthorizedInteractive: () => interactiveAuthorized,
            plugin: pluginDescriptor,
            scopedSettings: {},
            scopedLog: { event: () => Promise.resolve() },
            scopedSystemFs,
            scopedTransport: {},
        });
    };

    const externalDispatcher = makeDispatcher("external");
    const send = (dispatcher, id, method, params) =>
        dispatcher.handleRequest({
            id,
            method,
            params,
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });

    // Read-only measureDirectorySize succeeds without interactive focus, while all 8 privileged
    // non-Core systemFs RPCs fail closed without focus.
    interactiveAuthorized = false;
    userActivationActive = false;
    const measureResp = await send(externalDispatcher, 100, "systemFs.measureDirectorySize", {
        options: { jobId: "m-1" },
        path: "/tmp",
    });
    assert.equal(measureResp.ok, true, "measureDirectorySize must work without focus");
    for (const [index, [method, params]] of [
        ["systemFs.openWithApp", { appId: "editor", path: "/tmp/a.txt" }],
        ["systemFs.openTerminal", { directoryPath: "/tmp" }],
        ["systemFs.setDefaultApp", { appId: "editor.desktop", path: "/tmp/a.txt" }],
        ["systemFs.createSymlink", { name: "ln", parentPath: "/tmp", targetPath: "a.txt" }],
        ["systemFs.deletePermanently", { paths: ["/tmp/a.txt"] }],
        ["systemFs.emptyTrash", {}],
        ["systemFs.setExecutable", { executable: true, path: "/tmp/run.sh" }],
        ["systemFs.setPermissions", { options: { mode: 0o644 }, path: "/tmp/run.sh" }],
    ].entries()) {
        const resp = await send(externalDispatcher, index + 1, method, params);
        assert.equal(resp.ok, false, `${method} must fail without focus`);
        assert.equal(resp.error.code, "permission_denied");
    }

    // With focus but WITHOUT userActivation: destructive/write ops succeed, OS launch/default ops still fail!
    interactiveAuthorized = true;
    userActivationActive = false;
    for (const [index, [method, params]] of [
        ["systemFs.openWithApp", { appId: "editor", path: "/tmp/a.txt" }],
        ["systemFs.openTerminal", { directoryPath: "/tmp" }],
        ["systemFs.setDefaultApp", { appId: "editor.desktop", path: "/tmp/a.txt" }],
    ].entries()) {
        const resp = await send(externalDispatcher, 10 + index, method, params);
        assert.equal(resp.ok, false, `${method} must require active userActivation`);
        assert.equal(resp.error.code, "permission_denied");
    }
    for (const [index, [method, params]] of [
        ["systemFs.createSymlink", { name: "ln", parentPath: "/tmp", targetPath: "a.txt" }],
        ["systemFs.deletePermanently", { paths: ["/tmp/a.txt"] }],
        ["systemFs.emptyTrash", {}],
        ["systemFs.setExecutable", { executable: true, path: "/tmp/run.sh" }],
        ["systemFs.setPermissions", { options: { mode: 0o644 }, path: "/tmp/run.sh" }],
    ].entries()) {
        const resp = await send(externalDispatcher, 20 + index, method, params);
        assert.equal(resp.ok, true, `${method} must succeed when interactively focused`);
    }

    // With both focus and userActivation, OS launch and setDefaultApp ops succeed.
    userActivationActive = true;
    const openAppResp = await send(externalDispatcher, 30, "systemFs.openWithApp", {
        appId: "editor",
        path: "/tmp/a.txt",
    });
    const openTermResp = await send(externalDispatcher, 31, "systemFs.openTerminal", {
        directoryPath: "/tmp",
    });
    const setDefaultResp = await send(externalDispatcher, 32, "systemFs.setDefaultApp", {
        appId: "editor.desktop",
        path: "/tmp/a.txt",
    });
    assert.equal(openAppResp.ok, true);
    assert.equal(openTermResp.ok, true);
    assert.equal(setDefaultResp.ok, true);

    // Revoking host permissions live immediately denies all four new systemFs RPC methods.
    liveExternalApproved = [];
    for (const [index, [method, params]] of [
        ["systemFs.measureDirectorySize", { path: "/tmp" }],
        ["systemFs.createSymlink", { name: "ln", parentPath: "/tmp", targetPath: "a.txt" }],
        ["systemFs.setPermissions", { options: { mode: 0o644 }, path: "/tmp/run.sh" }],
        ["systemFs.setDefaultApp", { appId: "editor.desktop", path: "/tmp/a.txt" }],
    ].entries()) {
        const resp = await send(externalDispatcher, 50 + index, method, params);
        assert.equal(resp.ok, false, `${method} must fail immediately after permission revocation`);
        assert.equal(resp.error.code, "permission_denied");
    }

    // Core origin plugins remain exempt from external focus/userActivation gating.
    interactiveAuthorized = false;
    userActivationActive = false;
    const coreDispatcher = makeDispatcher("core");
    const coreOpenResp = await send(coreDispatcher, 40, "systemFs.openTerminal", {
        directoryPath: "/tmp",
    });
    const coreDeleteResp = await send(coreDispatcher, 41, "systemFs.deletePermanently", {
        paths: ["/tmp/core.txt"],
    });
    assert.equal(coreOpenResp.ok, true);
    assert.equal(coreDeleteResp.ok, true);
    assert.equal(executedCalls.length, 11);
});

test("sharedClipboardActionState enforces plugin-wide cap and protects replacement ownership across frames", async () => {
    const sharedClipboardActionState = { activeCount: 0, owners: new Map() };
    const hostActions = new Map();
    const makeShellApi = () => ({
        clipboard: {
            registerAction(spec) {
                hostActions.set(spec.actionId, spec);
                return () => {
                    // Simulate a host disposer that deletes by actionId unconditionally.
                    hostActions.delete(spec.actionId);
                };
            },
        },
    });
    const plugin = {
        approvedHostPermissions: ["clipboard:read", "clipboard:write"],
        id: "ext-multi-clip",
        origin: "external",
        permissions: ["clipboard:read", "clipboard:write"],
    };
    const makeFrameDispatcher = (frameTag) =>
        createPluginBridgeRpcDispatcher({
            isAlive: () => true,
            plugin,
            requestClipboardAction: async (actionId) => ({
                accepted: true,
                consumeCut: false,
                effect: "copy",
                message: `${frameTag}:${actionId}`,
            }),
            scopedSettings: {},
            scopedLog: { event: () => Promise.resolve() },
            scopedTransport: {},
            sharedClipboardActionState,
            shellApi: makeShellApi(),
        });

    const frameA = makeFrameDispatcher("frameA");
    const frameB = makeFrameDispatcher("frameB");

    const registerIn = (dispatcher, id, actionId) =>
        dispatcher.handleRequest({
            id,
            method: "shell.clipboard.registerAction",
            params: {
                accepts: ["text/plain"],
                id: actionId,
                label: `Action ${actionId}`,
                surfaces: ["global"],
            },
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });

    // Frame A registers 10 actions, Frame B registers 6 actions -> full plugin cap (16).
    const frameACount = 10;
    for (let index = 1; index <= frameACount; index += 1) {
        const resp = await registerIn(frameA, index, `act-${index}`);
        assert.equal(resp.ok, true, `Frame A act-${index} should succeed`);
    }
    for (let index = frameACount + 1; index <= MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN; index += 1) {
        const resp = await registerIn(frameB, index, `act-${index}`);
        assert.equal(resp.ok, true, `Frame B act-${index} should succeed`);
    }
    assert.equal(sharedClipboardActionState.activeCount, MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN);

    // Next distinct action in Frame B must be rejected by shared cap.
    const capOverflow = await registerIn(frameB, 100, "act-overflow");
    assert.equal(capOverflow.ok, false);
    assert.equal(capOverflow.error.code, "too_many_requests");
    assert.equal(sharedClipboardActionState.activeCount, MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN);

    // Frame B replaces Frame A's act-1 -> succeeds at cap and transfers ownership to Frame B.
    const replaced = await registerIn(frameB, 101, "act-1");
    assert.equal(replaced.ok, true);
    assert.equal(sharedClipboardActionState.activeCount, MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN);

    // Frame A attempting explicit unregister on act-1 must NOT remove Frame B's replacement.
    const staleUnregister = await frameA.handleRequest({
        id: 102,
        method: "shell.clipboard.unregisterAction",
        params: { actionId: "act-1" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(staleUnregister.ok, true);
    assert.equal(staleUnregister.result, false);
    assert.equal(hostActions.has("ext-multi-clip:act-1"), true);

    // Unmounting Frame A releases act-2..act-10 (9 actions) but MUST keep Frame B's act-1 intact!
    frameA.dispose();
    assert.equal(
        sharedClipboardActionState.activeCount,
        MAX_CLIPBOARD_ACTIONS_PER_EXTERNAL_PLUGIN - (frameACount - 1)
    );
    assert.equal(hostActions.has("ext-multi-clip:act-1"), true);
    const runResult = await hostActions.get("ext-multi-clip:act-1").run({}, {});
    assert.equal(runResult.message, "frameB:ext-multi-clip:act-1");

    frameB.dispose();
    assert.equal(sharedClipboardActionState.activeCount, 0);
    assert.equal(hostActions.size, 0);
});

test("external sandboxed window onCaptureCloseState returns captured state on close and restores on reopen", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const restoredSnapshots = [];
    let coreShell = null;
    let mountedExternalWindowId = null;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-reopen": {
                activate(context) {
                    context.shell.mountWindowSlot("ext-reopen:main", (windowContext) => {
                        mountedExternalWindowId = windowContext.windowId;
                        if (windowContext.restoredState !== null) {
                            restoredSnapshots.push(windowContext.restoredState);
                        }
                        windowContext.windowShell.onCaptureCloseState(() => ({ tab: "b" }));
                        return () => {};
                    });
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const transport = createSkeletonTransport({
        async listPlugins() {
            return [
                {
                    active: true,
                    enabled: true,
                    id: "app-docs",
                    name: "Documents",
                    origin: "core",
                    permissions: ["settings:read", "file:read"],
                    required: true,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/app-docs.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: true,
                            id: "main",
                            order: 10,
                            placement: "top",
                            region: "window",
                            title: "Documents",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
                {
                    active: true,
                    approvedHostPermissions: [],
                    enabled: true,
                    id: "ext-reopen",
                    name: "External Reopen",
                    origin: "external",
                    permissions: [],
                    required: false,
                    riskLevel: "low",
                    status: "active",
                    ui: { entry: "ui/ext-reopen.js", styles: null, tagName: null },
                    uiSlots: [
                        {
                            default: false,
                            id: "main",
                            order: 20,
                            placement: "top",
                            region: "window",
                            title: "External Reopen",
                            windowMode: "multi",
                        },
                    ],
                    wasmMode: "none",
                },
            ];
        },
    });

    const app = mountApp({
        documentObject,
        fetchPluginAssetText: harness.fetchPluginAssetText,
        globalObject: harness.globalObject,
        importPluginModule: async (url) => {
            if (url.includes("app-docs")) {
                return {
                    activate(context) {
                        coreShell = context.shell;
                        context.shell.mountWindowSlot("main", () => {});
                    },
                };
            }
            throw new Error(`Unexpected import: ${url}`);
        },
        onSandboxIframeMounted: harness.onSandboxIframeMounted,
        transport,
    });
    t.after(async () => {
        app.dispose();
        await settleSandboxMessages(20);
    });

    await app.ready;
    await settleSandboxMessages(25);

    const extWindowId = coreShell.spawnWindow("ext-reopen:main");
    await waitForSandboxCondition(() => mountedExternalWindowId === extWindowId);
    await settleSandboxMessages(25);

    // 1. Direct host WindowShell contract: canClose() captures bounded close state synchronously available to captureCloseState().
    let directRegisteredType = null;
    const directDoc = createMockDocument();
    const directPlugin = {
        active: true,
        approvedHostPermissions: [],
        enabled: true,
        id: "ext-reopen",
        name: "External Reopen",
        origin: "external",
        permissions: [],
        status: "active",
        ui: { entry: "ui/ext-reopen.js", styles: null, tagName: null },
        uiSlots: [
            {
                default: false,
                id: "main",
                order: 20,
                placement: "top",
                region: "window",
                title: "External Reopen",
                windowMode: "multi",
            },
        ],
    };
    const directDisposers = new Set();
    const directActivation = activateSandboxedExternalPlugin(
        {
            documentObject: directDoc,
            fetchPluginAssetText: harness.fetchPluginAssetText,
            globalObject: harness.globalObject,
            on: () => () => {},
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors: new Map([[directPlugin.id, directPlugin]]),
                restoreWorkspaceState: true,
                transport,
                vaultSnapshot: { vaultPath: "/tmp/v" },
            },
        },
        directPlugin,
        () => ({
            mountWindowSlot(_slotId, mountOrOptions) {
                directRegisteredType =
                    typeof mountOrOptions === "function"
                        ? { mount: mountOrOptions }
                        : mountOrOptions;
                return () => {};
            },
        }),
        directDisposers,
        new AbortController(),
        () => true
    );
    t.after(() => directActivation.dispose());
    assert.ok(directRegisteredType !== null);
    const directWindowShell = createWindowShell({
        callbacks: {
            onClose() {},
            onDrawerStateChange() {},
            onFocus() {},
            onOpenActionMenu() {},
            onStartDrawerResize() {},
            onStartWindowDrag() {},
            onToggleMaximize() {},
            onUpdateMeta() {},
        },
        documentObject: directDoc,
        record: {
            drawerState: {},
            pluginId: directPlugin.id,
            title: "External Reopen",
            typeId: "ext-reopen:main",
            windowId: "win-direct-capture",
        },
    });
    directDoc.body.appendChild(directWindowShell.root);
    directWindowShell.mountPlugin(directRegisteredType, 1);
    t.after(() => directWindowShell.dispose());
    await settleSandboxMessages(25);
    const directAllowed = await directWindowShell.canClose();
    assert.equal(directAllowed, true);
    assert.deepEqual(
        directWindowShell.captureCloseState(),
        { tab: "b" },
        "host WindowShell.captureCloseState() must synchronously return sandbox captured state after canClose()"
    );

    // 2. Full close via Shell + undo reopen toast must deliver { tab: "b" } to windowContext.restoredState.
    const closed = await coreShell.closeWindow(extWindowId);
    assert.equal(closed, true);
    await settleSandboxMessages(20);

    const undoButton = documentObject.querySelector(".tile-toast-undo");
    assert.ok(undoButton !== null, "closing window must display undo toast");
    undoButton.click();
    await waitForSandboxCondition(() => restoredSnapshots.length === 1);
    assert.deepEqual(restoredSnapshots[0], { tab: "b" });
});

test("sandbox_ui_overlays enforces modal aria-labelledby, Tab wrap, Escape focus restore, and popover scroll/resize/onClose", () => {
    const doc = createMockDocument();
    const resizeListeners = new Set();
    const sandboxWindow = {
        addEventListener(type, handler) {
            if (type === "resize") {
                resizeListeners.add(handler);
            }
        },
        innerHeight: 800,
        innerWidth: 1200,
        removeEventListener(type, handler) {
            if (type === "resize") {
                resizeListeners.delete(handler);
            }
        },
    };
    const uiAdapter = createSandboxUiAdapter({
        activeLocalOverlayServices: new Set(),
        defaultShell: null,
        documentObject: doc,
        getThemeState: () => ({ cssVars: {}, theme: "dark", tokens: {} }),
        uiKit: SANDBOX_KIT.STRATOMICON_UI,
        windowObject: sandboxWindow,
    });
    const overlaysApi = uiAdapter.overlays;
    const overlay = overlaysApi.createOverlayService({
        documentObject: doc,
        globalObject: sandboxWindow,
        shell: null,
    });

    const triggerButton = doc.createElement("button");
    triggerButton.textContent = "Open";
    doc.body.appendChild(triggerButton);
    triggerButton.focus();
    assert.ok(doc.activeElement === triggerButton);

    const firstInput = doc.createElement("input");
    const lastButton = doc.createElement("button");
    lastButton.textContent = "Done";
    const modalHandle = overlay.showCustomModal({
        body(container) {
            container.append(firstInput, lastButton);
            lastButton.focus();
        },
        title: "Sandbox settings",
    });

    const dialogNode = doc.body.querySelector('[role="dialog"]');
    const titleNode = doc.body.querySelector(".skit-dialog-title");
    assert.ok(dialogNode !== null && titleNode !== null);
    assert.ok(titleNode.id.length > 0, "modal title must receive a generated id");
    assert.equal(dialogNode.getAttribute("aria-labelledby"), titleNode.id);

    // Tab on last focusable element wraps to first; Shift+Tab on first wraps to last.
    const tabForward = doc.dispatchEvent({ key: "Tab", shiftKey: false, type: "keydown" });
    assert.equal(tabForward.defaultPrevented, true);
    assert.ok(doc.activeElement === firstInput, "Tab on last control must wrap to first control");

    const tabBackward = doc.dispatchEvent({ key: "Tab", shiftKey: true, type: "keydown" });
    assert.equal(tabBackward.defaultPrevented, true);
    assert.ok(doc.activeElement === lastButton, "Shift+Tab on first control must wrap to last control");

    // Escape closes modal and restores focus to previously focused triggerButton.
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(overlay.isModalOpen(), false);
    assert.ok(doc.activeElement === triggerButton, "Escape must restore focus to triggerButton");
    modalHandle.close();

    // Popover repositions on resize/scroll, closes if anchor detaches, restores focus, and invokes onClose.
    const anchor = doc.createElement("button");
    anchor.setBoundingRect({ bottom: 100, height: 30, left: 40, right: 120, top: 70, width: 80 });
    doc.body.appendChild(anchor);
    anchor.focus();
    let onCloseCount = 0;
    const innerPopBtn = doc.createElement("button");
    overlay.showPopover({
        anchor,
        ariaLabel: "Menu",
        mount(container) {
            container.appendChild(innerPopBtn);
            innerPopBtn.focus();
        },
        onClose() {
            onCloseCount += 1;
        },
    });
    const popoverNode = doc.body.querySelector(".skit-popover");
    assert.ok(popoverNode !== null);
    assert.equal(popoverNode.style.top, "106px");

    anchor.setBoundingRect({ bottom: 200, height: 30, left: 80, right: 160, top: 170, width: 80 });
    doc.dispatchEvent({ type: "scroll" });
    assert.equal(popoverNode.style.top, "206px", "scroll must reposition sandbox popover");

    anchor.setBoundingRect({ bottom: 260, height: 30, left: 100, right: 180, top: 230, width: 80 });
    for (const listener of [...resizeListeners]) {
        listener({ type: "resize" });
    }
    assert.equal(popoverNode.style.top, "266px", "resize must reposition sandbox popover");

    anchor.remove();
    doc.dispatchEvent({ type: "scroll" });
    assert.equal(overlay.isPopoverOpen(), false, "scroll with detached anchor must close popover");
    assert.equal(onCloseCount, 1, "onClose must run once when popover closes");
    assert.equal(resizeListeners.size, 0, "resize listener must be cleaned up on close");
    overlay.dispose();
});

test("SANDBOX_BASE_STYLES injects tokenized backdrop/scrim/danger and uses universal reduced-motion suppression", () => {
    assert.equal(
        SANDBOX_BASE_STYLES.includes("background: var(--scrim);"),
        true,
        "SANDBOX_BASE_STYLES must style .tile-sandbox-scrim strictly via var(--scrim)"
    );
    assert.equal(
        SANDBOX_BASE_STYLES.includes("var(--scrim, rgba("),
        false,
        "SANDBOX_BASE_STYLES must not retain hardcoded dark-only scrim fallback"
    );
    assert.equal(
        SANDBOX_BASE_STYLES.includes("--backdrop: rgba(0, 0, 0, 0.54);"),
        true,
        "SANDBOX_BASE_STYLES must declare dark --backdrop token"
    );
    assert.equal(
        SANDBOX_BASE_STYLES.includes("--scrim: rgba(0, 0, 0, 0.34);"),
        true,
        "SANDBOX_BASE_STYLES must declare dark --scrim token"
    );
    assert.equal(
        SANDBOX_BASE_STYLES.includes("--backdrop: rgba(15, 23, 42, 0.32);"),
        true,
        "SANDBOX_BASE_STYLES must declare light --backdrop token"
    );
    assert.equal(
        SANDBOX_BASE_STYLES.includes("--scrim: rgba(15, 23, 42, 0.18);"),
        true,
        "SANDBOX_BASE_STYLES must declare light --scrim token"
    );
    assert.equal(
        SANDBOX_BASE_STYLES.includes("--danger: #b42c2c;"),
        true,
        "SANDBOX_BASE_STYLES must mirror WCAG AA light --danger #b42c2c"
    );
    assert.equal(
        SANDBOX_BASE_STYLES.includes("@media (prefers-reduced-motion: reduce)"),
        true,
        "SANDBOX_BASE_STYLES must include prefers-reduced-motion rule"
    );
    assert.equal(
        SANDBOX_BASE_STYLES.includes('html[data-motion="reduce"] *,') &&
            SANDBOX_BASE_STYLES.includes("transition: none !important;") &&
            SANDBOX_BASE_STYLES.includes("animation-duration: 0.001ms !important;"),
        true,
        "SANDBOX_BASE_STYLES must apply universal reduced-motion suppression matching tokens.css"
    );
});

test("iframe_host validates reverse-RPC results, throttles/validates transfer drag events, and emits rate-limited security warnings and denials", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const diag = createPluginBridgeDiagnosticsCollector();
    let fakeNow = 10_000;
    const warnLogs = [];
    const transferMoves = [];
    const transferEnds = [];
    const transferCancels = [];
    /** @type {MessagePort | null} */
    let sandboxPort = null;

    const listeners = new Map();
    const fakeGlobal = {
        MessageChannel,
        addEventListener(type, fn) {
            if (!listeners.has(type)) {
                listeners.set(type, new Set());
            }
            listeners.get(type).add(fn);
        },
        dispatchEvent(ev) {
            for (const fn of [...(listeners.get(ev.type) ?? [])]) {
                fn(ev);
            }
        },
        removeEventListener(type, fn) {
            listeners.get(type)?.delete(fn);
        },
    };

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject: fakeGlobal,
        maxPayloadBytes: 512,
        now: () => fakeNow,
        onBridgeDiagnostic: diag,
        onIframeMounted({ iframe, nonce }) {
            const fakeFrameWindow = {
                postMessage(msg, _origin, transfers) {
                    if (msg?.type === "host:init" && transfers?.[0]) {
                        sandboxPort = transfers[0];
                        sandboxPort.start?.();
                        sandboxPort.postMessage({
                            protocol: PLUGIN_BRIDGE_PROTOCOL,
                            type: "sandbox:mounted",
                        });
                    }
                },
            };
            iframe.contentWindow = fakeFrameWindow;
            queueMicrotask(() => {
                fakeGlobal.dispatchEvent({
                    data: { nonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
                    origin: "null",
                    source: fakeFrameWindow,
                    type: "message",
                });
            });
        },
        onTransferCancel: (payload) => transferCancels.push(payload),
        onTransferEnd: (payload) => transferEnds.push(payload),
        onTransferMove: (payload) => transferMoves.push(payload),
        plugin: { id: "ext-rev-rpc", name: "Rev RPC", origin: "external", permissions: [] },
        scopedLog: {
            async batch() {
                return { droppedCount: 0, recordedCount: 0 };
            },
            async error() {
                return { recorded: true };
            },
            async event() {
                return { recorded: true };
            },
            async info() {
                return { recorded: true };
            },
            async warn(event, fields, message) {
                warnLogs.push({ event, fields, message });
                return { recorded: true };
            },
        },
        surface: "window",
    });
    t.after(() => {
        try {
            sandboxPort?.close?.();
        } catch {
            // Ignore closed port cleanup.
        }
        handle.dispose({ immediate: true });
    });

    assert.equal(await handle.ready, true);
    await settleSandboxMessages(15);
    assert.equal(sandboxPort !== null, true);

    // Build malicious payloads: prototype pollution, depth > 16, oversized > 512 bytes.
    const protoPolluted = JSON.parse('{"accepted":true,"__proto__":{"polluted":true}}');
    let deepNested = { accepted: true };
    for (let d = 0; d < 20; d += 1) {
        deepNested = { nested: deepNested };
    }
    const oversized = { accepted: true, message: "X".repeat(1024) };

    const hostRequests = [];
    sandboxPort.onmessage = (ev) => {
        const msg = ev?.data;
        hostRequests.push(msg);
        if (msg?.type === "host:clipboard-action-run") {
            sandboxPort.postMessage({
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                requestId: msg.requestId,
                result: protoPolluted,
                type: "sandbox:clipboard-action-result",
            });
        } else if (msg?.type === "host:clipboard-target-invoke") {
            sandboxPort.postMessage({
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                requestId: msg.requestId,
                result: deepNested,
                type: "sandbox:clipboard-target-result",
            });
        } else if (msg?.type === "host:transfer-over") {
            sandboxPort.postMessage({
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                requestId: msg.requestId,
                result: oversized,
                type: "sandbox:transfer-over-result",
            });
        } else if (msg?.type === "host:transfer-drop") {
            sandboxPort.postMessage({
                protocol: PLUGIN_BRIDGE_PROTOCOL,
                requestId: msg.requestId,
                result: protoPolluted,
                type: "sandbox:transfer-drop-result",
            });
        }
    };

    // 1. Reverse-RPC malformed results must resolve to safe fallbacks!
    const clipActionRes = await handle.requestClipboardAction("ext:act", {}, {});
    assert.deepEqual(clipActionRes, {
        accepted: false,
        consumeCut: false,
        effect: "none",
        message: null,
    });
    const clipTargetRes = await handle.requestClipboardTarget("paste", {});
    assert.deepEqual(clipTargetRes, {
        accepted: false,
        consumeCut: false,
        effect: "none",
        message: null,
    });
    const transferOverRes = await handle.requestTransferOver(1, {});
    assert.deepEqual(transferOverRes, { accepted: false, effect: "none", label: null });
    const transferDropRes = await handle.requestTransferDrop(1, {});
    assert.deepEqual(transferDropRes, { accepted: false, effect: "none" });

    // 2. Transfer move/end/cancel validation (finite coords, safe positive sessionId, clean shape) & throttling.
    sandboxPort.postMessage({
        clientX: Number.NaN,
        clientY: 10,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        sessionId: 1,
        type: "sandbox:transfer-move",
    });
    sandboxPort.postMessage({
        clientX: 10,
        clientY: Number.POSITIVE_INFINITY,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        sessionId: 1,
        type: "sandbox:transfer-end",
    });
    sandboxPort.postMessage({
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        sessionId: -5,
        type: "sandbox:transfer-cancel",
    });
    sandboxPort.postMessage({
        altKey: true,
        clientX: 42,
        clientY: 84,
        extraSpoofedField: "must-be-stripped",
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        sessionId: 7,
        type: "sandbox:transfer-move",
    });
    sandboxPort.postMessage({
        clientX: 50,
        clientY: 90,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        sessionId: 7,
        type: "sandbox:transfer-end",
    });
    sandboxPort.postMessage({
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        sessionId: 7,
        type: "sandbox:transfer-cancel",
    });
    await settleSandboxMessages(15);

    assert.equal(transferMoves.length, 1);
    assert.equal(transferMoves[0].clientX, 42);
    assert.equal(transferMoves[0].clientY, 84);
    assert.equal("extraSpoofedField" in transferMoves[0], false);
    assert.equal(transferEnds.length, 1);
    assert.equal(transferCancels.length, 1);

    // Burst > 120 transfer-move events in same millisecond window must throttle cleanly.
    for (let i = 0; i < 140; i += 1) {
        sandboxPort.postMessage({
            clientX: i,
            clientY: i,
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            sessionId: 7,
            type: "sandbox:transfer-move",
        });
    }
    await settleSandboxMessages(20);
    assert.equal(
        transferMoves.length <= 120,
        true,
        `transfer-move burst must be throttled to <= 120/sec (got ${transferMoves.length})`
    );

    // 3. Rejected sandbox:focus and sandbox:shortcut record denials & emit rate-limited warns.
    doc.activeElement = doc.createElement("button");
    sandboxPort.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:focus" });
    sandboxPort.postMessage({
        ctrlKey: true,
        key: "p",
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "sandbox:shortcut",
    });
    await settleSandboxMessages(15);

    const snapshot = diag.getSnapshot();
    assert.equal(
        snapshot.entries.some((entry) => entry.method === "sandbox:focus" && entry.kind === "denial"),
        true,
        "rejected sandbox:focus must record a denial entry"
    );
    assert.equal(
        snapshot.entries.some(
            (entry) => entry.method === "sandbox:shortcut" && entry.kind === "denial"
        ),
        true,
        "rejected sandbox:shortcut must record a denial entry"
    );
    assert.equal(
        warnLogs.length > 0 && warnLogs.length <= 10,
        true,
        `security warning logs must be emitted and rate-limited <= 10/sec (got ${warnLogs.length})`
    );
});

test("iframe_rpc emits rate-limited metadata-only scopedLog.warn on RPC denials and attachSandboxHostObservers fails closed on null descriptor", async () => {
    let fakeNow = 50_000;
    const rpcWarnings = [];
    const dispatcher = createPluginBridgeRpcDispatcher({
        isAlive: () => true,
        maxPayloadBytes: 64,
        maxRequestsPerSecond: 3,
        now: () => fakeNow,
        plugin: { id: "ext-log-rpc", origin: "external", permissions: [] },
        scopedLog: {
            async batch() {
                return { droppedCount: 0, recordedCount: 0 };
            },
            async event() {
                return { recorded: true };
            },
            async warn(event, fields, message) {
                rpcWarnings.push({ event, fields, message });
                return { recorded: true };
            },
        },
        scopedTransport: /** @type {any} */ ({ kind: "tauri" }),
        shellApi: /** @type {any} */ ({
            copyText: async () => true,
            emit() {},
            getTheme: () => "dark",
        }),
    });

    // 1. invalid_protocol
    const badProto = await dispatcher.handleRequest({
        id: 1,
        method: "shell.getTheme",
        params: { secret: "TOP_SECRET_VALUE" },
        protocol: "wrong-proto/0",
        type: "rpc:request",
    });
    assert.equal(badProto.error?.code, "invalid_protocol");

    // 2. payload_too_large
    const huge = await dispatcher.handleRequest({
        id: 2,
        method: "shell.getTheme",
        params: { secret: "S".repeat(200) },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(huge.error?.code, "payload_too_large");

    // 3. permission_denied
    const denied = await dispatcher.handleRequest({
        id: 3,
        method: "shell.copyText",
        params: { text: "SUPER_PRIVATE_CLIP" },
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(denied.error?.code, "permission_denied");

    // 4. rate_limit_exceeded (4th call in same window > maxRequestsPerSecond=3)
    const rateLimited = await dispatcher.handleRequest({
        id: 4,
        method: "shell.getTheme",
        params: {},
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "rpc:request",
    });
    assert.equal(rateLimited.error?.code, "rate_limit_exceeded");

    const codes = rpcWarnings.map((w) => w.fields?.code);
    assert.deepEqual(codes, [
        "invalid_protocol",
        "payload_too_large",
        "permission_denied",
        "rate_limit_exceeded",
    ]);
    const serializedWarns = JSON.stringify(rpcWarnings);
    assert.equal(
        serializedWarns.includes("TOP_SECRET_VALUE") ||
            serializedWarns.includes("SUPER_PRIVATE_CLIP") ||
            serializedWarns.includes("SSSSSS"),
        false,
        "security warning logs must remain strictly metadata-only and never leak RPC params"
    );

    // Rate limiting caps security warnings at 10/sec even under flooding.
    for (let i = 0; i < 20; i += 1) {
        await dispatcher.handleRequest({
            id: 100 + i,
            method: "shell.getTheme",
            params: {},
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "rpc:request",
        });
    }
    assert.equal(rpcWarnings.length, 10, "RPC denial warnings must be rate-limited to 10/sec");
    dispatcher.dispose();

    // attachSandboxHostObservers fails closed when getPluginDescriptor returns null.
    const doc = createMockDocument();
    const listeners = new Map();
    const sentEvents = [];
    const hostCleanups = [];
    let liveDesc = {
        active: true,
        approvedHostPermissions: ["clipboard:read", "clipboard:write"],
        id: "ext-obs-null",
        origin: "external",
        permissions: ["file:read", "clipboard:read", "clipboard:write"],
    };
    attachSandboxHostObservers({
        container: doc.createElement("div"),
        documentObject: doc,
        getPluginDescriptor: () => liveDesc,
        globalObject: {},
        hostCleanups,
        onShellEvent: (topic, fn) => {
            listeners.set(topic, fn);
            return () => listeners.delete(topic);
        },
        plugin: liveDesc,
        sendEvent: (name, payload) => {
            sentEvents.push({ name, payload });
            return true;
        },
        setLastSentTheme() {},
        wrapper: doc.createElement("div"),
    });
    liveDesc = null;
    listeners.get("core:event")?.({
        event: { type: "vault_opened" },
        seq: 1,
        source: "core",
        vaultEpoch: 1,
    });
    listeners.get("clipboard:changed")?.({ hasContent: true });
    listeners.get("clipboard:consumed")?.({ sourcePluginId: "ext-obs-null" });
    listeners.get("clipboard:cut-changed")?.({ active: true, sourcePluginId: "ext-obs-null" });
    assert.equal(sentEvents.length, 0, "null live descriptor must block all forwarded host events");
    for (const cleanup of hostCleanups) {
        cleanup();
    }
});

test("iframe_slots revokes tracked system file grants when onOpenVaultFile, onOpenEntity, or onOpenLink navigates the window", async (t) => {
    const doc = createMockDocument();
    const plugin = {
        active: true,
        approvedHostPermissions: ["system_fs:read"],
        enabled: true,
        id: "ext-sysfile-revoke",
        name: "System File Revoke",
        origin: "external",
        permissions: ["file:read", "system_fs:read"],
        status: "active",
        ui: { entry: "ui/main.js", styles: null, tagName: null },
        uiSlots: [{ id: "viewer", region: "window", title: "Viewer", windowMode: "multi" }],
    };
    const receivedEvents = [];
    let registeredWindowType = null;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-sysfile-revoke": {
                activate(ctx) {
                    ctx.shell.on("shell:open-system-file", (payload) =>
                        receivedEvents.push({ event: "system", payload })
                    );
                    ctx.shell.on("shell:open-vault-file", (payload) =>
                        receivedEvents.push({ event: "vault", payload })
                    );
                    ctx.shell.on("shell:open-entity", (payload) =>
                        receivedEvents.push({ event: "entity", payload })
                    );
                    ctx.shell.on("shell:open-link", (payload) =>
                        receivedEvents.push({ event: "link", payload })
                    );
                    ctx.shell.mountWindowSlot("viewer", () => {});
                },
            },
        },
        testContext: t,
    });

    const disposers = new Set();
    const abortController = new AbortController();
    const activation = activateSandboxedExternalPlugin(
        {
            documentObject: doc,
            fetchPluginAssetText: async () => "mock-sysfile-revoke",
            getFocusedPluginId: () => plugin.id,
            getWindowShell: () => ({ setExternalDrawerMirror() {} }),
            globalObject: harness.globalObject,
            isModalOpen: () => false,
            on: () => () => {},
            onSandboxIframeMounted: harness.onSandboxIframeMounted,
            state: {
                activeVaultEpoch: 1,
                disposed: false,
                pluginDescriptors: new Map([[plugin.id, plugin]]),
                restoreWorkspaceState: true,
                transport: {
                    kind: "tauri",
                    resolvePluginAssetUrl: (id, assetPath) => `mock-plugin://${id}/${assetPath}`,
                },
                vaultSnapshot: { vaultPath: "/vault" },
            },
            workspaceStore: {
                getWindow: () => null,
                updateWindowDrawerState: () => {},
            },
        },
        plugin,
        () => ({
            isModalOpen: () => false,
            mountWindowSlot() {
                return () => {};
            },
        }),
        disposers,
        abortController,
        () => true,
        (spec) => {
            registeredWindowType = spec;
            return () => {
                registeredWindowType = null;
            };
        }
    );
    assert.equal(registeredWindowType !== null, true, "window type must register");
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const unmountWindow = registeredWindowType.mount({
        container,
        windowId: "win-sysfile-nav",
        windowShell: {
            close() {},
            focus() {},
            getMetrics: () => ({ drawerMode: "docked", height: 600, sizeClass: "wide", width: 800 }),
            onBeforeClose: () => () => {},
            onExternalFileDrop: () => () => {},
            setDirty() {},
            setHeaderActions() {},
            setHeaderBadge() {},
            setIcon() {},
            setSubtitle() {},
            setTitle() {},
        },
        workspaceId: 1,
    });
    try {
        await settleSandboxMessages(25);

        let revokedVault = 0;
        registeredWindowType.onOpenSystemFile({
            systemFile: {
                displayPath: "/tmp/a.pdf",
                fileName: "a.pdf",
                revoke: () => {
                    revokedVault += 1;
                },
            },
            windowId: "win-sysfile-nav",
        });
        registeredWindowType.onOpenVaultFile({
            relativePath: "docs/a.pdf",
            windowId: "win-sysfile-nav",
        });
        assert.equal(revokedVault, 1, "onOpenVaultFile must revoke prior system file grant");

        let revokedEntity = 0;
        registeredWindowType.onOpenSystemFile({
            systemFile: {
                displayPath: "/tmp/b.pdf",
                fileName: "b.pdf",
                revoke: () => {
                    revokedEntity += 1;
                },
            },
            windowId: "win-sysfile-nav",
        });
        registeredWindowType.onOpenEntity({
            entityId: "ent1234567",
            windowId: "win-sysfile-nav",
        });
        assert.equal(revokedEntity, 1, "onOpenEntity must revoke prior system file grant");

        let revokedLink = 0;
        registeredWindowType.onOpenSystemFile({
            systemFile: {
                displayPath: "/tmp/c.pdf",
                fileName: "c.pdf",
                revoke: () => {
                    revokedLink += 1;
                },
            },
            windowId: "win-sysfile-nav",
        });
        registeredWindowType.onOpenLink({
            target: "https://example.com",
            windowId: "win-sysfile-nav",
        });
        assert.equal(revokedLink, 1, "onOpenLink must revoke prior system file grant");

        await settleSandboxMessages(25);
        assert.deepEqual(
            receivedEvents.map((entry) => entry.event),
            ["system", "vault", "system", "entity", "system", "link"]
        );
    } finally {
        await unmountWindow();
        activation.dispose();
    }
});

test("single ref-counted host trusted-interaction tracker caps capture listeners at 2 across 6 iframes, supports trusted window blur onto live iframe, and coalesces sandbox:focus", async (t) => {
    const doc = createMockDocument();
    let nowMs = 10_000;
    const openedSystemFiles = [];
    let focusCount = 0;

    /** @type {Array<{ capture: boolean, target: string, type: string }>} */
    const activeCaptureListeners = [];
    const activeBlurListeners = new Set();

    const trackListenerAdd = (targetLabel, type, handler, listenerOptions) => {
        const isCapture =
            typeof listenerOptions === "boolean"
                ? listenerOptions
                : Boolean(listenerOptions?.capture);
        if (isCapture) {
            activeCaptureListeners.push({ capture: true, target: targetLabel, type });
        } else if (type === "blur") {
            activeBlurListeners.add(handler);
        }
    };
    const trackListenerRemove = (targetLabel, type, handler, listenerOptions) => {
        const isCapture =
            typeof listenerOptions === "boolean"
                ? listenerOptions
                : Boolean(listenerOptions?.capture);
        if (isCapture) {
            const idx = activeCaptureListeners.findIndex(
                (entry) => entry.target === targetLabel && entry.type === type
            );
            if (idx >= 0) {
                activeCaptureListeners.splice(idx, 1);
            }
        } else if (type === "blur") {
            activeBlurListeners.delete(handler);
        }
    };

    const origDocAdd = doc.addEventListener.bind(doc);
    const origDocRemove = doc.removeEventListener.bind(doc);
    doc.addEventListener = (type, handler, opts) => {
        trackListenerAdd("document", type, handler, opts);
        return origDocAdd(type, handler, opts);
    };
    doc.removeEventListener = (type, handler, opts) => {
        trackListenerRemove("document", type, handler, opts);
        return origDocRemove(type, handler, opts);
    };

    let capturedContext = null;
    const harness = createSandboxTestHarness({
        baseGlobal: {
            addEventListener(type, handler, opts) {
                trackListenerAdd("window", type, handler, opts);
            },
            navigator: {},
            removeEventListener(type, handler, opts) {
                trackListenerRemove("window", type, handler, opts);
            },
        },
        resolveModule: (initPayload) => ({
            activate(context) {
                if (initPayload.plugin.id === "ext-tracker-0") {
                    capturedContext = context;
                }
                return { dispose() {} };
            },
        }),
        testContext: t,
    });

    const handles = [];
    for (let index = 0; index < 6; index += 1) {
        const container = doc.createElement("div");
        doc.body.appendChild(container);
        const handle = mountSandboxedPluginIframe(container, {
            documentObject: doc,
            entrySource: "export function activate() {}",
            globalObject: harness.globalObject,
            isAuthorizedInteractive: () => true,
            now: () => nowMs,
            onFocusFromSandbox: () => {
                focusCount += 1;
            },
            onIframeMounted: harness.onSandboxIframeMounted,
            plugin: {
                approvedHostPermissions: ["os:launch", "system_fs:read"],
                id: `ext-tracker-${index}`,
                name: `Tracker ${index}`,
                origin: "external",
                permissions: ["os:launch", "system_fs:read"],
            },
            shellApi: /** @type {any} */ ({
                openSystemFile(absolutePath) {
                    openedSystemFiles.push(absolutePath);
                    return Promise.resolve(true);
                },
            }),
            surface: "window",
            windowId: `win-track-${index}`,
        });
        handles.push(handle);
        await handle.ready;
    }
    await settleSandboxMessages(30);

    // 1. Exactly 2 capture listeners total across 6 mounted external iframes (never 6 * 6 = 36).
    assert.equal(
        activeCaptureListeners.length,
        2,
        `expected exactly 2 global capture listeners across 6 iframes, got ${activeCaptureListeners.length}`
    );
    assert.equal(
        activeBlurListeners.size,
        1,
        "expected exactly 1 shared host window blur listener across 6 iframes"
    );

    // 2. Without navigator.userActivation and with no prior trusted interaction, openSystemFile fails closed.
    await assert.rejects(
        () => capturedContext.shell.openSystemFile("/tmp/doc-a.pdf"),
        (error) => error?.code === "permission_denied"
    );

    // 3. Untrusted blur and blur when activeElement !== iframe must NOT unlock activation.
    const firstIframe = handles[0].element;
    doc.activeElement = firstIframe;
    harness.globalObject.dispatchEvent({ isTrusted: false, type: "blur" });
    await assert.rejects(
        () => capturedContext.shell.openSystemFile("/tmp/doc-b.pdf"),
        (error) => error?.code === "permission_denied"
    );
    doc.activeElement = doc.body;
    harness.globalObject.dispatchEvent({ isTrusted: true, type: "blur" });
    await assert.rejects(
        () => capturedContext.shell.openSystemFile("/tmp/doc-c.pdf"),
        (error) => error?.code === "permission_denied"
    );

    // 4. Trusted host window blur onto live mounted iframe records activation and unlocks openSystemFile.
    doc.activeElement = firstIframe;
    harness.globalObject.dispatchEvent({ isTrusted: true, type: "blur" });
    assert.equal(await capturedContext.shell.openSystemFile("/tmp/doc-ok.pdf"), true);
    assert.deepEqual(openedSystemFiles, ["/tmp/doc-ok.pdf"]);

    // 5. Coalesced sandbox:focus deduplicates both pointerdown->focusin and focusin->pointerdown.
    const firstFrameDoc = harness.frames[0].frameDocument;
    focusCount = 0;
    firstFrameDoc.dispatchEvent({ isTrusted: true, type: "focusin" });
    firstFrameDoc.dispatchEvent({ isTrusted: true, type: "pointerdown" });
    firstFrameDoc.dispatchEvent({ isTrusted: true, type: "focusin" });
    await settleSandboxMessages(20);
    assert.equal(
        focusCount,
        1,
        "focusin->pointerdown->focusin click sequence must coalesce to one sandbox:focus message"
    );

    // 6. Disposing 5 of 6 keeps 2 capture listeners; disposing the 6th detaches everything cleanly.
    for (let index = 0; index < 5; index += 1) {
        await handles[index].disposeAsync({ immediate: true });
    }
    assert.equal(activeCaptureListeners.length, 2, "2 capture listeners must stay active until ref-count reaches 0");
    assert.equal(activeBlurListeners.size, 1);

    await handles[5].disposeAsync({ immediate: true });
    assert.equal(activeCaptureListeners.length, 0, "all capture listeners must detach at 0 mounted iframes");
    assert.equal(activeBlurListeners.size, 0, "host window blur listener must detach at 0 mounted iframes");
});

test("slim non-window iframe bootstrap omits window controllers and background surface skips uiKitStylesSource", async (t) => {
    const windowDoc = buildSandboxFrameDocument({ surface: "window" });
    const slimSurfaces = ["background", "file_handler", "nom_block", "nom_entity", "settings", "top_bar"];
    const nomBlockDoc = buildSandboxFrameDocument({ surface: "nom_block" });

    assert.equal(
        windowDoc.scriptSource.includes("function createSandboxWindowController("),
        true,
        "window bootstrap must include createSandboxWindowController"
    );
    assert.equal(
        windowDoc.scriptSource.includes("function createSandboxWindowTransferController("),
        true,
        "window bootstrap must include createSandboxWindowTransferController"
    );
    assert.equal(
        nomBlockDoc.scriptSource.includes("function createSandboxWindowController("),
        false,
        "slim non-window bootstrap must omit createSandboxWindowController"
    );
    assert.equal(
        nomBlockDoc.scriptSource.includes("function createSandboxWindowTransferController("),
        false,
        "slim non-window bootstrap must omit createSandboxWindowTransferController"
    );
    assert.equal(
        windowDoc.scriptSource.length - nomBlockDoc.scriptSource.length > 50_000,
        true,
        "slim non-window bootstrap must slash >50 KB of script source"
    );
    assert.equal(
        nomBlockDoc.csp.includes(`'sha256-${computeSha256Base64(nomBlockDoc.scriptSource)}'`),
        true,
        "slim bootstrap CSP digest must match exact slim scriptSource"
    );
    // Verify slim bootstrap script compiles cleanly in an isolated VM context.
    assert.doesNotThrow(() => new vm.Script(nomBlockDoc.scriptSource));
    for (const surfaceName of slimSurfaces) {
        const docForSurface = buildSandboxFrameDocument({ surface: surfaceName });
        assert.equal(
            docForSurface === nomBlockDoc,
            true,
            `all non-window surface (${surfaceName}) docs must reuse single cached slim frame document`
        );
    }

    // Background surface must skip fetching and injecting uiKitStylesSource.
    const doc = createMockDocument();
    const bgContainer = doc.createElement("div");
    doc.body.appendChild(bgContainer);
    const fetchedUrls = [];
    const harness = createSandboxTestHarness({
        baseGlobal: {
            fetch: async (rawUrl) => {
                fetchedUrls.push(String(rawUrl));
                return { ok: true, text: async () => ".skit-test { color: red; }" };
            },
        },
        testContext: t,
    });
    const bgHandle = mountSandboxedPluginIframe(bgContainer, {
        documentObject: doc,
        entrySource: "export function activate() { return { dispose() {} }; }",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-bg-slim", name: "Bg Slim", origin: "external", permissions: [] },
        surface: "background",
        uiKitStylesSource: ".skit-should-not-inject { color: blue; }",
    });
    t.after(() => bgHandle.dispose({ immediate: true }));
    assert.equal(await bgHandle.ready, true);
    await settleSandboxMessages(20);

    assert.equal(
        fetchedUrls.some((url) => url.includes("stratomicon-ui.css")),
        false,
        "background surface must not fetch stratomicon-ui.css"
    );
    const bgFrameDoc = harness.frames[0].frameDocument;
    assert.equal(
        bgFrameDoc.head.querySelector('[data-stratomicon-ui-kit="true"]') === null,
        true,
        "background surface must not inject stratomicon-ui stylesheet into sandbox head"
    );
});

test("media URL pools track active Blob URLs in sandbox diagnostics probe and revoke on memory:trim and host trim", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let capturedContext = null;

    const harness = createSandboxTestHarness({
        resolveModule: () => ({
            activate(context) {
                capturedContext = context;
                return { dispose() {} };
            },
        }),
        testContext: t,
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-media-pool", name: "Media Pool", origin: "external", permissions: ["file:read"] },
        surface: "window",
        transport: /** @type {any} */ ({
            kind: "tauri",
            async readVaultFileBase64() {
                return {
                    bytesBase64: "iVBORw0KGgo=",
                    mimeType: "image/png",
                    sizeBytes: 8,
                };
            },
        }),
        windowId: "win-media-pool",
    });
    t.after(() => handle.dispose({ immediate: true }));
    assert.equal(await handle.ready, true);
    await settleSandboxMessages(20);

    const sandboxPool = capturedContext.files.createMediaUrlPool();
    const acquired = await sandboxPool.acquire(
        { kind: "vault", relativePath: "media/sample.png" },
        { preferBlob: true }
    );
    assert.equal(acquired?.isBlob, true);

    const beforeTrim = await handle.probeBlobCounts();
    assert.equal(
        /** @type {any} */ (beforeTrim).mediaBlobUrls,
        1,
        "host:diagnostics-probe must report active media Blob URLs"
    );

    handle.sendEvent("memory:trim", {});
    await settleSandboxMessages(20);
    const afterTrim = await handle.probeBlobCounts();
    assert.equal(
        /** @type {any} */ (afterTrim).mediaBlobUrls,
        0,
        "memory:trim must revoke active media pool Blob URLs inside sandbox"
    );
    assert.equal(sandboxPool.getStats().activeBlobUrls, 0);

    // Host-side sandbox.js createMediaUrlPool tracking + trimAllPluginMediaUrlPools / trimLazyPluginRuntimes.
    const hostRevoked = [];
    let hostBlobSeq = 0;
    const hostScopedTransport = createScopedPluginTransport(
        /** @type {any} */ ({
            kind: "tauri",
            async readVaultFileBase64() {
                return { bytesBase64: "iVBORw0KGgo=", mimeType: "image/png", sizeBytes: 8 };
            },
        }),
        { id: "core-media-pool", origin: "core", permissions: ["file:read"] }
    );
    const hostFiles = createScopedPluginFilesApi(
        hostScopedTransport,
        { id: "core-media-pool", origin: "core", permissions: ["file:read"] },
        {
            globalObject: /** @type {any} */ ({
                Blob,
                URL: {
                    createObjectURL: () => `blob:host-media-${++hostBlobSeq}`,
                    revokeObjectURL: (url) => hostRevoked.push(url),
                },
                atob: globalThis.atob,
            }),
        }
    );
    const hostPool = hostFiles.createMediaUrlPool();
    t.after(() => hostPool.dispose());
    const hostAcquired = await hostPool.acquire(
        { kind: "vault", relativePath: "media/host.png" },
        { preferBlob: true }
    );
    assert.equal(hostAcquired?.isBlob, true);
    assert.equal(getActivePluginMediaUrlPoolStats().activeBlobUrls >= 1, true);

    trimAllPluginMediaUrlPools();
    assert.equal(hostPool.getStats().activeBlobUrls, 0);
    assert.equal(hostRevoked.length, 1);

    const hostAcquired2 = await hostPool.acquire(
        { kind: "vault", relativePath: "media/host2.png" },
        { preferBlob: true }
    );
    assert.equal(hostAcquired2?.isBlob, true);
    trimLazyPluginRuntimes();
    assert.equal(hostPool.getStats().activeBlobUrls, 0);
    assert.equal(hostRevoked.length, 2);

    hostPool.dispose();
});

test("attachSandboxHostObservers coalesces host ResizeObserver resize bursts via requestAnimationFrame and cancels on cleanup", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    const wrapper = doc.createElement("div");
    container.appendChild(wrapper);

    /** @type {Array<(entries: any[]) => void>} */
    const observerCallbacks = [];
    let disconnected = false;
    /** @type {Map<number, () => void>} */
    const pendingRaf = new Map();
    let nextRafId = 1;
    const cancelledRafIds = [];
    const sentEvents = [];
    const hostCleanups = [];

    const fakeGlobal = {
        ResizeObserver: class MockResizeObserver {
            constructor(callback) {
                observerCallbacks.push(callback);
            }
            disconnect() {
                disconnected = true;
            }
            observe() {}
        },
        cancelAnimationFrame(id) {
            cancelledRafIds.push(id);
            pendingRaf.delete(id);
        },
        requestAnimationFrame(callback) {
            const id = nextRafId;
            nextRafId += 1;
            pendingRaf.set(id, callback);
            return id;
        },
    };

    attachSandboxHostObservers({
        container,
        documentObject: doc,
        globalObject: fakeGlobal,
        hostCleanups,
        plugin: { id: "ext-resize", origin: "external", permissions: [] },
        sendEvent: (eventName, payload) => {
            sentEvents.push({ eventName, payload });
            return true;
        },
        setLastSentTheme() {},
        surface: "window",
        wrapper,
    });

    assert.equal(observerCallbacks.length, 1);
    const notifyResize = observerCallbacks[0];
    notifyResize([{ contentRect: { height: 300, width: 400 } }]);
    notifyResize([{ contentRect: { height: 320, width: 450 } }]);
    notifyResize([{ contentRect: { height: 360, width: 520 } }]);

    assert.equal(sentEvents.length, 0, "resize burst must defer until animation frame flushes");
    assert.equal(pendingRaf.size, 1, "multiple resizes in one frame must schedule only one rAF");

    for (const [id, fn] of [...pendingRaf.entries()]) {
        pendingRaf.delete(id);
        fn();
    }
    assert.deepEqual(sentEvents, [{ eventName: "resize", payload: { height: 360, width: 520 } }]);

    // Pending resize rAF must be cancelled cleanly when hostCleanups execute.
    notifyResize([{ contentRect: { height: 420, width: 640 } }]);
    assert.equal(pendingRaf.size, 1);
    for (const cleanup of hostCleanups) {
        cleanup();
    }
    assert.equal(disconnected, true);
    assert.equal(cancelledRafIds.length, 1, "host cleanup must cancel pending resize rAF");
    assert.equal(sentEvents.length, 1, "cancelled resize frame must not dispatch resize event");
});

test("bridge diagnostics and optional host trace record iframe mountMs and slow RPC >= 50ms metadata-only", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    let nowMs = 1_000;
    const traceEvents = [];
    const scopedTraceCalls = [];
    const bridgeDiagnostics = createPluginBridgeDiagnosticsCollector({ now: () => nowMs });

    let capturedContext = null;
    const harness = createSandboxTestHarness({
        resolveModule: () => ({
            activate(context) {
                capturedContext = context;
                nowMs += 37;
                return { dispose() {} };
            },
        }),
        testContext: t,
    });

    const handle = mountSandboxedPluginIframe(container, {
        documentObject: doc,
        entrySource: "export function activate() {}",
        globalObject: harness.globalObject,
        logDiagnostic: (level, tag, eventName, fields) => {
            traceEvents.push({ eventName, fields, level, tag });
        },
        now: () => nowMs,
        onBridgeDiagnostic: bridgeDiagnostics,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-perf-trace", name: "Perf Trace", origin: "external", permissions: ["file:read"] },
        scopedLog: /** @type {any} */ ({
            batch: async () => ({ droppedCount: 0, recordedCount: 0 }),
            debug: async () => ({ recorded: true }),
            error: async () => ({ recorded: true }),
            event: async () => ({ recorded: true }),
            info: async () => ({ recorded: true }),
            trace: async (event, fields) => {
                scopedTraceCalls.push({ event, fields });
                return { recorded: true };
            },
            warn: async () => ({ recorded: true }),
            withContext: () => ({}),
        }),
        surface: "window",
        transport: /** @type {any} */ ({
            kind: "tauri",
            async getEntity(entityId) {
                if (entityId === "slow123456") {
                    nowMs += SLOW_RPC_THRESHOLD_MS + 25;
                    return { secretResultField: "DO_NOT_LEAK_RESULT" };
                }
                nowMs += 10;
                return { ok: true };
            },
        }),
        windowId: "win-perf-trace",
    });
    t.after(() => handle.dispose({ immediate: true }));
    assert.equal(await handle.ready, true);
    await waitForSandboxCondition(() => handle.isInitialized);

    // 1. Mount latency recorded in bridge_diagnostics and optional trace.
    const afterMountSnap = bridgeDiagnostics.getSnapshot();
    const mountEntry = afterMountSnap.entries.find(
        (entry) => entry.kind === "lifecycle" && entry.method === "frame_mounted"
    );
    assert.equal(mountEntry?.durationMs, 37, "frame_mounted lifecycle entry must record mountMs");
    const mountPluginSummary = /** @type {any} */ (
        afterMountSnap.plugins.find((entry) => entry.pluginId === "ext-perf-trace")
    );
    assert.equal(mountPluginSummary?.lastMountMs, 37);
    assert.equal(mountPluginSummary?.maxMountMs, 37);
    assert.equal(mountPluginSummary?.mountCount, 1);
    assert.equal(
        traceEvents.some(
            (entry) =>
                entry.level === "trace" &&
                entry.eventName === "plugin_sandbox.frame_mounted" &&
                entry.fields?.mountMs === 37
        ),
        true,
        "optional host logDiagnostic must emit frame_mounted trace with mountMs"
    );

    // 2. Fast RPC (10ms) does not trigger slow_rpc; slow RPC (75ms) increments slowRpcCount and emits trace without leaking args/results.
    await capturedContext.transport.getEntity("fast123456");
    await capturedContext.transport.getEntity("slow123456");

    const afterRpcSnap = bridgeDiagnostics.getSnapshot();
    const rpcPluginSummary = /** @type {any} */ (
        afterRpcSnap.plugins.find((entry) => entry.pluginId === "ext-perf-trace")
    );
    assert.equal(rpcPluginSummary?.slowRpcCount, 1, "only RPCs >= 50ms must increment slowRpcCount");
    assert.equal(rpcPluginSummary?.maxRpcDurationMs, 75);
    assert.equal(/** @type {any} */ (afterRpcSnap.totals).slowRpcCount, 1);

    const slowTraceEvents = traceEvents.filter(
        (entry) => entry.eventName === "plugin_bridge.slow_rpc"
    );
    assert.equal(slowTraceEvents.length, 1, "slow_rpc trace must fire only for >= 50ms calls");
    assert.equal(slowTraceEvents[0].fields?.durationMs, 75);
    assert.equal(slowTraceEvents[0].fields?.method, "transport.getEntity");

    const serializedDiagnostics = JSON.stringify({ afterRpcSnap, traceEvents });
    assert.equal(
        serializedDiagnostics.includes("slow123456"),
        false,
        "diagnostics and slow RPC trace must never retain RPC params/args"
    );
    assert.equal(
        serializedDiagnostics.includes("DO_NOT_LEAK_RESULT"),
        false,
        "diagnostics and slow RPC trace must never retain RPC results"
    );
    assert.equal(
        scopedTraceCalls.length,
        0,
        "scopedLog.trace must not be invoked when host logDiagnostic handles trace or trace is inactive"
    );
});

test("sandbox hover bridge enforces canAcceptSandboxHover visibility/focus/modal guards, surface checks, bounds validation, host coordinate translation, and rate limits", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    let docFocused = true;
    doc.hasFocus = () => docFocused;

    const tileWindow = doc.createElement("section");
    tileWindow.className = "tile-window";
    const windowContainer = doc.createElement("div");
    tileWindow.appendChild(windowContainer);
    doc.body.appendChild(tileWindow);

    const probeIframe = doc.createElement("iframe");
    windowContainer.appendChild(probeIframe);

    // 1. canAcceptSandboxHover succeeds without requiring activeElement === iframe.
    assert.equal(canAcceptSandboxHover(doc, probeIframe, () => false), true);
    assert.equal(canAcceptSandboxHover(doc, probeIframe, () => true), false);
    docFocused = false;
    assert.equal(canAcceptSandboxHover(doc, probeIframe, () => false), false);
    docFocused = true;
    tileWindow.classList.add("is-hidden-tile");
    assert.equal(canAcceptSandboxHover(doc, probeIframe, () => false), false);
    tileWindow.classList.remove("is-hidden-tile");
    tileWindow.inert = true;
    assert.equal(canAcceptSandboxHover(doc, probeIframe, () => false), false);
    tileWindow.inert = false;
    probeIframe.remove();

    // 2. Host bridge enforces surface, bounds, translation, rate limit, and hover-leave.
    const hoverEvents = [];
    let hoverLeaveCount = 0;
    const bridgeDiagnostics = createPluginBridgeDiagnosticsCollector();
    let nowMs = 10_000;
    const hostListeners = new Map();
    const fakeGlobal = {
        MessageChannel,
        addEventListener(type, fn) {
            if (!hostListeners.has(type)) {
                hostListeners.set(type, new Set());
            }
            hostListeners.get(type).add(fn);
        },
        dispatchEvent(ev) {
            for (const fn of [...(hostListeners.get(ev.type) ?? [])]) {
                fn(ev);
            }
        },
        removeEventListener(type, fn) {
            hostListeners.get(type)?.delete(fn);
        },
    };
    const mountWithPortCapture = (containerEl, surface, extra) => {
        /** @type {MessagePort | null} */
        let capturedPort = null;
        /** @type {HTMLIFrameElement | null} */
        let capturedIframe = null;
        const handle = mountSandboxedPluginIframe(containerEl, {
            documentObject: doc,
            entrySource: "export function activate() {}",
            globalObject: fakeGlobal,
            now: () => nowMs,
            onBridgeDiagnostic: bridgeDiagnostics,
            onIframeMounted({ iframe, nonce }) {
                capturedIframe = iframe;
                const fakeFrameWindow = {
                    postMessage(msg, _origin, transfers) {
                        if (msg?.type === "host:init" && transfers?.[0]) {
                            capturedPort = transfers[0];
                            capturedPort.start?.();
                            capturedPort.postMessage({
                                protocol: PLUGIN_BRIDGE_PROTOCOL,
                                type: "sandbox:mounted",
                            });
                        }
                    },
                };
                iframe.contentWindow = fakeFrameWindow;
                queueMicrotask(() => {
                    fakeGlobal.dispatchEvent({
                        data: { nonce, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:ready" },
                        origin: "null",
                        source: fakeFrameWindow,
                        type: "message",
                    });
                });
            },
            plugin: { id: "ext-hover-sec", origin: "external", permissions: [] },
            surface,
            transport: { kind: "tauri" },
            ...extra,
        });
        t.after(() => {
            try {
                capturedPort?.close?.();
            } catch {
                // Ignore closed port cleanup.
            }
            handle.dispose({ immediate: true });
        });
        return {
            getIframe: () => capturedIframe,
            getPort: () => capturedPort,
            handle,
        };
    };

    const winMount = mountWithPortCapture(windowContainer, "window", {
        initialHoverFocusEnabled: true,
        initialWindowFocused: false,
        onHoverFromSandbox: (detail) => hoverEvents.push(detail),
        onHoverLeaveFromSandbox: () => {
            hoverLeaveCount += 1;
        },
        windowId: "win-hover-sec",
    });
    assert.equal(await winMount.handle.ready, true);
    await settleSandboxMessages(10);
    const winIframe = winMount.getIframe();
    const winPort = winMount.getPort();
    assert.equal(winIframe !== null && winPort !== null, true);

    winIframe.getBoundingClientRect = () => ({
        bottom: 600,
        height: 500,
        left: 200,
        right: 600,
        top: 100,
        width: 400,
    });

    // Reject non-finite and out-of-bounds spoofed coordinates.
    for (const badPayload of [
        { clientX: Number.NaN, clientY: 50, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:hover" },
        { clientX: -10, clientY: 50, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:hover" },
        { clientX: 450, clientY: 50, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:hover" },
        { clientX: 50, clientY: 600, protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:hover" },
    ]) {
        winPort.postMessage(badPayload);
    }
    await settleSandboxMessages(10);
    assert.equal(hoverEvents.length, 0, "invalid and out-of-bounds sandbox:hover must be rejected");

    // Start a fresh 1-second rate-limit window so the 4 rejected probes above do not consume quota.
    nowMs += 2_000;

    // Valid in-bounds coordinates translate to host viewport space.
    winPort.postMessage({
        clientX: 40,
        clientY: 60,
        movementX: 5,
        movementY: 2,
        pointerId: 1,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "sandbox:hover",
    });
    await settleSandboxMessages(10);
    assert.equal(hoverEvents.length, 1);
    assert.equal(hoverEvents[0].clientX, 240);
    assert.equal(hoverEvents[0].clientY, 160);
    assert.equal(hoverEvents[0].translatedToHost, true);

    // Rate limit caps valid sandbox:hover bursts at 30/s.
    for (let i = 0; i < 40; i += 1) {
        winPort.postMessage({
            clientX: 10 + i,
            clientY: 20,
            protocol: PLUGIN_BRIDGE_PROTOCOL,
            type: "sandbox:hover",
        });
    }
    await settleSandboxMessages(15);
    assert.equal(hoverEvents.length, 30, "sandbox:hover must be rate-limited at 30 events per second");

    // Hidden window iframe rejects hover as not_interactive even after rate-limit window advances.
    nowMs += 2_000;
    tileWindow.classList.add("is-hidden-tile");
    winPort.postMessage({
        clientX: 25,
        clientY: 25,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "sandbox:hover",
    });
    await settleSandboxMessages(10);
    assert.equal(hoverEvents.length, 30, "hidden window tile must reject sandbox:hover");
    tileWindow.classList.remove("is-hidden-tile");

    // sandbox:hover-leave forwards to onHoverLeaveFromSandbox.
    winPort.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:hover-leave" });
    await settleSandboxMessages(10);
    assert.equal(hoverLeaveCount, 1);

    // Non-window surfaces must reject sandbox:hover and ignore sandbox:hover-leave.
    const topBarContainer = doc.createElement("div");
    doc.body.appendChild(topBarContainer);
    let topBarHoverCount = 0;
    let topBarLeaveCount = 0;
    const topBarMount = mountWithPortCapture(topBarContainer, "top_bar", {
        onHoverFromSandbox: () => {
            topBarHoverCount += 1;
        },
        onHoverLeaveFromSandbox: () => {
            topBarLeaveCount += 1;
        },
    });
    assert.equal(await topBarMount.handle.ready, true);
    await settleSandboxMessages(10);
    const topBarPort = topBarMount.getPort();
    assert.equal(topBarPort !== null, true);
    topBarPort.postMessage({
        clientX: 10,
        clientY: 10,
        protocol: PLUGIN_BRIDGE_PROTOCOL,
        type: "sandbox:hover",
    });
    topBarPort.postMessage({ protocol: PLUGIN_BRIDGE_PROTOCOL, type: "sandbox:hover-leave" });
    await settleSandboxMessages(10);
    assert.equal(topBarHoverCount, 0, "non-window surface must reject sandbox:hover");
    assert.equal(topBarLeaveCount, 0, "non-window surface must ignore sandbox:hover-leave");

    const denialCodes = bridgeDiagnostics
        .getSnapshot()
        .entries.filter((entry) => entry.kind === "denial")
        .map((entry) => `${entry.method}:${entry.reason}`);
    assert.equal(denialCodes.includes("sandbox:hover:invalid_coordinates"), true);
    assert.equal(denialCodes.includes("sandbox:hover:out_of_bounds"), true);
    assert.equal(denialCodes.includes("sandbox:hover:rate_limit_exceeded"), true);
    assert.equal(denialCodes.includes("sandbox:hover:not_interactive"), true);
    assert.equal(denialCodes.includes("sandbox:hover:unsupported_surface"), true);
});
