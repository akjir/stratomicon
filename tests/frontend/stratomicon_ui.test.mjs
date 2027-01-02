// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit tests for Stratomicon's built-in `frontend/stratomicon-ui/` package:
 * frozen API surface, STRAT-UI CSS invariants, safe DOM helpers, theme/token helpers,
 * composable components, selection engine, pointer drag, overlay service, and keyboard
 * shortcut manager.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
    createBadge,
    createBanner,
    createButton,
    createCard,
    createChipList,
    createConfigForm,
    createEmptyState,
    createField,
    createFramedCard,
    createIconButton,
    createInput,
    createKeyValueList,
    createListRow,
    createProgressBar,
    createSearchInput,
    createSection,
    createSelect,
    createStatusPill,
    createSurface,
    createTabs,
    createTextarea,
    createToggle,
    createToolbar,
    createVirtualGrid,
    createVirtualList,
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
    UI_THEME_PALETTES,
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

test("STRATOMICON_UI exports a deeply frozen 7-namespace API and stratomicon-ui.css obeys STRAT-UI-* invariants", () => {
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
        "theme",
    ]) {
        assert.equal(
            Object.isFrozen(STRATOMICON_UI[key]),
            true,
            `STRATOMICON_UI.${key} must be frozen against cross-plugin tampering`
        );
    }
    assert.equal("splitWorkspace" in STRATOMICON_UI, false, "deprecated splitWorkspace must be removed");
    assert.equal(Object.keys(STRATOMICON_UI.components).length, 25);
    assert.equal(STRATOMICON_UI.components.createButton, createButton);
    assert.equal(STRATOMICON_UI.components.createChipList, createChipList);
    assert.equal(STRATOMICON_UI.components.createConfigForm, createConfigForm);
    assert.equal(STRATOMICON_UI.components.createFramedCard, createFramedCard);
    assert.equal(STRATOMICON_UI.components.createKeyValueList, createKeyValueList);
    assert.equal(STRATOMICON_UI.components.createProgressBar, createProgressBar);
    assert.equal(STRATOMICON_UI.components.createSearchInput, createSearchInput);
    assert.equal(STRATOMICON_UI.components.createStatusPill, createStatusPill);
    assert.equal(STRATOMICON_UI.components.createTabs, createTabs);
    assert.equal(STRATOMICON_UI.components.createVirtualGrid, createVirtualGrid);
    assert.equal(STRATOMICON_UI.components.createVirtualList, createVirtualList);
    assert.equal(STRATOMICON_UI.dom.SVG_NAMESPACE, SVG_NAMESPACE);
    assert.equal(STRATOMICON_UI.dom.createElement, createElement);
    assert.equal(STRATOMICON_UI.overlays.createOverlayService, createOverlayService);
    assert.equal(STRATOMICON_UI.pointerDrag.createPointerDragController, createPointerDragController);
    assert.equal(STRATOMICON_UI.selection.createSelectionState, createSelectionState);
    assert.equal(STRATOMICON_UI.shortcuts.createShortcutManager, createShortcutManager);
    assert.equal(STRATOMICON_UI.shortcuts.buildShortcutSections, buildShortcutSections);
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
        ".skit-tabs",
        ".skit-tabs-segmented",
        ".skit-tab",
        ".skit-progress",
        ".skit-progress-track",
        ".skit-progress-fill",
        ".skit-progress-indeterminate",
        ".skit-virtual-list",
        ".skit-config-form",
        ".skit-virtual-grid",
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
        'html[data-motion="reduce"]',
    ]) {
        assert.ok(uiCss.includes(selector), `stratomicon-ui.css must define ${selector}`);
    }

    // STRAT-UI-005 / STRAT-UI-009 / STRAT-UI-012 / STRAT-UI-013 conformance checks:
    const cssWithoutReducedMotion = uiCss
        .replace(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\n\}/g, "")
        .replace(/html\[data-motion="reduce"\][\s\S]*?\n\}/g, "");
    assert.equal(
        cssWithoutReducedMotion.includes("!important"),
        false,
        "stratomicon-ui.css must avoid !important outside reduced-motion suppression"
    );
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
    const applyAllToggle = doc.body.querySelector("[data-skit-choice-apply-all]");
    assert.equal(doc.activeElement === keepBothBtn, true);
    assert.ok(applyAllToggle, "choose() must render apply-to-all toggle switch");
    assert.equal(applyAllToggle.getAttribute("role"), "switch");
    assert.equal(applyAllToggle.classList.contains("skit-toggle"), true);
    assert.equal(applyAllToggle.getAttribute("aria-checked"), "false");
    assert.equal(
        doc.body.querySelector('input[type="checkbox"]') === null,
        true,
        "choose() must not render raw checkbox"
    );
    applyAllToggle.click();
    assert.equal(applyAllToggle.getAttribute("aria-checked"), "true");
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

test("regression: dom_helpers blocks executable tags, unsafe attrs, invalid attr names, explicit type override, and SVG injections", () => {
    const doc = createMockDocument();

    for (const blockedTag of [
        "script",
        "SCRIPT",
        "  script  ",
        "style",
        "iframe",
        "object",
        "embed",
        "applet",
        "base",
        "meta",
        "link",
        "template",
        "noscript",
        "svg",
        "math",
        "",
        "   ",
    ]) {
        assert.throws(
            () => createElement(doc, blockedTag),
            RangeError,
            `createElement must reject blocked or empty tag "${blockedTag}"`
        );
    }
    assert.throws(() => createElement(doc, /** @type {any} */ (null)), RangeError);

    const strictAttrDoc = Object.create(doc);
    const seenAttrNames = [];
    strictAttrDoc.createElement = (tagName) => {
        const element = doc.createElement(tagName);
        const originalSetAttribute = element.setAttribute.bind(element);
        element.setAttribute = (name, value) => {
            seenAttrNames.push(name);
            if (!/^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/.test(name)) {
                throw new Error(`InvalidCharacterError: ${name}`);
            }
            originalSetAttribute(name, value);
        };
        return element;
    };

    const guarded = createElement(strictAttrDoc, "div", {
        attrs: {
            " CLASS ": "spoofed",
            " XML:BASE ": "https://evil.example",
            "1digit": "bad",
            "a\"b": "bad",
            "a'b": "bad",
            "a/b": "bad",
            "a<b": "bad",
            "a=b": "bad",
            "a>b": "bad",
            "a\0b": "bad",
            "a\x07b": "bad",
            class: "override",
            data: "https://evil.example/payload",
            "data-ok": "kept",
            is: "custom-element",
            srcset: "https://evil.example/a.png 2x",
            "xml:base": "https://evil.example",
            xmlns: "http://evil.example/ns",
        },
        className: "skit-card",
    });
    assert.equal(guarded.className, "skit-card", "attrs.class must never overwrite className");
    assert.equal(guarded.getAttribute("data-ok"), "kept");
    assert.deepEqual(seenAttrNames, ["data-ok"]);

    const typedInput = createElement(doc, "input", {
        attrs: { "  TYPE ": "file", type: "file" },
        type: "text",
    });
    assert.equal(typedInput.type, "text", "explicit options.type must block attrs.type override");

    const safeInput = createInput(doc, {
        attrs: { type: "file" },
        type: "search",
    });
    assert.equal(safeInput.type, "search", "createInput must block attrs.type bypass");

    const safeButton = createButton(doc, {
        attrs: { type: "submit" },
        label: "Save",
    });
    assert.equal(safeButton.type, "button", "createButton must block attrs.type submit bypass");

    const safeIconButton = createIconButton(doc, {
        ariaLabel: "Close",
        attrs: { type: "submit" },
    });
    assert.equal(safeIconButton.type, "button", "createIconButton must block attrs.type bypass");

    const badSvg = createSvgIcon(
        doc,
        [
            [
                "path",
                {
                    "clip-path": "url (#clip)",
                    d: "M0 0L10 10",
                    fill: "url(#grad)",
                    filter: "URL(https://evil.example/f.svg#x)",
                    mask: "url(#mask)",
                    stroke: "currentColor",
                },
            ],
        ],
        {
            className: ["extra-a", false, null, "extra-b"],
            fill: "url(#evil)",
            strokeWidth: "2; stroke:url(#evil)",
            viewBox: '0 0 24 24" onload="alert(1)',
        }
    );
    assert.equal(badSvg.getAttribute("viewBox"), "0 0 24 24");
    assert.equal(badSvg.getAttribute("fill"), null);
    assert.equal(badSvg.getAttribute("stroke-width"), null);
    assert.equal(badSvg.getAttribute("class"), "skit-icon extra-a extra-b");
    const shapeNode = badSvg.children[0];
    assert.equal(shapeNode.getAttribute("d"), "M0 0L10 10");
    assert.equal(shapeNode.getAttribute("stroke"), "currentColor");
    assert.equal(shapeNode.getAttribute("fill"), null);
    assert.equal(shapeNode.getAttribute("filter"), null);
    assert.equal(shapeNode.getAttribute("clip-path"), null);
    assert.equal(shapeNode.getAttribute("mask"), null);

    const badSvgControls = createSvgIcon(doc, [], {
        fill: "none\nred",
        strokeWidth: "1.8\x00",
        viewBox: "0 0 -10 10",
    });
    assert.equal(badSvgControls.getAttribute("viewBox"), "0 0 24 24");
    assert.equal(badSvgControls.getAttribute("fill"), null);
    assert.equal(badSvgControls.getAttribute("stroke-width"), null);

    const goodSvg = createSvgIcon(doc, [], {
        fill: "var(--accent)",
        strokeWidth: "1.8",
        viewBox: "-2, -2, 20.5, 20.5",
    });
    assert.equal(goodSvg.getAttribute("viewBox"), "-2, -2, 20.5, 20.5");
    assert.equal(goodSvg.getAttribute("fill"), "var(--accent)");
    assert.equal(goodSvg.getAttribute("stroke-width"), "1.8");
});

