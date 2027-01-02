// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Zero-dependency internationalization catalog and safe DOM translation helpers for the
 * Stratomicon Tile App Shell (`en`, `en-GB`, `de`).
 */

const DEFAULT_LANGUAGE_CODE = "en";
const DE_MESSAGES = new Map([
    ["notify.balancedSplits", "Alle Teilungsverhältnisse auf 50/50 ausgeglichen."],
    ["notify.languageSaved", "Oberflächensprache auf {language} umgestellt."],
    ["notify.movedWindowToWorkspace", "Fenster in Arbeitsbereich {workspace} verschoben."],
    [
        "notify.noVaultSelected",
        "Kein Vault ausgewählt. Neuen Vault erstellen oder vorhandenen Ordner öffnen.",
    ],
    ["notify.operationFailed", "Vorgang fehlgeschlagen."],
    ["notify.pluginsReloaded", "{count} Plugin(s) neu geladen."],
    ["notify.undidLayoutChange", "Letzte Layout-Änderung rückgängig gemacht."],
    ["notify.windowClosed", '"{title}" geschlossen.'],
    ["notify.windowRestored", "Geschlossenes Fenster wiederhergestellt."],
    [
        "notify.workspaceCapacityReached",
        "Fensterkapazität oder Teilungstiefe des Arbeitsbereichs erreicht.",
    ],
    ["palette.placeholder", "Befehl eingeben oder suchen..."],
    ["ribbon.aria", "Anwendungsleiste"],
    ["ribbon.settings", "Einstellungen"],
    ["ribbon.switcherTitle", "Schnellumschalter"],
    ["settings.appearance.behavior", "Verhalten"],
    ["settings.appearance.colorTheme", "Farbschema"],
    [
        "settings.appearance.colorThemeDesc",
        "Zwischen dunklem, hellem oder System-Farbschema wechseln.",
    ],
    ["settings.appearance.enabled", "Aktiviert"],
    ["settings.appearance.motionNoPreference", "Vollständig"],
    ["settings.appearance.motionReduce", "Reduzieren"],
    ["settings.appearance.motionSystem", "System"],
    ["settings.appearance.rebuildIndex", "SQLite-Index neu aufbauen"],
    ["settings.appearance.rebuildIndexAction", "Index neu aufbauen"],
    [
        "settings.appearance.rebuildIndexDesc",
        "Den lokalen SQLite-Cache vollständig aus allen .nom-Dateien des aktiven Vaults neu erstellen.",
    ],
    ["settings.appearance.reducedMotion", "Bewegung reduzieren"],
    [
        "settings.appearance.reducedMotionDesc",
        "Übergänge und Animationen in der Oberfläche minimieren.",
    ],
    ["settings.appearance.resetWorkspaceState", "Gespeicherten Arbeitsbereich zurücksetzen"],
    ["settings.appearance.resetWorkspaceStateAction", "Zustand zurücksetzen"],
    [
        "settings.appearance.resetWorkspaceStateDesc",
        "Gespeicherte Arbeitsbereiche, Kachellayouts und Plugin-Zustände für den aktiven Vault löschen, ohne Vault-Dateien zu ändern.",
    ],
    ["settings.appearance.restoreWorkspaceState", "Arbeitsbereichszustand wiederherstellen"],
    [
        "settings.appearance.restoreWorkspaceStateDesc",
        "Arbeitsbereiche, gekachelte Fenster, Schubladen und Plugin-Zustände beim Start wiederherstellen. Deaktivieren löscht den gespeicherten Zustand für diesen Vault.",
    ],
    ["settings.appearance.themeDark", "Dunkel"],
    ["settings.appearance.themeLight", "Hell"],
    ["settings.appearance.themeSystem", "System"],
    ["settings.appearance.windowFrame", "Desktop-Fensterrahmen"],
    ["settings.appearance.windowFrameCustom", "Eigene Titelleiste"],
    [
        "settings.appearance.windowFrameDesc",
        "Eigene rahmenlose Kopfleiste mit integrierten Steuerelementen oder nativen Systemrahmen verwenden (in Geräteeinstellungen gespeichert).",
    ],
    ["settings.appearance.windowFrameNative", "Nativer Systemrahmen"],
    ["settings.appearance.windowHeaders", "Fensterkopfzeilen"],
    ["settings.appearance.windowHeadersAuto", "Automatisch (bei Mauskontakt)"],
    [
        "settings.appearance.windowHeadersDesc",
        "Angeheftet zeigt Desktop-Kachelkopfzeilen immer an; Automatisch blendet sie aus, bis der obere Rand berührt wird (Touch-Geräte behalten eine feste Leiste).",
    ],
    ["settings.appearance.windowHeadersPinned", "Angeheftet"],
    ["settings.appearance.windowHoverFocus", "Fenster bei Mauskontakt fokussieren"],
    [
        "settings.appearance.windowHoverFocusDesc",
        "Gekachelte Fenster auf dem Desktop automatisch fokussieren, wenn der Mauszeiger darüber bewegt wird (im Vollbildmodus und auf Touch-Geräten deaktiviert).",
    ],
    ["settings.appearance.contextMenuClassic", "Klassische Liste"],
    ["settings.appearance.contextMenuMode", "Kontextmenü-Stil"],
    [
        "settings.appearance.contextMenuModeDesc",
        "Klassische Liste verwenden, Rechtsklick durch das Radialmenü ersetzen (Umschalt+Rechtsklick öffnet klassisch) oder ein eigenes Radialmenü über einen Auslöser aktivieren.",
    ],
    ["settings.appearance.contextMenuRadialDefault", "Radialmenü (Rechtsklick ersetzen)"],
    ["settings.appearance.contextMenuRadialTrigger", "Klassisch + Radialmenü-Auslöser"],
    ["settings.appearance.radialMarkingMode", "Radialer Gestenmodus"],
    [
        "settings.appearance.radialMarkingModeDesc",
        "Gedrückt halten und in einer Bewegung durch Segmente und Untermenüs ziehen; kurze Klicks bleiben im Klickmodus.",
    ],
    ["settings.appearance.radialMenuTrigger", "Radialmenü-Auslöser"],
    [
        "settings.appearance.radialMenuTriggerDesc",
        "Eingabekombination für das eigene Radialmenü, während normaler Rechtsklick klassisch bleibt.",
    ],
    ["settings.appearance.triggerAltRightClick", "Alt + Rechtsklick"],
    ["settings.appearance.triggerAltSpace", "Alt + Leertaste"],
    ["settings.appearance.triggerCtrlRightClick", "Strg + Rechtsklick"],
    ["settings.appearance.triggerCtrlSpace", "Strg + Leertaste"],
    ["settings.appearance.triggerMiddleClick", "Mittelklick"],
    ["settings.appearance.triggerShiftRightClick", "Umschalt + Rechtsklick"],
    ["settings.categoriesAria", "Einstellungskategorien"],
    ["settings.close", "Schließen"],
    ["settings.nav.core_plugins", "Kern-Plugins"],
    ["settings.nav.general", "Allgemein"],
    ["settings.pluginOptions", "Plugin-Optionen"],
    ["settings.plugins.allowExternalTitle", "Externe Plugins erlauben"],
    ["settings.plugins.allowWasmTitle", "WASM-Ausführung erlauben"],
    ["settings.plugins.reload", "Plugins neu laden"],
    ["settings.plugins.searchAria", "Plugins durchsuchen"],
    ["settings.plugins.searchPlaceholder", "Plugins durchsuchen..."],
    ["settings.plugins.warningCancel", "Abbrechen"],
    ["settings.plugins.warningConfirm", "Externe Plugins erlauben"],
    ["settings.plugins.warningTitle", "Externe Plugins erlauben?"],
    ["settings.scope.device", "Dieses Gerät"],
    ["settings.scope.vaultLocal", "Dieser Vault (lokal)"],
    ["settings.scope.vaultShared", "Mit Vault synchronisiert"],
    ["settings.server.allowRemoteVaultSwitch", "Vault-Wechsel über HTTP und MCP erlauben"],
    ["settings.server.autoStart", "Beim Start automatisch ausführen"],
    ["settings.server.bindAddressAria", "Server-Bind-Adresse"],
    ["settings.server.running", "Aktiv"],
    ["settings.server.saveBind", "Bind speichern"],
    ["settings.server.start", "Server starten"],
    ["settings.server.stop", "Server stoppen"],
    ["settings.server.stopped", "Gestoppt"],
    ["settings.server.title", "Lokaler API- und MCP-Server"],
    [
        "settings.server.unavailableNote",
        "Steuerungen für den lokalen API- und MCP-Server sind nur auf Windows- und Linux-Desktop verfügbar.",
    ],
    ["settings.tab.actions", "Aktionen"],
    ["settings.tab.appearance", "Erscheinungsbild"],
    ["settings.tab.contextMenu", "Kontextmenü"],
    ["settings.tab.fileHandling", "Dateien & Links"],
    ["settings.tab.file_handling", "Dateien & Links"],
    ["settings.tab.plugins", "Plugins"],
    ["settings.tab.server", "Lokaler Server"],
    ["settings.tab.vault_storage", "Vault & Speicher"],
    ["settings.title", "Einstellungen"],
    ["shortcuts.closeAria", "Tastenkürzel schließen"],
    ["shortcuts.section.shell", "Fenster-Shell und Aktionen"],
    ["shortcuts.section.tiling", "Fensterkachelung"],
    ["shortcuts.section.workspaces", "Arbeitsbereiche und Navigation"],
    ["shortcuts.title", "Tastenkürzel"],
    ["stage.aria", "Arbeitsbereichs-Kachelfläche"],
    ["startup.connectionLost", "Verbindung zum Stratomicon-Kern verloren. Neuverbindung..."],
    ["startup.connectionRestored", "Verbindung zum Stratomicon-Kern wiederhergestellt."],
    ["startup.loadingAria", "Stratomicon wird geladen"],
    ["startup.openVaultManagerAction", "Vault-Verwaltung öffnen"],
    ["startup.reconnecting", "Verbindung zum Stratomicon-Kern wird wiederhergestellt..."],
    [
        "startup.recoveryDesc",
        "Die lokale Laufzeit hat beim Start nicht geantwortet. Verbindung erneut versuchen oder Serververfügbarkeit prüfen.",
    ],
    ["startup.recoveryTitle", "Verbindung zum Stratomicon-Kern fehlgeschlagen"],
    ["startup.retryAction", "Verbindung wiederholen"],
    ["switcher.aria", "Schnellumschalter"],
    ["switcher.closeAria", "Schnellumschalter schließen"],
    ["switcher.emptyMatch", "Keine passenden Fenster oder Plugins."],
    [
        "switcher.emptyWorkspace",
        "Keine geöffneten Fenster in diesem Arbeitsbereich. Zu Plugin starten wechseln oder ein Symbol in der Leiste anklicken.",
    ],
    ["switcher.filterAria", "Fenster und Plugins filtern"],
    [
        "switcher.footerHint",
        "Enter fokussieren/starten | Entf Fenster schließen | Tab Bereich wechseln | Esc schließen",
    ],
    ["switcher.placeholder", "Geöffnetes Fenster wechseln oder Plugin starten..."],
    ["switcher.scopeAll", "Alle Arbeitsbereiche"],
    ["switcher.scopeLaunch", "Plugin starten"],
    ["switcher.scopeWorkspace", "Aktueller Arbeitsbereich"],
    ["topbar.addWorkspaceAria", "Arbeitsbereich hinzufügen"],
    ["topbar.addWorkspaceTitle", "Arbeitsbereich hinzufügen (bis zu 9)"],
    ["topbar.aria", "Kopfleiste"],
    ["topbar.balanceAria", "Teilungsverhältnisse ausgleichen"],
    ["topbar.balanceTitle", "Teilungsverhältnisse ausgleichen (Alt+B)"],
    ["topbar.close", "Schließen"],
    ["topbar.closeWindow", "Fenster schließen"],
    ["topbar.fastSwitcherTitle", "Schnellumschalter öffnen (Alt+P)"],
    [
        "topbar.headerModeAria",
        "Angeheftete / automatische Fensterkopfzeilen umschalten",
    ],
    [
        "topbar.headerModeTitle",
        "Angeheftete / automatische Fensterkopfzeilen umschalten (Alt+H)",
    ],
    ["topbar.layoutControlsAria", "Arbeitsbereichs-Layout"],
    ["topbar.maximize", "Maximieren"],
    ["topbar.maximizeWindow", "Fenster maximieren"],
    ["topbar.minimize", "Minimieren"],
    ["topbar.minimizeWindow", "Fenster minimieren"],
    ["topbar.modeToggleAria", "Kachel- / Vollbildmodus umschalten"],
    ["topbar.modeToggleTitle", "Kachel- / Vollbildmodus umschalten (Alt+M)"],
    ["topbar.restore", "Wiederherstellen"],
    ["topbar.restoreWindow", "Fenster wiederherstellen"],
    ["topbar.shortcutsAria", "Tastenkürzel"],
    ["topbar.shortcutsTitle", "Tastenkürzel (?)"],
    ["topbar.themeAria", "Farbschema umschalten"],
    ["topbar.themeTitle", "Dunkles / helles Farbschema umschalten"],
    ["topbar.utilitiesAria", "Shell-Werkzeuge"],
    ["topbar.windowControlsAria", "Fenstersteuerung"],
    ["topbar.workspacesAria", "Arbeitsbereiche"],
    ["vault.back", "Zurück"],
    ["vault.browse", "Durchsuchen"],
    ["vault.createAction", "Erstellen"],
    ["vault.createDesc", "Einen neuen Stratomicon-Vault in einem Ordner erstellen."],
    ["vault.createTitle", "Neuen Vault erstellen"],
    ["vault.knownVaultsAria", "Bekannte Vaults"],
    ["vault.languageAria", "Sprache"],
    ["vault.languageHelp", "Oberflächensprache für Stratomicon auswählen."],
    ["vault.manageAria", "Vaults verwalten"],
    ["vault.manageVaults", "Vaults verwalten..."],
    ["vault.move", "Verschieben"],
    ["vault.openAction", "Öffnen"],
    ["vault.openFolderDesc", "Einen vorhandenen Vault-Ordner auswählen."],
    ["vault.openFolderTitle", "Ordner als Vault öffnen"],
    ["vault.rename", "Umbenennen"],
    ["vault.switchVault", "Vault wechseln"],
    ["vault.switchVaultCurrent", "Vault wechseln (Aktiv: {name})"],
    ["vault.version", "Version {version}"],
]);
const EN_GB_MESSAGES = new Map([
    ["settings.appearance.behavior", "Behaviour"],
    ["settings.appearance.colorTheme", "Colour theme"],
    ["settings.appearance.reducedMotionDesc", "Minimise interface transitions and animations."],
    ["topbar.maximize", "Maximise"],
    ["topbar.maximizeWindow", "Maximise window"],
    ["topbar.minimize", "Minimise"],
    ["topbar.minimizeWindow", "Minimise window"],
    ["topbar.themeAria", "Toggle colour theme"],
]);
const EN_MESSAGES = new Map([
    ["notify.balancedSplits", "Balanced all split ratios to 50/50."],
    ["notify.languageSaved", "Interface language updated to {language}."],
    ["notify.movedWindowToWorkspace", "Moved window to workspace {workspace}."],
    ["notify.noVaultSelected", "No vault selected. Create a new vault or open an existing folder."],
    ["notify.operationFailed", "Operation failed."],
    ["notify.pluginsReloaded", "Reloaded {count} plugin(s)."],
    ["notify.undidLayoutChange", "Undid last tiling change."],
    ["notify.windowClosed", 'Closed "{title}".'],
    ["notify.windowRestored", "Restored closed window."],
    ["notify.workspaceCapacityReached", "Workspace window capacity or split depth limit reached."],
    ["palette.placeholder", "Type a command or search..."],
    ["ribbon.aria", "Application ribbon"],
    ["ribbon.settings", "Settings"],
    ["ribbon.switcherTitle", "Fast window switcher"],
    ["settings.appearance.behavior", "Behavior"],
    ["settings.appearance.colorTheme", "Color theme"],
    ["settings.appearance.colorThemeDesc", "Switch between dark, light, and system shell themes."],
    ["settings.appearance.enabled", "Enabled"],
    ["settings.appearance.motionNoPreference", "Full motion"],
    ["settings.appearance.motionReduce", "Reduce"],
    ["settings.appearance.motionSystem", "System"],
    ["settings.appearance.rebuildIndex", "Rebuild SQLite index"],
    ["settings.appearance.rebuildIndexAction", "Rebuild index"],
    [
        "settings.appearance.rebuildIndexDesc",
        "Rebuild the disposable local SQLite cache from all .nom files in the active vault.",
    ],
    ["settings.appearance.reducedMotion", "Reduced motion"],
    ["settings.appearance.reducedMotionDesc", "Minimize interface transitions and animations."],
    ["settings.appearance.resetWorkspaceState", "Reset saved workspace state"],
    ["settings.appearance.resetWorkspaceStateAction", "Reset saved state"],
    [
        "settings.appearance.resetWorkspaceStateDesc",
        "Delete saved workspaces, tiled layouts, and plugin UI state for the active vault without changing vault files.",
    ],
    ["settings.appearance.restoreWorkspaceState", "Restore workspace state"],
    [
        "settings.appearance.restoreWorkspaceStateDesc",
        "Reopen workspaces, tiled windows, per-window drawers, and plugin state for the active vault on launch. Disabling clears saved state for this vault.",
    ],
    ["settings.appearance.themeDark", "Dark"],
    ["settings.appearance.themeLight", "Light"],
    ["settings.appearance.themeSystem", "System"],
    ["settings.appearance.windowFrame", "Desktop window frame"],
    ["settings.appearance.windowFrameCustom", "Custom titlebar"],
    [
        "settings.appearance.windowFrameDesc",
        "Use custom frameless top bar with integrated controls or native OS frame (saved in device settings).",
    ],
    ["settings.appearance.windowFrameNative", "Native OS frame"],
    ["settings.appearance.windowHeaders", "Window headers"],
    ["settings.appearance.windowHeadersAuto", "Auto (hover-reveal)"],
    [
        "settings.appearance.windowHeadersDesc",
        "Pinned keeps desktop tile headers always visible; Auto hides them until hovered near the top edge (touch devices keep a persistent bar).",
    ],
    ["settings.appearance.windowHeadersPinned", "Pinned"],
    ["settings.appearance.windowHoverFocus", "Focus window on hover"],
    [
        "settings.appearance.windowHoverFocusDesc",
        "Automatically focus tiled windows when moving the mouse pointer over them on desktop (ignored in maximum mode and on touch devices).",
    ],
    ["settings.appearance.contextMenuClassic", "Classic list"],
    ["settings.appearance.contextMenuMode", "Context menu style"],
    [
        "settings.appearance.contextMenuModeDesc",
        "Use the classic list menu, replace right-click with the radial pie menu (Shift + Right-click opens classic), or activate a custom radial menu via a dedicated trigger.",
    ],
    ["settings.appearance.contextMenuRadialDefault", "Radial pie (replace right-click)"],
    ["settings.appearance.contextMenuRadialTrigger", "Classic + custom radial trigger"],
    ["settings.appearance.radialMarkingMode", "Radial marking mode"],
    [
        "settings.appearance.radialMarkingModeDesc",
        "Hold and drag through wedges and nested submenus in a single gesture stroke; quick clicks stay in point-and-click mode.",
    ],
    ["settings.appearance.radialMenuTrigger", "Radial menu trigger"],
    [
        "settings.appearance.radialMenuTriggerDesc",
        "Input shortcut that opens the custom radial pie menu while normal right-click stays classic.",
    ],
    ["settings.appearance.triggerAltRightClick", "Alt + Right-click"],
    ["settings.appearance.triggerAltSpace", "Alt + Space"],
    ["settings.appearance.triggerCtrlRightClick", "Ctrl + Right-click"],
    ["settings.appearance.triggerCtrlSpace", "Ctrl + Space"],
    ["settings.appearance.triggerMiddleClick", "Middle-click"],
    ["settings.appearance.triggerShiftRightClick", "Shift + Right-click"],
    ["settings.categoriesAria", "Settings categories"],
    ["settings.close", "Close"],
    ["settings.nav.core_plugins", "Core plugins"],
    ["settings.nav.general", "General"],
    ["settings.pluginOptions", "Plugin options"],
    ["settings.plugins.allowExternalTitle", "Allow external plugins"],
    ["settings.plugins.allowWasmTitle", "Allow WASM execution"],
    ["settings.plugins.reload", "Reload plugins"],
    ["settings.plugins.searchAria", "Search plugins"],
    ["settings.plugins.searchPlaceholder", "Search plugins..."],
    ["settings.plugins.warningCancel", "Cancel"],
    ["settings.plugins.warningConfirm", "Allow external plugins"],
    ["settings.plugins.warningTitle", "Allow external plugins?"],
    ["settings.scope.device", "This device"],
    ["settings.scope.vaultLocal", "This vault (local)"],
    ["settings.scope.vaultShared", "Synced with vault"],
    ["settings.server.allowRemoteVaultSwitch", "Allow remote vault switching via HTTP and MCP"],
    ["settings.server.autoStart", "Start automatically on launch"],
    ["settings.server.bindAddressAria", "Server bind address"],
    ["settings.server.running", "Running"],
    ["settings.server.saveBind", "Save bind"],
    ["settings.server.start", "Start server"],
    ["settings.server.stop", "Stop server"],
    ["settings.server.stopped", "Stopped"],
    ["settings.server.title", "Local API and MCP server"],
    [
        "settings.server.unavailableNote",
        "Local API and MCP server controls are only available on Windows and Linux desktop.",
    ],
    ["settings.tab.actions", "Actions"],
    ["settings.tab.appearance", "Appearance"],
    ["settings.tab.contextMenu", "Context menu"],
    ["settings.tab.fileHandling", "Files & links"],
    ["settings.tab.file_handling", "Files & links"],
    ["settings.tab.plugins", "Plugins"],
    ["settings.tab.server", "Local server"],
    ["settings.tab.vault_storage", "Vault & storage"],
    ["settings.title", "Settings"],
    ["shortcuts.closeAria", "Close shortcuts"],
    ["shortcuts.section.shell", "Window shell and actions"],
    ["shortcuts.section.tiling", "Window tiling"],
    ["shortcuts.section.workspaces", "Workspaces and navigation"],
    ["shortcuts.title", "Keyboard shortcuts"],
    ["stage.aria", "Workspace tiling stage"],
    ["startup.connectionLost", "Connection to Stratomicon core lost. Reconnecting..."],
    ["startup.connectionRestored", "Connection to Stratomicon core restored."],
    ["startup.loadingAria", "Loading Stratomicon"],
    ["startup.openVaultManagerAction", "Open vault manager"],
    ["startup.reconnecting", "Reconnecting to Stratomicon core..."],
    [
        "startup.recoveryDesc",
        "The local runtime did not respond during startup. Retry connecting or check server availability.",
    ],
    ["startup.recoveryTitle", "Unable to connect to Stratomicon core"],
    ["startup.retryAction", "Retry connection"],
    ["switcher.aria", "Fast window switcher"],
    ["switcher.closeAria", "Close switcher"],
    ["switcher.emptyMatch", "No matching windows or plugins."],
    [
        "switcher.emptyWorkspace",
        "No open windows in this workspace. Switch to Launch plugin or click a Ribbon icon.",
    ],
    ["switcher.filterAria", "Filter windows and plugins"],
    [
        "switcher.footerHint",
        "Enter focus or launch | Del close window | Tab switch scope | Esc dismiss",
    ],
    ["switcher.placeholder", "Switch open window or launch plugin..."],
    ["switcher.scopeAll", "All workspaces"],
    ["switcher.scopeLaunch", "Launch plugin"],
    ["switcher.scopeWorkspace", "Current workspace"],
    ["topbar.addWorkspaceAria", "Add workspace slot"],
    ["topbar.addWorkspaceTitle", "Add workspace slot (up to 9)"],
    ["topbar.aria", "Top bar"],
    ["topbar.balanceAria", "Balance split ratios"],
    ["topbar.balanceTitle", "Balance split ratios (Alt+B)"],
    ["topbar.close", "Close"],
    ["topbar.closeWindow", "Close window"],
    ["topbar.fastSwitcherTitle", "Open fast window switcher (Alt+P)"],
    ["topbar.headerModeAria", "Toggle pinned vs hover-reveal window headers"],
    ["topbar.headerModeTitle", "Toggle pinned vs hover-reveal window headers (Alt+H)"],
    ["topbar.layoutControlsAria", "Workspace layout"],
    ["topbar.maximize", "Maximize"],
    ["topbar.maximizeWindow", "Maximize window"],
    ["topbar.minimize", "Minimize"],
    ["topbar.minimizeWindow", "Minimize window"],
    ["topbar.modeToggleAria", "Toggle tiled / maximum mode"],
    ["topbar.modeToggleTitle", "Toggle tiled / maximum mode (Alt+M)"],
    ["topbar.restore", "Restore"],
    ["topbar.restoreWindow", "Restore window"],
    ["topbar.shortcutsAria", "Keyboard shortcuts"],
    ["topbar.shortcutsTitle", "Keyboard shortcuts (?)"],
    ["topbar.themeAria", "Toggle color theme"],
    ["topbar.themeTitle", "Toggle dark / light theme"],
    ["topbar.utilitiesAria", "Shell utilities"],
    ["topbar.windowControlsAria", "Window controls"],
    ["topbar.workspacesAria", "Workspaces"],
    ["vault.back", "Back"],
    ["vault.browse", "Browse"],
    ["vault.createAction", "Create"],
    ["vault.createDesc", "Create a new Stratomicon vault under a folder."],
    ["vault.createTitle", "Create new vault"],
    ["vault.knownVaultsAria", "Known vaults"],
    ["vault.languageAria", "Language"],
    ["vault.languageHelp", "Choose the interface language for Stratomicon."],
    ["vault.manageAria", "Manage vaults"],
    ["vault.manageVaults", "Manage vaults..."],
    ["vault.move", "Move"],
    ["vault.openAction", "Open"],
    ["vault.openFolderDesc", "Choose an existing vault folder."],
    ["vault.openFolderTitle", "Open folder as vault"],
    ["vault.rename", "Rename"],
    ["vault.switchVault", "Switch vault"],
    ["vault.switchVaultCurrent", "Switch vault (current: {name})"],
    ["vault.version", "Version {version}"],
]);
const FORBIDDEN_PARAM_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const SUPPORTED_LANGUAGES = Object.freeze(["en", "en-GB", "de"]);

