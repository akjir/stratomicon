// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Stefan Stark

//! Deterministic link-handler matching and precedence resolution for external URLs and local paths.
//!
//! # Link Handler Precedence Rule
//!
//! When multiple active plugins declare a `link_handler` for the same [`LinkTargetKind`],
//! handlers rank deterministically by:
//! 1. Highest numeric `priority` declared in `link_handler`.
//! 2. `PluginOrigin::Core` over `PluginOrigin::External` on equal priority.
//! 3. Lexicographically smallest `plugin_id` as the final deterministic tie-breaker.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

use crate::manifest::types::{
    LinkHandlerSpec, LinkTargetKind, PluginManifest, PluginOrigin, UiRegion,
};

/// Built-in link target kinds configurable in Link handling in canonical UI display order.
pub const KNOWN_LINK_TARGETS: &[LinkTargetKind] = &[LinkTargetKind::Url, LinkTargetKind::LocalPath];

/// Active plugin link-handler candidate matching a specific [`LinkTargetKind`].
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkHandlerCandidate {
    /// Winning link handler specification declared by this plugin for the target kind.
    pub handler: LinkHandlerSpec,
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: String,
    /// Human-readable display name from `plugin.nom`.
    pub plugin_name: String,
}

/// Deterministic match produced by `PluginRegistry::resolve_link_handler`.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedLinkHandler {
    /// Winning link handler specification.
    pub handler: LinkHandlerSpec,
    /// Provenance of the owning plugin.
    pub origin: PluginOrigin,
    /// Stable identifier of the owning plugin.
    pub plugin_id: String,
    /// Optional normalized relative UI script path.
    pub ui_entry: Option<String>,
    /// Optional normalized relative UI stylesheet path.
    pub ui_styles: Option<String>,
    /// Optional custom HTML element tag name.
    pub ui_tag_name: Option<String>,
}

/// Borrowed matching `(handler, origin, plugin_id)` reference used during deterministic precedence ranking.
#[derive(Clone, Copy)]
pub(crate) struct LinkHandlerMatchRef<'a> {
    /// Matched link handler specification.
    pub handler: &'a LinkHandlerSpec,
    /// Provenance of the owning plugin (`core` or `external`).
    pub origin: PluginOrigin,
    /// Stable lowercase identifier of the owning plugin.
    pub plugin_id: &'a str,
}

/// Builds a [`ResolvedLinkHandler`] from an already-selected active plugin manifest and handler.
#[must_use]
pub(crate) fn build_resolved_link_handler(
    manifest: &PluginManifest,
    origin: PluginOrigin,
    handler: &LinkHandlerSpec,
) -> ResolvedLinkHandler {
    let slot = manifest.ui_slots.iter().find(|candidate| {
        candidate.region == UiRegion::Window && candidate.id == handler.window_slot
    });
    let ui_entry = slot
        .and_then(|candidate| candidate.entry.as_ref())
        .or_else(|| manifest.ui.as_ref().map(|ui| &ui.entry))
        .cloned();
    let ui_styles = slot
        .and_then(|candidate| candidate.styles.as_ref())
        .or_else(|| manifest.ui.as_ref().and_then(|ui| ui.styles.as_ref()))
        .cloned();
    let ui_tag_name = slot
        .and_then(|candidate| candidate.tag_name.as_ref())
        .or_else(|| manifest.ui.as_ref().and_then(|ui| ui.tag_name.as_ref()))
        .cloned();
    ResolvedLinkHandler {
        handler: handler.clone(),
        origin,
        plugin_id: manifest.id.clone(),
        ui_entry,
        ui_styles,
        ui_tag_name,
    }
}

/// Orders two [`LinkHandlerCandidate`] values by deterministic link-handler precedence.
#[must_use]
pub(crate) fn compare_candidate_precedence(
    left: &LinkHandlerCandidate,
    right: &LinkHandlerCandidate,
) -> Ordering {
    compare_handler_precedence(
        LinkHandlerMatchRef {
            handler: &left.handler,
            origin: left.origin,
            plugin_id: &left.plugin_id,
        },
        LinkHandlerMatchRef {
            handler: &right.handler,
            origin: right.origin,
            plugin_id: &right.plugin_id,
        },
    )
}

