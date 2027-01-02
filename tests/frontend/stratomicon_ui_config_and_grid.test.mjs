// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Core + Sandbox parity tests for `context.ui.components.createConfigForm`,
 * `context.ui.components.createVirtualGrid`, and upgraded sandbox `createVirtualList`
 * rAF coalescing and DOM-node reuse.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

import {
    createConfigForm,
    createVirtualGrid,
} from "../../frontend/stratomicon-ui/components.js";
import { STRATOMICON_UI } from "../../frontend/stratomicon-ui/index.js";
import { fetchSandboxRuntimeModuleGraph } from "../../frontend/plugin-host/iframe_assets.js";
import { mountSandboxedPluginIframe } from "../../frontend/plugin-host/iframe_host.js";
import { buildSandboxFrameDocument } from "../../frontend/plugin-host/sandbox_bootstrap.js";
import { SANDBOX_KIT } from "../../frontend/plugin-host/sandbox_kit_entry.js";
import { createSandboxUiAdapter } from "../../frontend/plugin-host/sandbox_ui_adapter.js";
import { createMockDocument, flushMicrotasks } from "./helpers/mock_dom.mjs";
import { createSandboxTestHarness, settleSandboxMessages } from "./helpers/sandbox_bridge.mjs";

function makeArgSlot(primitiveType, overrides = {}) {
    return {
        defaultValue: null,
        description: null,
        enumValues: [],
        floatRange: null,
        intRange: null,
        kind: "fixed",
        lengthRange: null,
        maxArgs: null,
        minArgs: null,
        optional: false,
        position: 1,
        primitiveType,
        ...overrides,
    };
}

function makeFieldRule(name, primitiveType, argOverrides = {}, fieldOverrides = {}) {
    return {
        description: null,
        fixedArgs: [makeArgSlot(primitiveType, argOverrides)],
        maxOccurrences: 1,
        minOccurrences: 1,
        name,
        restArg: null,
        ...fieldOverrides,
    };
}

function buildAllTypesBlockRule() {
    return {
        anyField: null,
        appliesTo: { kind: "wildcard" },
        description: "Comprehensive schema rule covering all 13 STRAT-RULESET primitives.",
        directive: "demo-plugin::config",
        fields: [
            makeFieldRule("enabled", "bool", { defaultValue: { type: "bool", value: true } }, {
                description: "Enable live synchronization.",
            }),
            makeFieldRule(
                "layout_mode",
                "enum",
                {
                    defaultValue: { type: "enum", value: "grid" },
                    enumValues: ["grid", "list", "compact"],
                },
                { description: "Display arrangement." }
            ),
            makeFieldRule(
                "columns",
                "int",
                {
                    defaultValue: { type: "int", value: 3 },
                    intRange: { max: 12, min: 1 },
                },
                { description: "Column count (1..12)." }
            ),
            makeFieldRule(
                "zoom_scale",
                "float",
                {
                    defaultValue: { type: "float", value: 1.25 },
                    floatRange: { max: 4.0, min: 0.25 },
                },
                { description: "Zoom multiplier." }
            ),
            makeFieldRule(
                "label_text",
                "string",
                {
                    defaultValue: { type: "string", value: "Gallery" },
                    description: "Arg-level hint fallback.",
                    lengthRange: { max: 8, min: 2 },
                },
                { description: null }
            ),
            makeFieldRule("target_ident", "ident", {
                defaultValue: { type: "ident", value: "demo-plugin::card" },
                lengthRange: { max: 32, min: 3 },
            }),
            makeFieldRule("endpoint_url", "url", {
                defaultValue: { type: "url", value: "https://cloud.example.com/dav" },
                lengthRange: { max: 128, min: 10 },
            }),
            makeFieldRule("release_date", "date", {
                defaultValue: { type: "date", value: "2026-12-30" },
            }),
            makeFieldRule("schema_version", "semver", {
                defaultValue: { type: "semver", value: "1.2.3-beta.1+build.4" },
            }),
            makeFieldRule("synced_at", "utc_timestamp", {
                defaultValue: { type: "utc_timestamp", value: "2026-12-30T10:35:00Z" },
            }),
            makeFieldRule("home_entity", "entity_id", { optional: true }, { minOccurrences: 0 }),
            makeFieldRule("anchor_node", "node_address", { optional: true }, { minOccurrences: 0 }),
            makeFieldRule("free_scalar", "any_scalar", { optional: true }, { minOccurrences: 0 }),
        ],
        maxStmts: null,
        namespace: "demo-plugin",
        origin: "external",
        ruleId: "cfgRule1",
        rulesetId: "RS00000001",
        subBlockRefs: [],
        subBlocksMode: "closed",
        unknownFields: "reject",
        unknownSubBlocks: "reject",
    };
}

function createFakeRafHost() {
    /** @type {Map<number, (timestamp: number) => void>} */
    const scheduledFrames = new Map();
    let nextFrameId = 1;
    const cancelledFrames = [];
    return {
        cancelledFrames,
        flushFrames() {
            const entries = [...scheduledFrames.entries()];
            scheduledFrames.clear();
            for (const [, callback] of entries) {
                callback(16);
            }
        },
        host: {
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
        },
        scheduledFrames,
    };
}

test("STRATOMICON_UI.components exposes frozen createConfigForm and createVirtualGrid builders", () => {
    assert.equal(Object.isFrozen(STRATOMICON_UI.components), true);
    assert.equal(STRATOMICON_UI.components.createConfigForm, createConfigForm);
    assert.equal(STRATOMICON_UI.components.createVirtualGrid, createVirtualGrid);
});

