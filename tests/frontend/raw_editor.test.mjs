// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    RAW_EDITOR_LINE_HEIGHT_PX,
    buildRawEditorDom,
    computeLineCount,
    isRawModeLocked,
    parseFallbackDiagnosticFromError,
    resolveLineHighlightSegments,
    scrollRawErrorIntoView,
    syncRawActiveLineHighlight,
    syncRawEditorScroll,
    syncRawErrorHighlight,
    syncRawLineNumbers,
} from "../../plugins/core/app-docs/ui/raw_editor.js";
import {
    RAW_WRAP_CONTINUATION_GLYPH,
    computeVisualLineHeightPx,
    computeVisualLineTopPx,
    createRawWrapMeasureCache,
    measureWrappedLineRows,
    resetRawWrapMeasureCache,
    syncRawEditorWrapMode,
    visualRowCountsEqual,
} from "../../plugins/core/app-docs/ui/raw_editor_wrap.js";
import {
    WELCOME_ENTITY_ID,
    createFakeTransport,
    expandFileTreeFolder,
    mountApp,
} from "./helpers/app_base_harness.mjs";
import {
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";

function createTestGlobal() {
    return {
        addEventListener() {},
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };
}

function waitMs(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

test("raw_editor pure helpers count lines, map single/multi-line/Unicode/EOL spans, and sync scroll transforms", () => {
    assert.equal(computeLineCount(""), 1);
    assert.equal(computeLineCount("one"), 1);
    assert.equal(computeLineCount("one\ntwo\nthree"), 3);
    assert.equal(computeLineCount("one\ntwo\n"), 3);

    const multiLineSource = 'document "doc-a" {\n  block "b1" text {\n    body "\u{1D400} bad"\n  }\n}\n';
    const singleLine = resolveLineHighlightSegments(multiLineSource, {
        code: "nom_unexpected_token",
        endColumn: 18,
        endLine: 3,
        endOffset: 55,
        message: "Unexpected token (line 3)",
        startColumn: 10,
        startLine: 3,
        startOffset: 47,
    });
    assert.equal(singleLine.startLine, 3);
    assert.equal(singleLine.endLine, 3);
    assert.equal(singleLine.segments.length, 1);
    assert.equal(singleLine.segments[0].prefix, "    body ");
    assert.equal(singleLine.segments[0].marked, '"\u{1D400} bad"');
    assert.equal(singleLine.segments[0].suffix, "");

    // Multi-line error span covers each affected line accurately
    const multiSpan = resolveLineHighlightSegments("line1\r\nline2\r\nline3", {
        code: "nom_unclosed_block",
        endColumn: 4,
        endLine: 3,
        endOffset: 17,
        message: "Unclosed block (line 2)",
        startColumn: 3,
        startLine: 2,
        startOffset: 9,
    });
    assert.equal(multiSpan.segments.length, 2);
    assert.deepEqual(multiSpan.segments[0], {
        lineNumber: 2,
        marked: "ne2",
        prefix: "li",
        suffix: "",
    });
    assert.deepEqual(multiSpan.segments[1], {
        lineNumber: 3,
        marked: "lin",
        prefix: "",
        suffix: "e3",
    });

    // Zero-width EOL span uses visible space fallback so mark stays visible
    const eolSpan = resolveLineHighlightSegments("abc\ndef", {
        code: "nom_unexpected_eof",
        endColumn: 4,
        endLine: 2,
        endOffset: 7,
        message: "Unexpected EOF (line 2)",
        startColumn: 4,
        startLine: 2,
        startOffset: 7,
    });
    assert.equal(eolSpan.segments[0].prefix, "def");
    assert.equal(eolSpan.segments[0].marked, " ");

    // Fallback diagnostic parser extracts line number from plain Error messages
    const fallback = parseFallbackDiagnosticFromError(
        new Error("Unexpected token in .nom source (line 2)"),
        "first\n  broken_here\nthird"
    );
    assert.equal(fallback.startLine, 2);
    assert.equal(fallback.startColumn, 3);
    assert.equal(fallback.endColumn, 14);

    // DOM builder, line numbers cache, error highlight, and scroll sync
    const documentObject = createMockDocumentFromIndexHtml();
    const dom = buildRawEditorDom(documentObject);
    const cache = { errorEndLine: 0, errorStartLine: 0, lineCount: 0 };
    syncRawLineNumbers(documentObject, dom, multiLineSource, {
        code: "nom_unexpected_token",
        endColumn: 18,
        endLine: 3,
        endOffset: 55,
        message: "Unexpected token (line 3)",
        startColumn: 10,
        startLine: 3,
        startOffset: 47,
    }, cache);
    assert.equal(dom.rawLineNumbersList.childNodes.length, 6);
    assert.equal(
        dom.rawLineNumbersList.childNodes[2].classList.contains("raw-line-number-error"),
        true
    );
    assert.equal(dom.rawLineNumbersList.childNodes[2].getAttribute("data-error-line"), "true");

    syncRawErrorHighlight(documentObject, dom, multiLineSource, {
        code: "nom_unexpected_token",
        endColumn: 18,
        endLine: 3,
        endOffset: 55,
        message: "Unexpected token (line 3)",
        startColumn: 10,
        startLine: 3,
        startOffset: 47,
    });
    assert.equal(dom.rawEditorFrame.classList.contains("raw-editor-frame-error"), true);
    assert.equal(dom.rawNomEditor.getAttribute("aria-invalid"), "true");
    assert.equal(
        dom.rawEditorHighlights.querySelector(".raw-highlight-spacer").style.height,
        `${2 * RAW_EDITOR_LINE_HEIGHT_PX}px`
    );
    assert.equal(
        dom.rawEditorHighlights.querySelector(".raw-error-mark").textContent,
        '"\u{1D400} bad"'
    );

    dom.rawNomEditor.clientHeight = 100;
    dom.rawNomEditor.scrollTop = 0;
    dom.rawNomEditor.scrollLeft = 24;
    scrollRawErrorIntoView(dom, {
        code: "nom_unexpected_token",
        endColumn: 10,
        endLine: 15,
        endOffset: 100,
        message: "Error on line 15",
        startColumn: 1,
        startLine: 15,
        startOffset: 90,
    });
    assert.ok(dom.rawNomEditor.scrollTop > 0);
    syncRawEditorScroll(dom);
    assert.equal(
        dom.rawLineNumbersList.style.transform,
        `translateY(${-dom.rawNomEditor.scrollTop}px)`
    );
    assert.equal(
        dom.rawEditorHighlights.style.transform,
        `translate(-24px, ${-dom.rawNomEditor.scrollTop}px)`
    );

    // Lock logic covers both active diagnostics and clean invalid .nom files
    assert.equal(isRawModeLocked({ activeInvalidNom: null, activeNomDiagnostic: null }, false), false);
    assert.equal(
        isRawModeLocked({ activeInvalidNom: { kind: "invalid_nom" }, activeNomDiagnostic: null }, false),
        true
    );
    assert.equal(
        isRawModeLocked({ activeInvalidNom: { kind: "invalid_nom" }, activeNomDiagnostic: null }, true),
        false
    );
    assert.equal(
        isRawModeLocked(
            { activeInvalidNom: null, activeNomDiagnostic: { code: "nom_unexpected_token" } },
            true
        ),
        true
    );
});

test("Raw Edit mode displays synchronized line numbers that update on edits and scrolling", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        autoSaveDebounceMs: 20,
        documentObject,
        globalObject: createTestGlobal(),
        transport,
    });

    try {
        await app.ready;
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const lineNumbersList = documentObject.getElementById("raw-line-numbers-list");
        const initialLines = computeLineCount(rawEditor.value);
        assert.equal(lineNumbersList.childNodes.length, initialLines);
        assert.equal(lineNumbersList.childNodes[0].textContent, "1");
        assert.equal(
            lineNumbersList.childNodes[initialLines - 1].textContent,
            String(initialLines)
        );

        // Adding new lines synchronously grows the gutter line numbers
        rawEditor.value = `${rawEditor.value}\n\n`;
        rawEditor.dispatchEvent({ type: "input" });
        assert.equal(lineNumbersList.childNodes.length, initialLines + 2);
        assert.equal(
            lineNumbersList.childNodes[initialLines + 1].textContent,
            String(initialLines + 2)
        );

        // Scrolling textarea synchronizes gutter and highlight transforms
        rawEditor.scrollTop = 63;
        rawEditor.scrollLeft = 18;
        rawEditor.dispatchEvent({ type: "scroll" });
        assert.equal(lineNumbersList.style.transform, "translateY(-63px)");
        assert.equal(
            documentObject.getElementById("raw-editor-highlights").style.transform,
            "translate(-18px, -63px)"
        );
    } finally {
        app.dispose();
    }
});

