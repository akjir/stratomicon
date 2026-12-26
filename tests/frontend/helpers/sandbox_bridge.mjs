// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Reusable Node.js test harness that connects host `mountSandboxedPluginIframe` `<iframe sandbox="allow-scripts">`
 * elements to real `runSandboxBootstrap` instances over real Node `MessageChannel` pairs.
 */

import { runSandboxBootstrap } from "../../../frontend/plugin-host/sandbox_bootstrap.js";
import { createMockDocument, MockElement } from "./mock_dom.mjs";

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
 *   frames: Array<{ frameDocument: any, frameWindow: any, iframe: any, initPayload: any, pluginId: string, surface: string }>,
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

    const baseGlobal = options.baseGlobal ?? {};
    const BaseMessageChannel = baseGlobal.MessageChannel ?? MessageChannel;
    class TrackedMessageChannel {
        constructor() {
            const channel = new BaseMessageChannel();
            trackedChannels.add(channel);
            this.port1 = channel.port1;
            this.port2 = channel.port2;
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
        const frameWindow = {
            HTMLElement: MockElement,
            addEventListener(type, handler) {
                if (!frameListeners.has(type)) {
                    frameListeners.set(type, new Set());
                }
                frameListeners.get(type).add(handler);
            },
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
                    queueMicrotask(() => {
                        dispatchHostMessage({
                            data,
                            origin: "null",
                            source: frameWindow,
                        });
                    });
                },
            },
            postMessage(data, _targetOrigin, transferList = []) {
                queueMicrotask(() => {
                    frameWindow.dispatchEvent("message", {
                        data,
                        origin: "http://127.0.0.1:3847",
                        ports: transferList,
                        source: frameWindow.parent,
                    });
                });
            },
            removeEventListener(type, handler) {
                frameListeners.get(type)?.delete(handler);
            },
        };

        iframe.contentWindow = frameWindow;
        frames.push({
            frameDocument: frameDoc,
            frameWindow,
            iframe,
            initPayload,
            pluginId: String(initPayload?.plugin?.id ?? ""),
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
 * Waits briefly for real `MessagePort` asynchronous delivery and microtask queues to drain.
 * @param {number} [delayMs] Delay in milliseconds.
 * @returns {Promise<void>}
 */
export async function settleSandboxMessages(delayMs = 15) {
    await new Promise((resolve) => setTimeout(resolve, delayMs));
}
