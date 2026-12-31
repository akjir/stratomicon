// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Compact collapsible Excluded vault paths editor for `Settings -> File handling`.
 *
 * Renders as a single compact disclosure row above the file-extension list so long extension
 * catalogs stay uncluttered, expanding in place to edit per-vault `core.excluded_paths` rules.
 */

import { createShellIcon } from "../shared/icons.js";
import {
    createBadge,
    createButton,
    createCard,
    createTextarea,
} from "../stratomicon-ui/components.js";

export const MAX_VAULT_EXCLUSION_PATTERNS = 64;
export const MAX_VAULT_EXCLUSION_PATTERN_BYTES = 512;

const BIDI_CONTROL_PATTERN = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001F\u007F]/;
const UTF8_ENCODER = typeof TextEncoder === "function" ? new TextEncoder() : null;
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[A-Za-z]:/;

/**
 * Creates the compact collapsible Excluded vault paths section for `Settings -> File handling`.
 * @param {Document} documentObject DOM document factory.
 * @param {{ onSave: (patterns: Array<string>) => void }} callbacks Save callback.
 * @returns {{
 *   element: HTMLElement,
 *   sync: (snapshot: {
 *     errorMessage?: string | null,
 *     hasActiveVault: boolean,
 *     isSaving?: boolean,
 *     patterns: Array<string>,
 *     vaultContextRevision?: number | null,
 *     vaultKey?: string | null,
 *   }) => void,
 * }}
 */
