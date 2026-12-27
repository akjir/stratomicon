// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic `.nom` entity and Top-Level Block Web Component handler routing (`STRAT-PLUGIN-019`).
//!
//! # Entity Handler Precedence Rule
//!
//! Active `entity_handler` entries matching `<entity_directive>` rank by:
//! 1. Highest numeric `priority`.
//! 2. `PluginOrigin::Core` over `PluginOrigin::External`.
//! 3. Lexicographically smallest `<plugin_id>`.
//!
//! # Block Handler Precedence Rule
//!
//! Active `block_handler` entries matching `(<entity_directive>, <block_directive>)` rank by:
//! 1. Explicit `applies_to` match over wildcard `*`.
//! 2. Highest numeric `priority`.
//! 3. `PluginOrigin::Core` over `PluginOrigin::External`.
//! 4. Lexicographically smallest `<plugin_id>`.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};
use stratomicon_library::is_valid_directive_name;

use crate::manifest::types::{BlockHandlerSpec, EntityHandlerSpec, PluginManifest, PluginOrigin};
use crate::manifest::validate;

/// Deterministic match produced by `PluginRegistry::resolve_block_handler`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedBlockHandler {
    /// Target entity directives declared by the winning `block_handler`.
    pub applies_to: Vec<String>,
    /// Matched `.nom` Top-Level Block directive.
    pub directive: String,
    /// True when the winning handler explicitly named the target entity directive rather than `*`.
    pub explicit_match: bool,
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: String,
    /// Numeric precedence declared on the winning handler.
    pub priority: u32,
    /// Custom HTML element tag name defined by the plugin's UI entry module.
    pub tag_name: String,
    /// Normalized relative UI ES-module entry path.
    pub ui_entry: String,
    /// Optional normalized relative UI stylesheet path.
    pub ui_styles: Option<String>,
}

/// Deterministic match produced by `PluginRegistry::resolve_entity_handler`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedEntityHandler {
    /// Matched `.nom` root Entity directive.
    pub directive: String,
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: String,
    /// Numeric precedence declared on the winning handler.
    pub priority: u32,
    /// Custom HTML element tag name defined by the plugin's UI entry module.
    pub tag_name: String,
    /// Normalized relative UI ES-module entry path.
    pub ui_entry: String,
    /// Optional normalized relative UI stylesheet path.
    pub ui_styles: Option<String>,
}

/// Borrowed block-handler candidate paired with its match specificity and owning plugin provenance.
#[derive(Clone, Copy)]
pub(crate) struct BlockHandlerMatchRef<'a> {
    /// True when `applies_to` explicitly matched `entity_directive` rather than `*`.
    pub explicit_match: bool,
    /// Matched block handler specification.
    pub handler: &'a BlockHandlerSpec,
    /// Provenance of the owning plugin.
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: &'a str,
}

/// Borrowed entity-handler candidate paired with owning plugin provenance.
#[derive(Clone, Copy)]
pub(crate) struct EntityHandlerMatchRef<'a> {
    /// Matched entity handler specification.
    pub handler: &'a EntityHandlerSpec,
    /// Provenance of the owning plugin.
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: &'a str,
}

/// Builds a [`ResolvedBlockHandler`] from an active winning plugin manifest and matched handler.
#[must_use]
pub(crate) fn build_resolved_block_handler(
    manifest: &PluginManifest,
    origin: PluginOrigin,
    handler: &BlockHandlerSpec,
    explicit_match: bool,
) -> Option<ResolvedBlockHandler> {
    let ui = manifest.ui.as_ref()?;
    Some(ResolvedBlockHandler {
        applies_to: handler.applies_to.clone(),
        directive: handler.directive.clone(),
        explicit_match,
        origin,
        plugin_id: manifest.id.clone(),
        priority: handler.priority,
        tag_name: handler.tag_name.clone(),
        ui_entry: ui.entry.clone(),
        ui_styles: ui.styles.clone(),
    })
}

/// Builds a [`ResolvedEntityHandler`] from an active winning plugin manifest and matched handler.
#[must_use]
pub(crate) fn build_resolved_entity_handler(
    manifest: &PluginManifest,
    origin: PluginOrigin,
    handler: &EntityHandlerSpec,
) -> Option<ResolvedEntityHandler> {
    let ui = manifest.ui.as_ref()?;
    Some(ResolvedEntityHandler {
        directive: handler.directive.clone(),
        origin,
        plugin_id: manifest.id.clone(),
        priority: handler.priority,
        tag_name: handler.tag_name.clone(),
        ui_entry: ui.entry.clone(),
        ui_styles: ui.styles.clone(),
    })
}

