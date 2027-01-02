// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Tests for zero-dependency shell i18n, modal focus traps, ARIA tablist keyboard navigation,
 * Appearance/Plugins controls, and HTTP SSE live connection state reporting with `reconnectNow()`.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    attachModalFocusTrap,
    collectFocusableElements,
    isEditableTarget,
} from "../../frontend/shared/dom.js";
import {
    SUPPORTED_LANGUAGES,
    applyDocumentTranslations,
    createI18nCatalog,
    normalizeLanguageCode,
    translateUi,
} from "../../frontend/shared/i18n.js";
import { createStartupErrorController, queryShellElements } from "../../frontend/shell/dom.js";
import { createHttpTransport } from "../../frontend/transport/http.js";
import { subscribeHttpCoreEvents } from "../../frontend/transport/http_sse.js";
import { renderPluginsOverview } from "../../frontend/views/plugins.js";
import { createShellSettingsController } from "../../frontend/views/settings.js";
import { createVaultViewController } from "../../frontend/views/vault.js";
import {
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
    waitMs,
} from "./helpers/mock_dom.mjs";

const TEXT_ENCODER = new TextEncoder();

test("i18n normalizes locales, translates en/en-GB/de with safe interpolation, and applies document translations without HTML sinks", () => {
    assert.deepEqual([...SUPPORTED_LANGUAGES], ["en", "en-GB", "de"]);
    assert.equal(Object.isFrozen(SUPPORTED_LANGUAGES), true);

    assert.equal(normalizeLanguageCode("en"), "en");
    assert.equal(normalizeLanguageCode("en-US"), "en");
    assert.equal(normalizeLanguageCode("en-GB"), "en-GB");
    assert.equal(normalizeLanguageCode("en_gb"), "en-GB");
    assert.equal(normalizeLanguageCode("EN-GB"), "en-GB");
    assert.equal(normalizeLanguageCode("de"), "de");
    assert.equal(normalizeLanguageCode("de-DE"), "de");
    assert.equal(normalizeLanguageCode("de_AT"), "de");
    assert.equal(normalizeLanguageCode("fr"), "en");
    assert.equal(normalizeLanguageCode(""), "en");
    assert.equal(normalizeLanguageCode(null), "en");
    assert.equal(normalizeLanguageCode("__proto__"), "en");

    // English strings stay identical to concise Sentence-case UI defaults.
    assert.equal(translateUi("en", "settings.tab.appearance"), "Appearance");
    assert.equal(translateUi("en", "settings.appearance.colorTheme"), "Color theme");
    assert.equal(
        translateUi("en", "settings.appearance.windowHoverFocus"),
        "Focus window on hover"
    );
    assert.equal(translateUi("en", "settings.appearance.behavior"), "Behavior");
    assert.equal(translateUi("en", "vault.createTitle"), "Create new vault");
    assert.equal(translateUi("en", "shortcuts.title"), "Keyboard shortcuts");
    assert.equal(
        translateUi("en", "switcher.placeholder"),
        "Switch open window or launch plugin..."
    );

    // Authentic en-GB spelling overrides and fallback to en.
    assert.equal(translateUi("en-GB", "settings.appearance.colorTheme"), "Colour theme");
    assert.equal(translateUi("en-GB", "settings.appearance.behavior"), "Behaviour");
    assert.equal(translateUi("en-GB", "topbar.minimizeWindow"), "Minimise window");
    assert.equal(translateUi("en-GB", "topbar.themeAria"), "Toggle colour theme");
    assert.equal(translateUi("en-GB", "settings.tab.appearance"), "Appearance");

    // Authentic German translations across Settings, Vault, Startup recovery, Top Bar, Switcher, Shortcuts, Notifications.
    assert.equal(translateUi("de", "settings.tab.appearance"), "Erscheinungsbild");
    assert.equal(translateUi("de", "settings.appearance.colorTheme"), "Farbschema");
    assert.equal(
        translateUi("de", "settings.appearance.windowHoverFocus"),
        "Fenster bei Mauskontakt fokussieren"
    );
    assert.equal(translateUi("de", "vault.createTitle"), "Neuen Vault erstellen");
    assert.equal(translateUi("de", "startup.retryAction"), "Verbindung wiederholen");
    assert.equal(translateUi("de", "topbar.shortcutsAria"), "Tastenkürzel");
    assert.equal(translateUi("de", "shortcuts.title"), "Tastenkürzel");
    assert.equal(
        translateUi("de", "switcher.placeholder"),
        "Geöffnetes Fenster wechseln oder Plugin starten..."
    );
    assert.equal(
        translateUi("de", "notify.movedWindowToWorkspace", { workspace: 3 }),
        "Fenster in Arbeitsbereich 3 verschoben."
    );

    // Linear interpolation handles repeated tokens, missing params, and avoids double-interpolation or prototype leaks.
    assert.equal(
        translateUi("en", "vault.switchVaultCurrent", { name: "Notes {version}" }),
        "Switch vault (current: Notes {version})"
    );
    assert.equal(
        translateUi("en", "vault.version", Object.create({ version: "9.9.9" })),
        "Version {version}",
        "inherited prototype properties must never be interpolated"
    );
    const protoPayload = JSON.parse('{"__proto__":"evil","version":"1.2.3"}');
    assert.equal(translateUi("en", "vault.version", protoPayload), "Version 1.2.3");
    assert.equal(translateUi("en", "__proto__"), "__proto__");
    assert.equal(translateUi("en", "constructor"), "constructor");
    assert.equal(translateUi("en", "toString"), "toString");
    assert.equal(translateUi("de", "unknown.key"), "unknown.key");

    // Stateful catalog helper wraps language normalization and translation.
    const catalog = createI18nCatalog("de-AT");
    assert.equal(catalog.getLanguage(), "de");
    assert.equal(catalog.translate("settings.title"), "Einstellungen");
    assert.equal(catalog.setLanguage("en_GB"), "en-GB");
    assert.equal(catalog.translate("settings.appearance.colorTheme"), "Colour theme");

    // applyDocumentTranslations sets documentElement.lang and updates all data-i18n* attributes safely.
    const doc = createMockDocument();
    const heading = doc.createElement("h2");
    heading.setAttribute("data-i18n", "settings.appearance.colorTheme");
    heading.textContent = "Color theme";

    const button = doc.createElement("button");
    button.setAttribute("data-i18n-title", "topbar.minimize");
    button.setAttribute("data-i18n-aria-label", "topbar.minimizeWindow");

    const input = doc.createElement("input");
    input.setAttribute("data-i18n-placeholder", "switcher.placeholder");

    const unknownNode = doc.createElement("span");
    unknownNode.setAttribute("data-i18n", "nonexistent.custom.key");
    unknownNode.textContent = "Keep existing text";

    doc.body.append(heading, button, input, unknownNode);

    applyDocumentTranslations(doc, "en-GB");
    assert.equal(doc.documentElement.lang, "en-GB");
    assert.equal(heading.textContent, "Colour theme");
    assert.equal(button.getAttribute("title"), "Minimise");
    assert.equal(button.getAttribute("aria-label"), "Minimise window");
    assert.equal(
        input.getAttribute("placeholder"),
        "Switch open window or launch plugin..."
    );
    assert.equal(unknownNode.textContent, "Keep existing text");

    applyDocumentTranslations(doc, "de");
    assert.equal(doc.documentElement.lang, "de");
    assert.equal(heading.textContent, "Farbschema");
    assert.equal(button.getAttribute("title"), "Minimieren");
    assert.equal(button.getAttribute("aria-label"), "Fenster minimieren");
    assert.equal(
        input.getAttribute("placeholder"),
        "Geöffnetes Fenster wechseln oder Plugin starten..."
    );
    assert.equal(input.placeholder, "Geöffnetes Fenster wechseln oder Plugin starten...");
});