/**
 * Applies the resolved language code to `documentElement.lang` and updates DOM elements carrying
 * `data-i18n`, `data-i18n-title`, `data-i18n-aria-label`, and `data-i18n-placeholder` safely
 * via `textContent` and `setAttribute` without HTML sinks.
 * @param {Document | null | undefined} documentObject Target DOM document.
 * @param {unknown} languageCode Requested language tag.
 * @returns {"de" | "en" | "en-GB"}
 */
export function applyDocumentTranslations(documentObject, languageCode) {
    const normalized = normalizeLanguageCode(languageCode);
    if (!documentObject) {
        return normalized;
    }
    if (documentObject.documentElement) {
        documentObject.documentElement.lang = normalized;
        documentObject.documentElement.setAttribute?.("lang", normalized);
    }

    const textNodes = documentObject.querySelectorAll?.("[data-i18n]");
    if (textNodes) {
        for (const element of textNodes) {
            const key = element.getAttribute?.("data-i18n") ?? "";
            if (hasTranslationKey(key)) {
                element.textContent = translateUi(normalized, key);
            }
        }
    }

    applyAttributeTranslation(documentObject, "data-i18n-title", "title", normalized);
    applyAttributeTranslation(documentObject, "data-i18n-aria-label", "aria-label", normalized);
    applyAttributeTranslation(documentObject, "data-i18n-placeholder", "placeholder", normalized);
    return normalized;
}

