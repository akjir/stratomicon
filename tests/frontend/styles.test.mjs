// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { buildSandboxFrameDocument } from "../../frontend/plugin-host/sandbox_bootstrap.js";
import {
    EXPECTED_SHELL_STYLESHEETS,
    extractLinkedShellStylesheets,
    readShellStylesheet,
} from "./helpers/shell_styles.mjs";

const APP_BASE_CSS_URL = new URL("../../plugins/core/app-docs/ui/app-docs.css", import.meta.url);
const APP_BASE_DOM_URL = new URL("../../plugins/core/app-docs/ui/workspace_dom.js", import.meta.url);
const APP_LOG_CSS_URL = new URL("../../plugins/core/app-log/ui/app-log.css", import.meta.url);
const APP_MEDIA_CSS_URL = new URL("../../plugins/core/app-media/ui/app-media.css", import.meta.url);
const APP_SYNC_CSS_URL = new URL("../../plugins/core/app-sync/ui/app-sync.css", import.meta.url);
const APP_GALLERY_CSS_URL = new URL("../../plugins/core/app-gallery/ui/app-gallery.css", import.meta.url);
const APP_GRAPH_CSS_URL = new URL("../../plugins/core/app-graph/ui/app-graph.css", import.meta.url);
const APP_TABLE_CSS_URL = new URL("../../plugins/core/app-table/ui/app-table.css", import.meta.url);
const INDEX_HTML_URL = new URL("../../frontend/index.html", import.meta.url);
const MODALS_CSS_URL = new URL("../../frontend/styles/modals.css", import.meta.url);
const OVERLAYS_CSS_URL = new URL("../../frontend/styles/overlays.css", import.meta.url);
const PRIMITIVES_CSS_URL = new URL("../../frontend/styles/primitives.css", import.meta.url);
const STRATOMICON_UI_CSS_URL = new URL(
    "../../frontend/stratomicon-ui/stratomicon-ui.css",
    import.meta.url
);
const TILE_SHELL_CSS_URL = new URL("../../frontend/styles/tile_shell.css", import.meta.url);
const TOKENS_CSS_URL = new URL("../../frontend/styles/tokens.css", import.meta.url);
const VIEWS_CSS_URL = new URL("../../frontend/styles/views.css", import.meta.url);
const WINDOW_SHELL_CSS_URL = new URL("../../frontend/styles/window_shell.css", import.meta.url);
const SHELL_LAYOUT_ONLY_TOKENS = new Set(["--topbar-height", "--ribbon-width"]);

const BLOCK_CARD_RULE_PATTERN = /(?:^|\n)\.block-card\s*\{([^}]*)\}/;
const BLOCK_DRAG_GUTTER_RULE_PATTERN = /(?:^|\n)\.block-drag-gutter\s*\{([^}]*)\}/;
const BLOCK_INSERT_GUTTER_RULE_PATTERN = /(?:^|\n)\.block-insert-gutter\s*\{([^}]*)\}/;
const BLOCK_INSERT_HANDLE_RULE_PATTERN = /(?:^|\n)\.block-insert-handle\s*\{([^}]*)\}/;
const BLOCK_INSERT_PICKER_RULE_PATTERN = /(?:^|\n)\.block-insert-picker\s*\{([^}]*)\}/;
const BLOCK_REORDER_HANDLE_RULE_PATTERN = /(?:^|\n)\.block-reorder-handle\s*\{([^}]*)\}/;
const ERROR_BANNER_RULE_PATTERN = /(?:^|\n)\.error-banner\s*\{([^}]*)\}/;
const HOVER_NONE_MEDIA_PATTERN = /@media\s*\(hover:\s*none\)\s*\{([\s\S]*?\n)\}/;
const LIGHT_THEME_BLOCK_PATTERN = /html\[data-theme="light"\]\s*\{([^}]*)\}/;
const MAX_WIDTH_900_MEDIA_PATTERN = /@media\s*\(max-width:\s*900px\)\s*\{([\s\S]*?\n)\}/;
const MAX_WIDTH_PX_PATTERN = /max-width:\s*(\d+)px;/;
const MIN_HEIGHT_PX_PATTERN = /min-height:\s*(\d+)px;/;
const PADDING_THREE_VALUE_PATTERN = /padding:\s*(\d+)px\s+(\d+)px\s+(\d+)px;/;
const RAW_NOM_EDITOR_RULE_PATTERN = /(?:^|\r?\n\r?\n)\.raw-nom-editor\s*\{([^}]*)\}/;
const RAW_TEXT_HEADER_RULE_PATTERN = /(?:^|\n)\.raw-text-header\s*\{([^}]*)\}/;
const RAW_TOOLBAR_RULE_PATTERN = /(?:^|\n)\.raw-toolbar\s*\{([^}]*)\}/;
const ROOT_BLOCK_PATTERN = /:root\s*\{([^}]*)\}/;
const SELECT_INPUT_CLASS_PATTERN = /\bclass="[^"]*\bselect-input\b[^"]*"/;
const SELECT_OPTION_BLOCK_PATTERN =
    /\.select-input\s+option\s*,\s*\.select-input\s+optgroup\s*\{([^}]*)\}/;
const SELECT_RULE_BLOCK_PATTERN = /(?:^|\n)\.select-input\s*\{([^}]*)\}/;
const SELECT_TAG_PATTERN = /<select\b([^>]*)>/g;
const WORKSPACE_CANVAS_RULE_PATTERN = /(?:^|\n)\.workspace-canvas\s*\{([^}]*)\}/;
const WORKSPACE_SCROLL_FILL_BODY_RULE_PATTERN =
    /(?:^|\n)\.workspace-scroll-fill\s*>\s*\.workspace-body\s*\{([^}]*)\}/;
const WORKSPACE_SCROLL_FILL_CANVAS_RULE_PATTERN =
    /(?:^|\n)\.workspace-scroll-fill\s+\.workspace-canvas\s*\{([^}]*)\}/;
const WORKSPACE_SCROLL_FILL_PANES_RULE_PATTERN =
    /(?:^|\n)\.workspace-scroll-fill\s+\.raw-pane\s*,\s*\n\.workspace-scroll-fill\s+\.raw-text-file-pane\s*,\s*\n\.workspace-scroll-fill\s+\.raw-text-view\s*\{([^}]*)\}/;
const WORKSPACE_SCROLL_FILL_RULE_PATTERN = /(?:^|\n)\.workspace-scroll-fill\s*\{([^}]*)\}/;
const WORKSPACE_SCROLL_RULE_PATTERN = /(?:^|\n)\.workspace-scroll\s*\{([^}]*)\}/;

/**
 * Extracts the declaration body of a CSS rule matching the supplied pattern.
 *
 * @param {string} stylesheet
 * @param {RegExp} pattern
 * @param {string} description
 * @returns {string}
 */
function extractRuleBody(stylesheet, pattern, description) {
    const match = stylesheet.match(pattern);
    assert.ok(match !== null, `expected CSS rule for ${description}`);
    return match[1];
}

test("theme roots declare color-scheme and themed select chevron tokens for dark and light modes", () => {
    const stylesheet = readShellStylesheet();

    const darkRootBody = extractRuleBody(stylesheet, ROOT_BLOCK_PATTERN, ":root dark theme");
    assert.ok(
        darkRootBody.includes("color-scheme: dark;"),
        ":root must declare color-scheme: dark for native controls and scrollbars"
    );
    assert.ok(
        darkRootBody.includes('--select-chevron: url("data:image/svg+xml,'),
        ":root must define --select-chevron data URI for dark theme"
    );

    const lightThemeBody = extractRuleBody(
        stylesheet,
        LIGHT_THEME_BLOCK_PATTERN,
        'html[data-theme="light"]'
    );
    assert.ok(
        lightThemeBody.includes("color-scheme: light;"),
        'html[data-theme="light"] must declare color-scheme: light'
    );
    assert.ok(
        lightThemeBody.includes('--select-chevron: url("data:image/svg+xml,'),
        'html[data-theme="light"] must override --select-chevron for light theme'
    );
});

test("select controls opt out of WebKitGTK native menulist painting and theme dropdown options", () => {
    const stylesheet = readShellStylesheet();

    const selectBody = extractRuleBody(stylesheet, SELECT_RULE_BLOCK_PATTERN, ".select-input");
    assert.ok(
        selectBody.includes("-webkit-appearance: none;"),
        ".select-input must disable WebKitGTK native menulist widget painting"
    );
    assert.ok(
        selectBody.includes("appearance: none;"),
        ".select-input must set standard appearance: none"
    );
    assert.ok(
        selectBody.includes("background-color: var(--surface);"),
        ".select-input must preserve themed surface background color"
    );
    assert.ok(
        selectBody.includes("background-image: var(--select-chevron);"),
        ".select-input must render themed custom chevron icon"
    );
    assert.ok(
        selectBody.includes("padding-right:"),
        ".select-input must reserve right padding for the custom chevron"
    );
    assert.ok(
        selectBody.includes("text-overflow: ellipsis;"),
        ".select-input must truncate long option labels cleanly"
    );

    const optionBody = extractRuleBody(
        stylesheet,
        SELECT_OPTION_BLOCK_PATTERN,
        ".select-input option, .select-input optgroup"
    );
    assert.ok(
        optionBody.includes("background-color: var(--surface);"),
        "select options must use themed surface background"
    );
    assert.ok(
        optionBody.includes("color: var(--text);"),
        "select options must use themed foreground text color"
    );
});

test("all static select elements in index.html use the themed select-input class", () => {
    const markup = readFileSync(INDEX_HTML_URL, "utf8");
    const matches = Array.from(markup.matchAll(SELECT_TAG_PATTERN));
    assert.ok(matches.length >= 1, "expected at least one static select element in index.html");

    for (let i = 0; i < matches.length; i += 1) {
        const attributes = matches[i][1];
        assert.ok(
            SELECT_INPUT_CLASS_PATTERN.test(attributes),
            `select element #${i + 1} in index.html must include class="select-input"`
        );
    }
});

test("main view header exposes single Display/Edit toggle, Raw toggle, and persistent Delete while omitting manual Save and Discard controls", () => {
    const markup = readFileSync(INDEX_HTML_URL, "utf8");
    const appBaseDom = readFileSync(APP_BASE_DOM_URL, "utf8");
    const stylesheet = `${readShellStylesheet()}\n${readFileSync(APP_BASE_CSS_URL, "utf8")}`;

    for (const removedId of [
        "mode-display-button",
        "mode-edit-button",
        "save-active-button",
        "save-state-badge",
        "discard-changes-button",
        "edit-pane",
    ]) {
        assert.equal(
            markup.includes(removedId) || appBaseDom.includes(removedId),
            false,
            `shell and app-base must remove ${removedId}`
        );
    }

    for (const preservedId of [
        "history-back-button",
        "history-forward-button",
        "doc-path-button",
        "doc-kind-badge",
        "doc-id-badge",
        "mode-toggle-button",
        "mode-raw-button",
        "delete-doc-button",
        "confirm-delete-button",
        "cancel-delete-button",
    ]) {
        assert.ok(
            appBaseDom.includes(preservedId),
            `app-base workspace_dom.js must include ${preservedId} in the view header row`
        );
    }

    for (const removedSelector of [
        ".save-state-pill",
        ".edit-meta-card",
        ".edit-meta-grid",
        ".link-insert-bar",
        ".syntax-preview-strip",
        ".workspace-tab-dirty-dot",
    ]) {
        assert.equal(
            stylesheet.includes(removedSelector),
            false,
            `stylesheets must remove unused selector ${removedSelector}`
        );
    }
});

test("workspace canvas widens blocks by 5 to 10 percent while keeping them strictly centered", () => {
    const stylesheet = readFileSync(APP_BASE_CSS_URL, "utf8");

    const canvasBody = extractRuleBody(
        stylesheet,
        WORKSPACE_CANVAS_RULE_PATTERN,
        ".workspace-canvas"
    );
    const widthMatch = canvasBody.match(MAX_WIDTH_PX_PATTERN);
    assert.ok(widthMatch !== null, ".workspace-canvas must declare a pixel max-width");
    const maxWidthPx = Number(widthMatch[1]);
    assert.ok(
        maxWidthPx >= 882 && maxWidthPx <= 924,
        `.workspace-canvas max-width (${maxWidthPx}px) must be 5% to 10% wider than 840px`
    );
    assert.ok(
        canvasBody.includes("margin: 0 auto;"),
        ".workspace-canvas must remain centered via margin: 0 auto"
    );

    const scrollBody = extractRuleBody(
        stylesheet,
        WORKSPACE_SCROLL_RULE_PATTERN,
        ".workspace-scroll"
    );
    const paddingMatch = scrollBody.match(PADDING_THREE_VALUE_PATTERN);
    assert.ok(
        paddingMatch !== null,
        ".workspace-scroll must use symmetric horizontal padding so centered blocks never shift"
    );
    const horizontalPaddingPx = Number(paddingMatch[2]);
    assert.ok(
        horizontalPaddingPx >= 32,
        `.workspace-scroll horizontal padding (${horizontalPaddingPx}px) must accommodate the outer left drag handle`
    );
});

test("block reorder handle sits in an absolute outer left gutter and reveals on block hover", () => {
    const stylesheet = readFileSync(APP_BASE_CSS_URL, "utf8");

    const cardBody = extractRuleBody(
        stylesheet,
        BLOCK_CARD_RULE_PATTERN,
        ".block-card"
    );
    assert.ok(
        cardBody.includes("position: relative;"),
        ".block-card must establish a positioning context for the outer drag gutter"
    );

    const gutterBody = extractRuleBody(
        stylesheet,
        BLOCK_DRAG_GUTTER_RULE_PATTERN,
        ".block-drag-gutter"
    );
    assert.ok(
        gutterBody.includes("position: absolute;"),
        ".block-drag-gutter must be positioned out of layout flow so blocks remain centered"
    );
    assert.ok(
        gutterBody.includes("right: 100%;"),
        ".block-drag-gutter must attach flush to the left outer edge of the block card"
    );

    const handleBody = extractRuleBody(
        stylesheet,
        BLOCK_REORDER_HANDLE_RULE_PATTERN,
        ".block-reorder-handle"
    );
    assert.ok(
        handleBody.includes("opacity: 0;"),
        ".block-reorder-handle must stay hidden until hovered or focused"
    );
    assert.ok(
        handleBody.includes("cursor: grab;"),
        ".block-reorder-handle must show grab cursor"
    );
    assert.ok(
        handleBody.includes("touch-action: none;"),
        ".block-reorder-handle must disable touch scroll hijacking during mobile drags"
    );
    assert.ok(
        stylesheet.includes(".block-card:hover .block-reorder-handle"),
        "stylesheet must reveal .block-reorder-handle on .block-card:hover"
    );
    assert.ok(
        stylesheet.includes(".block-card-drop-before::before") &&
            stylesheet.includes(".block-card-drop-after::after"),
        "stylesheet must define top and bottom drop-target indicator lines"
    );

    const touchMediaBody = extractRuleBody(
        stylesheet,
        HOVER_NONE_MEDIA_PATTERN,
        "@media (hover: none)"
    );
    assert.ok(
        touchMediaBody.includes(".block-reorder-handle"),
        "touch devices without hover must keep .block-reorder-handle accessible"
    );
});

test("block insert handle mirrors drag handle in an outer right gutter and styles inline block picker with Tier 2 tokens", () => {
    const stylesheet = readFileSync(APP_BASE_CSS_URL, "utf8");

    const gutterBody = extractRuleBody(
        stylesheet,
        BLOCK_INSERT_GUTTER_RULE_PATTERN,
        ".block-insert-gutter"
    );
    assert.ok(
        gutterBody.includes("position: absolute;"),
        ".block-insert-gutter must be positioned out of layout flow so blocks remain centered"
    );
    assert.ok(
        gutterBody.includes("left: 100%;"),
        ".block-insert-gutter must attach flush to the right outer edge of the block card"
    );

    const handleBody = extractRuleBody(
        stylesheet,
        BLOCK_INSERT_HANDLE_RULE_PATTERN,
        ".block-insert-handle"
    );
    assert.ok(
        handleBody.includes("opacity: 0;"),
        ".block-insert-handle must stay hidden until hovered, focused, or active"
    );
    assert.ok(
        stylesheet.includes(".block-card:hover .block-insert-handle"),
        "stylesheet must reveal .block-insert-handle on .block-card:hover"
    );

    const pickerBody = extractRuleBody(
        stylesheet,
        BLOCK_INSERT_PICKER_RULE_PATTERN,
        ".block-insert-picker"
    );
    assert.ok(
        pickerBody.includes("border: 1px solid var(--accent);") &&
            pickerBody.includes("background: var(--surface);"),
        ".block-insert-picker must use Tier 2 semantic surface and accent tokens"
    );

    const touchMediaBody = extractRuleBody(
        stylesheet,
        HOVER_NONE_MEDIA_PATTERN,
        "@media (hover: none)"
    );
    assert.ok(
        touchMediaBody.includes(".block-insert-handle"),
        "touch devices without hover must keep .block-insert-handle accessible"
    );
});