test("Settings modal traps Tab/Shift+Tab, restores focus, supports ARIA tablist keyboard nav, and traps external warning modal", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const syncInert = () => {
        const modalOpen = Boolean(
            (elements.settingsModal && !elements.settingsModal.hidden) ||
                (elements.externalPluginsWarningModal &&
                    !elements.externalPluginsWarningModal.hidden)
        );
        elements.appShell.inert = modalOpen;
    };

    const listeners = [];
    const controller = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
            listeners.push(() => target?.removeEventListener?.(eventName, handler, capture));
        },
        documentObject: doc,
        elements,
        onModalStateChange: syncInert,
        onNotify() {},
        async onPluginsChanged() {},
        onThemeChange() {},
        async onWindowFrameChange() {},
    });

    const settingsDialog = elements.settingsModal.querySelector(".settings-modal-dialog");
    const settingsNav = elements.settingsModal.querySelector(".settings-nav");
    const warningDialog = elements.externalPluginsWarningModal.querySelector(".confirm-modal-dialog");

    try {
        controller.setTransport({
            async listPlugins() {
                return [
                    {
                        active: false,
                        description: "External test plugin",
                        enabled: true,
                        id: "ext-demo",
                        name: "External Demo",
                        origin: "external",
                        required: false,
                        riskLevel: "medium",
                        status: "disabled_by_external_policy",
                        uiSlots: [],
                        wasmMode: "none",
                    },
                ];
            },
            async setAllowExternalPlugins() {
                return [];
            },
        });

        // 1. Opening Settings saves previous focus and moves focus inside .settings-modal-dialog.
        elements.ribbonSettingsButton.focus();
        assert.equal(doc.activeElement, elements.ribbonSettingsButton);
        controller.openSettings("appearance");
        assert.equal(elements.settingsModal.hidden, false);
        assert.equal(elements.appShell.inert, true);
        assert.equal(
            settingsDialog.contains(doc.activeElement),
            true,
            "openSettings must focus a control inside .settings-modal-dialog"
        );

        // 2. Tab / Shift+Tab wrap inside .settings-modal-dialog.
        const focusableInSettings = collectFocusableElements(settingsDialog);
        assert.ok(focusableInSettings.length >= 2);
        const firstSettingsEl = focusableInSettings[0];
        const lastSettingsEl = focusableInSettings[focusableInSettings.length - 1];

        lastSettingsEl.focus();
        const forwardTab = lastSettingsEl.dispatchEvent({ key: "Tab", type: "keydown" });
        assert.equal(forwardTab.defaultPrevented, true);
        assert.equal(doc.activeElement, firstSettingsEl);

        const reverseTab = firstSettingsEl.dispatchEvent({
            key: "Tab",
            shiftKey: true,
            type: "keydown",
        });
        assert.equal(reverseTab.defaultPrevented, true);
        assert.equal(doc.activeElement, lastSettingsEl);

        // 3. ARIA tablist ArrowDown / ArrowUp / Home / End navigate across visible tabs.
        elements.settingsTabAppearance.focus();
        elements.settingsTabAppearance.dispatchEvent({ key: "ArrowDown", type: "keydown" });
        assert.equal(elements.settingsActiveTitle.textContent, "Vault & storage");
        assert.equal(doc.activeElement === elements.settingsTabVaultStorage, true);

        elements.settingsTabVaultStorage.dispatchEvent({ key: "End", type: "keydown" });
        assert.equal(elements.settingsActiveTitle.textContent, "Plugins");
        assert.equal(doc.activeElement === elements.settingsTabPlugins, true);
        await flushMicrotasks();

        // ArrowDown wraps from last visible tab back to first ("Appearance").
        elements.settingsTabPlugins.dispatchEvent({ key: "ArrowDown", type: "keydown" });
        assert.equal(elements.settingsActiveTitle.textContent, "Appearance");
        assert.equal(doc.activeElement, elements.settingsTabAppearance);

        // ArrowUp wraps from first tab back to last visible tab ("Plugins").
        elements.settingsTabAppearance.dispatchEvent({ key: "ArrowUp", type: "keydown" });
        assert.equal(elements.settingsActiveTitle.textContent, "Plugins");
        assert.equal(doc.activeElement, elements.settingsTabPlugins);
        await flushMicrotasks();

        // Register an external plugin settings section -> End reaches it; Home returns to Appearance.
        const disposeSection = controller.registerPluginSection("ext-demo", {
            id: "ext-demo-opts",
            mount(container) {
                const p = container.ownerDocument.createElement("p");
                p.textContent = "Ext options";
                container.replaceChildren(p);
            },
            title: "Zeta Options",
        });
        elements.settingsTabAppearance.focus();
        settingsNav.dispatchEvent({ key: "End", type: "keydown" });
        assert.equal(elements.settingsActiveTitle.textContent, "Zeta Options");
        assert.equal(doc.activeElement.getAttribute("data-settings-tab"), "ext-demo-opts");

        doc.activeElement.dispatchEvent({ key: "Home", type: "keydown" });
        assert.equal(elements.settingsActiveTitle.textContent, "Appearance");
        assert.equal(doc.activeElement, elements.settingsTabAppearance);
        disposeSection();

        // 4. External plugins warning modal traps Tab/Shift+Tab independently and restores focus on close.
        controller.openSettings("plugins");
        await flushMicrotasks();
        const allowExternalSwitch = elements.pluginsListContainer.querySelector(
            '[data-action="toggle-allow-external"]'
        );
        assert.ok(allowExternalSwitch);
        allowExternalSwitch.focus();
        allowExternalSwitch.click();

        assert.equal(elements.externalPluginsWarningModal.hidden, false);
        assert.equal(doc.activeElement, elements.externalPluginsWarningCancel);

        const warningFocusable = collectFocusableElements(warningDialog);
        assert.deepEqual(warningFocusable, [
            elements.externalPluginsWarningCancel,
            elements.externalPluginsWarningConfirm,
        ]);
        elements.externalPluginsWarningConfirm.focus();
        const warningTabForward = elements.externalPluginsWarningConfirm.dispatchEvent({
            key: "Tab",
            type: "keydown",
        });
        assert.equal(warningTabForward.defaultPrevented, true);
        assert.equal(doc.activeElement, elements.externalPluginsWarningCancel);

        const warningTabBack = elements.externalPluginsWarningCancel.dispatchEvent({
            key: "Tab",
            shiftKey: true,
            type: "keydown",
        });
        assert.equal(warningTabBack.defaultPrevented, true);
        assert.equal(doc.activeElement, elements.externalPluginsWarningConfirm);

        // Cancel warning -> restores focus back to allowExternalSwitch inside Settings.
        elements.externalPluginsWarningCancel.click();
        assert.equal(elements.externalPluginsWarningModal.hidden, true);
        assert.equal(
            doc.activeElement,
            allowExternalSwitch,
            "closing external plugins warning must restore focus to triggering control"
        );

        // 5. Closing Settings clears appShell.inert and restores focus to ribbonSettingsButton.
        controller.closeSettings();
        assert.equal(elements.settingsModal.hidden, true);
        assert.equal(elements.appShell.inert, false);
        assert.equal(
            doc.activeElement,
            elements.ribbonSettingsButton,
            "closing Settings must restore focus to previously focused ribbon trigger"
        );
    } finally {
        controller.dispose();
        for (const disposeListener of listeners) {
            disposeListener();
        }
    }
});

