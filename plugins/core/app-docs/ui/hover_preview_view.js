// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

/**
 * Pure safe-DOM floating preview card and read-only `.nom` block renderers backing
 * `hover_preview.js` (`[[entityId]]` and `[[entityId:blockId]]` hover previews in `app-docs`).
 */

import { renderInlineFragment } from "./inline.js";

/**
 * @typedef {import("./hover_preview_model.js").HoverPreviewBlockItem} HoverPreviewBlockItem
 * @typedef {import("./hover_preview_model.js").HoverPreviewKeyValue} HoverPreviewKeyValue
 * @typedef {import("./hover_preview_model.js").HoverPreviewListItem} HoverPreviewListItem
 * @typedef {import("./hover_preview_model.js").HoverPreviewModel} HoverPreviewModel
 */

/**
 * Renders a safe-DOM `DocumentFragment` representing one read-only floating preview card.
 * @param {Document} documentObject DOM document factory.
 * @param {HoverPreviewModel} model Extracted preview model.
 * @param {{
 *   createIcon?: ShellPluginApi["createIcon"] | null,
 *   entityLookup?: Map<string, EntitySummary> | null,
 *   globalObject?: StratomiconGlobalObject | null,
 *   onNavigate: (targetId: string, blockId: string | null, inNewWindow?: boolean) => void,
 *   onOpenExternalLink?: NomHandlerViewContext["onOpenExternalLink"] | null,
 *   onOpenVaultFile?: ((relativePath: string, inNewWindow?: boolean) => void) | null,
 *   onRegisterDisposer?: ((disposer: () => void) => void) | null,
 *   signal?: AbortSignal | null,
 *   thumbnails?: Readonly<PluginThumbnailsApi> | null,
 * }} options Rendering callbacks and icon factory.
 * @returns {DocumentFragment}
 */
export function renderHoverPreviewCard(documentObject, model, options) {
    const fragment = documentObject.createDocumentFragment();
    const entityLookup = options.entityLookup ?? new Map();
    const inlineOptions = {
        globalObject: options.globalObject ?? null,
        onOpenExternalLink: options.onOpenExternalLink ?? null,
    };
    const handleInlineNavigate = (targetId, blockId) => {
        options.onNavigate(targetId, blockId, false);
    };

    fragment.appendChild(buildCardHeader(documentObject, model, options));

    if (model.tags.length > 0 || model.aliases.length > 0) {
        fragment.appendChild(buildCardMetadata(documentObject, model));
    }

    if (model.status === "block" && model.targetBlockLabel !== null) {
        fragment.appendChild(buildTargetBlockBanner(documentObject, model));
    }

    const body = documentObject.createElement("div");
    body.className = "hover-preview-body";

    if (model.status === "broken") {
        body.appendChild(
            buildPreviewNotice(
                documentObject,
                model.errorMessage ?? "Target document was not found in this vault.",
                "danger"
            )
        );
    } else if (model.status === "loading") {
        const loading = documentObject.createElement("div");
        loading.className = "hover-preview-loading muted-note";
        loading.textContent = "Loading preview...";
        body.appendChild(loading);
    } else if (model.status === "error") {
        body.appendChild(
            buildPreviewNotice(
                documentObject,
                model.errorMessage ?? "Could not load preview.",
                "danger"
            )
        );
    } else if (model.status === "missing_block") {
        body.appendChild(
            buildPreviewNotice(
                documentObject,
                `Block :${model.missingBlockPath} was not found in this document.`,
                "warn"
            )
        );
    } else {
        appendPreviewBodyContent(
            documentObject,
            body,
            model,
            entityLookup,
            handleInlineNavigate,
            inlineOptions,
            {
                onRegisterDisposer: options.onRegisterDisposer ?? null,
                signal: options.signal ?? null,
                thumbnails: options.thumbnails ?? null,
            }
        );
    }

    fragment.appendChild(body);
    return fragment;
}