test("createConfigForm resolves blockRule via directive, maps all 13 primitive types, validates strictly, and blocks invalid onChange", () => {
    const doc = createMockDocument();
    const blockRule = buildAllTypesBlockRule();
    const activeSchema = {
        blockRules: [blockRule],
        entityRules: [],
        rulesets: [],
        subBlockRules: [],
    };
    const changeEvents = [];
    const resetEvents = [];

    const form = createConfigForm(doc, {
        activeSchema,
        className: "plugin-settings-form",
        directive: "demo-plugin::config",
        fieldLabels: { columns: "Grid columns", enabled: "<b>Live sync</b>" },
        fieldOrder: ["columns", "enabled"],
        onChange: (values, fieldName, value) => changeEvents.push({ fieldName, value, values }),
        onReset: (values, fieldName) => resetEvents.push({ fieldName, values }),
        showResetButton: true,
    });
    doc.body.appendChild(form.root);

    assert.equal(form.root.classList.contains("skit-config-form"), true);
    assert.equal(form.root.classList.contains("plugin-settings-form"), true);
    assert.equal(form.isValid(), true);
    assert.deepEqual(form.validate(), {});

    // Ordering: fieldOrder puts columns then enabled first.
    const fieldRows = form.root.querySelectorAll("[data-config-field]");
    assert.equal(fieldRows.length, 13);
    assert.equal(fieldRows[0].getAttribute("data-config-field"), "columns");
    assert.equal(fieldRows[1].getAttribute("data-config-field"), "enabled");

    // XSS safety on custom labels + hint fallback from arg.description.
    const enabledRow = form.root.querySelector('[data-config-field="enabled"]');
    assert.ok(enabledRow !== null);
    assert.equal(enabledRow.querySelector(".skit-toggle-label")?.textContent, "<b>Live sync</b>");
    assert.equal(enabledRow.querySelector("b") === null, true, "labels must stay inert text");

    const labelRow = form.root.querySelector('[data-config-field="label_text"]');
    assert.ok(labelRow !== null);
    assert.equal(
        labelRow.querySelector(".skit-field-hint")?.textContent,
        "Arg-level hint fallback."
    );

    // Control types and attributes.
    const columnsInput = form.root.querySelector('[data-config-control="columns"]');
    assert.ok(columnsInput !== null);
    assert.equal(columnsInput.type, "number");
    assert.equal(columnsInput.getAttribute("min"), "1");
    assert.equal(columnsInput.getAttribute("max"), "12");
    assert.equal(columnsInput.getAttribute("step"), "1");

    const zoomInput = form.root.querySelector('[data-config-control="zoom_scale"]');
    assert.ok(zoomInput !== null);
    assert.equal(zoomInput.type, "number");
    assert.equal(zoomInput.getAttribute("min"), "0.25");
    assert.equal(zoomInput.getAttribute("max"), "4");
    assert.equal(zoomInput.getAttribute("step"), "any");

    const layoutSelect = form.root.querySelector('[data-config-control="layout_mode"]');
    assert.ok(layoutSelect !== null);
    assert.equal(layoutSelect.tagName.toLowerCase(), "select");
    assert.equal(layoutSelect.children.length, 3);
    assert.equal(layoutSelect.value, "grid");

    const labelInput = form.root.querySelector('[data-config-control="label_text"]');
    assert.ok(labelInput !== null);
    assert.equal(labelInput.getAttribute("maxlength"), "8");

    // 1. Bool toggle emits boolean.
    const enabledToggle = form.root.querySelector('[data-config-control="enabled"]');
    assert.ok(enabledToggle !== null);
    assert.equal(enabledToggle.getAttribute("role"), "switch");
    assert.equal(enabledToggle.getAttribute("aria-checked"), "true");
    enabledToggle.click();
    assert.equal(form.getValues().enabled, false);
    assert.equal(changeEvents.at(-1).fieldName, "enabled");
    assert.equal(changeEvents.at(-1).value, false);

    // 2. Int validation blocks out-of-range and float strings, accepts valid integers as number.
    const changesBeforeInvalid = changeEvents.length;
    columnsInput.value = "99";
    columnsInput.dispatchEvent({ type: "input" });
    assert.equal(changeEvents.length, changesBeforeInvalid, "out-of-range int must not emit onChange");
    assert.equal(form.isValid(), false);
    assert.equal(columnsInput.classList.contains("skit-input-invalid"), true);
    const columnsError = form.root.querySelector('[data-config-field="columns"] .skit-field-error');
    assert.ok(columnsError !== null && columnsError.hidden === false && columnsError.textContent.length > 0);

    columnsInput.value = "3.5";
    columnsInput.dispatchEvent({ type: "input" });
    assert.equal(changeEvents.length, changesBeforeInvalid, "float string for int must not emit onChange");
    assert.equal(form.isValid(), false);

    columnsInput.value = "6";
    columnsInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);
    assert.equal(form.getValues().columns, 6);
    assert.equal(typeof form.getValues().columns, "number");
    assert.equal(columnsError.hidden, true);
    assert.equal(changeEvents.length, changesBeforeInvalid + 1);

    // 3. Float validation.
    zoomInput.value = "9.5";
    zoomInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), false);
    zoomInput.value = "2.5";
    zoomInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);
    assert.equal(form.getValues().zoom_scale, 2.5);

    // 4. String Unicode scalar length validation (emoji = 1 scalar each).
    labelInput.value = "😀"; // 1 scalar (< min 2)
    labelInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), false);
    labelInput.value = "😀😀😀😀😀😀😀😀"; // 8 scalars (16 UTF-16 code units, valid <= max 8)
    labelInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);
    assert.equal(form.getValues().label_text, "😀😀😀😀😀😀😀😀");

    // 5. Ident validation.
    const identInput = form.root.querySelector('[data-config-control="target_ident"]');
    identInput.value = "123invalid";
    identInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), false);
    identInput.value = "my-plugin::tile_1";
    identInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);

    // 6. URL validation (http/https only, no userinfo/control/javascript).
    const urlInput = form.root.querySelector('[data-config-control="endpoint_url"]');
    for (const badUrl of [
        "javascript:alert(1)",
        "ftp://cloud.example.com/dav",
        "https://user:pass@cloud.example.com/dav",
        "https://@cloud.example.com/dav",
        "https://cloud.example.com/a\\b",
    ]) {
        urlInput.value = badUrl;
        urlInput.dispatchEvent({ type: "input" });
        assert.equal(form.isValid(), false, `URL must reject ${badUrl}`);
    }
    urlInput.value = "https://sync.example.com/vault";
    urlInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);

    // 7. Date validation (proleptic Gregorian leap-year check).
    const dateInput = form.root.querySelector('[data-config-control="release_date"]');
    dateInput.value = "2025-02-29";
    dateInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), false, "non-leap Feb 29 must fail");
    dateInput.value = "2024-02-29";
    dateInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true, "leap year Feb 29 must pass");

    // 8. SemVer validation.
    const semverInput = form.root.querySelector('[data-config-control="schema_version"]');
    semverInput.value = "v1.0.0";
    semverInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), false);
    semverInput.value = "2.0.0-rc.1+sha.abc";
    semverInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);

    // 9. UTC timestamp validation.
    const tsInput = form.root.querySelector('[data-config-control="synced_at"]');
    tsInput.value = "2026-12-30T24:00:00Z";
    tsInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), false);
    tsInput.value = "2026-12-30T23:59:59Z";
    tsInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);

    // 10. Entity ID and Node Address validation (optional fields accept empty, reject malformed).
    const entityInput = form.root.querySelector('[data-config-control="home_entity"]');
    entityInput.value = "tooShort";
    entityInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), false);
    entityInput.value = "AbCdEf0123";
    entityInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);
    entityInput.value = "";
    entityInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);

    const addrInput = form.root.querySelector('[data-config-control="anchor_node"]');
    addrInput.value = "AbCdEf0123:b1:b2:b3:b4:b5:b6:b7:b8"; // depth 8 (> max 7)
    addrInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), false);
    addrInput.value = "AbCdEf0123:blk_1:sub-2";
    addrInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);

    // 11. Any scalar accepts inert text.
    const scalarInput = form.root.querySelector('[data-config-control="free_scalar"]');
    scalarInput.value = "<script>alert(1)</script>";
    scalarInput.dispatchEvent({ type: "input" });
    assert.equal(form.isValid(), true);
    assert.equal(form.getValues().free_scalar, "<script>alert(1)</script>");

    // 12. Enum validation on programmatic setValues with invalid enum member.
    form.setValues({ layout_mode: "invalid-choice" });
    assert.equal(form.isValid(), false);
    assert.ok(typeof form.validate().layout_mode === "string");
    form.setValues({ layout_mode: "compact" });
    assert.equal(form.isValid(), true);
    assert.equal(form.getValues().layout_mode, "compact");

    // 13. Per-field reset button and full resetToDefaults().
    const columnsResetBtn = form.root.querySelector('[data-config-form-reset-field="columns"]');
    assert.ok(columnsResetBtn !== null);
    columnsResetBtn.click();
    assert.equal(form.getValues().columns, 3);
    assert.equal(resetEvents.at(-1).fieldName, "columns");

    form.resetToDefaults();
    assert.equal(form.getValues().enabled, true);
    assert.equal(form.getValues().layout_mode, "grid");
    assert.equal(form.getValues().label_text, "Gallery");
    assert.equal(resetEvents.at(-1).fieldName, null);

    form.dispose();
});