test("regression: components preserve required ARIA and state attributes against attrs overrides", () => {
    const doc = createMockDocument();

    const button = createButton(doc, {
        ariaLabel: "Save file",
        attrs: {
            "ARIA-LABEL": "spoof",
            "aria-label": undefined,
            "aria-pressed": null,
            "data-keep": "yes",
        },
        pressed: true,
    });
    assert.equal(button.getAttribute("aria-label"), "Save file");
    assert.equal(button.getAttribute("aria-pressed"), "true");
    assert.equal(button.getAttribute("ARIA-LABEL"), null);
    assert.equal(button.getAttribute("data-keep"), "yes");

    const iconButton = createIconButton(doc, {
        ariaLabel: "Close panel",
        attrs: { "aria-label": null, "aria-pressed": "true" },
        pressed: false,
    });
    assert.equal(iconButton.getAttribute("aria-label"), "Close panel");
    assert.equal(iconButton.getAttribute("aria-pressed"), "false");

    const input = createInput(doc, {
        ariaLabel: "Filter items",
        attrs: { "aria-label": undefined },
    });
    assert.equal(input.getAttribute("aria-label"), "Filter items");

    const select = createSelect(doc, {
        ariaLabel: "Theme mode",
        attrs: { "aria-label": null },
        options: [{ label: "Dark", value: "dark" }],
    });
    assert.equal(select.getAttribute("aria-label"), "Theme mode");

    const textarea = createTextarea(doc, {
        ariaLabel: "Diagram source",
        attrs: { "aria-label": undefined, rows: "99" },
        rows: 4,
    });
    assert.equal(textarea.getAttribute("aria-label"), "Diagram source");
    assert.equal(textarea.getAttribute("rows"), "4");

    const dangerBanner = createBanner(doc, {
        attrs: { "  ROLE ": "none", role: "presentation" },
        tone: "danger",
    });
    assert.equal(dangerBanner.getAttribute("role"), "alert");
    assert.equal(dangerBanner.getAttribute("ROLE"), null);

    const infoBanner = createBanner(doc, {
        attrs: { role: undefined },
        tone: "info",
    });
    assert.equal(infoBanner.getAttribute("role"), "status");

    const card = createCard(doc, {
        attrs: { "DATA-SELECTED": "false", "data-selected": undefined },
        selected: true,
    });
    assert.equal(card.getAttribute("data-selected"), "true");
    assert.equal(card.getAttribute("DATA-SELECTED"), null);

    const row = createListRow(doc, {
        attrs: {
            "aria-disabled": "false",
            "aria-selected": undefined,
            "data-cursor": "false",
            "data-selected": null,
            role: "presentation",
        },
        cursor: true,
        disabled: true,
        selected: true,
        title: "Disabled item",
    });
    assert.equal(row.getAttribute("role"), "option");
    assert.equal(row.getAttribute("aria-selected"), "true");
    assert.equal(row.getAttribute("aria-disabled"), "true");
    assert.equal(row.getAttribute("data-selected"), "true");
    assert.equal(row.getAttribute("data-cursor"), "true");

    const toolbar = createToolbar(doc, {
        attrs: { Role: "group", role: undefined },
    });
    assert.equal(toolbar.getAttribute("role"), "toolbar");
    assert.equal(toolbar.getAttribute("Role"), null);
});

test("regression: shortcut_manager resolves Shadow DOM composedPath and isEditableTarget handles contenteditable ancestors", () => {
    const doc = createMockDocument();

    const editableTrue = doc.createElement("div");
    editableTrue.setAttribute("contenteditable", "true");
    const svgPath = doc.createElementNS(SVG_NAMESPACE, "path");
    const nestedSpan = doc.createElement("span");
    const nestedText = doc.createTextNode("inside");
    nestedSpan.appendChild(nestedText);
    editableTrue.append(svgPath, nestedSpan);
    assert.equal(isEditableTarget(svgPath), true);
    assert.equal(isEditableTarget(nestedSpan), true);
    assert.equal(isEditableTarget(nestedText), true);

    const editableEmpty = doc.createElement("div");
    editableEmpty.setAttribute("contenteditable", "");
    const childEmpty = doc.createElement("span");
    editableEmpty.appendChild(childEmpty);
    assert.equal(isEditableTarget(childEmpty), true);

    const editablePlaintext = doc.createElement("div");
    editablePlaintext.setAttribute("contenteditable", "plaintext-only");
    const childPlaintext = doc.createElement("span");
    editablePlaintext.appendChild(childPlaintext);
    assert.equal(isEditableTarget(childPlaintext), true);

    const nonEditable = doc.createElement("div");
    nonEditable.setAttribute("contenteditable", "false");
    const childNonEditable = doc.createElement("span");
    nonEditable.appendChild(childNonEditable);
    assert.equal(isEditableTarget(childNonEditable), false);

    const triggered = [];
    const manager = createShortcutManager({
        bindings: [
            { action: () => triggered.push("blocked"), combo: "F2" },
            { action: () => triggered.push("allowed"), allowInInput: true, combo: "Ctrl+Enter" },
        ],
    });

    const shadowHost = doc.createElement("div");
    const shadowInput = doc.createElement("input");
    const makeComposedEvent = (fields) => ({
        altKey: false,
        composedPath: () => [shadowInput, shadowHost, doc.body],
        ctrlKey: false,
        defaultPrevented: false,
        isComposing: false,
        key: "F2",
        metaKey: false,
        preventDefault() {},
        shiftKey: false,
        stopPropagation() {},
        target: shadowHost,
        ...fields,
    });

    assert.equal(manager.handleKeyDown(makeComposedEvent({ key: "F2" })), false);
    assert.equal(
        manager.handleKeyDown(makeComposedEvent({ ctrlKey: true, key: "Enter" })),
        true
    );
    assert.equal(
        manager.handleKeyDown(
            makeComposedEvent({
                composedPath: () => [svgPath, editableTrue],
                key: "F2",
            })
        ),
        false
    );
    assert.equal(
        manager.handleKeyDown(
            makeComposedEvent({
                composedPath: () => [],
                key: "F2",
                target: shadowHost,
            })
        ),
        true
    );
    assert.deepEqual(triggered, ["allowed", "blocked"]);
});

test("regression: overlay_service handles sync choose() selection, pre-mount body attach, popover ariaLabel coercion, and malformed builder specs", async () => {
    const doc = createMockDocument();

    // 1. Synchronous selection during delegated showDialog mount must close handle immediately once returned.
    let delegatedClosed = 0;
    const syncOverlay = createOverlayService({
        documentObject: doc,
        shell: {
            showDialog(spec) {
                const container = doc.createElement("div");
                const cleanup = typeof spec.body === "function" ? spec.body(container) : null;
                const button = container.querySelector('[data-skit-choice="now"]');
                button.click();
                return {
                    close() {
                        delegatedClosed += 1;
                        cleanup?.();
                    },
                };
            },
        },
    });
    const syncOutcome = await syncOverlay.choose({
        choices: [{ id: "now", label: "Now", variant: "primary" }],
        title: "Sync choice",
    });
    assert.deepEqual(syncOutcome, { actionId: "now", applyToAll: false });
    assert.equal(delegatedClosed, 1, "sync selection during mount must close returned dialog handle");
    assert.equal(syncOverlay.isModalOpen(), false);
    syncOverlay.dispose();

    // 2. Local fallback showCustomModal attaches to body before invoking spec.body so focus/isConnected work.
    const localOverlay = createOverlayService({
        documentObject: doc,
        globalObject: { innerHeight: 800, innerWidth: 1200 },
    });
    let modalWasConnectedDuringMount = false;
    const modalInput = doc.createElement("input");
    const modalHandle = localOverlay.showCustomModal({
        body(container) {
            modalWasConnectedDuringMount = container.isConnected;
            container.appendChild(modalInput);
            modalInput.focus();
        },
        title: "Connected modal",
    });
    assert.equal(modalWasConnectedDuringMount, true);
    assert.equal(doc.activeElement, modalInput);
    modalHandle.close();

    // 3. Local fallback openLocalPopover attaches before spec.mount, re-positions after mount, and coerces ariaLabel.
    const anchor = doc.createElement("button");
    anchor.setBoundingRect({ bottom: 780, height: 30, left: 1120, right: 1180, top: 750, width: 60 });
    doc.body.appendChild(anchor);
    let popoverWasConnectedDuringMount = false;
    const popButton = doc.createElement("button");
    const popoverHandle = localOverlay.showPopover({
        align: "end",
        anchor,
        ariaLabel: /** @type {any} */ ("   "),
        mount(container) {
            popoverWasConnectedDuringMount = container.isConnected;
            container.appendChild(popButton);
            popButton.focus();
            container.setBoundingRect({ bottom: 100, height: 100, left: 0, right: 300, top: 0, width: 300 });
        },
        placement: "top",
    });
    const popoverNode = doc.body.querySelector(".skit-popover");
    assert.ok(popoverNode);
    assert.equal(popoverWasConnectedDuringMount, true);
    assert.equal(doc.activeElement, popButton);
    assert.equal(popoverNode.getAttribute("aria-label"), "Popover");
    assert.equal(
        popoverNode.style.left,
        "880px",
        "post-mount positionPopover must use mounted popover width (1180 - 300 = 880)"
    );
    assert.equal(
        popoverNode.style.top,
        "644px",
        "post-mount positionPopover must use mounted popover height (750 - 100 - 6 = 644)"
    );
    popoverHandle.close();

    const numericLabelPopover = localOverlay.showPopover({
        anchor,
        ariaLabel: /** @type {any} */ (42),
        mount() {},
    });
    assert.equal(doc.body.querySelector(".skit-popover")?.getAttribute("aria-label"), "Popover");
    numericLabelPopover.close();

    // 4. Malformed entries in choices, sections, and section.items must be skipped without TypeError.
    const malformedChoicePromise = localOverlay.choose({
        choices: /** @type {any} */ ([null, undefined, "bad", 42, { id: "safe", label: "Safe" }]),
        title: "Malformed choices",
    });
    const safeChoiceButton = doc.body.querySelector('[data-skit-choice="safe"]');
    assert.ok(safeChoiceButton);
    safeChoiceButton.click();
    assert.deepEqual(await malformedChoicePromise, { actionId: "safe", applyToAll: false });

    const malformedShortcutsHandle = localOverlay.showShortcutsModal(
        "Malformed shortcuts",
        /** @type {any} */ ([
            null,
            undefined,
            "invalid",
            {
                items: [null, 123, { description: "Save", keys: ["Ctrl", null, "+", "S"] }],
                title: "General",
            },
        ])
    );
    assert.equal(doc.body.querySelectorAll(".skit-shortcuts-section").length, 1);
    assert.equal(doc.body.querySelectorAll(".skit-shortcuts-row").length, 1);
    malformedShortcutsHandle.close();
    localOverlay.dispose();
});