test("Settings Appearance supports system theme and optional reducedMotion select without errors when absent", () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);

    // Add system option + optional reduced-motion select to fixture.
    const systemOption = doc.createElement("option");
    systemOption.value = "system";
    systemOption.textContent = "System";
    elements.settingsThemeSelect.appendChild(systemOption);

    const motionSelect = doc.createElement("select");
    motionSelect.id = "settings-reduced-motion-select";
    for (const value of ["system", "reduce", "no-preference"]) {
        const opt = doc.createElement("option");
        opt.value = value;
        opt.textContent = value;
        motionSelect.appendChild(opt);
    }
    elements.settingsPaneAppearance.appendChild(motionSelect);
    elements.settingsReducedMotionSelect = motionSelect;

    const themeEvents = [];
    const motionEvents = [];

    const controller = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: doc,
        elements,
        onNotify() {},
        async onPluginsChanged() {},
        onReducedMotionChange(mode) {
            motionEvents.push(mode);
        },
        onThemeChange(theme) {
            themeEvents.push(theme);
        },
        async onWindowFrameChange() {},
    });

    try {
        controller.setTheme("system");
        assert.equal(elements.settingsThemeSelect.value, "system");
        controller.setTheme("light");
        assert.equal(elements.settingsThemeSelect.value, "light");
        controller.setTheme("invalid-theme");
        assert.equal(elements.settingsThemeSelect.value, "dark");

        elements.settingsThemeSelect.value = "system";
        elements.settingsThemeSelect.dispatchEvent({ type: "change" });
        elements.settingsThemeSelect.value = "light";
        elements.settingsThemeSelect.dispatchEvent({ type: "change" });
        elements.settingsThemeSelect.value = "dark";
        elements.settingsThemeSelect.dispatchEvent({ type: "change" });
        assert.deepEqual(themeEvents, ["system", "light", "dark"]);

        controller.setReducedMotion("reduce");
        assert.equal(motionSelect.value, "reduce");
        controller.setReducedMotion("no-preference");
        assert.equal(motionSelect.value, "no-preference");
        controller.setReducedMotion("unexpected");
        assert.equal(motionSelect.value, "system");
        motionSelect.value = "reduce";
        motionSelect.dispatchEvent({ type: "change" });
        motionSelect.value = "no-preference";
        motionSelect.dispatchEvent({ type: "change" });
        assert.deepEqual(motionEvents, ["reduce", "no-preference"]);
    } finally {
        controller.dispose();
    }

    // Minimal fixture without optional selects does not throw.
    const bareDoc = createMockDocument();
    const bareController = createShellSettingsController({
        addListener() {},
        documentObject: bareDoc,
        elements: {},
        onNotify() {},
        async onPluginsChanged() {},
        onThemeChange() {},
        async onWindowFrameChange() {},
    });
    bareController.setTheme("system");
    bareController.setReducedMotion("reduce");
    bareController.dispose();
});

