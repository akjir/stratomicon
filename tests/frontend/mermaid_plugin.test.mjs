// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit, security, lifecycle, and Shell integration tests for the optional Core `mermaid` plugin
 * (`plugins/core/mermaid/`): SVG sanitization, isolated iframe teardown, Web Component UX, and
 * clean zero-footprint unload + disabled-block fallback.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { mountApp } from "../../frontend/app.js";
import {
    disposeAllLazyPluginRuntimes,
    getTrackedLazyPluginIds,
} from "../../frontend/plugin-host/lazy_runtime.js";
import * as mermaidBlockModule from "../../plugins/core/mermaid/ui/mermaid-block.js";
import {
    acquireMermaidMount,
    disposeMermaidRuntime,
    getMermaidRuntimeDiagnosticsForTests,
    releaseMermaidMount,
    renderMermaidDiagram,
    setMermaidRendererForTests,
    trimMermaidMemory,
} from "../../plugins/core/mermaid/ui/mermaid_engine.js";
import {
    MAX_MERMAID_SVG_BYTES,
    sanitizeCssText,
    sanitizeMermaidSvg,
} from "../../plugins/core/mermaid/ui/mermaid_svg_sanitize.js";
import {
    MockElement,
    createMockDocument,
    createMockDocumentFromIndexHtml,
    flushMicrotasks,
} from "./helpers/mock_dom.mjs";
import { createSkeletonTransport } from "./helpers/shell_harness.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = path.resolve(TESTS_DIR, "..", "..");

/**
 * Minimal lightweight XML-to-MockElement parser emulating `DOMParser.parseFromString(svg, "image/svg+xml")`
 * for deterministic Node unit testing of `sanitizeMermaidSvg`.
 * @param {string} xmlText Raw SVG markup string.
 * @returns {Document}
 */
