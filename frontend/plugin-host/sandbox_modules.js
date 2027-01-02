// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Host-side ES module containment validator, linear `O(N)` lexical import/export rewriter, and
 * bounded transitive module-graph loader for isolated external plugin `<iframe sandbox="allow-scripts">`
 * instances. Enables multi-file vanilla ES modules and lazy vendored ESM chunks inside opaque-origin
 * `blob:` iframes without relaxing `connect-src 'none'` or `frame-src 'none'`.
 */

import { TransportError } from "../transport/errors.js";
import { ByteBoundedLruMap } from "./helpers.js";

const CONTROL_OR_BIDI_PATTERN = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/;
const EXCLUDED_TOP_DIRS = new Set(["node_modules", "target", "tests", "wasm"]);
const MAX_CACHED_PLUGIN_GRAPHS = 128;
const MAX_MODULE_PATH_BYTES = 256;
const MAX_PARALLEL_MODULE_FETCHES = 8;
export const MAX_PLUGIN_MODULE_GRAPH_BYTES = 24 * 1024 * 1024;
export const MAX_PLUGIN_MODULE_GRAPH_FILES = 512;
const REGEX_PRECEDING_KEYWORDS = new Set([
    "await",
    "case",
    "delete",
    "do",
    "else",
    "in",
    "instanceof",
    "new",
    "of",
    "return",
    "throw",
    "typeof",
    "void",
    "yield",
]);
const REGEX_PRECEDING_PUNCTUATION = new Set([
    "!",
    "%",
    "&",
    "(",
    "*",
    "+",
    ",",
    "-",
    "/",
    ":",
    ";",
    "<",
    "=",
    ">",
    "?",
    "[",
    "^",
    "{",
    "}",
    "|",
    "~",
]);
const STMT_PAREN_KEYWORDS = new Set(["for", "if", "while", "with"]);

/**
 * @typedef {Readonly<{
 *   path: string,
 *   source: string,
 *   staticDeps: ReadonlyArray<string>,
 *   staticReplacements: ReadonlyArray<readonly [number, number, string]>,
 * }>} RewrittenPluginModule
 */

/**
 * Loads the bounded transitive static ES module graph starting at `entryPath` in deterministic
 * post-order (dependencies before dependents), skipping modules already present in `knownPaths`.
 * Prefetches sibling dependencies with bounded parallelism while enforcing accurate session budgets.
 * @param {{
 *   entryPath: string,
 *   entrySource?: string | null,
 *   fetchModuleText: (relativePath: string) => Promise<string>,
 *   graphCache?: Map<string, Readonly<{ entryPath: string, modules: ReadonlyArray<RewrittenPluginModule> }>> | null,
 *   knownPaths?: Iterable<string> | null,
 *   maxFiles?: number,
 *   maxTotalBytes?: number,
 *   rewriteCache?: Map<string, RewrittenPluginModule> | null,
 *   rewriteCacheKeyPrefix?: string | null,
 *   sessionBudget?: { loadedBytes: number, loadedPaths: Set<string> } | null,
 *   signal?: AbortSignal | null,
 * }} options Graph loading options and containment hooks.
 * @returns {Promise<Readonly<{ entryPath: string, modules: ReadonlyArray<RewrittenPluginModule> }>>}
 */