test("raw editor fills remaining viewport height with matching bottom window gap on desktop and compact screens", () => {
    const shellStyles = readShellStylesheet();
    const appBaseStyles = readFileSync(APP_BASE_CSS_URL, "utf8");
    const stylesheet = `${shellStyles}\n${appBaseStyles}`;

    const scrollBody = extractRuleBody(
        stylesheet,
        WORKSPACE_SCROLL_RULE_PATTERN,
        ".workspace-scroll"
    );
    const scrollPadding = scrollBody.match(PADDING_THREE_VALUE_PATTERN);
    assert.ok(scrollPadding !== null, ".workspace-scroll must define 3-value padding");

    const fillBody = extractRuleBody(
        stylesheet,
        WORKSPACE_SCROLL_FILL_RULE_PATTERN,
        ".workspace-scroll-fill"
    );
    assert.ok(
        fillBody.includes("display: flex;") && fillBody.includes("flex-direction: column;"),
        ".workspace-scroll-fill must establish a vertical flex column"
    );
    const fillPadding = fillBody.match(PADDING_THREE_VALUE_PATTERN);
    assert.ok(fillPadding !== null, ".workspace-scroll-fill must define explicit 3-value padding");
    assert.equal(
        Number(fillPadding[1]),
        Number(scrollPadding[1]),
        ".workspace-scroll-fill top padding must match .workspace-scroll top padding"
    );
    assert.equal(
        Number(fillPadding[2]),
        Number(scrollPadding[2]),
        ".workspace-scroll-fill horizontal padding must match .workspace-scroll horizontal padding"
    );
    assert.equal(
        Number(fillPadding[3]),
        Number(fillPadding[1]),
        ".workspace-scroll-fill bottom gap must match top gap cleanly at the window edge"
    );

    const fillWorkspaceBody = extractRuleBody(
        stylesheet,
        WORKSPACE_SCROLL_FILL_BODY_RULE_PATTERN,
        ".workspace-scroll-fill > .workspace-body"
    );
    assert.ok(
        fillWorkspaceBody.includes("flex: 1 0 auto;") && fillWorkspaceBody.includes("min-height: 0;"),
        ".workspace-scroll-fill > .workspace-body must grow to fill height without collapsing"
    );

    const fillCanvasBody = extractRuleBody(
        stylesheet,
        WORKSPACE_SCROLL_FILL_CANVAS_RULE_PATTERN,
        ".workspace-scroll-fill .workspace-canvas"
    );
    assert.ok(
        fillCanvasBody.includes("display: flex;") &&
            fillCanvasBody.includes("flex-direction: column;") &&
            fillCanvasBody.includes("flex: 1 0 auto;"),
        ".workspace-scroll-fill .workspace-canvas must propagate flex height to raw panes"
    );

    const fillPanesBody = extractRuleBody(
        stylesheet,
        WORKSPACE_SCROLL_FILL_PANES_RULE_PATTERN,
        ".workspace-scroll-fill raw panes"
    );
    assert.ok(
        fillPanesBody.includes("flex: 1 0 auto;") && fillPanesBody.includes("min-height: 0;"),
        "raw panes inside .workspace-scroll-fill must stretch to full container height"
    );

    const rawEditorBody = extractRuleBody(
        stylesheet,
        RAW_NOM_EDITOR_RULE_PATTERN,
        ".raw-nom-editor"
    );
    assert.ok(
        rawEditorBody.includes("flex: 1 1 0;"),
        ".raw-nom-editor must flex-grow to consume remaining pane height"
    );
    assert.ok(
        rawEditorBody.includes("resize: none;"),
        ".raw-nom-editor must disable manual drag-resize handle when auto-expanding to viewport"
    );
    const minHeightMatch = rawEditorBody.match(MIN_HEIGHT_PX_PATTERN);
    assert.ok(minHeightMatch !== null, ".raw-nom-editor must define a minimum height safeguard");
    const minHeightPx = Number(minHeightMatch[1]);
    assert.ok(
        minHeightPx >= 180 && minHeightPx <= 280,
        `.raw-nom-editor min-height (${minHeightPx}px) must stay usable on small windows without forcing overflow`
    );

    for (const [pattern, label] of [
        [RAW_TOOLBAR_RULE_PATTERN, ".raw-toolbar"],
        [ERROR_BANNER_RULE_PATTERN, ".error-banner"],
        [RAW_TEXT_HEADER_RULE_PATTERN, ".raw-text-header"],
    ]) {
        const body = extractRuleBody(stylesheet, pattern, label);
        assert.ok(
            body.includes("flex-shrink: 0;"),
            `${label} must set flex-shrink: 0 so chrome never squashes when editor fills height`
        );
    }

    const compactMediaBody = extractRuleBody(
        appBaseStyles,
        MAX_WIDTH_900_MEDIA_PATTERN,
        "@media (max-width: 900px) in app-base.css"
    );
    const compactScrollMatch = compactMediaBody.match(/\.workspace-scroll\s*\{([^}]*)\}/);
    const compactFillMatch = compactMediaBody.match(/\.workspace-scroll-fill\s*\{([^}]*)\}/);
    assert.ok(compactScrollMatch !== null, "compact media query must style .workspace-scroll");
    assert.ok(compactFillMatch !== null, "compact media query must override .workspace-scroll-fill");
    const compactScrollPadding = compactScrollMatch[1].match(PADDING_THREE_VALUE_PATTERN);
    const compactFillPadding = compactFillMatch[1].match(PADDING_THREE_VALUE_PATTERN);
    assert.ok(compactScrollPadding !== null && compactFillPadding !== null);
    assert.equal(
        Number(compactFillPadding[1]),
        Number(compactScrollPadding[1]),
        "compact .workspace-scroll-fill top padding must match compact .workspace-scroll"
    );
    assert.equal(
        Number(compactFillPadding[2]),
        Number(compactScrollPadding[2]),
        "compact .workspace-scroll-fill horizontal padding must match compact .workspace-scroll"
    );
    assert.equal(
        Number(compactFillPadding[3]),
        Number(compactFillPadding[1]),
        "compact .workspace-scroll-fill bottom gap must match compact top gap"
    );
});

test("Tile Shell Top Bar CSS aligns workspace strip, active switcher pill, and desktop OS controls cleanly", () => {
    const shellStyles = readShellStylesheet();
    const tokensCss = readFileSync(TOKENS_CSS_URL, "utf8");
    assert.ok(
        shellStyles.includes(".tile-topbar") && shellStyles.includes(".tile-workspace-strip"),
        "tile_shell.css must define .tile-topbar and .tile-workspace-strip"
    );
    assert.ok(
        shellStyles.includes(".tile-os-window-controls") &&
            shellStyles.includes(".tile-os-ctrl-btn"),
        "tile_shell.css must style integrated desktop OS window controls"
    );
    assert.ok(
        shellStyles.includes(".tile-ws-pill[aria-selected=\"true\"]"),
        "tile_shell.css must style active workspace pills"
    );
    assert.ok(
        shellStyles.includes(".tile-topbar-icon-group") &&
            shellStyles.includes(".tile-topbar-utility-group") &&
            shellStyles.includes('.tile-topbar-icon-btn[aria-pressed="true"]') &&
            shellStyles.includes('.tile-topbar-icon-btn[data-auto-max="true"]') &&
            shellStyles.includes(".tile-topbar-icon-btn:focus-visible"),
        "tile_shell.css must style grouped Top Bar icon controls and their active/auto-max/focus states"
    );
    assert.equal(
        shellStyles.includes(".tile-topbar-pill-btn") ||
            shellStyles.includes(".tile-topbar-pill-label") ||
            shellStyles.includes(".tile-ribbon-desktop-only"),
        false,
        "tile_shell.css must remove retired Top Bar pill and Ribbon desktop-only balance rules"
    );
    assert.ok(
        tokensCss.includes('html:not([data-motion="no-preference"]) *') &&
            !tokensCss.includes(".tile-topbar-pill-btn"),
        "tokens.css must apply scoped universal reduced-motion suppression without removed .tile-topbar-pill-btn"
    );
});

test("Tile Shell CSS styles BSP split gutters, per-window drawer resize handles, and active iframe drag shields", () => {
    const shellStyles = readShellStylesheet();

    const gutterBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-split-gutter\s*\{([^}]*)\}/,
        ".tile-split-gutter"
    );
    assert.ok(
        gutterBody.includes("touch-action: none;"),
        ".tile-split-gutter must disable touch scrolling during pointer drags"
    );

    const drawerHandleBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-drawer-resize-handle\s*\{([^}]*)\}/,
        ".tile-drawer-resize-handle"
    );
    assert.ok(
        drawerHandleBody.includes("cursor: col-resize;") &&
            drawerHandleBody.includes("touch-action: none;"),
        ".tile-drawer-resize-handle must advertise column resize cursor and touch-action: none"
    );
    assert.ok(
        shellStyles.includes("body.tile-is-dragging iframe") &&
            shellStyles.includes("pointer-events: none;"),
        "active tiling drag must guard embedded frames against stealing pointer events"
    );
});

test("Tile Ribbon highlights active plugin window launchers with accent state and left/bottom indicator bar", () => {
    const shellStyles = readShellStylesheet();
    const activeRibbonBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-ribbon-btn\[aria-pressed="true"\]\s*\{([^}]*)\}/,
        '.tile-ribbon-btn[aria-pressed="true"]'
    );
    assert.ok(
        activeRibbonBody.includes("color: var(--accent);") &&
            activeRibbonBody.includes("background: var(--accent-soft);"),
        "active ribbon window launcher must use accent highlight styling"
    );
    assert.ok(
        shellStyles.includes('.tile-ribbon-btn[aria-pressed="true"]::before') &&
            shellStyles.includes(
                '.tile-app-shell[data-ribbon-placement="bottom"] .tile-ribbon-btn[aria-pressed="true"]::before'
            ),
        "active ribbon launchers must render an accent indicator on both desktop left and mobile bottom placements"
    );
});

test("disabled side panel toggle buttons stay grayed out and settings navigation styles plugin option dividers", () => {
    const shellStyles = readShellStylesheet();
    assert.ok(
        shellStyles.includes(".icon-btn:disabled"),
        "shell styles must dim disabled icon buttons such as unavailable panel toggles"
    );
    assert.ok(
        shellStyles.includes('.icon-btn[aria-pressed="true"]:not(:disabled)'),
        "pressed state highlight must not apply to disabled icon buttons"
    );
    assert.ok(
        shellStyles.includes(".settings-nav-subheading"),
        "settings navigation must style the plugin options section heading"
    );
});

test("Obsidian-style vault switcher popover, enlarged hero logo, and unified Plugins view CSS match theme tokens", () => {
    const shellStyles = readShellStylesheet();
    for (const requiredSelector of [
        ".vault-switcher-popover",
        ".vault-modal-overlay",
        ".vault-modal-overlay.vault-modal-required",
        'html[data-window-frame="custom"] .vault-modal-overlay.vault-modal-required',
        ".vault-modal-dialog",
        ".vault-manager-sidebar",
        ".vault-manager-logo",
        ".vault-manager-card",
        ".vault-manager-language-row",
        ".btn-accent-solid",
        ".toggle-switch",
        ".plugins-policy-list",
        ".plugins-panel",
        ".plugins-search-row",
        ".plugin-row-card",
        ".plugin-row-details",
        ".plugin-row-card-expanded",
    ]) {
        assert.ok(
            shellStyles.includes(requiredSelector),
            `styles.css must define ${requiredSelector}`
        );
    }

    const logoBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.vault-manager-logo\s*\{([^}]*)\}/,
        ".vault-manager-logo"
    );
    const widthMatch = logoBody.match(/width:\s*(\d+)px;/);
    const heightMatch = logoBody.match(/height:\s*(\d+)px;/);
    assert.ok(widthMatch !== null && heightMatch !== null, ".vault-manager-logo must define pixel dimensions");
    assert.ok(
        Number(widthMatch[1]) >= 112 && Number(heightMatch[1]) >= 112,
        `.vault-manager-logo (${widthMatch[1]}x${heightMatch[1]}) must be substantially enlarged like Obsidian`
    );

    for (const removedSelector of [".vault-drawer", ".plugins-toolbar", ".plugin-card-header"]) {
        assert.equal(
            shellStyles.includes(removedSelector),
            false,
            `styles.css must remove legacy unused ${removedSelector} rules`
        );
    }
});

test("resting heading blocks render borderless and backgroundless with harmonious H1 to H6 scale and tabular numbers", () => {
    const appBaseStyles = readFileSync(APP_BASE_CSS_URL, "utf8");

    const restingHeadingBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.block-card-resting\.block-card-heading\s*\{([^}]*)\}/,
        ".block-card-resting.block-card-heading"
    );
    assert.ok(
        restingHeadingBody.includes("background: transparent;") &&
            restingHeadingBody.includes("border-color: transparent;") &&
            restingHeadingBody.includes("box-shadow: none;"),
        "resting heading block must have no background, border, or box shadow"
    );

    const restingHeadingHoverBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.block-card-resting\.block-card-heading:hover\s*\{([^}]*)\}/,
        ".block-card-resting.block-card-heading:hover"
    );
    assert.ok(
        restingHeadingHoverBody.includes("background: transparent;") &&
            restingHeadingHoverBody.includes("border-color: transparent;") &&
            restingHeadingHoverBody.includes("box-shadow: none;"),
        "resting heading hover state must remain borderless and backgroundless"
    );

    const editingBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.block-card-editing\s*\{([^}]*)\}/,
        ".block-card-editing"
    );
    assert.ok(
        editingBody.includes("border-color: var(--accent);") &&
            editingBody.includes("background: var(--surface);"),
        ".block-card-editing must keep standard edit box chrome"
    );

    const expectedLevels = [
        { level: 1, margin: "20px 0 4px", muted: false, size: "20px", weight: "650" },
        { level: 2, margin: "16px 0 3px", muted: false, size: "17px", weight: "620" },
        { level: 3, margin: "12px 0 2px", muted: false, size: "15px", weight: "600" },
        { level: 4, margin: "10px 0 1px", muted: false, size: "14px", weight: "600" },
        { level: 5, margin: "8px 0 1px", muted: true, size: "13px", weight: "600" },
        { level: 6, margin: "6px 0 1px", muted: true, size: "12px", weight: "600" },
    ];
    for (const spec of expectedLevels) {
        const spacingBody = extractRuleBody(
            appBaseStyles,
            new RegExp(`(?:^|\\n)\\.block-card-resting\\.block-card-heading\\.heading-level-${spec.level}\\s*\\{([^}]*)\\}`),
            `.block-card-resting.block-card-heading.heading-level-${spec.level}`
        );
        assert.ok(
            spacingBody.includes(`margin: ${spec.margin};`),
            `H${spec.level} resting heading spacing must match ${spec.margin}`
        );

        const titleBody = extractRuleBody(
            appBaseStyles,
            new RegExp(`(?:^|\\n)\\.heading-level-${spec.level}\\s+\\.heading-block-title\\s*\\{([^}]*)\\}`),
            `.heading-level-${spec.level} .heading-block-title`
        );
        assert.ok(
            titleBody.includes(`font-size: ${spec.size};`) &&
                titleBody.includes(`font-weight: ${spec.weight};`),
            `H${spec.level} title must declare font-size ${spec.size} and font-weight ${spec.weight}`
        );
        if (spec.muted) {
            assert.ok(
                titleBody.includes("color: var(--text-muted);"),
                `H${spec.level} title must use muted text color`
            );
        }
    }

    const firstChildPattern = /(?:^|\n)\.block-card-resting\.block-card-heading:first-child\s*\{([^}]*)\}/;
    const firstChildBody = extractRuleBody(
        appBaseStyles,
        firstChildPattern,
        ".block-card-resting.block-card-heading:first-child"
    );
    assert.ok(
        firstChildBody.includes("margin-top: 0;"),
        "first-child resting heading must collapse top margin"
    );
    const h6SpacingIndex = appBaseStyles.indexOf(".block-card-resting.block-card-heading.heading-level-6");
    const firstChildIndex = appBaseStyles.indexOf(".block-card-resting.block-card-heading:first-child");
    assert.ok(
        firstChildIndex > h6SpacingIndex,
        ":first-child top-margin collapse rule must appear after .heading-level-* margin rules"
    );

    const numberBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.heading-block-number\s*\{([^}]*)\}/,
        ".heading-block-number"
    );
    assert.ok(
        numberBody.includes("color: var(--text-muted);") &&
            numberBody.includes("font-variant-numeric: tabular-nums;") &&
            numberBody.includes("margin-right: 0.45em;"),
        ".heading-block-number must style muted tabular numerals with right spacing"
    );
});

test("styles.css defines themed rules for File handling settings rows and binary fallback checkbox", () => {
    const stylesheet = readShellStylesheet();

    const checkboxBody = extractRuleBody(
        stylesheet,
        /(?:^|\n)\.file-fallback-checkbox\s*\{([^}]*)\}/,
        ".file-fallback-checkbox"
    );
    assert.ok(
        checkboxBody.includes("display: inline-flex;") && checkboxBody.includes("color: var(--text);"),
        ".file-fallback-checkbox must align checkbox and label using theme tokens"
    );

    const panelBody = extractRuleBody(
        stylesheet,
        /(?:^|\n)\.file-handling-panel\s*\{([^}]*)\}/,
        ".file-handling-panel"
    );
    assert.ok(
        panelBody.includes("border: 1px solid var(--border);") &&
            panelBody.includes("background: var(--surface-alt);"),
        ".file-handling-panel must match existing themed settings panel styling"
    );

    const rowBody = extractRuleBody(
        stylesheet,
        /(?:^|\n)\.settings-panel-row,\s*\n\.file-handling-row[\s\S]*?\{([^}]*)\}/,
        ".settings-panel-row / .file-handling-row"
    );
    assert.ok(
        rowBody.includes("justify-content: space-between;"),
        ".file-handling-row must align extension label and handler select cleanly"
    );

    const selectBody = extractRuleBody(
        stylesheet,
        /(?:^|\n)\.skit-select\.file-handling-select,\s*\n\.file-handling-select\s*\{([^}]*)\}/,
        ".file-handling-select"
    );
    assert.ok(
        selectBody.includes("min-width:"),
        ".file-handling-select must specify consistent dropdown width"
    );
});