test("regression: theme_helpers UI_TOKENS exposes all 30 canonical tokens including backdrop, scrim, onAccent, onDanger, and selectChevron", () => {
    const keys = Object.keys(UI_TOKENS);
    assert.equal(keys.length, 30, "UI_TOKENS must expose all 30 canonical Tier 2 tokens");
    assert.deepEqual(
        keys,
        [...keys].sort(),
        "UI_TOKENS keys must remain alphabetically sorted"
    );
    assert.equal(UI_TOKENS.backdrop, "--backdrop");
    assert.equal(UI_TOKENS.onAccent, "--on-accent");
    assert.equal(UI_TOKENS.onDanger, "--on-danger");
    assert.equal(UI_TOKENS.scrim, "--scrim");
    assert.equal(UI_TOKENS.selectChevron, "--select-chevron");

    assert.equal(UI_THEME_PALETTES.light["--danger"], "#b42c2c");
    assert.equal(UI_THEME_PALETTES.dark["--backdrop"], "rgba(0, 0, 0, 0.54)");
    assert.equal(UI_THEME_PALETTES.dark["--scrim"], "rgba(0, 0, 0, 0.34)");
    assert.equal(UI_THEME_PALETTES.light["--backdrop"], "rgba(15, 23, 42, 0.32)");
    assert.equal(UI_THEME_PALETTES.light["--scrim"], "rgba(15, 23, 42, 0.18)");

    assert.equal(tokenVar("backdrop"), "var(--backdrop)");
    assert.equal(tokenVar("scrim"), "var(--scrim)");
    assert.equal(tokenVar("onAccent"), "var(--on-accent)");
    assert.equal(tokenVar("--on-danger"), "var(--on-danger)");
    assert.equal(tokenVar("selectChevron"), "var(--select-chevron)");

    const doc = createMockDocument();
    const mockGlobal = {
        getComputedStyle() {
            return {
                getPropertyValue(name) {
                    if (name === "--on-accent") {
                        return "#0f1318";
                    }
                    if (name === "--on-danger") {
                        return "#ffffff";
                    }
                    if (name === "--select-chevron") {
                        return "url(data:image/svg+xml,chevron)";
                    }
                    return "";
                },
            };
        },
    };
    assert.equal(readToken(doc, "onAccent", mockGlobal), "#0f1318");
    assert.equal(readToken(doc, "--on-danger", mockGlobal), "#ffffff");
    assert.equal(readToken(doc, "selectChevron", mockGlobal), "url(data:image/svg+xml,chevron)");

    const snapshot = readThemeSnapshot(doc, mockGlobal);
    assert.equal(snapshot.tokens.onAccent, "#0f1318");
    assert.equal(snapshot.tokens.onDanger, "#ffffff");
    assert.equal(snapshot.tokens.selectChevron, "url(data:image/svg+xml,chevron)");
});

test("pointer_drag coalesces pointermove bursts via requestAnimationFrame and scales continuous edge auto-scroll by elapsed frame delta", () => {
    const doc = createMockDocument();
    const dropZone = doc.createElement("div");
    const scrollContainer = doc.createElement("div");
    scrollContainer.scrollHeight = 1000;
    scrollContainer.clientHeight = 200;
    scrollContainer.scrollTop = 100;
    scrollContainer.scrollWidth = 1000;
    scrollContainer.clientWidth = 200;
    scrollContainer.scrollLeft = 100;
    scrollContainer.setBoundingRect({
        bottom: 200,
        height: 200,
        left: 0,
        right: 200,
        top: 0,
        width: 200,
    });
    doc.body.append(dropZone, scrollContainer);

    let nowMs = 1000;
    let nextRafId = 1;
    /** @type {Map<number, (ts: number) => void>} */
    const rafQueue = new Map();
    const cancelledRafIds = [];
    const flushNextFrame = (advanceMs = 0) => {
        nowMs += advanceMs;
        const entries = [...rafQueue.entries()];
        rafQueue.clear();
        for (const [, callback] of entries) {
            callback(nowMs);
        }
    };

    const resolvedCoords = [];
    const drops = [];
    const controller = createPointerDragController({
        documentObject: doc,
        globalObject: {
            addEventListener: doc.addEventListener.bind(doc),
            cancelAnimationFrame(id) {
                cancelledRafIds.push(id);
                rafQueue.delete(id);
            },
            removeEventListener: doc.removeEventListener.bind(doc),
            requestAnimationFrame(cb) {
                const id = nextRafId;
                nextRafId += 1;
                rafQueue.set(id, cb);
                return id;
            },
        },
        now: () => nowMs,
        onDrop(payload) {
            drops.push(payload);
        },
        resolveDropTarget(pointerX, pointerY) {
            resolvedCoords.push({ x: pointerX, y: pointerY });
            return {
                element: dropZone,
                scrollContainer,
                target: { x: pointerX, y: pointerY },
            };
        },
    });

    const sourceEl = doc.createElement("div");
    controller.beginDrag(
        { button: 0, clientX: 50, clientY: 50, ctrlKey: false, currentTarget: sourceEl, pointerId: 3 },
        { items: ["row-1"], sourceElement: sourceEl, sourceZone: "list" }
    );

    // Burst of 5 high-polling pointermove events before the next animation frame must coalesce into 1 layout read!
    doc.dispatchEvent({ clientX: 100, clientY: 100, ctrlKey: false, pointerId: 3, type: "pointermove" });
    doc.dispatchEvent({ clientX: 110, clientY: 110, ctrlKey: false, pointerId: 3, type: "pointermove" });
    doc.dispatchEvent({ clientX: 120, clientY: 120, ctrlKey: false, pointerId: 3, type: "pointermove" });
    doc.dispatchEvent({ clientX: 130, clientY: 130, ctrlKey: false, pointerId: 3, type: "pointermove" });
    doc.dispatchEvent({ clientX: 190, clientY: 190, ctrlKey: false, pointerId: 3, type: "pointermove" });
    assert.equal(controller.isDragging(), true);
    assert.equal(
        resolvedCoords.length,
        0,
        "pointermove bursts must coalesce into requestAnimationFrame without synchronous thrashing"
    );
    assert.equal(rafQueue.size, 1, "burst must schedule at most one animation frame");

    // First frame at edge (190, 190): executes once with latest coords and applies one 60Hz-baseline scroll step.
    flushNextFrame(16);
    assert.deepEqual(resolvedCoords, [{ x: 190, y: 190 }]);
    const scrollAfterFirstFrame = scrollContainer.scrollTop;
    assert.ok(scrollAfterFirstFrame > 100, "first edge frame must advance scrollTop");
    const firstStep = scrollAfterFirstFrame - 100;

    // Continuous auto-scroll scheduled another rAF automatically while pointer rests at edge!
    assert.equal(rafQueue.size, 1, "edge auto-scroll must schedule next continuous rAF frame");

    // 120Hz frame (8ms delta) must scroll roughly half as far as a 60Hz (~16.67ms) frame.
    flushNextFrame(8);
    const stepAt8ms = scrollContainer.scrollTop - scrollAfterFirstFrame;
    assert.ok(stepAt8ms > 0 && stepAt8ms < firstStep * 0.7, `expected 8ms delta scroll < 70% of baseline, got ${stepAt8ms} vs ${firstStep}`);

    // 30Hz frame (33ms delta) must scroll roughly double the baseline 16.67ms step.
    const before33ms = scrollContainer.scrollTop;
    flushNextFrame(33);
    const stepAt33ms = scrollContainer.scrollTop - before33ms;
    assert.ok(stepAt33ms > firstStep * 1.5, `expected 33ms delta scroll > 150% of baseline, got ${stepAt33ms} vs ${firstStep}`);

    // Moving pointer back into safe center stops continuous auto-scroll rAF scheduling.
    doc.dispatchEvent({ clientX: 100, clientY: 100, ctrlKey: false, pointerId: 3, type: "pointermove" });
    flushNextFrame(16);
    assert.equal(rafQueue.size, 0, "leaving edge zone must stop scheduling idle auto-scroll frames");

    // pointerup cancels any pending rAF and flushes final coordinates synchronously without auto-scrolling.
    doc.dispatchEvent({ clientX: 190, clientY: 190, ctrlKey: false, pointerId: 3, type: "pointermove" });
    assert.equal(rafQueue.size, 1);
    const scrollBeforeUp = scrollContainer.scrollTop;
    doc.dispatchEvent({ clientX: 195, clientY: 195, ctrlKey: false, pointerId: 3, type: "pointerup" });
    assert.equal(rafQueue.size, 0, "pointerup must cancel pending rAF");
    assert.ok(cancelledRafIds.length >= 1, "pending rAF must be cancelled via cancelAnimationFrame");
    assert.equal(scrollContainer.scrollTop, scrollBeforeUp, "pointerup must not trigger edge auto-scroll");
    assert.deepEqual(drops[0].target, { x: 195, y: 195 });

    controller.dispose();
});