export async function loadPluginModuleGraph(options) {
    const normalizedEntryPath = normalizeContainedModulePath(options.entryPath);
    const maxFiles =
        typeof options.maxFiles === "number" && options.maxFiles > 0
            ? Math.min(options.maxFiles, MAX_PLUGIN_MODULE_GRAPH_FILES)
            : MAX_PLUGIN_MODULE_GRAPH_FILES;
    const maxTotalBytes =
        typeof options.maxTotalBytes === "number" && options.maxTotalBytes > 0
            ? Math.min(options.maxTotalBytes, MAX_PLUGIN_MODULE_GRAPH_BYTES)
            : MAX_PLUGIN_MODULE_GRAPH_BYTES;
    const knownSet = new Set();
    if (options.knownPaths) {
        for (const item of options.knownPaths) {
            if (typeof item === "string" && item.length > 0) {
                knownSet.add(item);
            }
        }
    }
    if (knownSet.has(normalizedEntryPath)) {
        return { entryPath: normalizedEntryPath, modules: [] };
    }

    const budget = options.sessionBudget ?? { loadedBytes: 0, loadedPaths: new Set() };
    const graphCache = options.graphCache instanceof Map ? options.graphCache : null;
    const rewriteCache = options.rewriteCache instanceof Map ? options.rewriteCache : null;
    const cachePrefix =
        typeof options.rewriteCacheKeyPrefix === "string" && options.rewriteCacheKeyPrefix.length > 0
            ? `${options.rewriteCacheKeyPrefix}\0`
            : "";
    const canUseGraphCache =
        graphCache !== null &&
        cachePrefix.length > 0 &&
        knownSet.size === 0 &&
        typeof options.entrySource !== "string";
    const graphCacheKey = canUseGraphCache ? `${cachePrefix}${normalizedEntryPath}` : "";

    if (canUseGraphCache) {
        if (options.signal?.aborted) {
            throw new TransportError(
                "asset_fetch_aborted",
                "Plugin module graph loading was aborted.",
                "plugin-sandbox"
            );
        }
        const cachedGraph = graphCache.get(graphCacheKey);
        if (cachedGraph !== undefined) {
            if (!(graphCache instanceof ByteBoundedLruMap)) {
                graphCache.delete(graphCacheKey);
                graphCache.set(graphCacheKey, cachedGraph);
            }
            /** @type {Array<string>} */
            const cachedBudgetPaths = [];
            let cachedBudgetBytes = 0;
            try {
                for (const mod of cachedGraph.modules) {
                    const isNewToSession = !budget.loadedPaths.has(mod.path);
                    if (isNewToSession && budget.loadedPaths.size + 1 > maxFiles) {
                        throw new TransportError(
                            "plugin_module_limit_exceeded",
                            "Plugin module graph exceeds the maximum file limit.",
                            "plugin-sandbox"
                        );
                    }
                    if (budget.loadedBytes + mod.source.length > maxTotalBytes) {
                        throw new TransportError(
                            "plugin_module_limit_exceeded",
                            "Plugin module graph exceeds the maximum total byte limit.",
                            "plugin-sandbox"
                        );
                    }
                    if (isNewToSession) {
                        budget.loadedPaths.add(mod.path);
                        cachedBudgetPaths.push(mod.path);
                    }
                    budget.loadedBytes += mod.source.length;
                    cachedBudgetBytes += mod.source.length;
                }
            } catch (error) {
                for (const addedPath of cachedBudgetPaths) {
                    budget.loadedPaths.delete(addedPath);
                }
                budget.loadedBytes = Math.max(0, budget.loadedBytes - cachedBudgetBytes);
                throw error;
            }
            return cachedGraph;
        }
    }

    /** @type {Map<string, RewrittenPluginModule>} */
    const rewrittenByPath = new Map();
    /** @type {Set<string>} */
    const visiting = new Set();
    /** @type {Array<RewrittenPluginModule>} */
    const orderedModules = [];
    /** @type {Map<string, Promise<string>>} */
    const prefetchedTexts = new Map();
    /** @type {Array<string>} */
    const addedBudgetPaths = [];
    let addedBudgetBytes = 0;

    /**
     * Prefetches a bounded slice of unvisited sibling module paths concurrently so deep vendor
     * module trees avoid sequential network/IPC waterfalls while preserving deterministic post-order.
     * @param {ReadonlyArray<string>} depPaths Candidate dependency paths.
     */
    const prefetchSiblings = (depPaths) => {
        if (depPaths.length <= 1 || options.signal?.aborted) {
            return;
        }
        let started = 0;
        for (const depPath of depPaths) {
            if (started >= MAX_PARALLEL_MODULE_FETCHES) {
                break;
            }
            if (
                knownSet.has(depPath) ||
                rewrittenByPath.has(depPath) ||
                visiting.has(depPath) ||
                prefetchedTexts.has(depPath) ||
                (rewriteCache !== null && rewriteCache.has(`${cachePrefix}${depPath}`))
            ) {
                continue;
            }
            const fetchPromise = Promise.resolve().then(() => options.fetchModuleText(depPath));
            fetchPromise.catch(() => {});
            prefetchedTexts.set(depPath, fetchPromise);
            started += 1;
        }
    };

    /**
     * @param {string} modulePath
     * @param {string | null} inlineSource
     * @returns {Promise<void>}
     */
    const visitModule = async (modulePath, inlineSource) => {
        if (options.signal?.aborted) {
            throw new TransportError(
                "asset_fetch_aborted",
                "Plugin module graph loading was aborted.",
                "plugin-sandbox"
            );
        }
        if (knownSet.has(modulePath) || rewrittenByPath.has(modulePath)) {
            return;
        }
        if (visiting.has(modulePath)) {
            throw new TransportError(
                "circular_module_import",
                `Circular static ES module import detected at ${modulePath}.`,
                "plugin-sandbox"
            );
        }
        const isNewToSession = !budget.loadedPaths.has(modulePath);
        if (isNewToSession && budget.loadedPaths.size + 1 > maxFiles) {
            throw new TransportError(
                "plugin_module_limit_exceeded",
                "Plugin module graph exceeds the maximum file limit.",
                "plugin-sandbox"
            );
        }
        if (isNewToSession) {
            budget.loadedPaths.add(modulePath);
            addedBudgetPaths.push(modulePath);
        }

        visiting.add(modulePath);
        const useRewriteCache = rewriteCache !== null && typeof inlineSource !== "string";
        const cacheKey = useRewriteCache ? `${cachePrefix}${modulePath}` : "";
        let rewritten = useRewriteCache ? rewriteCache.get(cacheKey) : undefined;
        if (rewritten !== undefined) {
            if (useRewriteCache && !(rewriteCache instanceof ByteBoundedLruMap)) {
                rewriteCache.delete(cacheKey);
                rewriteCache.set(cacheKey, rewritten);
            }
            const billedLength = rewritten.source.length;
            if (budget.loadedBytes + billedLength > maxTotalBytes) {
                throw new TransportError(
                    "plugin_module_limit_exceeded",
                    "Plugin module graph exceeds the maximum total byte limit.",
                    "plugin-sandbox"
                );
            }
            budget.loadedBytes += billedLength;
            addedBudgetBytes += billedLength;
        } else {
            let rawSource;
            if (typeof inlineSource === "string") {
                rawSource = inlineSource;
            } else {
                const prefetched = prefetchedTexts.get(modulePath);
                if (prefetched !== undefined) {
                    prefetchedTexts.delete(modulePath);
                    rawSource = await prefetched;
                } else {
                    rawSource = await options.fetchModuleText(modulePath);
                }
            }
            if (options.signal?.aborted) {
                throw new TransportError(
                    "asset_fetch_aborted",
                    "Plugin module graph loading was aborted.",
                    "plugin-sandbox"
                );
            }
            if (budget.loadedBytes + rawSource.length > maxTotalBytes) {
                throw new TransportError(
                    "plugin_module_limit_exceeded",
                    "Plugin module graph exceeds the maximum total byte limit.",
                    "plugin-sandbox"
                );
            }
            budget.loadedBytes += rawSource.length;
            addedBudgetBytes += rawSource.length;

            rewritten = rewritePluginModuleSource(rawSource, modulePath);
            if (useRewriteCache) {
                if (
                    !(rewriteCache instanceof ByteBoundedLruMap) &&
                    rewriteCache.size >= MAX_PLUGIN_MODULE_GRAPH_FILES
                ) {
                    const oldestKey = rewriteCache.keys().next().value;
                    if (oldestKey !== undefined) {
                        rewriteCache.delete(oldestKey);
                    }
                }
                rewriteCache.set(cacheKey, rewritten);
            }
        }

        prefetchSiblings(rewritten.staticDeps);
        for (const depPath of rewritten.staticDeps) {
            await visitModule(depPath, null);
        }
        visiting.delete(modulePath);
        rewrittenByPath.set(modulePath, rewritten);
        orderedModules.push(rewritten);
    };

    try {
        await visitModule(
            normalizedEntryPath,
            typeof options.entrySource === "string" ? options.entrySource : null
        );
    } catch (error) {
        for (const addedPath of addedBudgetPaths) {
            budget.loadedPaths.delete(addedPath);
        }
        budget.loadedBytes = Math.max(0, budget.loadedBytes - addedBudgetBytes);
        throw error;
    }
    if (canUseGraphCache) {
        const frozenGraph = Object.freeze({
            entryPath: normalizedEntryPath,
            modules: Object.freeze(orderedModules),
        });
        if (
            !(graphCache instanceof ByteBoundedLruMap) &&
            graphCache.size >= MAX_CACHED_PLUGIN_GRAPHS
        ) {
            const oldestKey = graphCache.keys().next().value;
            if (oldestKey !== undefined) {
                graphCache.delete(oldestKey);
            }
        }
        graphCache.set(graphCacheKey, frozenGraph);
        return frozenGraph;
    }
    return { entryPath: normalizedEntryPath, modules: orderedModules };
}

