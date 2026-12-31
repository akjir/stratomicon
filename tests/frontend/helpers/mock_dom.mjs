// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Shared Mock DOM harness for vanilla JavaScript frontend unit and integration tests.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ATTRIBUTE_TOKEN_PATTERN = /([a-z0-9-]+)(?:="([^"]*)")?/gi;
const BODY_PATTERN = /<body>([\s\S]*?)<\/body>/i;
const CAMEL_UPPER_PATTERN = /[A-Z]/g;
const COMPOUND_TOKEN_PATTERN = /\[[^\]]+\]|#[a-z0-9_-]+|\.[a-z0-9_-]+|[a-z0-9_-]+/gi;
const CUSTOM_INSPECT_SYMBOL = Symbol.for("nodejs.util.inspect.custom");
const DATA_DASH_PATTERN = /-([a-z])/g;
const DEFAULT_ELEMENT_RECT = Object.freeze({
    bottom: 0,
    height: 0,
    left: 0,
    right: 0,
    top: 0,
    width: 0,
});
const HELPERS_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const HTML_TOKEN_PATTERN = /<\/([a-z0-9-]+)>|<([a-z0-9-]+)([^>]*)>|([^<]+)/gi;
const INDEX_BODY_TEMPLATE_CACHE = new Map();
const MAX_INSPECT_TEXT_LENGTH = 40;
const QUOTE_TRIM_PATTERN = /^"|"$/g;
export const REPOSITORY_ROOT = path.resolve(HELPERS_DIRECTORY, "..", "..", "..");
export const INDEX_HTML_PATH = path.join(REPOSITORY_ROOT, "frontend", "index.html");
const VOID_HTML_TAGS = new Set(["br", "hr", "input", "link", "meta"]);
const WHITESPACE_PATTERN = /\s+/;

/**
 * Minimal DOMTokenList mock synchronized with its owning element's className.
 */
export class MockClassList {
    /**
     * @param {MockElement} element Owning mock element.
     */
    constructor(element) {
        defineNonEnumerableProperties(this, { element });
        this.tokens = new Set();
    }

    /**
     * Adds one or more CSS class tokens to the element.
     * @param {...string} names Class names to add.
     */
    add(...names) {
        for (const name of names) {
            if (name) {
                this.tokens.add(name);
            }
        }
        this.sync();
    }

    /**
     * Checks whether a CSS class token is present.
     * @param {string} name Class name to query.
     * @returns {boolean}
     */
    contains(name) {
        return this.tokens.has(name);
    }

    /**
     * Removes one or more CSS class tokens from the element.
     * @param {...string} names Class names to remove.
     */
    remove(...names) {
        for (const name of names) {
            this.tokens.delete(name);
        }
        this.sync();
    }

    /**
     * Replaces all tokens from a space-delimited className string.
     * @param {string} rawClassName Raw space-delimited class string.
     */
    setFromString(rawClassName) {
        this.tokens = new Set(String(rawClassName ?? "").split(WHITESPACE_PATTERN).filter(Boolean));
    }

    /**
     * Writes the serialized token list back to the owning element.
     */
    sync() {
        this.element._className = [...this.tokens].join(" ");
    }

    /**
     * Toggles a CSS class token, optionally forcing presence or absence.
     * @param {string} name Class name to toggle.
     * @param {boolean} [force] Optional explicit target state.
     * @returns {boolean}
     */
    toggle(name, force) {
        const shouldAdd = force === undefined ? !this.tokens.has(name) : Boolean(force);
        if (shouldAdd) {
            this.tokens.add(name);
        } else {
            this.tokens.delete(name);
        }
        this.sync();
        return shouldAdd;
    }

    /**
     * Formats a compact single-line representation for Node.js `util.inspect`.
     * @returns {string}
     */
    [CUSTOM_INSPECT_SYMBOL]() {
        return `MockClassList [${[...this.tokens].join(", ")}]`;
    }
}

/**
 * Minimal DOM Node mock supporting element, text, and DocumentFragment trees.
 */
export class MockNode {
    /**
     * @param {object | null} ownerDocument Owning mock document.
     * @param {number} nodeType Standard DOM nodeType (1=element, 3=text, 11=fragment).
     * @param {string} [textContent] Initial text payload for text nodes.
     */
    constructor(ownerDocument, nodeType, textContent = "") {
        defineNonEnumerableProperties(this, {
            childNodes: [],
            ownerDocument,
            parentNode: null,
        });
        this.nodeType = nodeType;
        this._textContent = textContent;
    }

    /**
     * Returns the parent element when `parentNode` is an element node, or `null`.
     * @returns {MockElement | null}
     */
    get parentElement() {
        return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }

    /**
     * Returns true when this node is attached under its owning document root.
     * @returns {boolean}
     */
    get isConnected() {
        const root = this.ownerDocument?.documentElement ?? null;
        if (root === null) {
            return false;
        }
        return root.contains(this);
    }

    /**
     * Returns concatenated text content across this node and descendants.
     * @returns {string}
     */
    get textContent() {
        if (this.nodeType === 3) {
            return this._textContent;
        }
        return this.childNodes.map((child) => child.textContent).join("");
    }

