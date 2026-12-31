// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import {
    createSettingsFileHandlingController,
    renderFileHandlingOverview,
} from "../../frontend/views/file_handling.js";
import {
    MAX_VAULT_EXCLUSION_PATTERNS,
    normalizeVaultExclusionList,
    parseVaultExclusionLines,
    validateVaultExclusionPatterns,
} from "../../frontend/views/vault_exclusions.js";
import { registerCoreEventHandlers } from "../../plugins/core/app-docs/ui/core_event_handlers.js";
import { reloadActiveVaultFileFromDisk } from "../../plugins/core/app-docs/ui/external_conflict_sync.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

test("vault exclusion parser and validator enforce relative path safety and bounds", () => {
    assert.deepEqual(
        parseVaultExclusionLines("  Agents/ \r\n\n  AGENTS.md\nNotizen/\n  "),
        ["Agents/", "AGENTS.md", "Notizen/"]
    );
    assert.deepEqual(normalizeVaultExclusionList("Notizen/"), ["Notizen/"]);
    assert.deepEqual(normalizeVaultExclusionList([" Agents/ ", "", 42]), ["Agents/"]);

    assert.equal(
        validateVaultExclusionPatterns(["Agents/", "AGENTS.md", "Notizen/", "**/secrets/"]),
        null
    );
    assert.notEqual(validateVaultExclusionPatterns(["../outside"]), null);
    assert.notEqual(validateVaultExclusionPatterns(["/etc/passwd"]), null);
    assert.notEqual(validateVaultExclusionPatterns(["C:\\Users\\Private"]), null);
    assert.notEqual(validateVaultExclusionPatterns(["///"]), null);
    assert.notEqual(validateVaultExclusionPatterns(["a//b"]), null);
    assert.notEqual(validateVaultExclusionPatterns(["private/\u0000bad"]), null);
    assert.notEqual(validateVaultExclusionPatterns(["private/\u202Etxt"]), null);
    assert.notEqual(validateVaultExclusionPatterns(["a".repeat(513)]), null);

    const tooMany = Array.from(
        { length: MAX_VAULT_EXCLUSION_PATTERNS + 1 },
        (_, index) => `dir-${index}/`
    );
    assert.notEqual(validateVaultExclusionPatterns(tooMany), null);
});