/**
 * Creates a lightweight stateful i18n catalog handle backed by `translateUi` and
 * `applyDocumentTranslations`.
 * @param {unknown} [initialLanguage] Initial locale code (defaults to `"en"`).
 * @returns {{ applyToDocument: (documentObject: Document | null | undefined, languageOverride?: unknown) => "de" | "en" | "en-GB", getLanguage: () => "de" | "en" | "en-GB", hasKey: (key: string) => boolean, setLanguage: (nextLanguage: unknown) => "de" | "en" | "en-GB", supportedLanguages: ReadonlyArray<string>, translate: (key: string, params?: Record<string, unknown> | null) => string }}
 */
export function createI18nCatalog(initialLanguage = DEFAULT_LANGUAGE_CODE) {
    let activeLanguage = normalizeLanguageCode(initialLanguage);

    return {
        applyToDocument(documentObject, languageOverride) {
            if (languageOverride !== undefined) {
                activeLanguage = normalizeLanguageCode(languageOverride);
            }
            return applyDocumentTranslations(documentObject, activeLanguage);
        },
        getLanguage() {
            return activeLanguage;
        },
        hasKey(key) {
            return hasTranslationKey(key);
        },
        setLanguage(nextLanguage) {
            activeLanguage = normalizeLanguageCode(nextLanguage);
            return activeLanguage;
        },
        supportedLanguages: SUPPORTED_LANGUAGES,
        translate(key, params = null) {
            return translateUi(activeLanguage, key, params);
        },
    };
}