test("createTabs enforces tablist/tab ARIA, segmented variant, roving keyboard navigation skipping disabled tabs, XSS safety, and teardown", () => {
    const doc = createMockDocument();
    const abortController = new AbortController();
    const changes = [];

    const tabsHandle = createTabs(doc, {
        activeId: "disabled-mid",
        ariaLabel: "Workspace sections",
        attrs: {
            "ARIA-LABEL": "Spoofed",
            ROLE: "navigation",
            "data-panel": "main",
            onclick: "alert(1)",
        },
        className: "custom-tabs",
        onChange: (id) => changes.push(id),
        signal: abortController.signal,
        tabs: [
            { badge: "3", icon: createSvgIcon(doc, [["circle", { cx: "12", cy: "12", r: "4" }]]), id: "alpha", label: "<b>Alpha</b>" },
            { disabled: true, id: "disabled-mid", label: "Locked" },
            { id: "beta", label: "Beta" },
            { badge: "12", id: "gamma", label: "Gamma" },
        ],
        variant: "segmented",
    });
    doc.body.appendChild(tabsHandle.root);

    assert.equal(tabsHandle.root.getAttribute("role"), "tablist");
    assert.equal(tabsHandle.root.getAttribute("aria-label"), "Workspace sections");
    assert.equal(tabsHandle.root.getAttribute("ROLE"), null);
    assert.equal(tabsHandle.root.getAttribute("ARIA-LABEL"), null);
    assert.equal(tabsHandle.root.getAttribute("onclick"), null);
    assert.equal(tabsHandle.root.getAttribute("data-panel"), "main");
    assert.equal(tabsHandle.root.classList.contains("skit-tabs"), true);
    assert.equal(tabsHandle.root.classList.contains("skit-tabs-segmented"), true);
    assert.equal(tabsHandle.root.classList.contains("custom-tabs"), true);

    // Disabled activeId falls back to first enabled tab ("alpha").
    assert.equal(tabsHandle.getActiveId(), "alpha");
    const buttons = tabsHandle.root.querySelectorAll('[role="tab"]');
    assert.equal(buttons.length, 4);
    assert.equal(buttons[0].getAttribute("aria-selected"), "true");
    assert.equal(buttons[0].getAttribute("tabindex"), "0");
    assert.equal(buttons[0].querySelector(".skit-tab-label").textContent, "<b>Alpha</b>");
    assert.equal(buttons[0].querySelector("b"), null, "tab label must remain inert text");
    assert.equal(buttons[0].querySelector(".skit-tab-badge").textContent, "3");
    assert.equal(buttons[1].disabled, true);
    assert.equal(buttons[1].getAttribute("aria-disabled"), "true");
    assert.equal(buttons[1].getAttribute("tabindex"), "-1");
    assert.equal(buttons[2].getAttribute("aria-selected"), "false");
    assert.equal(buttons[2].getAttribute("tabindex"), "-1");

    // Clicking disabled tab is ignored; clicking enabled tab updates state and emits onChange once.
    buttons[1].click();
    assert.equal(tabsHandle.getActiveId(), "alpha");
    assert.deepEqual(changes, []);

    buttons[2].click();
    assert.equal(tabsHandle.getActiveId(), "beta");
    assert.deepEqual(changes, ["beta"]);
    buttons[2].click();
    assert.deepEqual(changes, ["beta"], "clicking active tab must not emit duplicate onChange");

    // Roving keyboard navigation skips disabled tab and wraps cleanly.
    buttons[0].focus();
    tabsHandle.setActiveId("alpha");
    assert.deepEqual(changes, ["beta"], "programmatic setActiveId must not fire onChange");
    buttons[0].dispatchEvent({ key: "ArrowRight", preventDefault() {}, type: "keydown" });
    assert.equal(tabsHandle.getActiveId(), "beta", "ArrowRight must skip disabled tab");
    assert.equal(doc.activeElement, buttons[2]);

    buttons[2].dispatchEvent({ key: "End", preventDefault() {}, type: "keydown" });
    assert.equal(tabsHandle.getActiveId(), "gamma");
    assert.equal(doc.activeElement, buttons[3]);

    buttons[3].dispatchEvent({ key: "ArrowRight", preventDefault() {}, type: "keydown" });
    assert.equal(tabsHandle.getActiveId(), "alpha", "ArrowRight must wrap from last to first enabled tab");
    assert.equal(doc.activeElement, buttons[0]);

    buttons[0].dispatchEvent({ key: "ArrowLeft", preventDefault() {}, type: "keydown" });
    assert.equal(tabsHandle.getActiveId(), "gamma", "ArrowLeft must wrap from first to last enabled tab");
    assert.equal(doc.activeElement, buttons[3]);

    buttons[3].dispatchEvent({ key: "Home", preventDefault() {}, type: "keydown" });
    assert.equal(tabsHandle.getActiveId(), "alpha");
    assert.equal(doc.activeElement, buttons[0]);
    assert.deepEqual(changes, ["beta", "beta", "gamma", "alpha", "gamma", "alpha"]);

    // Programmatic setActiveId ignores unknown and disabled ids.
    tabsHandle.setActiveId("disabled-mid");
    tabsHandle.setActiveId("non-existent");
    assert.equal(tabsHandle.getActiveId(), "alpha");

    // AbortSignal detaches delegated listeners cleanly.
    abortController.abort();
    buttons[2].click();
    buttons[0].dispatchEvent({ key: "ArrowRight", preventDefault() {}, type: "keydown" });
    assert.equal(tabsHandle.getActiveId(), "alpha");
    assert.equal(changes.length, 6);
    tabsHandle.dispose();

    // All-disabled tabs safely yield null activeId without throwing.
    const allDisabled = createTabs(doc, {
        tabs: [{ disabled: true, id: "only", label: "Only" }],
    });
    assert.equal(allDisabled.getActiveId(), null);
    allDisabled.dispose();
});

test("createProgressBar supports determinate clamping, indeterminate mode, semantic tones, and label updates", () => {
    const doc = createMockDocument();

    // Determinate progress with custom max and semantic tone.
    const bar = createProgressBar(doc, {
        ariaLabel: "Indexing progress",
        attrs: { "data-job": "index", onclick: "alert(1)" },
        className: "custom-progress",
        label: "<b>Indexing</b>",
        max: 200,
        tone: "success",
        value: 50,
    });
    const track = bar.root.querySelector('[role="progressbar"]');
    const fill = bar.root.querySelector(".skit-progress-fill");
    const labelEl = bar.root.querySelector(".skit-progress-label");
    assert.ok(track && fill && labelEl);
    assert.equal(bar.root.classList.contains("skit-progress"), true);
    assert.equal(bar.root.classList.contains("skit-progress-success"), true);
    assert.equal(bar.root.classList.contains("custom-progress"), true);
    assert.equal(bar.root.getAttribute("data-job"), "index");
    assert.equal(bar.root.getAttribute("onclick"), null);
    assert.equal(track.getAttribute("aria-label"), "Indexing progress");
    assert.equal(track.getAttribute("aria-valuemin"), "0");
    assert.equal(track.getAttribute("aria-valuemax"), "200");
    assert.equal(track.getAttribute("aria-valuenow"), "50");
    assert.equal(fill.style.transform, "scaleX(0.25)");
    assert.equal(fill.style.width, "");
    assert.equal(fill.classList.contains("skit-progress-indeterminate"), false);
    assert.equal(labelEl.textContent, "<b>Indexing</b>");
    assert.equal(labelEl.querySelector("b"), null, "progress label must remain inert text");

    // Clamping negative and overflowing values + updating max.
    bar.setValue(-25);
    assert.equal(track.getAttribute("aria-valuenow"), "0");
    assert.equal(fill.style.transform, "scaleX(0)");

    bar.setValue(999);
    assert.equal(track.getAttribute("aria-valuenow"), "200");
    assert.equal(fill.style.transform, "scaleX(1)");

    bar.setValue(3, 4);
    assert.equal(track.getAttribute("aria-valuemax"), "4");
    assert.equal(track.getAttribute("aria-valuenow"), "3");
    assert.equal(fill.style.transform, "scaleX(0.75)");

    // Switching to indeterminate omits aria-valuenow and sets indeterminate class.
    bar.setValue(null);
    assert.equal(track.getAttribute("aria-valuenow"), null);
    assert.equal(fill.style.transform, "");
    assert.equal(fill.classList.contains("skit-progress-indeterminate"), true);

    // Semantic tone transitions do not accumulate stale classes and reject prototype keys.
    bar.setTone("warn");
    assert.equal(bar.root.classList.contains("skit-progress-success"), false);
    assert.equal(bar.root.classList.contains("skit-progress-warn"), true);
    bar.setTone("danger");
    assert.equal(bar.root.classList.contains("skit-progress-warn"), false);
    assert.equal(bar.root.classList.contains("skit-progress-danger"), true);
    bar.setTone(/** @type {any} */ ("__proto__"));
    assert.equal(bar.root.classList.contains("skit-progress-danger"), false);

    // Label toggle hides header when empty and shows when populated.
    bar.setLabel("");
    assert.equal(bar.root.querySelector(".skit-progress-header").hidden, true);
    bar.setLabel("Uploading files");
    assert.equal(bar.root.querySelector(".skit-progress-header").hidden, false);
    assert.equal(labelEl.textContent, "Uploading files");

    // Default omitted value starts indeterminate with max fallback 100 on invalid max.
    const indeterminate = createProgressBar(doc, { max: -10 });
    const indTrack = indeterminate.root.querySelector('[role="progressbar"]');
    const indFill = indeterminate.root.querySelector(".skit-progress-fill");
    assert.equal(indTrack.getAttribute("aria-valuemax"), "100");
    assert.equal(indTrack.getAttribute("aria-valuenow"), null);
    assert.equal(indFill.classList.contains("skit-progress-indeterminate"), true);
});

test("createVirtualList renders only windowed items across 10,000 rows, supports scroll/scrollToIndex/setItems/refresh/emptyState/ResizeObserver, and disposes cleanly", () => {
    const doc = createMockDocument();
    const abortController = new AbortController();
    let resizeCallback = null;
    let resizeDisconnected = false;
    doc.defaultView = {
        ResizeObserver: class MockResizeObserver {
            constructor(cb) {
                resizeCallback = cb;
            }
            observe() {}
            disconnect() {
                resizeDisconnected = true;
                resizeCallback = null;
            }
        },
    };

    const items = Array.from({ length: 10_000 }, (_, index) => ({
        id: `row-${index}`,
        title: `Item #${index}`,
    }));
    const passiveOptionsObserved = [];
    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const node = origCreateElement(tagName);
        if (String(tagName).toLowerCase() === "div") {
            const origAdd = node.addEventListener.bind(node);
            node.addEventListener = (type, handler, opts) => {
                if (type === "scroll") {
                    passiveOptionsObserved.push(opts);
                }
                return origAdd(type, handler, opts);
            };
        }
        return node;
    };

    let renderCalls = 0;
    const list = createVirtualList(doc, {
        ariaLabel: "Large dataset",
        attrs: { ROLE: "presentation", "data-list": "ten-k", onclick: "alert(1)" },
        className: "custom-vlist",
        emptyState: "<img src=x onerror=alert(1)>No rows",
        itemHeight: 32,
        items,
        overscan: 4,
        renderItem(item, index) {
            renderCalls += 1;
            const row = doc.createElement("div");
            row.className = "vlist-item";
            row.setAttribute("data-index", String(index));
            row.textContent = item.title;
            return row;
        },
        signal: abortController.signal,
    });
    doc.createElement = origCreateElement;

    list.root.clientHeight = 320;
    doc.body.appendChild(list.root);
    list.refresh();

    assert.equal(list.root.getAttribute("role"), "list");
    assert.equal(list.root.getAttribute("aria-label"), "Large dataset");
    assert.equal(list.root.getAttribute("ROLE"), null);
    assert.equal(list.root.getAttribute("onclick"), null);
    assert.equal(list.root.getAttribute("data-list"), "ten-k");
    assert.equal(list.root.classList.contains("skit-virtual-list"), true);
    assert.equal(list.root.classList.contains("custom-vlist"), true);
    assert.equal(
        passiveOptionsObserved.some((opts) => opts && opts.passive === true),
        true,
        "virtual list must register passive scroll listener"
    );

    const spacer = list.root.querySelector(".skit-virtual-list-spacer");
    const viewport = list.root.querySelector(".skit-virtual-list-items");
    assert.equal(spacer.style.height, "320000px");
    assert.deepEqual(list.getVisibleRange(), { endIndex: 13, startIndex: 0 });
    assert.equal(viewport.children.length, 14, "must render only windowed subset, never 10,000 DOM nodes");
    assert.equal(viewport.style.transform, "translateY(0px)");
    assert.equal(viewport.children[0].textContent, "Item #0");

    // Scrolling updates window and transform without touching off-screen rows.
    list.root.scrollTop = 3200;
    list.root.dispatchEvent({ type: "scroll" });
    assert.deepEqual(list.getVisibleRange(), { endIndex: 113, startIndex: 96 });
    assert.equal(viewport.style.transform, "translateY(3072px)");
    assert.equal(viewport.children.length, 18);
    assert.equal(viewport.children[0].getAttribute("data-index"), "96");
    assert.equal(viewport.children[viewport.children.length - 1].getAttribute("data-index"), "113");

    // scrollToIndex positions scrollTop and clamps out-of-range indices safely.
    list.scrollToIndex(500);
    assert.equal(list.root.scrollTop, 16000);
    assert.equal(list.getVisibleRange().startIndex, 496);
    assert.equal(list.getVisibleRange().endIndex, 513);

    list.scrollToIndex(99_999);
    assert.equal(list.root.scrollTop, 10_000 * 32 - 320);
    assert.equal(list.getVisibleRange().endIndex, 9999);

    list.scrollToIndex(-10);
    assert.equal(list.root.scrollTop, 0);
    assert.equal(list.getVisibleRange().startIndex, 0);

    const callsBeforeRefresh = renderCalls;
    list.refresh();
    assert.ok(renderCalls > callsBeforeRefresh, "refresh() must re-render visible window");

    // ResizeObserver expands visible window cleanly when container grows.
    list.root.clientHeight = 640;
    resizeCallback?.([]);
    assert.deepEqual(list.getVisibleRange(), { endIndex: 23, startIndex: 0 });

    // Empty items displays inert emptyState without HTML parsing.
    list.setItems([]);
    const emptyNode = list.root.querySelector(".skit-virtual-list-empty");
    assert.ok(emptyNode && emptyNode.hidden === false);
    assert.equal(emptyNode.textContent, "<img src=x onerror=alert(1)>No rows");
    assert.equal(emptyNode.querySelector("img"), null, "string emptyState must remain inert text");
    assert.equal(viewport.children.length, 0);
    assert.deepEqual(list.getVisibleRange(), { endIndex: -1, startIndex: 0 });

    // Re-populating items hides emptyState and renders new items.
    list.setItems([{ id: "only", title: "Restored" }]);
    assert.equal(emptyNode.hidden, true);
    assert.equal(viewport.children.length, 1);
    assert.equal(viewport.children[0].textContent, "Restored");

    // Invalid itemHeight / overscan fall back safely to defaults (32 / 4).
    const fallbackList = createVirtualList(doc, {
        itemHeight: Number.NaN,
        items: Array.from({ length: 100 }, (_, i) => i),
        overscan: -5,
        renderItem: (n) => {
            const el = doc.createElement("div");
            el.textContent = String(n);
            return el;
        },
    });
    assert.equal(fallbackList.root.querySelector(".skit-virtual-list-spacer").style.height, "3200px");
    fallbackList.dispose();

    // Disposal disconnects ResizeObserver and detaches scroll listener.
    list.dispose();
    assert.equal(resizeDisconnected, true);
    assert.equal(list.root.listenerCount(), 0);
    list.setItems([{ id: "after", title: "Ignored" }]);
    assert.equal(viewport.children.length, 0);
    abortController.abort();
});

