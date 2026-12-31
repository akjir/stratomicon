// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable Node.js test harness that connects host `mountSandboxedPluginIframe` `<iframe sandbox="allow-scripts">`
 * elements to real `runSandboxBootstrap` instances over real Node `MessageChannel` pairs.
 */

import { runSandboxBootstrap } from "../../../frontend/plugin-host/sandbox_bootstrap.js";
import { createMockDocument, MockElement, waitForCondition } from "./mock_dom.mjs";

const CI_QUIET_WINDOW_MS = 6;
const CI_SETTLE_BUDGET_MS = 3000;
const LOCAL_QUIET_WINDOW_MS = 3;
const LOCAL_SETTLE_BUDGET_MS = 600;
const MESSAGE_PORT_ONMESSAGE_DESCRIPTOR =
    typeof MessagePort === "function"
        ? Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage")
        : null;
const REQUIRED_IDLE_CHECKS = 2;

/** @type {Set<{ closed: boolean, hasListener: boolean, pending: number }>} */
const trackedPortStates = new Set();
let activeMicrotaskDispatches = 0;
let sandboxActivityEpoch = 0;

/**
 * Creates a host-global event bus + iframe sandbox simulator for running `runSandboxBootstrap`
 * inside isolated mock documents over real Node `MessageChannel` transfers.
 * @param {{
 *   baseGlobal?: Record<string, any>,
 *   modulesByPluginId?: Map<string, any> | Record<string, any>,
 *   modulesByUrl?: Map<string, any> | Record<string, any>,
 *   resolveModule?: (initPayload: Record<string, any>, entrySource: string) => Promise<any> | any,
 *   testContext?: { after?: (callback: () => void) => void },
 * }} [options] Optional module resolvers, host window properties, and node:test context for auto-cleanup.
 * @returns {{
 *   dispose: () => void,
 *   fetchPluginAssetText: (assetUrl: string) => Promise<string>,
 *   frames: Array<{
 *     createdBlobUrls: Array<string>,
 *     frameDocument: any,
 *     frameWindow: any,
 *     iframe: any,
 *     initPayload: any,
 *     pluginId: string,
 *     revokedBlobUrls: Array<string>,
 *     surface: string,
 *   }>,
 *   globalObject: Record<string, any>,
 *   hostListenerCount: (type?: string) => number,
 *   onSandboxIframeMounted: (info: { frameDocument: any, iframe: any, initPayload: any, nonce: string }) => void,
 * }}
 */
