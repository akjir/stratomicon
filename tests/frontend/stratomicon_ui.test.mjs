// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit tests for Stratomicon's built-in `frontend/stratomicon-ui/` package:
 * frozen API surface, STRAT-UI CSS invariants, safe DOM helpers, theme/token helpers,
 * composable components, domain-agnostic split workspace, selection engine, pointer drag,
 * overlay service, and keyboard shortcut manager.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
    createBadge,
    createBanner,
    createButton,
    createCard,
    createEmptyState,
    createField,
    createFramedCard,
    createIconButton,
    createInput,
    createListRow,
    createSection,
    createSelect,
    createSurface,
    createTextarea,
    createToggle,
    createToolbar,
} from "../../frontend/stratomicon-ui/components.js";
import {
    SVG_NAMESPACE,
    appendChildren,
    clampNumber,
    composeClasses,
    createElement,
    createKbdBadge,
    createSvgIcon,
    isEditableTarget,
    readBoundingRect,
    replaceChildrenSafe,
} from "../../frontend/stratomicon-ui/dom_helpers.js";
import {
    STRATOMICON_UI,
    STRATOMICON_UI_VERSION,
    createStratomiconUiApi,
} from "../../frontend/stratomicon-ui/index.js";
import { createOverlayService } from "../../frontend/stratomicon-ui/overlay_service.js";
import { createPointerDragController } from "../../frontend/stratomicon-ui/pointer_drag.js";
import {
    clearSelection,
    computeNormalizedRect,
    createSelectionState,
    getSelectedIds,
    moveCursor,
    reconcileSelection,
    selectAll,
    selectByMarqueeRect,
    selectRange,
    selectSingle,
    toggleItem,
} from "../../frontend/stratomicon-ui/selection_engine.js";
import {
    buildShortcutSections,
    createShortcutManager,
    formatShortcutKey,
} from "../../frontend/stratomicon-ui/shortcut_manager.js";
import {
    activateTab,
    buildShellTabsPayload,
    canGoBack,
    canGoForward,
    closeOtherTabs,
    closeSplit,
    closeTab,
    createSplitWorkspace,
    getActiveTab,
    getHistoryState,
    getOppositePaneId,
    getPane,
    goBack,
    goForward,
    hydrateSplitWorkspace,
    moveTab,
    navigateTab,
    openSplit,
    openTab,
    serializeSplitWorkspace,
    setHistoryState,
} from "../../frontend/stratomicon-ui/split_workspace.js";
import {
    UI_TOKENS,
    UI_Z_INDEX,
    createStyleScope,
    getActiveTheme,
    readThemeSnapshot,
    readToken,
    tokenVar,
} from "../../frontend/stratomicon-ui/theme_helpers.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";
import {
    EXPECTED_SHELL_STYLESHEETS,
    extractLinkedShellStylesheets,
} from "./helpers/shell_styles.mjs";

const INDEX_HTML_URL = new URL("../../frontend/index.html", import.meta.url);
const STRATOMICON_UI_CSS_URL = new URL(
    "../../frontend/stratomicon-ui/stratomicon-ui.css",
    import.meta.url
);

test("STRATOMICON_UI exports a deeply frozen 8-namespace API and stratomicon-ui.css obeys STRAT-UI-* invariants", () => {
    assert.equal(STRATOMICON_UI_VERSION, "1.0.0");
    assert.equal(STRATOMICON_UI.version, "1.0.0");
    assert.equal(Object.isFrozen(STRATOMICON_UI), true);
    for (const key of [
        "components",
        "dom",
        "overlays",
        "pointerDrag",
        "selection",
        "shortcuts",
        "splitWorkspace",
        "theme",
    ]) {
        assert.equal(
            Object.isFrozen(STRATOMICON_UI[key]),
            true,
            `STRATOMICON_UI.${key} must be frozen against cross-plugin tampering`
        );
    }
    assert.equal(STRATOMICON_UI.components.createButton, createButton);
    assert.equal(STRATOMICON_UI.components.createFramedCard, createFramedCard);
    assert.equal(STRATOMICON_UI.dom.SVG_NAMESPACE, SVG_NAMESPACE);
    assert.equal(STRATOMICON_UI.dom.createElement, createElement);
    assert.equal(STRATOMICON_UI.overlays.createOverlayService, createOverlayService);
    assert.equal(STRATOMICON_UI.pointerDrag.createPointerDragController, createPointerDragController);
    assert.equal(STRATOMICON_UI.selection.createSelectionState, createSelectionState);
    assert.equal(STRATOMICON_UI.shortcuts.createShortcutManager, createShortcutManager);
    assert.equal(STRATOMICON_UI.shortcuts.buildShortcutSections, buildShortcutSections);
    assert.equal(STRATOMICON_UI.splitWorkspace.createSplitWorkspace, createSplitWorkspace);
    assert.equal(STRATOMICON_UI.theme.UI_TOKENS, UI_TOKENS);
    assert.equal(STRATOMICON_UI.theme.createStyleScope, createStyleScope);

    const freshApi = createStratomiconUiApi();
    assert.equal(Object.isFrozen(freshApi), true);
    assert.equal(freshApi.version, STRATOMICON_UI_VERSION);

    const html = readFileSync(INDEX_HTML_URL, "utf8");
    const linkedShellSheets = extractLinkedShellStylesheets(html);
    assert.deepEqual(
        linkedShellSheets,
        [...EXPECTED_SHELL_STYLESHEETS],
        "index.html must load ordered frontend/styles/*.css sheets"
    );
    const lastShellHref = linkedShellSheets[linkedShellSheets.length - 1];
    const lastShellIndex = html.indexOf(`<link rel="stylesheet" href="${lastShellHref}">`);
    const uiCssIndex = html.indexOf(
        '<link rel="stylesheet" href="stratomicon-ui/stratomicon-ui.css">'
    );
    assert.ok(lastShellIndex >= 0, "index.html must load shell stylesheets");
    assert.ok(
        uiCssIndex > lastShellIndex,
        "index.html must load stratomicon-ui.css after frontend/styles/*.css"
    );

    const uiCss = readFileSync(STRATOMICON_UI_CSS_URL, "utf8");
    for (const selector of [
        ".skit-icon",
        ".skit-surface-workspace",
        ".skit-btn",
        ".skit-btn-primary",
        ".skit-btn-solid",
        ".skit-btn-danger",
        ".skit-btn-danger-solid",
        ".skit-btn-ghost",
        ".skit-icon-btn",
        ".skit-input",
        ".skit-select",
        ".skit-textarea",
        ".skit-field",
        ".skit-toggle",
        ".skit-badge",
        ".skit-chip",
        ".skit-banner",
        ".skit-card",
        ".skit-framed",
        ".skit-framed-embedded",
        ".skit-framed-inner",
        ".skit-toolbar",
        ".skit-section",
        ".skit-list-row",
        ".skit-empty-state",
        ".skit-popover",
        ".skit-modal-backdrop",
        ".skit-dialog",
        ".skit-choice-dialog",
        ".skit-shortcuts-section",
        ".skit-kbd",
        ".skit-drag-ghost",
        ".skit-drag-ghost-copy",
        ".skit-drop-target",
        ".skit-dragging-source",
        "body.skit-is-dragging",
        "@media (prefers-reduced-motion: reduce)",
    ]) {
        assert.ok(uiCss.includes(selector), `stratomicon-ui.css must define ${selector}`);
    }

    // STRAT-UI-005 / STRAT-UI-009 / STRAT-UI-012 / STRAT-UI-013 conformance checks:
    assert.equal(uiCss.includes("!important"), false, "stratomicon-ui.css must avoid !important");
    assert.equal(
        /#[0-9a-fA-F]{3,8}\b/.test(uiCss),
        false,
        "stratomicon-ui.css must not hardcode hex colors"
    );
    assert.equal(
        /\bhsl[a]?\s*\(/i.test(uiCss),
        false,
        "stratomicon-ui.css must not hardcode hsl() colors"
    );
    const rgbMatches = uiCss.match(/\brgb[a]?\s*\([^)]*\)/gi) ?? [];
    for (const match of rgbMatches) {
        assert.equal(
            match,
            "rgba(0, 0, 0, 0.56)",
            `only modal scrim rgba(0, 0, 0, 0.56) is allowed in stratomicon-ui.css (found ${match})`
        );
    }
    const zIndexMatches = [...uiCss.matchAll(/z-index:\s*(\d+)/g)].map((m) => Number(m[1]));
    assert.ok(zIndexMatches.length >= 3, "overlays and drag ghost must declare z-index");
    for (const z of zIndexMatches) {
        assert.ok(
            z <= 1200,
            `stratomicon-ui.css z-index ${z} must stay within STRAT-UI-009 Tier 2 (<= 1200)`
        );
    }
    assert.ok(uiCss.includes("stroke-width: 1.8;"), ".skit-icon must match STRAT-UI-012 1.8 stroke");
    assert.ok(uiCss.includes("max-width: 400px;"), ".skit-dialog-sm must match STRAT-UI-013 400px");
    assert.ok(uiCss.includes("max-width: 560px;"), ".skit-dialog-md must match STRAT-UI-013 560px");
    assert.ok(uiCss.includes("max-width: 760px;"), ".skit-dialog-lg must match STRAT-UI-013 760px");
});