/**
 * Appends properties, custom entity fields, description, and block excerpts into `body`.
 * @param {Document} documentObject DOM document factory.
 * @param {HTMLElement} body Scrollable preview body container.
 * @param {HoverPreviewModel} model Preview model (`entity` or `block`).
 * @param {Map<string, EntitySummary>} entityLookup Entity lookup map.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Link click callback.
 * @param {{ globalObject: StratomiconGlobalObject | null, onOpenExternalLink: NomHandlerViewContext["onOpenExternalLink"] | null }} inlineOptions Inline render options.
 */
function appendPreviewBodyContent(
    documentObject,
    body,
    model,
    entityLookup,
    onNavigateLink,
    inlineOptions,
    mediaOptions = {}
) {
    let renderedAnything = false;

    if (model.status === "entity" && model.description !== null) {
        const descriptionNode = documentObject.createElement("p");
        descriptionNode.className = "hover-preview-description";
        descriptionNode.textContent = model.description;
        body.appendChild(descriptionNode);
        renderedAnything = true;
    }

    if (model.status === "entity" && model.directFields.length > 0) {
        body.appendChild(
            buildPropertiesGrid(
                documentObject,
                model.directFields,
                model.directFieldsOverflow,
                entityLookup,
                onNavigateLink,
                inlineOptions
            )
        );
        renderedAnything = true;
    }

    if (model.properties.length > 0) {
        body.appendChild(
            buildPropertiesGrid(
                documentObject,
                model.properties,
                model.propertiesOverflow,
                entityLookup,
                onNavigateLink,
                inlineOptions
            )
        );
        renderedAnything = true;
    }

    if (model.blocks.length > 0) {
        const blocksHost = documentObject.createElement("div");
        blocksHost.className = "hover-preview-blocks";
        for (const blockItem of model.blocks) {
            blocksHost.appendChild(
                buildPreviewBlockNode(
                    documentObject,
                    blockItem,
                    entityLookup,
                    onNavigateLink,
                    inlineOptions,
                    mediaOptions
                )
            );
        }
        body.appendChild(blocksHost);
        renderedAnything = true;
    }

    if (model.hasMoreBlocks) {
        const moreNote = documentObject.createElement("div");
        moreNote.className = "hover-preview-more muted-note";
        moreNote.textContent = "More blocks in document...";
        body.appendChild(moreNote);
    }

    if (!renderedAnything) {
        const empty = documentObject.createElement("div");
        empty.className = "hover-preview-empty muted-note";
        empty.textContent = "No content blocks yet.";
        body.appendChild(empty);
    }
}

/**
 * Builds the sticky preview card header with title, directive badge, open actions, and vault path.
 * @param {Document} documentObject DOM document factory.
 * @param {HoverPreviewModel} model Preview model.
 * @param {{ createIcon?: ShellPluginApi["createIcon"] | null, onNavigate: (targetId: string, blockId: string | null, inNewWindow?: boolean) => void, onOpenVaultFile?: ((relativePath: string, inNewWindow?: boolean) => void) | null }} options Header options.
 * @returns {HTMLDivElement}
 */