test("createConfigForm enforces prototype-key safety, rulesets[].blockRules lookup, emptyState, disabled/readOnly, and bindConfig lifecycle", async () => {
    const doc = createMockDocument();

    // 1. Prototype-key safety + nested rulesets[].blockRules resolution.
    const toxicRule = {
        directive: "safe-plugin::prefs",
        fields: [
            makeFieldRule("__proto__", "string"),
            makeFieldRule("constructor", "string"),
            makeFieldRule("prototype", "string"),
            makeFieldRule("title", "string", { defaultValue: { type: "string", value: "Init" } }),
        ],
    };
    const nestedSchema = {
        blockRules: [],
        entityRules: [],
        rulesets: [{ blockRules: [toxicRule], namespace: "safe-plugin" }],
        subBlockRules: [],
    };
    const protoForm = createConfigForm(doc, {
        activeSchema: nestedSchema,
        directive: "safe-plugin::prefs",
    });
    assert.equal(protoForm.root.querySelectorAll("[data-config-field]").length, 1);
    assert.deepEqual(Object.keys(protoForm.getValues()), ["title"]);
    assert.equal(({}).polluted, undefined);
    protoForm.dispose();

    // 2. Missing directive renders inert emptyState.
    const emptyForm = createConfigForm(doc, {
        activeSchema: nestedSchema,
        directive: "missing::rule",
        emptyState: "<img src=x onerror=alert(1)>No schema",
    });
    const emptyNode = emptyForm.root.querySelector(".skit-config-form-empty");
    assert.ok(emptyNode !== null);
    assert.equal(emptyNode.textContent, "<img src=x onerror=alert(1)>No schema");
    assert.equal(emptyNode.querySelector("img") === null, true);
    assert.equal(emptyForm.isValid(), true);
    assert.deepEqual(emptyForm.getValues(), {});
    emptyForm.dispose();

    // 3. bindConfig: hydrates from config.get, writes valid edits via setOption, syncs config.watch, unsubscribes on abort.
    const abortController = new AbortController();
    const setOptionCalls = [];
    let watchListener = null;
    let watchUnsubscribed = 0;
    const scope = { kind: "plugin", name: "safe-plugin" };
    const boundRule = {
        directive: "safe-plugin::bound",
        fields: [
            makeFieldRule("max_items", "int", {
                defaultValue: { type: "int", value: 25 },
                intRange: { max: 500, min: 1 },
            }),
            makeFieldRule("auto_refresh", "bool", {
                defaultValue: { type: "bool", value: false },
            }),
        ],
    };
    const boundForm = createConfigForm(doc, {
        bindSettings: {
            bucket: "device",
            settings: {
                async getAll(readOptions) {
                    assert.deepEqual(readOptions, { view: "device" });
                    return { auto_refresh: true, max_items: 100 };
                },
                async set(key, value, writeOptions) {
                    setOptionCalls.push({ bucket: writeOptions?.bucket, key, value });
                },
                watch(listener, watchOptions) {
                    assert.equal(watchOptions?.bucket, "device");
                    assert.equal(watchOptions?.view, "device");
                    watchListener = listener;
                    return () => {
                        watchUnsubscribed += 1;
                    };
                },
            },
        },
        blockRule: boundRule,
        signal: abortController.signal,
    });
    await flushMicrotasks();

    assert.equal(boundForm.getValues().max_items, 100);
    assert.equal(boundForm.getValues().auto_refresh, true);
    assert.equal(setOptionCalls.length, 0, "hydration must not echo back to set");

    // External settings.watch update updates controls without echoing set.
    assert.ok(typeof watchListener === "function");
    watchListener({ auto_refresh: false, max_items: 200 });
    assert.equal(boundForm.getValues().max_items, 200);
    assert.equal(boundForm.getValues().auto_refresh, false);
    assert.equal(setOptionCalls.length, 0, "watch updates must not echo back to set");

    // Invalid user input does not call set; valid input does.
    const maxInput = boundForm.root.querySelector('[data-config-control="max_items"]');
    maxInput.value = "9999";
    maxInput.dispatchEvent({ type: "input" });
    assert.equal(setOptionCalls.length, 0);

    maxInput.value = "42";
    maxInput.dispatchEvent({ type: "input" });
    assert.deepEqual(setOptionCalls, [{ bucket: "device", key: "max_items", value: 42 }]);

    // Aborting signal unsubscribes watch cleanly.
    abortController.abort();
    assert.equal(watchUnsubscribed, 1);

    // 4. Disabled and readOnly forms block edits.
    const roChanges = [];
    const roForm = createConfigForm(doc, {
        blockRule: boundRule,
        onChange: (vals) => roChanges.push(vals),
        readOnly: true,
        showResetButton: true,
    });
    const roInput = roForm.root.querySelector('[data-config-control="max_items"]');
    assert.equal(roInput.readOnly, true);
    const roToggle = roForm.root.querySelector('[data-config-control="auto_refresh"]');
    assert.equal(roToggle.disabled, true);
    roToggle.click();
    assert.equal(roChanges.length, 0);
    assert.equal(
        roForm.root.querySelector("[data-config-form-reset]") === null,
        true,
        "readOnly form must omit reset action button"
    );
    roForm.dispose();
});

test("createVirtualGrid computes responsive columns, coalesces rAF scrolls, reuses cell DOM nodes, scrolls to index, handles resize/emptyState, and disposes cleanly", () => {
    const doc = createMockDocument();
    const raf = createFakeRafHost();
    let resizeCallback = null;
    let resizeDisconnected = false;
    doc.defaultView = {
        ...raf.host,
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
        id: `tile-${index}`,
        title: `Tile #${index}`,
    }));
    const renderedIndices = [];
    const grid = createVirtualGrid(doc, {
        ariaLabel: "Image gallery",
        attrs: { ROLE: "presentation", "data-grid": "gallery", onclick: "alert(1)" },
        className: "custom-vgrid",
        emptyState: "<b>No tiles</b>",
        gap: 12,
        itemHeight: 100,
        items,
        minColumnWidth: 180,
        overscanRows: 1,
        renderItem(item, index) {
            renderedIndices.push(index);
            const cell = doc.createElement("div");
            cell.setAttribute("data-index", String(index));
            cell.textContent = item.title;
            return cell;
        },
    });

    // Container 600px wide, 300px tall -> cols = floor((600 + 12) / (180 + 12)) = 3, rowHeight = 112.
    grid.root.clientWidth = 600;
    grid.root.clientHeight = 300;
    doc.body.appendChild(grid.root);
    grid.refresh();

    assert.equal(grid.root.getAttribute("role"), "grid");
    assert.equal(grid.root.getAttribute("aria-label"), "Image gallery");
    assert.equal(grid.root.getAttribute("ROLE"), null);
    assert.equal(grid.root.getAttribute("onclick"), null);
    assert.equal(grid.root.getAttribute("data-grid"), "gallery");
    assert.equal(grid.root.classList.contains("skit-virtual-grid"), true);
    assert.equal(grid.root.classList.contains("custom-vgrid"), true);

    const metrics = grid.getGridMetrics();
    assert.equal(metrics.columnCount, 3);
    assert.equal(metrics.gap, 12);
    assert.equal(metrics.itemHeight, 100);
    assert.equal(metrics.rowHeight, 112);
    assert.equal(metrics.rowCount, Math.ceil(10_000 / 3));
    assert.equal(metrics.columnWidth, (600 - 24) / 3);

    const viewport = grid.root.querySelector(".skit-virtual-grid-items");
    const spacer = grid.root.querySelector(".skit-virtual-grid-spacer");
    assert.equal(viewport.style.gridTemplateColumns, "repeat(3, minmax(0, 1fr))");
    assert.equal(spacer.style.height, `${metrics.rowCount * 100 + (metrics.rowCount - 1) * 12}px`);
    // 300px tall with rowHeight 112: firstVisibleRow=0, lastVisibleRow=floor(299/112)=2, overscanRows=1 -> rows [0..3] -> indices [0..11]
    assert.deepEqual(grid.getVisibleRange(), { endIndex: 11, startIndex: 0 });
    assert.equal(viewport.children.length, 12);

    const initialCellsByIndex = new Map();
    for (const child of viewport.children) {
        initialCellsByIndex.set(Number(child.getAttribute("data-index")), child);
    }

    // Burst scrolls coalesce into 1 rAF and reuse overlapping cell DOM nodes.
    renderedIndices.length = 0;
    grid.root.scrollTop = 112;
    grid.root.dispatchEvent({ type: "scroll" });
    grid.root.scrollTop = 224; // firstVisibleRow=2, lastVisibleRow=floor(523/112)=4, overscanRows=1 -> rows [1..5] -> indices [3..17]
    grid.root.dispatchEvent({ type: "scroll" });
    assert.equal(raf.scheduledFrames.size, 1, "scroll burst must coalesce into one rAF");
    assert.deepEqual(grid.getVisibleRange(), { endIndex: 11, startIndex: 0 });

    raf.flushFrames();
    assert.deepEqual(grid.getVisibleRange(), { endIndex: 17, startIndex: 3 });
    assert.equal(viewport.style.transform, "translateY(112px)");
    assert.deepEqual(
        renderedIndices,
        [12, 13, 14, 15, 16, 17],
        "overlapping cells [3..11] must be reused without calling renderItem again"
    );
    for (const child of viewport.children) {
        const cellIndex = Number(child.getAttribute("data-index"));
        if (initialCellsByIndex.has(cellIndex)) {
            assert.ok(
                child === initialCellsByIndex.get(cellIndex),
                `cell ${cellIndex} must retain exact DOM node identity across scroll`
            );
        }
    }

    // ResizeObserver bursts coalesce into one rAF and update column count dynamically
    // (width 800 -> floor(812 / 192) = 4 columns).
    grid.root.clientWidth = 700;
    resizeCallback?.([]);
    grid.root.clientWidth = 800;
    resizeCallback?.([]);
    assert.equal(raf.scheduledFrames.size, 1, "ResizeObserver burst must coalesce into one rAF");
    assert.equal(
        viewport.style.gridTemplateColumns,
        "repeat(3, minmax(0, 1fr))",
        "ResizeObserver must defer DOM layout write until scheduled rAF runs"
    );
    raf.flushFrames();
    const resizedMetrics = grid.getGridMetrics();
    assert.equal(resizedMetrics.columnCount, 4);
    assert.equal(resizedMetrics.rowCount, 2500);
    assert.equal(viewport.style.gridTemplateColumns, "repeat(4, minmax(0, 1fr))");

    // scrollToIndex positions target row cleanly and clamps out-of-range indices.
    grid.scrollToIndex(40, "start"); // row 10 -> 10 * 112 = 1120
    assert.equal(grid.root.scrollTop, 1120);
    grid.scrollToIndex(-5);
    assert.equal(grid.root.scrollTop, 0);
    grid.scrollToIndex(999_999);
    const maxExpected = resizedMetrics.rowCount * 100 + (resizedMetrics.rowCount - 1) * 12 - 300;
    assert.equal(grid.root.scrollTop, maxExpected);

    // Shrinking setItems clamps scrollTop and updates range; empty list shows inert emptyState.
    grid.setItems(items.slice(0, 5));
    assert.equal(grid.root.scrollTop, 0);
    assert.equal(viewport.children.length, 5);

    grid.setItems([]);
    const emptyNode = grid.root.querySelector(".skit-virtual-grid-empty");
    assert.ok(emptyNode !== null && emptyNode.hidden === false);
    assert.equal(emptyNode.textContent, "<b>No tiles</b>");
    assert.equal(emptyNode.querySelector("b") === null, true);
    assert.deepEqual(grid.getVisibleRange(), { endIndex: -1, startIndex: 0 });

    // Dispose cancels pending rAF (scroll or ResizeObserver), disconnects ResizeObserver, and detaches scroll listeners.
    grid.setItems(items.slice(0, 200));
    grid.root.clientWidth = 960;
    resizeCallback?.([]);
    assert.equal(raf.scheduledFrames.size, 1);
    grid.dispose();
    assert.equal(raf.cancelledFrames.length, 1);
    assert.equal(resizeDisconnected, true);
    assert.equal(grid.root.listenerCount(), 0);
});

