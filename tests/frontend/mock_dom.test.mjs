// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Unit tests verifying compact Node.js inspection and bounded assertion diffs for Mock DOM trees.
 */

import assert from "node:assert/strict";
import test from "node:test";
import util from "node:util";

import {
    MockElement,
    createMockDocument,
    createMockDocumentFromIndexHtml,
    waitForCondition,
} from "./helpers/mock_dom.mjs";
import {
    createSandboxTestHarness,
    settleSandboxMessages,
    waitForSandboxCondition,
} from "./helpers/sandbox_bridge.mjs";
import { createSafeTestTimers } from "./helpers/shell_harness.mjs";

test("MockNode, MockElement, MockClassList, and MockDocument render compact util.inspect summaries", () => {
    const documentObject = createMockDocument();
    const element = documentObject.createElement("div");
    element.id = "workspace-root";
    element.className = "pane-shell active";
    documentObject.body.appendChild(element);

    const shortText = documentObject.createTextNode("Hello world");
    const longText = documentObject.createTextNode("A".repeat(80));
    const fragment = documentObject.createDocumentFragment();
    fragment.append(shortText, longText);

    assert.equal(util.inspect(element), "MockElement <div#workspace-root.pane-shell.active>");
    assert.equal(util.inspect(element.classList), "MockClassList [pane-shell, active]");
    assert.equal(util.inspect(shortText), 'MockText("Hello world")');
    assert.equal(util.inspect(longText), `MockText("${"A".repeat(40)}...")`);
    assert.equal(util.inspect(fragment), "MockDocumentFragment(children=2)");
    assert.equal(util.inspect(documentObject), "MockDocument(children=1)");
});

test("failing assert.equal on full index.html MockElement and MockDocument stays compact and fast", () => {
    const documentObject = createMockDocumentFromIndexHtml();
    const firstChild = documentObject.body.children[0] ?? documentObject.createElement("div");

    // Guard before invoking assert.equal so a regression cannot allocate gigabytes via Myers diff.
    const elementOwnKeys = Object.keys(documentObject.body);
    assert.equal(
        elementOwnKeys.includes("childNodes"),
        false,
        "MockNode.childNodes must be non-enumerable so node:assert does not traverse the DOM tree"
    );
    assert.equal(
        elementOwnKeys.includes("parentNode"),
        false,
        "MockNode.parentNode must be non-enumerable so node:assert does not traverse ancestors"
    );
    assert.equal(
        elementOwnKeys.includes("ownerDocument"),
        false,
        "MockNode.ownerDocument must be non-enumerable so node:assert does not traverse the document"
    );
    assert.equal(
        Object.keys(documentObject).includes("body"),
        false,
        "MockDocument.body must be non-enumerable so node:assert does not serialize the full tree"
    );

    const startTimeMs = Date.now();
    let bodyMismatchError = null;
    try {
        assert.equal(documentObject.body, null);
    } catch (error) {
        bodyMismatchError = error;
    }
    const elapsedMs = Date.now() - startTimeMs;

    assert.ok(bodyMismatchError instanceof assert.AssertionError);
    assert.ok(
        bodyMismatchError.message.length < 2048,
        `Expected compact AssertionError message (< 2048 chars), got ${bodyMismatchError.message.length}`
    );
    assert.ok(elapsedMs < 200, `Expected fast AssertionError formatting (< 200ms), got ${elapsedMs}ms`);

    let documentMismatchError = null;
    try {
        assert.equal(documentObject, null);
    } catch (error) {
        documentMismatchError = error;
    }
    assert.ok(documentMismatchError instanceof assert.AssertionError);
    assert.ok(
        documentMismatchError.message.length < 2048,
        `Expected compact MockDocument AssertionError (< 2048 chars), got ${documentMismatchError.message.length}`
    );

    let elementPairMismatchError = null;
    try {
        assert.equal(documentObject.body, firstChild);
    } catch (error) {
        elementPairMismatchError = error;
    }
    assert.ok(elementPairMismatchError instanceof assert.AssertionError);
    assert.ok(
        elementPairMismatchError.message.length < 2048,
        `Expected compact element-to-element AssertionError (< 2048 chars), got ${elementPairMismatchError.message.length}`
    );

    // Custom elements must inherit compact util.inspect formatting from MockElement.
    class SampleCustomElement extends MockElement {}
    documentObject.customElements.define("sample-card", SampleCustomElement);
    const customElement = documentObject.createElement("sample-card");
    customElement.id = "card-1";
    customElement.className = "framed";
    assert.equal(util.inspect(customElement), "MockElement <sample-card#card-1.framed>");
});

