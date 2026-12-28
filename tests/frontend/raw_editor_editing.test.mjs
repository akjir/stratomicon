// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    DEFAULT_EDITOR_CONFIG,
    DEFAULT_EDITOR_TAB_WIDTH,
    MAX_EDITOR_TAB_WIDTH,
    MIN_EDITOR_TAB_WIDTH,
    applyRawCloseBraceEdit,
    applyRawEnterEdit,
    applyRawTabEdit,
    formatRawNomText,
    normalizeEditorConfig,
    normalizeTabWidth,
    resolvePreservedCursorOffset,
} from "../../plugins/core/app-docs/ui/raw_editor_editing.js";

test("normalizeEditorConfig and normalizeTabWidth enforce safe defaults and 1..8 bounds", () => {
    assert.equal(DEFAULT_EDITOR_TAB_WIDTH, 4);
    assert.equal(MIN_EDITOR_TAB_WIDTH, 1);
    assert.equal(MAX_EDITOR_TAB_WIDTH, 8);
    assert.deepEqual(normalizeEditorConfig(null), DEFAULT_EDITOR_CONFIG);
    assert.deepEqual(normalizeEditorConfig({}), DEFAULT_EDITOR_CONFIG);
    assert.equal(DEFAULT_EDITOR_CONFIG.wordWrap, false);
    assert.deepEqual(
        normalizeEditorConfig({
            auto_format: false,
            auto_indent: false,
            tab_width: 2,
            word_wrap: true,
        }),
        { autoFormat: false, autoIndent: false, tabWidth: 2, wordWrap: true }
    );
    assert.deepEqual(
        normalizeEditorConfig({
            autoFormat: true,
            autoIndent: false,
            tabWidth: 6,
            wordWrap: true,
        }),
        { autoFormat: true, autoIndent: false, tabWidth: 6, wordWrap: true }
    );
    assert.equal(normalizeTabWidth(0), 4);
    assert.equal(normalizeTabWidth(-3), 4);
    assert.equal(normalizeTabWidth(Number.NaN), 4);
    assert.equal(normalizeTabWidth(1), 1);
    assert.equal(normalizeTabWidth(8), 8);
    assert.equal(normalizeTabWidth(20), 8);
});

test("applyRawTabEdit inserts configurable spaces on Tab and outdents single or multi-line selections on Shift+Tab", () => {
    // Collapsed caret inserts 4 spaces by default
    const inserted = applyRawTabEdit('kind "note"', 0, 0, 4, false);
    assert.equal(inserted.nextText, '    kind "note"');
    assert.equal(inserted.selectionStart, 4);
    assert.equal(inserted.selectionEnd, 4);
    assert.equal(inserted.changed, true);

    // Custom 2-space tab width
    const twoSpaces = applyRawTabEdit('kind "note"', 0, 0, 2, false);
    assert.equal(twoSpaces.nextText, '  kind "note"');
    assert.equal(twoSpaces.selectionStart, 2);
    assert.equal(twoSpaces.selectionEnd, 2);

    // Single-line selection replaces selected text with spaces
    const replaced = applyRawTabEdit("abcXYZdef", 3, 6, 4, false);
    assert.equal(replaced.nextText, "abc    def");
    assert.equal(replaced.selectionStart, 7);
    assert.equal(replaced.selectionEnd, 7);

    // Multi-line selection indents every covered line and keeps lines selected
    const multiSource = 'document "d1" {\nkind "note"\ntags "a"\n}';
    const startIdx = multiSource.indexOf("kind");
    const endIdx = multiSource.indexOf('"a"') + 3;
    const indentedMulti = applyRawTabEdit(multiSource, startIdx, endIdx, 4, false);
    assert.equal(indentedMulti.nextText, 'document "d1" {\n    kind "note"\n    tags "a"\n}');
    assert.equal(indentedMulti.selectionStart, startIdx + 4);
    assert.equal(indentedMulti.selectionEnd, endIdx + 8);

    // Shift+Tab outdents multi-line selection cleanly
    const outdentedMulti = applyRawTabEdit(
        indentedMulti.nextText,
        indentedMulti.selectionStart,
        indentedMulti.selectionEnd,
        4,
        true
    );
    assert.equal(outdentedMulti.nextText, multiSource);
    assert.equal(outdentedMulti.selectionStart, startIdx);
    assert.equal(outdentedMulti.selectionEnd, endIdx);

    // Shift+Tab removes partial spaces or a single tab character without mangling content
    const partialSpace = applyRawTabEdit('  kind "note"', 5, 5, 4, true);
    assert.equal(partialSpace.nextText, 'kind "note"');
    assert.equal(partialSpace.selectionStart, 3);
    assert.equal(partialSpace.selectionEnd, 3);

    const singleTab = applyRawTabEdit('\tkind "note"', 2, 2, 4, true);
    assert.equal(singleTab.nextText, 'kind "note"');
    assert.equal(singleTab.selectionStart, 1);

    // Shift+Tab on unindented line is a safe no-op
    const noOp = applyRawTabEdit('kind "note"', 2, 2, 4, true);
    assert.equal(noOp.changed, false);
    assert.equal(noOp.nextText, 'kind "note"');
});