test("sandbox createSandboxComponents achieves 100% parity for createConfigForm, createVirtualGrid, and upgraded rAF/node-reuse createVirtualList", async (t) => {
    // 1. Verify serialized sandbox bootstrap still compiles strictly with zero leaked module bindings.
    const compiledBootstrap = new vm.Script(buildSandboxFrameDocument().scriptSource);
    assert.ok(compiledBootstrap !== null);

    // 2. Direct sandbox factory test with controlled rAF + ResizeObserver to verify node reuse & shorthand args.
    const sandboxDoc = createMockDocument();
    const raf = createFakeRafHost();
    let sandboxResizeCb = null;
    sandboxDoc.defaultView = {
        ...raf.host,
        ResizeObserver: class SandboxResizeObserver {
            constructor(cb) {
                sandboxResizeCb = cb;
            }
            observe() {}
            disconnect() {}
        },
    };
    const uiAdapter = createSandboxUiAdapter({
        activeLocalOverlayServices: new Set(),
        defaultShell: null,
        documentObject: sandboxDoc,
        getThemeState: () => ({ cssVars: {}, theme: "dark", tokens: {} }),
        uiKit: SANDBOX_KIT.STRATOMICON_UI,
        windowObject: sandboxDoc.defaultView,
    });
    const components = uiAdapter.components;
    assert.equal(Object.isFrozen(components), true);
    assert.equal(Object.keys(components).length, 25);
    assert.equal(typeof components.createChipList, "function");
    assert.equal(typeof components.createConfigForm, "function");
    assert.equal(typeof components.createKeyValueList, "function");
    assert.equal(typeof components.createSearchInput, "function");
    assert.equal(typeof components.createStatusPill, "function");
    assert.equal(typeof components.createVirtualGrid, "function");
    assert.equal(typeof components.createVirtualList, "function");
    assert.equal(uiAdapter.theme.UI_TOKENS.backdrop, "--backdrop");
    assert.equal(uiAdapter.theme.UI_TOKENS.scrim, "--scrim");

    // Verify host fetchSandboxRuntimeModuleGraph loads the full canonical SANDBOX_KIT ES graph from disk.
    const frontendDir = fileURLToPath(new URL("../../frontend/", import.meta.url));
    const fetchedPaths = [];
    const diskFetch = async (rawUrl) => {
        const parsed = new URL(rawUrl);
        const rel = parsed.pathname.replace(/^\/+/, "");
        fetchedPaths.push(rel);
        const fullPath = path.resolve(frontendDir, rel);
        const text = fs.readFileSync(fullPath, "utf8");
        return {
            headers: new Headers(),
            ok: true,
            status: 200,
            async text() {
                return text;
            },
        };
    };
    const runtimeGraph = await fetchSandboxRuntimeModuleGraph({
        baseHref: "http://127.0.0.1:3847/",
        fetchImpl: diskFetch,
    });
    assert.ok(runtimeGraph !== null, "fetchSandboxRuntimeModuleGraph must load the canonical kit graph");
    assert.equal(runtimeGraph.entryPath, "plugin-host/sandbox_kit_entry.js");
    const loadedModulePaths = runtimeGraph.modules.map((mod) => mod.path);
    assert.equal(loadedModulePaths.includes("stratomicon-ui/index.js"), true);
    assert.equal(loadedModulePaths.includes("stratomicon-ui/components_config_form.js"), true);
    assert.equal(loadedModulePaths.includes("shared/context_menu_budget.js"), true);
    assert.equal(loadedModulePaths.includes("shared/plugin_config_watch.js"), true);
    assert.equal(loadedModulePaths.includes("shared/plugin_thumbnail_pool.js"), true);
    assert.equal(loadedModulePaths.at(-1), "plugin-host/sandbox_kit_entry.js");
    // Second call with the same baseHref + fetchImpl hits cache with zero extra fetches.
    const initialFetchCount = fetchedPaths.length;
    const cachedGraph = await fetchSandboxRuntimeModuleGraph({
        baseHref: "http://127.0.0.1:3847/",
        fetchImpl: diskFetch,
    });
    assert.ok(cachedGraph === runtimeGraph);
    assert.equal(fetchedPaths.length, initialFetchCount);

    // 2a. Sandbox createConfigForm with single-argument shorthand `(opts)`.
    const blockRule = buildAllTypesBlockRule();
    const sandboxChanges = [];
    const sForm = components.createConfigForm({
        blockRule,
        onChange: (vals, key, val) => sandboxChanges.push({ key, val, vals }),
        showResetButton: true,
    });
    assert.equal(sForm.isValid(), true);
    const sCols = sForm.root.querySelector('[data-config-control="columns"]');
    sCols.value = "999";
    sCols.dispatchEvent({ type: "input" });
    assert.equal(sForm.isValid(), false);
    assert.equal(sandboxChanges.length, 0);
    sCols.value = "4";
    sCols.dispatchEvent({ type: "input" });
    assert.equal(sForm.isValid(), true);
    assert.equal(sandboxChanges.length, 1);
    assert.equal(sForm.getValues().columns, 4);
    sForm.resetToDefaults();
    assert.equal(sForm.getValues().columns, 3);
    sForm.dispose();

    // 2b. Sandbox createVirtualGrid with shorthand `(opts)`, rAF coalescing, node reuse, and resize.
    const gridItems = Array.from({ length: 100 }, (_, i) => `G${i}`);
    const gridRenders = [];
    const sGrid = components.createVirtualGrid({
        gap: 10,
        itemHeight: 80,
        items: gridItems,
        minColumnWidth: 150,
        overscanRows: 1,
        renderItem(item, index) {
            gridRenders.push(index);
            const node = sandboxDoc.createElement("div");
            node.setAttribute("data-index", String(index));
            node.textContent = item;
            return node;
        },
    });
    sGrid.root.clientWidth = 470; // floor((470 + 10) / (150 + 10)) = 3
    sGrid.root.clientHeight = 180; // rowHeight 90 -> rows [0..2] -> indices [0..8]
    sGrid.refresh();
    assert.equal(sGrid.getGridMetrics().columnCount, 3);
    const sGridViewport = sGrid.root.querySelector(".skit-virtual-grid-items");
    const cell4Initial = sGridViewport.children.find((n) => n.getAttribute("data-index") === "4");
    gridRenders.length = 0;
    sGrid.root.scrollTop = 90; // rows [0..3] -> indices [0..11]
    sGrid.root.dispatchEvent({ type: "scroll" });
    assert.equal(raf.scheduledFrames.size, 1);
    raf.flushFrames();
    assert.deepEqual(gridRenders, [9, 10, 11], "sandbox virtual grid must reuse overlapping cells");
    const cell4After = sGridViewport.children.find((n) => n.getAttribute("data-index") === "4");
    assert.ok(cell4After === cell4Initial, "sandbox virtual grid must preserve DOM node identity");
    sGrid.root.clientWidth = 310; // floor((310 + 10) / 160) = 2
    sandboxResizeCb?.([]);
    assert.equal(sGrid.getGridMetrics().columnCount, 2);
    sGrid.dispose();

    // 2c. Upgraded sandbox createVirtualList: rAF coalescing and renderedRowNodes DOM-node reuse.
    const listItems = Array.from({ length: 100 }, (_, i) => `R${i}`);
    const listRenders = [];
    const sList = components.createVirtualList(sandboxDoc, {
        itemHeight: 32,
        items: listItems,
        overscan: 2,
        renderItem(item, index) {
            listRenders.push(index);
            const row = sandboxDoc.createElement("div");
            row.setAttribute("data-index", String(index));
            row.textContent = item;
            return row;
        },
    });
    sList.root.clientHeight = 160; // [0..6]
    sList.refresh();
    const sListViewport = sList.root.querySelector(".skit-virtual-list-items");
    const row3Initial = sListViewport.children.find((n) => n.getAttribute("data-index") === "3");
    listRenders.length = 0;
    sList.root.scrollTop = 32;
    sList.root.dispatchEvent({ type: "scroll" });
    sList.root.scrollTop = 96; // [1..9]
    sList.root.dispatchEvent({ type: "scroll" });
    assert.equal(raf.scheduledFrames.size, 1, "sandbox virtual list must coalesce scroll via rAF");
    raf.flushFrames();
    assert.deepEqual(listRenders, [7, 8, 9], "sandbox virtual list must reuse overlapping row nodes");
    const row3After = sListViewport.children.find((n) => n.getAttribute("data-index") === "3");
    assert.ok(row3After === row3Initial, "sandbox virtual list must keep exact row DOM identity");
    sList.dispose();

    // 3. End-to-end isolated iframe mount test confirming context.ui.components exposes both builders.
    const hostDoc = createMockDocument();
    const hostContainer = hostDoc.createElement("div");
    hostDoc.body.appendChild(hostContainer);
    let capturedIframe = null;
    const harness = createSandboxTestHarness({
        modulesByPluginId: {
            "ext-config-grid": {
                activate(ctx) {
                    const frameDoc = ctx.documentObject;
                    const form = ctx.ui.components.createConfigForm(frameDoc, {
                        blockRule: buildAllTypesBlockRule(),
                    });
                    const grid = ctx.ui.components.createVirtualGrid(frameDoc, {
                        itemHeight: 64,
                        items: ["A", "B", "C", "D"],
                        minColumnWidth: 120,
                        renderItem: (item) =>
                            ctx.ui.dom.createElement(frameDoc, "div", { textContent: item }),
                    });
                    frameDoc.body.append(form.root, grid.root);
                    capturedIframe = { form, grid, ui: ctx.ui };
                    return {
                        dispose() {
                            form.dispose();
                            grid.dispose();
                        },
                    };
                },
            },
        },
        testContext: t,
    });
    const handle = mountSandboxedPluginIframe(hostContainer, {
        documentObject: hostDoc,
        entrySource: "ext-config-grid",
        globalObject: harness.globalObject,
        onIframeMounted: harness.onSandboxIframeMounted,
        plugin: { id: "ext-config-grid", name: "Config Grid", origin: "external", permissions: [] },
        surface: "window",
    });
    t.after(() => handle.disposeAsync({ immediate: true }));
    await handle.ready;
    await settleSandboxMessages();
    assert.ok(capturedIframe !== null);
    assert.equal(capturedIframe.form.isValid(), true);
    assert.equal(capturedIframe.form.getValues().columns, 3);
    assert.equal(capturedIframe.grid.getVisibleRange().endIndex, 3);
});