test("invalid .nom files open directly in locked Raw mode with highlighted error range, allow faulty saving, and unlock once repaired", async () => {
    const brokenRaw = 'NOM 1.0.0\n\ndocument 8bRoKeN001 {\n    doc_spec 0.1.0\n    BROKEN_SYNTAX\n}\n';
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport({
        invalidNomFiles: [{ rawNom: brokenRaw, relativePath: "projects/Broken.nom" }],
    });
    const app = mountApp({
        autoSaveDebounceMs: 250,
        documentObject,
        globalObject: createTestGlobal(),
        transport,
    });

    try {
        await app.ready;

        // 1. Invalid .nom file appears in explorer tree with ERR badge
        expandFileTreeFolder(documentObject, "projects");
        const brokenTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((item) => item.dataset.vaultFilePath === "projects/Broken.nom");
        assert.ok(brokenTreeItem, "Invalid .nom file must appear in the file tree");
        assert.equal(brokenTreeItem.dataset.invalidNom, "true");
        assert.equal(brokenTreeItem.querySelector(".tree-error-badge")?.textContent, "ERR");

        // 2. Clicking it always opens in forced Raw mode with highlighted error line + exact error mark and locked Raw toggle
        brokenTreeItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const rawPane = documentObject.getElementById("raw-pane");
        const displayPane = documentObject.getElementById("display-pane");
        const modeRawButton = documentObject.getElementById("mode-raw-button");
        const modeToggleButton = documentObject.getElementById("mode-toggle-button");
        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const lineNumbersList = documentObject.getElementById("raw-line-numbers-list");
        const highlights = documentObject.getElementById("raw-editor-highlights");

        assert.equal(rawPane.hidden, false, "Invalid .nom must force Raw mode");
        assert.equal(displayPane.hidden, true);
        assert.equal(modeRawButton.getAttribute("aria-pressed"), "true");
        assert.equal(modeRawButton.disabled, true, "Raw toggle must be locked while error exists");
        assert.equal(modeRawButton.classList.contains("mode-raw-locked"), true);
        assert.equal(documentObject.getElementById("doc-kind-badge").textContent, "Invalid .nom");
        assert.equal(documentObject.getElementById("raw-error-banner").hidden, false);
        assert.equal(
            lineNumbersList.childNodes[4].classList.contains("raw-line-number-error"),
            true,
            "Error line 5 must be highlighted in the line-number gutter"
        );
        assert.equal(highlights.querySelector(".raw-error-mark")?.textContent, "BROKEN_SYNTAX");

        // Workspace context menu disables "Raw .nom view" while error persists
        documentObject
            .getElementById("workspace-scroll")
            .dispatchEvent({ clientX: 200, clientY: 200, type: "contextmenu" });
        const menu = documentObject.body.querySelector(".context-menu");
        const rawMenuItem = menu
            .querySelectorAll(".context-menu-item")
            .find((item) => item.textContent.includes("Raw .nom view"));
        assert.ok(rawMenuItem, "Context menu must include Raw .nom view for invalid .nom");
        assert.equal(rawMenuItem.disabled, true, "Raw .nom view menu item must be disabled while error persists");

        // Clicking locked Raw button cannot deactivate Raw mode
        modeRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawPane.hidden, false);
        assert.equal(displayPane.hidden, true);

        // 3. Switch to Edit mode and save another faulty revision via Ctrl+S
        modeToggleButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawEditor.readOnly, false);

        const updatedBroken = 'NOM 1.0.0\n\ndocument 8bRoKeN001 {\n    BROKEN_SYNTAX\n}\n';
        rawEditor.value = updatedBroken;
        rawEditor.dispatchEvent({ type: "input" });
        rawEditor.dispatchEvent({ ctrlKey: true, key: "s", type: "keydown" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveRawNomFile.length, 1);
        assert.equal(transport.calls.saveRawNomFile[0].relativePath, "projects/Broken.nom");
        assert.equal(transport.calls.saveRawNomFile[0].rawSource, updatedBroken);
        assert.equal(modeRawButton.disabled, true);
        assert.equal(
            lineNumbersList.childNodes[3].classList.contains("raw-line-number-error"),
            true,
            "Error highlight must move to line 4 after saving updated faulty source"
        );
        assert.equal(highlights.querySelector(".raw-error-mark")?.textContent, "BROKEN_SYNTAX");

        // 4. Switching away to Welcome.nom and reopening Broken.nom preserves faulty saved text in locked Raw mode
        const welcomeTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((item) => item.dataset.entityId === WELCOME_ENTITY_ID);
        assert.ok(welcomeTreeItem);
        welcomeTreeItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(displayPane.hidden, false, "Valid entity opens normally outside Raw mode");
        assert.equal(modeRawButton.disabled, false);

        const brokenTreeItemAgain = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((item) => item.dataset.vaultFilePath === "projects/Broken.nom");
        brokenTreeItemAgain.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawPane.hidden, false);
        assert.equal(rawEditor.value, updatedBroken);
        assert.equal(modeRawButton.disabled, true);

        // 5. Fix syntax -> live validation clears highlight without auto-saving; leaving requires manual Save
        assert.equal(rawEditor.readOnly, false, "Reopened file preserves active tab Edit mode");
        rawEditor.value = 'NOM 1.0.0\n\ndocument 8bRoKeN001 {\n    doc_spec 0.1.0\n}\n';
        rawEditor.dispatchEvent({ type: "input" });
        await waitMs(150);

        assert.equal(
            transport.calls.saveRawNomFile.length,
            1,
            "Live validation must evaluate syntax without auto-saving"
        );
        assert.equal(documentObject.getElementById("raw-error-banner").hidden, true);
        assert.equal(highlights.querySelector(".raw-error-mark"), null);
        assert.equal(modeRawButton.disabled, false, "Fixing error must unlock Raw mode");

        // Attempting to leave Raw mode before pressing Save guards unsaved edits without auto-saving
        modeRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveRawNomFile.length,
            1,
            "Leaving dirty Raw Edit buffer must not silently auto-save"
        );
        assert.equal(rawPane.hidden, false);

        // Pressing Save persists the repaired .nom file, then leaving Raw exits cleanly
        documentObject.getElementById("raw-save-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveRawNomFile.length,
            2,
            "Pressing Save must persist the repaired .nom file"
        );

        modeRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawPane.hidden, true, "Clicking unlocked Raw after Save must exit Raw mode");
        assert.equal(displayPane.hidden, false);
        assert.equal(documentObject.getElementById("doc-kind-badge").textContent, "Document");
        const recoveredTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((item) => item.dataset.entityId === "8bRoKeN001");
        assert.ok(recoveredTreeItem, "Repaired .nom must return to indexed tree entries without ERR badge");
    } finally {
        app.dispose();
    }
});