test("dom_helpers hardens attributes, trims keys, blocks style/URLs/handlers, builds SVG icons, and safely mounts children", () => {
    const doc = createMockDocument();

    assert.equal(
        composeClasses("skit-btn", ["skit-btn-primary", false, null, "  my-plugin-btn  skit-btn "]),
        "skit-btn skit-btn-primary my-plugin-btn"
    );

    const plainDiv = createElement(doc, "div", null);
    assert.equal(plainDiv.tagName, "DIV");

    const inheritedProto = { "data-inherited": "should-not-copy" };
    const attrs = Object.assign(Object.create(inheritedProto), {
        "  OnClick ": "alert(1)",
        "  data-trimmed  ": "clean",
        "bad name": "reject-space",
        action: "https://evil.example",
        "data-safe": "ok",
        formaction: "javascript:alert(1)",
        href: "javascript:alert(1)",
        nonString: 123,
        onerror: "alert(2)",
        ping: "https://evil.example",
        poster: "https://evil.example/a.png",
        src: "https://evil.example/x.js",
        srcdoc: "<script>alert(1)</script>",
        style: "background: url(https://evil.example)",
        "xlink:href": "javascript:alert(1)",
    });
    Object.defineProperty(attrs, "__proto__", { enumerable: true, value: "polluted" });
    Object.defineProperty(attrs, "constructor", { enumerable: true, value: "polluted" });
    Object.defineProperty(attrs, "prototype", { enumerable: true, value: "polluted" });

    const hardened = createElement(doc, "input", {
        attrs,
        className: ["skit-input", "custom-field"],
        disabled: true,
        hidden: true,
        placeholder: "Filter",
        title: "Search",
        type: "text",
        value: "initial",
    });
    assert.equal(hardened.className, "skit-input custom-field");
    assert.equal(hardened.value, "initial");
    assert.equal(hardened.disabled, true);
    assert.equal(hardened.hidden, true);
    assert.equal(hardened.getAttribute("data-safe"), "ok");
    assert.equal(hardened.getAttribute("data-trimmed"), "clean");
    assert.equal(hardened.getAttribute("bad name"), null);
    assert.equal(hardened.getAttribute("data-inherited"), null);
    assert.equal(hardened.getAttribute("OnClick"), null);
    assert.equal(hardened.getAttribute("onerror"), null);
    assert.equal(hardened.getAttribute("href"), null);
    assert.equal(hardened.getAttribute("src"), null);
    assert.equal(hardened.getAttribute("srcdoc"), null);
    assert.equal(hardened.getAttribute("style"), null);
    assert.equal(hardened.getAttribute("ping"), null);
    assert.equal(hardened.getAttribute("poster"), null);
    assert.equal(hardened.getAttribute("action"), null);
    assert.equal(hardened.getAttribute("formaction"), null);
    assert.equal(hardened.getAttribute("xlink:href"), null);
    assert.equal(hardened.getAttribute("__proto__"), null);
    assert.equal(hardened.getAttribute("constructor"), null);
    assert.equal(hardened.getAttribute("prototype"), null);
    assert.equal(hardened.getAttribute("nonString"), null);

    const container = createElement(doc, "div", {
        children: ["<b>inert</b>", createElement(doc, "span", { textContent: "child" }), null, false],
    });
    assert.equal(container.childNodes.length, 2);
    assert.equal(container.textContent, "<b>inert</b>child");
    appendChildren(doc, container, ["!", createElement(doc, "em", { textContent: "end" })]);
    assert.equal(container.childNodes.length, 4);
    replaceChildrenSafe(doc, container, "only-text");
    assert.equal(container.childNodes.length, 1);
    assert.equal(container.textContent, "only-text");

    const svg = createSvgIcon(
        doc,
        [
            ["script", { type: "text/javascript" }],
            ["foreignObject", { width: "10" }],
            ["use", { "xlink:href": "#evil" }],
            ["circle", { cx: "12", cy: "12", onload: "alert(1)", r: "6", style: "fill:red" }],
            ["path", { d: "M0 0L10 10" }],
        ],
        { className: "custom-svg", size: "xs" }
    );
    assert.equal(svg.tagName, "SVG");
    assert.equal(svg.children.length, 2);
    assert.equal(svg.getAttribute("class"), "skit-icon skit-icon-xs custom-svg");
    assert.equal(svg.children[0].getAttribute("onload"), null);
    assert.equal(svg.children[0].getAttribute("style"), null);

    const kbd = createKbdBadge(doc, "Ctrl");
    assert.equal(kbd.tagName, "KBD");
    assert.equal(kbd.className, "skit-kbd");

    assert.equal(clampNumber(Number.NaN, 5, 10), 5);
    assert.equal(clampNumber(5, 20, 10), 20);
    assert.equal(clampNumber(7, 5, 10), 7);

    const editableParent = doc.createElement("div");
    editableParent.isContentEditable = true;
    const textChild = doc.createTextNode("hello");
    editableParent.appendChild(textChild);
    assert.equal(isEditableTarget(textChild), true);
    assert.equal(isEditableTarget(doc.createElement("input")), true);
    assert.equal(isEditableTarget(doc.createElement("button")), false);
    assert.equal(isEditableTarget(null), false);

    assert.equal(readBoundingRect(null), null);
    assert.deepEqual(
        readBoundingRect({
            getBoundingClientRect: () => ({ bottom: 30, left: 10, right: 50, top: 10 }),
        }),
        { bottom: 30, height: 20, left: 10, right: 50, top: 10, width: 40 }
    );
});

test("theme_helpers exposes frozen tokens, validates plugin style scopes, and reads live theme snapshots", () => {
    assert.equal(Object.isFrozen(UI_TOKENS), true);
    assert.equal(Object.isFrozen(UI_Z_INDEX), true);
    assert.equal(UI_TOKENS.accent, "--accent");
    assert.equal(UI_TOKENS.workspaceBg, "--workspace-bg");
    assert.equal(UI_Z_INDEX.extensionOverlay, 1200);

    const scope = createStyleScope("board-view");
    assert.equal(Object.isFrozen(scope), true);
    assert.equal(scope.prefix, "board-view");
    assert.equal(scope.className("card", "active", "card", "bad class!"), "board-view-card board-view-active");
    assert.equal(scope.varName("lane-width"), "--board-view-lane-width");

    const doc = createMockDocument();
    const card = createCard(doc, { className: scope.className("lane") });
    scope.extend(card, "selected");
    assert.equal(card.classList.contains("skit-card"), true);
    assert.equal(card.classList.contains("board-view-lane"), true);
    assert.equal(card.classList.contains("board-view-selected"), true);

    assert.throws(() => createStyleScope("Bad Prefix!"), RangeError);
    assert.throws(() => createStyleScope("1numeric"), RangeError);
    assert.throws(() => scope.varName("bad var"), RangeError);

    assert.equal(getActiveTheme(doc), "dark");
    doc.documentElement.setAttribute("data-theme", "light");
    assert.equal(getActiveTheme(doc), "light");

    const mockGlobal = {
        getComputedStyle() {
            return {
                getPropertyValue(name) {
                    if (name === "--accent") {
                        return "  #2260c4 ";
                    }
                    if (name === "--workspace-bg") {
                        return "#ffffff";
                    }
                    return "";
                },
            };
        },
    };
    assert.equal(readToken(doc, "accent", mockGlobal), "#2260c4");
    assert.equal(readToken(doc, "--workspace-bg", mockGlobal), "#ffffff");
    assert.equal(readToken(doc, "--evil-unlisted", mockGlobal), "");

    const snapshot = readThemeSnapshot(doc, mockGlobal);
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.tokens), true);
    assert.equal(snapshot.theme, "light");
    assert.equal(snapshot.tokens.accent, "#2260c4");
    assert.equal(snapshot.tokens.workspaceBg, "#ffffff");

    assert.equal(tokenVar("surfaceAlt"), "var(--surface-alt)");
    assert.equal(tokenVar("--border"), "var(--border)");
    assert.throws(() => tokenVar("--not-a-token"), RangeError);
});