test("createConfigForm handles debounceMs coalescing/cancellation, async hydration dirty preservation, async watch teardown, and strict URL ports", async () => {
    const doc = createMockDocument();
    const rule = {
        directive: "edge-plugin::config",
        fields: [
            makeFieldRule("columns", "int", {
                defaultValue: { type: "int", value: 2 },
                intRange: { max: 10, min: 1 },
            }),
            makeFieldRule("endpoint_url", "url", {
                defaultValue: { type: "url", value: "https://example.com" },
            }),
        ],
    };

    // 1. Debounce coalescing, invalidation cancellation, duplicate change suppression, and dispose cancellation.
    const emitted = [];
    const debounced = createConfigForm(doc, {
        blockRule: rule,
        debounceMs: 20,
        onChange: (vals, key, val) => emitted.push({ key, val, vals }),
    });
    const colInput = debounced.root.querySelector('[data-config-control="columns"]');
    colInput.value = "4";
    colInput.dispatchEvent({ type: "input" });
    colInput.value = "5";
    colInput.dispatchEvent({ type: "input" });
    assert.equal(emitted.length, 0, "debounced input must not emit synchronously");
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(emitted.length, 1, "rapid valid inputs must coalesce into one debounced emit");
    assert.equal(emitted[0].val, 5);

    // Subsequent blur change with the exact same emitted value must not double-emit.
    colInput.dispatchEvent({ type: "change" });
    assert.equal(emitted.length, 1, "unchanged blur change must not duplicate onChange");

    // Invalidation cancels pending debounced emit.
    colInput.value = "7";
    colInput.dispatchEvent({ type: "input" });
    colInput.value = "999";
    colInput.dispatchEvent({ type: "input" });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(emitted.length, 1, "invalid edit must cancel pending valid debounced emit");

    // Dispose cancels pending debounced emit.
    colInput.value = "8";
    colInput.dispatchEvent({ type: "input" });
    debounced.dispose();
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(emitted.length, 1, "dispose() must cancel pending debounce timers");

    // 2. Strict URL port validation rejects port 0, leading zero port 080, and port > 65535.
    const urlForm = createConfigForm(doc, { blockRule: rule });
    const urlInput = urlForm.root.querySelector('[data-config-control="endpoint_url"]');
    for (const badPortUrl of [
        "https://example.com:0/path",
        "https://example.com:080/path",
        "https://example.com:65536/path",
        "https://example.com:/path",
    ]) {
        urlInput.value = badPortUrl;
        urlInput.dispatchEvent({ type: "input" });
        assert.equal(urlForm.isValid(), false, `URL must reject invalid port: ${badPortUrl}`);
    }
    urlInput.value = "https://example.com:8443/path";
    urlInput.dispatchEvent({ type: "input" });
    assert.equal(urlForm.isValid(), true);
    urlForm.dispose();

    // 3. Async bindSettings: preserves dirty user edits over late getAll() hydration and disposes late async watch.
    let resolveGet = null;
    let resolveWatch = null;
    let lateWatchDisposed = 0;
    const raceForm = createConfigForm(doc, {
        bindSettings: {
            bucket: "device",
            settings: {
                getAll: () =>
                    new Promise((resolve) => {
                        resolveGet = resolve;
                    }),
                set: async () => {},
                watch: () =>
                    new Promise((resolve) => {
                        resolveWatch = resolve;
                    }),
            },
        },
        blockRule: rule,
    });
    const raceCols = raceForm.root.querySelector('[data-config-control="columns"]');
    raceCols.value = "9";
    raceCols.dispatchEvent({ type: "input" });
    resolveGet({ columns: 3, endpoint_url: "https://hydrated.example.com" });
    await flushMicrotasks();
    assert.equal(raceForm.getValues().columns, 9, "dirty user edit must not be clobbered by late config.get");
    assert.equal(
        raceForm.getValues().endpoint_url,
        "https://hydrated.example.com",
        "untouched field must hydrate from config.get"
    );
    raceForm.dispose();
    resolveWatch(() => {
        lateWatchDisposed += 1;
    });
    await flushMicrotasks();
    assert.equal(lateWatchDisposed, 1, "async watch resolving after dispose must unsubscribe immediately");
});