test("applyRawEnterEdit and applyRawCloseBraceEdit provide smart brace-aware auto-indentation", () => {
    // Enter after opening brace adds one indentation level
    const afterOpen = applyRawEnterEdit('document "d1" {', 15, 15, 4, true);
    assert.equal(afterOpen.nextText, 'document "d1" {\n    ');
    assert.equal(afterOpen.selectionStart, 20);
    assert.equal(afterOpen.selectionEnd, 20);

    // Enter between `{` and `}` expands onto three properly indented lines
    const betweenBraces = applyRawEnterEdit('    block "b1" text {}', 21, 21, 2, true);
    assert.equal(betweenBraces.nextText, '    block "b1" text {\n      \n    }');
    assert.equal(betweenBraces.selectionStart, 28);
    assert.equal(betweenBraces.selectionEnd, 28);

    // Enter on normal indented line preserves current indent
    const normalLine = applyRawEnterEdit('    kind "note"', 15, 15, 4, true);
    assert.equal(normalLine.nextText, '    kind "note"\n    ');
    assert.equal(normalLine.selectionStart, 20);

    // Disabled autoIndent returns null so browser default applies
    assert.equal(applyRawEnterEdit('document "d1" {', 15, 15, 4, false), null);

    // Typing `}` on whitespace-only indented line outdents by one level
    const outdentedBrace = applyRawCloseBraceEdit('document "d1" {\n    block "b1" text {\n        ', 46, 46, 4, true);
    assert.equal(outdentedBrace.nextText, 'document "d1" {\n    block "b1" text {\n    }');
    assert.equal(outdentedBrace.selectionStart, 43);

    // Typing `}` after non-whitespace content returns null (normal insertion)
    assert.equal(applyRawCloseBraceEdit('    body "text', 14, 14, 4, true), null);
    assert.equal(applyRawCloseBraceEdit("    ", 4, 4, 4, false), null);
});

test("formatRawNomText formats indentation, inline braces, quoted literals, comments, and preserves cursor line", () => {
    const messy =
        '\r\n# Header comment\r\ndocument   "doc-1"   {\r\nkind   "note"  # inline\r\ntags "a"   "b"\r\n# Block note\r\nblock "b1"   text { body "Keep {braces} # hash \\"quote\\"  spaces" }\r\n\r\n\r\nblock "b2" checklist {\r\n\titem true "Done"\r\n}\r\n}\r\n';
    const expectedFour =
        '# Header comment\ndocument "doc-1" {\n    kind "note" # inline\n    tags "a" "b"\n\n    # Block note\n    block "b1" text {\n        body "Keep {braces} # hash \\"quote\\"  spaces"\n    }\n\n    block "b2" checklist {\n        item true "Done"\n    }\n}\n';
    assert.equal(formatRawNomText(messy, 4), expectedFour);

    const expectedTwo =
        '# Header comment\ndocument "doc-1" {\n  kind "note" # inline\n  tags "a" "b"\n\n  # Block note\n  block "b1" text {\n    body "Keep {braces} # hash \\"quote\\"  spaces"\n  }\n\n  block "b2" checklist {\n    item true "Done"\n  }\n}\n';
    assert.equal(formatRawNomText(messy, 2), expectedTwo);

    // Formatting is idempotent
    assert.equal(formatRawNomText(expectedFour, 4), expectedFour);

    // Empty / whitespace input stays empty
    assert.equal(formatRawNomText("   \n\t ", 4), "");

    // Cursor line preservation tracks logical column across indentation changes
    const before = 'document "d1" {\nkind "note"\n}\n';
    const after = 'document "d1" {\n    kind "note"\n}\n';
    const preservedOffset = resolvePreservedCursorOffset(before, before.indexOf("note"), after);
    assert.equal(after.slice(preservedOffset, preservedOffset + 4), "note");
});