/**
 * Normalizes an arbitrary BCP-47 language tag onto the supported set (`"en" | "en-GB" | "de"`),
 * falling back to `"en"` for unsupported or non-string inputs.
 * @param {unknown} rawCode Raw language tag.
 * @returns {"de" | "en" | "en-GB"}
 */
export function normalizeLanguageCode(rawCode) {
    if (typeof rawCode !== "string") {
        return DEFAULT_LANGUAGE_CODE;
    }
    const normalized = rawCode.trim().replaceAll("_", "-").toLowerCase();
    if (normalized === "en-gb" || normalized.startsWith("en-gb-")) {
        return "en-GB";
    }
    if (normalized === "de" || normalized.startsWith("de-")) {
        return "de";
    }
    return DEFAULT_LANGUAGE_CODE;
}

/**
 * Resolves a localized UI string for `languageCode` and `key`, applying linear prototype-safe
 * `{name}` interpolation when `params` is provided.
 * @param {unknown} languageCode Requested locale tag.
 * @param {string} key Translation catalog key.
 * @param {Record<string, unknown> | null} [params] Optional template parameter map.
 * @returns {string}
 */
export function translateUi(languageCode, key, params = null) {
    if (typeof key !== "string" || key.length === 0) {
        return "";
    }
    const normalized = normalizeLanguageCode(languageCode);
    const template = lookupTemplate(normalized, key);
    if (template === null) {
        return key;
    }
    return interpolateTemplate(template, params);
}

