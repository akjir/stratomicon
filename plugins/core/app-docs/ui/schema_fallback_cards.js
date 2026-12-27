// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Fallback diagnostic badges and unsupported/disabled-plugin notice cards for `schema_form_view.js`.
 */

/**
 * Appends inline Layer 2 diagnostic badges to `parent` when diagnostics exist for the node.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} parent Target container element.
 * @param {Array<ValidationDiagnostic>} diagnostics Diagnostics scoped to this node.
 */
export function appendDiagnosticCallouts(documentObject, parent, diagnostics) {
    if (!Array.isArray(diagnostics) || diagnostics.length === 0) {
        return;
    }
    const list = documentObject.createElement("div");
    list.className = "schema-diagnostics-list";
    for (const diagnostic of diagnostics) {
        const badge = documentObject.createElement("div");
        badge.className =
            diagnostic.severity === "error"
                ? "schema-diagnostic-item schema-diagnostic-error"
                : "schema-diagnostic-item schema-diagnostic-warning";
        badge.textContent = `${diagnostic.code}: ${diagnostic.message}`;
        list.appendChild(badge);
    }
    parent.appendChild(list);
}

/**
 * Builds a visually distinct notice banner for a block or entity whose schema and handler are
 * currently unavailable (disabled plugin, missing prefixed plugin, or unrecognized directive).
 * @param {Document} documentObject DOM document factory.
 * @param {"block" | "entity"} kind Node category.
 * @param {string} directive Raw `.nom` directive identifier.
 * @param {Readonly<InactiveNomHandlerMatch> | null} inactiveHandler Matching installed-but-inactive handler, if any.
 * @param {NomHandlerViewContext} nomContext Active view context.
 * @returns {HTMLDivElement}
 */
export function buildUnsupportedNotice(documentObject, kind, directive, inactiveHandler, nomContext) {
    const noticeMeta = describeUnsupportedNode(kind, directive, inactiveHandler);
    const notice = documentObject.createElement("div");
    notice.className = "schema-unsupported-notice";
    notice.setAttribute("role", "status");
    notice.setAttribute("data-unsupported-reason", noticeMeta.reason);

    const header = documentObject.createElement("div");
    header.className = "schema-unsupported-header";

    const titleGroup = documentObject.createElement("div");
    titleGroup.className = "schema-unsupported-title";
    if (typeof nomContext.createIcon === "function") {
        titleGroup.appendChild(nomContext.createIcon("plug", "ui-icon-xs schema-unsupported-icon"));
    }

    const badge = documentObject.createElement("span");
    badge.className = "pill schema-unsupported-badge";
    badge.textContent = noticeMeta.badge;
    titleGroup.appendChild(badge);

    const directiveCode = documentObject.createElement("code");
    directiveCode.className = "schema-unsupported-directive";
    directiveCode.textContent = directive;
    titleGroup.appendChild(directiveCode);
    header.appendChild(titleGroup);

    if (typeof nomContext.onOpenPluginSettings === "function") {
        const settingsButton = documentObject.createElement("button");
        settingsButton.type = "button";
        settingsButton.className = "btn btn-xs btn-subtle schema-unsupported-action";
        settingsButton.textContent = "Open plugin settings";
        settingsButton.addEventListener("mousedown", (event) => {
            event.preventDefault();
            event.stopPropagation();
        });
        settingsButton.addEventListener("click", (event) => {
            event.stopPropagation();
            nomContext.onOpenPluginSettings?.();
        });
        header.appendChild(settingsButton);
    }

    notice.appendChild(header);

    const message = documentObject.createElement("p");
    message.className = "schema-unsupported-message";
    message.textContent = noticeMeta.message;
    notice.appendChild(message);
    return notice;
}

/**
 * Resolves the Sentence-case badge, reason code, and explanatory notice copy for an unsupported node.
 * @param {"block" | "entity"} kind Node category.
 * @param {string} directive Raw `.nom` directive identifier.
 * @param {Readonly<InactiveNomHandlerMatch> | null} inactiveHandler Matching installed-but-inactive handler, if any.
 * @returns {{ badge: string, message: string, reason: string }}
 */
export function describeUnsupportedNode(kind, directive, inactiveHandler) {
    if (inactiveHandler !== null) {
        const pluginLabel = inactiveHandler.pluginName || inactiveHandler.pluginId;
        const pluginId = inactiveHandler.pluginId;
        const status = inactiveHandler.status || "disabled";
        if (status === "disabled_by_dependency") {
            return {
                badge: "Dependency missing",
                message: `Provided by plugin "${pluginLabel}" (${pluginId}), which requires inactive dependencies. Enable them in Settings or edit in Raw .nom mode. Raw fields are preserved below.`,
                reason: status,
            };
        }
        if (status === "disabled_by_external_policy") {
            return {
                badge: "External plugins off",
                message: `Provided by external plugin "${pluginLabel}" (${pluginId}). Enable external plugins in Settings or edit in Raw .nom mode. Raw fields are preserved below.`,
                reason: status,
            };
        }
        if (status === "disabled_by_wasm") {
            return {
                badge: "WASM disabled",
                message: `Provided by plugin "${pluginLabel}" (${pluginId}). Enable WebAssembly in Settings or edit in Raw .nom mode. Raw fields are preserved below.`,
                reason: status,
            };
        }
        if (status === "pending_wasm_approval") {
            return {
                badge: "Approval required",
                message: `Provided by plugin "${pluginLabel}" (${pluginId}), which requires approval in Settings or editing in Raw .nom mode. Raw fields are preserved below.`,
                reason: status,
            };
        }
        return {
            badge: "Plugin disabled",
            message: `Rendered by disabled plugin "${pluginLabel}" (${pluginId}). Enable the plugin or edit in Raw .nom mode. Raw fields are preserved below.`,
            reason: status,
        };
    }

    const underscoreIndex = directive.indexOf("_");
    const fallbackBadge = kind === "entity" ? "Unsupported entity" : "Unsupported block";
    if (underscoreIndex > 0) {
        const prefix = directive.slice(0, underscoreIndex);
        return {
            badge: fallbackBadge,
            message: `No active plugin handles "${directive}" (plugin prefix "${prefix}"). Edit in Raw .nom mode. Raw fields are preserved below.`,
            reason: "missing_plugin",
        };
    }
    return {
        badge: fallbackBadge,
        message: `No active plugin or schema supports "${directive}". Edit in Raw .nom mode. Raw fields are preserved below.`,
        reason: "unsupported",
    };
}