test("styles.css defines themed rules for external plugins path display and security warning modal", () => {
    const stylesheet = readShellStylesheet();

    const pathBody = extractRuleBody(
        stylesheet,
        /(?:^|\n)\.plugins-policy-path\s*\{([^}]*)\}/,
        ".plugins-policy-path"
    );
    assert.ok(
        pathBody.includes("font-family: var(--font-mono);"),
        ".plugins-policy-path must render external folder paths in monospace font"
    );

    const overlayBody = extractRuleBody(
        stylesheet,
        /(?:^|\n)\.confirm-modal-overlay\s*\{([^}]*)\}/,
        ".confirm-modal-overlay"
    );
    assert.ok(
        overlayBody.includes("z-index: 1240;"),
        ".confirm-modal-overlay must layer above .settings-modal-overlay (1220)"
    );

    const dialogBody = extractRuleBody(
        stylesheet,
        /(?:^|\n)\.confirm-modal-dialog\s*\{([^}]*)\}/,
        ".confirm-modal-dialog"
    );
    assert.ok(
        dialogBody.includes("background: var(--surface);") &&
            dialogBody.includes("border: 1px solid var(--border);"),
        ".confirm-modal-dialog must follow shell theme tokens"
    );
});

test("app-base.css styles fixed-width Display/Edit toggle, zero-shift tag chips, selectable inline links, and unified Display/Edit reading layout", () => {
    const appBaseStyles = readFileSync(APP_BASE_CSS_URL, "utf8");

    const toggleBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.mode-toggle-btn\s*\{([^}]*)\}/,
        ".mode-toggle-btn"
    );
    assert.ok(
        toggleBody.includes("min-width:") && toggleBody.includes("text-align: center;"),
        ".mode-toggle-btn must fix minimum width so toggling Display/Edit causes zero header shift"
    );

    const rawToggleBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.mode-raw-toggle\s*\{([^}]*)\}/,
        ".mode-raw-toggle"
    );
    assert.ok(
        rawToggleBody.includes("min-width:") && rawToggleBody.includes("text-align: center;"),
        ".mode-raw-toggle must fix minimum width so toggling Raw causes zero header shift"
    );

    const tagChipBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.tag-chip\s*\{([^}]*)\}/,
        ".tag-chip"
    );
    assert.ok(
        tagChipBody.includes("font-family: inherit;"),
        ".tag-chip must inherit font-family so tag spans and + Add tag buttons match metrics"
    );

    const tagRemoveBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.tag-chip-remove\s*\{([^}]*)\}/,
        ".tag-chip-remove"
    );
    assert.ok(
        tagRemoveBody.includes("width: 0;") && tagRemoveBody.includes("overflow: hidden;"),
        ".tag-chip-remove must consume 0px width at rest so Edit tag pills match Display pills identically"
    );

    const nomLinkBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.nom-link\s*\{([^}]*)\}/,
        ".nom-link"
    );
    assert.ok(
        nomLinkBody.includes("display: inline;") && nomLinkBody.includes("user-select: text;"),
        ".nom-link must render inline with selectable display text"
    );

    const displayReadonlyBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.display-pane-readonly\s*\{([^}]*)\}/,
        ".display-pane-readonly"
    );
    assert.ok(
        displayReadonlyBody.includes("user-select: text;"),
        ".display-pane-readonly must allow text selection across document elements"
    );

    const rawReadonlyBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.raw-nom-editor-readonly\s*\{([^}]*)\}/,
        ".raw-nom-editor-readonly"
    );
    assert.ok(
        rawReadonlyBody.includes("user-select: text;") && rawReadonlyBody.includes("cursor: text;"),
        ".raw-nom-editor-readonly must keep raw source cleanly readable and selectable"
    );

    for (const requiredSelector of [
        ".doc-title-readonly",
        ".tag-chip-readonly",
        ".block-card-readonly",
        ".block-card-readonly.block-card-heading",
        ".block-card-resting.block-card-text",
    ]) {
        assert.ok(
            appBaseStyles.includes(requiredSelector),
            `app-base.css must define ${requiredSelector}`
        );
    }
});

test("app-base.css configures auto-growing text and callout edit textareas without internal scrollbars", () => {
    const appBaseStyles = readFileSync(APP_BASE_CSS_URL, "utf8");

    const autoTextareaBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.block-auto-textarea\s*\{([^}]*)\}/,
        ".block-auto-textarea"
    );
    assert.ok(
        autoTextareaBody.includes("display: block;"),
        ".block-auto-textarea must render as block to eliminate inline baseline gap"
    );
    assert.ok(
        autoTextareaBody.includes("min-height: 72px;"),
        ".block-auto-textarea must preserve a usable 72px minimum height"
    );
    assert.ok(
        autoTextareaBody.includes("overflow-y: hidden;"),
        ".block-auto-textarea must suppress internal scrollbars during auto-grow sizing"
    );
    assert.ok(
        autoTextareaBody.includes("resize: none;"),
        ".block-auto-textarea must disable manual drag-resize handles while auto-growing"
    );

    const textAreaBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.block-text-area\s*\{([^}]*)\}/,
        ".block-text-area"
    );
    assert.ok(
        textAreaBody.includes("font-size: 15px;") && textAreaBody.includes("line-height: 1.68;"),
        ".block-text-area must match .block-text-body reading metrics"
    );

    const calloutAreaBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.callout-body-area\s*\{([^}]*)\}/,
        ".callout-body-area"
    );
    assert.ok(
        calloutAreaBody.includes("font-size: 14.5px;") &&
            calloutAreaBody.includes("line-height: 1.62;"),
        ".callout-body-area must match .callout-body reading metrics"
    );
});

test("app-base.css styles synchronized Raw line numbers, error highlight overlay, locked Raw toggle, and invalid tree badge", () => {
    const appBaseStyles = readFileSync(APP_BASE_CSS_URL, "utf8");

    const frameBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.raw-editor-frame\s*\{([^}]*)\}/,
        ".raw-editor-frame"
    );
    assert.ok(
        frameBody.includes("display: flex;") &&
            frameBody.includes("flex: 1 1 0;") &&
            frameBody.includes("flex-direction: column;") &&
            frameBody.includes("--raw-tab-size: 4;"),
        ".raw-editor-frame must stack the fixed top bar above the body and define --raw-tab-size"
    );

    const topBarBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.raw-editor-top-bar\s*\{([^}]*)\}/,
        ".raw-editor-top-bar"
    );
    assert.ok(
        topBarBody.includes("position: relative;") &&
            topBarBody.includes("height: 34px;") &&
            topBarBody.includes("min-height: 34px;") &&
            topBarBody.includes("max-height: 34px;") &&
            topBarBody.includes("flex-shrink: 0;"),
        ".raw-editor-top-bar must reserve a fixed height so error overlays cause zero layout shift"
    );

    const errorOverlayBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.raw-error-overlay\s*\{([^}]*)\}/,
        ".raw-error-overlay"
    );
    assert.ok(
        errorOverlayBody.includes("position: absolute;") && errorOverlayBody.includes("inset: 0;"),
        ".raw-error-overlay must overlay the reserved top bar without shifting editor layout"
    );

    const gutterListBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.raw-line-numbers-list\s*\{([^}]*)\}/,
        ".raw-line-numbers-list"
    );
    const highlightsBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.raw-editor-highlights\s*\{([^}]*)\}/,
        ".raw-editor-highlights"
    );
    const framedEditorBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.raw-editor-frame\s+\.raw-nom-editor\s*\{([^}]*)\}/,
        ".raw-editor-frame .raw-nom-editor"
    );
    assert.ok(
        gutterListBody.includes("line-height: 21px;") &&
            highlightsBody.includes("line-height: 21px;") &&
            framedEditorBody.includes("line-height: 21px;"),
        "gutter, highlight overlay, and framed textarea must share identical 21px line height"
    );
    assert.ok(
        highlightsBody.includes("white-space: pre;") &&
            highlightsBody.includes("tab-size: var(--raw-tab-size, 4);") &&
            framedEditorBody.includes("white-space: pre;") &&
            framedEditorBody.includes("tab-size: var(--raw-tab-size, 4);") &&
            framedEditorBody.includes("background: transparent;"),
        "highlight overlay and framed textarea must align nowrap preformatted text and tab sizes cleanly"
    );

    for (const requiredSelector of [
        ".raw-save-btn",
        ".raw-dirty-pill",
        ".raw-dirty-pill-unsaved",
        ".raw-metric-button",
        ".raw-editor-body",
        ".raw-status-strip",
        ".raw-error-loc-badge",
        ".raw-error-jump-btn",
        ".raw-line-number-active",
        ".raw-line-number-error",
        ".raw-highlight-error-line",
        ".raw-error-mark",
        ".raw-editor-frame-error",
        ".mode-raw-locked",
        ".pill-error",
        ".tree-error-badge",
    ]) {
        assert.ok(
            appBaseStyles.includes(requiredSelector),
            `app-base.css must define ${requiredSelector}`
        );
    }
});

test("App Shell and Core plugin stylesheets enforce clean CSS ownership boundaries", () => {
    const shellStyles = readShellStylesheet();
    const appBaseStyles = readFileSync(APP_BASE_CSS_URL, "utf8");
    const appLogStyles = readFileSync(APP_LOG_CSS_URL, "utf8");

    assert.ok(
        shellStyles.includes(".raw-text-editor {"),
        "frontend/styles.css must define standalone .raw-text-editor styles independent of app-base.css"
    );
    assert.equal(shellStyles.includes(".pill-template"), false, "styles.css must not hold app-base .pill-template");
    assert.equal(
        shellStyles.includes(".vault-file-workspace"),
        false,
        "styles.css must not hold app-base .vault-file-workspace"
    );
    assert.equal(
        shellStyles.includes(".settings-diagnostics-footer"),
        false,
        "styles.css must not hold app-log .settings-diagnostics-footer"
    );

    assert.ok(appBaseStyles.includes(".pill-template"), "app-base.css must own .pill-template");
    assert.ok(
        appBaseStyles.includes(".vault-file-workspace"),
        "app-base.css must own .vault-file-workspace"
    );
    assert.ok(
        appLogStyles.includes(".settings-diagnostics-footer"),
        "app-log.css must own .settings-diagnostics-footer"
    );
    assert.ok(
        appLogStyles.includes(".log-settings-file-path"),
        "app-log.css must own .log-settings-file-path"
    );
});

test("Tile Shell and app-base stylesheets define tiling stage, window shell, drop-preview, and tab-free viewport selectors", () => {
    const shellStyles = readShellStylesheet();
    const appBaseStyles = readFileSync(APP_BASE_CSS_URL, "utf8");

    for (const requiredShellSelector of [
        ".tile-app-shell",
        ".tile-stage",
        ".tile-window",
        ".tile-window-header",
        ".tile-window-hover-sensor",
        ".tile-drawer-left",
        ".tile-drawer-right",
        ".tile-drawer-bottom",
        ".tile-split-gutter",
        ".tile-drop-preview",
        ".tile-drag-ghost",
        ".tile-toast-host",
        "body.tile-is-dragging",
    ]) {
        assert.ok(
            shellStyles.includes(requiredShellSelector),
            `shell stylesheets must define ${requiredShellSelector}`
        );
    }

    for (const requiredAppBaseSelector of [
        ".empty-window-view",
        ".view-header-end",
        ".view-header-pane-actions",
        ".workspace-scroll-fill .raw-pane",
        ".workspace-scroll-fill .raw-text-file-pane",
    ]) {
        assert.ok(
            appBaseStyles.includes(requiredAppBaseSelector),
            `app-base.css must define ${requiredAppBaseSelector}`
        );
    }

    for (const removedTabSelector of [
        ".app-base-tabbar",
        ".app-base-tab-list",
        ".app-base-tab-add",
    ]) {
        assert.equal(
            appBaseStyles.includes(removedTabSelector),
            false,
            `app-base.css must omit removed internal tab selector ${removedTabSelector}`
        );
    }
});

test("app-base.css styles code blocks without clipping outer drag gutters or boxing block code", () => {
    const shellStyles = readShellStylesheet();
    const appBaseStyles = readFileSync(APP_BASE_CSS_URL, "utf8");

    const nomMountedBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.nom-plugin-mounted-element\s*\{([^}]*)\}/,
        ".nom-plugin-mounted-element"
    );
    assert.ok(
        nomMountedBody.includes("display: block;"),
        ".nom-plugin-mounted-element must establish block layout so custom elements do not shrink-wrap as inline"
    );
    assert.ok(
        nomMountedBody.includes("min-width: 0;"),
        ".nom-plugin-mounted-element must declare min-width: 0 for horizontal scroll containment"
    );

    for (const [label, pattern] of [
        [".workspace-body", /(?:^|\n)\.workspace-body\s*\{([^}]*)\}/],
        [".workspace-canvas", /(?:^|\n)\.workspace-canvas\s*\{([^}]*)\}/],
        [".pane-stack, .blocks-stack", /(?:^|\n)\.pane-stack,\s*\n\.blocks-stack\s*\{([^}]*)\}/],
        [".block-mount-slot, .block-card-body-slot", /(?:^|\n)\.block-mount-slot,\s*\n\.block-card-body-slot\s*\{([^}]*)\}/],
        [".block-card", /(?:^|\n)\.block-card\s*\{([^}]*)\}/],
        [".code-block-pre", /(?:^|\n)\.code-block-pre\s*\{([^}]*)\}/],
    ]) {
        const ruleBody = extractRuleBody(appBaseStyles, pattern, label);
        assert.ok(
            ruleBody.includes("min-width: 0;"),
            `${label} must declare min-width: 0 so wide code lines scroll horizontally without stretching the page`
        );
    }

    const cardCodeBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.block-card-code\s*\{([^}]*)\}/,
        ".block-card-code"
    );
    assert.equal(
        cardCodeBody.includes("overflow: hidden"),
        false,
        ".block-card-code must not clip the outer block drag gutter or drop bars"
    );

    const codePreBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.code-block-pre\s*\{([^}]*)\}/,
        ".code-block-pre"
    );
    assert.ok(codePreBody.includes("direction: ltr;"));
    assert.ok(codePreBody.includes("unicode-bidi: isolate;"));

    const codeAreaBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.code-body-area\s*\{([^}]*)\}/,
        ".code-body-area"
    );
    assert.ok(codeAreaBody.includes("direction: ltr;"));
    assert.ok(codeAreaBody.includes("unicode-bidi: isolate;"));

    const codeResetBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.blocks-stack\s+\.code-block-pre\s+code\s*\{([^}]*)\}/,
        ".blocks-stack .code-block-pre code"
    );
    assert.ok(codeResetBody.includes("background: transparent;"));
    assert.ok(codeResetBody.includes("border: none;"));
    assert.ok(codeResetBody.includes("padding: 0;"));

    for (const selector of [
        ".block-card-code.block-card-highlighted",
        ".block-card-code.block-card-dragging",
        ".block-card-readonly.block-card-code:hover",
        ".block-card-framed:not(.block-card-editing)",
        ".block-card-framed.block-card-highlighted",
        ".block-card-framed.block-card-dragging",
        ".block-card-readonly.block-card-framed:hover",
        ".block-editor-header .pill",
        ".outline-item-type",
        ".code-block-resting",
        ".code-block-header",
        ".code-block-language",
        ".code-block-language.inline-editable-surface:focus-visible",
        ".code-block-copy-btn",
        ".code-block-copy-btn-copied",
        ".code-block-pre",
        ".code-block-pre.inline-editable-surface",
        ".code-language-input",
        ".code-body-area",
        ".code-field-error",
    ]) {
        assert.ok(appBaseStyles.includes(selector), `app-base.css must define ${selector}`);
    }

    const cardFramedBody = extractRuleBody(
        appBaseStyles,
        /(?:^|\n)\.block-card-framed:not\(\.block-card-editing\)\s*\{([^}]*)\}/,
        ".block-card-framed:not(.block-card-editing)"
    );
    assert.ok(cardFramedBody.includes("background: var(--surface-alt);"));
    assert.ok(cardFramedBody.includes("border-color: var(--border);"));
    assert.ok(cardFramedBody.includes("padding: 0;"));
    assert.equal(
        cardFramedBody.includes("overflow: hidden"),
        false,
        ".block-card-framed must not clip the outer block drag gutter or drop bars"
    );
});