export function createSandboxTestHarness(options = {}) {
    /** @type {Map<string, Set<Function>>} */
    const hostListeners = new Map();
    const frames = [];
    /** @type {Set<MessageChannel>} */
    const trackedChannels = new Set();
    /** @type {Set<string>} */
    const trackedBlobUrls = new Set();

    const baseGlobal = options.baseGlobal ?? {};
    const BaseMessageChannel = baseGlobal.MessageChannel ?? MessageChannel;
    class TrackedMessageChannel {
        constructor() {
            const channel = new BaseMessageChannel();
            trackedChannels.add(channel);
            this.port1 = channel.port1;
            this.port2 = channel.port2;
            const port1State = { closed: false, hasListener: false, pending: 0 };
            const port2State = { closed: false, hasListener: false, pending: 0 };
            trackedPortStates.add(port1State);
            trackedPortStates.add(port2State);
            instrumentTrackedPort(this.port1, port1State, port2State);
            instrumentTrackedPort(this.port2, port2State, port1State);
            if (typeof this.port1?.unref === "function") {
                this.port1.unref();
            }
            if (typeof this.port2?.unref === "function") {
                this.port2.unref();
            }
        }
    }
    const baseAddListener =
        typeof baseGlobal.addEventListener === "function"
            ? baseGlobal.addEventListener.bind(baseGlobal)
            : null;
    const baseDispatchEvent =
        typeof baseGlobal.dispatchEvent === "function"
            ? baseGlobal.dispatchEvent.bind(baseGlobal)
            : null;
    const baseRemoveListener =
        typeof baseGlobal.removeEventListener === "function"
            ? baseGlobal.removeEventListener.bind(baseGlobal)
            : null;

    const globalObject = {
        innerHeight: 860,
        innerWidth: 1344,
        location: { href: "http://127.0.0.1:3847/" },
        ...baseGlobal,
        MessageChannel: TrackedMessageChannel,
        addEventListener(type, handler, listenerOptions) {
            if (!hostListeners.has(type)) {
                hostListeners.set(type, new Set());
            }
            hostListeners.get(type).add(handler);
            baseAddListener?.(type, handler, listenerOptions);
        },
        dispatchEvent(rawEvent) {
            if (baseDispatchEvent !== null) {
                return baseDispatchEvent(rawEvent);
            }
            const eventType = typeof rawEvent === "string" ? rawEvent : rawEvent?.type;
            for (const handler of [...(hostListeners.get(eventType) ?? [])]) {
                handler(rawEvent);
            }
            return rawEvent;
        },
        removeEventListener(type, handler, listenerOptions) {
            hostListeners.get(type)?.delete(handler);
            baseRemoveListener?.(type, handler, listenerOptions);
        },
    };

    const dispatchHostMessage = (event) => {
        for (const handler of [...(hostListeners.get("message") ?? [])]) {
            handler(event);
        }
    };

    const resolvePluginModule = async (entrySource, initPayload) => {
        if (typeof options.resolveModule === "function") {
            return options.resolveModule(initPayload, entrySource);
        }
        const pluginId = String(initPayload?.plugin?.id ?? "");
        if (options.modulesByPluginId instanceof Map && options.modulesByPluginId.has(pluginId)) {
            return options.modulesByPluginId.get(pluginId);
        }
        if (
            options.modulesByPluginId &&
            !(options.modulesByPluginId instanceof Map) &&
            Object.hasOwn(options.modulesByPluginId, pluginId)
        ) {
            return options.modulesByPluginId[pluginId];
        }
        if (options.modulesByUrl instanceof Map && options.modulesByUrl.has(entrySource)) {
            return options.modulesByUrl.get(entrySource);
        }
        if (
            options.modulesByUrl &&
            !(options.modulesByUrl instanceof Map) &&
            Object.hasOwn(options.modulesByUrl, entrySource)
        ) {
            return options.modulesByUrl[entrySource];
        }
        return { activate: () => ({ dispose() {} }) };
    };

    const onSandboxIframeMounted = ({ iframe, initPayload, nonce }) => {
        const frameDoc = createMockDocument();
        const root = frameDoc.createElement("div");
        root.id = "plugin-root";
        frameDoc.body.appendChild(root);

        /** @type {Map<string, Set<Function>>} */
        const frameListeners = new Map();
        /** @type {Array<string>} */
        const createdBlobUrls = [];
        /** @type {Array<string>} */
        const revokedBlobUrls = [];
        const BaseUrl = globalThis.URL;
        const frameUrlClass =
            typeof BaseUrl === "function" && typeof BaseUrl.createObjectURL === "function"
                ? class FrameUrl extends BaseUrl {
                      static createObjectURL(object) {
                          const blobUrl = BaseUrl.createObjectURL(object);
                          createdBlobUrls.push(blobUrl);
                          trackedBlobUrls.add(blobUrl);
                          return blobUrl;
                      }

                      static revokeObjectURL(url) {
                          revokedBlobUrls.push(url);
                          trackedBlobUrls.delete(url);
                          BaseUrl.revokeObjectURL(url);
                      }
                  }
                : undefined;

        const frameWindow = {
            Blob: globalThis.Blob,
            HTMLElement: MockElement,
            URL: frameUrlClass,
            addEventListener(type, handler) {
                if (!frameListeners.has(type)) {
                    frameListeners.set(type, new Set());
                }
                frameListeners.get(type).add(handler);
            },
            atob: globalThis.atob,
            btoa: globalThis.btoa,
            customElements: frameDoc.customElements,
            dispatchEvent(type, eventObject) {
                for (const handler of [...(frameListeners.get(type) ?? [])]) {
                    handler(eventObject);
                }
            },
            listenerCount(type) {
                if (typeof type === "string") {
                    return frameListeners.get(type)?.size ?? 0;
                }
                let total = 0;
                for (const set of frameListeners.values()) {
                    total += set.size;
                }
                return total;
            },
            location: { hash: `#nonce=${nonce}`, pathname: "/sandbox", search: "" },
            parent: {
                postMessage(data) {
                    activeMicrotaskDispatches += 1;
                    sandboxActivityEpoch += 1;
                    queueMicrotask(() => {
                        try {
                            dispatchHostMessage({
                                data,
                                origin: "null",
                                source: frameWindow,
                            });
                        } finally {
                            activeMicrotaskDispatches = Math.max(0, activeMicrotaskDispatches - 1);
                            sandboxActivityEpoch += 1;
                        }
                    });
                },
            },
            postMessage(data, _targetOrigin, transferList = []) {
                activeMicrotaskDispatches += 1;
                sandboxActivityEpoch += 1;
                queueMicrotask(() => {
                    try {
                        frameWindow.dispatchEvent("message", {
                            data,
                            origin: "http://127.0.0.1:3847",
                            ports: transferList,
                            source: frameWindow.parent,
                        });
                    } finally {
                        activeMicrotaskDispatches = Math.max(0, activeMicrotaskDispatches - 1);
                        sandboxActivityEpoch += 1;
                    }
                });
            },
            removeEventListener(type, handler) {
                frameListeners.get(type)?.delete(handler);
            },
        };

        iframe.contentWindow = frameWindow;
        frames.push({
            createdBlobUrls,
            frameDocument: frameDoc,
            frameWindow,
            iframe,
            initPayload,
            pluginId: String(initPayload?.plugin?.id ?? ""),
            revokedBlobUrls,
            surface: String(initPayload?.surface ?? ""),
        });

        runSandboxBootstrap(frameWindow, frameDoc, {
            loadModule: resolvePluginModule,
        });
    };

    const fetchPluginAssetText = async (assetUrl) => String(assetUrl);

    const hostListenerCount = (type) => {
        if (typeof type === "string") {
            return hostListeners.get(type)?.size ?? 0;
        }
        let total = 0;
        for (const set of hostListeners.values()) {
            total += set.size;
        }
        return total;
    };

    const dispose = () => {
        for (const channel of trackedChannels) {
            try {
                channel.port1?.close?.();
            } catch {
                // Ignore already-closed port errors during test teardown.
            }
            try {
                channel.port2?.close?.();
            } catch {
                // Ignore already-closed port errors during test teardown.
            }
        }
        trackedChannels.clear();
        for (const blobUrl of [...trackedBlobUrls]) {
            try {
                globalThis.URL?.revokeObjectURL?.(blobUrl);
            } catch {
                // Ignore already-revoked object URLs during test teardown.
            }
        }
        trackedBlobUrls.clear();
        hostListeners.clear();
    };

    if (typeof options.testContext?.after === "function") {
        options.testContext.after(dispose);
    }

    return {
        dispose,
        fetchPluginAssetText,
        frames,
        globalObject,
        hostListenerCount,
        onSandboxIframeMounted,
    };
}