test("Vault modal traps Tab/Shift+Tab, manages subview focus transitions, and restores focus on close", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const syncInert = () => {
        elements.appShell.inert = Boolean(elements.vaultModal && !elements.vaultModal.hidden);
    };

    const controller = createVaultViewController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        contextMenu: {
            close() {},
            containsNode() {
                return false;
            },
            dispose() {},
            isOpen() {
                return false;
            },
            open() {},
        },
        documentObject: doc,
        elements,
        globalObject: { addEventListener() {}, removeEventListener() {} },
        onLanguageChange() {},
        onModalStateChange: syncInert,
        onNotify() {},
        async onOpenVault() {
            return null;
        },
        async onVaultActivated() {},
    });

    const vaultDialog = elements.vaultModal.querySelector(".vault-modal-dialog");

    try {
        controller.setVaultPath("/tmp/active-vault");

        // Open Vault Manager from focused ribbon button -> focus moves into .vault-modal-dialog.
        elements.ribbonVaultButton.focus();
        assert.equal(doc.activeElement, elements.ribbonVaultButton);
        controller.openVaultManager();
        assert.equal(elements.vaultModal.hidden, false);
        assert.equal(elements.appShell.inert, true);
        assert.equal(doc.activeElement, elements.vaultCreateOpenButton);

        // Tab / Shift+Tab wrap inside .vault-modal-dialog.
        const focusable = collectFocusableElements(vaultDialog);
        assert.ok(focusable.length >= 2);
        const firstEl = focusable[0];
        const lastEl = focusable[focusable.length - 1];

        lastEl.focus();
        const tabForward = lastEl.dispatchEvent({ key: "Tab", type: "keydown" });
        assert.equal(tabForward.defaultPrevented, true);
        assert.equal(doc.activeElement, firstEl);

        const tabBackward = firstEl.dispatchEvent({
            key: "Tab",
            shiftKey: true,
            type: "keydown",
        });
        assert.equal(tabBackward.defaultPrevented, true);
        assert.equal(doc.activeElement, lastEl);

        // Transition to Create subview focuses the vault name input, and Escape returns focus to overview.
        elements.vaultCreateOpenButton.click();
        const createNameInput = doc.getElementById("vault-create-name-input");
        assert.equal(doc.activeElement, createNameInput);

        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(elements.vaultManagerOverview.hidden, false);
        assert.equal(elements.vaultManagerSubview.hidden, true);
        assert.equal(
            doc.activeElement,
            elements.vaultCreateOpenButton,
            "returning from subview to overview must restore focus inside the overview dialog"
        );

        // Closing Vault Manager clears appShell.inert and restores focus to ribbonVaultButton.
        doc.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(elements.vaultModal.hidden, true);
        assert.equal(elements.appShell.inert, false);
        assert.equal(
            doc.activeElement,
            elements.ribbonVaultButton,
            "closing Vault Manager must restore focus to previously focused element"
        );
    } finally {
        controller.dispose();
    }
});