    /**
     * Replaces child nodes with a single text node (or sets text on text nodes).
     * @param {unknown} value Replacement text value.
     */
    set textContent(value) {
        if (this.nodeType === 3) {
            this._textContent = String(value ?? "");
            return;
        }
        this.replaceChildren();
        if (value !== null && value !== undefined && String(value).length > 0) {
            this.appendChild(new MockNode(this.ownerDocument, 3, String(value)));
        }
    }

    /**
     * Appends one or more nodes or strings as children.
     * @param {...(MockNode | string)} nodes Nodes or strings to append.
     */
    append(...nodes) {
        for (const node of nodes) {
            if (typeof node === "string") {
                this.appendChild(new MockNode(this.ownerDocument, 3, node));
            } else {
                this.appendChild(node);
            }
        }
    }

    /**
     * Appends a child node (flattening DocumentFragment children).
     * @param {MockNode} child Child node to attach.
     * @returns {MockNode}
     */
    appendChild(child) {
        if (child.nodeType === 11) {
            for (const nested of [...child.childNodes]) {
                this.appendChild(nested);
            }
            return child;
        }
        if (child.parentNode) {
            child.parentNode.removeChild(child);
        }
        child.parentNode = this;
        this.childNodes.push(child);
        return child;
    }

    /**
     * Clones this node and optionally its descendant subtree.
     * @param {boolean} [deep] When true, recursively clones all child nodes.
     * @returns {MockNode}
     */
    cloneNode(deep = false) {
        const clone = new MockNode(this.ownerDocument, this.nodeType, this._textContent);
        if (deep) {
            for (const child of this.childNodes) {
                clone.appendChild(child.cloneNode(true));
            }
        }
        return clone;
    }

    /**
     * Checks whether candidate is this node or a descendant of this node.
     * @param {MockNode | null | undefined} candidate Node to test.
     * @returns {boolean}
     */
    contains(candidate) {
        let current = candidate;
        while (current !== null && current !== undefined) {
            if (current === this) {
                return true;
            }
            current = current.parentNode ?? null;
        }
        return false;
    }

    /**
     * Detaches this node from its current parent if attached.
     */
    remove() {
        if (this.parentNode) {
            this.parentNode.removeChild(this);
        }
    }

    /**
     * Detaches a direct child node and clears its parentNode pointer.
     * @param {MockNode} child Child node to detach.
     * @returns {MockNode}
     */
    removeChild(child) {
        const index = this.childNodes.indexOf(child);
        if (index !== -1) {
            this.childNodes.splice(index, 1);
            child.parentNode = null;
        }
        return child;
    }

    /**
     * Detaches all existing children and appends replacement nodes.
     * @param {...(MockNode | string)} nodes Replacement nodes.
     */
    replaceChildren(...nodes) {
        for (const existing of [...this.childNodes]) {
            existing.parentNode = null;
        }
        this.childNodes = [];
        this.append(...nodes);
    }

    /**
     * Formats a compact single-line representation for Node.js `util.inspect`.
     * @returns {string}
     */
    [CUSTOM_INSPECT_SYMBOL]() {
        if (this.nodeType === 3) {
            const preview =
                this._textContent.length > MAX_INSPECT_TEXT_LENGTH
                    ? `${this._textContent.slice(0, MAX_INSPECT_TEXT_LENGTH)}...`
                    : this._textContent;
            return `MockText(${JSON.stringify(preview)})`;
        }
        if (this.nodeType === 11) {
            return `MockDocumentFragment(children=${this.childNodes.length})`;
        }
        return `MockNode(type=${this.nodeType}, children=${this.childNodes.length})`;
    }
}

/**
 * Minimal DOM Element mock supporting selectors, events, styles, focus, and pointer capture.
 */
export class MockElement extends MockNode {
    /**
     * @param {object | null} ownerDocument Owning mock document.
     * @param {string} tagName HTML or SVG tag name.
     * @param {object | null} [rect] Optional bounding client rect override.
     */
    constructor(ownerDocument, tagName, rect = null) {
        super(ownerDocument, 1);
        this.tagName = String(tagName).toUpperCase();
        this.attributes = new Map();
        this.capturedPointers = [];
        this.checked = false;
        this.clientHeight = 200;
        this.clientWidth = 200;
        this.disabled = false;
        this.hidden = false;
        this.placeholder = "";
        this.readOnly = false;
        this.releasedPointers = [];
        this.scrollLeft = 0;
        this.scrollTop = 0;
        this.scrollWidth = 200;
        this.selectionEnd = 0;
        this.selectionStart = 0;
        this.tabIndex = -1;
        this.title = "";
        this.type = "";
        this.value = "";
        this._className = "";
        this._explicitScrollHeight = null;
        this._rect = rect ? { ...rect } : { ...DEFAULT_ELEMENT_RECT };
        defineNonEnumerableProperties(this, {
            classList: new MockClassList(this),
            dataset: createMockDataset(this),
            listeners: new Map(),
            style: createMockStyleDeclaration(),
        });
    }

    /**
     * Returns direct element children in document order.
     * @returns {Array<MockElement>}
     */
    get children() {
        return this.childNodes.filter((child) => child.nodeType === 1);
    }

    /**
     * Returns the current className string.
     * @returns {string}
     */
    get className() {
        return this._className;
    }

    /**
     * Updates className and synchronizes classList tokens.
     * @param {unknown} value New className string.
     */
    set className(value) {
        this._className = String(value ?? "");
        this.classList.setFromString(this._className);
    }

