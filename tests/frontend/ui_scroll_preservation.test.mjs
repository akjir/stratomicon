// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Global scroll-preservation and preventScroll focus regression tests covering:
 * - `stratomicon-ui` `preserveScrollPosition` and `replaceChildrenSafe`
 * - `Settings -> Plugins` multi-render disablement, focus continuity, and policy-row stability
 * - `Settings -> File handling`, `Settings -> Context menu` radial editor, and `Manage vaults`
 * - Declarative `.nom` views and sandboxed external iframe `context.ui.dom` parity
 * - `app-docs` File Tree, Inspector panels, and Unlinked mentions lists
 */

import assert from "node:assert/strict";
import test from "node:test";

import { mountDeclarativeView } from "../../frontend/declarative/controller.js";
import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
import { queryShellElements } from "../../frontend/shell/dom.js";
import * as domHelpers from "../../frontend/stratomicon-ui/dom_helpers.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import { renderFileHandlingOverview } from "../../frontend/views/file_handling.js";
import { renderPluginsOverview } from "../../frontend/views/plugins.js";
import { createShellSettingsController } from "../../frontend/views/settings.js";
import {
    renderQuickSwitcherList,
    renderVaultSidebarList,
} from "../../frontend/views/vault_lists.js";
import { renderVaultFileTree } from "../../plugins/core/app-docs/ui/file_tree_view.js";
import {
    renderBacklinks,
    renderBlockOutline,
    renderEntityList,
    renderOutgoingLinks,
} from "../../plugins/core/app-docs/ui/inspector_views.js";
import {
    buildUnlinkedMentionsSectionDom,
    renderUnlinkedMentionsSection,
} from "../../plugins/core/app-docs/ui/unlinked_mentions_view.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
} from "./helpers/sandbox_bridge.mjs";

/**
 * Simulates WebKitGTK scroll clamping when `replaceChildren` empties a DOM subtree inside a
 * scrollable ancestor container, while recording whether `minHeight` was locked during removal.
 * @param {any} targetNode DOM container whose `replaceChildren` is trapped.
 * @param {any} scrollContainer Ancestor (or self) scroll element.
 * @returns {{ calls: number, lockedMinHeightCount: number, restore: () => void }}
 */
function installScrollClampTrap(targetNode, scrollContainer) {
    const originalReplaceChildren = targetNode.replaceChildren.bind(targetNode);
    const stats = {
        calls: 0,
        lockedMinHeightCount: 0,
        restore() {
            targetNode.replaceChildren = originalReplaceChildren;
        },
    };
    targetNode.replaceChildren = (...nodes) => {
        stats.calls += 1;
        let current = targetNode;
        let hasMinHeightLock = false;
        while (current !== null && current !== undefined && current !== scrollContainer) {
            if (typeof current.style?.minHeight === "string" && current.style.minHeight.length > 0) {
                hasMinHeightLock = true;
                break;
            }
            current = current.parentNode ?? null;
        }
        if (hasMinHeightLock) {
            stats.lockedMinHeightCount += 1;
        }
        if (scrollContainer && Number.isFinite(scrollContainer.scrollTop)) {
            scrollContainer.scrollTop = 0;
        }
        if (scrollContainer && Number.isFinite(scrollContainer.scrollLeft)) {
            scrollContainer.scrollLeft = 0;
        }
        return originalReplaceChildren(...nodes);
    };
    return stats;
}

/**
 * Intercepts `.focus(options)` on elements created by `doc` to assert `{ preventScroll: true }`
 * and simulate browser scroll-to-top jumps whenever `preventScroll` is omitted.
 * @param {any} doc Mock document.
 * @param {any} scrollContainer Scroll container affected by non-preventScroll focus calls.
 * @returns {{ focusCalls: Array<{ preventScroll: boolean, tagName: string }>, restore: () => void }}
 */