test("regression: isEditableTarget respects nested contenteditable=false islands while preserving form inputs", () => {
    const doc = createMockDocument();

    const outerEditable = doc.createElement("div");
    outerEditable.setAttribute("contenteditable", "true");
    outerEditable.isContentEditable = true;

    const nonEditableIsland = doc.createElement("span");
    nonEditableIsland.setAttribute("contenteditable", "false");
    nonEditableIsland.isContentEditable = false;

    const islandButton = doc.createElement("button");
    islandButton.isContentEditable = false;
    const islandButtonText = doc.createTextNode("X");
    islandButton.appendChild(islandButtonText);

    const islandInput = doc.createElement("input");
    islandInput.isContentEditable = false;
    const islandTextarea = doc.createElement("textarea");
    islandTextarea.isContentEditable = false;
    const islandSelect = doc.createElement("select");
    islandSelect.isContentEditable = false;

    const nestedEditableAgain = doc.createElement("span");
    nestedEditableAgain.setAttribute("contenteditable", "true");
    nestedEditableAgain.isContentEditable = true;
    const deepText = doc.createTextNode("editable again");
    nestedEditableAgain.appendChild(deepText);

    nonEditableIsland.append(
        islandButton,
        islandInput,
        islandTextarea,
        islandSelect,
        nestedEditableAgain
    );
    outerEditable.appendChild(nonEditableIsland);

    assert.equal(isEditableTarget(nonEditableIsland), false);
    assert.equal(isEditableTarget(islandButton), false);
    assert.equal(isEditableTarget(islandButtonText), false);
    assert.equal(isEditableTarget(islandInput), true);
    assert.equal(isEditableTarget(islandTextarea), true);
    assert.equal(isEditableTarget(islandSelect), true);
    assert.equal(isEditableTarget(deepText), true);

    // Mock DOM case where isContentEditable is undefined and only attributes exist.
    const attrOuter = doc.createElement("div");
    attrOuter.setAttribute("contenteditable", "true");
    const attrIsland = doc.createElement("span");
    attrIsland.setAttribute("contenteditable", "false");
    const attrButton = doc.createElement("button");
    attrIsland.appendChild(attrButton);
    attrOuter.appendChild(attrIsland);
    assert.equal(isEditableTarget(attrIsland), false);
    assert.equal(isEditableTarget(attrButton), false);

    // SVG node inside contenteditable=false island must not skip past the non-editable boundary.
    const islandSvgPath = doc.createElementNS(SVG_NAMESPACE, "path");
    attrIsland.appendChild(islandSvgPath);
    assert.equal(isEditableTarget(islandSvgPath), false);
});

test("regression: createVirtualList skips scroll/layout reads and DOM writes on repeated empty-list scroll", () => {
    const doc = createMockDocument();
    const list = createVirtualList(doc, {
        emptyState: "Nothing here",
        itemHeight: 32,
        items: [],
        renderItem: () => doc.createElement("div"),
    });

    let scrollTopReads = 0;
    let clientHeightReads = 0;
    let replaceChildrenCalls = 0;
    const viewport = list.root.querySelector(".skit-virtual-list-items");
    const originalReplaceChildren = viewport.replaceChildren.bind(viewport);
    viewport.replaceChildren = (...nodes) => {
        replaceChildrenCalls += 1;
        return originalReplaceChildren(...nodes);
    };
    Object.defineProperty(list.root, "scrollTop", {
        configurable: true,
        get() {
            scrollTopReads += 1;
            return 0;
        },
        set() {},
    });
    Object.defineProperty(list.root, "clientHeight", {
        configurable: true,
        get() {
            clientHeightReads += 1;
            return 320;
        },
        set() {},
    });

    list.root.dispatchEvent({ type: "scroll" });
    list.root.dispatchEvent({ type: "scroll" });

    assert.equal(scrollTopReads, 0, "empty virtual list scroll must not read scrollTop");
    assert.equal(clientHeightReads, 0, "empty virtual list scroll must not read clientHeight");
    assert.equal(replaceChildrenCalls, 0, "empty virtual list scroll must skip redundant DOM clears");
    list.dispose();
});