test("shell styles split into ordered frontend/styles/*.css files, fix dialog hover contrast, eliminate hardcoded #ffffff and 6px radii, guard hover with :not(:disabled), and include focus rings and reduced motion", () => {
    const indexHtml = readFileSync(INDEX_HTML_URL, "utf8");
    assert.deepEqual(
        extractLinkedShellStylesheets(indexHtml),
        [...EXPECTED_SHELL_STYLESHEETS],
        "index.html must link ordered frontend/styles/*.css stylesheets"
    );
    const shellStyles = readShellStylesheet();

    const darkRootBody = extractRuleBody(shellStyles, ROOT_BLOCK_PATTERN, ":root dark theme");
    assert.ok(
        darkRootBody.includes("--on-accent:") && darkRootBody.includes("--on-danger:"),
        ":root must define --on-accent and --on-danger foreground tokens"
    );
    const lightRootBody = extractRuleBody(
        shellStyles,
        LIGHT_THEME_BLOCK_PATTERN,
        'html[data-theme="light"]'
    );
    assert.ok(
        lightRootBody.includes("--on-accent:") && lightRootBody.includes("--on-danger:"),
        'html[data-theme="light"] must define --on-accent and --on-danger foreground tokens'
    );

    // Default dialog button hover must not override solid primary or danger dialog buttons.
    assert.equal(
        /(?:^|\n)\.shell-dialog-btn:hover\s*\{/.test(shellStyles),
        false,
        "unscoped .shell-dialog-btn:hover must not override .shell-dialog-btn-primary or .shell-dialog-btn-danger"
    );
    assert.ok(
        shellStyles.includes(
            ".shell-dialog-btn:not(.shell-dialog-btn-primary):not(.shell-dialog-btn-danger):not(:disabled):hover"
        ),
        "default dialog button hover must exclude primary, danger, and disabled variants"
    );
    const primaryBtnBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.shell-dialog-btn-primary\s*\{([^}]*)\}/,
        ".shell-dialog-btn-primary"
    );
    assert.ok(
        primaryBtnBody.includes("color: var(--on-accent);"),
        ".shell-dialog-btn-primary must use semantic var(--on-accent) foreground token"
    );
    assert.ok(
        shellStyles.includes(".shell-dialog-btn-primary:hover:not(:disabled)"),
        ".shell-dialog-btn-primary must declare an explicit high-contrast hover rule"
    );
    const dangerBtnBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.shell-dialog-btn-danger\s*\{([^}]*)\}/,
        ".shell-dialog-btn-danger"
    );
    assert.ok(
        dangerBtnBody.includes("color: var(--on-danger);"),
        ".shell-dialog-btn-danger must use semantic var(--on-danger) foreground token"
    );
    assert.ok(
        shellStyles.includes(".shell-dialog-btn-danger:hover:not(:disabled)"),
        ".shell-dialog-btn-danger must declare an explicit high-contrast hover rule"
    );

    // Strip :root and light theme token blocks before checking for literal #ffffff outside tokens.
    const withoutTokenBlocks = shellStyles
        .replace(ROOT_BLOCK_PATTERN, "")
        .replace(LIGHT_THEME_BLOCK_PATTERN, "");
    assert.equal(
        /#ffffff\b/i.test(withoutTokenBlocks),
        false,
        "shell CSS rules outside theme token definitions must not hardcode #ffffff"
    );
    assert.equal(
        /border-radius:\s*6px\b/.test(shellStyles),
        false,
        "shell CSS must use var(--radius-sm) instead of literal border-radius: 6px"
    );

    for (const requiredHoverSelector of [
        ".tile-os-ctrl-btn:hover:not(:disabled)",
        ".tile-os-ctrl-close:hover:not(:disabled)",
        ".settings-nav-item:hover:not(:disabled)",
        ".plugin-options-btn:hover:not(:disabled)",
    ]) {
        assert.ok(
            shellStyles.includes(requiredHoverSelector),
            `shell CSS must guard control hover with :not(:disabled): ${requiredHoverSelector}`
        );
    }

    assert.ok(
        shellStyles.includes(".plugins-search-row:focus-within") &&
            shellStyles.includes(".plugins-search-input:focus-visible"),
        "plugins search input must declare visible focus ring styles"
    );
    assert.ok(
        shellStyles.includes(".file-handling-search-row:focus-within") &&
            shellStyles.includes(".file-handling-search-input:focus-visible"),
        "file handling search input must declare visible focus ring styles"
    );
    assert.ok(
        shellStyles.includes("@media (prefers-reduced-motion: reduce)"),
        "shell CSS must honor prefers-reduced-motion: reduce"
    );
});

test("Tile Shell CSS enforces stacking isolation, layout paint containment, header truncation, and toast bounds", () => {
    const shellStyles = readShellStylesheet();

    const tileWindowBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-window\s*\{([^}]*)\}/,
        ".tile-window"
    );
    assert.ok(
        tileWindowBody.includes("contain: layout paint;"),
        ".tile-window must declare contain: layout paint"
    );
    const tileWindowFocusBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-window:focus\s*\{([^}]*)\}/,
        ".tile-window:focus"
    );
    assert.ok(
        tileWindowFocusBody.includes("outline: none;"),
        ".tile-window:focus must suppress default focus outline"
    );

    const tileStageBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-stage\s*\{([^}]*)\}/,
        ".tile-stage"
    );
    assert.ok(
        tileStageBody.includes("isolation: isolate;") && tileStageBody.includes("z-index: 0;"),
        ".tile-stage must establish an isolated base stacking context"
    );

    const windowBodyRule = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-window-body\s*\{([^}]*)\}/,
        ".tile-window-body"
    );
    assert.ok(
        windowBodyRule.includes("isolation: isolate;") && windowBodyRule.includes("z-index: 1;"),
        ".tile-window-body must isolate interior layers below window header chrome"
    );

    const surfaceBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-window-surface\s*\{([^}]*)\}/,
        ".tile-window-surface"
    );
    assert.ok(
        surfaceBody.includes("position: relative;") &&
            surfaceBody.includes("isolation: isolate;") &&
            surfaceBody.includes("z-index: 0;"),
        ".tile-window-surface must create an isolated z-index: 0 stacking context"
    );

    const drawerBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-drawer\s*\{([^}]*)\}/,
        ".tile-drawer"
    );
    assert.ok(
        drawerBody.includes("position: relative;") &&
            drawerBody.includes("isolation: isolate;") &&
            drawerBody.includes("z-index: 0;"),
        "docked .tile-drawer must create an isolated z-index: 0 stacking context"
    );

    const overlayLeftBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-window\[data-drawer-mode="overlay"\]\s+\.tile-drawer-left\s*\{([^}]*)\}/,
        "overlay left drawer"
    );
    assert.ok(
        overlayLeftBody.includes("z-index: 10;"),
        "overlay drawer must stay at z-index: 10 above .tile-drawer-scrim (9)"
    );

    const pluginActionsBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-window-plugin-actions\s*\{([^}]*)\}/,
        ".tile-window-plugin-actions"
    );
    assert.ok(
        pluginActionsBody.includes("min-width: 0;") &&
            pluginActionsBody.includes("max-width: 40%;") &&
            pluginActionsBody.includes("overflow: hidden;") &&
            pluginActionsBody.includes("flex-shrink: 1;"),
        ".tile-window-plugin-actions must bound plugin header actions cleanly"
    );

    const badgeBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-window-header-badge\s*\{([^}]*)\}/,
        ".tile-window-header-badge"
    );
    assert.ok(
        badgeBody.includes("white-space: nowrap;") &&
            badgeBody.includes("max-width: 140px;") &&
            badgeBody.includes("overflow: hidden;") &&
            badgeBody.includes("text-overflow: ellipsis;"),
        ".tile-window-header-badge must ellipsize overlong badge labels"
    );

    const toastBody = extractRuleBody(
        shellStyles,
        /(?:^|\n)\.tile-toast\s*\{([^}]*)\}/,
        ".tile-toast"
    );
    assert.ok(
        toastBody.includes("max-width: min(440px, calc(100vw - 32px));") &&
            toastBody.includes("overflow-wrap: anywhere;"),
        ".tile-toast must constrain toast width and wrap long messages safely"
    );
});

test("WCAG 2.1 AA theme tokens stay synchronized between shell tokens.css and sandbox bootstrap", () => {
    const tokensCss = readFileSync(TOKENS_CSS_URL, "utf8");
    const sandboxHtml = buildSandboxFrameDocument().html;

    const extractDeclarations = (blockBody) => {
        /** @type {Map<string, string>} */
        const map = new Map();
        for (const match of blockBody.matchAll(/^\s*(color-scheme|--[a-z0-9-]+)\s*:\s*(.+?)\s*;\s*$/gm)) {
            map.set(match[1], match[2]);
        }
        return map;
    };

    const shellDarkTokens = extractDeclarations(
        extractRuleBody(tokensCss, ROOT_BLOCK_PATTERN, ":root dark theme in tokens.css")
    );
    const sandboxDarkTokens = extractDeclarations(
        extractRuleBody(sandboxHtml, ROOT_BLOCK_PATTERN, ":root dark theme in sandbox HTML")
    );
    assert.equal(
        shellDarkTokens.get("--danger"),
        "#f27474",
        "dark theme --danger must use WCAG AA #f27474"
    );
    for (const [tokenName, tokenValue] of shellDarkTokens) {
        if (SHELL_LAYOUT_ONLY_TOKENS.has(tokenName)) {
            continue;
        }
        assert.equal(
            sandboxDarkTokens.get(tokenName),
            tokenValue,
            `plugin sandbox HTML must mirror dark Tier 2 token ${tokenName}`
        );
    }

    const shellLightTokens = extractDeclarations(
        extractRuleBody(
            tokensCss,
            LIGHT_THEME_BLOCK_PATTERN,
            'html[data-theme="light"] in tokens.css'
        )
    );
    const sandboxLightTokens = extractDeclarations(
        extractRuleBody(
            sandboxHtml,
            LIGHT_THEME_BLOCK_PATTERN,
            'html[data-theme="light"] in sandbox HTML'
        )
    );
    assert.equal(
        shellLightTokens.get("--success"),
        "#157347",
        "light theme --success must use WCAG AA #157347"
    );
    assert.equal(
        shellLightTokens.get("--warn"),
        "#8f5808",
        "light theme --warn must use WCAG AA #8f5808"
    );
    for (const [tokenName, tokenValue] of shellLightTokens) {
        if (SHELL_LAYOUT_ONLY_TOKENS.has(tokenName)) {
            continue;
        }
        assert.equal(
            sandboxLightTokens.get(tokenName),
            tokenValue,
            `plugin sandbox HTML must mirror light Tier 2 token ${tokenName}`
        );
    }
});

test("shell stylesheets remove dead pre-Tile-Shell selectors and keep modal responsive rules in modals.css", () => {
    const shellStyles = readShellStylesheet();
    const modalsStyles = readFileSync(MODALS_CSS_URL, "utf8");
    const viewsStyles = readFileSync(VIEWS_CSS_URL, "utf8");

    for (const deadSelector of [".workspace-tab-close", ".icon-tab-btn", ".btn-icon"]) {
        assert.equal(
            shellStyles.includes(deadSelector),
            false,
            `shell stylesheets must omit dead selector ${deadSelector}`
        );
    }

    const modalsCompactBody = extractRuleBody(
        modalsStyles,
        MAX_WIDTH_900_MEDIA_PATTERN,
        "@media (max-width: 900px) in modals.css"
    );
    for (const modalSelector of [
        ".settings-modal-dialog",
        ".settings-nav",
        ".settings-nav-heading",
        ".settings-nav-plugin-section",
        ".settings-core-nav-list",
        ".settings-plugin-nav-list",
        ".vault-modal-dialog",
        ".vault-manager-sidebar",
        ".vault-manager-main",
    ]) {
        assert.ok(
            modalsCompactBody.includes(modalSelector),
            `modals.css @media (max-width: 900px) must own ${modalSelector}`
        );
        assert.equal(
            viewsStyles.includes(modalSelector),
            false,
            `views.css must not duplicate modal selector ${modalSelector}`
        );
    }

    const modalsMobileBody = extractRuleBody(
        modalsStyles,
        /@media\s*\(max-width:\s*639px\)\s*\{([\s\S]*?\n)\}/,
        "@media (max-width: 639px) in modals.css"
    );
    for (const mobileSelector of [
        ".vault-modal-overlay",
        ".settings-modal-overlay",
        ".settings-row",
        ".vault-manager-row",
    ]) {
        assert.ok(
            modalsMobileBody.includes(mobileSelector),
            `modals.css @media (max-width: 639px) must stack ${mobileSelector} cleanly on narrow phones`
        );
    }
});

test("app-docs.css, app-sync.css, app-media.css, and app-gallery.css define responsive container queries, reduced motion, and clean plugin ownership", () => {
    const appDocsStyles = readFileSync(APP_BASE_CSS_URL, "utf8");
    const appSyncStyles = readFileSync(APP_SYNC_CSS_URL, "utf8");
    const appMediaStyles = readFileSync(APP_MEDIA_CSS_URL, "utf8");
    const appGalleryStyles = readFileSync(APP_GALLERY_CSS_URL, "utf8");
    const appGraphStyles = readFileSync(APP_GRAPH_CSS_URL, "utf8");
    const appTableStyles = readFileSync(APP_TABLE_CSS_URL, "utf8");

    assert.ok(
        appDocsStyles.includes(".app-docs-viewport"),
        "app-docs.css must use .app-docs-viewport"
    );
    for (const removedSelector of [
        ".app-base-viewport",
        ".query-result-item",
        ".inline-row-remove",
        ".compact-label",
        ".quick-switcher-overlay",
    ]) {
        assert.equal(
            appDocsStyles.includes(removedSelector),
            false,
            `app-docs.css must omit removed selector ${removedSelector}`
        );
    }

    for (const requiredSelector of [
        "@container tile-window-body (max-width: 560px)",
        "@media (prefers-reduced-motion: reduce)",
        ".history-list",
        ".search-match-highlight",
        ".outline-item-heading[data-heading-level=\"2\"]",
        ".unsaved-raw-dialog",
        ".hover-preview-card",
    ]) {
        assert.ok(
            appDocsStyles.includes(requiredSelector),
            `app-docs.css must define ${requiredSelector}`
        );
    }

    for (const syncSelector of [
        ".sync-status-pill",
        ".sync-settings-root",
        ".sync-conflict-dialog-root",
        ".sync-conflict-inline-error",
    ]) {
        assert.ok(
            appSyncStyles.includes(syncSelector),
            `app-sync.css must define ${syncSelector}`
        );
    }

    for (const mediaSelector of [
        ".media-viewer-shell",
        ".media-viewer-toolbar",
        ".media-viewer-canvas",
        '.media-viewer-stage[data-checkerboard="true"]',
        ".media-viewer-img-fit",
        ".app-media-viewer-root",
        ".media-block-resting",
        ".media-block-field-group",
        "@container tile-window-body (max-width: 560px)",
        "@media (prefers-reduced-motion: reduce)",
    ]) {
        assert.ok(
            appMediaStyles.includes(mediaSelector),
            `app-media.css must define ${mediaSelector}`
        );
    }
    assert.equal(
        appMediaStyles.includes(".app-media-grid"),
        false,
        "app-media.css must omit gallery grid styles moved to app-gallery.css"
    );

    for (const gallerySelector of [
        ".app-gallery-root",
        ".app-gallery-layout",
        ".app-gallery-scroll",
        ".app-gallery-grid",
        "--app-gallery-grid-min",
        "grid-auto-rows: max-content",
        "container-name: app-gallery-surface",
        "container-type: size",
        ".app-gallery-drop-active",
        ".app-gallery-drawer-body",
        "@container tile-window-body (max-width: 560px)",
        "@container app-gallery-surface (max-width: 640px) or (max-height: 460px)",
        "@container app-gallery-surface (max-width: 440px) or (max-height: 340px)",
        "@container app-gallery-surface (max-width: 400px)",
        "@media (prefers-reduced-motion: reduce)",
    ]) {
        assert.ok(
            appGalleryStyles.includes(gallerySelector),
            `app-gallery.css must define ${gallerySelector}`
        );
    }
    assert.equal(
        appGalleryStyles.includes(".is-drop-active"),
        false,
        "app-gallery.css must scope drop-active state to .app-gallery-drop-active"
    );
    for (const nonShrinkingBlock of [
        ".app-gallery-bar",
        ".app-gallery-card-thumb",
        ".app-gallery-card-footer",
    ]) {
        const blockMatch = appGalleryStyles.match(
            new RegExp(`${nonShrinkingBlock.replace(".", "\\.")}\\s*\\{([^}]+)\\}`)
        );
        assert.ok(blockMatch !== null, `app-gallery.css must define ${nonShrinkingBlock}`);
        assert.ok(
            blockMatch[1].includes("flex: 0 0 auto") || blockMatch[1].includes("flex-shrink: 0"),
            `${nonShrinkingBlock} must prevent flex shrinking so thumbnails and footers cannot collapse`
        );
    }

    for (const tableSelector of [
        ".table-block-resting",
        ".table-block-table",
        ".table-editor-cell-input",
        ".table-add-col-rail",
        ".table-add-row-rail",
        ".table-grip-menu",
        ".query-table-resting",
        ".query-table-editor-root",
        "@container tile-window-body (max-width: 560px)",
        "@media (prefers-reduced-motion: reduce)",
    ]) {
        assert.ok(
            appTableStyles.includes(tableSelector),
            `app-table.css must define ${tableSelector}`
        );
    }

    for (const graphSelector of [
        ".app-graph-root",
        ".app-graph-toolbar",
        ".app-graph-stage",
        ".app-graph-canvas",
        ".app-graph-shape-key",
        ".app-graph-drawer-body",
        ".app-graph-settings-root",
        '[data-graph-color="teal"]',
        "@container tile-window-body (max-width: 560px)",
        "@media (prefers-reduced-motion: reduce)",
        'html[data-motion="reduce"]',
    ]) {
        assert.ok(
            appGraphStyles.includes(graphSelector),
            `app-graph.css must define ${graphSelector}`
        );
    }
    assert.equal(
        /#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(/.test(appGraphStyles),
        false,
        "app-graph.css must use Tier 2 tokens only with zero hardcoded color literals"
    );
});

