// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Settings modal DOM resolution, event listener wiring, option normalization, and control
 * synchronization helpers extracted from `settings.js`.
 */

import { bindSettingsNavKeyboard } from "./settings_nav.js";
import {
    bindSwitchElement,
    enhanceSwitchElement,
    syncSwitchDisabled,
} from "./switch_helpers.js";

/**
 * Applies external-plugin and global-WASM policy changes to state and returns true when mutated.
 * @param {Record<string, any>} state Settings controller state.
 * @param {{ allowExternalPlugins?: boolean, globalWasmEnabled?: boolean } | null | undefined} policy Policy snapshot.
 * @returns {boolean}
 */
export function applyPluginPolicyUpdate(state, policy) {
    let changed = false;
    if (
        typeof policy?.allowExternalPlugins === "boolean" &&
        policy.allowExternalPlugins !== state.allowExternalPlugins
    ) {
        state.allowExternalPlugins = policy.allowExternalPlugins;
        changed = true;
    }
    if (
        typeof policy?.globalWasmEnabled === "boolean" &&
        policy.globalWasmEnabled !== state.globalWasmEnabled
    ) {
        state.globalWasmEnabled = policy.globalWasmEnabled;
        changed = true;
    }
    return changed;
}

/**
 * Updates desktop window frame visibility and selector state from the active `WindowState`.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 * @param {WindowState | null | undefined} windowState Current window chrome state.
 */
export function applyWindowStateControls(elements, state, windowState) {
    state.windowAvailable = Boolean(windowState?.available);
    if (elements.settingsWindowFrameRow) {
        elements.settingsWindowFrameRow.hidden = !state.windowAvailable;
    }
    if (elements.settingsWindowFrameSelect && windowState?.frameMode) {
        elements.settingsWindowFrameSelect.value =
            windowState.frameMode === "native" ? "native" : "custom";
    }
}

/**
 * Compares two normalized external plugin load-error lists for value equality.
 * @param {ReadonlyArray<ExternalPluginLoadError>} left Existing errors.
 * @param {ReadonlyArray<ExternalPluginLoadError>} right Incoming errors.
 * @returns {boolean}
 */