test("renderFileHandlingOverview renders compact collapsible Excluded vault paths panel and preserves unsaved edits", () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const savedCalls = [];

    renderFileHandlingOverview(container, [], {
        hasActiveVault: false,
        linkHandlers: [],
        onSaveVaultExcludedPaths(patterns) {
            savedCalls.push(patterns);
        },
        vaultExcludedPaths: [],
    });

    const toggle = container.querySelector('[data-action="toggle-vault-exclusions"]');
    const titleGroup = container.querySelector(".vault-exclusions-title-group");
    const titleLabel = container.querySelector(".vault-exclusions-title");
    const scopeBadge = titleGroup?.querySelector(".settings-scope-badge") ?? null;
    const body = container.querySelector("#vault-exclusions-body");
    const badge = container.querySelector(".vault-exclusions-badge");
    const textarea = container.querySelector('[data-action="vault-excluded-paths-input"]');
    const saveButton = container.querySelector('[data-action="save-vault-excluded-paths"]');

    assert.equal(
        toggle !== null &&
            titleGroup !== null &&
            titleLabel !== null &&
            scopeBadge !== null &&
            body !== null &&
            badge !== null &&
            textarea !== null &&
            saveButton !== null,
        true,
        "vault exclusions header must render title, vault_shared scope badge, count badge, and controls"
    );
    assert.equal(titleLabel.textContent, "Excluded vault paths");
    assert.equal(scopeBadge.getAttribute("data-settings-scope-badge"), "vault_shared");
    assert.equal(scopeBadge.textContent, "Synced with vault");
    assert.equal(toggle.getAttribute("aria-expanded"), "false");
    assert.equal(body.hidden, true);
    assert.equal(badge.textContent, "No vault open");
    assert.equal(textarea.disabled, true);
    assert.equal(saveButton.disabled, true);
    assert.equal(
        container.querySelector(".vault-exclusions-panel")?.classList.contains("skit-card"),
        true,
        "vault exclusions panel must adopt stratomicon-ui card"
    );
    assert.equal(
        textarea.classList.contains("skit-textarea"),
        true,
        "vault exclusions textarea must adopt stratomicon-ui textarea"
    );
    assert.equal(
        saveButton.classList.contains("btn-xs") && saveButton.classList.contains("skit-btn-xs"),
        true,
        "vault exclusions save action must use uniform compact xs button sizing"
    );

    // Clicking header expands in place.
    toggle.dispatchEvent({ bubbles: true, target: toggle, type: "click" });
    assert.equal(toggle.getAttribute("aria-expanded"), "true");
    assert.equal(body.hidden, false);

    // Opening a vault with saved exclusions enables input, updates badge, and keeps expanded state.
    renderFileHandlingOverview(container, [], {
        hasActiveVault: true,
        linkHandlers: [],
        onSaveVaultExcludedPaths(patterns) {
            savedCalls.push(patterns);
        },
        vaultExcludedPaths: ["Agents/", "AGENTS.md"],
    });
    assert.equal(body.hidden, false);
    assert.equal(badge.textContent, "2 rules");
    assert.equal(textarea.disabled, false);
    assert.equal(textarea.value, "Agents/\nAGENTS.md");
    assert.equal(saveButton.disabled, true);

    // Invalid input displays alert error and disables Save.
    textarea.value = "Agents/\n../escape";
    textarea.dispatchEvent({ bubbles: true, target: textarea, type: "input" });
    const status = container.querySelector(".vault-exclusions-status");
    assert.equal(status?.getAttribute("role"), "alert");
    assert.equal(saveButton.disabled, true);

    // Background re-render while dirty preserves unsaved user draft.
    renderFileHandlingOverview(container, [], {
        hasActiveVault: true,
        linkHandlers: [],
        onSaveVaultExcludedPaths(patterns) {
            savedCalls.push(patterns);
        },
        vaultExcludedPaths: ["Agents/", "AGENTS.md"],
    });
    assert.equal(textarea.value, "Agents/\n../escape");

    // Valid edit enables Save and dispatches parsed patterns.
    textarea.value = "Agents/\nAGENTS.md\nNotizen/\n";
    textarea.dispatchEvent({ bubbles: true, target: textarea, type: "input" });
    assert.equal(saveButton.disabled, false);
    saveButton.dispatchEvent({ bubbles: true, target: saveButton, type: "click" });
    assert.deepEqual(savedCalls, [["Agents/", "AGENTS.md", "Notizen/"]]);
});

test("createSettingsFileHandlingController saves core.excluded_paths and surfaces embedded HTTP lock errors", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);
    const notices = [];
    const setOptionCalls = [];
    let shouldRejectNext = false;

    const state = {
        disposed: false,
        fileHandlers: [],
        fileHandlingSearchQuery: "",
        hasActiveVault: true,
        linkHandlers: [],
        transport: {
            async listFileHandlers() {
                return [];
            },
            async listLinkHandlers() {
                return [];
            },
            async settingsSet({ bucket, key, scope, value }) {
                setOptionCalls.push({ bucket, key, scope, value });
                if (shouldRejectNext) {
                    const error = new Error(
                        "Modifying vault path exclusions via HTTP is disabled while the desktop app is running."
                    );
                    error.code = "vault_exclusions_locked_by_app";
                    throw error;
                }
                return {
                    bucket,
                    bucketEntries: { [key]: value },
                    effectiveEntries: { [key]: value },
                    scope,
                };
            },
        },
        vaultExcludedPaths: ["Notizen/"],
        vaultExcludedPathsError: null,
        vaultExcludedPathsSaving: false,
    };

    const controller = createSettingsFileHandlingController({
        elements: { fileHandlingListContainer: container },
        formatError: (error) => String(error?.message ?? error),
        onNotify: (message, tone) => notices.push({ message, tone }),
        state,
    });

    await controller.refreshFileHandlers();
    assert.deepEqual(state.vaultExcludedPaths, ["Notizen/"]);

    const toggle = container.querySelector('[data-action="toggle-vault-exclusions"]');
    const textarea = container.querySelector('[data-action="vault-excluded-paths-input"]');
    const saveButton = container.querySelector('[data-action="save-vault-excluded-paths"]');
    toggle.dispatchEvent({ bubbles: true, target: toggle, type: "click" });

    textarea.value = "Agents/\nAGENTS.md\nNotizen/";
    textarea.dispatchEvent({ bubbles: true, target: textarea, type: "input" });
    saveButton.dispatchEvent({ bubbles: true, target: saveButton, type: "click" });
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(setOptionCalls, [
        {
            bucket: "vault_shared",
            key: "excluded_paths",
            scope: { kind: "global", name: "core" },
            value: ["Agents/", "AGENTS.md", "Notizen/"],
        },
    ]);
    assert.deepEqual(state.vaultExcludedPaths, ["Agents/", "AGENTS.md", "Notizen/"]);
    assert.equal(notices.at(-1)?.message, "Updated excluded vault paths.");

    // Backend rejection keeps user draft and reports error inline + via toast.
    shouldRejectNext = true;
    textarea.value = "";
    textarea.dispatchEvent({ bubbles: true, target: textarea, type: "input" });
    saveButton.dispatchEvent({ bubbles: true, target: saveButton, type: "click" });
    await Promise.resolve();
    await Promise.resolve();

    assert.equal(textarea.value, "");
    assert.ok(
        state.vaultExcludedPathsError?.includes("disabled while the desktop app is running")
    );
    assert.equal(notices.at(-1)?.tone, "error");
});