/// Finds the highest-precedence matching `block_handler` inside one plugin manifest.
#[must_use]
pub(crate) fn find_best_block_handler<'a>(
    handlers: &'a [BlockHandlerSpec],
    entity_directive: &str,
    block_directive: &str,
) -> Option<(&'a BlockHandlerSpec, bool)> {
    if !is_valid_target_entity_directive(entity_directive) {
        return None;
    }
    let mut best: Option<(&'a BlockHandlerSpec, bool)> = None;
    for handler in handlers {
        if handler.directive != block_directive {
            continue;
        }
        let Some(explicit_match) = match_applies_to(&handler.applies_to, entity_directive) else {
            continue;
        };
        let replace = match best {
            None => true,
            Some((current, current_explicit)) => {
                (explicit_match, handler.priority) > (current_explicit, current.priority)
            }
        };
        if replace {
            best = Some((handler, explicit_match));
        }
    }
    best
}

/// Finds the matching `entity_handler` for `entity_directive` inside one plugin manifest.
#[must_use]
pub(crate) fn find_matching_entity_handler<'a>(
    handlers: &'a [EntityHandlerSpec],
    entity_directive: &str,
) -> Option<&'a EntityHandlerSpec> {
    handlers
        .iter()
        .find(|handler| handler.directive == entity_directive)
}

/// Returns true when `candidate` outranks `current` under `STRAT-PLUGIN-019` block-handler precedence.
#[must_use]
pub(crate) fn is_higher_block_precedence(
    candidate: BlockHandlerMatchRef<'_>,
    current: BlockHandlerMatchRef<'_>,
) -> bool {
    compare_block_precedence(candidate, current) == Ordering::Less
}

/// Returns true when `candidate` outranks `current` under `STRAT-PLUGIN-019` entity-handler precedence.
#[must_use]
pub(crate) fn is_higher_entity_precedence(
    candidate: EntityHandlerMatchRef<'_>,
    current: EntityHandlerMatchRef<'_>,
) -> bool {
    compare_entity_precedence(candidate, current) == Ordering::Less
}

/// Orders two matching block-handler references so the higher-precedence candidate comes first.
fn compare_block_precedence(
    left: BlockHandlerMatchRef<'_>,
    right: BlockHandlerMatchRef<'_>,
) -> Ordering {
    right
        .explicit_match
        .cmp(&left.explicit_match)
        .then_with(|| right.handler.priority.cmp(&left.handler.priority))
        .then_with(|| {
            let left_rank = u8::from(left.origin == PluginOrigin::Core);
            let right_rank = u8::from(right.origin == PluginOrigin::Core);
            right_rank.cmp(&left_rank)
        })
        .then_with(|| left.plugin_id.cmp(right.plugin_id))
}

/// Orders two matching entity-handler references so the higher-precedence candidate comes first.
fn compare_entity_precedence(
    left: EntityHandlerMatchRef<'_>,
    right: EntityHandlerMatchRef<'_>,
) -> Ordering {
    right
        .handler
        .priority
        .cmp(&left.handler.priority)
        .then_with(|| {
            let left_rank = u8::from(left.origin == PluginOrigin::Core);
            let right_rank = u8::from(right.origin == PluginOrigin::Core);
            right_rank.cmp(&left_rank)
        })
        .then_with(|| left.plugin_id.cmp(right.plugin_id))
}

/// Returns true when `entity_directive` is a valid non-reserved `.nom` Entity directive.
fn is_valid_target_entity_directive(entity_directive: &str) -> bool {
    is_valid_directive_name(entity_directive)
        && !validate::is_reserved_handler_directive(entity_directive)
}

/// Matches `entity_directive` against `applies_to`, returning `Some(true)` on explicit match,
/// `Some(false)` on wildcard `*`, or `None` when not matched or `entity_directive` is invalid.
fn match_applies_to(applies_to: &[String], entity_directive: &str) -> Option<bool> {
    if !is_valid_target_entity_directive(entity_directive) {
        return None;
    }
    if applies_to
        .iter()
        .any(|target| target != "*" && target == entity_directive)
    {
        return Some(true);
    }
    if applies_to.iter().any(|target| target == "*") {
        return Some(false);
    }
    None
}