export function createVaultExclusionsSection(documentObject, callbacks) {
    const section = documentObject.createElement("section");
    section.className = "file-handling-section vault-exclusions-section";
    section.setAttribute("data-section", "vault-exclusions");

    const toggleButton = documentObject.createElement("button");
    toggleButton.type = "button";
    toggleButton.className = "vault-exclusions-toggle";
    toggleButton.setAttribute("data-action", "toggle-vault-exclusions");
    toggleButton.setAttribute("aria-expanded", "false");
    toggleButton.setAttribute("aria-controls", "vault-exclusions-body");

    const titleGroup = documentObject.createElement("span");
    titleGroup.className = "vault-exclusions-title-group";
    const chevronIcon = createShellIcon(
        documentObject,
        "chevron-right",
        "ui-icon-xs vault-exclusions-chevron"
    );
    const titleLabel = documentObject.createElement("span");
    titleLabel.className = "vault-exclusions-title";
    titleLabel.textContent = "Excluded vault paths";
    const scopeBadge = createBadge(documentObject, {
        attrs: { "data-settings-scope-badge": "vault_shared" },
        className: "settings-scope-badge",
        label: "Synced with vault",
        tone: "accent",
    });
    titleGroup.append(chevronIcon, titleLabel, scopeBadge);

    const badge = createBadge(documentObject, {
        className: "vault-exclusions-badge",
        label: "None",
    });

    toggleButton.append(titleGroup, badge);

    const body = documentObject.createElement("div");
    body.id = "vault-exclusions-body";
    body.className = "vault-exclusions-body";
    body.hidden = true;

    const helpText = documentObject.createElement("p");
    helpText.className = "muted-note vault-exclusions-help";
    helpText.textContent =
        "One vault-relative path or glob per line (for example Agents/, AGENTS.md, Notizen/). Excluded paths stay hidden from File Explorer, search, WebDAV sync, and MCP.";
    body.appendChild(helpText);

    const textarea = createTextarea(documentObject, {
        ariaLabel: "Excluded vault paths",
        attrs: {
            "data-action": "vault-excluded-paths-input",
            spellcheck: "false",
        },
        className: "vault-exclusions-input",
        mono: true,
        placeholder: "Agents/\nAGENTS.md\nNotizen/",
        rows: 4,
    });
    body.appendChild(textarea);

    const footer = documentObject.createElement("div");
    footer.className = "vault-exclusions-footer";

    const statusNote = documentObject.createElement("p");
    statusNote.className = "muted-note vault-exclusions-status";
    footer.appendChild(statusNote);

    const saveButton = createButton(documentObject, {
        attrs: { "data-action": "save-vault-excluded-paths" },
        className: "btn btn-primary btn-xs vault-exclusions-save",
        label: "Save",
        size: "xs",
        variant: "primary",
    });
    const saveButtonLabel = saveButton.querySelector("span");
    footer.appendChild(saveButton);

    body.appendChild(footer);

    const panel = createCard(documentObject, {
        children: [toggleButton, body],
        className: "file-handling-panel vault-exclusions-panel",
        padding: "none",
    });
    section.appendChild(panel);

    const localState = {
        draftText: "",
        hasActiveVault: false,
        initialized: false,
        isDirty: false,
        isExpanded: false,
        isSaving: false,
        /** @type {string | null} */
        saveError: null,
        /** @type {Array<string>} */
        savedPatterns: [],
        /** @type {number | null} */
        vaultContextRevision: null,
        /** @type {string | null} */
        vaultKey: null,
    };

    const syncControls = () => {
        const parsedDraft = parseVaultExclusionLines(localState.draftText);
        const validationError = localState.hasActiveVault
            ? validateVaultExclusionPatterns(parsedDraft)
            : null;
        localState.isDirty = !arePatternListsEqual(parsedDraft, localState.savedPatterns);

        toggleButton.setAttribute("aria-expanded", localState.isExpanded ? "true" : "false");
        panel.classList.toggle("is-expanded", localState.isExpanded);
        body.hidden = !localState.isExpanded;

        badge.textContent = formatRuleCountBadge(
            localState.savedPatterns.length,
            localState.hasActiveVault
        );
        textarea.disabled = !localState.hasActiveVault || localState.isSaving;

        const effectiveError = validationError ?? localState.saveError;
        const hasError = effectiveError !== null;
        statusNote.classList.toggle("vault-exclusions-error", hasError);
        if (hasError) {
            statusNote.setAttribute("role", "alert");
            statusNote.textContent = effectiveError;
        } else {
            statusNote.removeAttribute("role");
            statusNote.textContent = localState.hasActiveVault
                ? localState.isDirty
                    ? "Unsaved changes."
                    : "Stored per vault."
                : "Open a vault to configure excluded paths.";
        }

        saveButton.disabled =
            !localState.hasActiveVault ||
            localState.isSaving ||
            validationError !== null ||
            !localState.isDirty;
        const nextSaveLabel = localState.isSaving ? "Saving..." : "Save";
        if (saveButtonLabel !== null) {
            saveButtonLabel.textContent = nextSaveLabel;
        } else {
            saveButton.textContent = nextSaveLabel;
        }
    };

    toggleButton.addEventListener("click", () => {
        localState.isExpanded = !localState.isExpanded;
        syncControls();
    });

    textarea.addEventListener("input", () => {
        localState.draftText = String(textarea.value ?? "");
        localState.saveError = null;
        syncControls();
    });

    saveButton.addEventListener("click", () => {
        if (saveButton.disabled) {
            return;
        }
        const parsed = parseVaultExclusionLines(localState.draftText);
        const validationError = validateVaultExclusionPatterns(parsed);
        if (validationError !== null) {
            syncControls();
            return;
        }
        callbacks.onSave(parsed);
    });

    const sync = (snapshot) => {
        const nextHasVault = Boolean(snapshot?.hasActiveVault);
        const nextPatterns = normalizeVaultExclusionList(snapshot?.patterns);
        const nextSaving = Boolean(snapshot?.isSaving);
        const nextError =
            typeof snapshot?.errorMessage === "string" && snapshot.errorMessage.length > 0
                ? snapshot.errorMessage
                : null;
        const nextVaultKey =
            nextHasVault && typeof snapshot?.vaultKey === "string" && snapshot.vaultKey.length > 0
                ? snapshot.vaultKey
                : null;
        const nextVaultRevision =
            typeof snapshot?.vaultContextRevision === "number" &&
            Number.isFinite(snapshot.vaultContextRevision)
                ? snapshot.vaultContextRevision
                : null;
        const vaultContextChanged =
            !localState.initialized ||
            nextHasVault !== localState.hasActiveVault ||
            nextVaultKey !== localState.vaultKey ||
            (nextVaultRevision !== null &&
                nextVaultRevision !== localState.vaultContextRevision);

        localState.initialized = true;
        localState.hasActiveVault = nextHasVault;
        localState.savedPatterns = nextPatterns;
        localState.isSaving = nextSaving;
        localState.saveError = nextError;
        localState.vaultContextRevision = nextVaultRevision;
        localState.vaultKey = nextVaultKey;

        const draftMatchesNext = arePatternListsEqual(
            parseVaultExclusionLines(localState.draftText),
            nextPatterns
        );
        const shouldResetDraft =
            vaultContextChanged ||
            !localState.isDirty ||
            (documentObject.activeElement !== textarea && draftMatchesNext);
        if (shouldResetDraft) {
            localState.draftText = nextHasVault ? nextPatterns.join("\n") : "";
            textarea.value = localState.draftText;
        }
        syncControls();
    };

    syncControls();
    return { element: section, sync };
}