function installFocusScrollTrap(doc, scrollContainer) {
    const originalCreateElement = doc.createElement.bind(doc);
    /** @type {Array<{ preventScroll: boolean, tagName: string }>} */
    const focusCalls = [];

    const wrapFocus = (element) => {
        if (!element || typeof element.focus !== "function" || element._focusTrapWrapped) {
            return element;
        }
        element._focusTrapWrapped = true;
        const originalFocus = element.focus.bind(element);
        element.focus = (focusOptions) => {
            const preventScroll = Boolean(focusOptions?.preventScroll);
            focusCalls.push({
                preventScroll,
                tagName: String(element.tagName ?? ""),
            });
            if (!preventScroll && scrollContainer && Number.isFinite(scrollContainer.scrollTop)) {
                scrollContainer.scrollTop = 0;
            }
            return originalFocus(focusOptions);
        };
        return element;
    };

    doc.createElement = (tagName) => wrapFocus(originalCreateElement(tagName));
    return {
        focusCalls,
        restore() {
            doc.createElement = originalCreateElement;
        },
    };
}

/**
 * Assigns a fixed rendered height to a mock element so `getBoundingClientRect().height` is measurable.
 * @param {any} element Mock element.
 * @param {number} heightPx Simulated layout height in pixels.
 */
function setMockRectHeight(element, heightPx) {
    element.getBoundingClientRect = () => ({
        bottom: heightPx,
        height: heightPx,
        left: 0,
        right: 400,
        top: 0,
        width: 400,
    });
}

test("stratomicon-ui preserveScrollPosition and replaceChildrenSafe preserve ancestor scroll, lock/clear minHeight safely, and handle edge cases", () => {
    const preserveScrollPosition = /** @type {any} */ (domHelpers).preserveScrollPosition;
    const replaceChildrenSafe = /** @type {any} */ (domHelpers).replaceChildrenSafe;
    assert.equal(
        typeof preserveScrollPosition,
        "function",
        "dom_helpers must export preserveScrollPosition"
    );
    assert.equal(
        typeof /** @type {any} */ (STRATOMICON_UI.dom).preserveScrollPosition,
        "function",
        "STRATOMICON_UI.dom must expose preserveScrollPosition"
    );
    assert.equal(Object.isFrozen(STRATOMICON_UI.dom), true);

    const doc = createMockDocument();
    const scrollBox = doc.createElement("div");
    const listWrap = doc.createElement("div");
    scrollBox.appendChild(listWrap);
    doc.body.appendChild(scrollBox);
    setMockRectHeight(listWrap, 720);

    // 1. Scrolled ancestor: locks minHeight during mutation, restores scrollTop/scrollLeft, and clears minHeight.
    scrollBox.scrollTop = 310;
    scrollBox.scrollLeft = 45;
    listWrap.style.minHeight = "24px";
    let observedMinHeightDuringMutate = "";
    const returnValue = preserveScrollPosition(listWrap, () => {
        observedMinHeightDuringMutate = listWrap.style.minHeight;
        scrollBox.scrollTop = 0;
        scrollBox.scrollLeft = 0;
        return "ok";
    });
    assert.equal(returnValue, "ok");
    assert.equal(observedMinHeightDuringMutate, "720px");
    assert.equal(listWrap.style.minHeight, "24px", "prior inline minHeight must be restored");
    assert.equal(scrollBox.scrollTop, 310);
    assert.equal(scrollBox.scrollLeft, 45);

    // 2. Throw recovery: clears minHeight lock and restores scroll offsets even when mutate throws.
    listWrap.style.minHeight = "";
    scrollBox.scrollTop = 275;
    assert.throws(
        () =>
            preserveScrollPosition(listWrap, () => {
                assert.equal(listWrap.style.minHeight, "720px");
                scrollBox.scrollTop = 0;
                throw new Error("boom");
            }),
        /boom/
    );
    assert.equal(listWrap.style.minHeight, "", "minHeight must clear on throw");
    assert.equal(scrollBox.scrollTop, 275, "scrollTop must restore even when mutate throws");

    // 3. Unscrolled fast path: zero minHeight lock when scrollTop and scrollLeft are both 0.
    scrollBox.scrollTop = 0;
    scrollBox.scrollLeft = 0;
    let unscrolledMinHeight = "unset";
    preserveScrollPosition(listWrap, () => {
        unscrolledMinHeight = listWrap.style.minHeight;
    });
    assert.equal(unscrolledMinHeight, "", "unscrolled container must not write minHeight");

    // 4. Self-scrolling container: does not lock minHeight on itself, but restores scrollTop.
    setMockRectHeight(scrollBox, 400);
    scrollBox.scrollTop = 180;
    let selfMinHeightDuringMutate = "";
    preserveScrollPosition(scrollBox, () => {
        selfMinHeightDuringMutate = scrollBox.style.minHeight;
        scrollBox.scrollTop = 0;
    });
    assert.equal(
        selfMinHeightDuringMutate || "",
        "",
        "self-scrolling target must not lock its own minHeight"
    );
    assert.equal(scrollBox.scrollTop, 180);

    // 5. Nested preserveScrollPosition calls remain idempotent and preserve outer scroll/minHeight.
    scrollBox.scrollTop = 340;
    const innerChild = doc.createElement("div");
    listWrap.appendChild(innerChild);
    setMockRectHeight(innerChild, 500);
    preserveScrollPosition(listWrap, () => {
        preserveScrollPosition(innerChild, () => {
            scrollBox.scrollTop = 0;
        });
        assert.equal(scrollBox.scrollTop, 340);
        assert.equal(innerChild.style.minHeight, "");
    });
    assert.equal(scrollBox.scrollTop, 340);
    assert.equal(listWrap.style.minHeight, "");

    // 6. Cyclic parentNode and non-finite scroll values must terminate cleanly without throwing.
    const cyclicA = doc.createElement("div");
    const cyclicB = doc.createElement("div");
    cyclicA.parentNode = cyclicB;
    cyclicB.parentNode = cyclicA;
    cyclicA.scrollTop = Number.NaN;
    cyclicB.scrollTop = Number.POSITIVE_INFINITY;
    assert.doesNotThrow(() => preserveScrollPosition(cyclicA, () => {}));
    assert.doesNotThrow(() => preserveScrollPosition(null, () => {}));

    // 7. replaceChildrenSafe preserves scroll by default and allows opt-out via { preserveScroll: false }.
    scrollBox.scrollTop = 290;
    const clampTrap = installScrollClampTrap(listWrap, scrollBox);
    replaceChildrenSafe(doc, listWrap, [doc.createElement("span")]);
    assert.equal(clampTrap.calls, 1);
    assert.equal(clampTrap.lockedMinHeightCount, 1);
    assert.equal(scrollBox.scrollTop, 290, "replaceChildrenSafe must preserve ancestor scroll by default");

    replaceChildrenSafe(doc, listWrap, [doc.createElement("span")], { preserveScroll: false });
    assert.equal(clampTrap.calls, 2);
    assert.equal(scrollBox.scrollTop, 0, "preserveScroll: false must skip scroll restoration");
    clampTrap.restore();
});