/**
 * Validates and normalizes a contained plugin-root-relative ES module path (`.js` or `.mjs`).
 * @param {string} rawPath Candidate plugin-relative module path.
 * @returns {string}
 */
export function normalizeContainedModulePath(rawPath) {
    if (typeof rawPath !== "string") {
        throw new TransportError(
            "invalid_module_specifier",
            "Plugin module path must be a string.",
            "plugin-sandbox"
        );
    }
    const stripped = stripQueryAndHash(rawPath.trim());
    if (
        stripped.length === 0 ||
        stripped.length > MAX_MODULE_PATH_BYTES ||
        stripped.startsWith("/") ||
        stripped.endsWith("/") ||
        stripped.includes("\\") ||
        stripped.includes(":") ||
        stripped.includes("%") ||
        CONTROL_OR_BIDI_PATTERN.test(stripped)
    ) {
        throw new TransportError(
            "invalid_module_specifier",
            `Invalid contained plugin module path: ${rawPath}.`,
            "plugin-sandbox"
        );
    }
    const segments = stripped.split("/");
    if (EXCLUDED_TOP_DIRS.has(segments[0].toLowerCase())) {
        throw new TransportError(
            "invalid_module_specifier",
            `Plugin module path targets an excluded directory: ${rawPath}.`,
            "plugin-sandbox"
        );
    }
    for (const segment of segments) {
        if (segment.length === 0 || segment === "." || segment === ".." || segment.startsWith(".")) {
            throw new TransportError(
                "invalid_module_specifier",
                `Plugin module path contains a disallowed segment: ${rawPath}.`,
                "plugin-sandbox"
            );
        }
    }
    const lower = stripped.toLowerCase();
    if (!lower.endsWith(".js") && !lower.endsWith(".mjs")) {
        throw new TransportError(
            "invalid_module_specifier",
            `Plugin module path must end with .js or .mjs: ${rawPath}.`,
            "plugin-sandbox"
        );
    }
    return stripped;
}