function buildCardHeader(documentObject, model, options) {
    const header = documentObject.createElement("div");
    header.className =
        model.status === "broken"
            ? "hover-preview-header hover-preview-header-broken"
            : "hover-preview-header";

    const topRow = documentObject.createElement("div");
    topRow.className = "hover-preview-title-row";

    const titleGroup = documentObject.createElement("div");
    titleGroup.className = "hover-preview-title-group";

    if (typeof options.createIcon === "function") {
        const iconName =
            model.status === "media_file"
                ? "image"
                : model.directive === "template"
                  ? "template"
                  : "documents";
        const iconNode = options.createIcon(iconName, "ui-icon-xs hover-preview-icon");
        if (iconNode) {
            titleGroup.appendChild(iconNode);
        }
    }

    const triggerOpen = (inNewWindow) => {
        if (model.status === "media_file") {
            options.onOpenVaultFile?.(model.relativePath, inNewWindow);
            return;
        }
        options.onNavigate(model.entityId, model.blockPath, inNewWindow);
    };

    if (model.status === "broken") {
        const titleSpan = documentObject.createElement("span");
        titleSpan.className = "hover-preview-title hover-preview-title-broken";
        titleSpan.textContent = model.blockPath
            ? `${model.entityId}:${model.blockPath}`
            : model.title;
        titleGroup.appendChild(titleSpan);
    } else {
        const titleButton = documentObject.createElement("button");
        titleButton.type = "button";
        titleButton.className = "hover-preview-title-btn";
        titleButton.dataset.hoverPreviewAction = "open";
        titleButton.textContent = model.title;
        titleButton.title = model.status === "media_file" ? "Open file" : "Open document";
        titleButton.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            const openInNewWindow = Boolean(event.ctrlKey || event.metaKey);
            triggerOpen(openInNewWindow);
        });
        titleButton.addEventListener("auxclick", (event) => {
            if (event.button !== 1) {
                return;
            }
            event.preventDefault();
            event.stopPropagation();
            triggerOpen(true);
        });
        titleGroup.appendChild(titleButton);
    }

    if (model.directiveBadge !== null) {
        const badge = documentObject.createElement("span");
        badge.className =
            model.directive === "template"
                ? "entity-directive-badge entity-directive-badge-template"
                : "entity-directive-badge";
        badge.textContent = model.directiveBadge;
        titleGroup.appendChild(badge);
    }

    topRow.appendChild(titleGroup);

    if (model.status !== "broken") {
        const actions = documentObject.createElement("div");
        actions.className = "hover-preview-actions";

        const openButton = buildHeaderActionButton(documentObject, {
            action: "open",
            ariaLabel: model.status === "media_file" ? "Open file" : "Open document",
            createIcon: options.createIcon ?? null,
            fallbackText: "Open",
            iconName: "arrow-right",
            onClick: () => triggerOpen(false),
            title: "Open",
        });
        const newWindowButton = buildHeaderActionButton(documentObject, {
            action: "open-new-window",
            ariaLabel: "Open in new window",
            createIcon: options.createIcon ?? null,
            fallbackText: "Split",
            iconName: "split-column",
            onClick: () => triggerOpen(true),
            title: "Open in new window",
        });
        actions.append(openButton, newWindowButton);
        topRow.appendChild(actions);
    }

    header.appendChild(topRow);

    if (model.relativePath.length > 0) {
        const pathNode = documentObject.createElement("div");
        pathNode.className = "hover-preview-path";
        pathNode.textContent = model.relativePath;
        header.appendChild(pathNode);
    }

    return header;
}

/**
 * Builds the tags and aliases metadata strip below the preview header.
 * @param {Document} documentObject DOM document factory.
 * @param {HoverPreviewModel} model Preview model.
 * @returns {HTMLDivElement}
 */
function buildCardMetadata(documentObject, model) {
    const meta = documentObject.createElement("div");
    meta.className = "hover-preview-meta";

    if (model.tags.length > 0) {
        const tagsRow = documentObject.createElement("div");
        tagsRow.className = "hover-preview-tags";
        for (const tag of model.tags) {
            const chip = documentObject.createElement("span");
            chip.className = "tag-chip tag-chip-readonly hover-preview-chip";
            chip.textContent = `#${tag}`;
            tagsRow.appendChild(chip);
        }
        if (model.tagsOverflow > 0) {
            const more = documentObject.createElement("span");
            more.className = "tag-chip tag-chip-readonly hover-preview-chip hover-preview-chip-more";
            more.textContent = `+${model.tagsOverflow}`;
            tagsRow.appendChild(more);
        }
        meta.appendChild(tagsRow);
    }

    if (model.aliases.length > 0) {
        const aliasesRow = documentObject.createElement("div");
        aliasesRow.className = "hover-preview-aliases";
        const label = documentObject.createElement("span");
        label.className = "doc-aliases-label";
        label.textContent = "Aliases";
        aliasesRow.appendChild(label);

        for (const alias of model.aliases) {
            const chip = documentObject.createElement("span");
            chip.className = "alias-chip hover-preview-chip";
            chip.textContent = alias;
            aliasesRow.appendChild(chip);
        }
        if (model.aliasesOverflow > 0) {
            const more = documentObject.createElement("span");
            more.className = "alias-chip hover-preview-chip hover-preview-chip-more";
            more.textContent = `+${model.aliasesOverflow}`;
            aliasesRow.appendChild(more);
        }
        meta.appendChild(aliasesRow);
    }

    return meta;
}