test("Raw Edit mode supports zero-shift in-frame error overlay, Go to error jump, Tab/Shift+Tab/Enter/brace indent, Format, Revert, and Raw context menu", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        autoSaveDebounceMs: 20,
        documentObject,
        globalObject: createTestGlobal(),
        transport,
    });

    try {
        await app.ready;
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const rawFrame = documentObject.getElementById("raw-editor-frame");
        const topBar = documentObject.getElementById("raw-editor-top-bar");
        const errorBanner = documentObject.getElementById("raw-error-banner");
        const errorLocation = documentObject.getElementById("raw-error-location");
        const errorJumpButton = documentObject.getElementById("raw-error-jump-button");
        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const saveButton = documentObject.getElementById("raw-save-button");
        const formatButton = documentObject.getElementById("raw-format-button");
        const revertButton = documentObject.getElementById("raw-revert-button");
        const dirtyBadge = documentObject.getElementById("raw-dirty-badge");
        const lineNumbersList = documentObject.getElementById("raw-line-numbers-list");

        // Error overlay lives inside fixed-height #raw-editor-top-bar inside #raw-editor-frame (zero layout shift)
        assert.equal(errorBanner.parentNode, topBar);
        assert.equal(topBar.parentNode, rawFrame);
        assert.equal(errorBanner.hidden, true);
        assert.equal(saveButton.disabled, true);
        assert.equal(revertButton.disabled, true);
        assert.equal(dirtyBadge.textContent, "Saved");

        const initialWelcomeRaw = rawEditor.value;

        // Tab inserts 4 spaces by default and prevents focus loss; Shift+Tab outdents back to clean
        const specOffset = rawEditor.value.indexOf("doc_spec");
        rawEditor.setSelectionRange(specOffset, specOffset);
        let tabPrevented = false;
        rawEditor.dispatchEvent({
            key: "Tab",
            preventDefault() {
                tabPrevented = true;
            },
            type: "keydown",
        });
        assert.equal(tabPrevented, true);
        assert.equal(
            rawEditor.value,
            `${initialWelcomeRaw.slice(0, specOffset)}    ${initialWelcomeRaw.slice(specOffset)}`
        );
        assert.equal(rawEditor.selectionStart, specOffset + 4);
        assert.equal(dirtyBadge.textContent, "Unsaved");
        assert.equal(saveButton.disabled, false);
        assert.equal(revertButton.disabled, false);

        rawEditor.dispatchEvent({
            key: "Tab",
            preventDefault() {},
            shiftKey: true,
            type: "keydown",
        });
        assert.equal(rawEditor.value, initialWelcomeRaw);
        assert.equal(rawEditor.selectionStart, specOffset);
        assert.equal(dirtyBadge.textContent, "Saved");
        assert.equal(saveButton.disabled, true);

        // Brace-aware Enter and closing brace outdent work with active-line gutter highlight
        const braceText = `document ${WELCOME_ENTITY_ID} {`;
        rawEditor.value = braceText;
        rawEditor.setSelectionRange(braceText.length, braceText.length);
        rawEditor.dispatchEvent({
            key: "Enter",
            preventDefault() {},
            type: "keydown",
        });
        assert.equal(rawEditor.value, `document ${WELCOME_ENTITY_ID} {\n    `);
        assert.equal(
            lineNumbersList.childNodes[1].classList.contains("raw-line-number-active"),
            true,
            "Active caret line must highlight in the gutter"
        );

        rawEditor.dispatchEvent({
            key: "}",
            preventDefault() {},
            type: "keydown",
        });
        assert.equal(rawEditor.value, `document ${WELCOME_ENTITY_ID} {\n}`);

        // Live validation flags errors inside the top bar overlay without saving to disk
        rawEditor.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n    BROKEN_SYNTAX\n}\n`;
        rawEditor.dispatchEvent({ type: "input" });
        await waitMs(150);
        assert.equal(transport.calls.saveRawNomFile.length, 0);
        assert.equal(errorBanner.hidden, false);
        assert.equal(errorLocation.textContent, "Line 5, Col 5");
        assert.equal(errorJumpButton.hidden, false);

        // Clicking Go to error selects the exact broken token and shows selection count
        errorJumpButton.dispatchEvent({ type: "click" });
        assert.equal(
            rawEditor.value.slice(rawEditor.selectionStart, rawEditor.selectionEnd),
            "BROKEN_SYNTAX"
        );
        assert.ok(
            documentObject.getElementById("raw-cursor-position").textContent.includes("(13 sel)")
        );

        // Raw Edit right-click context menu exposes Save, Format .nom, Revert changes, Go to error, Editor settings
        rawEditor.dispatchEvent({ clientX: 240, clientY: 180, type: "contextmenu" });
        const menuLabels = documentObject.body
            .querySelector(".context-menu")
            .querySelectorAll(".context-menu-item")
            .map((item) => item.textContent);
        assert.ok(menuLabels.some((label) => label.includes("Save")));
        assert.ok(menuLabels.some((label) => label.includes("Format .nom")));
        assert.ok(menuLabels.some((label) => label.includes("Revert changes")));
        assert.ok(menuLabels.some((label) => label.includes("Go to error")));
        assert.ok(menuLabels.some((label) => label.includes("Editor settings")));

        // Format button and Shift+Alt+F format messy .nom cleanly in-buffer without saving yet
        const messySource = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\ndoc_spec   0.1.0\ntext tXt1 { body "Hi" }\n}`;
        rawEditor.value = messySource;
        rawEditor.dispatchEvent({ type: "input" });
        formatButton.dispatchEvent({ type: "click" });
        assert.equal(
            rawEditor.value,
            `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n\n    text tXt1 {\n        body "Hi"\n    }\n}\n`
        );
        assert.equal(transport.calls.saveRawNomFile.length, 0);

        rawEditor.value = messySource;
        rawEditor.dispatchEvent({
            altKey: true,
            key: "F",
            preventDefault() {},
            shiftKey: true,
            type: "keydown",
        });
        assert.equal(
            rawEditor.value,
            `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n\n    text tXt1 {\n        body "Hi"\n    }\n}\n`
        );
        assert.equal(transport.calls.saveRawNomFile.length, 0);

        // Revert restores lastSavedRawSource and clears dirty state
        revertButton.dispatchEvent({ type: "click" });
        assert.equal(rawEditor.value, initialWelcomeRaw);
        assert.equal(dirtyBadge.textContent, "Saved");
        assert.equal(saveButton.disabled, true);
        assert.equal(revertButton.disabled, true);

        // Ctrl+S persists and auto-formats valid raw .nom edits while visibilitychange does not
        rawEditor.value = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\ndoc_spec   0.1.0\ntags "ctrl"\n}\n`;
        rawEditor.dispatchEvent({ type: "input" });
        documentObject.visibilityState = "hidden";
        documentObject.dispatchEvent({ type: "visibilitychange" });
        documentObject.visibilityState = "visible";
        await flushMicrotasks();
        assert.equal(transport.calls.saveRawNomFile.length, 0);

        documentObject.dispatchEvent({
            ctrlKey: true,
            key: "s",
            preventDefault() {},
            type: "keydown",
        });
        await flushMicrotasks();
        assert.equal(transport.calls.saveRawNomFile.length, 1);
        assert.equal(
            rawEditor.value,
            `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n    doc_spec 0.1.0\n    tags "ctrl"\n}\n`
        );
        assert.equal(dirtyBadge.textContent, "Saved");
    } finally {
        app.dispose();
    }
});

test("Editor settings configure tab width, auto-format on save, and smart auto-indent via settings store", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        autoSaveDebounceMs: 20,
        documentObject,
        globalObject: createTestGlobal(),
        transport,
    });

    try {
        await app.ready;
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const rawFrame = documentObject.getElementById("raw-editor-frame");
        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const indentButton = documentObject.getElementById("raw-indent-button");
        const autoFormatIndicator = documentObject.getElementById("raw-autoformat-indicator");
        const saveButton = documentObject.getElementById("raw-save-button");

        assert.equal(indentButton.textContent, "Spaces: 4");
        assert.equal(autoFormatIndicator.textContent, "Auto-format on");
        assert.equal(rawFrame.style.getPropertyValue("--raw-tab-size"), "4");

        // Clicking Spaces: 4 opens Settings directly to the Editor tab
        indentButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(documentObject.getElementById("settings-modal").hidden, false);
        const editorTab = documentObject.getElementById("settings-tab-editor");
        const editorPane = documentObject.getElementById("settings-pane-editor");
        assert.ok(editorTab, "Settings modal must expose the Editor section tab");
        assert.equal(editorPane.hidden, false);

        // Change tab width to 2 spaces -> persists to global:editor settings and updates Raw editor live
        const tabWidthSelect = documentObject.getElementById("settings-editor-tab-width");
        tabWidthSelect.value = "2";
        tabWidthSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();

        const tabWidthWrite = transport.calls.pluginSettingsSet[0];
        assert.ok(tabWidthWrite, "changing tab width must call pluginSettingsSet");
        assert.equal(tabWidthWrite.pluginId, "app-docs");
        assert.deepEqual(tabWidthWrite.scope, { kind: "global", name: "editor" });
        assert.equal(tabWidthWrite.key, "tab_width");
        assert.equal(tabWidthWrite.value, 2);
        assert.equal(tabWidthWrite.bucket, "vault_shared");
        assert.equal(indentButton.textContent, "Spaces: 2");
        assert.equal(rawFrame.style.getPropertyValue("--raw-tab-size"), "2");

        // Editor settings pane renders Sentence-case scope badges without altering label text or control IDs.
        const sharedBadges = editorPane.querySelectorAll('[data-settings-scope-badge="vault_shared"]');
        assert.equal(sharedBadges.length, 4, "all 4 Editor setting rows must carry vault_shared scope badges");
        for (const badge of sharedBadges) {
            assert.equal(badge.classList.contains("settings-scope-badge"), true);
            assert.equal(badge.textContent, "Synced with vault");
        }
        const editorLabels = [
            editorPane.querySelector('label[for="settings-editor-tab-width"]'),
            editorPane.querySelector('label[for="settings-editor-auto-format"]'),
            editorPane.querySelector('label[for="settings-editor-auto-indent"]'),
            editorPane.querySelector('label[for="settings-editor-word-wrap"]'),
        ];
        assert.deepEqual(
            editorLabels.map((label) => label?.textContent ?? null),
            [
                "Tab width",
                "Auto-format .nom on save",
                "Smart auto-indent",
                "Word wrap in Raw editor",
            ]
        );
        const historyHeading = editorPane.querySelector(".settings-sub-heading");
        assert.equal(historyHeading?.textContent, "Version history");
        const localBadges = editorPane.querySelectorAll('[data-settings-scope-badge="vault_local"]');
        assert.equal(localBadges.length >= 1, true, "Version history must render a vault_local scope badge");
        assert.equal(localBadges[0].classList.contains("settings-scope-badge"), true);
        assert.equal(localBadges[0].textContent, "This vault (local)");

        // Tab inserts 2 spaces and Save auto-formats using 2-space indentation
        const messySource = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\ndoc_spec 0.1.0\ntext tXt1 {\nbody "Hi"\n}\n}\n`;
        rawEditor.value = messySource;
        rawEditor.setSelectionRange(rawEditor.value.indexOf("doc_spec"), rawEditor.value.indexOf("doc_spec"));
        rawEditor.dispatchEvent({ key: "Tab", preventDefault() {}, type: "keydown" });
        assert.ok(rawEditor.value.includes("\n  doc_spec 0.1.0"));

        saveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            rawEditor.value,
            `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\n  doc_spec 0.1.0\n\n  text tXt1 {\n    body "Hi"\n  }\n}\n`
        );

        // Disable auto-format on save -> Save preserves raw unformatted text verbatim
        const autoFormatToggle = documentObject.getElementById("settings-editor-auto-format");
        autoFormatToggle.checked = false;
        autoFormatToggle.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(autoFormatIndicator.textContent, "Auto-format off");

        const unformattedRaw = `NOM 1.0.0\n\ndocument ${WELCOME_ENTITY_ID} {\ndoc_spec   0.1.0\n}\n`;
        rawEditor.value = unformattedRaw;
        rawEditor.dispatchEvent({ type: "input" });
        saveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawEditor.value, unformattedRaw);

        // Disable smart auto-indent -> Enter does not intercept default newline insertion
        const autoIndentToggle = documentObject.getElementById("settings-editor-auto-indent");
        autoIndentToggle.checked = false;
        autoIndentToggle.dispatchEvent({ type: "change" });
        await flushMicrotasks();

        rawEditor.value = `document ${WELCOME_ENTITY_ID} {`;
        rawEditor.setSelectionRange(rawEditor.value.length, rawEditor.value.length);
        let enterPrevented = false;
        rawEditor.dispatchEvent({
            key: "Enter",
            preventDefault() {
                enterPrevented = true;
            },
            type: "keydown",
        });
        assert.equal(enterPrevented, false);
    } finally {
        app.dispose();
    }
});