/**
 * Translates all elements carrying `attributeName` and writes the localized string to
 * `targetAttribute` (and reflects `.placeholder` when applicable).
 * @param {Document} documentObject Target DOM document.
 * @param {string} attributeName Source `data-i18n-*` attribute name.
 * @param {string} targetAttribute Destination standard HTML attribute name.
 * @param {"de" | "en" | "en-GB"} languageCode Normalized locale code.
 */
function applyAttributeTranslation(documentObject, attributeName, targetAttribute, languageCode) {
    const nodes = documentObject.querySelectorAll?.(`[${attributeName}]`);
    if (!nodes) {
        return;
    }
    for (const element of nodes) {
        const key = element.getAttribute?.(attributeName) ?? "";
        if (!hasTranslationKey(key)) {
            continue;
        }
        const translated = translateUi(languageCode, key);
        element.setAttribute?.(targetAttribute, translated);
        if (targetAttribute === "placeholder" && "placeholder" in element) {
            /** @type {HTMLInputElement} */ (element).placeholder = translated;
        }
    }
}

/**
 * Returns true when `key` is a known translation key in the built-in catalog.
 * @param {unknown} key Candidate catalog key.
 * @returns {boolean}
 */
function hasTranslationKey(key) {
    return typeof key === "string" && key.length > 0 && EN_MESSAGES.has(key);
}

