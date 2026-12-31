// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Self-contained sandbox DOM bootstrap and single-source `stratomicon-ui` adapter.
 * Captures zero module-level bindings so both exported functions serialize cleanly via
 * `.toString()` into isolated `<iframe sandbox="allow-scripts">` documents while delegating
 * all 7 `context.ui` namespaces to the single canonical `frontend/stratomicon-ui/` ES modules.
 */

/**
 * Builds the minimal synchronous DOM/theme bootstrap primitives used inside `runSandboxBootstrap`
 * before and during plugin module initialization.
 * @param {{
 *   documentObject: any,
 * }} runtimeDeps Bound sandbox document.
 */
export function createSandboxDomBootstrap(runtimeDeps) {
    const { documentObject } = runtimeDeps;
    const SANDBOX_UI_TOKENS = Object.freeze({
        accent: "--accent",
        accentSoft: "--accent-soft",
        backdrop: "--backdrop",
        bg: "--bg",
        border: "--border",
        borderSubtle: "--border-subtle",
        chromeBg: "--chrome-bg",
        danger: "--danger",
        dangerSoft: "--danger-soft",
        fontMono: "--font-mono",
        fontSans: "--font-sans",
        onAccent: "--on-accent",
        onDanger: "--on-danger",
        radius: "--radius",
        radiusSm: "--radius-sm",
        scrim: "--scrim",
        selectChevron: "--select-chevron",
        shadowPopover: "--shadow-popover",
        success: "--success",
        successSoft: "--success-soft",
        surface: "--surface",
        surfaceAlt: "--surface-alt",
        surfaceHover: "--surface-hover",
        template: "--template",
        templateSoft: "--template-soft",
        text: "--text",
        textMuted: "--text-muted",
        warn: "--warn",
        warnSoft: "--warn-soft",
        workspaceBg: "--workspace-bg",
    });

    const applyThemeSnapshot = (snapshot) => {
        if (!snapshot || typeof snapshot !== "object") {
            return null;
        }
        /** @type {"dark" | "light"} */
        const nextTheme = snapshot.theme === "light" ? "light" : "dark";
        const rootElement = documentObject?.documentElement;
        if (rootElement?.dataset) {
            rootElement.dataset.theme = nextTheme;
        }
        if (typeof rootElement?.setAttribute === "function") {
            rootElement.setAttribute("data-theme", nextTheme);
        }
        if (rootElement?.style) {
            rootElement.style.colorScheme = nextTheme;
        }
        /** @type {Record<string, string>} */
        const nextCssVars = {};
        const tokenMap =
            snapshot.tokens && typeof snapshot.tokens === "object" ? snapshot.tokens : {};
        for (const [cssVar, cssValue] of Object.entries(tokenMap)) {
            if (typeof cssVar === "string" && cssVar.startsWith("--") && typeof cssValue === "string") {
                nextCssVars[cssVar] = cssValue;
                if (typeof rootElement?.style?.setProperty === "function") {
                    rootElement.style.setProperty(cssVar, cssValue);
                }
            }
        }
        /** @type {Record<string, string>} */
        const nextTokens = {};
        for (const [tokenKey, cssVar] of Object.entries(SANDBOX_UI_TOKENS)) {
            nextTokens[tokenKey] = Object.hasOwn(nextCssVars, cssVar) ? nextCssVars[cssVar] : "";
        }
        return {
            cssVars: Object.freeze(nextCssVars),
            theme: nextTheme,
            tokens: Object.freeze(nextTokens),
        };
    };

    const appendInlineStyle = (attrName, attrValue, cssText) => {
        if (typeof cssText !== "string" || cssText.length === 0 || !documentObject?.head) {
            return;
        }
        const styleNode = documentObject.createElement("style");
        styleNode.setAttribute(attrName, attrValue);
        styleNode.textContent = cssText;
        documentObject.head.appendChild(styleNode);
    };

    const mountCustomElement = (rootElement, tagName, className, contextValue) => {
        if (tagName.length === 0 || !rootElement) {
            return null;
        }
        const element = documentObject.createElement(tagName);
        element.className = className;
        rootElement.replaceChildren(element);
        if (typeof element.setPluginContext === "function") {
            element.setPluginContext(contextValue);
        } else {
            element.pluginContext = contextValue;
        }
        return element;
    };

    return Object.freeze({
        appendInlineStyle,
        applyThemeSnapshot,
        mountCustomElement,
    });
}

/**
 * Wraps the single-source `STRATOMICON_UI` kit inside a sandbox iframe with sandbox-local
 * defaults (`documentObject`, `windowObject`, `defaultShell`, live synced theme tokens,
 * 1-argument shorthand ergonomics, and `activeLocalOverlayServices` lifecycle tracking).
 * @param {{
 *   activeLocalOverlayServices: Set<any>,
 *   defaultShell: any,
 *   documentObject: any,
 *   getThemeState: () => { cssVars: Record<string, string>, theme: "dark" | "light", tokens: Record<string, string> },
 *   uiKit: any,
 *   windowObject: any,
 * }} runtimeDeps Bound sandbox runtime references and canonical `STRATOMICON_UI` kit.
 */