/**
 * Waits for real `MessagePort` asynchronous delivery and microtask queues to drain to quiescence.
 * Yields one immediate macrotask turn and polls with a short quiescence window until two consecutive
 * idle checks observe zero in-flight sandbox activity and an unchanged activity epoch, bounded by
 * the settle budget cap.
 * @param {number} [delayMs] Optional minimum settle budget floor in milliseconds.
 * @returns {Promise<void>}
 */
export async function settleSandboxMessages(delayMs = 0) {
    const isCi = isCiEnvironment();
    const numericDelay =
        typeof delayMs === "number" && Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 0;
    await yieldMacrotask();

    const quietWindowMs = isCi ? CI_QUIET_WINDOW_MS : LOCAL_QUIET_WINDOW_MS;
    const settleBudgetMs = Math.max(
        isCi ? CI_SETTLE_BUDGET_MS : LOCAL_SETTLE_BUDGET_MS,
        numericDelay
    );
    const deadlineMs = Date.now() + settleBudgetMs;
    let consecutiveIdleChecks = 0;
    let lastStableEpoch = sandboxActivityEpoch;
    while (true) {
        const epochBeforeMicrotasks = sandboxActivityEpoch;
        await Promise.resolve();
        await Promise.resolve();
        const isIdle =
            countActiveSandboxInFlight() === 0 &&
            sandboxActivityEpoch === epochBeforeMicrotasks;
        if (isIdle) {
            if (consecutiveIdleChecks === 0 || sandboxActivityEpoch === lastStableEpoch) {
                consecutiveIdleChecks += 1;
            } else {
                consecutiveIdleChecks = 1;
            }
            lastStableEpoch = sandboxActivityEpoch;
            if (consecutiveIdleChecks >= REQUIRED_IDLE_CHECKS) {
                return;
            }
        } else {
            consecutiveIdleChecks = 0;
            lastStableEpoch = sandboxActivityEpoch;
        }
        if (Date.now() >= deadlineMs) {
            return;
        }
        await new Promise((resolve) => setTimeout(resolve, quietWindowMs));
    }
}