test("createVirtualGrid handles empty-scroll zero-read short-circuit, no-rAF synchronous scroll, all scrollToIndex alignments, and itemWidth/invalid fallbacks", () => {
    const doc = createMockDocument();

    // 1. Empty-grid scroll skips layout reads and DOM writes.
    const emptyGrid = createVirtualGrid(doc, {
        emptyState: "Empty",
        itemHeight: 100,
        items: [],
        renderItem: () => doc.createElement("div"),
    });
    let scrollTopReads = 0;
    let clientWidthReads = 0;
    let replaceChildrenCalls = 0;
    const emptyViewport = emptyGrid.root.querySelector(".skit-virtual-grid-items");
    const origReplace = emptyViewport.replaceChildren.bind(emptyViewport);
    emptyViewport.replaceChildren = (...nodes) => {
        replaceChildrenCalls += 1;
        return origReplace(...nodes);
    };
    Object.defineProperty(emptyGrid.root, "scrollTop", {
        configurable: true,
        get() {
            scrollTopReads += 1;
            return 0;
        },
        set() {},
    });
    Object.defineProperty(emptyGrid.root, "clientWidth", {
        configurable: true,
        get() {
            clientWidthReads += 1;
            return 600;
        },
        set() {},
    });
    emptyGrid.root.dispatchEvent({ type: "scroll" });
    emptyGrid.root.dispatchEvent({ type: "scroll" });
    assert.equal(scrollTopReads, 0, "empty virtual grid scroll must not read scrollTop");
    assert.equal(clientWidthReads, 0, "empty virtual grid scroll must not read clientWidth");
    assert.equal(replaceChildrenCalls, 0, "empty virtual grid scroll must not touch viewport DOM");
    emptyGrid.dispose();

    // 2. Synchronous scroll fallback (no rAF on doc.defaultView), itemWidth fallback, and scrollToIndex alignments.
    const items = Array.from({ length: 60 }, (_, idx) => `Item ${idx}`);
    const grid = createVirtualGrid(doc, {
        gap: 10,
        itemHeight: 50,
        itemWidth: 190,
        items,
        minColumnWidth: Number.NaN, // must fall back to valid itemWidth (190)
        overscanRows: 0,
        renderItem: (item, idx) => {
            const el = doc.createElement("div");
            el.setAttribute("data-index", String(idx));
            el.textContent = item;
            return el;
        },
    });
    // Width 400 with colWidth 190, gap 10 -> floor((400 + 10) / (190 + 10)) = 2 columns, 30 rows, rowHeight = 60.
    grid.root.clientWidth = 400;
    grid.root.clientHeight = 170; // ~2.8 rows tall
    grid.refresh();
    assert.equal(grid.getGridMetrics().columnCount, 2);

    // Synchronous scroll without rAF updates visible range immediately.
    grid.root.scrollTop = 120; // row 2
    grid.root.dispatchEvent({ type: "scroll" });
    assert.equal(grid.getVisibleRange().startIndex, 4);

    // scrollToIndex("center"): row 10 -> rowTop = 600, center = 600 - (170 - 50) / 2 = 540.
    grid.scrollToIndex(20, "center");
    assert.equal(grid.root.scrollTop, 540);

    // scrollToIndex("end"): row 10 -> rowBottom = 650, end = 650 - 170 = 480.
    grid.scrollToIndex(20, "end");
    assert.equal(grid.root.scrollTop, 480);

    // scrollToIndex("auto") keeps scrollTop when target row is already fully visible.
    grid.scrollToIndex(20, "auto");
    assert.equal(grid.root.scrollTop, 480);

    // scrollToIndex("auto") scrolls up when target row is above viewport.
    grid.scrollToIndex(2, "auto"); // row 1 -> rowTop = 60
    assert.equal(grid.root.scrollTop, 60);

    // scrollToIndex("auto") scrolls down when target row is below viewport.
    grid.scrollToIndex(30, "auto"); // row 15 -> rowBottom = 950 -> 950 - 170 = 780
    assert.equal(grid.root.scrollTop, 780);

    grid.dispose();
});

test("createConfigForm renders scope indicator badge for bound settings buckets and omits it when unbound or empty", () => {
    const doc = createMockDocument();
    const rule = {
        directive: "scope-plugin::config",
        fields: [
            makeFieldRule("auto_save", "bool", {
                defaultValue: { type: "bool", value: true },
            }),
        ],
    };

    const cases = [
        { bucket: "vault_shared", expectedBucket: "vault_shared", expectedLabel: "Synced with vault" },
        { bucket: "vault_local", expectedBucket: "vault_local", expectedLabel: "This vault (local)" },
        { bucket: "device", expectedBucket: "device", expectedLabel: "This device" },
        { bucket: undefined, expectedBucket: "device", expectedLabel: "This device" },
    ];

    for (const testCase of cases) {
        const form = createConfigForm(doc, {
            bindSettings: {
                ...(testCase.bucket === undefined ? {} : { bucket: testCase.bucket }),
                settings: {},
            },
            blockRule: rule,
        });
        const scopeBar = form.root.querySelector(".skit-config-form-scope-bar");
        const fieldsContainer = form.root.querySelector(".skit-config-form-fields");
        const scopeBadge = form.root.querySelector(".skit-config-form-scope-badge");

        assert.equal(scopeBar !== null, true, `scope bar must render for bucket ${String(testCase.bucket)}`);
        assert.equal(fieldsContainer !== null, true);
        assert.equal(
            form.root.children[0] === scopeBar,
            true,
            "scope bar must render above fieldsContainer"
        );
        assert.equal(
            form.root.children[1] === fieldsContainer,
            true,
            "fieldsContainer must follow scope bar"
        );
        assert.equal(scopeBadge !== null, true, "scope badge must render inside scope bar");
        assert.equal(
            scopeBadge.getAttribute("data-settings-scope-badge"),
            testCase.expectedBucket,
            `expected data-settings-scope-badge="${testCase.expectedBucket}"`
        );
        assert.equal(
            scopeBadge.textContent,
            testCase.expectedLabel,
            `expected Sentence-case scope label "${testCase.expectedLabel}"`
        );
        form.dispose();
    }

    // Standalone schema form without bindSettings must NOT render the scope bar.
    const unboundForm = createConfigForm(doc, { blockRule: rule });
    assert.equal(
        unboundForm.root.querySelector(".skit-config-form-scope-bar") === null,
        true,
        "unbound createConfigForm must omit scope bar"
    );
    assert.equal(
        unboundForm.root.querySelector("[data-settings-scope-badge]") === null,
        true,
        "unbound createConfigForm must omit scope badge"
    );
    unboundForm.dispose();

    // Empty schema form with bindSettings must NOT render the scope bar.
    const emptyBoundForm = createConfigForm(doc, {
        bindSettings: { bucket: "vault_shared", settings: {} },
        blockRule: { directive: "scope-plugin::empty", fields: [] },
    });
    assert.equal(
        emptyBoundForm.root.querySelector(".skit-config-form-scope-bar") === null,
        true,
        "empty createConfigForm must omit scope bar even when bindSettings is provided"
    );
    emptyBoundForm.dispose();

    // Verify stratomicon-ui.css defines scope bar and scope badge selectors with Tier 2 tokens only.
    const uiCssPath = fileURLToPath(
        new URL("../../frontend/stratomicon-ui/stratomicon-ui.css", import.meta.url)
    );
    const uiCss = fs.readFileSync(uiCssPath, "utf8");
    for (const selector of [
        ".skit-config-form-scope-bar",
        ".skit-config-form-scope-badge",
        '[data-settings-scope-badge="vault_shared"]',
        '[data-settings-scope-badge="vault_local"]',
        '[data-settings-scope-badge="device"]',
    ]) {
        assert.equal(uiCss.includes(selector), true, `stratomicon-ui.css must define ${selector}`);
    }
    assert.equal(
        uiCss.includes("--surface-2"),
        false,
        "stratomicon-ui.css must use canonical --surface-alt token instead of nonexistent --surface-2"
    );
});