    /**
     * Returns the element's id attribute or empty string.
     * @returns {string}
     */
    get id() {
        return this.attributes.get("id") ?? "";
    }

    /**
     * Updates the element's id attribute.
     * @param {unknown} value Element identifier.
     */
    set id(value) {
        this.setAttribute("id", value);
    }

    /**
     * Returns `0` while detached (matching real browser layout) and content-driven height when connected.
     * @returns {number}
     */
    get scrollHeight() {
        if (!this.isConnected) {
            return 0;
        }
        if (this._explicitScrollHeight !== null) {
            return this._explicitScrollHeight;
        }
        if (this.tagName === "TEXTAREA") {
            const text = String(this.value ?? "");
            const lineCount = Math.max(1, text.split("\n").length);
            return 14 + lineCount * 25;
        }
        return 400;
    }

    /**
     * Overrides the mocked connected scrollHeight for tests.
     * @param {number | null} value Explicit scrollHeight override.
     */
    set scrollHeight(value) {
        this._explicitScrollHeight = value;
    }

    /**
     * Registers an event listener for capture or bubble phase.
     * @param {string} type Event type name.
     * @param {Function} handler Callback function.
     * @param {boolean | { capture?: boolean }} [captureOrOptions] Capture flag or listener options.
     */
    addEventListener(type, handler, captureOrOptions = false) {
        addListenerToMap(this.listeners, type, handler, captureOrOptions);
    }

    /**
     * Clears activeElement if focused and dispatches a non-bubbling blur event.
     */
    blur() {
        if (this.ownerDocument && this.ownerDocument.activeElement === this) {
            this.ownerDocument.activeElement = null;
        }
        this.dispatchEvent({ bubbles: false, type: "blur" });
    }

    /**
     * Dispatches a click event targeting this element.
     * @returns {object}
     */
    click() {
        return this.dispatchEvent({ type: "click" });
    }

    /**
     * Clones this element, its attributes and state properties, and optionally its descendants.
     * @param {boolean} [deep] When true, recursively clones all child nodes.
     * @returns {MockElement}
     */
    cloneNode(deep = false) {
        const clone = new MockElement(this.ownerDocument, this.tagName, this._rect);
        for (const [name, value] of this.attributes.entries()) {
            clone.attributes.set(name, value);
        }
        clone.checked = this.checked;
        clone.clientHeight = this.clientHeight;
        clone.clientWidth = this.clientWidth;
        clone.disabled = this.disabled;
        clone.hidden = this.hidden;
        clone.placeholder = this.placeholder;
        clone.readOnly = this.readOnly;
        clone.scrollLeft = this.scrollLeft;
        clone.scrollTop = this.scrollTop;
        clone.scrollWidth = this.scrollWidth;
        clone.selectionEnd = this.selectionEnd;
        clone.selectionStart = this.selectionStart;
        clone.tabIndex = this.tabIndex;
        clone.title = this.title;
        clone.type = this.type;
        clone.value = this.value;
        clone._explicitScrollHeight = this._explicitScrollHeight;
        if (this._className.length > 0) {
            clone.className = this._className;
        }
        clone.style.display = this.style.display;
        clone.style.height = this.style.height;
        clone.style.left = this.style.left;
        clone.style.top = this.style.top;
        clone.style.transform = this.style.transform;
        clone.style.width = this.style.width;
        if (deep) {
            for (const child of this.childNodes) {
                clone.appendChild(child.cloneNode(true));
            }
        }
        return clone;
    }

    /**
     * Finds the nearest ancestor (including this element) matching a simple selector.
     * @param {string} selector Simple CSS selector.
     * @returns {MockElement | null}
     */
    closest(selector) {
        let current = this;
        while (current !== null && current !== undefined) {
            if (current.nodeType === 1 && matchesSimpleSelector(current, selector)) {
                return current;
            }
            current = current.parentNode ?? null;
        }
        return null;
    }

    /**
     * Dispatches a synthetic event with capture and bubble propagation through ancestors and ownerDocument.
     * @param {object} rawEvent Event descriptor containing at least `type`.
     * @returns {object}
     */
    dispatchEvent(rawEvent) {
        const event = createDispatchedEvent(this, rawEvent);
        const chain = buildPropagationChain(this);

        for (let i = chain.length - 1; i >= 0; i -= 1) {
            invokeListeners(chain[i], `${event.type}:capture`, event);
            if (event._stopped) {
                return event;
            }
        }

        for (const node of chain) {
            invokeListeners(node, `${event.type}:bubble`, event);
            if (event._stopped || !event.bubbles) {
                break;
            }
        }
        return event;
    }

    /**
     * Sets ownerDocument.activeElement and dispatches a non-bubbling focus event.
     */
    focus() {
        if (this.ownerDocument) {
            this.ownerDocument.activeElement = this;
        }
        this.dispatchEvent({ bubbles: false, type: "focus" });
    }

    /**
     * Returns an attribute value or null if absent.
     * @param {string} name Attribute name.
     * @returns {string | null}
     */
    getAttribute(name) {
        if (this.attributes.has(name)) {
            return this.attributes.get(name);
        }
        if (name === "class" && this._className.length > 0) {
            return this._className;
        }
        return null;
    }

    /**
     * Returns a shallow copy of this element's mocked bounding client rect.
     * @returns {object}
     */
    getBoundingClientRect() {
        return { ...this._rect };
    }

