// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

import assert from "node:assert/strict";
import test from "node:test";

import { createScopedPluginTransport } from "../../frontend/plugin-host/sandbox.js";
import {
    TransportError,
    createHttpTransport,
    createTauriTransport,
} from "../../frontend/transport/index.js";

const SAMPLE_ENTITY_RESULT = {
    hasMore: true,
    indexStatus: "current",
    items: [
        {
            blockCount: 2,
            blockFields: [
                {
                    blockDirective: "properties",
                    blockId: "prop01",
                    fields: [{ arguments: [{ kind: "quoted", value: "Planet" }], name: "typ" }],
                },
            ],
            directive: "acme::task",
            fields: [{ arguments: [{ kind: "bare", value: "open" }], name: "status" }],
            hasMissingRequiredFields: false,
            hasValidationErrors: false,
            id: "4tSkAlP001",
            incomingLinkCount: 1,
            kind: "entity",
            modified: "2026-12-15T12:00:00Z",
            outgoingLinkCount: 2,
            relativePath: "tasks/DeployApi.nom",
            revision: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            titlePlain: "DeployApi",
            validationErrorCount: 0,
            validationStatus: "matched",
            validationWarningCount: 0,
        },
    ],
    limit: 1,
    nextCursor: "offset:1",
    nextOffset: 1,
    offset: 0,
    target: "entities",
    totalCount: 3,
};

const SAMPLE_BLOCK_RESULT = {
    hasMore: false,
    indexStatus: "current",
    items: [
        {
            blockId: "u1",
            blockPath: "u1",
            directive: "acme::update",
            entityDirective: "acme::task",
            entityId: "4tSkAlP001",
            entityTitlePlain: "DeployApi",
            fields: [{ arguments: [{ kind: "quoted", value: "Ready" }], name: "summary" }],
            kind: "block",
            modified: "2026-12-16T09:00:00Z",
            plainText: "Ready",
            position: 0,
            relativePath: "tasks/DeployApi.nom",
        },
    ],
    limit: 50,
    nextCursor: null,
    nextOffset: null,
    offset: 0,
    target: "blocks",
    totalCount: 1,
};

test("HTTP and Tauri transports execute and normalize queryVault identically", async () => {
    /** @type {Array<{ body: unknown, method: string, url: string }>} */
    const httpCalls = [];
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:4789",
        async fetchImpl(url, init) {
            httpCalls.push({
                body: JSON.parse(String(init?.body ?? "{}")),
                method: String(init?.method ?? "GET"),
                url: String(url),
            });
            const responseBody =
                httpCalls.length === 1 ? SAMPLE_ENTITY_RESULT : SAMPLE_BLOCK_RESULT;
            return new Response(JSON.stringify(responseBody), {
                headers: { "content-type": "application/json" },
                status: 200,
            });
        },
    });

    /** @type {Array<{ args: unknown, command: string }>} */
    const tauriCalls = [];
    const tauriTransport = createTauriTransport({
        core: {
            async invoke(command, args) {
                tauriCalls.push({ args, command });
                return tauriCalls.length === 1 ? SAMPLE_ENTITY_RESULT : SAMPLE_BLOCK_RESULT;
            },
        },
    });

    const entityQuery = {
        filter: { directive: "acme::task", kind: "entity_type" },
        pagination: { limit: 1 },
        selectBlockFields: [{ blockDirective: "properties", fields: ["typ"] }],
        target: "entities",
    };
    const blockQuery = {
        filter: { kind: "modified_since", timestamp: "2026-12-15" },
        target: "blocks",
    };

    const httpEntityRes = await httpTransport.queryVault(entityQuery);
    const tauriEntityRes = await tauriTransport.queryVault(entityQuery);
    assert.deepEqual(httpEntityRes, SAMPLE_ENTITY_RESULT);
    assert.deepEqual(tauriEntityRes, SAMPLE_ENTITY_RESULT);
    assert.equal(httpCalls[0].method, "POST");
    assert.equal(httpCalls[0].url, "http://127.0.0.1:4789/api/query");
    assert.deepEqual(httpCalls[0].body, { query: entityQuery });
    assert.equal(tauriCalls[0].command, "query_vault");
    assert.deepEqual(tauriCalls[0].args, { query: entityQuery });

    const httpBlockRes = await httpTransport.call("query_vault", { query: blockQuery });
    const tauriBlockRes = await tauriTransport.call("query_vault", { query: blockQuery });
    assert.deepEqual(httpBlockRes, SAMPLE_BLOCK_RESULT);
    assert.deepEqual(tauriBlockRes, SAMPLE_BLOCK_RESULT);
});

test("queryVault rejects malformed backend payloads with invalid_response", async () => {
    const httpTransport = createHttpTransport({
        baseUrl: "http://127.0.0.1:4789",
        async fetchImpl() {
            return new Response(JSON.stringify({ items: [{ kind: "unknown" }], target: "entities" }), {
                headers: { "content-type": "application/json" },
                status: 200,
            });
        },
    });

    await assert.rejects(
        () => httpTransport.queryVault({}),
        (error) => error instanceof TransportError && error.code === "invalid_response"
    );
});

test("createScopedPluginTransport gates queryVault and call('query_vault') behind file:read", async () => {
    const rawTransport = createTauriTransport({
        core: {
            async invoke() {
                return SAMPLE_ENTITY_RESULT;
            },
        },
    });

    const allowedPlugin = createScopedPluginTransport(rawTransport, {
        id: "acme-views",
        origin: "external",
        permissions: ["file:read"],
    });
    const resDirect = await allowedPlugin.queryVault?.({ target: "entities" });
    const resCall = await allowedPlugin.call("query_vault", { query: { target: "entities" } });
    assert.deepEqual(resDirect, SAMPLE_ENTITY_RESULT);
    assert.deepEqual(resCall, SAMPLE_ENTITY_RESULT);

    const deniedPlugin = createScopedPluginTransport(rawTransport, {
        id: "acme-no-read",
        origin: "external",
        permissions: [],
    });
    await assert.rejects(
        () => deniedPlugin.queryVault?.({ target: "entities" }),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );
    await assert.rejects(
        () => deniedPlugin.call("query_vault", { query: { target: "entities" } }),
        (error) => error instanceof TransportError && error.code === "permission_denied"
    );
});