/**
 * Builds one compact icon action button for the preview card header.
 * @param {Document} documentObject DOM document factory.
 * @param {{ action: string, ariaLabel: string, createIcon: ShellPluginApi["createIcon"] | null, fallbackText: string, iconName: string, onClick: () => void, title: string }} spec Button spec.
 * @returns {HTMLButtonElement}
 */
function buildHeaderActionButton(documentObject, spec) {
    const button = documentObject.createElement("button");
    button.type = "button";
    button.className = "icon-btn hover-preview-action-btn";
    button.dataset.hoverPreviewAction = spec.action;
    button.setAttribute("aria-label", spec.ariaLabel);
    button.title = spec.title;
    const iconNode =
        typeof spec.createIcon === "function"
            ? spec.createIcon(spec.iconName, "ui-icon-xs")
            : null;
    if (iconNode) {
        button.appendChild(iconNode);
    } else {
        button.textContent = spec.fallbackText;
    }
    button.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        spec.onClick();
    });
    return button;
}

/**
 * Builds a bounded lazy-loaded thumbnail media preview for an entity-blind media block (`src`)
 * or vault media file row, registering thumbnail handle cleanup via `mediaOptions.onRegisterDisposer`.
 * @param {Document} documentObject DOM document factory.
 * @param {HoverPreviewBlockItem} blockItem Media preview descriptor.
 * @param {{ onRegisterDisposer?: ((disposer: () => void) => void) | null, signal?: AbortSignal | null, thumbnails?: Readonly<PluginThumbnailsApi> | null }} mediaOptions Thumbnail binding options.
 * @returns {HTMLElement}
 */