test("overlay_service enforces modal aria-labelledby, Tab wrap, Escape focus restore, and popover scroll/resize/onClose parity", () => {
    const doc = createMockDocument();
    const resizeListeners = new Set();
    const globalObject = {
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
    const overlay = createOverlayService({ documentObject: doc, globalObject });

    const triggerButton = doc.createElement("button");
    triggerButton.textContent = "Launch modal";
    doc.body.appendChild(triggerButton);
    triggerButton.focus();
    assert.ok(doc.activeElement === triggerButton);

    const firstInput = doc.createElement("input");
    const lastButton = doc.createElement("button");
    lastButton.textContent = "Confirm";
    const modalHandle = overlay.showCustomModal({
        body(container) {
            container.append(firstInput, lastButton);
            lastButton.focus();
        },
        title: "Accessible dialog",
    });

    const dialogNode = doc.body.querySelector('[role="dialog"]');
    const titleNode = doc.body.querySelector(".skit-dialog-title");
    assert.ok(dialogNode !== null && titleNode !== null);
    assert.ok(titleNode.id.length > 0, "modal title must receive generated id");
    assert.equal(dialogNode.getAttribute("aria-labelledby"), titleNode.id);

    const forwardTab = doc.dispatchEvent({ key: "Tab", shiftKey: false, type: "keydown" });
    assert.equal(forwardTab.defaultPrevented, true);
    assert.ok(doc.activeElement === firstInput, "Tab at last focusable element must wrap to first");

    const backwardTab = doc.dispatchEvent({ key: "Tab", shiftKey: true, type: "keydown" });
    assert.equal(backwardTab.defaultPrevented, true);
    assert.ok(doc.activeElement === lastButton, "Shift+Tab at first focusable element must wrap to last");

    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(overlay.isModalOpen(), false);
    assert.ok(doc.activeElement === triggerButton, "Escape must restore focus to triggerButton");
    modalHandle.close();

    // Popover reposition on scroll/resize, close on detached anchor, focus restore, and onClose callback.
    const anchor = doc.createElement("button");
    anchor.setBoundingRect({ bottom: 100, height: 30, left: 40, right: 120, top: 70, width: 80 });
    doc.body.appendChild(anchor);
    anchor.focus();

    let onCloseCalls = 0;
    const popInnerBtn = doc.createElement("button");
    const popHandle = overlay.showPopover({
        anchor,
        ariaLabel: "Actions",
        mount(container) {
            container.appendChild(popInnerBtn);
            popInnerBtn.focus();
        },
        onClose() {
            onCloseCalls += 1;
        },
    });
    const popoverNode = doc.body.querySelector(".skit-popover");
    assert.ok(popoverNode !== null);
    assert.equal(popoverNode.style.top, "106px");

    anchor.setBoundingRect({ bottom: 180, height: 30, left: 60, right: 140, top: 150, width: 80 });
    doc.dispatchEvent({ type: "scroll" });
    assert.equal(popoverNode.style.top, "186px", "scroll must reposition popover");

    anchor.setBoundingRect({ bottom: 240, height: 30, left: 90, right: 170, top: 210, width: 80 });
    for (const listener of [...resizeListeners]) {
        listener({ type: "resize" });
    }
    assert.equal(popoverNode.style.top, "246px", "resize must reposition popover");

    doc.dispatchEvent({ key: "Escape", type: "keydown" });
    assert.equal(overlay.isPopoverOpen(), false);
    assert.equal(onCloseCalls, 1, "onClose must be invoked when local popover closes");
    assert.ok(doc.activeElement === anchor, "closing popover must restore focus to anchor");
    assert.equal(resizeListeners.size, 0, "resize listener must detach on close");
    popHandle.close();

    // Detaching anchor while open closes popover on subsequent scroll.
    let detachedCloseCalls = 0;
    overlay.showPopover({
        anchor,
        ariaLabel: "Detachable",
        mount() {},
        onClose() {
            detachedCloseCalls += 1;
        },
    });
    anchor.remove();
    doc.dispatchEvent({ type: "scroll" });
    assert.equal(overlay.isPopoverOpen(), false, "detached anchor must close popover on scroll");
    assert.equal(detachedCloseCalls, 1);
    overlay.dispose();
});

test("createVirtualList coalesces scroll updates via requestAnimationFrame and reuses overlapping row DOM nodes", () => {
    const doc = createMockDocument();
    /** @type {Map<number, Function>} */
    const scheduledFrames = new Map();
    let nextFrameId = 1;
    const cancelledFrames = [];
    doc.defaultView = {
        cancelAnimationFrame(frameId) {
            cancelledFrames.push(frameId);
            scheduledFrames.delete(frameId);
        },
        requestAnimationFrame(callback) {
            const frameId = nextFrameId;
            nextFrameId += 1;
            scheduledFrames.set(frameId, callback);
            return frameId;
        },
    };
    const flushFrames = () => {
        const entries = [...scheduledFrames.entries()];
        scheduledFrames.clear();
        for (const [, callback] of entries) {
            callback(16);
        }
    };

    const renderedIndices = [];
    const items = Array.from({ length: 100 }, (_, index) => ({ label: `Row ${index}` }));
    const list = createVirtualList(doc, {
        itemHeight: 32,
        items,
        overscan: 2,
        renderItem(item, index) {
            renderedIndices.push(index);
            const row = doc.createElement("div");
            row.setAttribute("data-index", String(index));
            row.textContent = item.label;
            return row;
        },
    });
    list.root.clientHeight = 160; // 5 visible rows + overscan 2 -> [0..6]
    doc.body.appendChild(list.root);
    list.refresh();

    const viewport = list.root.querySelector(".skit-virtual-list-items");
    assert.deepEqual(list.getVisibleRange(), { endIndex: 6, startIndex: 0 });
    const initialRowNodesByIndex = new Map();
    for (const child of viewport.children) {
        initialRowNodesByIndex.set(Number(child.getAttribute("data-index")), child);
    }

    // Multiple burst scroll events coalesce into a single rAF frame.
    renderedIndices.length = 0;
    list.root.scrollTop = 32;
    list.root.dispatchEvent({ type: "scroll" });
    list.root.scrollTop = 64;
    list.root.dispatchEvent({ type: "scroll" });
    list.root.scrollTop = 96; // firstVisible=3, lastVisible=7, overscan=2 -> [1..9]
    list.root.dispatchEvent({ type: "scroll" });

    assert.equal(scheduledFrames.size, 1, "scroll bursts must coalesce into one rAF callback");
    assert.deepEqual(
        list.getVisibleRange(),
        { endIndex: 6, startIndex: 0 },
        "scroll must wait for scheduled rAF before updating DOM"
    );

    flushFrames();
    assert.deepEqual(list.getVisibleRange(), { endIndex: 9, startIndex: 1 });
    assert.deepEqual(
        renderedIndices,
        [7, 8, 9],
        "overlapping rows [1..6] must be reused without invoking renderItem again"
    );
    for (const child of viewport.children) {
        const rowIndex = Number(child.getAttribute("data-index"));
        if (initialRowNodesByIndex.has(rowIndex)) {
            assert.ok(
                child === initialRowNodesByIndex.get(rowIndex),
                `overlapping row ${rowIndex} must retain exact DOM node identity across scroll`
            );
        }
    }

    // refresh() clears cache and re-renders visible rows with fresh DOM nodes.
    const row5BeforeRefresh = viewport.children.find(
        (child) => child.getAttribute("data-index") === "5"
    );
    renderedIndices.length = 0;
    list.refresh();
    assert.equal(renderedIndices.length, 9);
    const row5AfterRefresh = viewport.children.find(
        (child) => child.getAttribute("data-index") === "5"
    );
    assert.ok(
        row5AfterRefresh !== row5BeforeRefresh,
        "refresh() must clear cached nodes and re-render visible rows"
    );

    // setItems() synchronously updates visible rows without waiting for rAF.
    renderedIndices.length = 0;
    list.setItems(Array.from({ length: 100 }, (_, index) => ({ label: `Updated ${index}` })));
    assert.equal(viewport.children[0].textContent, "Updated 1");
    assert.equal(renderedIndices.length, 9);

    // dispose() cancels any pending rAF callback.
    list.root.scrollTop = 160;
    list.root.dispatchEvent({ type: "scroll" });
    assert.equal(scheduledFrames.size, 1);
    list.dispose();
    assert.equal(cancelledFrames.length, 1, "dispose() must cancel pending scroll rAF");
    assert.equal(scheduledFrames.size, 0);
});

test("createVirtualList coalesces ResizeObserver bursts via rAF and cancels pending resize frame on dispose", () => {
    const doc = createMockDocument();
    /** @type {Map<number, Function>} */
    const scheduledFrames = new Map();
    const cancelledFrames = [];
    let nextFrameId = 1;
    let resizeCallback = null;
    doc.defaultView = {
        ResizeObserver: class MockResizeObserver {
            constructor(cb) {
                resizeCallback = cb;
            }
            observe() {}
            disconnect() {
                resizeCallback = null;
            }
        },
        cancelAnimationFrame(id) {
            cancelledFrames.push(id);
            scheduledFrames.delete(id);
        },
        requestAnimationFrame(cb) {
            const id = nextFrameId++;
            scheduledFrames.set(id, cb);
            return id;
        },
    };
    const flushFrames = () => {
        for (const [id, cb] of [...scheduledFrames.entries()]) {
            scheduledFrames.delete(id);
            cb(16);
        }
    };

    const list = createVirtualList(doc, {
        itemHeight: 32,
        items: Array.from({ length: 100 }, (_, i) => `Row ${i}`),
        overscan: 1,
        renderItem(label) {
            return createElement(doc, "div", { textContent: label });
        },
    });
    list.root.clientHeight = 96; // 3 rows + overscan 1 -> [0..3]
    list.refresh();
    assert.deepEqual(list.getVisibleRange(), { endIndex: 3, startIndex: 0 });

    // Burst ResizeObserver events coalesce into a single rAF.
    list.root.clientHeight = 160;
    resizeCallback?.([]);
    list.root.clientHeight = 256; // 8 rows + overscan 1 -> [0..8]
    resizeCallback?.([]);
    assert.equal(scheduledFrames.size, 1, "ResizeObserver burst must coalesce into one rAF");
    assert.deepEqual(list.getVisibleRange(), { endIndex: 3, startIndex: 0 });

    flushFrames();
    assert.deepEqual(list.getVisibleRange(), { endIndex: 8, startIndex: 0 });

    // Dispose cancels pending ResizeObserver rAF.
    list.root.clientHeight = 320;
    resizeCallback?.([]);
    assert.equal(scheduledFrames.size, 1);
    list.dispose();
    assert.equal(cancelledFrames.length, 1, "dispose() must cancel pending resize rAF");
    assert.equal(scheduledFrames.size, 0);
});

test("createSearchInput supports size sm, monochrome SVG icon, debounce, clear button, Escape stopPropagation, and disposal", async () => {
    const doc = createMockDocument();
    const inputEvents = [];
    const changeEvents = [];
    let clearCount = 0;
    const controller = new AbortController();

    const search = createSearchInput(doc, {
        ariaLabel: "Filter notes",
        attrs: { "data-search": "notes", onclick: "alert(1)" },
        className: "custom-search",
        clearLabel: "Reset query",
        debounceMs: 15,
        onChange: (val) => changeEvents.push(val),
        onClear: () => {
            clearCount += 1;
        },
        onInput: (val) => inputEvents.push(val),
        placeholder: "Search...",
        signal: controller.signal,
        size: "sm",
        title: "Search notes",
        value: "",
    });

    assert.equal(search.root.classList.contains("skit-search-input"), true);
    assert.equal(search.root.classList.contains("skit-search-input-sm"), true);
    assert.equal(search.root.classList.contains("custom-search"), true);
    assert.equal(search.root.getAttribute("data-search"), "notes");
    assert.equal(search.root.getAttribute("onclick"), null);
    assert.equal(search.root.querySelector(".skit-search-input-icon") !== null, true);
    assert.equal(search.input.classList.contains("skit-search-input-field"), true);
    assert.equal(search.input.type, "search");
    assert.equal(search.input.getAttribute("aria-label"), "Filter notes");
    assert.equal(search.clearButton.classList.contains("skit-search-input-clear"), true);
    assert.equal(search.clearButton.getAttribute("aria-label"), "Reset query");
    assert.equal(search.clearButton.hidden, true, "clear button must be hidden when empty");

    // Empty Escape must NOT stopPropagation.
    let emptyEscStopped = false;
    search.input.dispatchEvent({
        key: "Escape",
        preventDefault() {},
        stopPropagation() {
            emptyEscStopped = true;
        },
        type: "keydown",
    });
    assert.equal(emptyEscStopped, false, "Escape when empty must not stopPropagation");

    // Typing shows clear button and coalesces debounced onInput.
    search.input.value = "a";
    search.input.dispatchEvent({ type: "input" });
    search.input.value = "alpha";
    search.input.dispatchEvent({ type: "input" });
    assert.equal(search.clearButton.hidden, false);
    assert.equal(search.getValue(), "alpha");
    assert.deepEqual(inputEvents, [], "debounced onInput must not fire synchronously");

    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.deepEqual(inputEvents, ["alpha"]);

    // Non-empty Escape clears, stops propagation, and fires onClear + onInput + onChange.
    let nonEmptyEscStopped = false;
    search.input.dispatchEvent({
        key: "Escape",
        preventDefault() {},
        stopPropagation() {
            nonEmptyEscStopped = true;
        },
        type: "keydown",
    });
    assert.equal(nonEmptyEscStopped, true, "Escape when non-empty must call stopPropagation");
    assert.equal(search.getValue(), "");
    assert.equal(search.clearButton.hidden, true);
    assert.equal(clearCount, 1);
    assert.deepEqual(inputEvents, ["alpha", ""]);
    assert.deepEqual(changeEvents, [""]);

    // Programmatic setValue updates input & clear visibility without firing callbacks.
    search.setValue("beta");
    assert.equal(search.getValue(), "beta");
    assert.equal(search.clearButton.hidden, false);
    assert.deepEqual(inputEvents, ["alpha", ""]);

    // Clicking clear button clears value and focuses input.
    search.clearButton.click();
    assert.equal(search.getValue(), "");
    assert.equal(search.clearButton.hidden, true);
    assert.equal(clearCount, 2);

    // AbortSignal cancels pending debounce and removes listeners cleanly.
    search.input.value = "pending";
    search.input.dispatchEvent({ type: "input" });
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(inputEvents.includes("pending"), false, "abort must cancel pending debounce");
    assert.equal(search.input.listenerCount(), 0);
    assert.equal(search.clearButton.listenerCount(), 0);
    search.dispose();
});

test("createKeyValueList, createChipList, createStatusPill, and compact modifiers emit exact STRAT-UI contracts", () => {
    const doc = createMockDocument();

    // 1. createKeyValueList
    const copied = [];
    const kv = createKeyValueList(doc, {
        attrs: { "data-kv": "meta", onclick: "alert(1)" },
        className: "custom-kv",
        compact: true,
        items: [
            {
                copyLabel: "Copy ID",
                copyValue: "9kLmNpQrSt",
                label: "Entity ID",
                mono: true,
                onCopy: (val) => copied.push(val),
                tabular: true,
                title: "Base62 ID",
                tone: "accent",
                value: "<b>9kLmNpQrSt</b>",
            },
            { label: "Status", tone: "success", value: "Healthy" },
        ],
    });
    assert.equal(kv.root.tagName, "DL");
    assert.equal(kv.root.classList.contains("skit-kv-list"), true);
    assert.equal(kv.root.classList.contains("skit-kv-list-compact"), true);
    assert.equal(kv.root.classList.contains("custom-kv"), true);
    assert.equal(kv.root.getAttribute("data-kv"), "meta");
    assert.equal(kv.root.getAttribute("onclick"), null);

    const rows = kv.root.querySelectorAll(".skit-kv-row");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].querySelector(".skit-kv-term")?.textContent, "Entity ID");
    const val0 = rows[0].querySelector(".skit-kv-value");
    assert.equal(val0?.classList.contains("skit-mono"), true);
    assert.equal(val0?.classList.contains("skit-tabular"), true);
    assert.equal(val0?.classList.contains("skit-kv-tone-accent"), true);
    assert.equal(val0?.querySelector("b") === null, true, "value string must stay inert text");
    const copyBtn = rows[0].querySelector(".skit-kv-copy-btn");
    assert.equal(copyBtn !== null, true);
    copyBtn?.click();
    assert.deepEqual(copied, ["9kLmNpQrSt"]);
    assert.equal(rows[1].querySelector(".skit-kv-value")?.classList.contains("skit-kv-tone-success"), true);
    assert.equal(rows[1].querySelector(".skit-kv-copy-btn") === null, true);

    kv.setItems([{ label: "Errors", tone: "danger", value: 3 }]);
    assert.equal(kv.root.querySelectorAll(".skit-kv-row").length, 1);
    assert.equal(kv.root.querySelector(".skit-kv-value")?.classList.contains("skit-kv-tone-danger"), true);

    // 2. createChipList
    const selectedIds = [];
    const removedIds = [];
    const chipSignal = new AbortController();
    const chips = createChipList(doc, {
        ariaLabel: "Tags",
        emptyLabel: "No tags",
        items: [
            { active: true, count: 12, id: "tag-a", label: "#work", removable: true, tone: "accent" },
            { id: "tag-b", label: "#home", removable: false, tone: "template" },
            { id: "tag-c", label: "#extra", tone: "warn" },
        ],
        maxVisible: 2,
        onRemove: (id) => removedIds.push(id),
        onSelect: (id) => selectedIds.push(id),
        signal: chipSignal.signal,
    });
    assert.equal(chips.root.classList.contains("skit-chip-list"), true);
    assert.equal(chips.root.getAttribute("aria-label"), "Tags");
    const overflowEl = chips.root.querySelector(".skit-chip-overflow");
    assert.equal(overflowEl?.textContent, "+1");

    const chipA = chips.root.querySelector('[data-chip-id="tag-a"]');
    assert.equal(chipA?.tagName, "SPAN", "removable chip must avoid nested <button> inside <button>");
    assert.equal(chipA?.classList.contains("skit-chip-active"), true);
    assert.equal(chipA?.classList.contains("skit-chip-tone-accent"), true);
    assert.equal(chipA?.querySelector(".skit-chip-label")?.textContent, "#work");
    assert.equal(chipA?.querySelector(".skit-chip-count")?.textContent, "12");
    const removeBtnA = chipA?.querySelector(".skit-chip-remove");
    assert.equal(removeBtnA !== null, true);
    removeBtnA?.click();
    assert.deepEqual(removedIds, ["tag-a"]);
    assert.deepEqual(selectedIds, [], "clicking remove button must not also fire onSelect");

    const chipB = chips.root.querySelector('[data-chip-id="tag-b"]');
    assert.equal(chipB?.tagName, "BUTTON");
    assert.equal(chipB?.classList.contains("skit-chip-tone-template"), true);
    chipB?.click();
    assert.deepEqual(selectedIds, ["tag-b"]);

    chips.setItems([]);
    assert.equal(chips.root.textContent, "No tags");
    chipSignal.abort();

    // 3. createStatusPill (interactive button vs static span)
    let pillClicks = 0;
    const interactivePill = createStatusPill(doc, {
        ariaLabel: "Sync status",
        count: 4,
        label: "Conflicts",
        onClick: () => {
            pillClicks += 1;
        },
        tone: "warn",
    });
    assert.equal(interactivePill.root.tagName, "BUTTON");
    assert.equal(interactivePill.root.classList.contains("skit-status-pill"), true);
    assert.equal(interactivePill.root.classList.contains("skit-status-pill-interactive"), true);
    assert.equal(interactivePill.root.classList.contains("skit-status-pill-tone-warn"), true);
    assert.equal(interactivePill.root.querySelector(".skit-status-pill-dot") !== null, true);
    assert.equal(interactivePill.root.querySelector(".skit-status-pill-label")?.textContent, "Conflicts");
    assert.equal(interactivePill.root.querySelector(".skit-status-pill-count")?.textContent, "4");
    interactivePill.root.click();
    assert.equal(pillClicks, 1);

    interactivePill.setLabel("Synced");
    interactivePill.setCount(null);
    interactivePill.setTone("success");
    assert.equal(interactivePill.root.querySelector(".skit-status-pill-label")?.textContent, "Synced");
    assert.equal(interactivePill.root.querySelector(".skit-status-pill-count")?.hidden, true);
    assert.equal(interactivePill.root.classList.contains("skit-status-pill-tone-warn"), false);
    assert.equal(interactivePill.root.classList.contains("skit-status-pill-tone-success"), true);

    const staticPill = createStatusPill(doc, { label: "Offline", tone: "neutral" });
    assert.equal(staticPill.root.tagName, "SPAN");
    assert.equal(staticPill.root.classList.contains("skit-status-pill-interactive"), false);
    assert.equal(staticPill.root.classList.contains("skit-status-pill-tone-neutral"), true);

    // 4. Compact modifiers on existing builders
    const smInput = createInput(doc, { size: "sm" });
    assert.equal(smInput.classList.contains("skit-input-sm"), true);
    const mdInput = createInput(doc, { size: "md" });
    assert.equal(mdInput.classList.contains("skit-input-sm"), false);

    const smSelect = createSelect(doc, { options: [{ label: "One", value: "1" }], size: "sm" });
    assert.equal(smSelect.classList.contains("skit-select-sm"), true);

    const compactToolbar = createToolbar(doc, { compact: true, left: "Tools" });
    assert.equal(compactToolbar.classList.contains("skit-toolbar-compact"), true);

    const compactEmpty = createEmptyState(doc, { compact: true, title: "Nothing here" });
    assert.equal(compactEmpty.classList.contains("skit-empty-state-compact"), true);
});