test("Settings -> Plugins preserves .settings-body scrollTop and switch focus across multi-render plugin disablement", async (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const settingsBody = doc.querySelector(".settings-body");
    assert.equal(settingsBody !== null, true, "settings-body must exist");
    setMockRectHeight(elements.pluginsListContainer, 920);

    let mediaEnabled = true;
    let galleryEnabled = true;
    const buildPluginList = () => [
        {
            active: true,
            description: "Mandatory core documents workspace.",
            enabled: true,
            id: "app-docs",
            name: "Documents",
            origin: "core",
            required: true,
            status: "active",
            version: "0.51.0",
            wasmMode: "none",
        },
        {
            active: galleryEnabled && mediaEnabled,
            description: "Optional core vault media gallery.",
            enabled: galleryEnabled,
            id: "app-gallery",
            missingDependencies: mediaEnabled ? [] : ["app-media"],
            name: "Gallery",
            origin: "core",
            required: false,
            requires: ["app-media"],
            status: mediaEnabled && galleryEnabled ? "active" : "disabled_by_dependency",
            version: "0.19.0",
            wasmMode: "none",
        },
        {
            active: mediaEnabled,
            description: "Optional core image and video viewer.",
            enabled: mediaEnabled,
            id: "app-media",
            name: "Media",
            origin: "core",
            required: false,
            status: mediaEnabled ? "active" : "disabled",
            version: "0.31.0",
            wasmMode: "none",
        },
        {
            active: true,
            description: "Optional core tables block.",
            enabled: true,
            id: "app-table",
            name: "Tables",
            origin: "core",
            required: false,
            status: "active",
            version: "0.7.0",
            wasmMode: "none",
        },
    ];

    let disposeMediaSection = null;
    let disposeGallerySection = null;

    const controller = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: doc,
        elements,
        onNotify() {},
        async onPluginsChanged(nextPlugins) {
            // Simulate plugin teardown unregistering settings sections during disablement,
            // which triggers nested renderPlugins() calls, followed by external sync refresh.
            const mediaEntry = nextPlugins?.find((item) => item.id === "app-media");
            if (mediaEntry && !mediaEntry.enabled) {
                disposeMediaSection?.();
                disposeMediaSection = null;
                disposeGallerySection?.();
                disposeGallerySection = null;
            }
            controller.setPlugins(nextPlugins ?? []);
        },
        onThemeChange() {},
        async onWindowFrameChange() {},
    });
    t.after(() => controller.dispose());

    controller.setTransport(
        /** @type {any} */ ({
            async listPlugins() {
                return buildPluginList();
            },
            async setPluginEnabled(pluginId, enabled) {
                if (pluginId === "app-media") {
                    mediaEnabled = Boolean(enabled);
                } else if (pluginId === "app-gallery") {
                    galleryEnabled = Boolean(enabled);
                }
                return buildPluginList().find((item) => item.id === pluginId);
            },
        })
    );

    disposeMediaSection = controller.registerPluginSection(
        "app-media",
        { id: "media", mount() {}, title: "Media" },
        { isCore: true }
    );
    disposeGallerySection = controller.registerPluginSection(
        "app-gallery",
        { id: "gallery", mount() {}, title: "Gallery" },
        { isCore: true }
    );
    controller.setPlugins(buildPluginList());
    controller.openSettings("plugins");
    await flushMicrotasks();

    const rowList = elements.pluginsListContainer.querySelector(".plugins-row-list");
    const policyList = elements.pluginsListContainer.querySelector(".plugins-policy-list");
    assert.equal(rowList !== null && policyList !== null, true);
    const initialFirstPolicyRow = policyList.children[0] ?? null;

    // Scroll down in .settings-body and install WebKitGTK scroll clamp + focus scroll traps.
    settingsBody.scrollTop = 340;
    const rowClampTrap = installScrollClampTrap(rowList, settingsBody);
    const policyClampTrap = installScrollClampTrap(policyList, settingsBody);
    const focusTrap = installFocusScrollTrap(doc, settingsBody);

    const mediaToggle = elements.pluginsListContainer.querySelector(
        '[data-action="toggle-plugin-enabled"][data-plugin-id="app-media"]'
    );
    assert.equal(mediaToggle !== null, true, "Media toggle switch must exist");
    mediaToggle.focus({ preventScroll: true });
    mediaToggle.click();
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(
        settingsBody.scrollTop,
        340,
        "disabling Media must preserve .settings-body.scrollTop across all cascading re-renders"
    );
    assert.equal(
        elements.pluginsListContainer.style.minHeight,
        "",
        "temporary minHeight lock must clear after render"
    );
    assert.equal(
        policyClampTrap.calls,
        0,
        "toggling a plugin row must not unnecessarily rebuild unchanged policyList DOM"
    );
    assert.equal(
        policyList.children[0] === initialFirstPolicyRow,
        true,
        "unchanged policyList row DOM must stay intact"
    );
    assert.equal(rowClampTrap.calls >= 1, true, "rowList replacement must have exercised scroll trap");

    const updatedMediaToggle = elements.pluginsListContainer.querySelector(
        '[data-action="toggle-plugin-enabled"][data-plugin-id="app-media"]'
    );
    assert.equal(updatedMediaToggle !== null, true);
    assert.equal(
        doc.activeElement === updatedMediaToggle,
        true,
        "focus must remain on the toggled plugin switch after re-render"
    );
    assert.equal(
        focusTrap.focusCalls.every((entry) => entry.preventScroll === true),
        true,
        "all focus restorations during Plugins re-render must pass preventScroll: true"
    );

    // Focus fallback when Options gear button disappears after disabling a plugin.
    const fallbackContainer = doc.createElement("div");
    const fallbackScroll = doc.createElement("div");
    fallbackScroll.appendChild(fallbackContainer);
    doc.body.appendChild(fallbackScroll);
    setMockRectHeight(fallbackContainer, 640);
    const activeTabs = new Map([["app-media", "media"]]);
    renderPluginsOverview(fallbackContainer, [buildPluginList()[2]], {
        globalWasmEnabled: true,
        onOpenPluginSettings() {},
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
        onTogglePluginEnabled() {},
        pluginSettingsTabIds: activeTabs,
    });
    // Render active version first so gear icon exists.
    mediaEnabled = true;
    renderPluginsOverview(fallbackContainer, [buildPluginList()[2]], {
        globalWasmEnabled: true,
        onOpenPluginSettings() {},
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
        onTogglePluginEnabled() {},
        pluginSettingsTabIds: activeTabs,
    });
    const optionsBtn = fallbackContainer.querySelector('[data-action="open-plugin-options"]');
    assert.equal(optionsBtn !== null, true);
    fallbackScroll.scrollTop = 215;
    optionsBtn.focus({ preventScroll: true });
    const fallbackRowList = fallbackContainer.querySelector(".plugins-row-list");
    const fallbackTrap = installScrollClampTrap(fallbackRowList, fallbackScroll);

    mediaEnabled = false;
    renderPluginsOverview(fallbackContainer, [buildPluginList()[2]], {
        globalWasmEnabled: true,
        onOpenPluginSettings() {},
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
        onTogglePluginEnabled() {},
        pluginSettingsTabIds: new Map(),
    });
    assert.equal(fallbackScroll.scrollTop, 215, "disappearing gear button must still preserve scrollTop");
    const cardDisclosure = fallbackContainer.querySelector(
        '.plugin-row-card[data-plugin-id="app-media"] [data-action="toggle-plugin-details"]'
    );
    assert.equal(
        doc.activeElement === cardDisclosure,
        true,
        "focus must fall back to the same plugin card disclosure button when options icon disappears"
    );

    fallbackTrap.restore();
    rowClampTrap.restore();
    policyClampTrap.restore();
    focusTrap.restore();
});