    /**
     * Updates this element's mocked bounding client rect for geometry tests.
     * @param {object} rect Partial bounding client rect fields.
     */
    setBoundingRect(rect) {
        this._rect = { ...this._rect, ...rect };
    }

    /**
     * Returns the total number of registered listeners across all types and phases.
     * @returns {number}
     */
    listenerCount() {
        return countListenersInMap(this.listeners);
    }

    /**
     * Returns the first descendant element matching a simple selector.
     * @param {string} selector Simple CSS selector.
     * @returns {MockElement | null}
     */
    querySelector(selector) {
        return this.querySelectorAll(selector)[0] ?? null;
    }

    /**
     * Returns all descendant elements matching a simple selector in document order.
     * @param {string} selector Simple CSS selector.
     * @returns {Array<MockElement>}
     */
    querySelectorAll(selector) {
        const results = [];
        collectMatchingElements(this, selector, results);
        return results;
    }

    /**
     * Records a pointer capture release call.
     * @param {number} pointerId Released pointer identifier.
     */
    releasePointerCapture(pointerId) {
        this.releasedPointers.push(pointerId);
    }

    /**
     * Removes an attribute and resets matching boolean properties.
     * @param {string} name Attribute name.
     */
    removeAttribute(name) {
        this.attributes.delete(name);
        if (name === "hidden") {
            this.hidden = false;
        } else if (name === "disabled") {
            this.disabled = false;
        } else if (name === "checked") {
            this.checked = false;
        } else if (name === "readonly") {
            this.readOnly = false;
        }
    }

    /**
     * Removes a previously registered event listener.
     * @param {string} type Event type name.
     * @param {Function} handler Callback function.
     * @param {boolean | { capture?: boolean }} [captureOrOptions] Capture flag or listener options.
     */
    removeEventListener(type, handler, captureOrOptions = false) {
        removeListenerFromMap(this.listeners, type, handler, captureOrOptions);
    }

    /**
     * No-op stub for element.scrollIntoView().
     */
    scrollIntoView() {}

    /**
     * Selects the full value range on input-like elements.
     */
    select() {
        this.selectionStart = 0;
        this.selectionEnd = String(this.value ?? "").length;
    }

    /**
     * Sets an attribute and synchronizes common reflected DOM properties.
     * @param {string} name Attribute name.
     * @param {unknown} value Attribute value.
     */
    setAttribute(name, value) {
        const stringValue = String(value);
        this.attributes.set(name, stringValue);
        if (name === "class") {
            this.className = stringValue;
        } else if (name === "hidden") {
            this.hidden = true;
        } else if (name === "disabled") {
            this.disabled = true;
        } else if (name === "checked") {
            this.checked = true;
        } else if (name === "readonly") {
            this.readOnly = true;
        } else if (name === "type") {
            this.type = stringValue;
        } else if (name === "title") {
            this.title = stringValue;
        }
    }

    /**
     * Records a pointer capture call.
     * @param {number} pointerId Captured pointer identifier.
     */
    setPointerCapture(pointerId) {
        this.capturedPointers.push(pointerId);
    }

    /**
     * Sets input text selection bounds.
     * @param {number} start Selection start offset.
     * @param {number} end Selection end offset.
     */
    setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
    }

    /**
     * Formats a compact single-line representation for Node.js `util.inspect`.
     * @returns {string}
     */
    [CUSTOM_INSPECT_SYMBOL]() {
        const tag = this.tagName.toLowerCase();
        const idSuffix = this.id ? `#${this.id}` : "";
        const classTokens = this._className
            ? this._className.trim().split(WHITESPACE_PATTERN).filter(Boolean)
            : [];
        const classSuffix = classTokens.length > 0 ? `.${classTokens.join(".")}` : "";
        return `MockElement <${tag}${idSuffix}${classSuffix}>`;
    }
}

/**
 * Creates a minimal mock Document object with element, fragment, selector, and custom element support.
 * @returns {object}
 */
export function createMockDocument() {
    const customRegistry = new Map();
    const customElements = {
        define(tagName, customElementClass) {
            customRegistry.set(String(tagName).toLowerCase(), customElementClass);
        },
        get(tagName) {
            return customRegistry.get(String(tagName).toLowerCase());
        },
    };
    const documentObject = {
        addEventListener(type, handler, captureOrOptions = false) {
            addListenerToMap(this.listeners, type, handler, captureOrOptions);
        },
        createDocumentFragment() {
            return new MockNode(documentObject, 11);
        },
        createElement(tagName) {
            const CustomElementClass = customRegistry.get(String(tagName).toLowerCase());
            if (CustomElementClass) {
                return createCustomElementInstance(documentObject, tagName, CustomElementClass);
            }
            return new MockElement(documentObject, tagName);
        },
        createElementNS(_namespace, tagName) {
            return new MockElement(documentObject, tagName);
        },
        createTextNode(text) {
            return new MockNode(documentObject, 3, text);
        },
        dispatchEvent(rawEvent) {
            const event = createDispatchedEvent(documentObject, rawEvent);
            invokeListeners(documentObject, `${event.type}:capture`, event);
            if (!event._stopped) {
                invokeListeners(documentObject, `${event.type}:bubble`, event);
            }
            return event;
        },
        getElementById(id) {
            return this.body.querySelector(`#${id}`);
        },
        listenerCount() {
            return countListenersInMap(this.listeners);
        },
        querySelector(selector) {
            return this.body.querySelector(selector);
        },
        querySelectorAll(selector) {
            return this.body.querySelectorAll(selector);
        },
        registerCustomElement(tagName, customElementClass) {
            customRegistry.set(String(tagName).toLowerCase(), customElementClass);
        },
        removeEventListener(type, handler, captureOrOptions = false) {
            removeListenerFromMap(this.listeners, type, handler, captureOrOptions);
        },
        [CUSTOM_INSPECT_SYMBOL]() {
            return `MockDocument(children=${this.body?.childNodes.length ?? 0})`;
        },
    };
    defineNonEnumerableProperties(documentObject, {
        activeElement: null,
        body: null,
        customElements,
        documentElement: null,
        head: null,
        listeners: new Map(),
    });

    documentObject.documentElement = new MockElement(documentObject, "html");
    documentObject.documentElement.dataset.theme = "dark";
    documentObject.head = new MockElement(documentObject, "head");
    documentObject.body = new MockElement(documentObject, "body");
    documentObject.documentElement.appendChild(documentObject.head);
    documentObject.documentElement.appendChild(documentObject.body);
    return documentObject;
}