test("reduced-motion media queries apply scoped universal suppression, respect data-motion=no-preference, and retain static progress fallback", () => {
    const tokensStyles = readFileSync(TOKENS_CSS_URL, "utf8");
    const tileShellStyles = readFileSync(TILE_SHELL_CSS_URL, "utf8");
    const uiKitStyles = readFileSync(STRATOMICON_UI_CSS_URL, "utf8");

    const tokensMotionMedia = extractRuleBody(
        tokensStyles,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?\n)\}/,
        "@media (prefers-reduced-motion: reduce) in tokens.css"
    );
    assert.equal(
        tokensMotionMedia.includes('html:not([data-motion="no-preference"]) *') &&
            tokensMotionMedia.includes('html:not([data-motion="no-preference"]) *::before') &&
            tokensMotionMedia.includes('html:not([data-motion="no-preference"]) *::after') &&
            tokensMotionMedia.includes("transition: none !important;") &&
            tokensMotionMedia.includes("animation-duration: 0.001ms !important;") &&
            tokensMotionMedia.includes("animation-iteration-count: 1 !important;"),
        true,
        "tokens.css reduced-motion media query must apply scoped universal motion suppression"
    );
    assert.equal(
        tokensStyles.includes('html[data-motion="reduce"] *') &&
            tokensStyles.includes('html[data-motion="reduce"] *::before') &&
            tokensStyles.includes('html[data-motion="reduce"] *::after'),
        true,
        'tokens.css must apply matching universal motion suppression for html[data-motion="reduce"]'
    );

    assert.equal(
        tileShellStyles.includes("prefers-reduced-motion"),
        false,
        "tile_shell.css must remove redundant per-class reduced-motion allowlist now covered universally by tokens.css"
    );

    const uiKitMotionMedia = extractRuleBody(
        uiKitStyles,
        /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?\n)\}/,
        "@media (prefers-reduced-motion: reduce) in stratomicon-ui.css"
    );
    assert.equal(
        uiKitMotionMedia.includes('html:not([data-motion="no-preference"]) *') &&
            uiKitMotionMedia.includes('html:not([data-motion="no-preference"]) *::before') &&
            uiKitMotionMedia.includes('html:not([data-motion="no-preference"]) *::after') &&
            uiKitMotionMedia.includes(
                'html:not([data-motion="no-preference"]) .skit-progress-indeterminate'
            ),
        true,
        'stratomicon-ui.css reduced-motion media query must apply universal suppression and retain static progress fallback'
    );
    assert.equal(
        uiKitStyles.includes('html[data-motion="reduce"] *') &&
            uiKitStyles.includes('html[data-motion="reduce"] .skit-progress-indeterminate'),
        true,
        'stratomicon-ui.css html[data-motion="reduce"] must apply universal suppression and static progress fallback'
    );
    assert.equal(
        /^\s*\.skit-/m.test(uiKitMotionMedia),
        false,
        "stratomicon-ui.css reduced-motion media query must not leave unscoped .skit-* selectors"
    );
});

test("startup error dialog, semantic tokens, clean resting surfaces, and mobile 360px layouts stay valid", () => {
    const shellStyles = readShellStylesheet();
    const tileShellStyles = readFileSync(TILE_SHELL_CSS_URL, "utf8");
    const modalsStyles = readFileSync(MODALS_CSS_URL, "utf8");
    const primitivesStyles = readFileSync(PRIMITIVES_CSS_URL, "utf8");
    const viewsStyles = readFileSync(VIEWS_CSS_URL, "utf8");
    const uiKitStyles = readFileSync(STRATOMICON_UI_CSS_URL, "utf8");

    assert.equal(
        shellStyles.includes(".startup-error-card"),
        false,
        "shell CSS must remove dead .startup-error-card selector"
    );
    assert.ok(
        tileShellStyles.includes(".startup-error-dialog {"),
        "tile_shell.css must style .startup-error-dialog matching frontend/index.html"
    );
    const modalsMobileBody = extractRuleBody(
        modalsStyles,
        /@media\s*\(max-width:\s*639px\)\s*\{([\s\S]*?\n)\}/,
        "@media (max-width: 639px) in modals.css"
    );
    assert.ok(
        modalsMobileBody.includes(".startup-error-dialog"),
        "modals.css @media (max-width: 639px) must constrain .startup-error-dialog"
    );

    // Mobile bottom ribbon must keep Vault/Settings visible via scrollable actions and non-shrinking controls.
    assert.equal(
        tileShellStyles.includes("safe space-around"),
        false,
        "tile_shell.css must not use invalid CSS justify-content: safe space-around"
    );
    const bottomActionsBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-actions\s*\{([^}]*)\}/,
        "bottom ribbon actions"
    );
    assert.ok(
        bottomActionsBody.includes("min-width: 0;") &&
            bottomActionsBody.includes("overflow-x: auto;") &&
            bottomActionsBody.includes("justify-content: flex-start;") &&
            bottomActionsBody.includes("justify-content: safe center;"),
        "mobile bottom .tile-ribbon-actions must allow horizontal scrolling with valid safe center alignment"
    );
    const bottomControlsBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-bottom,\s*\n\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-bottom-plugins\s*\{([^}]*)\}/,
        "bottom ribbon fixed controls"
    );
    assert.ok(
        bottomControlsBody.includes("flex-shrink: 0;"),
        "mobile .tile-ribbon-bottom must declare flex-shrink: 0"
    );
    const bottomBtnBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-btn\s*\{([^}]*)\}/,
        "bottom ribbon button"
    );
    assert.ok(
        bottomBtnBody.includes("flex-shrink: 0;"),
        "mobile .tile-ribbon-btn must declare flex-shrink: 0"
    );

    // Compact horizontal settings navigation must reset desktop width: 100%, and .settings-content must allow vertical shrink.
    const settingsContentBody = extractRuleBody(
        modalsStyles,
        /(?:^|\n)\.settings-content\s*\{([^}]*)\}/,
        ".settings-content"
    );
    assert.ok(
        settingsContentBody.includes("min-height: 0;"),
        ".settings-content must declare min-height: 0 so .settings-body scrolls inside column-flex modals"
    );
    const modalsCompactBody = extractRuleBody(
        modalsStyles,
        MAX_WIDTH_900_MEDIA_PATTERN,
        "@media (max-width: 900px) in modals.css"
    );
    const compactNavItemBody = extractRuleBody(
        modalsCompactBody,
        /\.settings-nav-item\s*\{([^}]*)\}/,
        ".settings-nav-item inside @media (max-width: 900px)"
    );
    assert.ok(
        compactNavItemBody.includes("width: auto;") &&
            compactNavItemBody.includes("flex-shrink: 0;") &&
            compactNavItemBody.includes("white-space: nowrap;"),
        "@media (max-width: 900px) .settings-nav-item must use width: auto, flex-shrink: 0, and white-space: nowrap"
    );

    // No literal rgba shadows on flat resting elements (.vault-manager-logo, .toggle-switch-thumb).
    const logoBody = extractRuleBody(
        modalsStyles,
        /(?:^|\n)\.vault-manager-logo\s*\{([^}]*)\}/,
        ".vault-manager-logo"
    );
    assert.equal(
        logoBody.includes("drop-shadow") || logoBody.includes("rgba("),
        false,
        ".vault-manager-logo must not use literal rgba drop-shadow"
    );
    const thumbBody = extractRuleBody(
        primitivesStyles,
        /(?:^|\n)\.toggle-switch-thumb\s*\{([^}]*)\}/,
        ".toggle-switch-thumb"
    );
    assert.equal(
        thumbBody.includes("box-shadow") || thumbBody.includes("rgba("),
        false,
        ".toggle-switch-thumb must not use literal rgba box-shadow"
    );

    // Declarative views and shell stylesheets must never reference undefined tokens or dead selectors.
    assert.equal(
        shellStyles.includes("var(--muted)") || uiKitStyles.includes("var(--muted)"),
        false,
        "stylesheets must not reference undefined var(--muted)"
    );
    assert.equal(
        shellStyles.includes("var(--radius-md)") || uiKitStyles.includes("var(--radius-md)"),
        false,
        "stylesheets must not reference undefined var(--radius-md)"
    );
    assert.equal(
        viewsStyles.includes(".plugins-row-runtime-error"),
        false,
        "views.css must omit dead .plugins-row-runtime-error selector"
    );

    const dviewRootBody = extractRuleBody(
        viewsStyles,
        /(?:^|\n)\.dview-root\s*\{([^}]*)\}/,
        ".dview-root"
    );
    assert.ok(
        dviewRootBody.includes("background: var(--workspace-bg);"),
        ".dview-root must bind its canvas background to var(--workspace-bg)"
    );
    assert.equal(
        /(?:^|\n)\.dview-toolbar\s*\{/.test(viewsStyles),
        false,
        "views.css must scope .dview-toolbar as .skit-toolbar.dview-toolbar to beat later stratomicon-ui.css .skit-toolbar"
    );
    const dviewToolbarBody = extractRuleBody(
        viewsStyles,
        /(?:^|\n)\.skit-toolbar\.dview-toolbar\s*\{([^}]*)\}/,
        ".skit-toolbar.dview-toolbar"
    );
    assert.ok(
        dviewToolbarBody.includes("gap: 10px;") &&
            dviewToolbarBody.includes("padding-bottom: 10px;") &&
            dviewToolbarBody.includes("border-bottom: 1px solid var(--border);"),
        ".skit-toolbar.dview-toolbar must preserve declarative toolbar spacing and border overrides"
    );

    const pluginDetailActionsBody = extractRuleBody(
        viewsStyles,
        /(?:^|\n)\.plugin-detail-actions\s*\{([^}]*)\}/,
        ".plugin-detail-actions"
    );
    assert.ok(
        pluginDetailActionsBody.includes("flex-wrap: wrap;"),
        ".plugin-detail-actions must wrap cleanly on narrow screens"
    );
    const dviewPaginationBody = extractRuleBody(
        viewsStyles,
        /(?:^|\n)\.dview-pagination\s*\{([^}]*)\}/,
        ".dview-pagination"
    );
    assert.ok(
        dviewPaginationBody.includes("flex-wrap: wrap;"),
        ".dview-pagination must wrap cleanly on narrow screens"
    );
    const viewsMobileBody = extractRuleBody(
        viewsStyles,
        /@media\s*\(max-width:\s*639px\)\s*\{([\s\S]*?\n)\}/,
        "@media (max-width: 639px) in views.css"
    );
    assert.ok(
        viewsMobileBody.includes(".file-handling-row") &&
            viewsMobileBody.includes("flex-direction: column;") &&
            viewsMobileBody.includes(".file-handling-select") &&
            viewsMobileBody.includes("min-width: 0;") &&
            viewsMobileBody.includes("width: 100%;"),
        "views.css @media (max-width: 639px) must stack .file-handling-row and stretch .file-handling-select"
    );

    // UI Kit solid buttons and checked toggle thumb must use polarity-matched --on-accent / --on-danger.
    const skitSolidBody = extractRuleBody(
        uiKitStyles,
        /(?:^|\n)\.skit-btn-solid\s*\{([^}]*)\}/,
        ".skit-btn-solid"
    );
    assert.ok(
        skitSolidBody.includes("color: var(--on-accent);"),
        ".skit-btn-solid must use color: var(--on-accent)"
    );
    const skitDangerSolidBody = extractRuleBody(
        uiKitStyles,
        /(?:^|\n)\.skit-btn-danger-solid\s*\{([^}]*)\}/,
        ".skit-btn-danger-solid"
    );
    assert.ok(
        skitDangerSolidBody.includes("color: var(--on-danger);"),
        ".skit-btn-danger-solid must use color: var(--on-danger)"
    );
    const skitToggleCheckedThumbBody = extractRuleBody(
        uiKitStyles,
        /(?:^|\n)\.skit-toggle\[aria-checked="true"\]\s+\.skit-toggle-thumb\s*\{([^}]*)\}/,
        '.skit-toggle[aria-checked="true"] .skit-toggle-thumb'
    );
    assert.ok(
        skitToggleCheckedThumbBody.includes("background: var(--on-accent);"),
        "checked .skit-toggle-thumb must use background: var(--on-accent)"
    );
});

test("Pass 3 style regressions: bottom ribbon overflow padding, safe-centered vault manager main, and scoped .skit-card.dview-board-card", () => {
    const tileShellStyles = readFileSync(TILE_SHELL_CSS_URL, "utf8");
    const modalsStyles = readFileSync(MODALS_CSS_URL, "utf8");
    const viewsStyles = readFileSync(VIEWS_CSS_URL, "utf8");

    // 1. Mobile bottom ribbon actions must reserve vertical/horizontal padding for active bar and count badges.
    const bottomActionsBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-actions\s*\{([^}]*)\}/,
        "bottom ribbon actions"
    );
    assert.ok(
        bottomActionsBody.includes("padding: 4px 3px;") &&
            bottomActionsBody.includes("margin: -4px 0;"),
        "mobile bottom .tile-ribbon-actions must set padding: 4px 3px and margin: -4px 0 so top active bar and badges are not clipped"
    );

    // 2. .vault-manager-main must use flex-start fallback + safe center instead of unsafe center.
    const vaultManagerMainBody = extractRuleBody(
        modalsStyles,
        /(?:^|\n)\.vault-manager-main\s*\{([^}]*)\}/,
        ".vault-manager-main"
    );
    assert.ok(
        vaultManagerMainBody.includes("justify-content: flex-start;") &&
            vaultManagerMainBody.includes("justify-content: safe center;"),
        ".vault-manager-main must declare justify-content: flex-start followed by justify-content: safe center"
    );
    assert.equal(
        vaultManagerMainBody.includes("justify-content: center;"),
        false,
        ".vault-manager-main must not use unsafe justify-content: center"
    );

    // 3. Board cards must scope spacing under .skit-card.dview-board-card without forcing cursor: pointer.
    assert.equal(
        /(?:^|\n)\.dview-board-card\s*\{/.test(viewsStyles),
        false,
        "views.css must replace bare .dview-board-card rule with .skit-card.dview-board-card"
    );
    const boardCardBody = extractRuleBody(
        viewsStyles,
        /(?:^|\n)\.skit-card\.dview-board-card\s*\{([^}]*)\}/,
        ".skit-card.dview-board-card"
    );
    assert.ok(
        boardCardBody.includes("gap: 8px;"),
        ".skit-card.dview-board-card must override .skit-card gap to 8px"
    );
    assert.equal(
        boardCardBody.includes("cursor: pointer;"),
        false,
        ".skit-card.dview-board-card must not force cursor: pointer on non-interactive cards"
    );
});

test("drawer tab bars never silently clip overflow and define adaptive icon-only mode, focus ring, and reduced-motion rules", () => {
    const windowShellStyles = readFileSync(
        new URL("../../frontend/styles/window_shell.css", import.meta.url),
        "utf8"
    );
    const tokensStyles = readFileSync(TOKENS_CSS_URL, "utf8");
    const sandboxHtml = buildSandboxFrameDocument().html;

    const drawerTabsBody = extractRuleBody(
        windowShellStyles,
        /(?:^|\n)\.tile-drawer-tabs\s*\{([^}]*)\}/,
        ".tile-drawer-tabs"
    );
    assert.equal(
        drawerTabsBody.includes("scrollbar-width: none"),
        false,
        ".tile-drawer-tabs must not hide overflow with scrollbar-width: none"
    );
    assert.equal(
        drawerTabsBody.includes("overflow-x: auto"),
        false,
        ".tile-drawer-tabs must not silently clip tabs into an overflow-x scroll strip"
    );
    const iconOnlyTabsBody = extractRuleBody(
        windowShellStyles,
        /(?:^|\n)\.tile-drawer-tabs\[data-tab-mode="icon-only"\]\s*\{([^}]*)\}/,
        '.tile-drawer-tabs[data-tab-mode="icon-only"]'
    );
    assert.ok(
        iconOnlyTabsBody.includes("display: grid;") && iconOnlyTabsBody.includes("grid-template-columns:"),
        "icon-only drawer tab mode must use an auto-fitting icon grid so all views remain visible"
    );
    assert.ok(
        windowShellStyles.includes('.tile-drawer-tabs[data-tab-mode="icon-only"] .tile-drawer-tab-label'),
        "icon-only drawer tab mode must hide inline labels while preserving aria-label and tooltip"
    );
    assert.equal(
        windowShellStyles.includes('data-tab-mode="compact"'),
        false,
        "window_shell.css must retire data-tab-mode=compact in favor of data-tab-mode=icon-only"
    );
    assert.ok(
        windowShellStyles.includes(".tile-drawer-tab:focus-visible"),
        "window_shell.css must define keyboard focus-visible styling for .tile-drawer-tab"
    );
    assert.equal(
        tokensStyles.includes('html:not([data-motion="no-preference"]) *') &&
            tokensStyles.includes('html[data-motion="reduce"] *'),
        true,
        "tokens.css must universally suppress transitions including .tile-drawer-tab under reduced motion"
    );
    assert.ok(
        sandboxHtml.includes(".tile-sandbox-drawer-tabs") && sandboxHtml.includes("flex-wrap: wrap"),
        "sandbox iframe drawer tabs must wrap cleanly instead of clipping horizontally"
    );
    assert.equal(
        sandboxHtml.includes(".tile-sandbox-drawer-tabs { display: flex; gap: 2px; padding: 5px 6px; border-bottom: 1px solid var(--border-subtle); background: var(--surface); flex-shrink: 0; overflow-x: auto; }"),
        false,
        "sandbox iframe drawer tabs must not clip tabs into horizontal overflow-x scrolling"
    );
});

test("app-docs styles style inline strikethrough <del> and highlight <mark.nom-highlight> with Tier 2 tokens only", () => {
    const appDocsStyles = readFileSync(APP_BASE_CSS_URL, "utf8");
    const delBody = extractRuleBody(
        appDocsStyles,
        /(?:^|\n)\.blocks-stack\s+del\s*\{([^}]*)\}/,
        ".blocks-stack del"
    );
    assert.ok(delBody.includes("text-decoration: line-through;"));

    const highlightBody = extractRuleBody(
        appDocsStyles,
        /(?:^|\n)\.blocks-stack\s+mark\.nom-highlight\s*\{([^}]*)\}/,
        ".blocks-stack mark.nom-highlight"
    );
    assert.ok(highlightBody.includes("background: var(--warn-soft);"));
    assert.ok(highlightBody.includes("color: inherit;"));
    assert.ok(highlightBody.includes("box-decoration-break: clone;"));
    assert.equal(
        /#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(/.test(highlightBody),
        false,
        ".blocks-stack mark.nom-highlight must not hardcode literal colors"
    );
});