/**
 * Polls a sandbox test condition until it returns a truthy value or times out.
 * Prefer this over fixed `settleSandboxMessages(ms)` delays before positive assertions.
 * @template T
 * @param {() => T | Promise<T>} predicate Condition callback returning a truthy value when ready.
 * @param {{ intervalMs?: number, timeoutMs?: number }} [options] Optional polling interval and timeout.
 * @returns {Promise<T>}
 */
export async function waitForSandboxCondition(predicate, options = {}) {
    return waitForCondition(predicate, options);
}

function countActiveSandboxInFlight() {
    let total = activeMicrotaskDispatches;
    for (const portState of trackedPortStates) {
        if (!portState.closed && portState.hasListener && portState.pending > 0) {
            total += portState.pending;
        }
    }
    return total;
}

function instrumentTrackedPort(sourcePort, sourceState, targetState) {
    if (typeof sourcePort?.postMessage === "function") {
        const originalPostMessage = sourcePort.postMessage.bind(sourcePort);
        sourcePort.postMessage = (message, transferList) => {
            const result =
                transferList === undefined
                    ? originalPostMessage(message)
                    : originalPostMessage(message, transferList);
            sandboxActivityEpoch += 1;
            if (!sourceState.closed && !targetState.closed) {
                targetState.pending += 1;
            }
            return result;
        };
    }

    if (typeof sourcePort?.close === "function") {
        const originalClose = sourcePort.close.bind(sourcePort);
        sourcePort.close = () => {
            sourceState.closed = true;
            sourceState.hasListener = false;
            sourceState.pending = 0;
            targetState.closed = true;
            targetState.pending = 0;
            trackedPortStates.delete(sourceState);
            trackedPortStates.delete(targetState);
            return originalClose();
        };
    }

    const isNativePort =
        typeof MessagePort === "function" &&
        sourcePort instanceof MessagePort &&
        typeof MESSAGE_PORT_ONMESSAGE_DESCRIPTOR?.set === "function";
    if (!isNativePort) {
        return;
    }

    /** @type {((event: MessageEvent) => unknown) | null} */
    let assignedHandler = null;
    Object.defineProperty(sourcePort, "onmessage", {
        configurable: true,
        enumerable: true,
        get() {
            return assignedHandler;
        },
        set(handler) {
            assignedHandler = typeof handler === "function" ? handler : null;
            sourceState.hasListener = assignedHandler !== null && !sourceState.closed;
            if (assignedHandler === null) {
                MESSAGE_PORT_ONMESSAGE_DESCRIPTOR.set.call(sourcePort, null);
                return;
            }
            const boundHandler = assignedHandler;
            MESSAGE_PORT_ONMESSAGE_DESCRIPTOR.set.call(sourcePort, (event) => {
                sandboxActivityEpoch += 1;
                let settled = false;
                const finishDelivery = () => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    queueMicrotask(() => {
                        sourceState.pending = Math.max(0, sourceState.pending - 1);
                        sandboxActivityEpoch += 1;
                    });
                };
                try {
                    const outcome = boundHandler.call(sourcePort, event);
                    if (
                        outcome !== null &&
                        (typeof outcome === "object" || typeof outcome === "function") &&
                        typeof /** @type {any} */ (outcome).then === "function"
                    ) {
                        Promise.resolve(outcome).then(finishDelivery, finishDelivery);
                    } else {
                        finishDelivery();
                    }
                } catch (error) {
                    finishDelivery();
                    throw error;
                }
            });
        },
    });
}

function isCiEnvironment() {
    return typeof process !== "undefined" && (process.env?.CI === "true" || process.env?.CI === "1");
}

function yieldMacrotask() {
    return new Promise((resolve) => {
        if (typeof setImmediate === "function") {
            setImmediate(resolve);
        } else {
            setTimeout(resolve, 0);
        }
    });
}