/**
 * Creates a mock Document populated by cloning a cached parsed <body> template of `frontend/index.html`.
 * Every cloned node receives a fresh `ownerDocument` pointing to the returned document so no mutable
 * DOM state is ever shared across tests.
 * @param {string} [htmlPath] Optional path override for index.html.
 * @returns {object}
 */
export function createMockDocumentFromIndexHtml(htmlPath = INDEX_HTML_PATH) {
    const resolvedPath = path.resolve(htmlPath);
    let templateBody = INDEX_BODY_TEMPLATE_CACHE.get(resolvedPath);
    if (templateBody === undefined) {
        const html = fs.readFileSync(resolvedPath, "utf8");
        const bodyMatch = html.match(BODY_PATTERN);
        assert.ok(bodyMatch, "index.html must contain body");
        const templateDocument = createMockDocument();
        parseHtmlIntoBody(templateDocument, bodyMatch[1]);
        templateBody = templateDocument.body;
        INDEX_BODY_TEMPLATE_CACHE.set(resolvedPath, templateBody);
    }
    const documentObject = createMockDocument();
    const clonedBody = templateBody.cloneNode(true);
    assignOwnerDocumentRecursive(clonedBody, documentObject);
    documentObject.documentElement.removeChild(documentObject.body);
    documentObject.body = clonedBody;
    documentObject.documentElement.appendChild(clonedBody);
    return documentObject;
}

/**
 * Creates a mock global window-like object with listener tracking and viewport dimensions.
 * @param {object} [overrides] Optional property overrides (e.g. innerWidth, innerHeight, navigator).
 * @returns {object}
 */
export function createMockGlobalObject(overrides = {}) {
    const listeners = new Map();
    const localRegistry = new Map();
    const defaultCustomElements = overrides.document?.customElements ?? {
        define(tagName, customElementClass) {
            localRegistry.set(String(tagName).toLowerCase(), customElementClass);
        },
        get(tagName) {
            return localRegistry.get(String(tagName).toLowerCase());
        },
    };
    const globalObject = {
        HTMLElement: MockElement,
        innerHeight: 860,
        innerWidth: 1344,
        addEventListener(type, handler, captureOrOptions = false) {
            addListenerToMap(listeners, type, handler, captureOrOptions);
        },
        dispatchEvent(rawEvent) {
            const event = createDispatchedEvent(this, rawEvent);
            invokeListeners(this, `${event.type}:capture`, event);
            if (!event._stopped) {
                invokeListeners(this, `${event.type}:bubble`, event);
            }
            return event;
        },
        listenerCount() {
            return countListenersInMap(listeners);
        },
        removeEventListener(type, handler, captureOrOptions = false) {
            removeListenerFromMap(listeners, type, handler, captureOrOptions);
        },
    };
    defineNonEnumerableProperties(globalObject, {
        customElements: defaultCustomElements,
        listeners,
    });
    return Object.assign(globalObject, overrides);
}

/**
 * Creates a minimal CSSStyleDeclaration mock supporting custom properties and inline style fields.
 * @returns {object}
 */
export function createMockStyleDeclaration() {
    const customProperties = new Map();
    return {
        display: "",
        height: "",
        left: "",
        top: "",
        transform: "",
        width: "",
        getPropertyValue(name) {
            return customProperties.get(name) ?? "";
        },
        removeProperty(name) {
            const previous = customProperties.get(name) ?? "";
            customProperties.delete(name);
            return previous;
        },
        setProperty(name, value) {
            customProperties.set(name, String(value));
        },
    };
}

/**
 * Yields to the macrotask queue so pending microtasks and zero-delay callbacks flush.
 * @returns {Promise<void>}
 */