/**
 * Performs linear `O(N)` `{name}` template substitution without regular expressions,
 * reading only own non-prototype keys from `params`.
 * @param {string} template Localized template string.
 * @param {Record<string, unknown> | null | undefined} params Optional substitution map.
 * @returns {string}
 */
function interpolateTemplate(template, params) {
    if (
        typeof template !== "string" ||
        template.length === 0 ||
        !params ||
        typeof params !== "object" ||
        !template.includes("{")
    ) {
        return template;
    }
    let result = "";
    let cursor = 0;
    const length = template.length;
    while (cursor < length) {
        const openIndex = template.indexOf("{", cursor);
        if (openIndex === -1) {
            result += template.slice(cursor);
            break;
        }
        const closeIndex = template.indexOf("}", openIndex + 1);
        if (closeIndex === -1) {
            result += template.slice(cursor);
            break;
        }
        const nextOpenIndex = template.indexOf("{", openIndex + 1);
        if (nextOpenIndex !== -1 && nextOpenIndex < closeIndex) {
            result += template.slice(cursor, nextOpenIndex);
            cursor = nextOpenIndex;
            continue;
        }
        result += template.slice(cursor, openIndex);
        const tokenName = template.slice(openIndex + 1, closeIndex);
        if (
            tokenName.length > 0 &&
            !FORBIDDEN_PARAM_KEYS.has(tokenName) &&
            Object.hasOwn(params, tokenName)
        ) {
            const rawValue = params[tokenName];
            result += rawValue === null || rawValue === undefined ? "" : String(rawValue);
        } else {
            result += template.slice(openIndex, closeIndex + 1);
        }
        cursor = closeIndex + 1;
    }
    return result;
}

/**
 * Looks up a catalog template for `languageCode`, falling back to `"en"` when no override exists.
 * @param {"de" | "en" | "en-GB"} languageCode Normalized locale code.
 * @param {string} key Translation catalog key.
 * @returns {string | null}
 */
function lookupTemplate(languageCode, key) {
    if (languageCode === "de") {
        return DE_MESSAGES.get(key) ?? EN_MESSAGES.get(key) ?? null;
    }
    if (languageCode === "en-GB") {
        return EN_GB_MESSAGES.get(key) ?? EN_MESSAGES.get(key) ?? null;
    }
    return EN_MESSAGES.get(key) ?? null;
}