test("defineNomElement uses Boolean(context.nom.isEditing) for chrome fallback and forwards enter/ctrl-enter commitMode", () => {
    const doc = createMockDocument();
    const fakeGlobal = {
        HTMLElement: doc.createElement("div").constructor,
        customElements: doc.customElements,
    };
    const chromeCalls = [];
    const commitCalls = [];

    STRATOMICON_UI.dom.defineNomElement(
        "strat-nom-editing-check",
        {
            chrome: "framed",
            commitMode: /** @type {any} */ ("ctrl-enter"),
            mount() {},
        },
        fakeGlobal
    );
    STRATOMICON_UI.dom.defineNomElement(
        "strat-nom-enter-commit",
        {
            chrome: "framed",
            commitMode: /** @type {any} */ ("enter"),
            mount() {},
        },
        fakeGlobal
    );

    const CtrlEnterCtor = doc.customElements.get("strat-nom-editing-check");
    const el = new CtrlEnterCtor("strat-nom-editing-check", doc);
    el.setPluginContext({
        nom: {
            isEditing: false,
            mode: "edit",
            onRegisterCardChrome: (c) => chromeCalls.push(c),
            onRegisterCommitMode: (m) => commitCalls.push(m),
        },
    });
    assert.deepEqual(
        chromeCalls,
        ["framed"],
        "explicit isEditing: false must take precedence over legacy mode: edit"
    );
    assert.deepEqual(commitCalls, ["ctrl-enter"]);

    el.updateNomContext({
        isEditing: true,
        onRegisterCardChrome: (c) => chromeCalls.push(c),
        onRegisterCommitMode: (m) => commitCalls.push(m),
    });
    assert.deepEqual(chromeCalls, ["framed", "default"]);

    const EnterCtor = doc.customElements.get("strat-nom-enter-commit");
    const enterEl = new EnterCtor("strat-nom-enter-commit", doc);
    const enterCommits = [];
    enterEl.setPluginContext({
        nom: {
            isEditing: false,
            onRegisterCommitMode: (m) => enterCommits.push(m),
        },
    });
    assert.deepEqual(enterCommits, ["enter"]);
});