test("index:rebuilt preserves unsaved Raw .nom buffer without wiping dirty edits", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    let capturedRebuildIndex = null;
    const helperPluginDescriptor = {
        active: true,
        blockHandlers: [],
        description: "Test helper capturing shell.rebuildIndex.",
        enabled: true,
        entityHandlers: [],
        fileHandlers: [],
        id: "test-rebuild-trigger",
        name: "Test rebuild trigger",
        origin: "core",
        packageFormat: "directory",
        permissions: [],
        required: false,
        riskCategory: "inspectable_script",
        riskLabel: "Medium",
        riskLevel: "medium",
        rulesetFiles: [],
        status: "active",
        sync: null,
        ui: {
            entry: "ui/trigger.js",
            styles: null,
            tagName: null,
        },
        uiSlots: [],
        vaultSeeds: [],
        version: "0.1.0",
        wasmArtifactAvailable: false,
        wasmCommands: [],
        wasmDeclared: false,
        wasmEnabled: false,
    };
    const baseTransport = createFakeTransport({ extraPlugins: [helperPluginDescriptor] });
    let rebuildCount = 0;
    const transport = {
        ...baseTransport,
        async rebuildIndex() {
            rebuildCount += 1;
            return {
                blockCount: 5,
                brokenLinkCount: 0,
                entityCount: 3,
                entityCountsByDirective: { document: 2, template: 1 },
                linkCount: 1,
            };
        },
    };
    const app = mountApp({
        documentObject,
        globalObject: createTestGlobal(),
        pluginModules: {
            "mock-plugin://test-rebuild-trigger/ui/trigger.js": {
                activate(context) {
                    capturedRebuildIndex = () => context.shell.rebuildIndex();
                    return { dispose() {} };
                },
            },
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();
        assert.equal(typeof capturedRebuildIndex, "function");

        // Enter Raw Edit mode and type unsaved edits.
        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const dirtyRawSource = `${rawEditor.value}\n// unsaved raw edit\n`;
        rawEditor.value = dirtyRawSource;
        rawEditor.dispatchEvent({ type: "input" });
        assert.equal(documentObject.getElementById("raw-dirty-badge").textContent, "Unsaved");

        // Trigger shell index:rebuilt directly while the Raw .nom buffer is dirty.
        await capturedRebuildIndex();
        await flushMicrotasks();

        assert.equal(rebuildCount, 1, "rebuildIndex must execute");
        assert.equal(
            rawEditor.value,
            dirtyRawSource,
            "index:rebuilt must NOT wipe unsaved Raw .nom edits in a dirty pane"
        );
        assert.equal(documentObject.getElementById("raw-dirty-badge").textContent, "Unsaved");
    } finally {
        app.dispose();
    }
});

test("Raw .nom Revert reloads latest disk version in Conflict and clears dirty state in save Error", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const base = createFakeTransport({ enforceOcc: true });
    let failNextSave = false;
    let getEntityCalls = 0;
    const transport = {
        ...base,
        async getEntity(entityId) {
            getEntityCalls += 1;
            return base.getEntity(entityId);
        },
        async saveRawNomFile(relativePath, rawNom, expectedRevision) {
            if (failNextSave) {
                failNextSave = false;
                throw new Error("Simulated disk write error");
            }
            return base.saveRawNomFile(relativePath, rawNom, expectedRevision);
        },
    };
    const app = mountApp({
        documentObject,
        globalObject: createTestGlobal(),
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const revertButton = documentObject.getElementById("raw-revert-button");
        const saveButton = documentObject.getElementById("raw-save-button");
        const firstWindowEl = documentObject.querySelectorAll(".tile-window")[0];
        const originalRaw = rawEditor.value;

        // 1. Trigger a save Error (Dirty -> Saving -> Error), then click Revert -> must restore Clean (dirty dot hidden).
        rawEditor.value = originalRaw.replace('"guide"', '"will_fail_save"');
        rawEditor.dispatchEvent({ type: "input" });
        failNextSave = true;
        saveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(firstWindowEl.querySelector(".tile-window-dirty-dot").hidden, false);

        revertButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawEditor.value, originalRaw);
        assert.equal(
            firstWindowEl.querySelector(".tile-window-dirty-dot").hidden,
            true,
            "Raw Revert from save Error must transition DocumentInstance back to Clean"
        );

        // 2. Trigger OCC Conflict by advancing disk revision externally, then hitting save -> Conflict.
        const live = await base.getEntity(WELCOME_ENTITY_ID);
        const externalFile = JSON.parse(JSON.stringify(live.file));
        externalFile.entity.fields.find((field) => field.name === "tags").arguments[0].value =
            "disk_v2_tag";
        await base.saveEntity(externalFile, live.revision);

        rawEditor.value = originalRaw.replace('"guide"', '"conflicting_local"');
        rawEditor.dispatchEvent({ type: "input" });
        saveButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            documentObject.getElementById("external-change-banner").hidden,
            false,
            "OCC conflict banner must be visible"
        );

        const getCallsBeforeRevert = getEntityCalls;
        revertButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        await flushMicrotasks();
        assert.ok(
            getEntityCalls > getCallsBeforeRevert,
            "Raw Revert in Conflict must trigger a real backend reload instead of faking Clean with stale cache"
        );
        assert.ok(
            rawEditor.value.includes("disk_v2_tag"),
            "Raw Revert in Conflict must load the newer disk source into the editor"
        );
        assert.equal(documentObject.getElementById("external-change-banner").hidden, true);
        assert.equal(firstWindowEl.querySelector(".tile-window-dirty-dot").hidden, true);
    } finally {
        app.dispose();
    }
});