test("app-docs core:index:rebuilt refreshes open vault files and closes newly excluded panes cleanly", async (t) => {
    const listeners = new Map();
    const notices = [];
    const renderedPanes = [];
    const syncedMetaPanes = [];
    let sessionDirtyCount = 0;

    const pane = {
        activeDetail: null,
        activeDisplayView: null,
        activeInvalidNom: null,
        activePluginHost: null,
        activeVaultFile: {
            content: "Secret text",
            kind: "raw_text",
            relativePath: "Notizen/secret.md",
            revision: "sha256:abc",
        },
        autoSaveTimerId: null,
        displayRenderSeq: 0,
        document: {
            closeCalled: false,
            close() {
                this.closeCalled = true;
                this.status = "closed";
            },
            isDirty: () => false,
            loadSeq: 1,
            release() {},
            status: "clean",
            transition() {
                this.loadSeq += 1;
                return { accepted: true };
            },
            views: new Map(),
        },
        documentUnsubscribe: null,
        inlineBlurState: {
            pendingTask: null,
            pendingTimerId: null,
        },
        loadSequence: 0,
        paneId: "win-1",
        rawTextEditor: {
            isDirty: () => false,
        },
        rawValidationSeq: 0,
        rawValidationTimerId: null,
        viewId: "view-1",
    };

    const runtime = {
        disposed: false,
        getPane: (paneId) => (paneId === "win-1" ? pane : null),
        getVisiblePanes: () => [pane],
        markSessionStateDirty() {
            sessionDirtyCount += 1;
        },
        shell: {
            on(topic, handler) {
                listeners.set(topic, handler);
                return () => listeners.delete(topic);
            },
        },
        state: {
            pendingActiveEntityRefresh: false,
            pendingActiveFileRefresh: false,
            pendingActiveLinksRefresh: false,
            pendingFullCatalogResync: false,
            pendingHydrateEntityIds: new Set(),
            reactiveRefreshTimerId: null,
            vaultGeneration: 1,
            workspace: {
                panes: new Map([
                    [
                        "win-1",
                        {
                            activeIndex: 0,
                            history: [{ entityId: null, vaultFilePath: "Notizen/secret.md" }],
                        },
                    ],
                ]),
            },
        },
        transport: {
            async openVaultFile() {
                const error = new Error("Path is excluded by vault configuration.");
                error.code = "path_excluded";
                throw error;
            },
        },
    };

    const controllers = {
        navigation: {
            syncWindowShellMeta(paneId) {
                syncedMetaPanes.push(paneId);
            },
        },
        reactive: {
            applyVaultSnapshot() {},
        },
        renderer: {
            disposeActiveDisplayView() {},
            renderActiveWorkspace(paneId) {
                renderedPanes.push(paneId);
            },
        },
        save: {
            applyEditorConfig() {},
            clearAutoSaveTimer() {},
            clearRawValidationTimer() {},
            setNotice(message, tone) {
                notices.push({ message, tone });
            },
        },
    };

    const disposers = [];
    registerCoreEventHandlers(runtime, controllers, disposers);
    t.after(() => {
        if (runtime.state.reactiveRefreshTimerId !== null) {
            clearTimeout(runtime.state.reactiveRefreshTimerId);
            runtime.state.reactiveRefreshTimerId = null;
        }
        for (const dispose of disposers) {
            dispose();
        }
    });

    const onIndexRebuilt = listeners.get("core:index:rebuilt");
    assert.equal(typeof onIndexRebuilt, "function");
    onIndexRebuilt();
    assert.equal(runtime.state.pendingFullCatalogResync, true);
    assert.equal(runtime.state.pendingActiveFileRefresh, true);

    // Clear debounce timer before testing reloadActiveVaultFileFromDisk directly.
    if (runtime.state.reactiveRefreshTimerId !== null) {
        clearTimeout(runtime.state.reactiveRefreshTimerId);
        runtime.state.reactiveRefreshTimerId = null;
    }

    await reloadActiveVaultFileFromDisk(runtime, controllers, { force: false });

    assert.equal(pane.activeVaultFile, null);
    assert.deepEqual(renderedPanes, ["win-1"]);
    assert.deepEqual(syncedMetaPanes, ["win-1"]);
    assert.equal(sessionDirtyCount, 1);
    assert.deepEqual(notices, [{ message: "Closed excluded file.", tone: "info" }]);
});

