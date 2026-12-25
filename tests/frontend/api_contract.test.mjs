// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createHttpTransport, createTauriTransport } from "../../frontend/transport/index.js";

const TEST_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = path.resolve(TEST_DIRECTORY, "..", "..");
const CONTRACT_PATH = path.join(REPOSITORY_ROOT, "docs", "contracts", "api-contract.json");

function loadApiContract() {
    return JSON.parse(fs.readFileSync(CONTRACT_PATH, "utf8"));
}

test("frontend Tauri and HTTP transports match docs/contracts/api-contract.json surface and call() allowlist", async () => {
    const contract = loadApiContract();
    const tauriTransport = createTauriTransport({
        core: {
            async invoke() {
                return null;
            },
        },
        event: {
            async listen() {
                return () => {};
            },
        },
    });
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:3847",
        async fetchImpl() {
            return new Response(JSON.stringify({}), {
                headers: { "content-type": "application/json" },
                status: 200,
            });
        },
    });

    for (const command of contract.commands) {
        const methodName = command.frontend.method;
        if (command.transports.tauri.enabled) {
            assert.equal(
                typeof tauriTransport[methodName],
                "function",
                `Tauri transport missing contract method '${methodName}' for '${command.id}'`
            );
        }
        if (command.transports.http.enabled) {
            assert.equal(
                typeof httpTransport[methodName],
                "function",
                `HTTP transport missing contract method '${methodName}' for '${command.id}'`
            );
        }
        if (!command.frontend.transportCall) {
            await assert.rejects(
                () => httpTransport.call(command.id, {}),
                (error) => error?.code === "unknown_command",
                `non-plugin-callable command '${command.id}' must be rejected by transport.call()`
            );
            await assert.rejects(
                () => tauriTransport.call(command.id, {}),
                (error) => error?.code === "unknown_command",
                `non-plugin-callable command '${command.id}' must be rejected by Tauri transport.call()`
            );
        }
    }

    for (const endpoint of contract.auxiliaryEndpoints) {
        if (endpoint.frontendMethod === null) {
            continue;
        }
        assert.equal(
            typeof tauriTransport[endpoint.frontendMethod],
            "function",
            `Tauri transport missing auxiliary method '${endpoint.frontendMethod}'`
        );
        assert.equal(
            typeof httpTransport[endpoint.frontendMethod],
            "function",
            `HTTP transport missing auxiliary method '${endpoint.frontendMethod}'`
        );
    }
});