test("legacy saveRawNom path without saveRawNomFile checks targetEntityId before transitioning to Saving", async () => {
    const brokenRaw =
        "NOM 1.0.0\n\ndocument 8bRoKeN001 {\n    doc_spec 0.1.0\n    BROKEN_SYNTAX\n}\n";
    const documentObject = createMockDocumentFromIndexHtml();
    const base = createFakeTransport({
        invalidNomFiles: [{ rawNom: brokenRaw, relativePath: "projects/Broken.nom" }],
    });
    const transport = {
        ...base,
        saveRawNomFile: undefined,
    };
    const app = mountApp({
        documentObject,
        globalObject: createTestGlobal(),
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        expandFileTreeFolder(documentObject, "projects");
        const brokenItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((button) => button.dataset.vaultFilePath === "projects/Broken.nom");
        assert.ok(brokenItem);
        brokenItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();

        documentObject.getElementById("mode-toggle-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const rawEditor = documentObject.getElementById("raw-nom-editor");
        const initialBroken = rawEditor.value;
        rawEditor.value = `${initialBroken}\n# edit`;
        rawEditor.dispatchEvent({ type: "input" });
        documentObject.getElementById("raw-save-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();

        // Now clicking Revert must still work (proving doc did NOT stay stuck in Saving!).
        documentObject.getElementById("raw-revert-button").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(rawEditor.value, initialBroken);
        assert.equal(
            documentObject.querySelectorAll(".tile-window")[0].querySelector(".tile-window-dirty-dot")
                .hidden,
            true,
            "invalid .nom must not remain wedged in Saving after legacy saveRawNom early return"
        );
    } finally {
        app.dispose();
    }
});

test("computeUtf8ByteLength matches TextEncoder and syncRawLineNumbers updates gutter incrementally", async () => {
    const { computeCursorAndLineCount, computeUtf8ByteLength, formatByteCount } = await import(
        "../../plugins/core/app-docs/ui/workspace_helpers.js"
    );
    const { createMockDocument } = await import("./helpers/mock_dom.mjs");

    // 1. UTF-8 byte length parity without Uint8Array allocation.
    const encoder = new TextEncoder();
    const samples = [
        "",
        "ASCII line\nsecond",
        "caf\u00e9 \u00df \u0416",
        "\u20ac \u4e2d\u6587",
        "\u{1F680}\u{1D400} emoji + math",
        "lone high \ud800 and low \udc00 surrogates",
    ];
    for (const sample of samples) {
        assert.equal(
            computeUtf8ByteLength(sample),
            encoder.encode(sample).length,
            `computeUtf8ByteLength must match TextEncoder for ${JSON.stringify(sample)}`
        );
    }
    assert.equal(formatByteCount("abc"), "3 B");

    // Single-pass cursor + line count parity.
    assert.deepEqual(computeCursorAndLineCount("a\nb\nc", 3), { column: 2, line: 2, lineCount: 3 });
    assert.deepEqual(computeCursorAndLineCount("a\nb\n", 4), { column: 1, line: 3, lineCount: 3 });

    // 2. Incremental gutter DOM updates preserve existing line <div> object identities across +1 / -1 line changes.
    const documentObject = createMockDocument();
    const rawLineNumbers = documentObject.createElement("div");
    const rawLineNumbersList = documentObject.createElement("div");
    rawLineNumbers.appendChild(rawLineNumbersList);
    const viewport = {
        rawEditorHighlights: documentObject.createElement("div"),
        rawLineNumbers,
        rawLineNumbersList,
        rawNomEditor: { scrollLeft: 0, scrollTop: 0 },
    };
    const cache = { activeLine: 0, errorEndLine: 0, errorStartLine: 0, lineCount: 0 };

    syncRawLineNumbers(documentObject, viewport, "line1\nline2\nline3", null, cache, 2, 3);
    assert.equal(rawLineNumbersList.childNodes.length, 3);
    const line1Node = rawLineNumbersList.childNodes[0];
    const line2Node = rawLineNumbersList.childNodes[1];
    const line3Node = rawLineNumbersList.childNodes[2];
    assert.equal(line2Node.classList.contains("raw-line-number-active"), true);

    // Append 1 line -> existing nodes 1..3 MUST be preserved identically!
    syncRawLineNumbers(documentObject, viewport, "line1\nline2\nline3\nline4", null, cache, 4, 4);
    assert.equal(rawLineNumbersList.childNodes.length, 4);
    assert.equal(
        rawLineNumbersList.childNodes[0],
        line1Node,
        "incremental gutter append must preserve existing line 1 node"
    );
    assert.equal(rawLineNumbersList.childNodes[1], line2Node);
    assert.equal(rawLineNumbersList.childNodes[2], line3Node);
    assert.equal(rawLineNumbersList.childNodes[3].textContent, "4");
    assert.equal(line2Node.classList.contains("raw-line-number-active"), false);
    assert.equal(rawLineNumbersList.childNodes[3].classList.contains("raw-line-number-active"), true);

    // Shrink by 2 lines with error on line 2 -> nodes 1..2 MUST still be the exact same DOM nodes!
    syncRawLineNumbers(
        documentObject,
        viewport,
        "line1\nline2",
        { endLine: 2, startLine: 2 },
        cache,
        1,
        2
    );
    assert.equal(rawLineNumbersList.childNodes.length, 2);
    assert.equal(rawLineNumbersList.childNodes[0], line1Node);
    assert.equal(rawLineNumbersList.childNodes[1], line2Node);
    assert.equal(line2Node.classList.contains("raw-line-number-error"), true);
    assert.equal(line2Node.getAttribute("data-error-line"), "true");
    assert.equal(line1Node.classList.contains("raw-line-number-active"), true);

    // Clear error on line 2 -> removes error class/attr in place preserving nodes!
    syncRawLineNumbers(documentObject, viewport, "line1\nline2", null, cache, 1, 2);
    assert.equal(rawLineNumbersList.childNodes[1], line2Node);
    assert.equal(line2Node.classList.contains("raw-line-number-error"), false);
    assert.equal(line2Node.getAttribute("data-error-line"), null);
});

test("raw_editor_wrap computes visual row offsets, measures wrapped rows in batches, and renders gutter continuation markers + active band", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const dom = buildRawEditorDom(documentObject);

    // 1. Pure visual-row geometry helpers
    const rowCounts = [1, 3, 1, 2];
    assert.equal(computeVisualLineTopPx(1, rowCounts), 0);
    assert.equal(computeVisualLineTopPx(2, rowCounts), 21);
    assert.equal(computeVisualLineTopPx(3, rowCounts), 84);
    assert.equal(computeVisualLineTopPx(4, rowCounts), 105);
    assert.equal(computeVisualLineHeightPx(2, rowCounts), 63);
    assert.equal(computeVisualLineHeightPx(3, rowCounts), 21);
    assert.equal(computeVisualLineTopPx(3, null), 42);
    assert.equal(visualRowCountsEqual([1, 3, 1], [1, 3, 1]), true);
    assert.equal(visualRowCountsEqual([1, 3, 1], [1, 2, 1]), false);

    // 2. Wrap mode toggles frame class, textarea wrap attr, and clears stale horizontal scroll
    dom.rawNomEditor.scrollLeft = 45;
    syncRawEditorWrapMode(dom, true);
    assert.equal(dom.rawEditorFrame.classList.contains("raw-editor-frame-wrap"), true);
    assert.equal(dom.rawNomEditor.getAttribute("wrap"), "soft");
    assert.equal(dom.rawNomEditor.scrollLeft, 0);

    // 3. Batched mirror measurement uses fast-path for short ASCII lines and caches long lines per width/tabWidth
    dom.rawNomEditor.clientWidth = 240;
    let measureCalls = 0;
    const originalReplaceChildren = dom.rawWrapMeasure.replaceChildren.bind(dom.rawWrapMeasure);
    dom.rawWrapMeasure.replaceChildren = (...nodes) => {
        originalReplaceChildren(...nodes);
        for (const child of dom.rawWrapMeasure.childNodes) {
            if (child.className === "raw-wrap-measure-probe") {
                child.offsetWidth = 80; // 8px per char -> ~23 safe fast-path columns
            } else if (child.className === "raw-wrap-measure-line") {
                measureCalls += 1;
                const rows = Math.max(1, Math.ceil((child.textContent ?? "").length / 26));
                child.offsetHeight = rows * RAW_EDITOR_LINE_HEIGHT_PX;
            }
        }
    };
    const measureCache = createRawWrapMeasureCache();
    const wrappedSample = [
        "NOM 1.0.0",
        '    body "Long prose sentence that wraps cleanly onto three visual rows inside a narrow pane"',
        "}",
        '    body "Second wrapped line with forty-eight chars total"',
    ].join("\n");
    const measured = measureWrappedLineRows(documentObject, dom, wrappedSample, 4, measureCache);
    assert.deepEqual(measured, [1, 4, 1, 3]);
    assert.equal(measureCalls, 2, "only lines exceeding the fast-path column threshold should be DOM-measured");
    assert.equal(dom.rawWrapMeasure.childNodes.length, 0, "measure host must clear probe nodes after batch");
    assert.equal(dom.rawEditorFrame.style.getPropertyValue("--raw-wrap-content-width"), "240px");

    // Second call with identical width/tabWidth hits line cache with zero DOM measurements
    measureCalls = 0;
    const cachedMeasured = measureWrappedLineRows(documentObject, dom, wrappedSample, 4, measureCache);
    assert.deepEqual(cachedMeasured, [1, 4, 1, 3]);
    assert.equal(measureCalls, 0);

    // 4. Gutter renders primary line number + (rows - 1) continuation `↪` markers and full active-line band
    const cache = { activeLine: 0, errorEndLine: 0, errorStartLine: 0, lineCount: 0 };
    syncRawLineNumbers(documentObject, dom, wrappedSample, null, cache, 2, 4, measured);
    const line1Cell = dom.rawLineNumbersList.childNodes[0];
    const line2Cell = dom.rawLineNumbersList.childNodes[1];
    assert.equal(line1Cell.classList.contains("raw-line-number-wrapped"), false);
    assert.equal(line1Cell.textContent, "1");
    assert.equal(line2Cell.classList.contains("raw-line-number-wrapped"), true);
    assert.equal(line2Cell.classList.contains("raw-line-number-active"), true);
    assert.equal(line2Cell.getAttribute("data-wrap-rows"), "4");
    assert.equal(line2Cell.style.height, `${4 * RAW_EDITOR_LINE_HEIGHT_PX}px`);
    assert.equal(line2Cell.querySelector(".raw-line-number-primary")?.textContent, "2");
    const continuationNodes = line2Cell.querySelectorAll(".raw-line-number-continuation");
    assert.equal(continuationNodes.length, 3);
    assert.equal(continuationNodes[0].textContent, RAW_WRAP_CONTINUATION_GLYPH);

    // Active-line highlight band covers all 4 visual rows of line 2 and syncs on scroll
    assert.equal(dom.rawActiveLineHighlight.hidden, false);
    assert.equal(
        dom.rawActiveLineHighlight.classList.contains("raw-active-line-highlight-wrapped"),
        true
    );
    assert.equal(dom.rawActiveLineHighlight.style.height, `${4 * RAW_EDITOR_LINE_HEIGHT_PX}px`);
    assert.equal(dom.rawActiveLineHighlight.dataset.topPx, "21");
    dom.rawNomEditor.scrollTop = 10;
    syncRawEditorScroll(dom);
    assert.equal(dom.rawActiveLineHighlight.style.transform, "translateY(11px)");

    // 5. Error highlight spacer and error scroll account for cumulative wrapped rows above line 4
    const line4Diag = {
        code: "nom_unexpected_token",
        endColumn: 10,
        endLine: 4,
        endOffset: 120,
        message: "Error on line 4",
        startColumn: 5,
        startLine: 4,
        startOffset: 115,
    };
    syncRawErrorHighlight(documentObject, dom, wrappedSample, line4Diag, measured);
    assert.equal(
        dom.rawEditorHighlights.querySelector(".raw-highlight-spacer")?.style.height,
        `${(1 + 4 + 1) * RAW_EDITOR_LINE_HEIGHT_PX}px`
    );
    dom.rawNomEditor.clientHeight = 80;
    dom.rawNomEditor.scrollTop = 0;
    scrollRawErrorIntoView(dom, line4Diag, measured);
    assert.equal(
        dom.rawNomEditor.scrollTop,
        (1 + 4 + 1) * RAW_EDITOR_LINE_HEIGHT_PX - RAW_EDITOR_LINE_HEIGHT_PX * 2
    );

    // 6. Disabling wrap resets gutter cells cleanly back to single-row plain text nodes
    syncRawEditorWrapMode(dom, false);
    syncRawLineNumbers(documentObject, dom, wrappedSample, null, cache, 2, 4, null);
    assert.equal(dom.rawEditorFrame.classList.contains("raw-editor-frame-wrap"), false);
    assert.equal(dom.rawNomEditor.getAttribute("wrap"), "off");
    assert.equal(dom.rawLineNumbersList.childNodes[1].classList.contains("raw-line-number-wrapped"), false);
    assert.equal(dom.rawLineNumbersList.childNodes[1].textContent, "2");
    assert.equal(dom.rawLineNumbersList.childNodes[1].style.height, "");
    syncRawActiveLineHighlight(dom, 0, null);
    assert.equal(dom.rawActiveLineHighlight.hidden, true);
});

test("Raw word wrap defaults off, toggles via toolbar pill, Alt+Z (including Read-only), and Settings -> Editor", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    const app = mountApp({
        autoSaveDebounceMs: 20,
        documentObject,
        globalObject: createTestGlobal(),
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;

    // Switch directly to Read-only Raw view (no Edit mode yet)
    documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const wrapButton = documentObject.getElementById("raw-wrap-button");
    const rawFrame = documentObject.getElementById("raw-editor-frame");
    const rawEditor = documentObject.getElementById("raw-nom-editor");

    assert.equal(wrapButton.textContent, "Wrap: Off");
    assert.equal(wrapButton.getAttribute("aria-pressed"), "false");
    assert.equal(rawFrame.classList.contains("raw-editor-frame-wrap"), false);
    assert.equal(rawEditor.getAttribute("wrap"), "off");

    // Clicking toolbar pill enables word wrap and persists `editor.word_wrap = true` to vault_shared
    wrapButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    const wrapWrite = transport.calls.pluginSettingsSet.at(-1);
    assert.ok(wrapWrite, "toggling word wrap must persist via pluginSettingsSet");
    assert.equal(wrapWrite.key, "word_wrap");
    assert.equal(wrapWrite.value, true);
    assert.equal(wrapWrite.bucket, "vault_shared");
    assert.equal(wrapButton.textContent, "Wrap: On");
    assert.equal(wrapButton.getAttribute("aria-pressed"), "true");
    assert.equal(wrapButton.classList.contains("raw-wrap-button-active"), true);
    assert.equal(rawFrame.classList.contains("raw-editor-frame-wrap"), true);
    assert.equal(rawEditor.getAttribute("wrap"), "soft");

    // Pressing Alt+Z inside Read-only Raw editor toggles wrap back off and prevents default
    let altZPrevented = false;
    rawEditor.dispatchEvent({
        altKey: true,
        ctrlKey: false,
        defaultPrevented: false,
        isComposing: false,
        key: "z",
        metaKey: false,
        preventDefault() {
            altZPrevented = true;
            this.defaultPrevented = true;
        },
        shiftKey: false,
        type: "keydown",
    });
    await flushMicrotasks();
    assert.equal(altZPrevented, true, "Alt+Z inside Raw editor must preventDefault to avoid tile layout undo");
    assert.equal(wrapButton.textContent, "Wrap: Off");
    assert.equal(rawFrame.classList.contains("raw-editor-frame-wrap"), false);

    // Toggling via Settings -> Editor checkbox updates mounted Raw editor and persists config
    const { buildEditorSettingsDom, createEditorSettingsController } = await import(
        "../../plugins/core/app-docs/ui/editor_settings_view.js"
    );
    const settingsHost = documentObject.createElement("div");
    let capturedUpdate = null;
    const settingsController = createEditorSettingsController({
        documentObject,
        getEditorConfig: () => ({ autoFormat: true, autoIndent: true, tabWidth: 4, wordWrap: false }),
        onUpdateOption: async (key, value) => {
            capturedUpdate = { key, value };
        },
    });
    const unmountSettings = settingsController.mount(settingsHost);
    t.after(() => unmountSettings());
    const wordWrapCheckbox = settingsHost.querySelector("#settings-editor-word-wrap");
    assert.ok(wordWrapCheckbox, "Editor settings must render word wrap checkbox");
    assert.equal(wordWrapCheckbox.checked, false);
    wordWrapCheckbox.checked = true;
    wordWrapCheckbox.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    assert.deepEqual(capturedUpdate, { key: "word_wrap", value: true });
    assert.ok(buildEditorSettingsDom(documentObject).wordWrapCheckbox);
});

test("Raw word wrap lazily attaches a ResizeObserver, re-measures on width change, and disconnects on disable or dispose", async (t) => {
    const documentObject = createMockDocumentFromIndexHtml();
    const transport = createFakeTransport();
    /** @type {Array<{ callback: () => void, disconnected: boolean, targets: Array<unknown> }>} */
    const observers = [];
    class FakeResizeObserver {
        constructor(callback) {
            this.record = { callback, disconnected: false, targets: [] };
            observers.push(this.record);
        }
        observe(target) {
            this.record.targets.push(target);
        }
        disconnect() {
            this.record.disconnected = true;
        }
    }
    const app = mountApp({
        autoSaveDebounceMs: 20,
        documentObject,
        globalObject: { ...createTestGlobal(), ResizeObserver: FakeResizeObserver },
        transport,
    });
    t.after(() => app.dispose());

    await app.ready;
    documentObject.getElementById("mode-raw-button").dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const rawEditor = documentObject.getElementById("raw-nom-editor");
    const rawWrapMeasure = documentObject.getElementById("raw-wrap-measure");
    const rawFrame = documentObject.getElementById("raw-editor-frame");
    const wrapButton = documentObject.getElementById("raw-wrap-button");

    assert.equal(
        observers.some((entry) => entry.targets.includes(rawEditor)),
        false,
        "word wrap disabled must not attach a ResizeObserver to #raw-nom-editor"
    );

    const originalReplaceChildren = rawWrapMeasure.replaceChildren.bind(rawWrapMeasure);
    rawWrapMeasure.replaceChildren = (...nodes) => {
        originalReplaceChildren(...nodes);
        const charsPerRow = Math.max(8, Math.floor((rawEditor.clientWidth - 18) / 8));
        for (const child of rawWrapMeasure.childNodes) {
            if (child.className === "raw-wrap-measure-probe") {
                child.offsetWidth = 80;
            } else if (child.className === "raw-wrap-measure-line") {
                const rows = Math.max(1, Math.ceil((child.textContent ?? "").length / charsPerRow));
                child.offsetHeight = rows * RAW_EDITOR_LINE_HEIGHT_PX;
            }
        }
    };

    rawEditor.clientWidth = 420;
    wrapButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();

    const wrapObserver = observers.find((entry) => entry.targets.includes(rawEditor));
    assert.ok(wrapObserver, "enabling word wrap must observe #raw-nom-editor");
    assert.equal(wrapObserver.disconnected, false);
    assert.equal(rawFrame.style.getPropertyValue("--raw-wrap-content-width"), "420px");

    // Narrowing the tile triggers ResizeObserver re-measurement
    rawEditor.clientWidth = 220;
    wrapObserver.callback();
    assert.equal(rawFrame.style.getPropertyValue("--raw-wrap-content-width"), "220px");

    // Toggling word wrap off disconnects the observer immediately
    wrapButton.dispatchEvent({ type: "click" });
    await flushMicrotasks();
    assert.equal(wrapObserver.disconnected, true);
});

test("wrapped gutter diff preserves surviving DOM nodes across line insertions/deletions and enforces strict wrap cache bounds", async () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const dom = buildRawEditorDom(documentObject);
    const cache = { activeLine: 0, errorEndLine: 0, errorStartLine: 0, lineCount: 0 };

    // 1. Initial wrapped render with 3 lines (line 2 wraps to 3 rows)
    syncRawLineNumbers(documentObject, dom, "a\nb\nc", null, cache, 2, 3, [1, 3, 1]);
    const line1Node = dom.rawLineNumbersList.childNodes[0];
    const line2Node = dom.rawLineNumbersList.childNodes[1];
    const line3Node = dom.rawLineNumbersList.childNodes[2];
    assert.equal(line2Node.getAttribute("data-wrap-rows"), "3");

    // 2. Appending 1 line while wrapped MUST preserve existing DOM node identities 1..3
    syncRawLineNumbers(documentObject, dom, "a\nb\nc\nd", null, cache, 4, 4, [1, 2, 1, 3]);
    assert.equal(dom.rawLineNumbersList.childNodes.length, 4);
    assert.equal(dom.rawLineNumbersList.childNodes[0], line1Node);
    assert.equal(dom.rawLineNumbersList.childNodes[1], line2Node);
    assert.equal(dom.rawLineNumbersList.childNodes[2], line3Node);
    assert.equal(line2Node.getAttribute("data-wrap-rows"), "2");
    assert.equal(dom.rawLineNumbersList.childNodes[3].getAttribute("data-wrap-rows"), "3");

    // 3. Deleting 2 lines while wrapped MUST preserve surviving DOM nodes 1..2
    syncRawLineNumbers(documentObject, dom, "a\nb", null, cache, 1, 2, [1, 2]);
    assert.equal(dom.rawLineNumbersList.childNodes.length, 2);
    assert.equal(dom.rawLineNumbersList.childNodes[0], line1Node);
    assert.equal(dom.rawLineNumbersList.childNodes[1], line2Node);

    // 4. Strict cache bound: measuring > 2048 unique long lines never exceeds 2048 cached entries
    dom.rawNomEditor.clientWidth = 200;
    const originalReplaceChildren = dom.rawWrapMeasure.replaceChildren.bind(dom.rawWrapMeasure);
    dom.rawWrapMeasure.replaceChildren = (...nodes) => {
        originalReplaceChildren(...nodes);
        for (const child of dom.rawWrapMeasure.childNodes) {
            if (child.className === "raw-wrap-measure-probe") {
                child.offsetWidth = 80;
            } else if (child.className === "raw-wrap-measure-line") {
                child.offsetHeight = 2 * RAW_EDITOR_LINE_HEIGHT_PX;
            }
        }
    };
    const hugeLines = [];
    for (let index = 0; index < 2_200; index += 1) {
        hugeLines.push(`long-unique-line-${index}-padding-beyond-fast-path-threshold`);
    }
    const measureCache = createRawWrapMeasureCache();
    const measured = measureWrappedLineRows(
        documentObject,
        dom,
        hugeLines.join("\n"),
        4,
        measureCache
    );
    assert.equal(measured.length, 2_200);
    assert.equal(measureCache.lineRowsByText.size, 2_048);

    // 5. resetPaneRuntimeState clears wrap cache, disconnects observer, and hides active line band
    const { createWorkspacePaneRuntime, resetPaneRuntimeState } = await import(
        "../../plugins/core/app-docs/ui/workspace_pane_state.js"
    );
    const pane = createWorkspacePaneRuntime("win-1");
    pane.viewport = dom;
    pane.rawWrapMeasureCache = measureCache;
    let observerDisconnected = false;
    pane.rawWrapResizeObserver = {
        disconnect() {
            observerDisconnected = true;
        },
    };
    syncRawActiveLineHighlight(dom, 2, [1, 2]);
    assert.equal(dom.rawActiveLineHighlight.hidden, false);
    resetPaneRuntimeState(pane);
    assert.equal(observerDisconnected, true);
    assert.equal(pane.rawWrapResizeObserver, null);
    assert.equal(pane.rawWrapMeasureCache.lineRowsByText.size, 0);
    assert.equal(pane.rawLineNumbersCache.wasWrapped, false);
    assert.equal(pane.rawLineNumbersCache.visualRowCounts, null);
    assert.equal(dom.rawActiveLineHighlight.hidden, true);
    resetRawWrapMeasureCache(null);
});

test("rapid double toggleRawWordWrap updates optimistically and ignores out-of-order stale setOption responses", async () => {
    const { toggleRawWordWrap } = await import(
        "../../plugins/core/app-docs/ui/save_entity_lifecycle.js"
    );
    /** @type {Array<{ resolve: (val: unknown) => void, value: boolean }>} */
    const pendingWrites = [];
    let syncedVisualsCount = 0;
    const runtime = {
        disposed: false,
        editorSettings: { sync() {} },
        getMountedPanes: () => [{ paneId: "p1" }],
        settingsApi: {
            set(_key, value) {
                return new Promise((resolve) => {
                    pendingWrites.push({ resolve, value });
                });
            },
        },
        state: {
            editorConfig: { autoFormat: true, autoIndent: true, tabWidth: 4, wordWrap: false },
            vaultGeneration: 1,
            wordWrapToggleSeq: 0,
        },
    };
    const controllers = {
        save: {
            setNotice() {},
            syncRawEditorVisuals() {
                syncedVisualsCount += 1;
            },
        },
    };

    // Rapid double toggle: false -> true -> false before first IPC resolves
    const firstPromise = toggleRawWordWrap(runtime, controllers);
    assert.equal(runtime.state.editorConfig.wordWrap, true);
    const secondPromise = toggleRawWordWrap(runtime, controllers);
    assert.equal(runtime.state.editorConfig.wordWrap, false);
    assert.deepEqual(
        pendingWrites.map((entry) => entry.value),
        [true, false]
    );

    // Resolve the FIRST (stale) write AFTER the second toggle -> must NOT flip state back to true!
    pendingWrites[0].resolve({
        bucket: "device",
        bucketEntries: { word_wrap: true },
        effectiveEntries: { auto_format: true, auto_indent: true, tab_width: 4, word_wrap: true },
        scope: { kind: "global", name: "editor" },
    });
    await firstPromise;
    assert.equal(
        runtime.state.editorConfig.wordWrap,
        false,
        "stale out-of-order setOption response must not revert a newer toggle"
    );

    pendingWrites[1].resolve({
        bucket: "vault_shared",
        bucketEntries: { word_wrap: false },
        effectiveEntries: { auto_format: true, auto_indent: true, tab_width: 4, word_wrap: false },
        scope: { kind: "global", name: "editor" },
    });
    await secondPromise;
    assert.equal(runtime.state.editorConfig.wordWrap, false);
    assert.ok(syncedVisualsCount >= 2);
});

test("editor settings and toggleRawWordWrap write to vault_shared when vault is open and device when no vault is open", async (t) => {
    const { registerEditorSettings } = await import(
        "../../plugins/core/app-docs/ui/app_docs_registrations.js"
    );
    const { toggleRawWordWrap } = await import(
        "../../plugins/core/app-docs/ui/save_entity_lifecycle.js"
    );

    const documentObject = createMockDocumentFromIndexHtml();
    let activeVaultSnapshot = { vaultPath: "/tmp/open-vault" };
    /** @type {Array<{ bucket: string, global: string, key: string, value: unknown }>} */
    const recordedWrites = [];
    /** @type {((container: HTMLElement) => () => void) | null} */
    let mountEditorSection = null;
    const runtime = {
        disposed: false,
        documentObject,
        editorSettings: null,
        getMountedPanes: () => [],
        settingsApi: {
            async set(key, value, options) {
                recordedWrites.push({
                    bucket: options?.bucket,
                    global: options?.global,
                    key,
                    value,
                });
                return {
                    bucket: options?.bucket,
                    bucketEntries: { [key]: value },
                    effectiveEntries: {
                        auto_format: true,
                        auto_indent: true,
                        tab_width:
                            key === "tab_width" ? Number(value) : runtime.state.editorConfig.tabWidth,
                        word_wrap:
                            key === "word_wrap"
                                ? Boolean(value)
                                : runtime.state.editorConfig.wordWrap,
                    },
                    scope: { kind: "global", name: "editor" },
                };
            },
        },
        shell: {
            getVaultSnapshot: () => activeVaultSnapshot,
            registerSettingsSection(section) {
                mountEditorSection = section.mount;
                return () => {};
            },
        },
        state: {
            editorConfig: { autoFormat: true, autoIndent: true, tabWidth: 4, wordWrap: false },
            historyConfig: {
                enabled: true,
                maxAgeDays: 30,
                maxEntriesPerDocument: 50,
                maxTotalBytes: 104_857_600,
            },
            vaultGeneration: 1,
            wordWrapToggleSeq: 0,
        },
    };
    const controllers = {
        save: {
            applyEditorConfig(raw) {
                runtime.state.editorConfig = {
                    autoFormat: raw?.auto_format !== false,
                    autoIndent: raw?.auto_indent !== false,
                    tabWidth: Number(raw?.tab_width ?? 4),
                    wordWrap: Boolean(raw?.word_wrap),
                };
            },
            refreshEditorConfig: async () => {},
            refreshHistoryConfig: async () => {},
            setNotice() {},
            syncRawEditorVisuals() {},
        },
    };

    const disposers = [];
    registerEditorSettings(runtime, controllers, disposers);
    t.after(() => {
        for (const dispose of disposers) {
            dispose();
        }
    });
    assert.equal(typeof mountEditorSection, "function");

    const host = documentObject.createElement("div");
    const unmount = mountEditorSection(host);
    t.after(() => unmount());

    // 1. Vault open -> tab_width and word_wrap both persist to vault_shared.
    const tabWidthSelect = host.querySelector("#settings-editor-tab-width");
    assert.ok(tabWidthSelect);
    tabWidthSelect.value = "2";
    tabWidthSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    await toggleRawWordWrap(runtime, controllers);

    // 2. No vault open (getVaultSnapshot() === null) -> tab_width and word_wrap fall back to device.
    activeVaultSnapshot = null;
    tabWidthSelect.value = "6";
    tabWidthSelect.dispatchEvent({ type: "change" });
    await flushMicrotasks();
    await toggleRawWordWrap(runtime, controllers);

    assert.deepEqual(recordedWrites, [
        { bucket: "vault_shared", global: "editor", key: "tab_width", value: 2 },
        { bucket: "vault_shared", global: "editor", key: "word_wrap", value: true },
        { bucket: "device", global: "editor", key: "tab_width", value: 6 },
        { bucket: "device", global: "editor", key: "word_wrap", value: false },
    ]);
});