export async function flushMicrotasks() {
    await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Evaluates a CSS selector (including compound, comma, child, and descendant combinators) against an element.
 * @param {MockElement} element Candidate element.
 * @param {string} selector CSS selector string.
 * @returns {boolean}
 */
export function matchesSimpleSelector(element, selector) {
    const trimmed = String(selector ?? "").trim();
    if (!trimmed) {
        return false;
    }
    const groups = splitSelectorList(trimmed);
    for (const group of groups) {
        if (matchesComplexSelector(element, group)) {
            return true;
        }
    }
    return false;
}

function camelToDataAttribute(camelKey) {
    return `data-${camelKey.replace(CAMEL_UPPER_PATTERN, (char) => `-${char.toLowerCase()}`)}`;
}

function createMockDataset(element) {
    return new Proxy(Object.create(null), {
        deleteProperty(_target, prop) {
            if (typeof prop === "string") {
                element.attributes.delete(camelToDataAttribute(prop));
            }
            return true;
        },
        get(_target, prop) {
            if (typeof prop !== "string") {
                return undefined;
            }
            const attrName = camelToDataAttribute(prop);
            return element.attributes.has(attrName) ? element.attributes.get(attrName) : undefined;
        },
        getOwnPropertyDescriptor(_target, prop) {
            if (typeof prop !== "string") {
                return undefined;
            }
            const attrName = camelToDataAttribute(prop);
            if (!element.attributes.has(attrName)) {
                return undefined;
            }
            return {
                configurable: true,
                enumerable: true,
                value: element.attributes.get(attrName),
                writable: true,
            };
        },
        has(_target, prop) {
            return typeof prop === "string" && element.attributes.has(camelToDataAttribute(prop));
        },
        ownKeys() {
            const keys = [];
            for (const attrName of element.attributes.keys()) {
                if (attrName.startsWith("data-")) {
                    keys.push(
                        attrName
                            .slice(5)
                            .replace(DATA_DASH_PATTERN, (_, ch) => ch.toUpperCase())
                    );
                }
            }
            return keys;
        },
        set(_target, prop, value) {
            if (typeof prop === "string") {
                element.attributes.set(camelToDataAttribute(prop), String(value));
            }
            return true;
        },
    });
}

function matchesSelectorToken(element, token) {
    if (token.startsWith("#")) {
        return element.id === token.slice(1);
    }
    if (token.startsWith(".")) {
        return element.classList.contains(token.slice(1));
    }
    if (token.startsWith("[") && token.endsWith("]")) {
        const inner = token.slice(1, -1).trim();
        const equalsIndex = inner.indexOf("=");
        if (equalsIndex === -1) {
            return element.attributes.has(inner);
        }
        const attributeName = inner.slice(0, equalsIndex).trim();
        const expectedValue = inner.slice(equalsIndex + 1).trim().replace(QUOTE_TRIM_PATTERN, "");
        if (attributeName === "type") {
            return (element.getAttribute("type") ?? element.type) === expectedValue;
        }
        return element.getAttribute(attributeName) === expectedValue;
    }
    return element.tagName === token.toUpperCase();
}

function matchesCompoundSelector(element, compound) {
    if (!element || element.nodeType !== 1) {
        return false;
    }
    const tokens = compound.match(COMPOUND_TOKEN_PATTERN);
    if (!tokens || tokens.length === 0) {
        return false;
    }
    if (tokens.join("") !== compound) {
        return false;
    }
    for (const token of tokens) {
        if (!matchesSelectorToken(element, token)) {
            return false;
        }
    }
    return true;
}

function splitSelectorList(selector) {
    const groups = [];
    let current = "";
    let bracketDepth = 0;
    for (let i = 0; i < selector.length; i += 1) {
        const ch = selector[i];
        if (ch === "[") {
            bracketDepth += 1;
        } else if (ch === "]" && bracketDepth > 0) {
            bracketDepth -= 1;
        } else if (ch === "," && bracketDepth === 0) {
            if (current.trim()) {
                groups.push(current.trim());
            }
            current = "";
            continue;
        }
        current += ch;
    }
    if (current.trim()) {
        groups.push(current.trim());
    }
    return groups;
}

function tokenizeComplexSelector(selector) {
    const parts = [];
    let current = "";
    let bracketDepth = 0;
    for (let i = 0; i < selector.length; i += 1) {
        const ch = selector[i];
        if (ch === "[") {
            bracketDepth += 1;
            current += ch;
        } else if (ch === "]") {
            if (bracketDepth > 0) {
                bracketDepth -= 1;
            }
            current += ch;
        } else if (bracketDepth === 0 && ch === ">") {
            if (current.trim()) {
                parts.push(current.trim());
                current = "";
            }
            parts.push(">");
        } else if (bracketDepth === 0 && (ch === " " || ch === "\t" || ch === "\n")) {
            if (current.trim()) {
                parts.push(current.trim());
                current = "";
            }
        } else {
            current += ch;
        }
    }
    if (current.trim()) {
        parts.push(current.trim());
    }
    return parts;
}

function matchesComplexSelector(element, selector) {
    const tokens = tokenizeComplexSelector(selector);
    if (tokens.length === 0) {
        return false;
    }
    const matchFrom = (node, index) => {
        if (!matchesCompoundSelector(node, tokens[index])) {
            return false;
        }
        if (index === 0) {
            return true;
        }
        if (tokens[index - 1] === ">") {
            const parent = node.parentNode;
            return parent !== null && parent.nodeType === 1 && matchFrom(parent, index - 2);
        }
        let cursor = node.parentNode;
        while (cursor !== null && cursor !== undefined) {
            if (cursor.nodeType === 1 && matchFrom(cursor, index - 1)) {
                return true;
            }
            cursor = cursor.parentNode ?? null;
        }
        return false;
    };
    return matchFrom(element, tokens.length - 1);
}

/**
 * Parses HTML tag attributes into a MockElement instance.
 * @param {MockElement} element Target element.
 * @param {string} rawAttributes Raw attribute substring from an opening HTML tag.
 */
export function parseTagAttributes(element, rawAttributes) {
    ATTRIBUTE_TOKEN_PATTERN.lastIndex = 0;
    let match = ATTRIBUTE_TOKEN_PATTERN.exec(rawAttributes);
    while (match !== null) {
        const [, attributeName, attributeValue] = match;
        element.setAttribute(attributeName, attributeValue ?? "");
        match = ATTRIBUTE_TOKEN_PATTERN.exec(rawAttributes);
    }
}

/**
 * Polls a synchronous or asynchronous predicate until it returns a truthy value or `timeoutMs` elapses.
 * Resolves immediately on the first truthy evaluation so local tests stay fast while CI tolerates
 * transient CPU contention.
 * @template T
 * @param {() => T | Promise<T>} predicate Condition callback returning a truthy value when ready.
 * @param {{ intervalMs?: number, timeoutMs?: number }} [options] Optional polling interval and timeout.
 * @returns {Promise<T>}
 */
export async function waitForCondition(predicate, options = {}) {
    const isCi =
        typeof process !== "undefined" &&
        (process.env?.CI === "true" || process.env?.CI === "1");
    const rawTimeout = options.timeoutMs;
    const timeoutMs =
        typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout >= 0
            ? rawTimeout
            : isCi
              ? 5000
              : 1500;
    const rawInterval = options.intervalMs;
    const intervalMs =
        typeof rawInterval === "number" && Number.isFinite(rawInterval) && rawInterval >= 1
            ? rawInterval
            : 5;
    const deadlineMs = Date.now() + timeoutMs;
    while (true) {
        const result = await predicate();
        if (result || Date.now() >= deadlineMs) {
            return result;
        }
        await waitMs(intervalMs);
    }
}

/**
 * Waits for the specified number of milliseconds.
 * @param {number} milliseconds Delay duration in milliseconds.
 * @returns {Promise<void>}
 */
export async function waitMs(milliseconds) {
    await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Stores a listener entry in a phase-keyed Map.
 * @param {Map<string, Array<Function>>} listenerMap Target listener map.
 * @param {string} type Event type name.
 * @param {Function} handler Callback function.
 * @param {boolean | { capture?: boolean }} captureOrOptions Capture flag or listener options.
 */
function addListenerToMap(listenerMap, type, handler, captureOrOptions) {
    const signal =
        typeof captureOrOptions === "object" && captureOrOptions !== null
            ? captureOrOptions.signal
            : null;
    if (signal?.aborted) {
        return;
    }
    const key = buildListenerKey(type, captureOrOptions);
    if (!listenerMap.has(key)) {
        listenerMap.set(key, []);
    }
    const entries = listenerMap.get(key);
    if (!entries.includes(handler)) {
        entries.push(handler);
    }
    if (signal && typeof signal.addEventListener === "function") {
        signal.addEventListener(
            "abort",
            () => removeListenerFromMap(listenerMap, type, handler, captureOrOptions),
            { once: true }
        );
    }
}

/**
 * Updates `ownerDocument` on a cloned node and every descendant without altering enumerability.
 * @param {MockNode} node Root node of the cloned subtree.
 * @param {object} ownerDocument Fresh owning mock document.
 */
function assignOwnerDocumentRecursive(node, ownerDocument) {
    node.ownerDocument = ownerDocument;
    for (const child of node.childNodes) {
        assignOwnerDocumentRecursive(child, ownerDocument);
    }
}

/**
 * Computes the Map key for an event type and capture/bubble phase.
 * @param {string} type Event type name.
 * @param {boolean | { capture?: boolean }} captureOrOptions Capture flag or listener options.
 * @returns {string}
 */
function buildListenerKey(type, captureOrOptions) {
    const useCapture =
        typeof captureOrOptions === "boolean"
            ? captureOrOptions
            : Boolean(captureOrOptions?.capture);
    return `${type}:${useCapture ? "capture" : "bubble"}`;
}

/**
 * Builds the ancestor propagation chain from target up to ownerDocument.
 * @param {MockElement} element Event target element.
 * @returns {Array<object>}
 */
function buildPropagationChain(element) {
    const chain = [];
    let cursor = element;
    while (cursor !== null && cursor !== undefined) {
        chain.push(cursor);
        cursor = cursor.parentNode ?? null;
    }
    if (element.ownerDocument) {
        chain.push(element.ownerDocument);
    }
    return chain;
}

/**
 * Recursively collects descendant MockElements matching a simple selector.
 * @param {MockNode} parentNode Container node to traverse.
 * @param {string} selector Simple CSS selector.
 * @param {Array<MockElement>} results Output accumulator.
 */
function collectMatchingElements(parentNode, selector, results) {
    for (const child of parentNode.childNodes) {
        if (child.nodeType === 1) {
            if (matchesSimpleSelector(child, selector)) {
                results.push(child);
            }
            collectMatchingElements(child, selector, results);
        }
    }
}

/**
 * Counts all registered listener entries across a listener map.
 * @param {Map<string, Array<Function>>} listenerMap Listener map to inspect.
 * @returns {number}
 */
function countListenersInMap(listenerMap) {
    let total = 0;
    for (const entries of listenerMap.values()) {
        total += entries.length;
    }
    return total;
}

/**
 * Instantiates a MockElement augmented with methods from a registered custom element class.
 * @param {object} documentObject Owning mock document.
 * @param {string} tagName Custom element tag name.
 * @param {Function} customElementClass Custom element constructor.
 * @returns {MockElement}
 */
function createCustomElementInstance(documentObject, tagName, customElementClass) {
    const instance = new MockElement(documentObject, tagName);
    const prototype = Object.create(MockElement.prototype);
    for (const propertyName of Object.getOwnPropertyNames(customElementClass.prototype)) {
        if (propertyName === "constructor") {
            continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(
            customElementClass.prototype,
            propertyName
        );
        if (descriptor) {
            Object.defineProperty(prototype, propertyName, descriptor);
        }
    }
    Object.setPrototypeOf(instance, prototype);
    instance._blobUrl = null;
    instance._disposed = false;
    defineNonEnumerableProperties(instance, {
        _context: null,
        _metadataNode: null,
        _pluginContext: null,
        _viewerContainer: null,
    });
    return instance;
}

/**
 * Builds a normalized synthetic event object with stop/prevent helpers.
 * @param {object} target Dispatch target node.
 * @param {object} rawEvent Caller-provided event properties.
 * @returns {object}
 */
function createDispatchedEvent(target, rawEvent) {
    const bubbles = typeof rawEvent?.bubbles === "boolean" ? rawEvent.bubbles : true;
    const cancelable = typeof rawEvent?.cancelable === "boolean" ? rawEvent.cancelable : false;
    const dispatchedEvent = {
        altKey: false,
        bubbles,
        button: 0,
        cancelable,
        ctrlKey: false,
        currentTarget: target,
        defaultPrevented: false,
        key: "",
        metaKey: false,
        preventDefault() {
            this.defaultPrevented = true;
        },
        shiftKey: false,
        stopImmediatePropagation() {
            this._stopped = true;
            this._immediateStopped = true;
        },
        stopPropagation() {
            this._stopped = true;
        },
        target,
        type: rawEvent.type,
        ...rawEvent,
        _immediateStopped: false,
        _stopped: false,
    };
    if (rawEvent && "detail" in rawEvent) {
        dispatchedEvent.detail = rawEvent.detail;
    }
    return dispatchedEvent;
}

/**
 * Defines writable, configurable, non-enumerable properties so Node.js `node:assert` diffs
 * never traverse recursive DOM graph links or listener closures.
 * @param {object} target Target mock object.
 * @param {Record<string, unknown>} properties Property map to attach.
 */
function defineNonEnumerableProperties(target, properties) {
    for (const [name, value] of Object.entries(properties)) {
        Object.defineProperty(target, name, {
            configurable: true,
            enumerable: false,
            value,
            writable: true,
        });
    }
}

/**
 * Invokes all listeners registered for a specific phase key on a target node.
 * @param {object} target Target node or document.
 * @param {string} key Phase-qualified listener map key.
 * @param {object} event Dispatched event object.
 */
function invokeListeners(target, key, event) {
    const listeners = target?.listeners?.get(key);
    if (!listeners || listeners.length === 0) {
        return;
    }
    event.currentTarget = target;
    for (const listener of [...listeners]) {
        listener(event);
        if (event._immediateStopped) {
            break;
        }
    }
}

/**
 * Parses HTML body markup into the mock document body tree.
 * @param {object} documentObject Target mock document.
 * @param {string} bodyHtml Inner HTML of the <body> element.
 */
function parseHtmlIntoBody(documentObject, bodyHtml) {
    HTML_TOKEN_PATTERN.lastIndex = 0;
    const stack = [documentObject.body];
    let match = HTML_TOKEN_PATTERN.exec(bodyHtml);
    while (match !== null) {
        const [, closeTag, openTag, rawAttributes, rawText] = match;
        if (closeTag) {
            if (stack.length > 1) {
                stack.pop();
            }
        } else if (openTag) {
            const lowerTag = openTag.toLowerCase();
            const isSelfClosing = (rawAttributes ?? "").trim().endsWith("/");
            if (lowerTag !== "script") {
                const element = documentObject.createElement(lowerTag);
                parseTagAttributes(element, rawAttributes ?? "");
                stack[stack.length - 1].appendChild(element);
                if (!VOID_HTML_TAGS.has(lowerTag) && !isSelfClosing) {
                    stack.push(element);
                }
            }
        } else if (rawText && rawText.trim().length > 0) {
            stack[stack.length - 1].appendChild(documentObject.createTextNode(rawText.trim()));
        }
        match = HTML_TOKEN_PATTERN.exec(bodyHtml);
    }
}

/**
 * Removes a listener entry from a phase-keyed Map.
 * @param {Map<string, Array<Function>>} listenerMap Target listener map.
 * @param {string} type Event type name.
 * @param {Function} handler Callback function.
 * @param {boolean | { capture?: boolean }} captureOrOptions Capture flag or listener options.
 */
function removeListenerFromMap(listenerMap, type, handler, captureOrOptions) {
    const key = buildListenerKey(type, captureOrOptions);
    const entries = listenerMap.get(key);
    if (!entries) {
        return;
    }
    const index = entries.indexOf(handler);
    if (index !== -1) {
        entries.splice(index, 1);
    }
}