test("components builds customizable STRAT-UI widgets safely with AbortSignal teardown and Archetype 5 framed cards", () => {
    const doc = createMockDocument();
    const scope = createStyleScope("demo-plugin");
    const abortController = new AbortController();

    const surface = createSurface(doc, {
        className: scope.className("root"),
        plane: "workspace",
    });
    assert.equal(surface.classList.contains("skit-surface"), true);
    assert.equal(surface.classList.contains("skit-surface-workspace"), true);
    assert.equal(surface.classList.contains("demo-plugin-root"), true);

    let clicks = 0;
    const icon = createSvgIcon(doc, [["path", { d: "M12 5v14" }]]);
    const button = createButton(doc, {
        className: scope.className("cta"),
        icon,
        label: "<script>Create</script>",
        onClick: () => {
            clicks += 1;
        },
        pressed: true,
        signal: abortController.signal,
        size: "xs",
        variant: "primary",
    });
    assert.equal(button.classList.contains("skit-btn"), true);
    assert.equal(button.classList.contains("skit-btn-primary"), true);
    assert.equal(button.classList.contains("skit-btn-xs"), true);
    assert.equal(button.classList.contains("demo-plugin-cta"), true);
    assert.equal(button.getAttribute("aria-pressed"), "true");
    assert.equal(button.textContent, "<script>Create</script>");
    button.click();
    assert.equal(clicks, 1);

    let iconClicks = 0;
    const iconButton = createIconButton(doc, {
        activeTab: true,
        ariaLabel: "Toggle view",
        icon: createSvgIcon(doc, [["circle", { cx: "12", cy: "12", r: "5" }]]),
        onClick: () => {
            iconClicks += 1;
        },
        pressed: true,
        signal: abortController.signal,
        size: "sm",
    });
    assert.equal(iconButton.classList.contains("skit-icon-btn-sm"), true);
    assert.equal(iconButton.classList.contains("skit-icon-btn-tab"), true);
    assert.equal(iconButton.getAttribute("aria-label"), "Toggle view");
    iconButton.click();
    assert.equal(iconClicks, 1);

    const badge = createBadge(doc, { label: "42", mono: true, tabular: true, tone: "accent" });
    assert.equal(badge.classList.contains("skit-chip"), true);
    assert.equal(badge.classList.contains("skit-badge-accent"), true);
    assert.equal(badge.classList.contains("skit-tabular"), true);

    const banner = createBanner(doc, {
        actions: [button],
        message: "Sync paused",
        title: "Notice",
        tone: "warn",
    });
    assert.equal(banner.classList.contains("skit-banner-warn"), true);
    assert.equal(banner.getAttribute("role"), "status");

    let inputObserved = "";
    const input = createInput(doc, {
        ariaLabel: "Filter",
        mono: true,
        onInput: (value) => {
            inputObserved = value;
        },
        placeholder: "Type here",
        signal: abortController.signal,
        type: /** @type {any} */ ("file"),
    });
    assert.equal(input.type, "text", "disallowed input type must fall back to text");
    input.value = "alpha";
    input.dispatchEvent({ type: "input" });
    assert.equal(inputObserved, "alpha");

    const field = createField(doc, {
        control: input,
        hint: "Press Enter to filter.",
        label: "Query",
    });
    field.setError("Invalid syntax");
    assert.equal(field.errorNode.hidden, false);
    assert.equal(field.errorNode.textContent, "Invalid syntax");
    assert.equal(input.classList.contains("skit-input-invalid"), true);
    field.setError(null);
    assert.equal(field.errorNode.hidden, true);
    assert.equal(input.classList.contains("skit-input-invalid"), false);

    let selectedValue = "";
    const select = createSelect(doc, {
        ariaLabel: "Sort order",
        onChange: (value) => {
            selectedValue = value;
        },
        options: [
            { label: "Name", value: "name" },
            { label: "Modified", value: "mtime" },
        ],
        signal: abortController.signal,
        value: "name",
    });
    assert.equal(select.children.length, 2);
    select.value = "mtime";
    select.dispatchEvent({ type: "change" });
    assert.equal(selectedValue, "mtime");

    const textarea = createTextarea(doc, {
        ltrCode: true,
        mono: true,
        rows: 5,
        value: "graph TD",
    });
    assert.equal(textarea.classList.contains("skit-code-ltr"), true);
    assert.equal(textarea.getAttribute("rows"), "5");

    const toggleEvents = [];
    const toggle = createToggle(doc, {
        checked: false,
        description: "Keep preview synced",
        label: "Live preview",
        onChange: (next) => toggleEvents.push(next),
        signal: abortController.signal,
    });
    assert.equal(toggle.isChecked(), false);
    assert.equal(toggle.button.getAttribute("role"), "switch");
    toggle.button.click();
    assert.equal(toggle.isChecked(), true);
    assert.equal(toggle.button.getAttribute("aria-checked"), "true");
    assert.deepEqual(toggleEvents, [true]);

    const framed = createFramedCard(doc, {
        actions: [iconButton],
        body: "Body text",
        chip: "mermaid",
        embeddedInBlockCard: true,
        footer: "Caption",
    });
    assert.equal(framed.root.classList.contains("skit-framed-embedded"), true);
    assert.equal(framed.chipNode.textContent, "mermaid");
    assert.equal(framed.footerNode.hidden, false);
    framed.setChip("");
    assert.equal(framed.chipNode.hidden, true);
    framed.setFooter(null);
    assert.equal(framed.footerNode.hidden, true);

    const standaloneFramed = createFramedCard(doc, { chip: "json" });
    assert.equal(standaloneFramed.root.classList.contains("skit-framed"), true);

    const row = createListRow(doc, {
        cursor: true,
        leading: badge,
        selected: true,
        subtitle: "Updated today",
        title: "Board item",
    });
    assert.equal(row.getAttribute("data-selected"), "true");
    assert.equal(row.getAttribute("data-cursor"), "true");

    const toolbar = createToolbar(doc, {
        center: [input],
        left: [button],
        right: [select],
    });
    assert.equal(toolbar.getAttribute("role"), "toolbar");
    assert.equal(toolbar.children.length, 3);

    const section = createSection(doc, {
        children: [toggle.root, row],
        description: "Configure behavior.",
        title: "General",
    });
    assert.equal(section.bodyNode.children.length, 2);

    const empty = createEmptyState(doc, {
        actions: [button],
        description: "Create an item to start.",
        icon: createSvgIcon(doc, [["rect", { height: "12", width: "12", x: "6", y: "6" }]]),
        title: "Nothing here yet",
    });
    assert.ok(empty.querySelector(".skit-empty-title"));

    abortController.abort();
    button.click();
    iconButton.click();
    toggle.button.click();
    assert.equal(clicks, 1, "AbortSignal must detach component click listeners");
    assert.equal(iconClicks, 1);
    assert.deepEqual(toggleEvents, [true]);
});