test("createSafeTestTimers and createSandboxTestHarness register leak-safe teardown without hanging", (testContext) => {
    let intervalTicks = 0;
    const timers = createSafeTestTimers(testContext);
    timers.setInterval(() => {
        intervalTicks += 1;
    }, 60_000);
    timers.setTimeout(() => {
        intervalTicks += 1;
    }, 60_000);

    const harness = createSandboxTestHarness({ testContext });
    const channel = new harness.globalObject.MessageChannel();
    let receivedMessage = null;
    channel.port1.onmessage = (event) => {
        receivedMessage = event.data;
    };
    channel.port2.postMessage("ping");

    timers.dispose();
    harness.dispose();
    assert.equal(intervalTicks, 0, "disposed timers must not have fired");
    assert.equal(
        receivedMessage === null || receivedMessage === "ping",
        true,
        "tracked MessageChannel must remain valid until dispose"
    );
});

test("waitForCondition resolves fast on truthy predicates and exits cleanly at timeout", async (testContext) => {
    const timers = createSafeTestTimers(testContext);
    let immediateChecks = 0;
    const immediateResult = await waitForCondition(() => {
        immediateChecks += 1;
        return "ready";
    });
    assert.equal(immediateResult, "ready");
    assert.equal(immediateChecks, 1, "already-true condition must resolve on first check");

    let ready = false;
    timers.setTimeout(() => {
        ready = true;
    }, 20);
    const startDelayedMs = Date.now();
    const delayedResult = await waitForCondition(() => ready, { intervalMs: 5, timeoutMs: 1000 });
    const delayedElapsedMs = Date.now() - startDelayedMs;
    assert.equal(delayedResult, true, "delayed condition must resolve once true");
    assert.ok(
        delayedElapsedMs < 500,
        `waitForCondition must return promptly after predicate turns true, took ${delayedElapsedMs}ms`
    );

    const timeoutResult = await waitForCondition(() => false, { intervalMs: 5, timeoutMs: 25 });
    assert.equal(timeoutResult, false, "unmet condition must return last falsy value at timeout");
});

test("settleSandboxMessages drains slow multi-hop MessageChannel chains without hanging on idle or unread ports", async (testContext) => {
    const harness = createSandboxTestHarness({ testContext });
    const channel = new harness.globalObject.MessageChannel();
    let finalStageReached = false;

    channel.port1.onmessage = async (event) => {
        if (event.data === "hop-1") {
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 35);
                timer.unref?.();
            });
            channel.port1.postMessage("hop-2");
        } else if (event.data === "hop-3") {
            finalStageReached = true;
        }
    };
    channel.port2.onmessage = (event) => {
        if (event.data === "hop-2") {
            channel.port2.postMessage("hop-3");
        }
    };

    // Request a delay shorter than the multi-hop chain (10ms < 35ms+); quiescence drain must wait.
    channel.port2.postMessage("hop-1");
    await settleSandboxMessages(10);
    assert.equal(
        finalStageReached,
        true,
        "settleSandboxMessages must drain in-flight async MessageChannel RPC chains past delayMs"
    );

    // An unread port without an attached onmessage handler must not stall settleSandboxMessages.
    const orphanChannel = new harness.globalObject.MessageChannel();
    orphanChannel.port1.postMessage("never-read");
    const idleStartMs = Date.now();
    await settleSandboxMessages(10);
    const idleElapsedMs = Date.now() - idleStartMs;
    assert.ok(
        idleElapsedMs < 250,
        `unread orphan port must not stall settleSandboxMessages, took ${idleElapsedMs}ms`
    );

    // waitForSandboxCondition resolves immediately when predicate becomes true.
    let counter = 0;
    channel.port1.onmessage = () => {
        counter += 1;
    };
    channel.port2.postMessage("tick");
    const reached = await waitForSandboxCondition(() => counter === 1, { timeoutMs: 1000 });
    assert.equal(reached, true, "waitForSandboxCondition must observe asynchronous port delivery");
});