test("switching directly between vaults resets unsaved exclusion drafts and ignores stale in-flight saves", async () => {
    const documentObject = createMockDocument();
    const container = documentObject.createElement("div");

    /** @type {((value: unknown) => void) | null} */
    let resolveInFlightSave = null;
    const notices = [];
    const state = {
        disposed: false,
        fileHandlers: [],
        fileHandlingSearchQuery: "",
        hasActiveVault: true,
        linkHandlers: [],
        transport: {
            settingsSet() {
                return new Promise((resolve) => {
                    resolveInFlightSave = resolve;
                });
            },
        },
        vaultContextKey: "/vaults/vault-a",
        vaultExcludedPaths: ["Notizen/"],
        vaultExcludedPathsError: null,
        vaultExcludedPathsSaving: false,
    };

    const controller = createSettingsFileHandlingController({
        elements: { fileHandlingListContainer: container },
        formatError: (error) => String(error?.message ?? error),
        onNotify: (message, tone) => notices.push({ message, tone }),
        state,
    });
    controller.renderFileHandlers();

    const toggle = container.querySelector('[data-action="toggle-vault-exclusions"]');
    const textarea = container.querySelector('[data-action="vault-excluded-paths-input"]');
    const saveButton = container.querySelector('[data-action="save-vault-excluded-paths"]');
    toggle.dispatchEvent({ type: "click" });

    // Edit draft for Vault A and start saving.
    textarea.value = "VaultAOnly/";
    textarea.dispatchEvent({ type: "input" });
    saveButton.dispatchEvent({ type: "click" });
    assert.equal(state.vaultExcludedPathsSaving, true);

    // Switch directly to Vault B while Vault A's save is still in flight.
    state.vaultContextKey = "/vaults/vault-b";
    state.vaultExcludedPaths = ["VaultBOnly/"];
    state.vaultExcludedPathsSaving = false;
    controller.renderFileHandlers();
    assert.equal(textarea.value, "VaultBOnly/");

    // Now Vault A's stale save resolves; it must NOT clobber Vault B's rules or emit a stale notice.
    resolveInFlightSave?.({
        bucket: "vault_shared",
        bucketEntries: { excluded_paths: ["VaultAOnly/"] },
        effectiveEntries: { excluded_paths: ["VaultAOnly/"] },
        scope: { kind: "global", name: "core" },
    });
    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(state.vaultExcludedPaths, ["VaultBOnly/"]);
    assert.equal(textarea.value, "VaultBOnly/");
    assert.deepEqual(notices, []);
});