test("Plugins overview renders Reload plugins button, invokes reload workflow with toast, and displays runtime error banners safely", async () => {
    const doc = createMockDocument();
    const container = doc.createElement("div");
    doc.body.appendChild(container);

    const samplePlugins = [
        {
            active: true,
            description: "Docs core plugin",
            enabled: true,
            id: "app-docs",
            name: "Documents",
            origin: "core",
            required: true,
            riskLevel: "medium",
            status: "active",
            uiSlots: [],
            wasmMode: "none",
        },
        {
            active: true,
            description: "Broken external plugin",
            enabled: true,
            id: "ext-broken",
            name: "Broken Plugin",
            origin: "external",
            required: false,
            riskLevel: "medium",
            status: "active",
            uiSlots: [],
            wasmMode: "none",
        },
    ];

    let reloadClicks = 0;
    renderPluginsOverview(container, samplePlugins, {
        allowExternalPlugins: true,
        globalWasmEnabled: true,
        onReloadPlugins() {
            reloadClicks += 1;
        },
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
        runtimeErrors: new Map([["ext-broken", "<img src=x onerror=alert(1)> Failed to boot"]]),
    });

    const reloadBtn = container.querySelector('[data-action="reload-plugins"]');
    assert.ok(reloadBtn, "Plugins overview must render Reload plugins button");
    assert.equal(reloadBtn.textContent, "Reload plugins");
    assert.equal(reloadBtn.classList.contains("btn"), true);
    assert.equal(reloadBtn.classList.contains("btn-subtle"), false);
    assert.equal(reloadBtn.classList.contains("btn-xs"), true);
    reloadBtn.click();
    assert.equal(reloadClicks, 1);

    const brokenCard = container.querySelector('[data-plugin-id="ext-broken"]');
    const healthyCard = container.querySelector('[data-plugin-id="app-docs"]');
    const errorBanner = brokenCard.querySelector(".error-banner");
    assert.ok(errorBanner, "plugin with runtime error must render inline .error-banner");
    assert.equal(errorBanner.getAttribute("role"), "alert");
    assert.ok(errorBanner.textContent.includes("<img src=x onerror=alert(1)> Failed to boot"));
    assert.equal(
        errorBanner.querySelector("img"),
        null,
        "runtime error banner must never interpret HTML"
    );
    assert.equal(healthyCard.querySelector(".error-banner"), null);

    // Record<string, string> input also works and clearing removes the banner.
    renderPluginsOverview(container, samplePlugins, {
        allowExternalPlugins: true,
        globalWasmEnabled: true,
        onReloadPlugins() {
            reloadClicks += 1;
        },
        onToggleExternalApproval() {},
        onToggleGlobalWasm() {},
        runtimeErrors: { "app-docs": "Activation timeout" },
    });
    assert.equal(
        container.querySelector('[data-plugin-id="ext-broken"] .error-banner'),
        null
    );
    assert.ok(
        container
            .querySelector('[data-plugin-id="app-docs"] .error-banner')
            ?.textContent.includes("Activation timeout")
    );

    // End-to-end via createShellSettingsController: default reload fetches listPlugins, notifies, and calls onPluginsChanged.
    const settingsDoc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(settingsDoc);
    const notifications = [];
    const changedSnapshots = [];
    let listCalls = 0;

    const settingsController = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: settingsDoc,
        elements,
        onNotify(message, tone) {
            notifications.push({ message, tone });
        },
        async onPluginsChanged(plugins) {
            changedSnapshots.push(plugins);
        },
        onThemeChange() {},
        async onWindowFrameChange() {},
    });

    try {
        settingsController.setTransport({
            async listPlugins() {
                listCalls += 1;
                return samplePlugins;
            },
        });
        await settingsController.refreshPluginsList();
        settingsController.setPluginRuntimeErrors({ "ext-broken": "SyntaxError in entry.js" });
        assert.ok(
            elements.pluginsListContainer
                .querySelector('[data-plugin-id="ext-broken"] .error-banner')
                ?.textContent.includes("SyntaxError in entry.js")
        );

        const settingsReloadBtn = elements.pluginsListContainer.querySelector(
            '[data-action="reload-plugins"]'
        );
        assert.ok(settingsReloadBtn);
        settingsReloadBtn.click();
        await flushMicrotasks();

        assert.equal(listCalls, 2);
        assert.equal(changedSnapshots.length, 1);
        assert.equal(changedSnapshots[0].length, 2);
        assert.ok(
            notifications.some(
                (entry) => entry.tone === "info" && entry.message.includes("Reloaded")
            ),
            "Reload plugins action must emit a status toast"
        );
    } finally {
        settingsController.dispose();
    }

    // Custom onReloadPlugins callback on createShellSettingsController is invoked cleanly.
    const customDoc = createMockDocumentFromIndexHtml();
    const customElements = queryShellElements(customDoc);
    let customReloadCount = 0;
    const customController = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: customDoc,
        elements: customElements,
        onNotify() {},
        async onPluginsChanged() {},
        async onReloadPlugins() {
            customReloadCount += 1;
            return samplePlugins;
        },
        onThemeChange() {},
        async onWindowFrameChange() {},
    });
    try {
        customController.setPlugins(samplePlugins);
        customElements.pluginsListContainer.querySelector('[data-action="reload-plugins"]').click();
        await flushMicrotasks();
        assert.equal(customReloadCount, 1);
    } finally {
        customController.dispose();
    }
});