test("overlay_service focuses custom/shortcuts modals, defaults popover role to dialog, positions once post-mount, and coalesces scroll/resize via rAF", () => {
    const doc = createMockDocument();
    const triggerButton = doc.createElement("button");
    doc.body.appendChild(triggerButton);
    triggerButton.focus();

    let nextFrameId = 1;
    /** @type {Map<number, () => void>} */
    const scheduledFrames = new Map();
    const canceledFrameIds = [];
    const resizeListeners = new Set();
    const fakeGlobal = {
        addEventListener(type, fn) {
            if (type === "resize") {
                resizeListeners.add(fn);
            }
        },
        cancelAnimationFrame(id) {
            canceledFrameIds.push(id);
            scheduledFrames.delete(id);
        },
        innerHeight: 800,
        innerWidth: 1200,
        removeEventListener(type, fn) {
            if (type === "resize") {
                resizeListeners.delete(fn);
            }
        },
        requestAnimationFrame(cb) {
            const id = nextFrameId++;
            scheduledFrames.set(id, cb);
            return id;
        },
    };
    const overlay = createOverlayService({ documentObject: doc, globalObject: fakeGlobal });

    // 1. showCustomModal focuses first focusable descendant.
    const modalBtn = doc.createElement("button");
    modalBtn.textContent = "Action";
    const modalHandle = overlay.showCustomModal({
        body(container) {
            container.appendChild(modalBtn);
        },
        title: "Custom",
    });
    assert.equal(doc.activeElement === modalBtn, true, "showCustomModal must focus first focusable descendant");
    modalHandle.close();

    // 2. showShortcutsModal (no focusable descendants) focuses the dialog itself.
    const shortcutsHandle = overlay.showShortcutsModal("Shortcuts", [
        { items: [{ description: "Close", keys: ["Escape"] }], title: "General" },
    ]);
    const shortcutsDialog = doc.body.querySelector(".skit-dialog");
    assert.equal(
        doc.activeElement === shortcutsDialog,
        true,
        "showShortcutsModal must move initial focus onto .skit-dialog"
    );
    shortcutsHandle.close();

    // 3. openLocalPopover defaults role to "dialog", positions ONCE after mount, and coalesces scroll/resize in rAF.
    const anchor = doc.createElement("button");
    let rectReads = 0;
    anchor.setBoundingRect({ bottom: 100, height: 30, left: 40, right: 120, top: 70, width: 80 });
    const origGetRect = anchor.getBoundingClientRect.bind(anchor);
    anchor.getBoundingClientRect = () => {
        rectReads += 1;
        return origGetRect();
    };
    doc.body.appendChild(anchor);

    const popHandle = overlay.showPopover({
        anchor,
        ariaLabel: "Inspector",
        mount(container) {
            assert.equal(
                rectReads,
                0,
                "openLocalPopover must not position before spec.mount completes"
            );
            container.setBoundingRect({ bottom: 80, height: 80, left: 0, right: 160, top: 0, width: 160 });
        },
    });
    const popoverNode = doc.body.querySelector(".skit-popover");
    assert.equal(popoverNode?.getAttribute("role"), "dialog");
    assert.equal(rectReads, 1, "openLocalPopover must position exactly once after mount");

    // Burst of scroll + resize events schedules only ONE rAF frame.
    anchor.setBoundingRect({ bottom: 220, height: 30, left: 40, right: 120, top: 190, width: 80 });
    doc.dispatchEvent({ type: "scroll" });
    doc.dispatchEvent({ type: "scroll" });
    for (const listener of [...resizeListeners]) {
        listener({ type: "resize" });
    }
    assert.equal(scheduledFrames.size, 1, "burst scroll/resize must coalesce into one rAF");
    assert.equal(popoverNode?.style.top, "106px", "popover must not reposition synchronously before rAF fires");
    const [frameId, runFrame] = [...scheduledFrames.entries()][0];
    scheduledFrames.delete(frameId);
    runFrame();
    assert.equal(popoverNode?.style.top, "226px", "popover must reposition when rAF executes");

    // Closing while a rAF is pending cancels the animation frame.
    doc.dispatchEvent({ type: "scroll" });
    assert.equal(scheduledFrames.size, 1);
    popHandle.close();
    assert.equal(scheduledFrames.size, 0);
    assert.equal(canceledFrameIds.length, 1, "close() must cancel pending rAF reposition");

    // Explicit spec.role overrides default "dialog".
    const menuPop = overlay.showPopover({
        anchor,
        mount() {},
        role: /** @type {any} */ ("menu"),
    });
    assert.equal(doc.body.querySelector(".skit-popover")?.getAttribute("role"), "menu");
    menuPop.close();
    overlay.dispose();
});

test("createVirtualList defers range commit on renderItem throw, guards style writes, and batches contiguous insertions with DocumentFragment", () => {
    const doc = createMockDocument();
    let shouldThrow = false;
    const list = createVirtualList(doc, {
        itemHeight: 20,
        items: Array.from({ length: 50 }, (_, index) => `row-${index}`),
        overscan: 0,
        renderItem(item, index) {
            if (shouldThrow && index === 12) {
                throw new Error("boom");
            }
            const row = doc.createElement("div");
            row.textContent = item;
            return row;
        },
    });
    list.root.clientHeight = 100;
    list.refresh();
    assert.deepEqual(list.getVisibleRange(), { endIndex: 4, startIndex: 0 });

    // Track spacer.style.height writes across scroll (same total height must NOT rewrite style.height).
    const spacer = list.root.querySelector(".skit-virtual-list-spacer");
    let spacerHeightWrites = 0;
    let currentSpacerHeight = spacer.style.height;
    Object.defineProperty(spacer.style, "height", {
        configurable: true,
        get: () => currentSpacerHeight,
        set: (value) => {
            spacerHeightWrites += 1;
            currentSpacerHeight = value;
        },
    });

    // Instrument viewport.insertBefore & appendChild to verify contiguous DocumentFragment batching.
    const viewport = list.root.querySelector(".skit-virtual-list-items");
    let fragmentInsertCalls = 0;
    viewport.insertBefore = function mockInsertBefore(node, refNode) {
        if (node.nodeType === 11) {
            fragmentInsertCalls += 1;
        }
        const childrenToInsert = node.nodeType === 11 ? [...node.childNodes] : [node];
        for (const child of childrenToInsert) {
            if (child.parentNode) {
                child.parentNode.removeChild(child);
            }
            child.parentNode = this;
        }
        const refIndex = refNode === null ? this.childNodes.length : this.childNodes.indexOf(refNode);
        this.childNodes.splice(refIndex < 0 ? this.childNodes.length : refIndex, 0, ...childrenToInsert);
        return node;
    };
    const origAppendChild = viewport.appendChild.bind(viewport);
    viewport.appendChild = (node) => {
        if (node.nodeType === 11) {
            fragmentInsertCalls += 1;
        }
        return origAppendChild(node);
    };

    // Scroll down by 3 rows -> 3 contiguous new rows must batch into ONE DocumentFragment append!
    list.root.scrollTop = 60;
    list.root.dispatchEvent({ type: "scroll" });
    assert.equal(spacerHeightWrites, 0, "scrolling within same item count must not rewrite spacer.style.height");
    assert.equal(fragmentInsertCalls, 1, "contiguous inserted rows must batch via one DocumentFragment");
    assert.deepEqual(list.getVisibleRange(), { endIndex: 7, startIndex: 3 });

    // Throwing renderItem must NOT commit the failed range, so retrying after fix renders cleanly!
    shouldThrow = true;
    list.root.scrollTop = 200; // target range 10..14 (throws at 12)
    assert.throws(() => list.root.dispatchEvent({ type: "scroll" }), /boom/);
    assert.notDeepEqual(list.getVisibleRange(), { endIndex: 14, startIndex: 10 });

    shouldThrow = false;
    list.root.dispatchEvent({ type: "scroll" });
    assert.deepEqual(list.getVisibleRange(), { endIndex: 14, startIndex: 10 });
    assert.equal(viewport.children.length, 5);
    list.dispose();
});

test("stratomicon-ui.css transitions .skit-progress-fill with composite-only transform (not layout width)", () => {
    const css = readFileSync(
        new URL("../../frontend/stratomicon-ui/stratomicon-ui.css", import.meta.url),
        "utf8"
    );
    const fillMatch = css.match(/\.skit-progress-fill\s*\{([^}]*)\}/);
    assert.equal(fillMatch !== null, true);
    const block = fillMatch[1];
    assert.equal(block.includes("width: 100%;"), true);
    assert.equal(block.includes("transform-origin: left center;"), true);
    assert.equal(block.includes("transition: transform 140ms ease, background-color 140ms ease;"), true);
    assert.equal(block.includes("transition: width"), false);
});

test("defineNomElement exposes trimMemory() delegating to mounted handle and spec hook while isolating errors and disconnect", () => {
    const doc = createMockDocument();
    const fakeGlobal = {
        HTMLElement: doc.createElement("div").constructor,
        customElements: doc.customElements,
    };
    const calls = [];
    let shouldThrowMounted = false;
    const defined = STRATOMICON_UI.dom.defineNomElement(
        "strat-test-trim-el",
        {
            mount(_host, context) {
                return {
                    dispose() {
                        calls.push("dispose");
                    },
                    trimMemory() {
                        calls.push(`mounted:${context.pluginId}`);
                        if (shouldThrowMounted) {
                            throw new Error("mounted-trim-fail");
                        }
                    },
                };
            },
            trimMemory(_host, context) {
                calls.push(`spec:${context.pluginId}`);
            },
        },
        fakeGlobal
    );
    assert.equal(defined, true);

    const element = doc.createElement("strat-test-trim-el");
    assert.equal(typeof element.trimMemory, "function");

    // Calling trimMemory before setPluginContext is a safe no-op.
    element.trimMemory();
    assert.deepEqual(calls, []);

    const abortController = new AbortController();
    element.setPluginContext({ pluginId: "ext-trim-test", signal: abortController.signal });
    element.trimMemory();
    assert.deepEqual(calls, ["mounted:ext-trim-test", "spec:ext-trim-test"]);

    // Error thrown by mounted.trimMemory must not block spec.trimMemory.
    calls.length = 0;
    shouldThrowMounted = true;
    element.trimMemory();
    assert.deepEqual(calls, ["mounted:ext-trim-test", "spec:ext-trim-test"]);

    // After disconnectedCallback, trimMemory is a safe no-op.
    calls.length = 0;
    element.disconnectedCallback();
    element.trimMemory();
    assert.deepEqual(calls, ["dispose"]);
});

test("overlay.choose toggles apply-to-all via switch label click and renders zero raw checkboxes", async () => {
    const doc = createMockDocument();
    const overlay = createOverlayService({
        documentObject: doc,
        globalObject: { innerHeight: 800, innerWidth: 1200 },
    });
    const promise = overlay.choose({
        applyToAllLabel: "Apply to all conflicts",
        choices: [
            { id: "overwrite", label: "Overwrite", variant: "primary" },
            { id: "skip", label: "Skip" },
        ],
        title: "Conflict",
    });
    assert.equal(doc.body.querySelector('input[type="checkbox"]') === null, true);
    const labelInfo = doc.body.querySelector(".skit-choice-apply-all .skit-toggle-info");
    const toggleBtn = doc.body.querySelector("[data-skit-choice-apply-all]");
    assert.ok(labelInfo);
    assert.ok(toggleBtn);
    labelInfo.click();
    assert.equal(toggleBtn.getAttribute("aria-checked"), "true");
    doc.body.querySelector('[data-skit-choice="overwrite"]').click();
    assert.deepEqual(await promise, { actionId: "overwrite", applyToAll: true });
    overlay.dispose();
});