/**
 * Resolves a relative ES module specifier (`./...` or `../...`) against `fromModulePath` while
 * strictly enforcing containment inside the plugin package root.
 * @param {string} fromModulePath Canonical package-relative path of the importing module.
 * @param {string} rawSpecifier Relative module specifier string.
 * @returns {string}
 */
export function resolveContainedPluginModulePath(fromModulePath, rawSpecifier) {
    const normalizedBase = normalizeContainedModulePath(fromModulePath);
    if (typeof rawSpecifier !== "string") {
        throw new TransportError(
            "invalid_module_specifier",
            "Module specifier must be a string.",
            "plugin-sandbox"
        );
    }
    const trimmed = stripQueryAndHash(rawSpecifier.trim());
    if (
        (!trimmed.startsWith("./") && !trimmed.startsWith("../")) ||
        trimmed.includes("\\") ||
        trimmed.includes(":") ||
        trimmed.includes("%") ||
        CONTROL_OR_BIDI_PATTERN.test(trimmed)
    ) {
        throw new TransportError(
            "invalid_module_specifier",
            `External plugins may only import relative package modules (rejected: ${rawSpecifier}).`,
            "plugin-sandbox"
        );
    }

    const resolvedSegments = normalizedBase.split("/");
    resolvedSegments.pop();
    for (const segment of trimmed.split("/")) {
        if (segment.length === 0 || segment === ".") {
            continue;
        }
        if (segment === "..") {
            if (resolvedSegments.length === 0) {
                throw new TransportError(
                    "invalid_module_specifier",
                    `Module specifier escapes plugin package root: ${rawSpecifier}.`,
                    "plugin-sandbox"
                );
            }
            resolvedSegments.pop();
            continue;
        }
        if (segment.startsWith(".")) {
            throw new TransportError(
                "invalid_module_specifier",
                `Module specifier targets a hidden segment: ${rawSpecifier}.`,
                "plugin-sandbox"
            );
        }
        resolvedSegments.push(segment);
    }
    return normalizeContainedModulePath(resolvedSegments.join("/"));
}

/**
 * Scans one ES module with a single-pass `O(N)` JS lexer, recording exact static `import` /
 * `export ... from` dependency replacement spans and rewriting dynamic `import(...)` calls to
 * `globalThis.__stratomiconDynamicImport(modulePath, ...)`.
 * @param {string} sourceText Raw UTF-8 ES module source code.
 * @param {string} modulePath Canonical package-relative path of this module.
 * @returns {RewrittenPluginModule}
 */