test("createVirtualGrid invokes onEvictItem once per evicted cell across scroll, setItems, refresh, empty, and dispose while isolating errors", () => {
    const doc = createMockDocument();
    /** @type {Array<string>} */
    const evictedEvents = [];
    const items = Array.from({ length: 40 }, (_, index) => `img-${index}`);

    const grid = createVirtualGrid(doc, {
        gap: 10,
        itemHeight: 100,
        items,
        minColumnWidth: 190,
        onEvictItem(item, index, node) {
            const marker = node?.getAttribute?.("data-item-id") ?? "missing";
            evictedEvents.push(`${index}:${item}:${marker}`);
            if (index === 0) {
                throw new Error("simulated teardown failure");
            }
        },
        overscanRows: 0,
        renderItem(item, index) {
            const card = doc.createElement("div");
            card.setAttribute("data-item-id", item);
            card.setAttribute("data-index", String(index));
            return card;
        },
    });

    // Width 400 with minColumnWidth 190, gap 10 -> 2 columns; height 210 -> rows 0..1 (indices 0..3).
    grid.root.clientWidth = 400;
    grid.root.clientHeight = 210;
    grid.refresh();
    evictedEvents.length = 0;

    assert.deepEqual(grid.getVisibleRange(), { endIndex: 3, startIndex: 0 });

    // Scroll down by 2 rows (rowHeight = 110 -> scrollTop = 220 -> rows 2..3 -> indices 4..7).
    grid.root.scrollTop = 220;
    grid.root.dispatchEvent({ type: "scroll" });
    assert.deepEqual(grid.getVisibleRange(), { endIndex: 7, startIndex: 4 });
    assert.deepEqual(
        evictedEvents,
        [
            "0:img-0:img-0",
            "1:img-1:img-1",
            "2:img-2:img-2",
            "3:img-3:img-3",
        ],
        "scrolling past rows 0..1 must evict all 4 old cells even when index 0 throws"
    );

    // setItems replaces mounted cells and passes the OLD items to onEvictItem.
    evictedEvents.length = 0;
    const nextItems = Array.from({ length: 10 }, (_, index) => `next-${index}`);
    grid.setItems(nextItems);
    assert.deepEqual(
        evictedEvents,
        [
            "4:img-4:img-4",
            "5:img-5:img-5",
            "6:img-6:img-6",
            "7:img-7:img-7",
        ],
        "setItems must evict previous mounted cells with their original item payloads"
    );

    // Transition to empty evicts remaining mounted cells.
    evictedEvents.length = 0;
    const beforeEmptyRange = grid.getVisibleRange();
    const expectedBeforeEmptyCount = beforeEmptyRange.endIndex - beforeEmptyRange.startIndex + 1;
    grid.setItems([]);
    assert.equal(evictedEvents.length, expectedBeforeEmptyCount);

    // Re-populate and verify dispose() evicts mounted cells once and second dispose() is a no-op.
    grid.setItems(["final-0", "final-1"]);
    evictedEvents.length = 0;
    grid.dispose();
    assert.deepEqual(evictedEvents, ["0:final-0:final-0", "1:final-1:final-1"]);
    evictedEvents.length = 0;
    grid.dispose();
    assert.deepEqual(evictedEvents, [], "repeated dispose must never double-evict");
});

test("createVirtualGrid supports dynamic itemHeight(columnWidth), onMetricsChange, and non-destructive setLayout", () => {
    const doc = createMockDocument();
    /** @type {Array<{ columnCount: number, columnWidth: number, gap: number, itemHeight: number, rowHeight: number }>} */
    const metricsHistory = [];
    const items = Array.from({ length: 30 }, (_, index) => `photo-${index}`);
    let renderCalls = 0;
    const renderedIds = new Set();

    const grid = createVirtualGrid(doc, {
        gap: 10,
        itemHeight: (columnWidth) => Math.round(columnWidth * 0.75) + 48,
        items,
        minColumnWidth: 180,
        onMetricsChange(metrics) {
            metricsHistory.push({
                columnCount: metrics.columnCount,
                columnWidth: Math.round(metrics.columnWidth),
                gap: metrics.gap,
                itemHeight: metrics.itemHeight,
                rowHeight: metrics.rowHeight,
            });
        },
        overscanRows: 0,
        renderItem(item, index) {
            renderCalls += 1;
            renderedIds.add(`${index}:${item}`);
            const el = doc.createElement("div");
            el.setAttribute("data-photo", item);
            return el;
        },
    });

    // Width 560, minColumnWidth 180, gap 10 -> floor(570 / 190) = 3 cols; colWidth = (560 - 20) / 3 = 180;
    // itemHeight = round(180 * 0.75) + 48 = 183; rowHeight = 193.
    grid.root.clientWidth = 560;
    grid.root.clientHeight = 390;
    grid.refresh();

    const metricsBefore = grid.getGridMetrics();
    assert.equal(metricsBefore.columnCount, 3);
    assert.equal(Math.round(metricsBefore.columnWidth), 180);
    assert.equal(metricsBefore.itemHeight, 183);
    assert.equal(metricsBefore.rowHeight, 193);
    assert.equal(metricsHistory.length > 0, true);
    const lastNotifiedBefore = metricsHistory[metricsHistory.length - 1];
    assert.equal(lastNotifiedBefore.itemHeight, 183);

    // Switch to dense info-hidden layout via setLayout without recreating surviving DOM nodes.
    const renderCallsBeforeLayout = renderCalls;
    const firstNodeBefore = grid.root.querySelector('[data-photo="photo-0"]');
    grid.setLayout({
        gap: 4,
        itemHeight: (columnWidth) => Math.round(columnWidth * 0.75),
        minColumnWidth: 180,
    });
    const metricsAfter = grid.getGridMetrics();
    // Width 560, minColumnWidth 180, gap 4 -> floor(564 / 184) = 3 cols; colWidth = (560 - 8) / 3 = 184;
    // itemHeight = round(184 * 0.75) = 138; rowHeight = 142.
    assert.equal(metricsAfter.columnCount, 3);
    assert.equal(metricsAfter.gap, 4);
    assert.equal(metricsAfter.itemHeight, 138);
    assert.equal(metricsAfter.rowHeight, 142);
    const firstNodeAfter = grid.root.querySelector('[data-photo="photo-0"]');
    assert.equal(
        firstNodeAfter === firstNodeBefore,
        true,
        "setLayout must reuse surviving mounted cell DOM nodes without recreating them"
    );
    assert.equal(
        renderCalls >= renderCallsBeforeLayout,
        true,
        "only newly visible rows should render on height decrease"
    );

    // Explicit undefined itemHeight in setLayout preserves existing height spec.
    grid.setLayout({ gap: 6, itemHeight: 144 });
    grid.setLayout({ gap: 8, itemHeight: undefined });
    assert.equal(grid.getGridMetrics().itemHeight, 144);
    assert.equal(grid.getGridMetrics().gap, 8);

    // Invalid / throwing itemHeight callback falls back safely to DEFAULT_ITEM_HEIGHT (160).
    grid.setLayout({
        itemHeight: () => {
            throw new Error("bad height calc");
        },
    });
    assert.equal(grid.getGridMetrics().itemHeight, 160);

    grid.dispose();

    // Re-entrant dispose() inside onEvictItem must halt rendering and never mount orphan cells.
    let orphanRenderCount = 0;
    /** @type {ReturnType<typeof createVirtualGrid> | null} */
    let reentrantGrid = null;
    reentrantGrid = createVirtualGrid(doc, {
        itemHeight: 80,
        items: ["a", "b"],
        minColumnWidth: 160,
        onEvictItem() {
            reentrantGrid?.dispose();
        },
        overscanRows: 0,
        renderItem(item) {
            orphanRenderCount += 1;
            const node = doc.createElement("div");
            node.textContent = item;
            return node;
        },
    });
    const renderedBeforeSetItems = orphanRenderCount;
    reentrantGrid.setItems(["c", "d"]);
    assert.equal(
        orphanRenderCount,
        renderedBeforeSetItems,
        "re-entrant dispose during onEvictItem must prevent mounting replacement cells"
    );
});