test("createMockDocumentFromIndexHtml clones cached body templates with isolated mutations and fresh ownerDocument", () => {
    const firstDocument = createMockDocumentFromIndexHtml();
    const secondDocument = createMockDocumentFromIndexHtml();

    assert.equal(firstDocument === secondDocument, false, "each call must return a distinct MockDocument");
    assert.equal(
        firstDocument.body === secondDocument.body,
        false,
        "each call must return a freshly cloned body element"
    );
    assert.equal(
        firstDocument.body.ownerDocument === firstDocument,
        true,
        "first cloned body must point to firstDocument"
    );
    assert.equal(
        secondDocument.body.ownerDocument === secondDocument,
        true,
        "second cloned body must point to secondDocument"
    );

    const firstShell = firstDocument.getElementById("app-shell");
    const secondShell = secondDocument.getElementById("app-shell");
    assert.ok(firstShell !== null && secondShell !== null, "both cloned documents must contain #app-shell");
    assert.equal(firstShell === secondShell, false, "cloned #app-shell instances must be distinct");
    assert.equal(firstShell.isConnected, true, "first cloned #app-shell must be connected");
    assert.equal(secondShell.isConnected, true, "second cloned #app-shell must be connected");

    // Verify every descendant node (element and text) has the right non-enumerable ownerDocument.
    const verifySubtreeOwner = (rootNode, expectedDocument) => {
        const stack = [rootNode];
        let visitedCount = 0;
        while (stack.length > 0) {
            const current = stack.pop();
            visitedCount += 1;
            assert.equal(
                current.ownerDocument === expectedDocument,
                true,
                "every cloned descendant must point to its new MockDocument"
            );
            assert.equal(
                Object.keys(current).includes("ownerDocument"),
                false,
                "cloned node ownerDocument must remain non-enumerable"
            );
            for (const child of current.childNodes) {
                stack.push(child);
            }
        }
        return visitedCount;
    };
    const firstNodeCount = verifySubtreeOwner(firstDocument.body, firstDocument);
    const secondNodeCount = verifySubtreeOwner(secondDocument.body, secondDocument);
    assert.ok(firstNodeCount > 10, "cloned index.html body must contain full shell subtree");
    assert.equal(firstNodeCount, secondNodeCount, "both cloned documents must have identical node counts");

    // Mutate attributes, classes, dataset, styles, listeners, children, and removals in firstDocument only.
    const initialSecondClassName = secondShell.className;
    const initialSecondChildCount = secondShell.childNodes.length;
    firstShell.setAttribute("data-isolation-probe", "mutated");
    firstShell.dataset.customFlag = "yes";
    firstShell.classList.add("mutated-only-in-first");
    firstShell.style.width = "777px";
    firstShell.addEventListener("click", () => {});
    const appendedMarker = firstDocument.createElement("div");
    appendedMarker.id = "only-in-first-doc";
    appendedMarker.textContent = "first-only";
    firstShell.appendChild(appendedMarker);

    const firstSettingsModal = firstDocument.getElementById("settings-modal");
    assert.ok(firstSettingsModal !== null, "first document must contain #settings-modal");
    firstSettingsModal.remove();

    assert.equal(
        secondShell.getAttribute("data-isolation-probe"),
        null,
        "attribute mutation in firstDocument must not leak to secondDocument"
    );
    assert.equal(
        secondShell.dataset.customFlag,
        undefined,
        "dataset mutation in firstDocument must not leak to secondDocument"
    );
    assert.equal(
        secondShell.classList.contains("mutated-only-in-first"),
        false,
        "classList mutation in firstDocument must not leak to secondDocument"
    );
    assert.equal(secondShell.className, initialSecondClassName, "secondDocument className must stay unchanged");
    assert.equal(secondShell.style.width, "", "inline style mutation must not leak to secondDocument");
    assert.equal(secondShell.listenerCount(), 0, "event listener registration must not leak to secondDocument");
    assert.equal(
        secondShell.childNodes.length,
        initialSecondChildCount,
        "child append in firstDocument must not leak to secondDocument"
    );
    assert.equal(
        secondDocument.getElementById("only-in-first-doc") === null,
        true,
        "appended element ID must not appear in secondDocument"
    );
    assert.equal(
        secondDocument.getElementById("settings-modal") !== null,
        true,
        "node removal in firstDocument must not remove node from secondDocument"
    );

    // A third fresh document created after mutations must also start completely clean.
    const thirdDocument = createMockDocumentFromIndexHtml();
    const thirdShell = thirdDocument.getElementById("app-shell");
    assert.ok(thirdShell !== null, "third document must contain #app-shell");
    assert.equal(thirdShell.ownerDocument === thirdDocument, true, "third #app-shell must own thirdDocument");
    assert.equal(thirdShell.getAttribute("data-isolation-probe"), null, "cached template must remain pristine");
    assert.equal(
        thirdDocument.getElementById("settings-modal") !== null,
        true,
        "cached template must retain removed nodes"
    );
});
