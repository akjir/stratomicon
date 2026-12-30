// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained sandbox `.skit-*` safe-DOM UI component factory (`context.ui.components`).
 * Captures zero module-level bindings so `createSandboxComponents.toString()` executes directly
 * inside isolated `<iframe sandbox="allow-scripts">` documents.
 */

/**
 * Builds the frozen `context.ui.components` namespace containing all 21 safe-DOM `.skit-*` builders.
 * @param {{
 *   appendSafeChildren: (doc: any, parent: any, children: any) => void,
 *   appendSlot: (doc: any, parent: any, tagName: string, className: string, children: any) => void,
 *   appendTextElement: (doc: any, parent: any, tagName: string, className: string, text: any) => void,
 *   attachListener: (target: any, eventType: string, handler: any, signal?: any, extraOptions?: any) => void,
 *   buildRequiredAttrs: (opts: any, baseAttrs?: Record<string, string>) => Record<string, string>,
 *   clampNumber: (value: number, minimum: number, maximum: number) => number,
 *   composeClasses: (...inputs: any[]) => string,
 *   createSafeElement: (doc: any, tagName: string, opts?: any) => any,
 *   filterStringAttrs: (attrs: any, requiredAttrs?: any) => Record<string, string>,
 *   hasNonEmptyString: (value: unknown) => boolean,
 *   isDomNode: (candidate: unknown) => boolean,
 *   linkAbortSignal: (signal: any, onAbort: () => void) => { alreadyAborted: boolean, unlink: () => void },
 *   lookupClass: (table: Record<string, string>, key: any, fallback: string) => string,
 *   mergeSafeAttrs: (opts: any, requiredAttrs: Record<string, string>) => Record<string, string>,
 *   readBoundingRect: (element: any) => { height: number, width: number } | null,
 *   replaceChildrenSafe: (doc: any, parent: any, children: any) => void,
 *   resolveDocAndOptions: (firstArg: any, secondArg: any) => { doc: any, opts: any },
 * }} domHelpers Shared safe-DOM helper primitives from `createSandboxDomAndTheme`.
 */