test("split_workspace is domain-agnostic with custom plugin state, history states, mapTab, closeOtherTabs, and bounds", () => {
    const navReasons = [];
    const workspace = createSplitWorkspace(
        { data: { lane: "backlog" }, icon: "outline", key: "board:main", kind: "board", title: "Main board" },
        {
            cloneTabState: (state) => ({ ...state, filters: [.../** @type {string[]} */ (state.filters)] }),
            createTabState: () => ({ dirty: false, filters: ["open"] }),
            defaultTitle: "Untitled board",
            maxHistoryEntries: 5,
            maxTabsPerPane: 3,
            onNavigateTab: (tab, _loc, reason) => {
                navReasons.push(reason);
                tab.state.filters = ["open"];
            },
            tabIdPrefix: "board-tab",
        }
    );

    assert.equal(workspace.split, false);
    assert.equal(workspace.focusedPaneId, "left");
    assert.equal(getOppositePaneId("left"), "right");
    const initialTab = getActiveTab(workspace, "left");
    assert.equal(initialTab?.id, "board-tab-1");
    assert.equal(initialTab?.location.kind, "board");
    assert.equal(initialTab?.location.key, "board:main");
    assert.deepEqual(initialTab?.location.data, { lane: "backlog" });
    assert.deepEqual(initialTab?.state, { dirty: false, filters: ["open"] });
    assert.equal("expandedDirs" in initialTab, false, "split_workspace must not leak file-manager fields");
    assert.equal("searchQuery" in initialTab, false);
    assert.equal("viewMode" in initialTab, false);

    initialTab.state.filters = ["urgent"];
    setHistoryState(workspace, "left", { scrollTop: 120 });
    navigateTab(workspace, "left", { key: "board:sprint", kind: "board", title: "Sprint" });
    assert.deepEqual(initialTab.state.filters, ["open"]);
    assert.deepEqual(navReasons, ["navigate"]);
    setHistoryState(workspace, "left", { scrollTop: 480 });

    assert.equal(canGoBack(initialTab), true);
    assert.equal(goBack(workspace, "left"), true);
    assert.deepEqual(getHistoryState(workspace, "left"), { scrollTop: 120 });
    assert.equal(canGoForward(initialTab), true);
    assert.equal(goForward(workspace, "left"), true);
    assert.deepEqual(getHistoryState(workspace, "left"), { scrollTop: 480 });
    assert.deepEqual(navReasons, ["navigate", "back", "forward"]);

    for (let i = 1; i <= 10; i += 1) {
        navigateTab(workspace, "left", {
            icon: "outline",
            key: `board:step-${i}`,
            kind: "board",
            title: `Step ${i}`,
        });
    }
    assert.equal(initialTab.history.length, 5, "custom maxHistoryEntries must cap history");

    const tabTwo = openTab(workspace, "left", { key: "board:two", kind: "board", title: "Two" });
    const tabThree = openTab(workspace, "left", { key: "board:three", kind: "board", title: "Three" });
    tabThree.state.dirty = true;
    const reused = openTab(workspace, "left", { key: "board:four", kind: "board", title: "Four" });
    assert.equal(reused.id, tabThree.id, "maxTabsPerPane=3 must reuse last tab");
    assert.equal(reused.state.dirty, false);

    const dropOutcome = moveTab(workspace, {
        sourcePaneId: "left",
        tabId: tabTwo.id,
        targetIndex: 0,
        targetPaneId: "right",
    });
    assert.deepEqual(dropOutcome, { moved: true, splitChanged: true });
    assert.equal(workspace.split, true);

    const payload = buildShellTabsPayload(workspace, {
        mapTab: (tab) => ({
            closable: tab.id !== initialTab.id,
            dirty: Boolean(tab.state.dirty),
            id: "tampered-id",
        }),
        onActivate() {},
        onClose() {},
        onNewTab() {},
    });
    assert.equal(payload.panes.left.tabs[0].id, initialTab.id, "mapTab must not override tab id");
    assert.equal(payload.panes.left.tabs[0].closable, false);
    assert.equal(payload.panes.left.tabs[0].icon, "outline");
    assert.equal(payload.panes.right?.tabs.length, 1);

    assert.equal(closeOtherTabs(workspace, "left", initialTab.id), true);
    assert.equal(getPane(workspace, "left")?.tabs.length, 1);

    const closeLeftLast = closeTab(workspace, "left", initialTab.id);
    assert.deepEqual(closeLeftLast, { closed: true, splitChanged: true });
    assert.equal(workspace.split, false);
    assert.equal(getActiveTab(workspace, "left")?.id, tabTwo.id);

    openSplit(workspace, { key: "board:right", title: "Right" });
    assert.equal(getActiveTab(workspace, "right")?.location.kind, "default");
    assert.equal(activateTab(workspace, "left", tabTwo.id), true);
    assert.equal(closeSplit(workspace), true);
    assert.equal(workspace.split, false);

    // Dragging sole unsplit tab to right clones its state independently.
    const soloTab = getActiveTab(workspace, "left");
    soloTab.state.filters = ["pinned"];
    const soloSplit = moveTab(workspace, {
        sourcePaneId: "left",
        tabId: soloTab.id,
        targetIndex: 0,
        targetPaneId: "right",
    });
    assert.deepEqual(soloSplit, { moved: true, splitChanged: true });
    const rightCloned = getActiveTab(workspace, "right");
    assert.deepEqual(rightCloned.state.filters, ["pinned"]);
    rightCloned.state.filters.push("extra");
    assert.deepEqual(soloTab.state.filters, ["pinned"], "cloneTabState must isolate cloned state");

    // serializeSplitWorkspace + hydrateSplitWorkspace round-trip, pruning, and split collapse.
    const serialized = serializeSplitWorkspace(workspace);
    assert.equal(serialized.version, 1);
    assert.equal(serialized.split, true);
    const hydrated = hydrateSplitWorkspace(
        serialized,
        { key: "board:main", kind: "board", title: "Main board" },
        {
            cloneTabState: (state) => ({ ...state, filters: [.../** @type {string[]} */ (state.filters)] }),
            tabIdPrefix: "board-tab",
        }
    );
    assert.ok(hydrated);
    assert.equal(hydrated.split, true);
    assert.equal(hydrated.focusedPaneId, "right");
    assert.deepEqual(getActiveTab(hydrated, "left")?.state.filters, ["pinned"]);
    assert.deepEqual(getActiveTab(hydrated, "right")?.state.filters, ["pinned", "extra"]);

    // Pruning all right-pane locations collapses split cleanly; pruning all tabs returns null.
    const collapsed = hydrateSplitWorkspace(
        serialized,
        { key: "board:main", kind: "board", title: "Main board" },
        {
            reconcileLocation: (location) =>
                location.key === "board:two" ? location : null,
        }
    );
    assert.ok(collapsed);
    assert.equal(collapsed.split, true);

    const singlePane = hydrateSplitWorkspace(
        {
            ...serialized,
            panes: {
                left: serialized.panes.left,
                right: {
                    activeTabIndex: 0,
                    tabs: [
                        {
                            history: [{ key: "board:gone", kind: "board", title: "Gone" }],
                            historyIndex: 0,
                            location: { key: "board:gone", kind: "board", title: "Gone" },
                            state: {},
                        },
                    ],
                },
            },
        },
        { key: "board:main", kind: "board", title: "Main board" },
        {
            reconcileLocation: (location) =>
                location.key === "board:gone" ? null : location,
        }
    );
    assert.ok(singlePane);
    assert.equal(singlePane.split, false);
    assert.equal(singlePane.focusedPaneId, "left");

    assert.equal(
        hydrateSplitWorkspace(
            serialized,
            { key: "board:main", kind: "board", title: "Main board" },
            { reconcileLocation: () => null }
        ),
        null
    );
    assert.equal(
        hydrateSplitWorkspace({ version: 99 }, { key: "board:main", title: "Main" }),
        null
    );

    // Pruning the active history entry keeps tab.location === tab.history[tab.historyIndex],
    // and serializeLocationData / serializeTabState / hydrateTabState hooks round-trip cleanly.
    const serializedWithHooks = serializeSplitWorkspace(workspace, {
        serializeLocationData: (data) => ({ ...data, serialized: true }),
        serializeTabState: (state) => ({
            ...state,
            filters: [.../** @type {string[]} */ (state.filters ?? [])],
            serializedTag: "v1",
        }),
    });
    assert.equal(serializedWithHooks.panes.left.tabs[0].location.data.serialized, true);
    assert.equal(serializedWithHooks.panes.left.tabs[0].state.serializedTag, "v1");

    const mismatchedSnapshot = {
        focusedPaneId: "left",
        panes: {
            left: {
                activeTabIndex: 0,
                tabs: [
                    {
                        history: [
                            { key: "board:first", kind: "board", title: "First" },
                            { key: "board:removed", kind: "board", title: "Removed" },
                            { key: "board:future", kind: "board", title: "Future" },
                        ],
                        historyIndex: 1,
                        location: { key: "board:current", kind: "board", title: "Current" },
                        state: { filters: ["active"] },
                    },
                ],
            },
            right: { activeTabIndex: 0, tabs: [] },
        },
        split: false,
        version: 1,
    };
    const reconciledHistory = hydrateSplitWorkspace(
        mismatchedSnapshot,
        { key: "board:main", kind: "board", title: "Main board" },
        {
            hydrateTabState: (rawState) => ({
                filters: [.../** @type {string[]} */ (rawState.filters ?? [])],
                hydrated: true,
            }),
            reconcileLocation: (location) =>
                location.key === "board:removed" ? null : location,
        }
    );
    assert.ok(reconciledHistory);
    const hydratedTab = getActiveTab(reconciledHistory, "left");
    assert.ok(hydratedTab);
    assert.equal(hydratedTab.location.key, "board:current");
    assert.equal(
        hydratedTab.history[hydratedTab.historyIndex].key,
        hydratedTab.location.key,
        "hydrated tab historyIndex must always point to tab.location"
    );
    assert.deepEqual(
        hydratedTab.history.map((entry) => entry.key),
        ["board:first", "board:current", "board:future"]
    );
    assert.equal(hydratedTab.historyIndex, 1);
    assert.equal(hydratedTab.state.hydrated, true);
});