test("Settings -> File handling preserves scrollTop and select focus with preventScroll across handler updates", () => {
    const doc = createMockDocument();
    const scrollBody = doc.createElement("div");
    const container = doc.createElement("div");
    scrollBody.appendChild(container);
    doc.body.appendChild(scrollBody);
    setMockRectHeight(container, 760);

    const entries = [
        { availablePlugins: [], effectiveHandler: "none", extension: ".pdf" },
        { availablePlugins: [], effectiveHandler: "external", extension: ".zip" },
    ];
    renderFileHandlingOverview(container, entries, {});

    const rowList = container.querySelector(".file-handling-row-list");
    assert.equal(rowList !== null, true);
    scrollBody.scrollTop = 260;
    const clampTrap = installScrollClampTrap(rowList, scrollBody);
    const focusTrap = installFocusScrollTrap(doc, scrollBody);

    const zipSelect = container.querySelector(
        '[data-action="select-file-handler"][data-extension=".zip"]'
    );
    assert.equal(zipSelect !== null, true);
    zipSelect.focus({ preventScroll: true });

    renderFileHandlingOverview(
        container,
        [
            entries[0],
            { availablePlugins: [], effectiveHandler: "none", extension: ".zip" },
        ],
        {}
    );

    assert.equal(scrollBody.scrollTop, 260, "File handling re-render must preserve scrollTop");
    const updatedZipSelect = container.querySelector(
        '[data-action="select-file-handler"][data-extension=".zip"]'
    );
    assert.equal(
        doc.activeElement === updatedZipSelect,
        true,
        "File handling re-render must keep focus on the active extension select"
    );
    assert.equal(
        focusTrap.focusCalls.every((entry) => entry.preventScroll === true),
        true,
        "File handling focus restoration must pass preventScroll: true"
    );
    clampTrap.restore();
    focusTrap.restore();
});