test("tile_shell.css styles ribbon drag-and-drop source and insertion indicators with Tier 2 tokens for vertical and horizontal placements", () => {
    const tileShellStyles = readFileSync(TILE_SHELL_CSS_URL, "utf8");

    const draggableBtnBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-ribbon-btn\[data-ribbon-order-key\]\s*\{([^}]*)\}/,
        ".tile-ribbon-btn[data-ribbon-order-key]"
    );
    assert.ok(draggableBtnBody.includes("touch-action: none;"));

    const draggingSourceBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-ribbon-btn\.is-ribbon-dragging-source\s*\{([^}]*)\}/,
        ".tile-ribbon-btn.is-ribbon-dragging-source"
    );
    assert.ok(draggingSourceBody.includes("opacity: 0.45;"));

    const dropIndicatorBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-ribbon-btn\.is-ribbon-drop-before::after,\s*\n\.tile-ribbon-btn\.is-ribbon-drop-after::after\s*\{([^}]*)\}/,
        ".tile-ribbon-btn drop indicators"
    );
    assert.ok(dropIndicatorBody.includes("background: var(--accent);"));
    assert.ok(dropIndicatorBody.includes("pointer-events: none;"));
    assert.equal(
        /#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(/.test(dropIndicatorBody),
        false,
        "ribbon drop indicators must use Tier 2 tokens only"
    );

    const mobileHorizontalBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-btn\.is-ribbon-drop-before::after,\s*\n\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-btn\.is-ribbon-drop-after::after\s*\{([^}]*)\}/,
        "mobile horizontal ribbon drop indicators"
    );
    assert.ok(mobileHorizontalBody.includes("width: 2px;") && mobileHorizontalBody.includes("height: auto;"));
    assert.equal(
        tileShellStyles.includes(
            '.tile-app-shell[data-ribbon-placement="bottom"] .tile-ribbon-btn[data-ribbon-order-key]'
        ),
        false,
        "mobile bottom ribbon must keep touch-action: none on draggable icon buttons so touch drag is not cancelled"
    );
});

test("app-docs.css reserves stable scrollbar gutter on .workspace-scroll to avoid horizontal shift on Edit toggle", () => {
    const appDocsStyles = readFileSync(APP_BASE_CSS_URL, "utf8");
    const scrollBody = extractRuleBody(
        appDocsStyles,
        /(?:^|\n)\.workspace-scroll\s*\{([^}]*)\}/,
        ".workspace-scroll"
    );
    assert.ok(
        scrollBody.includes("scrollbar-gutter: stable;"),
        ".workspace-scroll must reserve scrollbar-gutter: stable so showing Add block bar never shifts layout"
    );
});

test("app-docs.css aligns nested tree chevrons under parent first letters with compact non-cramped spacing", () => {
    const appDocsStyles = readFileSync(APP_BASE_CSS_URL, "utf8");
    const rowBody = extractRuleBody(
        appDocsStyles,
        /(?:^|\n)\.tree-folder-row,\s*\n\.tree-file-item\s*\{([^}]*)\}/,
        ".tree-folder-row, .tree-file-item"
    );
    const chevronBody = extractRuleBody(
        appDocsStyles,
        /(?:^|\n)\.tree-folder-chevron\s*\{([^}]*)\}/,
        ".tree-folder-chevron"
    );
    const childrenBody = extractRuleBody(
        appDocsStyles,
        /(?:^|\n)\.tree-folder-children\s*\{([^}]*)\}/,
        ".tree-folder-children"
    );
    const fileItemBody = extractRuleBody(
        appDocsStyles,
        /(?:^|\n\n)\.tree-file-item\s*\{([^}]*)\}/,
        ".tree-file-item"
    );
    const showMoreBody = extractRuleBody(
        appDocsStyles,
        /(?:^|\n)\.tree-show-more-btn\s*\{([^}]*)\}/,
        ".tree-show-more-btn"
    );
    const renamingBody = extractRuleBody(
        appDocsStyles,
        /(?:^|\n)\.tree-file-item-renaming,\s*\n\.tree-folder-row\.tree-folder-row-renaming\s*\{([^}]*)\}/,
        ".tree-file-item-renaming, .tree-folder-row.tree-folder-row-renaming"
    );

    const rowPaddingMatch = rowBody.match(/padding:\s*(\d+)px\s+(\d+)px;/);
    const rowGapMatch = rowBody.match(/gap:\s*(\d+)px;/);
    const chevronWidthMatch = chevronBody.match(/width:\s*(\d+)px;/);
    const childrenMarginMatch = childrenBody.match(/margin-left:\s*(\d+)px;/);
    const childrenPaddingMatch = childrenBody.match(/padding-left:\s*(\d+)px;/);
    const filePaddingLeftMatch = fileItemBody.match(/padding-left:\s*(\d+)px;/);
    const showMorePaddingMatch = showMoreBody.match(/padding:\s*(\d+)px\s+(\d+)px;/);
    const renamingPaddingMatch = renamingBody.match(/padding:\s*(\d+)px\s+(\d+)px;/);

    assert.ok(rowPaddingMatch, "tree rows must define vertical and horizontal padding");
    assert.ok(rowGapMatch, "tree rows must define flex gap");
    assert.ok(chevronWidthMatch, ".tree-folder-chevron must define width");
    assert.ok(childrenMarginMatch, ".tree-folder-children must define margin-left");
    assert.ok(childrenPaddingMatch, ".tree-folder-children must define padding-left");
    assert.ok(filePaddingLeftMatch, ".tree-file-item must define padding-left");
    assert.ok(showMorePaddingMatch, ".tree-show-more-btn must define padding");
    assert.ok(renamingPaddingMatch, "inline rename rows must define compact symmetric padding");
    assert.ok(
        childrenBody.includes("border-left: 1px solid var(--border-subtle);"),
        ".tree-folder-children must keep 1px subtle indent guide"
    );

    const rowPaddingY = Number.parseInt(rowPaddingMatch[1], 10);
    const rowPaddingX = Number.parseInt(rowPaddingMatch[2], 10);
    const rowGap = Number.parseInt(rowGapMatch[1], 10);
    const chevronWidth = Number.parseInt(chevronWidthMatch[1], 10);
    const guideMarginLeft = Number.parseInt(childrenMarginMatch[1], 10);
    const guidePaddingLeft = Number.parseInt(childrenPaddingMatch[1], 10);
    const filePaddingLeft = Number.parseInt(filePaddingLeftMatch[1], 10);
    const showMorePaddingY = Number.parseInt(showMorePaddingMatch[1], 10);
    const showMorePaddingX = Number.parseInt(showMorePaddingMatch[2], 10);
    const renamingPaddingY = Number.parseInt(renamingPaddingMatch[1], 10);
    const renamingPaddingX = Number.parseInt(renamingPaddingMatch[2], 10);

    assert.equal(rowPaddingY, 3, "tree rows should slightly tighten vertical padding to 3px");
    assert.equal(rowPaddingX, 6, "tree rows should use 6px horizontal padding");
    assert.equal(rowGap, 6, "tree rows should keep 6px gap");
    assert.equal(chevronWidth, 10, "folder chevron box should use 10px width");
    assert.equal(guidePaddingLeft, 4, "tree children should keep 4px breathing clearance past the guide line");
    assert.equal(
        guideMarginLeft,
        rowPaddingX + chevronWidth / 2 - 1,
        "1px vertical guide line must stay centered beneath the parent folder chevron"
    );

    const indentStep = guideMarginLeft + 1 + guidePaddingLeft;
    const parentTextStart = rowPaddingX + chevronWidth + rowGap;
    const childChevronCenter = rowPaddingX + chevronWidth / 2 + indentStep;
    assert.equal(indentStep, 15, "per-level tree indentation should tighten from 22px to 15px");
    assert.ok(
        childChevronCenter >= parentTextStart && childChevronCenter <= parentTextStart + 6,
        `child chevron center (${childChevronCenter}px) must sit under parent first letter starting at ${parentTextStart}px`
    );

    assert.equal(filePaddingLeft, 10, "file rows should keep 10px left padding for balanced active-pill inset");
    assert.equal(showMorePaddingY, rowPaddingY, "show-more button vertical padding must match tree rows");
    assert.equal(showMorePaddingX, filePaddingLeft, "show-more button left alignment must match file rows");
    assert.equal(
        renamingPaddingY,
        rowPaddingY - 2,
        "inline rename row vertical padding + 1px border + 1px input padding must preserve row height"
    );
    assert.equal(
        renamingPaddingX,
        rowPaddingX - 1,
        "inline rename row horizontal padding + 1px border must keep folder chevron and file text stationary"
    );
});

test("Ribbon top-left Fast Switcher trigger, anchored switcher backdrop, and understated passive Top Bar title follow STRAT-UI tokens", () => {
    const tileShellStyles = readFileSync(TILE_SHELL_CSS_URL, "utf8");
    const tokensCss = readFileSync(TOKENS_CSS_URL, "utf8");
    const shellStyles = readShellStylesheet();

    // 1. Pinned .tile-ribbon-top separated from .tile-ribbon-actions and distinct .tile-ribbon-switcher-btn.
    const ribbonTopBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-ribbon-top\s*\{([^}]*)\}/,
        ".tile-ribbon-top"
    );
    assert.ok(
        ribbonTopBody.includes("border-bottom: 1px solid var(--border-subtle);"),
        ".tile-ribbon-top must visually separate the pinned switcher button from plugin launchers"
    );
    const ribbonSwitcherBtnBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-ribbon-switcher-btn\s*\{([^}]*)\}/,
        ".tile-ribbon-switcher-btn"
    );
    assert.ok(
        ribbonSwitcherBtnBody.includes("background: var(--surface-alt);") &&
            ribbonSwitcherBtnBody.includes("border-color: var(--border-subtle);"),
        ".tile-ribbon-switcher-btn must stand out subtly using Tier 2 semantic tokens"
    );
    const mobileRibbonTopBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-top\s*\{([^}]*)\}/,
        "mobile .tile-ribbon-top"
    );
    assert.ok(
        mobileRibbonTopBody.includes("flex-shrink: 0;") &&
            mobileRibbonTopBody.includes("border-right: 1px solid var(--border-subtle);"),
        "mobile bottom bar must keep .tile-ribbon-top pinned on the leading edge with vertical separator"
    );

    // 2. Passive understated Top Bar active window title without button border, fill, hover, or counter.
    const activeTitleBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-active-window-pill\s*\{([^}]*)\}/,
        ".tile-active-window-pill"
    );
    assert.ok(
        activeTitleBody.includes("background: transparent;") &&
            activeTitleBody.includes("border: none;") &&
            activeTitleBody.includes("cursor: default;"),
        ".tile-active-window-pill must render as an understated non-button bar title"
    );
    assert.equal(
        tileShellStyles.includes(".tile-active-window-pill:hover"),
        false,
        "passive .tile-active-window-pill must not style a button hover highlight"
    );
    assert.equal(
        tileShellStyles.includes(".tile-active-window-counter"),
        false,
        "retired .tile-active-window-counter rule must be removed"
    );
    assert.equal(
        tokensCss.includes(".tile-active-window-pill"),
        false,
        "tokens.css must remove transition override for passive non-transitioning .tile-active-window-pill"
    );

    // 3. Anchored Fast Switcher positioning mode in overlays.css.
    assert.ok(
        shellStyles.includes('.tile-switcher-backdrop[data-placement="anchored"]') &&
            shellStyles.includes('.tile-switcher-backdrop[data-placement="anchored"] .tile-switcher-dialog'),
        "overlays.css must support anchored Fast Switcher positioning beside the Ribbon trigger"
    );
});

test("interface density removal and CSS naming unification leave zero legacy density, ghost button, or undefined token artifacts", () => {
    const indexHtml = readFileSync(INDEX_HTML_URL, "utf8");
    const shellStyles = readShellStylesheet();
    const tokensStyles = readFileSync(TOKENS_CSS_URL, "utf8");
    const primitivesStyles = readFileSync(PRIMITIVES_CSS_URL, "utf8");
    const viewsStyles = readFileSync(VIEWS_CSS_URL, "utf8");
    const uiKitStyles = readFileSync(STRATOMICON_UI_CSS_URL, "utf8");
    const appGalleryStyles = readFileSync(APP_GALLERY_CSS_URL, "utf8");
    const mockExternalStyles = readFileSync(
        new URL("../../plugins/examples/mock-external/ui/mock-external.css", import.meta.url),
        "utf8"
    );
    const sandboxHtml = buildSandboxFrameDocument().html;

    // 1. Shell interface density is removed completely without fallback rules or markup.
    assert.equal(indexHtml.includes("data-density"), false, "index.html must omit data-density");
    assert.equal(
        indexHtml.includes("settings-ui-density"),
        false,
        "index.html must omit Interface density settings row and select"
    );
    assert.equal(
        tokensStyles.includes("data-density"),
        false,
        "tokens.css must omit html[data-density] overrides"
    );
    assert.equal(
        sandboxHtml.includes("data-density"),
        false,
        "sandbox iframe document must omit data-density"
    );

    // 2. Shell layout token and size modifiers use unified canonical names.
    assert.ok(
        tokensStyles.includes("--topbar-height: 38px;"),
        "tokens.css must define --topbar-height for the outer Top Bar"
    );
    assert.equal(
        shellStyles.includes("--header-height"),
        false,
        "shell CSS must unify --header-height to --topbar-height"
    );
    assert.ok(
        primitivesStyles.includes(".field-stack-sm {"),
        "primitives.css must define unified .field-stack-sm"
    );
    assert.equal(
        primitivesStyles.includes(".field-stack-compact"),
        false,
        "primitives.css must retire .field-stack-compact"
    );
    assert.ok(
        uiKitStyles.includes(".skit-card-sm {"),
        "stratomicon-ui.css must define unified .skit-card-sm"
    );
    assert.equal(
        uiKitStyles.includes(".skit-card-compact"),
        false,
        "stratomicon-ui.css must retire .skit-card-compact"
    );

    // 3. Broken tokens, ghost button classes, and orphan markup classes are removed.
    assert.equal(
        viewsStyles.includes("var(--ok)"),
        false,
        "views.css must replace undefined var(--ok) with var(--success)"
    );
    assert.ok(
        viewsStyles.includes(".radial-editor-status.is-success {\n    color: var(--success);"),
        "views.css .radial-editor-status.is-success must bind var(--success)"
    );
    assert.equal(
        mockExternalStyles.includes("--surface-2"),
        false,
        "mock-external.css must replace non-canonical --surface-2 with var(--surface-alt)"
    );
    assert.equal(
        indexHtml.includes("btn-subtle"),
        false,
        "index.html must remove ghost btn-subtle class"
    );
    assert.equal(
        sandboxHtml.includes(".btn-subtle"),
        false,
        "sandbox base styles must remove ghost .btn-subtle rule"
    );
    assert.equal(
        indexHtml.includes("startup-error-desc"),
        false,
        "index.html must remove orphan startup-error-desc class"
    );

    // 4. Gallery grid sizing uses data-grid-size=small|large without data-density.
    assert.equal(
        appGalleryStyles.includes("data-density"),
        false,
        "app-gallery.css must replace data-density with data-grid-size"
    );
    assert.ok(
        appGalleryStyles.includes('.app-gallery-grid[data-grid-size="small"]') &&
            appGalleryStyles.includes('.app-gallery-grid[data-grid-size="large"]'),
        "app-gallery.css must style small and large data-grid-size variants"
    );
});