test("selection_engine supports single, range, toggle, ordered getSelectedIds, cursor move, and marquee hit-test", () => {
    const visible = ["a", "b", "c", "d", "e"];
    const selection = createSelectionState();

    selectSingle(selection, "b");
    selectRange(selection, visible, "d", false);
    assert.deepEqual(getSelectedIds(selection, visible), ["b", "c", "d"]);

    toggleItem(selection, "c");
    assert.deepEqual(getSelectedIds(selection, ["d", "b"]), ["d", "b"]);
    assert.deepEqual(getSelectedIds(selection), ["b", "d"]);

    moveCursor(selection, visible, 1, { extend: false, preserveSelection: true });
    assert.equal(selection.cursorId, "d");
    moveCursor(selection, visible, 1, { extend: true });
    assert.equal(selection.cursorId, "e");
    assert.ok(selection.selectedIds.has("e"));

    selectAll(selection, visible);
    assert.equal(selection.selectedIds.size, 5);
    reconcileSelection(selection, ["a", "c"]);
    assert.deepEqual(getSelectedIds(selection, visible), ["a", "c"]);

    clearSelection(selection);
    const marquee = computeNormalizedRect(10, 10, 120, 75);
    selectByMarqueeRect(
        selection,
        [
            { id: "a", rect: { bottom: 30, left: 0, right: 100, top: 0 } },
            { id: "b", rect: { bottom: 70, left: 0, right: 100, top: 40 } },
            { id: "c", rect: { bottom: 130, left: 0, right: 100, top: 90 } },
        ],
        marquee,
        false
    );
    assert.deepEqual([...selection.selectedIds], ["a", "b"]);
    assert.equal(moveCursor(selection, visible, Number.NaN), "b");
});

test("pointer_drag supports reorder-only default mode, opt-in copy mode, defensive snapshots, horizontal+vertical scroll, and pointerId-scoped cancel", () => {
    const doc = createMockDocument();
    const dropZone = doc.createElement("div");
    const scrollContainer = doc.createElement("div");
    scrollContainer.scrollHeight = 500;
    scrollContainer.clientHeight = 200;
    scrollContainer.scrollTop = 100;
    scrollContainer.scrollWidth = 600;
    scrollContainer.clientWidth = 200;
    scrollContainer.scrollLeft = 100;
    scrollContainer.setBoundingRect({ bottom: 200, height: 200, left: 0, right: 200, top: 0, width: 200 });
    doc.body.append(dropZone, scrollContainer);

    // 1. Default mode (enableCopyMode: false): Control never toggles copy mode and mode badge stays hidden without target label.
    const reorderDrops = [];
    const reorderController = createPointerDragController({
        documentObject: doc,
        globalObject: {
            addEventListener: doc.addEventListener.bind(doc),
            removeEventListener: doc.removeEventListener.bind(doc),
        },
        onDrop(payload) {
            reorderDrops.push(payload);
        },
        resolveDropTarget(pointerX, pointerY, snapshot) {
            // Mutate snapshot.items to verify defensive copy isolation.
            /** @type {string[]} */ (snapshot.items).push("injected");
            return {
                element: dropZone,
                scrollContainer,
                target: { x: pointerX, y: pointerY, zone: snapshot.sourceZone },
            };
        },
    });

    const sourceEl = doc.createElement("div");
    reorderController.beginDrag(
        { button: 0, clientX: 50, clientY: 50, ctrlKey: true, currentTarget: sourceEl, pointerId: 1 },
        { items: ["card-1"], label: "Card 1", sourceElement: sourceEl, sourceZone: "lane-todo" }
    );
    doc.dispatchEvent({ clientX: 190, clientY: 190, ctrlKey: true, pointerId: 1, type: "pointermove" });
    assert.equal(reorderController.isDragging(), true);
    const reorderGhost = doc.body.querySelector(".skit-drag-ghost");
    assert.equal(reorderGhost.classList.contains("skit-drag-ghost-copy"), false);
    assert.equal(reorderGhost.querySelector(".skit-drag-ghost-mode").hidden, true);
    assert.ok(scrollContainer.scrollTop > 100, "vertical edge auto-scroll must advance");
    assert.ok(scrollContainer.scrollLeft > 100, "horizontal edge auto-scroll must advance");

    // Unrelated pointercancel must not abort active pointerId=1 drag.
    doc.dispatchEvent({ pointerId: 99, type: "pointercancel" });
    assert.equal(reorderController.isDragging(), true);

    doc.dispatchEvent({ clientX: 190, clientY: 190, ctrlKey: true, pointerId: 1, type: "pointerup" });
    assert.equal(reorderDrops.length, 1);
    assert.equal(reorderDrops[0].mode, "move");
    assert.equal(reorderDrops[0].sourceZone, "lane-todo");
    assert.deepEqual(reorderDrops[0].items, ["card-1"]);
    reorderController.dispose();

    // 2. Opt-in enableCopyMode: true with custom labels and .skit-drag-ghost-copy styling.
    const copyDrops = [];
    const copyController = createPointerDragController({
        documentObject: doc,
        enableCopyMode: true,
        globalObject: {
            addEventListener: doc.addEventListener.bind(doc),
            removeEventListener: doc.removeEventListener.bind(doc),
        },
        modeLabels: { copy: "Duplicate", move: "Relocate" },
        onDrop(payload) {
            copyDrops.push(payload);
        },
        resolveDropTarget() {
            return { element: dropZone, target: "archive" };
        },
    });
    copyController.beginDrag(
        { button: 0, clientX: 10, clientY: 10, ctrlKey: false, currentTarget: sourceEl, pointerId: 2 },
        { items: ["a.txt", "b.txt"], sourceElement: sourceEl, sourceZone: "left" }
    );
    doc.dispatchEvent({ clientX: 40, clientY: 40, ctrlKey: false, pointerId: 2, type: "pointermove" });
    const copyGhost = doc.body.querySelector(".skit-drag-ghost");
    const badge = copyGhost.querySelector(".skit-drag-ghost-mode");
    assert.equal(badge.hidden, false);
    assert.equal(badge.textContent, "Relocate");
    doc.dispatchEvent({ key: "Control", repeat: false, type: "keydown" });
    assert.equal(badge.textContent, "Duplicate");
    assert.equal(copyGhost.classList.contains("skit-drag-ghost-copy"), true);
    doc.dispatchEvent({ clientX: 40, clientY: 40, ctrlKey: true, pointerId: 2, type: "pointerup" });
    assert.equal(copyDrops.length, 1);
    assert.equal(copyDrops[0].mode, "copy");
    assert.deepEqual(copyDrops[0].items, ["a.txt", "b.txt"]);
    copyController.dispose();
});

test("overlay_service works without shell, uses actionId/defaultFocus/note, aligns bottom popover default, and guards widths", async () => {
    const doc = createMockDocument();
    // shell omitted intentionally (matches .nom handler and file-handler Web Components).
    const overlay = createOverlayService({
        documentObject: doc,
        globalObject: { innerHeight: 800, innerWidth: 1200 },
    });

    const choicePromise = overlay.choose({
        applyToAllLabel: "Apply to remaining 2 items",
        choices: [
            { id: "replace", label: "Replace", variant: "default" },
            { id: "skip", label: "Skip", variant: "default" },
            { defaultFocus: true, id: "rename", label: "Keep both", variant: "primary" },
        ],
        lead: "Item already exists.",
        message: "Choose how to continue.",
        title: "Resolve conflict",
        width: /** @type {any} */ ("invalid-width"),
    });
    assert.equal(overlay.isModalOpen(), true);
    assert.ok(
        doc.body.querySelector(".skit-dialog-md"),
        "invalid dialog width must normalize to md"
    );
    const keepBothBtn = doc.body.querySelector('[data-skit-choice="rename"]');
    const replaceBtn = doc.body.querySelector('[data-skit-choice="replace"]');
    const applyAllCheckbox = doc.body.querySelector("[data-skit-choice-apply-all]");
    assert.equal(doc.activeElement, keepBothBtn);
    applyAllCheckbox.checked = true;
    replaceBtn.click();
    assert.deepEqual(await choicePromise, { actionId: "replace", applyToAll: true });
    assert.equal(overlay.isModalOpen(), false);

    // Popover defaults to "bottom" placement (below anchor) matching shell_overlays.js.
    const anchor = doc.createElement("button");
    anchor.setBoundingRect({ bottom: 100, height: 30, left: 40, right: 120, top: 70, width: 80 });
    doc.body.appendChild(anchor);
    const popoverHandle = overlay.showPopover({
        anchor,
        ariaLabel: "Options",
        mount(container) {
            container.appendChild(doc.createElement("span"));
        },
    });
    const popoverNode = doc.body.querySelector(".skit-popover");
    assert.ok(popoverNode);
    assert.equal(popoverNode.style.top, "106px", "default popover placement must be bottom (+6px gap)");
    popoverHandle.close();

    // Missing or invalid popover spec must return safe no-op handle.
    overlay.showPopover(/** @type {any} */ (null)).close();
    assert.equal(overlay.isPopoverOpen(), false);

    // Prompt validation toggles .skit-input-invalid.
    const promptPromise = overlay.prompt({
        defaultValue: "bad/name",
        title: "Rename",
        validate: (value) => (value.includes("/") ? "No slashes allowed." : null),
    });
    const promptInput = doc.body.querySelector("[data-skit-prompt-input]");
    doc.body.querySelector("[data-skit-dialog-confirm]").click();
    assert.equal(promptInput.classList.contains("skit-input-invalid"), true);
    promptInput.value = "clean-name";
    doc.body.querySelector("[data-skit-dialog-confirm]").click();
    assert.equal(await promptPromise, "clean-name");

    // Shortcuts modal with optional note.
    const shortcutsHandle = overlay.showShortcutsModal("Keyboard shortcuts", [
        {
            items: [{ description: "Copy", keys: ["Ctrl", "+", "C"], note: "selection" }],
            title: "Editing",
        },
    ]);
    assert.equal(doc.body.querySelector(".skit-shortcuts-note")?.textContent, "selection");
    shortcutsHandle.close();

    overlay.dispose();
    assert.equal(await overlay.confirm({ title: "Disposed" }), false);
});