function buildMediaPreviewNode(documentObject, blockItem, mediaOptions) {
    const src = typeof blockItem.src === "string" ? blockItem.src : "";
    const mediaKind = blockItem.mediaKind === "video" ? "video" : "image";
    const fileName = src.split("/").pop() || src;

    const figure = documentObject.createElement("figure");
    figure.className = blockItem.isSectionFollow
        ? "hover-preview-media hover-preview-section-follow"
        : "hover-preview-media";
    figure.dataset.mediaKind = mediaKind;
    figure.dataset.mediaSrc = src;

    const frame = documentObject.createElement("div");
    frame.className = "hover-preview-media-frame hover-preview-media-loading";

    const img = /** @type {HTMLImageElement} */ (documentObject.createElement("img"));
    img.className = "hover-preview-media-thumb";
    img.alt = blockItem.caption || fileName;
    img.setAttribute("loading", "lazy");

    const fallback = documentObject.createElement("div");
    fallback.className = "hover-preview-media-fallback-label muted-note";
    fallback.textContent = fileName;
    fallback.hidden = true;

    const showFallback = () => {
        frame.classList.remove("hover-preview-media-loading");
        frame.classList.add("hover-preview-media-fallback");
        img.hidden = true;
        fallback.hidden = false;
    };

    frame.append(img, fallback);

    if (mediaKind === "video") {
        const videoPill = documentObject.createElement("span");
        videoPill.className = "hover-preview-video-pill";
        videoPill.setAttribute("data-hover-preview-video-pill", "true");
        videoPill.setAttribute("aria-label", "Video");
        videoPill.textContent = "\u25B6 Video";
        frame.appendChild(videoPill);
    }

    const thumbnails = mediaOptions?.thumbnails ?? null;
    if (src.length > 0 && typeof thumbnails?.bindImage === "function") {
        const binding = thumbnails.bindImage(img, {
            lazy: true,
            onError: showFallback,
            onLoaded: () => {
                frame.classList.remove("hover-preview-media-loading");
                frame.classList.remove("hover-preview-media-fallback");
                img.hidden = false;
                fallback.hidden = true;
            },
            onUnsupported: showFallback,
            signal: mediaOptions.signal ?? null,
            size: "md",
            target: { kind: "vault", relativePath: src },
        });
        if (typeof binding?.dispose === "function") {
            mediaOptions.onRegisterDisposer?.(() => binding.dispose());
        }
    } else if (src.length > 0 && typeof thumbnails?.request === "function") {
        let disposed = false;
        /** @type {(() => void) | null} */
        let releaseHandle = null;
        mediaOptions.onRegisterDisposer?.(() => {
            disposed = true;
            if (releaseHandle !== null) {
                const fn = releaseHandle;
                releaseHandle = null;
                fn();
            }
        });
        void thumbnails
            .request({
                signal: mediaOptions.signal ?? null,
                size: "md",
                target: { kind: "vault", relativePath: src },
            })
            .then((result) => {
                if (disposed || mediaOptions.signal?.aborted) {
                    if (result?.status === "ready") {
                        result.release?.();
                    }
                    return;
                }
                if (result?.status === "ready" && typeof result.url === "string") {
                    releaseHandle = typeof result.release === "function" ? result.release : null;
                    img.src = result.url;
                    frame.classList.remove("hover-preview-media-loading");
                } else {
                    showFallback();
                }
            })
            .catch(() => {
                if (!disposed) {
                    showFallback();
                }
            });
    } else {
        showFallback();
    }

    figure.appendChild(frame);

    if (typeof blockItem.caption === "string" && blockItem.caption.length > 0) {
        const caption = documentObject.createElement("figcaption");
        caption.className = "hover-preview-media-caption";
        caption.textContent = blockItem.caption;
        figure.appendChild(caption);
    }

    return figure;
}

/**
 * Builds a muted overflow indicator (`+N more ...`).
 * @param {Document} documentObject DOM document factory.
 * @param {number} count Hidden count.
 * @param {string} noun Plural noun label.
 * @returns {HTMLDivElement}
 */
function buildOverflowNote(documentObject, count, noun) {
    const note = documentObject.createElement("div");
    note.className = "hover-preview-overflow muted-note";
    note.textContent = `+${count} more ${noun}`;
    return note;
}

/**
 * Renders one preview block descriptor into safe read-only DOM.
 * @param {Document} documentObject DOM document factory.
 * @param {HoverPreviewBlockItem} blockItem Preview block descriptor.
 * @param {Map<string, EntitySummary>} entityLookup Entity lookup map.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Link click callback.
 * @param {{ globalObject: StratomiconGlobalObject | null, onOpenExternalLink: NomHandlerViewContext["onOpenExternalLink"] | null }} inlineOptions Inline render options.
 * @returns {HTMLElement}
 */