export function rewritePluginModuleSource(sourceText, modulePath) {
    const normalizedPath = normalizeContainedModulePath(modulePath);
    const source = String(sourceText ?? "");
    const tokens = tokenizeModuleForImports(source);
    /** @type {Array<{ end: number, replacement: string, start: number, staticPath: string | null }>} */
    const edits = [];
    /** @type {Set<string>} */
    const seenDeps = new Set();
    /** @type {Array<string>} */
    const staticDeps = [];
    const dynamicPrefix = `globalThis.__stratomiconDynamicImport(${JSON.stringify(normalizedPath)},`;

    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (token.kind !== "ident" || (token.value !== "import" && token.value !== "export")) {
            continue;
        }
        const prev = index > 0 ? tokens[index - 1] : null;
        if (prev && prev.kind === "punct" && prev.value === ".") {
            continue;
        }
        if (token.value === "import") {
            const next = tokens[index + 1] ?? null;
            if (!next) {
                continue;
            }
            if (next.kind === "punct" && next.value === ".") {
                continue;
            }
            if (next.kind === "punct" && next.value === "(") {
                if (!isMethodDefinitionOpenParen(tokens, index + 1)) {
                    edits.push({
                        end: next.end,
                        replacement: dynamicPrefix,
                        start: token.start,
                        staticPath: null,
                    });
                }
                continue;
            }
            const specToken = token.topLevel ? findStaticImportSpecifier(tokens, index) : null;
            if (specToken !== null) {
                const decodedSpec = decodeQuotedLiteral(source.slice(specToken.start, specToken.end));
                const resolved = resolveContainedPluginModulePath(normalizedPath, decodedSpec);
                if (!seenDeps.has(resolved)) {
                    seenDeps.add(resolved);
                    staticDeps.push(resolved);
                }
                edits.push({
                    end: specToken.end,
                    replacement: "",
                    start: specToken.start,
                    staticPath: resolved,
                });
            }
            continue;
        }

        const exportSpecToken = token.topLevel ? findStaticExportFromSpecifier(tokens, index) : null;
        if (exportSpecToken !== null) {
            const decodedSpec = decodeQuotedLiteral(
                source.slice(exportSpecToken.start, exportSpecToken.end)
            );
            const resolved = resolveContainedPluginModulePath(normalizedPath, decodedSpec);
            if (!seenDeps.has(resolved)) {
                seenDeps.add(resolved);
                staticDeps.push(resolved);
            }
            edits.push({
                end: exportSpecToken.end,
                replacement: "",
                start: exportSpecToken.start,
                staticPath: resolved,
            });
        }
    }

    if (edits.length === 0) {
        return Object.freeze({
            path: normalizedPath,
            source,
            staticDeps: Object.freeze(staticDeps),
            staticReplacements: Object.freeze([]),
        });
    }

    edits.sort((left, right) => left.start - right.start);
    /** @type {Array<string>} */
    const chunks = [];
    /** @type {Array<readonly [number, number, string]>} */
    const staticReplacements = [];
    let sourceCursor = 0;
    let outputOffset = 0;

    for (const edit of edits) {
        if (edit.start < sourceCursor) {
            continue;
        }
        const unchanged = source.slice(sourceCursor, edit.start);
        chunks.push(unchanged);
        outputOffset += unchanged.length;
        if (edit.staticPath !== null) {
            const originalLiteral = source.slice(edit.start, edit.end);
            chunks.push(originalLiteral);
            staticReplacements.push(
                Object.freeze([
                    outputOffset,
                    outputOffset + originalLiteral.length,
                    edit.staticPath,
                ])
            );
            outputOffset += originalLiteral.length;
        } else {
            chunks.push(edit.replacement);
            outputOffset += edit.replacement.length;
        }
        sourceCursor = edit.end;
    }
    chunks.push(source.slice(sourceCursor));

    return Object.freeze({
        path: normalizedPath,
        source: chunks.join(""),
        staticDeps: Object.freeze(staticDeps),
        staticReplacements: Object.freeze(staticReplacements),
    });
}

/**
 * Decodes a JS single- or double-quoted string literal token (including `\xXX`, `\uXXXX`, and
 * `\u{...}` escapes) for accurate module specifier validation and resolution.
 * @param {string} rawLiteral Quoted string slice including quotes.
 * @returns {string}
 */
function decodeQuotedLiteral(rawLiteral) {
    const inner = rawLiteral.slice(1, -1);
    if (!inner.includes("\\")) {
        return inner;
    }
    let output = "";
    for (let index = 0; index < inner.length; index += 1) {
        const ch = inner[index];
        if (ch !== "\\" || index + 1 >= inner.length) {
            output += ch;
            continue;
        }
        index += 1;
        const escaped = inner[index];
        if (escaped === "\n") {
            continue;
        }
        if (escaped === "\r") {
            if (inner[index + 1] === "\n") {
                index += 1;
            }
            continue;
        }
        if (escaped === "0") {
            output += "\0";
        } else if (escaped === "b") {
            output += "\b";
        } else if (escaped === "f") {
            output += "\f";
        } else if (escaped === "n") {
            output += "\n";
        } else if (escaped === "r") {
            output += "\r";
        } else if (escaped === "t") {
            output += "\t";
        } else if (escaped === "v") {
            output += "\v";
        } else if (escaped === "x" && index + 2 < inner.length) {
            const hex = inner.slice(index + 1, index + 3);
            const parsed = Number.parseInt(hex, 16);
            if (/^[0-9a-fA-F]{2}$/.test(hex) && Number.isFinite(parsed)) {
                output += String.fromCharCode(parsed);
                index += 2;
            } else {
                output += escaped;
            }
        } else if (escaped === "u") {
            if (inner[index + 1] === "{") {
                const closeBrace = inner.indexOf("}", index + 2);
                const hex = closeBrace > index + 2 ? inner.slice(index + 2, closeBrace) : "";
                const parsed = Number.parseInt(hex, 16);
                if (
                    closeBrace > index + 2 &&
                    /^[0-9a-fA-F]{1,6}$/.test(hex) &&
                    parsed >= 0 &&
                    parsed <= 0x10ffff
                ) {
                    output += String.fromCodePoint(parsed);
                    index = closeBrace;
                } else {
                    output += escaped;
                }
            } else if (index + 4 < inner.length) {
                const hex = inner.slice(index + 1, index + 5);
                const parsed = Number.parseInt(hex, 16);
                if (/^[0-9a-fA-F]{4}$/.test(hex) && Number.isFinite(parsed)) {
                    output += String.fromCharCode(parsed);
                    index += 4;
                } else {
                    output += escaped;
                }
            } else {
                output += escaped;
            }
        } else {
            output += escaped;
        }
    }
    return output;
}