test("Wave 2C CSS coherence: backdrop/scrim tokens, danger & solid hover polarity, focus-visible rings, and responsive radial editor", () => {
    const tokensCss = readFileSync(TOKENS_CSS_URL, "utf8");
    const primitivesCss = readFileSync(PRIMITIVES_CSS_URL, "utf8");
    const overlaysCss = readFileSync(OVERLAYS_CSS_URL, "utf8");
    const modalsCss = readFileSync(MODALS_CSS_URL, "utf8");
    const windowShellCss = readFileSync(WINDOW_SHELL_CSS_URL, "utf8");
    const tileShellCss = readFileSync(TILE_SHELL_CSS_URL, "utf8");
    const viewsCss = readFileSync(VIEWS_CSS_URL, "utf8");
    const uiKitCss = readFileSync(STRATOMICON_UI_CSS_URL, "utf8");
    const shellStyles = readShellStylesheet();

    // 1. Polarity-aware --backdrop and --scrim tokens in tokens.css with lighter alpha in light theme.
    const darkTokens = extractRuleBody(tokensCss, ROOT_BLOCK_PATTERN, ":root tokens");
    const lightTokens = extractRuleBody(tokensCss, LIGHT_THEME_BLOCK_PATTERN, "light tokens");
    const darkBackdropAlpha = Number(darkTokens.match(/--backdrop:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/)?.[1]);
    const lightBackdropAlpha = Number(lightTokens.match(/--backdrop:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/)?.[1]);
    const darkScrimAlpha = Number(darkTokens.match(/--scrim:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/)?.[1]);
    const lightScrimAlpha = Number(lightTokens.match(/--scrim:\s*rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)/)?.[1]);
    assert.equal(Number.isFinite(darkBackdropAlpha) && Number.isFinite(lightBackdropAlpha), true);
    assert.equal(Number.isFinite(darkScrimAlpha) && Number.isFinite(lightScrimAlpha), true);
    assert.equal(
        lightBackdropAlpha < darkBackdropAlpha,
        true,
        "light --backdrop must use lower alpha than dark --backdrop"
    );
    assert.equal(
        lightScrimAlpha < darkScrimAlpha,
        true,
        "light --scrim must use lower alpha than dark --scrim"
    );

    // 2. Zero raw rgba(0, 0, 0, ...) backdrop/scrim literals outside tokens.css.
    for (const [label, cssText] of [
        ["modals.css", modalsCss],
        ["overlays.css", overlaysCss],
        ["window_shell.css", windowShellCss],
        ["primitives.css", primitivesCss],
        ["tile_shell.css", tileShellCss],
        ["views.css", viewsCss],
        ["stratomicon-ui.css", uiKitCss],
    ]) {
        assert.equal(
            /rgba\(\s*0\s*,\s*0\s*,\s*0\s*,/.test(cssText),
            false,
            `${label} must not contain raw rgba(0, 0, 0, ...) backdrop/scrim literals`
        );
    }
    assert.equal(modalsCss.includes("var(--backdrop)"), true);
    assert.equal(overlaysCss.includes("var(--backdrop)"), true);
    assert.equal(windowShellCss.includes("var(--scrim)"), true);
    assert.equal(uiKitCss.includes("var(--backdrop,"), true);

    // 3. .btn.btn-danger:hover keeps var(--danger) border and solid button hover polarity matches dark/light.
    const dangerHoverRule = extractRuleBody(
        primitivesCss,
        /\.btn\.btn-danger:hover:not\(:disabled\)[^{]*\{([^}]*)\}/,
        ".btn.btn-danger:hover:not(:disabled)"
    );
    assert.equal(
        dangerHoverRule.includes("border-color: var(--danger);"),
        true,
        ".btn.btn-danger:hover:not(:disabled) must keep var(--danger) border"
    );
    const accentSolidHover = extractRuleBody(
        primitivesCss,
        /(?:^|\n)\.btn-accent-solid:hover:not\(:disabled\)\s*\{([^}]*)\}/,
        ".btn-accent-solid:hover:not(:disabled)"
    );
    assert.equal(accentSolidHover.includes("filter: brightness(1.08);"), true);
    assert.equal(
        primitivesCss.includes('html[data-theme="light"] .btn-accent-solid:hover:not(:disabled)'),
        true
    );
    const dialogPrimaryHover = extractRuleBody(
        overlaysCss,
        /(?:^|\n)\.shell-dialog-btn-primary:hover:not\(:disabled\)\s*\{([^}]*)\}/,
        ".shell-dialog-btn-primary:hover:not(:disabled)"
    );
    assert.equal(dialogPrimaryHover.includes("filter: brightness(1.08);"), true);
    assert.equal(
        overlaysCss.includes('html[data-theme="light"] .shell-dialog-btn-primary:hover:not(:disabled)'),
        true
    );
    assert.equal(
        overlaysCss.includes('html[data-theme="light"] .shell-dialog-btn-danger:hover:not(:disabled)'),
        true
    );
    assert.equal(
        uiKitCss.includes('html[data-theme="light"] .skit-btn-solid:hover:not(:disabled)'),
        true
    );
    assert.equal(
        uiKitCss.includes('html[data-theme="light"] .skit-btn-danger-solid:hover:not(:disabled)'),
        true
    );

    // 4. Consistent :focus-visible coverage across all 19 core Shell interactive controls + radial menu.
    for (const selector of [
        ".btn:focus-visible",
        ".icon-btn:focus-visible",
        ".tile-ws-pill:focus-visible",
        ".tile-ws-add-btn:focus-visible",
        ".tile-os-ctrl-btn:focus-visible",
        ".tile-ribbon-btn:focus-visible",
        ".tile-win-btn:focus-visible",
        ".settings-nav-item:focus-visible",
        ".vault-list-item-btn:focus-visible",
        ".tile-action-item:focus-visible",
        ".tile-action-ws-btn:focus-visible",
        ".tile-switcher-scope-btn:focus-visible",
        ".shell-dialog-btn:focus-visible",
        ".tile-toast-undo:focus-visible",
        ".dview-sort-button:focus-visible",
        ".dview-link-chip:focus-visible",
        ".radial-editor-crumb:focus-visible",
        ".radial-editor-center:focus-visible",
        ".radial-editor-slice:focus-visible",
    ]) {
        assert.equal(
            shellStyles.includes(selector),
            true,
            `shell CSS must define explicit :focus-visible ring for ${selector}`
        );
    }

    const radialCenterFocus = extractRuleBody(
        overlaysCss,
        /\n\n\.radial-menu-center:focus-visible\s*\{([^}]*)\}/,
        ".radial-menu-center:focus-visible"
    );
    assert.equal(radialCenterFocus.includes("outline: 2px solid var(--accent);"), true);
    const radialCenterHoverBlock = extractRuleBody(
        overlaysCss,
        /\.radial-menu-center:hover,\n\.radial-menu-center:focus-visible\s*\{([^}]*)\}/,
        ".radial-menu-center hover/focus"
    );
    assert.equal(radialCenterHoverBlock.includes("outline: none"), false);

    const radialNodeFocus = extractRuleBody(
        overlaysCss,
        /\n\n\.radial-menu-node:focus-visible:not\(:disabled\)\s*\{([^}]*)\}/,
        ".radial-menu-node:focus-visible:not(:disabled)"
    );
    assert.equal(radialNodeFocus.includes("outline: 2px solid var(--accent);"), true);
    const radialNodeHoverBlock = extractRuleBody(
        overlaysCss,
        /\.radial-menu-node:hover:not\(:disabled\),\n\.radial-menu-node:focus-visible:not\(:disabled\),\n\.radial-menu-node\.is-active:not\(:disabled\)\s*\{([^}]*)\}/,
        ".radial-menu-node hover/focus/active"
    );
    assert.equal(radialNodeHoverBlock.includes("outline: none"), false);

    // 5. Responsive .radial-editor-workspace container query and responsive .radial-editor-canvas.
    const settingsBodyRule = extractRuleBody(
        modalsCss,
        /(?:^|\n)\.settings-body\s*\{([^}]*)\}/,
        ".settings-body"
    );
    assert.equal(
        settingsBodyRule.includes("container-type: inline-size;"),
        true,
        ".settings-body must establish an inline-size CSS container"
    );
    assert.equal(
        /@container\s*\(max-width:\s*620px\)\s*\{[\s\S]*?\.radial-editor-workspace\s*\{[\s\S]*?grid-template-columns:\s*1fr;/.test(
            viewsCss
        ),
        true,
        "views.css must stack .radial-editor-workspace to 1 column at @container (max-width: 620px)"
    );
    const radialCanvasRule = extractRuleBody(
        viewsCss,
        /(?:^|\n)\.radial-editor-canvas\s*\{([^}]*)\}/,
        ".radial-editor-canvas"
    );
    assert.equal(radialCanvasRule.includes("width: min(320px, 100%);"), true);
    assert.equal(radialCanvasRule.includes("aspect-ratio: 1;"), true);
    assert.equal(radialCanvasRule.includes("height: auto;"), true);
});

test("Shell square icon buttons reset UA button padding and Ribbon compartments keep symmetric spacing", () => {
    const tileShellStyles = readFileSync(TILE_SHELL_CSS_URL, "utf8");
    const overlaysStyles = readFileSync(OVERLAYS_CSS_URL, "utf8");

    for (const [selectorName, pattern] of [
        [".tile-ribbon-btn", /(?:^|\n)\.tile-ribbon-btn\s*\{([^}]*)\}/],
        [".tile-ws-add-btn", /(?:^|\n)\.tile-ws-add-btn\s*\{([^}]*)\}/],
        [".tile-os-ctrl-btn", /(?:^|\n)\.tile-os-ctrl-btn\s*\{([^}]*)\}/],
    ]) {
        const ruleBody = extractRuleBody(tileShellStyles, pattern, selectorName);
        assert.equal(
            ruleBody.includes("padding: 0;"),
            true,
            `${selectorName} must declare padding: 0 so WebKitGTK UA button padding does not offset centered icons`
        );
    }

    const actionWorkspaceButtonBody = extractRuleBody(
        overlaysStyles,
        /(?:^|\n)\.tile-action-ws-btn\s*\{([^}]*)\}/,
        ".tile-action-ws-btn"
    );
    assert.equal(
        actionWorkspaceButtonBody.includes("padding: 0;") &&
            actionWorkspaceButtonBody.includes("display: inline-flex;") &&
            actionWorkspaceButtonBody.includes("align-items: center;") &&
            actionWorkspaceButtonBody.includes("justify-content: center;"),
        true,
        ".tile-action-ws-btn must reset button padding and center its workspace index with inline-flex"
    );

    const ribbonBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-ribbon\s*\{([^}]*)\}/,
        ".tile-ribbon"
    );
    const ribbonTopBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-ribbon-top\s*\{([^}]*)\}/,
        ".tile-ribbon-top"
    );
    const ribbonBottomBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-ribbon-bottom\s*\{([^}]*)\}/,
        ".tile-ribbon-bottom"
    );
    assert.equal(
        ribbonBody.includes("padding: 6px 0;") &&
            ribbonTopBody.includes("padding-bottom: 6px;") &&
            ribbonBottomBody.includes("padding-top: 6px;"),
        true,
        "desktop vertical ribbon must use symmetric 6px end padding matching its 6px button gap"
    );

    const mobileRibbonBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon\s*\{([^}]*)\}/,
        "mobile .tile-ribbon"
    );
    const mobileRibbonTopBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-top\s*\{([^}]*)\}/,
        "mobile .tile-ribbon-top"
    );
    const mobileRibbonBottomBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-bottom,\s*\n\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-bottom-plugins\s*\{([^}]*)\}/,
        "mobile .tile-ribbon-bottom"
    );
    const mobileRibbonButtonBody = extractRuleBody(
        tileShellStyles,
        /(?:^|\n)\.tile-app-shell\[data-ribbon-placement="bottom"\]\s+\.tile-ribbon-btn\s*\{([^}]*)\}/,
        "mobile .tile-ribbon-btn"
    );
    assert.equal(
        mobileRibbonBody.includes("padding: 4px 8px;") &&
            mobileRibbonTopBody.includes("padding-right: 8px;") &&
            mobileRibbonBottomBody.includes("padding-left: 8px;"),
        true,
        "mobile bottom ribbon must match 8px outer and separator padding on leading and trailing compartments"
    );
    assert.equal(
        mobileRibbonButtonBody.includes("padding: 2px 6px;"),
        true,
        "mobile bottom .tile-ribbon-btn must retain symmetric padding: 2px 6px override"
    );
});