function parseSimpleSvgToMockDoc(xmlText) {
    const doc = createMockDocument();
    if (!xmlText.trim().startsWith("<") || xmlText.includes("<parsererror")) {
        const errRoot = doc.createElement("parsererror");
        errRoot.textContent = "XML parse error";
        doc.documentElement = errRoot;
        doc.body.replaceChildren(errRoot);
        return doc;
    }

    const tokenPattern = /<\/([A-Za-z][A-Za-z0-9:_-]*)\s*>|<([A-Za-z][A-Za-z0-9:_-]*)([^>]*?)(\/?)>|([^<]+)/g;
    const attrPattern = /([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    /** @type {Array<any>} */
    const stack = [];
    let root = null;
    let match = tokenPattern.exec(xmlText);
    while (match !== null) {
        if (match[1]) {
            if (stack.length > 0) {
                stack.pop();
            }
        } else if (match[2]) {
            const tagName = match[2];
            const rawAttrs = match[3] ?? "";
            const selfClosing = match[4] === "/";
            const element = doc.createElement(tagName);
            element.localName = tagName.toLowerCase();
            attrPattern.lastIndex = 0;
            let attrMatch = attrPattern.exec(rawAttrs);
            while (attrMatch !== null) {
                element.setAttribute(attrMatch[1], attrMatch[2] ?? attrMatch[3] ?? "");
                attrMatch = attrPattern.exec(rawAttrs);
            }
            if (stack.length === 0) {
                root = element;
            } else {
                stack[stack.length - 1].appendChild(element);
            }
            if (!selfClosing) {
                stack.push(element);
            }
        } else if (match[5] && stack.length > 0) {
            const parent = stack[stack.length - 1];
            parent.appendChild(doc.createTextNode(match[5]));
        }
        match = tokenPattern.exec(xmlText);
    }
    if (root === null) {
        const errRoot = doc.createElement("parsererror");
        doc.documentElement = errRoot;
        return doc;
    }
    doc.documentElement = root;
    doc.body.replaceChildren(root);
    return doc;
}

function createMockDomParserGlobal() {
    return {
        DOMParser: class MockDOMParser {
            parseFromString(source) {
                return parseSimpleSvgToMockDoc(source);
            }
        },
        HTMLElement: MockElement,
    };
}

function makeMermaidBlock(id, body, caption = null, extraFields = []) {
    const children = [
        { arguments: [{ kind: "quoted", value: body }], kind: "field", name: "body" },
    ];
    if (caption !== null) {
        children.push({
            arguments: [{ kind: "quoted", value: caption }],
            kind: "field",
            name: "caption",
        });
    }
    for (const extra of extraFields) {
        children.push({ ...extra, kind: "field" });
    }
    return { children, directive: "mermaid_diagram", id };
}

test("sanitizeMermaidSvg strips XSS elements, event handlers, unsafe URLs, and CSS exfiltration while preserving safe Mermaid SVG", () => {
    const hostDoc = createMockDocument();
    const globalObject = createMockDomParserGlobal();
    const hostileSvg = [
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" onload="alert(1)">',
        "<style>",
        "@import url(https://evil.example/a.css);",
        ".node { fill: #fff; background-image: url(https://evil.example/leak.png); marker-end: url(#arrow); }",
        "</style>",
        "<script>alert('xss')</script>",
        '<iframe src="https://evil.example"></iframe>',
        '<image href="https://evil.example/pixel.png" />',
        '<g onclick="steal()" style="fill: red; background: url(javascript:alert(1)); marker-end: url(#arrow)">',
        '<a href="javascript:alert(2)" xlink:href="https://evil.example"><text>Node A</text></a>',
        '<use href="#safe-marker" />',
        '<foreignObject width="80" height="24"><div xmlns="http://www.w3.org/1999/xhtml"><span onclick="evil()">Label</span><script>bad()</script></div></foreignObject>',
        "</g>",
        "</svg>",
    ].join("");

    const result = sanitizeMermaidSvg(hostDoc, hostileSvg, globalObject);
    assert.equal(result.ok, true);
    assert.ok(result.svgElement);
    assert.equal(result.svgElement.getAttribute("onload"), null);
    assert.equal(result.svgElement.querySelector("script"), null);
    assert.equal(result.svgElement.querySelector("iframe"), null);
    assert.equal(result.svgElement.querySelector("image"), null);

    const group = result.svgElement.querySelector("g");
    assert.ok(group);
    assert.equal(group.getAttribute("onclick"), null);
    const groupStyle = group.getAttribute("style") ?? "";
    assert.equal(groupStyle.includes("javascript:"), false);
    assert.equal(groupStyle.includes("url(#arrow)"), true);

    const anchor = result.svgElement.querySelector("a");
    assert.ok(anchor);
    assert.equal(anchor.getAttribute("href"), null);
    assert.equal(anchor.getAttribute("xlink:href"), null);

    const useNode = result.svgElement.querySelector("use");
    assert.ok(useNode);
    assert.equal(useNode.getAttribute("href"), "#safe-marker");

    const foreignSpan = result.svgElement.querySelector("span");
    assert.ok(foreignSpan);
    assert.equal(foreignSpan.getAttribute("onclick"), null);
    assert.equal(foreignSpan.textContent, "Label");

    const styleNode = result.svgElement.querySelector("style");
    assert.ok(styleNode);
    assert.equal(styleNode.textContent.includes("@import"), false);
    assert.equal(styleNode.textContent.includes("https://evil.example"), false);
    assert.equal(styleNode.textContent.includes("url(#arrow)"), true);

    // Rejects parsererror, non-SVG root, and oversized SVG payloads.
    assert.equal(sanitizeMermaidSvg(hostDoc, "<parsererror>bad</parsererror>", globalObject).ok, false);
    assert.equal(sanitizeMermaidSvg(hostDoc, "<div>not svg</div>", globalObject).ok, false);
    assert.equal(
        sanitizeMermaidSvg(hostDoc, `<svg>${"a".repeat(MAX_MERMAID_SVG_BYTES + 1)}</svg>`, globalObject).ok,
        false
    );

    // Pure CSS sanitizer strips expression(), -moz-binding, vbscript:, and external url().
    const cleanedCss = sanitizeCssText(
        "color: red; width: expression(alert(1)); background: url( 'https://x.test/1' ); mask: url(#m1);"
    );
    assert.equal(cleanedCss.includes("expression("), false);
    assert.equal(cleanedCss.includes("https://x.test"), false);
    assert.equal(cleanedCss.includes("url(#m1)"), true);

    // Hardened CSS sanitizer blocks hex escapes, comment-split tokens, whitespace url(), quoted parens, image-set(), and @font-face.
    const bypassVectors = [
        "background: \\75rl(https://evil.example/hex1);",
        "background: u\\72 l(https://evil.example/hex2);",
        "background: /*c*/url(https://evil.example/comment1);",
        "background: u/**/rl(https://evil.example/comment2);",
        "background: url (https://evil.example/space);",
        'background: url("https://evil.example/parens(1)");',
        'background: image-set("https://evil.example/set.png" 1x);',
        '@im/**/port "https://evil.example/import1.css";',
        '@\\69mport url(https://evil.example/import2.css);',
        "@font-face { font-family: Evil; src: url(https://evil.example/font.woff2); }",
        "width: exp/**/ression(alert(1));",
        "width: \\65 xpression(alert(2));",
        "behavior/*x*/: url(https://evil.example/h.htc);",
    ];
    for (const vector of bypassVectors) {
        const sanitized = sanitizeCssText(vector);
        assert.equal(
            sanitized.toLowerCase().includes("evil.example"),
            false,
            `CSS sanitizer must neutralize external URL in: ${vector} -> ${sanitized}`
        );
        assert.equal(
            sanitized.toLowerCase().includes("expression("),
            false,
            `CSS sanitizer must neutralize expression() in: ${vector} -> ${sanitized}`
        );
        assert.equal(
            sanitized.toLowerCase().includes("@import"),
            false,
            `CSS sanitizer must neutralize @import in: ${vector} -> ${sanitized}`
        );
        assert.equal(
            sanitized.toLowerCase().includes("@font-face"),
            false,
            `CSS sanitizer must neutralize @font-face in: ${vector} -> ${sanitized}`
        );
    }
    assert.equal(
        sanitizeCssText('background: url("https://evil.example/parens(1)");').includes('")'),
        false,
        "quoted parentheses inside url() must be stripped completely without trailing quote garbage"
    );
});

test("sanitizeCssText blocks multi-pass reassembly bypasses and fails closed on non-convergent CSS", () => {
    const hostDoc = createMockDocument();
    const globalObject = createMockDomParserGlobal();

    const reassemblyVectors = [
        'background: u-moz-bindingrl("https://evil.test/x.png");',
        '@imp-moz-bindingort "https://evil.test/x.css";',
        '@im@import;port "https://evil.test/x.css";',
        '@font@font-face{}-face{ font-family: Evil; src: url("https://evil.test/f.woff2"); }',
        "width: expreexpression(ssion(alert(1)));",
        'background: \\\\-moz-binding75rl("https://evil.test/esc.png");',
        'background: u/expression(*comment*expression()/rl("https://evil.test/c.png");',
    ];
    for (const vector of reassemblyVectors) {
        const sanitized = sanitizeCssText(vector);
        const lower = sanitized.toLowerCase();
        assert.equal(lower.includes("evil.test"), false, `must neutralize external URL in: ${vector} -> ${sanitized}`);
        assert.equal(lower.includes("@import"), false, `must neutralize @import in: ${vector} -> ${sanitized}`);
        assert.equal(lower.includes("@font-face"), false, `must neutralize @font-face in: ${vector} -> ${sanitized}`);
        assert.equal(lower.includes("expression("), false, `must neutralize expression( in: ${vector} -> ${sanitized}`);
        assert.equal(lower.includes("url("), false, `must neutralize reassembled url( in: ${vector} -> ${sanitized}`);
    }

    // Deeply nested reassembly exceeding the bounded pass ceiling fails closed and drops <style>.
    const nonConvergentCss = `.safe { fill: #fff; } width: ${"expre".repeat(12)}expression(${"ssion(".repeat(12)}alert(1));`;
    assert.equal(
        sanitizeCssText(nonConvergentCss),
        "",
        "non-convergent CSS exceeding fixed-point pass limit must fail closed to empty string"
    );
    const nonConvergentSvg = `<svg xmlns="http://www.w3.org/2000/svg"><style>${nonConvergentCss}</style><rect width="10" height="10"/></svg>`;
    const sanitizedSvg = sanitizeMermaidSvg(hostDoc, nonConvergentSvg, globalObject);
    assert.equal(sanitizedSvg.ok, true);
    assert.equal(
        sanitizedSvg.svgElement?.querySelector("style"),
        null,
        "SVG <style> that fails to converge during CSS sanitization must be dropped"
    );
});

test("sanitizeMermaidSvg blocks external or scriptable url(...) on all SVG funciri presentation attributes while preserving local fragments", () => {
    const hostDoc = createMockDocument();
    const globalObject = createMockDomParserGlobal();
    const funciriAttributes = [
        "fill",
        "stroke",
        "filter",
        "clip-path",
        "mask",
        "marker-start",
        "marker-mid",
        "marker-end",
        "cursor",
    ];
    const hostileUrls = [
        "url(https://evil.test/leak.svg#p)",
        "url(/api/vault/secret)",
        "url(data:image/svg+xml,<svg/>)",
        "url(javascript:alert(1))",
        'URL("https://evil.test/upper.svg#u")',
        "url (https://evil.test/space.svg#s)",
        "\\75rl(https://evil.test/hex.svg#h)",
        'image-set("https://evil.test/set.png" 1x)',
        "url(#safe-id) url(https://evil.test/mixed.svg#m)",
    ];

    for (const attributeName of funciriAttributes) {
        for (const hostileValue of hostileUrls) {
            const svgMarkup = `<svg xmlns="http://www.w3.org/2000/svg"><path ${attributeName}='${hostileValue}' d="M0 0 L10 10"/></svg>`;
            const result = sanitizeMermaidSvg(hostDoc, svgMarkup, globalObject);
            assert.equal(result.ok, true);
            const pathNode = result.svgElement?.querySelector("path");
            assert.ok(pathNode);
            assert.equal(
                pathNode.getAttribute(attributeName),
                null,
                `${attributeName}="${hostileValue}" must be stripped`
            );
        }
    }

    // Valid local fragment references and plain paint/cursor values remain intact and properly scoped.
    const safeSvg = [
        '<svg xmlns="http://www.w3.org/2000/svg">',
        "<defs>",
        '<linearGradient id="grad-a"><stop offset="0%"/></linearGradient>',
        '<filter id="filt-a"></filter>',
        '<clipPath id="clip-a"></clipPath>',
        '<mask id="mask-a"></mask>',
        '<marker id="mark-a"></marker>',
        "</defs>",
        '<path fill="url(#grad-a) #fff" stroke="url(#grad-a)" filter="url(#filt-a)" clip-path="url(#clip-a)" mask="url(#mask-a)" marker-start="url(#mark-a)" marker-mid="url(#mark-a)" marker-end="url(#mark-a)" cursor="pointer" d="M0 0 L5 5"/>',
        "</svg>",
    ].join("");
    const safeResult = sanitizeMermaidSvg(hostDoc, safeSvg, globalObject);
    assert.equal(safeResult.ok, true);
    const safePath = safeResult.svgElement?.querySelector("path");
    const scopedGrad = safeResult.svgElement?.querySelector("lineargradient")?.getAttribute("id")
        ?? safeResult.svgElement?.querySelector("linearGradient")?.getAttribute("id");
    const scopedFilter = safeResult.svgElement?.querySelector("filter")?.getAttribute("id");
    const scopedClip = safeResult.svgElement?.querySelector("clippath")?.getAttribute("id")
        ?? safeResult.svgElement?.querySelector("clipPath")?.getAttribute("id");
    const scopedMask = safeResult.svgElement?.querySelector("mask")?.getAttribute("id");
    const scopedMarker = safeResult.svgElement?.querySelector("marker")?.getAttribute("id");
    assert.equal(safePath?.getAttribute("fill"), `url(#${scopedGrad}) #fff`);
    assert.equal(safePath?.getAttribute("stroke"), `url(#${scopedGrad})`);
    assert.equal(safePath?.getAttribute("filter"), `url(#${scopedFilter})`);
    assert.equal(safePath?.getAttribute("clip-path"), `url(#${scopedClip})`);
    assert.equal(safePath?.getAttribute("mask"), `url(#${scopedMask})`);
    assert.equal(safePath?.getAttribute("marker-start"), `url(#${scopedMarker})`);
    assert.equal(safePath?.getAttribute("marker-mid"), `url(#${scopedMarker})`);
    assert.equal(safePath?.getAttribute("marker-end"), `url(#${scopedMarker})`);
    assert.equal(safePath?.getAttribute("cursor"), "pointer");
});

test("sanitizeMermaidSvg scopes CSS IDs in compound class and pseudo selectors", () => {
    const hostDoc = createMockDocument();
    const globalObject = createMockDomParserGlobal();
    const svgWithCompoundSelectors = [
        '<svg id="stratomicon-mmd-1" xmlns="http://www.w3.org/2000/svg">',
        "<style>",
        "#stratomicon-mmd-1.flowchart { fill: #fff; }",
        "#stratomicon-mmd-1:hover { opacity: 0.9; }",
        '#stratomicon-mmd-1::after { content: ""; }',
        "#stratomicon-mmd-1.node:hover { stroke: #123; }",
        "</style>",
        '<g class="node"><rect width="10" height="10"/></g>',
        "</svg>",
    ].join("");

    const result = sanitizeMermaidSvg(hostDoc, svgWithCompoundSelectors, globalObject);
    assert.equal(result.ok, true);
    const scopedRootId = result.svgElement?.getAttribute("id");
    assert.ok(scopedRootId && scopedRootId !== "stratomicon-mmd-1");
    const cssText = result.svgElement?.querySelector("style")?.textContent ?? "";
    assert.equal(
        cssText.includes(`#${scopedRootId}.flowchart`),
        true,
        `expected compound class selector to be rewritten, got: ${cssText}`
    );
    assert.equal(
        cssText.includes(`#${scopedRootId}:hover`),
        true,
        `expected pseudo-class selector to be rewritten, got: ${cssText}`
    );
    assert.equal(
        cssText.includes(`#${scopedRootId}::after`),
        true,
        `expected pseudo-element selector to be rewritten, got: ${cssText}`
    );
    assert.equal(
        cssText.includes(`#${scopedRootId}.node:hover`),
        true,
        `expected chained compound+pseudo selector to be rewritten, got: ${cssText}`
    );
    assert.equal(cssText.includes("#fff"), true, "hex color literal must remain untouched");
    assert.equal(cssText.includes("#123"), true, "hex color literal must remain untouched");
});

test("sanitizeMermaidSvg parses HTML5 <br>/<hr> foreignObject labels via safe text/html fallback and scopes SVG IDs uniquely per mount", () => {
    const hostDoc = createMockDocument();
    const html5FallbackGlobal = {
        DOMParser: class StrictXmlPlusHtmlFallbackParser {
            parseFromString(source, mimeType) {
                if (mimeType === "image/svg+xml" && /<(?:br|hr)(?:\s[^>]*)?>/i.test(source)) {
                    const errDoc = createMockDocument();
                    const errNode = errDoc.createElement("parsererror");
                    errNode.textContent = "Unclosed HTML void tag in XML";
                    errDoc.documentElement = errNode;
                    errDoc.body.replaceChildren(errNode);
                    return errDoc;
                }
                const normalized =
                    mimeType === "text/html"
                        ? source.replace(/<(br|hr)(\s[^>]*)?>/gi, "<$1$2/>")
                        : source;
                return parseSimpleSvgToMockDoc(normalized);
            }
        },
        HTMLElement: MockElement,
    };

    const mermaidWithBr = [
        '<svg id="stratomicon-mmd-1" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100" aria-labelledby="stratomicon-mmd-1-title">',
        '<title id="stratomicon-mmd-1-title">Flow</title>',
        "<style>#stratomicon-mmd-1 .edge { marker-end: url(#stratomicon-mmd-1_arrow); fill: url(#stratomicon-mmd-1_grad); }</style>",
        "<defs>",
        '<linearGradient id="stratomicon-mmd-1_grad"><stop offset="0%"/></linearGradient>',
        '<marker id="stratomicon-mmd-1_arrow"><path d="M0,0 L4,2 L0,4 Z"/></marker>',
        '<symbol id="stratomicon-mmd-1_sym"><rect width="4" height="4"/></symbol>',
        "</defs>",
        '<g class="edge" marker-end="url(#stratomicon-mmd-1_arrow)" style="fill: url(#stratomicon-mmd-1_grad)">',
        '<use href="#stratomicon-mmd-1_sym"/>',
        '<foreignObject width="120" height="48"><div xmlns="http://www.w3.org/1999/xhtml"><p>Line 1<br>Line 2</p><img src="https://evil.example/x.png"/></div></foreignObject>',
        "</g>",
        "</svg>",
    ].join("");

    const mount1 = sanitizeMermaidSvg(hostDoc, mermaidWithBr, html5FallbackGlobal);
    const mount2 = sanitizeMermaidSvg(hostDoc, mermaidWithBr, html5FallbackGlobal);
    assert.equal(mount1.ok, true, "SVG with HTML5 <br> inside foreignObject must render cleanly");
    assert.equal(mount2.ok, true);
    assert.ok(mount1.svgElement?.querySelector("br"), "<br> element must survive safe HTML5 fallback");
    assert.equal(mount1.svgElement?.querySelector("img"), null, "<img> must still be stripped in fallback");

    const collectIds = (root) => {
        const ids = [];
        const stack = [root];
        while (stack.length > 0) {
            const node = stack.pop();
            const id = node?.getAttribute?.("id");
            if (id) {
                ids.push(id);
            }
            for (const child of node?.childNodes ?? []) {
                if (child?.nodeType === 1) {
                    stack.push(child);
                }
            }
        }
        return ids;
    };
    const ids1 = collectIds(mount1.svgElement);
    const ids2 = collectIds(mount2.svgElement);
    assert.ok(ids1.length >= 4, "mount1 must retain scoped IDs");
    const overlap = ids1.filter((id) => ids2.includes(id));
    assert.deepEqual(overlap, [], "two mounts of identical cached SVG must share zero duplicate DOM IDs");

    // Verify internal references inside mount1 point to mount1's scoped IDs.
    const scopedRootId1 = mount1.svgElement.getAttribute("id");
    const scopedMarkerId1 = mount1.svgElement.querySelector("marker")?.getAttribute("id");
    const scopedGradId1 = mount1.svgElement.querySelector("lineargradient")?.getAttribute("id")
        ?? mount1.svgElement.querySelector("linearGradient")?.getAttribute("id");
    const scopedSymId1 = mount1.svgElement.querySelector("symbol")?.getAttribute("id");
    const scopedTitleId1 = mount1.svgElement.querySelector("title")?.getAttribute("id");
    assert.ok(scopedRootId1 && scopedMarkerId1 && scopedGradId1 && scopedSymId1 && scopedTitleId1);
    assert.equal(mount1.svgElement.getAttribute("aria-labelledby"), scopedTitleId1);
    assert.equal(
        mount1.svgElement.querySelector("g")?.getAttribute("marker-end"),
        `url(#${scopedMarkerId1})`
    );
    assert.equal(
        mount1.svgElement.querySelector("g")?.getAttribute("style")?.includes(`url(#${scopedGradId1})`),
        true
    );
    assert.equal(mount1.svgElement.querySelector("use")?.getAttribute("href"), `#${scopedSymId1}`);
    const scopedStyleText1 = mount1.svgElement.querySelector("style")?.textContent ?? "";
    assert.equal(scopedStyleText1.includes(`#${scopedRootId1}`), true);
    assert.equal(scopedStyleText1.includes(`url(#${scopedMarkerId1})`), true);
    assert.equal(scopedStyleText1.includes(`url(#${scopedGradId1})`), true);

    // Malformed unclosed or trailing-script payloads remain rejected.
    assert.equal(sanitizeMermaidSvg(hostDoc, "<svg><g><br></g>", html5FallbackGlobal).ok, false);
    assert.equal(
        sanitizeMermaidSvg(hostDoc, "<svg><br></svg><script>alert(1)</script>", html5FallbackGlobal).ok,
        false
    );
});

test("mermaid_engine manages isolated iframe MessageChannel handshake, serializes renders, and tears down cleanly on idle/trim/dispose", async () => {
    disposeMermaidRuntime();
    setMermaidRendererForTests(null);

    const doc = createMockDocument();
    /** @type {Map<string, Set<Function>>} */
    const windowListeners = new Map();
    const globalObject = {
        MessageChannel,
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) {
                windowListeners.set(type, new Set());
            }
            windowListeners.get(type).add(fn);
        },
        crypto: globalThis.crypto,
        removeEventListener(type, fn) {
            windowListeners.get(type)?.delete(fn);
        },
    };
    const emitWindowMessage = (event) => {
        for (const fn of [...(windowListeners.get("message") ?? [])]) {
            fn(event);
        }
    };

    let sandboxPort = null;
    let disposeNoticeReceived = false;
    let renderCalls = 0;

    // Intercept iframe creation to emulate the isolated sandbox iframe handshake over MessageChannel.
    const originalCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const element = originalCreateElement(tagName);
        if (String(tagName).toLowerCase() === "iframe") {
            let currentSrc = "";
            const fakeContentWindow = {
                postMessage(data, _origin, transfer) {
                    if (data?.type === "stratomicon:mermaid:init" && Array.isArray(transfer) && transfer[0]) {
                        sandboxPort = transfer[0];
                        sandboxPort.onmessage = (portEvent) => {
                            const msg = portEvent.data;
                            if (msg?.type === "dispose") {
                                disposeNoticeReceived = true;
                                sandboxPort.close();
                                return;
                            }
                            renderCalls += 1;
                            sandboxPort.postMessage({
                                ok: true,
                                requestId: msg.requestId,
                                svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${msg.theme}:${msg.source}</text></svg>`,
                            });
                        };
                    }
                },
            };
            element.contentWindow = fakeContentWindow;
            Object.defineProperty(element, "src", {
                get() {
                    return currentSrc;
                },
                set(nextValue) {
                    currentSrc = String(nextValue);
                    const hashIndex = currentSrc.indexOf("#nonce=");
                    if (hashIndex !== -1) {
                        const nonce = currentSrc.slice(hashIndex + "#nonce=".length);
                        queueMicrotask(() => {
                            emitWindowMessage({
                                data: { nonce, type: "stratomicon:mermaid:ready" },
                                origin: "http://stratomicon-plugin.localhost",
                                source: fakeContentWindow,
                            });
                        });
                    }
                },
            });
        }
        return element;
    };

    acquireMermaidMount();
    const sandboxUrl = "http://stratomicon-plugin.localhost/mermaid/ui/mermaid-sandbox.html?v=abcdef012345";
    const first = await renderMermaidDiagram({
        documentObject: doc,
        globalObject,
        sandboxUrl,
        source: "flowchart TD\nA-->B",
        theme: "dark",
    });
    assert.equal(first.ok, true);
    assert.ok(first.svg.includes("dark:flowchart TD"));
    assert.equal(renderCalls, 1);

    // Identical source + theme hits cache without extra iframe render.
    const cached = await renderMermaidDiagram({
        documentObject: doc,
        globalObject,
        sandboxUrl,
        source: "flowchart TD\nA-->B",
        theme: "dark",
    });
    assert.equal(cached.ok, true);
    assert.equal(renderCalls, 1);

    // Different theme renders fresh SVG.
    const light = await renderMermaidDiagram({
        documentObject: doc,
        globalObject,
        sandboxUrl,
        source: "flowchart TD\nA-->B",
        theme: "light",
    });
    assert.equal(light.ok, true);
    assert.ok(light.svg.includes("light:flowchart TD"));
    assert.equal(renderCalls, 2);

    const iframeNode = doc.body.querySelector('iframe[data-stratomicon-plugin-sandbox="mermaid"]');
    assert.ok(iframeNode, "sandbox iframe must be attached while active");
    assert.equal(iframeNode.getAttribute("sandbox"), "allow-scripts allow-same-origin");
    assert.equal(iframeNode.style.visibility, "hidden");
    assert.notEqual(iframeNode.style.display, "none");

    // trimMermaidMemory destroys iframe, blanks src, clears cache, and signals sandbox dispose.
    trimMermaidMemory();
    await flushMicrotasks();
    assert.equal(disposeNoticeReceived, true);
    assert.equal(iframeNode.src, "about:blank");
    assert.equal(doc.body.querySelector('iframe[data-stratomicon-plugin-sandbox="mermaid"]'), null);
    const diagAfterTrim = getMermaidRuntimeDiagnosticsForTests();
    assert.equal(diagAfterTrim.cacheSize, 0);
    assert.equal(diagAfterTrim.hasSandbox, false);

    // Releasing last mount + disposeMermaidRuntime leaves zero timers or mounts.
    releaseMermaidMount();
    disposeMermaidRuntime();
    const diagAfterDispose = getMermaidRuntimeDiagnosticsForTests();
    assert.equal(diagAfterDispose.activeMountCount, 0);
    assert.equal(diagAfterDispose.hasIdleTimer, false);
    assert.equal(diagAfterDispose.hasSandbox, false);
});

test("mermaid_engine aborts queued renders across dispose/trim without respawning zombie iframes and supports relative sandbox URLs", async () => {
    disposeMermaidRuntime();
    setMermaidRendererForTests(null);

    const doc = createMockDocument();
    const windowListeners = new Map();
    const globalObject = {
        MessageChannel,
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) {
                windowListeners.set(type, new Set());
            }
            windowListeners.get(type).add(fn);
        },
        crypto: globalThis.crypto,
        location: { href: "http://127.0.0.1:3847/" },
        removeEventListener(type, fn) {
            windowListeners.get(type)?.delete(fn);
        },
    };
    const emitWindowMessage = (event) => {
        for (const fn of [...(windowListeners.get("message") ?? [])]) {
            fn(event);
        }
    };

    let createdIframeCount = 0;
    let autoHandshake = false;
    const originalCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const element = originalCreateElement(tagName);
        if (String(tagName).toLowerCase() === "iframe") {
            createdIframeCount += 1;
            let currentSrc = "";
            const fakeContentWindow = {
                postMessage(data, _origin, transfer) {
                    if (data?.type === "stratomicon:mermaid:init" && Array.isArray(transfer) && transfer[0]) {
                        const port = transfer[0];
                        port.onmessage = (portEvent) => {
                            if (portEvent.data?.type === "dispose") {
                                port.close();
                                return;
                            }
                            port.postMessage({
                                ok: true,
                                requestId: portEvent.data.requestId,
                                svg: "<svg xmlns=\"http://www.w3.org/2000/svg\"><text>ok</text></svg>",
                            });
                        };
                    }
                },
            };
            element.contentWindow = fakeContentWindow;
            Object.defineProperty(element, "src", {
                get() {
                    return currentSrc;
                },
                set(nextValue) {
                    currentSrc = String(nextValue);
                    const hashIndex = currentSrc.indexOf("#nonce=");
                    if (autoHandshake && hashIndex !== -1) {
                        const nonce = currentSrc.slice(hashIndex + "#nonce=".length);
                        queueMicrotask(() => {
                            emitWindowMessage({
                                data: { nonce, type: "stratomicon:mermaid:ready" },
                                origin: "http://127.0.0.1:3847",
                                source: fakeContentWindow,
                            });
                        });
                    }
                },
            });
        }
        return element;
    };

    try {
        // Queue two renders while handshake is pending, then dispose before handshake settles.
        const relativeSandboxUrl = "/api/plugins/mermaid/assets/ui/mermaid-sandbox.html?v=abcdef012345";
        const render1 = renderMermaidDiagram({
            documentObject: doc,
            globalObject,
            sandboxUrl: relativeSandboxUrl,
            source: "flowchart TD\nA-->B",
            theme: "dark",
        });
        const render2 = renderMermaidDiagram({
            documentObject: doc,
            globalObject,
            sandboxUrl: relativeSandboxUrl,
            source: "flowchart TD\nC-->D",
            theme: "dark",
        });
        await flushMicrotasks();
        assert.equal(createdIframeCount, 1);

        disposeMermaidRuntime();
        const [result1, result2] = await Promise.all([render1, render2]);
        assert.equal(result1.ok, false);
        assert.equal(result2.ok, false);
        assert.equal(
            createdIframeCount,
            1,
            "queued render waking up after disposeMermaidRuntime must NOT respawn a zombie iframe"
        );
        assert.equal(doc.body.querySelector('iframe[data-stratomicon-plugin-sandbox="mermaid"]'), null);

        // Same invariant holds for trimMermaidMemory().
        const render3 = renderMermaidDiagram({
            documentObject: doc,
            globalObject,
            sandboxUrl: relativeSandboxUrl,
            source: "flowchart TD\nE-->F",
            theme: "dark",
        });
        const render4 = renderMermaidDiagram({
            documentObject: doc,
            globalObject,
            sandboxUrl: relativeSandboxUrl,
            source: "flowchart TD\nG-->H",
            theme: "dark",
        });
        await flushMicrotasks();
        assert.equal(createdIframeCount, 2);
        trimMermaidMemory();
        const [result3, result4] = await Promise.all([render3, render4]);
        assert.equal(result3.ok, false);
        assert.equal(result4.ok, false);
        assert.equal(createdIframeCount, 2, "queued render after trimMermaidMemory must NOT respawn iframe");

        // Relative sandbox URL handshake succeeds against globalObject.location.href origin.
        autoHandshake = true;
        const okResult = await renderMermaidDiagram({
            documentObject: doc,
            globalObject,
            sandboxUrl: relativeSandboxUrl,
            source: "flowchart TD\nOK-->YES",
            theme: "dark",
        });
        assert.equal(okResult.ok, true, `relative sandbox URL must authenticate origin: ${okResult.error}`);
    } finally {
        disposeMermaidRuntime();
    }
});

test("<stratomicon-mermaid-block> renders SVG, copies source, live-previews edits with 300ms debounce, preserves extra fields, and cleans up on abort", async () => {
    disposeMermaidRuntime();
    const doc = createMockDocument();
    const globalObject = {
        ...createMockDomParserGlobal(),
        customElements: doc.customElements,
    };
    mermaidBlockModule.registerNomComponents(globalObject);

    let rendererCalls = [];
    setMermaidRendererForTests(async ({ source, theme }) => {
        rendererCalls.push({ source, theme });
        if (source.includes("SYNTAX_ERROR")) {
            return { error: "Parse error on line 1", ok: false, svg: null };
        }
        return {
            error: null,
            ok: true,
            svg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40"><text>${theme}:${source}</text></svg>`,
        };
    });

    try {
        const element = doc.createElement("stratomicon-mermaid-block");
        doc.body.appendChild(element);

        const copied = [];
        let cardChrome = null;
        let commitMode = null;
        let dirtyCalls = 0;
        let commitCalls = 0;
        let cancelCalls = 0;
        const abortController = new AbortController();
        const block = makeMermaidBlock("mRm1", "flowchart TD\nA --> B", "System flow", [
            { arguments: [{ kind: "quoted", value: "keep-me" }], name: "ext_meta" },
        ]);

        element.setPluginContext({
            handler: { appliesTo: ["*"], directive: "mermaid_diagram", priority: 100, tagName: "stratomicon-mermaid-block" },
            nom: {
                block,
                globalObject,
                isEditing: false,
                onCancelInline() {
                    cancelCalls += 1;
                },
                onCommitInline() {
                    commitCalls += 1;
                },
                async onCopyText(text, label) {
                    copied.push({ label, text });
                    return true;
                },
                onDirtyChange() {
                    dirtyCalls += 1;
                },
                onRegisterCardChrome(chrome) {
                    cardChrome = chrome;
                },
                onRegisterCommitMode(mode) {
                    commitMode = mode;
                },
                readOnly: true,
                theme: "dark",
            },
            pluginId: "mermaid",
            resolveAssetUrl: (assetPath) => `mock-plugin://mermaid/${assetPath}`,
            signal: abortController.signal,
        });
        await flushMicrotasks();

        // Resting view mounts sanitized SVG, requests framed code-block card chrome, and renders caption.
        assert.equal(cardChrome, "framed");
        assert.ok(element.querySelector("svg"));
        assert.ok(element.querySelector(".mermaid-block-caption")?.textContent.includes("System flow"));

        // Copy button copies raw Mermaid body and stops click propagation.
        const copyBtn = element.querySelector(".mermaid-block-copy-btn");
        assert.ok(copyBtn);
        let stopped = false;
        copyBtn.dispatchEvent({
            stopPropagation() {
                stopped = true;
            },
            type: "click",
        });
        await flushMicrotasks();
        assert.equal(stopped, true);
        assert.deepEqual(copied, [{ label: "diagram source", text: "flowchart TD\nA --> B" }]);

        // Switch to inline Edit mode: registers ctrl-enter commit mode, plain-input attrs, and live preview.
        element.updateNomContext({
            block,
            globalObject,
            isEditing: true,
            onCancelInline() {
                cancelCalls += 1;
            },
            onCommitInline() {
                commitCalls += 1;
            },
            onDirtyChange() {
                dirtyCalls += 1;
            },
            onRegisterCardChrome(chrome) {
                cardChrome = chrome;
            },
            onRegisterCommitMode(mode) {
                commitMode = mode;
            },
            readOnly: false,
            theme: "dark",
        });
        await flushMicrotasks();

        assert.equal(cardChrome, "default");
        assert.equal(commitMode, "ctrl-enter");
        const sourceArea = element.querySelector(".mermaid-source-area");
        const captionInput = element.querySelector(".mermaid-caption-input");
        assert.ok(sourceArea);
        assert.ok(captionInput);
        assert.equal(sourceArea.getAttribute("data-nom-plain-input"), "true");
        assert.equal(captionInput.getAttribute("data-nom-plain-input"), "true");
        assert.ok(element.querySelector(".mermaid-block-live-preview")?.querySelector("svg"));

        // Typing a syntax error keeps last valid SVG visible and shows inline error after debounce.
        sourceArea.value = "SYNTAX_ERROR";
        sourceArea.dispatchEvent({ type: "input" });
        assert.equal(dirtyCalls, 1);
        await new Promise((resolve) => setTimeout(resolve, 340));
        await flushMicrotasks();
        assert.ok(
            element.querySelector(".mermaid-block-live-preview")?.querySelector("svg"),
            "last valid SVG must stay visible"
        );
        const previewErr = element.querySelector(".mermaid-block-preview-error");
        assert.ok(previewErr && previewErr.hidden === false);

        // Typing valid updated Mermaid updates preview and preserves NOM-EXT-001 extra fields.
        sourceArea.value = "sequenceDiagram\nA->>B: Hi";
        sourceArea.dispatchEvent({ type: "input" });
        await new Promise((resolve) => setTimeout(resolve, 340));
        await flushMicrotasks();
        assert.ok(element.querySelector(".mermaid-block-live-preview")?.textContent.includes("sequenceDiagram"));
        assert.equal(
            block.children.some((child) => child.name === "ext_meta" && child.arguments[0]?.value === "keep-me"),
            true,
            "NOM-EXT-001 unrecognized extra fields must remain preserved"
        );

        // Ctrl+Enter commits, Escape cancels, IME composing is ignored.
        sourceArea.dispatchEvent({ ctrlKey: true, isComposing: true, key: "Enter", type: "keydown" });
        assert.equal(commitCalls, 0);
        sourceArea.dispatchEvent({ ctrlKey: true, key: "Enter", type: "keydown" });
        assert.equal(commitCalls, 1);
        sourceArea.dispatchEvent({ key: "Escape", type: "keydown" });
        assert.equal(cancelCalls, 1);

        // Theme update while inline-editing preserves the exact textarea DOM node and re-renders live preview in the new theme.
        sourceArea.value = "flowchart LR\nKEEP_CURSOR --> LIVE";
        sourceArea.dispatchEvent({ type: "input" });
        element.updateNomContext({
            block,
            globalObject,
            isEditing: true,
            onCancelInline() {
                cancelCalls += 1;
            },
            onCommitInline() {
                commitCalls += 1;
            },
            onDirtyChange() {
                dirtyCalls += 1;
            },
            onRegisterCardChrome(chrome) {
                cardChrome = chrome;
            },
            onRegisterCommitMode(mode) {
                commitMode = mode;
            },
            readOnly: false,
            theme: "light",
        });
        await flushMicrotasks();
        assert.equal(
            element.querySelector(".mermaid-source-area"),
            sourceArea,
            "theme switch during inline editing must preserve the active textarea DOM node"
        );
        assert.equal(sourceArea.value, "flowchart LR\nKEEP_CURSOR --> LIVE");
        assert.ok(
            element.querySelector(".mermaid-block-live-preview")?.textContent.includes("light:flowchart LR"),
            "live preview must update to light theme in place"
        );

        // Mounted SVG uses Shadow DOM encapsulation when attachShadow is available.
        let createdShadowRoot = null;
        const shadowElement = doc.createElement("stratomicon-mermaid-block");
        const origCreateEl = doc.createElement.bind(doc);
        doc.createElement = (tagName) => {
            const created = origCreateEl(tagName);
            if (String(tagName).toLowerCase() === "div") {
                created.attachShadow = (init) => {
                    assert.equal(init?.mode, "open");
                    const root = origCreateEl("div");
                    createdShadowRoot = root;
                    created.shadowRoot = root;
                    return root;
                };
            }
            return created;
        };
        try {
            doc.body.appendChild(shadowElement);
            shadowElement.setPluginContext({
                handler: { appliesTo: ["*"], directive: "mermaid_diagram", priority: 100, tagName: "stratomicon-mermaid-block" },
                nom: {
                    block,
                    globalObject,
                    isEditing: false,
                    readOnly: true,
                    theme: "dark",
                },
                pluginId: "mermaid",
                resolveAssetUrl: (assetPath) => `mock-plugin://mermaid/${assetPath}`,
                signal: new AbortController().signal,
            });
            await flushMicrotasks();
            assert.ok(createdShadowRoot, "resting canvas must attach an open ShadowRoot when supported");
            assert.ok(
                createdShadowRoot.querySelector("svg"),
                "sanitized SVG must be mounted inside the ShadowRoot"
            );
            assert.equal(
                shadowElement.querySelector("svg"),
                null,
                "sanitized SVG must not leak into Light DOM when ShadowRoot is available"
            );
            shadowElement.disconnectedCallback();
        } finally {
            doc.createElement = origCreateEl;
        }

        // Aborting signal / disconnecting cleans up cleanly.
        abortController.abort();
        element.disconnectedCallback();
    } finally {
        setMermaidRendererForTests(null);
        disposeMermaidRuntime();
    }
});

test("<stratomicon-mermaid-block> blocks live AST mutation on invalid input and enforces NOM-LEX-001 forbidden scalars", async () => {
    disposeMermaidRuntime();
    const doc = createMockDocument();
    const globalObject = {
        ...createMockDomParserGlobal(),
        customElements: doc.customElements,
    };
    mermaidBlockModule.registerNomComponents(globalObject);
    setMermaidRendererForTests(async ({ source }) => ({
        error: null,
        ok: true,
        svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${source}</text></svg>`,
    }));

    try {
        const element = doc.createElement("stratomicon-mermaid-block");
        doc.body.appendChild(element);
        let dirtyCalls = 0;
        const block = makeMermaidBlock("vAl1", "flowchart TD\nA --> B", "Valid caption");

        element.setPluginContext({
            handler: { appliesTo: ["*"], directive: "mermaid_diagram", priority: 100, tagName: "stratomicon-mermaid-block" },
            nom: {
                block,
                globalObject,
                isEditing: true,
                onDirtyChange() {
                    dirtyCalls += 1;
                },
                readOnly: false,
                theme: "dark",
            },
            pluginId: "mermaid",
            resolveAssetUrl: (assetPath) => `mock-plugin://mermaid/${assetPath}`,
            signal: new AbortController().signal,
        });
        await flushMicrotasks();

        const captionInput = element.querySelector(".mermaid-caption-input");
        const sourceArea = element.querySelector(".mermaid-source-area");
        assert.ok(captionInput && sourceArea);

        const forbiddenSamples = [
            { label: "C1 control U+0085", value: "Bad\u0085caption" },
            { label: "C1 control U+009F", value: "Bad\u009Fcaption" },
            { label: "BOM U+FEFF", value: "\uFEFFBad" },
            { label: "BiDi override U+202E", value: "Bad\u202Etext" },
            { label: "BiDi isolate U+2066", value: "Bad\u2066text" },
            { label: "BiDi isolate U+2069", value: "Bad\u2069text" },
            { label: "NUL control U+0000", value: "Bad\u0000text" },
            { label: "Over caption scalar cap", value: "a".repeat(257) },
        ];

        const getFieldValue = (fieldName) =>
            block.children.find((member) => member.kind === "field" && member.name === fieldName)?.arguments?.[0]?.value;

        for (const sample of forbiddenSamples) {
            captionInput.value = sample.value;
            captionInput.dispatchEvent({ type: "input" });
            assert.equal(
                captionInput.getAttribute("aria-invalid"),
                "true",
                `caption must reject ${sample.label}`
            );
            assert.equal(
                getFieldValue("caption"),
                "Valid caption",
                `invalid caption (${sample.label}) must NOT mutate live block AST`
            );
            assert.equal(dirtyCalls, 0, `invalid caption (${sample.label}) must not mark dirty`);
        }

        const forbiddenBodySamples = [
            { label: "C1 control U+0080", value: "flowchart TD\nA --> B\u0080" },
            { label: "BOM U+FEFF", value: "\uFEFFflowchart TD\nA --> B" },
            { label: "BiDi override U+202A", value: "flowchart TD\n\u202AA --> B" },
            { label: "BiDi override U+202E", value: "flowchart TD\n\u202EA --> B" },
            { label: "BiDi isolate U+2066", value: "flowchart TD\n\u2066A --> B" },
            { label: "Unpaired surrogate", value: "flowchart TD\n\uD800" },
        ];

        for (const sample of forbiddenBodySamples) {
            sourceArea.value = sample.value;
            sourceArea.dispatchEvent({ type: "input" });
            assert.equal(
                sourceArea.getAttribute("aria-invalid"),
                "true",
                `body must reject ${sample.label}`
            );
            assert.equal(
                getFieldValue("body"),
                "flowchart TD\nA --> B",
                `invalid body (${sample.label}) must NOT mutate live block AST`
            );
            assert.equal(dirtyCalls, 0, `invalid body (${sample.label}) must not mark dirty`);
        }

        // Valid input afterward mutates live AST, clears aria-invalid, and marks dirty.
        captionInput.value = "Updated caption";
        captionInput.dispatchEvent({ type: "input" });
        assert.equal(captionInput.getAttribute("aria-invalid"), null);
        assert.equal(getFieldValue("caption"), "Updated caption");
        assert.equal(dirtyCalls, 1);

        sourceArea.value = "flowchart LR\nX --> Y";
        sourceArea.dispatchEvent({ type: "input" });
        assert.equal(sourceArea.getAttribute("aria-invalid"), null);
        assert.equal(getFieldValue("body"), "flowchart LR\nX --> Y");
        assert.equal(dirtyCalls, 2);

        element.disconnectedCallback();
    } finally {
        setMermaidRendererForTests(null);
        disposeMermaidRuntime();
    }
});

test("mermaid_engine aborts in-flight and queued renders without stalling siblings and schedules idle teardown when last mount unmounts during init", async () => {
    disposeMermaidRuntime();
    setMermaidRendererForTests(null);

    const doc = createMockDocument();
    const windowListeners = new Map();
    const globalObject = {
        MessageChannel,
        addEventListener(type, fn) {
            if (!windowListeners.has(type)) {
                windowListeners.set(type, new Set());
            }
            windowListeners.get(type).add(fn);
        },
        crypto: globalThis.crypto,
        location: { href: "http://127.0.0.1:3847/" },
        removeEventListener(type, fn) {
            windowListeners.get(type)?.delete(fn);
        },
    };
    const emitWindowMessage = (event) => {
        for (const fn of [...(windowListeners.get("message") ?? [])]) {
            fn(event);
        }
    };

    /** @type {Array<string>} */
    const receivedSources = [];
    /** @type {Array<() => void>} */
    const pendingHandshakes = [];
    let delayHandshake = false;

    const originalCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tagName) => {
        const element = originalCreateElement(tagName);
        if (String(tagName).toLowerCase() === "iframe") {
            let currentSrc = "";
            const fakeContentWindow = {
                postMessage(data, _origin, transfer) {
                    if (data?.type === "stratomicon:mermaid:init" && Array.isArray(transfer) && transfer[0]) {
                        const port = transfer[0];
                        port.onmessage = (portEvent) => {
                            const message = portEvent.data;
                            if (message?.type === "dispose") {
                                port.close();
                                return;
                            }
                            receivedSources.push(message.source);
                            if (message.source === "HANG_FOREVER") {
                                // Intentionally never reply to simulate slow/hung render.
                                return;
                            }
                            port.postMessage({
                                ok: true,
                                requestId: message.requestId,
                                svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${message.source}</text></svg>`,
                            });
                        };
                    }
                },
            };
            element.contentWindow = fakeContentWindow;
            Object.defineProperty(element, "src", {
                get() {
                    return currentSrc;
                },
                set(nextValue) {
                    currentSrc = String(nextValue);
                    const hashIndex = currentSrc.indexOf("#nonce=");
                    if (hashIndex !== -1) {
                        const nonce = currentSrc.slice(hashIndex + "#nonce=".length);
                        const triggerReady = () => {
                            emitWindowMessage({
                                data: { nonce, type: "stratomicon:mermaid:ready" },
                                origin: "http://127.0.0.1:3847",
                                source: fakeContentWindow,
                            });
                        };
                        if (delayHandshake) {
                            pendingHandshakes.push(triggerReady);
                        } else {
                            queueMicrotask(triggerReady);
                        }
                    }
                },
            });
        }
        return element;
    };

    try {
        const sandboxUrl = "/api/plugins/mermaid/assets/ui/mermaid-sandbox.html?v=abcdef012345";
        acquireMermaidMount();

        const abortFirst = new AbortController();
        const abortQueued = new AbortController();
        const startedAt = Date.now();

        const hungRender = renderMermaidDiagram({
            documentObject: doc,
            globalObject,
            sandboxUrl,
            signal: abortFirst.signal,
            source: "HANG_FOREVER",
            theme: "dark",
        });
        const skippedQueuedRender = renderMermaidDiagram({
            documentObject: doc,
            globalObject,
            sandboxUrl,
            signal: abortQueued.signal,
            source: "SKIP_ME",
            theme: "dark",
        });
        const siblingRender = renderMermaidDiagram({
            documentObject: doc,
            globalObject,
            sandboxUrl,
            source: "SIBLING_OK",
            theme: "dark",
        });

        // Abort the queued middle render first, then abort the hung in-flight render.
        abortQueued.abort();
        const skippedResult = await skippedQueuedRender;
        assert.equal(skippedResult.ok, false, "aborted queued render must settle immediately as aborted");

        await flushMicrotasks();
        abortFirst.abort();
        const [hungResult, siblingResult] = await Promise.all([hungRender, siblingRender]);
        const elapsedMs = Date.now() - startedAt;

        assert.equal(hungResult.ok, false, "aborted in-flight render must resolve as aborted");
        assert.equal(siblingResult.ok, true, "sibling render behind aborted request must succeed");
        assert.ok(siblingResult.svg?.includes("SIBLING_OK"));
        assert.equal(
            receivedSources.includes("SKIP_ME"),
            false,
            "aborted queued render must never be posted to sandbox"
        );
        assert.ok(
            elapsedMs < 2000,
            `aborting in-flight render must not stall sibling for RENDER_TIMEOUT_MS (elapsed ${elapsedMs}ms)`
        );

        // Idle iframe leak check: if activeMountCount is 0 when iframe finishes handshake, idle timer must be scheduled.
        disposeMermaidRuntime();
        delayHandshake = true;
        const initRender = renderMermaidDiagram({
            documentObject: doc,
            globalObject,
            sandboxUrl,
            source: "AFTER_UNMOUNT_INIT",
            theme: "dark",
        });
        await flushMicrotasks();
        assert.equal(pendingHandshakes.length, 1);
        assert.equal(getMermaidRuntimeDiagnosticsForTests().activeMountCount, 0);
        // Complete handshake while activeMountCount === 0.
        pendingHandshakes.shift()();
        const initResult = await initRender;
        assert.equal(initResult.ok, true);
        const diag = getMermaidRuntimeDiagnosticsForTests();
        assert.equal(diag.hasSandbox, true);
        assert.equal(
            diag.hasIdleTimer,
            true,
            "sandbox initialized with activeMountCount === 0 must schedule idle teardown immediately"
        );
    } finally {
        disposeMermaidRuntime();
    }
});

test("end-to-end Shell + app-base + mermaid plugin: renders diagram, disables with zero retained runtime + disabled card, and re-enables cleanly", async () => {
    disposeAllLazyPluginRuntimes();
    disposeMermaidRuntime();

    const appBaseModule = await import("../../plugins/core/app-docs/ui/app-docs.js");
    const doc = createMockDocumentFromIndexHtml();
    const globalObject = {
        ...createMockDomParserGlobal(),
        HTMLElement: doc.createElement("div").constructor,
        addEventListener() {},
        customElements: doc.customElements,
        innerHeight: 860,
        innerWidth: 1344,
        removeEventListener() {},
    };

    let mermaidEnabled = true;
    setMermaidRendererForTests(async ({ source, theme }) => ({
        error: null,
        ok: true,
        svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>MERMAID(${theme}): ${source}</text></svg>`,
    }));

    const mermaidDetail = {
        backlinks: [],
        file: {
            deleted: [],
            entity: {
                blocks: [
                    makeMermaidBlock("mRm1", "flowchart TD\nStart --> Finish", "Flow overview"),
                ],
                directive: "document",
                fields: [{ arguments: [{ kind: "bare", value: "0.1.0" }], name: "doc_spec" }],
                id: "4wElC0mE1a",
            },
            nomVersion: "1.0.0",
        },
        outgoingLinks: [],
        rawNom: 'NOM 1.0.0\n\ndocument 4wElC0mE1a 2026-12-09T00:00:00Z {\n  doc_spec 0.1.0\n  mermaid_diagram mRm1 {\n    body "flowchart TD\\nStart --> Finish"\n    caption "Flow overview"\n  }\n}\n',
        relativePath: "Flow.nom",
        rulesetErrors: [],
        stats: { blockCount: 1, brokenLinkCount: 0, entityCount: 1, linkCount: 0 },
        title: "Flow",
        validation: { diagnostics: [], hasErrors: false, hasWarnings: false },
    };

    const buildPlugins = () => [
        {
            active: true,
            blockHandlers: [],
            description: "Workspace.",
            enabled: true,
            entityHandlers: [
                { directive: "document", priority: 100, tagName: "stratomicon-document-view" },
            ],
            fileHandlers: [],
            configModules: ["editor", "history"],
            id: "app-docs",
            name: "Documents",
            origin: "core",
            permissions: ["config:read", "config:write", "file:read", "file:write"],
            required: true,
            riskLevel: "medium",
            status: "active",
            ui: { entry: "ui/app-docs.js", styles: "ui/app-docs.css", tagName: null },
            uiSlots: [
                {
                    capabilities: ["nom_entity_host", "vault_file_host"],
                    default: true,
                    icon: "documents",
                    id: "documents",
                    order: 10,
                    placement: "top",
                    region: "window",
                    title: "Documents",
                    windowMode: "multi",
                },
                { id: "editor", order: 20, region: "settings", title: "Editor" },
            ],
            version: "0.10.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
        {
            active: mermaidEnabled,
            blockHandlers: [
                {
                    appliesTo: ["*"],
                    directive: "mermaid_diagram",
                    priority: 100,
                    tagName: "stratomicon-mermaid-block",
                },
            ],
            description: "Renders Mermaid diagrams.",
            enabled: mermaidEnabled,
            entityHandlers: [],
            fileHandlers: [],
            id: "mermaid",
            name: "Mermaid diagrams",
            origin: "core",
            packageSha256: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
            permissions: [],
            required: false,
            riskLevel: "low",
            status: mermaidEnabled ? "active" : "disabled",
            ui: { entry: "ui/mermaid-block.js", styles: "ui/mermaid-block.css", tagName: null },
            uiSlots: [],
            version: "0.1.0",
            wasmDeclared: false,
            wasmEnabled: false,
            wasmMode: "none",
        },
    ];

    const transport = createSkeletonTransport({
        async getActiveSchema() {
            return {
                blockRules: mermaidEnabled
                    ? [
                          {
                              anyField: null,
                              appliesTo: ["*"],
                              description: "Mermaid diagram",
                              directive: "mermaid_diagram",
                              fields: [],
                              id: "blk-mermaid-diagram",
                              maxStmts: 16,
                              namespace: "core",
                              subBlocksMode: "closed",
                              unknownFields: "preserve",
                          },
                      ]
                    : [],
                entityRules: [
                    {
                        anyField: null,
                        description: "Document",
                        directive: "document",
                        fields: [],
                        id: "ent-document",
                        maxStmts: 64,
                        namespace: "core",
                        unknownFields: "preserve",
                    },
                ],
                subBlockRules: [],
            };
        },
        async getConfig() {
            return {
                configPath: "/tmp/config.nom",
                modules: {
                    app: { left_panel_open: true, right_panel_open: true, window_frame: "custom" },
                    global: { theme: "dark" },
                    plugins: { allow_external: false, approved_external_wasm: [], disabled: [], wasm_enabled: true },
                },
                plugins: {},
                rawNom: "config {}\n",
            };
        },
        async getEntity() {
            return mermaidDetail;
        },
        async listEntities() {
            return [
                {
                    blockCount: 1,
                    directive: "document",
                    id: "4wElC0mE1a",
                    relativePath: "Flow.nom",
                    tags: [],
                    titlePlain: "Flow",
                },
            ];
        },
        async listPlugins() {
            return buildPlugins();
        },
        async openVault() {
            return {
                entities: [
                    {
                        blockCount: 1,
                        directive: "document",
                        id: "4wElC0mE1a",
                        relativePath: "Flow.nom",
                        tags: [],
                        titlePlain: "Flow",
                    },
                ],
                files: [],
                folders: [],
                stats: { blockCount: 1, brokenLinkCount: 0, entityCount: 1, linkCount: 0 },
                vaultPath: "/tmp/demo-vault",
            };
        },
        async setPluginEnabled(pluginId, enabled) {
            if (pluginId === "mermaid") {
                mermaidEnabled = Boolean(enabled);
            }
            return buildPlugins().find((entry) => entry.id === pluginId);
        },
    });

    const app = mountApp({
        documentObject: doc,
        globalObject,
        importPluginModule: async (url) => {
            if (url.startsWith("mock-plugin://app-docs/")) {
                return appBaseModule;
            }
            if (url.startsWith("mock-plugin://mermaid/")) {
                return mermaidBlockModule;
            }
            return {};
        },
        transport,
    });

    try {
        await app.ready;
        await flushMicrotasks();

        const viewportHost = doc.getElementById("tile-stage");
        assert.ok(viewportHost.querySelector("stratomicon-mermaid-block")?.querySelector("svg"));
        assert.equal(
            viewportHost.querySelector(".block-card")?.classList.contains("block-card-framed"),
            true,
            "resting mermaid block card must opt into framed code-block card chrome"
        );
        assert.ok(viewportHost.textContent.includes("MERMAID(dark):"));
        assert.deepEqual(getTrackedLazyPluginIds(), ["mermaid"]);

        // Enter Edit mode, open inline editor on mermaid_diagram, and switch theme in place without losing textarea DOM node.
        doc.getElementById("mode-toggle-button")?.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        viewportHost.querySelector(".block-card")?.dispatchEvent({ type: "click" });
        await flushMicrotasks();
        const editingArea = viewportHost.querySelector(".mermaid-source-area");
        assert.ok(editingArea, "mermaid inline editor textarea must open");
        editingArea.value = "flowchart LR\nKEEP_UNSAVED --> THEME";
        editingArea.dispatchEvent({ type: "input" });
        const themeSelect = doc.getElementById("settings-theme-select");
        themeSelect.value = "light";
        themeSelect.dispatchEvent({ type: "change" });
        await flushMicrotasks();
        assert.equal(
            viewportHost.querySelector(".mermaid-source-area"),
            editingArea,
            "app-base theme:changed must update theme in place without recreating inline editor DOM"
        );
        assert.equal(editingArea.value, "flowchart LR\nKEEP_UNSAVED --> THEME");
        assert.ok(
            viewportHost.querySelector(".mermaid-block-live-preview")?.textContent.includes("MERMAID(light):"),
            "live preview must reflect updated light theme in place"
        );
        // Cancel inline edit back to resting mode before disable test.
        editingArea.dispatchEvent({ key: "Escape", type: "keydown" });
        await flushMicrotasks();

        // Disable mermaid via Settings -> Plugins.
        doc.getElementById("ribbon-settings-button").dispatchEvent({ type: "click" });
        doc.getElementById("settings-tab-plugins").dispatchEvent({ type: "click" });
        await flushMicrotasks();
        doc.getElementById("plugins-list-container")
            .querySelector('[data-plugin-id="mermaid"]')
            .querySelector('[data-action="toggle-plugin-enabled"]')
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.deepEqual(getTrackedLazyPluginIds(), []);
        assert.equal(getMermaidRuntimeDiagnosticsForTests().activeMountCount, 0);
        assert.equal(doc.head.querySelector('[data-plugin-style="mermaid"]'), null);
        assert.equal(viewportHost.querySelector("stratomicon-mermaid-block"), null);

        const disabledNotice = viewportHost.querySelector(".schema-unsupported-notice");
        assert.ok(disabledNotice);
        assert.ok(disabledNotice.textContent.includes("Mermaid diagrams"));
        assert.ok(disabledNotice.textContent.includes("mermaid"));
        assert.ok(viewportHost.textContent.includes("Start --> Finish"));

        // Re-enable mermaid -> diagram renders again and stylesheet re-attaches cleanly.
        doc.getElementById("plugins-list-container")
            .querySelector('[data-plugin-id="mermaid"]')
            .querySelector('[data-action="toggle-plugin-enabled"]')
            .dispatchEvent({ type: "click" });
        await flushMicrotasks();

        assert.ok(viewportHost.querySelector("stratomicon-mermaid-block")?.querySelector("svg"));
        assert.equal(doc.head.querySelectorAll('[data-plugin-style="mermaid"]').length, 1);
    } finally {
        app.dispose();
        setMermaidRendererForTests(null);
        disposeMermaidRuntime();
        disposeAllLazyPluginRuntimes();
    }
});

test("mermaid plugin first-party UI files forbid innerHTML, console logs, and direct Tauri leaks, and vendor notices exist", () => {
    const mermaidUiDir = path.join(REPOSITORY_ROOT, "plugins", "core", "mermaid", "ui");
    const uiScripts = fs
        .readdirSync(mermaidUiDir)
        .filter((name) => name.endsWith(".js"))
        .sort();
    assert.ok(uiScripts.includes("mermaid-block.js"));
    assert.ok(uiScripts.includes("mermaid-sandbox.js"));
    assert.ok(uiScripts.includes("mermaid_engine.js"));
    assert.ok(uiScripts.includes("mermaid_svg_sanitize.js"));

    const forbidden = [/\binnerHTML\b/, /\bouterHTML\b/, /\binsertAdjacentHTML\b/, /\bconsole\.log\b/, /__TAURI__/];
    for (const fileName of uiScripts) {
        const content = fs.readFileSync(path.join(mermaidUiDir, fileName), "utf8");
        for (const pattern of forbidden) {
            assert.equal(pattern.test(content), false, `${fileName} must not match ${pattern}`);
        }
    }

    const noticesPath = path.join(REPOSITORY_ROOT, "plugins", "core", "mermaid", "vendor", "THIRD_PARTY_NOTICES.json");
    assert.equal(fs.existsSync(noticesPath), true);

    // Sandbox HTML declares a strict zero-exfiltration CSP locking down outbound fetches.
    const sandboxHtml = fs.readFileSync(path.join(mermaidUiDir, "mermaid-sandbox.html"), "utf8");
    const cspMatch = sandboxHtml.match(
        /<meta[\s\S]*?http-equiv="Content-Security-Policy"[\s\S]*?content="([^"]+)"/i
    );
    assert.ok(cspMatch, "mermaid-sandbox.html must declare a <meta http-equiv=\"Content-Security-Policy\">");
    for (const requiredDirective of [
        "default-src 'none'",
        "img-src 'none'",
        "media-src 'none'",
        "connect-src 'none'",
        "object-src 'none'",
        "frame-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
    ]) {
        assert.equal(
            cspMatch[1].includes(requiredDirective),
            true,
            `mermaid-sandbox.html CSP must include ${requiredDirective}`
        );
    }

    // Sandbox JS configures Mermaid DOMPurify to forbid media/network/active HTML tags inside labels.
    const sandboxJs = fs.readFileSync(path.join(mermaidUiDir, "mermaid-sandbox.js"), "utf8");
    assert.equal(sandboxJs.includes("dompurifyConfig"), true);
    assert.equal(sandboxJs.includes("FORBID_TAGS"), true);
    for (const forbiddenTag of ['"img"', '"image"', '"iframe"', '"object"', '"embed"', '"audio"', '"video"', '"link"', '"script"']) {
        assert.equal(
            sandboxJs.includes(forbiddenTag),
            true,
            `mermaid-sandbox.js dompurifyConfig must forbid ${forbiddenTag}`
        );
    }

    // Mermaid resting card CSS matches code block framing (single border, identical header/chip surfaces).
    const mermaidCss = fs.readFileSync(path.join(mermaidUiDir, "mermaid-block.css"), "utf8");
    const restingMatch = mermaidCss.match(/\.mermaid-block-resting\s*\{([^}]*)\}/);
    assert.ok(restingMatch, "mermaid-block.css must define .mermaid-block-resting");
    assert.equal(
        /\bborder\s*:/.test(restingMatch[1]),
        false,
        ".mermaid-block-resting must not render a second inner border inside .block-card-framed"
    );
    assert.equal(
        /\bbackground\s*:/.test(restingMatch[1]),
        false,
        ".mermaid-block-resting must inherit var(--surface-alt) from .block-card-framed"
    );
    assert.ok(
        restingMatch[1].includes("border-radius: calc(var(--radius) - 1px);"),
        ".mermaid-block-resting must match .code-block-resting inner corner radius"
    );
    const headerMatch = mermaidCss.match(/\.mermaid-block-header\s*\{([^}]*)\}/);
    assert.ok(headerMatch && headerMatch[1].includes("background: var(--surface);"));
    const labelMatch = mermaidCss.match(/\.mermaid-block-label\s*\{([^}]*)\}/);
    assert.ok(labelMatch && labelMatch[1].includes("background: var(--surface-alt);"));
});

test("mermaid inline editor live preview keeps updating after an in-place theme toggle", async () => {
    disposeMermaidRuntime();
    const doc = createMockDocument();
    const globalObject = {
        ...createMockDomParserGlobal(),
        customElements: doc.customElements,
    };
    mermaidBlockModule.registerNomComponents(globalObject);
    /** @type {Array<{ source: string, theme: string }>} */
    const renderedCalls = [];
    setMermaidRendererForTests(async ({ source, theme }) => {
        renderedCalls.push({ source, theme });
        return {
            error: null,
            ok: true,
            svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${theme}:${source}</text></svg>`,
        };
    });

    try {
        const element = doc.createElement("stratomicon-mermaid-block");
        doc.body.appendChild(element);
        const block = makeMermaidBlock("tHm1", "flowchart TD\nA --> B");
        const baseNom = {
            block,
            globalObject,
            isEditing: true,
            onDirtyChange() {},
            readOnly: false,
            theme: "dark",
        };
        element.setPluginContext({
            handler: {
                appliesTo: ["*"],
                directive: "mermaid_diagram",
                priority: 100,
                tagName: "stratomicon-mermaid-block",
            },
            nom: baseNom,
            pluginId: "mermaid",
            resolveAssetUrl: (assetPath) => `mock-plugin://mermaid/${assetPath}`,
            signal: new AbortController().signal,
        });
        await flushMicrotasks();

        const previewCanvas = element.querySelector(".mermaid-block-preview-canvas");
        const sourceArea = element.querySelector(".mermaid-source-area");
        assert.ok(previewCanvas && sourceArea);
        assert.ok(previewCanvas.textContent.includes("dark:flowchart TD"));

        // Toggle theme in place while inline editor remains mounted.
        element.updateNomContext({ ...baseNom, theme: "light" });
        await flushMicrotasks();
        assert.ok(
            previewCanvas.textContent.includes("light:flowchart TD"),
            "in-place theme toggle must re-render live preview in the new theme"
        );

        // Type new diagram source after theme toggle -> debounced live preview MUST still update!
        sourceArea.value = "flowchart LR\nPostTheme --> Alive";
        sourceArea.dispatchEvent({ type: "input" });
        await new Promise((resolve) => setTimeout(resolve, 340));
        await flushMicrotasks();

        assert.ok(
            previewCanvas.textContent.includes("light:flowchart LR\nPostTheme --> Alive"),
            "live preview must keep updating on edits after a theme toggle"
        );
        element.disconnectedCallback();
    } finally {
        setMermaidRendererForTests(null);
        disposeMermaidRuntime();
    }
});