/**
 * Locates the string literal token following `from` on `export * from "..."` or
 * `export { ... } from "..."`, returning `null` for local declarations without `from`.
 * @param {Array<{ end: number, kind: string, start: number, value: string }>} tokens Token stream.
 * @param {number} exportIndex Index of the `export` keyword token.
 * @returns {{ end: number, kind: string, start: number, value: string } | null}
 */
function findStaticExportFromSpecifier(tokens, exportIndex) {
    const next = tokens[exportIndex + 1] ?? null;
    if (!next) {
        return null;
    }
    if (next.kind === "punct" && next.value === "*") {
        let cursor = exportIndex + 2;
        if (tokens[cursor]?.kind === "ident" && tokens[cursor].value === "as") {
            cursor += 2;
        }
        if (tokens[cursor]?.kind === "ident" && tokens[cursor].value === "from") {
            const literal = tokens[cursor + 1] ?? null;
            return literal?.kind === "string" ? literal : null;
        }
        return null;
    }
    if (next.kind !== "punct" || next.value !== "{") {
        return null;
    }
    let depth = 0;
    for (let cursor = exportIndex + 1; cursor < tokens.length; cursor += 1) {
        const current = tokens[cursor];
        if (current.kind === "punct" && current.value === "{") {
            depth += 1;
            continue;
        }
        if (current.kind === "punct" && current.value === "}") {
            depth -= 1;
            if (depth === 0) {
                const maybeFrom = tokens[cursor + 1] ?? null;
                const literal = tokens[cursor + 2] ?? null;
                if (
                    maybeFrom?.kind === "ident" &&
                    maybeFrom.value === "from" &&
                    literal?.kind === "string"
                ) {
                    return literal;
                }
                return null;
            }
        }
    }
    return null;
}

/**
 * Locates the module specifier string token for a static `import` declaration (side-effect,
 * default, namespace, or named bindings).
 * @param {Array<{ end: number, kind: string, start: number, value: string }>} tokens Token stream.
 * @param {number} importIndex Index of the `import` keyword token.
 * @returns {{ end: number, kind: string, start: number, value: string } | null}
 */
function findStaticImportSpecifier(tokens, importIndex) {
    const next = tokens[importIndex + 1] ?? null;
    if (!next) {
        return null;
    }
    if (next.kind === "string") {
        return next;
    }
    const validLead =
        (next.kind === "punct" && (next.value === "*" || next.value === "{")) ||
        next.kind === "ident";
    if (!validLead) {
        return null;
    }
    if (next.kind === "ident") {
        const afterDefault = tokens[importIndex + 2] ?? null;
        const validAfterDefault =
            (afterDefault?.kind === "ident" && afterDefault.value === "from") ||
            (afterDefault?.kind === "punct" && afterDefault.value === ",");
        if (!validAfterDefault) {
            return null;
        }
    }
    let braceDepth = 0;
    for (let cursor = importIndex + 1; cursor < tokens.length; cursor += 1) {
        const current = tokens[cursor];
        if (current.kind === "punct") {
            if (current.value === "{") {
                braceDepth += 1;
            } else if (current.value === "}") {
                braceDepth -= 1;
                if (braceDepth < 0) {
                    return null;
                }
            } else if (braceDepth === 0 && current.value === ";") {
                return null;
            }
            continue;
        }
        if (braceDepth === 0 && current.kind === "ident" && current.value === "from") {
            const literal = tokens[cursor + 1] ?? null;
            return literal?.kind === "string" ? literal : null;
        }
    }
    return null;
}

/**
 * Returns true when `ch` can start a JavaScript identifier.
 * @param {number} code UTF-16 code unit.
 * @returns {boolean}
 */
function isIdentifierStart(code) {
    return (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 36 ||
        code === 95 ||
        code >= 128
    );
}

/**
 * Returns true when `ch` can continue a JavaScript identifier.
 * @param {number} code UTF-16 code unit.
 * @returns {boolean}
 */
function isIdentifierPart(code) {
    return isIdentifierStart(code) || (code >= 48 && code <= 57);
}

/**
 * Returns true when `openParenIndex` belongs to a class/object method declaration `import(...) {`.
 * @param {Array<{ end: number, kind: string, start: number, value: string }>} tokens Token stream.
 * @param {number} openParenIndex Index of `(` immediately after `import`.
 * @returns {boolean}
 */
function isMethodDefinitionOpenParen(tokens, openParenIndex) {
    let depth = 0;
    for (let cursor = openParenIndex; cursor < tokens.length; cursor += 1) {
        const current = tokens[cursor];
        if (current.kind === "punct") {
            if (current.value === "(") {
                depth += 1;
            } else if (current.value === ")") {
                depth -= 1;
                if (depth === 0) {
                    const afterParen = tokens[cursor + 1] ?? null;
                    return Boolean(afterParen && afterParen.kind === "punct" && afterParen.value === "{");
                }
            }
        }
    }
    return false;
}

/**
 * Returns true when a `/` character at the current position begins a RegExp literal instead of division.
 * @param {{ kind: string, value: string } | null} prevToken Previous significant token.
 * @returns {boolean}
 */