test("shortcut_manager matches layout-shifted punctuation with modifiers and builds sections for showShortcutsModal", () => {
    const doc = createMockDocument();
    const triggered = [];

    const manager = createShortcutManager({
        bindings: [
            {
                action: () => triggered.push("zoom_in"),
                combo: "Ctrl++",
                description: "Zoom in",
                section: "View",
            },
            {
                action: () => triggered.push("alt_plus"),
                combo: "Alt+plus",
                description: "Increase column",
                section: "View",
            },
            {
                action: () => triggered.push("toggle_comment"),
                combo: "Ctrl+/",
                description: "Toggle comment",
                note: "editor",
                section: "Editing",
            },
            {
                action: () => triggered.push("help"),
                combo: "?",
                description: "Show shortcuts",
                section: "View",
            },
            {
                action: () => triggered.push("hidden_internal"),
                combo: "F9",
            },
        ],
    });

    const makeKeyEvent = (fields) => ({
        altKey: false,
        ctrlKey: false,
        defaultPrevented: false,
        isComposing: false,
        key: "",
        metaKey: false,
        preventDefault() {},
        shiftKey: false,
        stopPropagation() {},
        target: doc.body,
        ...fields,
    });

    // Simulate US/UK/German layouts where '+', '/', and '?' require Shift while Ctrl or Alt is held.
    assert.equal(manager.handleKeyDown(makeKeyEvent({ ctrlKey: true, key: "+", shiftKey: true })), true);
    assert.equal(manager.handleKeyDown(makeKeyEvent({ altKey: true, key: "+", shiftKey: true })), true);
    assert.equal(manager.handleKeyDown(makeKeyEvent({ ctrlKey: true, key: "/", shiftKey: true })), true);
    assert.equal(manager.handleKeyDown(makeKeyEvent({ key: "?", shiftKey: true })), true);
    assert.deepEqual(triggered, ["zoom_in", "alt_plus", "toggle_comment", "help"]);

    const sections = manager.getSections();
    assert.equal(sections.length, 2);
    assert.equal(sections[0].title, "View");
    assert.equal(sections[0].items.length, 3);
    assert.deepEqual(sections[0].items[0].keys, ["Ctrl", "+", "+"]);
    assert.equal(sections[1].title, "Editing");
    assert.equal(sections[1].items[0].note, "editor");
    assert.deepEqual(sections[1].items[0].keys, ["Ctrl", "+", "/"]);

    // Verify seamless handoff into overlay_service.showShortcutsModal.
    const overlay = createOverlayService({ documentObject: doc });
    const handle = overlay.showShortcutsModal("Keyboard shortcuts", sections);
    assert.equal(doc.body.querySelectorAll(".skit-shortcuts-section").length, 2);
    assert.equal(doc.body.querySelector(".skit-shortcuts-note")?.textContent, "editor");
    handle.close();
    overlay.dispose();

    assert.equal(formatShortcutKey("ArrowLeft"), "←");
    assert.equal(formatShortcutKey("constructor"), "constructor");
});

test("overlay_service enforces stacked Escape isolation, delegated shell tracking, sync dismiss, and stale popover handles", async () => {
    const doc = createMockDocument();
    const localOverlay = createOverlayService({ documentObject: doc });

    const modalOne = localOverlay.showCustomModal({ body: "First", title: "One" });
    const modalTwo = localOverlay.showCustomModal({ body: "Second", title: "Two" });
    assert.equal(doc.body.querySelectorAll(".skit-modal-backdrop").length, 2);
    let immediateStopped = false;
    doc.dispatchEvent({
        key: "Escape",
        stopImmediatePropagation() {
            immediateStopped = true;
        },
        type: "keydown",
    });
    assert.equal(immediateStopped, true);
    assert.equal(doc.body.querySelectorAll(".skit-modal-backdrop").length, 1);
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(doc.body.querySelectorAll(".skit-modal-backdrop").length, 0);
    modalOne.close();
    modalTwo.close();
    localOverlay.dispose();

    const anchor = doc.createElement("button");
    doc.body.appendChild(anchor);
    let resolvePrompt = null;
    let resolveConfirm = null;
    const delegated = createOverlayService({
        documentObject: doc,
        shell: {
            showConfirm() {
                return new Promise((resolve) => {
                    resolveConfirm = resolve;
                });
            },
            showDialog(spec) {
                const container = doc.createElement("div");
                const cleanup = typeof spec.body === "function" ? spec.body(container) : null;
                return { close: () => cleanup?.() };
            },
            showPopover(spec) {
                const container = doc.createElement("div");
                let cleanup = null;
                const close = () => cleanup?.();
                cleanup = spec.mount(container, close);
                return { close };
            },
            showPrompt() {
                return new Promise((resolve) => {
                    resolvePrompt = resolve;
                });
            },
        },
    });

    const stalePop = delegated.showPopover({ anchor, ariaLabel: "First", mount() {} });
    const newerPop = delegated.showPopover({ anchor, ariaLabel: "Second", mount() {} });
    assert.equal(delegated.isPopoverOpen(), true);
    stalePop.close();
    assert.equal(delegated.isPopoverOpen(), true, "closing stale popover handle must not clear active popover");
    newerPop.close();
    assert.equal(delegated.isPopoverOpen(), false);

    const promptPromise = delegated.prompt({ title: "Delegated prompt" });
    assert.equal(delegated.isModalOpen(), true);
    resolvePrompt("ok");
    assert.equal(await promptPromise, "ok");
    assert.equal(delegated.isModalOpen(), false);

    const confirmPromise = delegated.confirm({ title: "Delegated confirm" });
    assert.equal(delegated.isModalOpen(), true);
    resolveConfirm(true);
    assert.equal(await confirmPromise, true);
    assert.equal(delegated.isModalOpen(), false);

    const throwingOverlay = createOverlayService({
        documentObject: doc,
        shell: {
            showPrompt() {
                throw new Error("Host unavailable");
            },
        },
    });
    await assert.rejects(() => throwingOverlay.prompt({ title: "Broken" }), /Host unavailable/);
    assert.equal(throwingOverlay.isModalOpen(), false);

    delegated.dispose();
});