test("Settings -> Context menu radial editor preserves .settings-body scrollTop and uses preventScroll on focus restore", (t) => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const settingsBody = doc.querySelector(".settings-body");
    assert.equal(settingsBody !== null, true);

    const controller = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: doc,
        elements,
        getAvailableActions: () => [
            {
                category: "Shell",
                contexts: ["global"],
                danger: false,
                icon: "settings",
                id: "shell:open-settings",
                isBuiltIn: true,
                pluginId: null,
                shortLabel: "Settings",
                shortcut: null,
                title: "Open settings",
            },
        ],
        getCustomContextMenus: () => ({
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
                    ],
                },
            },
            version: 1,
        }),
        onNotify() {},
        async onPluginsChanged() {},
        onThemeChange() {},
        async onWindowFrameChange() {},
    });
    t.after(() => controller.dispose());

    controller.openSettings("context_menu");
    const root = elements.settingsRadialMenuEditorRoot;
    const workspace = root.querySelector(".radial-editor-workspace");
    assert.equal(workspace !== null, true);
    setMockRectHeight(workspace, 480);

    settingsBody.scrollTop = 210;
    const clampTrap = installScrollClampTrap(workspace, settingsBody);
    const focusTrap = installFocusScrollTrap(doc, settingsBody);

    const labelInput = root.querySelector('[data-testid="radial-editor-label-input"]');
    assert.equal(labelInput !== null, true);
    labelInput.focus({ preventScroll: true });
    labelInput.value = "Updated label";
    labelInput.dispatchEvent({ type: "change" });

    assert.equal(
        settingsBody.scrollTop,
        210,
        "radial editor re-render must preserve .settings-body.scrollTop"
    );
    assert.equal(
        focusTrap.focusCalls.every((entry) => entry.preventScroll === true),
        true,
        "radial editor restoreFocusedEditorControl must pass preventScroll: true"
    );
    clampTrap.restore();
    focusTrap.restore();
});

