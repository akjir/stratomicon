// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit tests for Stratomicon's optional Core `image` plugin (`<stratomicon-image-viewer>`):
 * safe `<img>` rendering (including SVG without DOM injection), zoom/fit/100%/checkerboard
 * controls, dimension/size metadata, base64 Blob URL fallback with revocation, and cleanup.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
    StratomiconImageViewer,
    disposePluginRuntime,
} from "../../plugins/core/image/ui/image-viewer.js";
import { createMockDocument } from "./helpers/mock_dom.mjs";

function mountMockViewer(doc) {
    const viewer = Object.create(StratomiconImageViewer.prototype);
    const hostEl = doc.createElement("div");
    viewer.ownerDocument = doc;
    viewer.replaceChildren = (...nodes) => hostEl.replaceChildren(...nodes);
    viewer.querySelector = (sel) => hostEl.querySelector(sel);
    viewer.querySelectorAll = (sel) => hostEl.querySelectorAll(sel);
    return { hostEl, viewer };
}

test("image-viewer renders via safe <img> with zoom, fit, 100%, checkerboard toggle, dimensions, and openExternally", async () => {
    const doc = createMockDocument();
    const { hostEl, viewer } = mountMockViewer(doc);
    let externalOpens = 0;
    const abortController = new AbortController();

    viewer.setPluginContext({
        file: {
            fileName: "diagram.svg",
            relativePath: "assets/diagram.svg",
            sizeBytes: 2048,
        },
        handler: { extensions: [".svg"], mode: "view" },
        hasWasm: false,
        async openExternally() {
            externalOpens += 1;
            return true;
        },
        pluginId: "image",
        signal: abortController.signal,
        syncRules: null,
        transport: {
            resolveVaultFileUrl: (path) => `stratomicon-vault://localhost/${path}`,
        },
        wasmEnabled: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const img = hostEl.querySelector("img.image-viewer-img");
    assert.ok(img, "must render strictly via <img> tag");
    assert.equal(hostEl.querySelector("svg"), null, "must never inject raw SVG markup into DOM");
    assert.equal(img.src, "stratomicon-vault://localhost/assets/diagram.svg");
    assert.equal(img.alt, "diagram.svg");

    // Simulate natural image dimensions loading.
    img.naturalWidth = 800;
    img.naturalHeight = 600;
    img.dispatchEvent({ type: "load" });

    const meta = hostEl.querySelector(".image-viewer-meta");
    assert.ok(meta.textContent.includes("800 × 600 px"));
    assert.ok(meta.textContent.includes("2.0 KB"));

    // Zoom in -> leaves Fit mode and computes scaled pixel dimensions.
    const zoomReadout = hostEl.querySelector(".image-viewer-zoom-readout");
    assert.equal(zoomReadout.textContent, "Fit");
    hostEl.querySelector('[data-image-action="zoom-in"]').click();
    assert.equal(zoomReadout.textContent, "125%");
    assert.equal(img.style.width, "1000px");
    assert.equal(img.style.height, "750px");

    // 100% actual size and back to Fit.
    hostEl.querySelector('[data-image-action="actual-size"]').click();
    assert.equal(zoomReadout.textContent, "100%");
    assert.equal(img.style.width, "800px");
    hostEl.querySelector('[data-image-action="fit"]').click();
    assert.equal(zoomReadout.textContent, "Fit");
    assert.equal(img.style.width, "");

    // Checkerboard toggle updates stage data attribute and aria-pressed.
    const checkerBtn = hostEl.querySelector('[data-image-action="toggle-checkerboard"]');
    const stage = hostEl.querySelector(".image-viewer-stage");
    assert.equal(stage.dataset.checkerboard, "false");
    checkerBtn.click();
    assert.equal(stage.dataset.checkerboard, "true");
    assert.equal(checkerBtn.getAttribute("aria-pressed"), "true");

    // Open externally button invokes context.openExternally.
    hostEl.querySelector('[data-image-action="open-external"]').click();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(externalOpens, 1);

    // AbortSignal tears down viewer and clears DOM.
    abortController.abort();
    assert.equal(hostEl.children.length, 0);
    disposePluginRuntime();
});

test("image-viewer falls back to base64 Blob URL when resolveVaultFileUrl returns null and revokes Blob URL on dispose", async () => {
    const doc = createMockDocument();
    const { hostEl, viewer } = mountMockViewer(doc);
    const createdBlobs = [];
    const revokedUrls = [];
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = (blob) => {
        createdBlobs.push(blob);
        return `blob:mock-image-${createdBlobs.length}`;
    };
    URL.revokeObjectURL = (url) => {
        revokedUrls.push(url);
    };

    try {
        viewer.setPluginContext({
            file: {
                fileName: "photo.png",
                relativePath: "media/photo.png",
                sizeBytes: 512,
            },
            handler: { extensions: [".png"], mode: "view" },
            hasWasm: false,
            pluginId: "image",
            syncRules: null,
            transport: {
                async readVaultFileBase64() {
                    return {
                        base64Content: "iVBORw0KGgo=",
                        mimeType: "image/png",
                    };
                },
                resolveVaultFileUrl: () => null,
            },
            wasmEnabled: false,
        });
        await new Promise((resolve) => setTimeout(resolve, 10));

        const img = hostEl.querySelector("img.image-viewer-img");
        assert.equal(img.src, "blob:mock-image-1");
        assert.equal(createdBlobs.length, 1);

        viewer.disconnectedCallback();
        assert.deepEqual(revokedUrls, ["blob:mock-image-1"]);
    } finally {
        URL.createObjectURL = origCreateObjectURL;
        URL.revokeObjectURL = origRevokeObjectURL;
        disposePluginRuntime();
    }
});