function previousTokenAllowsRegex(prevToken) {
    if (!prevToken) {
        return true;
    }
    if (prevToken.kind === "stmt_close_paren") {
        return true;
    }
    if (prevToken.kind === "ident") {
        return REGEX_PRECEDING_KEYWORDS.has(prevToken.value);
    }
    if (prevToken.kind === "punct") {
        return REGEX_PRECEDING_PUNCTUATION.has(prevToken.value);
    }
    return false;
}

/**
 * Advances past a JS RegExp literal starting at `startIndex` (`/`), honoring `[...]` classes and escapes.
 * @param {string} source Source text.
 * @param {number} startIndex Index of opening `/`.
 * @returns {number}
 */
function scanRegexLiteralEnd(source, startIndex) {
    let cursor = startIndex + 1;
    let inCharClass = false;
    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === "\\") {
            cursor += 2;
            continue;
        }
        if (ch === "[") {
            inCharClass = true;
            cursor += 1;
            continue;
        }
        if (ch === "]") {
            inCharClass = false;
            cursor += 1;
            continue;
        }
        if (ch === "/" && !inCharClass) {
            cursor += 1;
            while (cursor < source.length && isIdentifierPart(source.charCodeAt(cursor))) {
                cursor += 1;
            }
            return cursor;
        }
        if (ch === "\n" || ch === "\r") {
            return cursor;
        }
        cursor += 1;
    }
    return source.length;
}

/**
 * Advances past a quoted string literal (`'` or `"`) starting at `startIndex`.
 * @param {string} source Source text.
 * @param {number} startIndex Index of opening quote.
 * @returns {number}
 */
function scanStringLiteralEnd(source, startIndex) {
    const quote = source[startIndex];
    let cursor = startIndex + 1;
    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === "\\") {
            cursor += 2;
            continue;
        }
        if (ch === quote) {
            return cursor + 1;
        }
        cursor += 1;
    }
    return source.length;
}

/**
 * Advances inside a template literal body starting at `startIndex` until closing backtick or `${`.
 * @param {string} source Source text.
 * @param {number} startIndex Index right after opening `` ` `` or interpolation `}`.
 * @returns {{ end: number, enteredInterpolation: boolean }}
 */
function scanTemplateChunk(source, startIndex) {
    let cursor = startIndex;
    while (cursor < source.length) {
        const ch = source[cursor];
        if (ch === "\\") {
            cursor += 2;
            continue;
        }
        if (ch === "`") {
            return { end: cursor + 1, enteredInterpolation: false };
        }
        if (ch === "$" && source[cursor + 1] === "{") {
            return { end: cursor + 2, enteredInterpolation: true };
        }
        cursor += 1;
    }
    return { end: source.length, enteredInterpolation: false };
}

/**
 * Strips any `?query` or `#hash` suffix from a candidate relative module path.
 * @param {string} rawPath Raw path or specifier.
 * @returns {string}
 */
function stripQueryAndHash(rawPath) {
    const queryIndex = rawPath.indexOf("?");
    const hashIndex = rawPath.indexOf("#");
    let cutIndex = rawPath.length;
    if (queryIndex >= 0 && queryIndex < cutIndex) {
        cutIndex = queryIndex;
    }
    if (hashIndex >= 0 && hashIndex < cutIndex) {
        cutIndex = hashIndex;
    }
    return rawPath.slice(0, cutIndex);
}

/**
 * Single-pass `O(N)` JS lexer producing the minimal token stream required to identify static
 * `import`/`export ... from` specifiers and dynamic `import(...)` calls safely outside comments,
 * strings, template literals, and regular expressions.
 * @param {string} source Raw ES module source text.
 * @returns {Array<{ end: number, kind: string, start: number, topLevel: boolean, value: string }>}
 */