test("Manage vaults sidebar and quick switcher lists preserve scrollTop across re-renders", () => {
    const doc = createMockDocument();
    const sidebar = doc.createElement("aside");
    const listElement = doc.createElement("div");
    sidebar.appendChild(listElement);
    doc.body.appendChild(sidebar);
    setMockRectHeight(listElement, 540);

    const vaults = [
        { id: "v1", name: "Alpha", parentPath: "/vaults", path: "/vaults/alpha" },
        { id: "v2", name: "Beta", parentPath: "/vaults", path: "/vaults/beta" },
    ];
    const handlers = { onManage() {}, onOpenMenu() {}, onSelect() {} };

    renderVaultSidebarList(
        doc,
        listElement,
        { activeVaultId: "v1", activeVaultPath: "/vaults/alpha", vaults },
        handlers
    );
    sidebar.scrollTop = 180;
    const sidebarTrap = installScrollClampTrap(listElement, sidebar);
    renderVaultSidebarList(
        doc,
        listElement,
        { activeVaultId: "v2", activeVaultPath: "/vaults/beta", vaults },
        handlers
    );
    assert.equal(sidebar.scrollTop, 180, "Manage vaults sidebar must preserve scrollTop");
    sidebarTrap.restore();

    const popover = doc.createElement("div");
    doc.body.appendChild(popover);
    renderQuickSwitcherList(
        doc,
        popover,
        { activeVaultId: "v1", activeVaultPath: "/vaults/alpha", vaults },
        handlers
    );
    popover.scrollTop = 95;
    const popoverTrap = installScrollClampTrap(popover, popover);
    renderQuickSwitcherList(
        doc,
        popover,
        { activeVaultId: "v2", activeVaultPath: "/vaults/beta", vaults },
        handlers
    );
    assert.equal(popover.scrollTop, 95, "Quick vault switcher popover must preserve scrollTop");
    popoverTrap.restore();
});

test("Declarative views preserve scrollTop across reactive reloads via replaceChildrenSafe", async (t) => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    let eventHandler = null;
    let queryCount = 0;
    const viewSpec = {
        actions: [],
        columns: [{ field: "title", label: "Title", renderer: "text", sortable: true }],
        description: "Scroll test list",
        id: "tasks-list",
        pluginId: "task-tracker",
        query: { entityType: "task-tracker::task", limit: 50 },
        title: "Tasks",
        viewType: "list",
    };

    const handle = mountDeclarativeView(container, viewSpec, {
        documentObject: doc,
        onEvent(topic, listener) {
            if (topic === "core:entity:updated") {
                eventHandler = listener;
            }
            return () => {};
        },
        refreshDebounceMs: 0,
        transport: /** @type {any} */ ({
            async queryVault() {
                queryCount += 1;
                return {
                    hasMore: false,
                    indexStatus: "ready",
                    items: [
                        {
                            directive: "task-tracker::task",
                            fields: { title: `Task A (${queryCount})` },
                            id: "1111111111",
                            kind: "entity",
                            relativePath: "tasks/a.nom",
                            titlePlain: `Task A (${queryCount})`,
                        },
                    ],
                    nextCursor: null,
                    totalCount: 1,
                };
            },
        }),
    });
    t.after(() => handle.dispose());
    await flushMicrotasks();
    await flushMicrotasks();

    const root = container.querySelector(".dview-root");
    const bodyHost = container.querySelector(".dview-body-host");
    assert.equal(root !== null && bodyHost !== null, true);
    setMockRectHeight(bodyHost, 640);
    root.scrollTop = 240;
    const clampTrap = installScrollClampTrap(bodyHost, root);

    assert.equal(typeof eventHandler, "function");
    eventHandler({ payload: { entityType: "task-tracker::task" }, type: "entity_updated" });
    await flushMicrotasks();
    await flushMicrotasks();

    assert.equal(queryCount >= 2, true, "reactive update must trigger re-query");
    assert.equal(root.scrollTop, 240, "declarative view reload must preserve .dview-root scrollTop");
    clampTrap.restore();
});