test("HTTP SSE reports connected -> reconnecting -> connected -> disconnected transitions, isolates callback errors, and supports reconnectNow()", async () => {
    let attempt = 0;
    let closeFirstStream = null;
    const stateTransitions = [];
    const receivedEnvelopes = [];

    const mockFetch = async (_url, init) => {
        attempt += 1;
        if (attempt === 1) {
            let chunkDelivered = false;
            return {
                body: {
                    getReader() {
                        return {
                            async cancel() {},
                            async read() {
                                if (!chunkDelivered) {
                                    chunkDelivered = true;
                                    const payload = JSON.stringify({
                                        event: { type: "vault_opened", vaultPath: "/tmp/demo" },
                                        seq: 1,
                                        source: "core",
                                        vaultEpoch: 1,
                                    });
                                    return {
                                        done: false,
                                        value: TEXT_ENCODER.encode(`data: ${payload}\n\n`),
                                    };
                                }
                                return new Promise((resolve) => {
                                    closeFirstStream = () => resolve({ done: true, value: undefined });
                                    init.signal?.addEventListener(
                                        "abort",
                                        () => resolve({ done: true, value: undefined }),
                                        { once: true }
                                    );
                                });
                            },
                        };
                    },
                },
                ok: true,
            };
        }
        if (attempt === 2) {
            // Simulate server offline right after first drop (triggers backoff retry).
            throw new Error("Connection refused");
        }
        // Attempt 3 (triggered immediately via reconnectNow) succeeds and stays open until abort.
        return {
            body: {
                getReader() {
                    return {
                        async cancel() {},
                        async read() {
                            return new Promise((resolve) => {
                                init.signal?.addEventListener(
                                    "abort",
                                    () => resolve({ done: true, value: undefined }),
                                    { once: true }
                                );
                            });
                        },
                    };
                },
            },
            ok: true,
        };
    };

    const transport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        fetchImpl: mockFetch,
    });

    let throwOnceOnConnected = true;
    const unsubscribe = transport.subscribeEvents(
        (envelope) => {
            receivedEnvelopes.push(envelope);
        },
        {
            onConnectionStateChange(nextState) {
                stateTransitions.push(nextState);
                if (nextState === "connected" && throwOnceOnConnected) {
                    throwOnceOnConnected = false;
                    throw new Error("Simulated UI connection badge error");
                }
            },
            // Large backoff delay after attempt 2 so only reconnectNow() can connect promptly.
            retryDelayMs: 60_000,
        }
    );

    assert.equal(typeof unsubscribe.reconnectNow, "function");

    await waitMs(25);
    assert.deepEqual(stateTransitions, ["connected"]);
    assert.equal(receivedEnvelopes.length, 1);

    // Calling reconnectNow() while already connected is a no-op.
    unsubscribe.reconnectNow();
    await waitMs(15);
    assert.equal(attempt, 1);

    // Drop the first stream -> transitions to "reconnecting" and waits on 60s timer.
    closeFirstStream();
    await waitMs(25);
    assert.deepEqual(stateTransitions, ["connected", "reconnecting"]);
    assert.equal(attempt, 1);

    // Force immediate retry via reconnectNow() -> attempt 2 throws -> stays "reconnecting" without duplicate event.
    unsubscribe.reconnectNow();
    await waitMs(25);
    assert.equal(attempt, 2);
    assert.deepEqual(stateTransitions, ["connected", "reconnecting"]);

    // Force immediate retry again -> attempt 3 succeeds immediately despite 60s backoff -> transitions to "connected"!
    unsubscribe.reconnectNow();
    await waitMs(25);
    assert.equal(attempt, 3);
    assert.deepEqual(stateTransitions, ["connected", "reconnecting", "connected"]);
    assert.equal(
        receivedEnvelopes.some((entry) => entry.event?.reason === "sse_reconnected"),
        true,
        "reconnecting stream must still deliver synthetic resync_required envelope"
    );

    // Disposing emits "disconnected" once and blocks subsequent reconnectNow() calls.
    unsubscribe();
    unsubscribe();
    unsubscribe.reconnectNow();
    await waitMs(15);
    assert.equal(attempt, 3);
    assert.deepEqual(stateTransitions, ["connected", "reconnecting", "connected", "disconnected"]);

    // Direct subscribeHttpCoreEvents non-function handler returns safe callable with reconnectNow().
    const noopDispose = subscribeHttpCoreEvents({
        baseUrl: "http://127.0.0.1:3847",
        fetchFunction: mockFetch,
        handler: /** @type {any} */ (null),
    });
    assert.equal(typeof noopDispose, "function");
    assert.equal(typeof noopDispose.reconnectNow, "function");
    noopDispose.reconnectNow();
    noopDispose();

    // Non-OK initial response transitions immediately to "reconnecting", and reconnectNow() recovers.
    let statusAttempt = 0;
    const statusTransitions = [];
    const statusUnsub = subscribeHttpCoreEvents({
        baseUrl: "http://127.0.0.1:3847",
        fetchFunction: async (_url, init) => {
            statusAttempt += 1;
            if (statusAttempt === 1) {
                return { body: null, ok: false, status: 503 };
            }
            return {
                body: {
                    getReader() {
                        return {
                            async cancel() {},
                            async read() {
                                return new Promise((resolve) => {
                                    init.signal?.addEventListener(
                                        "abort",
                                        () => resolve({ done: true, value: undefined }),
                                        { once: true }
                                    );
                                });
                            },
                        };
                    },
                },
                ok: true,
            };
        },
        handler() {},
        options: {
            onConnectionStateChange(nextState) {
                statusTransitions.push(nextState);
            },
            retryDelayMs: 60_000,
        },
    });
    await waitMs(20);
    assert.deepEqual(statusTransitions, ["reconnecting"]);
    statusUnsub.reconnectNow();
    await waitMs(20);
    assert.deepEqual(statusTransitions, ["reconnecting", "connected"]);
    statusUnsub();
    assert.deepEqual(statusTransitions, ["reconnecting", "connected", "disconnected"]);
});

