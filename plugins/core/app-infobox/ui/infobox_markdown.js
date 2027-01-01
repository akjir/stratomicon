// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure Markdown summary serializer for resting `app-infobox::infobox` Copy actions.
 */

import { formatAutoLabel } from "./infobox_model.js";

/**
 * @typedef {import("./infobox_model.js").InfoboxModel} InfoboxModel
 */

/**
 * Serializes `model` into a readable Markdown summary (header, sections, bulleted label/value
 * rows, and embedded slot markers).
 * @param {InfoboxModel} model Parsed infobox model.
 * @param {{ formatInline?: ((raw: string) => string) | null }} [options] Optional inline resolver.
 * @returns {string}
 */
export function serializeInfoboxMarkdown(model, options = {}) {
    const formatText =
        typeof options.formatInline === "function"
            ? (raw) => String(options.formatInline(raw) ?? raw)
            : (raw) => String(raw ?? "");
    /** @type {Array<string>} */
    const lines = [];

    const title = model.header.title.trim();
    const badge = model.header.badge.trim();
    const subtitle = model.header.subtitle.trim();
    if (title.length > 0 || badge.length > 0) {
        const headingText = title.length > 0 ? formatText(title) : "Infobox";
        lines.push(badge.length > 0 ? `### ${headingText} (${badge})` : `### ${headingText}`);
    }
    if (subtitle.length > 0) {
        lines.push(`*${formatText(subtitle)}*`);
    }

    for (const item of model.items) {
        if (item.kind === "section") {
            if (lines.length > 0) {
                lines.push("");
            }
            lines.push(`#### ${formatText(item.title)}`);
        } else if (item.kind === "row") {
            const label = item.label.trim() || formatAutoLabel(item.key);
            const renderedValues = item.values
                .map((value) => formatText(value).trim())
                .filter((value) => value.length > 0);
            const valueText = renderedValues.length > 0 ? renderedValues.join(", ") : "-";
            lines.push(`- **${label}:** ${valueText}`);
        } else if (item.kind === "slot") {
            const directives = item.embeddedBlocks.map((child) => child.directive);
            if (directives.length > 0) {
                const caption = item.caption.trim();
                const suffix = caption.length > 0 ? ` - ${formatText(caption)}` : "";
                lines.push(`- *Embedded (${directives.join(", ")})${suffix}*`);
            }
        }
    }

    return lines.join("\n").trim();
}