test("Sandboxed external iframe context.ui.dom exposes frozen preserveScrollPosition and options-forwarding replaceChildrenSafe", async (t) => {
    const doc = createMockDocument();
    const hostContainer = doc.createElement("div");
    doc.body.appendChild(hostContainer);
    let capturedContext = null;

    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "scroll-parity-plugin": {
                activate(ctx) {
                    capturedContext = ctx;
                    return { dispose() {} };
                },
            },
        },
        testContext: t,
    });

    const mount = mountSandboxedPluginIframe(hostContainer, {
        documentObject: doc,
        entrySource: "mock-scroll-parity",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: /** @type {any} */ ({
            id: "scroll-parity-plugin",
            name: "Scroll Parity Plugin",
            origin: "external",
            permissions: [],
        }),
        shellApi: /** @type {any} */ ({
            getTheme: () => "dark",
        }),
        transport: /** @type {any} */ ({ kind: "tauri" }),
    });
    t.after(() => mount.dispose());
    await settleSandboxMessages();

    assert.equal(capturedContext !== null, true);
    const uiDom = capturedContext.ui.dom;
    assert.equal(Object.isFrozen(uiDom), true);
    assert.equal(
        typeof uiDom.preserveScrollPosition,
        "function",
        "sandbox context.ui.dom must expose preserveScrollPosition"
    );

    const frameDoc = harness.frames[0].frameDocument;
    const scrollBox = frameDoc.createElement("div");
    const content = frameDoc.createElement("div");
    scrollBox.appendChild(content);
    frameDoc.body.appendChild(scrollBox);
    setMockRectHeight(content, 500);
    scrollBox.scrollTop = 175;
    const trap = installScrollClampTrap(content, scrollBox);

    uiDom.replaceChildrenSafe(content, [frameDoc.createElement("span")]);
    assert.equal(scrollBox.scrollTop, 175, "sandbox replaceChildrenSafe must preserve scroll by default");

    uiDom.replaceChildrenSafe(content, [frameDoc.createElement("span")], { preserveScroll: false });
    assert.equal(scrollBox.scrollTop, 0, "sandbox replaceChildrenSafe must forward { preserveScroll: false }");

    scrollBox.scrollTop = 205;
    uiDom.preserveScrollPosition(content, () => {
        scrollBox.scrollTop = 0;
    });
    assert.equal(scrollBox.scrollTop, 205, "sandbox preserveScrollPosition must restore scrollTop");

    trap.restore();
    await mount.disposeAsync({ immediate: true });
});