function tokenizeModuleForImports(source) {
    /** @type {Array<{ end: number, kind: string, start: number, topLevel: boolean, value: string }>} */
    const tokens = [];
    /** @type {Array<number>} */
    const templateBraceStack = [];
    /** @type {Array<boolean>} */
    const parenStmtStack = [];
    let braceDepth = 0;
    let parenDepth = 0;
    let cursor = 0;

    while (cursor < source.length) {
        const code = source.charCodeAt(cursor);
        if (code <= 32 || code === 0xfeff) {
            cursor += 1;
            continue;
        }
        const ch = source[cursor];
        const topLevel = braceDepth === 0 && parenDepth === 0;

        // Comments and regex literals
        if (ch === "/") {
            const nextChar = source[cursor + 1];
            if (nextChar === "/") {
                const newline = source.indexOf("\n", cursor + 2);
                cursor = newline >= 0 ? newline + 1 : source.length;
                continue;
            }
            if (nextChar === "*") {
                const close = source.indexOf("*/", cursor + 2);
                cursor = close >= 0 ? close + 2 : source.length;
                continue;
            }
            const prevToken = tokens.length > 0 ? tokens[tokens.length - 1] : null;
            if (previousTokenAllowsRegex(prevToken)) {
                const regexEnd = scanRegexLiteralEnd(source, cursor);
                tokens.push({ end: regexEnd, kind: "regex", start: cursor, topLevel, value: "" });
                cursor = regexEnd;
                continue;
            }
            tokens.push({ end: cursor + 1, kind: "punct", start: cursor, topLevel, value: "/" });
            cursor += 1;
            continue;
        }

        // Quoted string literals (decoded lazily only when matched as a static specifier)
        if (ch === "'" || ch === '"') {
            const end = scanStringLiteralEnd(source, cursor);
            tokens.push({
                end,
                kind: "string",
                start: cursor,
                topLevel,
                value: "",
            });
            cursor = end;
            continue;
        }

        // Template literals (including nested `${ ... }`)
        if (ch === "`") {
            const start = cursor;
            const result = scanTemplateChunk(source, cursor + 1);
            if (result.enteredInterpolation) {
                templateBraceStack.push(braceDepth);
                braceDepth += 1;
                tokens.push({ end: result.end, kind: "punct", start, topLevel: false, value: "{" });
            } else {
                tokens.push({ end: result.end, kind: "template", start, topLevel, value: "" });
            }
            cursor = result.end;
            continue;
        }

        // Identifiers and keywords
        if (isIdentifierStart(code)) {
            const start = cursor;
            cursor += 1;
            while (cursor < source.length && isIdentifierPart(source.charCodeAt(cursor))) {
                cursor += 1;
            }
            tokens.push({
                end: cursor,
                kind: "ident",
                start,
                topLevel,
                value: source.slice(start, cursor),
            });
            continue;
        }

        // Numbers
        if (code >= 48 && code <= 57) {
            const start = cursor;
            cursor += 1;
            while (
                cursor < source.length &&
                (isIdentifierPart(source.charCodeAt(cursor)) || source[cursor] === ".")
            ) {
                cursor += 1;
            }
            tokens.push({ end: cursor, kind: "number", start, topLevel, value: "" });
            continue;
        }

        // Parentheses with statement-head tracking for `if/while/for/with (...) /regex/`
        if (ch === "(") {
            const prevToken = tokens.length > 0 ? tokens[tokens.length - 1] : null;
            parenStmtStack.push(
                Boolean(prevToken && prevToken.kind === "ident" && STMT_PAREN_KEYWORDS.has(prevToken.value))
            );
            parenDepth += 1;
            tokens.push({ end: cursor + 1, kind: "punct", start: cursor, topLevel, value: "(" });
            cursor += 1;
            continue;
        }
        if (ch === ")") {
            const closesStmtCondition = parenStmtStack.length > 0 ? Boolean(parenStmtStack.pop()) : false;
            parenDepth = Math.max(0, parenDepth - 1);
            tokens.push({
                end: cursor + 1,
                kind: closesStmtCondition ? "stmt_close_paren" : "punct",
                start: cursor,
                topLevel: braceDepth === 0 && parenDepth === 0,
                value: ")",
            });
            cursor += 1;
            continue;
        }

        // Braces with template interpolation tracking
        if (ch === "{") {
            braceDepth += 1;
            tokens.push({ end: cursor + 1, kind: "punct", start: cursor, topLevel, value: "{" });
            cursor += 1;
            continue;
        }
        if (ch === "}") {
            braceDepth = Math.max(0, braceDepth - 1);
            if (
                templateBraceStack.length > 0 &&
                templateBraceStack[templateBraceStack.length - 1] === braceDepth
            ) {
                templateBraceStack.pop();
                const start = cursor;
                const result = scanTemplateChunk(source, cursor + 1);
                if (result.enteredInterpolation) {
                    templateBraceStack.push(braceDepth);
                    braceDepth += 1;
                    tokens.push({
                        end: result.end,
                        kind: "punct",
                        start,
                        topLevel: false,
                        value: "{",
                    });
                } else {
                    tokens.push({
                        end: result.end,
                        kind: "template",
                        start,
                        topLevel: braceDepth === 0 && parenDepth === 0,
                        value: "",
                    });
                }
                cursor = result.end;
                continue;
            }
            tokens.push({
                end: cursor + 1,
                kind: "punct",
                start: cursor,
                topLevel: braceDepth === 0 && parenDepth === 0,
                value: "}",
            });
            cursor += 1;
            continue;
        }

        // Multi-char ++ / -- matter for regex-vs-division precedence
        if ((ch === "+" && source[cursor + 1] === "+") || (ch === "-" && source[cursor + 1] === "-")) {
            tokens.push({
                end: cursor + 2,
                kind: "punct",
                start: cursor,
                topLevel,
                value: source.slice(cursor, cursor + 2),
            });
            cursor += 2;
            continue;
        }

        tokens.push({ end: cursor + 1, kind: "punct", start: cursor, topLevel, value: ch });
        cursor += 1;
    }

    return tokens;
}