test("regression: frontend/index.html i18n attributes include window header options and static English matches EN_MESSAGES verbatim", () => {
    const doc = createMockDocumentFromIndexHtml();
    const headerSelect = doc.getElementById("settings-window-header-mode-select");
    assert.ok(headerSelect);
    const options = headerSelect.querySelectorAll("option");
    const pinnedOption = options.find((opt) => opt.getAttribute("value") === "pinned");
    const autoOption = options.find((opt) => opt.getAttribute("value") === "auto");
    assert.equal(pinnedOption?.getAttribute("data-i18n"), "settings.appearance.windowHeadersPinned");
    assert.equal(autoOption?.getAttribute("data-i18n"), "settings.appearance.windowHeadersAuto");

    // Verify every static data-i18n* element in index.html matches translateUi("en", key) verbatim before translation runs.
    for (const element of doc.querySelectorAll("[data-i18n]")) {
        const key = element.getAttribute("data-i18n");
        assert.equal(
            element.textContent,
            translateUi("en", key),
            `static textContent mismatch for data-i18n="${key}"`
        );
    }
    for (const [dataAttr, htmlAttr] of [
        ["data-i18n-title", "title"],
        ["data-i18n-aria-label", "aria-label"],
        ["data-i18n-placeholder", "placeholder"],
    ]) {
        for (const element of doc.querySelectorAll(`[${dataAttr}]`)) {
            const key = element.getAttribute(dataAttr);
            assert.equal(
                element.getAttribute(htmlAttr),
                translateUi("en", key),
                `static ${htmlAttr} mismatch for ${dataAttr}="${key}"`
            );
        }
    }

    applyDocumentTranslations(doc, "de");
    assert.equal(pinnedOption?.textContent, "Angeheftet");
    assert.equal(autoOption?.textContent, "Automatisch (bei Mauskontakt)");
});

test("regression: shared/dom.js focus trap tabindex, hidden input & negative tabindex filtering, and nested contenteditable=false", () => {
    const doc = createMockDocument();

    // Non-focusable div (tabIndex === -1, no tabindex attribute) receives tabindex="-1"; naturally focusable (tabIndex === 0) is preserved.
    const nonFocusableDialog = doc.createElement("div");
    nonFocusableDialog.tabIndex = -1;
    doc.body.appendChild(nonFocusableDialog);
    const trapA = attachModalFocusTrap(doc, nonFocusableDialog);
    trapA.activate();
    assert.equal(nonFocusableDialog.tabIndex, -1);
    assert.equal(nonFocusableDialog.getAttribute("tabindex"), "-1");
    trapA.deactivate(false);

    const naturallyFocusableDialog = doc.createElement("div");
    naturallyFocusableDialog.tabIndex = 0;
    doc.body.appendChild(naturallyFocusableDialog);
    const trapB = attachModalFocusTrap(doc, naturallyFocusableDialog);
    trapB.activate();
    assert.equal(naturallyFocusableDialog.tabIndex, 0);
    assert.equal(naturallyFocusableDialog.getAttribute("tabindex"), null);
    trapB.deactivate(false);

    // collectFocusableElements skips <input type="hidden"> and negative tabindex values ("-1", "-2", " -1 ").
    const container = doc.createElement("div");
    const visibleInput = doc.createElement("input");
    visibleInput.setAttribute("type", "text");
    const hiddenInput = doc.createElement("input");
    hiddenInput.setAttribute("type", "hidden");
    const hiddenPropInput = doc.createElement("input");
    hiddenPropInput.type = "HIDDEN";
    const negativeTwoButton = doc.createElement("button");
    negativeTwoButton.setAttribute("tabindex", "-2");
    const spacedNegativeOneButton = doc.createElement("button");
    spacedNegativeOneButton.setAttribute("tabindex", " -1 ");
    const tabbableDiv = doc.createElement("div");
    tabbableDiv.setAttribute("tabindex", "0");
    container.append(
        visibleInput,
        hiddenInput,
        hiddenPropInput,
        negativeTwoButton,
        spacedNegativeOneButton,
        tabbableDiv
    );
    doc.body.appendChild(container);
    const focusable = collectFocusableElements(container);
    assert.deepEqual(focusable, [visibleInput, tabbableDiv]);

    // isEditableTarget stops at contenteditable=false and isContentEditable===false while allowing inputs inside.
    const editableHost = doc.createElement("div");
    editableHost.setAttribute("contenteditable", "true");
    editableHost.isContentEditable = true;
    const nonEditableSpan = doc.createElement("span");
    nonEditableSpan.setAttribute("contenteditable", "false");
    nonEditableSpan.isContentEditable = false;
    const innerButton = doc.createElement("button");
    innerButton.isContentEditable = false;
    const innerInput = doc.createElement("input");
    innerInput.isContentEditable = false;
    nonEditableSpan.append(innerButton, innerInput);
    editableHost.appendChild(nonEditableSpan);
    assert.equal(isEditableTarget(nonEditableSpan), false);
    assert.equal(isEditableTarget(innerButton), false);
    assert.equal(isEditableTarget(innerInput), true);
    assert.equal(
        isEditableTarget({
            composedPath: () => [innerButton, nonEditableSpan, editableHost],
            target: innerButton,
        }),
        false
    );
    assert.equal(
        isEditableTarget({
            composedPath: () => [innerInput, nonEditableSpan, editableHost],
            target: innerInput,
        }),
        true
    );
});