test("app-docs file tree, inspector panels, and unlinked mentions preserve scrollTop on rebuild", () => {
    const doc = createMockDocument();

    // 1. Vault file tree (.file-tree-scroll).
    const treeScroll = doc.createElement("div");
    treeScroll.className = "file-tree-scroll";
    const treeContainer = doc.createElement("div");
    treeScroll.appendChild(treeContainer);
    doc.body.appendChild(treeScroll);
    setMockRectHeight(treeContainer, 820);

    const tree = {
        files: [
            { directive: "document", id: "1111111111", relativePath: "a.nom", titlePlain: "Alpha" },
            { directive: "document", id: "2222222222", relativePath: "b.nom", titlePlain: "Beta" },
        ],
        folders: [
            {
                files: [
                    { directive: "document", id: "3333333333", relativePath: "notes/c.nom", titlePlain: "Gamma" },
                ],
                folders: [],
                name: "notes",
                path: "notes",
            },
        ],
    };
    const treeCallbacks = { onSelectEntity() {}, onToggleFolder() {} };
    renderVaultFileTree(
        treeContainer,
        tree,
        { activeEntityId: "1111111111", collapsedFolders: new Set() },
        treeCallbacks
    );
    treeScroll.scrollTop = 280;
    const treeTrap = installScrollClampTrap(treeContainer, treeScroll);
    renderVaultFileTree(
        treeContainer,
        tree,
        { activeEntityId: "1111111111", collapsedFolders: new Set(["notes"]) },
        treeCallbacks
    );
    assert.equal(treeScroll.scrollTop, 280, "file tree folder toggle rebuild must preserve scrollTop");
    treeTrap.restore();

    // 2. Inspector panels (backlinks, outgoing links, outline, search results).
    const inspectorScroll = doc.createElement("div");
    inspectorScroll.className = "right-view-scroll";
    const listHost = doc.createElement("div");
    inspectorScroll.appendChild(listHost);
    doc.body.appendChild(inspectorScroll);
    setMockRectHeight(listHost, 600);

    const inspectorTrap = installScrollClampTrap(listHost, inspectorScroll);
    inspectorScroll.scrollTop = 190;
    renderBacklinks(
        listHost,
        [
            {
                sourceBlockPath: "blk1",
                sourceEntityId: "1111111111",
                sourceField: "content",
                sourceRelativePath: "a.nom",
                sourceTitlePlain: "Alpha",
            },
        ],
        () => {}
    );
    assert.equal(inspectorScroll.scrollTop, 190, "renderBacklinks must preserve scrollTop");

    inspectorScroll.scrollTop = 195;
    renderOutgoingLinks(
        listHost,
        [
            {
                sourceBlockPath: "blk1",
                sourceField: "content",
                targetBlockPath: null,
                targetEntityId: "2222222222",
                targetRelativePath: "b.nom",
                targetTitlePlain: "Beta",
            },
        ],
        () => {}
    );
    assert.equal(inspectorScroll.scrollTop, 195, "renderOutgoingLinks must preserve scrollTop");

    inspectorScroll.scrollTop = 200;
    renderBlockOutline(
        listHost,
        [
            {
                attributes: [],
                children: [{ arguments: [{ kind: "quoted", value: "Intro" }], kind: "field", name: "text" }],
                directive: "heading",
                id: "h1",
                modified: null,
            },
        ],
        "h1",
        () => {}
    );
    assert.equal(inspectorScroll.scrollTop, 200, "renderBlockOutline must preserve scrollTop");

    inspectorScroll.scrollTop = 205;
    renderEntityList(
        listHost,
        [{ directive: "document", id: "1111111111", relativePath: "a.nom", titlePlain: "Alpha" }],
        "1111111111",
        () => {}
    );
    assert.equal(inspectorScroll.scrollTop, 205, "renderEntityList must preserve scrollTop");
    inspectorTrap.restore();

    // 3. Unlinked mentions list.
    const mentionsScroll = doc.createElement("div");
    mentionsScroll.className = "right-view-scroll";
    const mentionsDom = buildUnlinkedMentionsSectionDom(doc, () => doc.createElement("span"));
    mentionsScroll.appendChild(mentionsDom.sectionNode);
    doc.body.appendChild(mentionsScroll);
    setMockRectHeight(mentionsDom.listNode, 440);
    mentionsScroll.scrollTop = 150;
    const mentionsTrap = installScrollClampTrap(mentionsDom.listNode, mentionsScroll);

    renderUnlinkedMentionsSection(
        doc,
        mentionsDom,
        {
            expanded: true,
            filterText: "",
            hasActiveDetail: true,
            items: [
                {
                    blockId: "blk1",
                    fieldName: "content",
                    key: "1111111111:blk1:content:0",
                    matchedText: "Alpha",
                    snippetAfter: " world",
                    snippetBefore: "Hello ",
                    snippetMatch: "Alpha",
                    sourceEntityId: "1111111111",
                    sourceRelativePath: "a.nom",
                    sourceTitlePlain: "Alpha",
                },
            ],
            linkingEntityIds: new Set(),
            loading: false,
            maxDisplayCount: 50,
            truncated: false,
        },
        { onLinkMentions() {}, onNavigateMention() {} }
    );
    assert.equal(mentionsScroll.scrollTop, 150, "renderUnlinkedMentionsSection must preserve scrollTop");
    mentionsTrap.restore();
});