/// Selects the highest-priority handler within `handlers` matching `target`.
#[must_use]
pub(crate) fn find_best_link_handler(
    handlers: &[LinkHandlerSpec],
    target: LinkTargetKind,
) -> Option<&LinkHandlerSpec> {
    let mut best: Option<&LinkHandlerSpec> = None;
    for handler in handlers {
        if !handler.targets.contains(&target) {
            continue;
        }
        let should_replace = match best {
            None => true,
            Some(current) => handler.priority > current.priority,
        };
        if should_replace {
            best = Some(handler);
        }
    }
    best
}

/// Returns true when `candidate` outranks `current` under deterministic link-handler precedence.
#[must_use]
pub(crate) fn is_higher_precedence(
    candidate: LinkHandlerMatchRef<'_>,
    current: LinkHandlerMatchRef<'_>,
) -> bool {
    compare_handler_precedence(candidate, current) == Ordering::Less
}

/// Orders link handler matches by descending priority, `Core` before `External`, and ascending `plugin_id`.
fn compare_handler_precedence(
    left: LinkHandlerMatchRef<'_>,
    right: LinkHandlerMatchRef<'_>,
) -> Ordering {
    right
        .handler
        .priority
        .cmp(&left.handler.priority)
        .then_with(|| {
            origin_rank(right.origin)
                .cmp(&origin_rank(left.origin))
                .then_with(|| left.plugin_id.cmp(right.plugin_id))
        })
}

/// Assigns higher rank to verified Core plugins over External plugins on equal priority.
const fn origin_rank(origin: PluginOrigin) -> u8 {
    match origin {
        PluginOrigin::Core => 1,
        PluginOrigin::External => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(priority: u32, targets: Vec<LinkTargetKind>, slot: &str) -> LinkHandlerSpec {
        LinkHandlerSpec {
            priority,
            targets,
            window_slot: slot.to_owned(),
        }
    }

    #[test]
    fn find_best_link_handler_selects_highest_priority_matching_target() {
        let handlers = vec![
            spec(100, vec![LinkTargetKind::Url], "web-a"),
            spec(250, vec![LinkTargetKind::LocalPath], "fs-main"),
            spec(
                200,
                vec![LinkTargetKind::Url, LinkTargetKind::LocalPath],
                "web-b",
            ),
        ];
        assert_eq!(
            find_best_link_handler(&handlers, LinkTargetKind::Url)
                .map(|handler| handler.window_slot.as_str()),
            Some("web-b")
        );
        assert_eq!(
            find_best_link_handler(&handlers, LinkTargetKind::LocalPath)
                .map(|handler| handler.window_slot.as_str()),
            Some("fs-main")
        );
    }

    #[test]
    fn precedence_ranks_priority_then_core_origin_then_plugin_id() {
        let low_core = LinkHandlerCandidate {
            handler: spec(100, vec![LinkTargetKind::Url], "w"),
            origin: PluginOrigin::Core,
            plugin_id: "app-web".to_owned(),
            plugin_name: "Web".to_owned(),
        };
        let high_ext = LinkHandlerCandidate {
            handler: spec(200, vec![LinkTargetKind::Url], "w"),
            origin: PluginOrigin::External,
            plugin_id: "zeta-web".to_owned(),
            plugin_name: "Zeta".to_owned(),
        };
        let same_ext_a = LinkHandlerCandidate {
            handler: spec(100, vec![LinkTargetKind::Url], "w"),
            origin: PluginOrigin::External,
            plugin_id: "alpha-web".to_owned(),
            plugin_name: "Alpha".to_owned(),
        };
        let same_ext_b = LinkHandlerCandidate {
            handler: spec(100, vec![LinkTargetKind::Url], "w"),
            origin: PluginOrigin::External,
            plugin_id: "beta-web".to_owned(),
            plugin_name: "Beta".to_owned(),
        };
        let mut items = [same_ext_b, same_ext_a, low_core, high_ext];
        items.sort_unstable_by(compare_candidate_precedence);
        let ordered_ids: Vec<&str> = items.iter().map(|item| item.plugin_id.as_str()).collect();
        assert_eq!(
            ordered_ids,
            vec!["zeta-web", "app-web", "alpha-web", "beta-web"]
        );
    }
}