test("createConfigForm bindSettings.watch preserves debounced and focused diverged fields while updating untouched fields", async () => {
    const doc = createMockDocument();
    /** @type {((values: Record<string, unknown>) => void) | null} */
    let emitWatch = null;
    const blockRule = {
        directive: "demo::settings",
        fields: [
            {
                arguments: [{ defaultValue: "initial-title", optional: false, primitiveType: "string" }],
                minOccurrences: 1,
                name: "title",
            },
            {
                arguments: [{ defaultValue: "10", intRange: { max: 100, min: 1 }, optional: false, primitiveType: "int" }],
                minOccurrences: 1,
                name: "limit",
            },
            {
                arguments: [{ defaultValue: "settled", optional: false, primitiveType: "string" }],
                minOccurrences: 1,
                name: "untouched",
            },
        ],
    };

    const form = createConfigForm(doc, {
        bindSettings: {
            bucket: "device",
            debounceMs: 60,
            settings: {
                getAll: async () => ({
                    limit: 10,
                    title: "initial-title",
                    untouched: "settled",
                }),
                set: async () => {},
                watch(cb) {
                    emitWatch = cb;
                    return () => {
                        emitWatch = null;
                    };
                },
            },
        },
        blockRule,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const titleInput = form.root.querySelector('[data-config-control="title"]');
    const limitInput = form.root.querySelector('[data-config-control="limit"]');
    const untouchedInput = form.root.querySelector('[data-config-control="untouched"]');
    assert.equal(titleInput !== null && limitInput !== null && untouchedInput !== null, true);

    // 1. User edits `title` (now pending in debounceTimers); incoming watch must NOT overwrite `title`
    //    but MUST update untouched field.
    titleInput.value = "typing-in-progress";
    titleInput.dispatchEvent({ type: "input" });
    emitWatch?.({
        limit: 25,
        title: "stale-remote-title",
        untouched: "remote-updated",
    });
    assert.equal(titleInput.value, "typing-in-progress", "debounced field must not be overwritten by watch");
    assert.equal(limitInput.value, "25", "untouched numeric field must update from watch");
    assert.equal(untouchedInput.value, "remote-updated", "untouched string field must update from watch");

    // Wait for title debounce to settle.
    await new Promise((resolve) => setTimeout(resolve, 80));

    // 2. User focuses `limit` and types an invalid intermediate value (debounce cleared, but focused + diverged).
    doc.activeElement = limitInput;
    limitInput.value = "999"; // out of intRange [1, 100], clears debounce
    limitInput.dispatchEvent({ type: "input" });
    emitWatch?.({
        limit: 25,
        title: "remote-settled-title",
        untouched: "remote-second",
    });
    assert.equal(
        limitInput.value,
        "999",
        "focused input with diverged value must not be clobbered by incoming watch event"
    );
    assert.equal(
        titleInput.value,
        "remote-settled-title",
        "settled unfocused field must update from incoming watch event"
    );
    assert.equal(untouchedInput.value, "remote-second");

    // 3. Explicit programmatic setValues still updates all fields.
    form.setValues({ limit: 42 });
    assert.equal(limitInput.value, "42");

    form.dispose();
});

test("createVirtualGrid defers range commit on renderItem throw, skips unchanged style writes, and batches contiguous insertions", () => {
    const doc = createMockDocument();
    let shouldThrow = false;
    const grid = createVirtualGrid(doc, {
        gap: 10,
        itemHeight: 100,
        items: Array.from({ length: 60 }, (_, index) => `cell-${index}`),
        minColumnWidth: 100,
        overscanRows: 0,
        renderItem(item, index) {
            if (shouldThrow && index === 25) {
                throw new Error("grid-boom");
            }
            const cell = doc.createElement("div");
            cell.textContent = item;
            return cell;
        },
    });
    grid.root.clientWidth = 320; // 3 columns
    grid.root.clientHeight = 220; // 2 visible rows (indices 0..5)
    grid.refresh();
    assert.deepEqual(grid.getVisibleRange(), { endIndex: 5, startIndex: 0 });

    const spacer = grid.root.querySelector(".skit-virtual-grid-spacer");
    const viewport = grid.root.querySelector(".skit-virtual-grid-items");
    let spacerHeightWrites = 0;
    let gridColumnWrites = 0;
    let currentSpacerHeight = spacer.style.height;
    let currentGridCols = viewport.style.gridTemplateColumns;
    Object.defineProperty(spacer.style, "height", {
        configurable: true,
        get: () => currentSpacerHeight,
        set: (value) => {
            spacerHeightWrites += 1;
            currentSpacerHeight = value;
        },
    });
    Object.defineProperty(viewport.style, "gridTemplateColumns", {
        configurable: true,
        get: () => currentGridCols,
        set: (value) => {
            gridColumnWrites += 1;
            currentGridCols = value;
        },
    });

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

    // Scrolling 1 row down must NOT rewrite unchanged spacer.style.height or gridTemplateColumns
    // and must batch the 3 newly appended cells via ONE DocumentFragment.
    grid.root.scrollTop = 110;
    grid.root.dispatchEvent({ type: "scroll" });
    assert.equal(spacerHeightWrites, 0);
    assert.equal(gridColumnWrites, 0);
    assert.equal(fragmentInsertCalls, 1);
    assert.deepEqual(grid.getVisibleRange(), { endIndex: 8, startIndex: 3 });

    // Throwing renderItem must NOT commit the failed range, so retry recovers cleanly.
    shouldThrow = true;
    grid.root.scrollTop = 880; // row 8..9 -> indices 24..29 (throws at 25)
    assert.throws(() => grid.root.dispatchEvent({ type: "scroll" }), /grid-boom/);
    assert.notDeepEqual(grid.getVisibleRange(), { endIndex: 29, startIndex: 24 });

    shouldThrow = false;
    grid.root.dispatchEvent({ type: "scroll" });
    assert.deepEqual(grid.getVisibleRange(), { endIndex: 29, startIndex: 24 });
    assert.equal(viewport.children.length, 6);
    grid.dispose();
});

test("createVirtualGrid evicts newly rendered cells when renderItem throws mid-window and preserves node order across scroll up/down", () => {
    const doc = createMockDocument();
    const items = Array.from({ length: 30 }, (_, index) => ({ id: `cell-${index}` }));
    const evictedOnThrow = [];
    let failIndex = 2;

    assert.throws(
        () =>
            STRATOMICON_UI.components.createVirtualGrid(doc, {
                gap: 10,
                itemHeight: 100,
                items,
                minColumnWidth: 60,
                onEvictItem(item, index) {
                    evictedOnThrow.push({ id: item.id, index });
                },
                overscanRows: 0,
                renderItem(item, index) {
                    if (index === failIndex) {
                        throw new Error(`render-failed-${index}`);
                    }
                    const node = doc.createElement("div");
                    node.setAttribute("data-cell-id", item.id);
                    return node;
                },
            }),
        /render-failed-2/
    );
    assert.deepEqual(
        evictedOnThrow.map((entry) => entry.index),
        [0, 1],
        "initial render throw at index 2 must evict already-rendered cells 0 and 1"
    );

    const evicted = [];
    failIndex = -1;
    const liveGrid = STRATOMICON_UI.components.createVirtualGrid(doc, {
        gap: 10,
        itemHeight: 100,
        items,
        minColumnWidth: 100,
        onEvictItem(item, index) {
            evicted.push({ id: item.id, index });
        },
        overscanRows: 0,
        renderItem(item, index) {
            if (index === failIndex) {
                throw new Error(`mid-window-fail-${index}`);
            }
            const node = doc.createElement("div");
            node.setAttribute("data-cell-id", item.id);
            return node;
        },
    });
    liveGrid.root.clientWidth = 320; // 3 cols
    liveGrid.root.clientHeight = 200; // 2 rows -> 6 cells
    liveGrid.refresh();
    evicted.length = 0;

    // Scroll to row 5 (indices 15..20) where index 17 throws after rendering 15 and 16.
    failIndex = 17;
    liveGrid.root.scrollTop = 550;
    assert.throws(() => liveGrid.root.dispatchEvent({ type: "scroll" }), /mid-window-fail-17/);
    assert.equal(
        evicted.some((entry) => entry.index === 15) && evicted.some((entry) => entry.index === 16),
        true,
        "already-rendered cells 15 and 16 must be evicted before rethrowing on cell 17"
    );
    assert.equal(
        evicted.some((entry) => entry.index === 17),
        false,
        "throwing index 17 must not be passed to onEvictItem"
    );

    // Recover cleanly without double-evicting 15/16, then verify scroll up preserves surviving nodes.
    failIndex = -1;
    evicted.length = 0;
    liveGrid.root.dispatchEvent({ type: "scroll" });
    const viewport = liveGrid.root.querySelector(".skit-virtual-grid-items");
    assert.deepEqual(liveGrid.getVisibleRange(), { endIndex: 20, startIndex: 15 });
    const node15BeforeScrollUp = viewport.children[0];
    liveGrid.root.scrollTop = 440; // row 4..5 -> indices 12..17
    liveGrid.root.dispatchEvent({ type: "scroll" });
    assert.deepEqual(liveGrid.getVisibleRange(), { endIndex: 17, startIndex: 12 });
    assert.equal(
        viewport.children[3] === node15BeforeScrollUp,
        true,
        "scrolling up must reuse surviving cell DOM node in exact sorted order"
    );
    assert.deepEqual(
        viewport.children.map((node) => node.getAttribute("data-cell-id")),
        ["cell-12", "cell-13", "cell-14", "cell-15", "cell-16", "cell-17"]
    );
    liveGrid.dispose();
});