test("WCAG 2.1 AA contrast check passes >= 4.5:1 for all semantic fg/soft-bg pairs in dark and light themes", () => {
    const tokensCss = readFileSync(TOKENS_CSS_URL, "utf8");
    const parseTokenBlock = (blockBody) => {
        /** @type {Map<string, string>} */
        const map = new Map();
        for (const match of blockBody.matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*(.+?)\s*;\s*$/gm)) {
            map.set(match[1], match[2]);
        }
        return map;
    };
    const parseHex = (hex) => {
        const clean = hex.trim().replace(/^#/, "");
        assert.equal(clean.length, 6, `expected 6-digit hex color, got ${hex}`);
        return [
            Number.parseInt(clean.slice(0, 2), 16),
            Number.parseInt(clean.slice(2, 4), 16),
            Number.parseInt(clean.slice(4, 6), 16),
        ];
    };
    const parseRgba = (expr) => {
        const match = expr.match(
            /rgba\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\)/
        );
        assert.equal(match !== null, true, `expected rgba() tint token, got ${expr}`);
        return {
            alpha: Number(match[4]),
            rgb: [Number(match[1]), Number(match[2]), Number(match[3])],
        };
    };
    const blendOver = (fgRgb, alpha, bgRgb) => [
        fgRgb[0] * alpha + bgRgb[0] * (1 - alpha),
        fgRgb[1] * alpha + bgRgb[1] * (1 - alpha),
        fgRgb[2] * alpha + bgRgb[2] * (1 - alpha),
    ];
    const relativeLuminance = (rgb) => {
        const channels = rgb.map((channel) => {
            const normalized = channel / 255;
            return normalized <= 0.04045
                ? normalized / 12.92
                : ((normalized + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
    };
    const contrastRatio = (rgbA, rgbB) => {
        const lumA = relativeLuminance(rgbA);
        const lumB = relativeLuminance(rgbB);
        return (Math.max(lumA, lumB) + 0.05) / (Math.min(lumA, lumB) + 0.05);
    };

    const darkTokens = parseTokenBlock(
        extractRuleBody(tokensCss, ROOT_BLOCK_PATTERN, ":root dark tokens")
    );
    const lightTokens = parseTokenBlock(
        extractRuleBody(tokensCss, LIGHT_THEME_BLOCK_PATTERN, 'html[data-theme="light"] tokens')
    );

    assert.equal(
        lightTokens.get("--danger"),
        "#b42c2c",
        "light-theme --danger must be darkened to #b42c2c for WCAG 2.1 AA contrast"
    );

    const semanticPairs = [
        ["--accent", "--accent-soft"],
        ["--success", "--success-soft"],
        ["--danger", "--danger-soft"],
        ["--warn", "--warn-soft"],
        ["--template", "--template-soft"],
    ];

    for (const [themeName, tokens, restingPlanes] of [
        ["dark", darkTokens, ["--bg", "--surface", "--surface-alt"]],
        ["light", lightTokens, ["--surface", "--surface-alt", "--bg"]],
    ]) {
        for (const planeName of restingPlanes) {
            const planeRgb = parseHex(tokens.get(planeName) ?? "");
            for (const textToken of ["--text", "--text-muted"]) {
                const textRgb = parseHex(tokens.get(textToken) ?? "");
                const ratio = contrastRatio(textRgb, planeRgb);
                assert.equal(
                    ratio >= 4.5,
                    true,
                    `${themeName} ${textToken} on ${planeName} contrast ${ratio.toFixed(2)} must be >= 4.5:1`
                );
            }
            for (const [fgToken, softToken] of semanticPairs) {
                const fgRgb = parseHex(tokens.get(fgToken) ?? "");
                const { alpha, rgb: softRgb } = parseRgba(tokens.get(softToken) ?? "");
                const compositedBg = blendOver(softRgb, alpha, planeRgb);
                const plainRatio = contrastRatio(fgRgb, planeRgb);
                const softRatio = contrastRatio(fgRgb, compositedBg);
                assert.equal(
                    plainRatio >= 4.5,
                    true,
                    `${themeName} ${fgToken} on ${planeName} contrast ${plainRatio.toFixed(2)} must be >= 4.5:1`
                );
                assert.equal(
                    softRatio >= 4.5,
                    true,
                    `${themeName} ${fgToken} on ${softToken} over ${planeName} contrast ${softRatio.toFixed(2)} must be >= 4.5:1`
                );
            }
        }

        // Solid button foreground pairs must also exceed 4.5:1.
        const onAccentRatio = contrastRatio(
            parseHex(tokens.get("--on-accent") ?? ""),
            parseHex(tokens.get("--accent") ?? "")
        );
        const onDangerRatio = contrastRatio(
            parseHex(tokens.get("--on-danger") ?? ""),
            parseHex(tokens.get("--danger") ?? "")
        );
        assert.equal(onAccentRatio >= 4.5, true, `${themeName} --on-accent on --accent must be >= 4.5:1`);
        assert.equal(onDangerRatio >= 4.5, true, `${themeName} --on-danger on --danger must be >= 4.5:1`);
    }

    // Light --danger over --danger-soft must even pass on --surface-hover.
    const lightDangerRgb = parseHex(lightTokens.get("--danger") ?? "");
    const lightDangerSoft = parseRgba(lightTokens.get("--danger-soft") ?? "");
    const lightHoverRgb = parseHex(lightTokens.get("--surface-hover") ?? "");
    const dangerOnHoverSoft = contrastRatio(
        lightDangerRgb,
        blendOver(lightDangerSoft.rgb, lightDangerSoft.alpha, lightHoverRgb)
    );
    assert.equal(
        dangerOnHoverSoft >= 4.5,
        true,
        `light --danger over --danger-soft on --surface-hover (${dangerOnHoverSoft.toFixed(2)}) must be >= 4.5:1`
    );
});

test("Wave 3C CSS guardrails: composited drop preview, zero backdrop-filter, stacked toasts, single tile border, plane continuity, focus rings, and UI kit builders", () => {
    const shellStyles = readShellStylesheet();
    const tileShellCss = readFileSync(TILE_SHELL_CSS_URL, "utf8");
    const windowShellCss = readFileSync(WINDOW_SHELL_CSS_URL, "utf8");
    const overlaysCss = readFileSync(OVERLAYS_CSS_URL, "utf8");
    const modalsCss = readFileSync(MODALS_CSS_URL, "utf8");
    const primitivesCss = readFileSync(PRIMITIVES_CSS_URL, "utf8");
    const viewsCss = readFileSync(VIEWS_CSS_URL, "utf8");
    const uiKitCss = readFileSync(STRATOMICON_UI_CSS_URL, "utf8");

    // 1. .tile-drop-preview must NOT transition layout geometry (left/top/width/height).
    const dropPreviewBody = extractRuleBody(
        tileShellCss,
        /(?:^|\n)\.tile-drop-preview\s*\{([^}]*)\}/,
        ".tile-drop-preview"
    );
    assert.equal(
        /\b(?:left|top|width|height)\b/.test(dropPreviewBody),
        false,
        ".tile-drop-preview must not transition layout properties left/top/width/height"
    );
    assert.equal(
        dropPreviewBody.includes("transition: opacity"),
        true,
        ".tile-drop-preview must transition composited opacity only"
    );

    // 2. Zero backdrop-filter across shell and UI kit stylesheets (avoid full-viewport GPU readback).
    assert.equal(
        shellStyles.includes("backdrop-filter"),
        false,
        "shell CSS must omit expensive full-viewport backdrop-filter"
    );
    assert.equal(
        uiKitCss.includes("backdrop-filter"),
        false,
        "stratomicon-ui.css must omit expensive full-viewport backdrop-filter"
    );

    // 3. Stacked .tile-toast-host flex column + mobile bottom Ribbon clearance.
    const toastHostBody = extractRuleBody(
        overlaysCss,
        /(?:^|\n)\.tile-toast-host\s*\{([^}]*)\}/,
        ".tile-toast-host"
    );
    assert.equal(
        toastHostBody.includes("display: flex;") &&
            toastHostBody.includes("flex-direction: column;") &&
            toastHostBody.includes("align-items: flex-end;") &&
            toastHostBody.includes("gap: 8px;"),
        true,
        ".tile-toast-host must stack multiple toasts vertically with flex column gap"
    );
    assert.equal(
        /@media\s*\(max-width:\s*639px\)\s*\{[\s\S]*?\.tile-toast-host\s*\{[\s\S]*?bottom:\s*calc\(54px\s*\+\s*12px\s*\+\s*env\(safe-area-inset-bottom,\s*0px\)\);/.test(
            overlaysCss
        ),
        true,
        ".tile-toast-host must clear the 54px mobile bottom Ribbon with safe-area-inset-bottom"
    );

    // 4. Single crisp 1px focused tile border without redundant inset box-shadow.
    const focusedTileBody = extractRuleBody(
        windowShellCss,
        /(?:^|\n)\.tile-window\[data-focused="true"\]\s*\{([^}]*)\}/,
        '.tile-window[data-focused="true"]'
    );
    assert.equal(
        focusedTileBody.includes("border-color: var(--accent);"),
        true,
        ".tile-window[data-focused=true] must keep 1px accent border"
    );
    assert.equal(
        focusedTileBody.includes("box-shadow"),
        false,
        ".tile-window[data-focused=true] must remove redundant inset 1px accent box-shadow"
    );

    // 5. Light-mode plane continuity via var(--chrome-bg) on hover-reveal header and drawer tabs.
    const hoverHeaderBody = extractRuleBody(
        windowShellCss,
        /(?:^|\n)\.tile-window\[data-header-mode="hover-reveal"\]\s+\.tile-window-header\s*\{([^}]*)\}/,
        "hover-reveal .tile-window-header"
    );
    assert.equal(
        hoverHeaderBody.includes("var(--chrome-bg)"),
        true,
        "hover-reveal .tile-window-header must use var(--chrome-bg) for plane continuity"
    );
    const drawerTabsBody = extractRuleBody(
        windowShellCss,
        /(?:^|\n)\.tile-drawer-tabs\s*\{([^}]*)\}/,
        ".tile-drawer-tabs"
    );
    assert.equal(
        drawerTabsBody.includes("background: var(--chrome-bg);"),
        true,
        ".tile-drawer-tabs must use var(--chrome-bg) for plane continuity"
    );

    // 6. Desktop .tile-ribbon-actions vertical scroll containment.
    const ribbonActionsBody = extractRuleBody(
        tileShellCss,
        /(?:^|\n)\.tile-ribbon-actions\s*\{([^}]*)\}/,
        ".tile-ribbon-actions"
    );
    assert.equal(
        ribbonActionsBody.includes("overflow-y: auto;") &&
            ribbonActionsBody.includes("overflow-x: hidden;") &&
            ribbonActionsBody.includes("scrollbar-width: none;"),
        true,
        "desktop .tile-ribbon-actions must allow vertical scrolling without horizontal overflow or visible scrollbar"
    );

    // 7. Complete :focus-visible / :focus-within coverage and Forced-Colors-compatible input focus rings.
    for (const selector of [
        ".tile-empty-card:focus-visible",
        ".tile-switcher-header:focus-within",
        ".plugin-row-disclosure:focus-visible",
    ]) {
        assert.equal(shellStyles.includes(selector), true, `shell CSS must define ${selector}`);
    }
    for (const selector of [
        ".skit-card-interactive:focus-visible",
        ".skit-list-row:focus-visible",
        ".skit-chip:focus-visible",
        ".skit-chip-remove:focus-visible",
        ".skit-status-pill-interactive:focus-visible",
        ".skit-search-input-clear:focus-visible",
        ".skit-kv-copy-btn:focus-visible",
    ]) {
        assert.equal(uiKitCss.includes(selector), true, `stratomicon-ui.css must define ${selector}`);
    }
    assert.equal(
        primitivesCss.includes("outline: 2px solid transparent;") &&
            uiKitCss.includes("outline: 2px solid transparent;"),
        true,
        "input focus rules must use Forced-Colors-compatible outline: 2px solid transparent"
    );
    assert.equal(
        primitivesCss.includes('.btn[aria-pressed="true"]:not(:disabled)'),
        true,
        ".btn pressed state must guard against :disabled"
    );
    assert.equal(
        primitivesCss.includes("background: var(--surface-hover);"),
        true,
        ".btn hover must use var(--surface-hover)"
    );

    // 8. Zero nested scroll-trap on File handling extension list + containment + missing classes + zero stray 3px/5px radii.
    assert.equal(
        viewsCss.includes('[data-section="file-handling"] .file-handling-row-list'),
        false,
        "views.css must remove nested scroll-trap on [data-section=file-handling] .file-handling-row-list"
    );
    assert.equal(
        modalsCss.includes("contain: layout paint;") && viewsCss.includes("contain: layout paint;"),
        true,
        "settings body and scrollable lists must declare contain: layout paint"
    );
    for (const requiredClass of [
        ".image-tag-storage-settings-error",
        ".image-tag-storage-select",
        ".image-tag-storage-label",
        ".plugin-host-permission-readonly-item",
        ".settings-search-row",
        ".settings-panel-row",
    ]) {
        assert.equal(viewsCss.includes(requiredClass), true, `views.css must define ${requiredClass}`);
    }
    assert.equal(
        windowShellCss.includes(".plugin-sandbox-error-actions") &&
            windowShellCss.includes("margin-top: 10px;"),
        true,
        "window_shell.css must define .plugin-sandbox-error-actions with margin-top: 10px"
    );
    assert.equal(
        /border-radius:\s*(?:3px|5px)\b/.test(shellStyles),
        false,
        "shell CSS must normalize stray 3px/5px border-radius values onto tokens"
    );
    const exclusionsInputBody = extractRuleBody(
        viewsCss,
        /(?:^|\n)\.skit-textarea\.vault-exclusions-input,\s*\n\.vault-exclusions-input\s*\{([^}]*)\}/,
        ".vault-exclusions-input"
    );
    assert.equal(
        exclusionsInputBody.includes("border-radius: var(--radius-sm);"),
        true,
        ".vault-exclusions-input must use var(--radius-sm)"
    );

    // 9. Compact UI kit variants + 4 pinned new builders in stratomicon-ui.css.
    for (const kitSelector of [
        ".skit-input-sm",
        ".skit-select-sm",
        ".skit-toolbar-compact",
        ".skit-empty-state-compact",
        ".skit-search-input",
        ".skit-search-input-field",
        ".skit-search-input-clear",
        ".skit-kv-list",
        ".skit-kv-row",
        ".skit-kv-key",
        ".skit-kv-value",
        ".skit-kv-copy-btn",
        ".skit-chip-list",
        ".skit-chip-remove",
        "@media (pointer: coarse)",
        ".skit-status-pill",
        ".skit-status-pill-interactive",
        ".skit-status-pill-dot",
        ".skit-status-pill-success",
        ".skit-status-pill-danger",
    ]) {
        assert.equal(
            uiKitCss.includes(kitSelector),
            true,
            `stratomicon-ui.css must define ${kitSelector}`
        );
    }
});

test("app-media metadata bar path overlay and subtle copy button obey Tier 2 tokens and non-blue subtle styling", () => {
    const appMediaCss = readFileSync(APP_MEDIA_CSS_URL, "utf8");

    const metaBarBody = extractRuleBody(
        appMediaCss,
        /(?:^|\n)\.media-viewer-meta-bar\s*\{([^}]*)\}/,
        ".media-viewer-meta-bar"
    );
    assert.equal(metaBarBody.includes("display: flex;"), true);
    assert.equal(metaBarBody.includes("align-items: center;"), true);

    const copyBtnBody = extractRuleBody(
        appMediaCss,
        /(?:^|\n)\.media-meta-copy-btn\s*\{([^}]*)\}/,
        ".media-meta-copy-btn"
    );
    assert.equal(copyBtnBody.includes("background: transparent;"), true);
    assert.equal(copyBtnBody.includes("color: var(--text-muted);"), true);
    assert.equal(
        copyBtnBody.includes("var(--accent)"),
        false,
        "Metadata bar copy button must be subtle and must not use blue --accent fill or border"
    );

    const copyBtnHoverBody = extractRuleBody(
        appMediaCss,
        /(?:^|\n)\.media-meta-copy-btn:hover:not\(:disabled\)\s*\{([^}]*)\}/,
        ".media-meta-copy-btn:hover:not(:disabled)"
    );
    assert.equal(copyBtnHoverBody.includes("background: var(--surface-hover);"), true);
    assert.equal(copyBtnHoverBody.includes("color: var(--text);"), true);
    assert.equal(
        copyBtnHoverBody.includes("var(--accent)"),
        false,
        "Metadata bar copy button hover must remain neutral and not turn blue"
    );

    const overlayBody = extractRuleBody(
        appMediaCss,
        /(?:^|\n)\.media-meta-path-overlay\s*\{([^}]*)\}/,
        ".media-meta-path-overlay"
    );
    assert.equal(overlayBody.includes("position: fixed;"), true);
    assert.equal(overlayBody.includes("background: var(--surface);"), true);
    assert.equal(overlayBody.includes("border: 1px solid var(--border);"), true);
    assert.equal(overlayBody.includes("box-shadow: var(--shadow-popover);"), true);
    assert.equal(
        overlayBody.includes("backdrop-filter"),
        false,
        "Path overlay must never use backdrop-filter"
    );

    assert.equal(appMediaCss.includes(".media-meta-copy-btn:focus-visible"), true);
    assert.equal(appMediaCss.includes(".media-meta-bar-path:focus-visible"), true);
    assert.equal(appMediaCss.includes(".media-viewer-meta-bar:focus-within"), true);
    assert.equal(
        appMediaCss.includes(".media-meta-path-overlay,\n    .media-meta-copy-btn") ||
            (appMediaCss.includes("@media (forced-colors: active)") &&
                appMediaCss.slice(appMediaCss.indexOf("@media (forced-colors: active)")).includes(".media-meta-path-overlay") &&
                appMediaCss.slice(appMediaCss.indexOf("@media (forced-colors: active)")).includes(".media-meta-copy-btn")),
        true,
        "Forced-colors media query must cover path overlay and copy button"
    );
});

test("Settings modal widens dialog, scrolls .settings-nav cleanly, removes dead checkbox rules, and styles Forced-Colors switches and Actions overview", () => {
    const modalsCss = readFileSync(MODALS_CSS_URL, "utf8");
    const uiKitCss = readFileSync(STRATOMICON_UI_CSS_URL, "utf8");
    const viewsCss = readFileSync(VIEWS_CSS_URL, "utf8");

    const dialogBody = extractRuleBody(
        modalsCss,
        /(?:^|\n)\.settings-modal-dialog\s*\{([^}]*)\}/,
        ".settings-modal-dialog"
    );
    assert.equal(dialogBody.includes("max-width: min(920px, 92vw);"), true);
    assert.equal(dialogBody.includes("height: min(680px, 88vh);"), true);

    const navBody = extractRuleBody(
        modalsCss,
        /(?:^|\n)\.settings-nav\s*\{([^}]*)\}/,
        ".settings-nav"
    );
    assert.equal(navBody.includes("width: 200px;"), true);
    assert.equal(navBody.includes("overflow-y: auto;"), true);
    assert.equal(navBody.includes("min-height: 0;"), true);
    assert.equal(navBody.includes("overscroll-behavior: contain;"), true);
    assert.equal(navBody.includes("scrollbar-gutter: stable;"), true);
    assert.equal(navBody.includes("contain: layout paint;"), true);

    for (const [pattern, label] of [
        [/(?:^|\n)\.settings-nav-heading\s*\{([^}]*)\}/, ".settings-nav-heading"],
        [/(?:^|\n)\.settings-nav-item\s*\{([^}]*)\}/, ".settings-nav-item"],
        [/(?:^|\n)\.settings-nav-plugin-section\s*\{([^}]*)\}/, ".settings-nav-plugin-section"],
        [
            /(?:^|\n)\.settings-core-nav-list,\s*\n\.settings-plugin-nav-list\s*\{([^}]*)\}/,
            ".settings-core-nav-list / .settings-plugin-nav-list",
        ],
    ]) {
        const body = extractRuleBody(modalsCss, pattern, label);
        assert.equal(
            body.includes("flex-shrink: 0;"),
            true,
            `${label} must declare flex-shrink: 0 to avoid collapsing inside scrollable .settings-nav`
        );
    }

    const compactMedia = extractRuleBody(
        modalsCss,
        MAX_WIDTH_900_MEDIA_PATTERN,
        "@media (max-width: 900px) in modals.css"
    );
    const compactNavBody = extractRuleBody(
        compactMedia,
        /\.settings-nav\s*\{([^}]*)\}/,
        ".settings-nav inside @media (max-width: 900px)"
    );
    assert.equal(
        compactNavBody.includes("overflow-y: hidden;"),
        true,
        "@media (max-width: 900px) .settings-nav must explicitly set overflow-y: hidden"
    );

    assert.equal(
        modalsCss.includes(".settings-checkbox-toggle"),
        false,
        "modals.css must remove dead .settings-checkbox-toggle selector"
    );
    assert.equal(
        modalsCss.includes(".server-checkbox-label"),
        false,
        "modals.css must remove dead .server-checkbox-label selector"
    );

    const forcedColorsIndex = uiKitCss.indexOf("@media (forced-colors: active)");
    assert.equal(
        forcedColorsIndex !== -1,
        true,
        "stratomicon-ui.css must declare @media (forced-colors: active) for .skit-toggle"
    );
    const forcedColorsSlice = uiKitCss.slice(forcedColorsIndex);
    assert.equal(forcedColorsSlice.includes(".skit-toggle"), true);
    assert.equal(forcedColorsSlice.includes(".skit-toggle-thumb"), true);
    assert.equal(forcedColorsSlice.includes("border: 1px solid ButtonText;"), true);
    assert.equal(forcedColorsSlice.includes("background: Highlight;"), true);
    assert.equal(forcedColorsSlice.includes("border-color: Highlight;"), true);
    assert.equal(forcedColorsSlice.includes("border: 2px solid ButtonText;"), true);
    assert.equal(forcedColorsSlice.includes("background: ButtonText;"), true);
    assert.equal(forcedColorsSlice.includes("background: HighlightText;"), true);
    assert.equal(forcedColorsSlice.includes("border-color: HighlightText;"), true);

    assert.equal(viewsCss.includes(".actions-overview-root"), true);
    assert.equal(viewsCss.includes(".actions-overview-shortcut-group.is-collision"), true);
    assert.equal(viewsCss.includes(".vault-storage-settings-scroll"), true);
    assert.equal(viewsCss.includes("backdrop-filter"), false);
});

test("app-media.css hides unready video frames with compositor-only opacity and keeps fitted video backdrop transparent", () => {
    const mediaCss = readFileSync(APP_MEDIA_CSS_URL, "utf8");

    const unreadyBody = extractRuleBody(
        mediaCss,
        /(?:^|\n)\.video-viewer-video\[data-video-ready="false"\],\s*\n\.video-block-video\[data-video-ready="false"\]\s*\{([^}]*)\}/,
        '.video-viewer-video[data-video-ready="false"], .video-block-video[data-video-ready="false"]'
    );
    assert.equal(
        unreadyBody.includes("opacity: 0;"),
        true,
        "unready video elements must use opacity: 0 so WebKitGTK/GStreamer continues decoding"
    );
    assert.equal(
        unreadyBody.includes("visibility: hidden"),
        false,
        "unready video rule must not use visibility: hidden"
    );
    assert.equal(
        unreadyBody.includes("display: none"),
        false,
        "unready video rule must not use display: none"
    );

    const videoBody = extractRuleBody(
        mediaCss,
        /(?:^|\n)\.video-viewer-video\s*\{([^}]*)\}/,
        ".video-viewer-video"
    );
    assert.equal(
        videoBody.includes("opacity"),
        false,
        ".video-viewer-video must not transition opacity so ready frames reveal instantly"
    );

    const videoFitBody = extractRuleBody(
        mediaCss,
        /(?:^|\n)\.video-viewer-video-fit\s*\{([^}]*)\}/,
        ".video-viewer-video-fit"
    );
    assert.equal(videoFitBody.includes("width: 100%;"), true);
    assert.equal(videoFitBody.includes("height: 100%;"), true);
    assert.equal(videoFitBody.includes("object-fit: contain;"), true);
    assert.equal(
        videoFitBody.includes("background: transparent;"),
        true,
        ".video-viewer-video-fit must keep background transparent so stage backdrop does not flash on reveal"
    );
});