export function createSandboxUiAdapter(runtimeDeps) {
    const {
        activeLocalOverlayServices,
        defaultShell,
        documentObject,
        getThemeState,
        uiKit,
        windowObject,
    } = runtimeDeps;
    const baseComponents = uiKit.components;
    const baseDom = uiKit.dom;
    const baseOverlays = uiKit.overlays;
    const basePointerDrag = uiKit.pointerDrag;
    const baseSelection = uiKit.selection;
    const baseShortcuts = uiKit.shortcuts;
    const baseTheme = uiKit.theme;

    const BLOCKED_ATTR_NAMES = new Set([
        "action",
        "class",
        "data",
        "formaction",
        "href",
        "is",
        "ping",
        "poster",
        "src",
        "srcdoc",
        "srcset",
        "style",
        "xlink:href",
        "xml:base",
        "xmlns",
    ]);
    const BLOCKED_TAG_NAMES = new Set([
        "applet",
        "base",
        "embed",
        "iframe",
        "link",
        "math",
        "meta",
        "noscript",
        "object",
        "script",
        "style",
        "svg",
        "template",
    ]);
    const VALID_ATTR_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/;
    const ALLOWED_TOKEN_VARS = new Set(Object.values(baseTheme.UI_TOKENS));

    const isDocumentLike = (candidate) =>
        Boolean(candidate && typeof candidate === "object" && typeof candidate.createElement === "function");

    const isBlockedAttr = (trimmedName) => {
        if (trimmedName.length === 0 || !VALID_ATTR_NAME_PATTERN.test(trimmedName)) {
            return true;
        }
        const lower = trimmedName.toLowerCase();
        return (
            lower.startsWith("on") ||
            BLOCKED_ATTR_NAMES.has(lower) ||
            lower === "__proto__" ||
            lower === "constructor" ||
            lower === "prototype"
        );
    };

    const resolveAllowedTokenVar = (tokenKeyOrVar) => {
        if (typeof tokenKeyOrVar !== "string" || tokenKeyOrVar.length === 0) {
            return null;
        }
        if (Object.hasOwn(baseTheme.UI_TOKENS, tokenKeyOrVar)) {
            return baseTheme.UI_TOKENS[tokenKeyOrVar];
        }
        if (ALLOWED_TOKEN_VARS.has(tokenKeyOrVar)) {
            return tokenKeyOrVar;
        }
        return null;
    };

    const wrapDocFirst = (fn) => (firstArg, secondArg) =>
        isDocumentLike(firstArg) ? fn(firstArg, secondArg) : fn(documentObject, firstArg);

    const wrapDocTwoArg = (fn) => (firstArg, secondArg, thirdArg) =>
        isDocumentLike(firstArg)
            ? fn(firstArg, secondArg, thirdArg)
            : fn(documentObject, firstArg, secondArg);

    const wrapDocThreeArg = (fn) => (firstArg, secondArg, thirdArg, fourthArg) =>
        isDocumentLike(firstArg)
            ? fn(firstArg, secondArg, thirdArg, fourthArg)
            : fn(documentObject, firstArg, secondArg, thirdArg);

    const el = (tagName, attrs = {}, children = []) => {
        const normalizedTagName = typeof tagName === "string" ? tagName.trim().toLowerCase() : "";
        if (normalizedTagName.length === 0 || BLOCKED_TAG_NAMES.has(normalizedTagName)) {
            throw new RangeError(`Disallowed HTML element tag: ${String(tagName)}`);
        }
        const node = documentObject.createElement(normalizedTagName);
        if (attrs && typeof attrs === "object") {
            for (const key of Object.keys(attrs)) {
                if (!Object.hasOwn(attrs, key)) {
                    continue;
                }
                const value = attrs[key];
                if (value === undefined || value === null || value === false) {
                    continue;
                }
                if (key === "className") {
                    node.className = baseDom.composeClasses(value);
                } else if (key === "text") {
                    node.textContent = String(value);
                } else if (key.startsWith("on") && typeof value === "function") {
                    node.addEventListener(key.slice(2).toLowerCase(), value);
                } else {
                    const trimmed = key.trim();
                    if (!isBlockedAttr(trimmed)) {
                        node.setAttribute(trimmed, value === true ? "" : String(value));
                    }
                }
            }
        }
        baseDom.appendChildren(documentObject, node, children);
        return node;
    };

    const clearChildren = (target) => {
        if (target && typeof target.replaceChildren === "function") {
            target.replaceChildren();
        }
    };

    /** @type {Record<string, Function>} */
    const wrappedComponents = {};
    for (const [key, builder] of Object.entries(baseComponents)) {
        if (typeof builder === "function") {
            wrappedComponents[key] = wrapDocFirst(builder);
        }
    }
    const components = Object.freeze(wrappedComponents);

    const dom = Object.freeze({
        SVG_NAMESPACE: baseDom.SVG_NAMESPACE,
        appendChildren: wrapDocTwoArg(baseDom.appendChildren),
        clampNumber: baseDom.clampNumber,
        clearChildren,
        composeClasses: baseDom.composeClasses,
        createDisposableScope: baseDom.createDisposableScope,
        createElement: (docOrTag, tagOrOpts, maybeOpts) => {
            if (typeof docOrTag === "string") {
                return el(docOrTag, tagOrOpts, maybeOpts);
            }
            return baseDom.createElement(docOrTag, tagOrOpts, maybeOpts);
        },
        createKbdBadge: wrapDocFirst(baseDom.createKbdBadge),
        createSvgIcon: wrapDocTwoArg(baseDom.createSvgIcon),
        defineNomElement: (tagName, spec, targetGlobal = windowObject) =>
            baseDom.defineNomElement(tagName, spec, targetGlobal),
        el,
        formatByteSize: baseDom.formatByteSize,
        isEditableTarget: baseDom.isEditableTarget,
        observeTileVisibility: baseDom.observeTileVisibility,
        patchNomBlockFields: baseDom.patchNomBlockFields,
        preserveScrollPosition: baseDom.preserveScrollPosition,
        readBoundingRect: baseDom.readBoundingRect,
        replaceChildrenSafe: wrapDocThreeArg(baseDom.replaceChildrenSafe),
        splitVaultPath: baseDom.splitVaultPath,
        text: (value) => documentObject.createTextNode(String(value ?? "")),
    });

    const overlays = Object.freeze({
        createOverlayService(overlayOptions = {}) {
            const safeOptions = /** @type {Record<string, any>} */ (
                overlayOptions && typeof overlayOptions === "object" ? overlayOptions : {}
            );
            const usesExplicitShell = Object.hasOwn(safeOptions, "shell");
            const mergedOptions = {
                ...safeOptions,
                delegateValidatedPrompt: usesExplicitShell
                    ? safeOptions.delegateValidatedPrompt
                    : false,
                documentObject: safeOptions.documentObject ?? documentObject,
                globalObject: safeOptions.globalObject ?? windowObject,
                shell: usesExplicitShell ? safeOptions.shell : (defaultShell ?? undefined),
            };
            const baseHandle = baseOverlays.createOverlayService(mergedOptions);
            const trackedHandle = {
                ...baseHandle,
                dispose() {
                    activeLocalOverlayServices.delete(trackedHandle);
                    baseHandle.dispose();
                },
            };
            activeLocalOverlayServices.add(trackedHandle);
            return trackedHandle;
        },
    });

    const pointerDrag = Object.freeze({
        createPointerDragController(dragOptions = {}) {
            const safeOptions = /** @type {Record<string, any>} */ (
                dragOptions && typeof dragOptions === "object" ? dragOptions : {}
            );
            return basePointerDrag.createPointerDragController({
                ...safeOptions,
                documentObject: safeOptions.documentObject ?? documentObject,
                globalObject: safeOptions.globalObject ?? windowObject,
            });
        },
    });

    const shortcuts = Object.freeze({
        buildShortcutSections: baseShortcuts.buildShortcutSections,
        createShortcutManager(shortcutOptions = {}) {
            const safeOptions = /** @type {Record<string, any>} */ (
                shortcutOptions && typeof shortcutOptions === "object" ? shortcutOptions : {}
            );
            return baseShortcuts.createShortcutManager({
                ...safeOptions,
                shell: Object.hasOwn(safeOptions, "shell")
                    ? safeOptions.shell
                    : (defaultShell ?? undefined),
            });
        },
        formatShortcutKey: baseShortcuts.formatShortcutKey,
    });

    const theme = Object.freeze({
        UI_TOKENS: baseTheme.UI_TOKENS,
        UI_Z_INDEX: baseTheme.UI_Z_INDEX,
        createStyleScope: baseTheme.createStyleScope,
        getActiveTheme: () => getThemeState().theme,
        readThemeSnapshot: () => {
            const state = getThemeState();
            return Object.freeze({ theme: state.theme, tokens: state.tokens });
        },
        readToken: (firstArg, secondArg) => {
            const keyOrVar = typeof firstArg === "string" ? firstArg : secondArg;
            const cssVar = resolveAllowedTokenVar(keyOrVar);
            if (cssVar === null) {
                return "";
            }
            const cssVars = getThemeState().cssVars;
            if (Object.hasOwn(cssVars, cssVar)) {
                return cssVars[cssVar];
            }
            return baseTheme.readToken(documentObject, cssVar, windowObject);
        },
        tokenVar: baseTheme.tokenVar,
    });

    return Object.freeze({
        components,
        dom,
        overlays,
        pointerDrag,
        selection: baseSelection,
        shortcuts,
        theme,
        version: uiKit.version ?? "1.0.0",
    });
}