export function areExternalPluginErrorsEqual(left, right) {
    if (left.length !== right.length) {
        return false;
    }
    for (let i = 0; i < left.length; i += 1) {
        const current = left[i];
        const next = right[i];
        if (
            current.candidateName !== next.candidateName ||
            current.errorCode !== next.errorCode ||
            current.pluginId !== next.pluginId ||
            current.reason !== next.reason ||
            current.version !== next.version
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Registers Settings modal navigation, ARIA tablist keys, appearance, workspace-state, server,
 * warning modal, and Escape listeners.
 * @param {Record<string, any>} context Bound settings listener dependencies.
 */
export function bindSettingsModalListeners(context) {
    const {
        bindListener,
        closeSettings,
        documentObject,
        elements,
        isOverlayModalOpen,
        onContextMenuModeChange,
        onRadialMarkingModeChange,
        onRadialMenuTriggerChange,
        onRebuildIndex,
        onReducedMotionChange,
        onResetWorkspaceState,
        onRestoreWorkspaceStateChange,
        onThemeChange,
        onWindowFrameChange,
        onWindowHeaderModeChange,
        onWindowHoverFocusChange,
        openSettings,
        pluginsActions,
        serverPane,
        setActiveSettingsTab,
        state,
    } = context;

    bindListener(elements.ribbonSettingsButton, "click", () => openSettings(state.activeTab));
    bindListener(elements.settingsCloseButton, "click", closeSettings);
    bindListener(elements.settingsModal, "click", (event) => {
        if (event.target === elements.settingsModal) {
            closeSettings();
        }
    });
    bindSettingsNavKeyboard(bindListener, elements, documentObject, setActiveSettingsTab);
    bindListener(elements.settingsTabAppearance, "click", () => setActiveSettingsTab("appearance"));
    bindListener(elements.settingsTabVaultStorage, "click", () =>
        setActiveSettingsTab("vault_storage")
    );
    bindListener(elements.settingsTabFileHandling, "click", () =>
        setActiveSettingsTab("file_handling")
    );
    bindListener(elements.settingsTabContextMenu, "click", () =>
        setActiveSettingsTab("context_menu")
    );
    bindListener(elements.settingsTabActions, "click", () => setActiveSettingsTab("actions"));
    bindListener(elements.settingsTabServer, "click", () => setActiveSettingsTab("server"));
    bindListener(elements.settingsTabPlugins, "click", () => setActiveSettingsTab("plugins"));
    bindListener(elements.settingsThemeSelect, "change", () => {
        onThemeChange(normalizeThemeOption(elements.settingsThemeSelect?.value));
    });
    bindListener(elements.settingsReducedMotionSelect, "change", () => {
        void onReducedMotionChange?.(
            normalizeReducedMotionOption(elements.settingsReducedMotionSelect?.value)
        );
    });
    bindListener(elements.settingsWindowFrameSelect, "change", () => {
        void onWindowFrameChange(
            elements.settingsWindowFrameSelect.value === "native" ? "native" : "custom"
        );
    });
    bindListener(elements.settingsWindowHeaderModeSelect, "change", () => {
        const nextMode =
            elements.settingsWindowHeaderModeSelect?.value === "auto" ? "auto" : "pinned";
        void onWindowHeaderModeChange?.(nextMode);
    });
    bindListener(elements.settingsContextMenuModeSelect, "change", () => {
        const raw = elements.settingsContextMenuModeSelect?.value;
        const nextMode =
            raw === "radial_default" || raw === "radial_trigger" ? raw : "classic";
        if (elements.settingsRadialMenuTriggerRow) {
            elements.settingsRadialMenuTriggerRow.hidden = nextMode !== "radial_trigger";
        }
        if (elements.settingsRadialMarkingModeRow) {
            elements.settingsRadialMarkingModeRow.hidden = nextMode === "classic";
        }
        void onContextMenuModeChange?.(nextMode);
    });
    bindListener(elements.settingsRadialMenuTriggerSelect, "change", () => {
        const nextTrigger = String(
            elements.settingsRadialMenuTriggerSelect?.value ?? "ctrl+right-click"
        );
        void onRadialMenuTriggerChange?.(nextTrigger);
    });
    bindSwitchElement(
        elements.settingsRadialMarkingModeCheckbox,
        (nextEnabled) => {
            void onRadialMarkingModeChange?.(nextEnabled);
        },
        bindListener
    );
    bindSwitchElement(
        elements.settingsWindowHoverFocusCheckbox,
        (nextEnabled) => {
            void onWindowHoverFocusChange?.(nextEnabled);
        },
        bindListener
    );
    bindSwitchElement(
        elements.settingsRestoreWorkspaceStateCheckbox,
        (nextEnabled) => {
            void onRestoreWorkspaceStateChange?.(nextEnabled);
        },
        bindListener
    );
    bindListener(elements.settingsResetWorkspaceStateButton, "click", () => {
        void onResetWorkspaceState?.();
    });
    bindListener(elements.settingsRebuildIndexButton, "click", () => {
        if (!state.hasActiveVault || typeof onRebuildIndex !== "function") {
            return;
        }
        const button = elements.settingsRebuildIndexButton;
        if (button) {
            button.disabled = true;
        }
        void Promise.resolve(onRebuildIndex()).finally(() => {
            if (!state.disposed && button) {
                button.disabled = !state.hasActiveVault;
            }
        });
    });
    bindListener(elements.serverToggleButton, "click", () => {
        void serverPane.handleToggleEmbeddedServer();
    });
    bindSwitchElement(
        elements.serverAutoStartCheckbox,
        (nextEnabled) => {
            void serverPane.handleToggleServerAutoStart(nextEnabled);
        },
        bindListener
    );
    bindSwitchElement(
        elements.serverRemoteVaultSwitchCheckbox,
        (nextEnabled) => {
            void serverPane.handleToggleRemoteVaultSwitch(nextEnabled);
        },
        bindListener
    );
    bindListener(elements.serverBindForm, "submit", (event) => {
        event.preventDefault();
        void serverPane.handleSaveServerBindAddress();
    });
    bindListener(elements.externalPluginsWarningCancel, "click", () => {
        pluginsActions.closeExternalPluginsWarning(true);
    });
    bindListener(elements.externalPluginsWarningConfirm, "click", () => {
        pluginsActions.closeExternalPluginsWarning(true);
        void pluginsActions.handleToggleAllowExternalPlugins(true);
    });
    bindListener(elements.externalPluginsWarningModal, "click", (event) => {
        if (event.target === elements.externalPluginsWarningModal) {
            pluginsActions.closeExternalPluginsWarning(true);
        }
    });
    bindListener(documentObject, "keydown", (event) => {
        if (event.defaultPrevented || event.key !== "Escape") {
            return;
        }
        if (typeof isOverlayModalOpen === "function" && isOverlayModalOpen()) {
            return;
        }
        if (elements.externalPluginsWarningModal && !elements.externalPluginsWarningModal.hidden) {
            event.preventDefault();
            event.stopImmediatePropagation?.();
            pluginsActions.closeExternalPluginsWarning(true);
            return;
        }
        if (elements.settingsModal && !elements.settingsModal.hidden) {
            event.preventDefault();
            event.stopImmediatePropagation?.();
            closeSettings();
        }
    });
}

/**
 * Formats an unknown error into a concise Sentence-case string.
 * @param {unknown} error Caught error value.
 * @returns {string}
 */
export function formatSettingsError(error) {
    return error instanceof Error && error.message.length > 0 ? error.message : "Operation failed.";
}

/**
 * Normalizes a reduced-motion preference onto `"system" | "reduce" | "no-preference"`.
 * @param {unknown} mode Candidate preference string.
 * @returns {"no-preference" | "reduce" | "system"}
 */
export function normalizeReducedMotionOption(mode) {
    return mode === "reduce" || mode === "no-preference" ? mode : "system";
}

/**
 * Normalizes a theme preference onto `"dark" | "light" | "system"`.
 * @param {unknown} theme Candidate theme string.
 * @returns {"dark" | "light" | "system"}
 */
export function normalizeThemeOption(theme) {
    return theme === "light" || theme === "system" ? theme : "dark";
}

/**
 * Resolves additive Settings DOM references from `elements` with fallback to `documentObject`
 * when a shell modal document is mounted (respecting explicit caller overrides such as `null`).
 * @param {Record<string, any>} elements Caller-supplied shell DOM element map.
 * @param {Document | null | undefined} documentObject DOM document root.
 * @returns {Record<string, any>}
 */
export function resolveSettingsElements(elements, documentObject) {
    const canQueryDocument =
        typeof documentObject?.getElementById === "function" &&
        Boolean(
            elements.settingsModal ||
                elements.settingsCoreNavList ||
                elements.settingsPaneAppearance
        );
    const resolveOptional = (key, elementId) => {
        if (Object.hasOwn(elements, key)) {
            return elements[key];
        }
        return canQueryDocument ? (documentObject.getElementById(elementId) ?? null) : null;
    };

    return {
        ...elements,
        actionsOverviewContainer: resolveOptional(
            "actionsOverviewContainer",
            "actions-overview-container"
        ),
        settingsCorePluginsNavList: resolveOptional(
            "settingsCorePluginsNavList",
            "settings-core-plugins-nav-list"
        ),
        settingsCorePluginsNavSection: resolveOptional(
            "settingsCorePluginsNavSection",
            "settings-core-plugins-nav-section"
        ),
        settingsPaneActions: resolveOptional("settingsPaneActions", "settings-pane-actions"),
        settingsPaneVaultStorage: resolveOptional(
            "settingsPaneVaultStorage",
            "settings-pane-vault-storage"
        ),
        settingsTabActions: resolveOptional("settingsTabActions", "settings-tab-actions"),
        settingsTabVaultStorage: resolveOptional(
            "settingsTabVaultStorage",
            "settings-tab-vault-storage"
        ),
        vaultStorageSettingsContainer: resolveOptional(
            "vaultStorageSettingsContainer",
            "vault-storage-settings-container"
        ),
    };
}

/**
 * Synchronizes the Restore/Reset workspace state and Rebuild index controls with active-vault availability.
 * @param {Record<string, any>} elements Queried shell DOM elements.
 * @param {Record<string, any>} state Settings controller state.
 */
export function syncRestoreWorkspaceStateControls(elements, state) {
    if (elements.settingsRestoreWorkspaceStateCheckbox) {
        enhanceSwitchElement(elements.settingsRestoreWorkspaceStateCheckbox);
        elements.settingsRestoreWorkspaceStateCheckbox.checked = Boolean(
            state.restoreWorkspaceState
        );
        syncSwitchDisabled(elements.settingsRestoreWorkspaceStateCheckbox, !state.hasActiveVault);
    }
    if (elements.settingsResetWorkspaceStateButton) {
        elements.settingsResetWorkspaceStateButton.disabled = !state.hasActiveVault;
    }
    if (elements.settingsRebuildIndexButton) {
        elements.settingsRebuildIndexButton.disabled = !state.hasActiveVault;
    }
}
