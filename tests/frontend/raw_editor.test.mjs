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
    syncRawEditorScroll,
    syncRawErrorHighlight,
    syncRawLineNumbers,
} from "../../plugins/core/app-base/ui/raw_editor.js";
import { createFakeTransport, mountApp } from "./helpers/app_base_harness.mjs";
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
    const brokenRaw = 'document "doc-broken" {\n    kind "note"\n    BROKEN_SYNTAX\n}\n';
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
            lineNumbersList.childNodes[2].classList.contains("raw-line-number-error"),
            true,
            "Error line 3 must be highlighted in the line-number gutter"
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

        const updatedBroken = 'document "doc-broken" {\n    BROKEN_SYNTAX\n}\n';
        rawEditor.value = updatedBroken;
        rawEditor.dispatchEvent({ type: "input" });
        rawEditor.dispatchEvent({ ctrlKey: true, key: "s", type: "keydown" });
        await flushMicrotasks();

        assert.equal(transport.calls.saveRawNomFile.length, 1);
        assert.equal(transport.calls.saveRawNomFile[0].relativePath, "projects/Broken.nom");
        assert.equal(transport.calls.saveRawNomFile[0].rawSource, updatedBroken);
        assert.equal(modeRawButton.disabled, true);
        assert.equal(
            lineNumbersList.childNodes[1].classList.contains("raw-line-number-error"),
            true,
            "Error highlight must move to line 2 after saving updated faulty source"
        );
        assert.equal(highlights.querySelector(".raw-error-mark")?.textContent, "BROKEN_SYNTAX");

        // 4. Switching away to Welcome.nom and reopening Broken.nom preserves faulty saved text in locked Raw mode
        const welcomeTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((item) => item.dataset.docId === "doc-welcome");
        assert.ok(welcomeTreeItem);
        welcomeTreeItem.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(displayPane.hidden, false, "Valid document opens normally outside Raw mode");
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

        // 5. Fix syntax -> live validation clears highlight and unlocks Raw mode before auto-save fires
        assert.equal(rawEditor.readOnly, false, "Reopened file preserves active tab Edit mode");
        rawEditor.value = 'document "doc-broken" {\n    kind "note"\n}\n';
        rawEditor.dispatchEvent({ type: "input" });
        await waitMs(110);

        assert.equal(
            transport.calls.saveRawNomFile.length,
            1,
            "Live validation must run before debounced auto-save fires"
        );
        assert.equal(documentObject.getElementById("raw-error-banner").hidden, true);
        assert.equal(highlights.querySelector(".raw-error-mark"), null);
        assert.equal(modeRawButton.disabled, false, "Fixing error must unlock Raw mode");

        modeRawButton.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        assert.equal(
            transport.calls.saveRawNomFile.length,
            2,
            "Leaving Raw mode must save the repaired .nom file"
        );
        assert.equal(rawPane.hidden, true, "Clicking unlocked Raw must exit Raw mode");
        assert.equal(displayPane.hidden, false);
        assert.equal(documentObject.getElementById("doc-kind-badge").textContent, "Note");
        const recoveredTreeItem = documentObject
            .getElementById("document-list")
            .querySelectorAll(".tree-file-item")
            .find((item) => item.dataset.docId === "doc-broken");
        assert.ok(recoveredTreeItem, "Repaired .nom must return to indexed tree entries without ERR badge");
    } finally {
        app.dispose();
    }
});