export function createSandboxComponents(domHelpers) {
    const {
        appendSafeChildren,
        appendSlot,
        appendTextElement,
        attachListener,
        buildRequiredAttrs,
        clampNumber,
        composeClasses,
        createSafeElement,
        filterStringAttrs,
        hasNonEmptyString,
        isDomNode,
        linkAbortSignal,
        lookupClass,
        mergeSafeAttrs,
        readBoundingRect,
        replaceChildrenSafe,
        resolveDocAndOptions,
    } = domHelpers;

    const ALLOWED_INPUT_TYPES = new Set(["email", "number", "password", "search", "text", "url"]);
    const BADGE_TONES = Object.freeze({
        accent: "skit-badge-accent",
        danger: "skit-badge-danger",
        neutral: "",
        success: "skit-badge-success",
        template: "skit-badge-template",
        warn: "skit-badge-warn",
    });
    const BANNER_TONES = Object.freeze({
        danger: "skit-banner-danger",
        info: "skit-banner-info",
        success: "skit-banner-success",
        warn: "skit-banner-warn",
    });
    const BUTTON_VARIANTS = Object.freeze({
        danger: "skit-btn-danger",
        "danger-solid": "skit-btn-danger-solid",
        default: "",
        ghost: "skit-btn-ghost",
        "ghost-danger": "skit-btn-ghost skit-btn-ghost-danger",
        primary: "skit-btn-primary",
        solid: "skit-btn-solid",
    });
    const CARD_PADDINGS = Object.freeze({ md: "", none: "skit-card-flush", sm: "skit-card-sm" });
    const PROGRESS_TONES = Object.freeze({
        accent: "",
        danger: "skit-progress-danger",
        success: "skit-progress-success",
        warn: "skit-progress-warn",
    });
    const PROGRESS_TONE_CLASSES = Object.freeze([
        "skit-progress-danger",
        "skit-progress-success",
        "skit-progress-warn",
    ]);
    const SURFACE_PLANES = Object.freeze({
        chrome: "skit-surface-chrome",
        contained: "skit-surface-contained",
        surface: "skit-surface-base",
        workspace: "skit-surface-workspace",
    });

    const BLOCK_ID_PATTERN = /^[0-9A-Za-z_-]{1,64}$/;
    const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
    const DAYS_IN_MONTH = Object.freeze([31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]);
    const DIRECTIVE_SEGMENT_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;
    const ENTITY_ID_PATTERN = /^[0-9A-Za-z]{10}$/;
    const FLOAT_PATTERN = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;
    const FORBIDDEN_FIELD_KEYS = new Set(["__proto__", "constructor", "prototype"]);
    const INT_PATTERN = /^-?(?:0|[1-9][0-9]*)$/;
    const MAX_U64_DECIMAL = 18446744073709551615n;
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
    const UTC_TIMESTAMP_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/;

    const resolveAnimationFrameHost = (doc) => {
        const viewObject = doc?.defaultView ?? null;
        if (typeof viewObject?.requestAnimationFrame === "function") {
            return viewObject;
        }
        if (typeof globalThis !== "undefined" && typeof globalThis.requestAnimationFrame === "function") {
            return globalThis;
        }
        return null;
    };

    const attachOptionalResizeObserver = (doc, target, onResize) => {
        const ResizeObserverCtor =
            doc?.defaultView?.ResizeObserver ??
            (typeof globalThis !== "undefined" ? globalThis.ResizeObserver : null);
        if (typeof ResizeObserverCtor !== "function") {
            return null;
        }
        try {
            const observer = new ResizeObserverCtor(onResize);
            observer.observe(target);
            return observer;
        } catch {
            // Ignore ResizeObserver restrictions in minimal environments.
            return null;
        }
    };

    const buildVirtualEmptyNode = (doc, emptyState, className) => {
        if (hasNonEmptyString(emptyState)) {
            return createSafeElement(doc, "div", { className, hidden: true, textContent: emptyState });
        }
        if (isDomNode(emptyState)) {
            const wrapper = createSafeElement(doc, "div", { className, hidden: true });
            wrapper.appendChild(emptyState);
            return wrapper;
        }
        return null;
    };

    const reconcileViewportNodes = (doc, viewport, desiredNodes, fullRebuild) => {
        if (fullRebuild || viewport.childNodes.length === 0 || typeof viewport.insertBefore !== "function") {
            const fragment = doc.createDocumentFragment();
            for (const node of desiredNodes) {
                fragment.appendChild(node);
            }
            viewport.replaceChildren(fragment);
            return;
        }
        const desiredSet = new Set(desiredNodes);
        for (const existing of [...viewport.childNodes]) {
            if (!desiredSet.has(existing)) {
                viewport.removeChild(existing);
            }
        }
        for (let index = 0; index < desiredNodes.length; index += 1) {
            const desiredNode = desiredNodes[index];
            const currentAtIndex = viewport.childNodes[index] ?? null;
            if (currentAtIndex === desiredNode) {
                continue;
            }
            viewport.insertBefore(desiredNode, currentAtIndex);
        }
    };

    const countUnicodeScalars = (text) => {
        let count = 0;
        for (const _ch of text) {
            count += 1;
        }
        return count;
    };

    const utf8ByteLength = (text) => {
        let bytes = 0;
        for (const ch of text) {
            const cp = ch.codePointAt(0) ?? 0;
            bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
        }
        return bytes;
    };

    const isValidRange = (candidate) =>
        Boolean(candidate && typeof candidate === "object" && Number.isFinite(candidate.min) && Number.isFinite(candidate.max));

    const isValidGregorianDate = (year, month, day) => {
        if (month < 1 || month > 12 || day < 1) {
            return false;
        }
        let maxDay = DAYS_IN_MONTH[month - 1];
        if (month === 2 && ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0)) {
            maxDay = 29;
        }
        return day <= maxDay;
    };

    const isValidHttpUrl = (raw) => {
        if ((!raw.startsWith("http://") && !raw.startsWith("https://")) || utf8ByteLength(raw) > 2048) {
            return false;
        }
        for (const ch of raw) {
            const cp = ch.codePointAt(0);
            if (
                cp === undefined ||
                cp <= 0x20 ||
                cp === 0x5c ||
                cp === 0x7f ||
                cp === 0x061c ||
                cp === 0x200e ||
                cp === 0x200f ||
                (cp >= 0x202a && cp <= 0x202e) ||
                (cp >= 0x2066 && cp <= 0x2069)
            ) {
                return false;
            }
        }
        const afterScheme = raw.startsWith("https://") ? raw.slice(8) : raw.slice(7);
        let authorityEnd = -1;
        for (let idx = 0; idx < afterScheme.length; idx += 1) {
            const code = afterScheme.charCodeAt(idx);
            if (code === 0x2f || code === 0x3f || code === 0x23) {
                authorityEnd = idx;
                break;
            }
        }
        const authority = authorityEnd < 0 ? afterScheme : afterScheme.slice(0, authorityEnd);
        if (authority.length === 0 || authority.includes("@")) {
            return false;
        }
        let portSeparator = -1;
        if (authority.startsWith("[")) {
            const closingBracket = authority.indexOf("]");
            if (closingBracket < 2) {
                return false;
            }
            if (closingBracket < authority.length - 1) {
                if (authority[closingBracket + 1] !== ":") {
                    return false;
                }
                portSeparator = closingBracket + 1;
            }
        } else {
            const firstColon = authority.indexOf(":");
            if (firstColon >= 0) {
                if (authority.indexOf(":", firstColon + 1) >= 0) {
                    return false;
                }
                portSeparator = firstColon;
            }
        }
        if (portSeparator >= 0) {
            const portText = authority.slice(portSeparator + 1);
            if (!/^[1-9][0-9]{0,4}$/.test(portText) || Number.parseInt(portText, 10) > 65535) {
                return false;
            }
        }
        try {
            const parsed = new URL(raw);
            return (
                (parsed.protocol === "http:" || parsed.protocol === "https:") &&
                parsed.username.length === 0 &&
                parsed.password.length === 0 &&
                parsed.hostname.length > 0
            );
        } catch {
            return false;
        }
    };

    const isValidIdent = (raw) => {
        if (raw.length === 0 || raw.length > 64) {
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
    };

    const isValidNodeAddress = (raw) => {
        if (raw.length === 0) {
            return false;
        }
        const segments = raw.split(":");
        if (segments.length - 1 > 7 || !ENTITY_ID_PATTERN.test(segments[0])) {
            return false;
        }
        for (let idx = 1; idx < segments.length; idx += 1) {
            if (!BLOCK_ID_PATTERN.test(segments[idx])) {
                return false;
            }
        }
        return true;
    };

    const isValidSemver = (raw) => {
        if (raw.length === 0 || raw.length > 128) {
            return false;
        }
        const plusParts = raw.split("+");
        if (plusParts.length > 2) {
            return false;
        }
        if (plusParts.length === 2) {
            if (plusParts[1].length === 0) {
                return false;
            }
            for (const segment of plusParts[1].split(".")) {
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
                if (SEMVER_DIGITS_ONLY_PATTERN.test(segment) && !SEMVER_CORE_SEGMENT_PATTERN.test(segment)) {
                    return false;
                }
            }
        }
        return true;
    };

    const resolveTargetConfigRule = (opts) => {
        if (opts.blockRule && typeof opts.blockRule === "object" && Array.isArray(opts.blockRule.fields)) {
            return opts.blockRule;
        }
        const directive = typeof opts.directive === "string" ? opts.directive.trim() : "";
        const schema = opts.activeSchema;
        if (directive.length === 0 || !schema || typeof schema !== "object") {
            return null;
        }
        if (Array.isArray(schema.blockRules)) {
            const match = schema.blockRules.find((rule) => rule && typeof rule === "object" && rule.directive === directive);
            if (match) {
                return match;
            }
        }
        if (Array.isArray(schema.rulesets)) {
            for (const ruleset of schema.rulesets) {
                if (!Array.isArray(ruleset?.blockRules)) {
                    continue;
                }
                const nested = ruleset.blockRules.find((rule) => rule && typeof rule === "object" && rule.directive === directive);
                if (nested) {
                    return nested;
                }
            }
        }
        for (const listKey of ["entityRules", "subBlockRules"]) {
            if (Array.isArray(schema[listKey])) {
                const fallback = schema[listKey].find((rule) => rule && typeof rule === "object" && rule.directive === directive);
                if (fallback) {
                    return fallback;
                }
            }
        }
        return null;
    };

    const validateConfigFieldValue = (entry, rawValue) => {
        const type = entry.primitiveType;
        if (type === "bool") {
            return typeof rawValue === "boolean"
                ? { error: null, valid: true, value: rawValue }
                : { error: "Expected a boolean value.", valid: false, value: undefined };
        }
        const text = rawValue === null || rawValue === undefined ? "" : String(rawValue);
        if (type === "enum") {
            if (text.length === 0 && entry.isOptional) {
                return { error: null, valid: true, value: undefined };
            }
            return entry.enumSet !== null && entry.enumSet.has(text)
                ? { error: null, valid: true, value: text }
                : { error: "Select a valid option.", valid: false, value: undefined };
        }
        const checkBounds = (measured, unit) => {
            if (entry.lengthRange === null) {
                return null;
            }
            if (measured < entry.lengthRange.min) {
                return `Must be at least ${entry.lengthRange.min} ${unit}.`;
            }
            if (measured > entry.lengthRange.max) {
                return `Must be at most ${entry.lengthRange.max} ${unit}.`;
            }
            return null;
        };
        if (type === "string" || type === "any_scalar") {
            if (text.length === 0 && entry.isOptional) {
                return { error: null, valid: true, value: "" };
            }
            const err = checkBounds(countUnicodeScalars(text), "characters");
            return err ? { error: err, valid: false, value: undefined } : { error: null, valid: true, value: text };
        }
        const trimmed = text.trim();
        if (trimmed.length === 0) {
            return entry.isOptional
                ? { error: null, valid: true, value: undefined }
                : { error: "This field is required.", valid: false, value: undefined };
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
            if (entry.floatRange !== null && (parsed < entry.floatRange.min || parsed > entry.floatRange.max)) {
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
            const err = checkBounds(trimmed.length, "bytes");
            return err ? { error: err, valid: false, value: undefined } : { error: null, valid: true, value: trimmed };
        }
        if (type === "url") {
            if (!isValidHttpUrl(trimmed)) {
                return {
                    error: "Enter a valid http:// or https:// URL without credentials.",
                    valid: false,
                    value: undefined,
                };
            }
            const err = checkBounds(utf8ByteLength(trimmed), "bytes");
            return err ? { error: err, valid: false, value: undefined } : { error: null, valid: true, value: trimmed };
        }
        if (type === "date") {
            const match = DATE_PATTERN.exec(trimmed);
            if (
                match === null ||
                !isValidGregorianDate(Number.parseInt(match[1], 10), Number.parseInt(match[2], 10), Number.parseInt(match[3], 10))
            ) {
                return { error: "Enter a valid YYYY-MM-DD date.", valid: false, value: undefined };
            }
            return { error: null, valid: true, value: trimmed };
        }
        if (type === "semver") {
            return isValidSemver(trimmed)
                ? { error: null, valid: true, value: trimmed }
                : { error: "Enter a valid SemVer 2.0.0 version.", valid: false, value: undefined };
        }
        if (type === "utc_timestamp") {
            const match = UTC_TIMESTAMP_PATTERN.exec(trimmed);
            if (
                match === null ||
                !isValidGregorianDate(Number.parseInt(match[1], 10), Number.parseInt(match[2], 10), Number.parseInt(match[3], 10)) ||
                Number.parseInt(match[4], 10) > 23 ||
                Number.parseInt(match[5], 10) > 59 ||
                Number.parseInt(match[6], 10) > 59
            ) {
                return { error: "Enter a valid YYYY-MM-DDTHH:MM:SSZ UTC timestamp.", valid: false, value: undefined };
            }
            return { error: null, valid: true, value: trimmed };
        }
        if (type === "entity_id") {
            return ENTITY_ID_PATTERN.test(trimmed)
                ? { error: null, valid: true, value: trimmed }
                : { error: "Enter a 10-character Base62 entity ID.", valid: false, value: undefined };
        }
        if (type === "node_address") {
            return isValidNodeAddress(trimmed)
                ? { error: null, valid: true, value: trimmed }
                : { error: "Enter a valid canonical node address.", valid: false, value: undefined };
        }
        return { error: null, valid: true, value: text };
    };

    const api = Object.freeze({
        createBadge(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            return createSafeElement(doc, "span", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses(
                    opts.mono ? "skit-chip" : "skit-badge",
                    lookupClass(BADGE_TONES, opts.tone, ""),
                    opts.tabular ? "skit-tabular" : "",
                    opts.className
                ),
                textContent: String(opts.label ?? opts.text ?? ""),
                title: opts.title,
            });
        },
        createBanner(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, { role: opts.tone === "danger" ? "alert" : "status" }),
                className: composeClasses("skit-banner", lookupClass(BANNER_TONES, opts.tone, "skit-banner-info"), opts.className),
            });
            const content = createSafeElement(doc, "div", { className: "skit-banner-content" });
            appendTextElement(doc, content, "div", "skit-banner-title", opts.title);
            appendTextElement(doc, content, "div", "skit-banner-message", opts.message);
            if (opts.children !== undefined && opts.children !== null) {
                appendSafeChildren(doc, content, opts.children);
            }
            root.appendChild(content);
            appendSlot(doc, root, "div", "skit-banner-actions", opts.actions);
            return root;
        },
        createButton(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const requiredAttrs = buildRequiredAttrs(
                opts,
                typeof opts.pressed === "boolean" ? { "aria-pressed": String(opts.pressed) } : {}
            );
            const button = createSafeElement(doc, "button", {
                attrs: mergeSafeAttrs(opts, requiredAttrs),
                className: composeClasses(
                    "skit-btn",
                    lookupClass(BUTTON_VARIANTS, opts.variant, ""),
                    opts.size === "xs" ? "skit-btn-xs" : "",
                    opts.className
                ),
                disabled: Boolean(opts.disabled),
                title: opts.title,
                type: "button",
            });
            if (isDomNode(opts.icon)) {
                button.appendChild(opts.icon);
            }
            const labelText = typeof opts.label === "string" ? opts.label : typeof opts.text === "string" ? opts.text : "";
            appendTextElement(doc, button, "span", "", labelText);
            if (typeof opts.onClick === "function") {
                attachListener(button, "click", opts.onClick, opts.signal);
            }
            return button;
        },
        createCard(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            /** @type {Record<string, string>} */
            const stateAttrs =
                typeof opts.selected === "boolean" ? { "data-selected": String(opts.selected) } : {};
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, stateAttrs),
                className: composeClasses(
                    "skit-card",
                    lookupClass(CARD_PADDINGS, opts.padding, ""),
                    opts.interactive ? "skit-card-interactive" : "",
                    opts.className
                ),
            });
            appendSlot(doc, root, "div", "skit-card-header", opts.header);
            if (opts.children !== undefined && opts.children !== null) {
                appendSafeChildren(doc, root, opts.children);
            }
            appendSlot(doc, root, "div", "skit-card-footer", opts.footer);
            return root;
        },
        createConfigForm(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const targetRule = resolveTargetConfigRule(opts);
            const isDisabled = opts.disabled === true;
            const isReadOnly = opts.readOnly === true;
            const showResetButton = opts.showResetButton === true && !isDisabled && !isReadOnly;
            const rawDebounce = opts.debounceMs ?? opts.bindConfig?.debounceMs;
            const debounceMs =
                typeof rawDebounce === "number" && Number.isFinite(rawDebounce) && rawDebounce > 0
                    ? Math.floor(rawDebounce)
                    : 0;
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-config-form", opts.className),
            });

            /** @type {Map<string, any>} */
            const byName = new Map();
            if (targetRule && Array.isArray(targetRule.fields)) {
                for (const field of targetRule.fields) {
                    if (
                        !field ||
                        typeof field !== "object" ||
                        !hasNonEmptyString(field.name) ||
                        FORBIDDEN_FIELD_KEYS.has(field.name) ||
                        byName.has(field.name)
                    ) {
                        continue;
                    }
                    byName.set(field.name, field);
                }
            }
            const orderedFields = [];
            const addedNames = new Set();
            if (Array.isArray(opts.fieldOrder)) {
                for (const name of opts.fieldOrder) {
                    if (typeof name === "string" && !addedNames.has(name) && byName.has(name)) {
                        orderedFields.push(byName.get(name));
                        addedNames.add(name);
                    }
                }
            }
            for (const [name, field] of byName.entries()) {
                if (!addedNames.has(name)) {
                    orderedFields.push(field);
                }
            }

            if (orderedFields.length === 0) {
                if (isDomNode(opts.emptyState)) {
                    const wrapper = createSafeElement(doc, "div", { className: "skit-config-form-empty" });
                    wrapper.appendChild(opts.emptyState);
                    root.appendChild(wrapper);
                } else {
                    root.appendChild(
                        createSafeElement(doc, "div", {
                            className: "skit-config-form-empty",
                            textContent: hasNonEmptyString(opts.emptyState)
                                ? opts.emptyState
                                : "No configurable options.",
                        })
                    );
                }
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
            const instanceId =
                typeof globalThis !== "undefined" && typeof globalThis.crypto?.randomUUID === "function"
                    ? globalThis.crypto.randomUUID().slice(0, 8)
                    : "form";
            /** @type {Map<string, any>} */
            const debounceTimers = new Map();
            const dirtyFields = new Set();
            const currentValues = Object.create(null);
            /** @type {Array<any>} */
            const runtimes = [];
            /** @type {Map<string, any>} */
            const runtimeByName = new Map();
            let disposed = false;
            /** @type {(() => void) | null} */
            let unsubscribeWatch = null;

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
            const readSnapshot = () => {
                /** @type {Record<string, unknown>} */
                const snapshot = {};
                for (const entry of runtimes) {
                    if (Object.hasOwn(currentValues, entry.name) && currentValues[entry.name] !== undefined) {
                        snapshot[entry.name] = currentValues[entry.name];
                    }
                }
                return snapshot;
            };
            const persistBoundOption = (fieldName, value) => {
                const binding = opts.bindConfig;
                if (!binding || typeof binding.config?.setOption !== "function" || value === undefined) {
                    return;
                }
                try {
                    Promise.resolve(binding.config.setOption(fieldName, value, binding.scope ?? null)).catch(() => {});
                } catch {
                    // Swallow synchronous mock rejections to preserve UI state.
                }
            };
            const emitFieldChange = (fieldName, value) => {
                if (disposed) {
                    return;
                }
                const entry = runtimeByName.get(fieldName);
                if (entry) {
                    entry.lastEmittedValue = value;
                    entry.hasEmittedValue = true;
                }
                persistBoundOption(fieldName, value);
                if (typeof opts.onChange === "function") {
                    opts.onChange(readSnapshot(), fieldName, value);
                }
            };
            const scheduleEmit = (fieldName, value, immediate) => {
                const hadPending = debounceTimers.has(fieldName);
                clearFieldDebounce(fieldName);
                const entry = runtimeByName.get(fieldName);
                if (
                    immediate &&
                    !hadPending &&
                    entry &&
                    entry.hasEmittedValue &&
                    Object.is(entry.lastEmittedValue, value)
                ) {
                    return;
                }
                if (immediate || debounceMs <= 0) {
                    emitFieldChange(fieldName, value);
                    return;
                }
                const timerId = setTimeout(() => {
                    debounceTimers.delete(fieldName);
                    if (!disposed) {
                        emitFieldChange(fieldName, value);
                    }
                }, debounceMs);
                debounceTimers.set(fieldName, timerId);
            };
            const applyFieldValue = (entry, incomingValue, showError) => {
                entry.writeControlValue(incomingValue);
                const result = validateConfigFieldValue(entry, entry.readRawValue());
                entry.lastValidation = result;
                entry.setError(showError && !result.valid ? result.error : null);
                if (result.valid) {
                    if (result.value === undefined) {
                        delete currentValues[entry.name];
                    } else {
                        currentValues[entry.name] = result.value;
                    }
                    entry.lastEmittedValue = result.value;
                    entry.hasEmittedValue = true;
                } else {
                    entry.hasEmittedValue = false;
                }
                entry.syncResetButton();
            };
            const humanizeName = (name) => {
                const spaced = name
                    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
                    .replace(/[_-]+/g, " ")
                    .trim()
                    .toLowerCase();
                return spaced.length === 0 ? name : spaced[0].toUpperCase() + spaced.slice(1);
            };
            const formatForInput = (value) => (value === null || value === undefined ? "" : String(value));

            const fieldsContainer = createSafeElement(doc, "div", { className: "skit-config-form-fields" });
            const initialSource = opts.values && typeof opts.values === "object" ? opts.values : null;

            for (const fieldRule of orderedFields) {
                const fieldName = fieldRule.name;
                const primaryArg =
                    Array.isArray(fieldRule.fixedArgs) && fieldRule.fixedArgs.length > 0
                        ? fieldRule.fixedArgs[0]
                        : fieldRule.restArg ?? null;
                const primitiveType = hasNonEmptyString(primaryArg?.primitiveType)
                    ? primaryArg.primitiveType
                    : "string";
                const isOptional = primaryArg?.optional === true || fieldRule.minOccurrences === 0;
                const enumValues = Array.isArray(primaryArg?.enumValues)
                    ? primaryArg.enumValues.filter((choice) => typeof choice === "string")
                    : [];
                const enumSet = primitiveType === "enum" ? new Set(enumValues) : null;
                const intRange = isValidRange(primaryArg?.intRange) ? primaryArg.intRange : null;
                const floatRange = isValidRange(primaryArg?.floatRange) ? primaryArg.floatRange : null;
                const lengthRange = isValidRange(primaryArg?.lengthRange) ? primaryArg.lengthRange : null;

                let defaultValue;
                let hasExplicitDefault = false;
                const rawDefault = primaryArg?.defaultValue;
                if (rawDefault !== null && rawDefault !== undefined) {
                    defaultValue =
                        typeof rawDefault === "object" && Object.hasOwn(rawDefault, "value")
                            ? rawDefault.value
                            : rawDefault;
                    hasExplicitDefault = true;
                } else if (primitiveType === "bool") {
                    defaultValue = false;
                } else if (primitiveType === "enum") {
                    defaultValue = enumValues[0] ?? "";
                } else if (primitiveType === "int" || primitiveType === "float") {
                    defaultValue = undefined;
                } else {
                    defaultValue = "";
                }

                const labelText =
                    opts.fieldLabels &&
                    typeof opts.fieldLabels === "object" &&
                    Object.hasOwn(opts.fieldLabels, fieldName) &&
                    hasNonEmptyString(opts.fieldLabels[fieldName])
                        ? opts.fieldLabels[fieldName]
                        : humanizeName(fieldName);
                const hintText = hasNonEmptyString(fieldRule.description)
                    ? fieldRule.description
                    : hasNonEmptyString(primaryArg?.description)
                      ? primaryArg.description
                      : undefined;
                const controlId = `skit-cfg-${instanceId}-${fieldName.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 48)}`;
                const rowElement = createSafeElement(doc, "div", {
                    attrs: { "data-config-field": fieldName },
                    className: "skit-config-form-field-row",
                });

                /** @type {any} */
                let entry;
                const onUserCommit = (rawValue, immediate) => {
                    if (disposed || isDisabled || isReadOnly) {
                        return;
                    }
                    dirtyFields.add(fieldName);
                    const result = validateConfigFieldValue(entry, rawValue);
                    entry.lastValidation = result;
                    entry.setError(result.valid ? null : result.error);
                    if (!result.valid) {
                        clearFieldDebounce(fieldName);
                        entry.syncResetButton();
                        return;
                    }
                    if (result.value === undefined) {
                        delete currentValues[fieldName];
                    } else {
                        currentValues[fieldName] = result.value;
                    }
                    entry.syncResetButton();
                    scheduleEmit(fieldName, result.value, immediate);
                };

                /** @type {any} */
                let resetButton = null;
                if (showResetButton && hasExplicitDefault) {
                    resetButton = api.createButton(doc, {
                        attrs: { "data-config-form-reset-field": fieldName },
                        className: "skit-config-form-field-reset",
                        label: "Reset",
                        onClick: () => {
                            if (disposed || isDisabled || isReadOnly) {
                                return;
                            }
                            clearFieldDebounce(fieldName);
                            dirtyFields.add(fieldName);
                            applyFieldValue(entry, defaultValue, true);
                            if (entry.lastValidation.valid) {
                                emitFieldChange(fieldName, currentValues[fieldName]);
                            }
                            if (typeof opts.onReset === "function") {
                                opts.onReset(readSnapshot(), fieldName);
                            }
                        },
                        signal: localController.signal,
                        size: "xs",
                        variant: "ghost",
                    });
                }

                const attachFieldHeaderReset = (fieldHandle) => {
                    if (resetButton === null) {
                        return;
                    }
                    const header = createSafeElement(doc, "div", { className: "skit-config-form-field-header" });
                    const firstChild = fieldHandle.root.childNodes[0] ?? null;
                    if (typeof fieldHandle.root.insertBefore === "function") {
                        fieldHandle.root.insertBefore(header, firstChild);
                    } else {
                        fieldHandle.root.appendChild(header);
                    }
                    header.append(fieldHandle.labelNode, resetButton);
                };

                if (primitiveType === "bool") {
                    let lastBool = Boolean(defaultValue);
                    const toggle = api.createToggle(doc, {
                        ariaLabel: labelText,
                        checked: lastBool,
                        description: hintText,
                        disabled: isDisabled || isReadOnly,
                        label: labelText,
                        onChange: (checked) => {
                            lastBool = checked;
                            onUserCommit(checked, true);
                        },
                        signal: localController.signal,
                    });
                    toggle.button.setAttribute("data-config-control", fieldName);
                    if (resetButton !== null) {
                        toggle.root.appendChild(resetButton);
                    }
                    const errorNode = createSafeElement(doc, "div", {
                        attrs: { role: "alert" },
                        className: "skit-field-error",
                        hidden: true,
                    });
                    rowElement.append(toggle.root, errorNode);
                    entry = {
                        defaultValue,
                        enumSet: null,
                        floatRange: null,
                        intRange: null,
                        isOptional,
                        lastValidation: { error: null, valid: true, value: lastBool },
                        lengthRange: null,
                        name: fieldName,
                        primitiveType,
                        readRawValue: () => lastBool,
                        setError(message) {
                            const hasError = hasNonEmptyString(message);
                            errorNode.textContent = hasError ? message : "";
                            errorNode.hidden = !hasError;
                        },
                        syncResetButton() {
                            if (resetButton !== null) {
                                resetButton.disabled = lastBool === Boolean(defaultValue);
                            }
                        },
                        writeControlValue(nextValue) {
                            lastBool = nextValue;
                            toggle.setChecked(Boolean(nextValue));
                        },
                    };
                } else if (primitiveType === "enum") {
                    let lastEnum = typeof defaultValue === "string" ? defaultValue : "";
                    const select = api.createSelect(doc, {
                        ariaLabel: labelText,
                        attrs: { "data-config-control": fieldName },
                        disabled: isDisabled || isReadOnly,
                        onChange: (nextVal) => {
                            lastEnum = nextVal;
                            onUserCommit(nextVal, true);
                        },
                        options: enumValues.map((choice) => ({ label: choice, value: choice })),
                        signal: localController.signal,
                        value: lastEnum,
                    });
                    const fieldHandle = api.createField(doc, {
                        control: select,
                        hint: hintText,
                        id: controlId,
                        label: labelText,
                    });
                    attachFieldHeaderReset(fieldHandle);
                    rowElement.appendChild(fieldHandle.root);
                    entry = {
                        defaultValue,
                        enumSet,
                        floatRange: null,
                        intRange: null,
                        isOptional,
                        lastValidation: { error: null, valid: true, value: lastEnum },
                        lengthRange: null,
                        name: fieldName,
                        primitiveType,
                        readRawValue: () => lastEnum,
                        setError: fieldHandle.setError,
                        syncResetButton() {
                            if (resetButton !== null) {
                                resetButton.disabled = lastEnum === defaultValue;
                            }
                        },
                        writeControlValue(nextValue) {
                            lastEnum = nextValue === null || nextValue === undefined ? "" : String(nextValue);
                            select.value = lastEnum;
                        },
                    };
                } else {
                    /** @type {Record<string, string>} */
                    const inputAttrs = { "data-config-control": fieldName };
                    let inputType = "text";
                    let placeholder;
                    if (primitiveType === "int" || primitiveType === "float") {
                        inputType = "number";
                        inputAttrs.step = primitiveType === "int" ? "1" : "any";
                        const range = primitiveType === "int" ? intRange : floatRange;
                        if (range !== null) {
                            inputAttrs.min = String(range.min);
                            inputAttrs.max = String(range.max);
                        }
                    } else if (primitiveType === "url") {
                        inputType = "url";
                        placeholder = "https://example.com";
                    } else if (primitiveType === "date") {
                        placeholder = "YYYY-MM-DD";
                    } else if (primitiveType === "semver") {
                        placeholder = "1.0.0";
                    } else if (primitiveType === "utc_timestamp") {
                        placeholder = "YYYY-MM-DDTHH:MM:SSZ";
                    } else if (primitiveType === "entity_id") {
                        inputAttrs.maxlength = "10";
                    }
                    if (lengthRange !== null && Number.isFinite(lengthRange.max) && lengthRange.max >= 0) {
                        inputAttrs.maxlength = String(Math.floor(lengthRange.max));
                    }
                    const input = api.createInput(doc, {
                        ariaLabel: labelText,
                        attrs: inputAttrs,
                        disabled: isDisabled,
                        mono: MONO_PRIMITIVE_TYPES.has(primitiveType),
                        onChange: (nextVal) => onUserCommit(nextVal, true),
                        onInput: (nextVal) => onUserCommit(nextVal, false),
                        placeholder,
                        readOnly: isReadOnly,
                        signal: localController.signal,
                        type: inputType,
                        value: formatForInput(defaultValue),
                    });
                    const fieldHandle = api.createField(doc, {
                        control: input,
                        hint: hintText,
                        id: controlId,
                        label: labelText,
                    });
                    attachFieldHeaderReset(fieldHandle);
                    rowElement.appendChild(fieldHandle.root);
                    entry = {
                        defaultValue,
                        enumSet: null,
                        floatRange,
                        intRange,
                        isOptional,
                        lastValidation: { error: null, valid: true, value: defaultValue },
                        lengthRange,
                        name: fieldName,
                        primitiveType,
                        readRawValue: () => input.value,
                        setError: fieldHandle.setError,
                        syncResetButton() {
                            if (resetButton !== null) {
                                resetButton.disabled = input.value === formatForInput(defaultValue);
                            }
                        },
                        writeControlValue(nextValue) {
                            input.value = formatForInput(nextValue);
                        },
                    };
                }

                runtimes.push(entry);
                runtimeByName.set(fieldName, entry);
                fieldsContainer.appendChild(rowElement);
                const hasOverride = initialSource !== null && Object.hasOwn(initialSource, fieldName);
                applyFieldValue(entry, hasOverride ? initialSource[fieldName] : defaultValue, hasOverride);
            }
            root.appendChild(fieldsContainer);

            const resetToDefaults = () => {
                if (disposed) {
                    return;
                }
                clearAllDebounces();
                for (const entry of runtimes) {
                    dirtyFields.add(entry.name);
                    applyFieldValue(entry, entry.defaultValue, true);
                    if (entry.lastValidation.valid && currentValues[entry.name] !== undefined) {
                        persistBoundOption(entry.name, currentValues[entry.name]);
                    }
                }
                const snapshot = readSnapshot();
                if (typeof opts.onReset === "function") {
                    opts.onReset(snapshot, null);
                }
                if (typeof opts.onChange === "function") {
                    opts.onChange(snapshot);
                }
            };

            if (showResetButton) {
                const actionsRow = createSafeElement(doc, "div", { className: "skit-config-form-actions" });
                actionsRow.appendChild(
                    api.createButton(doc, {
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

            const applyIncomingValues = (nextValues, onlyUndirty) => {
                if (disposed || !nextValues || typeof nextValues !== "object") {
                    return;
                }
                for (const key of Object.keys(nextValues)) {
                    if (FORBIDDEN_FIELD_KEYS.has(key) || !Object.hasOwn(nextValues, key)) {
                        continue;
                    }
                    const entry = runtimeByName.get(key);
                    if (!entry || (onlyUndirty && dirtyFields.has(key))) {
                        continue;
                    }
                    clearFieldDebounce(key);
                    applyFieldValue(entry, nextValues[key], true);
                }
            };

            const setValues = (nextValues) => applyIncomingValues(nextValues, false);
            const validate = () => {
                /** @type {Record<string, string>} */
                const errors = {};
                for (const entry of runtimes) {
                    const result = validateConfigFieldValue(entry, entry.readRawValue());
                    entry.lastValidation = result;
                    entry.setError(result.valid ? null : result.error);
                    if (!result.valid && result.error !== null) {
                        errors[entry.name] = result.error;
                    }
                }
                return errors;
            };
            const isValid = () => runtimes.every((entry) => entry.lastValidation.valid);

            const dispose = () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                clearAllDebounces();
                if (unsubscribeWatch !== null) {
                    const cleanup = unsubscribeWatch;
                    unsubscribeWatch = null;
                    try {
                        cleanup();
                    } catch {
                        // Ignore cleanup errors during teardown.
                    }
                }
                linked.unlink();
                localController.abort();
            };

            const linked = linkAbortSignal(opts.signal, dispose);
            if (linked.alreadyAborted) {
                dispose();
            } else if (opts.bindConfig && opts.bindConfig.config && typeof opts.bindConfig.config === "object") {
                const scope = opts.bindConfig.scope ?? null;
                if (typeof opts.bindConfig.config.get === "function") {
                    try {
                        Promise.resolve(opts.bindConfig.config.get(scope))
                            .then((hydrated) => {
                                if (!disposed && hydrated && typeof hydrated === "object") {
                                    applyIncomingValues(hydrated, true);
                                }
                            })
                            .catch(() => {});
                    } catch {
                        // Ignore synchronous mock rejections during hydration.
                    }
                }
                if (typeof opts.bindConfig.config.watch === "function") {
                    const registerWatchCleanup = (candidate) => {
                        const fn =
                            typeof candidate === "function"
                                ? candidate
                                : candidate && typeof candidate === "object" && typeof candidate.dispose === "function"
                                  ? () => candidate.dispose()
                                  : null;
                        if (fn === null) {
                            return;
                        }
                        if (disposed) {
                            fn();
                        } else {
                            unsubscribeWatch = fn;
                        }
                    };
                    try {
                        const watchHandle = opts.bindConfig.config.watch(scope, (nextValues) => {
                            if (!disposed) {
                                setValues(nextValues);
                            }
                        });
                        if (watchHandle && typeof watchHandle.then === "function") {
                            Promise.resolve(watchHandle).then(registerWatchCleanup).catch(() => {});
                        } else {
                            registerWatchCleanup(watchHandle);
                        }
                    } catch {
                        // Ignore watch setup failures.
                    }
                }
            }

            return {
                dispose,
                getValues: readSnapshot,
                isValid,
                resetToDefaults,
                root,
                setValues,
                validate,
            };
        },
        createEmptyState(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-empty-state", opts.className),
            });
            if (isDomNode(opts.icon)) {
                const iconWrap = createSafeElement(doc, "div", { className: "skit-empty-icon" });
                iconWrap.appendChild(opts.icon);
                root.appendChild(iconWrap);
            }
            appendTextElement(doc, root, "h3", "skit-empty-title", opts.title);
            appendTextElement(doc, root, "p", "skit-empty-description", opts.description);
            appendSlot(doc, root, "div", "skit-empty-actions", opts.actions);
            return root;
        },
        createField(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-field", opts.className),
            });
            const labelNode = createSafeElement(doc, "label", {
                className: "skit-field-label",
                textContent: String(opts.label ?? ""),
            });
            const controlElement = isDomNode(opts.control) ? opts.control : null;
            const existingId = controlElement && typeof controlElement.id === "string" ? controlElement.id.trim() : "";
            const controlId = existingId.length > 0 ? existingId : typeof opts.id === "string" ? opts.id.trim() : "";
            if (controlId.length > 0) {
                labelNode.setAttribute("for", controlId);
                if (!("htmlFor" in labelNode) || labelNode.htmlFor !== controlId) {
                    labelNode.htmlFor = controlId;
                }
                if (controlElement !== null && existingId.length === 0) {
                    controlElement.setAttribute("id", controlId);
                }
            }
            root.appendChild(labelNode);
            if (controlElement !== null) {
                root.appendChild(controlElement);
            }
            appendTextElement(doc, root, "div", "skit-field-hint", opts.hint);
            const errorNode = createSafeElement(doc, "div", {
                attrs: { role: "alert" },
                className: "skit-field-error",
                hidden: true,
            });
            root.appendChild(errorNode);
            const setError = (message) => {
                const hasError = hasNonEmptyString(message);
                errorNode.textContent = hasError ? message : "";
                errorNode.hidden = !hasError;
                if (controlElement?.classList) {
                    controlElement.classList.toggle("skit-input-invalid", hasError);
                }
            };
            if (hasNonEmptyString(opts.error)) {
                setError(opts.error);
            }
            return { errorNode, labelNode, root, setError };
        },
        createFramedCard(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses(opts.embeddedInBlockCard ? "skit-framed-embedded" : "skit-framed", opts.className),
            });
            const inner = createSafeElement(doc, "div", { className: "skit-framed-inner" });
            const headerNode = createSafeElement(doc, "div", { className: "skit-framed-header" });
            const chipNode = createSafeElement(doc, "span", {
                className: "skit-framed-chip",
                hidden: !hasNonEmptyString(opts.chip),
                textContent: typeof opts.chip === "string" ? opts.chip : "",
            });
            const actionsNode = createSafeElement(doc, "div", { className: "skit-framed-actions" });
            if (opts.actions !== undefined && opts.actions !== null) {
                appendSafeChildren(doc, actionsNode, opts.actions);
            }
            headerNode.append(chipNode, actionsNode);
            const bodyNode = createSafeElement(doc, "div", { className: "skit-framed-body" });
            if (opts.body !== undefined && opts.body !== null) {
                appendSafeChildren(doc, bodyNode, opts.body);
            }
            const footerNode = createSafeElement(doc, "div", {
                className: "skit-framed-footer",
                hidden: opts.footer === undefined || opts.footer === null,
            });
            if (opts.footer !== undefined && opts.footer !== null) {
                appendSafeChildren(doc, footerNode, opts.footer);
            }
            inner.append(headerNode, bodyNode, footerNode);
            root.appendChild(inner);
            return {
                actionsNode,
                bodyNode,
                chipNode,
                footerNode,
                headerNode,
                root,
                setChip(label) {
                    const text = typeof label === "string" ? label : "";
                    chipNode.textContent = text;
                    chipNode.hidden = text.length === 0;
                },
                setFooter(content) {
                    const empty =
                        content === null ||
                        content === undefined ||
                        content === false ||
                        (typeof content === "string" && content.length === 0);
                    replaceChildrenSafe(doc, footerNode, empty ? null : content);
                    footerNode.hidden = empty;
                },
            };
        },
        createIconButton(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const requiredAttrs = { "aria-label": String(opts.ariaLabel ?? "") };
            if (typeof opts.pressed === "boolean") {
                requiredAttrs["aria-pressed"] = String(opts.pressed);
            }
            const button = createSafeElement(doc, "button", {
                attrs: mergeSafeAttrs(opts, requiredAttrs),
                className: composeClasses(
                    "skit-icon-btn",
                    opts.size === "sm" ? "skit-icon-btn-sm" : "",
                    opts.activeTab ? "skit-icon-btn-tab" : "",
                    opts.className
                ),
                disabled: Boolean(opts.disabled),
                title: opts.title ?? opts.ariaLabel,
                type: "button",
            });
            if (isDomNode(opts.icon)) {
                button.appendChild(opts.icon);
            }
            if (typeof opts.onClick === "function") {
                attachListener(button, "click", opts.onClick, opts.signal);
            }
            return button;
        },
        createInput(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const input = createSafeElement(doc, "input", {
                attrs: mergeSafeAttrs(opts, buildRequiredAttrs(opts)),
                className: composeClasses(
                    "skit-input",
                    opts.mono ? "skit-mono" : "",
                    opts.invalid ? "skit-input-invalid" : "",
                    opts.className
                ),
                disabled: Boolean(opts.disabled),
                placeholder: opts.placeholder,
                title: opts.title,
                type: typeof opts.type === "string" && ALLOWED_INPUT_TYPES.has(opts.type) ? opts.type : "text",
                value: opts.value !== undefined && opts.value !== null ? String(opts.value) : "",
            });
            if (opts.readOnly === true) {
                input.readOnly = true;
            }
            if (typeof opts.onInput === "function") {
                attachListener(input, "input", (event) => opts.onInput(input.value, event), opts.signal);
            }
            if (typeof opts.onChange === "function") {
                attachListener(input, "change", (event) => opts.onChange(input.value, event), opts.signal);
            }
            return input;
        },
        createListRow(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const requiredAttrs = {
                "aria-selected": String(Boolean(opts.selected)),
                "data-cursor": String(Boolean(opts.cursor)),
                "data-selected": String(Boolean(opts.selected)),
                role: "option",
                ...(opts.disabled ? { "aria-disabled": "true" } : {}),
            };
            const row = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, requiredAttrs),
                className: composeClasses("skit-list-row", opts.disabled ? "skit-list-row-disabled" : "", opts.className),
                title: opts.titleTooltip,
            });
            appendSlot(doc, row, "span", "skit-list-row-leading", opts.leading);
            const main = createSafeElement(doc, "div", { className: "skit-list-row-main" });
            main.appendChild(createSafeElement(doc, "span", { className: "skit-list-row-title", textContent: String(opts.title ?? "") }));
            appendTextElement(doc, main, "span", "skit-list-row-subtitle", opts.subtitle);
            row.appendChild(main);
            appendSlot(doc, row, "span", "skit-list-row-trailing", opts.trailing);
            if (typeof opts.onClick === "function" && !opts.disabled) {
                attachListener(row, "click", opts.onClick, opts.signal);
            }
            return row;
        },
        createProgressBar(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const resolveMax = (rawMax) => (typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 100);
            let currentMax = resolveMax(opts.max);
            const hasExplicitAriaLabel = hasNonEmptyString(opts.ariaLabel);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-progress", opts.className),
            });
            const headerNode = createSafeElement(doc, "div", { className: "skit-progress-header", hidden: true });
            const labelNode = createSafeElement(doc, "span", { className: "skit-progress-label" });
            headerNode.appendChild(labelNode);
            const track = createSafeElement(doc, "div", {
                attrs: buildRequiredAttrs(opts, { "aria-valuemax": String(currentMax), "aria-valuemin": "0", role: "progressbar" }),
                className: "skit-progress-track",
            });
            const fill = createSafeElement(doc, "div", { className: "skit-progress-fill" });
            track.appendChild(fill);
            root.append(headerNode, track);
            const setLabel = (nextLabel) => {
                const text = typeof nextLabel === "string" ? nextLabel : "";
                labelNode.textContent = text;
                headerNode.hidden = text.length === 0;
                if (!hasExplicitAriaLabel) {
                    if (text.length > 0) {
                        track.setAttribute("aria-label", text);
                    } else {
                        track.removeAttribute("aria-label");
                    }
                }
            };
            const setTone = (nextTone) => {
                for (const toneClass of PROGRESS_TONE_CLASSES) {
                    root.classList.remove(toneClass);
                }
                const resolvedClass = lookupClass(PROGRESS_TONES, nextTone, "");
                if (resolvedClass.length > 0) {
                    root.classList.add(resolvedClass);
                }
            };
            const setValue = (nextValue, nextMax) => {
                if (nextMax !== undefined) {
                    currentMax = resolveMax(nextMax);
                    track.setAttribute("aria-valuemax", String(currentMax));
                }
                if (typeof nextValue === "number" && Number.isFinite(nextValue)) {
                    const clamped = clampNumber(nextValue, 0, currentMax);
                    const percent = Math.round((clamped / currentMax) * 10_000) / 100;
                    track.setAttribute("aria-valuenow", String(clamped));
                    fill.classList.remove("skit-progress-indeterminate");
                    fill.style.width = `${percent}%`;
                    return;
                }
                track.removeAttribute("aria-valuenow");
                fill.style.width = "";
                fill.classList.add("skit-progress-indeterminate");
            };
            setLabel(opts.label);
            setTone(opts.tone ?? "accent");
            setValue(opts.value);
            return { root, setLabel, setTone, setValue };
        },
        createSection(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "section", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-section", opts.className),
            });
            const headerNode = createSafeElement(doc, "div", { className: "skit-section-header" });
            const headingGroup = createSafeElement(doc, "div", { className: "skit-section-heading" });
            appendTextElement(doc, headingGroup, "h3", "skit-section-title", opts.title);
            appendTextElement(doc, headingGroup, "p", "skit-section-description", opts.description);
            headerNode.appendChild(headingGroup);
            appendSlot(doc, headerNode, "div", "skit-section-actions", opts.actions);
            root.appendChild(headerNode);
            const bodyNode = createSafeElement(doc, "div", { className: "skit-section-body" });
            if (opts.children !== undefined && opts.children !== null) {
                appendSafeChildren(doc, bodyNode, opts.children);
            }
            root.appendChild(bodyNode);
            return { bodyNode, headerNode, root };
        },
        createSelect(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const select = createSafeElement(doc, "select", {
                attrs: mergeSafeAttrs(opts, buildRequiredAttrs(opts)),
                className: composeClasses("skit-select", opts.invalid ? "skit-input-invalid" : "", opts.className),
                disabled: Boolean(opts.disabled),
                title: opts.title,
            });
            const fragment = doc.createDocumentFragment();
            for (const choice of Array.isArray(opts.options) ? opts.options : []) {
                if (choice && typeof choice === "object") {
                    fragment.appendChild(
                        createSafeElement(doc, "option", {
                            disabled: Boolean(choice.disabled),
                            textContent: String(choice.label ?? choice.value ?? ""),
                            value: String(choice.value ?? ""),
                        })
                    );
                }
            }
            select.appendChild(fragment);
            if (typeof opts.value === "string") {
                select.value = opts.value;
            }
            if (typeof opts.onChange === "function") {
                attachListener(select, "change", (event) => opts.onChange(select.value, event), opts.signal);
            }
            return select;
        },
        createSurface(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            return createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                children: opts.children,
                className: composeClasses(
                    "skit-surface",
                    lookupClass(SURFACE_PLANES, opts.plane, "skit-surface-workspace"),
                    opts.className
                ),
            });
        },
        createTabs(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, buildRequiredAttrs(opts, { role: "tablist" })),
                className: composeClasses("skit-tabs", opts.variant === "segmented" ? "skit-tabs-segmented" : "", opts.className),
            });
            const entriesById = new Map();
            const entriesByButton = new Map();
            /** @type {Array<{ button: any, disabled: boolean, id: string }>} */
            const enabledEntries = [];
            const fragment = doc.createDocumentFragment();
            for (const tab of Array.isArray(opts.tabs) ? opts.tabs : []) {
                if (!tab || typeof tab !== "object" || !hasNonEmptyString(tab.id) || entriesById.has(tab.id)) {
                    continue;
                }
                const isDisabled = Boolean(tab.disabled);
                const button = createSafeElement(doc, "button", {
                    attrs: {
                        "aria-selected": "false",
                        "data-tab-id": tab.id,
                        role: "tab",
                        tabindex: "-1",
                        ...(isDisabled ? { "aria-disabled": "true" } : {}),
                    },
                    className: "skit-tab",
                    disabled: isDisabled,
                    type: "button",
                });
                if (isDomNode(tab.icon)) {
                    button.appendChild(tab.icon);
                }
                button.appendChild(createSafeElement(doc, "span", { className: "skit-tab-label", textContent: String(tab.label ?? tab.id) }));
                appendTextElement(doc, button, "span", "skit-tab-badge", tab.badge);
                const entry = { button, disabled: isDisabled, id: tab.id };
                entriesById.set(tab.id, entry);
                entriesByButton.set(button, entry);
                if (!isDisabled) {
                    enabledEntries.push(entry);
                }
                fragment.appendChild(button);
            }
            root.appendChild(fragment);
            let activeId = null;
            const syncSelection = () => {
                for (const entry of entriesById.values()) {
                    const selected = entry.id === activeId && !entry.disabled;
                    entry.button.setAttribute("aria-selected", String(selected));
                    entry.button.setAttribute("tabindex", selected ? "0" : "-1");
                }
            };
            const activateTab = (candidateId, emitChange) => {
                const target = typeof candidateId === "string" ? entriesById.get(candidateId) : null;
                if (!target || target.disabled) {
                    return;
                }
                const changed = activeId !== target.id;
                activeId = target.id;
                syncSelection();
                if (emitChange && changed && typeof opts.onChange === "function") {
                    opts.onChange(target.id);
                }
            };
            const initial = typeof opts.activeId === "string" ? entriesById.get(opts.activeId) : null;
            activeId = initial && !initial.disabled ? initial.id : (enabledEntries[0]?.id ?? null);
            syncSelection();
            const localController = new AbortController();
            let disposed = false;
            const dispose = () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                linked.unlink();
                localController.abort();
            };
            const linked = linkAbortSignal(opts.signal, dispose);
            if (linked.alreadyAborted) {
                dispose();
            } else {
                attachListener(root, "click", (event) => {
                    const button = event?.target?.closest?.('[role="tab"]') ?? null;
                    const entry = button !== null ? entriesByButton.get(button) : null;
                    if (entry && !entry.disabled) {
                        activateTab(entry.id, true);
                    }
                }, localController.signal);
                attachListener(root, "keydown", (event) => {
                    if (enabledEntries.length === 0) {
                        return;
                    }
                    const keyName = String(event?.key ?? "");
                    /** @type {{ button: any, disabled: boolean, id: string } | null} */
                    let targetEntry = null;
                    if (keyName === "Home") {
                        targetEntry = enabledEntries[0];
                    } else if (keyName === "End") {
                        targetEntry = enabledEntries[enabledEntries.length - 1];
                    } else if (keyName === "ArrowLeft" || keyName === "ArrowRight") {
                        const focused = event?.target?.closest?.('[role="tab"]') ?? null;
                        let currentIndex = enabledEntries.findIndex((entry) => entry.button === focused);
                        if (currentIndex < 0) {
                            currentIndex = Math.max(0, enabledEntries.findIndex((entry) => entry.id === activeId));
                        }
                        const step = keyName === "ArrowRight" ? 1 : -1;
                        targetEntry = enabledEntries[(currentIndex + step + enabledEntries.length) % enabledEntries.length];
                    }
                    if (targetEntry !== null) {
                        event.preventDefault?.();
                        targetEntry.button.focus?.();
                        activateTab(targetEntry.id, true);
                    }
                }, localController.signal);
            }
            return { dispose, getActiveId: () => activeId, root, setActiveId: (nextId) => activateTab(nextId, false) };
        },
        createTextarea(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const requiredAttrs = buildRequiredAttrs(
                opts,
                Number.isSafeInteger(opts.rows) && opts.rows > 0 ? { rows: String(opts.rows) } : {}
            );
            const textarea = createSafeElement(doc, "textarea", {
                attrs: mergeSafeAttrs(opts, requiredAttrs),
                className: composeClasses(
                    "skit-textarea",
                    opts.mono ? "skit-mono" : "",
                    opts.ltrCode ? "skit-code-ltr" : "",
                    opts.invalid ? "skit-input-invalid" : "",
                    opts.className
                ),
                disabled: Boolean(opts.disabled),
                placeholder: opts.placeholder,
                title: opts.title,
                value: opts.value !== undefined && opts.value !== null ? String(opts.value) : "",
            });
            if (opts.readOnly === true) {
                textarea.readOnly = true;
            }
            if (typeof opts.onInput === "function") {
                attachListener(textarea, "input", (event) => opts.onInput(textarea.value, event), opts.signal);
            }
            return textarea;
        },
        createToggle(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            let checked = Boolean(opts.checked);
            const root = createSafeElement(doc, "div", {
                attrs: filterStringAttrs(opts.attrs),
                className: composeClasses("skit-toggle-row", opts.className),
            });
            if (hasNonEmptyString(opts.label) || hasNonEmptyString(opts.description)) {
                const info = createSafeElement(doc, "div", { className: "skit-toggle-info" });
                appendTextElement(doc, info, "span", "skit-toggle-label", opts.label);
                appendTextElement(doc, info, "span", "skit-toggle-description", opts.description);
                root.appendChild(info);
            }
            const button = createSafeElement(doc, "button", {
                attrs: { "aria-checked": String(checked), "aria-label": String(opts.ariaLabel ?? opts.label ?? "Toggle"), role: "switch" },
                className: "skit-toggle",
                type: "button",
            });
            button.appendChild(createSafeElement(doc, "span", { className: "skit-toggle-thumb" }));
            const setChecked = (nextChecked) => {
                checked = Boolean(nextChecked);
                button.setAttribute("aria-checked", String(checked));
            };
            const setDisabled = (nextDisabled) => {
                const isDisabled = Boolean(nextDisabled);
                button.disabled = isDisabled;
                if (isDisabled) {
                    button.setAttribute("aria-disabled", "true");
                } else {
                    button.removeAttribute("aria-disabled");
                }
            };
            setDisabled(Boolean(opts.disabled));
            attachListener(button, "click", (event) => {
                if (button.disabled) {
                    return;
                }
                setChecked(!checked);
                if (typeof opts.onChange === "function") {
                    opts.onChange(checked, event);
                }
            }, opts.signal);
            root.appendChild(button);
            return { button, isChecked: () => checked, root, setChecked, setDisabled };
        },
        createToolbar(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, { role: "toolbar" }),
                className: composeClasses("skit-toolbar", opts.className),
            });
            appendSlot(doc, root, "div", "skit-toolbar-group skit-toolbar-left", opts.left);
            appendSlot(doc, root, "div", "skit-toolbar-group skit-toolbar-center", opts.center);
            appendSlot(doc, root, "div", "skit-toolbar-group skit-toolbar-right", opts.right);
            return root;
        },
        createVirtualGrid(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const itemHeight =
                typeof opts.itemHeight === "number" && Number.isFinite(opts.itemHeight) && opts.itemHeight >= 1
                    ? opts.itemHeight
                    : 160;
            const minColumnWidth =
                typeof opts.minColumnWidth === "number" &&
                Number.isFinite(opts.minColumnWidth) &&
                opts.minColumnWidth >= 1
                    ? opts.minColumnWidth
                    : typeof opts.itemWidth === "number" &&
                        Number.isFinite(opts.itemWidth) &&
                        opts.itemWidth >= 1
                      ? opts.itemWidth
                      : 180;
            const gap = typeof opts.gap === "number" && Number.isFinite(opts.gap) && opts.gap >= 0 ? opts.gap : 12;
            const overscanRows =
                typeof opts.overscanRows === "number" && Number.isFinite(opts.overscanRows) && opts.overscanRows >= 0
                    ? Math.floor(opts.overscanRows)
                    : 2;
            const rowHeight = itemHeight + gap;
            const renderItem = typeof opts.renderItem === "function" ? opts.renderItem : null;

            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, buildRequiredAttrs(opts, { role: "grid" })),
                className: composeClasses("skit-virtual-grid", opts.className),
            });
            const spacer = createSafeElement(doc, "div", { className: "skit-virtual-grid-spacer" });
            const viewport = createSafeElement(doc, "div", { className: "skit-virtual-grid-items" });
            spacer.appendChild(viewport);
            root.appendChild(spacer);
            const emptyNode = buildVirtualEmptyNode(doc, opts.emptyState, "skit-virtual-grid-empty");
            if (emptyNode !== null) {
                root.appendChild(emptyNode);
            }

            let items = Array.isArray(opts.items) ? [...opts.items] : [];
            let disposed = false;
            /** @type {number | null} */
            let pendingScrollFrameId = null;
            let renderVersion = 1;
            let renderedVersion = 0;
            let renderedColumnCount = 0;
            let scrollFrameScheduled = false;
            let startIndex = 0;
            let endIndex = -1;
            /** @type {Map<number, any>} */
            const renderedCellNodes = new Map();
            /** @type {{ disconnect: () => void, observe: (target: unknown) => void } | null} */
            let resizeObserver = null;
            const animationFrameHost = resolveAnimationFrameHost(doc);
            const localController = new AbortController();

            const cancelPendingScrollFrame = () => {
                if (!scrollFrameScheduled) {
                    return;
                }
                scrollFrameScheduled = false;
                const frameId = pendingScrollFrameId;
                pendingScrollFrameId = null;
                if (frameId !== null && typeof animationFrameHost?.cancelAnimationFrame === "function") {
                    animationFrameHost.cancelAnimationFrame(frameId);
                }
            };
            const readViewportWidth = () => {
                if (Number.isFinite(root.clientWidth) && root.clientWidth > 0) {
                    return root.clientWidth;
                }
                const rect = readBoundingRect(root);
                return rect && Number.isFinite(rect.width) && rect.width > 0
                    ? rect.width
                    : minColumnWidth * 3 + gap * 2;
            };
            const readViewportHeight = () => {
                if (Number.isFinite(root.clientHeight) && root.clientHeight > 0) {
                    return root.clientHeight;
                }
                const rect = readBoundingRect(root);
                return rect && Number.isFinite(rect.height) && rect.height > 0 ? rect.height : rowHeight * 4;
            };
            const computeMetrics = () => {
                const viewportWidth = readViewportWidth();
                const columnCount = Math.max(1, Math.floor((viewportWidth + gap) / (minColumnWidth + gap)));
                const columnWidth = Math.max(1, (viewportWidth - gap * (columnCount - 1)) / columnCount);
                const rowCount = items.length === 0 ? 0 : Math.ceil(items.length / columnCount);
                const totalHeight = rowCount === 0 ? 0 : rowCount * itemHeight + Math.max(0, rowCount - 1) * gap;
                return { columnCount, columnWidth, gap, itemHeight, rowCount, rowHeight, totalHeight };
            };
            const renderWindow = (force) => {
                if (disposed) {
                    return;
                }
                const total = items.length;
                if (total === 0) {
                    if (!force && renderedVersion === renderVersion && endIndex === -1) {
                        return;
                    }
                    renderedCellNodes.clear();
                    startIndex = 0;
                    endIndex = -1;
                    renderedVersion = renderVersion;
                    renderedColumnCount = 0;
                    spacer.hidden = emptyNode !== null;
                    spacer.style.height = "0px";
                    viewport.style.transform = "translateY(0px)";
                    viewport.replaceChildren();
                    if (emptyNode !== null) {
                        emptyNode.hidden = false;
                    }
                    return;
                }
                const metrics = computeMetrics();
                const viewportHeight = readViewportHeight();
                const maxScrollTop = Math.max(0, metrics.totalHeight - viewportHeight);
                if (Number.isFinite(root.scrollTop) && root.scrollTop > maxScrollTop) {
                    root.scrollTop = maxScrollTop;
                }
                const scrollTop = Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;
                const firstVisibleRow = Math.max(0, Math.min(metrics.rowCount - 1, Math.floor(scrollTop / rowHeight)));
                const lastVisibleRow = Math.max(
                    firstVisibleRow,
                    Math.min(metrics.rowCount - 1, Math.floor((scrollTop + viewportHeight - 1) / rowHeight))
                );
                const startRow = Math.max(0, firstVisibleRow - overscanRows);
                const endRow = Math.min(metrics.rowCount - 1, lastVisibleRow + overscanRows);
                const nextStart = startRow * metrics.columnCount;
                const nextEnd = Math.min(total - 1, (endRow + 1) * metrics.columnCount - 1);
                if (
                    !force &&
                    renderedVersion === renderVersion &&
                    renderedColumnCount === metrics.columnCount &&
                    nextStart === startIndex &&
                    nextEnd === endIndex
                ) {
                    return;
                }
                const fullRebuild = force || renderedVersion !== renderVersion;
                if (fullRebuild) {
                    renderedCellNodes.clear();
                } else {
                    for (const [cachedIndex, cachedNode] of [...renderedCellNodes.entries()]) {
                        if (cachedIndex < nextStart || cachedIndex > nextEnd) {
                            renderedCellNodes.delete(cachedIndex);
                            if (cachedNode.parentNode === viewport) {
                                viewport.removeChild(cachedNode);
                            }
                        }
                    }
                }
                startIndex = nextStart;
                endIndex = nextEnd;
                renderedVersion = renderVersion;
                renderedColumnCount = metrics.columnCount;
                spacer.hidden = false;
                if (emptyNode !== null) {
                    emptyNode.hidden = true;
                }
                spacer.style.height = `${metrics.totalHeight}px`;
                viewport.style.gridTemplateColumns = `repeat(${metrics.columnCount}, minmax(0, 1fr))`;
                viewport.style.gridAutoRows = `${itemHeight}px`;
                viewport.style.gap = `${gap}px`;
                viewport.style.transform = `translateY(${startRow * rowHeight}px)`;
                const desiredNodes = [];
                if (renderItem !== null) {
                    for (let index = nextStart; index <= nextEnd; index += 1) {
                        const cachedNode = renderedCellNodes.get(index);
                        if (cachedNode !== undefined) {
                            desiredNodes.push(cachedNode);
                            continue;
                        }
                        const cellNode = renderItem(items[index], index);
                        if (isDomNode(cellNode)) {
                            renderedCellNodes.set(index, cellNode);
                            desiredNodes.push(cellNode);
                        }
                    }
                }
                reconcileViewportNodes(doc, viewport, desiredNodes, fullRebuild);
            };
            const onScroll = () => {
                if (disposed || items.length === 0) {
                    return;
                }
                if (typeof animationFrameHost?.requestAnimationFrame !== "function") {
                    renderWindow(false);
                    return;
                }
                if (scrollFrameScheduled) {
                    return;
                }
                scrollFrameScheduled = true;
                let ranSynchronously = false;
                const frameId = animationFrameHost.requestAnimationFrame(() => {
                    ranSynchronously = true;
                    scrollFrameScheduled = false;
                    pendingScrollFrameId = null;
                    renderWindow(false);
                });
                if (!ranSynchronously && scrollFrameScheduled) {
                    pendingScrollFrameId = frameId ?? null;
                }
            };
            const dispose = () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                cancelPendingScrollFrame();
                linked.unlink();
                if (resizeObserver !== null) {
                    resizeObserver.disconnect();
                    resizeObserver = null;
                }
                localController.abort();
                renderedCellNodes.clear();
                items = [];
                startIndex = 0;
                endIndex = -1;
                renderedColumnCount = 0;
                viewport.replaceChildren();
            };
            const linked = linkAbortSignal(opts.signal, dispose);
            if (linked.alreadyAborted) {
                dispose();
            } else {
                attachListener(root, "scroll", onScroll, localController.signal, { passive: true });
                resizeObserver = attachOptionalResizeObserver(doc, root, () => renderWindow(false));
                renderWindow(true);
            }
            return {
                dispose,
                getGridMetrics() {
                    const { columnCount, columnWidth, rowCount } = computeMetrics();
                    return { columnCount, columnWidth, gap, itemHeight, rowCount, rowHeight };
                },
                getVisibleRange: () => ({ endIndex, startIndex }),
                refresh() {
                    if (disposed) {
                        return;
                    }
                    cancelPendingScrollFrame();
                    renderVersion += 1;
                    renderWindow(true);
                },
                root,
                scrollToIndex(index, align = "start") {
                    if (disposed || items.length === 0 || !Number.isFinite(index)) {
                        return;
                    }
                    cancelPendingScrollFrame();
                    const metrics = computeMetrics();
                    const safeIndex = clampNumber(Math.floor(index), 0, items.length - 1);
                    const targetRow = Math.floor(safeIndex / metrics.columnCount);
                    const viewportHeight = readViewportHeight();
                    const currentScrollTop = Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;
                    const rowTop = targetRow * rowHeight;
                    const rowBottom = rowTop + itemHeight;
                    const maxTop = Math.max(0, metrics.totalHeight - viewportHeight);
                    let targetTop = rowTop;
                    if (align === "center") {
                        targetTop = rowTop - Math.max(0, (viewportHeight - itemHeight) / 2);
                    } else if (align === "end") {
                        targetTop = rowBottom - viewportHeight;
                    } else if (align === "auto") {
                        targetTop =
                            rowTop < currentScrollTop
                                ? rowTop
                                : rowBottom > currentScrollTop + viewportHeight
                                  ? rowBottom - viewportHeight
                                  : currentScrollTop;
                    }
                    root.scrollTop = clampNumber(targetTop, 0, maxTop);
                    renderWindow(false);
                },
                setItems(nextItems) {
                    if (disposed) {
                        return;
                    }
                    cancelPendingScrollFrame();
                    items = Array.isArray(nextItems) ? [...nextItems] : [];
                    const metrics = computeMetrics();
                    const maxTop = items.length === 0 ? 0 : Math.max(0, metrics.totalHeight - readViewportHeight());
                    if (Number.isFinite(root.scrollTop) && root.scrollTop > maxTop) {
                        root.scrollTop = maxTop;
                    }
                    renderVersion += 1;
                    renderWindow(true);
                },
            };
        },
        createVirtualList(docOrOpts, maybeOpts) {
            const { doc, opts } = resolveDocAndOptions(docOrOpts, maybeOpts);
            const itemHeight = typeof opts.itemHeight === "number" && Number.isFinite(opts.itemHeight) && opts.itemHeight >= 1 ? opts.itemHeight : 32;
            const overscan = typeof opts.overscan === "number" && Number.isFinite(opts.overscan) && opts.overscan >= 0 ? Math.floor(opts.overscan) : 4;
            const renderItem = typeof opts.renderItem === "function" ? opts.renderItem : null;
            const root = createSafeElement(doc, "div", {
                attrs: mergeSafeAttrs(opts, buildRequiredAttrs(opts, { role: "list" })),
                className: composeClasses("skit-virtual-list", opts.className),
            });
            const spacer = createSafeElement(doc, "div", { className: "skit-virtual-list-spacer" });
            const viewport = createSafeElement(doc, "div", { className: "skit-virtual-list-items" });
            spacer.appendChild(viewport);
            root.appendChild(spacer);
            const emptyNode = buildVirtualEmptyNode(doc, opts.emptyState, "skit-virtual-list-empty");
            if (emptyNode !== null) {
                root.appendChild(emptyNode);
            }
            let items = Array.isArray(opts.items) ? [...opts.items] : [];
            let disposed = false;
            /** @type {number | null} */
            let pendingScrollFrameId = null;
            let renderVersion = 1;
            let renderedVersion = 0;
            let scrollFrameScheduled = false;
            let startIndex = 0;
            let endIndex = -1;
            /** @type {Map<number, any>} */
            const renderedRowNodes = new Map();
            /** @type {{ disconnect: () => void, observe: (target: unknown) => void } | null} */
            let resizeObserver = null;
            const animationFrameHost = resolveAnimationFrameHost(doc);
            const localController = new AbortController();
            const cancelPendingScrollFrame = () => {
                if (!scrollFrameScheduled) {
                    return;
                }
                scrollFrameScheduled = false;
                const frameId = pendingScrollFrameId;
                pendingScrollFrameId = null;
                if (frameId !== null && typeof animationFrameHost?.cancelAnimationFrame === "function") {
                    animationFrameHost.cancelAnimationFrame(frameId);
                }
            };
            const readViewportHeight = () => {
                if (Number.isFinite(root.clientHeight) && root.clientHeight > 0) {
                    return root.clientHeight;
                }
                const rect = readBoundingRect(root);
                return rect && Number.isFinite(rect.height) && rect.height > 0 ? rect.height : itemHeight * 10;
            };
            const renderWindow = (force) => {
                if (disposed) {
                    return;
                }
                const total = items.length;
                if (total === 0) {
                    if (!force && renderedVersion === renderVersion && endIndex === -1) {
                        return;
                    }
                    renderedRowNodes.clear();
                    startIndex = 0;
                    endIndex = -1;
                    renderedVersion = renderVersion;
                    spacer.hidden = emptyNode !== null;
                    spacer.style.height = "0px";
                    viewport.style.transform = "translateY(0px)";
                    viewport.replaceChildren();
                    if (emptyNode !== null) {
                        emptyNode.hidden = false;
                    }
                    return;
                }
                const scrollTop = Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;
                const viewportHeight = readViewportHeight();
                const firstVisible = Math.floor(scrollTop / itemHeight);
                const lastVisible = Math.floor((scrollTop + viewportHeight - 1) / itemHeight);
                const nextStart = Math.max(0, Math.min(total - 1, firstVisible - overscan));
                const nextEnd = Math.min(total - 1, Math.max(firstVisible, lastVisible) + overscan);
                if (!force && renderedVersion === renderVersion && nextStart === startIndex && nextEnd === endIndex) {
                    return;
                }
                const fullRebuild = force || renderedVersion !== renderVersion;
                if (fullRebuild) {
                    renderedRowNodes.clear();
                } else {
                    for (const [cachedIndex, cachedNode] of [...renderedRowNodes.entries()]) {
                        if (cachedIndex < nextStart || cachedIndex > nextEnd) {
                            renderedRowNodes.delete(cachedIndex);
                            if (cachedNode.parentNode === viewport) {
                                viewport.removeChild(cachedNode);
                            }
                        }
                    }
                }
                startIndex = nextStart;
                endIndex = nextEnd;
                renderedVersion = renderVersion;
                spacer.hidden = false;
                if (emptyNode !== null) {
                    emptyNode.hidden = true;
                }
                spacer.style.height = `${total * itemHeight}px`;
                viewport.style.transform = `translateY(${nextStart * itemHeight}px)`;
                const desiredNodes = [];
                if (renderItem !== null) {
                    for (let index = nextStart; index <= nextEnd; index += 1) {
                        const cachedNode = renderedRowNodes.get(index);
                        if (cachedNode !== undefined) {
                            desiredNodes.push(cachedNode);
                            continue;
                        }
                        const row = renderItem(items[index], index);
                        if (isDomNode(row)) {
                            renderedRowNodes.set(index, row);
                            desiredNodes.push(row);
                        }
                    }
                }
                reconcileViewportNodes(doc, viewport, desiredNodes, fullRebuild);
            };
            const onScroll = () => {
                if (disposed || items.length === 0) {
                    return;
                }
                if (typeof animationFrameHost?.requestAnimationFrame !== "function") {
                    renderWindow(false);
                    return;
                }
                if (scrollFrameScheduled) {
                    return;
                }
                scrollFrameScheduled = true;
                let ranSynchronously = false;
                const frameId = animationFrameHost.requestAnimationFrame(() => {
                    ranSynchronously = true;
                    scrollFrameScheduled = false;
                    pendingScrollFrameId = null;
                    renderWindow(false);
                });
                if (!ranSynchronously && scrollFrameScheduled) {
                    pendingScrollFrameId = frameId ?? null;
                }
            };
            const dispose = () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                cancelPendingScrollFrame();
                linked.unlink();
                if (resizeObserver !== null) {
                    resizeObserver.disconnect();
                    resizeObserver = null;
                }
                localController.abort();
                renderedRowNodes.clear();
                items = [];
                startIndex = 0;
                endIndex = -1;
                viewport.replaceChildren();
            };
            const linked = linkAbortSignal(opts.signal, dispose);
            if (linked.alreadyAborted) {
                dispose();
            } else {
                attachListener(root, "scroll", onScroll, localController.signal, { passive: true });
                resizeObserver = attachOptionalResizeObserver(doc, root, () => renderWindow(false));
                renderWindow(true);
            }
            return {
                dispose,
                getVisibleRange: () => ({ endIndex, startIndex }),
                refresh() {
                    if (disposed) {
                        return;
                    }
                    cancelPendingScrollFrame();
                    renderVersion += 1;
                    renderWindow(true);
                },
                root,
                scrollToIndex(index, align = "start") {
                    if (disposed || items.length === 0 || !Number.isFinite(index)) {
                        return;
                    }
                    cancelPendingScrollFrame();
                    const safeIndex = clampNumber(Math.floor(index), 0, items.length - 1);
                    const viewportHeight = readViewportHeight();
                    const currentScrollTop = Number.isFinite(root.scrollTop) && root.scrollTop > 0 ? root.scrollTop : 0;
                    const itemTop = safeIndex * itemHeight;
                    const itemBottom = itemTop + itemHeight;
                    const maxTop = Math.max(0, items.length * itemHeight - viewportHeight);
                    let targetTop = itemTop;
                    if (align === "center") {
                        targetTop = itemTop - Math.max(0, (viewportHeight - itemHeight) / 2);
                    } else if (align === "end") {
                        targetTop = itemBottom - viewportHeight;
                    } else if (align === "auto") {
                        targetTop = itemTop < currentScrollTop ? itemTop : itemBottom > currentScrollTop + viewportHeight ? itemBottom - viewportHeight : currentScrollTop;
                    }
                    root.scrollTop = clampNumber(targetTop, 0, maxTop);
                    renderWindow(false);
                },
                setItems(nextItems) {
                    if (disposed) {
                        return;
                    }
                    cancelPendingScrollFrame();
                    items = Array.isArray(nextItems) ? [...nextItems] : [];
                    const maxTop = items.length === 0 ? 0 : Math.max(0, items.length * itemHeight - readViewportHeight());
                    if (Number.isFinite(root.scrollTop) && root.scrollTop > maxTop) {
                        root.scrollTop = maxTop;
                    }
                    renderVersion += 1;
                    renderWindow(true);
                },
            };
        },
    });
    return api;
}
