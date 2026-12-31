// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Schema-driven safe-DOM configuration form builder (`createConfigForm`) projecting a
 * `STRAT-RULESET 0.5.0` `BlockRule` (direct or looked up inside `ActiveSchema`) into typed
 * `.skit-*` controls with client-side validation, defaults, optional reset buttons, debounced
 * edits, and optional `bindSettings` hydration/persistence/watch binding.
 */

import {
    createButton,
    createField,
    createInput,
    createSelect,
    createToggle,
    filterStringAttrs,
} from "./components_controls.js";
import { composeClasses, createElement } from "./dom_helpers.js";

const BLOCK_ID_PATTERN = /^[0-9A-Za-z_-]{1,64}$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAYS_IN_MONTH = Object.freeze([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);
const DIRECTIVE_SEGMENT_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;
const ENTITY_ID_PATTERN = /^[0-9A-Za-z]{10}$/;
const FLOAT_PATTERN = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;
const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const INT_PATTERN = /^-?(?:0|[1-9][0-9]*)$/;
const MAX_ADDRESS_DEPTH = 7;
const MAX_DIRECTIVE_LENGTH = 64;
const MAX_SEMVER_LENGTH = 128;
const MAX_U64_DECIMAL = 18446744073709551615n;
const MAX_URL_BYTES = 2048;
const MONO_PRIMITIVE_TYPES = new Set([
    "date",
    "entity_id",
    "ident",
    "node_address",
    "semver",
    "utc_timestamp",
]);
const SEMVER_CORE_SEGMENT_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const SEMVER_DIGITS_ONLY_PATTERN = /^[0-9]+$/;
const SEMVER_IDENT_PATTERN = /^[0-9A-Za-z-]+$/;
const SETTINGS_SCOPE_LABELS = Object.freeze({
    device: "This device",
    vault_local: "This vault (local)",
    vault_shared: "Synced with vault",
});
const UTC_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

/**
 * Builds a schema-driven configuration form from a `STRAT-RULESET` rule with live client-side
 * validation, default resets, and optional `PluginSettingsApi` binding.
 * @param {Document} documentObject DOM document factory.
 * @param {UiConfigFormOptions} [options] Form schema, values, callbacks, and binding options.
 * @returns {UiConfigFormHandle}
 */
export function createConfigForm(documentObject, options = {}) {
    const safeOptions = options ?? {};
    const targetRule = resolveTargetRule(safeOptions);
    const orderedFields = collectOrderedFields(targetRule, safeOptions.fieldOrder);
    const isDisabled = safeOptions.disabled === true;
    const isReadOnly = safeOptions.readOnly === true;
    const showResetButton = safeOptions.showResetButton === true && !isDisabled && !isReadOnly;
    const debounceMs = resolveDebounceMs(
        safeOptions.debounceMs ?? safeOptions.bindSettings?.debounceMs
    );

    const root = createElement(documentObject, "div", {
        attrs: filterStringAttrs(safeOptions.attrs),
        className: composeClasses("skit-config-form", safeOptions.className),
    });

    if (orderedFields.length === 0) {
        appendEmptyStateNode(documentObject, root, safeOptions.emptyState);
        return {
            dispose() {},
            getValues: () => ({}),
            isValid: () => true,
            resetToDefaults() {},
            root,
            setValues() {},
            validate: () => ({}),
        };
    }

    const localController = new AbortController();
    const externalSignal = isAbortSignalLike(safeOptions.signal) ? safeOptions.signal : null;
    const instanceId = createInstancePrefix();
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    const debounceTimers = new Map();
    /** @type {Set<string>} */
    const dirtyFields = new Set();
    /** @type {Record<string, unknown>} */
    const currentValues = Object.create(null);
    /** @type {Array<ConfigFieldRuntime>} */
    const fieldRuntimes = [];
    /** @type {Map<string, ConfigFieldRuntime>} */
    const fieldRuntimeByName = new Map();
    let disposed = false;
    /** @type {(() => void) | null} */
    let unsubscribeConfigWatch = null;

    const clearFieldDebounce = (fieldName) => {
        const timerId = debounceTimers.get(fieldName);
        if (timerId !== undefined) {
            clearTimeout(timerId);
            debounceTimers.delete(fieldName);
        }
    };

    const clearAllDebounces = () => {
        for (const timerId of debounceTimers.values()) {
            clearTimeout(timerId);
        }
        debounceTimers.clear();
    };

    const readValuesSnapshot = () => {
        /** @type {Record<string, unknown>} */
        const snapshot = {};
        for (const entry of fieldRuntimes) {
            if (Object.hasOwn(currentValues, entry.name) && currentValues[entry.name] !== undefined) {
                snapshot[entry.name] = currentValues[entry.name];
            }
        }
        return snapshot;
    };

    const buildWriteOptions = (binding) => {
        /** @type {PluginSettingsWriteOptions} */
        const writeOptions = {
            bucket: binding.bucket ?? "device",
        };
        if (typeof binding.global === "string" && binding.global.trim().length > 0) {
            writeOptions.global = binding.global.trim();
        }
        return writeOptions;
    };

    const persistBoundOption = (fieldName, value) => {
        const binding = safeOptions.bindSettings;
        if (!binding || typeof binding.settings?.set !== "function" || value === undefined) {
            return;
        }
        try {
            Promise.resolve(
                binding.settings.set(
                    fieldName,
                    /** @type {SettingsValue} */ (value),
                    buildWriteOptions(binding)
                )
            ).catch(() => {});
        } catch {
            // Swallow synchronous mock errors to keep UI form state stable.
        }
    };

    const emitFieldChange = (fieldName, parsedValue) => {
        if (disposed) {
            return;
        }
        const runtime = fieldRuntimeByName.get(fieldName);
        if (runtime !== undefined) {
            runtime.lastEmittedValue = parsedValue;
            runtime.hasEmittedValue = true;
        }
        persistBoundOption(fieldName, parsedValue);
        if (typeof safeOptions.onChange === "function") {
            safeOptions.onChange(readValuesSnapshot(), fieldName, parsedValue);
        }
    };

    const scheduleFieldEmit = (fieldName, parsedValue, immediate) => {
        const hadPendingDebounce = debounceTimers.has(fieldName);
        clearFieldDebounce(fieldName);
        const runtime = fieldRuntimeByName.get(fieldName);
        if (
            immediate &&
            !hadPendingDebounce &&
            runtime !== undefined &&
            runtime.hasEmittedValue &&
            Object.is(runtime.lastEmittedValue, parsedValue)
        ) {
            return;
        }
        if (immediate || debounceMs <= 0) {
            emitFieldChange(fieldName, parsedValue);
            return;
        }
        const timerId = setTimeout(() => {
            debounceTimers.delete(fieldName);
            if (!disposed) {
                emitFieldChange(fieldName, parsedValue);
            }
        }, debounceMs);
        debounceTimers.set(fieldName, timerId);
    };

    const fieldsContainer = createElement(documentObject, "div", {
        className: "skit-config-form-fields",
    });
    const initialSource =
        safeOptions.values && typeof safeOptions.values === "object" ? safeOptions.values : null;

    for (const fieldRule of orderedFields) {
        const runtime = buildFieldRuntime(documentObject, {
            fieldLabels: safeOptions.fieldLabels,
            fieldRule,
            initialSource,
            instanceId,
            isDisabled,
            isReadOnly,
            onUserCommit(entry, rawValue, immediate) {
                if (disposed || isDisabled || isReadOnly) {
                    return;
                }
                dirtyFields.add(entry.name);
                const result = validateRawFieldValue(entry, rawValue);
                entry.lastValidation = result;
                entry.setError(result.valid ? null : result.error);
                if (!result.valid) {
                    clearFieldDebounce(entry.name);
                    entry.syncResetButton();
                    return;
                }
                if (result.value === undefined) {
                    delete currentValues[entry.name];
                } else {
                    currentValues[entry.name] = result.value;
                }
                entry.syncResetButton();
                scheduleFieldEmit(entry.name, result.value, immediate);
            },
            onUserReset(entry) {
                if (disposed || isDisabled || isReadOnly) {
                    return;
                }
                clearFieldDebounce(entry.name);
                dirtyFields.add(entry.name);
                applyFieldValue(entry, entry.defaultValue, currentValues, true);
                if (entry.lastValidation.valid) {
                    emitFieldChange(entry.name, currentValues[entry.name]);
                }
                if (typeof safeOptions.onReset === "function") {
                    safeOptions.onReset(readValuesSnapshot(), entry.name);
                }
            },
            showResetButton,
            signal: localController.signal,
        });
        fieldRuntimes.push(runtime);
        fieldRuntimeByName.set(runtime.name, runtime);
        fieldsContainer.appendChild(runtime.rowElement);

        const hasInitialOverride =
            initialSource !== null && Object.hasOwn(initialSource, runtime.name);
        const seedValue = hasInitialOverride ? initialSource[runtime.name] : runtime.defaultValue;
        applyFieldValue(runtime, seedValue, currentValues, hasInitialOverride);
    }

    if (safeOptions.bindSettings && typeof safeOptions.bindSettings === "object") {
        const scopeBucket = resolveBoundSettingsBucket(safeOptions.bindSettings);
        const scopeBar = createElement(documentObject, "div", {
            className: "skit-config-form-scope-bar",
        });
        scopeBar.appendChild(
            createElement(documentObject, "span", {
                attrs: { "data-settings-scope-badge": scopeBucket },
                className: "skit-config-form-scope-badge",
                textContent: SETTINGS_SCOPE_LABELS[scopeBucket],
            })
        );
        root.appendChild(scopeBar);
    }

    root.appendChild(fieldsContainer);

    const resetToDefaults = () => {
        if (disposed) {
            return;
        }
        clearAllDebounces();
        /** @type {Array<SettingsBatchEntry>} */
        const batchEntries = [];
        for (const entry of fieldRuntimes) {
            dirtyFields.add(entry.name);
            applyFieldValue(entry, entry.defaultValue, currentValues, true);
            if (entry.lastValidation.valid && currentValues[entry.name] !== undefined) {
                batchEntries.push({
                    key: entry.name,
                    value: /** @type {SettingsValue} */ (currentValues[entry.name]),
                });
            }
        }
        const binding = safeOptions.bindSettings;
        if (batchEntries.length > 0 && binding && binding.settings) {
            if (typeof binding.settings.setBatch === "function") {
                try {
                    Promise.resolve(
                        binding.settings.setBatch(batchEntries, buildWriteOptions(binding))
                    ).catch(() => {});
                } catch {
                    // Swallow synchronous mock errors to keep UI form state stable.
                }
            } else {
                for (const batchEntry of batchEntries) {
                    persistBoundOption(batchEntry.key, batchEntry.value);
                }
            }
        }
        const snapshot = readValuesSnapshot();
        if (typeof safeOptions.onReset === "function") {
            safeOptions.onReset(snapshot, null);
        }
        if (typeof safeOptions.onChange === "function") {
            safeOptions.onChange(snapshot);
        }
    };

    if (showResetButton) {
        const actionsRow = createElement(documentObject, "div", {
            className: "skit-config-form-actions",
        });
        actionsRow.appendChild(
            createButton(documentObject, {
                attrs: { "data-config-form-reset": "all" },
                label: "Reset to defaults",
                onClick: resetToDefaults,
                signal: localController.signal,
                size: "xs",
                variant: "ghost",
            })
        );
        root.appendChild(actionsRow);
    }

    /** @param {"all" | "undirty" | "watch"} mode */
    const applyIncomingValues = (nextValues, mode) => {
        if (disposed || !nextValues || typeof nextValues !== "object") {
            return;
        }
        const activeElement = documentObject?.activeElement ?? null;
        for (const key of Object.keys(nextValues)) {
            if (FORBIDDEN_FIELD_KEYS.has(key) || !Object.hasOwn(nextValues, key)) {
                continue;
            }
            const entry = fieldRuntimeByName.get(key);
            if (entry === undefined) {
                continue;
            }
            if (mode === "undirty" && dirtyFields.has(key)) {
                continue;
            }
            if (mode === "watch") {
                if (debounceTimers.has(key)) {
                    continue;
                }
                if (
                    entry.inputElement !== null &&
                    activeElement === entry.inputElement &&
                    entry.inputElement.value !== formatValueForInput(nextValues[key])
                ) {
                    continue;
                }
            }
            clearFieldDebounce(key);
            applyFieldValue(entry, nextValues[key], currentValues, true);
        }
    };

    const setValues = (nextValues) => {
        applyIncomingValues(nextValues, "all");
    };

    const validate = () => {
        /** @type {Record<string, string>} */
        const errors = {};
        for (const entry of fieldRuntimes) {
            const result = validateRawFieldValue(entry, entry.readRawValue());
            entry.lastValidation = result;
            entry.setError(result.valid ? null : result.error);
            if (!result.valid && result.error !== null) {
                errors[entry.name] = result.error;
            }
        }
        return errors;
    };

    const isValid = () => {
        for (const entry of fieldRuntimes) {
            if (!entry.lastValidation.valid) {
                return false;
            }
        }
        return true;
    };

    const dispose = () => {
        if (disposed) {
            return;
        }
        disposed = true;
        clearAllDebounces();
        if (unsubscribeConfigWatch !== null) {
            const cleanup = unsubscribeConfigWatch;
            unsubscribeConfigWatch = null;
            try {
                cleanup();
            } catch {
                // Ignore watch cleanup failures during teardown.
            }
        }
        if (externalSignal !== null) {
            externalSignal.removeEventListener("abort", onExternalAbort);
        }
        localController.abort();
    };

    const onExternalAbort = () => {
        dispose();
    };

    if (externalSignal?.aborted) {
        dispose();
    } else {
        if (externalSignal !== null) {
            externalSignal.addEventListener("abort", onExternalAbort, { once: true });
        }
        const binding = safeOptions.bindSettings;
        if (binding && binding.settings && typeof binding.settings === "object") {
            /** @type {PluginSettingsReadOptions} */
            const readOptions = {
                view: binding.view ?? binding.bucket ?? "effective",
            };
            if (typeof binding.global === "string" && binding.global.trim().length > 0) {
                readOptions.global = binding.global.trim();
            }
            const readAll =
                typeof binding.settings.getAll === "function"
                    ? () => binding.settings.getAll?.(readOptions)
                    : typeof binding.settings.get === "function"
                      ? () => binding.settings.get?.(null, readOptions)
                      : null;
            if (readAll !== null) {
                try {
                    Promise.resolve(readAll())
                        .then((hydrated) => {
                            if (!disposed && hydrated && typeof hydrated === "object") {
                                applyIncomingValues(
                                    /** @type {Record<string, unknown>} */ (hydrated),
                                    "undirty"
                                );
                            }
                        })
                        .catch(() => {});
                } catch {
                    // Ignore synchronous mock rejections during initial hydration.
                }
            }
            if (typeof binding.settings.watch === "function") {
                try {
                    /** @type {PluginSettingsWatchOptions} */
                    const watchOptions = {
                        signal: localController.signal,
                        view: readOptions.view,
                    };
                    if (binding.bucket) {
                        watchOptions.bucket = binding.bucket;
                    }
                    if (readOptions.global) {
                        watchOptions.global = readOptions.global;
                    }
                    const watchHandle = binding.settings.watch((nextValues) => {
                        if (!disposed) {
                            applyIncomingValues(nextValues, "watch");
                        }
                    }, watchOptions);
                    attachWatchCleanup(watchHandle, () => disposed, (cleanupFn) => {
                        unsubscribeConfigWatch = cleanupFn;
                    });
                } catch {
                    // Ignore watch setup failures when host settings watch is unavailable.
                }
            }
        }
    }

    return {
        dispose,
        getValues: readValuesSnapshot,
        isValid,
        resetToDefaults,
        root,
        setValues,
        validate,
    };
}

/**
 * @typedef {{ valid: boolean, value: unknown, error: string | null }} ConfigFieldValidationResult
 */

/**
 * @typedef {{
 *   defaultValue: unknown,
 *   enumSet: Set<string> | null,
 *   floatRange: FloatRange | null,
 *   hasEmittedValue: boolean,
 *   hasExplicitDefault: boolean,
 *   inputElement: HTMLInputElement | null,
 *   intRange: IntRange | null,
 *   isOptional: boolean,
 *   lastEmittedValue: unknown,
 *   lastValidation: ConfigFieldValidationResult,
 *   lengthRange: LengthRange | null,
 *   name: string,
 *   primitiveType: string,
 *   readRawValue: () => unknown,
 *   rowElement: HTMLElement,
 *   setError: (message: string | null) => void,
 *   syncResetButton: () => void,
 *   writeControlValue: (value: unknown) => void,
 * }} ConfigFieldRuntime
 */

function appendEmptyStateNode(documentObject, root, emptyState) {
    if (emptyState && typeof emptyState === "object" && "nodeType" in emptyState) {
        const wrapper = createElement(documentObject, "div", {
            className: "skit-config-form-empty",
        });
        wrapper.appendChild(emptyState);
        root.appendChild(wrapper);
        return;
    }
    const text =
        typeof emptyState === "string" && emptyState.length > 0
            ? emptyState
            : "No configurable options.";
    root.appendChild(
        createElement(documentObject, "div", {
            className: "skit-config-form-empty",
            textContent: text,
        })
    );
}

/**
 * Writes `incomingValue` into the field control, validates it, updates `currentValues`,
 * optionally toggles the visual error state, and refreshes the per-field reset button.
 * @param {ConfigFieldRuntime} entry Field runtime descriptor.
 * @param {unknown} incomingValue Candidate field value.
 * @param {Record<string, unknown>} currentValues Mutable internal values map.
 * @param {boolean} showVisualError Whether invalid values should display `.skit-field-error`.
 */
function applyFieldValue(entry, incomingValue, currentValues, showVisualError) {
    entry.writeControlValue(incomingValue);
    const validation = validateRawFieldValue(entry, entry.readRawValue());
    entry.lastValidation = validation;
    entry.setError(showVisualError && !validation.valid ? validation.error : null);
    if (validation.valid) {
        if (validation.value === undefined) {
            delete currentValues[entry.name];
        } else {
            currentValues[entry.name] = validation.value;
        }
        entry.lastEmittedValue = validation.value;
        entry.hasEmittedValue = true;
    } else {
        entry.hasEmittedValue = false;
    }
    entry.syncResetButton();
}

function attachWatchCleanup(watchHandle, isDisposed, registerCleanup) {
    const extractCleanup = (candidate) => {
        if (typeof candidate === "function") {
            return candidate;
        }
        if (candidate && typeof candidate === "object" && typeof candidate.dispose === "function") {
            return () => candidate.dispose();
        }
        return null;
    };
    const syncCleanup = extractCleanup(watchHandle);
    if (syncCleanup !== null) {
        if (isDisposed()) {
            syncCleanup();
        } else {
            registerCleanup(syncCleanup);
        }
        return;
    }
    if (watchHandle && typeof watchHandle === "object" && typeof watchHandle.then === "function") {
        Promise.resolve(watchHandle)
            .then((resolved) => {
                const asyncCleanup = extractCleanup(resolved);
                if (asyncCleanup === null) {
                    return;
                }
                if (isDisposed()) {
                    asyncCleanup();
                } else {
                    registerCleanup(asyncCleanup);
                }
            })
            .catch(() => {});
    }
}

function buildFieldRuntime(documentObject, params) {
    const {
        fieldLabels,
        fieldRule,
        instanceId,
        isDisabled,
        isReadOnly,
        onUserCommit,
        onUserReset,
        showResetButton,
        signal,
    } = params;
    const fieldName = fieldRule.name;
    const primaryArg = resolvePrimaryArg(fieldRule);
    const primitiveType =
        typeof primaryArg?.primitiveType === "string" && primaryArg.primitiveType.length > 0
            ? primaryArg.primitiveType
            : "string";
    const isOptional = primaryArg?.optional === true || fieldRule.minOccurrences === 0;
    const enumValues = Array.isArray(primaryArg?.enumValues)
        ? primaryArg.enumValues.filter((entry) => typeof entry === "string")
        : [];
    const enumSet = primitiveType === "enum" ? new Set(enumValues) : null;
    const intRange = isValidRange(primaryArg?.intRange) ? primaryArg.intRange : null;
    const floatRange = isValidRange(primaryArg?.floatRange) ? primaryArg.floatRange : null;
    const lengthRange = isValidRange(primaryArg?.lengthRange) ? primaryArg.lengthRange : null;
    const { defaultValue, hasExplicitDefault } = resolveDefaultValue(
        primaryArg,
        primitiveType,
        enumValues
    );
    const labelText = resolveFieldLabel(fieldName, fieldLabels);
    const hintText = resolveFieldHint(fieldRule, primaryArg);
    const controlId = `skit-cfg-${instanceId}-${sanitizeIdFragment(fieldName)}`;

    const rowElement = createElement(documentObject, "div", {
        attrs: { "data-config-field": fieldName },
        className: "skit-config-form-field-row",
    });

    /** @type {HTMLButtonElement | null} */
    let resetButton = null;
    /** @type {ConfigFieldRuntime} */
    let runtime;

    if (showResetButton && hasExplicitDefault) {
        resetButton = createButton(documentObject, {
            attrs: { "data-config-form-reset-field": fieldName },
            className: "skit-config-form-field-reset",
            label: "Reset",
            onClick: () => onUserReset(runtime),
            signal,
            size: "xs",
            variant: "ghost",
        });
    }

    if (primitiveType === "bool") {
        let lastBoolInput = Boolean(defaultValue);
        const toggleHandle = createToggle(documentObject, {
            ariaLabel: labelText,
            checked: lastBoolInput,
            description: hintText,
            disabled: isDisabled || isReadOnly,
            label: labelText,
            onChange: (checked) => {
                lastBoolInput = checked;
                onUserCommit(runtime, checked, true);
            },
            signal,
        });
        toggleHandle.button.setAttribute("data-config-control", fieldName);
        if (resetButton !== null) {
            toggleHandle.root.appendChild(resetButton);
        }
        const errorNode = createElement(documentObject, "div", {
            attrs: { role: "alert" },
            className: "skit-field-error",
            hidden: true,
        });
        rowElement.append(toggleHandle.root, errorNode);

        runtime = {
            defaultValue,
            enumSet: null,
            floatRange: null,
            hasEmittedValue: false,
            hasExplicitDefault,
            inputElement: null,
            intRange: null,
            isOptional,
            lastEmittedValue: undefined,
            lastValidation: { error: null, valid: true, value: lastBoolInput },
            lengthRange: null,
            name: fieldName,
            primitiveType,
            readRawValue: () => lastBoolInput,
            rowElement,
            setError(message) {
                const hasError = typeof message === "string" && message.length > 0;
                errorNode.textContent = hasError ? message : "";
                errorNode.hidden = !hasError;
            },
            syncResetButton() {
                if (resetButton !== null) {
                    resetButton.disabled = lastBoolInput === Boolean(defaultValue);
                }
            },
            writeControlValue(nextValue) {
                lastBoolInput = /** @type {boolean} */ (nextValue);
                toggleHandle.setChecked(Boolean(nextValue));
            },
        };
        return runtime;
    }

    if (primitiveType === "enum") {
        let currentEnumRaw = typeof defaultValue === "string" ? defaultValue : "";
        const selectElement = createSelect(documentObject, {
            ariaLabel: labelText,
            attrs: { "data-config-control": fieldName },
            disabled: isDisabled || isReadOnly,
            onChange: (nextValue) => {
                currentEnumRaw = nextValue;
                onUserCommit(runtime, nextValue, true);
            },
            options: enumValues.map((choice) => ({ label: choice, value: choice })),
            signal,
            value: currentEnumRaw,
        });
        const fieldHandle = createField(documentObject, {
            control: selectElement,
            hint: hintText,
            id: controlId,
            label: labelText,
        });
        attachResetButtonToFieldHeader(documentObject, fieldHandle, resetButton);
        rowElement.appendChild(fieldHandle.root);

        runtime = {
            defaultValue,
            enumSet,
            floatRange: null,
            hasEmittedValue: false,
            hasExplicitDefault,
            inputElement: null,
            intRange: null,
            isOptional,
            lastEmittedValue: undefined,
            lastValidation: { error: null, valid: true, value: currentEnumRaw },
            lengthRange: null,
            name: fieldName,
            primitiveType,
            readRawValue: () => currentEnumRaw,
            rowElement,
            setError: fieldHandle.setError,
            syncResetButton() {
                if (resetButton !== null) {
                    resetButton.disabled = currentEnumRaw === defaultValue;
                }
            },
            writeControlValue(nextValue) {
                currentEnumRaw =
                    nextValue === null || nextValue === undefined ? "" : String(nextValue);
                selectElement.value = currentEnumRaw;
            },
        };
        return runtime;
    }

    const inputConfig = buildInputAttributes(primitiveType, intRange, floatRange, lengthRange);
    const inputElement = createInput(documentObject, {
        ariaLabel: labelText,
        attrs: { ...inputConfig.attrs, "data-config-control": fieldName },
        disabled: isDisabled,
        mono: MONO_PRIMITIVE_TYPES.has(primitiveType),
        onChange: (nextValue) => onUserCommit(runtime, nextValue, true),
        onInput: (nextValue) => onUserCommit(runtime, nextValue, false),
        placeholder: inputConfig.placeholder,
        readOnly: isReadOnly,
        signal,
        type: inputConfig.type,
        value: formatValueForInput(defaultValue),
    });
    const fieldHandle = createField(documentObject, {
        control: inputElement,
        hint: hintText,
        id: controlId,
        label: labelText,
    });
    attachResetButtonToFieldHeader(documentObject, fieldHandle, resetButton);
    rowElement.appendChild(fieldHandle.root);

    runtime = {
        defaultValue,
        enumSet: null,
        floatRange,
        hasEmittedValue: false,
        hasExplicitDefault,
        inputElement,
        intRange,
        isOptional,
        lastEmittedValue: undefined,
        lastValidation: { error: null, valid: true, value: defaultValue },
        lengthRange,
        name: fieldName,
        primitiveType,
        readRawValue: () => inputElement.value,
        rowElement,
        setError: fieldHandle.setError,
        syncResetButton() {
            if (resetButton !== null) {
                resetButton.disabled = inputElement.value === formatValueForInput(defaultValue);
            }
        },
        writeControlValue(nextValue) {
            inputElement.value = formatValueForInput(nextValue);
        },
    };
    return runtime;
}

function attachResetButtonToFieldHeader(documentObject, fieldHandle, resetButton) {
    if (resetButton === null) {
        return;
    }
    const header = createElement(documentObject, "div", {
        className: "skit-config-form-field-header",
    });
    const firstChild = fieldHandle.root.childNodes[0] ?? null;
    if (typeof fieldHandle.root.insertBefore === "function") {
        fieldHandle.root.insertBefore(header, firstChild);
    } else {
        fieldHandle.root.appendChild(header);
    }
    header.append(fieldHandle.labelNode, resetButton);
}

/**
 * Builds `<input>` presentation attributes (`type`, `min`, `max`, `step`, `maxlength`,
 * `placeholder`) derived from `primitiveType` and schema constraints.
 * @param {string} primitiveType Lowercase `STRAT-RULESET` primitive type.
 * @param {IntRange | null} intRange Optional integer range.
 * @param {FloatRange | null} floatRange Optional float range.
 * @param {LengthRange | null} lengthRange Optional length range.
 * @returns {{ attrs: Record<string, string>, placeholder: string | undefined, type: "number" | "text" | "url" }}
 */
function buildInputAttributes(primitiveType, intRange, floatRange, lengthRange) {
    /** @type {Record<string, string>} */
    const attrs = {};
    /** @type {"number" | "text" | "url"} */
    let type = "text";
    /** @type {string | undefined} */
    let placeholder;

    if (primitiveType === "int" || primitiveType === "float") {
        type = "number";
        attrs.step = primitiveType === "int" ? "1" : "any";
        const bounds = primitiveType === "int" ? intRange : floatRange;
        if (bounds !== null) {
            attrs.min = String(bounds.min);
            attrs.max = String(bounds.max);
        }
    } else if (primitiveType === "url") {
        type = "url";
        placeholder = "https://example.com";
    } else if (primitiveType === "date") {
        placeholder = "YYYY-MM-DD";
    } else if (primitiveType === "semver") {
        placeholder = "1.0.0";
    } else if (primitiveType === "utc_timestamp") {
        placeholder = "YYYY-MM-DDTHH:MM:SSZ";
    } else if (primitiveType === "entity_id") {
        attrs.maxlength = "10";
    }

    if (lengthRange !== null && Number.isFinite(lengthRange.max) && lengthRange.max >= 0) {
        attrs.maxlength = String(Math.floor(lengthRange.max));
    }

    return { attrs, placeholder, type };
}

function collectOrderedFields(rule, fieldOrder) {
    if (!rule || !Array.isArray(rule.fields)) {
        return [];
    }
    /** @type {Map<string, FieldRule>} */
    const byName = new Map();
    for (const field of rule.fields) {
        if (
            !field ||
            typeof field !== "object" ||
            typeof field.name !== "string" ||
            field.name.length === 0 ||
            FORBIDDEN_FIELD_KEYS.has(field.name) ||
            byName.has(field.name)
        ) {
            continue;
        }
        byName.set(field.name, field);
    }

    /** @type {Array<FieldRule>} */
    const ordered = [];
    /** @type {Set<string>} */
    const added = new Set();
    if (Array.isArray(fieldOrder)) {
        for (const name of fieldOrder) {
            if (typeof name !== "string" || added.has(name)) {
                continue;
            }
            const field = byName.get(name);
            if (field !== undefined) {
                ordered.push(field);
                added.add(name);
            }
        }
    }
    for (const [name, field] of byName.entries()) {
        if (!added.has(name)) {
            ordered.push(field);
        }
    }
    return ordered;
}

function countUnicodeScalars(text) {
    let count = 0;
    for (const _char of text) {
        count += 1;
    }
    return count;
}

function createInstancePrefix() {
    if (typeof globalThis.crypto?.randomUUID === "function") {
        return globalThis.crypto.randomUUID().slice(0, 8);
    }
    return "form";
}

function formatValueForInput(value) {
    if (value === null || value === undefined) {
        return "";
    }
    return String(value);
}

function humanizeFieldName(fieldName) {
    const spaced = fieldName
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ")
        .trim()
        .toLowerCase();
    if (spaced.length === 0) {
        return fieldName;
    }
    return spaced[0].toUpperCase() + spaced.slice(1);
}

/**
 * @param {AbortSignal | null | undefined} signal
 * @returns {signal is AbortSignal}
 */
function isAbortSignalLike(signal) {
    return (
        signal !== null &&
        signal !== undefined &&
        typeof signal === "object" &&
        typeof signal.aborted === "boolean" &&
        typeof signal.addEventListener === "function" &&
        typeof signal.removeEventListener === "function"
    );
}

function isForbiddenBidiOrControlCodePoint(codePoint) {
    return (
        codePoint <= 0x20 ||
        codePoint === 0x7f ||
        codePoint === 0x061c ||
        codePoint === 0x200e ||
        codePoint === 0x200f ||
        (codePoint >= 0x202a && codePoint <= 0x202e) ||
        (codePoint >= 0x2066 && codePoint <= 0x2069)
    );
}

function isValidGregorianDateParts(year, month, day) {
    if (month < 1 || month > 12 || day < 1) {
        return false;
    }
    let maxDay = DAYS_IN_MONTH[month - 1];
    if (month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) {
        maxDay = 29;
    }
    return day <= maxDay;
}

function isValidHttpUrl(raw) {
    if (!raw.startsWith("http://") && !raw.startsWith("https://")) {
        return false;
    }
    if (utf8ByteLength(raw) > MAX_URL_BYTES) {
        return false;
    }
    for (const ch of raw) {
        const codePoint = ch.codePointAt(0);
        if (codePoint === undefined || codePoint === 0x5c || isForbiddenBidiOrControlCodePoint(codePoint)) {
            return false;
        }
    }
    const afterScheme = raw.startsWith("https://") ? raw.slice(8) : raw.slice(7);
    const authorityEnd = findFirstDelimiterIndex(afterScheme);
    const authority = authorityEnd < 0 ? afterScheme : afterScheme.slice(0, authorityEnd);
    if (authority.length === 0 || authority.includes("@") || !hasValidOptionalPort(authority)) {
        return false;
    }
    try {
        const parsed = new URL(raw);
        if (
            (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
            parsed.username.length > 0 ||
            parsed.password.length > 0 ||
            parsed.hostname.length === 0
        ) {
            return false;
        }
        return true;
    } catch {
        return false;
    }
}

function hasValidOptionalPort(authority) {
    let portSeparator = -1;
    if (authority.startsWith("[")) {
        const closingBracket = authority.indexOf("]");
        if (closingBracket < 2) {
            return false;
        }
        if (closingBracket === authority.length - 1) {
            return true;
        }
        if (authority[closingBracket + 1] !== ":") {
            return false;
        }
        portSeparator = closingBracket + 1;
    } else {
        const firstColon = authority.indexOf(":");
        if (firstColon < 0) {
            return true;
        }
        if (authority.indexOf(":", firstColon + 1) >= 0) {
            return false;
        }
        portSeparator = firstColon;
    }
    const portText = authority.slice(portSeparator + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(portText)) {
        return false;
    }
    return Number.parseInt(portText, 10) <= 65535;
}

function findFirstDelimiterIndex(text) {
    for (let index = 0; index < text.length; index += 1) {
        const code = text.charCodeAt(index);
        if (code === 0x2f || code === 0x3f || code === 0x23) {
            return index;
        }
    }
    return -1;
}

function isValidIdent(raw) {
    if (raw.length === 0 || raw.length > MAX_DIRECTIVE_LENGTH) {
        return false;
    }
    const parts = raw.split("::");
    if (parts.length > 2) {
        return false;
    }
    for (const part of parts) {
        if (!DIRECTIVE_SEGMENT_PATTERN.test(part)) {
            return false;
        }
    }
    return true;
}

function isValidNodeAddress(raw) {
    if (raw.length === 0) {
        return false;
    }
    const segments = raw.split(":");
    if (segments.length - 1 > MAX_ADDRESS_DEPTH || !ENTITY_ID_PATTERN.test(segments[0])) {
        return false;
    }
    for (let index = 1; index < segments.length; index += 1) {
        if (!BLOCK_ID_PATTERN.test(segments[index])) {
            return false;
        }
    }
    return true;
}

function isValidRange(candidate) {
    return (
        candidate !== null &&
        candidate !== undefined &&
        typeof candidate === "object" &&
        Number.isFinite(candidate.min) &&
        Number.isFinite(candidate.max)
    );
}

function isValidSemver(raw) {
    if (raw.length === 0 || raw.length > MAX_SEMVER_LENGTH) {
        return false;
    }
    const plusParts = raw.split("+");
    if (plusParts.length > 2) {
        return false;
    }
    const buildMeta = plusParts.length === 2 ? plusParts[1] : null;
    if (buildMeta !== null) {
        if (buildMeta.length === 0) {
            return false;
        }
        for (const segment of buildMeta.split(".")) {
            if (!SEMVER_IDENT_PATTERN.test(segment)) {
                return false;
            }
        }
    }

    const coreAndPre = plusParts[0];
    const dashIndex = coreAndPre.indexOf("-");
    const core = dashIndex < 0 ? coreAndPre : coreAndPre.slice(0, dashIndex);
    const prerelease = dashIndex < 0 ? null : coreAndPre.slice(dashIndex + 1);

    const coreSegments = core.split(".");
    if (coreSegments.length !== 3) {
        return false;
    }
    for (const segment of coreSegments) {
        if (!SEMVER_CORE_SEGMENT_PATTERN.test(segment) || segment.length > 20) {
            return false;
        }
        if (segment.length === 20 && BigInt(segment) > MAX_U64_DECIMAL) {
            return false;
        }
    }

    if (prerelease !== null) {
        if (prerelease.length === 0) {
            return false;
        }
        for (const segment of prerelease.split(".")) {
            if (!SEMVER_IDENT_PATTERN.test(segment)) {
                return false;
            }
            if (
                SEMVER_DIGITS_ONLY_PATTERN.test(segment) &&
                !SEMVER_CORE_SEGMENT_PATTERN.test(segment)
            ) {
                return false;
            }
        }
    }
    return true;
}

/**
 * Normalizes `bindSettings.bucket` onto the canonical settings scope buckets.
 * @param {UiConfigFormBinding} binding Bound settings configuration.
 * @returns {"device" | "vault_local" | "vault_shared"}
 */
function resolveBoundSettingsBucket(binding) {
    if (binding.bucket === "vault_shared" || binding.bucket === "vault_local") {
        return binding.bucket;
    }
    return "device";
}

function resolveDebounceMs(rawValue) {
    return typeof rawValue === "number" && Number.isFinite(rawValue) && rawValue > 0
        ? Math.floor(rawValue)
        : 0;
}

function resolveDefaultValue(primaryArg, primitiveType, enumValues) {
    const rawDefault = primaryArg?.defaultValue;
    if (rawDefault !== null && rawDefault !== undefined) {
        if (typeof rawDefault === "object" && Object.hasOwn(rawDefault, "value")) {
            return { defaultValue: rawDefault.value, hasExplicitDefault: true };
        }
        return { defaultValue: rawDefault, hasExplicitDefault: true };
    }
    if (primitiveType === "bool") {
        return { defaultValue: false, hasExplicitDefault: false };
    }
    if (primitiveType === "enum") {
        return { defaultValue: enumValues[0] ?? "", hasExplicitDefault: false };
    }
    if (primitiveType === "int" || primitiveType === "float") {
        return { defaultValue: undefined, hasExplicitDefault: false };
    }
    return { defaultValue: "", hasExplicitDefault: false };
}

function resolveFieldHint(fieldRule, primaryArg) {
    if (typeof fieldRule.description === "string" && fieldRule.description.length > 0) {
        return fieldRule.description;
    }
    if (typeof primaryArg?.description === "string" && primaryArg.description.length > 0) {
        return primaryArg.description;
    }
    return undefined;
}

function resolveFieldLabel(fieldName, fieldLabels) {
    if (
        fieldLabels &&
        typeof fieldLabels === "object" &&
        !FORBIDDEN_FIELD_KEYS.has(fieldName) &&
        Object.hasOwn(fieldLabels, fieldName) &&
        typeof fieldLabels[fieldName] === "string" &&
        fieldLabels[fieldName].length > 0
    ) {
        return fieldLabels[fieldName];
    }
    return humanizeFieldName(fieldName);
}

function resolvePrimaryArg(fieldRule) {
    if (Array.isArray(fieldRule.fixedArgs) && fieldRule.fixedArgs.length > 0) {
        return fieldRule.fixedArgs[0];
    }
    return fieldRule.restArg ?? null;
}

function resolveTargetRule(options) {
    if (options.blockRule && typeof options.blockRule === "object" && Array.isArray(options.blockRule.fields)) {
        return options.blockRule;
    }
    const directive = typeof options.directive === "string" ? options.directive.trim() : "";
    const schema = options.activeSchema;
    if (directive.length === 0 || !schema || typeof schema !== "object") {
        return null;
    }
    if (Array.isArray(schema.blockRules)) {
        const directMatch = schema.blockRules.find(
            (rule) => rule && typeof rule === "object" && rule.directive === directive
        );
        if (directMatch) {
            return directMatch;
        }
    }
    if (Array.isArray(schema.rulesets)) {
        for (const ruleset of schema.rulesets) {
            const nestedBlockRules = /** @type {{ blockRules?: ReadonlyArray<BlockRule> }} */ (
                ruleset
            )?.blockRules;
            if (!Array.isArray(nestedBlockRules)) {
                continue;
            }
            const nestedMatch = nestedBlockRules.find(
                (rule) => rule && typeof rule === "object" && rule.directive === directive
            );
            if (nestedMatch) {
                return nestedMatch;
            }
        }
    }
    if (Array.isArray(schema.entityRules)) {
        const entityMatch = schema.entityRules.find(
            (rule) => rule && typeof rule === "object" && rule.directive === directive
        );
        if (entityMatch) {
            return entityMatch;
        }
    }
    if (Array.isArray(schema.subBlockRules)) {
        const subMatch = schema.subBlockRules.find(
            (rule) => rule && typeof rule === "object" && rule.directive === directive
        );
        if (subMatch) {
            return subMatch;
        }
    }
    return null;
}

function sanitizeIdFragment(rawName) {
    return rawName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48);
}

function utf8ByteLength(text) {
    let bytes = 0;
    for (const ch of text) {
        const codePoint = ch.codePointAt(0) ?? 0;
        if (codePoint <= 0x7f) {
            bytes += 1;
        } else if (codePoint <= 0x7ff) {
            bytes += 2;
        } else if (codePoint <= 0xffff) {
            bytes += 3;
        } else {
            bytes += 4;
        }
    }
    return bytes;
}

function validateLengthBounds(measured, lengthRange, unitLabel) {
    if (lengthRange === null) {
        return null;
    }
    if (measured < lengthRange.min) {
        return `Must be at least ${lengthRange.min} ${unitLabel}.`;
    }
    if (measured > lengthRange.max) {
        return `Must be at most ${lengthRange.max} ${unitLabel}.`;
    }
    return null;
}

/**
 * Validates a raw control value against `entry`'s `STRAT-RULESET 0.5.0` primitive type and bounds.
 * @param {ConfigFieldRuntime} entry Field runtime descriptor.
 * @param {unknown} rawValue Raw value read from the field control.
 * @returns {ConfigFieldValidationResult}
 */
function validateRawFieldValue(entry, rawValue) {
    const type = entry.primitiveType;
    if (type === "bool") {
        if (typeof rawValue !== "boolean") {
            return { error: "Expected a boolean value.", valid: false, value: undefined };
        }
        return { error: null, valid: true, value: rawValue };
    }

    const text = rawValue === null || rawValue === undefined ? "" : String(rawValue);
    if (type === "enum") {
        if (text.length === 0 && entry.isOptional) {
            return { error: null, valid: true, value: undefined };
        }
        if (entry.enumSet !== null && entry.enumSet.has(text)) {
            return { error: null, valid: true, value: text };
        }
        return { error: "Select a valid option.", valid: false, value: undefined };
    }

    if (type === "string" || type === "any_scalar") {
        if (text.length === 0 && entry.isOptional) {
            return { error: null, valid: true, value: "" };
        }
        const lengthError = validateLengthBounds(
            countUnicodeScalars(text),
            entry.lengthRange,
            "characters"
        );
        if (lengthError !== null) {
            return { error: lengthError, valid: false, value: undefined };
        }
        return { error: null, valid: true, value: text };
    }

    const trimmed = text.trim();
    if (trimmed.length === 0) {
        if (entry.isOptional) {
            return { error: null, valid: true, value: undefined };
        }
        return { error: "This field is required.", valid: false, value: undefined };
    }

    if (type === "int") {
        if (!INT_PATTERN.test(trimmed)) {
            return { error: "Enter a whole integer.", valid: false, value: undefined };
        }
        const parsed = Number.parseInt(trimmed, 10);
        if (!Number.isSafeInteger(parsed)) {
            return { error: "Integer value is out of range.", valid: false, value: undefined };
        }
        if (entry.intRange !== null && (parsed < entry.intRange.min || parsed > entry.intRange.max)) {
            return {
                error: `Enter an integer between ${entry.intRange.min} and ${entry.intRange.max}.`,
                valid: false,
                value: undefined,
            };
        }
        return { error: null, valid: true, value: parsed };
    }

    if (type === "float") {
        if (!FLOAT_PATTERN.test(trimmed)) {
            return { error: "Enter a valid number.", valid: false, value: undefined };
        }
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) {
            return { error: "Enter a finite number.", valid: false, value: undefined };
        }
        if (
            entry.floatRange !== null &&
            (parsed < entry.floatRange.min || parsed > entry.floatRange.max)
        ) {
            return {
                error: `Enter a number between ${entry.floatRange.min} and ${entry.floatRange.max}.`,
                valid: false,
                value: undefined,
            };
        }
        return { error: null, valid: true, value: parsed };
    }

    if (type === "ident") {
        if (!isValidIdent(trimmed)) {
            return { error: "Enter a valid identifier.", valid: false, value: undefined };
        }
        const lengthError = validateLengthBounds(trimmed.length, entry.lengthRange, "bytes");
        if (lengthError !== null) {
            return { error: lengthError, valid: false, value: undefined };
        }
        return { error: null, valid: true, value: trimmed };
    }

    if (type === "url") {
        if (!isValidHttpUrl(trimmed)) {
            return {
                error: "Enter a valid http:// or https:// URL without credentials.",
                valid: false,
                value: undefined,
            };
        }
        const lengthError = validateLengthBounds(
            utf8ByteLength(trimmed),
            entry.lengthRange,
            "bytes"
        );
        if (lengthError !== null) {
            return { error: lengthError, valid: false, value: undefined };
        }
        return { error: null, valid: true, value: trimmed };
    }

    if (type === "date") {
        const match = DATE_PATTERN.exec(trimmed);
        if (
            match === null ||
            !isValidGregorianDateParts(
                Number.parseInt(match[1], 10),
                Number.parseInt(match[2], 10),
                Number.parseInt(match[3], 10)
            )
        ) {
            return { error: "Enter a valid YYYY-MM-DD date.", valid: false, value: undefined };
        }
        return { error: null, valid: true, value: trimmed };
    }

    if (type === "semver") {
        if (!isValidSemver(trimmed)) {
            return { error: "Enter a valid SemVer 2.0.0 version.", valid: false, value: undefined };
        }
        return { error: null, valid: true, value: trimmed };
    }

    if (type === "utc_timestamp") {
        const match = UTC_TIMESTAMP_PATTERN.exec(trimmed);
        if (match === null) {
            return {
                error: "Enter a valid YYYY-MM-DDTHH:MM:SSZ UTC timestamp.",
                valid: false,
                value: undefined,
            };
        }
        const year = Number.parseInt(match[1], 10);
        const month = Number.parseInt(match[2], 10);
        const day = Number.parseInt(match[3], 10);
        const hour = Number.parseInt(match[4], 10);
        const minute = Number.parseInt(match[5], 10);
        const second = Number.parseInt(match[6], 10);
        if (
            !isValidGregorianDateParts(year, month, day) ||
            hour > 23 ||
            minute > 59 ||
            second > 59
        ) {
            return {
                error: "Enter a valid YYYY-MM-DDTHH:MM:SSZ UTC timestamp.",
                valid: false,
                value: undefined,
            };
        }
        return { error: null, valid: true, value: trimmed };
    }

    if (type === "entity_id") {
        if (!ENTITY_ID_PATTERN.test(trimmed)) {
            return { error: "Enter a 10-character Base62 entity ID.", valid: false, value: undefined };
        }
        return { error: null, valid: true, value: trimmed };
    }

    if (type === "node_address") {
        if (!isValidNodeAddress(trimmed)) {
            return { error: "Enter a valid canonical node address.", valid: false, value: undefined };
        }
        return { error: null, valid: true, value: trimmed };
    }

    return { error: null, valid: true, value: text };
}