test("regression: startup error overlay traps focus, guards disposed state, and preserves retry button disabled state", async () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const disposers = [];
    const addListener = (target, eventName, handler, capture = false) => {
        target?.addEventListener(eventName, handler, capture);
        disposers.push(() => target?.removeEventListener(eventName, handler, capture));
    };
    const state = { disposed: false };
    let inertSyncs = 0;
    const notifications = [];
    const controller = createStartupErrorController({
        addListener,
        copyText: async () => true,
        documentObject: doc,
        elements,
        notify: (message, tone) => notifications.push({ message, tone }),
        state,
        syncAppShellInert: () => {
            inertSyncs += 1;
        },
    });

    const triggerButton = elements.ribbonSettingsButton;
    triggerButton.focus();

    let resolveRetry = null;
    const retryPromiseFactory = () =>
        new Promise((resolve) => {
            resolveRetry = resolve;
        });

    controller.show(new Error("Core offline"), retryPromiseFactory);
    assert.equal(elements.startupErrorScreen.hidden, false);
    assert.equal(doc.activeElement, elements.startupErrorRetryButton);

    // Tab wraps within startup error dialog.
    elements.startupErrorCopyButton.focus();
    const tabEvent = doc.dispatchEvent({ key: "Tab", type: "keydown" });
    assert.equal(tabEvent.defaultPrevented, true);
    assert.equal(doc.activeElement, elements.startupErrorRetryButton);

    // While retry is in flight, calling show() again must keep retry button disabled.
    elements.startupErrorRetryButton.click();
    assert.equal(elements.startupErrorRetryButton.disabled, true);
    controller.show(new Error("Still offline"), retryPromiseFactory);
    assert.equal(elements.startupErrorRetryButton.disabled, true);

    // Resolving retry hides screen and restores focus; finally must not disable retryButton while hidden.
    resolveRetry?.();
    await flushMicrotasks();
    assert.equal(elements.startupErrorScreen.hidden, true);
    assert.equal(elements.startupErrorRetryButton.disabled, false);
    assert.equal(doc.activeElement, triggerButton);

    // Disposed state blocks show().
    state.disposed = true;
    const notificationsBefore = notifications.length;
    controller.show(new Error("Ignored after dispose"), retryPromiseFactory);
    assert.equal(elements.startupErrorScreen.hidden, true);
    assert.equal(notifications.length, notificationsBefore);
    assert.ok(inertSyncs >= 2);

    for (const dispose of disposers) {
        dispose();
    }
});

test("Settings controller initializes window hover focus checkbox off by default and wires setWindowHoverFocus / onWindowHoverFocusChange", () => {
    const doc = createMockDocumentFromIndexHtml();
    const elements = queryShellElements(doc);
    const changes = [];
    const controller = createShellSettingsController({
        addListener(target, eventName, handler, capture = false) {
            target?.addEventListener?.(eventName, handler, capture);
        },
        documentObject: doc,
        elements,
        onNotify() {},
        async onPluginsChanged() {},
        onThemeChange() {},
        async onWindowFrameChange() {},
        onWindowHoverFocusChange(enabled) {
            changes.push(enabled);
        },
    });
    try {
        assert.ok(elements.settingsWindowHoverFocusCheckbox);
        assert.equal(elements.settingsWindowHoverFocusCheckbox.checked, false);

        controller.setWindowHoverFocus(true);
        assert.equal(elements.settingsWindowHoverFocusCheckbox.checked, true);

        elements.settingsWindowHoverFocusCheckbox.checked = false;
        elements.settingsWindowHoverFocusCheckbox.dispatchEvent({ type: "change" });
        assert.deepEqual(changes, [false]);
    } finally {
        controller.dispose();
    }
});

test("regression: HTTP SSE reconnectNow() aborts stalled fetch without stale finally clobbering new attempt or double-scheduling", async (t) => {
    const abortedSignals = [];
    let attempt = 0;
    const transitions = [];

    const unsubscribe = subscribeHttpCoreEvents({
        baseUrl: "http://127.0.0.1:3847",
        fetchFunction: (_url, init) => {
            attempt += 1;
            const currentAttempt = attempt;
            if (currentAttempt === 1) {
                // Attempt 1 stalls indefinitely before headers arrive (connectionState !== "connected").
                return new Promise((_resolve, reject) => {
                    init.signal?.addEventListener(
                        "abort",
                        () => {
                            abortedSignals.push(1);
                            // Reject asynchronously on a later tick so attempt 2 is already active when attempt 1's finally runs.
                            setTimeout(() => reject(new Error("aborted attempt 1")), 5);
                        },
                        { once: true }
                    );
                });
            }
            // Attempt 2 succeeds immediately and stays open until disposed.
            return Promise.resolve({
                body: {
                    getReader() {
                        return {
                            async cancel() {},
                            async read() {
                                return new Promise((resolve) => {
                                    init.signal?.addEventListener(
                                        "abort",
                                        () => {
                                            abortedSignals.push(currentAttempt);
                                            resolve({ done: true, value: undefined });
                                        },
                                        { once: true }
                                    );
                                });
                            },
                        };
                    },
                },
                ok: true,
            });
        },
        handler() {},
        options: {
            onConnectionStateChange(nextState) {
                transitions.push(nextState);
            },
            retryDelayMs: 5,
        },
    });
    t.after(() => unsubscribe());

    await flushMicrotasks();
    assert.equal(attempt, 1);

    // Call reconnectNow() while attempt 1 is still stalled -> must abort attempt 1 and immediately open attempt 2!
    unsubscribe.reconnectNow();
    await new Promise((resolve) => setTimeout(resolve, 35));

    assert.deepEqual(abortedSignals, [1], "reconnectNow() must abort stalled attempt 1");
    assert.equal(attempt, 2, "stale attempt 1 finally must NOT double-schedule attempt 3");
    assert.deepEqual(transitions, ["connected"], "new attempt 2 must stay connected without stale finally clobber");

    // Dispose must cleanly abort attempt 2 (proving stale attempt 1 did not clear state.abortController).
    unsubscribe();
    assert.deepEqual(abortedSignals, [1, 2], "dispose() must still hold and abort attempt 2's controller");
    assert.deepEqual(transitions, ["connected", "disconnected"]);
});