/**
 * Normalizes a raw `core.excluded_paths` config value (`string[]` or single `string`) to a clean
 * string array without mutating the source value.
 * @param {unknown} rawValue Raw config option value.
 * @returns {Array<string>}
 */
export function normalizeVaultExclusionList(rawValue) {
    if (Array.isArray(rawValue)) {
        return rawValue
            .filter((item) => typeof item === "string")
            .map((item) => item.trim())
            .filter((item) => item.length > 0);
    }
    if (typeof rawValue === "string") {
        const trimmed = rawValue.trim();
        return trimmed.length > 0 ? [trimmed] : [];
    }
    return [];
}

/**
 * Parses newline-separated vault exclusion rules from a `<textarea>` string.
 * @param {string} rawText Raw multiline editor text.
 * @returns {Array<string>}
 */
export function parseVaultExclusionLines(rawText) {
    if (typeof rawText !== "string" || rawText.length === 0) {
        return [];
    }
    return rawText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
}

/**
 * Validates parsed exclusion patterns against `stratomicon-library::is_valid_path_exclusion_pattern`
 * bounds and path-safety rules, returning `null` when valid or a concise Sentence-case message.
 * @param {Array<string>} patterns Parsed exclusion rules.
 * @returns {string | null}
 */
export function validateVaultExclusionPatterns(patterns) {
    if (!Array.isArray(patterns)) {
        return "Exclusion rules must be a list of relative paths.";
    }
    if (patterns.length > MAX_VAULT_EXCLUSION_PATTERNS) {
        return `Use at most ${MAX_VAULT_EXCLUSION_PATTERNS} exclusion rules.`;
    }
    for (const pattern of patterns) {
        const error = validateSingleExclusionPattern(pattern);
        if (error !== null) {
            return error;
        }
    }
    return null;
}

/**
 * Returns true when two string arrays have identical ordered contents.
 * @param {Array<string>} left First list.
 * @param {Array<string>} right Second list.
 * @returns {boolean}
 */
function arePatternListsEqual(left, right) {
    if (left.length !== right.length) {
        return false;
    }
    for (let index = 0; index < left.length; index += 1) {
        if (left[index] !== right[index]) {
            return false;
        }
    }
    return true;
}

/**
 * Measures the UTF-8 byte length of a string without external dependencies.
 * @param {string} value Candidate string.
 * @returns {number}
 */
function byteLengthUtf8(value) {
    if (UTF8_ENCODER !== null) {
        return UTF8_ENCODER.encode(value).length;
    }
    return value.length;
}

/**
 * Formats the compact summary badge label shown on the collapsed disclosure header.
 * @param {number} count Active saved rule count.
 * @param {boolean} hasActiveVault Whether a vault is currently open.
 * @returns {string}
 */
function formatRuleCountBadge(count, hasActiveVault) {
    if (!hasActiveVault) {
        return "No vault open";
    }
    if (count === 0) {
        return "None";
    }
    return count === 1 ? "1 rule" : `${count} rules`;
}

/**
 * Validates one exclusion pattern string against vault path safety bounds.
 * @param {unknown} pattern Candidate pattern.
 * @returns {string | null}
 */
function validateSingleExclusionPattern(pattern) {
    if (typeof pattern !== "string" || pattern.trim().length === 0) {
        return "Exclusion rules must not be empty.";
    }
    if (byteLengthUtf8(pattern) > MAX_VAULT_EXCLUSION_PATTERN_BYTES) {
        return `Each exclusion rule must be ${MAX_VAULT_EXCLUSION_PATTERN_BYTES} bytes or fewer.`;
    }
    if (CONTROL_CHAR_PATTERN.test(pattern) || BIDI_CONTROL_PATTERN.test(pattern)) {
        return "Exclusion rules must not contain control or bidirectional characters.";
    }
    const normalized = pattern.trim().replaceAll("\\", "/");
    if (normalized.startsWith("/") || WINDOWS_DRIVE_PREFIX_PATTERN.test(normalized)) {
        return "Use vault-relative paths without a leading slash or drive letter.";
    }
    const stripped = normalized.replace(/\/+$/, "");
    if (stripped.length === 0) {
        return "Exclusion rules must not be empty or slash-only.";
    }
    for (const segment of stripped.split("/")) {
        if (segment.length === 0 || segment === "." || segment === "..") {
            return "Use clean relative paths without '.', '..', or empty segments.";
        }
    }
    return null;
}