function buildPreviewBlockNode(
    documentObject,
    blockItem,
    entityLookup,
    onNavigateLink,
    inlineOptions,
    mediaOptions = {}
) {
    if (blockItem.kind === "text") {
        const paragraph = documentObject.createElement("p");
        paragraph.className = blockItem.isSectionFollow
            ? "hover-preview-text hover-preview-section-follow"
            : "hover-preview-text";
        paragraph.appendChild(
            renderInlineFragment(
                documentObject,
                blockItem.body ?? "",
                entityLookup,
                onNavigateLink,
                inlineOptions
            )
        );
        return paragraph;
    }

    if (blockItem.kind === "heading") {
        const heading = documentObject.createElement("div");
        heading.className = blockItem.isSectionFollow
            ? "hover-preview-heading hover-preview-section-follow"
            : "hover-preview-heading";
        heading.dataset.headingLevel = String(blockItem.level ?? 2);
        if (blockItem.headingNumber) {
            const numberSpan = documentObject.createElement("span");
            numberSpan.className = "hover-preview-heading-number";
            numberSpan.textContent = `${blockItem.headingNumber}. `;
            heading.appendChild(numberSpan);
        }
        heading.appendChild(
            renderInlineFragment(
                documentObject,
                blockItem.text ?? "",
                entityLookup,
                onNavigateLink,
                inlineOptions
            )
        );
        return heading;
    }

    if (blockItem.kind === "properties") {
        return buildPropertiesGrid(
            documentObject,
            blockItem.entries ?? [],
            blockItem.overflowCount ?? 0,
            entityLookup,
            onNavigateLink,
            inlineOptions
        );
    }

    if (blockItem.kind === "callout") {
        const box = documentObject.createElement("div");
        box.className = blockItem.isSectionFollow
            ? "hover-preview-callout hover-preview-section-follow"
            : "hover-preview-callout";
        box.dataset.tone = blockItem.tone ?? "info";
        if (blockItem.heading) {
            const headingNode = documentObject.createElement("div");
            headingNode.className = "hover-preview-callout-heading";
            headingNode.appendChild(
                renderInlineFragment(
                    documentObject,
                    blockItem.heading,
                    entityLookup,
                    onNavigateLink,
                    inlineOptions
                )
            );
            box.appendChild(headingNode);
        }
        if (blockItem.body) {
            const bodyNode = documentObject.createElement("div");
            bodyNode.className = "hover-preview-callout-body";
            bodyNode.appendChild(
                renderInlineFragment(
                    documentObject,
                    blockItem.body,
                    entityLookup,
                    onNavigateLink,
                    inlineOptions
                )
            );
            box.appendChild(bodyNode);
        }
        return box;
    }

    if (blockItem.kind === "list") {
        const wrapper = documentObject.createElement("div");
        wrapper.className = blockItem.isSectionFollow
            ? "hover-preview-list-wrap hover-preview-section-follow"
            : "hover-preview-list-wrap";
        const list = documentObject.createElement("ul");
        list.className = "hover-preview-list";
        const listItems = /** @type {Array<HoverPreviewListItem>} */ (blockItem.items ?? []);
        for (const item of listItems) {
            const row = documentObject.createElement("li");
            row.className =
                item.itemKind === "checked"
                    ? "hover-preview-list-item hover-preview-list-item-checked"
                    : "hover-preview-list-item";
            if (item.depth > 0) {
                row.style.paddingLeft = `${item.depth * 14}px`;
            }
            const marker = documentObject.createElement("span");
            marker.className = "hover-preview-list-marker";
            marker.textContent = item.marker;
            const text = documentObject.createElement("span");
            text.className = "hover-preview-list-text";
            text.appendChild(
                renderInlineFragment(
                    documentObject,
                    item.text,
                    entityLookup,
                    onNavigateLink,
                    inlineOptions
                )
            );
            row.append(marker, text);
            list.appendChild(row);
        }
        wrapper.appendChild(list);
        if ((blockItem.overflowCount ?? 0) > 0) {
            wrapper.appendChild(
                buildOverflowNote(documentObject, blockItem.overflowCount ?? 0, "items")
            );
        }
        return wrapper;
    }

    if (blockItem.kind === "code") {
        const wrapper = documentObject.createElement("div");
        wrapper.className = blockItem.isSectionFollow
            ? "hover-preview-code hover-preview-section-follow"
            : "hover-preview-code";
        if (blockItem.language) {
            const langBadge = documentObject.createElement("div");
            langBadge.className = "hover-preview-code-lang";
            langBadge.textContent = blockItem.language;
            wrapper.appendChild(langBadge);
        }
        const pre = documentObject.createElement("pre");
        pre.className = "hover-preview-code-pre";
        const code = documentObject.createElement("code");
        code.textContent = blockItem.body ?? "";
        pre.appendChild(code);
        wrapper.appendChild(pre);
        return wrapper;
    }

    if (blockItem.kind === "divider") {
        const wrapper = documentObject.createElement("div");
        wrapper.className = "hover-preview-divider-wrap";
        const rule = documentObject.createElement("hr");
        rule.className = "hover-preview-divider";
        wrapper.appendChild(rule);
        return wrapper;
    }

    if (blockItem.kind === "media") {
        return buildMediaPreviewNode(documentObject, blockItem, mediaOptions);
    }

    // Generic entity-blind plugin/unknown block summary.
    const genericCard = documentObject.createElement("div");
    genericCard.className = blockItem.isSectionFollow
        ? "hover-preview-generic-block hover-preview-section-follow"
        : "hover-preview-generic-block";
    const directiveHeading = documentObject.createElement("div");
    directiveHeading.className = "hover-preview-generic-title";
    directiveHeading.textContent = blockItem.directiveLabel ?? "Block";
    genericCard.appendChild(directiveHeading);
    if (Array.isArray(blockItem.fields) && blockItem.fields.length > 0) {
        genericCard.appendChild(
            buildPropertiesGrid(
                documentObject,
                blockItem.fields,
                blockItem.overflowCount ?? 0,
                entityLookup,
                onNavigateLink,
                inlineOptions
            )
        );
    }
    return genericCard;
}