test("pointer_drag defers capture until threshold, cancels on Escape with click suppression, and recovers on resolver throws", () => {
    const doc = createMockDocument();
    const captureHost = doc.createElement("div");
    const sourceEl = doc.createElement("div");
    captureHost.appendChild(sourceEl);
    doc.body.appendChild(captureHost);

    const capturedPointers = [];
    const releasedPointers = [];
    captureHost.setPointerCapture = (id) => capturedPointers.push(id);
    captureHost.releasePointerCapture = (id) => releasedPointers.push(id);

    let nowMs = 1000;
    let shouldThrow = false;
    const controller = createPointerDragController({
        documentObject: doc,
        globalObject: {
            addEventListener: doc.addEventListener.bind(doc),
            removeEventListener: doc.removeEventListener.bind(doc),
        },
        now: () => nowMs,
        onDrop() {},
        resolveDropTarget() {
            if (shouldThrow) {
                throw new Error("Resolver failed");
            }
            return null;
        },
    });

    controller.beginDrag(
        { button: 0, clientX: 40, clientY: 40, ctrlKey: false, currentTarget: captureHost, pointerId: 9 },
        { items: ["item-1"], sourceElement: sourceEl }
    );
    doc.dispatchEvent({ clientX: 42, clientY: 41, ctrlKey: false, pointerId: 9, type: "pointermove" });
    doc.dispatchEvent({ clientX: 42, clientY: 41, ctrlKey: false, pointerId: 9, type: "pointerup" });
    assert.deepEqual(capturedPointers, []);
    assert.equal(controller.shouldSuppressClick(), false);

    controller.beginDrag(
        { button: 0, clientX: 40, clientY: 40, ctrlKey: false, currentTarget: captureHost, pointerId: 10 },
        { items: ["item-1"], sourceElement: sourceEl }
    );
    doc.dispatchEvent({ clientX: 70, clientY: 40, ctrlKey: false, pointerId: 10, type: "pointermove" });
    assert.deepEqual(capturedPointers, [10]);
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.deepEqual(releasedPointers, [10]);
    assert.equal(controller.isDragging(), false);
    assert.equal(controller.shouldSuppressClick(), true);

    nowMs += 300;
    assert.equal(controller.shouldSuppressClick(), false);

    controller.beginDrag(
        { button: 0, clientX: 10, clientY: 10, ctrlKey: false, currentTarget: captureHost, pointerId: 11 },
        { items: ["item-2"], sourceElement: sourceEl }
    );
    doc.dispatchEvent({ clientX: 50, clientY: 50, ctrlKey: false, pointerId: 11, type: "pointermove" });
    shouldThrow = true;
    assert.throws(() => {
        doc.dispatchEvent({ clientX: 55, clientY: 55, ctrlKey: false, pointerId: 11, type: "pointerup" });
    }, /Resolver failed/);
    assert.equal(controller.isDragging(), false);
    assert.equal(doc.body.querySelector(".skit-drag-ghost"), null);
    controller.dispose();
});

test("shortcut_manager respects IME, active/suspended guards, editable targets, allowInInput, when(), and AbortSignal", () => {
    const doc = createMockDocument();
    let active = true;
    let suspended = false;
    const triggered = [];
    const manager = createShortcutManager({
        bindings: [
            {
                action: () => triggered.push("blocked_in_input"),
                combo: "F2",
                description: "Rename",
                section: "Actions",
            },
            {
                action: () => triggered.push("allowed_in_input"),
                allowInInput: true,
                combo: "Ctrl+Enter",
                description: "Submit",
                section: "Actions",
            },
            {
                action: () => triggered.push("gated"),
                combo: "Tab",
                when: () => false,
            },
        ],
        isActive: () => active,
        isSuspended: () => suspended,
    });

    const controller = new AbortController();
    manager.attach(doc, controller.signal);

    const input = doc.createElement("input");
    doc.body.appendChild(input);
    input.dispatchEvent({ key: "F2", type: "keydown" });
    input.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
    assert.deepEqual(triggered, ["allowed_in_input"]);

    doc.dispatchEvent({ isComposing: true, key: "F2", type: "keydown" });
    doc.dispatchEvent({ key: "Process", type: "keydown" });
    doc.dispatchEvent({ key: "Tab", type: "keydown" });
    suspended = true;
    doc.dispatchEvent({ key: "F2", type: "keydown" });
    suspended = false;
    active = false;
    doc.dispatchEvent({ key: "F2", type: "keydown" });
    active = true;
    doc.dispatchEvent({ key: "F2", type: "keydown" });
    assert.deepEqual(triggered, ["allowed_in_input", "blocked_in_input"]);

    controller.abort();
    doc.dispatchEvent({ key: "F2", type: "keydown" });
    assert.deepEqual(triggered, ["allowed_in_input", "blocked_in_input"]);
});

test("regression: components and shortcut_manager omit signal when null or undefined on real EventTarget", () => {
    const realTarget = new EventTarget();
    const shortcutHits = [];
    const manager = createShortcutManager({
        bindings: [{ action: () => shortcutHits.push("hit"), combo: "F2" }],
    });

    assert.doesNotThrow(() => manager.attach(/** @type {any} */ (realTarget), null));
    assert.doesNotThrow(() => manager.attach(/** @type {any} */ (realTarget), undefined));
    const keyEvent = Object.assign(new Event("keydown"), {
        altKey: false,
        ctrlKey: false,
        isComposing: false,
        key: "F2",
        metaKey: false,
        shiftKey: false,
    });
    realTarget.dispatchEvent(keyEvent);
    assert.deepEqual(shortcutHits, ["hit"]);

    const baseDoc = createMockDocument();
    const strictDoc = Object.create(baseDoc);
    strictDoc.createElement = (tagName) => {
        const element = baseDoc.createElement(tagName);
        const nativeTarget = new EventTarget();
        const observedOptionArgs = [];
        element.observedOptionArgs = observedOptionArgs;
        element.addEventListener = (type, listener, options) => {
            observedOptionArgs.push(options);
            nativeTarget.addEventListener(type, listener, options);
        };
        element.dispatchNative = (type) => nativeTarget.dispatchEvent(new Event(type));
        return element;
    };

    let buttonClicks = 0;
    const button = createButton(strictDoc, {
        label: "Save",
        onClick: () => {
            buttonClicks += 1;
        },
        signal: /** @type {any} */ (null),
    });
    button.dispatchNative("click");
    assert.equal(buttonClicks, 1);
    assert.equal(button.observedOptionArgs[0], undefined);

    let iconClicks = 0;
    const iconButton = createIconButton(strictDoc, {
        ariaLabel: "Close",
        onClick: () => {
            iconClicks += 1;
        },
        signal: /** @type {any} */ (null),
    });
    iconButton.dispatchNative("click");
    assert.equal(iconClicks, 1);
    assert.equal(iconButton.observedOptionArgs[0], undefined);

    const inputEvents = [];
    const input = createInput(strictDoc, {
        onChange: (value) => inputEvents.push(`change:${value}`),
        onInput: (value) => inputEvents.push(`input:${value}`),
        signal: /** @type {any} */ (null),
        value: "hello",
    });
    input.dispatchNative("input");
    input.dispatchNative("change");
    assert.deepEqual(inputEvents, ["input:hello", "change:hello"]);

    let rowClicks = 0;
    const row = createListRow(strictDoc, {
        onClick: () => {
            rowClicks += 1;
        },
        signal: /** @type {any} */ (null),
        title: "Row",
    });
    row.dispatchNative("click");
    assert.equal(rowClicks, 1);

    let selectValue = "";
    const select = createSelect(strictDoc, {
        onChange: (value) => {
            selectValue = value;
        },
        options: [{ label: "A", value: "a" }],
        signal: /** @type {any} */ (null),
        value: "a",
    });
    select.dispatchNative("change");
    assert.equal(selectValue, "a");

    let textareaValue = "";
    const textarea = createTextarea(strictDoc, {
        onInput: (value) => {
            textareaValue = value;
        },
        signal: /** @type {any} */ (null),
        value: "body",
    });
    textarea.dispatchNative("input");
    assert.equal(textareaValue, "body");

    const toggleValues = [];
    const toggle = createToggle(strictDoc, {
        label: "Sync",
        onChange: (checked) => toggleValues.push(checked),
        signal: /** @type {any} */ (null),
    });
    toggle.button.dispatchNative("click");
    assert.deepEqual(toggleValues, [true]);

    const abortController = new AbortController();
    let abortedClicks = 0;
    const abortableButton = createButton(strictDoc, {
        label: "Abortable",
        onClick: () => {
            abortedClicks += 1;
        },
        signal: abortController.signal,
    });
    abortableButton.dispatchNative("click");
    abortController.abort();
    abortableButton.dispatchNative("click");
    assert.equal(abortedClicks, 1);
});

test("regression: dom_helpers collectSafeChildNodes flattens nested arrays and iterables with bounded depth", () => {
    const doc = createMockDocument();
    const span = createElement(doc, "span", { textContent: "mid" });
    const em = createElement(doc, "em", { textContent: "set" });

    const nestedArrayContainer = createElement(doc, "div", {
        children: /** @type {any} */ (["a", ["b", [span, ["c", null, false]]]]),
    });
    assert.equal(nestedArrayContainer.childNodes.length, 4);
    assert.equal(nestedArrayContainer.textContent, "abmidc");

    const setContainer = doc.createElement("div");
    appendChildren(
        doc,
        setContainer,
        /** @type {any} */ (new Set(["x", new Set([em, "y"]), ["z"]]))
    );
    assert.equal(setContainer.childNodes.length, 4);
    assert.equal(setContainer.textContent, "xsetyz");

    function* childGenerator() {
        yield "gen1";
        yield ["gen2"];
    }
    replaceChildrenSafe(doc, setContainer, /** @type {any} */ (childGenerator()));
    assert.equal(setContainer.childNodes.length, 2);
    assert.equal(setContainer.textContent, "gen1gen2");

    // Deep nesting beyond MAX_CHILD_DEPTH must not overflow the stack.
    let deeplyNested = /** @type {any} */ ("too-deep");
    for (let depth = 0; depth < 64; depth += 1) {
        deeplyNested = [deeplyNested];
    }
    const boundedContainer = doc.createElement("div");
    assert.doesNotThrow(() => appendChildren(doc, boundedContainer, deeplyNested));
    assert.equal(boundedContainer.childNodes.length, 0);

    // Self-referential cyclic arrays must terminate safely without blowing the stack.
    const cyclic = /** @type {any[]} */ (["safe"]);
    cyclic.push(cyclic);
    const cyclicContainer = doc.createElement("div");
    assert.doesNotThrow(() => appendChildren(doc, cyclicContainer, /** @type {any} */ (cyclic)));
    assert.equal(cyclicContainer.textContent, "safe");
});

