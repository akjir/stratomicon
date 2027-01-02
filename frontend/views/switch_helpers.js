// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared accessibility and backward-compatibility helpers for `role="switch"` pill toggle buttons.
 *
 * Bridges `<button type="button" role="switch" class="skit-toggle">` elements with `.checked`
 * property reads/writes and `"change"` events so keyboard/pointer interactions and existing
 * programmatic callers behave consistently.
 */

const ENHANCED_SWITCHES = new WeakSet();
/** @type {WeakMap<object, (nextChecked: boolean) => void>} */
const ON_SET_CHECKED_BY_SWITCH = new WeakMap();

/**
 * Enhances a `role="switch"` button with `.checked` reflection and binds click/change handlers
 * cleanly through `bindListener`.
 * @param {HTMLElement | null | undefined} switchElement Switch button or legacy checkbox element.
 * @param {(checked: boolean, event?: Event) => void} onChange Invoked on user or synthetic change.
 * @param {((target: any, eventName: string, handler: Function, capture?: boolean) => void) | null} [bindListener] Optional scoped listener binder.
 */
export function bindSwitchElement(switchElement, onChange, bindListener = null) {
    if (!switchElement || typeof onChange !== "function") {
        return;
    }
    enhanceSwitchElement(switchElement);
    const attach =
        typeof bindListener === "function"
            ? bindListener
            : (target, eventName, handler) => {
                  target?.addEventListener?.(eventName, handler);
              };

    if (!isNativeCheckboxInput(switchElement)) {
        attach(switchElement, "click", () => {
            const button = /** @type {HTMLButtonElement & { checked?: boolean }} */ (switchElement);
            if (button.disabled) {
                return;
            }
            button.checked = !Boolean(button.checked);
            dispatchSwitchChangeEvent(button);
        });
    }

    attach(switchElement, "change", (event) => {
        const control = /** @type {HTMLElement & { checked?: boolean }} */ (switchElement);
        onChange(Boolean(control.checked), event);
    });
}

/**
 * Idempotently defines an own `.checked` getter/setter backed by `aria-checked` on a
 * `role="switch"` button element so code reading or assigning `.checked` stays synchronized.
 * @param {HTMLElement | null | undefined} switchElement Switch button or legacy checkbox element.
 * @param {{ onSetChecked?: (nextChecked: boolean) => void }} [options] Optional sync callback for wrapped `createToggle` handles.
 * @returns {HTMLElement | null | undefined}
 */
export function enhanceSwitchElement(switchElement, options = {}) {
    if (!switchElement || typeof switchElement !== "object") {
        return switchElement;
    }
    if (isNativeCheckboxInput(switchElement)) {
        return switchElement;
    }
    if (typeof options?.onSetChecked === "function") {
        ON_SET_CHECKED_BY_SWITCH.set(switchElement, options.onSetChecked);
    }
    if (ENHANCED_SWITCHES.has(switchElement)) {
        return switchElement;
    }

    const rawAriaChecked = switchElement.getAttribute?.("aria-checked");
    const initialChecked =
        rawAriaChecked === "true" ||
        (rawAriaChecked !== "false" &&
            Boolean(/** @type {{ checked?: unknown }} */ (switchElement).checked));
    switchElement.setAttribute?.("aria-checked", String(initialChecked));

    Object.defineProperty(switchElement, "checked", {
        configurable: true,
        enumerable: true,
        get() {
            return switchElement.getAttribute?.("aria-checked") === "true";
        },
        set(nextValue) {
            const normalized = Boolean(nextValue);
            switchElement.setAttribute?.("aria-checked", String(normalized));
            const syncHandler = ON_SET_CHECKED_BY_SWITCH.get(switchElement);
            if (typeof syncHandler === "function") {
                syncHandler(normalized);
            }
        },
    });
    ENHANCED_SWITCHES.add(switchElement);
    return switchElement;
}

/**
 * Synchronizes `disabled` and `aria-disabled` attributes on a switch control cleanly.
 * @param {HTMLElement | null | undefined} switchElement Switch button or legacy checkbox element.
 * @param {boolean} disabled Whether the control is disabled.
 */
export function syncSwitchDisabled(switchElement, disabled) {
    if (!switchElement) {
        return;
    }
    const isDisabled = Boolean(disabled);
    const control = /** @type {HTMLButtonElement} */ (switchElement);
    control.disabled = isDisabled;
    if (isDisabled) {
        control.setAttribute?.("aria-disabled", "true");
    } else {
        control.removeAttribute?.("aria-disabled");
    }
}

/**
 * Dispatches a bubbling `"change"` event safely in both real DOM and Node mock DOM environments.
 * @param {HTMLElement} switchElement Target switch element.
 */
function dispatchSwitchChangeEvent(switchElement) {
    if (typeof switchElement.dispatchEvent !== "function") {
        return;
    }
    const event =
        typeof Event === "function"
            ? new Event("change", { bubbles: true })
            : /** @type {Event} */ (/** @type {unknown} */ ({ bubbles: true, type: "change" }));
    switchElement.dispatchEvent(event);
}

/**
 * Returns true when `element` is a native `<input type="checkbox">` element.
 * @param {HTMLElement} element Candidate control element.
 * @returns {boolean}
 */
function isNativeCheckboxInput(element) {
    return (
        String(element.tagName ?? "").toUpperCase() === "INPUT" &&
        String(/** @type {HTMLInputElement} */ (element).type ?? "").toLowerCase() === "checkbox"
    );
}