/**
 * Builds a semantic tone notice (`danger` or `warn`) inside the preview body.
 * @param {Document} documentObject DOM document factory.
 * @param {string} message Factual notice message.
 * @param {"danger" | "warn"} tone Visual tone.
 * @returns {HTMLDivElement}
 */
function buildPreviewNotice(documentObject, message, tone) {
    const notice = documentObject.createElement("div");
    notice.className = `hover-preview-notice hover-preview-notice-${tone}`;
    notice.textContent = message;
    return notice;
}

/**
 * Builds a compact read-only key-value property grid with inline-rendered values.
 * @param {Document} documentObject DOM document factory.
 * @param {Array<HoverPreviewKeyValue>} entries Key-value entries.
 * @param {number} overflowCount Number of omitted trailing entries.
 * @param {Map<string, EntitySummary>} entityLookup Entity lookup map.
 * @param {(targetId: string, blockId: string | null) => void} onNavigateLink Link click callback.
 * @param {{ globalObject: StratomiconGlobalObject | null, onOpenExternalLink: NomHandlerViewContext["onOpenExternalLink"] | null }} inlineOptions Inline render options.
 * @returns {HTMLDivElement}
 */
function buildPropertiesGrid(
    documentObject,
    entries,
    overflowCount,
    entityLookup,
    onNavigateLink,
    inlineOptions
) {
    const container = documentObject.createElement("div");
    container.className = "hover-preview-props";

    for (const entry of entries) {
        const row = documentObject.createElement("div");
        row.className = "hover-preview-prop-row";

        const keyNode = documentObject.createElement("span");
        keyNode.className = "hover-preview-prop-key";
        keyNode.textContent = entry.key;

        const valueNode = documentObject.createElement("span");
        valueNode.className = "hover-preview-prop-value";
        valueNode.appendChild(
            renderInlineFragment(
                documentObject,
                entry.value,
                entityLookup,
                onNavigateLink,
                inlineOptions
            )
        );

        row.append(keyNode, valueNode);
        container.appendChild(row);
    }

    if (overflowCount > 0) {
        container.appendChild(buildOverflowNote(documentObject, overflowCount, "properties"));
    }

    return container;
}

/**
 * Builds the targeted block pill strip for `[[entityId:blockId]]` previews.
 * @param {Document} documentObject DOM document factory.
 * @param {HoverPreviewModel} model Preview model.
 * @returns {HTMLDivElement}
 */
function buildTargetBlockBanner(documentObject, model) {
    const banner = documentObject.createElement("div");
    banner.className = "hover-preview-block-banner";

    const label = documentObject.createElement("span");
    label.className = "hover-preview-block-type";
    label.textContent = model.targetBlockLabel ?? "Block";

    const address = documentObject.createElement("code");
    address.className = "hover-preview-block-id";
    address.textContent = `:${model.blockPath ?? ""}`;

    banner.append(label, address);
    return banner;
}