test("regression: createField binds label for/htmlFor and createToggle manages aria-disabled", () => {
    const doc = createMockDocument();

    const inputWithId = createInput(doc, { attrs: { id: "filter-query" } });
    const fieldFromControl = createField(doc, { control: inputWithId, label: "Filter" });
    assert.equal(fieldFromControl.labelNode.getAttribute("for"), "filter-query");
    assert.equal(/** @type {any} */ (fieldFromControl.labelNode).htmlFor, "filter-query");

    const inputWithoutId = createInput(doc);
    const fieldFromOption = createField(
        doc,
        /** @type {any} */ ({ control: inputWithoutId, id: "explicit-field-id", label: "Explicit" })
    );
    assert.equal(fieldFromOption.labelNode.getAttribute("for"), "explicit-field-id");
    assert.equal(/** @type {any} */ (fieldFromOption.labelNode).htmlFor, "explicit-field-id");
    assert.equal(inputWithoutId.getAttribute("id"), "explicit-field-id");

    const unboundField = createField(doc, { control: createInput(doc), label: "Unbound" });
    assert.equal(unboundField.labelNode.getAttribute("for"), null);

    const toggleEvents = [];
    const toggle = /** @type {any} */ (
        createToggle(doc, {
            checked: false,
            disabled: true,
            label: "Auto-sync",
            onChange: (next) => toggleEvents.push(next),
        })
    );
    assert.equal(toggle.button.disabled, true);
    assert.equal(toggle.button.getAttribute("aria-disabled"), "true");
    toggle.button.click();
    assert.equal(toggle.isChecked(), false);
    assert.deepEqual(toggleEvents, []);

    toggle.setDisabled(false);
    assert.equal(toggle.button.disabled, false);
    assert.equal(toggle.button.getAttribute("aria-disabled"), null);
    toggle.button.click();
    assert.equal(toggle.isChecked(), true);
    assert.deepEqual(toggleEvents, [true]);

    toggle.setDisabled(true);
    assert.equal(toggle.button.disabled, true);
    assert.equal(toggle.button.getAttribute("aria-disabled"), "true");
    toggle.button.click();
    assert.equal(toggle.isChecked(), true);
    assert.deepEqual(toggleEvents, [true]);

    const enabledToggle = createToggle(doc, { label: "Enabled by default" });
    assert.equal(enabledToggle.button.getAttribute("aria-disabled"), null);
});

test("regression: overlay_service closes top local popover on Escape before local modal underneath", () => {
    const doc = createMockDocument();
    const overlay = createOverlayService({ documentObject: doc });
    const anchor = doc.createElement("button");
    doc.body.appendChild(anchor);

    const modalOne = overlay.showCustomModal({ body: "First modal", title: "Modal 1" });
    const modalTwo = overlay.showCustomModal({ body: "Second modal", title: "Modal 2" });
    const popover = overlay.showPopover({
        anchor,
        ariaLabel: "Modal menu",
        mount(container) {
            container.appendChild(doc.createElement("span"));
        },
    });

    assert.equal(overlay.isModalOpen(), true);
    assert.equal(overlay.isPopoverOpen(), true);
    assert.equal(doc.body.querySelectorAll(".skit-modal-backdrop").length, 2);
    assert.equal(doc.body.querySelectorAll(".skit-popover").length, 1);

    // First Escape must close ONLY the top popover, leaving both modals intact.
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(overlay.isPopoverOpen(), false, "Escape must close top popover first");
    assert.equal(doc.body.querySelectorAll(".skit-popover").length, 0);
    assert.equal(overlay.isModalOpen(), true, "Escape closing popover must not close modal underneath");
    assert.equal(doc.body.querySelectorAll(".skit-modal-backdrop").length, 2);

    // Second Escape closes top modal only.
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(doc.body.querySelectorAll(".skit-modal-backdrop").length, 1);
    assert.equal(overlay.isModalOpen(), true);

    // Third Escape closes remaining modal.
    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(doc.body.querySelectorAll(".skit-modal-backdrop").length, 0);
    assert.equal(overlay.isModalOpen(), false);

    popover.close();
    modalTwo.close();
    modalOne.close();
    overlay.dispose();
});

test("regression: split_workspace handles same-pane no-op moveTab, Array location data, and null serialization", () => {
    const nestedArray = ["beta"];
    const sourceData = ["alpha", nestedArray];
    const workspace = createSplitWorkspace({
        data: /** @type {any} */ (sourceData),
        key: "tab:one",
        title: "One",
    });
    const tabOne = getActiveTab(workspace, "left");
    assert.ok(tabOne);
    assert.equal(Array.isArray(tabOne.location.data), true, "Array location.data must stay an Array");
    assert.deepEqual(tabOne.location.data, ["alpha", ["beta"]]);
    sourceData.push("mutated-outer");
    nestedArray.push("mutated-inner");
    assert.deepEqual(tabOne.location.data, ["alpha", ["beta"]], "Array location.data must be cloned");

    const tabTwo = openTab(workspace, "left", { key: "tab:two", title: "Two" });
    const tabThree = openTab(workspace, "left", { key: "tab:three", title: "Three" });
    assert.equal(activateTab(workspace, "left", tabOne.id), true);
    assert.equal(openSplit(workspace, { data: { keep: 1 }, key: "tab:right", title: "Right" }), true);
    assert.equal(workspace.focusedPaneId, "right");

    // No-op same-pane moves must return moved: false without switching activeTabId or focusedPaneId.
    const sameSlot = moveTab(workspace, {
        sourcePaneId: "left",
        tabId: tabTwo.id,
        targetIndex: 1,
        targetPaneId: "left",
    });
    assert.deepEqual(sameSlot, { moved: false, splitChanged: false });
    assert.equal(getPane(workspace, "left")?.activeTabId, tabOne.id);
    assert.equal(workspace.focusedPaneId, "right");

    const adjacentSlot = moveTab(workspace, {
        sourcePaneId: "left",
        tabId: tabTwo.id,
        targetIndex: 2,
        targetPaneId: "left",
    });
    assert.deepEqual(adjacentSlot, { moved: false, splitChanged: false });
    assert.equal(getPane(workspace, "left")?.activeTabId, tabOne.id);

    const endNoOp = moveTab(workspace, {
        sourcePaneId: "left",
        tabId: tabThree.id,
        targetIndex: 99,
        targetPaneId: "left",
    });
    assert.deepEqual(endNoOp, { moved: false, splitChanged: false });
    assert.equal(getPane(workspace, "left")?.activeTabId, tabOne.id);

    // Real same-pane move must reorder, activate moved tab, and update focusedPaneId consistently.
    const realReorder = moveTab(workspace, {
        sourcePaneId: "left",
        tabId: tabTwo.id,
        targetIndex: 0,
        targetPaneId: "left",
    });
    assert.deepEqual(realReorder, { moved: true, splitChanged: false });
    assert.deepEqual(
        getPane(workspace, "left")?.tabs.map((tab) => tab.id),
        [tabTwo.id, tabOne.id, tabThree.id]
    );
    assert.equal(getPane(workspace, "left")?.activeTabId, tabTwo.id);
    assert.equal(workspace.focusedPaneId, "left");

    // serializeSingleLocation must preserve null data when serializeLocationData returns null.
    const serialized = serializeSplitWorkspace(workspace, {
        serializeLocationData: (data) =>
            data === null ? null : Array.isArray(data) ? [...data] : { ...data, serialized: true },
    });
    assert.equal(
        serialized.panes.left.tabs[0].location.data,
        null,
        "null location.data must remain null rather than coercing to {}"
    );
    assert.deepEqual(serialized.panes.left.tabs[1].location.data, ["alpha", ["beta"]]);
    assert.deepEqual(serialized.panes.right.tabs[0].location.data, { keep: 1, serialized: true });
});
